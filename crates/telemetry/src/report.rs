//! A day's report, read from the database: the counts kept for it, what the database holds of
//! that day, and how the app was set up.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use cloud_api::telemetry::{Amount, Arch, Days, Os, Report};
use model::usage::Purpose;
use sqlx::SqliteConnection;

use crate::{Name, band, took};

/// What the host knows of the computer and the app.
#[derive(Debug, Clone)]
pub struct Host {
    pub version: &'static str,
    pub os: Os,
    /// "0" where the system does not say.
    pub os_version: &'static str,
    pub arch: Arch,
    pub autostart: bool,
}

#[cfg(target_os = "windows")]
const OS: Os = Os::Windows;
#[cfg(target_os = "macos")]
const OS: Os = Os::Macos;
#[cfg(target_arch = "x86_64")]
const ARCH: Arch = Arch::X86_64;
#[cfg(target_arch = "aarch64")]
const ARCH: Arch = Arch::Aarch64;

impl Host {
    pub fn current(autostart: bool) -> Self {
        // Reading it may run a program, such as sw_vers on macOS.
        static OS_VERSION: OnceLock<String> = OnceLock::new();
        let os_version = OS_VERSION.get_or_init(|| {
            let version: String = os_info::get()
                .version()
                .to_string()
                .chars()
                .filter(|c| c.is_ascii_digit() || *c == '.')
                .take(20)
                .collect();
            if version.is_empty() {
                "0".into()
            } else {
                version
            }
        });
        Host {
            version: env!("CARGO_PKG_VERSION"),
            os: OS,
            os_version,
            arch: ARCH,
            autostart,
        }
    }
}

/// The value among `known` that `value` is, or "other": what the database holds is passed on only
/// as the app's own words.
pub(crate) fn known(value: &str, known: &[&'static str]) -> &'static str {
    known
        .iter()
        .find(|k| **k == value)
        .copied()
        .unwrap_or("other")
}

pub(crate) fn mail_provider(id: Option<&str>) -> &'static str {
    match id {
        None => "removed",
        Some(mailbox::providers::CUSTOM) => "custom",
        Some(id) => mailbox::providers::find(id).map_or("other", |p| p.id),
    }
}

fn model_provider(id: Option<&str>) -> &'static str {
    match id {
        None => "removed",
        Some(model::providers::CUSTOM) => "custom",
        Some(id) => model::providers::find(id).map_or("other", |p| p.id),
    }
}

fn model_name(provider: &str, name: &str) -> &'static str {
    model::providers::find(provider)
        .and_then(|p| p.models.iter().find(|m| m.name == name))
        .map_or("other", |m| m.name)
}

fn purpose(purpose: Purpose) -> &'static str {
    match purpose {
        Purpose::Crawl => "crawl",
        Purpose::Match => "match",
        Purpose::Draft => "draft",
        Purpose::Rewrite => "rewrite",
        Purpose::FactCheck => "fact_check",
        Purpose::ReplyOutcome => "reply_outcome",
        Purpose::ReplyTodos => "reply_todos",
    }
}

/// A model failure's kind as `model` wrote it down, or "other" for one written before kinds were.
fn failure_kind(kind: &str) -> &'static str {
    known(kind, model::FAILURE_KINDS)
}

pub(crate) const EMAIL_KINDS: &[&str] = &["first", "follow_up", "reply"];
const OUTCOMES: &[&str] = &["interested", "no_slot", "declined", "unclear"];

/// What a report is being made of.
#[derive(Default)]
struct Made {
    flags: BTreeSet<String>,
    amounts: BTreeMap<String, Amount>,
    counts: BTreeMap<String, u32>,
}

impl Made {
    fn flag(&mut self, on: bool, name: Name) {
        if on {
            self.flags.insert(name.0);
        }
    }

    fn add(&mut self, name: Name, n: i64) {
        let n = u32::try_from(n.max(0)).unwrap_or(u32::MAX);
        if n > 0 {
            let count = self.counts.entry(name.0).or_default();
            *count = count.saturating_add(n).min(cloud_api::telemetry::MAX_COUNT);
        }
    }

    fn amount(&mut self, name: Name, n: i64) {
        self.amounts
            .insert(name.0, Amount::of(u64::try_from(n).unwrap_or(0)));
    }
}

/// The report of `day`, as the database holds it at `now`, with a new random id.
pub(crate) async fn make(
    conn: &mut SqliteConnection,
    day: &str,
    now: i64,
    host: &Host,
) -> Result<Report, sqlx::Error> {
    let days = sqlx::query!(
        r#"SELECT min(day) AS "first!: String", count(*) AS "used!: i64",
          NOT EXISTS (
            SELECT 1 FROM telemetry_day
            WHERE day >= date(?1, 'weekday 0', '-6 days') AND day < ?1
          ) AS "first_in_week!: bool",
          NOT EXISTS (
            SELECT 1 FROM telemetry_day WHERE day >= date(?1, 'start of month') AND day < ?1
          ) AS "first_in_month!: bool"
        FROM (SELECT day FROM telemetry_day WHERE day < ?1 UNION SELECT ?1 AS day)"#,
        day
    )
    .fetch_one(&mut *conn)
    .await?;
    let bounds = sqlx::query!(
        r#"SELECT CAST(strftime('%s', ?1, 'utc') AS INTEGER) * 1000 AS "start!: i64",
          CAST(strftime('%s', date(?1, '+1 day'), 'utc') AS INTEGER) * 1000 AS "end!: i64""#,
        day
    )
    .fetch_one(&mut *conn)
    .await?;
    let (start, end) = (bounds.start, bounds.end);
    let mut made = Made::default();
    made.flag(days.first_in_week, Name::new(&["first_in_week"]));
    made.flag(days.first_in_month, Name::new(&["first_in_month"]));
    setup(conn, now, host, &mut made).await?;
    day_counts(conn, start, end, &mut made).await?;
    for row in sqlx::query!(r#"SELECT name, n FROM telemetry_count WHERE day = ?"#, day)
        .fetch_all(&mut *conn)
        .await?
    {
        // Added to the same names read from the database, such as emails sent here and by the
        // official server.
        made.add(Name(row.name), row.n);
    }
    ever(conn, &mut made).await?;
    Ok(Report {
        id: uuid::Uuid::new_v4().simple().to_string(),
        date: day.into(),
        first_used: days.first,
        version: host.version.into(),
        os: host.os,
        os_version: host.os_version.into(),
        arch: host.arch,
        days_used: Days::of(u64::try_from(days.used).unwrap_or(0)),
        flags: made.flags,
        amounts: made.amounts,
        counts: made.counts,
    })
}

/// How the app is set up now.
async fn setup(
    conn: &mut SqliteConnection,
    now: i64,
    host: &Host,
    made: &mut Made,
) -> Result<(), sqlx::Error> {
    let p = sqlx::query!(
        r#"SELECT p.onboarded AS "onboarded: bool", p.rotation,
          p.email_tracking AS "tracking: bool", p.cloud_backup AS "cloud_backup: bool",
          p.phone_access AS "phone: bool", p.agent_access AS "agent: bool",
          p.ai_fact_check AS "fact_check: bool", p.ai_reply_outcome AS "reply_outcome: bool",
          p.ai_reply_todos AS "reply_todos: bool",
          p.name IS NOT NULL AS "named!: bool",
          EXISTS (SELECT 1 FROM material) AS "material!: bool",
          EXISTS (SELECT 1 FROM template) AS "template!: bool",
          EXISTS (SELECT 1 FROM task) AS "task!: bool",
          EXISTS (SELECT 1 FROM account WHERE token IS NOT NULL) AS "signed_in!: bool",
          coalesce((SELECT tracking_until FROM account), 0) > ?1 AS "plus!: bool",
          (SELECT count(*) FROM mentor WHERE trashed_at IS NULL) AS "mentors!: i64",
          (SELECT count(*) FROM email WHERE state IN ('maybe_sent', 'sent', 'bounced'))
            AS "sent!: i64",
          (SELECT count(*) FROM message WHERE kind = 'reply') AS "replies!: i64"
        FROM profile p"#,
        now
    )
    .fetch_one(&mut *conn)
    .await?;
    let switches = [
        ("tracking", p.tracking),
        ("cloud_backup", p.cloud_backup),
        ("phone", p.phone),
        ("agent", p.agent),
        ("autostart", host.autostart),
        ("fact_check", p.fact_check),
        ("reply_outcome", p.reply_outcome),
        ("reply_todos", p.reply_todos),
    ];
    for (switch, on) in switches {
        made.flag(on, Name::new(&["switch", switch]));
    }
    made.flag(
        true,
        Name::new(&["rotation", known(&p.rotation, &["failover", "per_email"])]),
    );
    made.flag(p.signed_in, Name::new(&["signed_in"]));
    made.flag(p.plus, Name::new(&["plus"]));
    made.flag(p.onboarded, Name::new(&["onboarded"]));
    made.amount(Name::new(&["mentors"]), p.mentors);
    made.amount(Name::new(&["sent"]), p.sent);
    made.amount(Name::new(&["replies"]), p.replies);
    for row in sqlx::query!(
        r#"SELECT outcome AS "outcome!", count(*) AS "n!: i64" FROM message
        WHERE outcome IS NOT NULL GROUP BY outcome"#
    )
    .fetch_all(&mut *conn)
    .await?
    {
        made.amount(
            Name::new(&["replies", known(&row.outcome, OUTCOMES)]),
            row.n,
        );
    }
    let mailboxes = sqlx::query!("SELECT provider, daily_limit, min_interval_s FROM mailbox")
        .fetch_all(&mut *conn)
        .await?;
    for m in &mailboxes {
        made.add(Name::new(&["mailbox", mail_provider(Some(&m.provider))]), 1);
        let limit = band(
            m.daily_limit,
            &[(20, "lt20"), (50, "lt50"), (100, "lt100"), (200, "lt200")],
            "ge200",
        );
        made.add(Name::new(&["daily_limit", limit]), 1);
        let interval = band(
            m.min_interval_s,
            &[
                (30, "lt30s"),
                (60, "lt60s"),
                (180, "lt180s"),
                (600, "lt600s"),
            ],
            "ge600s",
        );
        made.add(Name::new(&["interval", interval]), 1);
    }
    let models = sqlx::query!("SELECT provider, model FROM model_config")
        .fetch_all(&mut *conn)
        .await?;
    for m in &models {
        made.add(
            Name::new(&[
                "model",
                model_provider(Some(&m.provider)),
                model_name(&m.provider, &m.model),
            ]),
            1,
        );
    }
    let steps = [
        ("name", p.named),
        ("mailbox", !mailboxes.is_empty()),
        ("model", !models.is_empty()),
        ("material", p.material),
        ("template", p.template),
        ("mentor", p.mentors > 0),
        ("task", p.task),
    ];
    for (step, done) in steps {
        made.flag(done, Name::new(&["onboarding", step]));
    }
    Ok(())
}

/// What the database holds of the day from `start` to `end`.
async fn day_counts(
    conn: &mut SqliteConnection,
    start: i64,
    end: i64,
    made: &mut Made,
) -> Result<(), sqlx::Error> {
    for row in sqlx::query!(
        r#"SELECT m.provider AS "provider?", e.kind, e.state, count(*) AS "n!: i64"
        FROM email e LEFT JOIN mailbox m ON m.id = e.mailbox_id
        WHERE e.state IN ('maybe_sent', 'sent', 'bounced') AND e.by_cloud = 0
          AND e.sent_at >= ?1 AND e.sent_at < ?2
        GROUP BY 1, 2, 3"#,
        start,
        end
    )
    .fetch_all(&mut *conn)
    .await?
    {
        made.add(
            Name::new(&["sent", mail_provider(row.provider.as_deref())]),
            row.n,
        );
        made.add(
            Name::new(&["sent_kind", known(&row.kind, EMAIL_KINDS)]),
            row.n,
        );
        if row.state == "maybe_sent" {
            made.add(Name::new(&["maybe_sent"]), row.n);
        }
    }
    let mail = sqlx::query!(
        r#"SELECT
          (SELECT count(*) FROM message WHERE kind = 'reply' AND received_at >= ?1 AND received_at < ?2)
            AS "replies!: i64",
          (SELECT count(*) FROM message
            WHERE kind = 'auto_reply' AND received_at >= ?1 AND received_at < ?2) AS "auto_replies!: i64",
          (SELECT count(*) FROM message m JOIN email e ON e.message_id = m.in_reply_to
            WHERE m.kind = 'reply' AND e.kind = 'follow_up' AND m.received_at >= ?1 AND m.received_at < ?2)
            AS "follow_up_replies!: i64",
          (SELECT count(*) FROM email WHERE tracked_at >= ?1 AND tracked_at < ?2)
            AS "tracked!: i64",
          (SELECT count(*) FROM todo WHERE message_id IS NOT NULL AND done_at >= ?1 AND done_at < ?2)
            AS "ai_todos_done!: i64",
          (SELECT count(*) FROM candidate c
            JOIN crawl_page p ON p.id = coalesce(c.profile_page_id, c.list_page_id)
            WHERE p.fetched_at >= ?1 AND p.fetched_at < ?2) AS "candidates!: i64""#,
        start,
        end
    )
    .fetch_one(&mut *conn)
    .await?;
    made.add(Name::new(&["reply"]), mail.replies);
    made.add(Name::new(&["auto_reply"]), mail.auto_replies);
    made.add(Name::new(&["reply_to_follow_up"]), mail.follow_up_replies);
    made.add(Name::new(&["tracked"]), mail.tracked);
    made.add(Name::new(&["ai_todo_done"]), mail.ai_todos_done);
    made.add(Name::new(&["candidate_found"]), mail.candidates);
    // How long after the first email each mentor who first replied this day took.
    for days in sqlx::query_scalar!(
        r#"SELECT (m.sent_at - min(e.sent_at)) / 86400000 AS "days!: i64"
        FROM message m
        JOIN message_mentor mm ON mm.message_id = m.id
        JOIN email e ON e.mentor_id = mm.mentor_id AND e.kind = 'first'
          AND e.state IN ('maybe_sent', 'sent', 'bounced') AND e.sent_at <= m.sent_at
        WHERE m.kind = 'reply' AND m.received_at >= ?1 AND m.received_at < ?2
          AND NOT EXISTS (
            SELECT 1 FROM message earlier
            JOIN message_mentor em ON em.message_id = earlier.id
            WHERE em.mentor_id = mm.mentor_id AND earlier.kind = 'reply'
              AND earlier.sent_at < m.sent_at
          )
        GROUP BY m.id, mm.mentor_id"#,
        start,
        end
    )
    .fetch_all(&mut *conn)
    .await?
    {
        let days = band(
            days,
            &[(2, "0-1d"), (4, "2-3d"), (8, "4-7d"), (15, "8-14d")],
            "ge15d",
        );
        made.add(Name::new(&["first_reply", days]), 1);
    }
    for row in sqlx::query!(
        r#"SELECT u.purpose AS "purpose: Purpose", c.provider AS "provider?",
          count(*) AS "n!: i64",
          coalesce(sum(u.input_tokens), 0) AS "input!: i64",
          coalesce(sum(u.cached_tokens), 0) AS "cached!: i64",
          coalesce(sum(u.output_tokens), 0) AS "output!: i64"
        FROM usage u LEFT JOIN model_config c ON c.id = u.model_config_id
        WHERE u.error IS NULL AND u.at + u.took_ms >= ?1 AND u.at + u.took_ms < ?2
        GROUP BY 1, 2"#,
        start,
        end
    )
    .fetch_all(&mut *conn)
    .await?
    {
        let provider = model_provider(row.provider.as_deref());
        made.add(
            Name::new(&["model_call", purpose(row.purpose), provider]),
            row.n,
        );
        // In thousands, which keep a busy day under the largest count.
        for (kind, tokens) in [
            ("input", row.input),
            ("cached", row.cached),
            ("output", row.output),
        ] {
            made.add(Name::new(&["tokens_k", kind]), (tokens + 999) / 1000);
        }
    }
    for row in sqlx::query!(
        r#"SELECT c.provider AS "provider?", u.took_ms AS "took_ms!", count(*) AS "n!: i64"
        FROM usage u LEFT JOIN model_config c ON c.id = u.model_config_id
        WHERE u.took_ms IS NOT NULL AND u.at + u.took_ms >= ?1 AND u.at + u.took_ms < ?2
        GROUP BY 1, 2"#,
        start,
        end
    )
    .fetch_all(&mut *conn)
    .await?
    {
        let provider = model_provider(row.provider.as_deref());
        made.add(
            Name::new(&["model_time", provider, took(row.took_ms)]),
            row.n,
        );
    }
    for row in sqlx::query!(
        r#"SELECT c.provider AS "provider?", u.failure_kind, count(*) AS "n!: i64"
        FROM usage u LEFT JOIN model_config c ON c.id = u.model_config_id
        WHERE u.error IS NOT NULL AND u.at >= ?1 AND u.at < ?2
        GROUP BY 1, 2"#,
        start,
        end
    )
    .fetch_all(&mut *conn)
    .await?
    {
        let provider = model_provider(row.provider.as_deref());
        let kind = row.failure_kind.as_deref().map_or("other", failure_kind);
        made.add(Name::new(&["model_failed", provider, kind]), row.n);
    }
    for row in sqlx::query!(
        r#"SELECT e.kind, e.task_id IS NOT NULL AS "task!: bool", count(*) AS "n!: i64"
        FROM usage u JOIN email e ON e.id = u.email_id
        WHERE u.purpose = 'draft' AND u.error IS NULL AND u.at + u.took_ms >= ?1 AND u.at + u.took_ms < ?2
        GROUP BY 1, 2"#,
        start,
        end
    )
    .fetch_all(&mut *conn)
    .await?
    {
        made.add(Name::new(&["draft", known(&row.kind, EMAIL_KINDS)]), row.n);
        if row.task {
            made.add(Name::new(&["draft", "task"]), row.n);
        }
    }
    for row in sqlx::query!(
        r#"SELECT match_score / 20 AS "band!: i64", count(*) AS "n!: i64" FROM mentor
        WHERE matched_at >= ?1 AND matched_at < ?2 GROUP BY 1"#,
        start,
        end
    )
    .fetch_all(&mut *conn)
    .await?
    {
        let score = band(
            row.band,
            &[(1, "0-19"), (2, "20-39"), (3, "40-59"), (4, "60-79")],
            "80-100",
        );
        made.add(Name::new(&["match_score", score]), row.n);
    }
    for row in sqlx::query!(
        r#"SELECT 'start' AS "what!: String", kind AS "value!", count(*) AS "n!: i64" FROM crawl
        WHERE created_at >= ?1 AND created_at < ?2 GROUP BY kind
        UNION ALL
        SELECT 'end', state, count(*) FROM crawl
        WHERE finished_at >= ?1 AND finished_at < ?2 GROUP BY state
        UNION ALL
        SELECT 'page', status, count(*) FROM crawl_page
        WHERE fetched_at >= ?1 AND fetched_at < ?2 GROUP BY status
        UNION ALL
        SELECT 'task', writer || '_' || kind, count(*) FROM task
        WHERE created_at >= ?1 AND created_at < ?2 GROUP BY writer, kind"#,
        start,
        end
    )
    .fetch_all(&mut *conn)
    .await?
    {
        let (what, values): (&'static str, &[&'static str]) = match row.what.as_str() {
            "start" => ("crawl", &["site", "agent", "mentors"]),
            "end" => ("crawl_end", &["done", "failed", "canceled"]),
            "page" => ("crawl_page", &["success", "failed", "needs_browser"]),
            _ => (
                "task",
                &[
                    "ai_first",
                    "ai_follow_up",
                    "template_first",
                    "template_follow_up",
                ],
            ),
        };
        made.add(Name::new(&[what, known(&row.value, values)]), row.n);
    }
    Ok(())
}

/// What the user has ever done: the counts of the day and what the database shows, added to what
/// earlier reports found.
async fn ever(conn: &mut SqliteConnection, made: &mut Made) -> Result<(), sqlx::Error> {
    let e = sqlx::query!(
        r#"SELECT
          EXISTS (SELECT 1 FROM mailbox) AS "mailbox!: bool",
          EXISTS (SELECT 1 FROM model_config) AS "model!: bool",
          EXISTS (SELECT 1 FROM mentor_library) AS "library!: bool",
          EXISTS (SELECT 1 FROM candidate WHERE review IN ('accepted', 'merged'))
            AS "crawled_mentor!: bool",
          EXISTS (SELECT 1 FROM task) AS "task!: bool",
          EXISTS (SELECT 1 FROM email WHERE state IN ('maybe_sent', 'sent', 'bounced'))
            AS "sent!: bool",
          EXISTS (SELECT 1 FROM message WHERE kind = 'reply') AS "reply!: bool",
          EXISTS (SELECT 1 FROM message WHERE outcome = 'interested') AS "interested!: bool",
          EXISTS (SELECT 1 FROM usage WHERE purpose = 'match') AS "match_analysis!: bool",
          EXISTS (SELECT 1 FROM usage WHERE purpose IN ('draft', 'rewrite')) AS "ai_writing!: bool",
          EXISTS (SELECT 1 FROM usage WHERE purpose = 'fact_check') AS "fact_check!: bool",
          EXISTS (SELECT 1 FROM crawl WHERE kind = 'site') AS "crawl!: bool",
          EXISTS (SELECT 1 FROM email WHERE by_cloud = 1 OR state = 'cloud') AS "cloud_send!: bool",
          EXISTS (SELECT 1 FROM email WHERE tracking_id IS NOT NULL) AS "tracking!: bool",
          EXISTS (SELECT 1 FROM profile WHERE last_backup_at IS NOT NULL) AS "cloud_backup!: bool",
          EXISTS (SELECT 1 FROM phone) AS "phone!: bool""#
    )
    .fetch_one(&mut *conn)
    .await?;
    let counted = |name: &str| made.counts.contains_key(name);
    let found = [
        ("mailbox", e.mailbox),
        ("model", e.model),
        ("mentor_manual", counted("mentor_add.manual")),
        ("mentor_sheet", counted("mentor_add.sheet")),
        ("mentor_library", e.library),
        ("mentor_crawl", e.crawled_mentor),
        ("task", e.task),
        ("sent", e.sent),
        ("reply", e.reply),
        ("interested", e.interested),
        ("match_analysis", e.match_analysis),
        ("ai_writing", e.ai_writing),
        ("fact_check", e.fact_check),
        ("crawl", e.crawl),
        ("cloud_send", e.cloud_send),
        ("tracking", e.tracking),
        ("cloud_backup", e.cloud_backup),
        ("phone", e.phone),
        (
            "agent",
            made.counts.keys().any(|name| name.starts_with("agent.")),
        ),
    ];
    // Only the app's own names are taken of these: a restored backup could hold any.
    let before = sqlx::query_scalar!("SELECT name FROM telemetry_ever")
        .fetch_all(&mut *conn)
        .await?;
    for (thing, done) in found {
        let name = Name::new(&["ever", thing]);
        made.flag(done || before.contains(&name.0), name);
    }
    Ok(())
}
