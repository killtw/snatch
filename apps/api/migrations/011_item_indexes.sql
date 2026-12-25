DROP INDEX IF EXISTS items_tenant_created;

CREATE INDEX IF NOT EXISTS items_inbox_unread ON items
  (tenant_id, COALESCE(published_at, created_at) DESC, id DESC)
  WHERE NOT is_read AND location IN ('inbox', 'feed');
