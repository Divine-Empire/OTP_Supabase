-- =====================================================================
-- 101_released_stock_owed_indent.sql
--
-- Follow-up to 100: qty freed by a CRM edit request counts as accounted for its source order only while it is
-- still unclaimed (qty_remaining). Once another order takes it, the app gives the source order a fresh Indent
-- for that qty (packing-list route, consumeReleased), so the taken part is accounted by the Indent instead.
-- Only the `rel` CTE changed (qty_released -> qty_remaining). Safe to re-run.
-- =====================================================================

CREATE OR REPLACE FUNCTION public.otp_packing_list_drift()
RETURNS TABLE (order_id uuid, diffs jsonb)
LANGUAGE sql
STABLE
AS $$
  WITH scanned AS (
    SELECT DISTINCT ci.order_id FROM public.otp_check_inventory ci
  ),
  live AS (
    SELECT o.id AS order_id,
           lower(btrim(e->>'item_name')) AS k,
           min(e->>'item_name') AS name,
           sum(COALESCE((e->>'quantity')::numeric, 0)) AS qty
    FROM public.otp_orders o
    JOIN scanned s ON s.order_id = o.id,
    LATERAL jsonb_array_elements(COALESCE(o.items, '[]'::jsonb)) e
    WHERE COALESCE(btrim(e->>'item_name'), '') <> ''
    GROUP BY o.id, lower(btrim(e->>'item_name'))
  ),
  acc AS (
    SELECT u.order_id, u.k, min(u.name) AS name, sum(u.qty) AS qty
    FROM (
      SELECT q.order_id, lower(btrim(e->>'item_name')) AS k, e->>'item_name' AS name, COALESCE((e->>'qty')::numeric, 0) AS qty
      FROM public.otp_pre_invoice_queue q
      JOIN scanned s ON s.order_id = q.order_id,
      LATERAL jsonb_array_elements(COALESCE(q.items, '[]'::jsonb)) e
      UNION ALL
      SELECT l.order_id, lower(btrim(l.item_name)), l.item_name, l.shortage_qty
      FROM public.otp_check_inventory_shortage l
      JOIN scanned s ON s.order_id = l.order_id
      WHERE l.status = 'pending'
      UNION ALL
      SELECT i.order_id, lower(btrim(e->>'item_name')), e->>'item_name', COALESCE((e->>'qty')::numeric, 0)
      FROM public.otp_indent_creation i
      JOIN scanned s ON s.order_id = i.order_id,
      LATERAL jsonb_array_elements(COALESCE(i.items, '[]'::jsonb)) e
      WHERE i.material_received IS NULL
    ) u
    WHERE COALESCE(u.k, '') <> ''
    GROUP BY u.order_id, u.k
  ),
  rel AS (
    SELECT r.source_order_id AS order_id, lower(btrim(r.item_name)) AS k, sum(r.qty_remaining) AS qty
    FROM public.otp_released_stock r
    JOIN scanned s ON s.order_id = r.source_order_id
    WHERE r.from_edit_request
    GROUP BY r.source_order_id, lower(btrim(r.item_name))
  ),
  g AS (
    SELECT COALESCE(l.order_id, a.order_id) AS order_id,
           COALESCE(l.k, a.k) AS k,
           COALESCE(l.name, a.name) AS name,
           COALESCE(l.qty, 0) - COALESCE(a.qty, 0) AS gap
    FROM live l
    FULL JOIN acc a ON a.order_id = l.order_id AND a.k = l.k
  ),
  d AS (
    SELECT g.order_id, g.name,
           g.gap - LEAST(COALESCE(r.qty, 0), GREATEST(0, g.gap)) AS delta
    FROM g
    LEFT JOIN rel r ON r.order_id = g.order_id AND r.k = g.k
  )
  SELECT d.order_id,
         jsonb_agg(jsonb_build_object('name', d.name, 'delta', d.delta) ORDER BY d.name) AS diffs
  FROM d
  WHERE d.delta <> 0
  GROUP BY d.order_id;
$$;

REVOKE ALL ON FUNCTION public.otp_packing_list_drift() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.otp_packing_list_drift() TO service_role;
