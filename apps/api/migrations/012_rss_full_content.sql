ALTER TABLE sources ADD COLUMN fetch_full_content boolean NOT NULL DEFAULT false;

ALTER TABLE items
  ADD COLUMN full_html text NOT NULL DEFAULT '',
  ADD COLUMN full_markdown text NOT NULL DEFAULT '',
  ADD COLUMN full_content_status text CHECK (full_content_status IN ('pending', 'ready', 'blocked'));
