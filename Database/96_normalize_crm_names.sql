-- 96: one spelling per CRM in otp_orders.crm_name.
-- Reference = lto_dropdown (category 'crm_name'): the 4 full names. Rows that hold only a first
-- name (KHUSHI, PRIYANKA, SATYA, SARITA) become the full name. A first name that matches more
-- than one CRM, or none, is left untouched. A trigger keeps new/edited orders on the full name.
-- Backups: bk_otp_orders_crm_name_20261208, bk_otp_notifications_crm_name_20261208.

CREATE TABLE IF NOT EXISTS public.bk_otp_orders_crm_name_20261208 AS
  SELECT id, crm_name FROM public.otp_orders WHERE crm_name IS NOT NULL;
CREATE TABLE IF NOT EXISTS public.bk_otp_notifications_crm_name_20261208 AS
  SELECT id, crm_name FROM public.otp_notifications WHERE crm_name IS NOT NULL;

CREATE OR REPLACE FUNCTION public.otp_canonical_crm_name(p_name text)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN p_name IS NULL OR btrim(p_name) = '' THEN p_name
    ELSE COALESCE(
      (SELECT d.value FROM public.lto_dropdown d
        WHERE d.category = 'crm_name' AND upper(btrim(d.value)) = upper(btrim(p_name)) LIMIT 1),
      (SELECT min(d.value) FROM public.lto_dropdown d
        WHERE d.category = 'crm_name'
          AND split_part(upper(btrim(d.value)), ' ', 1) = upper(btrim(p_name))
        HAVING count(*) = 1),
      p_name)
  END
$$;

CREATE OR REPLACE FUNCTION public.otp_orders_normalize_crm_name()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.crm_name := public.otp_canonical_crm_name(NEW.crm_name);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS otp_trg_orders_normalize_crm_name ON public.otp_orders;
CREATE TRIGGER otp_trg_orders_normalize_crm_name
  BEFORE INSERT OR UPDATE OF crm_name ON public.otp_orders
  FOR EACH ROW EXECUTE FUNCTION public.otp_orders_normalize_crm_name();

UPDATE public.otp_orders
   SET crm_name = public.otp_canonical_crm_name(crm_name)
 WHERE crm_name IS NOT NULL AND crm_name IS DISTINCT FROM public.otp_canonical_crm_name(crm_name);

UPDATE public.otp_notifications
   SET crm_name = public.otp_canonical_crm_name(crm_name)
 WHERE crm_name IS NOT NULL AND crm_name IS DISTINCT FROM public.otp_canonical_crm_name(crm_name);
