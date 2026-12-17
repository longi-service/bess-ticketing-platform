/* ============================================================================
 * send-email — Supabase Edge Function (Deno)
 *
 * Sends one notification email through the company SMTP mailbox using
 * implicit TLS (SMTP over 465). No third-party HTTP email API is used.
 *
 * Secrets (Supabase dashboard → Edge Functions → Secrets, NOT in code):
 *   SMTP_HOST   e.g. smtp.longi.com
 *   SMTP_PORT   e.g. 465 (implicit TLS)
 *   SMTP_USER   mailbox login (e.g. dingyao@longi.com, later the dedicated
 *               mailbox — the FROM address can be changed without a
 *               redeploy, only the secret changes)
 *   SMTP_PASS   app-specific password (专用密码)
 *   SMTP_FROM   optional display FROM, defaults to SMTP_USER
 *
 * Request (POST, JSON, caller JWT required):
 *   {
 *     "to": "a@b.com" | ["a@b.com", "c@d.com"],
 *     "subject": "...",                    // direct send
 *     "html": "<p>...</p>",                // direct send
 *     // …or render from a DB template:
 *     "template_key": "ticket_created",    // email_templates.key
 *     "lang": "en" | "zh",
 *     "variables": { "ticket_no": "T-1", ... },
 *     "ticket_id": "<uuid>",               // for email_log
 *     "event_key": "ticket_created"        // for email_log
 *   }
 *
 * Response: 200 { ok, sent, failed, results: [{to, ok, error}] }
 *           401 when the JWT is missing/invalid, 500 on config/SMTP errors.
 * ========================================================================== */

import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.42.0";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

const SMTP_HOST = Deno.env.get("SMTP_HOST") || "";
const SMTP_PORT = parseInt(Deno.env.get("SMTP_PORT") || "465", 10);
const SMTP_USER = Deno.env.get("SMTP_USER") || "";
const SMTP_PASS = Deno.env.get("SMTP_PASS") || "";
const SMTP_FROM = Deno.env.get("SMTP_FROM") || SMTP_USER;
// Set in the test project's Edge Function secrets. In test mode an empty list blocks all mail.
const TEST_MAIL_ONLY = Deno.env.get("TEST_MAIL_ONLY") === "true";
const TEST_MAIL_RECIPIENTS = new Set((Deno.env.get("TEST_MAIL_RECIPIENTS") || "")
  .split(",").map((address) => address.trim().toLowerCase()).filter(Boolean));

function recipientsAllowed(recipients: string[]): boolean {
  return !TEST_MAIL_ONLY || recipients.every((address) => TEST_MAIL_RECIPIENTS.has(address.trim().toLowerCase()));
}

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

/* ---------- small base64 (Deno has no Buffer) ---------- */
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64Encode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0, c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64[a >> 2] + B64[((a & 3) << 4) | (b >> 4)] +
      (i + 1 < bytes.length ? B64[((b & 15) << 2) | (c >> 6)] : "=") +
      (i + 2 < bytes.length ? B64[c & 63] : "=");
  }
  return out;
}
const b64 = (s: string) => base64Encode(new TextEncoder().encode(s));

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
const TICKET_REPLY_MAILBOX = Deno.env.get("IMAP_USER")?.trim() || "longibessservice@gmail.com";
const TICKETING_URL = "https://longi-service.github.io/bess-ticketing-platform/";
const TICKET_MAIL_FIELDS = "id,ticket_no,title,description,serial_number,created_at,site_id,status,tracker,intake_zone_id,intake_segment,event_started_at";

type MailTicket = {
  id: string;
  ticket_no: number;
  title: string;
  serial_number: string | null;
  created_at: string;
  description?: string | null;
  site_id?: string | null;
  status?: string | null;
  tracker?: string | null;
  intake_zone_id?: string | null;
  intake_segment?: string | null;
  event_started_at?: string | null;
};

async function loadMailTicket(client: SupabaseClient, id: string) {
  const result = await client.from("tickets").select(TICKET_MAIL_FIELDS).eq("id", id).maybeSingle();
  if (result.error || !result.data) return null;
  const ticket: MailTicket = result.data;
  const project = ticket.site_id
    ? (await client.from("sites").select("name,zone_id,segment,is_inbox").eq("id", ticket.site_id).maybeSingle()).data
    : null;
  const zoneId = project?.zone_id || ticket.intake_zone_id;
  const zone = zoneId
    ? (await client.from("project_zones").select("name").eq("id", zoneId).maybeSingle()).data
    : null;
  return { ...ticket, project: project?.is_inbox ? null : project?.name, zone: zone?.name,
    category: project?.segment || ticket.intake_segment };
}

function mailFieldLabel(value?: string | null) {
  if (!value) return "";
  return value.replace(/[_-]+/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

function ticketMailContent(
  ticket: MailTicket & { project?: string | null; zone?: string | null; category?: string | null },
  subject: string, html: string, includeDescription = false,
) {
  const clean = (text: string) => text.replace(/\s+/g, " ").trim();
  const number = "T-" + String(ticket.ticket_no).padStart(4, "0");
  const description = clean(ticket.title);
  const title = [ticket.project, ticket.serial_number].filter((part): part is string =>
    Boolean(part && !description.toLowerCase().includes(part.trim().toLowerCase()))).map(clean).concat(description).join(" · ");
  const base = `[${number}] ${title}`;
  const requested = clean(subject);
  const reply = /^re:\s*/i.test(requested);
  const detail = requested.replace(/^re:\s*/i, "");
  const ticketPrefix = `[${number}] `;
  const priorDetail = detail.startsWith(ticketPrefix) ? detail.slice(ticketPrefix.length) : detail;
  const oldSuffix = priorDetail.startsWith(description + " — ") ? priorDetail.slice(description.length + 3) : priorDetail;
  const hasTicketSubject = detail === base || detail.startsWith(base + " — ");
  const fullSubject = (reply ? "Re: " : "") + (hasTicketSubject ? detail :
    base + (oldSuffix && oldSuffix !== title && oldSuffix !== description ? " — " + oldSuffix : ""));
  const date = (value: string) => new Date(value).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const url = TICKETING_URL + "#/ticket/" + encodeURIComponent(ticket.id);
  const rows = [
    ["Ticket number", number],
    ["Serial number", ticket.serial_number || "—"],
    ["Project", ticket.project],
    ["Zone", ticket.zone],
    ["Category", ticket.category === "ci" ? "C&I" : mailFieldLabel(ticket.category)],
    ["Tracker", mailFieldLabel(ticket.tracker)],
    ["Status", ticket.status === "open" ? "New" : mailFieldLabel(ticket.status)],
    ["Created", date(ticket.created_at)],
    ["Event start", ticket.event_started_at ? date(ticket.event_started_at) : null],
    ["Problem description", includeDescription ? ticket.description?.trim() : null],
  ].flatMap(([label, value]) => value ? [
    `<tr><th scope="row" style="text-align:left;vertical-align:top;padding:4px 12px 4px 0;color:#475569">${escapeHtml(label!)}</th>` +
    `<td style="padding:4px 0;white-space:pre-wrap">${escapeHtml(value)}</td></tr>`,
  ] : []).join("");

  const metadata = '<div style="margin-bottom:20px;padding:12px 16px;border:1px solid #cbd5e1;background:#f8fafc;color:#17233b">' +
    '<strong>Ticket details</strong>' +
    '<table style="margin:6px 0 0;border-collapse:collapse;font-size:14px">' + rows + '</table></div>';
  const footer = `<div style="margin-top:20px"><a href="${escapeHtml(url)}" style="color:#1448ac">Open ticket ${escapeHtml(number)}</a></div>`;
  const openingBody = /<body(?:\s[^>]*)?>/i;
  const closingBody = /<\/body\s*>/i;
  const content = openingBody.test(html) ? html.replace(openingBody, (tag) => tag + metadata) : metadata + html;
  const body = closingBody.test(content) ? content.replace(closingBody, (tag) => footer + tag) : content + footer;
  return { subject: fullSubject, html: body };
}

function encodeSubject(subject: string): string {
  if (/^[\x20-\x7E]{0,69}$/.test(subject)) return subject;
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let chunk = "";
  let bytes = 0;
  for (const character of subject) {
    const length = encoder.encode(character).length;
    if (bytes + length > 42) {
      chunks.push(chunk);
      chunk = "";
      bytes = 0;
    }
    chunk += character;
    bytes += length;
  }
  if (chunk) chunks.push(chunk);
  return chunks.map((part) => `=?UTF-8?B?${b64(part)}?=`).join("\r\n ");
}

function renderTpl(text: string, vars: Record<string, unknown>, escape: boolean): string {
  return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, k) => {
    const v = vars[k];
    if (v == null) return "";
    return escape ? escapeHtml(String(v)) : String(v);
  });
}

/* ---------- minimal SMTP client over implicit TLS ---------- */
class Smtp {
  private conn!: Deno.TlsConn;
  private buf = "";
  private dec = new TextDecoder();
  private enc = new TextEncoder();

  async connect() {
    this.conn = await Deno.connectTls({ hostname: SMTP_HOST, port: SMTP_PORT });
    const code = await this.readReply();
    if (code !== 220) throw new Error("SMTP greeting failed: " + code);
  }
  async readReply(): Promise<number> {
    for (;;) {
      const lines = this.buf.split("\r\n");
      for (const line of lines) {
        const m = line.match(/^(\d{3}) /);
        if (m) { this.buf = this.buf.slice(this.buf.indexOf(line) + line.length + 2); return parseInt(m[1], 10); }
      }
      const chunk = new Uint8Array(4096);
      const n = await this.conn.read(chunk);
      if (n === null) throw new Error("SMTP connection closed by server");
      this.buf += this.dec.decode(chunk.subarray(0, n));
    }
  }
  async cmd(line: string, expect: number[]): Promise<number> {
    await this.conn.write(this.enc.encode(line + "\r\n"));
    const code = await this.readReply();
    if (!expect.includes(code)) throw new Error(`SMTP '${line.split(" ")[0]}' failed: ${code}`);
    return code;
  }
  async login() {
    await this.cmd("EHLO bess-ticketing", [250]);
    // Prefer AUTH LOGIN, fall back to AUTH PLAIN.
    try {
      await this.cmd("AUTH LOGIN", [334]);
      await this.cmd(b64(SMTP_USER), [334]);
      await this.cmd(b64(SMTP_PASS), [235]);
    } catch (e) {
      await this.cmd("AUTH PLAIN " + b64("\0" + SMTP_USER + "\0" + SMTP_PASS), [235]).catch(() => {
        throw e;
      });
    }
  }
  async sendMail(
    from: string, toList: string[], subject: string, html: string,
    options: { cc?: string[]; bcc?: string[]; messageId?: string; replyId?: string; replyTo?: string } = {},
  ): Promise<void> {
    const cc = options.cc || [];
    const recipients = [...new Set([...toList, ...cc, ...(options.bcc || [])])];
    const validAddress = /^[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+$/;
    if (![from, ...recipients].every((address) => validAddress.test(address)) ||
        (options.replyTo && !validAddress.test(options.replyTo)) || /[\r\n]/.test(subject)) {
      throw new Error("Invalid email header");
    }
    await this.cmd(`MAIL FROM:<${from}>`, [250]);
    for (const to of recipients) await this.cmd(`RCPT TO:<${to}>`, [250, 251]);
    await this.cmd("DATA", [354]);
    const date = new Date().toUTCString();
    const msgId = options.messageId || `<${crypto.randomUUID()}@${SMTP_HOST}>`;
    const subj = encodeSubject(subject);
    // Dot-stuffing: a body line starting with '.' would terminate DATA early.
    const stuffed = html.replace(/\r\n|\r|\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");
    const msg =
      `From: ${from}\r\nTo: ${toList.join(", ")}\r\nSubject: ${subj}\r\n` +
      (cc.length ? `Cc: ${cc.join(", ")}\r\n` : "") +
      (options.replyTo ? `Reply-To: ${options.replyTo}\r\n` : "") +
      (options.replyId && /^<[^<>\s]+>$/.test(options.replyId) ? `In-Reply-To: ${options.replyId}\r\n` : "") +
      `Date: ${date}\r\nMessage-ID: ${msgId}\r\nMIME-Version: 1.0\r\n` +
      `Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n` +
      `${stuffed}\r\n.`;
    await this.cmd(msg, [250]);
  }
  async quit() {
    try { await this.cmd("QUIT", [221]); } catch { /* best effort */ }
    try { this.conn.close(); } catch { /* already closed */ }
  }
}

/* ---------- auth ---------- */
async function callerId(req: Request): Promise<string | null> {
  const auth = req.headers.get("Authorization") || "";
  const jwt = auth.replace(/^Bearer\s+/i, "");
  if (!jwt) return null;
  if (SERVICE_KEY && jwt === SERVICE_KEY) return "service_role";
  try {
    const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY,
      { global: { headers: { Authorization: auth } } });
    const { data, error } = await sb.auth.getUser(jwt);
    if (error || !data?.user) return null;
    return data.user.id;
  } catch {
    return null;
  }
}

async function sendTicketMail(req: Request, id: string, uid: string): Promise<Response> {
  if (uid === "service_role") return json(403, { ok: false, error: "A ticket user must send the draft" });
  if (!SERVICE_KEY) return json(500, { ok: false, error: "Ticket mail service is not configured" });

  const caller = createClient(SUPABASE_URL, SUPABASE_ANON_KEY,
    { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
  const service = createClient(SUPABASE_URL, SERVICE_KEY);
  const claim = await caller.rpc("claim_ticket_mail", { p_message: id });
  if (claim.error || !claim.data?.id) {
    return json(409, { ok: false, error: "Draft is unavailable or has already been submitted" });
  }
  const message = claim.data;
  const messageId = `<${id}@${SMTP_FROM.split("@").pop()}>`;
  const smtp = new Smtp();
  let accepted = false;
  let blocked = false;
  let outboundSubject = message.subject;
  try {
    const ticket = await loadMailTicket(caller, message.ticket_id);
    if (!ticket) throw new Error("Ticket details are unavailable");
    const content = ticketMailContent(ticket, message.subject,
      `<div style="white-space:pre-wrap">${escapeHtml(message.body)}</div>`, true);
    outboundSubject = content.subject;
    const blind = await caller.from("ticket_mail_bcc").select("recipients").eq("message_id", id).single();
    if (blind.error) throw blind.error;
    blocked = !recipientsAllowed([...message.recipients_to, ...message.recipients_cc, ...blind.data.recipients]);
    if (blocked) throw new Error("Recipient outside the test allowlist");
    let replyId: string | undefined;
    if (message.reply_to_message_id) {
      const parent = await caller.from("ticket_mail_messages").select("rfc_message_id")
        .eq("id", message.reply_to_message_id).maybeSingle();
      replyId = parent.data?.rfc_message_id || undefined;
    }
    await smtp.connect();
    await smtp.login();
    await smtp.sendMail(SMTP_FROM, message.recipients_to, outboundSubject, content.html,
      { cc: message.recipients_cc, bcc: blind.data.recipients, messageId, replyId, replyTo: TICKET_REPLY_MAILBOX });
    accepted = true;
  } catch {
    // SMTP errors can contain private envelope recipients.
  } finally { await smtp.quit(); }

  const saved = await service.from("ticket_mail_messages").update(accepted
    ? { status: "sent", subject: outboundSubject, sender_email: SMTP_FROM, sent_at: new Date().toISOString(), rfc_message_id: messageId }
    : { status: "failed" }).eq("id", id).eq("status", "sending");
  if (saved.error) return json(500, { ok: false, error: "Could not update the delivery status" });
  if (blocked) return json(403, { ok: false, error: "Recipient outside the test allowlist" });
  if (!accepted) return json(502, { ok: false, error: "The mail server did not confirm delivery" });
  return json(200, { ok: true });
}

/* ---------- handler ---------- */
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json(405, { ok: false, error: "method not allowed" });

  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
    return json(500, { ok: false, error: "SMTP not configured (SMTP_HOST/SMTP_USER/SMTP_PASS missing)" });
  }
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    return json(500, { ok: false, error: "SUPABASE_URL / SUPABASE_ANON_KEY missing" });
  }

  const uid = await callerId(req);
  if (!uid) return json(401, { ok: false, error: "invalid or missing JWT" });

  let body: any;
  try { body = await req.json(); } catch { return json(400, { ok: false, error: "invalid JSON" }); }

  if (typeof body?.ticket_mail_id === "string") {
    return sendTicketMail(req, body.ticket_mail_id, uid);
  }

  const toList: string[] = (Array.isArray(body.to) ? body.to : [body.to])
    .filter((x: unknown) => typeof x === "string" && /.+@.+\..+/.test(x as string));
  if (!toList.length) return json(400, { ok: false, error: "'to' is required" });
  if (!recipientsAllowed(toList)) return json(403, { ok: false, error: "Recipient outside the test allowlist" });

  let subject: string = body.subject || "";
  let html: string = body.html || "";
  const vars: Record<string, unknown> = body.variables || {};

  if (body.template_key && (!subject || !html)) {
    // Render server-side from email_templates (RLS: authenticated read).
    const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY,
      { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
    const { data, error } = await sb.from("email_templates")
      .select("subject,body_html")
      .eq("key", body.template_key)
      .eq("lang", body.lang === "zh" ? "zh" : "en")
      .eq("is_active", true)
      .maybeSingle();
    if (error || !data) {
      return json(400, { ok: false, error: "template not found: " + body.template_key });
    }
    subject = renderTpl(data.subject, vars, false);
    html = renderTpl(data.body_html, vars, true);
  }
  if (!subject || !html) return json(400, { ok: false, error: "'subject' and 'html' (or a template) are required" });

  if (body.ticket_id) {
    const ticketClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY,
      { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
    const ticket = await loadMailTicket(ticketClient, body.ticket_id);
    if (!ticket) return json(403, { ok: false, error: "Ticket details are unavailable" });
    ({ subject, html } = ticketMailContent(ticket, subject, html));
  }

  // One SMTP session, one DATA block, multiple RCPTs.
  const smtp = new Smtp();
  try {
    await smtp.connect();
    await smtp.login();
    await smtp.sendMail(SMTP_FROM, toList, subject, html, body.ticket_id ? { replyTo: TICKET_REPLY_MAILBOX } : {});
  } catch (e) {
    await smtp.quit();
    const message = e instanceof Error ? e.message : String(e);
    await logAll(body, toList, subject, uid, "failed", message, req);
    return json(500, { ok: false, error: "SMTP send failed: " + message });
  }
  await smtp.quit();

  await logAll(body, toList, subject, uid, "sent", null, req);
  return json(200, {
    ok: true, sent: toList.length, failed: 0,
    results: toList.map((t) => ({ to: t, ok: true })),
  });
});

async function logAll(body: any, toList: string[], subject: string, uid: string,
  status: "sent" | "failed", error: string | null, req: Request) {
  try {
    const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY,
      { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
    const rows = toList.map((t) => ({
      ticket_id: body.ticket_id || null,
      event_key: body.event_key || body.template_key || null,
      recipient: t,
      subject,
      status,
      error,
      created_by: uid === "service_role" ? null : uid,
    }));
    await sb.from("email_log").insert(rows);
  } catch { /* log failure must never break the response */ }
}
