import { createHash, randomBytes } from "node:crypto";

import { getSql, type Sql } from "../db.ts";
import {
  canonicalEmail,
  canonicalPayment,
  type EmailInput,
  type PaymentInput,
} from "./canon.ts";
import {
  analyzeEmail,
  compareEmails,
  type EmailAnalysis,
} from "./email-nlp.ts";
import {
  buildGmailAuthUrl,
  disconnectGmail,
  ensureGmailTable,
  exchangeGmailCode,
  getGmailConnection,
  getGmailStatus,
  sendViaGmail,
} from "./gmail.server.ts";
import {
  checkGatewayConnectivity,
  getTrueFoundryStatus,
} from "./truefoundry.server.ts";
import type {
  ActionView,
  DriftMode,
  EmailView,
  LabView,
  LedgerState,
  LogView,
  MutationResult,
  Outcome,
  PaymentView,
  Receipt,
  ScheduledEmailView,
} from "./types.ts";

const LEASE_SEC = 20;

type ActionRow = {
  action_id: string;
  action_type: string;
  payload_hash: string;
  payload_json: string;
  intent_fp: string;
  status: string;
  result_json: string | null;
  error_message: string | null;
  retry_count: number;
  decision_code: string | null;
  linked_action_id: string | null;
  lease_until: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

type LabRow = {
  id: string;
  balance_paise: number;
  drift_mode: DriftMode;
  drift_window_sec: number;
  single_cap_paise: number;
  drop_payment_response: boolean;
  drop_email_response: boolean;
  fail_payment_before: boolean;
  hide_email_verification: boolean;
  saved_paise: number;
  emails_prevented: number;
  drifts_caught: number;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stamp(value: Date | string | null | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return "";
}

function parseResult(raw: string | null): Receipt | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Receipt;
    if (parsed && typeof parsed === "object") return parsed;
    return null;
  } catch {
    return null;
  }
}

function rid(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function outcome(partial: Omit<Outcome, "ok"> & { ok?: boolean }): Outcome {
  const ok =
    partial.ok ??
    (partial.code === "COMPLETED" ||
      partial.code === "DUPLICATE_BLOCKED" ||
      partial.code === "RECOVERED" ||
      partial.code === "IN_PROGRESS");
  return { ok, ...partial };
}

async function log(
  sql: Sql,
  labId: string,
  actionId: string,
  actionType: string,
  stage: string,
  level: "info" | "warn" | "error",
  message: string,
) {
  await sql`
    insert into execution_logs (lab_id, action_id, action_type, stage, level, message)
    values (${labId}, ${actionId}, ${actionType}, ${stage}, ${level}, ${message})
  `;
}

async function ensureLab(sql: Sql, labId: string) {
  await sql`
    insert into labs (id) values (${labId})
    on conflict (id) do nothing
  `;
  await sql`
    create table if not exists scheduled_emails (
      id text primary key,
      lab_id text not null,
      action_id text not null,
      recipient text not null,
      subject text not null,
      message text not null,
      intent_ref text not null,
      scheduled_for timestamptz not null,
      status text not null default 'SCHEDULED',
      sent_email_id text,
      created_at timestamptz not null default now()
    )
  `;
  await sql`
    alter table emails
    add column if not exists sender text not null default 'agent@actonce.local'
  `;
  await sql`
    alter table emails
    add column if not exists gmail_message_id text
  `;
  await sql`
    alter table emails
    add column if not exists purpose text
  `;
  await ensureGmailTable(sql);
}

async function readLab(sql: Sql, labId: string): Promise<LabRow> {
  const rows = await sql<LabRow>`select * from labs where id = ${labId}`;
  const lab = rows[0];
  if (!lab) throw new Error("Lab disappeared.");
  return lab;
}

async function readAction(sql: Sql, labId: string, actionId: string): Promise<ActionRow | null> {
  const rows = await sql<ActionRow>`
    select * from actions where lab_id = ${labId} and action_id = ${actionId}
  `;
  return rows[0] ?? null;
}

function leaseFresh(row: ActionRow): boolean {
  if (!row.lease_until) return false;
  return new Date(row.lease_until).getTime() > Date.now();
}

type Verify =
  | { kind: "found"; result: Receipt }
  | { kind: "absent" }
  | { kind: "blind" };

async function verifyPayment(sql: Sql, labId: string, actionId: string): Promise<Verify> {
  const rows = await sql<{
    id: string;
    amount_paise: number;
    currency: string;
    recipient: string;
  }>`
    select id, amount_paise, currency, recipient
    from payments
    where lab_id = ${labId} and action_id = ${actionId} and status = 'COMPLETED'
    order by created_at asc
    limit 1
  `;
  const row = rows[0];
  if (!row) return { kind: "absent" };
  return {
    kind: "found",
    result: {
      transaction_id: row.id,
      amount_paise: row.amount_paise,
      currency: row.currency,
      recipient: row.recipient,
    },
  };
}

async function verifyEmail(sql: Sql, labId: string, actionId: string, hidden: boolean): Promise<Verify> {
  if (hidden) return { kind: "blind" };
  const rows = await sql<{ id: string; recipient: string; subject: string }>`
    select id, recipient, subject from emails
    where lab_id = ${labId} and action_id = ${actionId}
    order by created_at asc
    limit 1
  `;
  const row = rows[0];
  if (!row) return { kind: "absent" };
  return {
    kind: "found",
    result: { email_id: row.id, recipient: row.recipient, subject: row.subject },
  };
}

async function sealFound(
  sql: Sql,
  labId: string,
  row: ActionRow,
  found: Receipt,
  code: "RECOVERED" | "DUPLICATE_BLOCKED",
): Promise<ActionRow> {
  const json = JSON.stringify(found);
  const updated = await sql<ActionRow>`
    update actions
    set status = 'COMPLETED',
        result_json = ${json},
        decision_code = ${code},
        error_message = null,
        updated_at = now()
    where lab_id = ${labId} and action_id = ${row.action_id}
    returning *
  `;
  return updated[0] ?? row;
}

function viewFrom(row: ActionRow, code: string, headline: string, detail: string, flags?: Partial<Outcome>): Outcome {
  return outcome({
    code,
    headline,
    detail,
    duplicateBlocked: flags?.duplicateBlocked ?? false,
    recovered: flags?.recovered ?? false,
    actionId: row.action_id,
    actionType: row.action_type,
    status: row.status,
    result: parseResult(row.result_json),
    retryCount: row.retry_count,
    linkedActionId: row.linked_action_id,
    decisionCode: row.decision_code,
    ok: flags?.ok,
  });
}

async function snapshot(sql: Sql, labId: string): Promise<LedgerState> {
  const lab = await readLab(sql, labId);
  const actions = await sql<ActionRow>`
    select * from actions where lab_id = ${labId}
    order by updated_at desc
    limit 40
  `;
  const payments = await sql<{
    id: string;
    action_id: string;
    amount_paise: number;
    currency: string;
    recipient: string;
    description: string;
    created_at: Date | string;
  }>`
    select id, action_id, amount_paise, currency, recipient, description, created_at
    from payments where lab_id = ${labId}
    order by created_at desc
    limit 40
  `;
  const emails = await sql<{
    id: string;
    action_id: string;
    sender: string;
    recipient: string;
    subject: string;
    message: string;
    gmail_message_id: string | null;
    purpose: string | null;
    created_at: Date | string;
  }>`
    select id, action_id, sender, recipient, subject, message, gmail_message_id, purpose, created_at
    from emails where lab_id = ${labId}
    order by created_at desc
    limit 40
  `;
  const logs = await sql<{
    id: number;
    action_id: string;
    action_type: string;
    stage: string;
    level: string;
    message: string;
    created_at: Date | string;
  }>`
    select id, action_id, action_type, stage, level, message, created_at
    from execution_logs where lab_id = ${labId}
    order by id desc
    limit 80
  `;
  const counts = await sql<{ n: number }>`
    select count(*)::int as n from inbound_events where lab_id = ${labId}
  `;
  const scheduled = await sql<{
    id: string;
    action_id: string;
    recipient: string;
    subject: string;
    scheduled_for: Date | string;
    status: string;
    sent_email_id: string | null;
    created_at: Date | string;
  }>`
    select id, action_id, recipient, subject, scheduled_for, status, sent_email_id, created_at
    from scheduled_emails where lab_id = ${labId}
    order by scheduled_for asc
    limit 40
  `;

  const actionViews: ActionView[] = actions.map((row) => {
    let summary = row.action_id;
    try {
      const payload = JSON.parse(row.payload_json) as Record<string, string>;
      summary =
        row.action_type === "PAYMENT"
          ? `${payload.currency ?? ""} ${payload.amount ?? ""} · ${payload.recipient ?? ""}`
          : `${payload.recipient ?? ""} · ${payload.subject ?? ""}`;
    } catch {
      summary = row.action_id;
    }
    return {
      actionId: row.action_id,
      actionType: row.action_type,
      status: row.status,
      summary,
      retryCount: row.retry_count,
      decisionCode: row.decision_code,
      linkedActionId: row.linked_action_id,
      errorMessage: row.error_message,
      createdAt: stamp(row.created_at),
      updatedAt: stamp(row.updated_at),
    };
  });

  const labView: LabView = {
    id: lab.id,
    balancePaise: Number(lab.balance_paise),
    driftMode: lab.drift_mode,
    driftWindowSec: Number(lab.drift_window_sec),
    singleCapPaise: Number(lab.single_cap_paise),
    dropPaymentResponse: lab.drop_payment_response,
    dropEmailResponse: lab.drop_email_response,
    failPaymentBefore: lab.fail_payment_before,
    hideEmailVerification: lab.hide_email_verification,
    savedPaise: Number(lab.saved_paise),
    emailsPrevented: Number(lab.emails_prevented),
    driftsCaught: Number(lab.drifts_caught),
  };

  const gmail = await getGmailStatus(sql, labId);
  const truefoundry = getTrueFoundryStatus();

  return {
    lab: labView,
    gmail,
    truefoundry,
    actions: actionViews,
    payments: payments.map(
      (row): PaymentView => ({
        id: row.id,
        actionId: row.action_id,
        amountPaise: Number(row.amount_paise),
        currency: row.currency,
        recipient: row.recipient,
        description: row.description,
        createdAt: stamp(row.created_at),
        unprotected: row.action_id.startsWith("UNSEALED"),
      }),
    ),
    emails: emails.map(
      (row): EmailView => ({
        id: row.id,
        actionId: row.action_id,
        sender: row.sender,
        recipient: row.recipient,
        subject: row.subject,
        message: row.message,
        gmailMessageId: row.gmail_message_id,
        purpose: row.purpose,
        createdAt: stamp(row.created_at),
      }),
    ),
    scheduledEmails: scheduled.map(
      (row): ScheduledEmailView => ({
        id: row.id,
        actionId: row.action_id,
        recipient: row.recipient,
        subject: row.subject,
        scheduledFor: stamp(row.scheduled_for),
        status: row.status,
        sentEmailId: row.sent_email_id,
        createdAt: stamp(row.created_at),
      }),
    ),
    logs: logs.map(
      (row): LogView => ({
        id: Number(row.id),
        actionId: row.action_id,
        actionType: row.action_type,
        stage: row.stage,
        level: row.level,
        message: row.message,
        createdAt: stamp(row.created_at),
      }),
    ),
    webhookDeliveries: Number(counts[0]?.n ?? 0),
  };
}

async function finish(sql: Sql, labId: string, result: Outcome): Promise<MutationResult> {
  return { outcome: result, state: await snapshot(sql, labId) };
}

type Prepared = {
  actionType: "PAYMENT" | "EMAIL";
  json: string;
  hash: string;
  fingerprint: string;
  orderId: string;
  coreItem: string;
  minor: number;
  emailAnalysis?: EmailAnalysis;
  summaryBits: {
    sender: string;
    recipient: string;
    description: string;
    currency: string;
    subject: string;
    message: string;
  };
};

function preparePayment(input: PaymentInput): Prepared {
  const canon = canonicalPayment(input);
  return {
    actionType: "PAYMENT",
    json: canon.json,
    hash: sha256(canon.json),
    fingerprint: canon.itemRateFingerprint,
    orderId: canon.body.intent_ref,
    coreItem: canon.coreItem,
    minor: canon.minor,
    summaryBits: {
      sender: "",
      recipient: canon.body.recipient,
      description: canon.body.description,
      currency: canon.body.currency,
      subject: "",
      message: "",
    },
  };
}

function prepareEmail(input: EmailInput): Prepared {
  const canon = canonicalEmail(input);
  return {
    actionType: "EMAIL",
    json: canon.json,
    hash: sha256(canon.json),
    fingerprint: canon.fingerprint,
    orderId: canon.body.intent_ref,
    coreItem: canon.analysis.purpose,
    minor: 0,
    emailAnalysis: canon.analysis,
    summaryBits: {
      sender: canon.body.sender,
      recipient: canon.body.recipient,
      description: "",
      currency: "",
      subject: canon.body.subject,
      message: canon.body.message,
    },
  };
}

async function creditPrevented(sql: Sql, labId: string, prepared: Prepared) {
  if (prepared.actionType === "PAYMENT" && prepared.minor > 0) {
    await sql`update labs set saved_paise = saved_paise + ${prepared.minor} where id = ${labId}`;
  } else if (prepared.actionType === "EMAIL") {
    await sql`update labs set emails_prevented = emails_prevented + 1 where id = ${labId}`;
  }
}

async function findDuplicateOrderId(
  sql: Sql,
  labId: string,
  orderId: string,
  actionId: string,
) {
  if (!orderId) return null;
  const rows = await sql<{ action_id: string; status: string; payload_json: string; created_at: Date | string }>`
    select action_id, status, payload_json, created_at
    from actions
    where lab_id = ${labId}
      and action_type = 'PAYMENT'
      and action_id <> ${actionId}
      and status in ('PENDING', 'COMPLETED', 'UNKNOWN', 'AWAITING_APPROVAL')
      and (payload_json::jsonb ->> 'intent_ref') = ${orderId}
    order by created_at desc
    limit 1
  `;
  return rows[0] ?? null;
}

async function findEmailDuplicate(
  sql: Sql,
  labId: string,
  actionId: string,
  nextAnalysis: EmailAnalysis,
) {
  const rows = await sql<{ action_id: string; status: string; payload_json: string; created_at: Date | string }>`
    select action_id, status, payload_json, created_at
    from actions
    where lab_id = ${labId}
      and action_type = 'EMAIL'
      and action_id <> ${actionId}
      and status in ('PENDING', 'COMPLETED', 'UNKNOWN', 'AWAITING_APPROVAL')
      and coalesce(payload_json::jsonb ->> 'sender', 'agent@actonce.local') = ${nextAnalysis.sender}
      and (payload_json::jsonb ->> 'recipient') = ${nextAnalysis.recipient}
    order by created_at desc
    limit 25
  `;

  for (const row of rows) {
    try {
      const prev = JSON.parse(row.payload_json) as Record<string, string>;
      const prevAnalysis = analyzeEmail({
        sender: prev.sender || "agent@actonce.local",
        recipient: prev.recipient || "",
        subject: prev.subject || "",
        message: prev.message || "",
      });
      const cmp = compareEmails(nextAnalysis, prevAnalysis);
      if (cmp.decision === "CONFIRM_REQUIRED") {
        return { row, prev, prevAnalysis, cmp };
      }
    } catch {
      // ignore malformed historical payload
    }
  }
  return null;
}

async function findDrift(
  sql: Sql,
  labId: string,
  fingerprint: string,
  actionId: string,
  windowSec: number,
  createdAt: Date | string,
) {
  const rows = await sql<{ action_id: string; status: string; payload_json: string; created_at: Date | string }>`
    select action_id, status, payload_json, created_at from actions
    where lab_id = ${labId}
      and intent_fp = ${fingerprint}
      and action_id <> ${actionId}
      and status in ('PENDING', 'COMPLETED', 'UNKNOWN', 'AWAITING_APPROVAL')
      and created_at > now() - make_interval(secs => ${windowSec})
      and (
        created_at < ${createdAt}
        or (created_at = ${createdAt} and action_id < ${actionId})
      )
    order by created_at desc
    limit 1
  `;
  return rows[0] ?? null;
}

async function claimNew(
  sql: Sql,
  labId: string,
  actionId: string,
  prepared: Prepared,
  status: string,
  decision: string | null,
  linked: string | null,
  error: string | null,
): Promise<ActionRow | null> {
  const rows = await sql<ActionRow>`
    insert into actions (
      lab_id, action_id, action_type, payload_hash, payload_json, intent_fp,
      status, decision_code, linked_action_id, error_message, lease_until
    )
    values (
      ${labId}, ${actionId}, ${prepared.actionType}, ${prepared.hash}, ${prepared.json},
      ${prepared.fingerprint}, ${status}, ${decision}, ${linked}, ${error},
      now() + make_interval(secs => ${LEASE_SEC})
    )
    on conflict (lab_id, action_id) do nothing
    returning *
  `;
  return rows[0] ?? null;
}

async function reclaim(
  sql: Sql,
  labId: string,
  actionId: string,
  from: string[],
): Promise<ActionRow | null> {
  const rows = await sql<ActionRow>`
    update actions
    set status = 'PENDING',
        lease_until = now() + make_interval(secs => ${LEASE_SEC}),
        retry_count = retry_count + 1,
        error_message = null,
        decision_code = 'RETRY',
        updated_at = now()
    where lab_id = ${labId}
      and action_id = ${actionId}
      and status = any(${from})
    returning *
  `;
  return rows[0] ?? null;
}

async function mark(
  sql: Sql,
  labId: string,
  actionId: string,
  status: string,
  decision: string,
  error: string | null,
  result: Receipt | null,
): Promise<ActionRow> {
  const json = result ? JSON.stringify(result) : null;
  const rows = await sql<ActionRow>`
    update actions
    set status = ${status},
        decision_code = ${decision},
        error_message = ${error},
        result_json = coalesce(${json}, result_json),
        updated_at = now()
    where lab_id = ${labId} and action_id = ${actionId}
    returning *
  `;
  if (!rows[0]) throw new Error("Action vanished during update.");
  return rows[0];
}

async function performPayment(
  sql: Sql,
  labId: string,
  actionId: string,
  prepared: Prepared,
  lab: LabRow,
): Promise<{ kind: "ok" | "lost"; result: Receipt } | { kind: "fail"; message: string }> {
  if (lab.fail_payment_before) {
    return { kind: "fail", message: "The bank refused the payment before any money moved." };
  }
  if (prepared.minor > lab.single_cap_paise) {
    return {
      kind: "fail",
      message: `Spend rail blocked this payment. Single-payment cap is ${lab.single_cap_paise / 100}.`,
    };
  }
  const paymentId = rid("txn");
  const debited = await sql<{ id: string; balance_paise: number }>`
    with upd as (
      update labs
      set balance_paise = balance_paise - ${prepared.minor}
      where id = ${labId} and balance_paise >= ${prepared.minor}
      returning balance_paise
    )
    insert into payments (id, lab_id, action_id, amount_paise, currency, recipient, description, status)
    select ${paymentId}, ${labId}, ${actionId}, ${prepared.minor}, ${prepared.summaryBits.currency},
           ${prepared.summaryBits.recipient}, ${prepared.summaryBits.description}, 'COMPLETED'
    where exists (select 1 from upd)
    returning id
  `;
  if (!debited[0]) {
    return { kind: "fail", message: "Insufficient mock balance. Nothing was debited." };
  }
  const result = {
    transaction_id: paymentId,
    amount_paise: prepared.minor,
    currency: prepared.summaryBits.currency,
    recipient: prepared.summaryBits.recipient,
  };
  if (lab.drop_payment_response) return { kind: "lost", result };
  return { kind: "ok", result };
}

async function performEmail(
  sql: Sql,
  labId: string,
  actionId: string,
  prepared: Prepared,
  lab: LabRow,
): Promise<
  | { kind: "ok" | "lost"; result: Receipt }
  | { kind: "fail"; message: string }
  | { kind: "uncertain"; message: string }
> {
  const sendOutcome = await sendViaGmail(sql, labId, {
    to: prepared.summaryBits.recipient,
    subject: prepared.summaryBits.subject,
    body: prepared.summaryBits.message,
  });

  if (sendOutcome.kind === "fail") {
    return { kind: "fail", message: sendOutcome.message };
  }
  if (sendOutcome.kind === "uncertain") {
    return { kind: "uncertain", message: sendOutcome.message };
  }

  const emailId = rid("mail");
  const purpose = prepared.coreItem || prepared.emailAnalysis?.purpose || null;
  await sql`
    insert into emails (
      id, lab_id, action_id, sender, recipient, subject, message, gmail_message_id, purpose, status
    )
    values (
      ${emailId}, ${labId}, ${actionId}, ${sendOutcome.sender},
      ${prepared.summaryBits.recipient}, ${prepared.summaryBits.subject},
      ${prepared.summaryBits.message}, ${sendOutcome.messageId}, ${purpose}, 'SENT'
    )
  `;
  const result: Receipt = {
    email_id: emailId,
    gmail_message_id: sendOutcome.messageId,
    recipient: prepared.summaryBits.recipient,
    subject: prepared.summaryBits.subject,
  };
  if (lab.drop_email_response) return { kind: "lost", result };
  return { kind: "ok", result };
}

async function resolveLost(
  sql: Sql,
  labId: string,
  actionId: string,
  actionType: string,
  lab: LabRow,
): Promise<Outcome> {
  await log(sql, labId, actionId, actionType, "verify", "warn", "Provider response never arrived. Verifying the ledger before any retry.");
  const verdict =
    actionType === "PAYMENT"
      ? await verifyPayment(sql, labId, actionId)
      : await verifyEmail(sql, labId, actionId, lab.hide_email_verification);

  if (verdict.kind === "found") {
    const row = await mark(sql, labId, actionId, "COMPLETED", "RECOVERED", null, verdict.result);
    await log(
      sql,
      labId,
      actionId,
      actionType,
      "seal",
      "info",
      "Verification found the effect. Sealed as completed. A retry will not run it again.",
    );
    return viewFrom(
      row,
      "RECOVERED",
      actionType === "PAYMENT" ? "Response lost. The debit was real. Retry sealed." : "Response lost. The email is already in the outbox.",
      "ActOnce did not assume failure. The mock ledger confirmed the effect, so the action is completed.",
      { recovered: true },
    );
  }

  if (verdict.kind === "blind") {
    const row = await mark(
      sql,
      labId,
      actionId,
      "AWAITING_APPROVAL",
      "BLIND",
      "Email verification is hidden. The outbox may already contain this message.",
      null,
    );
    await log(
      sql,
      labId,
      actionId,
      actionType,
      "approval",
      "warn",
      "Verifier is blind. Parked for a human. No automatic resend.",
    );
    return viewFrom(
      row,
      "AWAITING_APPROVAL",
      "Cannot tell if the email went out.",
      "The response was dropped and verification is hidden. ActOnce will not send again until a person decides.",
      { ok: false },
    );
  }

  const row = await mark(
    sql,
    labId,
    actionId,
    "FAILED",
    "ABSENT",
    "Authoritative ledger says the effect did not happen.",
    null,
  );
  await log(sql, labId, actionId, actionType, "verify", "info", "Ledger confirms the effect is absent. A controlled retry is allowed.");
  return viewFrom(
    row,
    "FAILED",
    "The effect did not happen.",
    "Verification was authoritative and empty, so a later retry of this same action id is allowed.",
    { ok: false },
  );
}

async function executeOwned(
  sql: Sql,
  labId: string,
  actionId: string,
  prepared: Prepared,
): Promise<Outcome> {
  const lab = await readLab(sql, labId);
  await log(sql, labId, actionId, prepared.actionType, "execute", "info", "Claim held. Calling the provider once.");

  if (prepared.actionType === "PAYMENT") {
    const effect = await performPayment(sql, labId, actionId, prepared, lab);
    if (effect.kind === "fail") {
      const policy = effect.message.startsWith("Spend rail");
      const row = await mark(sql, labId, actionId, "FAILED", policy ? "POLICY" : "FAILED_BEFORE", effect.message, null);
      await log(sql, labId, actionId, prepared.actionType, "reject", "warn", effect.message);
      return viewFrom(row, policy ? "POLICY" : "FAILED", effect.message, "No money moved. The same action id can be retried after the cause is cleared.", {
        ok: false,
      });
    }
    if (effect.kind === "lost") {
      await log(sql, labId, actionId, prepared.actionType, "execute", "error", "Payment was committed, then the response was dropped.");
      return resolveLost(sql, labId, actionId, prepared.actionType, lab);
    }
    const row = await mark(sql, labId, actionId, "COMPLETED", "SEALED", null, effect.result);
    await log(sql, labId, actionId, prepared.actionType, "seal", "info", `Payment sealed ${String(effect.result.transaction_id)}.`);
    return viewFrom(row, "COMPLETED", "Payment executed once.", "The bank balance moved once. Repeating this action id returns this receipt.", {});
  }

  const effect = await performEmail(sql, labId, actionId, prepared, lab);
  if (effect.kind === "fail") {
    const row = await mark(sql, labId, actionId, "FAILED", "GMAIL_REJECTED", effect.message, null);
    await log(sql, labId, actionId, prepared.actionType, "reject", "error", effect.message);
    return viewFrom(row, "FAILED", "Email not sent.", effect.message, { ok: false });
  }
  if (effect.kind === "uncertain") {
    const row = await mark(sql, labId, actionId, "AWAITING_APPROVAL", "UNCERTAIN_TIMEOUT", effect.message, null);
    await log(sql, labId, actionId, prepared.actionType, "approval", "warn", effect.message);
    return viewFrom(
      row,
      "AWAITING_APPROVAL",
      "Gmail response timed out — outcome uncertain.",
      `${effect.message} ActOnce will not blindly resend.`,
      { ok: false },
    );
  }
  if (effect.kind === "lost") {
    await log(sql, labId, actionId, prepared.actionType, "execute", "error", "Email was accepted by Gmail, then the response was dropped.");
    return resolveLost(sql, labId, actionId, prepared.actionType, lab);
  }
  const row = await mark(sql, labId, actionId, "COMPLETED", "SEALED", null, effect.result);
  await log(sql, labId, actionId, prepared.actionType, "seal", "info", `Gmail delivered message ${String(effect.result.gmail_message_id ?? effect.result.email_id)}.`);
  return viewFrom(
    row,
    "COMPLETED",
    "Real email sent via Gmail.",
    `Gmail accepted message ${String(effect.result.gmail_message_id ?? "")}. Repeating this action id will not send another.`,
    {},
  );
}

async function replayCompleted(sql: Sql, labId: string, row: ActionRow, prepared: Prepared): Promise<Outcome> {
  await creditPrevented(sql, labId, prepared);
  await log(
    sql,
    labId,
    row.action_id,
    row.action_type,
    "replay",
    "info",
    "Duplicate blocked. Returning the stored receipt. Provider was not called.",
  );
  const fresh = (await readAction(sql, labId, row.action_id)) ?? row;
  return viewFrom(
    fresh,
    "DUPLICATE_BLOCKED",
    row.action_type === "PAYMENT" ? "Duplicate payment blocked." : "Duplicate email blocked.",
    "This action id is already completed. ActOnce replayed the original result instead of performing the effect again.",
    { duplicateBlocked: true },
  );
}

async function onExisting(
  sql: Sql,
  labId: string,
  row: ActionRow,
  prepared: Prepared,
  holdMs: number,
): Promise<Outcome> {
  if (row.action_type !== prepared.actionType || row.payload_hash !== prepared.hash) {
    await log(
      sql,
      labId,
      row.action_id,
      prepared.actionType,
      "reject",
      "error",
      "Same action id arrived with a different payload. Refused. Nothing was executed.",
    );
    return viewFrom(
      row,
      "PAYLOAD_TAMPER",
      "Payload does not match the sealed intent.",
      "Retries must reuse the same action id and the same canonical payload. Changing the amount, recipient, or intent ref on an existing id is rejected.",
      { ok: false },
    );
  }

  if (row.status === "COMPLETED") return replayCompleted(sql, labId, row, prepared);

  if (row.status === "CANCELLED") {
    await log(sql, labId, row.action_id, row.action_type, "reject", "info", "Cancelled actions do not run again.");
    return viewFrom(
      row,
      "CANCELLED",
      "This action was cancelled.",
      "Cancel is terminal. It does not fall back to a retry, which is what the earlier build did by storing cancel as FAILED.",
      { ok: false },
    );
  }

  if (row.status === "AWAITING_APPROVAL") {
    await log(sql, labId, row.action_id, row.action_type, "approval", "warn", "Still waiting on a human. Provider was not called.");
    return viewFrom(
      row,
      "AWAITING_APPROVAL",
      "Waiting on a person.",
      row.decision_code === "KEY_DRIFT"
        ? `This looks like the same intent as ${row.linked_action_id}, but the model minted a new action id. Nothing will send until you release it or bind it.`
        : "Verification is inconclusive. ActOnce will not guess.",
      { ok: false },
    );
  }

  if (row.status === "PENDING" && leaseFresh(row)) {
    await log(sql, labId, row.action_id, row.action_type, "claim", "warn", "Concurrent duplicate saw a live claim and stepped aside.");
    return viewFrom(
      row,
      "IN_PROGRESS",
      "Already in flight.",
      "Another request owns this action id. It was not executed twice.",
      {},
    );
  }

  if (row.status === "UNKNOWN" || (row.status === "PENDING" && !leaseFresh(row))) {
    const lab = await readLab(sql, labId);
    await log(sql, labId, row.action_id, row.action_type, "verify", "warn", "Stale or unknown claim. Verifying before any re-execution.");
    const verdict =
      row.action_type === "PAYMENT"
        ? await verifyPayment(sql, labId, row.action_id)
        : await verifyEmail(sql, labId, row.action_id, lab.hide_email_verification);
    if (verdict.kind === "found") {
      const sealed = await sealFound(sql, labId, row, verdict.result, "RECOVERED");
      await creditPrevented(sql, labId, prepared);
      await log(sql, labId, row.action_id, row.action_type, "seal", "info", "Recovered a finished effect from the provider ledger.");
      return viewFrom(
        sealed,
        "RECOVERED",
        "Recovered from the ledger.",
        "The claim had expired or the outcome was unknown, but the effect exists. No second execution.",
        { recovered: true, duplicateBlocked: true },
      );
    }
    if (verdict.kind === "blind") {
      const parked = await mark(
        sql,
        labId,
        row.action_id,
        "AWAITING_APPROVAL",
        "BLIND",
        "Stale claim and the verifier cannot see the outbox.",
        null,
      );
      await log(sql, labId, row.action_id, row.action_type, "approval", "warn", "Blind verifier. Human approval required.");
      return viewFrom(parked, "AWAITING_APPROVAL", "Stale claim, verifier blind.", "Refusing to run the effect again without a person.", {
        ok: false,
      });
    }
    const claimed = await reclaim(sql, labId, row.action_id, ["UNKNOWN", "PENDING", "FAILED"]);
    if (!claimed) {
      const current = await readAction(sql, labId, row.action_id);
      if (current?.status === "COMPLETED") return replayCompleted(sql, labId, current, prepared);
      return viewFrom(
        current ?? row,
        "IN_PROGRESS",
        "Another worker claimed the retry.",
        "Only one retry proceeds.",
        {},
      );
    }
    await log(sql, labId, row.action_id, row.action_type, "claim", "info", "Ledger says the effect is absent. Controlled retry claimed.");
    if (holdMs > 0) await delay(holdMs);
    return executeOwned(sql, labId, row.action_id, prepared);
  }

  if (row.status === "FAILED") {
    const claimed = await reclaim(sql, labId, row.action_id, ["FAILED"]);
    if (!claimed) {
      return viewFrom(row, "IN_PROGRESS", "Retry already claimed.", "Another request is retrying this failed action.", {});
    }
    await log(sql, labId, row.action_id, row.action_type, "claim", "info", "Retrying a definite pre-execution failure.");
    if (holdMs > 0) await delay(holdMs);
    return executeOwned(sql, labId, row.action_id, prepared);
  }

  return viewFrom(row, "IN_PROGRESS", "Action is busy.", "No second effect was started.", {});
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runPrepared(
  labId: string,
  actionId: string,
  prepared: Prepared,
  holdMs: number,
  skipDrift: boolean,
): Promise<MutationResult> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  const lab = await readLab(sql, labId);
  await log(sql, labId, actionId, prepared.actionType, "received", "info", "Action received.");
  await log(
    sql,
    labId,
    actionId,
    prepared.actionType,
    "fingerprint",
    "info",
    prepared.actionType === "PAYMENT"
      ? `Payload canonicalized (core item: '${prepared.coreItem}', order id: '${prepared.orderId || "none"}').`
      : "Payload canonicalized. Cosmetic edits collapse; amount, recipient, and intent ref do not.",
  );

  if (prepared.actionType === "PAYMENT" && prepared.orderId) {
    const existingOrder = await findDuplicateOrderId(sql, labId, prepared.orderId, actionId);
    if (existingOrder) {
      let prevSummary = existingOrder.action_id;
      try {
        const p = JSON.parse(existingOrder.payload_json) as Record<string, string>;
        prevSummary = `${p.currency ?? "INR"} ${p.amount ?? ""} for "${p.description ?? ""}" to ${p.recipient ?? ""}`;
      } catch {
        // ignore parse fallback
      }
      await creditPrevented(sql, labId, prepared);
      await log(
        sql,
        labId,
        actionId,
        prepared.actionType,
        "reject",
        "error",
        `Duplicate Order ID '${prepared.orderId}' rejected. Already used by ${existingOrder.action_id} (${prevSummary}).`,
      );
      return finish(
        sql,
        labId,
        outcome({
          code: "DUPLICATE_ORDER_ID",
          headline: "Same Order ID rejected.",
          detail: `Order ID '${prepared.orderId}' was already used by ${existingOrder.action_id} (${existingOrder.status} · ${prevSummary}). Each Order ID can only be paid once.`,
          duplicateBlocked: true,
          recovered: false,
          actionId,
          actionType: prepared.actionType,
          status: "FAILED",
          result: null,
          retryCount: 0,
          linkedActionId: existingOrder.action_id,
          decisionCode: "DUPLICATE_ORDER_ID",
          ok: false,
        }),
      );
    }
  }

  const inserted = await claimNew(sql, labId, actionId, prepared, "PENDING", "CLAIMED", null, null);
  if (!inserted) {
    const existing = await readAction(sql, labId, actionId);
    if (!existing) throw new Error("Conflict without a row.");
    const result = await onExisting(sql, labId, existing, prepared, holdMs);
    return finish(sql, labId, result);
  }

  if (!skipDrift && lab.drift_mode !== "off" && prepared.actionType === "EMAIL" && prepared.emailAnalysis) {
    const emailMatch = await findEmailDuplicate(sql, labId, actionId, prepared.emailAnalysis);
    if (emailMatch) {
      const { row: prevRow, prev, prevAnalysis, cmp } = emailMatch;
      const dtParts = [...prevAnalysis.dateTime.dates, ...prevAnalysis.dateTime.times];
      const dtText = dtParts.length > 0 ? ` (${dtParts.join(" ")})` : "";
      const detailMsg = `${cmp.reason} Previous email ${prevRow.action_id} (${prevRow.status}) from ${prevAnalysis.sender} to ${prevAnalysis.recipient}: "${prev.subject ?? ""}" [purpose: ${prevAnalysis.purpose}${dtText}] at ${stamp(prevRow.created_at)}.`;

      if (lab.drift_mode === "guard") {
        const parked = await mark(
          sql,
          labId,
          actionId,
          "AWAITING_APPROVAL",
          "EMAIL_DUPLICATE_CONFIRM",
          detailMsg,
          null,
        );
        await sql`
          update actions set linked_action_id = ${prevRow.action_id}, updated_at = now()
          where lab_id = ${labId} and action_id = ${actionId}
        `;
        await sql`update labs set drifts_caught = drifts_caught + 1 where id = ${labId}`;
        await log(
          sql,
          labId,
          actionId,
          "EMAIL",
          "approval",
          "warn",
          `Email confirmation required (${cmp.rule}): matches ${prevRow.action_id}. Held for Continue / Block.`,
        );
        const linked = (await readAction(sql, labId, actionId)) ?? parked;
        return finish(
          sql,
          labId,
          viewFrom(
            linked,
            "EMAIL_DUPLICATE_CONFIRM",
            "Confirmation required: potential duplicate email.",
            detailMsg,
            { ok: false },
          ),
        );
      }
    }
  }

  if (!skipDrift && lab.drift_mode !== "off") {
    const twin = await findDrift(
      sql,
      labId,
      prepared.fingerprint,
      actionId,
      lab.drift_window_sec,
      inserted.created_at,
    );
    if (twin) {
      let twinSummary = `Action ${twin.action_id} (${twin.status})`;
      let prevItem = "";
      let prevOrder = "";
      let prevAmount = "";
      try {
        const p = JSON.parse(twin.payload_json) as Record<string, string>;
        prevItem = p.description || "item";
        prevOrder = p.intent_ref ? `Order ID '${p.intent_ref}'` : "no Order ID";
        prevAmount = `${p.currency ?? "INR"} ${p.amount ?? ""}`;
        twinSummary = `Previous payment ${twin.action_id} (${twin.status}) already paid ${prevAmount} for "${prevItem}" (${prevOrder}) at ${stamp(twin.created_at)}.`;
      } catch {
        // fallback
      }
      if (lab.drift_mode === "guard") {
        const decisionCode = prepared.actionType === "PAYMENT" ? "ITEM_RATE_MATCH" : "KEY_DRIFT";
        const parked = await mark(
          sql,
          labId,
          actionId,
          "AWAITING_APPROVAL",
          decisionCode,
          twinSummary,
          null,
        );
        await sql`
          update actions set linked_action_id = ${twin.action_id}, updated_at = now()
          where lab_id = ${labId} and action_id = ${actionId}
        `;
        await sql`update labs set drifts_caught = drifts_caught + 1 where id = ${labId}`;
        await log(
          sql,
          labId,
          actionId,
          prepared.actionType,
          "drift",
          "warn",
          prepared.actionType === "PAYMENT"
            ? `Same core item ('${prepared.coreItem}') & rate as ${twin.action_id}. Held for user confirmation.`
            : `Key drift. New action id ${actionId} matches intent of ${twin.action_id}. Held for a human.`,
        );
        const linked = (await readAction(sql, labId, actionId)) ?? parked;
        return finish(
          sql,
          labId,
          viewFrom(
            linked,
            decisionCode,
            prepared.actionType === "PAYMENT"
              ? "Confirmation needed: same item & amount."
              : "New tool-call id, same intent.",
            prepared.actionType === "PAYMENT"
              ? `${twinSummary} Confirm in Human Gate below if you want to pay again.`
              : `Guard mode held this against ${twin.action_id}. Release it if this is a genuinely new action.`,
            { ok: false },
          ),
        );
      }
      await log(
        sql,
        labId,
        actionId,
        prepared.actionType,
        "drift",
        "warn",
        `Advise only: ${actionId} matches intent of ${twin.action_id}. Executing because guard mode is off.`,
      );
    }
  }

  await log(sql, labId, actionId, prepared.actionType, "claim", "info", "New action claimed.");
  if (holdMs > 0) await delay(holdMs);
  const result = await executeOwned(sql, labId, actionId, prepared);
  return finish(sql, labId, result);
}

async function processDueScheduledEmails(sql: Sql, labId: string): Promise<void> {
  const due = await sql<{
    id: string;
    action_id: string;
    recipient: string;
    subject: string;
    message: string;
    intent_ref: string;
  }>`
    update scheduled_emails
    set status = 'SENDING'
    where lab_id = ${labId}
      and status = 'SCHEDULED'
      and scheduled_for <= now()
    returning id, action_id, recipient, subject, message, intent_ref
  `;

  const conn = await getGmailConnection(sql, labId);
  const sender = conn?.email ?? "agent@actonce.local";

  for (const item of due) {
    // Recheck relevant sent-email history before execution to prevent duplicates
    const analysis = analyzeEmail({
      sender,
      recipient: item.recipient,
      subject: item.subject,
      message: item.message,
    });
    const dup = await findEmailDuplicate(sql, labId, item.action_id, analysis);
    if (dup) {
      await sql`
        update scheduled_emails set status = 'CANCELLED' where id = ${item.id}
      `;
      await log(
        sql,
        labId,
        item.action_id,
        "EMAIL",
        "reject",
        "warn",
        `Scheduled send cancelled at execution time: duplicate of ${dup.row.action_id} (${dup.cmp.reason}).`,
      );
      continue;
    }

    const res = await runPrepared(
      labId,
      item.action_id,
      prepareEmail({
        sender,
        recipient: item.recipient,
        subject: item.subject,
        message: item.message,
        intentRef: `${item.intent_ref}:${item.id}`,
      }),
      0,
      true,
    );
    const emailId = res.outcome.result?.gmail_message_id ?? res.outcome.result?.email_id ?? null;
    await sql`
      update scheduled_emails
      set sent_email_id = ${emailId},
          status = ${res.outcome.ok ? "SENT" : "FAILED"}
      where id = ${item.id}
    `;
  }
}

export async function getLedger(labId: string): Promise<LedgerState> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  await processDueScheduledEmails(sql, labId);
  return snapshot(sql, labId);
}

export async function executePayment(
  labId: string,
  actionId: string,
  input: PaymentInput,
  holdMs = 0,
): Promise<MutationResult> {
  return runPrepared(labId, actionId.trim(), preparePayment(input), Math.min(holdMs, 2000), false);
}

export async function executeEmail(
  labId: string,
  actionId: string,
  input: EmailInput,
  holdMs = 0,
  scheduledTimes: string[] = [],
): Promise<MutationResult> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  const conn = await getGmailConnection(sql, labId);
  const effectiveInput: EmailInput = conn
    ? { ...input, sender: conn.email }
    : input;

  const trimmedId = actionId.trim();
  const result = await runPrepared(labId, trimmedId, prepareEmail(effectiveInput), Math.min(holdMs, 2000), false);
  if (result.outcome.ok && !result.outcome.duplicateBlocked && scheduledTimes.length > 0) {
    for (let i = 0; i < scheduledTimes.length; i += 1) {
      const parsed = new Date(scheduledTimes[i]);
      if (Number.isNaN(parsed.getTime())) continue;
      const schedId = rid("sch");
      const schedActionId = `${trimmedId}-SCH-${i + 1}`;
      await sql`
        insert into scheduled_emails (
          id, lab_id, action_id, recipient, subject, message, intent_ref, scheduled_for, status
        )
        values (
          ${schedId}, ${labId}, ${schedActionId}, ${effectiveInput.recipient.trim()},
          ${effectiveInput.subject.trim()}, ${effectiveInput.message.trim()}, ${(effectiveInput.intentRef || trimmedId).trim()},
          ${parsed.toISOString()}, 'SCHEDULED'
        )
      `;
      await log(
        sql,
        labId,
        schedActionId,
        "EMAIL",
        "execute",
        "info",
        `Scheduled follow-up email for ${parsed.toISOString()} (${effectiveInput.recipient.trim()}).`,
      );
    }
    await processDueScheduledEmails(sql, labId);
    return finish(sql, labId, result.outcome);
  }
  return result;
}

export async function startGmailOAuth(labId: string, redirectUri: string): Promise<{ url: string }> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  return { url: buildGmailAuthUrl(labId, redirectUri) };
}

export async function finishGmailOAuth(
  labId: string,
  code: string,
  redirectUri: string,
): Promise<LedgerState> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  await exchangeGmailCode(sql, labId, code, redirectUri);
  return snapshot(sql, labId);
}

export async function removeGmailConnection(labId: string): Promise<LedgerState> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  await disconnectGmail(sql, labId);
  return snapshot(sql, labId);
}

export async function cancelScheduledEmail(labId: string, scheduleId: string): Promise<LedgerState> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  await sql`
    update scheduled_emails
    set status = 'CANCELLED'
    where lab_id = ${labId} and id = ${scheduleId} and status = 'SCHEDULED'
  `;
  return snapshot(sql, labId);
}

export async function editScheduledEmail(
  labId: string,
  scheduleId: string,
  patch: { scheduledFor?: string; subject?: string; message?: string },
): Promise<LedgerState> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  const rows = await sql<{
    id: string;
    action_id: string;
    recipient: string;
    subject: string;
    message: string;
    scheduled_for: Date | string;
    status: string;
  }>`
    select id, action_id, recipient, subject, message, scheduled_for, status
    from scheduled_emails
    where lab_id = ${labId} and id = ${scheduleId}
    limit 1
  `;
  const row = rows[0];
  if (!row || row.status !== "SCHEDULED") {
    throw new Error("Only pending SCHEDULED emails can be edited.");
  }

  const nextSubject = patch.subject?.trim() || row.subject;
  const nextMessage = patch.message?.trim() || row.message;
  const nextDate = patch.scheduledFor ? new Date(patch.scheduledFor) : new Date(row.scheduled_for);
  if (Number.isNaN(nextDate.getTime())) {
    throw new Error("Invalid scheduled date/time.");
  }

  await sql`
    update scheduled_emails
    set subject = ${nextSubject},
        message = ${nextMessage},
        scheduled_for = ${nextDate.toISOString()}
    where lab_id = ${labId} and id = ${scheduleId} and status = 'SCHEDULED'
  `;
  await log(
    sql,
    labId,
    row.action_id,
    "EMAIL",
    "execute",
    "info",
    `Scheduled email updated for ${nextDate.toISOString()} (${nextSubject}).`,
  );
  return snapshot(sql, labId);
}

export async function testTrueFoundryGateway() {
  return checkGatewayConnectivity();
}

export async function chargeUnprotected(labId: string, input: PaymentInput): Promise<MutationResult> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  const prepared = preparePayment(input);
  const actionId = `UNSEALED-${rid("x")}`;
  await log(sql, labId, actionId, "PAYMENT", "execute", "error", "Unprotected path. ActOnce was not consulted. The mock bank does not dedupe.");
  const lab = await readLab(sql, labId);
  const effect = await performPayment(sql, labId, actionId, prepared, { ...lab, fail_payment_before: false, drop_payment_response: false });
  if (effect.kind === "fail") {
    return finish(
      sql,
      labId,
      outcome({
        code: "FAILED",
        headline: effect.message,
        detail: "Even the unprotected path cannot overdraw. It can still charge the same intent many times.",
        duplicateBlocked: false,
        recovered: false,
        actionId,
        actionType: "PAYMENT",
        status: "FAILED",
        result: null,
        retryCount: 0,
        linkedActionId: null,
        decisionCode: "UNSEALED",
        ok: false,
      }),
    );
  }
  return finish(
    sql,
    labId,
    outcome({
      code: "UNSEALED",
      headline: "Charged with no seal.",
      detail: "This is what an agent retry does when each attempt mints a new id and nothing checks the ledger. Run it again to watch the balance drop twice.",
      duplicateBlocked: false,
      recovered: false,
      actionId,
      actionType: "PAYMENT",
      status: "COMPLETED",
      result: effect.result,
      retryCount: 0,
      linkedActionId: null,
      decisionCode: "UNSEALED",
      ok: true,
    }),
  );
}

async function guardedDecision(labId: string, actionId: string, mode: "release" | "bind" | "retry" | "complete" | "cancel"): Promise<MutationResult> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  const row = await readAction(sql, labId, actionId);
  if (!row) {
    return finish(
      sql,
      labId,
      outcome({
        code: "NOT_FOUND",
        headline: "No such action in this lab.",
        detail: "The id was never claimed here.",
        duplicateBlocked: false,
        recovered: false,
        actionId,
        actionType: "PAYMENT",
        status: "FAILED",
        result: null,
        retryCount: 0,
        linkedActionId: null,
        decisionCode: null,
        ok: false,
      }),
    );
  }

  const prepared = rebuild(row);
  const lab = await readLab(sql, labId);

  if (mode === "release") {
    if (row.status === "COMPLETED") {
      return finish(sql, labId, await replayCompleted(sql, labId, row, prepared));
    }
    if (row.status === "CANCELLED") {
      return finish(sql, labId, viewFrom(row, "CANCELLED", "Already blocked.", "This action was already cancelled and will not be sent.", { ok: true, duplicateBlocked: true }));
    }
    if (
      row.status !== "AWAITING_APPROVAL" ||
      (row.decision_code !== "KEY_DRIFT" &&
        row.decision_code !== "ITEM_RATE_MATCH" &&
        row.decision_code !== "EMAIL_DUPLICATE_CONFIRM")
    ) {
      return finish(sql, labId, viewFrom(row, "REJECTED", "Nothing to release.", "Release only applies to a drift, item-match, or email confirmation hold.", { ok: false }));
    }
    const claimed = await sql<ActionRow>`
      update actions
      set status = 'PENDING',
          decision_code = 'RELEASED',
          linked_action_id = null,
          lease_until = now() + make_interval(secs => ${LEASE_SEC}),
          updated_at = now()
      where lab_id = ${labId} and action_id = ${actionId} and status = 'AWAITING_APPROVAL'
      returning *
    `;
    if (!claimed[0]) {
      const current = await readAction(sql, labId, actionId);
      return finish(sql, labId, viewFrom(current ?? row, "IN_PROGRESS", "Already released.", "Another decision landed first.", {}));
    }
    await log(sql, labId, actionId, row.action_type, "approval", "info", "Human released this as a distinct intent.");
    const result = await executeOwned(sql, labId, actionId, prepared);
    return finish(sql, labId, result);
  }

  if (mode === "bind") {
    if (row.status === "COMPLETED") {
      return finish(sql, labId, await replayCompleted(sql, labId, row, prepared));
    }
    const verdict =
      row.action_type === "PAYMENT"
        ? await verifyPayment(sql, labId, actionId)
        : await verifyEmail(sql, labId, actionId, false);
    if (verdict.kind === "found") {
      const sealed = await sealFound(sql, labId, row, verdict.result, "RECOVERED");
      return finish(
        sql,
        labId,
        viewFrom(sealed, "RECOVERED", "Already on the ledger.", "Bound by sealing the existing effect instead of pretending it was cancelled.", {
          recovered: true,
        }),
      );
    }
    const cancelled = await mark(
      sql,
      labId,
      actionId,
      "CANCELLED",
      "BOUND",
      row.linked_action_id ? `Bound to ${row.linked_action_id}. Not executed.` : "Bound as a duplicate. Not executed.",
      null,
    );
    await creditPrevented(sql, labId, prepared);
    await log(sql, labId, actionId, row.action_type, "replay", "info", "Human bound this attempt to the original intent. No effect.");
    return finish(
      sql,
      labId,
      viewFrom(cancelled, "CANCELLED", "Bound to the original intent.", "No second payment or email. The prevented amount is on the meter.", { ok: true, duplicateBlocked: true }),
    );
  }

  if (mode === "complete") {
    const verdict =
      row.action_type === "PAYMENT"
        ? await verifyPayment(sql, labId, actionId)
        : await verifyEmail(sql, labId, actionId, false);
    const result =
      verdict.kind === "found"
        ? verdict.result
        : { manual: true, note: "Operator confirmed the effect outside the mock ledger." };
    const sealed = await mark(sql, labId, actionId, "COMPLETED", "OPERATOR", null, result);
    await log(sql, labId, actionId, row.action_type, "seal", "info", "Operator marked the action completed. Future retries replay this.");
    return finish(
      sql,
      labId,
      viewFrom(sealed, "COMPLETED", "Marked completed by a person.", "Retries of this action id now replay instead of executing.", {}),
    );
  }

  if (mode === "cancel") {
    const verdict =
      row.action_type === "PAYMENT"
        ? await verifyPayment(sql, labId, actionId)
        : await verifyEmail(sql, labId, actionId, false);
    if (verdict.kind === "found") {
      const sealed = await sealFound(sql, labId, row, verdict.result, "RECOVERED");
      await log(sql, labId, actionId, row.action_type, "seal", "info", "Cancel refused because the effect already exists. Sealed instead.");
      return finish(
        sql,
        labId,
        viewFrom(
          sealed,
          "RECOVERED",
          "Already happened, so it was sealed.",
          "Cancel stops retries. It cannot unsend. The ledger had the effect, so the action is completed.",
          { recovered: true },
        ),
      );
    }
    if (row.status === "COMPLETED") {
      return finish(sql, labId, viewFrom(row, "REJECTED", "Completed actions stay sealed.", "They cannot be cancelled.", { ok: false }));
    }
    const cancelled = await mark(sql, labId, actionId, "CANCELLED", "CANCELLED", "Cancelled by operator. Retries will not run.", null);
    await log(sql, labId, actionId, row.action_type, "reject", "info", "Cancelled. This will not be auto-retried.");
    return finish(
      sql,
      labId,
      viewFrom(cancelled, "CANCELLED", "Cancelled.", "The record stays for the audit. A later call with this id does not execute.", { ok: true }),
    );
  }

  // retry: only when a human asks, and only if verification is not blind
  if (row.status === "COMPLETED") return finish(sql, labId, await replayCompleted(sql, labId, row, prepared));
  const verdict =
    row.action_type === "PAYMENT"
      ? await verifyPayment(sql, labId, actionId)
      : await verifyEmail(sql, labId, actionId, lab.hide_email_verification);
  if (verdict.kind === "found") {
    const sealed = await sealFound(sql, labId, row, verdict.result, "RECOVERED");
    await creditPrevented(sql, labId, prepared);
    await log(sql, labId, actionId, row.action_type, "seal", "info", "Retry requested, but verification found the effect. Not run again.");
    return finish(
      sql,
      labId,
      viewFrom(sealed, "RECOVERED", "Retry blocked. The effect is already there.", "Approval is not a license to double-send.", {
        recovered: true,
        duplicateBlocked: true,
      }),
    );
  }
  if (verdict.kind === "blind") {
    await log(sql, labId, actionId, row.action_type, "approval", "warn", "Safe retry refused while the verifier is blind.");
    return finish(
      sql,
      labId,
      viewFrom(
        row,
        "AWAITING_APPROVAL",
        "Still blind. Not sent again.",
        "Turn verification back on, or mark the action completed if you already checked the outbox. ActOnce will not resend while it cannot see.",
        { ok: false },
      ),
    );
  }
  const claimed = await reclaim(sql, labId, actionId, ["AWAITING_APPROVAL", "FAILED", "UNKNOWN"]);
  if (!claimed) {
    const current = await readAction(sql, labId, actionId);
    return finish(sql, labId, viewFrom(current ?? row, "IN_PROGRESS", "Retry already underway.", "Only one retry runs.", {}));
  }
  await log(sql, labId, actionId, row.action_type, "claim", "info", "Human approved a retry after the ledger confirmed absence.");
  const result = await executeOwned(sql, labId, actionId, prepared);
  return finish(sql, labId, result);
}

function rebuild(row: ActionRow): Prepared {
  const payload = JSON.parse(row.payload_json) as Record<string, string>;
  if (row.action_type === "PAYMENT") {
    return preparePayment({
      amount: Number(payload.amount),
      currency: payload.currency,
      recipient: payload.recipient,
      description: payload.description,
      intentRef: payload.intent_ref,
    });
  }
  return prepareEmail({
    sender: payload.sender,
    recipient: payload.recipient,
    subject: payload.subject,
    message: payload.message,
    intentRef: payload.intent_ref,
  });
}

export async function releaseDrift(labId: string, actionId: string) {
  return guardedDecision(labId, actionId, "release");
}
export async function bindDrift(labId: string, actionId: string) {
  return guardedDecision(labId, actionId, "bind");
}
export async function approveRetry(labId: string, actionId: string) {
  return guardedDecision(labId, actionId, "retry");
}
export async function markCompleted(labId: string, actionId: string) {
  return guardedDecision(labId, actionId, "complete");
}
export async function cancelAction(labId: string, actionId: string) {
  return guardedDecision(labId, actionId, "cancel");
}

export async function updateChaos(
  labId: string,
  patch: Partial<{
    dropPaymentResponse: boolean;
    dropEmailResponse: boolean;
    failPaymentBefore: boolean;
    hideEmailVerification: boolean;
    driftMode: DriftMode;
    driftWindowSec: number;
  }>,
): Promise<LedgerState> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  const lab = await readLab(sql, labId);
  const dropPayment = patch.dropPaymentResponse ?? lab.drop_payment_response;
  const dropEmail = patch.dropEmailResponse ?? lab.drop_email_response;
  const failBefore = patch.failPaymentBefore ?? lab.fail_payment_before;
  const hide = patch.hideEmailVerification ?? lab.hide_email_verification;
  const mode = patch.driftMode ?? lab.drift_mode;
  const windowSec = patch.driftWindowSec ?? lab.drift_window_sec;
  await sql`
    update labs set
      drop_payment_response = ${dropPayment},
      drop_email_response = ${dropEmail},
      fail_payment_before = ${failBefore},
      hide_email_verification = ${hide},
      drift_mode = ${mode},
      drift_window_sec = ${windowSec}
    where id = ${labId}
  `;
  return snapshot(sql, labId);
}

export async function resetLab(labId: string): Promise<LedgerState> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  await sql`delete from scheduled_emails where lab_id = ${labId}`;
  await sql`delete from execution_logs where lab_id = ${labId}`;
  await sql`delete from inbound_events where lab_id = ${labId}`;
  await sql`delete from payments where lab_id = ${labId}`;
  await sql`delete from emails where lab_id = ${labId}`;
  await sql`delete from actions where lab_id = ${labId}`;
  await sql`
    update labs set
      balance_paise = 1000000,
      saved_paise = 0,
      emails_prevented = 0,
      drifts_caught = 0,
      drop_payment_response = false,
      drop_email_response = false,
      fail_payment_before = false,
      hide_email_verification = false
    where id = ${labId}
  `;
  return snapshot(sql, labId);
}

export async function deliverWebhook(labId: string, eventId: string): Promise<MutationResult> {
  const sql = await getSql();
  await ensureLab(sql, labId);
  const counts = await sql<{ n: number }>`
    select count(*)::int as n from inbound_events where lab_id = ${labId} and event_id = ${eventId}
  `;
  const delivery = Number(counts[0]?.n ?? 0) + 1;
  const actionId = `evt:${eventId}:receipt`;
  const prepared = prepareEmail({
    recipient: "billing@example.com",
    subject: `Receipt ${eventId}`,
    message: "Your payment receipt is attached.",
    intentRef: eventId,
  });
  await sql`
    insert into inbound_events (lab_id, event_id, delivery, action_id, outcome)
    values (${labId}, ${eventId}, ${delivery}, ${actionId}, 'accepted')
  `;
  await log(
    sql,
    labId,
    actionId,
    "EMAIL",
    "received",
    "info",
    delivery === 1
      ? `Webhook ${eventId} delivered. Derived one outbound action id.`
      : `Webhook ${eventId} redelivered (#${delivery}). Same outbound action id.`,
  );
  const inserted = await claimNew(sql, labId, actionId, prepared, "PENDING", "WEBHOOK", null, null);
  if (!inserted) {
    const existing = await readAction(sql, labId, actionId);
    if (!existing) throw new Error("Webhook conflict without a row.");
    const result = await onExisting(sql, labId, existing, prepared, 0);
    await sql`
      update inbound_events set outcome = ${result.code}
      where lab_id = ${labId} and event_id = ${eventId} and delivery = ${delivery}
    `;
    return finish(sql, labId, result);
  }
  const result = await executeOwned(sql, labId, actionId, prepared);
  await sql`
    update inbound_events set outcome = ${result.code}
    where lab_id = ${labId} and event_id = ${eventId} and delivery = ${delivery}
  `;
  return finish(sql, labId, result);
}
