-- Rename stage "Client Confirmation" -> "Delivery Report" (tables, views, column, indexes, constraints, triggers, functions, stored stage keys).
-- Names keep following by oid, so only function bodies (stored as text) and stored data need rewriting.
BEGIN;

ALTER TABLE public.otp_client_confirmation RENAME TO otp_delivery_report;
ALTER TABLE public.otp_delivery_report RENAME CONSTRAINT otp_client_confirmation_material_received_check TO otp_delivery_report_material_received_check;
ALTER TABLE public.otp_delivery_report RENAME CONSTRAINT otp_client_confirmation_order_id_fkey TO otp_delivery_report_order_id_fkey;
ALTER TABLE public.otp_delivery_report RENAME CONSTRAINT otp_client_confirmation_packaging_transport_id_fkey TO otp_delivery_report_packaging_transport_id_fkey;
ALTER TABLE public.otp_delivery_report RENAME CONSTRAINT otp_client_confirmation_pkey TO otp_delivery_report_pkey;
ALTER INDEX public.idx_otp_client_confirmation_order_id RENAME TO idx_otp_delivery_report_order_id;
ALTER INDEX public.idx_otp_client_confirmation_pt_id RENAME TO idx_otp_delivery_report_pt_id;
ALTER INDEX public.otp_client_confirmation_packaging_transport_id_key RENAME TO otp_delivery_report_packaging_transport_id_key;
ALTER TRIGGER otp_trg_client_confirmation_updated_at ON public.otp_delivery_report RENAME TO otp_trg_delivery_report_updated_at;
ALTER TRIGGER otp_trg_client_confirmation_set_delay ON public.otp_delivery_report RENAME TO otp_trg_delivery_report_set_delay;
ALTER FUNCTION public.otp_trg_client_confirmation_set_delay() RENAME TO otp_trg_delivery_report_set_delay;

ALTER TABLE public.otp_packaging_transport RENAME COLUMN client_confirmation_planned TO delivery_report_planned;
ALTER VIEW public.otp_v_client_confirmation_history RENAME TO otp_v_delivery_report_history;
ALTER VIEW public.otp_v_client_confirmation_pending RENAME TO otp_v_delivery_report_pending;
ALTER VIEW public.otp_v_delivery_report_pending RENAME COLUMN client_confirmation_planned TO delivery_report_planned;
ALTER VIEW public.otp_v_packaging_transport_history RENAME COLUMN client_confirmation_planned TO delivery_report_planned;

-- Stored stage keys / labels / page access
UPDATE public.otp_stage_tat SET stage_key='delivery_report', stage_label='Delivery Report',
  description='otp_packaging_transport.delivery_report_planned — 1 day from Packaging and Dispatch' WHERE stage_key='client_confirmation';
UPDATE public.otp_users SET assigned_steps = array_replace(assigned_steps,'client-confirmation','delivery-report') WHERE 'client-confirmation' = ANY(assigned_steps);

-- Function bodies (text) re-created with the new names
CREATE OR REPLACE FUNCTION public.otp_order_trace(p_query text, p_restricted boolean DEFAULT false, p_crm_names text[] DEFAULT NULL::text[], p_location text DEFAULT NULL::text, p_limit integer DEFAULT 10)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
WITH nq AS (SELECT public.otp_norm_key(p_query) AS k),
m AS (
  SELECT o.id, o.order_no, o.quotation_number, o.company_name, o.crm_name, o.order_location,
         o.order_acceptable_planned, o.created_at,
         CASE WHEN public.otp_norm_key(o.order_no) = nq.k OR public.otp_norm_key(o.quotation_number) = nq.k THEN 0
              WHEN public.otp_norm_key(o.order_no) LIKE nq.k || '%' OR public.otp_norm_key(o.quotation_number) LIKE nq.k || '%' THEN 1
              ELSE 2 END AS rnk
  FROM public.otp_orders o, nq
  WHERE length(nq.k) >= 3
    AND (public.otp_norm_key(o.order_no) LIKE '%' || nq.k || '%' OR public.otp_norm_key(o.quotation_number) LIKE '%' || nq.k || '%')
    AND (NOT p_restricted OR (
          (coalesce(o.crm_name, '') = '' OR o.crm_name = ANY (coalesce(p_crm_names, '{}'::text[])))
      AND (coalesce(p_location, '') = '' OR coalesce(o.order_location, '') = '' OR o.order_location = p_location)))
  ORDER BY rnk, o.created_at DESC
  LIMIT greatest(1, least(coalesce(p_limit, 10), 25))
),
-- One row per stage event: pending (planned set, nothing done yet) or done.
-- wave_id is the Pre-Invoice queue row from Pre-Invoice onwards; earlier stages are order-level (NULL).
ev AS (
  -- 1. Order Acceptable
  SELECT m.id AS order_id, NULL::uuid AS wave_id, 1 AS seq, 'order_acceptable' AS stage_key, 'Order Acceptable' AS stage_label,
         'pending' AS state, m.order_acceptable_planned AS planned_at, m.created_at AS at, NULL::text AS actor
  FROM m
  WHERE m.order_acceptable_planned IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.otp_orders_acceptable oa WHERE oa.order_id = m.id)
  UNION ALL
  SELECT m.id, NULL, 1, 'order_acceptable', 'Order Acceptable', 'done', NULL, oa.created_at, oa.processed_by
  FROM m JOIN public.otp_orders_acceptable oa ON oa.order_id = m.id
  UNION ALL
  -- 2. Pro-Forma Invoice
  SELECT m.id, NULL, 2, 'proforma_invoice', 'Pro-Forma Invoice', 'pending', oa.proforma_invoice_planned, oa.created_at, NULL
  FROM m JOIN public.otp_orders_acceptable oa ON oa.order_id = m.id
  WHERE oa.proforma_invoice_planned IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.otp_proforma_invoice pi WHERE pi.order_id = m.id)
  UNION ALL
  SELECT m.id, NULL, 2, 'proforma_invoice', 'Pro-Forma Invoice', 'done', NULL, pi.created_at, pi.created_by
  FROM m JOIN public.otp_proforma_invoice pi ON pi.order_id = m.id
  UNION ALL
  -- 3. Delivery Note
  SELECT m.id, NULL, 3, 'delivery_note', 'Delivery Note', 'pending', oa.debit_note_planned, oa.created_at, NULL
  FROM m JOIN public.otp_orders_acceptable oa ON oa.order_id = m.id
  WHERE oa.debit_note_planned IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.otp_debit_note dn WHERE dn.order_id = m.id)
  UNION ALL
  SELECT m.id, NULL, 3, 'delivery_note', 'Delivery Note', 'done', NULL, dn.created_at, dn.created_by
  FROM m JOIN public.otp_debit_note dn ON dn.order_id = m.id
  UNION ALL
  -- 4. Packing List: first check pending, or a shortage waiting to be re-checked (sidebar rule)
  SELECT m.id, NULL, 4, 'packing_list', 'Packing List', 'pending', oa.check_inventory_planned, oa.created_at, NULL
  FROM m JOIN public.otp_orders_acceptable oa ON oa.order_id = m.id
  WHERE oa.check_inventory_planned IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.otp_check_inventory ci WHERE ci.order_id = m.id)
  UNION ALL
  SELECT m.id, NULL, 4, 'packing_list', 'Packing List (shortage re-check)', 'pending', NULL, min(s.created_at), NULL
  FROM m JOIN public.otp_check_inventory_shortage s ON s.order_id = m.id AND s.status = 'pending'
  WHERE NOT EXISTS (
    SELECT 1 FROM public.otp_orders_acceptable oa2
    WHERE oa2.order_id = m.id AND oa2.check_inventory_planned IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.otp_check_inventory ci2 WHERE ci2.order_id = m.id))
  GROUP BY m.id
  UNION ALL
  SELECT m.id, NULL, 4, 'packing_list', 'Packing List', 'done', NULL, ci.created_at, ci.created_by
  FROM m JOIN public.otp_check_inventory ci ON ci.order_id = m.id
  UNION ALL
  -- 5. Indent Creation (Pending tab, then the Material Received tab, then done)
  SELECT m.id, NULL, 5, 'indent_creation', 'Indent Creation', 'pending', NULL, ic.created_at, NULL
  FROM m JOIN public.otp_indent_creation ic ON ic.order_id = m.id
  WHERE ic.indent_created_at IS NULL AND ic.material_received IS NULL
  UNION ALL
  SELECT m.id, NULL, 5, 'indent_creation', 'Indent Creation (Material Received)', 'pending', NULL, ic.indent_created_at, NULL
  FROM m JOIN public.otp_indent_creation ic ON ic.order_id = m.id
  WHERE ic.indent_created_at IS NOT NULL AND ic.material_received IS NULL
  UNION ALL
  SELECT m.id, NULL, 5, 'indent_creation', 'Indent Creation', 'done', NULL, coalesce(ic.material_received_at, ic.created_at), ic.material_received_by
  FROM m JOIN public.otp_indent_creation ic ON ic.order_id = m.id
  WHERE ic.material_received IS NOT NULL
  UNION ALL
  -- 6. Pre-Invoice (one row per wave)
  SELECT m.id, q.id, 6, 'pre_invoice', 'Pre-Invoice', 'pending', NULL, q.created_at, NULL
  FROM m JOIN public.otp_pre_invoice_queue q ON q.order_id = m.id
  WHERE q.status = 'pending'
  UNION ALL
  SELECT m.id, q.id, 6, 'pre_invoice', 'Pre-Invoice', 'done', NULL, coalesce(q.invoiced_at, q.created_at), q.created_by
  FROM m JOIN public.otp_pre_invoice_queue q ON q.order_id = m.id
  WHERE q.status = 'invoiced'
  UNION ALL
  -- 7. Delivery Note (Inv.)
  SELECT m.id, q.id, 7, 'delivery_note_for_invoice', 'Delivery Note (Inv.)', 'pending', q.debit_note_planned, q.invoiced_at, NULL
  FROM m JOIN public.otp_pre_invoice_queue q ON q.order_id = m.id
  WHERE q.debit_note_planned IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.otp_debit_note_for_invoice d WHERE d.pre_invoice_queue_id = q.id)
  UNION ALL
  SELECT m.id, d.pre_invoice_queue_id, 7, 'delivery_note_for_invoice', 'Delivery Note (Inv.)', 'done', NULL, d.created_at, d.created_by
  FROM m JOIN public.otp_debit_note_for_invoice d ON d.order_id = m.id
  UNION ALL
  -- 8. Make Invoice
  SELECT m.id, q.id, 8, 'make_invoice', 'Make Invoice', 'pending', q.make_invoice_planned, q.invoiced_at, NULL
  FROM m JOIN public.otp_pre_invoice_queue q ON q.order_id = m.id
  WHERE q.make_invoice_planned IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.otp_make_invoice mi WHERE mi.pre_invoice_queue_id = q.id)
  UNION ALL
  SELECT m.id, mi.pre_invoice_queue_id, 8, 'make_invoice', 'Make Invoice', 'done', NULL, mi.created_at, mi.created_by
  FROM m JOIN public.otp_make_invoice mi ON mi.order_id = m.id
  UNION ALL
  -- 9. Calibration Certificate (runs in parallel with Packaging and Dispatch)
  SELECT m.id, mi.pre_invoice_queue_id, 9, 'calibration', 'Calibration Certificate', 'pending', mi.calibration_planned, mi.created_at, NULL
  FROM m JOIN public.otp_make_invoice mi ON mi.order_id = m.id
  WHERE mi.calibration_planned IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.otp_calibration_certificate cc WHERE cc.make_invoice_id = mi.id)
  UNION ALL
  SELECT m.id, mi.pre_invoice_queue_id, 9, 'calibration', 'Calibration Certificate', 'done', NULL, cc.created_at, cc.created_by
  FROM m JOIN public.otp_make_invoice mi ON mi.order_id = m.id
  JOIN public.otp_calibration_certificate cc ON cc.make_invoice_id = mi.id
  UNION ALL
  -- 10. Packaging and Dispatch (a saved draft is still pending)
  SELECT m.id, mi.pre_invoice_queue_id, 10, 'packaging_transport', 'Packaging and Dispatch', 'pending', mi.packaging_transport_planned, mi.created_at, NULL
  FROM m JOIN public.otp_make_invoice mi ON mi.order_id = m.id
  WHERE mi.packaging_transport_planned IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.otp_packaging_transport pt WHERE pt.make_invoice_id = mi.id AND pt.status = 'submitted')
  UNION ALL
  SELECT m.id, mi.pre_invoice_queue_id, 10, 'packaging_transport', 'Packaging and Dispatch', 'done', NULL, coalesce(pt.submitted_at, pt.created_at), pt.created_by
  FROM m JOIN public.otp_make_invoice mi ON mi.order_id = m.id
  JOIN public.otp_packaging_transport pt ON pt.make_invoice_id = mi.id AND pt.status = 'submitted'
  UNION ALL
  -- 11. Delivery Report
  SELECT m.id, mi.pre_invoice_queue_id, 11, 'delivery_report', 'Delivery Report', 'pending', pt.delivery_report_planned, pt.created_at, NULL
  FROM m JOIN public.otp_packaging_transport pt ON pt.order_id = m.id
  JOIN public.otp_make_invoice mi ON mi.id = pt.make_invoice_id
  WHERE pt.delivery_report_planned IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.otp_delivery_report c WHERE c.packaging_transport_id = pt.id)
  UNION ALL
  SELECT m.id, mi.pre_invoice_queue_id, 11, 'delivery_report', 'Delivery Report', 'done', NULL, c.created_at, c.created_by
  FROM m JOIN public.otp_delivery_report c ON c.order_id = m.id
  JOIN public.otp_packaging_transport pt ON pt.id = c.packaging_transport_id
  JOIN public.otp_make_invoice mi ON mi.id = pt.make_invoice_id
),
pend AS (
  SELECT order_id, wave_id, seq, stage_key, stage_label,
         min(planned_at) AS planned_at, min(at) AS since, count(*) AS n
  FROM ev WHERE state = 'pending'
  GROUP BY order_id, wave_id, seq, stage_key, stage_label
),
done_last AS (
  SELECT DISTINCT ON (order_id) order_id, wave_id, seq, stage_key, stage_label, at, actor
  FROM ev WHERE state = 'done'
  ORDER BY order_id, at DESC NULLS LAST, seq DESC
),
wave_done_last AS (
  SELECT DISTINCT ON (order_id, wave_id) order_id, wave_id, seq, stage_key, stage_label, at, actor
  FROM ev WHERE state = 'done' AND wave_id IS NOT NULL
  ORDER BY order_id, wave_id, at DESC NULLS LAST, seq DESC
),
waves AS (
  SELECT order_id, wave_id, min(at) AS first_at
  FROM ev WHERE wave_id IS NOT NULL
  GROUP BY order_id, wave_id
),
inv AS (
  SELECT mi.pre_invoice_queue_id AS wave_id, mi.invoice_number
  FROM public.otp_make_invoice mi
  WHERE mi.order_id IN (SELECT id FROM m)
)
SELECT coalesce(jsonb_agg(
  jsonb_build_object(
    'orderId', m.id,
    'orderNo', m.order_no,
    'quotationNumber', m.quotation_number,
    'companyName', m.company_name,
    'crmName', m.crm_name,
    'orderLocation', m.order_location,
    'cancelled', EXISTS (SELECT 1 FROM public.otp_order_cancel oc WHERE oc.order_id = m.id),
    'cancelledAt', (SELECT max(oc.cancelled_at) FROM public.otp_order_cancel oc WHERE oc.order_id = m.id),
    'pending', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'stageKey', p.stage_key, 'stageLabel', p.stage_label, 'waveId', p.wave_id,
               'invoiceNumber', i.invoice_number, 'plannedAt', p.planned_at,
               'overdue', coalesce(p.planned_at < now(), false), 'since', p.since, 'count', p.n)
             ORDER BY p.seq, p.since)
      FROM pend p LEFT JOIN inv i ON i.wave_id = p.wave_id
      WHERE p.order_id = m.id), '[]'::jsonb),
    'lastCompleted', (
      SELECT jsonb_build_object('stageKey', d.stage_key, 'stageLabel', d.stage_label, 'at', d.at, 'by', d.actor,
                                'waveId', d.wave_id, 'invoiceNumber', i.invoice_number)
      FROM done_last d LEFT JOIN inv i ON i.wave_id = d.wave_id
      WHERE d.order_id = m.id),
    'waves', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'waveId', w.wave_id,
               'invoiceNumber', (SELECT i.invoice_number FROM inv i WHERE i.wave_id = w.wave_id),
               'pending', coalesce((
                 SELECT jsonb_agg(jsonb_build_object('stageKey', p.stage_key, 'stageLabel', p.stage_label,
                                                     'plannedAt', p.planned_at, 'overdue', coalesce(p.planned_at < now(), false))
                                  ORDER BY p.seq)
                 FROM pend p WHERE p.order_id = w.order_id AND p.wave_id = w.wave_id), '[]'::jsonb),
               'lastCompleted', (
                 SELECT jsonb_build_object('stageKey', d.stage_key, 'stageLabel', d.stage_label, 'at', d.at, 'by', d.actor)
                 FROM wave_done_last d WHERE d.order_id = w.order_id AND d.wave_id = w.wave_id),
               'complete', NOT EXISTS (SELECT 1 FROM pend p WHERE p.order_id = w.order_id AND p.wave_id = w.wave_id)
                           AND EXISTS (SELECT 1 FROM ev e WHERE e.order_id = w.order_id AND e.wave_id = w.wave_id
                                       AND e.state = 'done' AND e.seq = 11)
             ) ORDER BY w.first_at)
      FROM waves w WHERE w.order_id = m.id), '[]'::jsonb)
  ) ORDER BY m.rnk, m.created_at DESC
), '[]'::jsonb)
FROM m;
$function$
;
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
    'delivery-report', (
      SELECT count(*)
      FROM public.otp_packaging_transport pt
      JOIN public.otp_orders o ON o.id = pt.order_id
      WHERE (p_location IS NULL OR o.order_location IS NULL OR o.order_location = p_location)
        AND pt.delivery_report_planned IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.otp_delivery_report cc WHERE cc.packaging_transport_id = pt.id)
    ),
    'credit-note', (
      SELECT count(*)
      FROM public.otp_credit_note cn
      WHERE (p_location IS NULL OR cn.order_location IS NULL OR cn.order_location = p_location)
        AND cn.status = 'pending'
    )
  );
$function$
;
CREATE OR REPLACE FUNCTION public.otp_recalc_delays()
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
DECLARE
  n integer;
  res jsonb := '{}'::jsonb;
BEGIN
  UPDATE public.otp_orders_acceptable t
     SET delay_minutes = public.otp_delay_minutes(o.order_acceptable_planned, t.created_at)
    FROM public.otp_orders o
   WHERE o.id = t.order_id AND t.delay_minutes IS NULL
     AND public.otp_delay_minutes(o.order_acceptable_planned, t.created_at) IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('otp_orders_acceptable', n);

  UPDATE public.otp_proforma_invoice t
     SET delay_minutes = public.otp_delay_minutes(oa.proforma_invoice_planned, t.created_at)
    FROM public.otp_orders_acceptable oa
   WHERE oa.order_id = t.order_id AND t.delay_minutes IS NULL
     AND public.otp_delay_minutes(oa.proforma_invoice_planned, t.created_at) IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('otp_proforma_invoice', n);

  UPDATE public.otp_debit_note t
     SET delay_minutes = public.otp_delay_minutes(oa.debit_note_planned, t.created_at)
    FROM public.otp_orders_acceptable oa
   WHERE oa.order_id = t.order_id AND t.delay_minutes IS NULL
     AND public.otp_delay_minutes(oa.debit_note_planned, t.created_at) IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('otp_debit_note', n);

  UPDATE public.otp_check_inventory t
     SET delay_minutes = public.otp_delay_minutes(oa.check_inventory_planned, t.created_at)
    FROM public.otp_orders_acceptable oa
   WHERE oa.order_id = t.order_id AND t.delay_minutes IS NULL
     AND t.id = (SELECT x.id FROM public.otp_check_inventory x WHERE x.order_id = t.order_id ORDER BY x.created_at, x.id LIMIT 1)
     AND public.otp_delay_minutes(oa.check_inventory_planned, t.created_at) IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('otp_check_inventory', n);

  UPDATE public.otp_debit_note_for_invoice t
     SET delay_minutes = public.otp_delay_minutes(q.debit_note_planned, t.created_at)
    FROM public.otp_pre_invoice_queue q
   WHERE q.id = t.pre_invoice_queue_id AND t.delay_minutes IS NULL
     AND public.otp_delay_minutes(q.debit_note_planned, t.created_at) IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('otp_debit_note_for_invoice', n);

  UPDATE public.otp_make_invoice t
     SET delay_minutes = public.otp_delay_minutes(q.make_invoice_planned, t.created_at)
    FROM public.otp_pre_invoice_queue q
   WHERE q.id = t.pre_invoice_queue_id AND t.delay_minutes IS NULL
     AND public.otp_delay_minutes(q.make_invoice_planned, t.created_at) IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('otp_make_invoice', n);

  UPDATE public.otp_calibration_certificate t
     SET delay_minutes = public.otp_delay_minutes(mi.calibration_planned, t.created_at)
    FROM public.otp_make_invoice mi
   WHERE mi.id = t.make_invoice_id AND t.delay_minutes IS NULL
     AND public.otp_delay_minutes(mi.calibration_planned, t.created_at) IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('otp_calibration_certificate', n);

  UPDATE public.otp_delivery_report t
     SET delay_minutes = public.otp_delay_minutes(pt.delivery_report_planned, t.created_at)
    FROM public.otp_packaging_transport pt
   WHERE pt.id = t.packaging_transport_id AND t.delay_minutes IS NULL
     AND public.otp_delay_minutes(pt.delivery_report_planned, t.created_at) IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('otp_delivery_report', n);

  RETURN res;
END $function$
;
CREATE OR REPLACE FUNCTION public.otp_trg_delivery_report_set_delay()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.delay_minutes := public.otp_delay_minutes(
    (SELECT pt.delivery_report_planned FROM public.otp_packaging_transport pt WHERE pt.id = NEW.packaging_transport_id),
    NEW.created_at);
  RETURN NEW;
END $function$
;

COMMIT;
