-- =====================================================================
-- 91_edit_calibration_certificate.sql
--
-- Calibration Certificate History: edit the Customer Name / Address of an already generated
-- wave and replace its PDF. The wave's certificates keep their numbers; only the two fields
-- change, on EVERY certificate of the wave (one PDF per wave).
--
--   * certificate_snapshot is now saved for every wave processed from here on (it used to be
--     hardcopy waves only). A wave without a snapshot (older waves) cannot be edited.
--   * Refused once the Certi. Hardcopy PDF exists (hardcopy_created_at IS NOT NULL).
--   * Every edit is logged: certificate_edited_by / certificate_edited_at (last edit) and
--     certificate_edit_log (jsonb array: who, when, old/new values, the replaced PDF url).
--   * Address is only written to certificates that have an address field (Auto Level / Total
--     Station certificates have Company Name only).
--
-- Safe to re-run.
-- =====================================================================

BEGIN;

ALTER TABLE public.otp_calibration_certificate
  ADD COLUMN IF NOT EXISTS certificate_edited_by text,
  ADD COLUMN IF NOT EXISTS certificate_edited_at timestamptz,
  ADD COLUMN IF NOT EXISTS certificate_edit_log jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Same as 84 + has_snapshot / edit columns (appended). certificate_snapshot itself is still
-- never shipped with the list.
DROP VIEW IF EXISTS public.otp_v_calibration_history;
CREATE VIEW public.otp_v_calibration_history AS
SELECT
  cc.id,
  cc.make_invoice_id,
  cc.order_id,
  cc.certificate_number,
  cc.certificate_type,
  cc.certificate_upload_url,
  cc.remarks,
  cc.created_by,
  cc.created_at,
  cc.updated_at,
  cc.delay_minutes,
  cc.hardcopy_planned,
  cc.hardcopy_created_at,
  cc.hardcopy_pdf_url,
  to_jsonb(o.*) AS "order",
  jsonb_build_object(
    'invoice_number', mi.invoice_number,
    'invoice_date', mi.invoice_date,
    'invoice_upload_url', mi.invoice_upload_url,
    'items', mi.items,
    'calibration_planned', mi.calibration_planned,
    'queue', jsonb_build_object(
      'calibration_type', q.calibration_type,
      'cert_hardcopy_required', q.cert_hardcopy_required,
      'hardcopy_delivery_type', q.hardcopy_delivery_type,
      'hardcopy_delivery_address', q.hardcopy_delivery_address
    )
  ) AS "makeInvoice",
  NULLIF(o.crm_name, '')       AS crm_name,
  NULLIF(o.order_location, '') AS order_location,
  q.calibration_type AS calibration_type,
  lower(concat_ws(' ',
    cc.certificate_number, cc.certificate_type, cc.remarks, cc.created_by, cc.certificate_edited_by,
    o.order_no, o.company_name, o.quotation_number, o.crm_name,
    o.contact_person, o.phone_number, o.po_number, mi.invoice_number
  )) AS search_text,
  (cc.certificate_snapshot IS NOT NULL) AS has_snapshot,
  cc.certificate_edited_by,
  cc.certificate_edited_at
FROM public.otp_calibration_certificate cc
LEFT JOIN public.otp_orders o ON o.id = cc.order_id
LEFT JOIN public.otp_make_invoice mi ON mi.id = cc.make_invoice_id
LEFT JOIN public.otp_pre_invoice_queue q ON q.id = mi.pre_invoice_queue_id;

CREATE OR REPLACE FUNCTION public.otp_edit_calibration_certificate(
  p_id        uuid,
  p_customer  text,
  p_address   text,
  p_pdf_url   text,
  p_actor     text
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  cc       public.otp_calibration_certificate%ROWTYPE;
  v_first  jsonb;
  v_snap   jsonb;
BEGIN
  IF COALESCE(btrim(p_customer), '') = '' THEN RAISE EXCEPTION 'Customer Name is required'; END IF;
  IF COALESCE(btrim(p_pdf_url), '') = '' THEN RAISE EXCEPTION 'The regenerated certificate PDF is missing'; END IF;

  SELECT * INTO cc FROM public.otp_calibration_certificate WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Calibration certificate record not found'; END IF;
  IF cc.hardcopy_created_at IS NOT NULL THEN
    RAISE EXCEPTION 'The Certi. Hardcopy for this order is already generated - the certificate can no longer be edited';
  END IF;
  IF cc.certificate_snapshot IS NULL OR jsonb_typeof(cc.certificate_snapshot->'certs') <> 'array'
     OR jsonb_array_length(cc.certificate_snapshot->'certs') = 0 THEN
    RAISE EXCEPTION 'This certificate has no saved details, so it cannot be edited';
  END IF;

  v_first := cc.certificate_snapshot->'certs'->0->'values';

  SELECT jsonb_set(
           cc.certificate_snapshot, '{certs}',
           COALESCE(jsonb_agg(
             c.cert || jsonb_build_object('values',
               (c.cert->'values')
               || jsonb_build_object('customerName', btrim(p_customer))
               || CASE WHEN c.cert->'values' ? 'address' THEN jsonb_build_object('address', btrim(COALESCE(p_address, ''))) ELSE '{}'::jsonb END)
             ORDER BY c.ord), '[]'::jsonb))
    INTO v_snap
    FROM jsonb_array_elements(cc.certificate_snapshot->'certs') WITH ORDINALITY AS c(cert, ord);

  UPDATE public.otp_calibration_certificate SET
    certificate_snapshot  = v_snap,
    certificate_upload_url = btrim(p_pdf_url),
    certificate_edited_by = p_actor,
    certificate_edited_at = now(),
    certificate_edit_log  = certificate_edit_log || jsonb_build_array(jsonb_build_object(
      'at', now(), 'by', p_actor,
      'from', jsonb_build_object('customerName', v_first->>'customerName', 'address', v_first->>'address'),
      'to',   jsonb_build_object('customerName', btrim(p_customer), 'address', btrim(COALESCE(p_address, ''))),
      'replaced_pdf_url', cc.certificate_upload_url))
  WHERE id = p_id;

  RETURN jsonb_build_object('id', p_id, 'certificate_upload_url', btrim(p_pdf_url));
END;
$$;

COMMIT;

NOTIFY pgrst, 'reload schema';
