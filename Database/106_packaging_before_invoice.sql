-- =====================================================================
-- 106_packaging_before_invoice.sql
--
-- Packaging photos (Documentation) can be saved as soon as a wave leaves Pre-Invoice, before its
-- invoice exists; Dispatch Details need the invoice upload (enforced in the API).
--   * otp_packaging_transport.pre_invoice_queue_id = the wave (unique); make_invoice_id may now be NULL
--     for a draft (docs only). A trigger on otp_make_invoice fills it in when the invoice is made.
--   * Pending (Packaging) = live wave, no packaging row yet; Pending (Dispatch) = draft rows (docs saved).
--     "Live wave" = status 'invoiced' and still carrying its make-invoice / packaging planned date
--     (Order Cancel clears those, see app/api/otp-supabase/cancel).
--   * otp_pending_counts('packaging-transport') = both tabs together.
-- Safe to re-run.
-- =====================================================================
ALTER TABLE public.otp_packaging_transport
  ADD COLUMN IF NOT EXISTS pre_invoice_queue_id uuid REFERENCES public.otp_pre_invoice_queue(id) ON DELETE CASCADE;
ALTER TABLE public.otp_packaging_transport ALTER COLUMN make_invoice_id DROP NOT NULL;

UPDATE public.otp_packaging_transport pt
   SET pre_invoice_queue_id = mi.pre_invoice_queue_id
  FROM public.otp_make_invoice mi
 WHERE mi.id = pt.make_invoice_id AND pt.pre_invoice_queue_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS otp_packaging_transport_queue_uniq ON public.otp_packaging_transport (pre_invoice_queue_id);
DO $$ BEGIN
  ALTER TABLE public.otp_packaging_transport
    ADD CONSTRAINT otp_packaging_transport_invoice_chk CHECK (make_invoice_id IS NOT NULL OR status = 'draft');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE OR REPLACE FUNCTION public.otp_trg_make_invoice_link_packaging()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.otp_packaging_transport SET make_invoice_id = NEW.id
   WHERE pre_invoice_queue_id = NEW.pre_invoice_queue_id AND make_invoice_id IS NULL;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS otp_trg_make_invoice_link_packaging ON public.otp_make_invoice;
CREATE TRIGGER otp_trg_make_invoice_link_packaging
AFTER INSERT ON public.otp_make_invoice
FOR EACH ROW EXECUTE FUNCTION public.otp_trg_make_invoice_link_packaging();

-- Pending (Packaging): one row per live wave with no packaging row yet. id = the wave's id.
DROP VIEW IF EXISTS public.otp_v_packaging_transport_fresh_pending;
CREATE VIEW public.otp_v_packaging_transport_fresh_pending AS
SELECT q.id,
       q.order_id,
       q.id AS pre_invoice_queue_id,
       mi.id AS make_invoice_id,
       COALESCE(mi.items, q.items) AS items,
       COALESCE(mi.created_at, q.invoiced_at, q.created_at) AS created_at,
       mi.invoice_number,
       mi.invoice_date,
       mi.invoice_upload_url,
       mi.packaging_transport_planned,
       to_jsonb(o.*) AS "order"
FROM public.otp_pre_invoice_queue q
JOIN public.otp_orders o ON o.id = q.order_id
LEFT JOIN public.otp_make_invoice mi ON mi.pre_invoice_queue_id = q.id
WHERE q.status = 'invoiced'
  AND CASE WHEN mi.id IS NOT NULL THEN mi.packaging_transport_planned IS NOT NULL ELSE q.make_invoice_planned IS NOT NULL END
  AND NOT EXISTS (SELECT 1 FROM public.otp_packaging_transport pt WHERE pt.pre_invoice_queue_id = q.id)
ORDER BY COALESCE(mi.created_at, q.invoiced_at, q.created_at) DESC;

GRANT SELECT ON public.otp_v_packaging_transport_fresh_pending TO service_role;

CREATE OR REPLACE FUNCTION public.otp_pending_counts(p_location text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
  SELECT jsonb_build_object(
    'order-acceptable', (
      SELECT count(*)
      FROM public.otp_orders o
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND o.order_acceptable_planned IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.otp_orders_acceptable oa WHERE oa.order_id = o.id)
    ),
    'proforma-invoice', (
      SELECT count(*)
      FROM public.otp_orders_acceptable oa
      JOIN public.otp_orders o ON o.id = oa.order_id
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND oa.proforma_invoice_planned IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.otp_proforma_invoice pi WHERE pi.order_id = oa.order_id)
    ),
    'delivery-note', (
      SELECT count(*)
      FROM public.otp_orders_acceptable oa
      JOIN public.otp_orders o ON o.id = oa.order_id
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND oa.debit_note_planned IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.otp_debit_note dn WHERE dn.order_id = oa.order_id)
    ),
    'packing-list', (
      SELECT count(*)
      FROM public.otp_orders_acceptable oa
      JOIN public.otp_orders o ON o.id = oa.order_id
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND oa.check_inventory_planned IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.otp_check_inventory ci WHERE ci.order_id = oa.order_id)
    ) + (
      SELECT count(DISTINCT s.order_id)
      FROM public.otp_check_inventory_shortage s
      JOIN public.otp_orders o ON o.id = s.order_id
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND s.status = 'pending'
    ),
    'indent-creation', (
      SELECT count(*)
      FROM public.otp_indent_creation ic
      JOIN public.otp_orders o ON o.id = ic.order_id
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND ic.indent_created_at IS NULL
        AND ic.material_received IS NULL
    ),
    'pre-invoice', (
      SELECT count(*)
      FROM public.otp_pre_invoice_queue q
      JOIN public.otp_orders o ON o.id = q.order_id
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND q.status = 'pending'
    ),
    'delivery-note-for-invoice', (
      SELECT count(*)
      FROM public.otp_pre_invoice_queue q
      JOIN public.otp_orders o ON o.id = q.order_id
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND q.debit_note_planned IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.otp_debit_note_for_invoice dni WHERE dni.pre_invoice_queue_id = q.id)
    ),
    'make-invoice', (
      SELECT count(*)
      FROM public.otp_pre_invoice_queue q
      JOIN public.otp_orders o ON o.id = q.order_id
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND q.make_invoice_planned IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.otp_make_invoice mi WHERE mi.pre_invoice_queue_id = q.id)
    ),
    'calibration', (
      SELECT count(*)
      FROM public.otp_make_invoice mi
      JOIN public.otp_orders o ON o.id = mi.order_id
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND mi.calibration_planned IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.otp_calibration_certificate cc WHERE cc.make_invoice_id = mi.id)
    ),
    'packaging-transport', (
      -- Packaging + Dispatch tabs (Database/106): every live Pre-Invoice wave whose Packaging and Dispatch is not submitted yet
      SELECT count(*)
      FROM public.otp_pre_invoice_queue q
      JOIN public.otp_orders o ON o.id = q.order_id
      LEFT JOIN public.otp_make_invoice mi ON mi.pre_invoice_queue_id = q.id
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND q.status = 'invoiced'
        AND CASE WHEN mi.id IS NOT NULL THEN mi.packaging_transport_planned IS NOT NULL ELSE q.make_invoice_planned IS NOT NULL END
        AND NOT EXISTS (SELECT 1 FROM public.otp_packaging_transport pt WHERE pt.pre_invoice_queue_id = q.id AND pt.status = 'submitted')
    ),
    'client-confirmation', (
      SELECT count(*)
      FROM public.otp_packaging_transport pt
      JOIN public.otp_orders o ON o.id = pt.order_id
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND pt.client_confirmation_planned IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.otp_client_confirmation cc WHERE cc.packaging_transport_id = pt.id)
    ),
    'credit-note', (
      SELECT count(*)
      FROM public.otp_credit_note cn
      WHERE (p_location IS NULL OR cn.order_location IS NULL OR cn.order_location = p_location)
        AND cn.status = 'pending'
    )
  );
$function$;
