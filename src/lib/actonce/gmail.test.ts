import assert from "node:assert/strict";
import test from "node:test";
import { buildGmailAuthUrl, buildMimeMessage } from "./gmail.server.ts";

test("buildMimeMessage constructs RFC 2822 base64url email and prevents header injection", () => {
  const raw = buildMimeMessage({
    from: "sender@gmail.com",
    to: "recipient@example.com\r\nBcc: evil@attacker.com",
    subject: "Meeting Confirmation",
    body: "Hello,\nYour meeting is confirmed.",
  });

  // Must be base64url (no + / =)
  assert.equal(/[+/=]/.test(raw), false);

  const decoded = Buffer.from(raw, "base64url").toString("utf8");
  assert.ok(decoded.includes("From: sender@gmail.com\r\n"));
  assert.ok(decoded.includes("To: recipient@example.com Bcc: evil@attacker.com\r\n"));
  assert.ok(decoded.includes("Subject: Meeting Confirmation\r\n"));
  assert.ok(decoded.includes("MIME-Version: 1.0\r\n"));
  assert.ok(decoded.endsWith("\r\n\r\nHello,\nYour meeting is confirmed."));
});

test("buildMimeMessage encodes non-ASCII subjects with RFC 2047 UTF-8 Base64", () => {
  const raw = buildMimeMessage({
    from: "sender@gmail.com",
    to: "user@example.com",
    subject: "Invoice ₹2,500",
    body: "Attached.",
  });
  const decoded = Buffer.from(raw, "base64url").toString("utf8");
  assert.ok(decoded.includes("Subject: =?UTF-8?B?"));
});

test("buildGmailAuthUrl requests gmail.send scope with offline access", () => {
  process.env.GOOGLE_CLIENT_ID = "test-client-id.apps.googleusercontent.com";
  process.env.GOOGLE_CLIENT_SECRET = "test-secret";

  const url = new URL(buildGmailAuthUrl("lab-123", "http://localhost:8080/"));
  assert.equal(url.origin, "https://accounts.google.com");
  assert.equal(url.searchParams.get("client_id"), "test-client-id.apps.googleusercontent.com");
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.ok((url.searchParams.get("scope") ?? "").includes("https://www.googleapis.com/auth/gmail.send"));
});
