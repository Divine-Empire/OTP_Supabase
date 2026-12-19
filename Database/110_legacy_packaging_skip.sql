-- =====================================================================
-- 110_legacy_packaging_skip.sql
--
-- One-off: every wave still waiting in Packaging & Dispatch (incl. the waves still in Make Invoice)
-- on 2026-12-19 is an old order that can no longer be processed through the form. Give each wave a
-- SUBMITTED otp_packaging_transport row so it leaves Pending and shows in History; only waves created
-- after this stay Pending.
--   * Rows are marked created_by = 'legacy-skip' (undo: DELETE ... WHERE created_by = 'legacy-skip').
--   * delivery_report_planned stays NULL -> they do not enter Delivery Report.
--   * delay_minutes is cleared -> the bulk-submit time is not counted as a Packaging delay.
--   * Waves not invoiced yet have no make_invoice_id: the check allows that for legacy-skip rows only;
--     the existing trigger links make_invoice_id when the invoice is made.
--   * The 2 draft rows (docs already saved) are left alone.
-- Safe to re-run (waves that already have a row are skipped).
-- =====================================================================
ALTER TABLE public.otp_packaging_transport DROP CONSTRAINT IF EXISTS otp_packaging_transport_invoice_chk;
ALTER TABLE public.otp_packaging_transport
  ADD CONSTRAINT otp_packaging_transport_invoice_chk CHECK (make_invoice_id IS NOT NULL OR status = 'draft' OR created_by = 'legacy-skip');

INSERT INTO public.otp_packaging_transport (order_id, pre_invoice_queue_id, make_invoice_id, status, created_by, transporter_remarks)
SELECT f.order_id, f.id, f.make_invoice_id, 'submitted', 'legacy-skip', 'Old order: Packaging & Dispatch skipped (not processed through the form)'
FROM public.otp_v_packaging_transport_fresh_pending f;

UPDATE public.otp_packaging_transport SET delay_minutes = NULL WHERE created_by = 'legacy-skip';
