CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE TABLE tenants (
  tenant_id uuid PRIMARY KEY
);

CREATE TABLE users (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL
);

CREATE TABLE tenant_members (
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE single_user_admin (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_members
);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_members ON DELETE CASCADE
);

CREATE TABLE personal_access_tokens (
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
  id uuid NOT NULL,
  name text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('read_only', 'read_write')),
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE items (
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
  id uuid NOT NULL,
  url text NOT NULL,
  title text NOT NULL,
  location text NOT NULL DEFAULT 'inbox' CHECK (location IN ('inbox', 'later', 'archive', 'feed')),
  is_read boolean NOT NULL DEFAULT false,
  tags text[] NOT NULL DEFAULT '{}',
  progress double precision NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 1),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'blocked')),
  html text NOT NULL DEFAULT '',
  markdown text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  search_document tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple'::regconfig, title), 'A') ||
    to_tsvector('simple'::regconfig, left(markdown, 100000))
  ) STORED,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX items_tenant_created ON items (tenant_id, created_at DESC, id DESC);
CREATE INDEX items_tags ON items USING gin (tags);
CREATE INDEX items_document ON items USING gin (search_document);
CREATE INDEX items_title_trgm ON items USING gin (lower(title) public.gin_trgm_ops);
CREATE INDEX items_markdown_trgm ON items USING gin (lower(markdown) public.gin_trgm_ops);

CREATE TABLE ingestion_jobs (
  tenant_id uuid NOT NULL,
  item_id uuid NOT NULL,
  browser_only boolean NOT NULL,
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_until timestamptz,
  PRIMARY KEY (tenant_id, item_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items ON DELETE CASCADE,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);

CREATE INDEX ingestion_jobs_schedule ON ingestion_jobs (available_at, lease_until);
