//! Email tracking's registration and synchronization (docs/development.md#邮件追踪).

use std::time::Duration;

use cloud_api::{
    Empty,
    tracking::{
        MAX_IDS, OPENS, Opens, Quota, REGISTER, REGISTER_WITHIN, RETENTION, Register, Registered,
    },
};
use email::tracking::Rejected;
use reqwest::Method;
use serde::Serialize;
use tokio::sync::Notify;
use ts_rs::TS;

use crate::accounts::{same_login, until_saved};
use crate::{CallError, Context, Nothing};

const EVERY: Duration = Duration::from_secs(15 * 60);
/// Emails that go out close together are registered together.
const GATHER: Duration = Duration::from_secs(60);

#[derive(Default)]
pub struct Tracker {
    /// An email may have gone out with a tracking image.
    sent: Notify,
    /// Tracking was turned on.
    started: Notify,
}

impl Tracker {
    pub fn sent(&self) {
        self.sent.notify_one();
    }
}

/// Keeps tracking in step with the server, at once when who is logged in changes.
pub async fn run(ctx: std::sync::Arc<Context>) {
    let mut ticks = tokio::time::interval(EVERY);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut account = ctx.account.subscribe();
    loop {
        let full = tokio::select! {
            _ = ticks.tick() => true,
            () = ctx.tracking.started.notified() => true,
            Ok(()) = account.changed() => true,
            () = ctx.tracking.sent.notified() => {
                tokio::time::sleep(GATHER).await;
                false
            }
        };
        // Before it asks the server anything, a round the database cuts short runs again.
        let result = until_saved(&ctx.writes, "email tracking synchronization", || {
            sync(&ctx, full, crate::now())
        })
        .await;
        if let Err(error) = result {
            tracing::warn!(
                error = error.message(),
                "email tracking synchronization failed"
            );
        }
    }
}

/// Registers what went out with a tracking image and, when `full`, reads the quota and fetches
/// the opens, all as the login saved at the start. A failure of the server or of reaching it is
/// kept for that login, until one succeeds; what the server answered is written down in place
/// while the database cannot be written.
pub async fn sync(ctx: &Context, full: bool, now: i64) -> Result<(), account::Error> {
    let login = match account::saved_login(&ctx.db).await {
        // Paused, not failing, until the terms are agreed to.
        Ok(login) if login.terms_outdated => return Ok(()),
        Ok(login) => login,
        Err(account::Error::SignedOut) => return Ok(()),
        Err(error) => return Err(error),
    };
    if !email::tracking::wanted(&mut *ctx.db.acquire().await?, &login.email, now - RETENTION)
        .await?
    {
        return Ok(());
    }
    let result = exchange(ctx, &login, full, now).await;
    // The database's own failures show while they are waited for.
    if matches!(result, Err(account::Error::Database(_))) {
        return result;
    }
    let failure = result.as_ref().err().map(account::Error::message);
    until_saved(&ctx.writes, "note email tracking synchronization", || {
        noted(ctx, &login, failure.as_deref(), full, now)
    })
    .await?;
    result
}

/// Keeps why synchronizing failed for the login that failed, or clears it once a full one
/// succeeded.
async fn noted(
    ctx: &Context,
    login: &account::Login,
    failure: Option<&str>,
    full: bool,
    now: i64,
) -> Result<(), account::Error> {
    let mut tx = ctx.db.begin_with("BEGIN IMMEDIATE").await?;
    if !login.is_saved(&mut tx).await? {
        return Ok(());
    }
    match failure {
        Some(message) => {
            sqlx::query!(
                r#"UPDATE account SET tracking_failed_at = coalesce(tracking_failed_at, ?),
                    tracking_error = ?"#,
                now,
                message
            )
            .execute(&mut *tx)
            .await?;
        }
        None if full => {
            sqlx::query!(
                r#"UPDATE account SET tracking_failed_at = NULL, tracking_error = NULL
                WHERE tracking_error IS NOT NULL"#
            )
            .execute(&mut *tx)
            .await?;
        }
        None => {}
    }
    tx.commit().await?;
    Ok(())
}

async fn exchange(
    ctx: &Context,
    login: &account::Login,
    full: bool,
    now: i64,
) -> Result<(), account::Error> {
    let db = &ctx.db;
    let writes = &ctx.writes;
    // Before the server is asked anything, the round runs again should the database fail; after,
    // the database is waited for in place throughout, so as not to ask the server again.
    email::tracking::expire(&mut *db.acquire().await?, now - REGISTER_WITHIN).await?;
    if full {
        let account = ctx.account.account(db, login).await?;
        until_saved(writes, "note the tracking quota", || {
            note(db, login, account.plus_until, &account.tracking)
        })
        .await?;
    }
    loop {
        let ids = until_saved(writes, "find emails to register for tracking", || async {
            Ok(
                email::tracking::pending(&mut *db.acquire().await?, &login.email, MAX_IDS as i64)
                    .await?,
            )
        })
        .await?;
        if ids.is_empty() {
            break;
        }
        let registered = ctx
            .account
            .authenticated_as::<Registered>(
                db,
                login,
                Method::POST,
                REGISTER,
                Some(&Register { ids }),
            )
            .await?;
        until_saved(writes, "record tracking registrations", || {
            record_registered(ctx, login, &registered, now)
        })
        .await?;
    }
    if !full {
        return Ok(());
    }
    // As one read, as the user may log out or in meanwhile.
    let mut after = until_saved(writes, "read the tracking revision", || async {
        let mut tx = db.begin().await?;
        same_login(&mut tx, login).await?;
        let after = sqlx::query_scalar!("SELECT tracking_revision FROM account")
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(after)
    })
    .await?;
    loop {
        let page: Opens = ctx
            .account
            .authenticated_as(
                db,
                login,
                Method::GET,
                &format!("{OPENS}?after={after}"),
                None::<&Empty>,
            )
            .await?;
        // A malformed page must not move the progress back or keep this looping.
        if page.revision < after || page.more && page.revision == after {
            return Err(account::Error::Invalid(
                "服务器返回的打开记录不正确，请稍后重试或更新应用",
            ));
        }
        until_saved(writes, "record tracking opens", || {
            record_opens(ctx, login, &page)
        })
        .await?;
        if !page.more {
            return Ok(());
        }
        after = page.revision;
    }
}

async fn record_registered(
    ctx: &Context,
    login: &account::Login,
    registered: &Registered,
    now: i64,
) -> Result<(), account::Error> {
    let mut tx = ctx.db.begin_with("BEGIN IMMEDIATE").await?;
    same_login(&mut tx, login).await?;
    let why = if registered.plus_ended {
        sqlx::query!("UPDATE account SET tracking_until = NULL")
            .execute(&mut *tx)
            .await?;
        Rejected::NoPlus
    } else {
        Rejected::NoQuota
    };
    email::tracking::registered(
        &mut tx,
        &registered.accepted,
        &registered.rejected,
        why,
        now,
    )
    .await?;
    let left = available(&registered.tracking);
    sqlx::query!("UPDATE account SET tracking_left = ?", left)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

async fn record_opens(
    ctx: &Context,
    login: &account::Login,
    page: &Opens,
) -> Result<(), account::Error> {
    let mut tx = ctx.db.begin_with("BEGIN IMMEDIATE").await?;
    same_login(&mut tx, login).await?;
    for open in &page.opens {
        email::tracking::opened(&mut tx, open).await?;
    }
    sqlx::query!("UPDATE account SET tracking_revision = ?", page.revision)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// The emails `tracking` still covers: what is left of the 30 days' allowance, and of the packs.
fn available(tracking: &Quota) -> u32 {
    tracking.limit.saturating_sub(tracking.used) + tracking.pack_left
}

/// Notes when Plus ends and the tracking quota, as the server just answered `login`.
pub(crate) async fn note(
    db: &sqlx::SqlitePool,
    login: &account::Login,
    plus_until: Option<i64>,
    tracking: &Quota,
) -> Result<(), account::Error> {
    let left = available(tracking);
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    same_login(&mut tx, login).await?;
    sqlx::query!(
        r#"UPDATE account SET tracking_left = ?1, tracking_until = ?2
        WHERE tracking_left IS NOT ?1 OR tracking_until IS NOT ?2"#,
        left,
        plus_until
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "TrackingStatus")]
pub struct Status {
    pub enabled: bool,
    /// Why synchronizing last failed, until it succeeds again.
    pub failure: Option<String>,
}

pub async fn get_tracking(ctx: &Context, _: Nothing) -> Result<Status, CallError> {
    Ok(sqlx::query_as!(
        Status,
        r#"SELECT p.email_tracking AS "enabled: bool", a.tracking_error AS failure
        FROM profile p LEFT JOIN account a"#
    )
    .fetch_one(&ctx.db)
    .await?)
}

/// The account on the server as `login`, noting its Plus and quota.
pub(crate) async fn read(
    ctx: &Context,
    login: &account::Login,
) -> Result<cloud_api::Account, account::Error> {
    let account = ctx.account.account(&ctx.db, login).await?;
    note(&ctx.db, login, account.plus_until, &account.tracking).await?;
    Ok(account)
}

pub async fn set_tracking(ctx: &Context, input: crate::Switch) -> Result<(), CallError> {
    if !input.enabled {
        sqlx::query!("UPDATE profile SET email_tracking = 0")
            .execute(&ctx.db)
            .await?;
        return Ok(());
    }
    let login = match account::saved_login(&ctx.db).await {
        Err(account::Error::SignedOut) => {
            return Err(CallError::invalid(
                "登录并开通 Plus 后可以用邮件追踪".into(),
            ));
        }
        login => login?,
    };
    // With the quota used up it can still be on, for when more is bought.
    let account = read(ctx, &login).await?;
    if !account.plus_until.is_some_and(|until| until > crate::now()) {
        return Err(CallError::invalid(
            "开通 Plus 后可以用邮件追踪，每 30 天 500 封".into(),
        ));
    }
    let mut tx = ctx.db.begin_with("BEGIN IMMEDIATE").await?;
    same_login(&mut tx, &login).await?;
    sqlx::query!("UPDATE profile SET email_tracking = 1")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    ctx.tracking.started.notify_one();
    Ok(())
}
