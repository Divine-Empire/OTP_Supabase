-- =====================================================================
-- 117_receive_indent_items.sql
--
-- Material Receiving per item. otp_receive_indent_items() closes only the ticked items of an open indent:
--   * every item ticked  -> the row itself is closed (material_received = 'Yes'), as before;
--   * some items ticked  -> they move to a new closed row (History), with their PO links; the rest stay on the
--     original open row, so its id, planned date and Purchase numbers do not change.
-- The received items get otp_check_inventory_shortage rows, which puts the order back in Packing List.
-- One transaction under the same row lock otp_allocate_po (104) takes. Safe to re-run. Changes no rows.
-- =====================================================================
CREATE OR REPLACE FUNCTION public.otp_receive_indent_items(p_indent_id uuid, p_items text[], p_by text)
RETURNS integer -- how many items are still waiting on this indent
LANGUAGE plpgsql
AS $$
DECLARE
  ic       public.otp_indent_creation;
  keys     text[];
  got      jsonb;
  rest     jsonb;
  got_nos  text[];
  rest_nos text[];
  new_id   uuid;
BEGIN
  SELECT * INTO ic FROM public.otp_indent_creation WHERE id = p_indent_id FOR UPDATE;
  IF NOT FOUND OR ic.indent_created_at IS NULL OR ic.material_received IS NOT NULL THEN
    RAISE EXCEPTION 'This indent is already closed or cancelled. Refresh the page.';
  END IF;

  SELECT array_agg(DISTINCT lower(trim(x))) INTO keys FROM unnest(p_items) x;
  SELECT jsonb_agg(e ORDER BY n) FILTER (WHERE hit), coalesce(jsonb_agg(e ORDER BY n) FILTER (WHERE NOT hit), '[]'),
         array_agg(ic.pfms_indent_nos[n] ORDER BY n) FILTER (WHERE hit), array_agg(ic.pfms_indent_nos[n] ORDER BY n) FILTER (WHERE NOT hit)
    INTO got, rest, got_nos, rest_nos
    FROM (SELECT e, n::int AS n, coalesce(lower(trim(e->>'item_name')) = ANY (keys), false) AS hit
            FROM jsonb_array_elements(ic.items) WITH ORDINALITY t(e, n)) s;
  -- An item that is no longer on the row was received from another screen meanwhile.
  IF got IS NULL OR EXISTS (SELECT 1 FROM unnest(keys) k WHERE NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(got) e WHERE lower(trim(e->>'item_name')) = k)) THEN
    RAISE EXCEPTION 'Some of these items are no longer waiting on this indent. Refresh the page.';
  END IF;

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
    UPDATE public.otp_indent_po_allocation SET indent_creation_id = new_id
     WHERE indent_creation_id = ic.id AND lower(trim(item_name)) = ANY (keys);
    UPDATE public.otp_indent_creation SET items = rest, pfms_indent_nos = rest_nos WHERE id = ic.id;
  END IF;

  INSERT INTO public.otp_check_inventory_shortage (order_id, check_inventory_id, item_code, item_name, shortage_qty)
  SELECT ic.order_id, ic.check_inventory_id, coalesce(e->>'item_code', ''), e->>'item_name', (e->>'qty')::numeric
    FROM jsonb_array_elements(got) e;

  RETURN jsonb_array_length(rest);
END;
$$;

REVOKE ALL ON FUNCTION public.otp_receive_indent_items(uuid, text[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.otp_receive_indent_items(uuid, text[], text) TO service_role;
