-- Member lock override & over-quota client enforcement state
ALTER TABLE members ADD COLUMN lock_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE members ADD COLUMN lock_reason TEXT;
ALTER TABLE members ADD COLUMN lock_until INTEGER;
ALTER TABLE members ADD COLUMN locked_at INTEGER;
