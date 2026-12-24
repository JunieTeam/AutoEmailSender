-- Set by restoring a backup until the official server has given back what was handed to it since
-- that backup was made, which this database does not know of: the account the backup was made
-- logged in to, by its email, or '' for the first one logged in to when there was none.
ALTER TABLE profile ADD COLUMN cloud_reclaim TEXT;
