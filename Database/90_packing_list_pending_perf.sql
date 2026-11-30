-- =====================================================================
-- 90_packing_list_pending_perf.sql
--
-- Packing List's Pending tab used to rebuild two things in application code on every load:
--   * the "new" bucket: every otp_check_inventory row + every acceptable row downloaded and
--     compared in memory (the other stages read a pending view instead);
--   * the quotation-drift reconciliation: for EVERY order ever scanned (700+), queue / ledger /
--     indent rows and the full order row were downloaded in chunks of 100 just to find the one or
--     two orders whose live items differ from what Packing List has accounted for.
-- That was ~47 sequential-ish requests and 2.2 MB per load (up to ~20 s on a distant server).
--
--   * otp_v_check_inventory_new_pending  - orders with a planned date and NO scan yet, each with its
--                                          order row, shaped like the old
--                                          select("*, order:otp_orders(*)") on otp_orders_acceptable.
--   * otp_packing_list_drift()           - the reconciliation in one query: for every scanned order,
--                                          live item qty minus what was accounted for (queued to
--                                          Pre-Invoice across all waves + still-pending shortage ledger
--                                          rows + still-open Indent Creation rows); only orders with a
--                                          non-zero difference are returned, as [{name, delta}].
--                                          Same rules as diffsFor / loadAccounted in
--                                          app/api/otp-supabase/packing-list/route.ts.
-- Read-only; safe to re-run.
-- =====================================================================

DROP VIEW IF EXISTS public.otp_v_check_inventory_new_pending;
CREATE VIEW public.otp_v_check_inventory_new_pending AS
SELECT
  a.*,
  to_jsonb(o.*) AS "order"
FROM public.otp_orders_acceptable a
JOIN public.otp_orders o ON o.id = a.order_id
WHERE a.check_inventory_planned IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.otp_check_inventory ci WHERE ci.order_id = a.order_id);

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
  d AS (
    SELECT COALESCE(l.order_id, a.order_id) AS order_id,
           COALESCE(l.name, a.name) AS name,
           COALESCE(l.qty, 0) - COALESCE(a.qty, 0) AS delta
    FROM live l
    FULL JOIN acc a ON a.order_id = l.order_id AND a.k = l.k
  )
  SELECT d.order_id,
         jsonb_agg(jsonb_build_object('name', d.name, 'delta', d.delta) ORDER BY d.name) AS diffs
  FROM d
  WHERE d.delta <> 0
  GROUP BY d.order_id;
$$;

REVOKE ALL ON FUNCTION public.otp_packing_list_drift() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.otp_packing_list_drift() TO service_role;
