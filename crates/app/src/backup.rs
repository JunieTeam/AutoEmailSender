//! Native dialogs and serialization of the local backup workflow, and the daily backup.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use api::backup::DailyBackups;
use api::{CallError, UiEvent};
use failure::Failure;
use sqlx::SqlitePool;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

#[derive(Default)]
pub struct Commands {
    running: Mutex<()>,
    daily: Mutex<Daily>,
}

/// How the daily backup went in this run of the app.
#[derive(Default)]
struct Daily {
    failure: Option<Failure>,
    /// The user has been told that the database is damaged.
    told: bool,
}

impl Commands {
    fn daily(&self) -> MutexGuard<'_, Daily> {
        self.daily.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Runs `work` away from the async executor, one backup command at a time, logging its error once
/// under `command`.
async fn blocking<T: Send + 'static>(
    app: AppHandle,
    command: &str,
    work: impl FnOnce(&AppHandle) -> Result<T, CallError> + Send + 'static,
) -> Result<T, CallError> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        let commands = app.state::<Commands>();
        // Guards no data: each command leaves the files it works on safe to go on with.
        let _held = commands
            .running
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        work(&app)
    })
    .await
    .map_err(CallError::internal);
    crate::logged(command, result.and_then(|result| result))
}

#[tauri::command]
pub async fn export_backup(
    app: AppHandle,
    ctx: tauri::State<'_, Arc<api::Context>>,
) -> Result<bool, CallError> {
    let db = ctx.db.clone();
    blocking(app, "export_backup", move |app| {
        let dir = crate::data(app)?;
        let now = api::now();
        let date: String = tauri::async_runtime::block_on(
            sqlx::query_scalar("SELECT date(? / 1000, 'unixepoch', 'localtime')")
                .bind(now)
                .fetch_one(&db),
        )?;
        let Some(target) = app
            .dialog()
            .file()
            .add_filter("Auto Email Sender 备份", &["zip"])
            .set_file_name(format!("Auto Email Sender 备份 {date}.zip"))
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let target = target.into_path().map_err(CallError::internal)?;
        tauri::async_runtime::block_on(api::backup::export(&db, &dir, &target, now))?;
        tracing::info!("exported a backup");
        crate::count(app, &["backup", "local"]);
        Ok(true)
    })
    .await
}

#[tauri::command]
pub async fn prepare_restore(
    app: AppHandle,
) -> Result<Option<api::backup::RestoreInfo>, CallError> {
    blocking(app, "prepare_restore", |app| {
        let dir = crate::data(app)?;
        // Opening a second picker abandons the previous unconfirmed choice, including on cancel.
        api::backup::cancel(&dir)?;
        let Some(source) = app
            .dialog()
            .file()
            .add_filter("Auto Email Sender 备份", &["zip"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let source = source.into_path().map_err(CallError::internal)?;
        let info = tauri::async_runtime::block_on(api::backup::prepare(&dir, &source))?;
        tracing::info!(
            exported_at = info.exported_at,
            "prepared a restore from a file"
        );
        Ok(Some(info))
    })
    .await
}

/// The backups made each day, which a damaged database is no reason not to list.
#[tauri::command]
pub async fn daily_backups(app: AppHandle) -> Result<DailyBackups, CallError> {
    let read = crate::data(&app).and_then(|dir| {
        Ok(DailyBackups {
            made: api::backup::daily(&dir)?,
            failure: app.state::<Commands>().daily().failure.clone(),
        })
    });
    crate::logged("daily_backups", read)
}

/// Checks the daily backup made at `made_at` for `restore_backup` to confirm.
#[tauri::command]
pub async fn prepare_daily_restore(
    app: AppHandle,
    made_at: i64,
) -> Result<api::backup::RestoreInfo, CallError> {
    blocking(app, "prepare_daily_restore", move |app| {
        let dir = crate::data(app)?;
        let info = tauri::async_runtime::block_on(api::backup::prepare_daily(&dir, made_at))?;
        tracing::info!(
            exported_at = info.exported_at,
            "prepared a restore from a daily backup"
        );
        Ok(info)
    })
    .await
}

/// Downloads the cloud backup into the same staged restore that `restore_backup` confirms.
#[tauri::command]
pub async fn prepare_cloud_restore(
    app: AppHandle,
    ctx: tauri::State<'_, Arc<api::Context>>,
) -> Result<api::backup::RestoreInfo, CallError> {
    let ctx = ctx.inner().clone();
    blocking(app, "prepare_cloud_restore", move |app| {
        let dir = crate::data(app)?;
        let info = tauri::async_runtime::block_on(api::backup::cloud::prepare_restore(&ctx, &dir))?;
        tracing::info!(
            exported_at = info.exported_at,
            "prepared a restore from the cloud"
        );
        Ok(info)
    })
    .await
}

#[tauri::command]
pub async fn cancel_restore(app: AppHandle) -> Result<(), CallError> {
    blocking(app, "cancel_restore", |app| {
        Ok(api::backup::cancel(&crate::data(app)?)?)
    })
    .await
}

#[tauri::command]
pub async fn restore_backup(app: AppHandle, exported_at: i64) -> Result<(), CallError> {
    blocking(app.clone(), "restore_backup", move |app| {
        let dir = crate::data(app)?;
        // None when the database could not be opened.
        let ctx = app.try_state::<Arc<api::Context>>();
        Ok(tauri::async_runtime::block_on(api::backup::confirm(
            ctx.as_ref().map(|ctx| &ctx.db),
            &dir,
            exported_at,
            api::now(),
        ))?)
    })
    .await?;
    tracing::info!(exported_at, "restore confirmed; restarting to install it");
    app.restart();
}

/// Sets the damaged data aside and restarts the app as new; only offered while it cannot start.
#[tauri::command]
pub async fn start_over(app: AppHandle) -> Result<(), CallError> {
    blocking(app.clone(), "start_over", |app| {
        Ok(api::backup::start_over(&crate::data(app)?, api::now())?)
    })
    .await?;
    tracing::info!("set the damaged data aside; restarting as new");
    app.restart();
}

/// Makes the daily backups for as long as the app runs (docs/design.md#备份).
pub async fn run(app: AppHandle, ctx: Arc<api::Context>) {
    // Out of the way of starting up, and of the cloud backup a minute in.
    let start = tokio::time::Instant::now() + Duration::from_secs(3 * 60);
    let mut ticks = tokio::time::interval_at(start, Duration::from_secs(60 * 60));
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        ticks.tick().await;
        let db = ctx.db.clone();
        // A failure shows on the backup page, and the next hour tries again.
        let _ = blocking(app.clone(), "daily_backup", move |app| {
            back_up_daily(app, &db)
        })
        .await;
        ctx.writes.mark_changed();
    }
}

fn back_up_daily(app: &AppHandle, db: &SqlitePool) -> Result<(), CallError> {
    let dir = crate::data(app)?;
    let made = tauri::async_runtime::block_on(api::backup::back_up_daily(db, &dir, api::now()));
    let commands = app.state::<Commands>();
    let mut daily = commands.daily();
    daily.failure = made.as_ref().err().map(api::backup::Error::failure);
    if matches!(made, Err(api::backup::Error::Damaged(_))) && !daily.told {
        daily.told = true;
        crate::show(app);
        app.emit(UiEvent::DatabaseDamaged.name(), ())
            .map_err(CallError::internal)?;
    }
    Ok(made?)
}
