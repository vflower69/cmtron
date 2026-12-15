// HTTP Worker (cmtron-email-outbound)
// Bindings: SEND_EMAIL (send_email), EMAIL_DB (D1), EMAIL_SEND_LOG_KV (KV)
// Secret: OUTBOUND_API_KEY (required). Every caller must send "Authorization: Bearer <key>".
//         Without it this Worker refuses all requests.
// Optional variable: EXTRA_SENDERS = "a@cellmetron.com,b@cellmetron.com"
// Callers should reach this Worker through a service binding; disable its workers.dev
// address and any routes so it has no public URL.

// Only these mailboxes may be used as the sender. Add more without redeploying through the
// EXTRA_SENDERS variable (comma separated).
const SENDERS = [
  "hr@cellmetron.com", "info@cellmetron.com", "investors@cellmetron.com", "press@cellmetron.com",
  "research@cellmetron.com", "retail@cellmetron.com", "support@cellmetron.com",
  "mikelau@cellmetron.com", "emilyliu@cellmetron.com",
  "hello@sugihairproducts.com", "hr@sugihairproducts.com", "info@sugihairproducts.com",
  "investors@sugihairproducts.com", "press@sugihairproducts.com", "research@sugihairproducts.com",
  "retail@sugihairproducts.com", "support@sugihairproducts.com",
  "mikelau@sugihairproducts.com", "emilyliu@sugihairproducts.com",
  "noreply@sugi-global.com"
];
const FALLBACK_SENDER = "noreply@sugi-global.com";

const MAX_RECIPIENTS = 50;   // Cloudflare limit across to + cc + bcc
const MAX_ATTACHMENTS = 32;  // Cloudflare limit

function validateSender(sender, env, automated) {
  const email = String(sender || "").trim().toLowerCase();
  // MAILBOXES (optional variable, comma separated) replaces the built-in list; use the same value on the dashboard
  const base = env.MAILBOXES ? String(env.MAILBOXES).split(/[,\s;]+/) : SENDERS;
  const allowed = new Set(base.concat(String(env.EXTRA_SENDERS || "").split(/[,\s;]+/))
    .map(a => a.trim().toLowerCase()).filter(Boolean));

  if (allowed.has(email)) return email;
  // Notifications about mail sent to an address we do not own as a mailbox use the no-reply sender
  if (automated) return FALLBACK_SENDER;
  throw new Error(`Sender not allowed: ${email}. Add it to the EXTRA_SENDERS variable if it is a real mailbox.`);
}

// Accepts a string ("a@x.com, b@y.com" or "Name <a@x.com>") or an array
function parseRecipients(value, field) {
  if (!value) return [];
  const items = Array.isArray(value)
    ? value
    : String(value).replace(/"[^"]*"/g, "").split(/[,;]/);

  return items.map(v => String(v).trim()).filter(Boolean).map(item => {
    const address = (item.match(/<([^<>]+)>\s*$/)?.[1] || item).trim();
    if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(address)) {
      throw new Error(`Invalid ${field} address: ${item}`);
    }
    return address;
  });
}

// Refuses everything when no key is configured, so a missing secret cannot leave the Worker open
// OUTBOUND_API_KEY_PREVIOUS (optional) is also accepted, so the key can be rotated without downtime:
// 1) set PREVIOUS to the old key and KEY to the new one here, 2) update the callers, 3) remove PREVIOUS.
async function isAuthorized(request, env) {
  if (!env.OUTBOUND_API_KEY) return false;
  // Compare digests so the comparison time does not depend on the key
  const digest = async s => new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))
  );
  const a = await digest(request.headers.get("Authorization") || "");
  let ok = false;
  for (const key of [env.OUTBOUND_API_KEY, env.OUTBOUND_API_KEY_PREVIOUS]) {
    if (!key) continue;
    const b = await digest(`Bearer ${key}`);
    if (a.every((byte, i) => byte === b[i])) ok = true;
  }
  return ok;
}

// Pulls message ids out of "<a@b> <c@d>" (or a single bare id) and drops anything odd
function messageIds(value) {
  const text = String(value || "");
  const found = [...text.matchAll(/<([^<>\s@]+@[^<>\s]+)>/g)].map(m => m[1]);
  const ids = found.length ? found : (/^[^\s<>@]+@[^\s<>]+$/.test(text.trim()) ? [text.trim()] : []);
  return ids.filter(i => i.length <= 255);
}

// Turns a Cloudflare send error into a plain message and the right HTTP status, so callers can
// tell a permanent problem (do not retry) from a temporary one (retry later)
function classifySendError(err) {
  const code = String(err?.code || "");
  const raw = String(err?.message || err);
  const friendly = {
    E_RECIPIENT_NOT_ALLOWED: "A recipient is not allowed by your Email Service settings.",
    E_RECIPIENT_PLAN_RESTRICTED: "A recipient is restricted on your current Cloudflare plan.",
    E_RECIPIENT_SUPPRESSED: "A recipient is on the suppression list because of an earlier bounce or complaint.",
    E_SENDER_NOT_VERIFIED: "The sender address is not verified for sending.",
    E_SENDER_DOMAIN_NOT_AVAILABLE: "The sender domain is not available for sending.",
    E_SENDER_DOMAIN_NOT_CONFIGURED: "The sender domain is not set up for sending yet.",
    E_EMAIL_SENDING_NOT_READY: "Email sending is not ready for this domain yet.",
    E_TOO_MANY_RECIPIENTS: "Too many recipients (50 maximum across To, CC and BCC).",
    E_TOO_MANY_ATTACHMENTS: "Too many attachments (32 maximum).",
    E_CONTENT_TOO_LARGE: "The message is too large (25 MB maximum including attachments).",
    E_ACCOUNT_SUSPENDED: "The sending account is suspended.",
    E_RATE_LIMIT_EXCEEDED: "Sending too fast. Try again in a few minutes.",
    E_DAILY_LIMIT_EXCEEDED: "The daily sending limit has been reached. Try again tomorrow."
  }[code];
  if (code === "E_RATE_LIMIT_EXCEEDED" || code === "E_DAILY_LIMIT_EXCEEDED") {
    return { status: 429, retryable: true, code, message: `${friendly} (${code})` };
  }
  if (/^E_(VALIDATION|FIELD|TOO_MANY|CONTENT|SENDER|RECIPIENT|HEADER|EMAIL_SENDING|ACCOUNT)/.test(code)) {
    return { status: 422, retryable: false, code, message: `${friendly || raw} (${code})` };
  }
  if (!code && err instanceof TypeError) {
    return { status: 400, retryable: false, code: "TYPE_ERROR", message: `Invalid message: ${raw}` };
  }
  return { status: 502, retryable: true, code: code || "SEND_FAILED", message: `Delivery failed: ${raw}${code ? ` (${code})` : ""}` };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("Use POST", { status: 405 });
    }

    if (!env.OUTBOUND_API_KEY) {
      return json({ ok: false, error: "OUTBOUND_API_KEY is not configured on cmtron-email-outbound" }, 503);
    }

    if (!(await isAuthorized(request, env))) {
      return json({ ok: false, error: "Unauthorized" }, 401);
    }

    let data;
    try {
      data = await request.json();
    } catch (err) {
      return json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const {
      from,
      originalTo,
      subject,
      text,
      html,
      attachments = [],
      spamScore,
      isSpam
    } = data || {};
    // Set by the inbound Worker for mail it generates itself
    const kind = ["auto-reply", "notification", "reminder"].includes(data?.kind) ? data.kind : null;
    const emailId = data?.emailId || data?.originalEmailId || null;

    // --- 1. Validate ---
    let sender, to, cc, bcc, replyTo;
    try {
      sender = from ? validateSender(from, env, Boolean(kind)) : FALLBACK_SENDER;
      to = parseRecipients(data.to, "To");
      cc = parseRecipients(data.cc, "CC");
      bcc = parseRecipients(data.bcc, "BCC");
      replyTo = parseRecipients(data.replyTo, "Reply-To")[0];

      if (!to.length) throw new Error("Missing To address");
      if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) {
        throw new Error(`Too many recipients (maximum ${MAX_RECIPIENTS})`);
      }
      if (!String(subject || "").trim()) throw new Error("Missing subject");
      if (!text && !html) throw new Error("Message body is empty");
      if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS) {
        throw new Error(`Attachments must be a list of at most ${MAX_ATTACHMENTS}`);
      }
    } catch (err) {
      return json({ ok: false, error: err.message }, 400);
    }

    const senderDomain = sender.split("@")[1];

    // --- 2. Prepare attachments (sanitize MIME + raw bytes) ---
    let preparedAttachments;
    try { preparedAttachments = attachments.map(a => ({
      filename: a.filename || "attachment",
      // Callers send either an array of byte values or a base64 string
      content: typeof a.content === "string"
        ? Uint8Array.from(atob(a.content), ch => ch.charCodeAt(0))
        : new Uint8Array(a.content || []),
      type: a.contentType && a.contentType.includes("/")
        ? a.contentType
        : "application/octet-stream",
      disposition: "attachment"
    })); } catch (err) {
      return json({ ok: false, error: "Invalid attachment content" }, 400);
    }

    // --- 3. Send ---
    // Automated mail gets its own key prefix, so it never crowds out real sends in lists
    const sendId = `${kind ? "auto" : "send"}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let sendError = null;
    let failure = null;
    let messageId = null;
    const headers = {};
    if (kind) {
      headers["Auto-Submitted"] = kind === "auto-reply" ? "auto-replied" : "auto-generated";
      headers["X-Cmtron-Kind"] = kind;
    }
    // Keeps replies inside the original conversation in the recipient's mail program
    const inReplyTo = messageIds(data.inReplyTo)[0] || null;
    if (inReplyTo) headers["In-Reply-To"] = `<${inReplyTo}>`;
    let refs = messageIds(data.references);
    if (inReplyTo && !refs.includes(inReplyTo)) refs.push(inReplyTo);
    while (refs.length > 1 && refs.map(i => `<${i}>`).join(" ").length > 1800) refs.shift(); // keep the newest
    if (refs.length) headers["References"] = refs.map(i => `<${i}>`).join(" ");
    // Line breaks in a subject could inject extra headers
    const cleanSubject = String(subject).replace(/[\r\n]+/g, " ").trim();
    try {
      const sent = await env.SEND_EMAIL.send({
        from: sender,
        to,
        ...(cc.length ? { cc } : {}),
        ...(bcc.length ? { bcc } : {}),
        subject: cleanSubject,
        ...(replyTo ? { replyTo } : {}),
        // Tells other mail systems not to auto-answer, which prevents loops
        ...(Object.keys(headers).length ? { headers } : {}),
        ...(text ? { text } : {}),
        ...(html ? { html } : {}),
        ...(preparedAttachments.length ? { attachments: preparedAttachments } : {})
      });
      messageId = sent?.messageId || null;
    } catch (err) {
      sendError = String(err);
      failure = classifySendError(err);
      console.error("SEND_EMAIL error:", sendId, sendError);
    }

    // --- 4. Log the result ---
    // Logging failures are reported but never turn a delivered email into an
    // error, because the caller would retry and send it twice.
    const warnings = [];
    const attempt = async (what, fn) => {
      try {
        await fn();
      } catch (err) {
        console.error(`Failed to save ${what}:`, sendId, String(err));
        warnings.push(`Could not save ${what}`);
      }
    };

    const sentAt = new Date().toISOString();
    const toText = to.join(", ");

    // Sent files go to KV (up to 25 MB each); they are not stored for automated mail
    const stored = [];
    for (let i = 0; i < preparedAttachments.length && !kind; i++) {
      const a = preparedAttachments[i];
      await attempt(`attachment "${a.filename}"`, async () => {
        await env.EMAIL_SEND_LOG_KV.put(`att-${sendId}-${i}`, a.content, {
          metadata: { filename: String(a.filename).slice(0, 200), contentType: a.type }
        });
        stored[i] = true;
      });
    }

    await attempt("send log", () => env.EMAIL_SEND_LOG_KV.put(sendId, JSON.stringify({
      sendId,
      emailId,
      kind,
      senderDomain,
      to: toText,
      cc,
      bcc,
      from: sender,
      replyTo: replyTo || null,
      inReplyTo,
      messageId,
      originalTo,
      subject: cleanSubject,
      text,
      html,
      attachments: preparedAttachments.map((a, i) => ({
        filename: a.filename,
        contentType: a.type,
        size: a.content.length,
        store: "kv",
        stored: Boolean(stored[i])
      })),
      spamScore,
      isSpam,
      status: sendError ? "failed" : "sent",
      error: sendError,
      errorCode: failure?.code || null,
      sentAt
    }), kind ? { expirationTtl: 30 * 24 * 3600 } : undefined)); // automated logs expire after 30 days

    await attempt("database record", () => env.EMAIL_DB.prepare(
      `INSERT INTO sent_emails
       (id, email_id, from_addr, to_addr, original_to, subject, body, spam_score, is_spam, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      sendId,
      emailId,
      sender,
      toText,
      originalTo || null,
      cleanSubject,
      text || "",
      spamScore ?? null,
      isSpam ? 1 : 0,
      sentAt
    ).run());

    if (sendError) {
      await attempt("error log", () => env.EMAIL_DB.prepare(
        `INSERT INTO send_errors (id, email_id, to_addr, error, occurred_at)
         VALUES (?, ?, ?, ?, ?)`
      ).bind(sendId, emailId, toText, sendError, sentAt).run());

      return json({ ok: false, sendId, error: failure.message, code: failure.code, retryable: failure.retryable }, failure.status);
    }

    return json({ ok: true, sendId, senderDomain, ...(warnings.length ? { warnings } : {}) });
  }
};
