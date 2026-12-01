-- Whether the user has seen the notice of usage statistics and chosen to send them or not; until
-- then none is sent. Those who used the app before the notice see it once.
ALTER TABLE profile ADD COLUMN telemetry_chosen INTEGER NOT NULL DEFAULT 0 CHECK (telemetry_chosen IN (0, 1));
