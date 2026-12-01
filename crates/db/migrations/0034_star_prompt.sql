-- How many emails sent bring up the invitation to star the project on GitHub: 50, then 300 once
-- put off; none once answered for good.
ALTER TABLE profile ADD COLUMN star_ask_at INTEGER DEFAULT 50 CHECK (star_ask_at IN (50, 300));
