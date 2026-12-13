-- Notices can be marked expired (family branch); see packages/server-core/src/notices.mjs.
ALTER TABLE notices ADD COLUMN expired INTEGER NOT NULL DEFAULT 0;
