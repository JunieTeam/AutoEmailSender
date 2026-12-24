-- Mentors with the same score, and those queued for analysis together, go as the list shows them:
-- the newest first.
DROP INDEX mentor_by_score;
CREATE INDEX mentor_by_score ON mentor (trashed_at, match_score DESC, id DESC);
DROP INDEX mentor_match_queue;
CREATE INDEX mentor_match_queue
  ON mentor (match_state, trashed_at, match_priority DESC, match_queued_at, id DESC)
  WHERE match_state IS NOT NULL;
