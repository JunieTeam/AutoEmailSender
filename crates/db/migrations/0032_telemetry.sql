-- Anonymous usage statistics (docs/data-model.md#使用统计); none of it goes into backups.
ALTER TABLE profile ADD COLUMN telemetry INTEGER NOT NULL DEFAULT 1 CHECK (telemetry IN (0, 1));

-- How long an answered call took, from sending the request to the answer's end; none for a
-- failed call or one made before this.
ALTER TABLE usage ADD COLUMN took_ms INTEGER CHECK (took_ms >= 0);
-- Which kind of failure a failed call was, in the app's own words; none for one made before this.
ALTER TABLE usage ADD COLUMN failure_kind TEXT CHECK (failure_kind IS NULL OR error IS NOT NULL);

-- When the app stored a message, which may be days after it was sent; none for one stored before
-- this.
ALTER TABLE message ADD COLUMN received_at INTEGER;

-- The days of the computer's calendar the app ran with statistics on, and whether that day's
-- report was made (or given up).
CREATE TABLE telemetry_day (
  day TEXT PRIMARY KEY CHECK (date(day) IS day),
  reported INTEGER NOT NULL DEFAULT 0 CHECK (reported IN (0, 1))
) STRICT, WITHOUT ROWID;

-- What happened on a day that the rest of the database does not keep, by name.
CREATE TABLE telemetry_count (
  day TEXT NOT NULL CHECK (date(day) IS day),
  name TEXT NOT NULL,
  n INTEGER NOT NULL CHECK (n > 0),
  PRIMARY KEY (day, name)
) STRICT, WITHOUT ROWID;

-- What the user has ever done, by name, for the reports' running totals.
CREATE TABLE telemetry_ever (
  name TEXT PRIMARY KEY
) STRICT, WITHOUT ROWID;

-- Reports waiting to be sent, and the last one sent.
CREATE TABLE telemetry_report (
  day TEXT PRIMARY KEY CHECK (date(day) IS day),
  body TEXT NOT NULL CHECK (json_valid(body)),
  sent_at INTEGER
) STRICT, WITHOUT ROWID;
