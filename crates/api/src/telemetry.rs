//! Anonymous usage statistics (docs/development.md#使用统计): counts kept in memory and written
//! down each minute, each day's report made soon after the day is over, and sent.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use cloud_api::{ApiError, ErrorCode};
use serde::Deserialize;
use telemetry::Host;
pub use telemetry::Name;
use ts_rs::TS;

use crate::{CallError, Context, Nothing};

/// How often counts are written down and the reports of the days gone by made.
const WRITE_EVERY: Duration = Duration::from_secs(60);
/// How often reports are sent.
const SEND_EVERY: Duration = Duration::from_secs(60 * 60);

#[derive(Default)]
pub struct Telemetry {
    /// Whether statistics are off, so that nothing is counted meanwhile.
    off: AtomicBool,
    autostart: AtomicBool,
    /// Counts not yet written down: when, what and how many times.
    counts: Mutex<Vec<(i64, Name, u32)>>,
}

impl Telemetry {
    /// Counts `name` `n` times now, for the day's report, unless statistics are off.
    pub fn count(&self, name: Name, n: u32) {
        if n > 0 && !self.off.load(Ordering::Relaxed) {
            self.counts().push((crate::now(), name, n));
        }
    }

    /// Notes whether the app launches at login, which only the host knows.
    pub fn set_autostart(&self, enabled: bool) {
        self.autostart.store(enabled, Ordering::Relaxed);
    }

    fn host(&self) -> Host {
        Host::current(self.autostart.load(Ordering::Relaxed))
    }

    fn counts(&self) -> std::sync::MutexGuard<'_, Vec<(i64, Name, u32)>> {
        self.counts.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Each minute writes down the counts and makes the reports of the days gone by; each hour sends
/// them.
pub async fn run(ctx: std::sync::Arc<Context>) {
    let enabled = ctx
        .writes
        .retry("read the usage statistics switch", || {
            telemetry::enabled(&ctx.db)
        })
        .await;
    ctx.telemetry.off.store(!enabled, Ordering::Relaxed);
    // The reports of the days gone by are made before any is sent; after that the two go side by
    // side, so that a slow server holds up neither the counts nor a new day's report.
    write(&ctx, crate::now()).await;
    let writes = async {
        let start = tokio::time::Instant::now() + WRITE_EVERY;
        let mut ticks = tokio::time::interval_at(start, WRITE_EVERY);
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticks.tick().await;
            write(&ctx, crate::now()).await;
        }
    };
    let sends = async {
        let mut ticks = tokio::time::interval(SEND_EVERY);
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticks.tick().await;
            if let Err(error) = send(&ctx, crate::now()).await {
                tracing::warn!("usage statistics: {error}");
            }
        }
    };
    tokio::join!(writes, sends);
}

async fn write(ctx: &Context, now: i64) {
    let counts = std::mem::take(&mut *ctx.telemetry.counts());
    ctx.writes
        .retry("record usage statistics", || {
            telemetry::record(&ctx.db, now, &counts)
        })
        .await;
    let host = ctx.telemetry.host();
    ctx.writes
        .retry("make usage statistics", || {
            telemetry::generate(&ctx.db, now, &host)
        })
        .await;
}

/// Counts this launch, which took `took` to start.
pub async fn launched(ctx: std::sync::Arc<Context>, took: Duration) {
    ctx.writes
        .retry("count the launch for usage statistics", || {
            telemetry::launched(&ctx.db, crate::now(), took)
        })
        .await;
}

/// Writes down the counts once, as the app quits.
pub async fn flush(ctx: &Context) {
    let counts = std::mem::take(&mut *ctx.telemetry.counts());
    if let Err(error) = telemetry::record(&ctx.db, crate::now(), &counts).await {
        tracing::warn!("record usage statistics on quitting: {error}");
    }
}

/// Sends the reports, oldest first, each read just before: one turned off meanwhile is gone. A
/// failure to reach the server leaves them for the next time.
async fn send(ctx: &Context, now: i64) -> Result<(), account::Error> {
    while let Some(report) = ctx
        .writes
        .retry("read usage statistics", || {
            telemetry::next_unsent(&ctx.db, now)
        })
        .await
    {
        match ctx.account.report(&report).await {
            Ok(()) => {
                ctx.writes
                    .retry("note usage statistics sent", || {
                        telemetry::sent(&ctx.db, &report.date, crate::now())
                    })
                    .await;
            }
            Err(account::Error::Server(ApiError {
                code: ErrorCode::InvalidInput,
                ..
            })) => {
                // A defect of the app's: it would be refused every time.
                tracing::error!(day = report.date, "usage statistics refused by the server");
                ctx.writes
                    .retry("drop refused usage statistics", || {
                        telemetry::refused(&ctx.db, &report.date)
                    })
                    .await;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

pub async fn get_telemetry(ctx: &Context, _: Nothing) -> Result<telemetry::Status, CallError> {
    Ok(telemetry::status(&ctx.db, crate::now(), &ctx.telemetry.host()).await?)
}

#[derive(Deserialize, TS)]
pub struct TelemetrySwitch {
    pub enabled: bool,
}

pub async fn set_telemetry(ctx: &Context, input: TelemetrySwitch) -> Result<(), CallError> {
    telemetry::set_enabled(&ctx.db, input.enabled, crate::now()).await?;
    ctx.telemetry.off.store(!input.enabled, Ordering::Relaxed);
    // Turned off, not even those of the last minute are written down.
    ctx.telemetry.counts().clear();
    Ok(())
}

#[derive(Deserialize, TS)]
pub struct TelemetryCount {
    /// Such as `page.mentors`, `help.cloud-send` or `plus.tracking`.
    pub name: String,
}

pub async fn count_telemetry(ctx: &Context, input: TelemetryCount) -> Result<(), CallError> {
    let name = Name::ui(&input.name)
        .ok_or_else(|| CallError::bad_input(format!("不是界面的计数：{}", input.name)))?;
    ctx.telemetry.count(name, 1);
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use test_fixtures::telemetry::Server;

    use super::*;

    const DAY: i64 = 86_400_000;

    #[sqlx::test(migrator = "db::MIGRATOR")]
    async fn reports_are_sent_once_kept_while_the_server_is_down_and_dropped_when_refused(
        db: sqlx::SqlitePool,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let server = Server::start().await.unwrap();
        let mut ctx = Context::new(db, net::Net::new(vec![]).unwrap(), dir.path());
        ctx.account = account::Client::with_address(&ctx.net, server.address.clone());
        // Counts are made now, so the days after are now's.
        let today = crate::now();
        let later = |days| today + days * DAY + telemetry::GRACE;
        set_telemetry(&ctx, TelemetrySwitch { enabled: true })
            .await
            .unwrap();
        write(&ctx, today).await;
        ctx.telemetry.count(Name::new(&["window", "open"]), 1);
        flush(&ctx).await;

        write(&ctx, later(1)).await;
        server.state.lock().unwrap().answer = Some((503, "unavailable"));
        assert!(send(&ctx, later(1)).await.is_err());
        server.state.lock().unwrap().answer = None;
        send(&ctx, later(1)).await.unwrap();
        send(&ctx, later(1)).await.unwrap();
        {
            let state = server.state.lock().unwrap();
            assert_eq!(state.received.len(), 1);
            assert_eq!(state.received[0].counts.get("window.open"), Some(&1));
        }

        // A report the server will never take is not tried again.
        write(&ctx, later(2)).await;
        server.state.lock().unwrap().answer = Some((400, "invalid_input"));
        send(&ctx, later(2)).await.unwrap();
        server.state.lock().unwrap().answer = None;
        send(&ctx, later(2)).await.unwrap();
        assert_eq!(server.state.lock().unwrap().received.len(), 1);
    }

    #[sqlx::test(migrator = "db::MIGRATOR")]
    async fn nothing_counted_or_waiting_while_off_is_sent(db: sqlx::SqlitePool) {
        let dir = tempfile::tempdir().unwrap();
        let server = Server::start().await.unwrap();
        let mut ctx = Context::new(db, net::Net::new(vec![]).unwrap(), dir.path());
        ctx.account = account::Client::with_address(&ctx.net, server.address.clone());
        let today = crate::now();
        write(&ctx, today).await;
        write(&ctx, today + DAY + telemetry::GRACE).await;
        let switch = |enabled| TelemetrySwitch { enabled };
        set_telemetry(&ctx, switch(false)).await.unwrap();
        ctx.telemetry.count(Name::new(&["window", "open"]), 1);
        set_telemetry(&ctx, switch(true)).await.unwrap();
        send(&ctx, today + DAY + telemetry::GRACE).await.unwrap();
        flush(&ctx).await;
        assert!(server.state.lock().unwrap().received.is_empty());
        let counts: i64 = sqlx::query_scalar("SELECT count(*) FROM telemetry_count")
            .fetch_one(&ctx.db)
            .await
            .unwrap();
        assert_eq!(counts, 0);
    }

    #[sqlx::test(migrator = "db::MIGRATOR")]
    async fn the_ui_counts_only_its_own_names(db: sqlx::SqlitePool) {
        let dir = tempfile::tempdir().unwrap();
        let ctx = Context::new(db, net::Net::new(vec![]).unwrap(), dir.path());
        crate::call(&ctx, "countTelemetry", json!({ "name": "page.mentors" }))
            .await
            .unwrap();
        let error = crate::call(&ctx, "countTelemetry", json!({ "name": "page.a@qq.com" }))
            .await
            .unwrap_err();
        assert!(matches!(error.code, crate::ErrorCode::BadInput));
    }
}
