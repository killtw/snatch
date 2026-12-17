CREATE TABLE ebooks (
  tenant_id uuid NOT NULL,
  item_id uuid NOT NULL,
  filename text NOT NULL,
  byte_length integer NOT NULL CHECK (byte_length > 0),
  author text,
  page_count integer CHECK (page_count > 0),
  page integer CHECK (page > 0),
  cfi text,
  cover_type text CHECK (cover_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
  PRIMARY KEY (tenant_id, item_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items ON DELETE CASCADE,
  CHECK (page IS NULL OR (cfi IS NULL AND page <= page_count))
);

CREATE TABLE ebook_jobs (
  tenant_id uuid NOT NULL,
  item_id uuid NOT NULL,
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_until timestamptz,
  PRIMARY KEY (tenant_id, item_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES ebooks ON DELETE CASCADE,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);

CREATE INDEX ebook_jobs_schedule ON ebook_jobs (available_at, tenant_id, item_id);
