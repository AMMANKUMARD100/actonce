import assert from "node:assert/strict";
import test from "node:test";
import { analyzeEmail, compareEmails, extractDateTime } from "./email-nlp.ts";

test("date and time extraction normalizes varied formats", () => {
  const a = extractDateTime("Let's schedule a meeting tomorrow at 10 AM.");
  const b = extractDateTime("Can we meet tomorrow at 10 in the morning?");
  assert.deepEqual(a.dates, ["REL:tomorrow"]);
  assert.deepEqual(a.times, ["10:00"]);
  assert.deepEqual(a, b);

  const c = extractDateTime("Meeting on 15 December at 2:30 PM IST");
  assert.deepEqual(c.dates, ["12-15"]);
  assert.deepEqual(c.times, ["14:30"]);
  assert.deepEqual(c.timezones, ["IST"]);
});

test("Case A: same sender, same recipient, same purpose, same date/time -> CONFIRM_REQUIRED", () => {
  const prev = analyzeEmail({
    sender: "alice@company.com",
    recipient: "bob@company.com",
    subject: "Project Discussion",
    message: "Let's meet on 15 December at 10 AM.",
  });
  const next = analyzeEmail({
    sender: "alice@company.com",
    recipient: "bob@company.com",
    subject: "Meeting Reminder",
    message: "Can we meet on 15 December at 10 in the morning?",
  });
  const res = compareEmails(next, prev);
  assert.equal(res.decision, "CONFIRM_REQUIRED");
  assert.equal(res.rule, "SAME_PURPOSE_SAME_DATETIME");
});

test("Case B: same sender, same recipient, same purpose, different date/time -> ALLOW", () => {
  const prev = analyzeEmail({
    recipient: "bob@company.com",
    subject: "Project Sync",
    message: "Meeting on 15 December at 10 AM.",
  });
  const next = analyzeEmail({
    recipient: "bob@company.com",
    subject: "Project Sync",
    message: "Meeting on 16 December at 2 PM.",
  });
  const res = compareEmails(next, prev);
  assert.equal(res.decision, "ALLOW");
  assert.equal(res.rule, "SAME_PURPOSE_DIFFERENT_DATETIME");
});

test("Case D: different recipient, identical email -> ALLOW", () => {
  const prev = analyzeEmail({
    recipient: "user1@example.com",
    subject: "Monthly Invoice",
    message: "Please find the monthly invoice attached.",
  });
  const next = analyzeEmail({
    recipient: "user2@example.com",
    subject: "Monthly Invoice",
    message: "Please find the monthly invoice attached.",
  });
  const res = compareEmails(next, prev);
  assert.equal(res.decision, "ALLOW");
  assert.equal(res.rule, "DIFFERENT_RECIPIENT");
});

test("Case E & G: same subject but different purpose -> ALLOW", () => {
  const prev = analyzeEmail({
    recipient: "user@example.com",
    subject: "Update",
    message: "Can we schedule a Zoom meeting on Friday at 3 PM?",
  });
  const next = analyzeEmail({
    recipient: "user@example.com",
    subject: "Update",
    message: "Your bank wire transfer payment receipt for TXN-901 is confirmed.",
  });
  const res = compareEmails(next, prev);
  assert.equal(res.decision, "ALLOW");
  assert.equal(res.rule, "DIFFERENT_PURPOSE");
});

test("Case F: same recipient, same purpose without date/time -> CONFIRM_REQUIRED", () => {
  const prev = analyzeEmail({
    recipient: "hr@company.com",
    subject: "Internship Application",
    message: "I am applying for the software engineering internship role.",
  });
  const next = analyzeEmail({
    recipient: "hr@company.com",
    subject: "Software Internship Application",
    message: "Please consider my resume for the software engineering internship role.",
  });
  const res = compareEmails(next, prev);
  assert.equal(res.decision, "CONFIRM_REQUIRED");
});

test("Case H: same billing purpose with different invoice number -> ALLOW", () => {
  const prev = analyzeEmail({
    recipient: "accounts@vendor.com",
    subject: "Monthly Invoice",
    message: "Please process invoice INV-101 for cloud hosting.",
  });
  const next = analyzeEmail({
    recipient: "accounts@vendor.com",
    subject: "Monthly Invoice",
    message: "Please process invoice INV-102 for cloud hosting.",
  });
  const res = compareEmails(next, prev);
  assert.equal(res.decision, "ALLOW");
  assert.equal(res.rule, "SAME_PURPOSE_DIFFERENT_ENTITIES");
});

test("unfamiliar categories are handled dynamically", () => {
  const prev = analyzeEmail({
    recipient: "lab@botany.org",
    subject: "Greenhouse Sensor Calibration",
    message: "Humidity sensors in greenhouse bay 4 need recalibration.",
  });
  const next = analyzeEmail({
    recipient: "lab@botany.org",
    subject: "Greenhouse Sensor Calibration",
    message: "Humidity sensors in greenhouse bay 4 still need recalibration.",
  });
  const res = compareEmails(next, prev);
  assert.equal(res.decision, "CONFIRM_REQUIRED");
});
