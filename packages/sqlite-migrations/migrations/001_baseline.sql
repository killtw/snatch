-- Fresh SQLite schema. The migration runner enables foreign_keys and registers random_uuid().

CREATE TABLE tenants (
  tenant_id TEXT PRIMARY KEY
) STRICT;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL
) STRICT;

CREATE TABLE tenant_members (
  tenant_id TEXT NOT NULL REFERENCES tenants ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY (tenant_id, user_id)
) STRICT;

CREATE TABLE single_user_admin (
  singleton INTEGER PRIMARY KEY DEFAULT 1 CHECK (singleton = 1),
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_members
) STRICT, WITHOUT ROWID;

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_members ON DELETE CASCADE
) STRICT;

CREATE TABLE personal_access_tokens (
  tenant_id TEXT NOT NULL REFERENCES tenants ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('read_only', 'read_write')),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z','now')),
  PRIMARY KEY (tenant_id, id)
) STRICT;

CREATE TABLE sources (
  tenant_id TEXT NOT NULL REFERENCES tenants ON DELETE CASCADE,
  id TEXT NOT NULL DEFAULT (random_uuid()),
  kind TEXT NOT NULL CHECK (kind IN ('rss', 'email')),
  address TEXT NOT NULL,
  title TEXT NOT NULL,
  auto_inbox INTEGER NOT NULL DEFAULT 0 CHECK (auto_inbox IN (0, 1)),
  title_is_custom INTEGER NOT NULL DEFAULT 0 CHECK (title_is_custom IN (0, 1)),
  fetch_full_content INTEGER NOT NULL DEFAULT 0 CHECK (fetch_full_content IN (0, 1)),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, kind, address)
) STRICT;

CREATE TABLE items (
  tenant_id TEXT NOT NULL REFERENCES tenants ON DELETE CASCADE,
  id TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT 'inbox' CHECK (location IN ('inbox', 'later', 'archive', 'feed')),
  is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags) AND json_type(tags) = 'array'),
  progress REAL NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 1),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'blocked')),
  html TEXT NOT NULL DEFAULT '',
  markdown TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z','now')),
  kind TEXT NOT NULL DEFAULT 'web' CHECK (kind IN ('web', 'rss', 'email', 'pdf', 'epub')),
  source_id TEXT,
  external_id TEXT,
  published_at TEXT,
  full_html TEXT NOT NULL DEFAULT '',
  full_markdown TEXT NOT NULL DEFAULT '',
  full_content_status TEXT CHECK (full_content_status IN ('pending', 'ready', 'blocked')),
  has_full_markdown INTEGER AS (trim(full_markdown, char(9, 10, 11, 12, 13, 32)) <> '') VIRTUAL,
  ai_markdown TEXT AS (
    CASE WHEN full_content_status = 'ready' AND has_full_markdown THEN full_markdown ELSE markdown END
  ) VIRTUAL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, source_id) REFERENCES sources,
  UNIQUE (tenant_id, source_id, external_id)
) STRICT;

CREATE INDEX items_publication_order ON items (tenant_id, COALESCE(published_at, created_at) DESC, id DESC);
CREATE INDEX items_inbox_unread ON items (tenant_id, COALESCE(published_at, created_at) DESC, id DESC)
  WHERE NOT is_read AND location IN ('inbox', 'feed');

-- SQLite cannot set only source_id to NULL as part of the composite foreign key action.
CREATE TRIGGER items_on_source_delete BEFORE DELETE ON sources
BEGIN
  UPDATE items SET source_id = NULL
  WHERE tenant_id = OLD.tenant_id AND source_id = OLD.id
    AND EXISTS (SELECT 1 FROM tenants WHERE tenant_id = OLD.tenant_id);
END;

CREATE TABLE ingestion_jobs (
  tenant_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  browser_only INTEGER NOT NULL CHECK (browser_only IN (0, 1)),
  available_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z','now')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until TEXT,
  PRIMARY KEY (tenant_id, item_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items ON DELETE CASCADE,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
) STRICT;

CREATE INDEX ingestion_jobs_schedule ON ingestion_jobs (available_at, lease_until);

CREATE TABLE rss_polls (
  tenant_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  available_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z','now')),
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 12),
  validator_url TEXT,
  etag TEXT,
  last_modified TEXT,
  lease_token TEXT,
  lease_until TEXT,
  PRIMARY KEY (tenant_id, source_id),
  FOREIGN KEY (tenant_id, source_id) REFERENCES sources ON DELETE CASCADE,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  CHECK ((validator_url IS NULL) = (etag IS NULL AND last_modified IS NULL))
) STRICT;

CREATE INDEX rss_polls_schedule ON rss_polls (available_at, tenant_id, source_id);

CREATE TABLE inbound_email_aliases (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants ON DELETE CASCADE,
  local_part TEXT NOT NULL UNIQUE CHECK (
    length(CAST(local_part AS BLOB)) = 43 AND substr(local_part, 1, 7) = 'snatch-'
    AND substr(local_part, 8) NOT GLOB '*[^0-9a-f]*'
  )
) STRICT;

CREATE TABLE mailgun_deliveries (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants ON DELETE CASCADE,
  expires_at TEXT NOT NULL
) STRICT;

CREATE INDEX mailgun_deliveries_expiry ON mailgun_deliveries (expires_at);

CREATE TABLE ebooks (
  tenant_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length > 0),
  author TEXT,
  page_count INTEGER CHECK (page_count > 0),
  page INTEGER CHECK (page > 0),
  cfi TEXT,
  cover_type TEXT CHECK (cover_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
  PRIMARY KEY (tenant_id, item_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items ON DELETE CASCADE,
  CHECK (page IS NULL OR (cfi IS NULL AND page <= page_count))
) STRICT;

CREATE TABLE ebook_jobs (
  tenant_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  available_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z','now')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until TEXT,
  PRIMARY KEY (tenant_id, item_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES ebooks ON DELETE CASCADE,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
) STRICT;

CREATE INDEX ebook_jobs_schedule ON ebook_jobs (available_at, tenant_id, item_id);

CREATE TABLE ai_configs (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants ON DELETE CASCADE,
  base_url TEXT NOT NULL,
  chat_model TEXT NOT NULL,
  key_ciphertext TEXT,
  auto_summarize INTEGER NOT NULL CHECK (auto_summarize IN (0, 1)),
  auto_tag INTEGER NOT NULL CHECK (auto_tag IN (0, 1)),
  revision TEXT NOT NULL
) STRICT;

CREATE TABLE ai_item_results (
  tenant_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  summary TEXT,
  suggested_tags TEXT CHECK (json_valid(suggested_tags) AND json_type(suggested_tags) = 'array' OR suggested_tags IS NULL),
  PRIMARY KEY (tenant_id, item_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items ON DELETE CASCADE
) STRICT;

CREATE TABLE ai_refetch_results (
  tenant_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  summary TEXT,
  suggested_tags TEXT CHECK (json_valid(suggested_tags) AND json_type(suggested_tags) = 'array' OR suggested_tags IS NULL),
  PRIMARY KEY (tenant_id, item_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items ON DELETE CASCADE
) STRICT;

CREATE TABLE ai_jobs (
  tenant_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('summary', 'tags')),
  automatic INTEGER NOT NULL DEFAULT 1 CHECK (automatic IN (0, 1)),
  available_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z','now')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until TEXT,
  PRIMARY KEY (tenant_id, item_id, kind),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items ON DELETE CASCADE,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
) STRICT;

CREATE INDEX ai_jobs_schedule ON ai_jobs (available_at, lease_until) WHERE automatic;

CREATE TRIGGER schedule_item_ai_on_insert AFTER INSERT ON items
WHEN NEW.status = 'ready' AND NEW.location = 'inbox'
  AND trim(NEW.ai_markdown, char(9, 10, 11, 12, 13, 32)) <> ''
  AND NOT (NEW.full_content_status IS 'pending' AND NEW.has_full_markdown)
BEGIN
  INSERT INTO ai_jobs (tenant_id, item_id, kind)
  SELECT NEW.tenant_id, NEW.id, kinds.kind
  FROM ai_configs c CROSS JOIN (SELECT 'summary' AS kind UNION ALL SELECT 'tags') kinds
  WHERE c.tenant_id = NEW.tenant_id AND CASE kinds.kind WHEN 'summary' THEN c.auto_summarize ELSE c.auto_tag END
  ON CONFLICT (tenant_id, item_id, kind) DO NOTHING;
END;

CREATE TRIGGER schedule_item_ai_on_update AFTER UPDATE OF
  status, location, title, markdown, full_content_status, full_markdown ON items
BEGIN
  -- Stash results before switching from full content to the excerpt during a refetch.
  INSERT INTO ai_refetch_results (tenant_id, item_id, summary, suggested_tags)
  SELECT tenant_id, item_id, summary, suggested_tags FROM ai_item_results
  WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id
    AND (NEW.title, NEW.ai_markdown) IS NOT (OLD.title, OLD.ai_markdown)
    AND OLD.full_content_status = 'ready' AND NEW.full_content_status = 'pending';

  DELETE FROM ai_item_results WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id
    AND (NEW.title, NEW.ai_markdown) IS NOT (OLD.title, OLD.ai_markdown);
  DELETE FROM ai_jobs WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id AND (
    (NEW.title, NEW.ai_markdown) IS NOT (OLD.title, OLD.ai_markdown)
    OR (automatic AND (NEW.location, NEW.status) IS NOT (OLD.location, OLD.status)
      AND (NEW.status <> 'ready' OR NEW.location <> 'inbox'))
  );

  -- An unchanged successful refetch can restore the stash before scheduling jobs.
  INSERT INTO ai_item_results (tenant_id, item_id, summary, suggested_tags)
  SELECT tenant_id, item_id, summary, suggested_tags FROM ai_refetch_results
  WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id
    AND OLD.full_content_status = 'pending' AND OLD.has_full_markdown AND NEW.full_content_status = 'ready'
    AND (NEW.title, NEW.full_markdown) = (OLD.title, OLD.full_markdown)
  ON CONFLICT (tenant_id, item_id) DO NOTHING;

  DELETE FROM ai_refetch_results WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id AND (
    (OLD.full_content_status = 'pending' AND OLD.has_full_markdown AND NEW.full_content_status IS NOT 'pending')
    OR (NEW.title, NEW.full_markdown) IS NOT (OLD.title, OLD.full_markdown)
  );

  INSERT INTO ai_jobs (tenant_id, item_id, kind)
  SELECT NEW.tenant_id, NEW.id, kinds.kind
  FROM ai_configs c CROSS JOIN (SELECT 'summary' AS kind UNION ALL SELECT 'tags') kinds
  LEFT JOIN ai_item_results r ON r.tenant_id = c.tenant_id AND r.item_id = NEW.id
  WHERE c.tenant_id = NEW.tenant_id AND NEW.status = 'ready' AND NEW.location = 'inbox'
    AND trim(NEW.ai_markdown, char(9, 10, 11, 12, 13, 32)) <> ''
    AND NOT (NEW.full_content_status IS 'pending' AND NEW.has_full_markdown)
    AND (
      (NEW.title, NEW.ai_markdown, NEW.location) IS NOT (OLD.title, OLD.ai_markdown, OLD.location)
      OR OLD.status <> 'ready'
      OR (OLD.full_content_status = 'pending' AND OLD.has_full_markdown AND NEW.full_content_status IS NOT 'pending')
    )
    AND CASE kinds.kind WHEN 'summary' THEN c.auto_summarize AND r.summary IS NULL
      ELSE c.auto_tag AND r.suggested_tags IS NULL END
  ON CONFLICT (tenant_id, item_id, kind) DO NOTHING;
END;

CREATE TABLE outbound_targets (
  tenant_id TEXT NOT NULL REFERENCES tenants ON DELETE CASCADE,
  id TEXT NOT NULL,
  url TEXT NOT NULL,
  signing_secret TEXT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  events TEXT NOT NULL CHECK (json_valid(events) AND json_type(events) = 'array' AND json_array_length(events) > 0),
  location TEXT CHECK (location IN ('inbox', 'later', 'archive', 'feed')),
  source_type TEXT CHECK (source_type IN ('web', 'rss', 'email', 'pdf', 'epub')),
  tag TEXT,
  deleted_at TEXT,
  PRIMARY KEY (tenant_id, id),
  CHECK ((signing_secret IS NULL) = (deleted_at IS NOT NULL)),
  CHECK (deleted_at IS NULL OR NOT enabled)
) STRICT;

CREATE TRIGGER outbound_events_on_insert BEFORE INSERT ON outbound_targets
BEGIN
  SELECT RAISE(ABORT, 'invalid outbound event') FROM json_each(NEW.events)
  WHERE type <> 'text' OR value NOT IN ('item.created', 'item.updated', 'item.archived');
END;

CREATE TRIGGER outbound_events_on_update BEFORE UPDATE OF events ON outbound_targets
BEGIN
  SELECT RAISE(ABORT, 'invalid outbound event') FROM json_each(NEW.events)
  WHERE type <> 'text' OR value NOT IN ('item.created', 'item.updated', 'item.archived');
END;

CREATE TABLE outbound_deliveries (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL DEFAULT (random_uuid()),
  target_id TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('item.created', 'item.updated', 'item.archived')),
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed', 'canceled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 4),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z','now')),
  available_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z','now')),
  lease_token TEXT,
  lease_until TEXT,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, target_id) REFERENCES outbound_targets ON DELETE CASCADE,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  CHECK (status = 'pending' OR lease_token IS NULL)
) STRICT;

CREATE INDEX outbound_deliveries_schedule ON outbound_deliveries (available_at, tenant_id, id) WHERE status = 'pending';
CREATE INDEX outbound_deliveries_target ON outbound_deliveries (tenant_id, target_id) WHERE status = 'pending';
CREATE INDEX outbound_deliveries_log ON outbound_deliveries (tenant_id, created_at DESC, id DESC);

CREATE TRIGGER outbound_on_item_insert AFTER INSERT ON items
BEGIN
  INSERT INTO outbound_deliveries (tenant_id, target_id, event, payload)
  SELECT t.tenant_id, t.id, 'item.created', json_object(
    'id', NEW.id, 'title', NEW.title, 'url', NEW.url, 'source_type', NEW.kind, 'location', NEW.location,
    'tags', json(NEW.tags), 'excerpt', substr(NEW.markdown, 1, 300)
  )
  FROM outbound_targets t
  WHERE t.tenant_id = NEW.tenant_id AND t.enabled
    AND EXISTS (SELECT 1 FROM json_each(t.events) WHERE value = 'item.created')
    AND (t.location IS NULL OR t.location = NEW.location)
    AND (t.source_type IS NULL OR t.source_type = NEW.kind)
    AND (t.tag IS NULL OR EXISTS (SELECT 1 FROM json_each(NEW.tags) WHERE value = t.tag))
  ORDER BY t.id;
END;

CREATE TRIGGER outbound_on_item_update AFTER UPDATE ON items
WHEN (NEW.url, NEW.title, NEW.location, NEW.is_read, NEW.progress, NEW.status, NEW.kind,
      NEW.source_id, NEW.html, NEW.markdown)
  IS NOT (OLD.url, OLD.title, OLD.location, OLD.is_read, OLD.progress, OLD.status, OLD.kind,
          OLD.source_id, OLD.html, OLD.markdown)
  OR (NEW.tags IS NOT OLD.tags AND
    (SELECT json_group_array(value) FROM json_each(NEW.tags)) IS NOT
    (SELECT json_group_array(value) FROM json_each(OLD.tags)))
BEGIN
  INSERT INTO outbound_deliveries (tenant_id, target_id, event, payload)
  SELECT t.tenant_id, t.id, e.event, json_object(
    'id', NEW.id, 'title', NEW.title, 'url', NEW.url, 'source_type', NEW.kind, 'location', NEW.location,
    'tags', json(NEW.tags), 'excerpt', substr(NEW.markdown, 1, 300)
  )
  FROM outbound_targets t CROSS JOIN (
    SELECT CASE WHEN NEW.location = 'archive' AND OLD.location <> 'archive' THEN 'item.archived'
      ELSE 'item.updated' END AS event
  ) e
  WHERE t.tenant_id = NEW.tenant_id AND t.enabled
    AND EXISTS (SELECT 1 FROM json_each(t.events) WHERE value = e.event)
    AND (t.location IS NULL OR t.location = NEW.location)
    AND (t.source_type IS NULL OR t.source_type = NEW.kind)
    AND (t.tag IS NULL OR EXISTS (SELECT 1 FROM json_each(NEW.tags) WHERE value = t.tag))
  ORDER BY t.id;
END;

CREATE TABLE book_cleanup_jobs (
  tenant_id TEXT NOT NULL REFERENCES tenants ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  available_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z','now')),
  PRIMARY KEY (tenant_id, item_id)
) STRICT;

CREATE INDEX book_cleanup_schedule ON book_cleanup_jobs (available_at);
