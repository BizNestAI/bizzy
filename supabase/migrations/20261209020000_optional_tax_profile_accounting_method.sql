-- Onboarding may save business tax structure before estimate-only answers.
-- Preserve an unanswered accounting method as NULL rather than assuming cash.
BEGIN;

ALTER TABLE public.tax_profiles
  ALTER COLUMN accounting_method DROP NOT NULL,
  ALTER COLUMN accounting_method DROP DEFAULT;

COMMENT ON COLUMN public.tax_profiles.accounting_method IS
  'Confirmed accounting method; NULL means unanswered. Required for tax estimate readiness, not onboarding.';

NOTIFY pgrst, 'reload schema';

COMMIT;
