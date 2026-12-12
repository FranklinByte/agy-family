-- Percentage-based family quota share (NULL = auto-split remaining pool equally)
ALTER TABLE members ADD COLUMN quota_pct REAL;
