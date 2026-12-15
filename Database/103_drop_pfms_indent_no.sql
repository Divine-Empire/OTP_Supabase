-- =====================================================================
-- 103_drop_pfms_indent_no.sql
--
-- otp_indent_creation.pfms_indent_no (first number only) is replaced by
-- pfms_indent_nos text[] (migration 102; every row was copied over). The history
-- view reads the old column, so it is rebuilt around the drop.
-- Run together with the matching app deploy (the old code still writes pfms_indent_no).
-- =====================================================================
BEGIN;

DROP VIEW IF EXISTS public.otp_v_indent_creation_history;
ALTER TABLE public.otp_indent_creation DROP COLUMN IF EXISTS pfms_indent_no;
CREATE VIEW public.otp_v_indent_creation_history AS
SELECT
  ic.*,
  to_jsonb(o.*) AS "order",
  NULLIF(o.crm_name, '')       AS crm_name,
  NULLIF(o.order_location, '') AS order_location,
  lower(concat_ws(' ',
    ic.created_by, array_to_string(ic.pfms_indent_nos, ' '), ic.material_received, ic.material_received_by, ic.remarks,
    ic.warehouse_location, ic.indent_creation_for,
    o.order_no, o.company_name, o.quotation_number, o.crm_name, o.contact_person, o.phone_number, o.po_number
  )) AS search_text
FROM public.otp_indent_creation ic
LEFT JOIN public.otp_orders o ON o.id = ic.order_id
WHERE ic.material_received IS NOT NULL;

COMMIT;
