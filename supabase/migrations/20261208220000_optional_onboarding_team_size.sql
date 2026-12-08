-- Match the onboarding form/API: an unknown team size is NULL, not zero.
-- Existing profiles and account-closure history remain unchanged.
BEGIN;
ALTER TABLE public.business_profiles ALTER COLUMN team_size DROP NOT NULL;
NOTIFY pgrst, 'reload schema';
COMMIT;
