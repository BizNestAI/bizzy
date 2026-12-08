import test from 'node:test';
import assert from 'node:assert/strict';
import { saveOnboardingTaxContext } from '../src/api/onboarding/onboardingTax.service.js';
const businessId = '11111111-1111-4111-8111-111111111111';
const dbFor = business => ({ from: () => ({ select() { return this; }, eq() { return this; }, async maybeSingle() { return { data: business }; } }) });
test('unsubscribed owner saves setup context without financial or identity fields', async () => {
  let saved;
  await saveOnboardingTaxContext({ db: dbFor({ id: businessId, user_id: 'owner' }), userId: 'owner',
    body: { businessId, year: 2026, values: { entity_type: 'single_member_llc', tax_election: 'disregarded', prior_year_total_tax: 9000, business_id: 'other', profile_status: 'calculation_ready' } },
    saveProfile: async args => { saved = args; } });
  assert.equal(saved.businessId, businessId);
  assert.equal(saved.input.entity_type, 'single_member_llc');
  assert.equal(saved.input.source, 'onboarding');
  assert.equal(saved.input.prior_year_total_tax, undefined);
  assert.equal(saved.input.business_id, undefined);
  assert.equal(saved.input.profile_status, undefined);
});
test('other owners, missing businesses and closed businesses cannot save context', async () => {
  for (const business of [null, { user_id: 'someone' }, { user_id: 'owner', account_closed_at: '2026-12-08' }]) {
    await assert.rejects(saveOnboardingTaxContext({ db: dbFor(business), userId: 'owner', body: { businessId, year: 2026 }, saveProfile: () => assert.fail('must not write') }), error => error.status === 403);
  }
});
test('missing required tax structure returns validation error before saving', async () => {
  await assert.rejects(saveOnboardingTaxContext({ db: dbFor({ user_id: 'owner' }), userId: 'owner', body: { businessId, year: 2026, values: {} }, saveProfile: () => assert.fail('must not write') }), error => error.status === 400);
});
