import nodemailer from "nodemailer";
import type { NotificationChannelType } from "@/lib/generated/prisma/client";
import { assertPublicUrl } from "@/lib/ssrf";

export interface NotificationPayload {
  monitorName: string;
  monitorUrl: string;
  /** BURN: still up, but an error budget is being spent too fast */
  event: "DOWN" | "RECOVERY" | "BURN" | "CERTIFICATE";
  httpCode: number | null;
  responseTime: number;
  cause?: string;
  evidence?: string[];
  nextSteps?: string[];
  /** other services down because of this one */
  affected?: string[];
  /** how long the outage lasted, on recovery */
  duration?: string;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Sends one message to one channel. Throws if it was not accepted. */
export async function sendToChannel(
  channel: { type: NotificationChannelType; target: string },
  payload: NotificationPayload
): Promise<void> {
  switch (channel.type) {
    case "EMAIL":
      return sendEmailNotification(channel.target, payload);
    case "WEBHOOK":
      return sendWebhookNotification(channel.target, payload);
    case "SLACK":
      return postJson(channel.target, slackMessage(payload));
    case "DISCORD":
      return postJson(channel.target, discordMessage(payload));
  }
}

const LOOK = {
  DOWN: { emoji: "🔴", subject: "🔴 DOWN", heading: "is down", color: "#dc2626" },
  RECOVERY: { emoji: "🟢", subject: "🟢 RECOVERY", heading: "is back up", color: "#16a34a" },
  BURN: { emoji: "🟠", subject: "🟠 AT RISK", heading: "is using up its error budget", color: "#d97706" },
  CERTIFICATE: { emoji: "🟠", subject: "🟠 CERTIFICATE", heading: "has a certificate about to expire", color: "#d97706" },
} as const;

/** The same facts in the same order, whichever app they are read in. */
function facts(payload: NotificationPayload): string[] {
  return [
    payload.cause ?? null,
    ...(payload.evidence ?? []).map((e) => `• ${e}`),
    payload.affected?.length ? `Also down because of this: ${payload.affected.join(", ")}` : null,
    payload.duration ? `It was down for ${payload.duration}.` : null,
  ].filter((line): line is string => Boolean(line));
}

export function slackMessage(payload: NotificationPayload) {
  // Slack reads <...> as links and mentions, so names must not carry them.
  const safe = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const { emoji, heading } = LOOK[payload.event];
  const title = `${emoji} ${safe(payload.monitorName)} ${heading}`;
  const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text: text.slice(0, 2900) } });
  return {
    text: title,
    blocks: [
      section(`*${title}*`),
      ...(facts(payload).length ? [section(facts(payload).map(safe).join("\n"))] : []),
      ...(payload.nextSteps?.length ? [section(`*What to do*\n${payload.nextSteps.map((s) => `• ${safe(s)}`).join("\n")}`)] : []),
      ...(payload.monitorUrl ? [{ type: "context", elements: [{ type: "mrkdwn", text: safe(payload.monitorUrl) }] }] : []),
    ],
  };
}

export function discordMessage(payload: NotificationPayload) {
  const { emoji, heading, color } = LOOK[payload.event];
  return {
    // Names come from users; nothing in them should ping a whole server.
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: `${emoji} ${payload.monitorName} ${heading}`.slice(0, 250),
        description: facts(payload).join("\n").slice(0, 3500) || undefined,
        color: parseInt(color.slice(1), 16),
        fields: payload.nextSteps?.length ? [{ name: "What to do", value: payload.nextSteps.map((s) => `• ${s}`).join("\n").slice(0, 1000) }] : [],
        footer: payload.monitorUrl ? { text: payload.monitorUrl.slice(0, 200) } : undefined,
      },
    ],
  };
}

// Email

function getMailTransport() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 587),
    secure: process.env.SMTP_SECURE === "true",
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
    // The defaults wait minutes, which is longer than a serverless call lives.
    connectionTimeout: 8_000,
    greetingTimeout: 8_000,
    socketTimeout: 12_000,
  });
}

export async function sendEmailNotification(
  to: string,
  payload: NotificationPayload
) {
  const transport = getMailTransport();
  const look = LOOK[payload.event];
  const affected = payload.affected?.length ? ` (+${payload.affected.length} affected)` : "";
  const subject = `${look.subject}: ${payload.monitorName}${affected}`;

  const list = (title: string, items?: string[]) =>
    items?.length
      ? `<p style="margin:16px 0 4px;font-weight:600">${title}</p><ul style="margin:0;padding-left:20px">${items
          .map((item) => `<li style="margin:2px 0">${escapeHtml(item)}</li>`)
          .join("")}</ul>`
      : "";
  const facts = [
    payload.event === "DOWN" ? `HTTP ${payload.httpCode ?? "no response"}` : null,
    payload.event === "RECOVERY" && payload.duration ? `Down for ${payload.duration}` : null,
    payload.event === "RECOVERY" ? `Responding in ${payload.responseTime} ms` : null,
  ].filter((fact): fact is string => fact !== null);

  const html = `
    <div style="font-family:sans-serif;max-width:520px;line-height:1.5">
      <h2 style="color:${look.color};margin:0 0 4px">${escapeHtml(payload.monitorName)} ${look.heading}</h2>
      <p style="margin:0 0 12px;color:#64748b">${escapeHtml(payload.monitorUrl)}</p>
      ${facts.map((fact) => `<p style="margin:0">${escapeHtml(fact)}</p>`).join("")}
      ${payload.cause ? `<p style="margin:16px 0 4px;font-weight:600">${payload.event === "DOWN" ? "Likely cause" : "Why"}</p><p style="margin:0">${escapeHtml(payload.cause)}</p>` : ""}
      ${list("Evidence", payload.evidence)}
      ${list("What to do", payload.nextSteps)}
      ${list("Also down because of this", payload.affected)}
      <p style="color:#64748b;font-size:12px;margin-top:20px">Sent by Watchtower, Reply if you have any questions.</p>
    </div>
  `;

  await transport.sendMail({
    from: process.env.SMTP_FROM ?? process.env.SMTP_USER,
    to,
    subject,
    html,
  });
}

// Webhook 

async function postJson(url: string, body: unknown): Promise<void> {
  await assertPublicUrl(url);
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const detail = await res.text().then((t) => t.slice(0, 120)).catch(() => "");
    throw new Error(`Answered ${res.status}${detail ? `: ${detail}` : ""}`);
  }
  await res.body?.cancel();
}

export async function sendWebhookNotification(url: string, payload: NotificationPayload) {
  await postJson(url, {
    event: payload.event,
    monitor: {
      name: payload.monitorName,
      url: payload.monitorUrl,
    },
    details: {
      httpCode: payload.httpCode,
      responseTime: payload.responseTime,
    },
    ...(payload.cause
      ? {
          diagnosis: {
            cause: payload.cause,
            evidence: payload.evidence ?? [],
            nextSteps: payload.nextSteps ?? [],
            affected: payload.affected ?? [],
          },
        }
      : {}),
    timestamp: new Date().toISOString(),
  });
}
