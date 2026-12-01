//! Anonymous usage statistics (docs/design.md#桌面应用, docs/development.md#使用统计): what the
//! app counts each day, and the report made of it once the day is over. Days are the computer's
//! calendar, as SQLite's `localtime` reads it.

mod report;

use std::time::Duration;

use cloud_api::telemetry::{Report, valid_name};
use serde::Serialize;
use sqlx::{SqliteConnection, SqlitePool};

pub use report::Host;

/// A name the app gave something it counts, made only of its own words: no name it counts can
/// carry anything the user wrote or the app read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Name(String);

impl Name {
    pub fn new(parts: &[&'static str]) -> Self {
        Name(parts.join("."))
    }

    /// Where a defect of the app's own showed, as `bug.api/src/tasks.rs:120`.
    pub fn bug(at: &'static std::panic::Location<'static>) -> Self {
        let file = at.file().replace('\\', "/");
        match file.split_once("crates/") {
            Some((_, path)) => Name(format!("bug.{path}:{}", at.line())),
            None => Name::new(&["bug", "unknown"]),
        }
    }

    /// A name the UI counts: a page or section it opened, a "?" explanation, an error, a feature
    /// that needs Plus, and how the window looks.
    pub fn ui(name: &str) -> Option<Self> {
        const KINDS: [&str; 8] = [
            "page", "settings", "help", "check", "ui_error", "plus", "width", "theme",
        ];
        let known = name == "pay_dialog"
            || name
                .split_once('.')
                .is_some_and(|(kind, rest)| KINDS.contains(&kind) && !rest.is_empty());
        (known && valid_name(name)).then(|| Name(name.into()))
    }
}

/// How long after a day's end its report is made: what was under way at midnight, such as an
/// email being handed over or a page's mentors being read, is written down by then.
pub const GRACE: i64 = 10 * 60_000;

/// How long something took, in bands.
fn took(ms: i64) -> &'static str {
    band(
        ms,
        &[
            (1_000, "lt1s"),
            (3_000, "lt3s"),
            (10_000, "lt10s"),
            (30_000, "lt30s"),
            (60_000, "lt60s"),
        ],
        "ge60s",
    )
}

/// The name of the first band `value` is below, or `rest`.
fn band(value: i64, bands: &[(i64, &'static str)], rest: &'static str) -> &'static str {
    bands
        .iter()
        .find(|(below, _)| value < *below)
        .map_or(rest, |(_, name)| name)
}

pub async fn enabled(db: &SqlitePool) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar!(r#"SELECT telemetry AS "enabled: bool" FROM profile"#)
        .fetch_one(db)
        .await
}

/// Notes the user's choice, made in the notice or the settings. Turned off, nothing is counted any
/// more and what was not sent is deleted; turned on, it counts from the day of `now`, unless a
/// later day was noted (the clock was set back): a day is reported only once a later one is
/// noted, so the day may have been reported already.
pub async fn set_enabled(db: &SqlitePool, enabled: bool, now: i64) -> Result<(), sqlx::Error> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query!(
        "UPDATE profile SET telemetry = ?, telemetry_chosen = 1",
        enabled
    )
    .execute(&mut *tx)
    .await?;
    if enabled {
        sqlx::query!(
            r#"INSERT INTO telemetry_day (day) VALUES (date(? / 1000, 'unixepoch', 'localtime'))
            ON CONFLICT (day) DO UPDATE SET reported = 0
            WHERE NOT EXISTS (SELECT 1 FROM telemetry_day WHERE day > excluded.day)"#,
            now
        )
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::raw_sql(
            r#"DELETE FROM telemetry_count;
            DELETE FROM telemetry_report WHERE sent_at IS NULL;
            UPDATE telemetry_day SET reported = 1"#,
        )
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

/// Notes that the app runs on the day of `now` and writes down counts made in memory, each
/// `(when, name, times)`, while statistics are on.
pub async fn record(
    db: &SqlitePool,
    now: i64,
    counts: &[(i64, Name, u32)],
) -> Result<(), sqlx::Error> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    note(&mut tx, now).await?;
    for (at, name, n) in counts {
        add(&mut tx, *at, &name.0, *n).await?;
    }
    tx.commit().await
}

/// Counts what became of mail from `mailbox_id`, `what` with the mailbox's provider and the
/// `kind` of failure, in the caller's transaction, which writes down the failure itself.
pub async fn count_mail(
    conn: &mut SqliteConnection,
    what: &'static str,
    mailbox_id: i64,
    kind: &'static str,
) -> Result<(), sqlx::Error> {
    let provider = sqlx::query_scalar!("SELECT provider FROM mailbox WHERE id = ?", mailbox_id)
        .fetch_optional(&mut *conn)
        .await?;
    let name = Name::new(&[what, report::mail_provider(provider.as_deref()), kind]);
    add(conn, written(), &name.0, 1).await
}

/// Counts `name` `n` times in the caller's transaction, which writes down what it counts.
pub async fn count(conn: &mut SqliteConnection, name: &Name, n: u32) -> Result<(), sqlx::Error> {
    add(conn, written(), &name.0, n).await
}

/// Counts what became of email `id` the official server had, as the caller's transaction writes
/// it down: the server may have sent it days before the app learns of it.
pub async fn count_from_cloud(conn: &mut SqliteConnection, id: i64) -> Result<(), sqlx::Error> {
    let now = written();
    let email = sqlx::query!(
        r#"SELECT m.provider AS "provider?", e.kind, e.state
        FROM email e LEFT JOIN mailbox m ON m.id = e.mailbox_id WHERE e.id = ?"#,
        id
    )
    .fetch_one(&mut *conn)
    .await?;
    let provider = report::mail_provider(email.provider.as_deref());
    let mut names = match email.state.as_str() {
        "sent" | "maybe_sent" => vec![
            Name::new(&["sent", provider]),
            Name::new(&["sent_kind", report::known(&email.kind, report::EMAIL_KINDS)]),
            Name::new(&["sent_cloud"]),
        ],
        "failed" => vec![Name::new(&["send_failed", provider, "cloud"])],
        _ => vec![],
    };
    if email.state == "maybe_sent" {
        names.push(Name::new(&["maybe_sent"]));
    }
    for name in names {
        add(conn, now, &name.0, 1).await?;
    }
    Ok(())
}

/// When something counted in a transaction is written down, read there: a caller's time may be
/// from the start of a long round, after which its day may have been reported.
fn written() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// Counts on a day the app ran, so that the day is noted too; a day already reported takes no
/// more.
async fn add(conn: &mut SqliteConnection, now: i64, name: &str, n: u32) -> Result<(), sqlx::Error> {
    note(&mut *conn, now).await?;
    sqlx::query!(
        r#"INSERT INTO telemetry_count (day, name, n)
        SELECT date(?1 / 1000, 'unixepoch', 'localtime'), ?2, ?3 FROM profile
        WHERE telemetry = 1 AND ?3 > 0 AND NOT EXISTS (
          SELECT 1 FROM telemetry_day
          WHERE day = date(?1 / 1000, 'unixepoch', 'localtime') AND reported = 1
        )
        ON CONFLICT (day, name) DO UPDATE SET n = min(n + excluded.n, ?4)"#,
        now,
        name,
        n,
        cloud_api::telemetry::MAX_COUNT
    )
    .execute(conn)
    .await?;
    Ok(())
}

/// Counts a launch of the app that took `time` to start, and how long it took for the day's first.
pub async fn launched(db: &SqlitePool, now: i64, time: Duration) -> Result<(), sqlx::Error> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let first = sqlx::query_scalar!(
        r#"SELECT NOT EXISTS (
            SELECT 1 FROM telemetry_count
            WHERE day = date(? / 1000, 'unixepoch', 'localtime') AND name = 'launch'
        ) AS "first!: bool""#,
        now
    )
    .fetch_one(&mut *tx)
    .await?;
    add(&mut tx, now, "launch", 1).await?;
    if first {
        let ms = i64::try_from(time.as_millis()).unwrap_or(i64::MAX);
        add(&mut tx, now, &Name::new(&["startup", took(ms)]).0, 1).await?;
    }
    tx.commit().await
}

/// Notes that the app runs on the day of `now`, while statistics are on.
async fn note(conn: &mut SqliteConnection, now: i64) -> Result<(), sqlx::Error> {
    sqlx::query!(
        r#"INSERT INTO telemetry_day (day)
        SELECT date(? / 1000, 'unixepoch', 'localtime') FROM profile WHERE telemetry = 1
        ON CONFLICT (day) DO NOTHING"#,
        now
    )
    .execute(conn)
    .await?;
    Ok(())
}

/// Makes the report of each day that ended `GRACE` before `now` and has none yet; a day more
/// than 30 days back is given up.
pub async fn generate(db: &SqlitePool, now: i64, host: &Host) -> Result<(), sqlx::Error> {
    let ended = now - GRACE;
    loop {
        let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
        let Some(day) = sqlx::query!(
            r#"SELECT day,
              day >= date(?1 / 1000, 'unixepoch', 'localtime', '-30 days') AS "recent!: bool"
            FROM telemetry_day
            WHERE reported = 0 AND day < date(?1 / 1000, 'unixepoch', 'localtime')
            ORDER BY day LIMIT 1"#,
            ended
        )
        .fetch_optional(&mut *tx)
        .await?
        else {
            return Ok(());
        };
        if day.recent {
            let report = report::make(&mut tx, &day.day, now, host).await?;
            for name in report.flags.iter().filter(|n| n.starts_with("ever.")) {
                sqlx::query!(
                    "INSERT INTO telemetry_ever (name) VALUES (?) ON CONFLICT DO NOTHING",
                    name
                )
                .execute(&mut *tx)
                .await?;
            }
            let body = serde_json::to_string(&report).map_err(|e| sqlx::Error::Encode(e.into()))?;
            sqlx::query!(
                "INSERT INTO telemetry_report (day, body) VALUES (?, ?)",
                day.day,
                body
            )
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query!(
            "UPDATE telemetry_day SET reported = 1 WHERE day = ?",
            day.day
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query!("DELETE FROM telemetry_count WHERE day = ?", day.day)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
    }
}

/// The oldest report still to be sent, once the user has chosen in the notice, after dropping
/// those that waited too long.
pub async fn next_unsent(db: &SqlitePool, now: i64) -> Result<Option<Report>, sqlx::Error> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query!(
        r#"DELETE FROM telemetry_report
        WHERE sent_at IS NULL AND day < date(? / 1000, 'unixepoch', 'localtime', '-30 days')"#,
        now
    )
    .execute(&mut *tx)
    .await?;
    let body = sqlx::query_scalar!(
        r#"SELECT body FROM telemetry_report
        WHERE sent_at IS NULL AND (SELECT telemetry_chosen FROM profile)
        ORDER BY day LIMIT 1"#
    )
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    body.as_deref().map(parsed).transpose()
}

fn parsed(body: &str) -> Result<Report, sqlx::Error> {
    serde_json::from_str(body).map_err(|e| sqlx::Error::Decode(e.into()))
}

/// Notes that the report of `day` was sent, keeping it as the last one sent.
pub async fn sent(db: &SqlitePool, day: &str, now: i64) -> Result<(), sqlx::Error> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query!(
        "UPDATE telemetry_report SET sent_at = ? WHERE day = ?",
        now,
        day
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query!(
        "DELETE FROM telemetry_report WHERE sent_at IS NOT NULL AND day < ?",
        day
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Drops the report of `day`, which the server will never take.
pub async fn refused(db: &SqlitePool, day: &str) -> Result<(), sqlx::Error> {
    sqlx::query!(
        "DELETE FROM telemetry_report WHERE day = ? AND sent_at IS NULL",
        day
    )
    .execute(db)
    .await?;
    Ok(())
}

#[derive(Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "TelemetryStatus")]
pub struct Status {
    pub enabled: bool,
    pub last: Option<Sent>,
    /// What would be sent of today were it over now; None while statistics are off.
    pub next: Option<String>,
}

#[derive(Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "TelemetrySent")]
pub struct Sent {
    pub day: String,
    pub sent_at: i64,
    /// The report as sent, laid out to read.
    pub body: String,
}

/// Whether statistics are on, the last report sent and, while on, today's so far.
pub async fn status(db: &SqlitePool, now: i64, host: &Host) -> Result<Status, sqlx::Error> {
    let mut tx = db.begin().await?;
    let enabled = sqlx::query_scalar!(r#"SELECT telemetry AS "enabled: bool" FROM profile"#)
        .fetch_one(&mut *tx)
        .await?;
    let last = sqlx::query!(
        r#"SELECT day, body, sent_at AS "sent_at!" FROM telemetry_report
        WHERE sent_at IS NOT NULL ORDER BY day DESC LIMIT 1"#
    )
    .fetch_optional(&mut *tx)
    .await?
    .map(|row| {
        Ok::<_, sqlx::Error>(Sent {
            day: row.day,
            sent_at: row.sent_at,
            body: readable(&parsed(&row.body)?)?,
        })
    })
    .transpose()?;
    let next = if enabled {
        let today = sqlx::query_scalar!(
            r#"SELECT date(? / 1000, 'unixepoch', 'localtime') AS "day!: String""#,
            now
        )
        .fetch_one(&mut *tx)
        .await?;
        Some(readable(&report::make(&mut tx, &today, now, host).await?)?)
    } else {
        None
    };
    tx.commit().await?;
    Ok(Status {
        enabled,
        last,
        next,
    })
}

fn readable(report: &Report) -> Result<String, sqlx::Error> {
    serde_json::to_string_pretty(report).map_err(|e| sqlx::Error::Encode(e.into()))
}

#[cfg(test)]
mod tests;
