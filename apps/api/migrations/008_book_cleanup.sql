CREATE TABLE book_cleanup_jobs (
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
  item_id uuid NOT NULL,
  available_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, item_id)
);
CREATE INDEX book_cleanup_schedule ON book_cleanup_jobs (available_at);
