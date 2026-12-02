-- 94: Packing List History search also matches the item names packed in that wave
-- (otp_check_inventory.items[].item_name where scanned_qty > 0). Same view as 78, only
-- search_text gets the packed item names appended. Safe to re-run.
CREATE OR REPLACE VIEW public.otp_v_check_inventory_history AS
SELECT
  ci.*,
  to_jsonb(o.*) AS "order",
  NULLIF(o.crm_name, '')       AS crm_name,
  NULLIF(o.order_location, '') AS order_location,
  (
    NOT EXISTS (
      SELECT 1 FROM public.otp_pre_invoice_queue q
      WHERE (q.source_id = ci.id OR ci.id = ANY (q.merged_source_ids))
        AND NOT (q.status = 'pending' OR (q.status = 'cancelled' AND jsonb_array_length(COALESCE(q.items, '[]'::jsonb)) = 0))
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.otp_indent_creation ic
      WHERE ic.check_inventory_id = ci.id AND (ic.indent_created_at IS NOT NULL OR ic.material_received IS NOT NULL)
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.otp_check_inventory_shortage s
      WHERE s.check_inventory_id = ci.id AND s.status <> 'pending'
    )
  ) AS is_editable,
  lower(concat_ws(' ',
    ci.availability_status, ci.remark, ci.created_by, ci.warehouse_location, ci.customer_wants_material_as,
    o.order_no, o.company_name, o.quotation_number, o.crm_name, o.contact_person, o.phone_number, o.po_number,
    (
      SELECT string_agg(it->>'item_name', ' ')
      FROM jsonb_array_elements(COALESCE(ci.items, '[]'::jsonb)) it
      WHERE COALESCE((it->>'scanned_qty')::numeric, 0) > 0
    )
  )) AS search_text
FROM public.otp_check_inventory ci
LEFT JOIN public.otp_orders o ON o.id = ci.order_id;

NOTIFY pgrst, 'reload schema';
