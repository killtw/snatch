CREATE FUNCTION ai_markdown(article items) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN article.full_content_status = 'ready' AND article.full_markdown ~ '[^[:space:]]'
    THEN article.full_markdown ELSE article.markdown END;
$$;

CREATE TABLE ai_refetch_results (
  LIKE ai_item_results INCLUDING INDEXES,
  FOREIGN KEY (tenant_id, item_id) REFERENCES items ON DELETE CASCADE
);

CREATE OR REPLACE FUNCTION schedule_item_ai() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  settings ai_configs%ROWTYPE;
  changed boolean := true;
  became_ready boolean := true;
  moved boolean := true;
  refetch_finished boolean := false;
BEGIN
  -- Serialize provider changes/backfill against ready-item writes.
  PERFORM 1 FROM tenants WHERE tenant_id = NEW.tenant_id FOR SHARE;

  IF TG_OP = 'UPDATE' THEN
    changed := (NEW.title, ai_markdown(NEW)) IS DISTINCT FROM (OLD.title, ai_markdown(OLD));
    became_ready := NEW.status = 'ready' AND OLD.status <> 'ready';
    moved := NEW.location <> OLD.location;
    refetch_finished := OLD.full_content_status = 'pending' AND OLD.full_markdown ~ '[^[:space:]]'
      AND NEW.full_content_status IS DISTINCT FROM 'pending';
    IF changed THEN
      IF OLD.full_content_status = 'ready' AND NEW.full_content_status = 'pending' THEN
        INSERT INTO ai_refetch_results SELECT * FROM ai_item_results
          WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id;
      END IF;
      DELETE FROM ai_item_results WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id;
      DELETE FROM ai_jobs WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id;
    ELSIF moved OR NEW.status <> OLD.status THEN
      DELETE FROM ai_jobs WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id AND automatic
        AND (NEW.status <> 'ready' OR NEW.location = 'feed' OR (NEW.location <> 'inbox' AND kind <> 'embedding'));
    END IF;
    IF refetch_finished OR NEW.title <> OLD.title OR NEW.full_markdown <> OLD.full_markdown THEN
      IF refetch_finished AND NEW.full_content_status = 'ready'
         AND (NEW.title, NEW.full_markdown) = (OLD.title, OLD.full_markdown) THEN
        INSERT INTO ai_item_results SELECT * FROM ai_refetch_results
          WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id ON CONFLICT DO NOTHING;
      END IF;
      DELETE FROM ai_refetch_results WHERE tenant_id = NEW.tenant_id AND item_id = NEW.id;
    END IF;
  END IF;

  IF NEW.status <> 'ready' OR ai_markdown(NEW) !~ '[^[:space:]]' OR NEW.location = 'feed'
     OR (NEW.full_content_status = 'pending' AND NEW.full_markdown ~ '[^[:space:]]')
     OR NOT (changed OR became_ready OR moved OR refetch_finished) THEN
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

-- Only refresh kinds that had a result or a job before the upgrade.
WITH stale_results AS (
  DELETE FROM ai_item_results r USING items i
  WHERE (r.tenant_id, r.item_id) = (i.tenant_id, i.id)
    AND i.full_content_status = 'ready' AND ai_markdown(i) <> i.markdown
  RETURNING r.*
), stale_jobs AS (
  DELETE FROM ai_jobs j USING items i
  WHERE (j.tenant_id, j.item_id) = (i.tenant_id, i.id)
    AND i.full_content_status = 'ready' AND ai_markdown(i) <> i.markdown
  RETURNING j.tenant_id, j.item_id, j.kind
), prior_work AS (
  SELECT * FROM stale_jobs
  UNION
  SELECT tenant_id, item_id, kind FROM stale_results r
  CROSS JOIN LATERAL (VALUES
    ('summary', r.summary IS NOT NULL),
    ('tags', r.suggested_tags IS NOT NULL),
    ('embedding', r.embedding IS NOT NULL)
  ) AS result(kind, present) WHERE present
)
INSERT INTO ai_jobs (tenant_id, item_id, kind)
SELECT w.tenant_id, w.item_id, w.kind
FROM prior_work w JOIN ai_configs c USING (tenant_id)
JOIN items i ON (i.tenant_id, i.id) = (w.tenant_id, w.item_id)
WHERE i.status = 'ready' AND i.location <> 'feed' AND CASE w.kind
  WHEN 'summary' THEN i.location = 'inbox' AND c.auto_summarize
  WHEN 'tags' THEN i.location = 'inbox' AND c.auto_tag
  ELSE c.embedding_model <> ''
END;
