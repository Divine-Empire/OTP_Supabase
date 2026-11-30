-- Calibration Certificate History -> "WhatsApp": sends the certificate PDF (softcopy) to the
-- order's Contact Number with the template otp_calibration_certificate_softcopy.
--
-- whatsapp_sent_status stays NULL until a message is sent successfully ('sent'); a failed attempt
-- leaves it NULL (so the row comes back in the next WhatsApp list) and only records the reason in
-- whatsapp_error / whatsapp_attempted_at. Written by the Edge Function otp-send-calibration-certificate.

ALTER TABLE public.otp_calibration_certificate
  ADD COLUMN IF NOT EXISTS whatsapp_sent_status text,
  ADD COLUMN IF NOT EXISTS whatsapp_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS whatsapp_sent_to text,
  ADD COLUMN IF NOT EXISTS whatsapp_wamid text,
  ADD COLUMN IF NOT EXISTS whatsapp_error text,
  ADD COLUMN IF NOT EXISTS whatsapp_attempted_at timestamptz;

-- Same as 91 + the WhatsApp columns (appended).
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
  cc.certificate_edited_at,
  cc.whatsapp_sent_status,
  cc.whatsapp_sent_at,
  cc.whatsapp_error
FROM public.otp_calibration_certificate cc
LEFT JOIN public.otp_orders o ON o.id = cc.order_id
LEFT JOIN public.otp_make_invoice mi ON mi.id = cc.make_invoice_id
LEFT JOIN public.otp_pre_invoice_queue q ON q.id = mi.pre_invoice_queue_id;

NOTIFY pgrst, 'reload schema';
