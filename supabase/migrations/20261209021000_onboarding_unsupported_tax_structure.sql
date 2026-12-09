-- Preserve the explicit Other / unsupported onboarding choice.
-- This does not enable estimates for unsupported entity types.
BEGIN;

ALTER TABLE public.tax_profiles
  DROP CONSTRAINT tax_profiles_entity_type_check;
ALTER TABLE public.tax_profiles
  ADD CONSTRAINT tax_profiles_entity_type_check
  CHECK (entity_type IN ('sole_proprietor', 'single_member_llc', 's_corp', 'unknown', 'unsupported'));

NOTIFY pgrst, 'reload schema';

COMMIT;
