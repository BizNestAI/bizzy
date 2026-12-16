/* global global */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

global.window = {
  __VITE: {
    VITE_SUPABASE_URL: "https://example.supabase.co",
    VITE_SUPABASE_ANON_KEY: "anon-key",
  },
  location: { hostname: "localhost" },
  localStorage: {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  },
};

const authMod = await import("../src/services/api/authenticatedFetch.js");
const taxClient = await import("../src/services/tax/taxApiClient.js");
const normalizer = await import("../src/services/tax/normalizeTaxOverview.js");

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status || 200,
    headers: { "content-type": "application/json", ...(init.headers || {}) },
  });
}

function workspaceResponse(businessId = "business-1", year = 2026) {
  return {
    ok: true,
    data: {
      state: "complete",
      projectionVersion: "tax-workspace-v2",
      projection: {
        projectionVersion: "tax-workspace-v2",
        canonicalBusinessId: businessId,
        taxYear: year,
        estimatedDeductibleAmount: 10,
        evaluatedTransactionCount: 1,
        matrixIncludedCount: 1,
        outsideDeductionsCount: 0,
        treatmentCounts: { estimated: 1, reviewed: 0, needs_input: 0 },
        questionMembershipSum: 0,
        questionCoveredUniqueCount: 0,
        questionMembershipOverlapCount: 0,
        questionGroups: [],
        matrix: [{ transactionCount: 1, months: { [`${year}-01`]: { transactionCount: 1 } } }],
      },
    },
  };
}

test("authenticatedFetch uses Supabase session token and does not scan localStorage", async () => {
  const calls = [];
  global.localStorage = new Proxy({}, {
    get() {
      throw new Error("localStorage scanned");
    },
  });
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "session-token" } } }) } },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ ok: true, data: { ok: 1 } });
    },
  });

  const result = await authMod.authenticatedFetch("/api/tax/overview");
  assert.deepEqual(result, { ok: true, data: { ok: 1 } });
  assert.equal(calls[0].url, "https://api.example.test/api/tax/overview");
  assert.equal(calls[0].init.headers.get("Authorization"), "Bearer session-token");
});

test("authenticatedFetch parses canonical and transitional errors without token leakage", async () => {
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "secret-token" } } }) } },
    fetchImpl: async () => jsonResponse({
      ok: false,
      error: { code: "bad_tax_request", message: "Bearer secret-token should hide", details: { field: "year" } },
    }, { status: 422, headers: { "x-request-id": "req-1" } }),
  });
  await assert.rejects(
    () => authMod.authenticatedFetch("/api/tax/overview"),
    (err) => {
      assert.equal(err.code, "bad_tax_request");
      assert.equal(err.status, 422);
      assert.equal(err.requestId, "req-1");
      assert.equal(err.message.includes("secret-token"), false);
      return true;
    }
  );

  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: null } }) } },
    fetchImpl: async () => jsonResponse({ ok: false, error: "missing_business_id", message: "businessId required" }, { status: 400 }),
  });
  await assert.rejects(
    () => authMod.authenticatedFetch("/api/tax/overview"),
    (err) => {
      assert.equal(err.code, "missing_business_id");
      assert.equal(err.message, "businessId required");
      return true;
    }
  );
});

test("authenticatedFetch retains a successful server request id for safe client diagnostics", async () => {
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: null } }) } },
    fetchImpl: async () => jsonResponse({ ok: true, data: { rows: [] } }, { headers: { "x-request-id": "tax-request-42" } }),
  });
  const result = await authMod.authenticatedFetch("/api/tax/deductions/transactions");
  assert.equal(result.requestId, "tax-request-42");
  assert.deepEqual(result.data, { rows: [] });
});

test("grouped Tax preview uses the canonical POST route and rejects route 404 as technical failure", async () => {
  const calls = [];
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "session-token" } } }) } },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ ok: false, error: `Not found: ${init.method} /api/tax/deduction-decisions/preview` }, {
        status: 404,
        headers: { "x-request-id": "preview-route-404" },
      });
    },
  });
  await assert.rejects(
    () => taxClient.previewGroupedTaxDeductionDecision({ businessId: "business-1", year: 2026, groupId: "decision:meals", projectionId: "projection-p2", sourceFingerprint: "fingerprint-p2" }),
    (error) => error.status === 404 && error.requestId === "preview-route-404" && error.code !== "grouped_decision_group_not_found",
  );
  assert.equal(calls[0].url, "https://api.example.test/api/tax/deduction-decisions/preview?businessId=business-1&year=2026");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    businessId: "business-1",
    year: 2026,
    groupId: "decision:meals",
    projectionId: "projection-p2",
    sourceFingerprint: "fingerprint-p2",
  });
});

test("grouped Tax preview has a bounded timeout and preserves parent abort semantics", async () => {
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: null } }) } },
    fetchImpl: async (_url, init) => new Promise((resolve, reject) => {
      const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (init.signal.aborted) abort();
      else init.signal.addEventListener("abort", abort, { once: true });
    }),
  });
  await assert.rejects(
    () => taxClient.previewGroupedTaxDeductionDecision({ businessId: "business-1", year: 2026, groupId: "decision:gas", timeoutMs: 5 }),
    (error) => error.code === "grouped_decision_preview_timeout" && error.retryable === true,
  );

  const controller = new AbortController();
  const pending = taxClient.previewGroupedTaxDeductionDecision({ businessId: "business-1", year: 2026, groupId: "decision:gas", signal: controller.signal, timeoutMs: 100 });
  controller.abort();
  await assert.rejects(pending, (error) => error.code === "request_aborted");
});

test("grouped Tax preview accepts only the matching versioned server scope", async () => {
  let data = {
    previewVersion: "tax-grouped-decision-preview-v1",
    previewId: "preview-1",
    canonicalBusinessId: "business-1",
    taxYear: 2026,
    groupId: "decision:meals",
    actionableCount: 1,
    grossAmountCents: 1000,
    transactions: [{
      transactionId: "txn-1", date: "2026-11-01", signedAmount: 10,
      qboAccountId: "qbo-meals", taxCategory: "business_meals",
    }],
    proposedTreatment: { type: "business_meals_business_purpose_confirmed" },
  };
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: null } }) } },
    fetchImpl: async () => jsonResponse({ ok: true, data }, { headers: { "x-request-id": "preview-contract" } }),
  });
  const preview = await taxClient.previewGroupedTaxDeductionDecision({ businessId: "business-1", year: 2026, groupId: "decision:meals" });
  assert.equal(preview.previewId, "preview-1");

  data = { ...data, previewVersion: undefined };
  await assert.rejects(
    () => taxClient.previewGroupedTaxDeductionDecision({ businessId: "business-1", year: 2026, groupId: "decision:meals" }),
    (error) => error.code === "tax_grouped_preview_contract_mismatch" && error.requestId === "preview-contract",
  );
});

test("deductions overview client accepts the current deployment contract and rejects the old shape", async () => {
  const businessId = "11111111-1111-4111-8111-111111111111";
  const current = {
    ok: true,
    data: {
      totals: { estimatedDeductibleAmount: 8524 },
      categories: [],
      projection: {
        projectionId: "projection-1",
        projectionVersion: "tax-deductions-overview-v1",
        canonicalBusinessId: businessId,
        taxYear: 2026,
        refreshedAt: "2026-10-23T12:00:00.000Z",
        estimatedDeductibleAmount: 8524,
        evaluatedTransactionCount: 713,
        matrixIncludedCount: 689,
        outsideDeductionsCount: 24,
        questionsForYouGroupCount: 8,
      },
    },
  };
  let response = current;
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "session-token" } } }) } },
    fetchImpl: async () => jsonResponse(response, { headers: { "x-request-id": "overview-request" } }),
  });
  taxClient.clearTaxApiCache();
  const overview = await taxClient.getTaxDeductionsOverview({ businessId, year: 2026 });
  assert.equal(overview.projection.estimatedDeductibleAmount, 8524);

  response = { ok: true, data: { totals: { estimatedDeductibleAmount: 8524 }, categories: [] } };
  await assert.rejects(
    () => taxClient.getTaxDeductionsOverview({ businessId, year: 2026, refresh: true }),
    (error) => error.code === "tax_deductions_overview_version_mismatch" && error.requestId === "overview-request"
  );
  assert.equal(taxClient.getCachedTaxDeductionsOverview({ businessId, year: 2026 })?.value?.projection?.projectionId, "projection-1");
});

test("authenticatedFetch supports AbortSignal and blob exports", async () => {
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: null } }) } },
    fetchImpl: async (_url, init) => {
      if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
      return new Response(new Blob(["a,b\n1,2"]), {
        status: 200,
        headers: {
          "content-type": "text/csv",
          "content-disposition": "attachment; filename=\"deductions.csv\"",
        },
      });
    },
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => authMod.authenticatedFetch("/api/tax/overview", { signal: controller.signal }), { code: "request_aborted" });

  const result = await authMod.authenticatedFetch("/api/tax/deductions/export", { responseType: "blob" });
  assert.equal(result.filename, "deductions.csv");
  assert.equal(result.contentType, "text/csv");
  assert.equal(await result.blob.text(), "a,b\n1,2");
});

test("a caller abort cannot poison a remounted tax-workspace-v2 read", async () => {
  let release;
  let fetchCount = 0;
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "session-token" } } }) } },
    fetchImpl: async () => {
      fetchCount += 1;
      await new Promise((resolve) => { release = resolve; });
      return jsonResponse(workspaceResponse());
    },
  });
  taxClient.clearTaxApiCache();

  const firstController = new AbortController();
  const firstMount = taxClient.getTaxWorkspace({ businessId: "business-1", year: 2026, signal: firstController.signal });
  await new Promise((resolve) => setTimeout(resolve, 0));
  firstController.abort();
  const remount = taxClient.getTaxWorkspace({ businessId: "business-1", year: 2026 });
  release();

  await assert.rejects(firstMount, (error) => error.code === "request_aborted");
  const workspace = await remount;
  assert.equal(workspace.projection.projectionVersion, "tax-workspace-v2");
  assert.equal(fetchCount, 1);
});

test("a direct-route workspace read waits for delayed session hydration and then settles", async () => {
  let releaseSession;
  let fetchCount = 0;
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: {
      auth: {
        getSession: () => new Promise((resolve) => { releaseSession = () => resolve({ data: { session: { access_token: "session-token" } } }); }),
      },
    },
    fetchImpl: async () => {
      fetchCount += 1;
      return jsonResponse(workspaceResponse());
    },
  });
  taxClient.clearTaxApiCache();

  const directRoute = taxClient.getTaxWorkspace({ businessId: "business-1", year: 2026 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetchCount, 0);
  releaseSession();

  const workspace = await directRoute;
  assert.equal(workspace.projection.canonicalBusinessId, "business-1");
  assert.equal(fetchCount, 1);
});

test("a rejected tax workspace read is removed before a successful Retry", async () => {
  let fetchCount = 0;
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "session-token" } } }) } },
    fetchImpl: async () => {
      fetchCount += 1;
      if (fetchCount === 1) throw new Error("temporary network failure");
      return jsonResponse(workspaceResponse());
    },
  });
  taxClient.clearTaxApiCache();

  await assert.rejects(
    () => taxClient.getTaxWorkspace({ businessId: "business-1", year: 2026 }),
    (error) => error.code === "network_error"
  );
  const retried = await taxClient.getTaxWorkspace({ businessId: "business-1", year: 2026, refresh: true });

  assert.equal(retried.projection.matrixIncludedCount, 1);
  assert.equal(fetchCount, 2);
});

test("tax client serializes overview query and validates include values", async () => {
  const calls = [];
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "t" } } }) } },
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse({
        ok: true,
        data: {
          meta: { taxYear: 2026, status: "completed" },
          readiness: { status: "ready" },
          summary: { projectedTotalTax: null },
          safeHarbor: { status: "unavailable" },
          warnings: [],
          assumptions: [],
        },
      });
    },
  });
  const data = await taxClient.getTaxOverview({
    businessId: "biz-1",
    year: 2026,
    asOfDate: "2026-07-14",
    include: ["explanations", "components"],
  });
  const url = new URL(calls[0]);
  assert.equal(url.pathname, "/api/tax/overview");
  assert.equal(url.searchParams.get("businessId"), "biz-1");
  assert.equal(url.searchParams.get("refresh"), null);
  assert.equal(url.searchParams.get("include"), "components,explanations");
  assert.equal(data.summary.projectedTotalTax, null);

  await assert.rejects(
    () => taxClient.getTaxOverview({ businessId: "biz-1", include: ["rawPayloads"] }),
    /Unsupported tax include/
  );
});

test("tax client keeps Tax Profile identity in query params and mutable body allowlisted", async () => {
  const calls = [];
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "t" } } }) } },
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
      return jsonResponse({ ok: true, data: { profile: { id: "profile-1" }, completeness: {}, readiness: {} } });
    },
  });

  await taxClient.updateTaxProfile({
    businessId: "biz-1",
    year: 2026,
    patch: {
      businessId: "other-business",
      business_id: "other-business",
      year: 2025,
      tax_year: 2025,
      userId: "other-user",
      entity_type: "sole_proprietor",
      filing_status: "single",
      primary_tax_state: "NC",
      prior_year_total_tax: "",
    },
  });

  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/api/tax/profile");
  assert.equal(url.searchParams.get("businessId"), "biz-1");
  assert.equal(url.searchParams.get("year"), "2026");
  assert.deepEqual(calls[0].body, {
    entity_type: "sole_proprietor",
    filing_status: "single",
    primary_tax_state: "NC",
    prior_year_total_tax: "",
  });
});

test("tax client clamps Tax detail page sizes to the server maximum", async () => {
  const calls = [];
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "t" } } }) } },
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse({ ok: true, data: { rows: [], pagination: { total: 0, limit: 200, offset: 0 } } });
    },
  });

  await taxClient.getTaxDeductionTransactions({ businessId: "biz-1", year: 2026, limit: 250, offset: 0 });
  await taxClient.getTaxPostedTransactions({ businessId: "biz-1", year: 2026, limit: 250, offset: 0 });

  assert.equal(new URL(calls[0]).searchParams.get("limit"), "200");
  assert.equal(new URL(calls[1]).searchParams.get("limit"), "200");
});

test("tax client sends tax payment idempotency key in header and body", async () => {
  const calls = [];
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "t" } } }) } },
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return jsonResponse({ ok: true, data: { payment: { id: "pay-1", amount: 25 }, created: true, reused: false } });
    },
  });

  const result = await taxClient.createTaxPayment({
    businessId: "biz-1",
    year: 2026,
    idempotencyKey: "payment-submit-1",
    payment: { amount: 25, jurisdiction: "federal", paymentType: "estimated_payment" },
  });

  assert.equal(result.id, "pay-1");
  assert.equal(result.mutation.created, true);
  assert.equal(calls[0].init.headers.get("Idempotency-Key"), "payment-submit-1");
  assert.equal(calls[0].body.idempotencyKey, "payment-submit-1");
});

test("normalizeTaxOverview preserves nulls, zeros, unavailable, arrays, and partial status", () => {
  const { data } = normalizer.normalizeTaxOverview({
    meta: { status: "partial", taxYear: 2026 },
    readiness: { status: "partial" },
    summary: { projectedTotalTax: null, projectedStateTax: 0 },
    safeHarbor: { status: "unavailable" },
    reserve: { status: "setup_incomplete" },
  });
  assert.equal(data.meta.status, "partial");
  assert.equal(data.summary.projectedTotalTax, null);
  assert.equal(data.summary.projectedStateTax, 0);
  assert.equal(data.safeHarbor.status, "unavailable");
  assert.equal(data.safeHarbor.requiredAnnual, null);
  assert.equal(data.reserve.reserveBalance, null);
  assert.deepEqual(data.warnings, []);
  assert.deepEqual(data.assumptions, []);
});

test("Tax API boundary preserves nullable classification evidence with bounded states", () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    const page = taxClient.normalizeTaxRowPage({
      requestId: "request-tax-null-safe-1",
      rows: [
        { transactionId: "null-classification", amount: 17, classification: null },
        { transactionId: "missing-category", amount: 18, classification: { taxTreatment: "ordinary_expense" } },
        { transactionId: "missing-treatment", amount: 19, classification: { taxCategory: "business_meals" } },
        { transactionId: "valid-unresolved", amount: 20, classificationStatus: "needs_review", taxCategory: "unclassified", taxTreatment: "not_determined" },
      ],
    }, { source: "deduction_transactions" });

    assert.equal(page.rows.length, 4);
    assert.equal(page.rows[0].transactionId, "null-classification");
    assert.equal(page.rows[0].taxCategory, null);
    assert.equal(page.rows[0].taxTreatment, null);
    assert.equal(page.rows[0].taxDataReasonCode, "null_transaction_tax_classification");
    assert.equal(page.rows[1].taxDataReasonCode, "missing_tax_category");
    assert.equal(page.rows[2].taxDataReasonCode, "missing_tax_treatment");
    assert.equal(page.rows[3].taxDataUnavailable, undefined);
    assert.equal(page.taxDataQuality.unavailableRowCount, 3);
    assert.deepEqual(warnings[0], ["[TaxDataFallback]", {
      reasonCode: "null_transaction_tax_classification",
      requestId: "request-tax-null-safe-1",
      source: "deduction_transactions",
    }]);

    const rules = taxClient.normalizeTaxDecisionRules([null, {
      id: "real-rule",
      accountKey: "meals",
      accountName: "Meals",
      taxCategory: "business_meals",
    }], { requestId: "request-tax-null-safe-1" });
    assert.equal(rules.length, 2);
    assert.equal(rules[0].taxDataReasonCode, "null_grouped_decision");
    assert.equal(rules[0].accountName, "Tax treatment unavailable");
    assert.equal(rules[1].id, "real-rule");
  } finally {
    console.warn = originalWarn;
  }
});

test("Tax API boundary preserves a malformed member among hundreds", () => {
  const rows = Array.from({ length: 300 }, (_, index) => ({
    transactionId: `row-${index}`,
    taxCategory: "office_expense",
    taxTreatment: "ordinary_expense",
    classificationStatus: "auto_classified",
  }));
  rows[157] = null;
  const page = taxClient.normalizeTaxRowPage({ rows }, { source: "classifications" });
  assert.equal(page.rows.length, 300);
  assert.equal(page.rows[156].transactionId, "row-156");
  assert.equal(page.rows[157].taxDataReasonCode, "null_tax_record");
  assert.equal(page.rows[158].transactionId, "row-158");
  assert.equal(page.taxDataQuality.unavailableRowCount, 1);
});

test("active Tax compatibility hooks do not scan tokens or write tax tables directly", () => {
  const liability = readFileSync("src/hooks/useTaxLiability.js", "utf8");
  const deductions = readFileSync("src/hooks/useDeductionsMatrix.js", "utf8");
  const panel = readFileSync("src/components/Tax/TaxLiabilityPanel.jsx", "utf8");
  assert.match(liability, /useTaxOverview/);
  assert.doesNotMatch(liability + deductions + panel, /sb-.*auth-token|getAccessToken|supabase\.from\(["']tax_/);
  assert.doesNotMatch(liability + deductions, /fetch\(/);
  assert.match(panel, /createTaxPayment/);
});

test("grouped preview deadline settles a pending auth lookup before any POST", async () => {
  let release;
  let posts = 0;
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => "https://api.example.test",
    supabase: { auth: { getSession: () => new Promise(resolve => { release = resolve; }) } },
    fetchImpl: async () => { posts += 1; throw new Error("cancelled POST must never be sent"); },
  });
  await assert.rejects(taxClient.previewGroupedTaxDeductionDecision({ businessId: "business-1", year: 2026, groupId: "decision:gas", timeoutMs: 5 }), { code: "grouped_decision_preview_timeout" });
  release({ data: { session: null } });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(posts, 0);
});

test('confirmed RPC rollback allows retry without claiming that saving is still in progress', async () => {
  const calls = [];
  authMod.__setAuthenticatedFetchTestDeps({
    getApiBase: () => 'https://api.example.test',
    supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'test-token' } } }) } },
    fetchImpl: async url => {
      calls.push(String(url));
      return jsonResponse({ ok: false, error: 'grouped_decision_not_saved', message: 'Your decision was not saved. Please try again. No changes were made.' }, { status: 503 });
    },
  });
  await assert.rejects(taxClient.confirmGroupedTaxDeductionDecision({ businessId: 'business-1', year: 2026,
    previewId: 'preview-1', idempotencyKey: 'same-key-for-safe-retry', answer: 'all_business' }), error => {
    assert.equal(error.code, 'grouped_decision_not_saved');
    assert.notEqual(error.outcomeUnknown, true);
    return true;
  });
  assert.equal(calls.length, 1, 'a confirmed rollback does not enter ambiguous-outcome polling');
});
