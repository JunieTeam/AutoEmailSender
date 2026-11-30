//! Reply results and the persisted work that has not produced a result yet.

use failure::Failure;
use serde::{Deserialize, Serialize};
use sqlx::types::Json;
use sqlx::{SqliteConnection, SqlitePool};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, TS, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(rename_all = "snake_case")]
pub enum ReplyOutcome {
    Interested,
    NoSlot,
    Declined,
    Unclear,
}

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum OutcomeMarking {
    Marking,
    Failed { reason: Failure },
}

#[derive(Debug, Serialize, TS)]
pub struct ReplyProcessing {
    pub remaining: i64,
    pub failed: i64,
    pub pause: Option<ReplyProcessingPause>,
}

#[derive(Debug, Serialize, TS)]
pub struct ReplyProcessingPause {
    pub at: i64,
    pub reason: Failure,
}

pub async fn enabled(db: &SqlitePool) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar!(r#"SELECT ai_reply_outcome AS "enabled!: bool" FROM profile"#)
        .fetch_one(db)
        .await
}

/// Called in the receiving transaction, including when an older message gains a mentor link.
pub async fn enqueue(db: &mut SqliteConnection, id: i64) -> Result<(), sqlx::Error> {
    sqlx::query!(
        r#"INSERT INTO reply_processing (message_id, action, state)
        SELECT id, 'outcome', 'queued' FROM message
        WHERE id = ? AND kind = 'reply' AND outcome IS NULL
          AND (SELECT ai_reply_outcome FROM profile)
        ON CONFLICT DO NOTHING"#,
        id
    )
    .execute(db)
    .await?;
    Ok(())
}

pub async fn set_enabled(db: &SqlitePool, enabled: bool) -> Result<(), sqlx::Error> {
    let mut tx = db.begin().await?;
    sqlx::query!("UPDATE profile SET ai_reply_outcome = ?", enabled)
        .execute(&mut *tx)
        .await?;
    if enabled {
        sqlx::query!(
            r#"INSERT INTO reply_processing (message_id, action, state)
            SELECT id, 'outcome', 'queued' FROM message
            WHERE kind = 'reply' AND outcome IS NULL
            ON CONFLICT DO NOTHING"#
        )
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::query!("DELETE FROM reply_processing WHERE action = 'outcome'")
            .execute(&mut *tx)
            .await?;
        sqlx::query!(
            r#"UPDATE profile
            SET reply_processing_paused_at = NULL,
                reply_processing_pause_reason = NULL
            WHERE NOT ai_reply_todos"#
        )
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

/// What setting a reply's outcome found.
#[derive(Debug, PartialEq, Eq)]
pub enum Set {
    /// Not an existing mentor reply.
    NotReply,
    /// Set; `replaced` when it had another outcome, mostly one the AI gave.
    Set { replaced: bool },
}

pub async fn set(db: &SqlitePool, id: i64, outcome: ReplyOutcome) -> Result<Set, sqlx::Error> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let Some(before) = sqlx::query_scalar!(
        r#"SELECT outcome AS "outcome: ReplyOutcome" FROM message WHERE id = ? AND kind = 'reply'"#,
        id
    )
    .fetch_optional(&mut *tx)
    .await?
    else {
        return Ok(Set::NotReply);
    };
    sqlx::query!("UPDATE message SET outcome = ? WHERE id = ?", outcome, id)
        .execute(&mut *tx)
        .await?;
    sqlx::query!(
        "DELETE FROM reply_processing WHERE message_id = ? AND action = 'outcome'",
        id
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Set::Set {
        replaced: before.is_some_and(|before| before != outcome),
    })
}

pub async fn retry(db: &SqlitePool, id: i64) -> Result<bool, sqlx::Error> {
    retry_action(db, id, Action::Outcome).await
}

pub async fn retry_action(db: &SqlitePool, id: i64, action: Action) -> Result<bool, sqlx::Error> {
    let updated = sqlx::query!(
        r#"UPDATE reply_processing SET state = 'queued', error = NULL
        WHERE message_id = ? AND action = ? AND state = 'failed'"#,
        id,
        action
    )
    .execute(db)
    .await?;
    Ok(updated.rows_affected() > 0)
}

pub async fn progress(db: &SqlitePool) -> Result<ReplyProcessing, sqlx::Error> {
    let mut tx = db.begin().await?;
    let counts = sqlx::query!(
        r#"SELECT
        coalesce(sum(state IN ('queued', 'running')), 0) AS "remaining!: i64",
        coalesce(sum(state = 'failed'), 0) AS "failed!: i64"
        FROM reply_processing q WHERE EXISTS (
            SELECT 1 FROM message_mentor mm JOIN mentor m ON m.id = mm.mentor_id
            WHERE mm.message_id = q.message_id AND m.trashed_at IS NULL)"#
    )
    .fetch_one(&mut *tx)
    .await?;
    let pause = sqlx::query!(
        r#"SELECT reply_processing_paused_at AS "at!",
            reply_processing_pause_reason AS "reason!: Json<Failure>"
        FROM profile WHERE reply_processing_paused_at IS NOT NULL"#
    )
    .fetch_optional(&mut *tx)
    .await?
    .map(|r| ReplyProcessingPause {
        at: r.at,
        reason: r.reason.0,
    });
    Ok(ReplyProcessing {
        remaining: counts.remaining,
        failed: counts.failed,
        pause,
    })
}

pub async fn resume(db: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query!(
        "UPDATE profile SET reply_processing_paused_at = NULL, reply_processing_pause_reason = NULL"
    )
    .execute(db)
    .await?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, sqlx::Type)]
#[sqlx(rename_all = "snake_case")]
pub enum Action {
    Outcome,
    Todos,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Claim {
    pub action: Action,
    pub id: i64,
    pub claim: i64,
}

pub async fn next(db: &SqlitePool) -> Result<Option<Claim>, sqlx::Error> {
    let mut tx = db.begin().await?;
    // The counter outlives deleted queue rows, so disabling and re-enabling cannot reuse a claim.
    sqlx::query!("UPDATE profile SET reply_processing_claim = reply_processing_claim + 1")
        .execute(&mut *tx)
        .await?;
    let claim = sqlx::query_as!(
        Claim,
        r#"UPDATE reply_processing
        SET state = 'running', claim = (SELECT reply_processing_claim FROM profile)
        WHERE (message_id, action) = (
            SELECT q.message_id, q.action
            FROM reply_processing q
            JOIN message msg ON msg.id = q.message_id
            WHERE q.state = 'queued' AND EXISTS (
                SELECT 1
                FROM message_mentor mm
                JOIN mentor m ON m.id = mm.mentor_id
                WHERE mm.message_id = q.message_id AND m.trashed_at IS NULL
            )
            ORDER BY msg.sent_at DESC, msg.id DESC, q.action
            LIMIT 1
        ) AND (SELECT reply_processing_paused_at IS NULL FROM profile)
        RETURNING message_id AS "id!", action AS "action!: Action", claim AS "claim!""#
    )
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(claim)
}

pub async fn recover(db: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query!("UPDATE reply_processing SET state = 'queued', claim = 0 WHERE state = 'running'")
        .execute(db)
        .await?;
    Ok(())
}

pub async fn running(db: &SqlitePool, claim: Claim) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar!(
        r#"SELECT EXISTS (SELECT 1 FROM reply_processing q
        WHERE message_id = ? AND action = ? AND claim = ? AND state = 'running'
          AND (SELECT reply_processing_paused_at IS NULL FROM profile)
          AND EXISTS (SELECT 1 FROM message_mentor mm JOIN mentor m ON m.id = mm.mentor_id
            WHERE mm.message_id = q.message_id AND m.trashed_at IS NULL)) AS "running!: bool""#,
        claim.id,
        claim.action,
        claim.claim
    )
    .fetch_one(db)
    .await
}

pub async fn requeue(db: &mut SqliteConnection, claim: Claim) -> Result<bool, sqlx::Error> {
    let updated = sqlx::query!(
        "UPDATE reply_processing SET state = 'queued' WHERE message_id = ?
        AND action = ? AND claim = ? AND state = 'running'",
        claim.id,
        claim.action,
        claim.claim
    )
    .execute(db)
    .await?;
    Ok(updated.rows_affected() > 0)
}

pub async fn pause_if_unpaused(
    db: &mut SqliteConnection,
    now: i64,
    reason: &Failure,
) -> Result<(), sqlx::Error> {
    sqlx::query!(
        "UPDATE profile SET reply_processing_paused_at = ?, reply_processing_pause_reason = ?
        WHERE reply_processing_paused_at IS NULL",
        now,
        Json(reason)
    )
    .execute(db)
    .await?;
    Ok(())
}

pub async fn complete(
    db: &SqlitePool,
    claim: Claim,
    outcome: ReplyOutcome,
) -> Result<bool, sqlx::Error> {
    let mut tx = db.begin().await?;
    let deleted = sqlx::query!(
        "DELETE FROM reply_processing WHERE message_id = ? AND action = 'outcome'
        AND claim = ? AND state = 'running' AND EXISTS (
            SELECT 1 FROM message_mentor mm JOIN mentor m ON m.id = mm.mentor_id
            WHERE mm.message_id = reply_processing.message_id AND m.trashed_at IS NULL)",
        claim.id,
        claim.claim
    )
    .execute(&mut *tx)
    .await?;
    if deleted.rows_affected() == 0 {
        // A reply put in the trash while in flight stays queued for restoration.
        requeue(&mut tx, claim).await?;
        tx.commit().await?;
        return Ok(false);
    }
    sqlx::query!(
        "UPDATE message SET outcome = ? WHERE id = ? AND outcome IS NULL",
        outcome,
        claim.id
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(true)
}

pub async fn fail(db: &SqlitePool, claim: Claim, reason: &Failure) -> Result<bool, sqlx::Error> {
    let mut tx = db.begin().await?;
    let updated = sqlx::query!(
        "UPDATE reply_processing SET state = 'failed', error = ?
        WHERE message_id = ? AND action = ? AND claim = ? AND state = 'running'
          AND EXISTS (SELECT 1 FROM message_mentor mm JOIN mentor m ON m.id = mm.mentor_id
            WHERE mm.message_id = reply_processing.message_id AND m.trashed_at IS NULL)",
        Json(reason),
        claim.id,
        claim.action,
        claim.claim
    )
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() == 0 {
        requeue(&mut tx, claim).await?;
    }
    tx.commit().await?;
    Ok(updated.rows_affected() > 0)
}
