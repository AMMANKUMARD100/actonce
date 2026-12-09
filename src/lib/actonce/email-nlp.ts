/**
 * Universal, domain-agnostic Email Purpose, Date/Time, Entity Extraction,
 * and Semantic Duplicate Detection engine for ActOnce.
 *
 * Works across all email domains (meetings, billing, banking, job applications,
 * academics, travel, support, personal, and unseen topics) without relying
 * solely on exact subject/body matching.
 */

export type ExtractedDateTime = {
  dates: string[];      // Normalized date keys, e.g. "12-15", "2026-12-15", "REL:tomorrow"
  times: string[];      // Normalized 24h times, e.g. "10:00", "14:00"
  timezones: string[];  // e.g. "IST", "UTC"
};

export type EmailAnalysis = {
  sender: string;
  recipient: string;
  normalizedSubject: string;
  normalizedBody: string;
  purpose: string;
  purposeConfidence: number;
  dateTime: ExtractedDateTime;
  entities: string[];
  tokens: string[];
};

export type EmailComparisonResult = {
  decision: "ALLOW" | "CONFIRM_REQUIRED";
  reason: string;
  confidence: number;
  rule:
    | "DIFFERENT_RECIPIENT"
    | "EXACT_MATCH"
    | "SAME_PURPOSE_SAME_DATETIME"
    | "SAME_PURPOSE_DIFFERENT_DATETIME"
    | "SAME_PURPOSE_DIFFERENT_ENTITIES"
    | "SAME_PURPOSE_REPEAT"
    | "DIFFERENT_PURPOSE"
    | "UNCERTAIN_FALLBACK";
};

const STOPWORDS = new Set([
  "the", "a", "an", "is", "are", "was", "were", "be", "been", "being",
  "have", "has", "had", "do", "does", "did", "will", "would", "could",
  "should", "can", "may", "might", "must", "shall", "to", "of", "in",
  "on", "at", "for", "with", "by", "from", "as", "into", "about", "like",
  "through", "after", "over", "between", "out", "against", "during",
  "without", "before", "under", "around", "among", "and", "or", "but",
  "if", "then", "else", "when", "where", "why", "how", "all", "any",
  "both", "each", "few", "more", "most", "other", "some", "such", "no",
  "nor", "not", "only", "own", "same", "so", "than", "too", "very",
  "hi", "hello", "hey", "dear", "regards", "thanks", "thank", "please",
  "kindly", "sincerely", "best", "warm", "greetings", "let", "lets", "us",
  "we", "you", "your", "our", "my", "me", "i", "it", "this", "that",
  "these", "those", "there", "here", "find", "attached", "attachment",
]);

const MONTHS: Record<string, string> = {
  jan: "01", january: "01",
  feb: "02", february: "02",
  mar: "03", march: "03",
  apr: "04", april: "04",
  may: "05",
  jun: "06", june: "06",
  jul: "07", july: "07",
  aug: "08", august: "08",
  sep: "09", sept: "09", september: "09",
  oct: "10", october: "10",
  nov: "11", november: "11",
  dec: "12", december: "12",
};

// General semantic purpose clusters (illustrative domains + extensible verb-noun fallback)
const PURPOSE_CLUSTERS: Array<{ purpose: string; patterns: RegExp[] }> = [
  {
    purpose: "meeting_appointment",
    patterns: [
      /\b(meet|meeting|schedule|reschedule|call|sync|huddle|appointment|zoom|teams|calendar|catch up|discussion|conference|standup)\b/,
    ],
  },
  {
    purpose: "billing_invoice",
    patterns: [
      /\b(invoice|billing|bill|statement|due|overdue|payable|quotation|quote|proforma)\b/,
    ],
  },
  {
    purpose: "payment_banking",
    patterns: [
      /\b(payment|paid|receipt|transaction|transfer|bank|debit|debited|credit|credited|refund|wire|upi|neft|rtgs|settlement|remittance)\b/,
    ],
  },
  {
    purpose: "job_internship",
    patterns: [
      /\b(job|internship|intern|application|apply|resume|cv|interview|offer letter|candidate|hiring|position|role|shortlist)\b/,
    ],
  },
  {
    purpose: "academic",
    patterns: [
      /\b(assignment|homework|exam|grade|marks|semester|thesis|course|professor|lecture|submission|university|college|scholarship)\b/,
    ],
  },
  {
    purpose: "travel_booking",
    patterns: [
      /\b(flight|hotel|booking|itinerary|boarding|pnr|ticket|reservation|check in|checkout|airline|train)\b/,
    ],
  },
  {
    purpose: "customer_support",
    patterns: [
      /\b(support|ticket|issue|bug|troubleshoot|complaint|escalate|resolution|helpdesk|warranty)\b/,
    ],
  },
  {
    purpose: "project_work_task",
    patterns: [
      /\b(task|deliverable|milestone|deadline|sprint|pull request|deploy|deployment|review|update|report|proposal)\b/,
    ],
  },
  {
    purpose: "reminder_followup",
    patterns: [
      /\b(remind|reminder|follow up|followup|gentle reminder|ping)\b/,
    ],
  },
];

export function normalizeEmailText(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeEmailAddress(addr: string): string {
  return addr.normalize("NFC").trim().toLowerCase();
}

/** Extract normalized dates, 24-hour times, and timezones from subject + body. */
export function extractDateTime(text: string): ExtractedDateTime {
  const lower = normalizeEmailText(text);
  const dates = new Set<string>();
  const times = new Set<string>();
  const timezones = new Set<string>();

  // 1. ISO dates: 2026-12-15
  for (const m of lower.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)) {
    const mm = m[2].padStart(2, "0");
    const dd = m[3].padStart(2, "0");
    dates.add(`${mm}-${dd}`);
  }

  // 2. Numeric dates: 15/12/2026 or 15-12-2026
  for (const m of lower.matchAll(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/g)) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a >= 1 && a <= 31 && b >= 1 && b <= 12) {
      dates.add(`${String(b).padStart(2, "0")}-${String(a).padStart(2, "0")}`);
    }
  }

  // 3. Month name dates: "15 December", "15th Dec", "December 15"
  const monthNames = Object.keys(MONTHS).join("|");
  const dayFirst = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthNames})(?:\\s+(\\d{4}))?\\b`, "g");
  for (const m of lower.matchAll(dayFirst)) {
    const dd = m[1].padStart(2, "0");
    const mm = MONTHS[m[2]];
    if (mm) dates.add(`${mm}-${dd}`);
  }
  const monthFirst = new RegExp(`\\b(${monthNames})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, "g");
  for (const m of lower.matchAll(monthFirst)) {
    const mm = MONTHS[m[1]];
    const dd = m[2].padStart(2, "0");
    if (mm) dates.add(`${mm}-${dd}`);
  }

  // 4. Relative day references
  for (const m of lower.matchAll(/\b(today|tomorrow|tonight|yesterday)\b/g)) {
    dates.add(`REL:${m[1]}`);
  }
  for (const m of lower.matchAll(/\bnext\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/g)) {
    dates.add(`REL:next_${m[1]}`);
  }

  // 5. Times: "10 AM", "10:30 pm", "14:00", "10 in the morning", "2 in the afternoon"
  for (const m of lower.matchAll(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/g)) {
    let h = Number(m[1]);
    const min = m[2] ?? "00";
    const mer = m[3];
    if (mer === "pm" && h < 12) h += 12;
    if (mer === "am" && h === 12) h = 0;
    if (h >= 0 && h <= 23) times.add(`${String(h).padStart(2, "0")}:${min}`);
  }
  for (const m of lower.matchAll(/\b(\d{1,2})(?::(\d{2}))?\s+in\s+the\s+(morning|afternoon|evening)\b/g)) {
    let h = Number(m[1]);
    const min = m[2] ?? "00";
    const part = m[3];
    if ((part === "afternoon" || part === "evening") && h < 12) h += 12;
    if (h >= 0 && h <= 23) times.add(`${String(h).padStart(2, "0")}:${min}`);
  }
  for (const m of lower.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)\b(?!\s*(?:am|pm))/g)) {
    times.add(`${m[1].padStart(2, "0")}:${m[2]}`);
  }
  if (/\bnoon\b/.test(lower)) times.add("12:00");
  if (/\bmidnight\b/.test(lower)) times.add("00:00");

  // 6. Timezones
  for (const m of text.matchAll(/\b(UTC|GMT|IST|EST|EDT|PST|PDT|CST|CET|BST)\b/g)) {
    timezones.add(m[1].toUpperCase());
  }

  return {
    dates: [...dates].sort(),
    times: [...times].sort(),
    timezones: [...timezones].sort(),
  };
}

/** Extract contextual identifiers (invoice/tx/order/ticket numbers & monetary amounts)
 * so "Invoice #101" and "Invoice #102" are NOT treated as duplicates. */
export function extractEntities(text: string): string[] {
  const entities = new Set<string>();
  const upper = text.normalize("NFC");

  // Explicit IDs like INV-101, TXN_88, #4502, ORD-12, REF:991
  for (const m of upper.matchAll(/\b(?:INV|TXN|ORD|REF|ID|TKT|PO|PNR)[-_:#\s]*([A-Z0-9]{2,})\b/gi)) {
    entities.add(`ID:${m[0].replace(/[\s:#]+/g, "-").toUpperCase()}`);
  }
  for (const m of upper.matchAll(/#([A-Z0-9-]{2,})\b/gi)) {
    entities.add(`ID:#${m[1].toUpperCase()}`);
  }
  // Monetary amounts like ₹2500, $120, INR 500
  for (const m of upper.matchAll(/(?:₹|\$|€|£|\bINR\b|\bUSD\b|\bEUR\b)\s*(\d+(?:[.,]\d{1,2})?)/gi)) {
    entities.add(`AMT:${m[1].replace(",", "")}`);
  }

  return [...entities].sort();
}

function tokenizeContent(text: string): string[] {
  const cleaned = normalizeEmailText(text).replace(/[^a-z0-9\s]/g, " ");
  return cleaned
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOPWORDS.has(t) && !/^\d+$/.test(t));
}

function jaccardSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Classify any email's main purpose, confidence, date/time, and entities.
 * Falls back dynamically to content-token signature for unseen categories.
 */
export function analyzeEmail(input: {
  sender?: string;
  recipient: string;
  subject: string;
  message: string;
}): EmailAnalysis {
  const sender = normalizeEmailAddress(input.sender || "agent@actonce.local");
  const recipient = normalizeEmailAddress(input.recipient);
  const normalizedSubject = normalizeEmailText(input.subject);
  const normalizedBody = normalizeEmailText(input.message);
  const combined = `${normalizedSubject} ${normalizedBody}`.trim();

  const dateTime = extractDateTime(`${input.subject} ${input.message}`);
  const entities = extractEntities(`${input.subject} ${input.message}`);
  const tokens = tokenizeContent(combined);

  // Check general purpose clusters; score by match count
  let bestPurpose = "";
  let bestHits = 0;

  for (const cluster of PURPOSE_CLUSTERS) {
    let hits = 0;
    for (const pat of cluster.patterns) {
      const matches = combined.match(new RegExp(pat.source, "g"));
      if (matches) hits += matches.length;
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestPurpose = cluster.purpose;
    }
  }

  let purposeConfidence = 0.5;
  if (bestPurpose) {
    purposeConfidence = Math.min(0.95, 0.72 + bestHits * 0.08);
  } else if (tokens.length >= 2) {
    // Dynamic unseen category: derive purpose from top content tokens
    bestPurpose = `topic:${tokens.slice(0, 3).join("_")}`;
    purposeConfidence = 0.65;
  } else if (tokens.length === 1) {
    bestPurpose = `topic:${tokens[0]}`;
    purposeConfidence = 0.45;
  } else {
    bestPurpose = "general_uncertain";
    purposeConfidence = 0.3;
  }

  return {
    sender,
    recipient,
    normalizedSubject,
    normalizedBody,
    purpose: bestPurpose,
    purposeConfidence,
    dateTime,
    entities,
    tokens,
  };
}

function sameList(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((v, idx) => v === b[idx]);
}

function hasAnyDateOrTime(dt: ExtractedDateTime): boolean {
  return dt.dates.length > 0 || dt.times.length > 0;
}

/**
 * Compare a new email against a previous sent/pending email using Cases A-H.
 */
export function compareEmails(
  next: EmailAnalysis,
  prev: EmailAnalysis,
): EmailComparisonResult {
  // Rule 1 & Case D: Sender and target recipient must match
  if (next.sender !== prev.sender || next.recipient !== prev.recipient) {
    return {
      decision: "ALLOW",
      rule: "DIFFERENT_RECIPIENT",
      confidence: 0.99,
      reason: "Sender or target recipient is different.",
    };
  }

  // Case C: Exact same subject and exact same body to same recipient
  if (
    next.normalizedSubject === prev.normalizedSubject &&
    next.normalizedBody === prev.normalizedBody
  ) {
    return {
      decision: "CONFIRM_REQUIRED",
      rule: "EXACT_MATCH",
      confidence: 1.0,
      reason: "Identical subject and body already sent to this recipient.",
    };
  }

  const sim = jaccardSimilarity(next.tokens, prev.tokens);
  const samePurpose =
    next.purpose === prev.purpose ||
    (next.purpose.startsWith("topic:") && prev.purpose.startsWith("topic:") && sim >= 0.45);

  // Case E & G: Confidently different purpose (even if subject is identical)
  if (!samePurpose && next.purposeConfidence >= 0.65 && prev.purposeConfidence >= 0.65 && sim < 0.45) {
    return {
      decision: "ALLOW",
      rule: "DIFFERENT_PURPOSE",
      confidence: 0.85,
      reason: `Different communication purpose ('${next.purpose}' vs '${prev.purpose}').`,
    };
  }

  // Uncertain classification fallback
  if (!samePurpose && (next.purposeConfidence < 0.6 || prev.purposeConfidence < 0.6 || sim >= 0.45)) {
    return {
      decision: "CONFIRM_REQUIRED",
      rule: "UNCERTAIN_FALLBACK",
      confidence: sim,
      reason: "Email purpose similarity is borderline or uncertain; requesting user confirmation.",
    };
  }

  // Case H: Same purpose, but explicit contextual entities (e.g., Invoice #101 vs #102) differ
  if (next.entities.length > 0 && prev.entities.length > 0 && !sameList(next.entities, prev.entities)) {
    return {
      decision: "ALLOW",
      rule: "SAME_PURPOSE_DIFFERENT_ENTITIES",
      confidence: 0.9,
      reason: `Same purpose ('${next.purpose}') but different contextual details (${next.entities.join(", ")} vs ${prev.entities.join(", ")}).`,
    };
  }

  // Date & Time intelligence
  const nextHasDt = hasAnyDateOrTime(next.dateTime);
  const prevHasDt = hasAnyDateOrTime(prev.dateTime);

  if (nextHasDt && prevHasDt) {
    const datesMatch = sameList(next.dateTime.dates, prev.dateTime.dates);
    const timesMatch = sameList(next.dateTime.times, prev.dateTime.times);
    const tzConflict =
      next.dateTime.timezones.length > 0 &&
      prev.dateTime.timezones.length > 0 &&
      !sameList(next.dateTime.timezones, prev.dateTime.timezones);

    // Case A: Same purpose + same date & time
    if (datesMatch && timesMatch && !tzConflict) {
      return {
        decision: "CONFIRM_REQUIRED",
        rule: "SAME_PURPOSE_SAME_DATETIME",
        confidence: 0.94,
        reason: `Same purpose ('${next.purpose}') with matching date/time (${[...next.dateTime.dates, ...next.dateTime.times].join(" ")}) already communicated.`,
      };
    }

    // Case B: Same purpose + different date or time
    return {
      decision: "ALLOW",
      rule: "SAME_PURPOSE_DIFFERENT_DATETIME",
      confidence: 0.92,
      reason: `Same purpose ('${next.purpose}') but different date/time details.`,
    };
  }

  // Case F: Same purpose without explicit date/time on one or both
  if (sim >= 0.28 || next.normalizedSubject === prev.normalizedSubject) {
    return {
      decision: "CONFIRM_REQUIRED",
      rule: "SAME_PURPOSE_REPEAT",
      confidence: Math.max(0.75, sim),
      reason: `Same purpose ('${next.purpose}') repeated for the same recipient.`,
    };
  }

  return {
    decision: "ALLOW",
    rule: "UNCERTAIN_FALLBACK",
    confidence: 0.55,
    reason: "Low semantic overlap despite shared category; allowing send.",
  };
}
