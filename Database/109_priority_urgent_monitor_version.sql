-- =====================================================================
-- 109_priority_urgent_monitor_version.sql
--
-- 1. otp_orders.priority values renamed: 'high' -> 'urgent', 'low' -> 'regular' (default 'regular').
-- 2. otp_dashboard_metrics counts 'urgent' instead of 'high'.
-- 3. otp_monitor_version: one counter row the Warehouse Monitor polls (a 1-row read) to learn
--    whether anything it shows changed; bumped by statement-level triggers on the pipeline tables.
-- Safe to re-run.
-- =====================================================================
BEGIN;

ALTER TABLE public.otp_orders DROP CONSTRAINT IF EXISTS otp_orders_priority_check;
UPDATE public.otp_orders SET priority = CASE priority WHEN 'high' THEN 'urgent' WHEN 'low' THEN 'regular' ELSE priority END
 WHERE priority IN ('high', 'low');
ALTER TABLE public.otp_orders ALTER COLUMN priority SET DEFAULT 'regular';
ALTER TABLE public.otp_orders ADD CONSTRAINT otp_orders_priority_check CHECK (priority IN ('urgent', 'regular'));

CREATE OR REPLACE FUNCTION public.otp_dashboard_metrics(p_crms text[] DEFAULT NULL::text[], p_locations text[] DEFAULT NULL::text[])
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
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
  'plHighPriority', (SELECT count(DISTINCT id) FROM pl WHERE pending AND priority = 'urgent')
);
$function$
;

CREATE TABLE IF NOT EXISTS public.otp_monitor_version (
  id      boolean PRIMARY KEY DEFAULT true CHECK (id),
  version bigint  NOT NULL DEFAULT 0
);
INSERT INTO public.otp_monitor_version (id) VALUES (true) ON CONFLICT DO NOTHING;
ALTER TABLE public.otp_monitor_version ENABLE ROW LEVEL SECURITY; -- service role only

CREATE OR REPLACE FUNCTION public.otp_monitor_bump() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN UPDATE public.otp_monitor_version SET version = version + 1; RETURN NULL; END $$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['otp_orders','otp_orders_acceptable','otp_check_inventory','otp_pre_invoice_queue','otp_make_invoice','otp_packaging_transport'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS otp_trg_monitor_bump ON public.%I', t);
    EXECUTE format('CREATE TRIGGER otp_trg_monitor_bump AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.otp_monitor_bump()', t);
  END LOOP;
END $$;

COMMIT;
