-- Link an OTP user to the shared `login` row (LTO/SSS/EDS/Inbound), the source of job_role / is_hod for
-- role-based dashboards (see ACCESS_AND_DASHBOARD_RULES.md). NULL = not linked yet. Safe to re-run.
ALTER TABLE public.otp_users ADD COLUMN IF NOT EXISTS login_id uuid REFERENCES public.login(id) ON DELETE SET NULL;

-- Auto-link only unambiguous matches: same username, else same full name (exactly one login row).
UPDATE public.otp_users u SET login_id = m.id
FROM (
  SELECT u2.id AS uid,
         COALESCE(
           (SELECT l.id FROM public.login l WHERE lower(trim(l.username)) = lower(trim(u2.username))),
           (SELECT l.id FROM public.login l WHERE lower(trim(l.full_name)) = lower(trim(u2.full_name))
              AND (SELECT count(*) FROM public.login l2 WHERE lower(trim(l2.full_name)) = lower(trim(u2.full_name))) = 1)
         ) AS id
  FROM public.otp_users u2
) m
WHERE u.id = m.uid AND m.id IS NOT NULL AND u.login_id IS NULL;
