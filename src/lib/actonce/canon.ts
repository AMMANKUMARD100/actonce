/** Deterministic payload identity. Cosmetic retries collapse; real changes do not. */

import { classifyProduct, type ProductClassification } from "./product-nlp.ts";
import { analyzeEmail, type EmailAnalysis } from "./email-nlp.ts";

export type PaymentInput = {
  amount: number;
  currency: string;
  recipient: string;
  description: string;
  intentRef?: string;
};

export type EmailInput = {
  sender?: string;
  recipient: string;
  subject: string;
  message: string;
  intentRef?: string;
};

export type CanonicalPayment = {
  amount: string;
  currency: string;
  recipient: string;
  description: string;
  intent_ref: string;
};

export type CanonicalEmail = {
  sender: string;
  recipient: string;
  subject: string;
  message: string;
  intent_ref: string;
};

export function normText(value: string): string {
  return value.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Rupees (or major units) to minor units, tolerant of 2500 vs 2500.00. */
export function toMinor(amount: number): number {
  if (!Number.isFinite(amount)) {
    throw new Error("Amount must be a finite number.");
  }
  const minor = Math.round(amount * 100 + (amount >= 0 ? 1e-6 : -1e-6));
  if (minor <= 0) throw new Error("Amount must be greater than zero.");
  return minor;
}

export function minorToMajor(minor: number): string {
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  const major = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${sign}${major}.${frac}`;
}

function stableJson(value: Record<string, string>): string {
  const keys = Object.keys(value).sort();
  const ordered: Record<string, string> = {};
  for (const key of keys) ordered[key] = value[key];
  return JSON.stringify(ordered);
}

/** Extract core product category so "Dell Laptop" and "Lenovo Laptop" match as "laptop",
 * while "Laptop" and "Laptop Bag" remain distinct ("laptop" vs "bag"). */
export function extractCoreItem(description: string): string {
  return classifyProduct(description).coreProduct || "uncertain";
}

export function canonicalPayment(input: PaymentInput): {
  body: CanonicalPayment;
  json: string;
  minor: number;
  fingerprint: string;
  coreItem: string;
  productClassification: ProductClassification;
  itemRateFingerprint: string;
} {
  const minor = toMinor(input.amount);
  const body: CanonicalPayment = {
    amount: minorToMajor(minor),
    currency: input.currency.trim().toUpperCase(),
    recipient: normText(input.recipient),
    description: normText(input.description),
    intent_ref: normText(input.intentRef ?? ""),
  };
  if (!body.currency || body.currency.length > 8) {
    throw new Error("Currency is required.");
  }
  if (!body.recipient) throw new Error("Recipient is required.");
  const productClassification = classifyProduct(body.description);
  const coreItem = productClassification.coreProduct || "uncertain";
  const fingerprint = `PAY|${body.recipient}|${body.currency}|${minor}|${body.intent_ref}`;
  const itemRateFingerprint =
    productClassification.method === "uncertain"
      ? `PAY|${body.currency}|${minor}|UNCERTAIN`
      : `PAY|${body.currency}|${minor}|ITEM:${coreItem}`;
  return {
    body,
    json: stableJson(body),
    minor,
    fingerprint,
    coreItem,
    productClassification,
    itemRateFingerprint,
  };
}

export function canonicalEmail(input: EmailInput): {
  body: CanonicalEmail;
  json: string;
  fingerprint: string;
  analysis: EmailAnalysis;
} {
  const analysis = analyzeEmail(input);
  const body: CanonicalEmail = {
    sender: analysis.sender,
    recipient: analysis.recipient,
    subject: analysis.normalizedSubject,
    message: analysis.normalizedBody,
    intent_ref: normText(input.intentRef ?? ""),
  };
  if (!body.recipient || !body.recipient.includes("@")) {
    throw new Error("A valid recipient email is required.");
  }
  if (!body.subject) throw new Error("Subject is required.");
  if (!body.message) throw new Error("Message is required.");
  const fingerprint = `MAIL|${body.sender}|${body.recipient}|${body.subject}|${body.intent_ref}`;
  return { body, json: stableJson(body), fingerprint, analysis };
}
