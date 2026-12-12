-- Store optional full member email address on the family group's board
-- so full emails and IPs can be displayed by default and optionally masked by the manager.
ALTER TABLE members ADD COLUMN email_address TEXT;
