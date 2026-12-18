CREATE TABLE outbound_targets (
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
  id uuid NOT NULL,
  url text NOT NULL,
  signing_secret text,
  enabled boolean NOT NULL,
  events text[] NOT NULL CHECK (cardinality(events) > 0 AND events <@ ARRAY['item.created', 'item.updated', 'item.archived']),
  location text CHECK (location IN ('inbox', 'later', 'archive', 'feed')),
  source_type text CHECK (source_type IN ('web', 'rss', 'email', 'pdf', 'epub')),
  tag text,
  deleted_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  CHECK ((signing_secret IS NULL) = (deleted_at IS NOT NULL)),
  CHECK (deleted_at IS NULL OR NOT enabled)
);

CREATE TABLE outbound_deliveries (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  target_id uuid NOT NULL,
  event text NOT NULL CHECK (event IN ('item.created', 'item.updated', 'item.archived')),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed', 'canceled')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 4),
  created_at timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, target_id) REFERENCES outbound_targets ON DELETE CASCADE,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  CHECK (status = 'pending' OR lease_token IS NULL)
);

CREATE INDEX outbound_deliveries_schedule ON outbound_deliveries (available_at, tenant_id, id) WHERE status = 'pending';
CREATE INDEX outbound_deliveries_target ON outbound_deliveries (tenant_id, target_id) WHERE status = 'pending';
CREATE INDEX outbound_deliveries_log ON outbound_deliveries (tenant_id, created_at DESC, id DESC);

CREATE FUNCTION enqueue_outbound_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  item_event text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    item_event := 'item.created';
  ELSIF NEW.location = 'archive' AND OLD.location <> 'archive' THEN
    item_event := 'item.archived';
  ELSE
    item_event := 'item.updated';
  END IF;

  INSERT INTO outbound_deliveries (tenant_id, target_id, event, payload)
  SELECT t.tenant_id, t.id, item_event, jsonb_build_object(
    'id', NEW.id,
    'title', NEW.title,
    'url', NEW.url,
    'source_type', NEW.kind,
    'location', NEW.location,
    'tags', NEW.tags,
    'excerpt', left(NEW.markdown, 300)
  )
  FROM outbound_targets t
  WHERE t.tenant_id = NEW.tenant_id AND t.enabled AND item_event = ANY(t.events)
    AND (t.location IS NULL OR t.location = NEW.location)
    AND (t.source_type IS NULL OR t.source_type = NEW.kind)
    AND (t.tag IS NULL OR t.tag = ANY(NEW.tags))
  ORDER BY t.id
  FOR SHARE OF t;
  RETURN NEW;
END;
$$;

CREATE TRIGGER outbound_on_item_insert
AFTER INSERT ON items FOR EACH ROW EXECUTE FUNCTION enqueue_outbound_delivery();

CREATE TRIGGER outbound_on_item_update
AFTER UPDATE ON items FOR EACH ROW
WHEN ((NEW.url, NEW.title, NEW.location, NEW.is_read, NEW.tags, NEW.progress, NEW.status, NEW.kind,
       NEW.source_id, NEW.html, NEW.markdown)
  IS DISTINCT FROM (OLD.url, OLD.title, OLD.location, OLD.is_read, OLD.tags, OLD.progress, OLD.status, OLD.kind,
                    OLD.source_id, OLD.html, OLD.markdown))
EXECUTE FUNCTION enqueue_outbound_delivery();
