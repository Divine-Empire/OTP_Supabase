-- =====================================================================
-- 114_dashboard_crm_rpc.sql
--
-- otp_dashboard_crm(p_crms, p_locations): the CRM Dashboard cards, as distinct-order counts for the
-- IST calendar day. Returns { total: {...}, byCrm: { "<crm>": {...} } }; each map has keys
--   orders                       orders created today
--   accept_target / accept_done  Order Acceptable: planned today / accepted today
--   indent_target / indent_done  Indent Generation: indent row created today / indent submitted today
--   recv_target   / recv_done    Material Receiving: indent_created_at + receiving_lead_time days falls today / received today
--   deliv_target  / deliv_done   Delivery Report: delivery_report_planned today / delivery report filed today
-- A missing key = 0. "done" counts every order finished today, planned today or not (so done can exceed target).
-- p_crms / p_locations: NULL = no filter; orders with no CRM / no location always count (otp_dashboard_metrics rule).
-- Read-only; safe to re-run.
-- =====================================================================
CREATE OR REPLACE FUNCTION public.otp_dashboard_crm(p_crms text[] DEFAULT NULL, p_locations text[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
WITH d AS (
  SELECT date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' AS a,
         date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' + interval '1 day' AS b
),
o AS (
  SELECT id, COALESCE(crm_name, '') AS crm, created_at, order_acceptable_planned
  FROM public.otp_orders
  WHERE (p_crms IS NULL OR COALESCE(crm_name, '') = '' OR crm_name = ANY (p_crms))
    AND (p_locations IS NULL OR COALESCE(order_location, '') = '' OR order_location = ANY (p_locations))
),
ev AS (
  SELECT o.crm, 'orders' AS k, o.id AS oid FROM o, d WHERE o.created_at >= d.a AND o.created_at < d.b
  UNION ALL SELECT o.crm, 'accept_target', o.id FROM o, d WHERE o.order_acceptable_planned >= d.a AND o.order_acceptable_planned < d.b
  UNION ALL SELECT o.crm, 'accept_done', o.id FROM o JOIN public.otp_orders_acceptable x ON x.order_id = o.id, d WHERE x.created_at >= d.a AND x.created_at < d.b
  UNION ALL SELECT o.crm, 'indent_target', o.id FROM o JOIN public.otp_indent_creation x ON x.order_id = o.id, d WHERE x.created_at >= d.a AND x.created_at < d.b
  UNION ALL SELECT o.crm, 'indent_done', o.id FROM o JOIN public.otp_indent_creation x ON x.order_id = o.id, d WHERE x.indent_created_at >= d.a AND x.indent_created_at < d.b
  UNION ALL SELECT o.crm, 'recv_target', o.id FROM o JOIN public.otp_indent_creation x ON x.order_id = o.id, d
    WHERE x.indent_created_at + x.receiving_lead_time * interval '1 day' >= d.a AND x.indent_created_at + x.receiving_lead_time * interval '1 day' < d.b
  UNION ALL SELECT o.crm, 'recv_done', o.id FROM o JOIN public.otp_indent_creation x ON x.order_id = o.id, d WHERE x.material_received_at >= d.a AND x.material_received_at < d.b
  UNION ALL SELECT o.crm, 'deliv_target', o.id FROM o JOIN public.otp_packaging_transport x ON x.order_id = o.id, d WHERE x.delivery_report_planned >= d.a AND x.delivery_report_planned < d.b
  UNION ALL SELECT o.crm, 'deliv_done', o.id FROM o JOIN public.otp_delivery_report x ON x.order_id = o.id, d WHERE x.created_at >= d.a AND x.created_at < d.b
),
n AS (SELECT crm, k, count(DISTINCT oid) AS c FROM ev GROUP BY crm, k),
t AS (SELECT k, sum(c) AS c FROM n GROUP BY k)
SELECT jsonb_build_object(
  'total', COALESCE((SELECT jsonb_object_agg(k, c) FROM t), '{}'::jsonb),
  'byCrm', COALESCE((SELECT jsonb_object_agg(crm, m) FROM (SELECT crm, jsonb_object_agg(k, c) AS m FROM n GROUP BY crm) s), '{}'::jsonb)
);
$$;

GRANT EXECUTE ON FUNCTION public.otp_dashboard_crm(text[], text[]) TO service_role;
