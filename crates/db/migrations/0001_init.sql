-- The tables and their rules are described in docs/data-model.md.
-- Times are UTC milliseconds (INTEGER). Missing values are NULL, never ''.
-- Local civil dates/times (schedule windows, todo due) are TEXT 'YYYY-MM-DD' / 'HH:MM'.
-- Columns that say why something failed or paused hold a `Failure` as JSON: {message, details}.

CREATE TABLE model_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,                    -- NULL: known by the model's name
  provider TEXT NOT NULL,
  region TEXT,                  -- of a provider with several
  base_url TEXT,
  model TEXT NOT NULL,
  api_key TEXT,                 -- never sent to the UI
  -- Per million tokens; the off-peak ones are for providers with peak hours.
  currency TEXT NOT NULL DEFAULT 'cny' CHECK (currency IN ('cny', 'usd')),
  input_price REAL,
  cache_price REAL CHECK (cache_price >= 0),
  output_price REAL,
  off_peak_input_price REAL CHECK (off_peak_input_price >= 0),
  off_peak_cache_price REAL CHECK (off_peak_cache_price >= 0),
  off_peak_output_price REAL CHECK (off_peak_output_price >= 0),
  -- The user was told what AI features send to this provider and agreed.
  agreed INTEGER NOT NULL CHECK (agreed IN (0, 1)),
  created_at INTEGER NOT NULL,
  CHECK ((provider = 'custom') = (base_url IS NOT NULL))
) STRICT;

-- The model configuration a feature uses instead of the default; a feature without a row follows
-- the default.
CREATE TABLE feature_model (
  feature TEXT PRIMARY KEY CHECK (feature IN ('crawl', 'match', 'writing', 'check', 'reply')),
  model_config_id INTEGER NOT NULL REFERENCES model_config(id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE template (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_md TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE mailbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  address TEXT NOT NULL UNIQUE COLLATE NOCASE,
  sender_name TEXT NOT NULL,
  provider TEXT NOT NULL,
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL,
  smtp_security TEXT NOT NULL CHECK (smtp_security IN ('tls', 'starttls')),
  imap_host TEXT NOT NULL,
  imap_port INTEGER NOT NULL,
  imap_security TEXT NOT NULL CHECK (imap_security IN ('tls', 'starttls')),
  auth TEXT NOT NULL CHECK (auth IN ('password', 'oauth')),
  secret TEXT,                  -- password, app password or OAuth token; never sent to the UI
  daily_limit INTEGER NOT NULL,
  min_interval_s INTEGER NOT NULL,
  rotation_order INTEGER NOT NULL,
  paused_until INTEGER,
  pause_reason TEXT,
  receive_error TEXT,           -- why the last round of receiving failed
  receive_retry_at INTEGER,     -- when to try again after the server refused
  -- The official server's pause of the mailbox's sending, as last synced; and whether what the
  -- server was given of it (its secret, sender name, servers or limits) changed since. Kept only
  -- while it has cloud emails: the server forgets a mailbox with none.
  cloud_paused_until INTEGER,
  cloud_pause_reason TEXT,
  cloud_stale INTEGER NOT NULL DEFAULT 0 CHECK (cloud_stale IN (0, 1)),
  created_at INTEGER NOT NULL,
  CHECK ((paused_until IS NULL) = (pause_reason IS NULL)),
  CHECK (receive_error IS NOT NULL OR receive_retry_at IS NULL),
  CHECK ((cloud_pause_reason IS NULL) = (cloud_paused_until IS NULL))
) STRICT;

-- The user and their settings: the one row below.
CREATE TABLE profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT,
  research_interests TEXT,
  rewrite_preference TEXT,
  onboarded INTEGER NOT NULL DEFAULT 0 CHECK (onboarded IN (0, 1)),
  -- How letters look.
  font TEXT CHECK (font IN ('song', 'hei')), -- NULL = the recipient's default font
  font_size_pt REAL NOT NULL,
  line_height REAL NOT NULL,
  paragraph_spacing_em REAL NOT NULL,
  first_line_indent INTEGER NOT NULL CHECK (first_line_indent IN (0, 1)),
  rotation TEXT NOT NULL CHECK (rotation IN ('failover', 'per_email')),
  default_model_config_id INTEGER REFERENCES model_config(id) ON DELETE SET NULL,
  default_template_id INTEGER REFERENCES template(id) ON DELETE SET NULL,
  ai_fact_check INTEGER NOT NULL CHECK (ai_fact_check IN (0, 1)),
  ai_reply_outcome INTEGER NOT NULL CHECK (ai_reply_outcome IN (0, 1)),
  ai_reply_todos INTEGER NOT NULL CHECK (ai_reply_todos IN (0, 1)),
  reply_notifications INTEGER NOT NULL CHECK (reply_notifications IN (0, 1)),
  todo_reminders INTEGER NOT NULL DEFAULT 1 CHECK (todo_reminders IN (0, 1)),
  background_notifications INTEGER NOT NULL DEFAULT 1 CHECK (background_notifications IN (0, 1)),
  background_notice_shown INTEGER NOT NULL DEFAULT 0 CHECK (background_notice_shown IN (0, 1)),
  email_tracking INTEGER NOT NULL CHECK (email_tracking IN (0, 1)),
  agent_access INTEGER NOT NULL DEFAULT 0 CHECK (agent_access IN (0, 1)),
  phone_access INTEGER NOT NULL DEFAULT 0 CHECK (phone_access IN (0, 1)),
  -- The relay room, made the first time it is needed, and the number of the account it belongs to.
  phone_room TEXT CHECK (length(phone_room) = 32),
  phone_room_account INTEGER,
  -- When what matching judges by (the interests, the materials) last changed: results from before
  -- it are out of date.
  match_basis_changed_at INTEGER,
  -- Matching without a reason was paused by the user.
  match_paused_at INTEGER,
  match_pause_reason TEXT,
  reply_processing_paused_at INTEGER,
  reply_processing_pause_reason TEXT,
  reply_processing_claim INTEGER NOT NULL DEFAULT 0 CHECK (reply_processing_claim >= 0),
  cloud_backup INTEGER NOT NULL CHECK (cloud_backup IN (0, 1)),
  last_backup_at INTEGER,       -- the last successful run, uploaded or unchanged
  -- Random, and leaves with the data's exports, so that a restored copy gets its own.
  cloud_backup_device TEXT,
  -- committed_at of the current cloud backup when this computer made it with the current key.
  cloud_backup_commit INTEGER,
  -- committed_at of another computer's backup the user agreed to replace.
  cloud_backup_replace INTEGER,
  -- Since when backing up has been failing, and the latest reason.
  cloud_backup_failed_at INTEGER,
  cloud_backup_error TEXT,
  -- Usage statistics; none is sent until the user has seen the notice and chosen.
  telemetry INTEGER NOT NULL DEFAULT 1 CHECK (telemetry IN (0, 1)),
  telemetry_chosen INTEGER NOT NULL DEFAULT 0 CHECK (telemetry_chosen IN (0, 1)),
  -- How many emails sent bring up the invitation to star the project on GitHub: 50, then 300 once
  -- put off; none once answered for good.
  star_ask_at INTEGER DEFAULT 50 CHECK (star_ask_at IN (50, 300)),
  CHECK ((phone_room IS NULL) = (phone_room_account IS NULL)),
  CHECK (match_paused_at IS NOT NULL OR match_pause_reason IS NULL),
  CHECK ((reply_processing_paused_at IS NULL) = (reply_processing_pause_reason IS NULL)),
  CHECK (reply_processing_pause_reason IS NULL OR reply_processing_pause_reason <> ''),
  CHECK ((cloud_backup_error IS NULL) = (cloud_backup_failed_at IS NULL))
) STRICT;
INSERT INTO profile (id, font_size_pt, line_height, paragraph_spacing_em, first_line_indent, rotation,
  ai_fact_check, ai_reply_outcome, ai_reply_todos, reply_notifications, email_tracking, cloud_backup)
VALUES (1, 10.5, 1.6, 0.8, 0, 'failover', 1, 0, 0, 1, 0, 0);

-- The login to the official server, if any. One the server turned away keeps its row without a
-- token until the user logs in again or out.
CREATE TABLE account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  email TEXT NOT NULL,
  -- The account's number on the server: one registered again with the same email, after the first
  -- was deleted, has another.
  server_id INTEGER NOT NULL,
  token TEXT,
  backup_key BLOB CHECK (length(backup_key) = 32), -- made from the password; encrypts cloud backups
  -- The version of the terms the account agreed to, as last read from the server.
  terms TEXT,
  -- The mentor library: how far its updates are fetched, and since when that has been failing,
  -- with the latest reason; cleared by the next success, as are the others below.
  library_revision INTEGER NOT NULL DEFAULT 0,
  library_checked_at INTEGER,
  library_failed_at INTEGER,
  library_error TEXT,
  -- Tracking: the quota left and when Plus ends, as last read, and how far the opens are fetched.
  tracking_left INTEGER NOT NULL DEFAULT 0 CHECK (tracking_left >= 0),
  tracking_until INTEGER,
  tracking_revision INTEGER NOT NULL DEFAULT 0,
  tracking_failed_at INTEGER,
  tracking_error TEXT,
  cloud_send_failed_at INTEGER,
  cloud_send_error TEXT,
  CHECK (token IS NULL OR backup_key IS NOT NULL),
  CHECK ((library_error IS NULL) = (library_failed_at IS NULL)),
  CHECK ((tracking_error IS NULL) = (tracking_failed_at IS NULL)),
  CHECK ((cloud_send_error IS NULL) = (cloud_send_failed_at IS NULL))
) STRICT;

-- A file of the user's, stored as materials/<id> in the data directory. Large columns last.
CREATE TABLE material (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_name TEXT NOT NULL CHECK (file_name <> ''),
  size INTEGER NOT NULL,
  for_matching INTEGER NOT NULL CHECK (for_matching IN (0, 1)),
  for_writing INTEGER NOT NULL CHECK (for_writing IN (0, 1)),
  attach_by_default INTEGER NOT NULL CHECK (attach_by_default IN (0, 1)),
  created_at INTEGER NOT NULL,
  extracted_text TEXT CHECK (extracted_text <> ''),
  -- Matching and writing read the text, so a scan with none can only be attached.
  CHECK (extracted_text IS NOT NULL OR (for_matching = 0 AND for_writing = 0))
) STRICT;

-- Each material's object in the cloud, encrypted with the current backup key. The id is recorded
-- before uploading, so an upload whose reply was lost goes again under the same id, which the
-- server keeps only once; uploaded ones are not sent again.
CREATE TABLE cloud_backup_material (
  material_id INTEGER PRIMARY KEY REFERENCES material(id) ON DELETE CASCADE,
  object TEXT NOT NULL,
  size INTEGER NOT NULL,
  uploaded INTEGER NOT NULL CHECK (uploaded IN (0, 1))
) STRICT;

CREATE TABLE mentor (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (name <> ''),
  source_url TEXT,
  mailbox_id INTEGER REFERENCES mailbox(id) ON DELETE SET NULL,
  trashed_at INTEGER,
  match_state TEXT CHECK (match_state IN ('queued', 'running', 'failed')),
  match_claim INTEGER NOT NULL DEFAULT 0,
  match_score INTEGER CHECK (match_score BETWEEN 0 AND 100),
  matched_at INTEGER,
  match_model TEXT,
  match_error TEXT,
  match_queued_at INTEGER,
  match_priority INTEGER CHECK (match_priority IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((match_score IS NULL) = (matched_at IS NULL)),
  CHECK ((match_score IS NULL) = (match_model IS NULL)),
  CHECK (coalesce(match_state IN ('queued', 'running'), 0) = (match_queued_at IS NOT NULL)),
  CHECK ((match_queued_at IS NULL) = (match_priority IS NULL)),
  CHECK ((match_state IS 'failed') = (match_error IS NOT NULL))
) STRICT;
CREATE INDEX mentor_by_score ON mentor (trashed_at, match_score DESC, id);
CREATE INDEX mentor_match_queue ON mentor (match_state, trashed_at, match_priority DESC, match_queued_at, id)
  WHERE match_state IS NOT NULL;
CREATE INDEX mentor_mailbox ON mentor (mailbox_id) WHERE mailbox_id IS NOT NULL;
-- Count in mentor ID order to keep filter membership and affiliation probes local.
CREATE INDEX mentor_filter_count ON mentor (trashed_at, id, match_score);

-- Long text lives apart so list scans and sorts stay on small rows.
CREATE TABLE mentor_detail (
  mentor_id INTEGER PRIMARY KEY REFERENCES mentor(id) ON DELETE CASCADE,
  research TEXT CHECK (research <> ''),
  papers TEXT,                  -- JSON array of strings, display only
  note TEXT,
  match_reason TEXT,
  match_directions TEXT,        -- JSON arrays of strings, display only
  match_highlights TEXT,
  match_risks TEXT
) STRICT;
-- Filtering by what is missing reads these instead of every mentor's long text.
CREATE INDEX mentor_detail_without_research ON mentor_detail (mentor_id) WHERE research IS NULL;
CREATE INDEX mentor_detail_without_papers ON mentor_detail (mentor_id)
  WHERE coalesce(json_array_length(papers), 0) = 0;

-- Keyword search: the app writes names, affiliations, research, addresses and notes into body as
-- space-separated character bigrams, and searches with a phrase of the query's bigrams. name holds
-- the single characters of the name and aliases, which a one-character word searches.
CREATE VIRTUAL TABLE mentor_search USING fts5(body, name, content='', contentless_delete=1);

-- What a mentor may have several of, in the user's order. Saving rewrites them in positions from 0;
-- addresses are kept where they stay, as looking them up is costly.
CREATE TABLE mentor_email (
  address TEXT PRIMARY KEY COLLATE NOCASE CHECK (address <> ''),
  mentor_id INTEGER NOT NULL REFERENCES mentor(id) ON DELETE CASCADE,
  position INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX mentor_email_mentor ON mentor_email (mentor_id, position);

CREATE TABLE mentor_affiliation (
  mentor_id INTEGER NOT NULL REFERENCES mentor(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  university TEXT CHECK (university <> ''),
  university_match TEXT,
  school TEXT CHECK (school <> ''),
  department TEXT CHECK (department <> ''),
  title TEXT CHECK (title <> ''),
  PRIMARY KEY (mentor_id, position),
  CHECK (coalesce(university, school, department, title) IS NOT NULL)
) STRICT, WITHOUT ROWID;
CREATE INDEX mentor_affiliation_place ON mentor_affiliation (university, school, department);
-- Value filters, and counts of distinct mentors that need not visit the wide affiliation rows.
CREATE INDEX mentor_stats_university ON mentor_affiliation (university, mentor_id)
  WHERE university IS NOT NULL;
CREATE INDEX mentor_affiliation_school ON mentor_affiliation (school, mentor_id)
  WHERE school IS NOT NULL;
CREATE INDEX mentor_affiliation_department ON mentor_affiliation (department, mentor_id)
  WHERE department IS NOT NULL;
-- Missing-value probes need all affiliations but none of the other stored fields.
CREATE INDEX mentor_affiliation_fields
  ON mentor_affiliation (mentor_id, university, school, department, title);

-- The parts of titles, which the title filter lists and matches; written with the search entry, as
-- are the names below.
CREATE TABLE mentor_title (
  mentor_id INTEGER NOT NULL REFERENCES mentor(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (title <> ''),
  PRIMARY KEY (mentor_id, title)
) STRICT, WITHOUT ROWID;
CREATE INDEX mentor_title_value ON mentor_title (title);

-- Normalized names for identity lookups.
CREATE TABLE mentor_name (
  mentor_id INTEGER NOT NULL REFERENCES mentor(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  PRIMARY KEY (mentor_id, name)
) STRICT;
CREATE INDEX mentor_name_name ON mentor_name (name, mentor_id);

CREATE TABLE mentor_alias (
  mentor_id INTEGER NOT NULL REFERENCES mentor(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL CHECK (name <> ''),
  PRIMARY KEY (mentor_id, position)
) STRICT, WITHOUT ROWID;

CREATE TABLE mentor_homepage (
  mentor_id INTEGER NOT NULL REFERENCES mentor(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  url TEXT NOT NULL,
  PRIMARY KEY (mentor_id, position)
) STRICT, WITHOUT ROWID;

-- A merged mentor may stand for several records of the mentor library.
CREATE TABLE mentor_library (
  library_id TEXT PRIMARY KEY,
  mentor_id INTEGER NOT NULL REFERENCES mentor(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('active', 'retired', 'departed', 'deceased', 'removed')),
  record TEXT NOT NULL CHECK (json_valid(record))
) STRICT, WITHOUT ROWID;
CREATE INDEX mentor_library_mentor ON mentor_library (mentor_id);

CREATE TABLE library_update (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  library_id TEXT NOT NULL REFERENCES mentor_library(library_id) ON DELETE CASCADE,
  field TEXT NOT NULL CHECK (field IN ('name', 'research', 'sourceUrl', 'title',
    'primaryEmail', 'primaryAffiliation')),
  university TEXT NOT NULL DEFAULT '',
  school TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT '',
  original TEXT NOT NULL CHECK (json_valid(original)),
  incoming TEXT NOT NULL CHECK (json_valid(incoming)),
  CHECK (field = 'title' OR (university = '' AND school = '' AND department = '')),
  UNIQUE (library_id, field, university, school, department)
) STRICT;

CREATE TABLE tag (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  color TEXT NOT NULL,
  position INTEGER NOT NULL
) STRICT;

CREATE TABLE mentor_tag (
  mentor_id INTEGER NOT NULL REFERENCES mentor(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tag(id) ON DELETE CASCADE,
  PRIMARY KEY (tag_id, mentor_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX mentor_tag_mentor ON mentor_tag (mentor_id);

CREATE TABLE task (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('first', 'follow_up')),
  writer TEXT NOT NULL CHECK (writer IN ('ai', 'template')),
  template_id INTEGER REFERENCES template(id) ON DELETE SET NULL,
  model_config_id INTEGER REFERENCES model_config(id) ON DELETE SET NULL,
  template_subject TEXT,
  template_body_md TEXT,
  generation_paused_at INTEGER,
  generation_pause_reason TEXT,
  schedule TEXT NOT NULL CHECK (schedule IN ('now', 'window')),
  window_dates TEXT,            -- JSON array of 'YYYY-MM-DD'
  window_start TEXT,
  window_end TEXT,
  per_window INTEGER,
  state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'stopped')),
  created_at INTEGER NOT NULL,
  CHECK ((template_subject IS NULL) = (template_body_md IS NULL)),
  CHECK (writer <> 'template' OR template_subject IS NOT NULL),
  CHECK (generation_paused_at IS NOT NULL OR generation_pause_reason IS NULL),
  CHECK ((schedule = 'window') = (window_dates IS NOT NULL AND window_start IS NOT NULL
                                  AND window_end IS NOT NULL AND per_window IS NOT NULL))
) STRICT;

CREATE TABLE task_material (
  task_id INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  material_id INTEGER NOT NULL REFERENCES material(id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK (role IN ('reference', 'attachment')),
  PRIMARY KEY (task_id, material_id, role)
) STRICT, WITHOUT ROWID;

-- An email the app writes and sends. Large columns last.
CREATE TABLE email (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mentor_id INTEGER NOT NULL REFERENCES mentor(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES task(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('first', 'follow_up', 'reply')),
  reply_to TEXT,                -- Message-ID this email replies to
  -- The approved thread, kept even if the received message or its mailbox is deleted.
  refs TEXT,
  resend_of INTEGER UNIQUE REFERENCES email(id) ON DELETE SET NULL, -- the bounced email it sends again
  state TEXT NOT NULL CHECK (state IN ('generating', 'generation_failed', 'review', 'approved',
    'cloud', 'sending', 'maybe_sent', 'sent', 'bounced', 'failed', 'canceled')),
  generation_claim INTEGER NOT NULL DEFAULT 0,
  generation_queued_at INTEGER,
  generated_at INTEGER,
  planned_at INTEGER,
  latest_at INTEGER,            -- only an approved or cloud scheduled email has a deadline
  approval_order INTEGER,
  manual_schedule INTEGER NOT NULL DEFAULT 0 CHECK (manual_schedule IN (0, 1)),
  mailbox_id INTEGER REFERENCES mailbox(id) ON DELETE SET NULL,
  from_address TEXT,
  to_address TEXT COLLATE NOCASE, -- the mentor's address it was last handed over for
  model TEXT,
  message_id TEXT UNIQUE,
  copy_message_id TEXT UNIQUE,  -- of its copy found in the sent folder, which the provider may change
  sent_at INTEGER,              -- handed to SMTP (sending/maybe_sent, kept while waiting to be sent
                                -- again) or accepted (sent/bounced)
  error TEXT,
  cancel_reason TEXT,
  -- Handed to the official server: the id it knows the email by, the account it belongs to (its
  -- email and number on the server), and when it is to go, from mailbox_id. Uploading until the
  -- server has it.
  cloud_id TEXT UNIQUE,
  cloud_account TEXT,
  cloud_account_id INTEGER,
  cloud_at INTEGER,
  cloud_uploading INTEGER NOT NULL DEFAULT 0 CHECK (cloud_uploading IN (0, 1)),
  -- The official server handed it to the mail server, or tried to.
  by_cloud INTEGER NOT NULL DEFAULT 0 CHECK (by_cloud IN (0, 1)),
  -- Of an email handed over with a tracking image. The id is chosen in the handover's transaction
  -- and kept for every later attempt; the account whose quota it uses alone registers it.
  tracking_id TEXT UNIQUE,
  tracking_state TEXT CHECK (tracking_state IN ('pending', 'tracked', 'no_quota', 'no_plus', 'expired')),
  tracking_account TEXT,
  -- When the id first went out; registering it is given up REGISTER_WITHIN later, resends or not.
  tracking_chosen_at INTEGER,
  tracked_at INTEGER,           -- when the server took it; it counts opens for 180 days from then
  open_count INTEGER,
  first_opened_at INTEGER,
  last_opened_at INTEGER,
  -- The latest opens as the server keeps them, newest first (cloud_api::tracking::Open::times);
  -- replaced whole whenever the email's opens come.
  open_times TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(open_times) AND json_type(open_times) = 'array'),
  fact_check TEXT CHECK (fact_check IS NULL OR json_valid(fact_check)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  subject TEXT,
  body_md TEXT,
  html TEXT,
  text TEXT,
  CHECK ((kind = 'first') = (reply_to IS NULL)),
  CHECK (state NOT IN ('approved', 'cloud', 'sending', 'maybe_sent', 'sent', 'bounced', 'failed')
         OR (subject IS NOT NULL AND body_md IS NOT NULL AND html IS NOT NULL AND text IS NOT NULL)),
  CHECK (state NOT IN ('cloud', 'sending', 'maybe_sent', 'sent', 'bounced', 'failed') OR planned_at IS NOT NULL),
  CHECK (state <> 'approved' OR planned_at IS NOT NULL OR task_id IS NOT NULL),
  CHECK (latest_at IS NULL
         OR (state IN ('approved', 'cloud') AND planned_at IS NOT NULL AND latest_at > planned_at)),
  CHECK (state NOT IN ('sending', 'maybe_sent', 'sent', 'bounced')
         OR (message_id IS NOT NULL AND sent_at IS NOT NULL AND from_address IS NOT NULL)),
  -- An email to a mentor with no address fails before going out.
  CHECK (state NOT IN ('maybe_sent', 'sent', 'bounced') OR to_address IS NOT NULL),
  CHECK (state NOT IN ('generation_failed', 'maybe_sent', 'failed', 'bounced') OR error IS NOT NULL),
  CHECK (cancel_reason IS NULL OR state IN ('cloud', 'sending', 'maybe_sent', 'canceled')),
  CHECK (state <> 'canceled' OR cancel_reason IS NOT NULL),
  -- A first letter that never went before, with what the server sends it as.
  CHECK ((state = 'cloud') = (cloud_id IS NOT NULL)),
  CHECK (state <> 'cloud'
         OR (kind = 'first' AND cloud_account IS NOT NULL AND cloud_account_id IS NOT NULL
           AND cloud_at IS NOT NULL
           AND latest_at IS NOT NULL AND mailbox_id IS NOT NULL AND message_id IS NOT NULL
           AND from_address IS NOT NULL AND to_address IS NOT NULL AND sent_at IS NULL)),
  CHECK (state = 'cloud'
         OR (cloud_account IS NULL AND cloud_account_id IS NULL AND cloud_at IS NULL
           AND cloud_uploading = 0)),
  CHECK ((tracking_state IS NULL) = (tracking_id IS NULL)),
  CHECK ((tracking_account IS NULL) = (tracking_id IS NULL)),
  CHECK ((tracking_chosen_at IS NULL) = (tracking_id IS NULL)),
  CHECK ((tracked_at IS NOT NULL) = (tracking_state IS 'tracked'))
) STRICT;
CREATE INDEX email_out ON email (mentor_id, sent_at, kind)
  WHERE state IN ('maybe_sent', 'sent', 'bounced');
CREATE INDEX email_queue ON email (planned_at, id, latest_at) WHERE state = 'approved';
CREATE INDEX email_deadline ON email (latest_at, task_id) WHERE state = 'approved';
CREATE INDEX email_history ON email (sent_at DESC, id DESC) WHERE state IN ('sent', 'bounced');
CREATE INDEX email_mentor ON email (mentor_id, state);
-- What each mailbox has sent lately, and is to send from the official server, for its daily limit
-- and minimum interval.
CREATE INDEX email_mailbox_out ON email (mailbox_id, sent_at)
  WHERE state IN ('sending', 'maybe_sent', 'sent', 'bounced');
CREATE INDEX email_mailbox_cloud ON email (mailbox_id, cloud_at) WHERE state = 'cloud';
CREATE INDEX email_task ON email (task_id, state, approval_order, planned_at);
CREATE UNIQUE INDEX email_task_mentor ON email (mentor_id, task_id) WHERE task_id IS NOT NULL;
CREATE INDEX email_generation_queue ON email (generation_queued_at, id) WHERE state = 'generating';
CREATE INDEX email_attention ON email (state) WHERE state IN ('generation_failed', 'failed', 'maybe_sent');
CREATE UNIQUE INDEX email_contact_draft ON email (mentor_id)
  WHERE kind IN ('first', 'follow_up') AND task_id IS NULL AND state = 'review';
CREATE UNIQUE INDEX email_reply_draft ON email (mentor_id) WHERE kind = 'reply' AND state = 'review';
-- Trends select time intervals, which the outgoing index, starting with the mentor, cannot.
CREATE INDEX email_stats_time ON email (sent_at, mentor_id, state)
  WHERE state IN ('maybe_sent', 'sent', 'bounced');
CREATE INDEX email_generated_at ON email (generated_at, task_id)
  WHERE generated_at IS NOT NULL;

CREATE TABLE email_attachment (
  email_id INTEGER NOT NULL REFERENCES email(id) ON DELETE CASCADE,
  material_id INTEGER REFERENCES material(id) ON DELETE SET NULL,
  file_name TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (email_id, file_name)
) STRICT, WITHOUT ROWID;

-- About how much an email comes to as it goes to the official server: its letter and files.
CREATE VIEW email_size AS
SELECT e.id AS email_id, length(CAST(e.html AS BLOB)) + length(CAST(e.text AS BLOB))
    + coalesce((SELECT sum(a.size) FROM email_attachment a WHERE a.email_id = e.id), 0) AS size
FROM email e;

-- Outcomes written down here that the server is still to be told of, so that it deletes them.
CREATE TABLE cloud_ack (
  cloud_id TEXT PRIMARY KEY,
  account TEXT NOT NULL
) STRICT, WITHOUT ROWID;

-- A message seen in a mailbox that the app did not send. Large columns last.
CREATE TABLE message (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mailbox_id INTEGER NOT NULL REFERENCES mailbox(id) ON DELETE CASCADE,
  folder TEXT NOT NULL,
  uidvalidity INTEGER NOT NULL,
  uid INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('reply', 'auto_reply', 'sent')),
  message_id TEXT,
  in_reply_to TEXT,
  sent_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL, -- when the app stored it, which may be days after it was sent
  read_at INTEGER,
  outcome TEXT CHECK (outcome IN ('interested', 'no_slot', 'declined', 'unclear')),
  -- When AI looked for todos in this reply, whether or not it found any: turning 回信待办 on again
  -- does not look a second time.
  todos_extracted_at INTEGER,
  from_address TEXT NOT NULL,
  from_name TEXT,
  subject TEXT,
  refs TEXT,                    -- References: Message-IDs separated by spaces
  truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)), -- only the start of the body was read
  body_text TEXT,
  UNIQUE (mailbox_id, folder, uidvalidity, uid),
  CHECK (kind = 'reply' OR (read_at IS NULL AND outcome IS NULL AND todos_extracted_at IS NULL))
) STRICT;
-- One row per message, wherever it is seen again (docs/data-model.md#联系).
CREATE UNIQUE INDEX message_message_id ON message (message_id);
CREATE INDEX message_stats_time ON message (kind, sent_at);

CREATE TABLE message_mentor (
  mentor_id INTEGER NOT NULL REFERENCES mentor(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  bounce_reason TEXT,           -- mail sent to this mentor came back; a message to several may for some
  PRIMARY KEY (mentor_id, message_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX message_mentor_message ON message_mentor (message_id);

-- Sender and sending plan resolve the same responsible mailbox.
CREATE VIEW email_own_mailbox AS
SELECT e.id AS email_id,
  CASE WHEN e.kind IN ('reply', 'follow_up') THEN coalesce(m.mailbox_id,
    (SELECT p.mailbox_id FROM email p
     WHERE p.mentor_id = e.mentor_id
       AND (p.message_id = e.reply_to OR p.copy_message_id = e.reply_to)),
    (SELECT r.mailbox_id FROM message r
     JOIN message_mentor mm ON mm.message_id = r.id
     WHERE mm.mentor_id = e.mentor_id AND r.message_id = e.reply_to
       AND r.kind = CASE e.kind WHEN 'reply' THEN 'reply' ELSE 'sent' END))
  ELSE m.mailbox_id END AS mailbox_id
FROM email e
JOIN mentor m ON m.id = e.mentor_id;

CREATE TABLE reply_processing (
  message_id INTEGER NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('outcome', 'todos')),
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'failed')),
  claim INTEGER NOT NULL DEFAULT 0 CHECK (claim >= 0),
  error TEXT,
  PRIMARY KEY (message_id, action),
  CHECK ((state = 'failed') = (error IS NOT NULL)),
  CHECK (error IS NULL OR error <> '')
) STRICT, WITHOUT ROWID;

CREATE TABLE todo (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mentor_id INTEGER NOT NULL REFERENCES mentor(id) ON DELETE CASCADE,
  message_id INTEGER REFERENCES message(id) ON DELETE SET NULL,
  text TEXT NOT NULL CHECK (length(trim(text)) BETWEEN 1 AND 100 AND text = trim(text)),
  due_date TEXT CHECK (due_date IS NULL OR
    (length(due_date) = 10 AND due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
     AND date(due_date, '+0 days') IS due_date)),
  due_time TEXT CHECK (due_time IS NULL OR
    (length(due_time) = 5 AND due_time GLOB '[0-2][0-9]:[0-5][0-9]' AND due_time < '24:00')),
  done_at INTEGER,
  reminded_at INTEGER,
  created_at INTEGER NOT NULL,
  due_changed_at INTEGER NOT NULL,
  CHECK (due_time IS NULL OR due_date IS NOT NULL),
  CHECK (reminded_at IS NULL OR due_date IS NOT NULL)
) STRICT;
CREATE INDEX todo_open ON todo (due_date IS NULL, due_date, coalesce(due_time, '24:00'), id)
  WHERE done_at IS NULL;
CREATE INDEX todo_reminder ON todo (due_date)
  WHERE done_at IS NULL AND reminded_at IS NULL AND due_date IS NOT NULL;
CREATE INDEX todo_mentor ON todo (mentor_id, created_at, id);

-- Every call to a model. One whose provider did not say what it took has no tokens.
CREATE TABLE usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  model_config_id INTEGER REFERENCES model_config(id) ON DELETE SET NULL,
  model TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('crawl', 'match', 'draft', 'rewrite', 'fact_check',
    'reply_outcome', 'reply_todos')),
  crawl_id INTEGER REFERENCES crawl(id) ON DELETE SET NULL,
  mentor_id INTEGER REFERENCES mentor(id) ON DELETE SET NULL,
  email_id INTEGER REFERENCES email(id) ON DELETE SET NULL,
  input_tokens INTEGER,
  cached_tokens INTEGER,
  output_tokens INTEGER,
  -- Whether it fell in its provider's off-peak hours, which charge the off-peak prices.
  off_peak INTEGER NOT NULL DEFAULT 0 CHECK (off_peak IN (0, 1)),
  -- An answered call took this long, from sending the request to the answer's end; a failed one
  -- has its reason, and which kind of failure it was in the app's own words.
  took_ms INTEGER CHECK (took_ms >= 0),
  error TEXT CHECK (error IS NULL OR json_valid(error)),
  failure_kind TEXT,
  -- The three counts come together, and a failed call took none that is known.
  CHECK ((input_tokens IS NULL) = (cached_tokens IS NULL)
    AND (input_tokens IS NULL) = (output_tokens IS NULL)),
  CHECK (error IS NULL OR input_tokens IS NULL),
  CHECK ((error IS NULL) = (took_ms IS NOT NULL)),
  CHECK ((error IS NULL) = (failure_kind IS NULL))
) STRICT;
CREATE INDEX usage_at ON usage (at);
CREATE INDEX usage_crawl ON usage (crawl_id) WHERE crawl_id IS NOT NULL;
-- Deleting a mentor or an email unlinks its calls, which would otherwise read through the table.
CREATE INDEX usage_mentor ON usage (mentor_id) WHERE mentor_id IS NOT NULL;
CREATE INDEX usage_email ON usage (email_id) WHERE email_id IS NOT NULL;

-- One crawl of the user's: of a website, of what an Agent submits, or to enrich mentors already in
-- the list.
CREATE TABLE crawl (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('site', 'agent', 'mentors')),
  university TEXT,
  school TEXT,
  start_urls TEXT,              -- JSON array
  limits TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(limits)),
  model_config_id INTEGER REFERENCES model_config(id) ON DELETE SET NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'paused', 'done', 'failed', 'canceled')),
  error TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  reported_at INTEGER,
  CHECK ((kind = 'site') = (start_urls IS NOT NULL)),
  CHECK (start_urls IS NULL OR (json_valid(start_urls) AND json_type(start_urls) = 'array')),
  CHECK ((state IN ('done', 'failed', 'canceled')) = (finished_at IS NOT NULL)),
  CHECK (state != 'failed' OR error IS NOT NULL)
) STRICT;

CREATE TABLE crawl_run (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  crawl_id INTEGER NOT NULL REFERENCES crawl(id) ON DELETE CASCADE,
  app_version TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
) STRICT;
CREATE INDEX crawl_run_crawl ON crawl_run (crawl_id);

-- Large columns last.
CREATE TABLE crawl_page (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  crawl_id INTEGER NOT NULL REFERENCES crawl(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('entry', 'list', 'profile', 'enrich_profile', 'enrich_child')),
  steps TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(steps) AND json_type(steps) = 'array'),
  candidate_id INTEGER REFERENCES candidate(id) ON DELETE CASCADE,
  -- The candidate a list's profile page was last read for, chosen when it is claimed and moved to
  -- whom they merge into, so the result counts for them however the links change meanwhile.
  target_id INTEGER REFERENCES candidate(id) ON DELETE SET NULL,
  scope_url TEXT,
  depth INTEGER NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 2),
  work_state TEXT NOT NULL DEFAULT 'done' CHECK (work_state IN ('queued', 'running', 'done')),
  claim INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL CHECK (mode IN ('http', 'webview')),
  status TEXT NOT NULL CHECK (status IN ('success', 'failed', 'needs_browser')),
  error TEXT,
  fetched_at INTEGER,
  -- The numbers of the links the model gave people as their pages, as it gave them, on a page it
  -- read for lists; none on a page it did not read so. A page a link too far reading alike follows
  -- only these, and leads elsewhere only where one of them does.
  given_links TEXT
    CHECK (given_links IS NULL OR (json_valid(given_links) AND json_type(given_links) = 'array')),
  text TEXT,
  CHECK ((status = 'success') = (error IS NULL)),
  CHECK (status != 'success' OR text IS NOT NULL),
  CHECK ((candidate_id IS NOT NULL) = (kind IN ('enrich_profile', 'enrich_child'))),
  CHECK (target_id IS NULL OR kind = 'profile')
) STRICT;
CREATE UNIQUE INDEX crawl_page_url ON crawl_page (crawl_id, url, steps) WHERE candidate_id IS NULL;
CREATE UNIQUE INDEX crawl_page_candidate_url ON crawl_page (candidate_id, url, steps)
  WHERE candidate_id IS NOT NULL;
CREATE INDEX crawl_page_models ON crawl_page (crawl_id, candidate_id)
  WHERE work_state != 'done' OR status != 'success';
CREATE INDEX crawl_page_kind_progress ON crawl_page (crawl_id, kind, work_state, status);
CREATE INDEX crawl_page_queue ON crawl_page (work_state, crawl_id, id);
CREATE INDEX crawl_page_progress ON crawl_page (crawl_id, work_state, status);
CREATE INDEX crawl_page_target ON crawl_page (target_id) WHERE target_id IS NOT NULL;

CREATE TABLE candidate (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  crawl_id INTEGER REFERENCES crawl(id) ON DELETE SET NULL,
  list_page_id INTEGER REFERENCES crawl_page(id) ON DELETE SET NULL,
  profile_page_id INTEGER REFERENCES crawl_page(id) ON DELETE SET NULL,
  profile_url TEXT,
  profile_fields TEXT CHECK (profile_fields IS NULL OR json_valid(profile_fields)),
  match_names TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(match_names)),
  match_schools TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(match_schools)),
  evidence TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence)),
  review TEXT NOT NULL CHECK (review IN ('pending', 'accepted', 'rejected', 'merged')),
  mentor_id INTEGER REFERENCES mentor(id) ON DELETE SET NULL,
  enrich TEXT NOT NULL CHECK (enrich IN ('none', 'queued', 'running', 'done')),
  enrich_changes TEXT CHECK (enrich_changes IS NULL OR (json_valid(enrich_changes) AND json_type(enrich_changes) = 'array')),
  enrich_error TEXT,
  name TEXT NOT NULL,
  aliases TEXT,                 -- JSON arrays, in the order found
  emails TEXT,
  affiliations TEXT,            -- of {university, school, department, title}
  homepages TEXT,
  source_url TEXT,
  research TEXT,
  papers TEXT,
  note TEXT,
  CHECK (aliases IS NULL OR (json_valid(aliases) AND json_type(aliases) = 'array')),
  CHECK (emails IS NULL OR (json_valid(emails) AND json_type(emails) = 'array')),
  CHECK (affiliations IS NULL OR (json_valid(affiliations) AND json_type(affiliations) = 'array')),
  CHECK (homepages IS NULL OR (json_valid(homepages) AND json_type(homepages) = 'array')),
  CHECK (papers IS NULL OR (json_valid(papers) AND json_type(papers) = 'array')),
  UNIQUE (crawl_id, profile_url)
) STRICT;
CREATE INDEX candidate_review ON candidate ((review != 'pending'), id, crawl_id);
CREATE INDEX candidate_name ON candidate (crawl_id, name);
CREATE INDEX candidate_crawl ON candidate (crawl_id, review);
CREATE INDEX candidate_list_page ON candidate (list_page_id) WHERE list_page_id IS NOT NULL;
CREATE INDEX candidate_profile_page ON candidate (profile_page_id) WHERE profile_page_id IS NOT NULL;
CREATE INDEX candidate_mentor ON candidate (mentor_id) WHERE mentor_id IS NOT NULL;

CREATE TABLE candidate_profile (
  candidate_id INTEGER NOT NULL REFERENCES candidate(id) ON DELETE CASCADE,
  crawl_id INTEGER REFERENCES crawl(id) ON DELETE SET NULL,
  url TEXT NOT NULL,
  -- When the page at this link, read for the candidate, proved not to be theirs: the link no
  -- longer identifies them until a page read for them again proves it is.
  mismatched_at INTEGER,
  PRIMARY KEY (candidate_id, url)
) STRICT, WITHOUT ROWID;
CREATE INDEX candidate_profile_url ON candidate_profile (crawl_id, url);

-- A mentor's candidate a re-run crawl found stays to be reviewed; one made only to enrich the
-- mentor goes with its record.
CREATE TRIGGER crawl_delete_candidates BEFORE DELETE ON crawl BEGIN
  DELETE FROM candidate
  WHERE crawl_id = old.id AND review = 'pending' AND (mentor_id IS NULL OR old.kind = 'mentors');
END;

-- Else it would lose its mentor and, accepted, bring them back as new.
CREATE TRIGGER mentor_delete_enrichment BEFORE DELETE ON mentor BEGIN
  DELETE FROM candidate
  WHERE mentor_id = old.id AND review = 'pending'
    AND crawl_id IN (SELECT id FROM crawl WHERE kind = 'mentors');
END;

-- How far receiving has got in a folder: mail after last_uid is new.
CREATE TABLE mailbox_folder (
  mailbox_id INTEGER NOT NULL REFERENCES mailbox(id) ON DELETE CASCADE,
  folder TEXT NOT NULL,         -- the server's name, in modified UTF-7
  role TEXT NOT NULL CHECK (role IN ('inbox', 'sent')),
  uidvalidity INTEGER NOT NULL,
  last_uid INTEGER NOT NULL,
  PRIMARY KEY (mailbox_id, folder)
) STRICT, WITHOUT ROWID;

-- Mentor addresses whose earlier mail is still to be looked up in a mailbox.
CREATE TABLE mentor_scan (
  mailbox_id INTEGER NOT NULL REFERENCES mailbox(id) ON DELETE CASCADE,
  address TEXT NOT NULL COLLATE NOCASE
    REFERENCES mentor_email(address) ON DELETE CASCADE ON UPDATE CASCADE,
  PRIMARY KEY (mailbox_id, address)
) STRICT, WITHOUT ROWID;
CREATE INDEX mentor_scan_address ON mentor_scan (address);

-- A new mentor address is looked up in every mailbox; a mailbox moved to another account starts
-- receiving afresh (docs/data-model.md#个人资料和配置).
CREATE TRIGGER mentor_scan_ai AFTER INSERT ON mentor_email BEGIN
  INSERT INTO mentor_scan (mailbox_id, address) SELECT id, NEW.address FROM mailbox;
END;

CREATE TRIGGER mailbox_folder_reset AFTER UPDATE OF address, imap_host ON mailbox
WHEN NEW.address IS NOT OLD.address OR NEW.imap_host IS NOT OLD.imap_host BEGIN
  DELETE FROM mailbox_folder WHERE mailbox_id = NEW.id;
END;

-- What the mailbox was paused for in the cloud goes with its last email there.
CREATE TRIGGER email_au_cloud AFTER UPDATE OF state ON email
WHEN OLD.state = 'cloud' AND NEW.state <> 'cloud' BEGIN
  UPDATE mailbox SET cloud_paused_until = NULL, cloud_pause_reason = NULL, cloud_stale = 0
  WHERE id = OLD.mailbox_id
    AND NOT EXISTS (SELECT 1 FROM email WHERE mailbox_id = OLD.mailbox_id AND state = 'cloud');
END;

-- An id that never left the computer goes with the attempt, so that a retry decides afresh whether
-- the quota covers it: a pending id is one that may be out. Writes therefore set sent_at to its
-- final value at once, never to NULL on the way to an earlier attempt's time.
CREATE TRIGGER email_au_tracking_unsent AFTER UPDATE OF sent_at ON email
WHEN NEW.sent_at IS NULL AND NEW.tracking_state = 'pending' BEGIN
  UPDATE email SET tracking_id = NULL, tracking_state = NULL, tracking_account = NULL,
    tracking_chosen_at = NULL
  WHERE id = NEW.id;
END;

-- Phones paired for using the app remotely (docs/design.md#手机远程). The pairing key stays on
-- this computer: the interface cannot read it, and backups leave it out.
CREATE TABLE phone (
  id TEXT PRIMARY KEY CHECK (length(id) = 32),
  name TEXT NOT NULL,
  key BLOB NOT NULL CHECK (length(key) = 32),
  paired_at INTEGER NOT NULL,
  seen_at INTEGER
) STRICT;

-- Logging into another account leaves the room, with the phones paired in it; logging out and in
-- again with the same account keeps them.
CREATE TRIGGER account_phone_room AFTER INSERT ON account
WHEN NEW.server_id IS NOT (SELECT phone_room_account FROM profile) BEGIN
  DELETE FROM phone;
  UPDATE profile SET phone_room = NULL, phone_room_account = NULL;
END;

-- Uploaded objects belong to one key: a new one (a changed password) uploads everything again.
CREATE TRIGGER account_backup_key AFTER UPDATE OF backup_key ON account
WHEN NEW.backup_key IS NOT OLD.backup_key BEGIN
  DELETE FROM cloud_backup_material;
  UPDATE profile SET cloud_backup_commit = NULL;
END;

-- Logging out or into another account turns cloud backup and tracking off; they belonged to that
-- account.
CREATE TRIGGER account_ad AFTER DELETE ON account BEGIN
  DELETE FROM cloud_backup_material;
  UPDATE profile SET email_tracking = 0, cloud_backup = 0, last_backup_at = NULL,
    cloud_backup_commit = NULL, cloud_backup_replace = NULL, cloud_backup_failed_at = NULL,
    cloud_backup_error = NULL;
END;

-- Anonymous usage statistics (docs/data-model.md#使用统计); none of it goes into backups.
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

-- Contact summary: the one place derived data is stored. Only the triggers below write it,
-- recomputing the affected mentors from mentor_contact_live; a test checks the two stay equal.
CREATE TABLE mentor_contact (
  mentor_id INTEGER PRIMARY KEY REFERENCES mentor(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('contacted', 'replied', 'bounced')),
  last_out_at INTEGER,
  last_reply_at INTEGER,
  contact_count INTEGER NOT NULL,
  unread INTEGER NOT NULL CHECK (unread IN (0, 1)),
  outcome TEXT CHECK (outcome IN ('interested', 'no_slot', 'declined', 'unclear')),
  opened INTEGER CHECK (opened IN (0, 1)),
  CHECK (status = 'replied' OR outcome IS NULL)
) STRICT;
CREATE INDEX mentor_contact_status ON mentor_contact (status, outcome);
CREATE INDEX mentor_contact_unread ON mentor_contact (mentor_id) WHERE unread = 1;
CREATE INDEX mentor_contact_unanswered ON mentor_contact (last_out_at, mentor_id)
  WHERE status = 'contacted';

-- Contact events are shared by the live summary and statistics. Keep the two sources separate:
-- SQLite can push a mentor predicate into each simple view in the write triggers.
CREATE VIEW contact_email AS
SELECT mentor_id, kind, state, sent_at FROM email
WHERE state IN ('maybe_sent', 'sent', 'bounced');

CREATE VIEW contact_message AS
SELECT id, kind, sent_at, in_reply_to, read_at, outcome FROM message WHERE kind IN ('sent', 'reply');

-- The one definition of the contact summary (docs/data-model.md#联系状态). Each column filters by
-- mentor inside its own subquery: SQLite does not push a correlated mentor_id into a shared UNION
-- or aggregate, and the triggers below run this for one mentor at a time on every write. Each
-- lookup starts with the mentor's links (CROSS JOIN fixes the order): a global time index must not
-- make writes scan mail for other mentors.
CREATE VIEW mentor_contact_live AS
SELECT mentor_id,
       CASE WHEN last_reply_at IS NOT NULL THEN 'replied'
            WHEN last_bounced_at = last_out_at THEN 'bounced'
            ELSE 'contacted' END AS status,
       last_out_at, last_reply_at, contact_count,
       coalesce(last_unread_at > coalesce(last_out_at, 0), 0) AS unread, outcome,
       -- Of the latest letter out, when it went with a tracking image the server took; ties go
       -- to the app's letters, as for follow-ups.
       (SELECT CASE WHEN tracking_state = 'tracked' THEN coalesce(open_count, 0) > 0 END
        FROM email
        WHERE mentor_id = s.mentor_id AND state IN ('maybe_sent', 'sent', 'bounced')
          AND sent_at = s.last_out_at
        ORDER BY id DESC LIMIT 1) AS opened
FROM (SELECT m.id AS mentor_id,
             (SELECT max(at) FROM (
                SELECT max(sent_at) AS at FROM contact_email
                WHERE mentor_id = m.id
                UNION ALL
                SELECT max(msg.sent_at) FROM message_mentor mm CROSS JOIN contact_message msg ON msg.id = mm.message_id
                WHERE mm.mentor_id = m.id AND msg.kind = 'sent')) AS last_out_at,
             (SELECT max(at) FROM (
                SELECT max(CASE WHEN state = 'bounced' THEN sent_at END) AS at FROM contact_email
                WHERE mentor_id = m.id
                UNION ALL
                SELECT max(msg.sent_at) FROM message_mentor mm CROSS JOIN contact_message msg ON msg.id = mm.message_id
                WHERE mm.mentor_id = m.id AND msg.kind = 'sent' AND mm.bounce_reason IS NOT NULL)) AS last_bounced_at,
             (SELECT count(*) FROM contact_email
              WHERE mentor_id = m.id AND kind = 'first')
             + (SELECT count(*) FROM message_mentor mm CROSS JOIN contact_message msg ON msg.id = mm.message_id
                WHERE mm.mentor_id = m.id AND msg.kind = 'sent' AND msg.in_reply_to IS NULL) AS contact_count,
             (SELECT max(msg.sent_at) FROM message_mentor mm CROSS JOIN contact_message msg ON msg.id = mm.message_id
              WHERE mm.mentor_id = m.id AND msg.kind = 'reply') AS last_reply_at,
             (SELECT max(msg.sent_at) FROM message_mentor mm CROSS JOIN contact_message msg ON msg.id = mm.message_id
              WHERE mm.mentor_id = m.id AND msg.kind = 'reply' AND msg.read_at IS NULL) AS last_unread_at,
             (SELECT msg.outcome FROM message_mentor mm CROSS JOIN contact_message msg ON msg.id = mm.message_id
              WHERE mm.mentor_id = m.id AND msg.kind = 'reply' AND msg.outcome IS NOT NULL
              ORDER BY msg.sent_at DESC, msg.id DESC LIMIT 1) AS outcome
      FROM mentor m) s
WHERE last_out_at IS NOT NULL OR last_reply_at IS NOT NULL;

CREATE VIEW mentor_contact_first AS
SELECT mentor_id, min(first_at) AS first_at, min(reply_at) AS reply_at FROM (
  SELECT mentor_id, min(sent_at) AS first_at, NULL AS reply_at FROM contact_email GROUP BY mentor_id
  UNION ALL
  SELECT mm.mentor_id, min(CASE WHEN msg.kind = 'sent' THEN msg.sent_at END),
    min(CASE WHEN msg.kind = 'reply' THEN msg.sent_at END)
  FROM message_mentor mm JOIN contact_message msg ON msg.id = mm.message_id GROUP BY mm.mentor_id
) GROUP BY mentor_id;

CREATE TRIGGER email_ai AFTER INSERT ON email BEGIN
  DELETE FROM mentor_contact WHERE mentor_id = NEW.mentor_id;
  INSERT INTO mentor_contact SELECT * FROM mentor_contact_live WHERE mentor_id = NEW.mentor_id;
END;

CREATE TRIGGER email_ad AFTER DELETE ON email BEGIN
  DELETE FROM mentor_contact WHERE mentor_id = OLD.mentor_id;
  INSERT INTO mentor_contact SELECT * FROM mentor_contact_live WHERE mentor_id = OLD.mentor_id;
END;

CREATE TRIGGER email_au AFTER UPDATE OF mentor_id, kind, state, sent_at ON email BEGIN
  DELETE FROM mentor_contact WHERE mentor_id IN (OLD.mentor_id, NEW.mentor_id);
  INSERT INTO mentor_contact SELECT * FROM mentor_contact_live WHERE mentor_id IN (OLD.mentor_id, NEW.mentor_id);
END;

CREATE TRIGGER email_au_tracking AFTER UPDATE OF tracking_state, open_count ON email BEGIN
  DELETE FROM mentor_contact WHERE mentor_id = NEW.mentor_id;
  INSERT INTO mentor_contact SELECT * FROM mentor_contact_live WHERE mentor_id = NEW.mentor_id;
END;

CREATE TRIGGER message_mentor_ai AFTER INSERT ON message_mentor BEGIN
  DELETE FROM mentor_contact WHERE mentor_id = NEW.mentor_id;
  INSERT INTO mentor_contact SELECT * FROM mentor_contact_live WHERE mentor_id = NEW.mentor_id;
END;

CREATE TRIGGER message_mentor_ad AFTER DELETE ON message_mentor BEGIN
  DELETE FROM mentor_contact WHERE mentor_id = OLD.mentor_id;
  INSERT INTO mentor_contact SELECT * FROM mentor_contact_live WHERE mentor_id = OLD.mentor_id;
END;

CREATE TRIGGER message_mentor_au AFTER UPDATE ON message_mentor BEGIN
  DELETE FROM mentor_contact WHERE mentor_id IN (OLD.mentor_id, NEW.mentor_id);
  INSERT INTO mentor_contact SELECT * FROM mentor_contact_live WHERE mentor_id IN (OLD.mentor_id, NEW.mentor_id);
END;

CREATE TRIGGER message_au AFTER UPDATE OF kind, sent_at, read_at, in_reply_to, outcome ON message BEGIN
  DELETE FROM mentor_contact
  WHERE mentor_id IN (SELECT mentor_id FROM message_mentor WHERE message_id = NEW.id);
  INSERT INTO mentor_contact SELECT * FROM mentor_contact_live
  WHERE mentor_id IN (SELECT mentor_id FROM message_mentor WHERE message_id = NEW.id);
END;
