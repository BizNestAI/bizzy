import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { getTaxEligibilityReason, isTaxClassificationCandidate } from "../src/services/tax/taxTransactionEligibility.js";
import { normalizePostedTransactionForTax } from "../src/services/tax/taxTransactionNormalizer.js";
import {
  getPostedTransactionForTax,
  listPostedTransactionsForTax,
  listTaxPostingSourceRows,
  listUnclassifiedPostedTransactions,
} from "../src/services/tax/taxPostedTransaction.repository.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BUSINESS_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_BUSINESS_ID = "22222222-2222-4222-8222-222222222222";

test("eligibility accepts authoritative posted sources and rejects non-posted states", () => {
  const bank = bankTxn({ id: "t1" });
  assert.equal(isTaxClassificationCandidate({ bankTransaction: bank, categorization: cat({ status: "posted", qbo_txn_id: "qbo-1" }), businessId: BUSINESS_ID }), true);
  assert.equal(isTaxClassificationCandidate({ bankTransaction: bank, qboPostedTransaction: qbo({ status: "posted", qbo_txn_id: "qbo-1" }), businessId: BUSINESS_ID }), true);
  assert.equal(getTaxEligibilityReason({ bankTransaction: bank, categorization: cat({ status: "approved", qbo_txn_id: null }), businessId: BUSINESS_ID }), "approved_not_posted");
  assert.equal(getTaxEligibilityReason({ bankTransaction: bankTxn({ pending: true }), categorization: cat({ status: "posted", qbo_txn_id: "qbo-1" }), businessId: BUSINESS_ID }), "pending_transaction");
  assert.equal(getTaxEligibilityReason({ bankTransaction: bankTxn({ is_archived: true }), categorization: cat({ status: "posted", qbo_txn_id: "qbo-1" }), businessId: BUSINESS_ID }), "archived_transaction");
  assert.equal(getTaxEligibilityReason({ bankTransaction: bank, categorization: cat({ status: "ignored", qbo_txn_id: "qbo-1" }), businessId: BUSINESS_ID }), "ignored_transaction");
  assert.equal(getTaxEligibilityReason({ bankTransaction: bank, qboPostedTransaction: qbo({ status: "voided", qbo_txn_id: "qbo-1" }), businessId: BUSINESS_ID }), "voided_qbo_transaction");
  assert.equal(getTaxEligibilityReason({ bankTransaction: bank, qboPostedTransaction: qbo({ status: "failed", qbo_txn_id: "qbo-1" }), businessId: BUSINESS_ID }), "failed_post");
});

test("posted mismatch is flagged and internal transfer remains eligible with taxonomy hint", () => {
  const bank = bankTxn({ transaction_type: "transfer", direction: "OUTFLOW" });
  const categorization = cat({ status: "posted", qbo_txn_id: "cat-qbo", qbo_txn_type: "Expense", meta: { taxonomy_type: "transfer", suggestion_source: "rule_engine" } });
  const qboRow = qbo({ status: "posted", qbo_txn_id: "posted-qbo", qbo_txn_type: "JournalEntry" });
  const normalized = normalizePostedTransactionForTax({ bankTransaction: bank, categorization, qboPostedTransaction: qboRow });
  assert.equal(isTaxClassificationCandidate({ bankTransaction: bank, categorization, qboPostedTransaction: qboRow, businessId: BUSINESS_ID }), true);
  assert.equal(normalized.taxonomyType, "transfer");
  assert.equal(normalized.suggestionSource, "rule_engine");
  assert.equal(normalized.sourceWarnings.includes("qbo_id_mismatch"), true);
});

test("normalization prefers final QBO account, preserves signed amount, and hides raw payloads", () => {
  const normalized = normalizePostedTransactionForTax({
    bankTransaction: bankTxn({ signed_amount: -42.5, amount: 42.5, direction: "OUTFLOW", raw: { plaid: "secret" } }),
    categorization: cat({
      suggested_qbo_account_id: "suggested",
      suggested_qbo_account_name: "Suggested",
      final_qbo_account_id: "final",
      final_qbo_account_name: "Final",
      status: "posted",
      qbo_txn_id: "qbo-1",
    }),
    qboPostedTransaction: qbo({ payload: { qbo: "payload" }, response: { qbo: "response" } }),
  });
  assert.equal(normalized.qboAccountId, "final");
  assert.equal(normalized.qboAccountName, "Final");
  assert.equal(normalized.signedAmount, -42.5);
  assert.equal(normalized.absoluteAmount, 42.5);
  assert.equal(normalized.direction, "OUTFLOW");
  assert.equal(normalized.rawRefs.hasBankRaw, true);
  assert.equal(normalized.rawRefs.hasQboPayload, true);
  assert.equal(normalized.raw, undefined);
  assert.equal(normalized.payload, undefined);
  assert.equal(normalized.sourceTruth.categorizationPosted, true);
});

test("repository enforces business and year isolation with deterministic ordering", async () => {
  const supabase = makeSupabase({
    bank_transactions: [
      bankTxn({ id: "wrong-business", business_id: OTHER_BUSINESS_ID, date: "2026-07-01" }),
      bankTxn({ id: "wrong-year", date: "2027-01-01" }),
      bankTxn({ id: "older", date: "2026-01-01", created_at: "2026-01-01T00:00:00Z" }),
      bankTxn({ id: "newer", date: "2026-06-01", created_at: "2026-06-01T00:00:00Z" }),
    ],
    transaction_categorizations: [
      cat({ transaction_id: "wrong-business", business_id: OTHER_BUSINESS_ID, status: "posted", qbo_txn_id: "qbo-x" }),
      cat({ transaction_id: "wrong-year", status: "posted", qbo_txn_id: "qbo-y" }),
      cat({ transaction_id: "older", status: "posted", qbo_txn_id: "qbo-o" }),
      cat({ transaction_id: "newer", status: "posted", qbo_txn_id: "qbo-n" }),
    ],
  });
  const result = await listPostedTransactionsForTax({ supabase, businessId: BUSINESS_ID, taxYear: 2026, limit: 10 });
  assert.deepEqual(result.rows.map((row) => row.transactionId), ["newer", "older"]);
});

test("Tax detail includes confirmed posts before the Books cutoff", async () => {
  const supabase = makeSupabase({
    business_profiles: [{ id: BUSINESS_ID, bookkeeping_start_date: "2026-07-01" }],
    bank_transactions: [bankTxn({ id: "pre-cutoff", date: "2026-06-30" })],
    transaction_categorizations: [cat({ transaction_id: "pre-cutoff", status: "posted", qbo_txn_id: "qbo-pre" })],
  });

  const row = await getPostedTransactionForTax({ supabase, businessId: BUSINESS_ID, transactionId: "pre-cutoff" });
  assert.equal(row.transactionDate, "2026-06-30");
  assert.equal(row.isEligible, true);
});

test("direct posted tax transaction detail keeps post-cutoff and null-cutoff legacy behavior", async () => {
  const withCutoff = makeSupabase({
    business_profiles: [{ id: BUSINESS_ID, bookkeeping_start_date: "2026-07-01" }],
    bank_transactions: [bankTxn({ id: "post-cutoff", date: "2026-07-01" })],
    transaction_categorizations: [cat({ transaction_id: "post-cutoff", status: "posted", qbo_txn_id: "qbo-post" })],
  });
  const post = await getPostedTransactionForTax({ supabase: withCutoff, businessId: BUSINESS_ID, transactionId: "post-cutoff" });
  assert.equal(post.transactionId, "post-cutoff");

  const legacy = makeSupabase({
    business_profiles: [{ id: BUSINESS_ID, bookkeeping_start_date: null }],
    bank_transactions: [bankTxn({ id: "legacy-pre", date: "2026-06-30" })],
    transaction_categorizations: [cat({ transaction_id: "legacy-pre", status: "posted", qbo_txn_id: "qbo-legacy" })],
  });
  const legacyRow = await getPostedTransactionForTax({ supabase: legacy, businessId: BUSINESS_ID, transactionId: "legacy-pre" });
  assert.equal(legacyRow.transactionId, "legacy-pre");
});

test("repository paginates over more than 1000 posted rows", async () => {
  const bankRows = Array.from({ length: 1005 }, (_, i) => bankTxn({ id: `t-${String(i).padStart(4, "0")}`, date: "2026-01-01" }));
  const catRows = bankRows.map((row) => cat({ transaction_id: row.id, status: "posted", qbo_txn_id: `qbo-${row.id}` }));
  const result = await listPostedTransactionsForTax({
    supabase: makeSupabase({ bank_transactions: bankRows, transaction_categorizations: catRows }),
    businessId: BUSINESS_ID,
    taxYear: 2026,
    limit: 10,
    offset: 1000,
  });
  assert.equal(result.rows.length, 5);
  assert.equal(result.pagination.total, 1005);
});

test("repository hydrates production-sized posted rows through bounded related chunks", async () => {
  const bankRows = Array.from({ length: 205 }, (_, i) => bankTxn({
    id: `chunk-${String(i).padStart(3, "0")}`,
    date: "2026-08-01",
    created_at: `2026-08-01T00:${String(i % 60).padStart(2, "0")}:00Z`,
  }));
  const catRows = bankRows.map((row) => cat({
    id: `cat-${row.id}`,
    transaction_id: row.id,
    status: "posted",
    qbo_txn_id: `qbo-${row.id}`,
  }));
  const qboRows = bankRows.map((row) => qbo({
    id: `qbo-row-${row.id}`,
    transaction_id: row.id,
    qbo_txn_id: `qbo-${row.id}`,
  }));
  const calls = [];
  const result = await listPostedTransactionsForTax({
    supabase: makeSupabase({ bank_transactions: bankRows, transaction_categorizations: catRows, qbo_posted_transactions: qboRows }, calls),
    businessId: BUSINESS_ID,
    taxYear: 2026,
    limit: 205,
  });

  assert.equal(result.rows.length, 205);
  assert.equal(new Set(result.rows.map((row) => row.transactionId)).size, 205);
  const relatedIns = calls.filter((call) => (
    ["transaction_categorizations", "qbo_posted_transactions"].includes(call.table)
    && call.field === "transaction_id"
  ));
  assert.equal(relatedIns.some((call) => call.count > 50), false);
  assert.equal(relatedIns.some((call) => call.count === 205), false);
});

test("canonical QBO account-cache columns hydrate final GL evidence without duplicate categorization receipt fields", async () => {
  const examples = [
    ["software", "Software", "Expense", "Expense", null],
    ["meals", "Meals", "Expense", "Expense", null],
    ["insurance", "Insurance", "Expense", "Expense", null],
    ["equipment-rental", "Equipment Rental", "Expense", "Expense", null],
    ["supplies", "Supplies", "Expense", "Expense", null],
    ["parking", "Parking", "Expense", "Expense", null],
    ["gas", "Gas", "Expense", "Expense", null],
    ["sales", "Sales of Product Income", "Income", "Deposit", null],
    ["processing-fees", "Payment Processing Fees", "Expense", "Expense", null],
    ["card-payment", "Credit Card", "CreditCard", "CreditCardPayment", "cc_payment"],
  ];
  const bankRows = examples.map(([id], index) => bankTxn({
    id,
    plaid_transaction_id: `plaid-${id}`,
    date: `2026-0${(index % 9) + 1}-15`,
  }));
  const categorizationRows = examples.map(([id, name, , qboTxnType, taxonomyType]) => cat({
    id: `cat-${id}`,
    transaction_id: id,
    // The receipt is authoritative here; this optional duplicate field is
    // deliberately absent on the Software row.
    qbo_txn_id: id === "software" ? null : `qbo-${id}`,
    qbo_txn_type: qboTxnType,
    final_qbo_account_id: `acct-${id}`,
    final_qbo_account_name: name,
    meta: taxonomyType ? { taxonomy_type: taxonomyType } : {},
  }));
  const qboRows = examples.map(([id, , , qboTxnType]) => qbo({
    id: `receipt-${id}`,
    transaction_id: id,
    qbo_txn_id: `qbo-${id}`,
    qbo_txn_type: qboTxnType,
    qbo_env: "production",
    realm_id: "realm-1",
  }));
  const qboAccounts = examples.map(([id, name, type]) => ({
    business_id: BUSINESS_ID,
    qbo_env: "production",
    realm_id: "realm-1",
    qbo_account_id: `acct-${id}`,
    // These are the canonical qbo_accounts_cache field names. They must not
    // be replaced with categorization's denormalized qbo_account_* fields.
    name,
    account_type: type,
    account_subtype: name,
    active: true,
  }));

  const rows = await listTaxPostingSourceRows({
    supabase: makeSupabase({
      bank_transactions: bankRows,
      transaction_categorizations: categorizationRows,
      qbo_posted_transactions: qboRows,
      qbo_accounts_cache: qboAccounts,
    }),
    businessId: BUSINESS_ID,
    taxYear: 2026,
  });
  const byId = new Map(rows.map((row) => [row.transactionId, row]));

  assert.equal(byId.get("software").qboAccountType, "Expense");
  assert.equal(byId.get("software").taxScopeDisposition, "expense_cogs_in_matrix");
  assert.equal(byId.get("sales").taxScopeDisposition, "income_outside_deductions");
  assert.equal(byId.get("processing-fees").taxScopeDisposition, "expense_cogs_in_matrix");
  assert.equal(byId.get("card-payment").taxScopeDisposition, "transfer_or_card_payment_not_deduction");
  assert.equal(rows.filter((row) => row.taxScopeDisposition === "expense_cogs_in_matrix").length, 8);
  assert.equal(rows.filter((row) => row.taxScopeDisposition === "incomplete_or_unresolved").length, 0);
});

test("a QBO account-cache schema error is surfaced instead of silently marking every row incomplete", async () => {
  const supabase = makeSupabase({
    bank_transactions: [bankTxn({ id: "schema-row" })],
    transaction_categorizations: [cat({ transaction_id: "schema-row", final_qbo_account_id: "acct-software", final_qbo_account_name: "Software" })],
    qbo_posted_transactions: [qbo({ transaction_id: "schema-row" })],
    __errors: { qbo_accounts_cache: { code: "42703", message: "column does not exist" } },
  });

  await assert.rejects(
    () => listTaxPostingSourceRows({ supabase, businessId: BUSINESS_ID, taxYear: 2026 }),
    (err) => err?.code === "42703"
  );
});

test("unclassified query only suppresses classifications for same tax year", async () => {
  const supabase = makeSupabase({
    bank_transactions: [bankTxn({ id: "same-year" }), bankTxn({ id: "other-year-classified" })],
    transaction_categorizations: [
      cat({ transaction_id: "same-year", status: "posted", qbo_txn_id: "qbo-1" }),
      cat({ transaction_id: "other-year-classified", status: "posted", qbo_txn_id: "qbo-2" }),
    ],
    transaction_tax_classifications: [
      {
        business_id: BUSINESS_ID,
        transaction_id: "same-year",
        tax_year: 2026,
        classification_status: "auto_classified",
        tax_category: "software_subscriptions",
        deductibility_status: "fully_deductible",
        deductible_percent: 100,
        book_amount: 100,
        deductible_amount: 100,
        nondeductible_amount: 0,
        capitalizable_amount: 0,
        source: "rule_engine",
        metadata: {},
      },
      { business_id: BUSINESS_ID, transaction_id: "other-year-classified", tax_year: 2025 },
    ],
  });
  const result = await listUnclassifiedPostedTransactions({ supabase, businessId: BUSINESS_ID, taxYear: 2026, limit: 10 });
  assert.deepEqual(result.rows.map((row) => row.transactionId), ["other-year-classified"]);
});

test("tax transactions API is mounted behind auth and validates business access/pagination", () => {
  const server = readFileSync(resolve(__dirname, "../src/server.js"), "utf8");
  const routes = readFileSync(resolve(__dirname, "../src/api/tax/taxTransactions.routes.js"), "utf8");
  assert.match(server, /app\.use\("\/api\/tax", \.\.\.requireCustomerOrAdminView, requireSubscribedMutation, taxRouter\)/);
  assert.match(routes, /assertTaxBusinessAccess/);
  assert.match(routes, /validatePagination/);
  assert.match(routes, /optionalTaxYear/);
});

function bankTxn(overrides = {}) {
  return {
    id: "t1",
    business_id: BUSINESS_ID,
    plaid_account_id: "acct-1",
    plaid_transaction_id: "plaid-1",
    pending: false,
    date: "2026-03-15",
    authorized_date: "2026-03-14",
    name: "Vendor charge",
    merchant_name: "Vendor",
    merchant_entity_id: "merchant-1",
    payment_channel: "online",
    transaction_type: "place",
    check_number: null,
    amount: 100,
    signed_amount: -100,
    direction: "OUTFLOW",
    category_primary: "GENERAL_MERCHANDISE",
    category_detailed: "GENERAL_MERCHANDISE_OTHER",
    personal_finance_category: null,
    counterparty_name: "Vendor LLC",
    qbo_entity_type: null,
    qbo_entity_id: null,
    is_archived: false,
    archived_at: null,
    duplicate_fingerprint: null,
    raw: null,
    location: null,
    counterparties: null,
    created_at: "2026-03-15T00:00:00Z",
    ...overrides,
  };
}

function cat(overrides = {}) {
  return {
    id: "cat-1",
    business_id: BUSINESS_ID,
    transaction_id: "t1",
    status: "posted",
    suggested_qbo_account_id: "suggested",
    suggested_qbo_account_name: "Suggested Account",
    confidence: 0.8,
    reason: "matched",
    final_qbo_account_id: null,
    final_qbo_account_name: null,
    decided_by: "user-1",
    decided_at: "2026-03-16T00:00:00Z",
    meta: {},
    post_after: null,
    qbo_txn_id: "qbo-1",
    qbo_txn_type: "Expense",
    posted_at: "2026-03-16T00:00:00Z",
    post_error: null,
    reconciled_at: null,
    txn_date: "2026-03-15",
    txn_name: "Vendor charge",
    signed_amount: -100,
    is_archived: false,
    ...overrides,
  };
}

function qbo(overrides = {}) {
  return {
    id: "qbo-row-1",
    business_id: BUSINESS_ID,
    transaction_id: "t1",
    qbo_env: "sandbox",
    realm_id: "realm",
    qbo_txn_type: "Expense",
    qbo_txn_id: "qbo-1",
    qbo_sync_token: "0",
    status: "posted",
    posted_at: "2026-03-16T00:00:00Z",
    error: null,
    payload: null,
    response: null,
    ...overrides,
  };
}

function makeSupabase(tables, calls = []) {
  return {
    from(table) {
      if (table === "tax_transaction_bank_context") table = "bank_transactions";
      return new Query(table, tables[table] || [], calls, tables.__errors?.[table] || null);
    },
  };
}

class Query {
  constructor(table, rows, calls = [], error = null) {
    this.table = table;
    this.rows = [...rows];
    this.calls = calls;
    this.error = error;
    this.rangeStart = null;
    this.rangeEnd = null;
  }
  select() { return this; }
  eq(field, value) {
    this.rows = this.rows.filter((row) => row[field] === value);
    return this;
  }
  gt(field, value) {
    this.rows = this.rows.filter((row) => String(row[field] || "") > String(value));
    return this;
  }
  gte(field, value) {
    this.rows = this.rows.filter((row) => String(row[field] || "") >= String(value));
    return this;
  }
  lte(field, value) {
    this.rows = this.rows.filter((row) => String(row[field] || "") <= String(value));
    return this;
  }
  in(field, values) {
    this.calls.push({ table: this.table, field, count: values.length, values: [...values] });
    const set = new Set(values.map(String));
    this.rows = this.rows.filter((row) => set.has(String(row[field])));
    return this;
  }
  order(field, { ascending = true } = {}) {
    this.rows = this.rows.sort((a, b) => {
      const av = String(a[field] || "");
      const bv = String(b[field] || "");
      return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
    });
    return this;
  }
  range(start, end) {
    const next = new Query(this.table, this.rows, this.calls, this.error);
    next.rangeStart = start;
    next.rangeEnd = end;
    return next;
  }
  limit(count) { this.rows = this.rows.slice(0, count); return this; }
  maybeSingle() {
    return Promise.resolve({ data: this.error ? null : this.rows[0] || null, error: this.error });
  }
  then(resolve) {
    const rows = this.rangeStart == null ? this.rows : this.rows.slice(this.rangeStart, this.rangeEnd + 1);
    return Promise.resolve({ data: this.error ? null : rows, error: this.error }).then(resolve);
  }
}

test("recovery eligibility reads scale by bounded chunks and reuse scope within a sweep", async () => {
  const { getPostedTransactionsForTaxByIds } = await import("../src/services/tax/taxPostedTransaction.repository.js");
  const { withTaxSourceReadScope } = await import("../src/services/tax/taxSourceReadScope.js");
  const ids = Array.from({ length: 205 }, (_, i) => `txn-${i}`);
  const calls = [], reads = [];
  const db = makeSupabase({ business_profiles: [{ id: BUSINESS_ID }], bank_transactions: ids.map((id) => bankTxn({ id })), transaction_categorizations: ids.map((id) => cat({ transaction_id: id, status: "posted", qbo_txn_id: id })) }, calls);
  const from = db.from.bind(db);
  db.from = (table) => { reads.push(table); return from(table); };
  await withTaxSourceReadScope(async () => {
    const result = await getPostedTransactionsForTaxByIds({ supabase: db, businessId: BUSINESS_ID, transactionIds: ids });
    assert.equal(result.size, 205);
    assert.ok([...result.values()].every((row) => row.isEligible));
    await getPostedTransactionsForTaxByIds({ supabase: db, businessId: BUSINESS_ID, transactionIds: [] });
  });
  assert.equal(reads.filter((table) => table === "business_profiles").length, 0);
  assert.equal(reads.length, 15); // Tax year scope does not read the Books cutoff.
  assert.ok(calls.every((call) => call.count <= 50));
  assert.ok(calls.every((call) => encodeURIComponent(call.values.join(",")).length < 2500));
});

test("bulk source IDs respect an encoded URL budget and skip heavy payload projections", async () => {
  const { getPostedTransactionsForTaxByIds } = await import("../src/services/tax/taxPostedTransaction.repository.js");
  const calls = [], projections = [];
  const ids = Array.from({ length: 60 }, (_, i) => `${i}-${"long id ".repeat(12)}`);
  const db = makeSupabase({ business_profiles: [{ id: BUSINESS_ID }], bank_transactions: ids.map(id => bankTxn({id})) }, calls);
  const from = db.from.bind(db);
  db.from = (table) => {
    const query = from(table), select = query.select;
    query.select = function (columns) { projections.push({ table, columns }); return select.call(this, columns); };
    return query;
  };
  await getPostedTransactionsForTaxByIds({ supabase: db, businessId: BUSINESS_ID, transactionIds: ids });
  assert.ok(calls.length > 6, "encoded bytes split batches before the 50-ID count cap");
  assert.ok(calls.every((call) => new URLSearchParams({ transaction_id: `in.(${call.values.join(",")})` }).toString().length <= 2500));
  for (const { columns } of projections) assert.doesNotMatch(columns, /(?:^|,)(?:raw|location|counterparties|payload|response)(?:,|$)/);
});

test("small projected receipt account references preserve account fallback", async () => {
  const db = makeSupabase({ business_profiles: [{ id: BUSINESS_ID }], bank_transactions: [bankTxn({ id: "projected" })], transaction_categorizations: [], qbo_posted_transactions: [qbo({ transaction_id: "projected", payload: undefined, response: undefined, payload_account_ref: { value: "account-1", name: "Software", type: "Expense" } })] });
  const result = await getPostedTransactionForTax({ supabase: db, businessId: BUSINESS_ID, transactionId: "projected" });
  assert.equal(result.qboAccountId, "account-1");
  assert.equal(result.qboAccountName, "Software");
});

test("pagination hydrates detailed categorization metadata only for the selected page", async () => {
  const ids = Array.from({ length: 205 }, (_, i) => `paged-${i}`);
  const db = makeSupabase({ business_profiles: [{ id: BUSINESS_ID }], bank_transactions: ids.map((id) => bankTxn({ id })), transaction_categorizations: ids.map((id) => cat({ transaction_id: id, status: "posted", qbo_txn_id: id })) });
  const fullHydrationIds = [];
  const from = db.from.bind(db);
  db.from = (table) => {
    const query = from(table), select = query.select, inFilter = query.in;
    let detailed = false;
    query.select = function (columns) { detailed = table === "transaction_categorizations" && columns.split(",").includes("meta"); return select.call(this, columns); };
    query.in = function (field, values) { if (detailed) fullHydrationIds.push(...values); return inFilter.call(this, field, values); };
    return query;
  };
  const result = await listPostedTransactionsForTax({ supabase: db, businessId: BUSINESS_ID, taxYear: 2026, limit: 10, offset: 100 });
  assert.equal(result.rows.length, 10);
  assert.equal(result.counts.eligiblePosted, 205);
  assert.equal(fullHydrationIds.length, 10);
});

test("actual SDK requests obey ID-filter and complete-URL budgets for UUIDs and reserved identifiers", async () => {
  const { createClient } = await import("@supabase/supabase-js");
  const { getPostedTransactionsForTaxByIds } = await import("../src/services/tax/taxPostedTransaction.repository.js");
  const { TAX_ID_FILTER_BYTES, TAX_URL_BYTES } = await import("../src/services/tax/boundedPostgrestIds.js");
  let maximum = 0, maximumFilter = 0;
  let activeIds = [];
  const client = createClient("http://127.0.0.1:54321", "fixture", { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: async (input) => {
    const url = new URL(String(input));
    if (url.pathname.includes("/rpc/")) return new Response(JSON.stringify({ code: "PGRST202", message: "RPC not installed in compatibility fixture" }), { status: 404, headers: { "content-type": "application/json" } });
    maximum = Math.max(maximum, url.href.length);
    assert.ok(url.href.length <= TAX_URL_BYTES);
    for (const [key, value] of url.searchParams) if (value.startsWith("in.(")) {
      const length = new URLSearchParams({ [key]: value }).toString().length;
      maximumFilter = Math.max(maximumFilter, length);
      assert.ok(length <= TAX_ID_FILTER_BYTES);
    }
    const table = url.pathname.split("/").at(-1);
    const filter = url.searchParams.get("id") || url.searchParams.get("transaction_id");
    const selectedIds = activeIds.filter((id) => !filter || filter.includes(/[,()]/.test(id) ? JSON.stringify(id) : id));
    const data = table === "business_profiles" ? { bookkeeping_start_date: null }
      : table === "tax_transaction_bank_context" ? selectedIds.map((id) => bankTxn({ id }))
      : table === "transaction_categorizations" ? selectedIds.map((id) => cat({ transaction_id: id, status: "posted", qbo_txn_id: id })) : [];
    return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
  } } });
  for (const ids of [Array.from({ length: 205 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`), Array.from({ length: 100 }, (_, i) => `${i}-${"'(), ".repeat(20)}`)]) {
    activeIds = ids;
    await getPostedTransactionsForTaxByIds({ supabase: client, businessId: BUSINESS_ID, transactionIds: ids });
    const { getTaxClassificationSourceSnapshot } = await import("../src/services/tax/taxPostedTransaction.repository.js");
    const snapshot = await getTaxClassificationSourceSnapshot({ supabase: client, businessId: BUSINESS_ID, taxYear: 2026 });
    assert.equal(snapshot.candidateCount, ids.length);
  }
  console.info(`Actual URL maximum: ${maximum} bytes; ID filter maximum: ${maximumFilter} bytes`);
});

test("account cache identity includes environment and realm for duplicate account IDs", async () => {
  const db = makeSupabase({ business_profiles: [{ id: BUSINESS_ID }], bank_transactions: [bankTxn({ id: "realm-specific" })], transaction_categorizations: [cat({ transaction_id: "realm-specific", final_qbo_account_id: "same", final_qbo_account_name: null, suggested_qbo_account_name: null })], qbo_posted_transactions: [qbo({ transaction_id: "realm-specific", realm_id: "correct", qbo_env: "production" })], qbo_accounts_cache: [
    { business_id: BUSINESS_ID, realm_id: "correct", qbo_env: "production", qbo_account_id: "same", name: "Correct account", account_type: "Expense" },
    { business_id: BUSINESS_ID, realm_id: "other", qbo_env: "production", qbo_account_id: "same", name: "Wrong realm" },
    { business_id: BUSINESS_ID, realm_id: "correct", qbo_env: "sandbox", qbo_account_id: "same", name: "Wrong environment" },
  ] });
  const result = await getPostedTransactionForTax({ supabase: db, businessId: BUSINESS_ID, transactionId: "realm-specific" });
  assert.equal(result.qboAccountName, "Correct account");
});

test("narrow classification aliases preserve freshness, holding and unresolved metadata", async () => {
  const { listTaxClassificationFreshnessIndex } = await import("../src/services/tax/taxPostedTransaction.repository.js");
  const db = makeSupabase({ transaction_tax_classifications: [{
    transaction_id: "index-row", business_id: BUSINESS_ID, tax_year: 2026,
    source_qbo_account_name: "Durable name", meta_source_qbo_account_name: "Metadata fallback",
    meta_tax_classification_stale: true, meta_transaction_source_fingerprint: "original fingerprint",
    meta_tax_review_holding: true, tax_treatment_kind: "unclassified",
  }] });
  const [row] = await listTaxClassificationFreshnessIndex({ supabase: db, businessId: BUSINESS_ID, taxYear: 2026 });
  assert.equal(row.source_qbo_account_name, "Durable name");
  assert.equal(row.metadata.source_qbo_account_name, "Metadata fallback");
  assert.equal(row.metadata.tax_classification_stale, true);
  assert.equal(row.metadata.transaction_source_fingerprint, "original fingerprint");
  assert.equal(row.metadata.tax_review_holding, true);
  assert.equal(row.tax_treatment.type, "unclassified");
});

test("shared tax read scope reduces receipt and account reloads without changing paged tax results", async () => {
  const { withTaxSourceReadScope } = await import("../src/services/tax/taxSourceReadScope.js");
  const tables = { business_profiles: [{ id: BUSINESS_ID }],
    bank_transactions: [bankTxn({ id: "shared-a" }), bankTxn({ id: "shared-b" })],
    transaction_categorizations: [cat({ transaction_id: "shared-a" }), cat({ transaction_id: "shared-b" })],
    qbo_posted_transactions: [qbo({ transaction_id: "shared-a" }), qbo({ transaction_id: "shared-b" })] };
  const uncachedCalls = [], cachedCalls = [];
  const plain = makeSupabase(tables, uncachedCalls), shared = makeSupabase(tables, cachedCalls);
  const load = db => listPostedTransactionsForTax({ supabase: db, businessId: BUSINESS_ID, taxYear: 2026, limit: 1 });
  const expected = [await load(plain), await load(plain)];
  const actual = await withTaxSourceReadScope(async () => [await load(shared), await load(shared)]);
  assert.deepEqual(actual, expected);
  const reads = calls => calls.filter(call => call.table === "qbo_posted_transactions").length;
  assert.ok(reads(cachedCalls) < reads(uncachedCalls), `${reads(cachedCalls)} cached vs ${reads(uncachedCalls)} uncached receipt batches`);
});

test("recovery eligibility and forecast-source tax snapshots share the same categorization and receipt batches", async () => {
  const { withTaxSourceReadScope } = await import("../src/services/tax/taxSourceReadScope.js");
  const { getPostedTransactionsForTaxByIds, getTaxClassificationSourceSnapshot } = await import("../src/services/tax/taxPostedTransaction.repository.js");
  const tables = { business_profiles: [{ id: BUSINESS_ID }], bank_transactions: [bankTxn({ id: "recovery-a" })],
    transaction_categorizations: [cat({ transaction_id: "recovery-a" })], qbo_posted_transactions: [qbo({ transaction_id: "recovery-a" })] };
  const baselineCalls = [], sharedCalls = [];
  const baseline = makeSupabase(tables, baselineCalls), shared = makeSupabase(tables, sharedCalls);
  const read = async db => ({
    eligibility: await getPostedTransactionsForTaxByIds({ supabase: db, businessId: BUSINESS_ID, transactionIds: ["recovery-a"] }),
    snapshot: await getTaxClassificationSourceSnapshot({ supabase: db, businessId: BUSINESS_ID, taxYear: 2026 }),
  });
  const expected = await read(baseline);
  const actual = await withTaxSourceReadScope(() => read(shared));
  assert.deepEqual(actual, expected);
  for (const table of ["transaction_categorizations", "qbo_posted_transactions"]) {
    const count = calls => calls.filter(call => call.table === table).length;
    assert.ok(count(sharedCalls) < count(baselineCalls), `${table}: ${count(sharedCalls)} shared vs ${count(baselineCalls)} baseline`);
  }
});

test("server batch RPC preserves tax source output while combining 250 receipt/categorization reads into one call", async () => {
  const ids = Array.from({ length: 250 }, (_, index) => `bulk-${index}`);
  const tables = { business_profiles: [{ id: BUSINESS_ID }], bank_transactions: ids.map(id => bankTxn({ id })),
    transaction_categorizations: ids.map(id => cat({ transaction_id: id })), qbo_posted_transactions: ids.map(id => qbo({ transaction_id: id })) };
  const rpcCalls = [], fallbackCalls = [], fastCalls = [];
  const baseline = makeSupabase(tables, fallbackCalls), fast = makeSupabase(tables, fastCalls);
  fast.rpc = async (name, args) => {
    assert.equal(name, 'read_tax_posting_evidence');
    rpcCalls.push(args);
    return { data: { catRows: tables.transaction_categorizations.filter(row => args.p_ids.includes(row.transaction_id)),
      qboRows: tables.qbo_posted_transactions.filter(row => args.p_ids.includes(row.transaction_id)) } };
  };
  const load = db => listPostedTransactionsForTax({ supabase: db, businessId: BUSINESS_ID, taxYear: 2026, limit: 10 });
  assert.deepEqual(await load(fast), await load(baseline));
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].p_ids.length, 250);
  assert.equal(fastCalls.filter(call => call.table === 'qbo_posted_transactions').length, 0);
  assert.ok(fallbackCalls.filter(call => call.table === 'qbo_posted_transactions').length >= 5);
});


test("historical classification snapshot reuses normalized lines without bank evidence or detail rereads", async () => {
  const { getTaxClassificationSourceSnapshot } = await import("../src/services/tax/taxPostedTransaction.repository.js");
  const { normalizeTaxHistoryDocument } = await import("../src/services/tax/taxQboHistory.service.js");
  const rows = Array.from({length: 1400}, (_, i) => {
    const history = normalizeTaxHistoryDocument({ businessId: BUSINESS_ID, realmId: 'realm', entity: 'Purchase',
      document: { Id: String(i), TxnDate: '2026-03-15', Line: [{ Id: '1', Amount: 20, AccountBasedExpenseLineDetail: { AccountRef: {value:'software'} } }] },
      accounts: [{Id:'software', Name:'Software', AccountType:'Expense'}] })[0];
    return bankTxn({ ...history.bank_context, tax_history: history.bank_context.raw.tax_history });
  });
  const calls = [];
  const db = makeSupabase({ bank_transactions: rows }, calls);
  const from = db.from.bind(db); const reads = [];
  db.from = table => { reads.push(table); return from(table); };
  const snapshot = await getTaxClassificationSourceSnapshot({ supabase: db, businessId: BUSINESS_ID, taxYear: 2026 });
  assert.equal(snapshot.candidateCount, 1400);
  assert.equal(snapshot.rows.length, 1400);
  assert.ok(snapshot.rows.every(row => row.qboAccountId === 'software'));
  assert.equal(calls.filter(call => ['transaction_categorizations','qbo_posted_transactions'].includes(call.table)).length, 0);
  assert.equal(reads.filter(table => table === 'tax_transaction_bank_context').length, 1);
  assert.equal(reads.filter(table => ['transaction_categorizations','qbo_posted_transactions'].includes(table)).length, 0);
  reads.length = 0;
  const detail = await getPostedTransactionForTax({supabase:db,businessId:BUSINESS_ID,transactionId:rows[0].id});
  assert.equal(detail.qboAccountId, 'software');
  assert.equal(reads.filter(table => ['transaction_categorizations','qbo_posted_transactions'].includes(table)).length, 0);

});
