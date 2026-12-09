import { pool } from './db.js';

const SQL = `
CREATE TABLE IF NOT EXISTS tenants (
  id              SERIAL PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  -- host the loader and collector are served on, e.g. t.klient.sk
  collector_host  TEXT NOT NULL UNIQUE,
  -- browser origins allowed to POST /e, comma separated, e.g. https://klient.sk,https://www.klient.sk
  allowed_origins TEXT NOT NULL DEFAULT '',
  -- cookie scope shared by the site and the collector, e.g. .klient.sk
  cookie_domain   TEXT,
  active          BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS destinations (
  id          SERIAL PRIMARY KEY,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('meta','ga4')),
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  -- kind-specific settings; meta: {dataset_id, access_token, test_event_code}
  --                        ga4:  {measurement_id, api_secret}
  settings    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS destinations_tenant_idx ON destinations(tenant_id);

CREATE TABLE IF NOT EXISTS events (
  id              BIGSERIAL PRIMARY KEY,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  destination_id  INTEGER NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
  event_name      TEXT NOT NULL,
  event_id        TEXT,
  payload         JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','sending','sent','dead')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS events_claim_idx
  ON events(status, next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS events_stale_idx ON events(status, created_at) WHERE status = 'sending';
CREATE INDEX IF NOT EXISTS events_tenant_created_idx ON events(tenant_id, created_at DESC);

-- How the tenant's site asks for consent. Delivered inside px.js, so it applies
-- even to pages the site serves from a full-page cache.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS consent_mode TEXT NOT NULL DEFAULT 'none';
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS consent_prefix TEXT NOT NULL DEFAULT 'cmplz_';

-- Path of the nowera-capi cookie keeper on the client's own site, also delivered
-- inside px.js so pages from a long-lived page cache use it too. The default fills
-- the existing tenants, which all run the WordPress plugin that ships it.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS keep_path TEXT DEFAULT '/wp-content/plugins/nowera-capi/keep.php';

-- Destinations that must not receive the same logical event twice (GA4 has no
-- deduplication of its own) get a key here; Meta wants both legs and leaves it NULL.
ALTER TABLE events ADD COLUMN IF NOT EXISTS dedupe_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS events_dedupe_idx
  ON events(destination_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

-- Each tenant signs its server events with its own key. Until a tenant is moved
-- to it (legacy_ingest = FALSE), the shared INGEST_SECRET and signatures without
-- a timestamp stay accepted, so existing sites keep working through the switch.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS ingest_secret TEXT;
-- The key before the last rotation, still accepted until someone revokes it, so
-- rotating does not drop the site's events while its plugin is being updated.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS ingest_secret_prev TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS legacy_ingest BOOLEAN NOT NULL DEFAULT TRUE;
-- Events the browser may not report on its own, comma separated (e.g. Purchase):
-- the site's server sends them signed, so a forged browser request cannot.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS server_only_events TEXT NOT NULL DEFAULT '';

-- One row per event the gateway accepted, whatever it was forwarded to: what the
-- dashboard counts and measures. Flags only, no personal data; kept 90 days.
CREATE TABLE IF NOT EXISTS received (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  event_name  TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('browser','server')),
  consent     TEXT CHECK (consent IN ('marketing','statistics')),
  has_em      BOOLEAN NOT NULL DEFAULT FALSE,
  has_ph      BOOLEAN NOT NULL DEFAULT FALSE,
  has_ext     BOOLEAN NOT NULL DEFAULT FALSE,
  has_fbp     BOOLEAN NOT NULL DEFAULT FALSE,
  has_fbc     BOOLEAN NOT NULL DEFAULT FALSE,
  has_ip      BOOLEAN NOT NULL DEFAULT FALSE,
  has_country BOOLEAN NOT NULL DEFAULT FALSE,
  value       NUMERIC,
  currency    TEXT
);
CREATE INDEX IF NOT EXISTS received_tenant_time_idx ON received(tenant_id, created_at DESC);
-- The shop's own order list, reported by the plugin (POST /r), to prove which
-- orders produced a delivered Purchase and why the others did not.
CREATE TABLE IF NOT EXISTS order_audit (
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id      TEXT NOT NULL,
  day           DATE NOT NULL,
  created_at    TIMESTAMPTZ,
  paid_at       TIMESTAMPTZ,
  status        TEXT NOT NULL,
  total         NUMERIC(14,2),
  currency      TEXT,
  ready         BOOLEAN NOT NULL DEFAULT FALSE,
  consent       TEXT NOT NULL DEFAULT '',
  has_ctx       BOOLEAN NOT NULL DEFAULT FALSE,
  purchase_sent BOOLEAN NOT NULL DEFAULT FALSE,
  thankyou      BOOLEAN NOT NULL DEFAULT FALSE,
  via           TEXT NOT NULL DEFAULT '',
  reported_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, order_id)
);
CREATE INDEX IF NOT EXISTS order_audit_day_idx ON order_audit(tenant_id, day);
CREATE TABLE IF NOT EXISTS audit_snapshots (
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  day          DATE NOT NULL,
  orders       INTEGER NOT NULL DEFAULT 0,
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, day)
);
-- From plugin 1.3 the list says what each order is (goods, a booking, a gift
-- card, a subscription), which events stand for it and how its money splits;
-- the reports read it, so it is kept longer than the completeness view needs.
ALTER TABLE order_audit ADD COLUMN IF NOT EXISTS kind TEXT;
ALTER TABLE order_audit ADD COLUMN IF NOT EXISTS expect JSONB;
ALTER TABLE order_audit ADD COLUMN IF NOT EXISTS goods NUMERIC(14,2);
ALTER TABLE order_audit ADD COLUMN IF NOT EXISTS tender NUMERIC(14,2);
ALTER TABLE order_audit ADD COLUMN IF NOT EXISTS refunded NUMERIC(14,2);
ALTER TABLE order_audit ADD COLUMN IF NOT EXISTS parts JSONB;
ALTER TABLE order_audit ADD COLUMN IF NOT EXISTS bookings INTEGER;
-- Bookings as the site's booking plugin holds them, those entered by staff
-- included. No contact data: what was booked, when, its state and price.
CREATE TABLE IF NOT EXISTS booking_ledger (
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  booking_id  TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT 'web',
  type        TEXT NOT NULL DEFAULT 'appointment',
  item        TEXT,
  name        TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'unknown',
  created_at  TIMESTAMPTZ,
  starts_at   TIMESTAMPTZ,
  price       NUMERIC(14,2),
  currency    TEXT,
  order_id    TEXT,
  day         DATE NOT NULL,
  reported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, booking_id)
);
CREATE INDEX IF NOT EXISTS booking_ledger_day_idx ON booking_ledger(tenant_id, day);
CREATE INDEX IF NOT EXISTS booking_ledger_order_idx ON booking_ledger(tenant_id, order_id);
-- A report key of the client's own: opens the reports API for this client only.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS report_key_hash TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS report_key_at TIMESTAMPTZ;
-- The gateway can run the site's WP-Cron itself (pages served from a cache never do).
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS cron_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS cron_url TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS cron_last_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS cron_last_ok BOOLEAN;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS cron_ok_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS cron_last_status TEXT;
-- What the plugin last said about the site's scheduler (sent with the order list).
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS cron_report JSONB;
-- When the site started running its current plugin version (the order audit's grace period).
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS plugin_version_since TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS received_purchase_idx ON received(tenant_id, event_id) WHERE event_name = 'Purchase';
CREATE INDEX IF NOT EXISTS events_purchase_idx ON events(tenant_id, event_id) WHERE event_name = 'Purchase';
-- The no_events alert counts every tenant's events of the last two weeks by time.
CREATE INDEX IF NOT EXISTS received_time_idx ON received(created_at);

-- What happened to requests that never became events: crawlers, floods, browser
-- copies of server-only events. Per tenant and day.
CREATE TABLE IF NOT EXISTS daily_counters (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  day       DATE NOT NULL,
  name      TEXT NOT NULL,
  count     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, day, name)
);

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS first_event_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS last_event_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS plugin_version TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS plugin_seen_at TIMESTAMPTZ;
-- Hours without an event before the no_events alert; NULL = derived from the client's traffic.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS quiet_alert_hours NUMERIC(4,1);

-- The destination's last answer, for the event detail in the dashboard, and when
-- a worker took the row, so a crashed worker's rows are recovered by that time.
ALTER TABLE events ADD COLUMN IF NOT EXISTS response TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE events ADD COLUMN IF NOT EXISTS source TEXT;
CREATE INDEX IF NOT EXISTS events_tenant_event_id_idx ON events(tenant_id, event_id);

-- Dashboard-wide settings, e.g. where alerts go and which rules are on.
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A problem the gateway noticed, open until the condition clears. One open row
-- per tenant, rule and subject (e.g. which destination).
CREATE TABLE IF NOT EXISTS alerts (
  id                   BIGSERIAL PRIMARY KEY,
  tenant_id            INTEGER REFERENCES tenants(id) ON DELETE CASCADE,
  rule                 TEXT NOT NULL,
  subject              TEXT NOT NULL DEFAULT '',
  message              TEXT NOT NULL,
  opened_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at          TIMESTAMPTZ,
  notified_at          TIMESTAMPTZ,
  resolved_notified_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS alerts_open_idx ON alerts(tenant_id, rule, subject) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS alerts_opened_idx ON alerts(opened_at DESC);

CREATE TABLE IF NOT EXISTS admin_users (
  id            SERIAL PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);

-- Two-factor sign-in (TOTP): the active secret, one being set up, and the last
-- step used so a code cannot be replayed.
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_secret TEXT;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_pending TEXT;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT NOT NULL DEFAULT 0;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;

-- Stripe webhooks, for a site we cannot change: its Checkout payments reach us
-- even when the buyer never returns to the thank-you page. The endpoint's
-- signing secret, sealed like every other secret.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_webhook_secret TEXT;

-- One row per paid Checkout session. It waits until the browser's own Purchase
-- had time to arrive, then is either matched to it (nothing is sent) or sent as
-- a server Purchase with the consent and identifiers of the buyer's earlier
-- visit. No plaintext contact data: the email is kept hashed, for that match.
CREATE TABLE IF NOT EXISTS stripe_payments (
  id               BIGSERIAL PRIMARY KEY,
  tenant_id        INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id       TEXT NOT NULL,
  stripe_event_id  TEXT,
  livemode         BOOLEAN NOT NULL DEFAULT TRUE,
  email_hash       TEXT,
  value            NUMERIC NOT NULL,
  currency         TEXT NOT NULL,
  order_ref        TEXT,
  paid_at          TIMESTAMPTZ NOT NULL,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  due_at           TIMESTAMPTZ NOT NULL,
  status           TEXT NOT NULL DEFAULT 'waiting'
                   CHECK (status IN ('waiting','matched','sent','no_consent','no_visit','ambiguous','test')),
  matched_event_id TEXT,
  sent_event_id    TEXT,
  decided_at       TIMESTAMPTZ,
  UNIQUE (tenant_id, session_id)
);
CREATE INDEX IF NOT EXISTS stripe_payments_due_idx ON stripe_payments(due_at) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS stripe_payments_tenant_idx ON stripe_payments(tenant_id, received_at DESC);
-- A browser Purchase stands for one payment only.
CREATE UNIQUE INDEX IF NOT EXISTS stripe_payments_matched_idx
  ON stripe_payments(tenant_id, matched_event_id) WHERE matched_event_id IS NOT NULL;

-- What the buyer's browser said during the visit, for tenants with Stripe on:
-- one row per browser event that carried a hashed email. The Stripe matcher
-- reads it to find the browser's own Purchase (then nothing is sent) or, when the
-- buyer never came back, the consent and identifiers to send one with. Only
-- hashed contact data; kept 7 days.
CREATE TABLE IF NOT EXISTS browser_contexts (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  email_hash  TEXT NOT NULL,
  event_name  TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  value       NUMERIC,
  currency    TEXT,
  consent     JSONB,
  snapshot    JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS browser_contexts_lookup_idx ON browser_contexts(tenant_id, email_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS browser_contexts_time_idx ON browser_contexts(created_at);

-- OpenAI Ads joins Meta and GA4 as a kind of destination.
ALTER TABLE destinations DROP CONSTRAINT IF EXISTS destinations_kind_check;
ALTER TABLE destinations ADD CONSTRAINT destinations_kind_check CHECK (kind IN ('meta','ga4','openai'));

-- The country a phone number without its international prefix belongs to, for a
-- site whose forms send no country (no WooCommerce): only the calling code is
-- taken from it, it is never sent as the visitor's country. NULL = none. Filled
-- once from the collector host's domain when the column is created (.sk, .cz,
-- .pl); afterwards only the settings form changes it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = current_schema() AND table_name = 'tenants' AND column_name = 'default_country') THEN
    ALTER TABLE tenants ADD COLUMN default_country TEXT;
    UPDATE tenants SET default_country = CASE
      WHEN lower(collector_host) LIKE '%.sk' THEN 'SK'
      WHEN lower(collector_host) LIKE '%.cz' THEN 'CZ'
      WHEN lower(collector_host) LIKE '%.pl' THEN 'PL'
    END;
  END IF;
END $$;

-- Who changed what in the dashboard.
CREATE TABLE IF NOT EXISTS admin_audit (
  id      BIGSERIAL PRIMARY KEY,
  at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id INTEGER,
  email   TEXT,
  action  TEXT NOT NULL,
  target  TEXT
);
CREATE INDEX IF NOT EXISTS admin_audit_at_idx ON admin_audit(at DESC);

-- Whether the leg allowed statistics (NULL: it carried no consent). The consent
-- column above keeps only the strongest one, so marketing without statistics
-- reads "marketing"; the purchase audit needs to know GA4 was not owed.
ALTER TABLE received ADD COLUMN IF NOT EXISTS statistics BOOLEAN;
`;

const r = await pool.query(SQL);
console.log('migrations applied');
await pool.end();
