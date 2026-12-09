-- ActOnce ledger. Rows are scoped by a random lab capability id, not an account.
create table if not exists labs (
  id text primary key,
  balance_paise integer not null default 1000000,
  drift_mode text not null default 'guard' check (drift_mode in ('off', 'advise', 'guard')),
  drift_window_sec integer not null default 90 check (drift_window_sec between 15 and 600),
  single_cap_paise integer not null default 800000 check (single_cap_paise > 0),
  drop_payment_response boolean not null default false,
  drop_email_response boolean not null default false,
  fail_payment_before boolean not null default false,
  hide_email_verification boolean not null default false,
  saved_paise integer not null default 0,
  emails_prevented integer not null default 0,
  drifts_caught integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists actions (
  lab_id text not null references labs (id),
  action_id text not null,
  action_type text not null check (action_type in ('PAYMENT', 'EMAIL')),
  payload_hash text not null,
  payload_json text not null,
  intent_fp text not null,
  status text not null check (
    status in (
      'PENDING',
      'COMPLETED',
      'FAILED',
      'UNKNOWN',
      'AWAITING_APPROVAL',
      'CANCELLED'
    )
  ),
  result_json text,
  error_message text,
  retry_count integer not null default 0 check (retry_count >= 0),
  decision_code text,
  linked_action_id text,
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (lab_id, action_id)
);

create index if not exists actions_intent_idx
  on actions (lab_id, intent_fp, created_at desc);

create index if not exists actions_status_idx
  on actions (lab_id, status, updated_at desc);

create table if not exists execution_logs (
  id bigserial primary key,
  lab_id text not null,
  action_id text not null,
  action_type text not null,
  stage text not null,
  level text not null check (level in ('info', 'warn', 'error')),
  message text not null,
  created_at timestamptz not null default now()
);

create index if not exists execution_logs_lab_idx
  on execution_logs (lab_id, id desc);

create table if not exists payments (
  id text primary key,
  lab_id text not null,
  action_id text not null,
  amount_paise integer not null check (amount_paise > 0),
  currency text not null,
  recipient text not null,
  description text not null,
  status text not null,
  created_at timestamptz not null default now()
);

create index if not exists payments_lab_idx
  on payments (lab_id, created_at desc);

create table if not exists emails (
  id text primary key,
  lab_id text not null,
  action_id text not null,
  recipient text not null,
  subject text not null,
  message text not null,
  status text not null,
  created_at timestamptz not null default now()
);

create index if not exists emails_lab_idx
  on emails (lab_id, created_at desc);

create table if not exists inbound_events (
  lab_id text not null,
  event_id text not null,
  delivery integer not null check (delivery > 0),
  action_id text not null,
  outcome text not null,
  created_at timestamptz not null default now(),
  primary key (lab_id, event_id, delivery)
);
