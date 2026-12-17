CREATE TABLE sources (
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('rss', 'email')),
  address text NOT NULL,
  title text NOT NULL,
  auto_inbox boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, kind, address)
);

ALTER TABLE items
  ADD COLUMN kind text NOT NULL DEFAULT 'web' CHECK (kind IN ('web','rss','email','pdf','epub')),
  ADD COLUMN source_id uuid,
  ADD COLUMN external_id text,
  ADD FOREIGN KEY (tenant_id, source_id) REFERENCES sources ON DELETE SET NULL (source_id),
  ADD UNIQUE (tenant_id, source_id, external_id);
