-- OTP's own job role / HOD flag for the role-based dashboard (ACCESS_AND_DASHBOARD_RULES.md). Set in Settings > Users.
-- When NULL, the linked login row's job_role / is_hod (otp_users.login_id, Database/112) is used instead.
ALTER TABLE public.otp_users
  ADD COLUMN IF NOT EXISTS job_role text,
  ADD COLUMN IF NOT EXISTS is_hod boolean;
