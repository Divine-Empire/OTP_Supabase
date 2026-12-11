-- =====================================================================
-- 98_indent_creation_for.sql
--
-- Indent Creation process form: "Customer wants material as" becomes
-- "Indent Creation for" and is now filled automatically ('Full-Order' or
-- 'Partial', from the order's item list vs the indent's qty).
--
-- Renames otp_indent_creation.customer_wants_material_as -> indent_creation_for.
-- Only otp_indent_creation is touched: otp_check_inventory (Packing List) keeps
-- its own customer_wants_material_as column. Existing values are kept as they are.
-- Views that read the column follow the rename automatically (Postgres tracks
-- columns by attnum); the history view is rebuilt so its output column and its
-- search_text use the new name.
-- Run this BEFORE (or together with) deploying the matching app code.
-- =====================================================================
BEGIN;

ALTER TABLE public.otp_indent_creation
  RENAME COLUMN customer_wants_material_as TO indent_creation_for;

DROP VIEW IF EXISTS public.otp_v_indent_creation_history;
CREATE VIEW public.otp_v_indent_creation_history AS
SELECT
  ic.*,
  to_jsonb(o.*) AS "order",
  NULLIF(o.crm_name, '')       AS crm_name,
  NULLIF(o.order_location, '') AS order_location,
  lower(concat_ws(' ',
    ic.created_by, ic.pfms_indent_no, ic.material_received, ic.material_received_by, ic.remarks,
    ic.warehouse_location, ic.indent_creation_for,
    o.order_no, o.company_name, o.quotation_number, o.crm_name, o.contact_person, o.phone_number, o.po_number
  )) AS search_text
FROM public.otp_indent_creation ic
LEFT JOIN public.otp_orders o ON o.id = ic.order_id
WHERE ic.material_received IS NOT NULL;

COMMIT;
