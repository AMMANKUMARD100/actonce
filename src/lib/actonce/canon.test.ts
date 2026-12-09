import assert from "node:assert/strict";
import test from "node:test";
import { canonicalEmail, canonicalPayment, extractCoreItem, normText, toMinor } from "./canon.ts";

test("cosmetic payment retries share one fingerprint and hash input", () => {
  const a = canonicalPayment({
    amount: 2500,
    currency: "inr",
    recipient: "  ABC   Store ",
    description: "Laptop   Purchase",
    intentRef: "ORD-19",
  });
  const b = canonicalPayment({
    amount: 2500.0,
    currency: " INR ",
    recipient: "abc store",
    description: "laptop purchase",
    intentRef: "ord-19",
  });
  assert.equal(a.json, b.json);
  assert.equal(a.fingerprint, b.fingerprint);
  assert.equal(a.minor, 250000);
});

test("a real amount change is a different payload", () => {
  const small = canonicalPayment({
    amount: 500,
    currency: "INR",
    recipient: "ABC Store",
    description: "Laptop purchase",
    intentRef: "PAY-001",
  });
  const huge = canonicalPayment({
    amount: 50000,
    currency: "INR",
    recipient: "ABC Store",
    description: "Laptop purchase",
    intentRef: "PAY-001",
  });
  assert.notEqual(small.json, huge.json);
  assert.notEqual(small.fingerprint, huge.fingerprint);
});

test("two purchases with different intent refs are not the same intent", () => {
  const first = canonicalPayment({
    amount: 2500,
    currency: "INR",
    recipient: "ABC Store",
    description: "Laptop purchase",
    intentRef: "ORD-1",
  });
  const second = canonicalPayment({
    amount: 2500,
    currency: "INR",
    recipient: "ABC Store",
    description: "Laptop purchase",
    intentRef: "ORD-2",
  });
  assert.notEqual(first.fingerprint, second.fingerprint);
});

test("email identity ignores case and spacing but not a rewritten subject", () => {
  const a = canonicalEmail({
    recipient: "User@Example.com",
    subject: "Meeting   Confirmation",
    message: "Your meeting is confirmed.",
    intentRef: "MAIL-1",
  });
  const b = canonicalEmail({
    recipient: " user@example.com ",
    subject: "meeting confirmation",
    message: "your   meeting is confirmed.",
    intentRef: "mail-1",
  });
  assert.equal(a.json, b.json);
  const rewritten = canonicalEmail({
    recipient: "user@example.com",
    subject: "Invoice attached",
    message: "Your meeting is confirmed.",
    intentRef: "MAIL-1",
  });
  assert.notEqual(a.fingerprint, rewritten.fingerprint);
});

test("minor units reject non-positive amounts", () => {
  assert.equal(toMinor(1.005), 101);
  assert.equal(normText("  Café   "), "café");
  assert.throws(() => toMinor(0));
});

test("semantic core item matching collapses brand variants and allows optional order id", () => {
  assert.equal(extractCoreItem("Dell Laptop"), "laptop");
  assert.equal(extractCoreItem("Lenovo Laptop"), "laptop");
  assert.equal(extractCoreItem("Laptop purchase"), "laptop");

  const p1 = canonicalPayment({
    amount: 2500,
    currency: "INR",
    recipient: "ABC Store",
    description: "Dell Laptop",
    intentRef: "ORD-1",
  });
  const p2 = canonicalPayment({
    amount: 2500,
    currency: "INR",
    recipient: "ABC Store",
    description: "Lenovo Laptop",
    intentRef: "ORD-2",
  });
  const p3 = canonicalPayment({
    amount: 2500,
    currency: "INR",
    recipient: "ABC Store",
    description: "laptop",
  });

  assert.equal(p1.coreItem, "laptop");
  assert.equal(p1.itemRateFingerprint, p2.itemRateFingerprint);
  assert.equal(p1.itemRateFingerprint, p3.itemRateFingerprint);
  assert.equal(p3.body.intent_ref, "");
});
