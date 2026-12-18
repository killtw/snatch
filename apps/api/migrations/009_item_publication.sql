ALTER TABLE items ADD COLUMN published_at timestamptz;

CREATE INDEX items_publication_order ON items
  (tenant_id, COALESCE(published_at, created_at) DESC, id DESC);
