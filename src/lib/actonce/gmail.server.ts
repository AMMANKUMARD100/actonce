/**
 * Real Gmail OAuth 2.0 & Gmail API (`users.messages.send`) integration for ActOnce.
 *
 * - Requests minimum scope: `gmail.send` + `userinfo.email`
 * - Stores OAuth access/refresh tokens securely in Postgres (never exposed to browser)
 * - Automatically refreshes expired access tokens
 * - Constructs RFC 2822 MIME messages and base64url-encodes them for Gmail API
 * - Distinguishes confirmed acceptance, deterministic rejection (4xx), and uncertain timeouts
 */

import type { Sql } from "@/lib/db";

const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/userinfo.email",
].join(" ");

export type GmailConnectionRow = {
  lab_id: string;
  email: string;
  access_token: string;
  refresh_token: string | null;
  expires_at: Date | string;
  scope: string;
};

export type GmailStatusView = {
  configured: boolean;
  connected: boolean;
  email: string | null;
  expiresAt: string | null;
};

export type GmailSendOutcome =
  | { kind: "ok"; messageId: string; threadId: string; sender: string }
  | { kind: "fail"; message: string }
  | { kind: "uncertain"; message: string };

function getOAuthCredentials(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export async function ensureGmailTable(sql: Sql): Promise<void> {
  await sql`
    create table if not exists gmail_connections (
      lab_id text primary key,
      email text not null,
      access_token text not null,
      refresh_token text,
      expires_at timestamptz not null,
      scope text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )
  `;
}

export async function getGmailConnection(
  sql: Sql,
  labId: string,
): Promise<GmailConnectionRow | null> {
  await ensureGmailTable(sql);
  const rows = await sql<GmailConnectionRow>`
    select lab_id, email, access_token, refresh_token, expires_at, scope
    from gmail_connections
    where lab_id = ${labId}
    limit 1
  `;
  return rows[0] ?? null;
}

export async function getGmailStatus(
  sql: Sql,
  labId: string,
): Promise<GmailStatusView> {
  const creds = getOAuthCredentials();
  const conn = await getGmailConnection(sql, labId);
  return {
    configured: creds !== null,
    connected: conn !== null,
    email: conn?.email ?? null,
    expiresAt: conn
      ? conn.expires_at instanceof Date
        ? conn.expires_at.toISOString()
        : String(conn.expires_at)
      : null,
  };
}

export function buildGmailAuthUrl(labId: string, redirectUri: string): string {
  const creds = getOAuthCredentials();
  if (!creds) {
    throw new Error(
      "Google OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in your environment.",
    );
  }
  const params = new URLSearchParams({
    client_id: creds.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: GMAIL_SCOPES,
    access_type: "offline",
    prompt: "consent",
    state: labId,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function exchangeGmailCode(
  sql: Sql,
  labId: string,
  code: string,
  redirectUri: string,
): Promise<GmailStatusView> {
  const creds = getOAuthCredentials();
  if (!creds) {
    throw new Error("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be configured.");
  }
  await ensureGmailTable(sql);

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    throw new Error(`Google OAuth token exchange failed (${tokenRes.status}): ${errText}`);
  }

  const tokenData = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
    scope?: string;
  };

  if (tokenData.scope && !tokenData.scope.includes("https://www.googleapis.com/auth/gmail.send")) {
    throw new Error(
      "Google did not grant the 'gmail.send' permission. Please reconnect Gmail and make sure to check the 'Send email on your behalf' permission box.",
    );
  }

  const userRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!userRes.ok) {
    throw new Error(`Failed to fetch Gmail user email (${userRes.status}).`);
  }
  const userData = (await userRes.json()) as { email: string };
  if (!userData.email) {
    throw new Error("Google userinfo did not return an email address.");
  }

  const expiresAt = new Date(Date.now() + (tokenData.expires_in || 3600) * 1000).toISOString();
  await sql`
    insert into gmail_connections (lab_id, email, access_token, refresh_token, expires_at, scope)
    values (
      ${labId}, ${userData.email.toLowerCase()}, ${tokenData.access_token},
      ${tokenData.refresh_token ?? null}, ${expiresAt}, ${tokenData.scope ?? GMAIL_SCOPES}
    )
    on conflict (lab_id) do update set
      email = excluded.email,
      access_token = excluded.access_token,
      refresh_token = coalesce(excluded.refresh_token, gmail_connections.refresh_token),
      expires_at = excluded.expires_at,
      scope = excluded.scope,
      updated_at = now()
  `;

  return getGmailStatus(sql, labId);
}

export async function disconnectGmail(sql: Sql, labId: string): Promise<GmailStatusView> {
  await ensureGmailTable(sql);
  await sql`delete from gmail_connections where lab_id = ${labId}`;
  return getGmailStatus(sql, labId);
}

async function refreshAccessToken(
  sql: Sql,
  conn: GmailConnectionRow,
): Promise<string | null> {
  const creds = getOAuthCredentials();
  if (!creds || !conn.refresh_token) return null;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: conn.refresh_token,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) return null;
  const data = (await res.json()) as { access_token: string; expires_in: number };
  const expiresAt = new Date(Date.now() + (data.expires_in || 3600) * 1000).toISOString();

  await sql`
    update gmail_connections
    set access_token = ${data.access_token},
        expires_at = ${expiresAt},
        updated_at = now()
    where lab_id = ${conn.lab_id}
  `;
  return data.access_token;
}

/** Sanitize header values against CRLF injection and encode non-ASCII subjects per RFC 2047. */
function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function encodeSubject(subject: string): string {
  const clean = sanitizeHeader(subject);
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

/** Construct a valid RFC 2822 MIME email and base64url-encode it for Gmail API. */
export function buildMimeMessage(input: {
  from: string;
  to: string;
  subject: string;
  body: string;
}): string {
  const from = sanitizeHeader(input.from);
  const to = sanitizeHeader(input.to);
  const subject = encodeSubject(input.subject);

  const mime = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: 8bit",
    "",
    input.body,
  ].join("\r\n");

  return Buffer.from(mime, "utf8").toString("base64url");
}

function isValidEmailAddress(addr: string): boolean {
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(addr.trim());
}

/**
 * Send a real email via Gmail API `users.messages.send`.
 * Handles token expiration/refresh, invalid recipients, API errors, and timeouts.
 */
export async function sendViaGmail(
  sql: Sql,
  labId: string,
  input: { to: string; subject: string; body: string },
  fetchImpl: typeof fetch = fetch,
): Promise<GmailSendOutcome> {
  if (!isValidEmailAddress(input.to)) {
    return { kind: "fail", message: `Invalid recipient email address: '${input.to}'.` };
  }

  const conn = await getGmailConnection(sql, labId);
  if (!conn) {
    return {
      kind: "fail",
      message: "No Gmail account connected. Click 'Connect Gmail' before sending.",
    };
  }

  let accessToken = conn.access_token;
  const expiresMs = new Date(conn.expires_at).getTime();
  if (Number.isNaN(expiresMs) || Date.now() >= expiresMs - 60_000) {
    const refreshed = await refreshAccessToken(sql, conn);
    if (!refreshed) {
      return {
        kind: "fail",
        message: "Gmail OAuth token expired and could not be refreshed. Please reconnect Gmail.",
      };
    }
    accessToken = refreshed;
  }

  const raw = buildMimeMessage({
    from: conn.email,
    to: input.to,
    subject: input.subject,
    body: input.body,
  });

  const attemptSend = async (token: string) =>
    fetchImpl("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ raw }),
      signal: AbortSignal.timeout(15_000),
    });

  try {
    let res = await attemptSend(accessToken);

    // If token was unexpectedly rejected with 401, try refreshing once.
    if (res.status === 401 && conn.refresh_token) {
      const refreshed = await refreshAccessToken(sql, conn);
      if (refreshed) {
        accessToken = refreshed;
        res = await attemptSend(accessToken);
      }
    }

    if (res.status === 400 || res.status === 403 || res.status === 404) {
      const errText = await res.text();
      if (errText.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || errText.includes("insufficientPermissions")) {
        return {
          kind: "fail",
          message:
            "Gmail permission 'gmail.send' is missing on this token. Click Disconnect, then Connect Gmail again and check the 'Send email on your behalf' permission box on Google's consent screen.",
        };
      }
      return {
        kind: "fail",
        message: `Gmail API rejected the message (${res.status}): ${errText}`,
      };
    }

    if (res.status === 401) {
      return {
        kind: "fail",
        message: "Gmail authentication expired or was revoked. Please reconnect Gmail.",
      };
    }

    if (!res.ok) {
      // 5xx or 429: outcome may be uncertain if gateway dropped response
      const errText = await res.text();
      return {
        kind: "uncertain",
        message: `Gmail API returned transient error (${res.status}): ${errText}`,
      };
    }

    const data = (await res.json()) as { id?: string; threadId?: string };
    if (!data.id) {
      return {
        kind: "uncertain",
        message: "Gmail API did not return a confirmed message ID.",
      };
    }

    return {
      kind: "ok",
      messageId: data.id,
      threadId: data.threadId ?? "",
      sender: conn.email,
    };
  } catch (err) {
    // Network timeout or abort: never assume the email failed!
    const msg = err instanceof Error ? err.message : String(err);
    return {
      kind: "uncertain",
      message: `Gmail API request timed out or network failed (${msg}). Outcome is uncertain.`,
    };
  }
}
