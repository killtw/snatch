CREATE FUNCTION ai_markdown(article items) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN article.full_content_status = 'ready' AND article.full_markdown ~ '[^[:space:]]'
    THEN article.full_markdown ELSE article.markdown END;
$$;

CREATE OR REPLACE FUNCTION schedule_item_ai() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  settings ai_configs%ROWTYPE;
  changed boolean := true;
  became_ready boolean := true;
  moved boolean := true;
BEGIN
  -- Serialize provider changes/backfill against ready-item writes.
  PERFORM 1 FROM tenants WHERE tenant_id = NEW.tenant_id FOR SHARE;

  IF TG_OP = 'UPDATE' THEN
    changed := (NEW.title, ai_markdown(NEW)) IS DISTINCT FROM (OLD.title, ai_markdown(OLD));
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

  IF NEW.status <> 'ready' OR ai_markdown(NEW) !~ '[^[:space:]]' OR NEW.location = 'feed'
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

DROP TRIGGER schedule_item_ai ON items;
CREATE TRIGGER schedule_item_ai AFTER INSERT OR UPDATE OF
  status, location, title, markdown, full_content_status, full_markdown ON items
  FOR EACH ROW EXECUTE FUNCTION schedule_item_ai();

-- Results and leases predating this migration used the feed even for ready articles.
DELETE FROM ai_item_results r USING items i
WHERE (r.tenant_id, r.item_id) = (i.tenant_id, i.id)
  AND i.full_content_status = 'ready' AND ai_markdown(i) <> i.markdown;

DELETE FROM ai_jobs j USING items i
WHERE (j.tenant_id, j.item_id) = (i.tenant_id, i.id)
  AND i.full_content_status = 'ready' AND ai_markdown(i) <> i.markdown;

INSERT INTO ai_jobs (tenant_id, item_id, kind)
SELECT i.tenant_id, i.id, desired.kind
FROM items i JOIN ai_configs c USING (tenant_id)
CROSS JOIN LATERAL (VALUES
  ('summary', i.location = 'inbox' AND c.auto_summarize),
  ('tags', i.location = 'inbox' AND c.auto_tag),
  ('embedding', c.embedding_model <> '')
) AS desired(kind, enabled)
WHERE i.full_content_status = 'ready' AND ai_markdown(i) <> i.markdown
  AND i.status = 'ready' AND i.location <> 'feed' AND desired.enabled;
