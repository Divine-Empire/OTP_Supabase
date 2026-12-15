-- =====================================================================
-- 102_indent_pfms_nos_error.sql
--
-- One PFMS create-indent call makes one indent PER ITEM (IN-123A, IN-123B, ...), but
-- otp_indent_creation.pfms_indent_no kept only the first. Adds:
--   pfms_indent_nos text[]  - every number PFMS returned (empty/NULL = PFMS never got it)
--   pfms_error      text    - why the last PFMS attempt failed (shown on the Retry row)
-- pfms_indent_no stays (first number, kept for compatibility); existing values are
-- copied into the array. The history view is rebuilt so it exposes the new columns.
-- =====================================================================
BEGIN;

ALTER TABLE public.otp_indent_creation
  ADD COLUMN IF NOT EXISTS pfms_indent_nos text[],
  ADD COLUMN IF NOT EXISTS pfms_error text;

UPDATE public.otp_indent_creation
   SET pfms_indent_nos = ARRAY[pfms_indent_no]
 WHERE pfms_indent_no IS NOT NULL AND pfms_indent_nos IS NULL;

DROP VIEW IF EXISTS public.otp_v_indent_creation_history;
CREATE VIEW public.otp_v_indent_creation_history AS
SELECT
  ic.*,
  to_jsonb(o.*) AS "order",
  NULLIF(o.crm_name, '')       AS crm_name,
  NULLIF(o.order_location, '') AS order_location,
  lower(concat_ws(' ',
    ic.created_by, ic.pfms_indent_no, array_to_string(ic.pfms_indent_nos, ' '), ic.material_received, ic.material_received_by, ic.remarks,
    ic.warehouse_location, ic.indent_creation_for,
    o.order_no, o.company_name, o.quotation_number, o.crm_name, o.contact_person, o.phone_number, o.po_number
  )) AS search_text
FROM public.otp_indent_creation ic
LEFT JOIN public.otp_orders o ON o.id = ic.order_id
WHERE ic.material_received IS NOT NULL;

COMMIT;
