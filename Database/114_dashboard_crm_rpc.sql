-- =====================================================================
-- 114_dashboard_crm_rpc.sql
--
-- otp_dashboard_crm(p_crms, p_locations): the CRM and Accounts Dashboard cards, as distinct-order counts for the
-- IST calendar day. Returns { total: {...}, byCrm: { "<crm>": {...} } }; each map has key "orders"
-- (orders created today) and, per stage (accept, indent, recv, preinv, deliv; accounts: inv, pi, dn):
--   <stage>_target    planned today
--   <stage>_done      finished today, except the overdue ones counted in _od_done
--   <stage>_od_target overdue at the start of today: planned before today and not finished before today
--   <stage>_od_done   those of them finished today
--   <stage>_pending   every open row of the stage's page, due or not (rows, not orders: equals the page's own count)
-- Accounts also has "pay_pending" / "pay_amount" (Pro-Forma Invoices still waiting for payment: count, sum) and
-- "invoices" / "invoice_amount" (invoices made today: count, sum).
-- No snapshot table: planned and finished timestamps rebuild the start-of-day backlog at any time.
-- A missing key = 0. p_crms / p_locations: NULL = no filter; orders with no CRM / no location always count.
-- Read-only; safe to re-run.
-- =====================================================================
CREATE OR REPLACE FUNCTION public.otp_dashboard_crm(p_crms text[] DEFAULT NULL, p_locations text[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
WITH d AS (
  SELECT t AS a, t + interval '1 day' AS b
  FROM (SELECT date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' AS t) s
),
o AS (
  SELECT id, COALESCE(crm_name, '') AS crm, created_at, order_acceptable_planned
  FROM public.otp_orders
  WHERE (p_crms IS NULL OR COALESCE(crm_name, '') = '' OR crm_name = ANY (p_crms))
    AND (p_locations IS NULL OR COALESCE(order_location, '') = '' OR order_location = ANY (p_locations))
),
ind AS (
  -- Order Cancel closes the row as 'Cancelled' (115): no longer work. cancelled = cancelled before 115, when the row stayed open
  SELECT x.*, x.material_received IS NULL AND EXISTS (
    SELECT 1 FROM public.otp_order_cancel c
    WHERE c.order_id = x.order_id AND c.stage_key = 'indent_creation' AND c.cancelled_at >= x.created_at
  ) AS cancelled
  FROM public.otp_indent_creation x
  WHERE x.material_received IS DISTINCT FROM 'Cancelled'
),
-- one row per piece of stage work: row id, planned, finished, still open on its page, and whether it may count as overdue
w AS (
  SELECT 'accept' AS s, o.id AS oid, o.id AS rid, o.crm, o.order_acceptable_planned AS planned, x.created_at AS done,
         o.order_acceptable_planned IS NOT NULL AND x.id IS NULL AS is_open, true AS od_ok
  FROM o LEFT JOIN public.otp_orders_acceptable x ON x.order_id = o.id
  -- a Rejected indent never gets indent_created_at; the rejection finishes this stage, not Material Receiving
  UNION ALL SELECT 'indent', o.id, x.id, o.crm, x.created_at, COALESCE(x.indent_created_at, x.material_received_at),
         x.indent_created_at IS NULL AND x.material_received IS NULL, NOT x.cancelled
  FROM o JOIN ind x ON x.order_id = o.id
  UNION ALL SELECT 'recv', o.id, x.id, o.crm, x.indent_created_at + x.receiving_lead_time * interval '1 day', x.material_received_at,
         x.material_received IS NULL, NOT x.cancelled
  -- 'No' = material did not come: closed without a receipt, its qty goes back to Packing List as shortage
  FROM o JOIN ind x ON x.order_id = o.id WHERE x.indent_created_at IS NOT NULL AND x.material_received IS DISTINCT FROM 'No'
  -- Pre-Invoice stores no planned date: a wave is due the day Packing List sends it
  UNION ALL SELECT 'preinv', o.id, x.id, o.crm, x.created_at, x.invoiced_at, x.status = 'pending', true
  FROM o JOIN public.otp_pre_invoice_queue x ON x.order_id = o.id WHERE x.status <> 'cancelled'
  -- older delivery reports were never filed: only those due from 1 Dec 2026 count as overdue
  UNION ALL SELECT 'deliv', o.id, x.id, o.crm, x.delivery_report_planned, r.created_at,
         x.delivery_report_planned IS NOT NULL AND r.id IS NULL, x.delivery_report_planned >= '2026-12-01 00:00+05:30'
  FROM o JOIN public.otp_packaging_transport x ON x.order_id = o.id
  LEFT JOIN public.otp_delivery_report r ON r.packaging_transport_id = x.id
  -- Accounts: one row per wave (inv, dn) or order (pi); Order Cancel clears the wave's planned dates
  UNION ALL SELECT 'inv', o.id, x.id, o.crm, x.make_invoice_planned, m.created_at, m.id IS NULL, true
  FROM o JOIN public.otp_pre_invoice_queue x ON x.order_id = o.id
  LEFT JOIN public.otp_make_invoice m ON m.pre_invoice_queue_id = x.id WHERE x.make_invoice_planned IS NOT NULL
  UNION ALL SELECT 'dn', o.id, x.id, o.crm, x.debit_note_planned, n.created_at, n.id IS NULL, true
  FROM o JOIN public.otp_pre_invoice_queue x ON x.order_id = o.id
  LEFT JOIN public.otp_debit_note_for_invoice n ON n.pre_invoice_queue_id = x.id WHERE x.debit_note_planned IS NOT NULL
  UNION ALL SELECT 'pi', o.id, x.id, o.crm, x.proforma_invoice_planned, p.created_at, p.id IS NULL, true
  FROM o JOIN public.otp_orders_acceptable x ON x.order_id = o.id
  LEFT JOIN public.otp_proforma_invoice p ON p.order_id = o.id WHERE x.proforma_invoice_planned IS NOT NULL
),
f AS (
  SELECT w.s, w.oid, w.crm,
         w.planned >= d.a AND w.planned < d.b AS due_today,
         COALESCE(w.done >= d.a AND w.done < d.b, false) AS done_today,
         COALESCE(w.planned < d.a AND (w.done IS NULL OR w.done >= d.a) AND w.od_ok, false) AS overdue
  FROM w, d
),
ev AS (
  SELECT o.crm, 'orders' AS k, o.id AS oid FROM o, d WHERE o.created_at >= d.a AND o.created_at < d.b
  UNION ALL SELECT crm, s || '_target', oid FROM f WHERE due_today
  UNION ALL SELECT crm, s || '_done', oid FROM f WHERE done_today AND NOT overdue
  UNION ALL SELECT crm, s || '_od_target', oid FROM f WHERE overdue
  UNION ALL SELECT crm, s || '_od_done', oid FROM f WHERE overdue AND done_today
  UNION ALL SELECT crm, s || '_pending', rid FROM w WHERE is_open
),
-- a merged or shared invoice is saved on every wave with the same number and amount: count it once
bills AS (
  SELECT DISTINCT o.crm, m.invoice_number, m.total_bill_amount
  FROM o JOIN public.otp_make_invoice m ON m.order_id = o.id, d
  WHERE m.created_at >= d.a AND m.created_at < d.b
),
pay AS (
  SELECT o.crm, p.pi_amount FROM o JOIN public.otp_proforma_invoice p ON p.order_id = o.id WHERE p.payment_against_pi IS NULL
),
n AS (
  SELECT crm, k, count(DISTINCT oid)::numeric AS c FROM ev GROUP BY crm, k
  UNION ALL SELECT crm, 'pay_pending', count(*) FROM pay GROUP BY crm
  UNION ALL SELECT crm, 'pay_amount', COALESCE(round(sum(pi_amount)::numeric), 0) FROM pay GROUP BY crm
  UNION ALL SELECT crm, 'invoices', count(DISTINCT invoice_number) FROM bills GROUP BY crm
  UNION ALL SELECT crm, 'invoice_amount', COALESCE(round(sum(total_bill_amount)::numeric), 0) FROM bills GROUP BY crm
),
t AS (SELECT k, sum(c) AS c FROM n GROUP BY k)
SELECT jsonb_build_object(
  'total', COALESCE((SELECT jsonb_object_agg(k, c) FROM t), '{}'::jsonb),
  'byCrm', COALESCE((SELECT jsonb_object_agg(crm, m) FROM (SELECT crm, jsonb_object_agg(k, c) AS m FROM n GROUP BY crm) s), '{}'::jsonb)
);
$$;

GRANT EXECUTE ON FUNCTION public.otp_dashboard_crm(text[], text[]) TO service_role;
