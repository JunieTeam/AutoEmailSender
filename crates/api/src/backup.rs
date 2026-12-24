//! Local snapshots and restart-time replacement; archive contents are validated at the boundary.

mod archive;
pub mod cloud;
mod values;

use std::fs::{self, File};
use std::io;
use std::path::Path;

use failure::Failure;
use serde::{Deserialize, Serialize};
use sqlx::migrate::MigrateError;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode};
use sqlx::types::Json;
use sqlx::{Connection, SqliteConnection, SqlitePool};
use ts_rs::TS;

use crate::CallError;

const APPLICATION: &str = "io.github.juniexd.autoemailsender";
const PENDING: &str = "restore.pending";
/// What the files kept in `backups` start with, followed by when they were made and an extension.
const BEFORE_RESTORE: &str = "before-restore-";
const DAILY: &str = "daily-";
const DAMAGED: &str = "damaged-";
const DAY: i64 = 86_400_000;

type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
pub enum Error {
    Invalid(String),
    /// The file of the material `name` is gone, such as deleted outside the app.
    MissingMaterial {
        id: i64,
        name: String,
    },
    Io {
        operation: &'static str,
        source: io::Error,
    },
    Archive {
        detail: &'static str,
        source: Box<dyn std::error::Error + Send + Sync>,
    },
    Database(sqlx::Error),
    /// The app's own database is damaged, not the backup.
    Damaged(sqlx::Error),
    Migration(MigrateError),
    Worker(tokio::task::JoinError),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(message) => f.write_str(message),
            Self::MissingMaterial { id, .. } => write!(f, "backup: material {id} has no file"),
            Self::Io { operation, source } => write!(f, "backup file ({operation}): {source}"),
            Self::Archive { detail, source } => write!(f, "backup archive ({detail}): {source}"),
            Self::Database(e) => write!(f, "backup database: {e}"),
            Self::Damaged(e) => write!(f, "the database is damaged: {e}"),
            Self::Migration(e) => write!(f, "backup migration: {e}"),
            Self::Worker(e) => write!(f, "backup worker: {e}"),
        }
    }
}
impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Invalid(_) | Self::MissingMaterial { .. } => None,
            Self::Io { source, .. } => Some(source),
            Self::Archive { source, .. } => Some(source.as_ref()),
            Self::Database(e) | Self::Damaged(e) => Some(e),
            Self::Migration(e) => Some(e),
            Self::Worker(e) => Some(e),
        }
    }
}
impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Self::Io {
            operation: "file access",
            source: e,
        }
    }
}
impl From<sqlx::Error> for Error {
    fn from(e: sqlx::Error) -> Self {
        Self::Database(e)
    }
}
impl From<tokio::task::JoinError> for Error {
    fn from(e: tokio::task::JoinError) -> Self {
        Self::Worker(e)
    }
}
impl Error {
    pub fn failure(&self) -> Failure {
        match self {
            Self::Invalid(message) => Failure::new(message.clone()),
            Self::MissingMaterial { name, .. } => Failure::new(format!(
                "材料“{name}”的文件不见了，未能备份。请在“设置 › 个人 › 材料”里删除它，\
                需要的重新添加，然后重试。"
            )),
            Self::Archive { detail, .. } => archive::invalid(detail).failure(),
            Self::Io { source, .. } => failure::file("备份处理未能完成", source),
            Self::Database(_) => Failure::new(
                "备份数据库无法读取或处理，文件可能已损坏。请换一份备份重试；\
                仍然出错的，可在电脑上的 设置 › 关于和日志 里反馈问题。",
            ),
            Self::Damaged(e) => Failure::unrecognized(
                "数据库已损坏，未能备份。请尽快恢复最近的一份备份。",
                &e.to_string(),
            ),
            Self::Migration(_) => Failure::new("这份备份的数据库与本应用不匹配，无法恢复"),
            Self::Worker(_) => Failure::new(
                "备份处理未能完成，请重试；仍然出错的，可在电脑上的 设置 › 关于和日志 里反馈问题",
            ),
        }
    }
}

impl From<Error> for CallError {
    fn from(e: Error) -> Self {
        match e {
            Error::Worker(_) => CallError::internal(e),
            Error::Io { .. } | Error::Database(_) | Error::Damaged(_) => {
                CallError::external(e.failure(), e)
            }
            Error::Invalid(_)
            | Error::MissingMaterial { .. }
            | Error::Archive { .. }
            | Error::Migration(_) => CallError::invalid(e.failure().message).logging(e),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    application: String,
    app_version: String,
    database_version: i64,
    exported_at: i64,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RestoreInfo {
    /// UTC milliseconds.
    pub exported_at: i64,
    pub app_version: String,
    pub mentor_count: i64,
    pub email_count: i64,
    pub backup_directory: String,
}

/// The backups made each day on this computer.
#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DailyBackups {
    /// When each was made, the newest first.
    pub made: Vec<i64>,
    /// Why there is no newer one, when this run of the app could not make it.
    pub failure: Option<Failure>,
}

fn database_version() -> i64 {
    db::MIGRATOR.iter().map(|m| m.version).max().unwrap_or(0)
}

/// Exports the data in the data directory `dir`. The caller serializes backup commands. Material
/// files are immutable; a concurrent deletion can fail this export, but never produce an archive
/// with missing files.
pub async fn export(db: &SqlitePool, dir: &Path, target: &Path, now: i64) -> Result<()> {
    // Credentials stay in the copy until it is scrubbed: never beside the target, which may be a
    // synced or shared folder. A killed export leaves it here for the next one to replace.
    let path = dir.join("export.db");
    remove_file(&path)?;
    let exported = async {
        let snapshot = snapshot(db, &path).await?;
        let manifest = Manifest {
            application: APPLICATION.into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            database_version: snapshot.version,
            exported_at: now,
        };
        let (path, dir, target) = (path.clone(), dir.join("materials"), target.to_owned());
        tokio::task::spawn_blocking(move || {
            archive::write(&target, &path, &dir, &snapshot.materials, &manifest)
        })
        .await?
    }
    .await;
    remove_file(&path)?;
    exported
}

/// Opens the file of a material, by its id and name, to copy it into a backup.
fn open_material(dir: &Path, id: i64, name: &str) -> Result<File> {
    File::open(material::file(dir, id)).map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => Error::MissingMaterial {
            id,
            name: name.to_owned(),
        },
        _ => e.into(),
    })
}

/// What a snapshot holds, besides the database file itself.
struct Snapshot {
    version: i64,
    /// Ids and file names.
    materials: Vec<(i64, String)>,
    mentors: i64,
    emails: i64,
}

/// Copies the database to the new file at `path` and scrubs the copy.
async fn snapshot(db: &SqlitePool, path: &Path) -> Result<Snapshot> {
    let name = path
        .to_str()
        .ok_or_else(|| Error::Invalid("保存位置不能用于 SQLite 备份，请选择其他目录".into()))?;
    // Reads every table, so this is also where damage shows.
    sqlx::query("VACUUM INTO ?")
        .bind(name)
        .execute(db)
        .await
        .map_err(|e| {
            if db::damaged(&e) {
                Error::Damaged(e)
            } else {
                Error::Database(e)
            }
        })?;
    let mut conn = SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(path)
            .journal_mode(SqliteJournalMode::Delete),
    )
    .await?;
    let snapshot = async {
        scrub(&mut conn).await?;
        Ok::<_, Error>(Snapshot {
            version: sqlx::query_scalar(
                "SELECT max(version) FROM _sqlx_migrations WHERE success = 1",
            )
            .fetch_one(&mut conn)
            .await?,
            materials: sqlx::query_as("SELECT id, file_name FROM material ORDER BY id")
                .fetch_all(&mut conn)
                .await?,
            mentors: sqlx::query_scalar("SELECT count(*) FROM mentor")
                .fetch_one(&mut conn)
                .await?,
            emails: sqlx::query_scalar("SELECT count(*) FROM email")
                .fetch_one(&mut conn)
                .await?,
        })
    }
    .await;
    conn.close().await?;
    snapshot
}

async fn scrub(conn: &mut SqliteConnection) -> Result<()> {
    sqlx::raw_sql(
        r#"UPDATE mailbox
        SET secret = NULL;
        UPDATE model_config
        SET api_key = CASE WHEN provider = 'custom' AND api_key = '' THEN '' END;
        UPDATE account SET token = NULL, backup_key = NULL, library_checked_at = NULL,
          library_failed_at = NULL, library_error = NULL, cloud_send_failed_at = NULL,
          cloud_send_error = NULL;
        UPDATE profile SET cloud_backup = 0, last_backup_at = NULL, cloud_backup_device = NULL,
          cloud_backup_commit = NULL, cloud_backup_replace = NULL, cloud_backup_failed_at = NULL,
          cloud_backup_error = NULL;
        DELETE FROM cloud_backup_material;
        DELETE FROM phone;
        UPDATE profile SET phone_access = 0, phone_room = NULL, phone_room_account = NULL;
        UPDATE crawl_page
        SET text = CASE WHEN status = 'success' THEN '' END, given_links = NULL;
        DELETE FROM telemetry_count;
        DELETE FROM telemetry_report;
        UPDATE telemetry_day SET reported = 1;
        VACUUM;"#,
    )
    .execute(conn)
    .await?;
    Ok(())
}

/// What was waiting to go out when the backup was made may have gone since, so none of it goes by
/// itself (docs/design.md#备份): tasks are paused and other letters set aside, each saying why. They
/// keep when they last changed, which a copy in the sent folder is told by. The official server is to
/// give back what it was handed since.
async fn hold(conn: &mut SqliteConnection, exported_at: i64) -> Result<()> {
    let backup = format!("恢复自 {} 的备份", crate::display_time(exported_at));
    sqlx::query(
        r#"UPDATE task
        SET state = 'paused', generation_paused_at = ?, generation_pause_reason = ?
        WHERE state <> 'stopped'
          AND id IN (SELECT task_id FROM email WHERE state IN ('approved', 'cloud'))"#,
    )
    .bind(crate::now())
    .bind(Json(Failure::new(format!(
        "{backup}，之后可能已经发出一部分。请到邮箱的“已发送”里核对后再继续。"
    ))))
    .execute(&mut *conn)
    .await?;
    // The official server sends what it still has once, as was agreed. What it no longer has comes
    // back with this reason, like the others.
    sqlx::query(
        r#"UPDATE email SET error = ?,
            state = CASE state WHEN 'approved' THEN 'failed' ELSE state END,
            latest_at = CASE state WHEN 'approved' THEN NULL ELSE latest_at END
        WHERE state IN ('approved', 'cloud') AND task_id IS NULL"#,
    )
    .bind(Json(Failure::new(format!(
        "{backup}，之后可能已经发出。请到邮箱的“已发送”里核对，没发出的再重试。"
    ))))
    .execute(&mut *conn)
    .await?;
    sqlx::query("UPDATE profile SET cloud_reclaim = coalesce((SELECT email FROM account), '')")
        .execute(conn)
        .await?;
    Ok(())
}

pub async fn prepare(dir: &Path, source: &Path) -> Result<RestoreInfo> {
    let source = source.to_owned();
    stage(dir, move |stage| archive::unpack(&source, stage)).await
}

/// Stages only a checked restore: `fill` writes app.db and materials/ into the empty stage.
/// Failed checks leave no prepared restore to confirm.
async fn stage(
    dir: &Path,
    fill: impl FnOnce(&Path) -> Result<Manifest> + Send + 'static,
) -> Result<RestoreInfo> {
    ensure_not_pending(dir)?;
    cancel(dir)?;
    let stage = dir.join("restore");
    let destination = stage.clone();
    let unpacked = tokio::task::spawn_blocking(move || fill(&destination)).await?;
    let result = match unpacked {
        Ok(mut manifest) => {
            async {
                let info = inspect(dir, &stage, &manifest).await?;
                // Treat imported credentials as untrusted even if the archive claims to be ours.
                let mut conn = SqliteConnection::connect_with(
                    &SqliteConnectOptions::new()
                        .filename(stage.join("app.db"))
                        .journal_mode(SqliteJournalMode::Delete),
                )
                .await?;
                let ready = async {
                    scrub(&mut conn).await?;
                    hold(&mut conn, manifest.exported_at).await
                }
                .await;
                conn.close().await?;
                ready?;
                // Confirmation checks the staged database, which has already been upgraded.
                manifest.database_version = database_version();
                serde_json::to_writer(File::create(stage.join("manifest.json"))?, &manifest)
                    .map_err(io::Error::other)?;
                Ok(info)
            }
            .await
        }
        Err(e) => Err(e),
    };
    if result.is_err() {
        remove_dir(&stage)?;
    }
    result
}

async fn inspect(dir: &Path, stage: &Path, manifest: &Manifest) -> Result<RestoreInfo> {
    if manifest.application != APPLICATION {
        return Err(Error::Invalid(
            "这不是 Auto Email Sender 导出的备份，请选择本应用的备份文件".into(),
        ));
    }
    if manifest.database_version > database_version() {
        return Err(Error::Invalid(
            "备份的数据库版本比当前应用新，请先更新应用再恢复".into(),
        ));
    }
    let mut conn = SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(stage.join("app.db"))
            .read_only(true),
    )
    .await?;
    let result = inspect_version(&mut conn, manifest.database_version).await;
    conn.close().await?;
    result?;

    let mut conn = SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(stage.join("app.db"))
            .journal_mode(SqliteJournalMode::Delete),
    )
    .await?;
    let result = async {
        db::migrate(&mut conn).await.map_err(Error::Migration)?;
        inspect_schema(&mut conn).await?;
        inspect_database(&mut conn, dir, stage, manifest).await
    }
    .await;
    conn.close().await?;
    result
}

async fn inspect_version(conn: &mut SqliteConnection, manifest_version: i64) -> Result<()> {
    let integrity: Vec<String> = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_all(&mut *conn)
        .await?;
    if integrity != ["ok"] {
        return Err(Error::Invalid("备份数据库已损坏，请换一份备份文件".into()));
    }
    let version: Option<i64> = sqlx::query_scalar("SELECT max(version) FROM _sqlx_migrations")
        .fetch_one(&mut *conn)
        .await?;
    if version.is_some_and(|v| v > database_version()) {
        return Err(Error::Invalid(
            "备份的数据库版本比当前应用新，请先更新应用再恢复".into(),
        ));
    }
    if version != Some(manifest_version) {
        return Err(Error::Invalid(
            "备份记录的数据库版本不一致或不受支持，请选择完整的本应用备份".into(),
        ));
    }
    Ok(())
}

type SchemaEntry = (String, String, String, Option<String>);

async fn database_schema(conn: &mut SqliteConnection) -> Result<Vec<SchemaEntry>> {
    // SQLite reserves the literal sqlite_ prefix for internal objects, including ANALYZE tables.
    Ok(sqlx::query_as(
        r"SELECT type, name, tbl_name, sql FROM sqlite_schema
          WHERE name NOT LIKE 'sqlite\_%' ESCAPE '\' ORDER BY name",
    )
    .fetch_all(conn)
    .await?)
}

async fn inspect_schema(conn: &mut SqliteConnection) -> Result<()> {
    let actual = database_schema(conn).await?;
    let mut expected = SqliteConnection::connect("sqlite::memory:").await?;
    let result = async {
        db::MIGRATOR
            .run(&mut expected)
            .await
            .map_err(Error::Migration)?;
        if actual != database_schema(&mut expected).await? {
            return Err(Error::Invalid(
                "这份备份的数据库与本应用不匹配，无法恢复".into(),
            ));
        }
        Ok(())
    }
    .await;
    expected.close().await?;
    result
}

async fn inspect_database(
    conn: &mut SqliteConnection,
    dir: &Path,
    stage: &Path,
    manifest: &Manifest,
) -> Result<RestoreInfo> {
    let violation = sqlx::query("PRAGMA foreign_key_check")
        .fetch_optional(&mut *conn)
        .await?;
    if violation.is_some() {
        return Err(Error::Invalid(
            "备份数据库的关联数据不完整，请换一份备份文件".into(),
        ));
    }
    values::inspect(conn).await?;
    let materials: Vec<(i64, i64)> = sqlx::query_as("SELECT id, size FROM material")
        .fetch_all(&mut *conn)
        .await?;
    for (id, size) in materials {
        let path = material::file(&stage.join("materials"), id);
        if !path.is_file() || fs::metadata(path)?.len() != u64::try_from(size).unwrap_or(u64::MAX) {
            return Err(Error::Invalid(format!(
                "备份缺少材料文件或材料大小不正确（编号 {id}），请重新导出完整备份"
            )));
        }
    }
    let mentor_count = sqlx::query_scalar("SELECT count(*) FROM mentor")
        .fetch_one(&mut *conn)
        .await?;
    let email_count = sqlx::query_scalar("SELECT count(*) FROM email")
        .fetch_one(&mut *conn)
        .await?;
    Ok(RestoreInfo {
        exported_at: manifest.exported_at,
        app_version: manifest.app_version.clone(),
        mentor_count,
        email_count,
        backup_directory: dir.join("backups").display().to_string(),
    })
}

pub fn cancel(dir: &Path) -> Result<()> {
    ensure_not_pending(dir)?;
    remove_dir(&dir.join("restore"))?;
    Ok(())
}

fn ensure_not_pending(dir: &Path) -> Result<()> {
    if dir.join(PENDING).try_exists()? {
        return Err(Error::Invalid("恢复已确认，请重启应用完成恢复".into()));
    }
    Ok(())
}

/// Confirms the restore the user was shown, known by when it was exported. The live database
/// remains untouched until the next process has acquired its data lock. `db` is None when it could
/// not be opened.
pub async fn confirm(
    db: Option<&SqlitePool>,
    dir: &Path,
    exported_at: i64,
    now: i64,
) -> Result<()> {
    ensure_not_pending(dir)?;
    let stage = dir.join("restore");
    let manifest = archive::manifest(&stage.join("manifest.json")).map_err(|e| match e {
        Error::Io { source: e, .. } if e.kind() == io::ErrorKind::NotFound => {
            Error::Invalid("请先选择并检查备份文件，再确认恢复".into())
        }
        e => e,
    })?;
    // Another restore checked or downloaded meanwhile has taken the stage.
    if manifest.exported_at != exported_at {
        return Err(Error::Invalid(
            "要恢复的备份已经换成了另一份，请关掉这个窗口，重新选择备份".into(),
        ));
    }
    inspect(dir, &stage, &manifest).await?;
    let kept = match db {
        Some(db) => match keep(db, dir, BEFORE_RESTORE, now).await {
            // No reason to refuse a sound database.
            Err(Error::Damaged(_)) => false,
            result => result.map(|()| true)?,
        },
        None => false,
    };
    // Unless it is in a backup, installing the restore sets the present database aside by this name.
    let mark = if kept {
        String::new()
    } else {
        format!("{DAMAGED}{now}")
    };
    let dir = dir.to_owned();
    tokio::task::spawn_blocking(move || {
        // Sync every staged file before making the recovery intent durable.
        sync_stage(&dir.join("restore"))?;
        let mut marker = tempfile::NamedTempFile::new_in(&dir)?;
        use std::io::Write;
        marker.write_all(mark.as_bytes())?;
        marker.as_file().sync_all()?;
        marker.persist(dir.join(PENDING)).map_err(|e| e.error)?;
        sync_dir(&dir)?;
        Ok::<_, Error>(())
    })
    .await??;
    Ok(())
}

/// Backs the data up into `backups` under `prefix`, and drops all but the three newest there. The
/// new one is kept whatever its date, as the clock may have been put back since the others.
async fn keep(db: &SqlitePool, dir: &Path, prefix: &'static str, now: i64) -> Result<()> {
    let backups = dir.join("backups");
    fs::create_dir_all(&backups)?;
    // Left by an export cut short, such as by quitting.
    for entry in fs::read_dir(&backups)? {
        let entry = entry?;
        if entry
            .file_name()
            .to_string_lossy()
            .starts_with(archive::TEMPORARY)
        {
            fs::remove_file(entry.path())?;
        }
    }
    export(db, dir, &backups.join(format!("{prefix}{now}.zip")), now).await?;
    let others = kept(&backups, prefix)?;
    for at in others.into_iter().filter(|at| *at != now).skip(2) {
        fs::remove_file(backups.join(format!("{prefix}{at}.zip")))?;
    }
    sync_dir(&backups)?;
    Ok(())
}

/// When the backups in `backups` under `prefix` were made, the newest first.
fn kept(backups: &Path, prefix: &str) -> io::Result<Vec<i64>> {
    let entries = match fs::read_dir(backups) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        entries => entries?,
    };
    let mut made = Vec::new();
    for entry in entries {
        made.extend(
            entry?
                .file_name()
                .to_str()
                .and_then(|name| name.strip_prefix(prefix)?.strip_suffix(".zip"))
                .and_then(|at| at.parse::<i64>().ok()),
        );
    }
    made.sort_unstable_by_key(|at| std::cmp::Reverse(*at));
    Ok(made)
}

/// Backs up onto this computer, once a day has passed since the last time (docs/design.md#备份).
pub async fn back_up_daily(db: &SqlitePool, dir: &Path, now: i64) -> Result<()> {
    if daily(dir)?.iter().any(|at| *at > now - DAY && *at <= now) {
        return Ok(());
    }
    keep(db, dir, DAILY, now).await
}

/// When the daily backups were made, the newest first.
pub fn daily(dir: &Path) -> Result<Vec<i64>> {
    Ok(kept(&dir.join("backups"), DAILY)?)
}

/// Stages the daily backup made at `at`, like a file the user chose.
pub async fn prepare_daily(dir: &Path, at: i64) -> Result<RestoreInfo> {
    prepare(dir, &dir.join("backups").join(format!("{DAILY}{at}.zip"))).await
}

/// Run with the data lock held and no open database. Each rename is its own durable checkpoint:
/// a missing staged component means it has already been installed, never that it should be reset.
pub fn apply_pending(dir: &Path) -> Result<bool> {
    if !dir.join(PENDING).try_exists()? {
        // Cleanup can itself have been interrupted after removing the intent marker.
        remove_dir(&dir.join("restore-old"))?;
        return Ok(false);
    }
    let mark = fs::read_to_string(dir.join(PENDING))?;
    let stage = dir.join("restore");
    let old = dir.join("restore-old");
    fs::create_dir_all(&old)?;
    for name in ["app.db", "materials"] {
        if stage.join(name).try_exists()? {
            if !old.join(name).try_exists()? && dir.join(name).try_exists()? {
                rename(&dir.join(name), &old.join(name))?;
            }
            if name == "app.db" {
                for sidecar in ["app.db-wal", "app.db-shm"] {
                    if dir.join(sidecar).try_exists()? {
                        rename(&dir.join(sidecar), &old.join(sidecar))?;
                    }
                }
            }
            rename(&stage.join(name), &dir.join(name))?;
        } else if !dir.join(name).try_exists()? {
            return Err(Error::Invalid(
                "恢复暂存文件不完整，现有数据已保留。请在电脑上的 设置 › 关于和日志 里反馈问题。"
                    .into(),
            ));
        }
    }
    if mark.starts_with(DAMAGED) {
        set_aside(&old, &dir.join("backups"), &mark)?;
    }
    fs::remove_file(dir.join(PENDING))?;
    sync_dir(dir)?;
    remove_dir(&stage)?;
    remove_dir(&old)?;
    Ok(true)
}

/// Gets the app to start afresh when its database is damaged and there is no backup here to restore:
/// what there is moves to `backups`. Run without an open database.
pub fn start_over(dir: &Path, now: i64) -> Result<()> {
    ensure_not_pending(dir)?;
    set_aside(dir, &dir.join("backups"), &format!("{DAMAGED}{now}"))
}

/// Moves the database and the materials in `from` to `backups`, named `mark`: not copied, as a
/// failing disk may not read them again. The database goes last, so that until all of it has moved
/// there is still a damaged one to find.
fn set_aside(from: &Path, backups: &Path, mark: &str) -> Result<()> {
    fs::create_dir_all(backups)?;
    for (name, kept) in [
        ("materials", "-materials"),
        ("app.db-shm", ".db-shm"),
        ("app.db-wal", ".db-wal"),
        ("app.db", ".db"),
    ] {
        let from = from.join(name);
        if from.try_exists()? {
            rename(&from, &backups.join(format!("{mark}{kept}")))?;
        }
    }
    Ok(())
}

fn rename(from: &Path, to: &Path) -> io::Result<()> {
    fs::rename(from, to)?;
    if let Some(parent) = from.parent() {
        sync_dir(parent)?;
    }
    if let Some(parent) = to.parent() {
        sync_dir(parent)?;
    }
    Ok(())
}

fn remove_file(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn remove_dir(path: &Path) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn sync_stage(dir: &Path) -> io::Result<()> {
    for name in ["app.db", "manifest.json"] {
        File::options()
            .write(true)
            .open(dir.join(name))?
            .sync_all()?;
    }
    let materials = dir.join("materials");
    for entry in fs::read_dir(&materials)? {
        File::options()
            .write(true)
            .open(entry?.path())?
            .sync_all()?;
    }
    sync_dir(&materials)?;
    sync_dir(dir)
}

fn sync_dir(dir: &Path) -> io::Result<()> {
    // Windows does not expose directory fsync through std; file data is synced before renaming.
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_interrupted_replacement_resumes_without_old_sidecars() {
        let moves = [
            ("app.db", "restore-old/app.db"),
            ("app.db-wal", "restore-old/app.db-wal"),
            ("app.db-shm", "restore-old/app.db-shm"),
            ("restore/app.db", "app.db"),
            ("materials", "restore-old/materials"),
            ("restore/materials", "materials"),
        ];
        for interrupted_after in 0..=moves.len() {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            fs::create_dir_all(root.join("restore/materials")).unwrap();
            fs::create_dir(root.join("materials")).unwrap();
            fs::create_dir(root.join("restore-old")).unwrap();
            for (name, data) in [
                ("app.db", "old database"),
                ("app.db-wal", "old wal"),
                ("app.db-shm", "old shm"),
                ("materials/1", "old material"),
                ("restore/app.db", "restored database"),
                ("restore/materials/1", "restored material"),
                (PENDING, "pending"),
            ] {
                fs::write(root.join(name), data).unwrap();
            }
            for (from, to) in moves.iter().take(interrupted_after) {
                rename(&root.join(from), &root.join(to)).unwrap();
            }
            assert!(apply_pending(root).unwrap());
            assert!(!apply_pending(root).unwrap());
            assert_eq!(
                fs::read_to_string(root.join("app.db")).unwrap(),
                "restored database"
            );
            assert_eq!(
                fs::read_to_string(root.join("materials/1")).unwrap(),
                "restored material"
            );
            for removed in [
                PENDING,
                "restore",
                "restore-old",
                "app.db-wal",
                "app.db-shm",
            ] {
                assert!(
                    !root.join(removed).exists(),
                    "{interrupted_after}: {removed}"
                );
            }
        }
    }
}
