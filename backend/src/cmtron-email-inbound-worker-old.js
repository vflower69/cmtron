// ======================================================
//  Cellmetron Inbound Email Security Worker (Advanced)
//  MIME parsing via postal-mime (npm install postal-mime)
// ======================================================

import PostalMime from "postal-mime";

export default {
  async email(event, env, ctx) {
    try {
      await validateD1Schema(env);

      // --------------------------------------------------
      // ID
      // --------------------------------------------------
      const id = `email-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2)}`;

      // --------------------------------------------------
      // Parse the raw MIME message (stream can be read only once)
      // --------------------------------------------------
      let parsed = {};
      try {
        const rawBytes = await new Response(event.raw).arrayBuffer();
        parsed = await PostalMime.parse(rawBytes);
      } catch (err) {
        console.log(
          JSON.stringify({ type: "mime_parse_error", id, error: String(err) })
        );
      }

      // --------------------------------------------------
      // Basic fields
      // --------------------------------------------------
      const from = event.from || "";
      const to = event.to || "";
      const subject =
        parsed.subject ||
        (event.headers && event.headers.get("subject")) ||
        "(no subject)";

      // --------------------------------------------------
      // Clean body: prefer text/plain, fall back to HTML → text
      // --------------------------------------------------
      const bodyText =
        (parsed.text && parsed.text.trim()) ||
        (parsed.html ? normalizeBodyToText(parsed.html) : "") ||
        "(empty)";

      // --------------------------------------------------
      // Auth: DKIM / SPF / DMARC / ARC / IP
      // --------------------------------------------------
      const auth = extractAuthResults(event);
      const clientIp = extractClientIp(event);

      // --------------------------------------------------
      // Attachments (already decoded to binary by postal-mime)
      // --------------------------------------------------
      const attachments = await storeAttachments(parsed.attachments, env, id);

      // --------------------------------------------------
      // URL extraction
      // --------------------------------------------------
      const urls = extractUrls(bodyText);

      // --------------------------------------------------
      // Scoring: spam (rules + Bayesian-style), IP, URLs, attachments
      // --------------------------------------------------
      const ruleSpamScore = scoreSpamRules(subject, bodyText);
      const bayesSpamScore = scoreBayesianSpam(subject, bodyText);
      const ipScore = scoreIpReputation(clientIp);
      const urlScore = scoreUrlReputation(urls);
      const attachmentScore = scoreAttachmentRisk(attachments);

      const spamScore = ruleSpamScore + bayesSpamScore;

      // --------------------------------------------------
      // Auth score (DKIM/SPF + spam)
      // --------------------------------------------------
      const authScore = computeAuthScore(auth, spamScore);

      // --------------------------------------------------
      // Unified risk score
      // --------------------------------------------------
      const riskScore = authScore + ipScore + urlScore + attachmentScore;

      const isSpam = spamScore >= 5 || riskScore >= 10;

      // --------------------------------------------------
      // Normalize for D1
      // --------------------------------------------------
      const safeFrom = String(from || "");
      let safeTo = String(to || ""); // mutable for routing overrides
      const safeSubject = String(subject || "");
      const safeBody = String(bodyText || "(empty)");
      const safeSpamScore = Number(spamScore || 0);
      const safeRiskScore = Number(riskScore || 0);
      const safeIsSpam = isSpam ? 1 : 0;
      const safeTimestamp = new Date().toISOString();

      // --------------------------------------------------
      // Structured logging (Cloudflare Analytics friendly)
      // --------------------------------------------------
      console.log(
        JSON.stringify({
          type: "inbound_email",
          id,
          from: safeFrom,
          to: safeTo,
          subject: safeSubject,
          bodyPreview: safeBody.slice(0, 200),
          ruleSpamScore,
          bayesSpamScore,
          spamScore: safeSpamScore,
          authScore,
          ipScore,
          urlScore,
          attachmentScore,
          riskScore: safeRiskScore,
          isSpam: !!isSpam,
          dkim: auth.dkim.result,
          spf: auth.spf.result,
          dmarc: auth.dmarc.result,
          arc: auth.arc.result,
          clientIp,
          urlsCount: urls.length,
          attachmentsCount: attachments.length,
          receivedAt: safeTimestamp
        })
      );

      // --------------------------------------------------
      // KV logging
      // --------------------------------------------------
      if (env.EMAIL_LOG_KV?.put) {
        await env.EMAIL_LOG_KV.put(
          id,
          JSON.stringify({
            id,
            from: safeFrom,
            to: safeTo,
            subject: safeSubject,
            body: safeBody,
            html: parsed.html || null,
            ruleSpamScore,
            bayesSpamScore,
            spamScore: safeSpamScore,
            authScore,
            ipScore,
            urlScore,
            attachmentScore,
            riskScore: safeRiskScore,
            isSpam,
            dkim: auth.dkim,
            spf: auth.spf,
            dmarc: auth.dmarc,
            arc: auth.arc,
            clientIp,
            urls,
            attachments,
            receivedAt: safeTimestamp
          })
        );
      }

      // --------------------------------------------------
      // D1 logging
      // --------------------------------------------------
      try {
        if (env.EMAIL_DB?.prepare) {
          await env.EMAIL_DB
            .prepare(
              `INSERT INTO emails (
                 id,
                 from_addr,
                 to_addr,
                 subject,
                 body,
                 spam_score,
                 risk_score,
                 is_spam,
                 received_at,
                 dkim_result,
                 spf_result,
                 dmarc_result,
                 arc_result,
                 client_ip,
                 urls_json,
                 attachments_json
               )
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              id,
              safeFrom,
              safeTo,
              safeSubject,
              safeBody,
              safeSpamScore,
              safeRiskScore,
              safeIsSpam,
              safeTimestamp,
              auth.dkim.result,
              auth.spf.result,
              auth.dmarc.result,
              auth.arc.result,
              clientIp,
              JSON.stringify(urls),
              JSON.stringify(attachments)
            )
            .run();
        }
      } catch (err) {
        console.log(
          JSON.stringify({ type: "d1_insert_error", id, error: String(err) })
        );

        // Fallback: KV-only log so you never lose the email
        if (env.EMAIL_LOG_KV?.put) {
          await env.EMAIL_LOG_KV.put(
            `d1-failed-${id}`,
            JSON.stringify({
              id,
              from: safeFrom,
              to: safeTo,
              subject: safeSubject,
              body: safeBody,
              spamScore: safeSpamScore,
              riskScore: safeRiskScore,
              isSpam,
              dkim: auth.dkim,
              spf: auth.spf,
              dmarc: auth.dmarc,
              arc: auth.arc,
              clientIp,
              urls,
              attachments,
              receivedAt: safeTimestamp,
              d1Error: String(err)
            })
          );
        }
      }

      // --------------------------------------------------
      // Auto-BCC notification (runs for ALL inbound mail)
      // --------------------------------------------------
      try {
        const bccAddress = "mikeliu89@hotmail.com";

        if (env.OUTBOUND_WORKER_URL) {
          const attachmentList = attachments.length
            ? "\n\n---\nAttachments:\n" +
              attachments
                .map(a => `- ${a.filename} (${a.contentType}, ${a.size} bytes)`)
                .join("\n")
            : "";

          await fetch(env.OUTBOUND_WORKER_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              from: safeTo, // the address that received the email
              to: bccAddress, // your notification inbox
              subject: `[Notification] New email to ${safeTo}`,
              text:
                `From: ${safeFrom}\n` +
                `Subject: ${safeSubject}\n\n` +
                safeBody +
                attachmentList
            })
          });
        }
      } catch (err) {
        console.log("Auto-BCC error:", err);
      }

      // --------------------------------------------------
      // Auth / risk-based rejection / routing
      // --------------------------------------------------

      // Hard reject: extremely suspicious mail
      if (riskScore >= 15) {
        console.log(
          JSON.stringify({
            type: "reject_email",
            id,
            reason: "riskScore >= 15",
            from: safeFrom,
            to: safeTo
          })
        );

        if (env.OUTBOUND_WORKER_URL) {
          await fetch(env.OUTBOUND_WORKER_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              to: safeFrom,
              from: "noreply@sugi-global.com",
              subject: `Re: ${safeSubject}`,
              text:
                "Your message could not be delivered due to security concerns.\n\n" +
                "Our system detected authentication and content issues " +
                "that suggest this email may be unsafe."
            })
          });
        }

        return; // stop processing
      }

      // Medium suspicion: route to spam
      if (riskScore >= 8) {
        console.log(
          JSON.stringify({
            type: "route_spam",
            id,
            reason: "riskScore >= 8",
            from: safeFrom,
            to: safeTo
          })
        );
        safeTo = "spam@sugi-global.com";
      }

      /*
      // --------------------------------------------------
      // Forwarding (disabled)
      // --------------------------------------------------
      const forwardTo = routeDepartment(safeTo, isSpam);
      if (env.OUTBOUND_WORKER_URL) {
        await fetch(env.OUTBOUND_WORKER_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            to: forwardTo,
            from: safeFrom,
            originalTo: safeTo,
            subject: safeSubject,
            text: safeBody,
            spamScore: safeSpamScore,
            riskScore: safeRiskScore,
            isSpam,
            emailId: id,
            urls,
            attachments
          })
        });
      }
      */

      // --------------------------------------------------
      // Auto reply (only for low-risk mail)
      // --------------------------------------------------
      if (!isSpam && riskScore < 8) {
        const autoReply = buildAutoReply(safeTo, safeFrom, safeSubject);
        if (autoReply && env.OUTBOUND_WORKER_URL) {
          await fetch(env.OUTBOUND_WORKER_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(autoReply)
          });
        }
      }
    } catch (err) {
      console.error("Inbound email handler error:", err);
    }
  }
};

// ======================================================
//  Attachment storage (KV)
// ======================================================

async function storeAttachments(list, env, emailId) {
  const attachments = [];
  if (!Array.isArray(list)) return attachments;

  for (let i = 0; i < list.length; i++) {
    const att = list[i];
    const filename = (att.filename || `attachment-${i}`).replace(/[\r\n]/g, "");
    const contentType = att.mimeType || "application/octet-stream";
    const content = att.content; // ArrayBuffer
    const size = content ? content.byteLength : 0;
    const kvKey = `${emailId}-${i}-${filename}`;

    let stored = false;
    try {
      if (env.EMAIL_ATTACHMENTS_KV?.put && content) {
        // KV values are limited to 25 MiB
        if (size <= 25 * 1024 * 1024) {
          await env.EMAIL_ATTACHMENTS_KV.put(kvKey, content, {
            metadata: {
              filename,
              contentType,
              disposition: att.disposition || null
            }
          });
          stored = true;
        } else {
          console.log(`Attachment too large for KV: ${filename} (${size} bytes)`);
        }
      }
    } catch (err) {
      console.log(
        JSON.stringify({
          type: "attachment_store_error",
          emailId,
          filename,
          error: String(err)
        })
      );
    }

    attachments.push({
      filename,
      contentType,
      size,
      disposition: att.disposition || null, // "attachment" | "inline" | null
      contentId: att.contentId || null,
      kvKey: stored ? kvKey : null
    });
  }

  return attachments;
}

// ======================================================
//  Auth: DKIM / SPF / DMARC / ARC / IP
// ======================================================

function extractAuthResults(event) {
  const headers = event.headers || new Map();

  const authHeader =
    headers.get("authentication-results") ||
    headers.get("Authentication-Results") ||
    "";

  const receivedSpf =
    headers.get("received-spf") || headers.get("Received-SPF") || "";

  const dmarcHeader =
    headers.get("dmarc-filter") ||
    headers.get("DMARC-Filter") ||
    headers.get("dmarc-status") ||
    headers.get("DMARC-Status") ||
    "";

  const arcHeader =
    headers.get("arc-authentication-results") ||
    headers.get("ARC-Authentication-Results") ||
    "";

  const dkimResult = parseAuthHeaderFor(authHeader, "dkim");
  const spfResult =
    parseAuthHeaderFor(authHeader, "spf") || parseSpfHeader(receivedSpf);
  const dmarcResult =
    parseAuthHeaderFor(authHeader, "dmarc") || parseDmarcHeader(dmarcHeader);
  const arcResult =
    parseAuthHeaderFor(authHeader, "arc") || parseArcHeader(arcHeader);

  return {
    dkim: { header: authHeader, result: dkimResult || "unknown" },
    spf: { header: receivedSpf || authHeader, result: spfResult || "unknown" },
    dmarc: { header: dmarcHeader || authHeader, result: dmarcResult || "unknown" },
    arc: { header: arcHeader, result: arcResult || "unknown" }
  };
}

// Returns just the result word, e.g. "pass" from "dkim=pass header.d=..."
function parseAuthHeaderFor(header, mechanism) {
  if (!header) return null;
  const re = new RegExp(`\\b${mechanism}=([a-z]+)`, "i");
  const m = header.match(re);
  return m ? m[1].toLowerCase() : null;
}

function parseSpfHeader(header) {
  if (!header) return null;
  const lower = header.toLowerCase().trim();
  // Check softfail before fail (fail is a substring of softfail)
  if (lower.startsWith("softfail")) return "softfail";
  if (lower.startsWith("pass")) return "pass";
  if (lower.startsWith("fail")) return "fail";
  if (lower.startsWith("neutral")) return "neutral";
  if (lower.startsWith("none")) return "none";
  return null;
}

function parseDmarcHeader(header) {
  if (!header) return null;
  const lower = header.toLowerCase();
  if (lower.includes("pass")) return "pass";
  if (lower.includes("reject")) return "reject";
  if (lower.includes("quarantine")) return "quarantine";
  if (lower.includes("none")) return "none";
  return null;
}

function parseArcHeader(header) {
  if (!header) return null;
  const lower = header.toLowerCase();
  if (lower.includes("arc=pass")) return "pass";
  if (lower.includes("arc=fail")) return "fail";
  if (lower.includes("arc=none")) return "none";
  return null;
}

function extractClientIp(event) {
  const headers = event.headers || new Map();
  const cfConnectingIp =
    headers.get("cf-connecting-ip") || headers.get("CF-Connecting-IP") || "";
  const xForwardedFor =
    headers.get("x-forwarded-for") || headers.get("X-Forwarded-For") || "";

  return cfConnectingIp || xForwardedFor.split(",")[0].trim() || "";
}

// ======================================================
//  HTML → text normalization
// ======================================================

function normalizeBodyToText(body) {
  if (!body) return "";
  if (typeof body !== "string") body = String(body);

  let text = body.replace(/<head[\s\S]*?<\/head>/gi, "");
  text = text.replace(/<style[\s\S]*?<\/style>/gi, "");
  text = text.replace(/<script[\s\S]*?<\/script>/gi, "");
  text = text.replace(/<\/p>/gi, "\n\n");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/div>/gi, "\n");
  text = text.replace(/<\/tr>/gi, "\n");
  text = text.replace(/<\/h[1-6]>/gi, "\n");
  // keep link targets visible so URL scoring still sees them
  text = text.replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)");
  text = text.replace(/<[^>]+>/g, "");
  text = text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  text = text.replace(/\r\n/g, "\n");
  text = text.replace(/[ \t]+\n/g, "\n");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

// ======================================================
//  Attachment risk scoring
// ======================================================

function scoreAttachmentRisk(attachments) {
  let score = 0;
  const riskyExtensions = [
    ".exe", ".scr", ".bat", ".cmd", ".js",
    ".vbs", ".ps1", ".jar", ".msi"
  ];

  for (const a of attachments) {
    const name = (a.filename || "").toLowerCase();
    const type = (a.contentType || "").toLowerCase();

    if (!name && !type) continue;

    if (riskyExtensions.some(ext => name.endsWith(ext))) score += 4;

    if (type.includes("application/x-msdownload")) score += 4;
    if (type.includes("application/x-executable")) score += 4;
    if (type.includes("application/x-sh")) score += 3;
    if (type.includes("application/x-bat")) score += 3;

    if (type.includes("application/zip") || name.endsWith(".zip")) score += 1;
  }

  return score;
}

// ======================================================
//  URL extraction + reputation scoring
// ======================================================

function extractUrls(text) {
  if (!text) return [];
  const urlRegex = /\bhttps?:\/\/[^\s)<>"']+/gi;
  const matches = text.match(urlRegex) || [];
  return [...new Set(matches.map(u => u.trim()))];
}

function scoreUrlReputation(urls) {
  let score = 0;

  const suspiciousHosts = ["bit.ly", "tinyurl.com", "goo.gl", "t.co", "ow.ly"];

  for (const url of urls) {
    const lower = url.toLowerCase();
    let host = "";
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      host = "";
    }

    if (lower.includes("@")) score += 2; // obfuscated

    if (suspiciousHosts.some(h => host === h || host.endsWith("." + h))) {
      score += 2;
    }

    if (lower.includes("login") || lower.includes("verify")) score += 2;

    if (lower.includes("crypto") || lower.includes("wallet")) score += 2;
  }

  return score;
}

// ======================================================
//  IP reputation scoring (heuristic)
// ======================================================

function scoreIpReputation(ip) {
  if (!ip) return 1; // unknown IP, small penalty

  const privateRanges = [
    "10.", "192.168.",
    "172.16.", "172.17.", "172.18.", "172.19.",
    "172.20.", "172.21.", "172.22.", "172.23.",
    "172.24.", "172.25.", "172.26.", "172.27.",
    "172.28.", "172.29.", "172.30.", "172.31."
  ];

  if (privateRanges.some(p => ip.startsWith(p))) return 0; // internal / private

  // Very naive heuristic: unknown public IP gets small penalty
  return 1;
}

// ======================================================
//  Spam scoring: rules + Bayesian-style
// ======================================================

function scoreSpamRules(subject, body) {
  const text = (subject + " " + body).toLowerCase();
  let score = 0;

  const badWords = [
    "free money",
    "viagra",
    "crypto giveaway",
    "work from home",
    "congratulations you won",
    "click here",
    "urgent action required"
  ];

  for (const w of badWords) if (text.includes(w)) score += 2;
  if (text.length < 40) score += 1;
  if (text.includes("http://")) score += 1;

  return score;
}

function scoreBayesianSpam(subject, body) {
  const text = (subject + " " + body).toLowerCase();
  let score = 0;

  const spamIndicators = [
    "act now",
    "limited time",
    "risk free",
    "no obligation",
    "winner",
    "guaranteed",
    "double your",
    "earn $$$",
    "investment opportunity"
  ];

  const hamIndicators = [
    "meeting",
    "invoice",
    "receipt",
    "report",
    "schedule",
    "project",
    "minutes",
    "follow up",
    "thank you"
  ];

  for (const w of spamIndicators) if (text.includes(w)) score += 1;
  for (const w of hamIndicators) if (text.includes(w)) score -= 1;

  if (score < 0) score = 0;
  return score;
}

// ======================================================
//  Auth score (DKIM/SPF + spam)
// ======================================================

function computeAuthScore({ dkim, spf, dmarc, arc }, spamScore) {
  let score = 0;

  // DKIM
  if (dkim.result === "pass") score += 0;
  else if (dkim.result === "neutral") score += 1;
  else if (dkim.result === "fail") score += 3;
  else score += 2; // unknown / none

  // SPF
  if (spf.result === "pass") score += 0;
  else if (spf.result === "neutral") score += 1;
  else if (spf.result === "softfail") score += 2;
  else if (spf.result === "fail") score += 3;
  else score += 2; // unknown / none

  // DMARC
  if (dmarc.result === "pass" || dmarc.result === "none") score += 0;
  else if (dmarc.result === "quarantine") score += 2;
  else if (dmarc.result === "reject" || dmarc.result === "fail") score += 4;
  else score += 1; // unknown

  // ARC
  if (arc.result === "pass" || arc.result === "none") score += 0;
  else if (arc.result === "fail") score += 2;
  else score += 1; // unknown

  // Spam score
  score += spamScore;

  return score;
}

// ======================================================
//  Routing
// ======================================================

function routeDepartment(to, isSpam) {
  if (isSpam) return "spam@sugi-global.com";

  const domains = ["cellmetron.com", "sugihairproducts.com"];
  const mailboxes = [
    "research", "press", "retail", "investors",
    "support", "info", "hr", "mikelau", "emilyliu"
  ];

  for (const domain of domains) {
    for (const box of mailboxes) {
      if (to.includes(`${box}@${domain}`)) {
        // original code routed investors@ → investor@
        const target = box === "investors" ? "investor" : box;
        return `${target}@${domain}`;
      }
    }
  }

  return "mikeliu89@hotmail.com";
}

// ======================================================
//  Auto Replies
// ======================================================

const STANDARD = "We’ve received your message and will respond within 2–3 business days.";

const AUTO_REPLIES = {
  // cellmetron.com
  "research@cellmetron.com": {
    opening: "Thanks for contacting Cellmetron Research.",
    body: STANDARD,
    signature: "— Cellmetron Research"
  },
  "press@cellmetron.com": {
    opening: "Thanks for reaching out to Cellmetron press.",
    body: "Our media team will review your inquiry and get back to you shortly.",
    signature: "— Cellmetron Communications"
  },
  "support@cellmetron.com": {
    opening: "Thanks for contacting Cellmetron Support.",
    body: "Your ticket has been received. We aim to respond within 24 hours.",
    signature: "— Cellmetron Support"
  },
  "hr@cellmetron.com": {
    opening: "Thanks for contacting Cellmetron HR.",
    body: STANDARD,
    signature: "— Cellmetron HR"
  },
  "info@cellmetron.com": {
    opening: "Thanks for contacting Cellmetron.",
    body: STANDARD,
    signature: "— Cellmetron"
  },
  "retail@cellmetron.com": {
    opening: "Thanks for contacting Cellmetron Retail Team.",
    body: STANDARD,
    signature: "— Cellmetron Retail Team"
  },
  "investors@cellmetron.com": {
    opening: "Thanks for contacting Cellmetron Investors Team.",
    body: STANDARD,
    signature: "— Cellmetron Investor Relations Team"
  },

  // sugihairproducts.com
  "research@sugihairproducts.com": {
    opening: "Thanks for contacting SUGi Hair Products Research.",
    body: STANDARD,
    signature: "— SUGi Hair Products Research"
  },
  "press@sugihairproducts.com": {
    opening: "Thanks for reaching out to SUGi Hair Products press.",
    body: "Our media team will review your inquiry and get back to you shortly.",
    signature: "— SUGi Hair Products Communications"
  },
  "support@sugihairproducts.com": {
    opening: "Thanks for contacting SUGi Hair Products Support.",
    body: "Your ticket has been received. We aim to respond within 24 hours.",
    signature: "— SUGi Hair Products Support"
  },
  "hr@sugihairproducts.com": {
    opening: "Thanks for contacting SUGi Hair Products HR.",
    body: STANDARD,
    signature: "— SUGi Hair Products HR"
  },
  "info@sugihairproducts.com": {
    opening: "Thanks for contacting SUGi Hair.",
    body: STANDARD,
    signature: "— SUGi Hair"
  },
  "retail@sugihairproducts.com": {
    opening: "Thanks for contacting SUGi Hair Products Retail Team.",
    body: STANDARD,
    signature: "— SUGi Hair Products Retail Team"
  },
  "investors@sugihairproducts.com": {
    opening: "Thanks for contacting SUGi Hair Products Investors Team.",
    body: STANDARD,
    signature: "— SUGi Hair Products Investor Relations Team"
  },
  "hello@sugihairproducts.com": {
    opening: "Thanks for contacting SUGi Hair.",
    body: STANDARD,
    signature: "— SUGi Hair"
  }
};

function buildAutoReply(to, from, subject) {
  const lowerTo = (to || "").toLowerCase();

  for (const [address, reply] of Object.entries(AUTO_REPLIES)) {
    if (lowerTo.includes(address)) {
      return {
        to: from,
        from: address,
        subject: `Re: ${subject}`,
        text: `${reply.opening}\n\n${reply.body}\n\n${reply.signature}`
      };
    }
  }

  return null;
}

// ======================================================
//  D1 schema check
// ======================================================

async function validateD1Schema(env) {
  if (!env.EMAIL_DB?.prepare) return;

  try {
    const result = await env.EMAIL_DB.prepare("PRAGMA table_info(emails);").all();

    const cols = (result?.results || result?.rows || []).map(r => r.name);

    const required = [
      "id",
      "from_addr",
      "to_addr",
      "subject",
      "body",
      "spam_score",
      "risk_score",
      "is_spam",
      "received_at",
      "dkim_result",
      "spf_result",
      "dmarc_result",
      "arc_result",
      "client_ip",
      "urls_json",
      "attachments_json"
    ];

    const missing = required.filter(c => !cols.includes(c));

    if (missing.length) {
      console.log(
        JSON.stringify({
          type: "d1_schema_error",
          message: "emails table missing required columns",
          missing
        })
      );
    }
  } catch (err) {
    console.log(
      JSON.stringify({ type: "d1_schema_validation_failed", error: String(err) })
    );
  }
}
