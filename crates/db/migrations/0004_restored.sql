-- Set by restoring a backup until the official server has given back what was handed to it since
-- that backup was made, which this database does not know of.
ALTER TABLE profile
  ADD COLUMN cloud_reclaim INTEGER NOT NULL DEFAULT 0 CHECK (cloud_reclaim IN (0, 1));
