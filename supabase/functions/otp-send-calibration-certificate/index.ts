// Edge Function: otp-send-calibration-certificate
//
// Calibration Certificate > History > "WhatsApp". For each selected otp_calibration_certificate row it
// sends the approved template "otp_calibration_certificate_softcopy" to the order's Contact Number
// (otp_orders.phone_number), with the certificate PDF (certificate_upload_url) attached as the header
// document, and records the outcome on the row (Database/93_calibration_whatsapp.sql):
//   success -> whatsapp_sent_status = 'sent', whatsapp_sent_at, whatsapp_sent_to, whatsapp_wamid, whatsapp_error = NULL
//   failure -> whatsapp_sent_status stays NULL (the row shows up in the next WhatsApp list),
//              whatsapp_error + whatsapp_attempted_at record why
// A row that is already 'sent' is never messaged again.
//
// Template (UTILITY, en) -- header: DOCUMENT; body:
//   Dear Sir/Madam,
//
//   Greetings from Divine Empire!
//
//   Please find attached the Non-NABL Calibration Certificate issued against your newly purchased lab item.
//
//   Invoice No.: {{1}}
//
//   Thank you for choosing Divine Empire!
//   ({{1}} = Invoice Number; created in Meta with a named/positional variable -- see the guide.)
//
// Request body: { ids: string[], testPhone?: string, dryRun?: boolean }
//   ids        otp_calibration_certificate ids (max MAX_ROWS per call; the app sends them in small batches)
//   testPhone  optional 10-digit number: the FIRST row's message goes there instead and NOTHING is written
//   dryRun     build the messages and return them without sending or writing anything
//
// Secrets (same Meta credentials the other functions use): WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID.
// Optional: OTP_WHATSAPP_CERTIFICATE_TEMPLATE (default below), WHATSAPP_TEMPLATE_LANGUAGE (default "en"),
//   WHATSAPP_API_VERSION (default "v21.0"). SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are provided.
// Deploy (from WSL): supabase functions deploy otp-send-calibration-certificate --project-ref nfwtbrmqvsejwwvraanf

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const TEMPLATE_NAME = Deno.env.get("OTP_WHATSAPP_CERTIFICATE_TEMPLATE") ?? "otp_calibration_certificate_softcopy";
const MAX_ROWS = 50;
const CONCURRENCY = 5;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

// Template variables cannot be empty or hold line breaks / tabs / 4+ spaces.
const param = (value: unknown) => {
  const text = String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, 900);
  return { type: "text", text: text || "-" };
};

// Exactly 10 digits (optionally with a leading 91 / 0); never guess from a longer or shorter number.
const cleanPhone = (raw: unknown) => {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  else if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
};

// File name shown on the attached PDF (Meta needs one).
const docFileName = (invoiceNo: unknown) => {
  const base = String(invoiceNo ?? "").replace(/[^A-Za-z0-9._ -]+/g, "-").trim();
  return `Calibration Certificate${base ? ` ${base}` : ""}.pdf`;
};

type Result = { id: string; status: "sent" | "failed" | "skipped"; phone?: string | null; error?: string; wamid?: string | null };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const { ids, testPhone, dryRun } = await req.json().catch(() => ({}));
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_ROWS || ids.some((i) => typeof i !== "string")) {
      return json({ success: false, error: `ids must be 1-${MAX_ROWS} ids` }, 400);
    }

    const token = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
    const phoneNumberId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID");
    if (!dryRun && (!token || !phoneNumberId)) return json({ success: false, error: "WhatsApp credentials are not configured" }, 500);

    const test = testPhone ? cleanPhone(testPhone) : null;
    if (testPhone && !test) return json({ success: false, error: "testPhone must be a valid 10-digit mobile number" }, 400);

    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const { data: rows, error } = await db
      .from("otp_calibration_certificate")
      .select("id, order_id, make_invoice_id, certificate_upload_url, whatsapp_sent_status")
      .in("id", test ? ids.slice(0, 1) : ids);
    if (error) throw error;
    const orderIds = [...new Set((rows ?? []).map((r: any) => r.order_id).filter(Boolean))];
    const invoiceIds = [...new Set((rows ?? []).map((r: any) => r.make_invoice_id).filter(Boolean))];
    const [{ data: orders, error: oErr }, { data: invoices, error: iErr }] = await Promise.all([
      db.from("otp_orders").select("id, phone_number").in("id", orderIds),
      db.from("otp_make_invoice").select("id, invoice_number").in("id", invoiceIds),
    ]);
    if (oErr) throw oErr;
    if (iErr) throw iErr;
    const orderById = new Map((orders ?? []).map((o: any) => [o.id as string, o]));
    const invoiceById = new Map((invoices ?? []).map((i: any) => [i.id as string, i]));
    const byId = new Map(
      (rows ?? []).map((r: any) => [r.id as string, { ...r, order: orderById.get(r.order_id), invoice: invoiceById.get(r.make_invoice_id) }]),
    );

    const url = `https://graph.facebook.com/${Deno.env.get("WHATSAPP_API_VERSION") ?? "v21.0"}/${phoneNumberId}/messages`;
    const language = Deno.env.get("WHATSAPP_TEMPLATE_LANGUAGE") ?? "en";

    const sendOne = async (id: string): Promise<Result> => {
      const row: any = byId.get(id);
      if (!row) return { id, status: "failed", error: "Certificate record not found" };
      if (!test && row.whatsapp_sent_status === "sent") return { id, status: "skipped", error: "Already sent" };

      const order = row.order;
      const invoice = row.invoice;
      const raw = order?.phone_number ?? "";
      const phone = test ?? cleanPhone(raw);
      const pdf = String(row.certificate_upload_url ?? "").trim();

      let failure: string | null = null;
      if (!pdf) failure = "No certificate PDF uploaded";
      else if (!phone) failure = raw ? "Invalid Contact Number" : "No Contact Number";

      const payload = failure
        ? null
        : {
            messaging_product: "whatsapp",
            to: `91${phone}`,
            type: "template",
            template: {
              name: TEMPLATE_NAME,
              language: { code: language },
              components: [
                { type: "header", parameters: [{ type: "document", document: { link: pdf, filename: docFileName(invoice?.invoice_number) } }] },
                { type: "body", parameters: [param(invoice?.invoice_number)] },
              ],
            },
          };

      if (dryRun) return { id, status: failure ? "failed" : "sent", phone, error: failure ?? undefined, ...(payload ? { payload } : {}) } as Result;

      let result: Result;
      if (failure) {
        result = { id, status: "failed", phone: raw || null, error: failure };
      } else {
        try {
          const res = await fetch(url, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const body = await res.json().catch(() => ({}));
          result = res.ok
            ? { id, status: "sent", phone, wamid: body?.messages?.[0]?.id ?? null }
            : { id, status: "failed", phone, error: body?.error?.message ?? `HTTP ${res.status}` };
        } catch (e) {
          result = { id, status: "failed", phone, error: (e as Error).message };
        }
      }

      // A test send never touches the row.
      if (test) return result;
      const now = new Date().toISOString();
      const { error: upErr } = await db
        .from("otp_calibration_certificate")
        .update(
          result.status === "sent"
            ? { whatsapp_sent_status: "sent", whatsapp_sent_at: now, whatsapp_sent_to: result.phone, whatsapp_wamid: result.wamid ?? null, whatsapp_error: null, whatsapp_attempted_at: now }
            : { whatsapp_error: String(result.error ?? "Failed").slice(0, 500), whatsapp_attempted_at: now },
        )
        .eq("id", id);
      if (upErr) console.warn(`Could not save WhatsApp status for ${id}:`, upErr.message);
      return result;
    };

    // Small worker pool: fast enough for a batch, gentle on Meta's rate limits.
    const queue = test ? ids.slice(0, 1) : [...ids];
    const results: Result[] = [];
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
        for (let id = queue.shift(); id !== undefined; id = queue.shift()) results.push(await sendOne(id));
      }),
    );

    return json({
      success: true,
      test: !!test,
      dryRun: !!dryRun,
      sent: results.filter((r) => r.status === "sent").length,
      failed: results.filter((r) => r.status === "failed").length,
      skipped: results.filter((r) => r.status === "skipped").length,
      results,
    });
  } catch (e) {
    return json({ success: false, error: (e as Error).message }, 500);
  }
});
