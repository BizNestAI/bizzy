import fs from 'node:fs';
import assert from 'node:assert/strict';

// Execute the shipped page callbacks and the confirmation modal's onConfirm,
// rather than reproducing their request payloads in a test-only client.
export function monthlyReviewHandledButtons({ businessId, row, accountId, request, refresh = async () => {}, refreshHandled = refresh }) {
  const page = fs.readFileSync('src/pages/Admin/MonthlyReviewConsole.jsx', 'utf8');
  const table = fs.readFileSync('src/components/Accounting/BookkeepingTransactionMirrorTable.jsx', 'utf8');
  const state = { errors: {}, modal: null, requests: [] };
  const set = key => value => { state[key] = typeof value === 'function' ? value(state[key] || {}) : value; };
  const bindings = {
    detail: { run: { id: 'test-run' } }, selectedBusinessId: businessId, month: '2026-11',
    mirrorFeedAccounts: [{ id: accountId }], bookkeepingRulePreferences: {}, busyFeedActions: {},
    setBusyFeedActions: set('busy'), setBusyFeedAction: set('busyAction'), setBookkeepingFeedActionErrors: set('errors'),
    setError: set('error'), setManualPostingRequest: set('modal'), isExpenseRefundSelection: () => false,
    safeFetch: async (path, options) => { state.requests.push({ path, options }); return request(path, options); },
    refreshAfterFeedAction: refresh, refreshHandledAfterDuplicateReview: refreshHandled,
  };
  function callback(name) {
    const start = page.indexOf('async (', page.indexOf(`const ${name} = useCallback(`));
    const end = page.indexOf('\n  }, [', start);
    return new Function(...Object.keys(bindings), `return ${page.slice(start, end + 4)}`)(...Object.values(bindings));
  }
  const approve = callback('runBookkeepingFeedAction'), preview = callback('openManualPostingWorkflow');
  const start = table.indexOf('onConfirm={async () => {', table.indexOf('<ForcePostConfirmationModal'));
  const end = table.indexOf('\n      }}', start);
  const confirm = new Function('row', 'selectedAccountId', 'onApprove', 'setForcePostConfirmationOpen',
    `return ${table.slice(start + 'onConfirm={'.length, end + 8)}`)(row, accountId, (r, a, options) => approve('approve', r, a, options), () => {});
  assert.equal(typeof confirm, 'function');
  return { state, confirm, preview: () => preview('post', row), post: callback('monthlyReviewManualPostRequest') };
}
