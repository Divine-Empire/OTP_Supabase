-- =====================================================================
-- 99_packing_list_hold_priority.sql
--
-- Packing List: an order can be put On-Hold and given a priority.
--   is_hold   true = shown only in the On-Hold tab until someone unholds it
--   priority  'high' (light-red row, listed first) | 'low' (default, normal row)
--   hold_by / hold_at  who last held OR unheld the order, and when
-- A high-priority order cannot be held (enforced in the API and the UI).
-- The Packing List pending views carry the whole order as JSON, so no view change is needed.
-- Safe to re-run.
-- =====================================================================
ALTER TABLE public.otp_orders
  ADD COLUMN IF NOT EXISTS is_hold  boolean     NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS priority text        NOT NULL DEFAULT 'low',
  ADD COLUMN IF NOT EXISTS hold_by  text,
  ADD COLUMN IF NOT EXISTS hold_at  timestamptz;

DO $$ BEGIN
  ALTER TABLE public.otp_orders ADD CONSTRAINT otp_orders_priority_check CHECK (priority IN ('high', 'low'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
