CREATE TABLE inbound_email_aliases (
  tenant_id uuid PRIMARY KEY REFERENCES tenants ON DELETE CASCADE,
  local_part text NOT NULL UNIQUE CHECK (local_part ~ '^snatch-[0-9a-f]{36}$')
);

CREATE TABLE mailgun_deliveries (
  token_hash text PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE INDEX mailgun_deliveries_expiry ON mailgun_deliveries (expires_at);
