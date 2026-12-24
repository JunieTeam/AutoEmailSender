-- The official server could not log in to the mailbox as it last got it, and kept what it had.
ALTER TABLE mailbox
  ADD COLUMN cloud_refused INTEGER NOT NULL DEFAULT 0 CHECK (cloud_refused IN (0, 1));
