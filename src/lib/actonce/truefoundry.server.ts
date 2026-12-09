/**
 * Centralized TrueFoundry AI Gateway client for ActOnce.
 *
 * Uses TrueFoundry's OpenAI-compatible AI Gateway endpoints:
 *   - POST {TFY_GATEWAY_BASE_URL}/chat/completions
 *   - GET  {TFY_GATEWAY_BASE_URL}/models
 *   - Header: Authorization: Bearer {TFY_API_TOKEN}
 *
 * Credentials are read strictly from server environment variables and are
 * never exposed to the browser.
 */

import { z } from "zod";

export type TrueFoundryConfig = {
  baseUrl: string;
  apiToken: string;
  model: string;
};

export type TrueFoundryStatusView = {
  configured: boolean;
  model: string | null;
  baseUrlConfigured: boolean;
};

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
};

export type GatewayToolDefinition = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;

export type GatewayResult<T> =
  | { ok: true; data: T; model: string; toolCallsExecuted: string[] }
  | { ok: false; error: string; unavailable: boolean };

export function getTrueFoundryConfig(): TrueFoundryConfig | null {
  const baseUrl = process.env.TFY_GATEWAY_BASE_URL?.trim().replace(/\/+$/, "");
  const apiToken = process.env.TFY_API_TOKEN?.trim();
  const model = process.env.TFY_MODEL?.trim() || "openai-main/gpt-4o-mini";
  if (!baseUrl || !apiToken) return null;
  return { baseUrl, apiToken, model };
}

export function getTrueFoundryStatus(): TrueFoundryStatusView {
  const cfg = getTrueFoundryConfig();
  return {
    configured: cfg !== null,
    model: cfg?.model ?? process.env.TFY_MODEL?.trim() ?? null,
    baseUrlConfigured: Boolean(process.env.TFY_GATEWAY_BASE_URL?.trim()),
  };
}

/** Verify TrueFoundry AI Gateway connectivity & token authorization via GET /models. */
export async function checkGatewayConnectivity(
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; modelCount?: number; model?: string; error?: string }> {
  const cfg = getTrueFoundryConfig();
  if (!cfg) {
    return {
      ok: false,
      error: "TrueFoundry AI Gateway is not configured (set TFY_GATEWAY_BASE_URL and TFY_API_TOKEN).",
    };
  }
  try {
    const res = await fetchImpl(`${cfg.baseUrl}/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${cfg.apiToken}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const text = await res.text();
      return { ok: false, error: `Gateway returned HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    const json = (await res.json()) as { data?: unknown[] };
    return {
      ok: true,
      modelCount: Array.isArray(json.data) ? json.data.length : undefined,
      model: cfg.model,
    };
  } catch (err) {
    return {
      ok: false,
      error: `Gateway connectivity failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Execute a structured JSON agent call through TrueFoundry AI Gateway,
 * optionally executing approved backend tools in a bounded loop.
 */
export async function runGatewayAgent<T>(params: {
  messages: ChatMessage[];
  schema: z.ZodType<T>;
  tools?: GatewayToolDefinition[];
  toolHandlers?: Record<string, ToolHandler>;
  maxToolRounds?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<GatewayResult<T>> {
  const cfg = getTrueFoundryConfig();
  if (!cfg) {
    return {
      ok: false,
      unavailable: true,
      error: "TrueFoundry AI Gateway is not configured (TFY_GATEWAY_BASE_URL / TFY_API_TOKEN missing).",
    };
  }

  const fetchImpl = params.fetchImpl ?? fetch;
  const maxRounds = params.maxToolRounds ?? 3;
  const timeoutMs = params.timeoutMs ?? 15_000;
  const history: ChatMessage[] = [...params.messages];
  const toolCallsExecuted: string[] = [];

  for (let round = 0; round <= maxRounds; round += 1) {
    let res: Response;
    try {
      const body: Record<string, unknown> = {
        model: cfg.model,
        messages: history,
        temperature: 0.1,
        response_format: { type: "json_object" },
      };
      if (params.tools && params.tools.length > 0 && round < maxRounds) {
        body.tools = params.tools;
        body.tool_choice = "auto";
      }

      res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return {
        ok: false,
        unavailable: true,
        error: `TrueFoundry AI Gateway request failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (res.status === 429) {
      return {
        ok: false,
        unavailable: true,
        error: "TrueFoundry AI Gateway rate limit exceeded (429). Please retry shortly.",
      };
    }

    if (!res.ok) {
      const errText = await res.text();
      return {
        ok: false,
        unavailable: res.status >= 500,
        error: `TrueFoundry AI Gateway error (${res.status}): ${errText.slice(0, 240)}`,
      };
    }

    let payload: {
      choices?: Array<{
        message?: {
          role?: string;
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            type: "function";
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };

    try {
      payload = (await res.json()) as typeof payload;
    } catch {
      return {
        ok: false,
        unavailable: false,
        error: "TrueFoundry AI Gateway returned invalid JSON.",
      };
    }

    const msg = payload.choices?.[0]?.message;
    if (!msg) {
      return {
        ok: false,
        unavailable: false,
        error: "TrueFoundry AI Gateway returned an empty choice.",
      };
    }

    // Handle tool calls if requested by the model and handlers are provided
    if (msg.tool_calls && msg.tool_calls.length > 0 && params.toolHandlers) {
      history.push({
        role: "assistant",
        content: msg.content ?? null,
        tool_calls: msg.tool_calls,
      });

      for (const call of msg.tool_calls) {
        const handler = params.toolHandlers[call.function.name];
        let toolOutput: unknown;
        if (!handler) {
          toolOutput = { error: `Tool '${call.function.name}' is not authorized.` };
        } else {
          try {
            const parsedArgs = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
            toolOutput = await handler(parsedArgs);
            toolCallsExecuted.push(call.function.name);
          } catch (err) {
            toolOutput = { error: err instanceof Error ? err.message : String(err) };
          }
        }

        history.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.function.name,
          content: JSON.stringify(toolOutput),
        });
      }
      continue;
    }

    // Final JSON response validation
    const rawContent = msg.content?.trim();
    if (!rawContent) {
      return {
        ok: false,
        unavailable: false,
        error: "TrueFoundry model returned empty content.",
      };
    }

    try {
      const cleaned = rawContent
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/```$/i, "")
        .trim();
      const parsedJson = JSON.parse(cleaned);
      const validated = params.schema.safeParse(parsedJson);
      if (!validated.success) {
        return {
          ok: false,
          unavailable: false,
          error: `AI output failed schema validation: ${validated.error.issues[0]?.message ?? "invalid structure"}`,
        };
      }
      return {
        ok: true,
        data: validated.data,
        model: cfg.model,
        toolCallsExecuted,
      };
    } catch {
      return {
        ok: false,
        unavailable: false,
        error: "TrueFoundry model returned non-JSON output.",
      };
    }
  }

  return {
    ok: false,
    unavailable: false,
    error: "TrueFoundry agent exceeded maximum tool-call rounds.",
  };
}
