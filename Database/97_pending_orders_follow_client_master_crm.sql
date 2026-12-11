-- 97: pending OTP orders follow the company's CRM in lto_client_master.
--
-- Problem: otp_orders.crm_name is copied from the parent enquiry/lead when the order is created.
-- Client Master CRM changes only propagate to OPEN leads/enquiries (LTO Database/31), so orders
-- already converted kept the old CRM and the new CRM could not see them (CRM scope = crm_name).
--
-- 1. otp_order_is_pending(order_id): true when the order is still in one of the sidebar stages
--    Order Acceptable .. Make Invoice (same rules as otp_pending_counts(), Database/72).
-- 2. Trigger on lto_client_master: when crm_name changes, every PENDING otp_orders row of that
--    company (lto_norm_company match) gets the new CRM. Finished orders are never touched.
--    otp_trg_orders_normalize_crm_name (96) still writes the canonical full name.
-- 3. One-time backfill of the pending orders whose CRM already differs.
-- Backup: bk_otp_orders_crm_name_20261210 (id, old crm_name, new crm_name).

CREATE OR REPLACE FUNCTION public.otp_order_is_pending(p_order_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.otp_orders o
             WHERE o.id = p_order_id AND o.order_acceptable_planned IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM public.otp_orders_acceptable oa WHERE oa.order_id = o.id))
 OR EXISTS (SELECT 1 FROM public.otp_orders_acceptable oa
             WHERE oa.order_id = p_order_id AND oa.proforma_invoice_planned IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM public.otp_proforma_invoice pi WHERE pi.order_id = oa.order_id))
 OR EXISTS (SELECT 1 FROM public.otp_orders_acceptable oa
             WHERE oa.order_id = p_order_id AND oa.check_inventory_planned IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM public.otp_check_inventory ci WHERE ci.order_id = oa.order_id))
 OR EXISTS (SELECT 1 FROM public.otp_check_inventory_shortage s
             WHERE s.order_id = p_order_id AND s.status = 'pending')
 OR EXISTS (SELECT 1 FROM public.otp_indent_creation ic
             WHERE ic.order_id = p_order_id AND ic.indent_created_at IS NULL AND ic.material_received IS NULL)
 OR EXISTS (SELECT 1 FROM public.otp_pre_invoice_queue q
             WHERE q.order_id = p_order_id AND q.status = 'pending')
 OR EXISTS (SELECT 1 FROM public.otp_pre_invoice_queue q
             WHERE q.order_id = p_order_id AND q.debit_note_planned IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM public.otp_debit_note_for_invoice d WHERE d.pre_invoice_queue_id = q.id))
 OR EXISTS (SELECT 1 FROM public.otp_pre_invoice_queue q
             WHERE q.order_id = p_order_id AND q.make_invoice_planned IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM public.otp_make_invoice mi WHERE mi.pre_invoice_queue_id = q.id))
$$;

CREATE OR REPLACE FUNCTION public.otp_sync_pending_orders_from_client_master()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NEW.crm_name IS NULL OR btrim(NEW.crm_name) = '' THEN
    RETURN NEW;
  END IF;
  UPDATE public.otp_orders o
     SET crm_name = NEW.crm_name
   WHERE public.lto_norm_company(o.company_name) = public.lto_norm_company(NEW.company_name)
     AND o.crm_name IS DISTINCT FROM public.otp_canonical_crm_name(NEW.crm_name)
     AND public.otp_order_is_pending(o.id);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS otp_trg_client_master_crm_to_pending_orders ON public.lto_client_master;
CREATE TRIGGER otp_trg_client_master_crm_to_pending_orders
AFTER UPDATE OF crm_name ON public.lto_client_master
FOR EACH ROW
WHEN (OLD.crm_name IS DISTINCT FROM NEW.crm_name)
EXECUTE FUNCTION public.otp_sync_pending_orders_from_client_master();

-- One-time backfill. Companies with several client-master rows holding different CRMs are skipped.
CREATE TABLE IF NOT EXISTS public.bk_otp_orders_crm_name_20261210 (
  id uuid, old_crm_name text, new_crm_name text
);

WITH cm AS (
  SELECT public.lto_norm_company(company_name) AS k, min(crm_name) AS crm
    FROM public.lto_client_master
   WHERE crm_name IS NOT NULL AND btrim(crm_name) <> ''
   GROUP BY 1
  HAVING count(DISTINCT upper(btrim(crm_name))) = 1
), todo AS (
  SELECT o.id, o.crm_name AS old_crm, public.otp_canonical_crm_name(cm.crm) AS new_crm
    FROM public.otp_orders o
    JOIN cm ON cm.k = public.lto_norm_company(o.company_name)
   WHERE public.otp_order_is_pending(o.id)
     AND o.crm_name IS DISTINCT FROM public.otp_canonical_crm_name(cm.crm)
     AND EXISTS (SELECT 1 FROM public.lto_dropdown d
                  WHERE d.category = 'crm_name' AND upper(btrim(d.value)) = upper(btrim(public.otp_canonical_crm_name(cm.crm))))
), bk AS (
  INSERT INTO public.bk_otp_orders_crm_name_20261210 SELECT id, old_crm, new_crm FROM todo RETURNING id
)
UPDATE public.otp_orders o
   SET crm_name = t.new_crm
  FROM todo t
 WHERE o.id = t.id;
