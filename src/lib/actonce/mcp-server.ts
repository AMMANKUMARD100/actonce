/**
 * ActOnce Model Context Protocol (MCP) Server.
 *
 * Exposes controlled ActOnce backend tools via MCP JSON-RPC 2.0 so TrueFoundry
 * MCP Gateway or any MCP-compatible client can inspect history, run risk/duplicate
 * assessments, and manage scheduled emails without bypassing user confirmation
 * or Gmail OAuth authorization.
 */

import { createInterface } from "node:readline";
import { z } from "zod";
import {
  runEmailDuplicateAgent,
  runPaymentProtectionAgent,
} from "./agents.server.ts";
import { classifyProduct } from "./product-nlp.ts";

export type McpJsonRpcRequest = {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

export type McpJsonRpcResponse = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
};

const MCP_TOOLS = [
  {
    name: "get_payment_history",
    description: "Read recent payment ledger records for a lab.",
    inputSchema: {
      type: "object",
      properties: { labId: { type: "string" } },
      required: ["labId"],
    },
  },
  {
    name: "assess_payment_risk",
    description: "Run the Payment Protection Agent to classify product category and check duplicates (never auto-debits).",
    inputSchema: {
      type: "object",
      properties: {
        labId: { type: "string" },
        actionId: { type: "string" },
        amount: { type: "number" },
        currency: { type: "string" },
        recipient: { type: "string" },
        description: { type: "string" },
      },
      required: ["labId", "actionId", "amount", "currency", "recipient", "description"],
    },
  },
  {
    name: "get_sent_emails",
    description: "Read sent email history for a lab.",
    inputSchema: {
      type: "object",
      properties: { labId: { type: "string" } },
      required: ["labId"],
    },
  },
  {
    name: "assess_email_duplicate",
    description: "Run the Email Duplicate Detection Agent to compare semantic purpose, dates, and entities (never auto-sends).",
    inputSchema: {
      type: "object",
      properties: {
        labId: { type: "string" },
        actionId: { type: "string" },
        sender: { type: "string" },
        recipient: { type: "string" },
        subject: { type: "string" },
        message: { type: "string" },
      },
      required: ["labId", "actionId", "recipient", "subject", "message"],
    },
  },
  {
    name: "get_scheduled_emails",
    description: "List scheduled emails for a lab.",
    inputSchema: {
      type: "object",
      properties: { labId: { type: "string" } },
      required: ["labId"],
    },
  },
  {
    name: "edit_scheduled_email",
    description: "Edit a SCHEDULED email's date/time, subject, or message (rechecks duplicates).",
    inputSchema: {
      type: "object",
      properties: {
        labId: { type: "string" },
        scheduleId: { type: "string" },
        scheduledFor: { type: "string" },
        subject: { type: "string" },
        message: { type: "string" },
      },
      required: ["labId", "scheduleId"],
    },
  },
  {
    name: "cancel_scheduled_email",
    description: "Cancel a pending SCHEDULED email.",
    inputSchema: {
      type: "object",
      properties: {
        labId: { type: "string" },
        scheduleId: { type: "string" },
      },
      required: ["labId", "scheduleId"],
    },
  },
];

const LabIdSchema = z.object({ labId: z.string().uuid() });

function authorizeMcp(authToken?: string): boolean {
  const required = process.env.ACTONCE_MCP_TOKEN?.trim();
  if (!required) return true;
  return authToken === required;
}

export async function handleMcpRequest(
  req: McpJsonRpcRequest,
  context: { authToken?: string } = {},
): Promise<McpJsonRpcResponse> {
  const id = req.id ?? null;

  if (!authorizeMcp(context.authToken)) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32001, message: "Unauthorized MCP request." },
    };
  }

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "actonce-mcp", version: "1.0.0" },
      },
    };
  }

  if (req.method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }

  if (req.method === "tools/call") {
    const toolName = String(req.params?.name ?? "");
    const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
    console.error(`[actonce-mcp] tool_call=${toolName}`);

    try {
      const { cancelScheduledEmail, editScheduledEmail, getLedger } = await import(
        "./engine.server.ts"
      );
      if (toolName === "get_payment_history") {
        const { labId } = LabIdSchema.parse(args);
        const ledger = await getLedger(labId);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(ledger.payments) }] },
        };
      }

      if (toolName === "assess_payment_risk") {
        const parsed = z
          .object({
            labId: z.string().uuid(),
            actionId: z.string().min(1),
            amount: z.number().positive(),
            currency: z.string().min(1),
            recipient: z.string().min(1),
            description: z.string(),
          })
          .parse(args);
        const ledger = await getLedger(parsed.labId);
        const assessment = await runPaymentProtectionAgent({
          newPayment: {
            action_id: parsed.actionId,
            amount: parsed.amount,
            currency: parsed.currency,
            recipient: parsed.recipient,
            description: parsed.description,
          },
          history: ledger.payments.map((p) => {
            const act = ledger.actions.find((a) => a.actionId === p.actionId);
            return {
              action_id: p.actionId,
              amount: p.amountPaise / 100,
              currency: p.currency,
              recipient: p.recipient,
              description: p.description,
              status: act?.status ?? "COMPLETED",
              created_at: p.createdAt,
            };
          }),
        });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ...assessment,
                  nlp_category: classifyProduct(parsed.description),
                }),
              },
            ],
          },
        };
      }

      if (toolName === "get_sent_emails") {
        const { labId } = LabIdSchema.parse(args);
        const ledger = await getLedger(labId);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(ledger.emails) }] },
        };
      }

      if (toolName === "assess_email_duplicate") {
        const parsed = z
          .object({
            labId: z.string().uuid(),
            actionId: z.string().min(1),
            sender: z.string().optional(),
            recipient: z.string().email(),
            subject: z.string().min(1),
            message: z.string().min(1),
          })
          .parse(args);
        const ledger = await getLedger(parsed.labId);
        const assessment = await runEmailDuplicateAgent({
          newEmail: {
            action_id: parsed.actionId,
            sender: parsed.sender || ledger.gmail.email || "agent@actonce.local",
            recipient: parsed.recipient,
            subject: parsed.subject,
            message: parsed.message,
          },
          history: ledger.emails.map((e) => ({
            action_id: e.actionId,
            sender: e.sender || "agent@actonce.local",
            recipient: e.recipient,
            subject: e.subject,
            message: e.message,
            status: "COMPLETED",
            purpose: e.purpose,
            gmail_message_id: e.gmailMessageId,
            created_at: e.createdAt,
          })),
        });
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(assessment) }] },
        };
      }

      if (toolName === "get_scheduled_emails") {
        const { labId } = LabIdSchema.parse(args);
        const ledger = await getLedger(labId);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(ledger.scheduledEmails) }] },
        };
      }

      if (toolName === "edit_scheduled_email") {
        const parsed = z
          .object({
            labId: z.string().uuid(),
            scheduleId: z.string().min(1),
            scheduledFor: z.string().optional(),
            subject: z.string().optional(),
            message: z.string().optional(),
          })
          .parse(args);
        const state = await editScheduledEmail(parsed.labId, parsed.scheduleId, {
          scheduledFor: parsed.scheduledFor,
          subject: parsed.subject,
          message: parsed.message,
        });
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(state.scheduledEmails) }] },
        };
      }

      if (toolName === "cancel_scheduled_email") {
        const parsed = z
          .object({ labId: z.string().uuid(), scheduleId: z.string().min(1) })
          .parse(args);
        const state = await cancelScheduledEmail(parsed.labId, parsed.scheduleId);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(state.scheduledEmails) }] },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown or unauthorized tool: ${toolName}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

// Stdio transport when invoked directly as an MCP server process
const isMain = process.argv[1]?.endsWith("mcp-server.ts");
if (isMain) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    try {
      const req = JSON.parse(line) as McpJsonRpcRequest;
      const res = await handleMcpRequest(req);
      process.stdout.write(JSON.stringify(res) + "\n");
    } catch {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n",
      );
    }
  });
}
