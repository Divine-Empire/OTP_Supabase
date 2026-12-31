-- 116: client Registration Form (OTP Client Master > View dialog).
-- lto_client_master.registration_attachment = the file's path in the PRIVATE bucket client-registration-forms
-- (not a URL: the form can carry PAN / bank details, the app hands out short-lived signed links).
-- No storage policy on purpose: only the service role (OTP server) can reach the bucket. Safe to re-run.
ALTER TABLE public.lto_client_master ADD COLUMN IF NOT EXISTS registration_attachment text;

CREATE OR REPLACE VIEW public.lto_client_master_list AS
 SELECT cm.uuid,
    cm.created_at,
    cm.company_name,
    pc.person_name AS client_name,
    pc.mobile AS client_mobile_number,
    cm.state,
    cm.billing_address,
    cm.gst_number,
    cm.company_group_name,
    cm.sc_name,
    cm.crm_name,
    cm.state_code,
    cm.credit_days,
    cm.credit_limit,
    cm.updated_at,
    cm.client_code,
    cm."isRelevant",
    cm.sales_type,
    cm.already_in_tracker,
    cm.service_crm_name,
    cm.client_type,
    cm.total_orders,
    cm.category,
    cm.registration_attachment
   FROM public.lto_client_master cm
     LEFT JOIN LATERAL ( SELECT c.person_name,
            c.mobile
           FROM public.lto_client_contacts c
          WHERE c.client_id = cm.uuid
          ORDER BY c.is_primary DESC, c.created_at
         LIMIT 1) pc ON true;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('client-registration-forms', 'client-registration-forms', false, 10485760,
        ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf'])
ON CONFLICT (id) DO NOTHING;

NOTIFY pgrst, 'reload schema';
