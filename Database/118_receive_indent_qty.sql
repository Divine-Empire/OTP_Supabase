-- =====================================================================
-- 118_receive_indent_qty.sql
--
-- 1. Material Receiving takes a received qty per item. otp_receive_indent_qty() replaces otp_receive_indent_items() (117):
--      * everything pending arrived -> the row itself is closed (material_received = 'Yes');
--      * otherwise the received qty moves to a new closed row (History) with its share of the PO links (oldest PO
--        first); the rest stays on the original open row, so its id, planned date and Purchase numbers do not change.
--    The received qty gets otp_check_inventory_shortage rows, which puts the order back in Packing List.
--    One transaction under the same row lock otp_allocate_po (104) takes.
-- 2. otp_check_inventory_shortage also bumps otp_monitor_version (109): a receipt puts an order back in Packing
--    List without touching any other table the Warehouse Monitor watches.
-- Safe to re-run. Changes no rows. 117's function stays for the app version still deployed; drop it afterwards:
--   DROP FUNCTION public.otp_receive_indent_items(uuid, text[], text);
-- =====================================================================
BEGIN;

-- p_received: [{item_name, qty}]. Returns how many items still have qty waiting on this indent.
CREATE OR REPLACE FUNCTION public.otp_receive_indent_qty(p_indent_id uuid, p_received jsonb, p_by text)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  ic       public.otp_indent_creation;
  a        public.otp_indent_po_allocation;
  r        record;
  e        record;
  have     numeric;
  remain   numeric;
  take     numeric;
  got      jsonb := '[]';
  rest     jsonb := '[]';
  got_nos  text[] := '{}';
  rest_nos text[] := '{}';
  new_id   uuid;
BEGIN
  SELECT * INTO ic FROM public.otp_indent_creation WHERE id = p_indent_id FOR UPDATE;
  IF NOT FOUND OR ic.indent_created_at IS NULL OR ic.material_received IS NOT NULL THEN
    RAISE EXCEPTION 'This indent is already closed or cancelled. Refresh the page.';
  END IF;
  IF jsonb_array_length(p_received) = 0 THEN RAISE EXCEPTION 'Select at least one received item'; END IF;

  FOR r IN SELECT lower(trim(x.item_name)) AS k, min(x.item_name) AS item_name, sum(x.qty) AS qty
             FROM jsonb_to_recordset(p_received) AS x(item_name text, qty numeric) GROUP BY 1
  LOOP
    SELECT sum((it->>'qty')::numeric) INTO have FROM jsonb_array_elements(ic.items) it WHERE lower(trim(it->>'item_name')) = r.k;
    -- Less pending than the screen showed: part of it was received from another screen meanwhile.
    IF have IS NULL OR r.qty > have THEN
      RAISE EXCEPTION '%: only % pending on this indent. Refresh the page.', r.item_name, coalesce(have, 0);
    END IF;
    IF r.qty IS NULL OR r.qty <= 0 OR (r.qty <> trunc(r.qty) AND r.qty <> have) THEN
      RAISE EXCEPTION '%: received qty must be a whole number from 1 to %', r.item_name, have;
    END IF;
  END LOOP;

  -- Split line by line (an old indent can hold the same item on two lines: the first line fills first).
  FOR e IN
    SELECT l.it, l.n, l.qty, greatest(least(l.qty, coalesce(w.qty, 0) - l.before), 0) AS hit
      FROM (SELECT it, n::int AS n, (it->>'qty')::numeric AS qty,
                   coalesce(sum((it->>'qty')::numeric) OVER (PARTITION BY lower(trim(it->>'item_name')) ORDER BY n ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS before
              FROM jsonb_array_elements(ic.items) WITH ORDINALITY t(it, n)) l
      LEFT JOIN (SELECT lower(trim(x.item_name)) AS k, sum(x.qty) AS qty
                   FROM jsonb_to_recordset(p_received) AS x(item_name text, qty numeric) GROUP BY 1) w ON w.k = lower(trim(l.it->>'item_name'))
     ORDER BY l.n
  LOOP
    IF e.hit > 0 THEN
      got := got || jsonb_build_array(e.it || jsonb_build_object('qty', e.hit));
      got_nos := got_nos || ic.pfms_indent_nos[e.n];
    END IF;
    IF e.hit < e.qty THEN
      rest := rest || jsonb_build_array(e.it || jsonb_build_object('qty', e.qty - e.hit));
      rest_nos := rest_nos || ic.pfms_indent_nos[e.n];
    END IF;
  END LOOP;

  IF jsonb_array_length(rest) = 0 THEN
    UPDATE public.otp_indent_creation
       SET material_received = 'Yes', material_received_by = p_by, material_received_at = now()
     WHERE id = ic.id;
  ELSE
    -- Purchase numbers are one per item in item order; an older row that saved only its first number keeps it on both.
    IF cardinality(ic.pfms_indent_nos) IS DISTINCT FROM jsonb_array_length(ic.items) THEN
      got_nos := ic.pfms_indent_nos;
      rest_nos := ic.pfms_indent_nos;
    END IF;
    INSERT INTO public.otp_indent_creation
      (order_id, check_inventory_id, items, indent_creation_for, created_by, warehouse_location, receiving_lead_time, inventory_photo_url,
       remarks, indent_created_at, material_received, material_received_by, material_received_at, created_at, pfms_indent_nos, pfms_error)
    VALUES (ic.order_id, ic.check_inventory_id, got, ic.indent_creation_for, ic.created_by, ic.warehouse_location, ic.receiving_lead_time,
       ic.inventory_photo_url, ic.remarks, ic.indent_created_at, 'Yes', p_by, now(), ic.created_at, got_nos, ic.pfms_error)
    RETURNING id INTO new_id;

    FOR r IN SELECT lower(trim(it->>'item_name')) AS k, sum((it->>'qty')::numeric) AS qty FROM jsonb_array_elements(got) it GROUP BY 1
    LOOP
      remain := r.qty;
      FOR a IN SELECT * FROM public.otp_indent_po_allocation
                WHERE indent_creation_id = ic.id AND lower(trim(item_name)) = r.k ORDER BY created_at, id
      LOOP
        EXIT WHEN remain <= 0;
        take := least(a.qty, remain);
        IF take = a.qty THEN
          UPDATE public.otp_indent_po_allocation SET indent_creation_id = new_id WHERE id = a.id;
        ELSE
          UPDATE public.otp_indent_po_allocation SET qty = a.qty - take WHERE id = a.id;
          INSERT INTO public.otp_indent_po_allocation (indent_creation_id, order_id, item_code, item_name, qty, po_number, pfms_indent_no, allocated_by, created_at)
          VALUES (new_id, a.order_id, a.item_code, a.item_name, take, a.po_number, a.pfms_indent_no, a.allocated_by, a.created_at);
        END IF;
        remain := remain - take;
      END LOOP;
    END LOOP;
    UPDATE public.otp_indent_creation SET items = rest, pfms_indent_nos = rest_nos WHERE id = ic.id;
  END IF;

  INSERT INTO public.otp_check_inventory_shortage (order_id, check_inventory_id, item_code, item_name, shortage_qty)
  SELECT ic.order_id, ic.check_inventory_id, coalesce(it->>'item_code', ''), it->>'item_name', (it->>'qty')::numeric
    FROM jsonb_array_elements(got) it;

  RETURN jsonb_array_length(rest);
END;
$$;

REVOKE ALL ON FUNCTION public.otp_receive_indent_qty(uuid, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.otp_receive_indent_qty(uuid, jsonb, text) TO service_role;

DROP TRIGGER IF EXISTS otp_trg_monitor_bump ON public.otp_check_inventory_shortage;
CREATE TRIGGER otp_trg_monitor_bump AFTER INSERT OR UPDATE OR DELETE ON public.otp_check_inventory_shortage
  FOR EACH STATEMENT EXECUTE FUNCTION public.otp_monitor_bump();

COMMIT;
