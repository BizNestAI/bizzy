import { buildOnboardingTaxProfilePatch, validateOnboardingTaxProfile } from '../../components/Tax/Setup/taxProfileFormModel.js';
import { upsertTaxProfile } from '../../services/tax/taxProfile.service.js';
import { optionalTaxYear, requireUuid } from '../tax/taxValidation.js';

export async function saveOnboardingTaxContext({ db, userId, body = {}, saveProfile = upsertTaxProfile }) {
  const businessId = requireUuid(body.businessId, 'businessId');
  const taxYear = optionalTaxYear(body.year, new Date().getFullYear());
  const { data: business, error } = await db.from('business_profiles')
    .select('id,user_id,account_closed_at').eq('id', businessId).maybeSingle();
  if (error) throw error;
  if (!userId || !business || business.user_id !== userId || business.account_closed_at) {
    throw Object.assign(new Error('Business access denied.'), { status: 403 });
  }
  // Only setup context is writable here; financial amounts and protected fields
  // cannot bypass the paid Tax API through this endpoint.
  const values = Object.fromEntries([
    'entity_type', 'tax_election', 'filing_status', 'primary_tax_state',
    'accounting_method', 'safe_harbor_method', 'self_employment_tax_applies',
  ].map(key => [key, body.values?.[key] ?? '']));
  const errors = validateOnboardingTaxProfile(values);
  if (Object.keys(errors).length) {
    throw Object.assign(new Error(Object.values(errors)[0]), { status: 400 });
  }
  return saveProfile({ supabase: db, businessId, taxYear,
    input: buildOnboardingTaxProfilePatch(values), userId, source: 'onboarding' });
}
