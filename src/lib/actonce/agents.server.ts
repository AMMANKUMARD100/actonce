/**
 * Three specialized Agentic AI modules for ActOnce, routed through TrueFoundry AI Gateway:
 *   1. Payment Protection Agent
 *   2. Email Duplicate Detection Agent
 *   3. Intelligent Email Scheduler Agent
 *
 * AI handles contextual reasoning and tool orchestration; deterministic backend
 * code handles record comparison, authorization, scheduling, and transaction safety.
 */

import { z } from "zod";
import { classifyProduct } from "./product-nlp.ts";
import { analyzeEmail, compareEmails } from "./email-nlp.ts";
import {
  getTrueFoundryStatus,
  runGatewayAgent,
  type GatewayToolDefinition,
  type ToolHandler,
} from "./truefoundry.server.ts";

export type HistoricalPaymentRecord = {
  action_id: string;
  amount: number;
  currency: string;
  recipient: string;
  description: string;
  status: string;
  order_id?: string;
  created_at: string;
};

export type HistoricalEmailRecord = {
  action_id: string;
  sender: string;
  recipient: string;
  subject: string;
  message: string;
  status: string;
  purpose?: string | null;
  gmail_message_id?: string | null;
  created_at: string;
};

export type ScheduledEmailRecord = {
  id: string;
  action_id: string;
  recipient: string;
  subject: string;
  scheduled_for: string;
  status: string;
};

// ---------------------------------------------------------------------------
// 1. Payment Protection Agent
// ---------------------------------------------------------------------------

export const PaymentRiskSchema = z.object({
  duplicate_detected: z.boolean(),
  risk_level: z.enum(["low", "medium", "high"]),
  matched_category: z.string(),
  matched_amount: z.number().nullable(),
  matched_action_id: z.string().nullable(),
  reason: z.string(),
  requires_confirmation: z.boolean(),
});

export type PaymentAgentAssessment = z.infer<typeof PaymentRiskSchema> & {
  ai_powered: boolean;
  ai_error?: string;
  tools_used: string[];
};

const PAYMENT_TOOLS: GatewayToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "get_payment_history",
      description: "Retrieve recent historical payment records for comparison.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "classify_product_category",
      description: "Extract the normalized core product category (ignoring brand/model names).",
      parameters: {
        type: "object",
        properties: { description: { type: "string" } },
        required: ["description"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "compare_previous_payments",
      description: "Deterministically compare new amount and core product category against history.",
      parameters: {
        type: "object",
        properties: {
          amount: { type: "number" },
          currency: { type: "string" },
          description: { type: "string" },
        },
        required: ["amount", "currency", "description"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "check_transaction_status",
      description: "Check whether a historical action_id is PENDING, COMPLETED, FAILED, or UNKNOWN.",
      parameters: {
        type: "object",
        properties: { action_id: { type: "string" } },
        required: ["action_id"],
      },
    },
  },
];

export async function runPaymentProtectionAgent(params: {
  newPayment: {
    action_id: string;
    amount: number;
    currency: string;
    recipient: string;
    description: string;
    order_id?: string;
  };
  history: HistoricalPaymentRecord[];
  fetchImpl?: typeof fetch;
}): Promise<PaymentAgentAssessment> {
  const newClass = classifyProduct(params.newPayment.description);
  const coreCategory = newClass.coreProduct || "uncertain";

  // Deterministic baseline comparison (also exposed as a tool to the agent)
  const deterministicCompare = () => {
    const matches = params.history.filter((h) => {
      if (h.action_id === params.newPayment.action_id) return false;
      if (h.status === "FAILED" || h.status === "CANCELLED") return false;
      const sameAmount = Math.abs(h.amount - params.newPayment.amount) < 0.01;
      const prevCat = classifyProduct(h.description).coreProduct || "uncertain";
      return sameAmount && (prevCat === coreCategory || newClass.method === "uncertain");
    });
    return {
      coreCategory,
      matches: matches.slice(0, 5),
    };
  };

  const toolHandlers: Record<string, ToolHandler> = {
    get_payment_history: async () => params.history.slice(0, 20),
    classify_product_category: async (args) => classifyProduct(String(args.description ?? "")),
    compare_previous_payments: async () => deterministicCompare(),
    check_transaction_status: async (args) => {
      const id = String(args.action_id ?? "");
      const found = params.history.find((h) => h.action_id === id);
      return found ? { action_id: found.action_id, status: found.status } : { error: "Not found" };
    },
  };

  if (getTrueFoundryStatus().configured) {
    const gw = await runGatewayAgent({
      schema: PaymentRiskSchema,
      tools: PAYMENT_TOOLS,
      toolHandlers,
      fetchImpl: params.fetchImpl,
      messages: [
        {
          role: "system",
          content:
            "You are the ActOnce Payment Protection Agent. Use the provided tools to inspect payment history, classify the core product category (ignoring brand/model names like Dell vs Lenovo), and assess duplicate/pending/uncertain payment risk. Never claim real bank settlement verification. Return ONLY JSON matching the schema.",
        },
        {
          role: "user",
          content: JSON.stringify({
            new_payment: params.newPayment,
            extracted_category: coreCategory,
          }),
        },
      ],
    });

    if (gw.ok) {
      return {
        ...gw.data,
        ai_powered: true,
        tools_used: gw.toolCallsExecuted,
      };
    }

    // Safe fallback when TrueFoundry is unavailable or returned invalid output
    const det = deterministicCompare();
    const top = det.matches[0] ?? null;
    return {
      duplicate_detected: Boolean(top),
      risk_level: top ? "high" : newClass.method === "uncertain" ? "medium" : "low",
      matched_category: coreCategory,
      matched_amount: top ? top.amount : null,
      matched_action_id: top ? top.action_id : null,
      reason: top
        ? `TrueFoundry unavailable (${gw.error}); deterministic guard found matching ${coreCategory} payment (${top.action_id}).`
        : `TrueFoundry unavailable (${gw.error}); deterministic check found no duplicate.`,
      requires_confirmation: Boolean(top),
      ai_powered: false,
      ai_error: gw.error,
      tools_used: [],
    };
  }

  const det = deterministicCompare();
  const top = det.matches[0] ?? null;
  return {
    duplicate_detected: Boolean(top),
    risk_level: top ? "high" : "low",
    matched_category: coreCategory,
    matched_amount: top ? top.amount : null,
    matched_action_id: top ? top.action_id : null,
    reason: top
      ? `A previous payment (${top.action_id}, status: ${top.status}) with the same amount (${top.amount} ${top.currency}) and product category ('${coreCategory}') was found.`
      : `No duplicate payment detected for category '${coreCategory}'.`,
    requires_confirmation: Boolean(top),
    ai_powered: false,
    tools_used: [],
  };
}

// ---------------------------------------------------------------------------
// 2. Email Duplicate Detection Agent
// ---------------------------------------------------------------------------

export const EmailDuplicateSchema = z.object({
  duplicate_detected: z.boolean(),
  confidence: z.number().min(0).max(1),
  matched_email_id: z.string().nullable(),
  reason: z.string(),
  user_confirmation_required: z.boolean(),
});

export type EmailAgentAssessment = z.infer<typeof EmailDuplicateSchema> & {
  ai_powered: boolean;
  ai_error?: string;
  tools_used: string[];
};

const EMAIL_TOOLS: GatewayToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "get_sent_emails",
      description: "Retrieve sent/pending email history for the same sender and recipient.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "analyse_email_context",
      description: "Extract purpose, dates, times, and contextual entities from an email.",
      parameters: {
        type: "object",
        properties: {
          sender: { type: "string" },
          recipient: { type: "string" },
          subject: { type: "string" },
          message: { type: "string" },
        },
        required: ["recipient", "subject", "message"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "compare_email_similarity",
      description: "Compare the new email against a historical email using semantic & date/entity rules.",
      parameters: {
        type: "object",
        properties: { previous_action_id: { type: "string" } },
        required: ["previous_action_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "extract_email_entities",
      description: "Extract dates, times, invoice numbers, and transaction references.",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "flag_possible_duplicate",
      description: "Record a duplicate flag reason for user confirmation.",
      parameters: {
        type: "object",
        properties: {
          matched_email_id: { type: "string" },
          reason: { type: "string" },
        },
        required: ["matched_email_id", "reason"],
      },
    },
  },
];

export async function runEmailDuplicateAgent(params: {
  newEmail: {
    action_id: string;
    sender: string;
    recipient: string;
    subject: string;
    message: string;
  };
  history: HistoricalEmailRecord[];
  fetchImpl?: typeof fetch;
}): Promise<EmailAgentAssessment> {
  const nextAnalysis = analyzeEmail(params.newEmail);
  const relevant = params.history.filter(
    (h) =>
      h.action_id !== params.newEmail.action_id &&
      h.status !== "FAILED" &&
      h.status !== "CANCELLED" &&
      h.sender.toLowerCase() === nextAnalysis.sender &&
      h.recipient.toLowerCase() === nextAnalysis.recipient,
  );

  const deterministicMatch = () => {
    for (const prev of relevant) {
      const prevAnalysis = analyzeEmail(prev);
      const cmp = compareEmails(nextAnalysis, prevAnalysis);
      if (cmp.decision === "CONFIRM_REQUIRED") {
        return { prev, cmp };
      }
    }
    return null;
  };

  const toolHandlers: Record<string, ToolHandler> = {
    get_sent_emails: async () => relevant.slice(0, 15),
    analyse_email_context: async (args) =>
      analyzeEmail({
        sender: String(args.sender ?? params.newEmail.sender),
        recipient: String(args.recipient ?? params.newEmail.recipient),
        subject: String(args.subject ?? ""),
        message: String(args.message ?? ""),
      }),
    compare_email_similarity: async (args) => {
      const prev = relevant.find((h) => h.action_id === String(args.previous_action_id ?? ""));
      if (!prev) return { error: "Previous email not found for this sender/recipient." };
      return compareEmails(nextAnalysis, analyzeEmail(prev));
    },
    extract_email_entities: async (args) => {
      const a = analyzeEmail({
        recipient: params.newEmail.recipient,
        subject: "",
        message: String(args.text ?? ""),
      });
      return { dateTime: a.dateTime, entities: a.entities };
    },
    flag_possible_duplicate: async (args) => ({
      flagged: true,
      matched_email_id: args.matched_email_id,
      reason: args.reason,
    }),
  };

  if (getTrueFoundryStatus().configured && relevant.length > 0) {
    const gw = await runGatewayAgent({
      schema: EmailDuplicateSchema,
      tools: EMAIL_TOOLS,
      toolHandlers,
      fetchImpl: params.fetchImpl,
      messages: [
        {
          role: "system",
          content:
            "You are the ActOnce Email Duplicate Detection Agent. Compare the new email against sent emails for the same sender and recipient. Distinguish genuine duplicates (same purpose + same date/time or repeated request) from updated schedules, different invoice/transaction IDs, or different purposes. Never approve irreversible sends based on confidence alone. Return ONLY JSON.",
        },
        {
          role: "user",
          content: JSON.stringify({
            new_email: params.newEmail,
            extracted_analysis: {
              purpose: nextAnalysis.purpose,
              dateTime: nextAnalysis.dateTime,
              entities: nextAnalysis.entities,
            },
            relevant_count: relevant.length,
          }),
        },
      ],
    });

    if (gw.ok) {
      return {
        ...gw.data,
        ai_powered: true,
        tools_used: gw.toolCallsExecuted,
      };
    }

    const det = deterministicMatch();
    return {
      duplicate_detected: Boolean(det),
      confidence: det ? det.cmp.confidence : 0.2,
      matched_email_id: det ? det.prev.action_id : null,
      reason: det
        ? `TrueFoundry unavailable (${gw.error}); deterministic NLP detected duplicate (${det.cmp.reason}).`
        : `TrueFoundry unavailable (${gw.error}); deterministic NLP found no duplicate.`,
      user_confirmation_required: Boolean(det),
      ai_powered: false,
      ai_error: gw.error,
      tools_used: [],
    };
  }

  const det = deterministicMatch();
  return {
    duplicate_detected: Boolean(det),
    confidence: det ? det.cmp.confidence : 0.15,
    matched_email_id: det ? det.prev.action_id : null,
    reason: det ? det.cmp.reason : "No duplicate email detected for this sender and recipient.",
    user_confirmation_required: Boolean(det),
    ai_powered: false,
    tools_used: [],
  };
}

// ---------------------------------------------------------------------------
// 3. Intelligent Email Scheduler Agent
// ---------------------------------------------------------------------------

export const SchedulerAgentSchema = z.object({
  action: z.enum(["schedule", "edit", "cancel", "hold_for_confirmation"]),
  duplicate_found: z.boolean(),
  matched_email_id: z.string().nullable(),
  reason: z.string(),
  safe_to_schedule: z.boolean(),
});

export type SchedulerAgentDecision = z.infer<typeof SchedulerAgentSchema> & {
  ai_powered: boolean;
  ai_error?: string;
};

export async function runEmailSchedulerAgent(params: {
  intent: {
    action: "schedule" | "edit" | "cancel";
    sender: string;
    recipient: string;
    subject: string;
    message: string;
    scheduled_for?: string;
  };
  sentHistory: HistoricalEmailRecord[];
  scheduledEmails: ScheduledEmailRecord[];
  fetchImpl?: typeof fetch;
}): Promise<SchedulerAgentDecision> {
  // Deterministic duplicate check before scheduling/editing
  const emailCheck = await runEmailDuplicateAgent({
    newEmail: {
      action_id: "SCHED-CHECK",
      sender: params.intent.sender,
      recipient: params.intent.recipient,
      subject: params.intent.subject,
      message: params.intent.message,
    },
    history: params.sentHistory,
    fetchImpl: params.fetchImpl,
  });

  if (params.intent.action === "cancel") {
    return {
      action: "cancel",
      duplicate_found: false,
      matched_email_id: null,
      reason: "Cancellation requested by user.",
      safe_to_schedule: false,
      ai_powered: false,
    };
  }

  if (emailCheck.duplicate_detected || emailCheck.user_confirmation_required) {
    return {
      action: "hold_for_confirmation",
      duplicate_found: true,
      matched_email_id: emailCheck.matched_email_id,
      reason: emailCheck.reason,
      safe_to_schedule: false,
      ai_powered: emailCheck.ai_powered,
      ai_error: emailCheck.ai_error,
    };
  }

  return {
    action: params.intent.action,
    duplicate_found: false,
    matched_email_id: null,
    reason: "No duplicate conflict detected; safe to schedule.",
    safe_to_schedule: true,
    ai_powered: emailCheck.ai_powered,
    ai_error: emailCheck.ai_error,
  };
}
