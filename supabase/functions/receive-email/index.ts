import { createClient } from "npm:@supabase/supabase-js@2.49.4";
import { ImapFlow } from "npm:imapflow@2.15.0";
import PostalMime, { type Address, type Email } from "npm:postal-mime@4.2.1";
import { convert } from "npm:html-to-text@9.0.5";

const STATE_TABLE = "ticket_mail_sync_state";
const BATCH_SIZE = 15;
const IGNORED_SENDERS = new Set(["no-reply@accounts.google.com", "no-reply@google.com"]);
const CORS = {
  "Access-Control-Allow-Origin": "https://longi-service.github.io",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type, x-inbound-sync-secret",
};
const ADDRESS = /^[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+$/;

function response(status: number, body: Record<string, unknown>) {
  return Response.json(body, { status, headers: CORS });
}

async function authorized(actual: string, expected: string) {
  const digest = async (value: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  const [a, b] = await Promise.all([digest(actual), digest(expected)]);
  return a.reduce((difference, value, index) => difference | (value ^ b[index]), 0) === 0;
}

function addresses(entries: Address[] = []): string[] {
  return entries.flatMap((entry) => "group" in entry && entry.group
    ? addresses(entry.group)
    : "address" in entry && entry.address ? [entry.address] : []);
}

function messageIds(value?: string) {
  return (value || "").match(/<[^<>\s\x00-\x1f]+>/g)?.filter((id) => id.length <= 500) || [];
}

function inboundFields(mail: Email, actor: string, mailbox: string, uidValidity: string, uid: number) {
  const sender = mail.from && "address" in mail.from ? mail.from.address : "";
  if (!sender || !ADDRESS.test(sender)) return null;
  const normalized = sender.toLowerCase();
  if (normalized === mailbox || IGNORED_SENDERS.has(normalized) || normalized.startsWith("mailer-daemon@")) return null;

  const senderName = mail.from?.name || "";
  const references = [
    ...messageIds(mail.inReplyTo),
    ...messageIds(mail.references).reverse(),
  ];
  return {
    p_actor: actor,
    p_message_id: messageIds(mail.messageId)[0] || `<imap-${uidValidity}-${uid}.${mailbox}>`,
    p_references: [...new Set(references)],
    p_sender: sender,
    p_sender_name: senderName,
    p_to: addresses(mail.to),
    p_cc: addresses(mail.cc),
    p_subject: mail.subject || "",
    p_body: mail.text?.trim() || (mail.html ? convert(mail.html, { wordwrap: false }) : ""),
  };
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "POST") return response(405, { error: "POST required" });

  const secret = Deno.env.get("INBOUND_SYNC_SECRET") || "";
  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const host = Deno.env.get("IMAP_HOST")?.trim() || "";
  const mailbox = Deno.env.get("IMAP_USER")?.trim().toLowerCase() || "";
  const password = Deno.env.get("IMAP_PASS") || "";
  const actor = Deno.env.get("INBOUND_ACTOR_ID") || "";
  const start = Deno.env.get("IMAP_IMPORT_FROM") || "";
  const since = new Date(start + "T00:00:00.000Z");
  if (!url || !serviceKey) return response(503, { error: "Mailbox sync configuration is incomplete" });
  const database = createClient(url, serviceKey);
  const supplied = request.headers.get("x-inbound-sync-secret");
  if (supplied !== null) {
    if (secret.length < 32) return response(503, { error: "Mailbox sync configuration is incomplete" });
    if (!await authorized(supplied, secret)) return response(401, { error: "Unauthorized mailbox sync" });
  } else {
    const token = request.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
    if (!token) return response(401, { error: "Unauthorized mailbox sync" });
    const auth = await database.auth.getUser(token);
    if (auth.error || !auth.data.user) return response(401, { error: "Unauthorized mailbox sync" });
    const admin = await database.from("profiles").select("id")
      .eq("id", auth.data.user.id).eq("role", "admin").eq("is_active", true).maybeSingle();
    if (admin.error || !admin.data) return response(403, { error: "Mailbox sync requires an active administrator" });
  }
  if (!password || !ADDRESS.test(mailbox) || !/^[a-z0-9.-]+$/i.test(host) ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(actor) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(start) || !Number.isFinite(since.getTime()) || since.toISOString().slice(0, 10) !== start) {
    return response(503, { error: "Mailbox sync configuration is incomplete" });
  }
  const imap = new ImapFlow({
    host, port: 993, secure: true, disableAutoIdle: true,
    auth: { user: mailbox, pass: password }, logger: false,
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
  });
  imap.on("error", () => {});
  let stage = "actor";
  let processed = 0;
  let skipped = 0;
  let lock;
  try {
    const profile = await database.from("profiles").select("id")
      .eq("id", actor).eq("is_active", true).neq("role", "customer").maybeSingle();
    if (profile.error || !profile.data) return response(503, { error: "An active staff account is required for mailbox intake" });

    stage = "connect";
    await imap.connect();
    stage = "select-inbox";
    lock = await imap.getMailboxLock("INBOX", { readOnly: true });
    const folder = imap.mailbox;
    if (!folder || !folder.uidValidity) throw new Error("Missing mailbox UID validity");
    const uidValidity = String(folder.uidValidity);

    stage = "checkpoint";
    const seed = await database.from(STATE_TABLE).upsert({ mailbox, uid_validity: uidValidity },
      { onConflict: "mailbox", ignoreDuplicates: true });
    if (seed.error) throw seed.error;
    const current = await database.from(STATE_TABLE).select("uid_validity,last_uid").eq("mailbox", mailbox).single();
    if (current.error) throw current.error;
    if (current.data.uid_validity !== uidValidity) {
      return response(409, { error: "Mailbox UID validity changed; review its checkpoint before resuming" });
    }
    const last = Number(current.data.last_uid);
    stage = "search";
    const found = await imap.search(last ? { uid: `${last + 1}:*` } : { since }, { uid: true });
    const pending = (found || []).filter((uid) => uid > last).sort((a, b) => a - b);
    for (const uid of pending.slice(0, BATCH_SIZE)) {
      stage = "read-message";
      const message = await imap.fetchOne(String(uid), { source: true }, { uid: true });
      if (message && !message.source) throw new Error("Message source missing");
      if (message && message.source) {
        const parsed = await PostalMime.parse(message.source);
        const fields = inboundFields(parsed, actor, mailbox, uidValidity, uid);
        if (fields) {
          stage = "ingest";
          const imported = await database.rpc("ingest_ticket_email", fields);
          if (imported.error) throw imported.error;
          processed++;
        } else skipped++;
      } else skipped++;

      stage = "save-checkpoint";
      const saved = await database.from(STATE_TABLE).update({ last_uid: uid, updated_at: new Date().toISOString() })
        .eq("mailbox", mailbox).eq("uid_validity", uidValidity).lt("last_uid", uid);
      if (saved.error) throw saved.error;
    }
    return response(200, { ok: true, processed, skipped, pending: Math.max(0, pending.length - BATCH_SIZE) });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    console.error("Inbound mailbox sync failed", { stage, code });
    return response(502, { error: "Mailbox sync failed", stage, processed, skipped });
  } finally {
    lock?.release();
    imap.close();
  }
});
