CREATE TABLE rss_polls (
  tenant_id uuid NOT NULL,
  source_id uuid NOT NULL,
  available_at timestamptz NOT NULL DEFAULT now(),
  failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 12),
  validator_url text,
  etag text,
  last_modified text,
  lease_token uuid,
  lease_until timestamptz,
  PRIMARY KEY (tenant_id, source_id),
  FOREIGN KEY (tenant_id, source_id) REFERENCES sources ON DELETE CASCADE,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  CHECK ((validator_url IS NULL) = (etag IS NULL AND last_modified IS NULL))
);

CREATE INDEX rss_polls_schedule ON rss_polls (available_at, tenant_id, source_id);
