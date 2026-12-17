-- SRN (serial) rules for Packing List.
-- 1. lto_item_commons.srn_required: items of this common must be packed with one serial per unit.
-- 2. otp_item_serials: one row per serial packed (item_key + serial must be unique across ALL orders). The PK index makes
--    the "already used?" check one indexed lookup however large the history grows; rows vanish with their order / Packing List row.
BEGIN;

ALTER TABLE public.lto_item_commons ADD COLUMN IF NOT EXISTS srn_required boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS public.otp_item_serials (
  item_key           text NOT NULL,  -- upper(item_code), else upper(item_name)
  serial_key         text NOT NULL,  -- upper(btrim(serial))
  serial_no          text NOT NULL,  -- as typed / scanned
  order_id           uuid NOT NULL REFERENCES public.otp_orders(id) ON DELETE CASCADE,
  check_inventory_id uuid REFERENCES public.otp_check_inventory(id) ON DELETE CASCADE,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_key, serial_key)
);
CREATE INDEX IF NOT EXISTS otp_item_serials_order_idx ON public.otp_item_serials (order_id);
ALTER TABLE public.otp_item_serials ENABLE ROW LEVEL SECURITY; -- server (service role) only

-- Serials already packed before this rule existed (first row wins on a repeat).
INSERT INTO public.otp_item_serials (item_key, serial_key, serial_no, order_id, check_inventory_id)
SELECT DISTINCT ON (k, s) k, s, sn, ci.order_id, ci.id
FROM public.otp_check_inventory ci,
     LATERAL jsonb_array_elements(ci.items) it,
     LATERAL (SELECT coalesce(nullif(upper(btrim(it->>'item_code')), ''), upper(btrim(it->>'item_name'))) k) a,
     LATERAL jsonb_array_elements_text(coalesce(it->'serials', '[]'::jsonb)) sn_t(sn),
     LATERAL (SELECT upper(btrim(sn)) s) b
WHERE btrim(sn) <> ''
ORDER BY k, s, ci.created_at
ON CONFLICT DO NOTHING;

COMMIT;

-- Only srn_required items are tracked: a bulk label may legitimately repeat on a normal item, so drop the rest.
-- (Run after lto_item_commons.srn_required has been filled from the item list.)
-- DELETE FROM public.otp_item_serials s WHERE NOT EXISTS (SELECT 1 FROM public.lto_items i JOIN public.lto_item_commons c ON c.uuid = i.common_uuid
--   WHERE c.srn_required AND (upper(btrim(i.item_code)) = s.item_key OR upper(btrim(i.item_name)) = s.item_key));

-- PFMS Add/Edit Item sets the flag through the existing common-fields RPC (new optional last argument; NULL = unchanged).
BEGIN;
DROP FUNCTION IF EXISTS public.lto_set_item_common_fields(uuid, text, text, text, text, numeric, text);
CREATE OR REPLACE FUNCTION public.lto_set_item_common_fields(p_item_uuid uuid, p_item_category text, p_purchaser text, p_updated_by text, p_common_item_name text DEFAULT NULL::text, p_gst_percent numeric DEFAULT NULL::numeric, p_hsn_code text DEFAULT NULL::text, p_srn_required boolean DEFAULT NULL::boolean)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_common uuid;
  v_new_name text;
  v_conflict_name text;
BEGIN
  SELECT common_uuid INTO v_common FROM public.lto_items WHERE uuid = p_item_uuid;
  IF v_common IS NULL THEN
    RAISE EXCEPTION 'ITEM_NOT_FOUND';
  END IF;

  IF p_common_item_name IS NOT NULL THEN
    v_new_name := btrim(p_common_item_name);
    IF v_new_name = '' THEN
      RAISE EXCEPTION 'COMMON_NAME_REQUIRED';
    END IF;

    SELECT common_item_name INTO v_conflict_name
    FROM public.lto_item_commons
    WHERE upper(btrim(common_item_name)) = upper(v_new_name)
      AND uuid <> v_common
    LIMIT 1;

    IF v_conflict_name IS NOT NULL THEN
      RAISE EXCEPTION 'DUPLICATE_COMMON_NAME:%', v_conflict_name;
    END IF;
  END IF;

  UPDATE public.lto_item_commons
  SET item_category = p_item_category,
      purchaser = p_purchaser,
      common_item_name = COALESCE(v_new_name, common_item_name),
      gst_percent = COALESCE(p_gst_percent, gst_percent),
      hsn_code = COALESCE(NULLIF(btrim(p_hsn_code), ''), hsn_code),
      srn_required = COALESCE(p_srn_required, srn_required),
      updated_at = now(),
      updated_by = p_updated_by
  WHERE uuid = v_common;
END;
$function$;
GRANT EXECUTE ON FUNCTION public.lto_set_item_common_fields(uuid, text, text, text, text, numeric, text, boolean) TO anon, authenticated, service_role;
COMMIT;
