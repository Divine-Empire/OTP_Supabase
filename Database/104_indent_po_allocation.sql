-- =====================================================================
-- 104_indent_po_allocation.sql
--
-- PFMS consolidates same-item indents at Indent Approval (one kept, the rest
-- rejected), so an OTP indent's own PFMS number can't be followed to a PO.
-- Instead, at PFMS PO Entry the purchaser ticks which OTP indent items each
-- PO line covers (and how much). One row here = one such allocation:
--   OTP indent item  ->  PO number + the PFMS indent that PO line is on.
-- That PFMS indent number is what OTP later asks PFMS for live status.
-- Writes go only through otp_allocate_po() so over-allocation is checked
-- under a row lock (two POs can't both take the same pending qty).
-- =====================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS public.otp_indent_po_allocation (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  indent_creation_id uuid NOT NULL REFERENCES public.otp_indent_creation(id) ON DELETE CASCADE,
  order_id           uuid NOT NULL REFERENCES public.otp_orders(id) ON DELETE CASCADE,
  item_code          text,
  item_name          text NOT NULL,
  qty                numeric NOT NULL CHECK (qty > 0),
  po_number          text NOT NULL,
  pfms_indent_no     text NOT NULL,
  allocated_by       text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS otp_indent_po_allocation_indent_idx ON public.otp_indent_po_allocation (indent_creation_id);
CREATE INDEX IF NOT EXISTS otp_indent_po_allocation_order_idx ON public.otp_indent_po_allocation (order_id);
ALTER TABLE public.otp_indent_po_allocation ENABLE ROW LEVEL SECURITY;

-- p_rows: [{indent_creation_id, item_name, item_code, qty, pfms_indent_no}]
CREATE OR REPLACE FUNCTION public.otp_allocate_po(p_po_number text, p_by text, p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  r    record;
  ic   record;
  need numeric;
  done numeric;
  n    integer := 0;
BEGIN
  IF coalesce(trim(p_po_number), '') = '' THEN RAISE EXCEPTION 'PO number is required'; END IF;
  FOR r IN SELECT * FROM jsonb_to_recordset(p_rows)
             AS x(indent_creation_id uuid, item_name text, item_code text, qty numeric, pfms_indent_no text)
  LOOP
    SELECT id, order_id, items, indent_created_at, material_received INTO ic
      FROM public.otp_indent_creation WHERE id = r.indent_creation_id FOR UPDATE;
    IF NOT FOUND OR ic.indent_created_at IS NULL OR ic.material_received IS NOT NULL THEN
      RAISE EXCEPTION '%: this OTP indent is no longer awaiting material', r.item_name;
    END IF;
    SELECT coalesce(sum((it->>'qty')::numeric), 0) INTO need
      FROM jsonb_array_elements(ic.items) it
     WHERE lower(trim(it->>'item_name')) = lower(trim(r.item_name));
    SELECT coalesce(sum(a.qty), 0) INTO done
      FROM public.otp_indent_po_allocation a
     WHERE a.indent_creation_id = r.indent_creation_id AND lower(trim(a.item_name)) = lower(trim(r.item_name));
    IF r.qty IS NULL OR r.qty <= 0 OR done + r.qty > need THEN
      RAISE EXCEPTION '%: only % left to allocate on this OTP indent', r.item_name, greatest(need - done, 0);
    END IF;
    IF coalesce(trim(r.pfms_indent_no), '') = '' THEN RAISE EXCEPTION '%: PFMS indent number is required', r.item_name; END IF;
    INSERT INTO public.otp_indent_po_allocation
      (indent_creation_id, order_id, item_code, item_name, qty, po_number, pfms_indent_no, allocated_by)
    VALUES (r.indent_creation_id, ic.order_id, r.item_code, r.item_name, r.qty, trim(p_po_number), trim(r.pfms_indent_no), p_by);
    n := n + 1;
  END LOOP;
  RETURN n;
END;
$$;

REVOKE ALL ON FUNCTION public.otp_allocate_po(text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.otp_allocate_po(text, text, jsonb) TO service_role;

COMMIT;
