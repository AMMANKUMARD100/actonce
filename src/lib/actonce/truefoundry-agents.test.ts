import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  checkGatewayConnectivity,
  runGatewayAgent,
} from "./truefoundry.server.ts";
import {
  runEmailDuplicateAgent,
  runEmailSchedulerAgent,
  runPaymentProtectionAgent,
} from "./agents.server.ts";
import { handleMcpRequest } from "./mcp-server.ts";

test("TrueFoundry gateway connectivity & error handling", async () => {
  delete process.env.TFY_GATEWAY_BASE_URL;
  delete process.env.TFY_API_TOKEN;
  const unconfigured = await checkGatewayConnectivity();
  assert.equal(unconfigured.ok, false);

  process.env.TFY_GATEWAY_BASE_URL = "https://gateway.truefoundry.ai";
  process.env.TFY_API_TOKEN = "tfy-test-token";
  process.env.TFY_MODEL = "openai-main/gpt-4o-mini";

  const mockFetch = async () =>
    new Response(JSON.stringify({ data: [{ id: "openai-main/gpt-4o-mini" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  const ok = await checkGatewayConnectivity(mockFetch as typeof fetch);
  assert.equal(ok.ok, true);
  assert.equal(ok.modelCount, 1);

  delete process.env.TFY_GATEWAY_BASE_URL;
  delete process.env.TFY_API_TOKEN;
});

test("TrueFoundry runGatewayAgent executes tool calls and rejects invalid JSON", async () => {
  process.env.TFY_GATEWAY_BASE_URL = "https://gateway.truefoundry.ai";
  process.env.TFY_API_TOKEN = "tfy-test-token";
  process.env.TFY_MODEL = "openai-main/gpt-4o-mini";

  let step = 0;
  const toolFetch = async () => {
    step += 1;
    if (step === 1) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "ping_tool", arguments: '{"x":1}' },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: '{"ok":true,"note":"done"}' } }],
      }),
      { status: 200 },
    );
  };

  const res = await runGatewayAgent({
    messages: [{ role: "user", content: "test" }],
    schema: z.object({ ok: z.boolean(), note: z.string() }),
    tools: [
      {
        type: "function",
        function: { name: "ping_tool", description: "ping", parameters: { type: "object" } },
      },
    ],
    toolHandlers: { ping_tool: async (a) => ({ pong: a.x }) },
    fetchImpl: toolFetch as typeof fetch,
  });

  assert.equal(res.ok, true);
  if (res.ok) {
    assert.deepEqual(res.toolCallsExecuted, ["ping_tool"]);
    assert.equal(res.data.note, "done");
  }

  // Invalid model output must fail schema validation safely
  const badFetch = async () =>
    new Response(
      JSON.stringify({ choices: [{ message: { content: "not-json" } }] }),
      { status: 200 },
    );
  const bad = await runGatewayAgent({
    messages: [{ role: "user", content: "test" }],
    schema: z.object({ ok: z.boolean() }),
    fetchImpl: badFetch as typeof fetch,
  });
  assert.equal(bad.ok, false);

  delete process.env.TFY_GATEWAY_BASE_URL;
  delete process.env.TFY_API_TOKEN;
});

test("Payment Protection Agent handles brand equivalence, pending, and failed history", async () => {
  delete process.env.TFY_GATEWAY_BASE_URL;
  delete process.env.TFY_API_TOKEN;

  const history = [
    {
      action_id: "PAY-1",
      amount: 50000,
      currency: "INR",
      recipient: "ABC Store",
      description: "Dell Laptop",
      status: "COMPLETED",
      created_at: new Date().toISOString(),
    },
    {
      action_id: "PAY-2",
      amount: 1200,
      currency: "INR",
      recipient: "BookShop",
      description: "Wooden Chair",
      status: "FAILED",
      created_at: new Date().toISOString(),
    },
  ];

  // 1. Dell Laptop -> Lenovo Laptop same amount => duplicate detected
  const dup = await runPaymentProtectionAgent({
    newPayment: {
      action_id: "PAY-3",
      amount: 50000,
      currency: "INR",
      recipient: "ABC Store",
      description: "Lenovo Laptop",
    },
    history,
  });
  assert.equal(dup.duplicate_detected, true);
  assert.equal(dup.matched_category, "laptop");
  assert.equal(dup.requires_confirmation, true);

  // 2. Different amount => allowed
  const diffAmt = await runPaymentProtectionAgent({
    newPayment: {
      action_id: "PAY-4",
      amount: 65000,
      currency: "INR",
      recipient: "ABC Store",
      description: "Lenovo Laptop",
    },
    history,
  });
  assert.equal(diffAmt.duplicate_detected, false);

  // 3. Earlier FAILED payment => allowed
  const afterFail = await runPaymentProtectionAgent({
    newPayment: {
      action_id: "PAY-5",
      amount: 1200,
      currency: "INR",
      recipient: "BookShop",
      description: "Office Chair",
    },
    history,
  });
  assert.equal(afterFail.duplicate_detected, false);
});

test("Email Duplicate Agent & Scheduler Agent detect duplicates before scheduling", async () => {
  delete process.env.TFY_GATEWAY_BASE_URL;
  delete process.env.TFY_API_TOKEN;

  const sentHistory = [
    {
      action_id: "MAIL-1",
      sender: "alice@example.com",
      recipient: "bob@example.com",
      subject: "Project Sync",
      message: "Let's meet on 15 December at 10 AM.",
      status: "COMPLETED",
      created_at: new Date().toISOString(),
    },
  ];

  const dup = await runEmailDuplicateAgent({
    newEmail: {
      action_id: "MAIL-2",
      sender: "alice@example.com",
      recipient: "bob@example.com",
      subject: "Reminder",
      message: "Can we meet on 15 December at 10 in the morning?",
    },
    history: sentHistory,
  });
  assert.equal(dup.duplicate_detected, true);
  assert.equal(dup.user_confirmation_required, true);

  const schedBlocked = await runEmailSchedulerAgent({
    intent: {
      action: "schedule",
      sender: "alice@example.com",
      recipient: "bob@example.com",
      subject: "Reminder",
      message: "Can we meet on 15 December at 10 in the morning?",
      scheduled_for: new Date(Date.now() + 60_000).toISOString(),
    },
    sentHistory,
    scheduledEmails: [],
  });
  assert.equal(schedBlocked.safe_to_schedule, false);
  assert.equal(schedBlocked.action, "hold_for_confirmation");
});

test("MCP server lists controlled tools and enforces auth", async () => {
  process.env.ACTONCE_MCP_TOKEN = "secret-mcp-token";
  const denied = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.ok(denied.error);

  const listed = await handleMcpRequest(
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { authToken: "secret-mcp-token" },
  );
  const tools = (listed.result as { tools: Array<{ name: string }> }).tools;
  assert.ok(tools.some((t) => t.name === "assess_payment_risk"));
  assert.ok(tools.some((t) => t.name === "assess_email_duplicate"));
  assert.ok(tools.some((t) => t.name === "edit_scheduled_email"));
  delete process.env.ACTONCE_MCP_TOKEN;
});
