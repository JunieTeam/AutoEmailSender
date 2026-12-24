#![cfg(test)]

use std::fs;
use std::io::{Read, Write};
use std::path::Path;

use api::backup;
use serde_json::json;
use sqlx::sqlite::SqliteConnectOptions;
use sqlx::{Connection, SqliteConnection, SqlitePool};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

const NOW: i64 = 1_792_958_400_000;

async fn fixture(db: &SqlitePool, dir: &Path) {
    fs::create_dir_all(dir.join("materials")).unwrap();
    fs::write(dir.join("materials/1"), b"resume").unwrap();
    sqlx::raw_sql(
        r#"INSERT INTO mailbox (address, sender_name, provider, smtp_host, smtp_port,
            smtp_security, imap_host, imap_port, imap_security, auth, secret,
            daily_limit, min_interval_s, rotation_order, created_at)
        VALUES ('me@example.invalid', 'test', 'custom', 'localhost', 465, 'tls',
            'localhost', 993, 'tls', 'password', 'private-mail-secret', 50, 60, 0, 0);
        INSERT INTO model_config (provider, base_url, model, api_key, agreed,
            created_at)
        VALUES ('deepseek', NULL, 'm', 'private-model-key', 1, 0),
            ('custom', 'http://localhost/v1', 'm', '', 1, 0), ('custom',
            'http://localhost/other', 'm', 'private-custom-key', 1, 0);
        INSERT INTO mentor (name, created_at, updated_at)
        VALUES ('测试导师', 0, 0);
        INSERT INTO material (file_name, size, for_matching, for_writing,
            attach_by_default, created_at)
        VALUES ('简历.pdf', 6, 0, 0, 0, 0);
        INSERT INTO crawl (kind, start_urls, state, created_at)
        VALUES ('site', '[]', 'paused', 0);
        INSERT INTO crawl_page (crawl_id, url, kind, mode, status, text)
        VALUES (1, 'https://example.invalid', 'list', 'http', 'success',
            'private-crawled-page');
        INSERT INTO email (mentor_id, kind, reply_to, state, planned_at, subject,
            body_md, html, text, created_at, updated_at)
        VALUES (1, 'reply', '<parent@example.invalid>', 'approved', 1000, 'Re: 测试',
            '已批准', '<p>已批准</p>', '已批准', 0, 0);
        INSERT INTO email (mentor_id, kind, reply_to, state, body_md, created_at,
            updated_at)
        VALUES (1, 'reply', '<parent@example.invalid>', 'review', '新草稿', 0, 0);
        INSERT INTO email_attachment (email_id, material_id, file_name, size)
        VALUES (1, 1, '简历.pdf', 6);"#,
    )
    .execute(db)
    .await
    .unwrap();
}

async fn readonly(path: &Path) -> SqliteConnection {
    SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(path).read_only(true))
        .await
        .unwrap()
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn round_trip_strips_private_data_and_installs_on_start(db: SqlitePool) {
    let dir = tempfile::tempdir().unwrap();
    fixture(&db, dir.path()).await;
    sqlx::raw_sql(
        r#"INSERT INTO account (terms, id, email, token, server_id, backup_key)
        VALUES ('9999-12-31', 1, 'student@example.invalid', 'private-account-token',
            1, zeroblob(32));
        INSERT INTO telemetry_day (day) VALUES ('2026-11-01'), ('2026-11-02');
        INSERT INTO telemetry_count (day, name, n) VALUES ('2026-11-02', 'window.open', 3);
        INSERT INTO telemetry_ever (name) VALUES ('ever.sent');
        INSERT INTO telemetry_report (day, body) VALUES ('2026-11-01', '{}');"#,
    )
    .execute(&db)
    .await
    .unwrap();
    sqlx::query("UPDATE crawl_page SET given_links = '[1]'")
        .execute(&db)
        .await
        .unwrap();
    let target = dir.path().join("backup.zip");
    backup::export(&db, dir.path(), &target, NOW).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT secret FROM mailbox")
            .fetch_one(&db)
            .await
            .unwrap(),
        "private-mail-secret"
    );
    let mut zip = ZipArchive::new(fs::File::open(&target).unwrap()).unwrap();
    let mut snapshot = Vec::new();
    zip.by_name("app.db")
        .unwrap()
        .read_to_end(&mut snapshot)
        .unwrap();
    for private in [
        "private-mail-secret",
        "private-model-key",
        "private-custom-key",
        "private-crawled-page",
        "private-account-token",
    ] {
        assert!(
            !snapshot
                .windows(private.len())
                .any(|w| w == private.as_bytes())
        );
    }
    let info = backup::prepare(dir.path(), &target).await.unwrap();
    assert_eq!(
        (info.exported_at, info.mentor_count, info.email_count),
        (NOW, 1, 2)
    );
    let mut conn = readonly(&dir.path().join("restore/app.db")).await;
    assert_eq!(
        sqlx::query_scalar::<_, Option<String>>("SELECT secret FROM mailbox")
            .fetch_one(&mut conn)
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        sqlx::query_scalar::<_, Option<String>>("SELECT api_key FROM model_config ORDER BY id")
            .fetch_all(&mut conn)
            .await
            .unwrap(),
        [None, Some(String::new()), None]
    );
    let account: (String, Option<String>) = sqlx::query_as("SELECT email, token FROM account")
        .fetch_one(&mut conn)
        .await
        .unwrap();
    assert_eq!(account.0, "student@example.invalid");
    assert!(account.1.is_none());
    // The days and what was ever done go on; counts and reports stay with this computer.
    assert_eq!(
        sqlx::query_as::<_, (i64, i64, i64, i64, i64)>(
            r#"SELECT (SELECT count(*) FROM telemetry_day), (SELECT sum(reported) FROM telemetry_day),
              (SELECT count(*) FROM telemetry_count), (SELECT count(*) FROM telemetry_ever),
              (SELECT count(*) FROM telemetry_report)"#
        )
        .fetch_one(&mut conn)
        .await
        .unwrap(),
        (2, 2, 0, 1, 0)
    );
    assert_eq!(
        sqlx::query_as::<_, (String, Option<String>)>("SELECT text, given_links FROM crawl_page")
            .fetch_one(&mut conn)
            .await
            .unwrap(),
        (String::new(), None)
    );
    assert_eq!(
        fs::read(dir.path().join("restore/materials/1")).unwrap(),
        b"resume"
    );
    conn.close().await.unwrap();
    fs::write(dir.path().join("app.db"), b"old database").unwrap();
    fs::write(dir.path().join("app.db-wal"), b"old wal").unwrap();
    fs::write(dir.path().join("app.db-shm"), b"old shm").unwrap();
    backup::confirm(Some(&db), dir.path(), NOW, NOW + 1)
        .await
        .unwrap();
    assert!(
        dir.path()
            .join("backups")
            .join(format!("before-restore-{}.zip", NOW + 1))
            .exists()
    );
    assert!(backup::cancel(dir.path()).is_err());
    let (restored_context, restored_this_start) = api::startup::open(dir.path()).await.unwrap();
    assert!(restored_this_start);
    restored_context.db.close().await;
    let (reopened, restored_this_start) = api::startup::open(dir.path()).await.unwrap();
    assert!(!restored_this_start);
    reopened.db.close().await;
    assert!(!dir.path().join("restore.pending").exists());
    assert!(!dir.path().join("restore-old").exists());
    assert!(!dir.path().join("app.db-wal").exists());
    let restored = db::open(&dir.path().join("app.db"), &Default::default())
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM mentor")
            .fetch_one(&restored)
            .await
            .unwrap(),
        1
    );
    assert!(
        mailbox::receivable(&restored, NOW)
            .await
            .unwrap()
            .is_empty()
    );
    restored.close().await;
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn what_waited_to_go_out_does_not_go_by_itself_once_restored(db: SqlitePool) {
    let dir = tempfile::tempdir().unwrap();
    fixture(&db, dir.path()).await;
    // Letter 1 is approved and letter 2 a draft, both outside a task, as is the last, whose upload
    // to the official server the backup cut in on.
    sqlx::raw_sql(
        r#"INSERT INTO task (id, name, kind, writer, schedule, state, created_at)
        VALUES (1, '等着发的', 'first', 'ai', 'now', 'active', 0),
            (2, '还在审核的', 'first', 'ai', 'now', 'active', 0),
            (3, '停止的', 'first', 'ai', 'now', 'stopped', 0);
        INSERT INTO email (mentor_id, task_id, kind, state, planned_at, subject, body_md, html, text,
            created_at, updated_at)
        VALUES (1, 1, 'first', 'approved', 1000, '申请', '您好', '<p>您好</p>', '您好', 0, 5),
            (1, 2, 'first', 'review', NULL, '申请', '您好', NULL, NULL, 0, 5);
        INSERT INTO mentor (id, name, created_at, updated_at) VALUES (9, '李娜', 0, 0);
        INSERT INTO email (mentor_id, kind, state, planned_at, latest_at, cloud_id, cloud_account,
            cloud_account_id, cloud_at, cloud_uploading, mailbox_id, message_id, from_address,
            to_address, subject, body_md, html, text, created_at, updated_at)
        SELECT 9, 'first', 'cloud', 1000, 2000, 'c1', 'me@example.com', 1, 1000, 1, id, '<c1@me>',
            address, 'li@pku.edu.cn', '申请', '您好', '<p>您好</p>', '您好', 0, 5
        FROM mailbox LIMIT 1;"#,
    )
    .execute(&db)
    .await
    .unwrap();
    let target = dir.path().join("backup.zip");
    backup::export(&db, dir.path(), &target, NOW).await.unwrap();
    backup::prepare(dir.path(), &target).await.unwrap();
    backup::confirm(Some(&db), dir.path(), NOW, NOW + 1)
        .await
        .unwrap();
    let (ctx, _) = api::startup::open(dir.path()).await.unwrap();

    let tasks: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT state, generation_pause_reason ->> 'message' FROM task ORDER BY id")
            .fetch_all(&ctx.db)
            .await
            .unwrap();
    assert_eq!(tasks[0].0, "paused");
    assert!(tasks[0].1.as_ref().unwrap().contains("可能已经发出"));
    assert_eq!(
        tasks[1..],
        [("active".into(), None), ("stopped".into(), None)]
    );
    // The letters keep when they were approved, which tells a copy of them in the sent folder.
    let letters: Vec<(String, Option<String>, i64)> =
        sqlx::query_as("SELECT state, error ->> 'message', updated_at FROM email ORDER BY id")
            .fetch_all(&ctx.db)
            .await
            .unwrap();
    assert_eq!(letters[0].0, "failed");
    assert!(letters[0].1.as_ref().unwrap().contains("可能已经发出"));
    assert_eq!(
        letters[1..],
        [
            ("review".into(), None, 0),
            ("approved".into(), None, 5),
            ("review".into(), None, 5),
            ("cloud".into(), letters[0].1.clone(), 5)
        ]
    );
    // Given back, it may have gone out some other way since, like the others.
    let mut conn = ctx.db.acquire().await.unwrap();
    email::cloud::withdrawn(&mut conn, "c1").await.unwrap();
    let back: (String, Option<String>, i64) = sqlx::query_as(
        "SELECT state, error ->> 'message', updated_at FROM email WHERE mentor_id = 9",
    )
    .fetch_one(&mut *conn)
    .await
    .unwrap();
    assert_eq!(back, ("failed".into(), letters[0].1.clone(), 5));
    // With no account in the backup, the first one logged in to is asked.
    let whose = |account| profile::cloud_reclaim(&ctx.db, account);
    assert!(whose("any@example.com").await.unwrap());
}

fn manifest() -> serde_json::Value {
    json!({
        "application": "io.github.juniexd.autoemailsender",
        "appVersion": "3.0.0-alpha.0",
        "databaseVersion": latest(),
        "exportedAt": NOW
    })
}

/// The version of the newest migration, which a backup made now records.
fn latest() -> i64 {
    db::MIGRATOR.iter().last().unwrap().version
}

fn archive(path: &Path, entries: &[(&str, &[u8])]) {
    let mut zip = ZipWriter::new(fs::File::create(path).unwrap());
    for (name, data) in entries {
        zip.start_file(*name, SimpleFileOptions::default()).unwrap();
        zip.write_all(data).unwrap();
    }
    zip.finish().unwrap();
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn extra_trigger_is_rejected_and_staging_is_removed(db: SqlitePool) {
    let dir = tempfile::tempdir().unwrap();
    fixture(&db, dir.path()).await;
    sqlx::raw_sql(
        "CREATE TRIGGER extra_trigger AFTER UPDATE OF secret ON mailbox BEGIN SELECT 1; END;",
    )
    .execute(&db)
    .await
    .unwrap();
    let target = dir.path().join("backup.zip");
    backup::export(&db, dir.path(), &target, NOW).await.unwrap();

    let error = backup::prepare(dir.path(), &target).await.unwrap_err();
    assert!(matches!(error, backup::Error::Invalid(_)), "{error}");
    assert!(!dir.path().join("restore").exists());
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn values_only_the_app_defines_are_checked_as_it_reads_them(db: SqlitePool) {
    let dir = tempfile::tempdir().unwrap();
    fixture(&db, dir.path()).await;
    // Each edit the schema allows but the app cannot read, the row it names and how to undo it.
    let edits = [
        (
            "UPDATE model_config SET provider = 'gone' WHERE id = 1",
            "模型配置第 1 条",
            "UPDATE model_config SET provider = 'deepseek' WHERE id = 1",
        ),
        (
            "UPDATE model_config SET off_peak_input_price = 1 WHERE id = 2",
            "模型配置第 2 条",
            "UPDATE model_config SET off_peak_input_price = NULL WHERE id = 2",
        ),
        (
            "UPDATE mailbox SET provider = 'gone'",
            "邮箱配置第 1 条",
            "UPDATE mailbox SET provider = 'custom'",
        ),
        (
            r#"UPDATE mailbox SET paused_until = 1, pause_reason = '{"kind":"gone"}'"#,
            "mailbox 表的 pause_reason",
            "UPDATE mailbox SET paused_until = NULL, pause_reason = NULL",
        ),
        (
            "UPDATE crawl_page SET url = 'not a page'",
            "crawl_page 表的 url",
            "UPDATE crawl_page SET url = 'https://example.invalid'",
        ),
    ];
    let target = dir.path().join("backup.zip");
    for (edit, place, undo) in edits {
        sqlx::raw_sql(edit).execute(&db).await.unwrap();
        backup::export(&db, dir.path(), &target, NOW).await.unwrap();
        let error = backup::prepare(dir.path(), &target).await.unwrap_err();
        assert!(
            matches!(&error, backup::Error::Invalid(message) if message.contains(place)),
            "{edit}: {error}"
        );
        assert!(!dir.path().join("restore").exists());
        sqlx::raw_sql(undo).execute(&db).await.unwrap();
    }
    backup::export(&db, dir.path(), &target, NOW).await.unwrap();
    backup::prepare(dir.path(), &target).await.unwrap();
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn changed_migration_checksum_is_rejected_and_staging_is_removed(db: SqlitePool) {
    let dir = tempfile::tempdir().unwrap();
    fixture(&db, dir.path()).await;
    sqlx::query("UPDATE _sqlx_migrations SET checksum = x'00' WHERE version = 1")
        .execute(&db)
        .await
        .unwrap();
    let target = dir.path().join("backup.zip");
    backup::export(&db, dir.path(), &target, NOW).await.unwrap();

    let error = backup::prepare(dir.path(), &target).await.unwrap_err();
    assert!(
        matches!(
            error,
            backup::Error::Migration(sqlx::migrate::MigrateError::VersionMismatch(1))
        ),
        "{error}"
    );
    assert!(!dir.path().join("restore").exists());
}

#[tokio::test]
async fn added_missing_and_changed_schema_objects_are_rejected() {
    let changes = [
        "CREATE TABLE sqliteX_extra(id INTEGER)",
        "CREATE INDEX extra_index ON mailbox(address)",
        "CREATE VIEW extra_view AS SELECT id FROM mailbox",
        "ALTER TABLE material ADD COLUMN extra TEXT",
        "DROP INDEX mentor_by_score",
        "DROP INDEX mentor_by_score; CREATE INDEX mentor_by_score ON mentor(id)",
        "DROP VIEW mentor_contact_live;
         CREATE VIEW mentor_contact_live AS SELECT id FROM mentor",
        "DROP TRIGGER mentor_scan_ai;
         CREATE TRIGGER mentor_scan_ai AFTER INSERT ON mentor_email BEGIN SELECT 1; END;",
    ];
    for change in changes {
        let dir = tempfile::tempdir().unwrap();
        let db = db::open(&dir.path().join("app.db"), &Default::default())
            .await
            .unwrap();
        fixture(&db, dir.path()).await;
        let target = dir.path().join("backup.zip");
        sqlx::raw_sql(change).execute(&db).await.unwrap();
        backup::export(&db, dir.path(), &target, NOW).await.unwrap();
        let error = backup::prepare(dir.path(), &target).await.unwrap_err();
        assert!(matches!(error, backup::Error::Invalid(_)), "{error}");
        assert!(!dir.path().join("restore").exists());
        db.close().await;
    }
}

#[tokio::test]
async fn older_database_is_upgraded_during_prepare_and_starts_after_confirmation() {
    std::sync::LazyLock::force(&db::MIGRATOR);
    let source = tempfile::tempdir().unwrap();
    let db = SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .filename(source.path().join("app.db"))
            .create_if_missing(true),
    )
    .await
    .unwrap();
    db::MIGRATOR.run_to(1, &db).await.unwrap();
    fixture(&db, source.path()).await;
    sqlx::query("ANALYZE").execute(&db).await.unwrap();
    let target = source.path().join("backup.zip");
    let snapshot = source.path().join("old.db");
    sqlx::query("VACUUM INTO ?")
        .bind(snapshot.to_str().unwrap())
        .execute(&db)
        .await
        .unwrap();
    let mut old_manifest = manifest();
    old_manifest["databaseVersion"] = json!(1);
    archive(
        &target,
        &[
            ("manifest.json", &serde_json::to_vec(&old_manifest).unwrap()),
            ("app.db", &fs::read(snapshot).unwrap()),
            ("materials/1", b"resume"),
        ],
    );

    let dir = tempfile::tempdir().unwrap();
    let _lock = api::startup::DataLock::acquire(dir.path()).unwrap();
    let current = db::open(&dir.path().join("app.db"), &Default::default())
        .await
        .unwrap();
    let info = backup::prepare(dir.path(), &target).await.unwrap();
    assert_eq!((info.mentor_count, info.email_count), (1, 2));
    let mut staged = readonly(&dir.path().join("restore/app.db")).await;
    let version: i64 = sqlx::query_scalar("SELECT max(version) FROM _sqlx_migrations")
        .fetch_one(&mut staged)
        .await
        .unwrap();
    assert_eq!(version, db::MIGRATOR.iter().last().unwrap().version);
    staged.close().await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT max(version) FROM _sqlx_migrations")
            .fetch_one(&db)
            .await
            .unwrap(),
        1
    );

    backup::confirm(Some(&current), dir.path(), NOW, NOW + 1)
        .await
        .unwrap();
    current.close().await;
    let (restored, restored_this_start) = api::startup::open(dir.path()).await.unwrap();
    assert!(restored_this_start);
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT name FROM mentor")
            .fetch_one(&restored.db)
            .await
            .unwrap(),
        "测试导师"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM email_attachment")
            .fetch_one(&restored.db)
            .await
            .unwrap(),
        1
    );
    assert_eq!(fs::read(dir.path().join("materials/1")).unwrap(), b"resume");
    assert!(!dir.path().join("restore.pending").exists());
    restored.db.close().await;
    db.close().await;
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn invalid_archives_are_rejected_and_cleaned_up(db: SqlitePool) {
    let dir = tempfile::tempdir().unwrap();
    fixture(&db, dir.path()).await;
    let good = dir.path().join("good.zip");
    backup::export(&db, dir.path(), &good, NOW).await.unwrap();
    let mut zip = ZipArchive::new(fs::File::open(&good).unwrap()).unwrap();
    let mut database = Vec::new();
    zip.by_name("app.db")
        .unwrap()
        .read_to_end(&mut database)
        .unwrap();
    let target = dir.path().join("bad.zip");
    fs::write(&target, b"not zip").unwrap();
    let error = backup::prepare(dir.path(), &target).await.unwrap_err();
    assert!(error.failure().message.contains("zip"));
    assert!(std::error::Error::source(&error).is_some());
    let normal = serde_json::to_vec(&manifest()).unwrap();
    let mut foreign = manifest();
    foreign["application"] = json!("another.app");
    let foreign = serde_json::to_vec(&foreign).unwrap();
    let mut future = manifest();
    future["databaseVersion"] = json!(latest() + 1);
    let future = serde_json::to_vec(&future).unwrap();
    let oversized = vec![b'x'; 64 * 1024 + 1];
    let cases = vec![
        (
            vec![
                ("manifest.json", oversized.as_slice()),
                ("app.db", &database),
            ],
            "过大",
        ),
        (
            vec![
                ("manifest.json", &normal),
                ("app.db", &database),
                ("materials/1", b"short"),
            ],
            "材料",
        ),
        (vec![("app.db", &database)], "清单"),
        (
            vec![("manifest.json", &foreign), ("app.db", &database)],
            "本应用",
        ),
        (
            vec![("manifest.json", &future), ("app.db", &database)],
            "更新应用",
        ),
        (
            vec![("manifest.json", &normal), ("app.db", &database)],
            "材料",
        ),
        (
            vec![
                ("manifest.json", &normal),
                ("app.db", &database),
                ("../escape", b"x"),
            ],
            "路径",
        ),
        (
            vec![("manifest.json", &normal), ("app.db", b"broken")],
            "数据库",
        ),
        (
            vec![
                ("manifest.json", &normal),
                ("app.db", &database),
                ("materials/../escape", b"x"),
            ],
            "路径",
        ),
        (
            vec![
                ("manifest.json", &normal),
                ("app.db", &database),
                ("materials\\1", b"x"),
            ],
            "路径",
        ),
    ];
    for (entries, reason) in cases {
        archive(&target, &entries);
        let error = backup::prepare(dir.path(), &target).await.unwrap_err();
        assert!(error.failure().message.contains(reason), "{error}");
        assert!(!dir.path().join("restore").exists());
    }
    assert!(!dir.path().join("escape").exists());
    backup::prepare(dir.path(), &good).await.unwrap();
    backup::cancel(dir.path()).unwrap();
    backup::cancel(dir.path()).unwrap();
    assert!(!dir.path().join("restore").exists());
    assert!(
        backup::confirm(Some(&db), dir.path(), NOW, NOW)
            .await
            .unwrap_err()
            .failure()
            .message
            .contains("先选择")
    );
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn an_interrupted_export_does_not_stop_the_next(db: SqlitePool) {
    let dir = tempfile::tempdir().unwrap();
    fixture(&db, dir.path()).await;
    fs::write(dir.path().join("export.db"), b"left by a killed export").unwrap();
    let target = dir.path().join("backup.zip");
    backup::export(&db, dir.path(), &target, NOW).await.unwrap();
    assert!(!dir.path().join("export.db").exists());
    backup::prepare(dir.path(), &target).await.unwrap();
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn only_the_backup_the_user_was_shown_is_restored(db: SqlitePool) {
    let dir = tempfile::tempdir().unwrap();
    fixture(&db, dir.path()).await;
    let (shown, other) = (dir.path().join("shown.zip"), dir.path().join("other.zip"));
    backup::export(&db, dir.path(), &shown, NOW).await.unwrap();
    backup::export(&db, dir.path(), &other, NOW + 1)
        .await
        .unwrap();
    let info = backup::prepare(dir.path(), &shown).await.unwrap();
    // Another restore, checked or downloaded while the first one was shown, takes the stage.
    backup::prepare(dir.path(), &other).await.unwrap();
    let error = backup::confirm(Some(&db), dir.path(), info.exported_at, NOW + 2)
        .await
        .unwrap_err();
    assert!(error.failure().message.contains("换成了另一份"), "{error}");
    assert!(!backup::apply_pending(dir.path()).unwrap());
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn before_restore_retention_does_not_touch_upgrade_backups(db: SqlitePool) {
    let dir = tempfile::tempdir().unwrap();
    fixture(&db, dir.path()).await;
    let target = dir.path().join("backup.zip");
    backup::export(&db, dir.path(), &target, NOW).await.unwrap();
    fs::create_dir(dir.path().join("backups")).unwrap();
    let upgrade = dir.path().join("backups/before-upgrade-1.db");
    fs::write(&upgrade, b"upgrade").unwrap();
    for n in 0..4 {
        backup::prepare(dir.path(), &target).await.unwrap();
        backup::confirm(Some(&db), dir.path(), NOW, NOW + n)
            .await
            .unwrap();
        // Model the process having finished installation; keep the test's source pool separate.
        backup::apply_pending(dir.path()).unwrap();
    }
    let names: Vec<_> = fs::read_dir(dir.path().join("backups"))
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names.len(), 4);
    assert!(upgrade.exists());
    assert!(
        !dir.path()
            .join(format!("backups/before-restore-{NOW}.zip"))
            .exists()
    );

    // The clock put back since: the backup of the data being replaced still stays.
    backup::prepare(dir.path(), &target).await.unwrap();
    backup::confirm(Some(&db), dir.path(), NOW, NOW - 10)
        .await
        .unwrap();
    backup::apply_pending(dir.path()).unwrap();
    for at in [NOW - 10, NOW + 2, NOW + 3] {
        assert!(
            dir.path()
                .join(format!("backups/before-restore-{at}.zip"))
                .exists()
        );
    }
    assert_eq!(fs::read_dir(dir.path().join("backups")).unwrap().count(), 4);
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn failed_export_preserves_the_previous_file_and_cleans_temporary_files(db: SqlitePool) {
    let dir = tempfile::tempdir().unwrap();
    fixture(&db, dir.path()).await;
    let target = dir.path().join("backup.zip");
    fs::write(&target, b"previous complete backup").unwrap();
    fs::remove_file(dir.path().join("materials/1")).unwrap();
    let error = backup::export(&db, dir.path(), &target, NOW)
        .await
        .unwrap_err();
    assert!(error.failure().message.contains("材料“简历.pdf”"));
    assert_eq!(fs::read(target).unwrap(), b"previous complete backup");
    let names: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names.len(), 2);
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn a_backup_is_made_each_day_and_the_last_three_are_kept(db: SqlitePool) {
    const DAY: i64 = 86_400_000;
    let dir = tempfile::tempdir().unwrap();
    fixture(&db, dir.path()).await;
    let backups = dir.path().join("backups");
    fs::create_dir(&backups).unwrap();
    fs::write(backups.join(".aes-backup-Xy12"), b"cut short by quitting").unwrap();
    for at in [
        NOW,
        NOW + DAY - 1,
        NOW + DAY + 1,
        NOW + 3 * DAY,
        NOW + 4 * DAY,
    ] {
        backup::back_up_daily(&db, dir.path(), at).await.unwrap();
    }
    assert_eq!(
        backup::daily(dir.path()).unwrap(),
        [NOW + 4 * DAY, NOW + 3 * DAY, NOW + DAY + 1]
    );
    assert_eq!(fs::read_dir(&backups).unwrap().count(), 3);

    // The clock put back: still one a day, and the new one stays.
    for at in [NOW + 10, NOW + 20] {
        backup::back_up_daily(&db, dir.path(), at).await.unwrap();
    }
    assert_eq!(
        backup::daily(dir.path()).unwrap(),
        [NOW + 4 * DAY, NOW + 3 * DAY, NOW + 10]
    );

    let info = backup::prepare_daily(dir.path(), NOW + 10).await.unwrap();
    assert_eq!((info.exported_at, info.mentor_count), (NOW + 10, 1));
}

/// Overwrites part of the database file, as a failing disk or another program might.
fn damage(path: &Path, offset: u64) {
    use std::io::{Seek, SeekFrom, Write};
    let mut file = fs::File::options().write(true).open(path).unwrap();
    file.seek(SeekFrom::Start(offset)).unwrap();
    file.write_all(&[0xff; 200]).unwrap();
}

#[tokio::test]
async fn a_damaged_database_gives_way_to_a_backup_and_is_kept() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("app.db");
    let db = db::open(&path, &Default::default()).await.unwrap();
    fixture(&db, dir.path()).await;
    backup::back_up_daily(&db, dir.path(), NOW).await.unwrap();
    let (page, size): (i64, i64) = sqlx::query_as(
        r#"SELECT rootpage, page_size FROM sqlite_schema, pragma_page_size
        WHERE name = 'mentor'"#,
    )
    .fetch_one(&db)
    .await
    .unwrap();
    db.close().await;

    // Part of it: the app starts, and the next daily backup finds out.
    damage(&path, ((page - 1) * size) as u64);
    let (ctx, _) = api::startup::open(dir.path()).await.unwrap();
    let error = backup::back_up_daily(&ctx.db, dir.path(), NOW + 86_400_001)
        .await
        .unwrap_err();
    assert!(matches!(error, backup::Error::Damaged(_)), "{error}");
    assert_eq!(backup::daily(dir.path()).unwrap(), [NOW]);
    backup::prepare_daily(dir.path(), NOW).await.unwrap();
    backup::confirm(Some(&ctx.db), dir.path(), NOW, NOW + 1)
        .await
        .unwrap();
    ctx.db.close().await;
    let (ctx, restored) = api::startup::open(dir.path()).await.unwrap();
    assert!(restored);
    let name: String = sqlx::query_scalar("SELECT name FROM mentor")
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(name, "测试导师");
    ctx.db.close().await;

    // All of it: the app does not start before a backup is restored.
    damage(&path, 0);
    let Err(error) = api::startup::open(dir.path()).await else {
        panic!("opened a damaged database");
    };
    assert!(error.restorable(), "{error}");
    backup::prepare_daily(dir.path(), NOW).await.unwrap();
    backup::confirm(None, dir.path(), NOW, NOW + 2)
        .await
        .unwrap();
    let (ctx, restored) = api::startup::open(dir.path()).await.unwrap();
    assert!(restored);
    ctx.db.close().await;
    let kept = |at: i64| {
        [".db", "-materials/1"].map(|part| {
            dir.path()
                .join(format!("backups/damaged-{at}{part}"))
                .exists()
        })
    };
    assert_eq!([kept(NOW + 1), kept(NOW + 2)], [[true, true]; 2]);

    // Nothing here to restore: the app starts as new, and what there was is kept.
    damage(&path, 0);
    assert!(api::startup::open(dir.path()).await.is_err());
    backup::start_over(dir.path(), NOW + 3).unwrap();
    let (ctx, _) = api::startup::open(dir.path()).await.unwrap();
    let mentors: i64 = sqlx::query_scalar("SELECT count(*) FROM mentor")
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!((mentors, kept(NOW + 3)), (0, [true, true]));
    ctx.db.close().await;
}
