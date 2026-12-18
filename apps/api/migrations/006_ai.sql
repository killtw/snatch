CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

CREATE TABLE ai_configs (
  tenant_id uuid PRIMARY KEY REFERENCES tenants ON DELETE CASCADE,
  base_url text NOT NULL,
  chat_model text NOT NULL,
  embedding_model text NOT NULL,
  key_ciphertext text,
  auto_summarize boolean NOT NULL,
  auto_tag boolean NOT NULL,
  revision uuid NOT NULL,
  embedding_revision uuid NOT NULL
);

CREATE TABLE ai_item_results (
  tenant_id uuid NOT NULL,
  item_id uuid NOT NULL,
  summary text,
  suggested_tags text[],
  embedding public.vector,
  embedding_revision uuid,
  PRIMARY KEY (tenant_id, item_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items ON DELETE CASCADE,
  CHECK ((embedding IS NULL) = (embedding_revision IS NULL))
);

CREATE TABLE ai_jobs (
  tenant_id uuid NOT NULL,
  item_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('summary', 'tags', 'embedding')),
  automatic boolean NOT NULL DEFAULT true,
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_until timestamptz,
  PRIMARY KEY (tenant_id, item_id, kind),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items ON DELETE CASCADE,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);

CREATE INDEX ai_jobs_schedule ON ai_jobs (available_at, lease_until) WHERE automatic;

CREATE FUNCTION schedule_item_ai() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  settings ai_configs%ROWTYPE;
  changed boolean := true;
  became_ready boolean := true;
  moved boolean := true;
BEGIN
  -- Serialize provider changes/backfill against ready-item writes.
  PERFORM 1 FROM tenants WHERE tenant_id = NEW.tenant_id FOR SHARE;

  IF TG_OP = 'UPDATE' THEN
    changed := (NEW.title, NEW.markdown) IS DISTINCT FROM (OLD.title, OLD.markdown);
    became_ready := NEW.status = 'ready' AND OLD.status <> 'ready';
    moved := NEW.location <> OLD.location;
    IF changed THEN
      DELETE FROM ai_item_results WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id;
      DELETE FROM ai_jobs WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id;
    ELSIF moved OR NEW.status <> OLD.status THEN
      DELETE FROM ai_jobs WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id AND automatic
        AND (NEW.status <> 'ready' OR NEW.location = 'feed' OR (NEW.location <> 'inbox' AND kind <> 'embedding'));
    END IF;
  END IF;

  IF NEW.status <> 'ready' OR NEW.markdown !~ '[^[:space:]]' OR NEW.location = 'feed'
     OR NOT (changed OR became_ready OR moved) THEN
    RETURN NULL;
  END IF;

  SELECT * INTO settings FROM ai_configs WHERE tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO ai_jobs (tenant_id, item_id, kind)
    SELECT NEW.tenant_id, NEW.id, desired.kind
    FROM (VALUES
      ('summary', NEW.location = 'inbox' AND settings.auto_summarize),
      ('tags', NEW.location = 'inbox' AND settings.auto_tag),
      ('embedding', settings.embedding_model <> '')
    ) AS desired(kind, enabled)
    LEFT JOIN ai_item_results r ON r.tenant_id = NEW.tenant_id AND r.item_id = NEW.id
    WHERE desired.enabled AND CASE desired.kind
      WHEN 'summary' THEN r.summary IS NULL
      WHEN 'tags' THEN r.suggested_tags IS NULL
      ELSE r.embedding_revision IS DISTINCT FROM settings.embedding_revision
    END
    ON CONFLICT (tenant_id, item_id, kind) DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE TRIGGER schedule_item_ai AFTER INSERT OR UPDATE OF status, location, title, markdown ON items
  FOR EACH ROW EXECUTE FUNCTION schedule_item_ai();
