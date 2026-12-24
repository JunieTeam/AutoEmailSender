//! Correspondence todos and their local civil deadlines.

use jiff::civil::Date;
use jiff::tz::TimeZone;
use jiff::{Timestamp, ToSpan};
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqlitePool};
use ts_rs::TS;

use crate::civil;
use crate::outcome::{self as queue, Claim};

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TodoForm {
    pub text: String,
    pub due_date: Option<String>,
    pub due_time: Option<String>,
}

pub struct Fields {
    pub text: String,
    pub due_date: Option<String>,
    pub due_time: Option<String>,
}

pub fn text(value: &str) -> Result<String, &'static str> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > 100 {
        return Err("待办内容须为 1 到 100 个字");
    }
    Ok(value.to_owned())
}

impl TodoForm {
    pub fn check(self) -> Result<Fields, &'static str> {
        let text = text(&self.text)?;
        if (self.due_date.as_deref()).is_some_and(|s| civil::date(s).is_none()) {
            return Err("截止日期须为有效的 YYYY-MM-DD 日期");
        }
        if (self.due_time.as_deref()).is_some_and(|s| civil::time(s).is_none()) {
            return Err("截止时间须为有效的 HH:MM 时间");
        }
        if self.due_time.is_some() && self.due_date.is_none() {
            return Err("请先填写截止日期，再填写时间");
        }
        Ok(Fields {
            text,
            due_date: self.due_date,
            due_time: self.due_time,
        })
    }
}

pub fn reply_date(at: i64) -> Result<(String, String), sqlx::Error> {
    let at = Timestamp::from_millisecond(at)
        .map_err(|e| sqlx::Error::Decode(e.into()))?
        .to_zoned_datetime(db::zone());
    Ok((at.date().to_string(), at.strftime("%a").to_string()))
}

pub fn extracted(form: TodoForm, reply_date: &str) -> Result<Fields, &'static str> {
    let text = text(&form.text)?;
    let reply = civil::date(reply_date).ok_or("回信日期无效")?;
    let likely = reply.saturating_sub(1.day())..=reply.saturating_add(12.months());
    let due_date = form
        .due_date
        .filter(|s| civil::date(s).is_some_and(|date| likely.contains(&date)));
    let due_time = form
        .due_time
        .filter(|s| due_date.is_some() && civil::time(s).is_some());
    Ok(Fields {
        text,
        due_date,
        due_time,
    })
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Todo {
    pub id: i64,
    pub text: String,
    pub due_date: Option<String>,
    pub due_time: Option<String>,
    pub done: bool,
    pub message_id: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OpenTodo {
    #[serde(flatten)]
    pub todo: Todo,
    pub mentor_id: i64,
    pub mentor_name: String,
}

#[derive(Debug, Deserialize, TS)]
pub struct TodoQuery {
    pub page: std::num::NonZeroU32,
}

#[derive(Debug, Serialize, TS)]
pub struct TodoPage {
    pub todos: Vec<OpenTodo>,
    pub total: i64,
}

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum TodoExtraction {
    Extracting,
    Failed { reason: failure::Failure },
}

pub async fn enabled(db: &SqlitePool) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar!(r#"SELECT ai_reply_todos AS "on!: bool" FROM profile"#)
        .fetch_one(db)
        .await
}

/// How far back turning the switch on looks: students often find it only once replies arrive,
/// while older todos are mostly done or past.
const LOOK_BACK: i64 = 14 * 24 * 60 * 60 * 1000;

pub async fn set_enabled(db: &SqlitePool, enabled: bool, now: i64) -> Result<(), sqlx::Error> {
    let mut tx = db.begin().await?;
    sqlx::query!("UPDATE profile SET ai_reply_todos = ?", enabled)
        .execute(&mut *tx)
        .await?;
    if enabled {
        let since = now - LOOK_BACK;
        sqlx::query!(
            r#"INSERT INTO reply_processing (message_id, action, state)
            SELECT id, 'todos', 'queued' FROM message
            WHERE kind = 'reply' AND todos_extracted_at IS NULL AND sent_at >= ?
            ON CONFLICT DO NOTHING"#,
            since
        )
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::query!("DELETE FROM reply_processing WHERE action = 'todos'")
            .execute(&mut *tx)
            .await?;
        sqlx::query!(
            r#"UPDATE profile
            SET reply_processing_paused_at = NULL,
                reply_processing_pause_reason = NULL
            WHERE NOT ai_reply_outcome"#
        )
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

/// Called for a newly stored message: a reply that just arrived is queued, one the history fetch
/// found only as far back as turning the switch on looks, so that the order of the two does not
/// matter.
pub async fn enqueue(
    db: &mut SqliteConnection,
    id: i64,
    arrived: bool,
    now: i64,
) -> Result<(), sqlx::Error> {
    let since = now - LOOK_BACK;
    sqlx::query!(
        r#"INSERT INTO reply_processing(message_id, action, state)
        SELECT id, 'todos', 'queued' FROM message
        WHERE id = ?1 AND kind = 'reply' AND (?2 OR sent_at >= ?3)
          AND (SELECT ai_reply_todos FROM profile)
        ON CONFLICT DO NOTHING"#,
        id,
        arrived,
        since
    )
    .execute(db)
    .await?;
    Ok(())
}

pub async fn add(
    db: &SqlitePool,
    mentor: i64,
    fields: &Fields,
    now: i64,
) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar!(
        r#"INSERT INTO todo(mentor_id, text, due_date, due_time, created_at, due_changed_at)
        SELECT id, ?2, ?3, ?4, ?5, ?5 FROM mentor WHERE id = ?1 AND trashed_at IS NULL
        RETURNING id AS "id!""#,
        mentor,
        fields.text,
        fields.due_date,
        fields.due_time,
        now
    )
    .fetch_optional(db)
    .await
}

pub async fn update(
    db: &SqlitePool,
    id: i64,
    fields: &Fields,
    now: i64,
) -> Result<bool, sqlx::Error> {
    let changed = sqlx::query!(
        r#"UPDATE todo
        SET text = ?2, due_date = ?3, due_time = ?4, reminded_at = CASE
        WHEN due_date IS NOT ?3 OR due_time IS NOT ?4 THEN NULL
        ELSE reminded_at END, due_changed_at = CASE WHEN due_date IS NOT ?3
        OR due_time IS NOT ?4 THEN ?5 ELSE due_changed_at END
        WHERE id = ?1 AND mentor_id IN (SELECT id FROM mentor WHERE trashed_at IS NULL)"#,
        id,
        fields.text,
        fields.due_date,
        fields.due_time,
        now
    )
    .execute(db)
    .await?;
    Ok(changed.rows_affected() > 0)
}

pub async fn set_done(db: &SqlitePool, id: i64, done: bool, now: i64) -> Result<bool, sqlx::Error> {
    let at = done.then_some(now);
    let changed = sqlx::query!(
        r#"UPDATE todo
        SET done_at = ?
        WHERE id = ? AND mentor_id IN (SELECT id FROM mentor WHERE trashed_at IS NULL)"#,
        at,
        id
    )
    .execute(db)
    .await?;
    Ok(changed.rows_affected() > 0)
}

/// None when there was no such to-do; else whether the AI took it from a reply.
pub async fn delete(db: &SqlitePool, id: i64) -> Result<Option<bool>, sqlx::Error> {
    sqlx::query_scalar!(
        r#"DELETE
        FROM todo
        WHERE id = ? AND mentor_id IN (SELECT id FROM mentor WHERE trashed_at IS NULL)
        RETURNING message_id IS NOT NULL AS "extracted!: bool""#,
        id
    )
    .fetch_optional(db)
    .await
}

pub async fn for_mentor<'a>(
    db: impl sqlx::Executor<'a, Database = sqlx::Sqlite>,
    mentor: i64,
) -> Result<Vec<Todo>, sqlx::Error> {
    sqlx::query_as!(
        Todo,
        r#"SELECT id, text, due_date, due_time, done_at IS NOT NULL AS "done!: bool",
        message_id, created_at FROM todo WHERE mentor_id = ? ORDER BY created_at, id"#,
        mentor
    )
    .fetch_all(db)
    .await
}

pub async fn list(db: &SqlitePool, query: &TodoQuery) -> Result<TodoPage, sqlx::Error> {
    let mut tx = db.begin().await?;
    let total = sqlx::query_scalar!(
        r#"SELECT count(*) AS "total!"
        FROM todo
        WHERE done_at IS NULL AND mentor_id NOT IN (SELECT id FROM mentor WHERE
            trashed_at IS NOT NULL)"#
    )
    .fetch_one(&mut *tx)
    .await?;
    let offset = (i64::from(query.page.get()) - 1) * 50;
    let rows = sqlx::query!(
        r#"SELECT t.id, t.text, t.due_date, t.due_time, t.message_id, t.created_at,
            t.mentor_id, m.name
        FROM todo t
        JOIN mentor m ON m.id = t.mentor_id
        WHERE t.done_at IS NULL AND t.mentor_id NOT IN (SELECT id FROM mentor WHERE
            trashed_at IS NOT NULL)
        ORDER BY t.due_date IS NULL, t.due_date, coalesce(t.due_time, '24:00'), t.id
        LIMIT 50
        OFFSET ?"#,
        offset
    )
    .fetch_all(&mut *tx)
    .await?;
    Ok(TodoPage {
        total,
        todos: rows
            .into_iter()
            .map(|r| OpenTodo {
                mentor_id: r.mentor_id,
                mentor_name: r.name,
                todo: Todo {
                    id: r.id,
                    text: r.text,
                    due_date: r.due_date,
                    due_time: r.due_time,
                    done: false,
                    message_id: r.message_id,
                    created_at: r.created_at,
                },
            })
            .collect(),
    })
}

pub async fn complete(
    db: &SqlitePool,
    claim: Claim,
    todos: &[Fields],
    now: i64,
) -> Result<bool, sqlx::Error> {
    let mut tx = db.begin().await?;
    let deleted = sqlx::query!(
        "DELETE FROM reply_processing WHERE message_id = ? AND action = 'todos'
        AND claim = ? AND state = 'running' AND EXISTS (
            SELECT 1 FROM message_mentor mm JOIN mentor m ON m.id = mm.mentor_id
            WHERE mm.message_id = reply_processing.message_id AND m.trashed_at IS NULL)",
        claim.id,
        claim.claim
    )
    .execute(&mut *tx)
    .await?;
    if deleted.rows_affected() == 0 {
        queue::requeue(&mut tx, claim).await?;
        tx.commit().await?;
        return Ok(false);
    }
    sqlx::query!(
        "UPDATE message SET todos_extracted_at = ? WHERE id = ?",
        now,
        claim.id
    )
    .execute(&mut *tx)
    .await?;
    let mentor = sqlx::query_scalar!(
        r#"SELECT mm.mentor_id FROM message_mentor mm
        JOIN message msg ON msg.id = mm.message_id
        JOIN mentor m ON m.id = mm.mentor_id AND m.trashed_at IS NULL
        WHERE mm.message_id = ?
        ORDER BY EXISTS (SELECT 1 FROM mentor_email e WHERE e.mentor_id = mm.mentor_id
            AND e.address = msg.from_address COLLATE NOCASE) DESC, mm.mentor_id LIMIT 1"#,
        claim.id
    )
    .fetch_one(&mut *tx)
    .await?;
    for todo in todos {
        sqlx::query!(
            r#"INSERT INTO todo (mentor_id, message_id, text, due_date, due_time,
                created_at, due_changed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)"#,
            mentor,
            claim.id,
            todo.text,
            todo.due_date,
            todo.due_time,
            now,
            now
        )
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(true)
}

pub fn reminder_at(due: Date, zone: &TimeZone) -> Option<i64> {
    let at = due.yesterday().ok()?.at(9, 0, 0, 0);
    zone.to_timestamp(at).ok().map(Timestamp::as_millisecond)
}

/// The end of the day where no time is given. A repeated time is its first occurrence, and one the
/// clocks skip comes later by as much as they skip.
fn deadline(date: Date, time: Option<&str>, zone: &TimeZone) -> Option<i64> {
    let at = match time {
        Some(time) => zone
            .to_timestamp(date.to_datetime(civil::time(time)?))
            .ok()?,
        None => {
            let next = date.tomorrow().ok()?;
            next.to_zoned_datetime(zone.clone()).ok()?.timestamp()
        }
    };
    Some(at.as_millisecond())
}

pub struct Reminders {
    pub messages: Vec<String>,
    pub next_at: Option<i64>,
}

pub async fn local_reminders(db: &SqlitePool, now: i64) -> Result<Reminders, sqlx::Error> {
    reminders(db, now, &db::zone()).await
}

pub async fn reminders(
    db: &SqlitePool,
    now: i64,
    zone: &TimeZone,
) -> Result<Reminders, sqlx::Error> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    // Eligibility and reminder claims must see the same todo edits and completion state.
    let enabled = sqlx::query_scalar!(r#"SELECT todo_reminders AS "on!: bool" FROM profile"#)
        .fetch_one(&mut *tx)
        .await?;
    if !enabled {
        return Ok(Reminders {
            messages: Vec::new(),
            next_at: None,
        });
    }
    let today = Timestamp::from_millisecond(now)
        .map(|now| zone.to_datetime(now).date())
        .map_err(|e| sqlx::Error::Decode(e.into()))?;
    let today_text = today.to_string();
    let dates = sqlx::query!(
        r#"SELECT due_date AS "due_date!", min(due_changed_at) AS "changed!: i64" FROM todo
        WHERE done_at IS NULL AND reminded_at IS NULL AND due_date >= ?
          AND mentor_id NOT IN (SELECT id FROM mentor WHERE trashed_at IS NOT NULL)
        GROUP BY due_date ORDER BY due_date"#,
        today_text
    )
    .fetch_all(&mut *tx)
    .await?;
    let mut result = Reminders {
        messages: Vec::new(),
        next_at: None,
    };
    for row in dates {
        let due = civil::date(&row.due_date)
            .ok_or_else(|| sqlx::Error::Decode("invalid stored todo date".into()))?;
        let at = reminder_at(due, zone)
            .ok_or_else(|| sqlx::Error::Decode("invalid reminder date".into()))?;
        if row.changed >= at {
            continue;
        }
        if now < at {
            result.next_at = Some(at);
            break;
        }
        let todos = sqlx::query!(
            "SELECT id, text, due_time FROM todo
            WHERE done_at IS NULL AND reminded_at IS NULL AND due_date = ? AND due_changed_at < ?
              AND mentor_id NOT IN (SELECT id FROM mentor WHERE trashed_at IS NOT NULL)
            ORDER BY id",
            row.due_date,
            at
        )
        .fetch_all(&mut *tx)
        .await?;
        for row in todos {
            let end = deadline(due, row.due_time.as_deref(), zone)
                .ok_or_else(|| sqlx::Error::Decode("invalid deadline".into()))?;
            if now >= end {
                continue;
            }
            sqlx::query!("UPDATE todo SET reminded_at = ? WHERE id = ?", now, row.id)
                .execute(&mut *tx)
                .await?;
            let day = if today >= due { "今天" } else { "明天" };
            result.messages.push(format!("{day}截止：{}", row.text));
        }
    }
    tx.commit().await?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use jiff::civil::date;

    use super::*;

    #[test]
    fn deadlines_hold_as_clocks_change() {
        let at = |time: &str| Some(time.parse::<Timestamp>().unwrap().as_millisecond());
        let new_york = TimeZone::get("America/New_York").unwrap();
        // It skips from 02:00 to 03:00 on the first day, and has 01:00 to 02:00 twice on the other.
        assert_eq!(
            deadline(date(2026, 3, 8), Some("02:30"), &new_york),
            at("2026-03-08T03:30-04:00")
        );
        assert_eq!(
            deadline(date(2026, 11, 1), Some("01:30"), &new_york),
            at("2026-11-01T01:30-04:00")
        );
        // The next day starts at 01:00.
        let santiago = TimeZone::get("America/Santiago").unwrap();
        assert_eq!(
            deadline(date(2026, 9, 5), None, &santiago),
            at("2026-09-06T01:00-03:00")
        );
    }
}
