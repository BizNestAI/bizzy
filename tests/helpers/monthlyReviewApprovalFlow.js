import fs from 'node:fs';
import crypto from 'node:crypto';
import { buildAccountingCloseFinalizationGuard, buildApprovalReadinessProjection, buildOpenItemsAcknowledgement, acknowledgeOpenItemBlockers } from '../../src/api/admin/monthlyReviewCloseGuard.js';

// Execute the actual endpoint and page callback; only I/O is supplied by the fixture.
export function monthlyApprovalEndpoint({ run, feed, report, rpc, stamp = () => null, guardExtra = {} }) {
  const source = fs.readFileSync('src/api/admin/monthlyReview.routes.js', 'utf8');
  const start = source.indexOf('async (req, res) => {', source.indexOf('router.post("/runs/:runId/finalize"'));
  const end = source.indexOf('\n});', start);
  const groups = () => [{ transactions: Object.entries(feed.rows_by_status).flatMap(([status, rows]) => rows.map(row => ({ ...row, effective_account_id: row.final_qbo_account_id, qbo_lifecycle_status: { key: status === 'handled' ? 'handled_not_posted' : status } }))) }];
  const bindings = {
    UUID_RE: /^[a-f\d-]{36}$/i, crypto,
    supabase: { from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: run }) }) }) }), rpc },
    fetchSections: async () => [], buildSummaries: async () => ({ reconciliations: {} }),
    buildMonthlySourceLedger: async () => ({ account_groups: groups() }),
    fetchOperatorResponsesAwaitingReview: async () => ({}), buildCanonicalCoaEvidence: async () => guardExtra,
    loadCanonicalCloseFeedState: async () => ({ ...feed, needs_review_rows: feed.rows_by_status.needs_review, status_by_transaction_id: Object.fromEntries(Object.entries(feed.rows_by_status).flatMap(([status, rows]) => rows.map(row => [row.id, status]))) }),
    buildAccountingCloseFinalizationGuard, buildApprovalReadinessProjection, buildOpenItemsAcknowledgement, acknowledgeOpenItemBlockers,
    getMonthlyReportState: async () => report, fetchReportingTimezone: async () => 'America/New_York',
    hashEvidence: value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'),
    summarizeAccountingCloseBlockers: () => 'Open items remain.', computeReadiness: () => ({ score: 100 }),
    buildCurrentReviewEvidence: () => ({}), persistSectionEvidenceSnapshots: async () => {},
    countSourceLedgerPendingTransactions: () => feed.rows_by_status.pending.length,
    fetchRun: async () => run, fetchStamp: async () => stamp(), fetchActiveCloseAuthority: async () => ({ status: "approved" }),
    ensureForecastV1Run: async () => {},
    ensureMonthlyBriefForTarget: async () => ({ status: "completed" }),
  };
  const handler = new Function(...Object.keys(bindings), `return ${source.slice(start, end + 2)}`)(...Object.values(bindings));
  return async (body = {}, user = { id: '22222222-2222-4222-8222-222222222222', email: 'operator@example.test' }) => {
    let status = 200, result;
    // The actual auth middleware is tested separately; don't allow its caller to omit identity.
    if (!user) return { status: 401 };
    await handler({ params: { runId: run.id }, body, headers: {}, user }, { status(code) { status = code; return this; }, json(value) { result = value; } });
    return { status, body: result };
  };
}

export function monthlyApprovalButtons({ run, request }) {
  const source = fs.readFileSync('src/pages/Admin/MonthlyReviewConsole.jsx', 'utf8');
  const start = source.indexOf('async (withOpenItems', source.indexOf('const finalizeReview ='));
  const end = source.indexOf('\n  };', start);
  const state = { detail: { run }, businesses: [{ id: run.business_id }], openItems: null, confirming: false, open: true };
  const set = key => value => { state[key] = typeof value === 'function' ? value(state[key]) : value; };
  const submitting = { current: false }, requestId = { current: null };
  return { state, async approve(exceptions = false) {
    const bindings = { detail: state.detail, finalizeSubmittingRef: submitting, finalizeRequestIdRef: requestId,
      finalizeNotes: '', finalizeOpenItems: state.openItems, selectedBusinessId: run.business_id,
      setFinalizing: set('busy'), setError: set('error'), setDetail: set('detail'), setBusinesses: set('businesses'),
      setConfirmFinalizeOpen: set('open'), setFinalizeOpenItems: set('openItems'), setConfirmOpenItems: set('confirming'),
      loadDetail: async () => state.detail, safeFetch: async (path, options) => {
        const response = await request(options.body);
        if (response.status !== 200) throw Object.assign(new Error(response.body?.message), { body: response.body });
        return response.body;
      } };
    const callback = new Function(...Object.keys(bindings), `return ${source.slice(start, end + 4)}`)(...Object.values(bindings));
    await callback(exceptions);
  } };
}
