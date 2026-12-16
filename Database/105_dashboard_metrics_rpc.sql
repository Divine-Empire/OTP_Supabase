-- =====================================================================
-- 105_dashboard_metrics_rpc.sql
--
-- otp_dashboard_metrics(p_crms, p_locations): the 8 Dashboard cards in one query, each a count of
-- DISTINCT orders. Replaces otp_dashboard_summary (79), which fed the old KPIs and charts.
--   p_crms / p_locations  NULL = no filter. Orders with no CRM / no location always count (same rule
--                         as otp_pending_counts and lib/access.ts).
--   "today" is the IST calendar day.
--   PL pending  = same rule as the sidebar: planned and no otp_check_inventory row, or a pending shortage.
--   P&D pending = same rule as the sidebar: packaging_transport_planned set, no submitted otp_packaging_transport.
-- Read-only; safe to re-run.
-- =====================================================================
DROP FUNCTION IF EXISTS public.otp_dashboard_summary(text);

CREATE OR REPLACE FUNCTION public.otp_dashboard_metrics(p_crms text[] DEFAULT NULL, p_locations text[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
WITH d AS (
  SELECT date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' AS t0
),
o AS (
  SELECT id, priority FROM public.otp_orders
  WHERE (p_crms IS NULL OR COALESCE(crm_name, '') = '' OR crm_name = ANY (p_crms))
    AND (p_locations IS NULL OR COALESCE(order_location, '') = '' OR order_location = ANY (p_locations))
),
pl AS (  -- every order with a PL planned date (pending or not) + whether it is still pending in PL
  SELECT o.id, o.priority, oa.check_inventory_planned AS planned,
         (oa.check_inventory_planned IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM public.otp_check_inventory ci WHERE ci.order_id = o.id))
         OR EXISTS (SELECT 1 FROM public.otp_check_inventory_shortage s WHERE s.order_id = o.id AND s.status = 'pending') AS pending
  FROM o LEFT JOIN public.otp_orders_acceptable oa ON oa.order_id = o.id
),
moved AS (  -- orders with a wave that entered Pre-Invoice today
  SELECT DISTINCT q.order_id FROM public.otp_pre_invoice_queue q, d
  WHERE q.status <> 'cancelled' AND q.created_at >= d.t0 AND q.created_at < d.t0 + interval '1 day'
    AND q.order_id IN (SELECT id FROM o)
),
pd AS (
  SELECT mi.order_id, mi.packaging_transport_planned AS planned
  FROM public.otp_make_invoice mi
  WHERE mi.order_id IN (SELECT id FROM o)
    AND mi.packaging_transport_planned IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.otp_packaging_transport pt WHERE pt.make_invoice_id = mi.id AND pt.status = 'submitted')
)
SELECT jsonb_build_object(
  'plToday',        (SELECT count(DISTINCT id) FROM pl, d WHERE pending AND planned >= d.t0 AND planned < d.t0 + interval '1 day'),
  'plOverdue',      (SELECT count(DISTINCT id) FROM pl, d WHERE pending AND planned < d.t0),
  'plTodayMoved',   (SELECT count(DISTINCT id) FROM pl, d WHERE id IN (SELECT order_id FROM moved) AND planned >= d.t0 AND planned < d.t0 + interval '1 day'),
  'movedOverdue',   (SELECT count(DISTINCT id) FROM pl, d WHERE id IN (SELECT order_id FROM moved) AND planned < d.t0),
  'pdToday',        (SELECT count(DISTINCT order_id) FROM pd, d WHERE planned >= d.t0 AND planned < d.t0 + interval '1 day'),
  'pdOverdue',      (SELECT count(DISTINCT order_id) FROM pd, d WHERE planned < d.t0),
  'editRequests',   (SELECT count(DISTINCT q.order_id) FROM public.otp_pre_invoice_queue q, d
                      WHERE q.status = 'pending' AND q.edit_request IS NOT NULL AND q.order_id IN (SELECT id FROM o)
                        AND (q.edit_request ->> 'requested_at')::timestamptz >= d.t0
                        AND (q.edit_request ->> 'requested_at')::timestamptz < d.t0 + interval '1 day'),
  'plHighPriority', (SELECT count(DISTINCT id) FROM pl WHERE pending AND priority = 'high')
);
$$;

GRANT EXECUTE ON FUNCTION public.otp_dashboard_metrics(text[], text[]) TO service_role;
