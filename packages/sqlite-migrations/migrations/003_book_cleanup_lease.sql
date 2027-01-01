ALTER TABLE book_cleanup_jobs ADD COLUMN lease_token TEXT;
ALTER TABLE book_cleanup_jobs ADD COLUMN lease_until TEXT;
