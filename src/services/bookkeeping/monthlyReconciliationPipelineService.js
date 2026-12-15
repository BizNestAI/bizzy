import { loadAllPipelineRows } from "./reconciliationPagination.js";
import { supabase } from "../supabaseAdmin.js";
import { sortMonthlyReconciliationRows } from "./reconciliationAuditSort.js";
import { removeSupersededPendingPlaidRows as removeSharedSupersededPendingPlaidRows } from "./pendingPlaidSupersession.js";
import { deriveQboPostingLifecycle } from "./qboPostingLifecycle.js";
import { formatPlaidAccountDisplayLabel } from "./postingTraceDisplay.js";
import {
  derivePipelineStatus,
} from "./reconciliationPipelineStatus.js";
import {
  deriveMonthlyReconciliationLifecycle,
  selectLatestQboPostingReceipt,
  summarizeMonthlyReconciliationLifecycle,
} from "./monthlyReconciliationLifecycle.js";

function normalizeMonthParts(value) {
  if (value && typeof value === "object") {
    const year = Number(value.year);
    const monthNumber = Number(value.month);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) return null;
    if (!Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12) return null;
    return { year, month: monthNumber };
  }
  const match = String(value || "").trim().match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/);
  if (!match) return null;
  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return null;
  if (!Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12) return null;
  return { year, month: monthNumber };
}

export function normalizeMonthInput(value) {
  const parts = normalizeMonthParts(value);
  if (!parts) return null;
  const monthKey = `${parts.year}-${String(parts.month).padStart(2, "0")}`;
  const startDate = new Date(Date.UTC(parts.year, parts.month - 1, 1)).toISOString().slice(0, 10);
  const endDateExclusive = new Date(Date.UTC(parts.year, parts.month, 1)).toISOString().slice(0, 10);
  return {
    year: parts.year,
    month: parts.month,
    monthKey,
    startDate,
    endDateExclusive,
  };
}

export function normalizeMonthKey(value) {
  return normalizeMonthInput(value)?.monthKey || null;
}

export function monthBounds(month) {
  const normalized = normalizeMonthInput(month);
  if (!normalized) throw new Error("invalid_month");
  return [normalized.startDate, normalized.endDateExclusive];
}

function normalizeAccountName(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function toDateString(value) {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

async function safeRows(factory, label = "Monthly reconciliation pipeline query") {
  try {
    const { data, error } = await factory();
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  } catch (e) {
    const message = `${label} could not be loaded: ${e?.message || e}`;
    console.warn("[monthly-reconciliation-pipeline] read skipped", message);
    const rows = [];
    Object.defineProperty(rows, "__evidence_error", {
      value: message,
      enumerable: false,
    });
    return rows;
  }
}

async function loadPipelineRowsByIds(ids, factory) {
  const rows = [];
  for (let offset = 0; offset < ids.length; offset += 200) {
    rows.push(...await loadAllPipelineRows(() => factory(ids.slice(offset, offset + 200))));
  }
  return rows;
}

export function removeSupersededPendingPlaidRows(rows = []) {
  return removeSharedSupersededPendingPlaidRows(rows);
}

async function loadBookkeepingStartDate(businessId) {
  const { data, error } = await supabase.from("business_profiles")
    .select("bookkeeping_start_date").eq("id", businessId).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("reconciliation_business_scope_unavailable");
  return data.bookkeeping_start_date || null;
}

export async function loadAuthoritativeMonthlyPlaidTransactions(businessId, start, end) {
  return loadScopedMonthlyPlaidTransactions(businessId, start, end, await loadBookkeepingStartDate(businessId));
}

async function loadScopedMonthlyPlaidTransactions(businessId, start, end, bookkeepingStartDate) {
  const effectiveStart = bookkeepingStartDate && bookkeepingStartDate > start ? bookkeepingStartDate : start;
  if (effectiveStart >= end) return [];
  const rows = await loadAllPipelineRows(() =>
    supabase
      .from("bank_transactions")
      .select("id,plaid_account_id,plaid_transaction_id,pending_transaction_id,date,name,merchant_name,counterparty_name,amount,signed_amount,direction,pending,is_archived")
      .eq("business_id", businessId)
      .eq("is_archived", false)
      .not("plaid_transaction_id", "is", null)
      .not("plaid_account_id", "is", null)
      .gte("date", effectiveStart)
      .lt("date", end)
      .order("date", { ascending: true }).order("id", { ascending: true }),
    "Authoritative monthly Plaid transactions"
  );
  return removeSupersededPendingPlaidRows(rows);
}

async function loadPlaidAccountLabels(businessId, plaidAccountIds = []) {
  const ids = Array.from(new Set((plaidAccountIds || []).filter(Boolean).map(String)));
  if (!businessId || !ids.length) return new Map();

  const accountRows = await safeRows(() =>
    supabase
      .from("plaid_accounts")
      .select("plaid_account_id,plaid_item_id,name,official_name,mask,type,subtype,is_active")
      .eq("business_id", businessId)
      .in("plaid_account_id", ids),
    "Monthly reconciliation Plaid accounts"
  );
  const itemIds = Array.from(new Set((accountRows || []).map((row) => row.plaid_item_id).filter(Boolean)));
  const itemRows = itemIds.length
    ? await loadPipelineRowsByIds(itemIds, (batch) =>
        supabase
          .from("plaid_items")
          .select("plaid_item_id,institution_name")
          .eq("business_id", businessId)
          .in("plaid_item_id", batch).order("plaid_item_id"),
        "Monthly reconciliation Plaid items"
      )
    : [];
  const institutionByItemId = new Map((itemRows || []).map((row) => [String(row.plaid_item_id), row.institution_name || null]));
  return new Map((accountRows || []).map((row) => [
    String(row.plaid_account_id),
    formatPlaidAccountDisplayLabel({
      ...row,
      institution_name: institutionByItemId.get(String(row.plaid_item_id)) || null,
    }),
  ]));
}

async function loadReconciliationItemsForMonthlyPipeline(businessId, month, transactionIds = []) {
  const ids = Array.from(new Set((transactionIds || []).filter(Boolean).map(String)));
  if (!businessId || !ids.length) return new Map();
  const [start, end] = monthBounds(month);
  const runs = await safeRows(() =>
    supabase
      .from("reconciliation_runs")
      .select("id,period_start,last_checked_at,created_at")
      .eq("business_id", businessId)
      .or(`period_start.gte.${start},last_checked_at.gte.${start},created_at.gte.${start}`)
      .order("last_checked_at", { ascending: false, nullsLast: true })
      .limit(5),
    "Monthly reconciliation runs"
  );
  const run = runs.find((item) => {
    const periodStart = toDateString(item.period_start || item.created_at || item.last_checked_at);
    return !periodStart || periodStart < end;
  }) || runs[0] || null;
  if (!run?.id) return new Map();

  const items = await loadPipelineRowsByIds(ids, (batch) =>
    supabase
      .from("reconciliation_items")
      .select("id,bank_transaction_id,status,note,details,qbo_txn_id,qbo_txn_type,reconciled_at,posted_at")
      .eq("business_id", businessId)
      .eq("run_id", run.id)
      .in("bank_transaction_id", batch).order("id"),
    "Monthly reconciliation items"
  );
  return new Map((items || []).filter((row) => row.bank_transaction_id).map((row) => [String(row.bank_transaction_id), row]));
}

async function loadQboPostingReceiptsForMonthlyPipeline(businessId, transactionIds = []) {
  const ids = Array.from(new Set((transactionIds || []).filter(Boolean).map(String)));
  if (!businessId || !ids.length) return new Map();
  const receipts = await loadPipelineRowsByIds(ids, (batch) =>
    supabase
      .from("qbo_posted_transactions")
      .select("id,transaction_id,status,qbo_txn_id,qbo_txn_type,posted_at,created_at,updated_at")
      .eq("business_id", businessId)
      .in("transaction_id", batch).order("id"),
    "Monthly reconciliation QBO posting receipts"
  );
  const receiptRowsByTxn = new Map();
  for (const receipt of receipts || []) {
    if (!receipt?.transaction_id) continue;
    const key = String(receipt.transaction_id);
    const existing = receiptRowsByTxn.get(key) || [];
    existing.push(receipt);
    receiptRowsByTxn.set(key, existing);
  }
  return new Map(Array.from(receiptRowsByTxn.entries()).map(([transactionId, rows]) => [
    transactionId,
    selectLatestQboPostingReceipt(rows),
  ]));
}

export function buildMonthlyPipelineRow({
  row,
  cat = {},
  plaidAccountLabels = new Map(),
  accountById = new Map(),
  accountByName = new Map(),
  reconciliationItem = null,
  qboPostingReceipt = null,
} = {}) {
  const accountId = cat.final_qbo_account_id || cat.suggested_qbo_account_id || null;
  const accountName = cat.final_qbo_account_name || cat.suggested_qbo_account_name || "Uncategorized";
  const chartAccount = accountId ? accountById.get(String(accountId)) : accountByName.get(normalizeAccountName(accountName));
  const qboSyncStatus = deriveQboPostingLifecycle(cat);
  const pipelineStatus = derivePipelineStatus({
    bank: row,
    cat,
    reconciliationItem,
  });
  const monthlyLifecycle = deriveMonthlyReconciliationLifecycle({
    bank: row,
    cat,
    reconciliationItem,
    qboPostingReceipt,
  });
  const amount = Number(row.signed_amount ?? row.amount ?? 0);
  return {
    id: `recon-${row.id}`,
    transaction_id: row.id,
    bank_transaction_id: row.id,
    plaid_transaction_id: row.plaid_transaction_id || null,
    plaid_date: row.date,
    txn_date: row.date,
    payee: row.counterparty_name || row.merchant_name || row.name || "",
    merchant: row.counterparty_name || row.merchant_name || "",
    description: row.name || "",
    amount: Number.isFinite(amount) ? amount : 0,
    direction: row.direction || (Number(amount) < 0 ? "outflow" : Number(amount) > 0 ? "inflow" : null),
    plaid_account_id: row.plaid_account_id || null,
    bank_account: plaidAccountLabels.get(String(row.plaid_account_id)) || "Financial account",
    bizzi_gl_account: chartAccount?.name || accountName || "Uncategorized",
    category_name: chartAccount?.name || accountName || "Uncategorized",
    qbo_txn_id: cat.qbo_txn_id || null,
    qbo_txn_type: cat.qbo_txn_type || null,
    qbo_lifecycle_status: qboSyncStatus,
    qbo_sync_status: qboSyncStatus,
    reconciliation_item_status: reconciliationItem?.status || null,
    primary_outcome: monthlyLifecycle.key,
    monthly_lifecycle: monthlyLifecycle,
    monthly_lifecycle_key: monthlyLifecycle.key,
    monthly_lifecycle_label: monthlyLifecycle.label,
    monthly_lifecycle_detail: monthlyLifecycle.detail || null,
    pipeline_status: pipelineStatus,
    pipeline_status_key: pipelineStatus.key,
    pipeline_status_label: pipelineStatus.label,
    pipeline_exception_detail: pipelineStatus.exception_reason || null,
    status: monthlyLifecycle.key,
    details: {
      monthly_lifecycle: monthlyLifecycle,
      pipeline_status: pipelineStatus,
      pending: row.pending === true,
      reconciliation_item_status: reconciliationItem?.status || null,
      reconciliation_item_id: reconciliationItem?.id || null,
      qbo_lifecycle_status: qboSyncStatus,
      qbo_posting_receipt_id: qboPostingReceipt?.id || null,
    },
  };
}

function applyPipelineFilters(rows = [], opts = {}) {
  let filtered = rows;
  if (opts.plaid_account_id) {
    filtered = filtered.filter((row) => String(row.plaid_account_id || "") === String(opts.plaid_account_id));
  }
  if (opts.status && opts.status !== "all") {
    const statusSet = new Set(String(opts.status).split(",").map((item) => item.trim()).filter(Boolean));
    filtered = filtered.filter((row) => statusSet.has(row.monthly_lifecycle_key));
  }
  const search = String(opts.search || "").trim().toLowerCase();
  if (search) {
    filtered = filtered.filter((row) =>
      [row.payee, row.merchant, row.description, row.bizzi_gl_account, row.bank_account]
        .some((value) => String(value || "").toLowerCase().includes(search))
    );
  }
  return filtered;
}

export async function loadMonthlyReconciliationPipeline(businessId, opts = {}) {
  if (opts.evidenceOnly) return loadMonthlyWorkflowEvidence(businessId, opts);
  return loadScopedMonthlyReconciliationPipeline(businessId, opts, await loadBookkeepingStartDate(businessId));
}

async function loadScopedMonthlyReconciliationPipeline(businessId, opts, bookkeepingStartDate) {
  const month = normalizeMonthKey(opts.month || (opts.date_from ? String(opts.date_from).slice(0, 7) : new Date().toISOString().slice(0, 7)));
  if (!month) throw new Error("invalid_month");
  const [start, end] = opts.date_from && opts.date_to
    ? [opts.date_from, opts.date_to]
    : monthBounds(month);
  const canonicalRows = await loadScopedMonthlyPlaidTransactions(businessId, start, end, bookkeepingStartDate);
  const transactionIds = canonicalRows.map((row) => row.id).filter(Boolean);
  const catRows = transactionIds.length
    ? await loadPipelineRowsByIds(transactionIds, (batch) =>
        supabase
          .from("transaction_categorizations")
          .select("transaction_id,status,suggested_qbo_account_id,suggested_qbo_account_name,suggested_canonical_account_key,final_qbo_account_id,final_qbo_account_name,final_canonical_account_key,qbo_txn_id,qbo_txn_type,posted_at,post_after,confidence,reason,post_error,meta,last_post_attempt_at")
          .eq("business_id", businessId)
          .in("transaction_id", batch).order("transaction_id"),
        "Monthly reconciliation categorizations"
      )
    : [];
  const catByTxn = new Map(catRows.map((row) => [row.transaction_id, row]));
  const plaidAccountLabels = await loadPlaidAccountLabels(
    businessId,
    canonicalRows.map((row) => row.plaid_account_id).filter(Boolean)
  );
  const reconciliationItemByTxn = await loadReconciliationItemsForMonthlyPipeline(businessId, month, transactionIds);
  const qboPostingReceiptByTxn = await loadQboPostingReceiptsForMonthlyPipeline(businessId, transactionIds);
  const accountById = opts.accountById || new Map();
  const accountByName = opts.accountByName || new Map();
  const rows = canonicalRows
    .slice()
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))
    .map((row) => buildMonthlyPipelineRow({
      row,
      cat: catByTxn.get(row.id) || {},
      plaidAccountLabels,
      accountById,
      accountByName,
      reconciliationItem: reconciliationItemByTxn.get(String(row.id)) || null,
      qboPostingReceipt: qboPostingReceiptByTxn.get(String(row.id)) || null,
    }));
  const totals = summarizeMonthlyReconciliationLifecycle(rows);
  const filteredRows = sortMonthlyReconciliationRows(
    applyPipelineFilters(rows, opts),
    opts.sort_by,
    opts.sort_direction
  );
  const offset = Math.max(0, Number(opts.offset || 0));
  const limit = Number(opts.limit || 0);
  const pagedRows = limit > 0 ? filteredRows.slice(offset, offset + limit) : filteredRows;
  return {
    month,
    start,
    end,
    rows: pagedRows,
    all_rows: rows,
    total: filteredRows.length,
    totals,
    source_contract: {
      source_tables: ["bank_transactions", "transaction_categorizations", "qbo_posted_transactions", "reconciliation_items"],
      population_basis: "canonical active Plaid-backed bank_transactions for selected month",
      status_basis: "Server-owned monthly lifecycle projection over Plaid, Bizzi workflow, durable QBO posting receipts, and reconciliation evidence",
      statement_reconciliation_basis: "Not inferred from posted or matched lifecycle outcomes.",
      bookkeeping_start_date: bookkeepingStartDate,
      effective_start_date: bookkeepingStartDate && bookkeepingStartDate > start ? bookkeepingStartDate : start,
    },
  };
}

export async function loadAvailableMonthlyReconciliationPeriods(businessId, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit || 6), 1), 60);
  const bookkeepingStartDate = await loadBookkeepingStartDate(businessId);
  const rows = await loadAllPipelineRows(() => {
    let query = supabase
      .from("bank_transactions")
      .select("id,plaid_account_id,plaid_transaction_id,pending_transaction_id,date,pending,is_archived")
      .eq("business_id", businessId)
      .eq("is_archived", false)
      .not("plaid_transaction_id", "is", null)
      .not("plaid_account_id", "is", null)
      .order("date", { ascending: false }).order("id", { ascending: false });
    if (bookkeepingStartDate) query = query.gte("date", bookkeepingStartDate);
    return query;
  },
    "Available monthly reconciliation periods"
  );
  const canonicalRows = removeSupersededPendingPlaidRows(rows);
  const countsByMonth = new Map();
  for (const row of canonicalRows) {
    const month = normalizeMonthKey(String(row.date || "").slice(0, 7));
    if (!month) continue;
    countsByMonth.set(month, (countsByMonth.get(month) || 0) + 1);
  }
  const before = normalizeMonthKey(opts.before);
  const availableMonths = Array.from(countsByMonth.keys()).sort((a, b) => b.localeCompare(a))
    .filter((month) => !before || month < before);
  const months = availableMonths.slice(0, limit);
  const includePipelineTotals = opts.includePipelineTotals !== false;
  const periods = [];
  for (const month of months) {
    let totals = { plaid_transactions_count: countsByMonth.get(month) || 0 };
    if (includePipelineTotals) {
      const pipeline = await loadScopedMonthlyReconciliationPipeline(businessId, { month }, bookkeepingStartDate);
      totals = pipeline.totals;
    }
    const [start, end] = monthBounds(month);
    periods.push({
      id: `month:${month}`,
      run_id: `month:${month}`,
      period_key: month,
      period_start: start,
      period_end: new Date(Date.parse(`${end}T00:00:00.000Z`) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      status: "pipeline",
      overall_status: "pipeline",
      last_checked_at: null,
      counts: {
        total_seen: totals.plaid_transactions_count || 0,
        needs_review_count: totals.needs_review_count || 0,
        pending_count: totals.pending_count || 0,
        handled_waiting_count: totals.handled_waiting_count || 0,
        scheduled_count: totals.scheduled_count || 0,
        posting_in_progress_count: totals.posting_in_progress_count || 0,
        posted_by_bizzi_count: totals.posted_by_bizzi_count || 0,
        matched_existing_qbo_count: totals.matched_existing_qbo_count || 0,
        matched_transfer_or_card_payment_count: totals.matched_transfer_or_card_payment_count || 0,
        excluded_count: totals.excluded_count || 0,
        failed_post_count: totals.posting_failed_count || 0,
        ambiguous_count: totals.ambiguous_count || 0,
        conservation_ok: totals.conservation_ok === true,
        // Deprecated compatibility fields for older callers. The customer
        // Reconciliations UI uses the explicit lifecycle counts above.
        handled_not_posted_count: totals.handled_waiting_count || 0,
        matched_count: totals.posted_by_bizzi_count || 0,
        exceptions_count: totals.ambiguous_count || 0,
        duplicate_in_qbo_count: 0,
        missing_in_qbo_count: 0,
      },
      pipeline_totals: totals,
      source_contract: {
        population_basis: "canonical active Plaid-backed bank_transactions for selected month",
        bookkeeping_start_date: bookkeepingStartDate,
      },
    });
  }
  periods.has_more = availableMonths.length > limit;
  return periods;
}

export default {
  loadAuthoritativeMonthlyPlaidTransactions,
  loadAvailableMonthlyReconciliationPeriods,
  loadMonthlyReconciliationPipeline,
  monthBounds,
  normalizeMonthInput,
  normalizeMonthKey,
  removeSupersededPendingPlaidRows,
  buildMonthlyPipelineRow,
};

// Chat-only bounded read. The existing UI path above deliberately stays unchanged.
export const MONTHLY_WORKFLOW_ROW_BUDGET = 200;
async function requiredEvidenceRows(query) {
  const { data, error, count } = await query.limit(MONTHLY_WORKFLOW_ROW_BUDGET + 1);
  if (error) throw error;
  if (!Array.isArray(data) || !Number.isSafeInteger(count) || count !== data.length || count > MONTHLY_WORKFLOW_ROW_BUDGET) {
    throw new Error("monthly_workflow_evidence_truncated");
  }
  return data;
}
async function loadMonthlyWorkflowEvidence(businessId, opts) {
  const { db = supabase, date_from: start, date_to: end, plaidEnv, qboEnv, realmId } = opts;
  if (!businessId || !start || !end || !plaidEnv || !qboEnv || !realmId) throw new Error("monthly_workflow_scope_required");
  const startedAt = new Date().toISOString();
  const banks = await requiredEvidenceRows(db.from("bank_transactions")
    .select("id,plaid_account_id,plaid_transaction_id,pending_transaction_id,date,pending,is_archived,archived_reason,accounting_review_required,accounting_review_reason,pending_resolution_state", { count: "exact" })
    .eq("business_id", businessId).eq("plaid_env", plaidEnv).eq("is_archived", false)
    .not("plaid_transaction_id", "is", null).not("plaid_account_id", "is", null)
    .gte("date", start).lt("date", end));
  if (banks.some(row => row.archived_reason || row.accounting_review_required || row.pending_resolution_state === "promoted_to_settled" || typeof row.pending !== "boolean")) {
    throw new Error("monthly_workflow_population_unverified");
  }
  const ids = banks.map(row => row.id);
  let cats = [], receipts = [];
  if (ids.length) {
    cats = await requiredEvidenceRows(db.from("transaction_categorizations")
      .select("transaction_id,status,review_status,posting_status,qbo_txn_id,posted_at,post_after,post_error,last_post_attempt_at,excluded_at,accounting_review_required,meta", { count: "exact" })
      .eq("business_id", businessId).in("transaction_id", ids));
    receipts = await requiredEvidenceRows(db.from("qbo_posted_transactions")
      .select("id,transaction_id,status,qbo_txn_id,posted_at,updated_at,qbo_env,realm_id", { count: "exact" })
      .eq("business_id", businessId).eq("qbo_env", qboEnv).eq("realm_id", realmId).in("transaction_id", ids));
  }
  let reconciliationItems = [];
  if (ids.length) {
    const { data: runs, error } = await db.from("reconciliation_runs")
      .select("id").eq("business_id", businessId).eq("period_start", `${start.slice(0, 7)}-01`)
      .order("last_checked_at", { ascending: false }).limit(1);
    if (error) throw error;
    if (!Array.isArray(runs)) throw new Error("monthly_workflow_runs_unavailable");
    if (runs[0]) reconciliationItems = await requiredEvidenceRows(db.from("reconciliation_items")
      .select("bank_transaction_id,status,note,details,reconciled_at", { count: "exact" })
      .eq("business_id", businessId).eq("run_id", runs[0].id).in("bank_transaction_id", ids));
  }
  const reconciliationById = new Map(reconciliationItems.map(row => [row.bank_transaction_id, row]));
  if (reconciliationById.size !== reconciliationItems.length) throw new Error("monthly_workflow_duplicate_reconciliation");
  const pendingIds = banks.filter(row => row.pending).map(row => row.plaid_transaction_id);
  let replacements = [];
  if (pendingIds.length) {
    // No date filter: a settled replacement can belong to the next month.
    replacements = await requiredEvidenceRows(db.from("bank_transactions")
      .select("pending_transaction_id", { count: "exact" }).eq("business_id", businessId)
      .eq("plaid_env", plaidEnv).eq("is_archived", false).eq("pending", false).in("pending_transaction_id", pendingIds));
  }
  const replaced = new Set(replacements.map(row => row.pending_transaction_id));
  const catById = new Map(cats.map(row => [row.transaction_id, row]));
  const receiptById = new Map(receipts.map(row => [row.transaction_id, row]));
  if (catById.size !== cats.length || receiptById.size !== receipts.length || new Set(ids).size !== ids.length) throw new Error("monthly_workflow_duplicate_evidence");
  const rows = banks.filter(row => !row.pending || !replaced.has(row.plaid_transaction_id)).map(bank => {
    const cat = catById.get(bank.id) || {};
    const receipt = receiptById.get(bank.id);
    if (cat.accounting_review_required || cat.meta?.possible_qbo_duplicate || cat.meta?.duplicate_risk ||
        (!bank.pending && cat.meta?.pending) || ((cat.excluded_at || cat.status === "excluded" || cat.status === "ignored" || cat.meta?.excluded_at || cat.meta?.excluded) && receipt?.status === "posted")) {
      throw new Error("monthly_workflow_conflicting_evidence");
    }
    let lifecycle = deriveMonthlyReconciliationLifecycle({ bank, cat, qboPostingReceipt: receipt,
      // Provisional activity stays separate even when an old run noted an exception.
      reconciliationItem: bank.pending ? null : reconciliationById.get(bank.id) });
    // A workflow match is not a posting receipt. Keep uncertainty in the existing
    // ambiguous bucket. Existing-QBO matches retain their workflow meaning;
    // this disclosure makes no representation certification.
    if (lifecycle.key === "matched_transfer_or_card_payment" ||
        (!bank.pending && receipt && ["pending", "processing", "unknown"].includes(receipt.status))) {
      lifecycle = { key: "ambiguous" };
    }
    return { monthly_lifecycle: lifecycle };
  });
  const totals = summarizeMonthlyReconciliationLifecycle(rows);
  return { totals, started_at: startedAt, observed_at: new Date().toISOString() };
}
