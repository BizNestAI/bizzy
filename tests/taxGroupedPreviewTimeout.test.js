import test from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';
const { withGroupedPreviewTimeout } = await import('../src/api/tax/taxClassificationReview.routes.js');
import { sendTaxError } from '../src/api/tax/taxHttp.js';
import { conflictError } from '../src/services/tax/taxErrors.js';

test('actual server deadline exposes the timeout code consumed by the modal, while stale stays 409', async () => {
  const serialize = error => {
    let body, status;
    sendTaxError({ set() {}, status(value) { status = value; return this; }, json(value) { body = value; } }, error);
    return { status, body };
  };
  await assert.rejects(withGroupedPreviewTimeout(new Promise(() => {}), 5), error => {
    const result = serialize(error);
    assert.equal(result.status, 503);
    assert.equal(result.body.error, 'grouped_decision_preview_timeout');
    assert.equal(result.body.errorDetail.code, 'grouped_decision_preview_timeout');
    return true;
  });
  const stale = conflictError('grouped_decision_projection_stale', 'This Tax question changed. Refresh and try again.', { action: 'refresh_tax_deductions' });
  await assert.rejects(withGroupedPreviewTimeout(Promise.reject(stale)), error => {
    assert.equal(error, stale);
    assert.equal(serialize(error).status, 409);
    assert.equal(serialize(error).body.error, 'grouped_decision_projection_stale');
    return true;
  });
});
