-- Generate Certificate result kept on the wave (otp_make_invoice) until its Process form is submitted, so a
-- refresh / other browser still has the snapshot and the already-reserved numbers.
-- certificate_legacy: certificate delivered before drafts existed (no snapshot / numbers saved), so the
-- Generate Certificate dialog asks for the delivered numbers instead of reserving new ones. Safe to re-run.
ALTER TABLE public.otp_make_invoice
  ADD COLUMN IF NOT EXISTS certificate_draft jsonb,
  ADD COLUMN IF NOT EXISTS certificate_legacy boolean NOT NULL DEFAULT false;

UPDATE public.otp_make_invoice mi SET certificate_legacy = true
FROM public.otp_orders o, public.otp_pre_invoice_queue q
WHERE o.id = mi.order_id AND q.id = mi.pre_invoice_queue_id
  AND o.order_no IN ('DO-6180', 'DO-6137', 'DO-6134', 'DO-5966', 'DO-6115', 'DO-6148')
  AND q.cert_hardcopy_required IS TRUE
  AND NOT EXISTS (SELECT 1 FROM public.otp_calibration_certificate cc WHERE cc.make_invoice_id = mi.id);
