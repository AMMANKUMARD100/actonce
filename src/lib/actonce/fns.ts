import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

const labId = z.string().uuid();
const actionId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9:_./-]{1,80}$/, "Use letters, numbers, and : _ . / -");

const paymentInput = z.object({
  labId,
  actionId,
  amount: z.number().positive().max(1_000_000),
  currency: z.string().trim().min(1).max(8),
  recipient: z.string().trim().min(1).max(120),
  description: z.string().max(240),
  intentRef: z.string().trim().max(80).optional().default(""),
  holdMs: z.number().int().min(0).max(2000).optional(),
});

const emailInput = z.object({
  labId,
  actionId,
  sender: z.string().trim().max(160).optional().default("agent@actonce.local"),
  recipient: z.string().trim().min(3).max(160),
  subject: z.string().trim().min(1).max(160),
  message: z.string().trim().min(1).max(2000),
  intentRef: z.string().trim().max(80).optional().default(""),
  holdMs: z.number().int().min(0).max(2000).optional(),
  scheduledTimes: z.array(z.string().min(1)).max(20).optional(),
});

const actionRef = z.object({ labId, actionId });

const chaosInput = z.object({
  labId,
  dropPaymentResponse: z.boolean().optional(),
  dropEmailResponse: z.boolean().optional(),
  failPaymentBefore: z.boolean().optional(),
  hideEmailVerification: z.boolean().optional(),
  driftMode: z.enum(["off", "advise", "guard"]).optional(),
  driftWindowSec: z.number().int().min(15).max(600).optional(),
});

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  return schema.parse(input);
}

export const getState = createServerFn({ method: "GET" })
  .validator((input: unknown) => parse(z.object({ labId }), input))
  .handler(async ({ data }) => {
    const { getLedger } = await import("./engine.server");
    return getLedger(data.labId);
  });

export const pay = createServerFn({ method: "POST" })
  .validator((input: unknown) => parse(paymentInput, input))
  .handler(async ({ data }) => {
    const { executePayment } = await import("./engine.server");
    return executePayment(
      data.labId,
      data.actionId,
      {
        amount: data.amount,
        currency: data.currency,
        recipient: data.recipient,
        description: data.description,
        intentRef: data.intentRef,
      },
      data.holdMs ?? 0,
    );
  });

export const sendMail = createServerFn({ method: "POST" })
  .validator((input: unknown) => parse(emailInput, input))
  .handler(async ({ data }) => {
    const { executeEmail } = await import("./engine.server");
    return executeEmail(
      data.labId,
      data.actionId,
      {
        sender: data.sender || "agent@actonce.local",
        recipient: data.recipient,
        subject: data.subject,
        message: data.message,
        intentRef: data.intentRef || data.actionId,
      },
      data.holdMs ?? 0,
      data.scheduledTimes ?? [],
    );
  });

export const cancelScheduledEmailFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => parse(z.object({ labId, scheduleId: z.string().min(1) }), input))
  .handler(async ({ data }) => {
    const { cancelScheduledEmail } = await import("./engine.server");
    return cancelScheduledEmail(data.labId, data.scheduleId);
  });

export const editScheduledEmailFn = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    parse(
      z.object({
        labId,
        scheduleId: z.string().min(1),
        scheduledFor: z.string().optional(),
        subject: z.string().optional(),
        message: z.string().optional(),
      }),
      input,
    ),
  )
  .handler(async ({ data }) => {
    const { editScheduledEmail } = await import("./engine.server");
    return editScheduledEmail(data.labId, data.scheduleId, {
      scheduledFor: data.scheduledFor,
      subject: data.subject,
      message: data.message,
    });
  });

export const testTrueFoundryFn = createServerFn({ method: "POST" })
  .handler(async () => {
    const { testTrueFoundryGateway } = await import("./engine.server");
    return testTrueFoundryGateway();
  });

export const getGmailAuthUrlFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => parse(z.object({ labId, redirectUri: z.string().url() }), input))
  .handler(async ({ data }) => {
    const { startGmailOAuth } = await import("./engine.server");
    return startGmailOAuth(data.labId, data.redirectUri);
  });

export const exchangeGmailCodeFn = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    parse(z.object({ labId, code: z.string().min(1), redirectUri: z.string().url() }), input),
  )
  .handler(async ({ data }) => {
    const { finishGmailOAuth } = await import("./engine.server");
    return finishGmailOAuth(data.labId, data.code, data.redirectUri);
  });

export const disconnectGmailFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => parse(z.object({ labId }), input))
  .handler(async ({ data }) => {
    const { removeGmailConnection } = await import("./engine.server");
    return removeGmailConnection(data.labId);
  });

export const payUnprotected = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    parse(
      paymentInput.omit({ actionId: true, holdMs: true }),
      input,
    ),
  )
  .handler(async ({ data }) => {
    const { chargeUnprotected } = await import("./engine.server");
    return chargeUnprotected(data.labId, {
      amount: data.amount,
      currency: data.currency,
      recipient: data.recipient,
      description: data.description,
      intentRef: data.intentRef,
    });
  });

export const releaseAction = createServerFn({ method: "POST" })
  .validator((input: unknown) => parse(actionRef, input))
  .handler(async ({ data }) => {
    const { releaseDrift } = await import("./engine.server");
    return releaseDrift(data.labId, data.actionId);
  });

export const bindAction = createServerFn({ method: "POST" })
  .validator((input: unknown) => parse(actionRef, input))
  .handler(async ({ data }) => {
    const { bindDrift } = await import("./engine.server");
    return bindDrift(data.labId, data.actionId);
  });

export const retryAction = createServerFn({ method: "POST" })
  .validator((input: unknown) => parse(actionRef, input))
  .handler(async ({ data }) => {
    const { approveRetry } = await import("./engine.server");
    return approveRetry(data.labId, data.actionId);
  });

export const completeAction = createServerFn({ method: "POST" })
  .validator((input: unknown) => parse(actionRef, input))
  .handler(async ({ data }) => {
    const { markCompleted } = await import("./engine.server");
    return markCompleted(data.labId, data.actionId);
  });

export const cancelActionFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => parse(actionRef, input))
  .handler(async ({ data }) => {
    const { cancelAction } = await import("./engine.server");
    return cancelAction(data.labId, data.actionId);
  });

export const setChaos = createServerFn({ method: "POST" })
  .validator((input: unknown) => parse(chaosInput, input))
  .handler(async ({ data }) => {
    const { updateChaos } = await import("./engine.server");
    return updateChaos(data.labId, data);
  });

export const resetLabFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => parse(z.object({ labId }), input))
  .handler(async ({ data }) => {
    const { resetLab } = await import("./engine.server");
    return resetLab(data.labId);
  });

export const redeliver = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    parse(
      z.object({
        labId,
        eventId: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9:_./-]{1,64}$/),
      }),
      input,
    ),
  )
  .handler(async ({ data }) => {
    const { deliverWebhook } = await import("./engine.server");
    return deliverWebhook(data.labId, data.eventId);
  });
