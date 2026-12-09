import { useEffect, useId, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Ban,
  CalendarClock,
  Fingerprint,
  Landmark,
  Loader2,
  Lock,
  Mail,
  Plus,
  Radio,
  RotateCcw,
  Shield,
  TriangleAlert,
  Unplug,
  X,
} from "lucide-react";
import type { LedgerState, MutationResult, Outcome } from "@/lib/actonce/types";
import {
  bindAction,
  cancelActionFn,
  cancelScheduledEmailFn,
  completeAction,
  disconnectGmailFn,
  editScheduledEmailFn,
  exchangeGmailCodeFn,
  getGmailAuthUrlFn,
  getState,
  pay,
  payUnprotected,
  redeliver,
  releaseAction,
  resetLabFn,
  retryAction,
  sendMail,
  setChaos,
} from "@/lib/actonce/fns";

const STEPS = [
  { id: "received", label: "Receive" },
  { id: "fingerprint", label: "Fingerprint" },
  { id: "claim", label: "Claim" },
  { id: "execute", label: "Effect" },
  { id: "verify", label: "Verify" },
  { id: "seal", label: "Seal" },
] as const;

function rupee(paise: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(paise / 100);
}

function clock(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function foldStage(stage: string) {
  if (stage === "replay" || stage === "reject") return "seal";
  if (stage === "drift" || stage === "approval") return "claim";
  return stage;
}

function tone(status: string) {
  if (status === "COMPLETED") return "bg-seal/15 text-seal";
  if (status === "FAILED" || status === "AWAITING_APPROVAL" || status === "UNKNOWN") {
    return "bg-copper/15 text-copper";
  }
  if (status === "CANCELLED") return "bg-raised text-muted";
  return "bg-raised text-fg";
}

function messageOf(error: unknown) {
  if (error instanceof Error && error.message) return error.message;
  return "The ledger could not complete that step.";
}

export function Dashboard() {
  const [view, setView] = useState<"home" | "payments" | "email">("home");
  const [labId, setLabId] = useState<string | null>(null);
  const [state, setState] = useState<LedgerState | null>(null);
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [slip, setSlip] = useState<Outcome | null>(null);
  const [armReset, setArmReset] = useState(false);
  const [raceNote, setRaceNote] = useState("");
  const [actionFilter, setActionFilter] = useState<"ALL" | "COMPLETED" | "AWAITING_APPROVAL" | "FAILED">("ALL");
  const [actionSearch, setActionSearch] = useState("");
  const [payForm, setPayForm] = useState({
    actionId: "PAY-001",
    amount: "",
    currency: "INR",
    recipient: "",
    description: "",
    intentRef: "",
  });
  const [lastPayment, setLastPayment] = useState<{
    actionId: string;
    amount: number;
    currency: string;
    recipient: string;
    description: string;
    intentRef: string;
  } | null>(null);
  const [mailForm, setMailForm] = useState({
    actionId: "MAIL-001",
    sender: "agent@actonce.local",
    recipient: "",
    subject: "",
    message: "",
    intentRef: "",
  });
  const [scheduledSlots, setScheduledSlots] = useState<Array<{ id: string; date: string; time: string }>>([]);
  const [lastEmail, setLastEmail] = useState<{
    actionId: string;
    sender: string;
    recipient: string;
    subject: string;
    message: string;
    intentRef: string;
  } | null>(null);
  const [eventId, setEventId] = useState("evt_8841");

  useEffect(() => {
    const key = "actonce-lab";
    let id = localStorage.getItem(key);
    if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      id = crypto.randomUUID();
      localStorage.setItem(key, id);
    }
    setLabId(id);
  }, []);

  useEffect(() => {
    if (!labId) return;
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    if (!code) return;
    const redirectUri = `${window.location.origin}/`;
    window.history.replaceState({}, "", window.location.pathname);
    setView("email");
    void run(async () => exchangeGmailCodeFn({ data: { labId, code, redirectUri } }));
  }, [labId]);

  useEffect(() => {
    if (state?.gmail?.connected && state.gmail.email) {
      setMailForm((prev) =>
        prev.sender === state.gmail.email ? prev : { ...prev, sender: state.gmail.email ?? prev.sender },
      );
    }
  }, [state?.gmail?.connected, state?.gmail?.email]);

  useEffect(() => {
    if (!labId) return;
    let cancel = false;
    let flying = false;
    const tick = async () => {
      if (flying || cancel) return;
      flying = true;
      try {
        const next = await getState({ data: { labId } });
        if (!cancel) {
          setState(next);
          setOffline(false);
        }
      } catch {
        if (!cancel) setOffline(true);
      } finally {
        flying = false;
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 2500);
    return () => {
      cancel = true;
      clearInterval(timer);
    };
  }, [labId]);

  useEffect(() => {
    if (!armReset) return;
    const t = setTimeout(() => setArmReset(false), 4000);
    return () => clearTimeout(t);
  }, [armReset]);

  async function run(task: () => Promise<unknown>) {
    if (!labId || busy) return;
    setBusy(true);
    try {
      const result = await task();
      if (result && typeof result === "object" && "outcome" in result) {
        const mutation = result as MutationResult;
        setSlip(mutation.outcome);
        if (mutation.state) setState(mutation.state);

        if (
          mutation.outcome.actionType === "PAYMENT" &&
          (mutation.outcome.code === "COMPLETED" ||
            mutation.outcome.code === "RECOVERED" ||
            mutation.outcome.code === "CANCELLED" ||
            mutation.outcome.duplicateBlocked)
        ) {
          if (
            (mutation.outcome.code === "COMPLETED" || mutation.outcome.code === "RECOVERED") &&
            !mutation.outcome.duplicateBlocked
          ) {
            const completedAction = mutation.state?.actions.find(
              (a) => a.actionId === mutation.outcome.actionId,
            );
            const completedPay = mutation.state?.payments.find(
              (p) => p.actionId === mutation.outcome.actionId,
            );
            if (completedPay) {
              setLastPayment({
                actionId: completedPay.actionId,
                amount: completedPay.amountPaise / 100,
                currency: completedPay.currency,
                recipient: completedPay.recipient,
                description: completedPay.description,
                intentRef: payForm.intentRef,
              });
            } else if (completedAction) {
              setLastPayment({
                actionId: completedAction.actionId,
                amount: Number(payForm.amount) || 0,
                currency: payForm.currency,
                recipient: payForm.recipient,
                description: payForm.description,
                intentRef: payForm.intentRef,
              });
            }
          }
          const nextId = `PAY-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
          setPayForm((prev) => ({
            ...prev,
            actionId: nextId,
            intentRef: "",
            amount: "",
            recipient: "",
            description: "",
          }));
        }

        if (
          mutation.outcome.actionType === "EMAIL" &&
          (mutation.outcome.code === "COMPLETED" ||
            mutation.outcome.code === "RECOVERED" ||
            mutation.outcome.code === "CANCELLED" ||
            mutation.outcome.duplicateBlocked)
        ) {
          if (
            (mutation.outcome.code === "COMPLETED" || mutation.outcome.code === "RECOVERED") &&
            !mutation.outcome.duplicateBlocked &&
            mailForm.recipient &&
            mailForm.subject
          ) {
            setLastEmail({
              actionId: mutation.outcome.actionId,
              sender: mailForm.sender || "agent@actonce.local",
              recipient: mailForm.recipient,
              subject: mailForm.subject,
              message: mailForm.message,
              intentRef: mailForm.intentRef,
            });
          }
          const nextMailId = `MAIL-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
          setMailForm((prev) => ({
            ...prev,
            actionId: nextMailId,
            recipient: "",
            subject: "",
            message: "",
            intentRef: "",
          }));
          setScheduledSlots([]);
        }
      } else if (result && typeof result === "object" && "lab" in result) {
        setState(result as LedgerState);
      }
      setOffline(false);
    } catch (error) {
      setSlip({
        ok: false,
        code: "ERROR",
        headline: "Request refused",
        detail: messageOf(error),
        duplicateBlocked: false,
        recovered: false,
        actionId: "",
        actionType: "",
        status: "FAILED",
        result: null,
        retryCount: 0,
        linkedActionId: null,
        decisionCode: null,
      });
    } finally {
      setBusy(false);
    }
  }

  function paymentBody(actionId = payForm.actionId, amount = Number(payForm.amount)) {
    if (!labId) throw new Error("Lab is still opening.");
    return {
      labId,
      actionId,
      amount,
      currency: payForm.currency,
      recipient: payForm.recipient,
      description: payForm.description,
      intentRef: payForm.intentRef,
    };
  }

  function emailBody(actionId = mailForm.actionId) {
    if (!labId) throw new Error("Lab is still opening.");
    return { labId, ...mailForm, actionId };
  }

  const focusId = slip?.actionId || state?.logs[0]?.actionId || "";
  const focusLogs = (state?.logs ?? []).filter((entry) => entry.actionId === focusId);
  const lit = new Set(focusLogs.map((entry) => foldStage(entry.stage)));
  const current = foldStage(focusLogs[0]?.stage ?? "");
  const waiting = (state?.actions ?? []).filter((action) => action.status === "AWAITING_APPROVAL");
  const filteredActions = (state?.actions ?? []).filter((action) => {
    const matchesStatus =
      actionFilter === "ALL" ||
      (actionFilter === "FAILED"
        ? action.status === "FAILED" || action.status === "CANCELLED"
        : action.status === actionFilter);
    const q = actionSearch.trim().toLowerCase();
    const matchesSearch = !q || action.actionId.toLowerCase().includes(q) || action.summary.toLowerCase().includes(q);
    return matchesStatus && matchesSearch;
  });
  const lab = state?.lab;

  return (
    <main className="mx-auto min-h-screen max-w-6xl px-4 py-6 sm:px-6 lg:py-8">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-6">
        <div className="flex items-center gap-4">
          <div className="relative size-16 shrink-0">
            <div className="seal-ring absolute inset-0 rounded-full opacity-90" />
            <div className="absolute inset-1 grid place-items-center rounded-full bg-bg">
              <Shield className="size-6 text-seal" aria-hidden="true" />
            </div>
          </div>
          <div>
            <p className="text-sm tracking-widest text-copper uppercase">Agent reliability</p>
            <h1 className="font-serif text-4xl leading-none text-fg sm:text-5xl">
              Act<span className="italic text-seal">Once</span>
            </h1>
            <p className="mt-2 max-w-xl text-sm text-muted sm:text-base">
              Preventing duplicate actions in AI agents. One logical intent, one effect — even when the model retries, the response vanishes, or the tool-call id changes.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {view !== "home" ? (
            <button
              type="button"
              onClick={() => {
                setSlip(null);
                setView("home");
              }}
              className="inline-flex h-11 items-center gap-2 rounded-full border border-line bg-surface px-4 text-sm text-fg transition-colors hover:border-seal/60 hover:bg-raised"
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
              Back to Home
            </button>
          ) : null}
          {busy ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-2 text-xs text-muted">
              <Loader2 className="size-3.5 animate-spin text-seal" aria-hidden="true" />
              Working…
            </span>
          ) : null}
          <span className={`inline-flex items-center gap-2 rounded-full px-3 py-2 text-sm ${offline ? "bg-copper/15 text-copper" : "bg-seal/15 text-seal"}`}>
            <span className={`size-2 rounded-full ${offline ? "bg-copper" : "bg-seal animate-pulse"}`} />
            {offline ? "Ledger unreachable" : lab ? "Ledger live" : "Opening lab"}
          </span>
          <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-2 text-xs ${state?.truefoundry?.configured ? "border-seal/40 bg-seal/10 text-seal" : "border-line bg-surface text-muted"}`}>
            {state?.truefoundry?.configured
              ? `TrueFoundry: ${state.truefoundry.model}`
              : "TrueFoundry: Deterministic fallback"}
          </span>
          <button
            type="button"
            className={`h-11 rounded-full border px-4 text-sm transition-colors ${armReset ? "border-copper bg-copper/15 text-copper" : "border-line bg-surface text-fg hover:border-muted"}`}
            onClick={() => {
              if (!armReset) {
                setArmReset(true);
                return;
              }
              setArmReset(false);
              void run(async () => {
                if (!labId) return;
                setSlip(null);
                setRaceNote("");
                return resetLabFn({ data: { labId } });
              });
            }}
          >
            <span className="inline-flex items-center gap-2">
              <RotateCcw className="size-4" aria-hidden="true" />
              {armReset ? "Confirm reset" : "Reset lab"}
            </span>
          </button>
        </div>
      </header>

      {view === "home" ? (
        <section className="mt-8 space-y-8">
          <div className="rounded-card border border-line bg-surface/90 p-6 sm:p-10">
            <p className="text-xs font-medium tracking-widest text-seal uppercase">
              Intelligent Action Guard
            </p>
            <h2 className="mt-2 font-serif text-3xl text-fg sm:text-5xl">
              Welcome to Act<span className="italic text-seal">Once</span>
            </h2>
            <p className="mt-3 max-w-2xl text-sm text-muted sm:text-base">
              Prevent accidental duplicate payments and repeated emails across AI agents and automated workflows. Select a workspace below to get started.
            </p>

            <div className="mt-8 grid gap-5 md:grid-cols-2">
              <div
                role="button"
                tabIndex={0}
                onClick={() => setView("payments")}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") setView("payments");
                }}
                className="group rounded-card flex flex-col justify-between border border-line bg-bg/70 p-6 text-left transition-all hover:-translate-y-0.5 hover:border-copper/60 hover:bg-raised/40"
              >
                <div>
                  <div className="flex items-center justify-between">
                    <div className="grid size-12 place-items-center rounded-2xl bg-copper/15 text-copper ring-1 ring-copper/30">
                      <Landmark className="size-6" aria-hidden="true" />
                    </div>
                    <span className="rounded-full bg-raised px-3 py-1 text-xs text-muted tabular-nums">
                      Balance: {lab ? rupee(lab.balancePaise) : "—"}
                    </span>
                  </div>
                  <h3 className="mt-5 font-serif text-3xl text-fg">Payments</h3>
                  <p className="mt-2 text-sm text-muted">
                    Intelligent duplicate payment detection with universal core-product matching, Order ID protection, and human confirmation.
                  </p>
                </div>
                <div className="mt-6">
                  <span className="inline-flex h-11 items-center gap-2 rounded-full bg-copper px-5 text-sm font-medium text-ink transition-opacity group-hover:opacity-90">
                    Open Payments
                    <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                  </span>
                </div>
              </div>

              <div
                role="button"
                tabIndex={0}
                onClick={() => setView("email")}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") setView("email");
                }}
                className="group rounded-card flex flex-col justify-between border border-line bg-bg/70 p-6 text-left transition-all hover:-translate-y-0.5 hover:border-seal/60 hover:bg-raised/40"
              >
                <div>
                  <div className="flex items-center justify-between">
                    <div className="grid size-12 place-items-center rounded-2xl bg-seal/15 text-seal ring-1 ring-seal/30">
                      <Mail className="size-6" aria-hidden="true" />
                    </div>
                    <span className={`rounded-full px-3 py-1 text-xs ${state?.gmail?.connected ? "bg-seal/15 text-seal" : "bg-raised text-muted"}`}>
                      {state?.gmail?.connected ? `Gmail: ${state.gmail.email}` : "Gmail OAuth ready"}
                    </span>
                  </div>
                  <h3 className="mt-5 font-serif text-3xl text-fg">Email</h3>
                  <p className="mt-2 text-sm text-muted">
                    Intelligent duplicate email detection with semantic purpose &amp; date/time analysis, Continue/Block permissions, and real Gmail sending.
                  </p>
                </div>
                <div className="mt-6">
                  <span className="inline-flex h-11 items-center gap-2 rounded-full bg-seal px-5 text-sm font-medium text-ink transition-opacity group-hover:opacity-90">
                    Open Email
                    <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                  </span>
                </div>
              </div>
            </div>
          </div>

          <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Issue
              icon={<Fingerprint className="size-4" />}
              title="New id, same refund"
              body="Keying on tool_call.id double-charges, because a retry mints a new id. Intent ref stays put. Guard mode holds the drift."
            />
            <Issue
              icon={<Unplug className="size-4" />}
              title="Lost response"
              body="At-least-once loops treat silence as failure and try again. ActOnce verifies the ledger in the same turn and seals what already happened."
            />
            <Issue
              icon={<Lock className="size-4" />}
              title="Stuck pending"
              body="A crash after the side effect leaves once-libraries pending forever, or they retry blind. A lease expires into verification, not a second charge."
            />
            <Issue
              icon={<Radio className="size-4" />}
              title="Webhook twice"
              body="Stripe and GitHub redeliver. The outbound receipt is keyed from the event id, so the second delivery replays instead of resending."
            />
          </section>
        </section>
      ) : (
        <section className="mt-6 grid gap-4 lg:grid-cols-[17rem_1fr]">
        <aside className="flex flex-col gap-4">
          <div className="rounded-card border border-line bg-surface p-5">
            <p className="text-sm text-muted">Mock treasury</p>
            <p className="mt-1 font-serif text-4xl text-fg">{lab ? rupee(lab.balancePaise) : "—"}</p>
            <p className="mt-1 text-sm text-muted">Started at {rupee(1_000_000)}. Cap {lab ? rupee(lab.singleCapPaise) : rupee(800_000)} per payment.</p>
            <dl className="mt-4 grid grid-cols-3 gap-2 text-center">
              <Meter label="Saved" value={lab ? rupee(lab.savedPaise) : "—"} />
              <Meter label="Mails held" value={lab ? String(lab.emailsPrevented) : "—"} />
              <Meter label="Drifts" value={lab ? String(lab.driftsCaught) : "—"} />
            </dl>
          </div>

          <div className="rounded-card border border-line bg-surface p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-serif text-2xl">Fault bay</h2>
              {(lab?.dropPaymentResponse || lab?.dropEmailResponse || lab?.failPaymentBefore || lab?.hideEmailVerification) ? (
                <button
                  type="button"
                  disabled={!lab || busy}
                  onClick={() =>
                    void run(async () =>
                      labId &&
                      setChaos({
                        data: {
                          labId,
                          dropPaymentResponse: false,
                          dropEmailResponse: false,
                          failPaymentBefore: false,
                          hideEmailVerification: false,
                        },
                      }),
                    )
                  }
                  className="text-xs text-copper underline-offset-2 hover:underline disabled:opacity-50"
                >
                  Clear faults
                </button>
              ) : null}
            </div>
            <p className="mt-1 text-sm text-muted">The mock bank does not dedupe. These faults only hide or refuse. ActOnce has to notice.</p>
            <div className="mt-4 flex flex-col gap-3">
              <Toggle
                label="Drop payment response"
                on={lab?.dropPaymentResponse ?? false}
                disabled={!lab || busy}
                onChange={(dropPaymentResponse) =>
                  void run(async () => labId && setChaos({ data: { labId, dropPaymentResponse } }))
                }
              />
              <Toggle
                label="Drop email response"
                on={lab?.dropEmailResponse ?? false}
                disabled={!lab || busy}
                onChange={(dropEmailResponse) =>
                  void run(async () => labId && setChaos({ data: { labId, dropEmailResponse } }))
                }
              />
              <Toggle
                label="Fail payment before debit"
                on={lab?.failPaymentBefore ?? false}
                disabled={!lab || busy}
                onChange={(failPaymentBefore) =>
                  void run(async () => labId && setChaos({ data: { labId, failPaymentBefore } }))
                }
              />
              <Toggle
                label="Hide email verification"
                on={lab?.hideEmailVerification ?? false}
                disabled={!lab || busy}
                onChange={(hideEmailVerification) =>
                  void run(async () => labId && setChaos({ data: { labId, hideEmailVerification } }))
                }
              />
            </div>
            <label className="mt-4 block text-sm text-muted" htmlFor="drift-mode">
              Key-drift policy
            </label>
            <select
              id="drift-mode"
              className="mt-1 h-11 w-full rounded-xl border border-line bg-bg px-3 text-fg"
              value={lab?.driftMode ?? "guard"}
              disabled={!lab || busy}
              onChange={(event) => {
                const driftMode = event.target.value as "off" | "advise" | "guard";
                void run(async () => labId && setChaos({ data: { labId, driftMode } }));
              }}
            >
              <option value="guard">Guard — hold a new id</option>
              <option value="advise">Advise — warn, still run</option>
              <option value="off">Off — id only</option>
            </select>
          </div>
        </aside>

        <div className="flex flex-col gap-4">
          <div className="rounded-card border border-line bg-surface p-5">
            <div className="flex items-baseline justify-between gap-3">
              <h2 className="font-serif text-2xl">Decision rail</h2>
              <p className="truncate text-sm text-muted">{focusId || "Waiting for an action"}</p>
            </div>
            <ol className="mt-4 grid grid-cols-3 gap-2 sm:grid-cols-6">
              {STEPS.map((step, index) => {
                const on = lit.has(step.id);
                const hot = current === step.id && on;
                return (
                  <li
                    key={step.id}
                    className={`rounded-xl border px-2 py-3 text-center text-sm ${hot ? "border-seal bg-seal text-ink" : on ? "border-seal/40 text-seal" : "border-line text-muted"}`}
                  >
                    <span className="block text-xs tracking-wide uppercase">{index + 1}</span>
                    {step.label}
                  </li>
                );
              })}
            </ol>
            <p className="mt-3 text-sm text-muted">
              Not exactly-once for the whole world. Exactly-once effects only when the call goes through ActOnce and the provider can be verified, or a person decides.
            </p>
          </div>

          {slip ? (
            <article className={`relative rounded-card border p-5 transition-colors ${slip.duplicateBlocked || slip.recovered ? "border-seal bg-seal/10" : slip.ok ? "border-line bg-surface" : "border-copper bg-copper/10"}`}>
              <button
                type="button"
                aria-label="Dismiss outcome"
                onClick={() => setSlip(null)}
                className="absolute top-4 right-4 rounded-full p-1 text-muted transition-colors hover:bg-raised hover:text-fg"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
              <p className="text-xs tracking-widest text-muted uppercase">{slip.code.replaceAll("_", " ")}</p>
              <h2 className="mt-1 pr-8 font-serif text-3xl">{slip.headline}</h2>
              <p className="mt-2 max-w-2xl text-sm text-fg sm:text-base">{slip.detail}</p>
              <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-3">
                <div>
                  <dt className="text-muted">Status</dt>
                  <dd className="mt-1">{slip.status || "—"}</dd>
                </div>
                <div>
                  <dt className="text-muted">Retries</dt>
                  <dd className="mt-1 tabular-nums">{slip.retryCount}</dd>
                </div>
                <div>
                  <dt className="text-muted">Receipt</dt>
                  <dd className="mt-1 break-all">
                    {String(slip.result?.gmail_message_id || slip.result?.transaction_id || slip.result?.email_id || slip.linkedActionId || "—")}
                  </dd>
                </div>
              </dl>
            </article>
          ) : null}

          <div className="grid gap-4">
            {view === "payments" ? (
            <section className="rounded-card border border-line bg-surface p-5">
              <div className="flex items-center gap-2">
                <Landmark className="size-4 text-copper" aria-hidden="true" />
                <h2 className="font-serif text-2xl">Payment</h2>
              </div>
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <Field label="Action id" value={payForm.actionId} onChange={(actionId) => setPayForm({ ...payForm, actionId })} />
                <Field label="Order ID (optional)" value={payForm.intentRef} onChange={(intentRef) => setPayForm({ ...payForm, intentRef })} />
                <Field label="Amount" value={payForm.amount} onChange={(amount) => setPayForm({ ...payForm, amount })} />
                <Field label="Currency" value={payForm.currency} onChange={(currency) => setPayForm({ ...payForm, currency })} />
                <Field label="Recipient" value={payForm.recipient} onChange={(recipient) => setPayForm({ ...payForm, recipient })} />
                <Field label="Item name" value={payForm.description} onChange={(description) => setPayForm({ ...payForm, description })} />
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <Primary disabled={busy || !labId} onClick={() => void run(() => pay({ data: paymentBody() }))}>
                  Execute payment
                </Primary>
                <Ghost
                  disabled={busy || !labId}
                  onClick={() =>
                    void run(() => {
                      if (!labId) throw new Error("Lab is still opening.");
                      if (!payForm.amount && lastPayment) {
                        return pay({ data: { labId, ...lastPayment } });
                      }
                      return pay({ data: paymentBody() });
                    })
                  }
                >
                  Same payment again
                </Ghost>
                <Ghost
                  disabled={busy || !labId}
                  onClick={() =>
                    void run(async () => {
                      if (!labId) return;
                      const calls = await Promise.all(
                        Array.from({ length: 8 }, () => pay({ data: { ...paymentBody(), holdMs: 700 } })),
                      );
                      const codes = calls.map((item) => item.outcome.code);
                      const sealed = codes.filter((code) => code === "COMPLETED" || code === "RECOVERED").length;
                      setRaceNote(`${sealed} effect, ${codes.length - sealed} held back (${codes.join(", ")})`);
                      const stateNow = await getState({ data: { labId } });
                      const winner = calls.find((item) => item.outcome.code === "COMPLETED" || item.outcome.code === "RECOVERED");
                      return { outcome: (winner ?? calls[0]).outcome, state: stateNow };
                    })
                  }
                >
                  Race 8 retries
                </Ghost>
              </div>
              {raceNote ? <p className="mt-3 text-sm text-seal">{raceNote}</p> : null}
              <div className="mt-3 flex flex-wrap gap-2">
                <Ghost
                  disabled={busy || !labId}
                  onClick={() =>
                    void run(() => {
                      const stampId = `PAY-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
                      return pay({
                        data: {
                          ...paymentBody(stampId),
                          intentRef: payForm.intentRef,
                        },
                      });
                    })
                  }
                >
                  Drift the tool-call id
                </Ghost>
                <Ghost
                  disabled={busy || !labId}
                  onClick={() => void run(() => pay({ data: paymentBody(payForm.actionId, 50000) }))}
                >
                  Tamper to 50,000
                </Ghost>
                <Ghost
                  disabled={busy || !labId}
                  onClick={() =>
                    void run(() =>
                      payUnprotected({
                        data: {
                          labId: labId as string,
                          amount: Number(payForm.amount),
                          currency: payForm.currency,
                          recipient: payForm.recipient,
                          description: payForm.description,
                          intentRef: payForm.intentRef,
                        },
                      }),
                    )
                  }
                >
                  Unprotected charge
                </Ghost>
                <Ghost
                  disabled={busy || !labId}
                  onClick={() => {
                    const actionId = `PAY-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
                    const intentRef = `ORD-${actionId}`;
                    setPayForm({ ...payForm, actionId, intentRef });
                  }}
                >
                  New purchase
                </Ghost>
              </div>
            </section>
            ) : null}

            {view === "email" ? (
            <section className="rounded-card border border-line bg-surface p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Mail className="size-4 text-seal" aria-hidden="true" />
                  <h2 className="font-serif text-2xl">Email</h2>
                </div>
                {state?.gmail?.connected ? (
                  <div className="flex items-center gap-2">
                    <span className="rounded-full bg-seal/15 px-2.5 py-1 text-xs text-seal">
                      Gmail: {state.gmail.email}
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void run(async () => labId && disconnectGmailFn({ data: { labId } }))}
                      className="text-xs text-muted hover:text-copper disabled:opacity-50"
                    >
                      Disconnect
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={busy || !labId}
                    onClick={() =>
                      void run(async () => {
                        if (!labId) return;
                        const { url } = await getGmailAuthUrlFn({
                          data: { labId, redirectUri: `${window.location.origin}/` },
                        });
                        window.location.href = url;
                      })
                    }
                    className="rounded-full border border-seal/40 bg-seal/15 px-3 py-1 text-xs font-medium text-seal transition-colors hover:bg-seal/25 disabled:opacity-50"
                  >
                    Connect Gmail (OAuth 2.0)
                  </button>
                )}
              </div>
              {state && !state.gmail?.configured ? (
                <p className="mt-2 rounded-lg border border-copper/40 bg-copper/10 px-3 py-2 text-xs text-copper">
                  Set <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> in your server environment to enable Google OAuth 2.0 real Gmail sending.
                </p>
              ) : null}
              <div className="mt-4 grid gap-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Action id" value={mailForm.actionId} onChange={(actionId) => setMailForm({ ...mailForm, actionId })} />
                  <Field label="Sender" value={mailForm.sender} onChange={(sender) => setMailForm({ ...mailForm, sender })} />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Recipient" value={mailForm.recipient} onChange={(recipient) => setMailForm({ ...mailForm, recipient })} />
                  <Field label="Intent ref (optional)" value={mailForm.intentRef} onChange={(intentRef) => setMailForm({ ...mailForm, intentRef })} />
                </div>
                <Field label="Subject" value={mailForm.subject} onChange={(subject) => setMailForm({ ...mailForm, subject })} />
                <label className="block text-sm text-muted">
                  Message
                  <textarea
                    className="mt-1 h-24 w-full rounded-xl border border-line bg-bg px-3 py-2 text-fg outline-none focus:border-seal"
                    value={mailForm.message}
                    onChange={(event) => setMailForm({ ...mailForm, message: event.target.value })}
                  />
                </label>
              </div>

              <div className="mt-4 rounded-xl border border-line bg-bg/60 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-medium text-fg">
                    <CalendarClock className="size-4 text-seal" aria-hidden="true" />
                    <span>Schedule follow-up sends (sent now + at each scheduled date &amp; time)</span>
                  </div>
                  <button
                    type="button"
                    disabled={busy || !labId}
                    onClick={() => {
                      const now = new Date(Date.now() + 60_000);
                      const yyyy = now.getFullYear();
                      const mm = String(now.getMonth() + 1).padStart(2, "0");
                      const dd = String(now.getDate()).padStart(2, "0");
                      const hh = String(now.getHours()).padStart(2, "0");
                      const min = String(now.getMinutes()).padStart(2, "0");
                      setScheduledSlots((prev) => [
                        ...prev,
                        { id: crypto.randomUUID(), date: `${yyyy}-${mm}-${dd}`, time: `${hh}:${min}` },
                      ]);
                    }}
                    className="inline-flex items-center gap-1 rounded-full border border-seal/40 bg-seal/15 px-3 py-1 text-xs font-medium text-seal transition-colors hover:bg-seal/25 disabled:opacity-50"
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    Add schedule
                  </button>
                </div>

                {scheduledSlots.length > 0 ? (
                  <ul className="mt-3 space-y-2">
                    {scheduledSlots.map((slot, idx) => (
                      <li key={slot.id} className="flex flex-wrap items-center gap-2">
                        <span className="w-6 text-xs text-muted tabular-nums">#{idx + 1}</span>
                        <input
                          type="date"
                          aria-label={`Schedule ${idx + 1} date`}
                          value={slot.date}
                          onChange={(e) =>
                            setScheduledSlots((prev) =>
                              prev.map((s) => (s.id === slot.id ? { ...s, date: e.target.value } : s)),
                            )
                          }
                          className="h-9 rounded-lg border border-line bg-surface px-2.5 text-xs text-fg outline-none focus:border-seal"
                        />
                        <input
                          type="time"
                          aria-label={`Schedule ${idx + 1} time`}
                          value={slot.time}
                          onChange={(e) =>
                            setScheduledSlots((prev) =>
                              prev.map((s) => (s.id === slot.id ? { ...s, time: e.target.value } : s)),
                            )
                          }
                          className="h-9 rounded-lg border border-line bg-surface px-2.5 text-xs text-fg outline-none focus:border-seal"
                        />
                        <button
                          type="button"
                          aria-label={`Remove schedule ${idx + 1}`}
                          onClick={() =>
                            setScheduledSlots((prev) => prev.filter((s) => s.id !== slot.id))
                          }
                          className="rounded-full p-1 text-muted transition-colors hover:bg-raised hover:text-copper"
                        >
                          <X className="size-3.5" aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-2 text-xs text-muted">
                    No follow-up times added. Click &ldquo;Add schedule&rdquo; to pick date, month, year &amp; time.
                  </p>
                )}
              </div>

              <div className="mt-4 flex flex-wrap gap-2">
                <Primary
                  disabled={busy || !labId}
                  onClick={() =>
                    void run(() => {
                      const scheduledTimes = scheduledSlots
                        .filter((s) => s.date && s.time)
                        .map((s) => new Date(`${s.date}T${s.time}`).toISOString());
                      return sendMail({ data: { ...emailBody(), scheduledTimes } });
                    })
                  }
                >
                  {scheduledSlots.length > 0 ? `Send now + schedule (${scheduledSlots.length})` : "Send email"}
                </Primary>
                <Ghost
                  disabled={busy || !labId}
                  onClick={() =>
                    void run(() => {
                      if (!labId) throw new Error("Lab is still opening.");
                      if (!mailForm.recipient && lastEmail) {
                        return sendMail({ data: { labId, ...lastEmail } });
                      }
                      return sendMail({ data: emailBody() });
                    })
                  }
                >
                  Send same email again
                </Ghost>
                <Ghost
                  disabled={busy || !labId}
                  onClick={() =>
                    void run(async () => {
                      if (!labId) return;
                      await setChaos({
                        data: { labId, dropEmailResponse: true, hideEmailVerification: true },
                      });
                      const actionId = `MAIL-BLIND-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
                      return sendMail({
                        data: { ...emailBody(actionId), intentRef: `BLIND-${actionId}` },
                      });
                    })
                  }
                >
                  Lose the response
                </Ghost>
              </div>
              <div className="mt-4 flex flex-wrap items-end gap-2">
                <Field label="Webhook event" value={eventId} onChange={setEventId} />
                <Ghost
                  disabled={busy || !labId}
                  onClick={() => void run(async () => labId && redeliver({ data: { labId, eventId } }))}
                >
                  Deliver
                </Ghost>
                <Ghost
                  disabled={busy || !labId}
                  onClick={() => void run(async () => labId && redeliver({ data: { labId, eventId } }))}
                >
                  Redeliver
                </Ghost>
              </div>
            </section>
            ) : null}
          </div>

          {waiting.length > 0 ? (
            <section className="rounded-card border border-copper bg-copper/10 p-5">
              <div className="flex items-center gap-2 text-copper">
                <TriangleAlert className="size-4" aria-hidden="true" />
                <h2 className="font-serif text-2xl text-fg">Human gate</h2>
              </div>
              <p className="mt-2 text-sm text-fg">
                These actions are not safe to retry automatically. Approval re-checks the ledger first. If verification is still blind, nothing is sent again.
              </p>
              <ul className="mt-4 flex flex-col gap-3">
                {waiting.map((action) => {
                  const prevAction = action.linkedActionId
                    ? state?.actions.find((a) => a.actionId === action.linkedActionId)
                    : undefined;
                  const prevPayment = action.linkedActionId
                    ? state?.payments.find((p) => p.actionId === action.linkedActionId)
                    : undefined;
                  const prevEmail = action.linkedActionId
                    ? state?.emails.find((e) => e.actionId === action.linkedActionId)
                    : undefined;
                  const isConfirmationHold =
                    action.decisionCode === "KEY_DRIFT" ||
                    action.decisionCode === "ITEM_RATE_MATCH" ||
                    action.decisionCode === "EMAIL_DUPLICATE_CONFIRM";

                  return (
                    <li key={action.actionId} className="rounded-xl border border-line bg-bg p-4">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <p className="font-medium">{action.actionId}</p>
                        <p className="text-sm text-copper">{action.decisionCode}</p>
                      </div>
                      <p className="mt-1 text-sm text-muted">Current request: {action.summary}</p>
                      <p className="mt-1.5 text-sm text-fg">{action.errorMessage}</p>

                      {prevAction || prevPayment || prevEmail ? (
                        <div className="mt-3 rounded-lg border border-copper/40 bg-copper/10 p-3 text-xs">
                          <p className="font-semibold tracking-wide text-copper uppercase">
                            {action.decisionCode === "EMAIL_DUPLICATE_CONFIRM"
                              ? "Previous Matching Email (Why confirmation is requested)"
                              : "Previous Matching Payment (Why confirmation is requested)"}
                          </p>
                          <dl className="mt-2 grid gap-2 sm:grid-cols-2">
                            <div>
                              <dt className="text-muted">Previous Action ID</dt>
                              <dd className="font-medium text-fg">{prevAction?.actionId ?? prevPayment?.actionId ?? prevEmail?.actionId}</dd>
                            </div>
                            <div>
                              <dt className="text-muted">Previous Status</dt>
                              <dd className="font-medium text-fg">{prevAction?.status ?? "COMPLETED"}</dd>
                            </div>
                            {prevEmail ? (
                              <>
                                <div>
                                  <dt className="text-muted">Sender → Recipient</dt>
                                  <dd className="font-medium text-fg">
                                    {prevEmail.sender || "agent@actonce.local"} → {prevEmail.recipient}
                                  </dd>
                                </div>
                                <div>
                                  <dt className="text-muted">Previous Subject</dt>
                                  <dd className="font-medium text-fg">{prevEmail.subject}</dd>
                                </div>
                              </>
                            ) : prevPayment ? (
                              <>
                                <div>
                                  <dt className="text-muted">Previous Item / Description</dt>
                                  <dd className="font-medium text-fg">{prevPayment.description || "—"}</dd>
                                </div>
                                <div>
                                  <dt className="text-muted">Previous Amount &amp; Recipient</dt>
                                  <dd className="font-medium text-fg tabular-nums">
                                    {rupee(prevPayment.amountPaise)} · {prevPayment.recipient}
                                  </dd>
                                </div>
                              </>
                            ) : (
                              <div className="sm:col-span-2">
                                <dt className="text-muted">Previous Summary</dt>
                                <dd className="font-medium text-fg">{prevAction?.summary}</dd>
                              </div>
                            )}
                            <div>
                              <dt className="text-muted">Previous Time</dt>
                              <dd className="text-fg tabular-nums">
                                {clock(prevEmail?.createdAt ?? prevPayment?.createdAt ?? prevAction?.updatedAt ?? "")}
                              </dd>
                            </div>
                          </dl>
                        </div>
                      ) : null}

                      <div className="mt-3 flex flex-wrap gap-2">
                        {isConfirmationHold ? (
                          <>
                            <Primary
                              disabled={busy}
                              onClick={() => void run(async () => labId && releaseAction({ data: { labId, actionId: action.actionId } }))}
                            >
                              {action.decisionCode === "EMAIL_DUPLICATE_CONFIRM"
                                ? "Continue"
                                : action.decisionCode === "ITEM_RATE_MATCH"
                                  ? "Approve & Complete Payment"
                                  : "Release as new intent"}
                            </Primary>
                            <Ghost
                              disabled={busy}
                              onClick={() => void run(async () => labId && bindAction({ data: { labId, actionId: action.actionId } }))}
                            >
                              {action.decisionCode === "EMAIL_DUPLICATE_CONFIRM" ? "Block" : "Block as duplicate"}
                            </Ghost>
                          </>
                        ) : (
                          <Primary
                            disabled={busy}
                            onClick={() => void run(async () => labId && retryAction({ data: { labId, actionId: action.actionId } }))}
                          >
                            Re-verify and retry
                          </Primary>
                        )}
                        <Ghost
                          disabled={busy}
                          onClick={() => void run(async () => labId && completeAction({ data: { labId, actionId: action.actionId } }))}
                        >
                          Mark already completed
                        </Ghost>
                        <Ghost
                          disabled={busy}
                          onClick={() => void run(async () => labId && cancelActionFn({ data: { labId, actionId: action.actionId } }))}
                        >
                          Cancel action
                        </Ghost>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}

          <div className="grid gap-4 lg:grid-cols-3">
            <Panel title={`Action history (${filteredActions.length})`}>
              <div className="mb-3 flex flex-col gap-2">
                <input
                  type="text"
                  placeholder="Search id or summary…"
                  value={actionSearch}
                  onChange={(e) => setActionSearch(e.target.value)}
                  className="h-9 w-full rounded-xl border border-line bg-bg px-3 text-xs text-fg placeholder:text-muted outline-none focus:border-seal"
                />
                <div className="flex flex-wrap gap-1.5">
                  {(["ALL", "COMPLETED", "AWAITING_APPROVAL", "FAILED"] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setActionFilter(f)}
                      className={`rounded-full px-2.5 py-0.5 text-[11px] transition-colors ${actionFilter === f ? "bg-seal text-ink font-medium" : "bg-raised text-muted hover:text-fg"}`}
                    >
                      {f === "AWAITING_APPROVAL" ? "Approval" : f === "ALL" ? "All" : f === "COMPLETED" ? "Done" : "Failed"}
                    </button>
                  ))}
                </div>
              </div>
              {state && filteredActions.length === 0 ? <Empty>No matching actions.</Empty> : null}
              <ul className="scroll-thin flex max-h-72 flex-col gap-2 overflow-y-auto pr-1">
                {filteredActions.map((action) => (
                  <li key={action.actionId} className="rounded-xl border border-line px-3 py-2 transition-colors hover:border-muted/60">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium">{action.actionId}</span>
                      <span className={`shrink-0 rounded-full px-2 py-1 text-xs ${tone(action.status)}`}>{action.status}</span>
                    </div>
                    <p className="mt-1 truncate text-sm text-muted">{action.summary}</p>
                    <p className="text-xs text-muted tabular-nums">
                      {action.actionType} · retry {action.retryCount} · {clock(action.updatedAt)}
                    </p>
                  </li>
                ))}
              </ul>
            </Panel>
            <Panel title={`Payment ledger (${state?.payments.length ?? 0})`}>
              {state && state.payments.length === 0 ? <Empty>No debits.</Empty> : null}
              <ul className="scroll-thin flex max-h-80 flex-col gap-2 overflow-y-auto pr-1">
                {(state?.payments ?? []).map((payment) => (
                  <li
                    key={payment.id}
                    className={`rounded-xl border px-3 py-2 transition-colors ${payment.unprotected ? "border-copper bg-copper/5" : "border-line hover:border-muted/60"}`}
                  >
                    <div className="flex justify-between gap-2 text-sm tabular-nums">
                      <span>{payment.recipient}</span>
                      <span>{rupee(payment.amountPaise)}</span>
                    </div>
                    <p className="text-xs text-muted">
                      {payment.id} · {payment.actionId}
                      {payment.unprotected ? " · unsealed" : ""}
                    </p>
                  </li>
                ))}
              </ul>
            </Panel>
            <Panel title={`Email outbox (${state?.emails.length ?? 0})`}>
              {state && state.emails.length === 0 ? <Empty>Nothing sent.</Empty> : null}
              <ul className="scroll-thin flex max-h-56 flex-col gap-2 overflow-y-auto pr-1">
                {(state?.emails ?? []).map((email) => (
                  <li key={email.id} className="rounded-xl border border-line px-3 py-2 transition-colors hover:border-muted/60">
                    <p className="truncate text-sm">{email.subject}</p>
                    <p className="truncate text-xs text-muted">
                      {email.recipient} · {email.actionId}
                      {email.gmailMessageId ? ` · gmail:${email.gmailMessageId}` : ""}
                    </p>
                  </li>
                ))}
              </ul>
              {(state?.scheduledEmails?.length ?? 0) > 0 ? (
                <div className="mt-4 border-t border-line pt-3">
                  <p className="mb-2 flex items-center gap-1.5 text-xs font-medium tracking-wide text-muted uppercase">
                    <CalendarClock className="size-3.5 text-seal" aria-hidden="true" />
                    Scheduled sends ({state?.scheduledEmails.length})
                  </p>
                  <ul className="scroll-thin flex max-h-40 flex-col gap-2 overflow-y-auto pr-1">
                    {state?.scheduledEmails.map((item) => (
                      <li key={item.id} className="rounded-xl border border-line bg-bg/60 px-3 py-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-fg">{item.recipient}</span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] ${
                              item.status === "SENT"
                                ? "bg-seal/15 text-seal"
                                : item.status === "CANCELLED"
                                  ? "bg-raised text-muted"
                                  : "bg-copper/15 text-copper"
                            }`}
                          >
                            {item.status}
                          </span>
                        </div>
                        <p className="mt-0.5 truncate text-muted">{item.subject}</p>
                        <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-muted tabular-nums">
                          <span>{new Date(item.scheduledFor).toLocaleString()}</span>
                          {item.status === "SCHEDULED" ? (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  const nextTime = window.prompt(
                                    "Enter new scheduled date & time (YYYY-MM-DD HH:MM):",
                                    new Date(item.scheduledFor).toISOString().slice(0, 16).replace("T", " "),
                                  );
                                  if (!nextTime) return;
                                  const parsed = new Date(nextTime.replace(" ", "T"));
                                  if (Number.isNaN(parsed.getTime())) return;
                                  void run(async () =>
                                    labId &&
                                    editScheduledEmailFn({
                                      data: { labId, scheduleId: item.id, scheduledFor: parsed.toISOString() },
                                    }),
                                  );
                                }}
                                className="text-seal hover:underline disabled:opacity-50"
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  void run(async () => labId && cancelScheduledEmailFn({ data: { labId, scheduleId: item.id } }))
                                }
                                className="text-copper hover:underline disabled:opacity-50"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </Panel>
          </div>

          <section className="rounded-card border border-line bg-surface p-5">
            <div className="flex items-center gap-2">
              <Ban className="size-4 text-muted" aria-hidden="true" />
              <h2 className="font-serif text-2xl">Flight recorder</h2>
            </div>
            <ol className="scroll-thin mt-4 flex max-h-80 flex-col gap-2 overflow-auto pr-1">
              {(state?.logs ?? []).map((entry) => (
                <li key={entry.id} className="grid grid-cols-[4.5rem_1fr] gap-3 text-sm">
                  <time className="text-muted">{clock(entry.createdAt)}</time>
                  <p>
                    <span className={entry.level === "info" ? "text-seal" : "text-copper"}>{entry.stage}</span>
                    <span className="text-muted"> · {entry.actionId}</span>
                    <span className="block text-fg">{entry.message}</span>
                  </p>
                </li>
              ))}
              {state && state.logs.length === 0 ? <Empty>The recorder is quiet.</Empty> : null}
            </ol>
          </section>
        </div>
      </section>
      )}
    </main>
  );
}

function Issue({ icon, title, body }: { icon: ReactNode; title: string; body: string }) {
  return (
    <article className="rounded-card border border-line bg-surface/80 p-4">
      <div className="flex items-center gap-2 text-copper">
        {icon}
        <h2 className="text-sm font-medium tracking-wide text-fg uppercase">{title}</h2>
      </div>
      <p className="mt-2 text-sm text-muted">{body}</p>
    </article>
  );
}

function Meter({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-bg px-2 py-2">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-1 text-sm text-fg">{value}</dd>
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <label className="block text-sm text-muted" htmlFor={id}>
      {label}
      <input
        id={id}
        className="mt-1 h-11 w-full rounded-xl border border-line bg-bg px-3 text-fg outline-none focus:border-seal"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function Toggle({
  label,
  on,
  disabled,
  onChange,
}: {
  label: string;
  on: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className="flex h-11 items-center justify-between gap-3 rounded-xl border border-line bg-bg px-3 text-left text-sm text-fg disabled:opacity-50"
    >
      <span>{label}</span>
      <span className={`relative h-6 w-11 shrink-0 rounded-full ${on ? "bg-seal" : "bg-line"}`}>
        <span className={`absolute top-0.5 size-5 rounded-full bg-fg transition-transform ${on ? "translate-x-5" : "translate-x-0.5"}`} />
      </span>
    </button>
  );
}

function Primary({
  children,
  onClick,
  disabled,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="h-11 rounded-full bg-seal px-4 text-sm font-medium text-ink transition-opacity hover:opacity-90 disabled:opacity-50"
    >
      {children}
    </button>
  );
}

function Ghost({
  children,
  onClick,
  disabled,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="h-11 rounded-full border border-line px-4 text-sm text-fg transition-colors hover:border-muted hover:bg-raised/60 disabled:opacity-50"
    >
      {children}
    </button>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-card border border-line bg-surface p-4">
      <h2 className="font-serif text-xl">{title}</h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted">{children}</p>;
}
