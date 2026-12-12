-- Google Family Group member role ('manager' | 'member')
ALTER TABLE members ADD COLUMN role TEXT NOT NULL DEFAULT 'member';
