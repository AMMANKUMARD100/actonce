export type Receipt = {
  transaction_id?: string;
  email_id?: string;
  gmail_message_id?: string;
  amount_paise?: number;
  currency?: string;
  recipient?: string;
  subject?: string;
  manual?: boolean;
  note?: string;
};

export type ActionStatus =
  | "PENDING"
  | "COMPLETED"
  | "FAILED"
  | "UNKNOWN"
  | "AWAITING_APPROVAL"
  | "CANCELLED";

export type DriftMode = "off" | "advise" | "guard";

export type Outcome = {
  ok: boolean;
  code: string;
  headline: string;
  detail: string;
  duplicateBlocked: boolean;
  recovered: boolean;
  actionId: string;
  actionType: string;
  status: string;
  result: Receipt | null;
  retryCount: number;
  linkedActionId: string | null;
  decisionCode: string | null;
};

export type ActionView = {
  actionId: string;
  actionType: string;
  status: ActionStatus | string;
  summary: string;
  retryCount: number;
  decisionCode: string | null;
  linkedActionId: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PaymentView = {
  id: string;
  actionId: string;
  amountPaise: number;
  currency: string;
  recipient: string;
  description: string;
  createdAt: string;
  unprotected: boolean;
};

export type EmailView = {
  id: string;
  actionId: string;
  sender?: string;
  recipient: string;
  subject: string;
  message: string;
  gmailMessageId?: string | null;
  purpose?: string | null;
  createdAt: string;
};

export type GmailStatusView = {
  configured: boolean;
  connected: boolean;
  email: string | null;
  expiresAt: string | null;
};

export type TrueFoundryStatusView = {
  configured: boolean;
  model: string | null;
  baseUrlConfigured: boolean;
};

export type ScheduledEmailView = {
  id: string;
  actionId: string;
  recipient: string;
  subject: string;
  scheduledFor: string;
  status: string;
  sentEmailId: string | null;
  createdAt: string;
};

export type LogView = {
  id: number;
  actionId: string;
  actionType: string;
  stage: string;
  level: string;
  message: string;
  createdAt: string;
};

export type LabView = {
  id: string;
  balancePaise: number;
  driftMode: DriftMode;
  driftWindowSec: number;
  singleCapPaise: number;
  dropPaymentResponse: boolean;
  dropEmailResponse: boolean;
  failPaymentBefore: boolean;
  hideEmailVerification: boolean;
  savedPaise: number;
  emailsPrevented: number;
  driftsCaught: number;
};

export type LedgerState = {
  lab: LabView;
  gmail: GmailStatusView;
  truefoundry?: TrueFoundryStatusView;
  actions: ActionView[];
  payments: PaymentView[];
  emails: EmailView[];
  scheduledEmails: ScheduledEmailView[];
  logs: LogView[];
  webhookDeliveries: number;
};

export type MutationResult = {
  outcome: Outcome;
  state: LedgerState | null;
};
