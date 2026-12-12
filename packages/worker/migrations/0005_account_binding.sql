-- Privacy-preserving Google Family email SHA-256 binding & active account attribution status
ALTER TABLE members ADD COLUMN expected_email_hash TEXT;
ALTER TABLE members ADD COLUMN email_hint TEXT;
ALTER TABLE members ADD COLUMN last_email_hash TEXT;
ALTER TABLE members ADD COLUMN last_account_status TEXT;
