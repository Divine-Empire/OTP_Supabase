-- otp_monitor_bump ran a bare UPDATE; pg_safeupdate ("UPDATE requires a WHERE clause") rejected it,
-- so any insert/update on the pipeline tables (e.g. LTO Enquiry Tracker -> otp_orders sync) failed.
-- Single-row table: WHERE id is always true.
CREATE OR REPLACE FUNCTION public.otp_monitor_bump() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN UPDATE public.otp_monitor_version SET version = version + 1 WHERE id; RETURN NULL; END $$;
