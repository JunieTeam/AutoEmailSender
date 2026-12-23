use std::time::Duration;

use cloud_api::telemetry::{Amount, Arch, Days, Os};

use super::*;

fn host() -> Host {
    Host {
        version: "3.0.0",
        os: Os::Macos,
        os_version: "15.4",
        arch: Arch::Aarch64,
        autostart: true,
    }
}

/// Noon of `day` on the computer's calendar.
async fn noon(db: &SqlitePool, day: &str) -> i64 {
    sqlx::query_scalar("SELECT CAST(strftime('%s', ? || ' 12:00', 'utc') AS INTEGER) * 1000")
        .bind(day)
        .fetch_one(db)
        .await
        .unwrap()
}

const DAY: i64 = 86_400_000;

fn window() -> Name {
    Name::new(&["window", "open"])
}

/// The reports waiting to be sent at `now`, oldest first.
async fn waiting(db: &SqlitePool, now: i64) -> Vec<Report> {
    next_unsent(db, now).await.unwrap();
    let bodies: Vec<String> =
        sqlx::query_scalar("SELECT body FROM telemetry_report WHERE sent_at IS NULL ORDER BY day")
            .fetch_all(db)
            .await
            .unwrap();
    bodies.iter().map(|body| parsed(body).unwrap()).collect()
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn each_day_is_reported_once_the_day_after(db: SqlitePool) {
    let monday = noon(&db, "2026-11-23").await;
    let tuesday = noon(&db, "2026-11-24").await;
    record(&db, monday, &[]).await.unwrap();
    launched(&db, monday, Duration::from_millis(800))
        .await
        .unwrap();
    launched(&db, monday, Duration::from_secs(20))
        .await
        .unwrap();
    record(&db, monday, &[(monday, window(), 1)]).await.unwrap();
    generate(&db, monday, &host()).await.unwrap();
    assert!(waiting(&db, monday).await.is_empty());

    record(&db, tuesday, &[]).await.unwrap();
    generate(&db, tuesday, &host()).await.unwrap();
    generate(&db, tuesday, &host()).await.unwrap();
    let reports = waiting(&db, tuesday).await;
    assert_eq!(reports.len(), 1);
    let report = &reports[0];
    assert!(report.valid());
    assert_eq!(
        (report.date.as_str(), report.first_used.as_str()),
        ("2026-11-23", "2026-11-23")
    );
    assert_eq!(report.days_used, Days::One);
    assert_eq!(report.counts.get("launch"), Some(&2));
    assert_eq!(report.counts.get("startup.lt1s"), Some(&1));
    assert_eq!(report.counts.get("window.open"), Some(&1));
    for flag in ["first_in_week", "first_in_month", "switch.autostart"] {
        assert!(report.flags.contains(flag), "{flag}");
    }

    sent(&db, &report.date, tuesday).await.unwrap();
    assert!(waiting(&db, tuesday).await.is_empty());
    let status = status(&db, tuesday, &host()).await.unwrap();
    assert_eq!(status.last.map(|s| s.day).as_deref(), Some("2026-11-23"));
    let today: Report = serde_json::from_str(&status.next.unwrap()).unwrap();
    assert_eq!(today.date, "2026-11-24");
    assert_eq!(today.days_used, Days::Few);
    assert!(!today.flags.contains("first_in_week"));
    assert!(!today.flags.contains("first_in_month"));
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn the_day_is_noted_by_each_write_and_each_count(db: SqlitePool) {
    // As when the app quits soon after midnight with nothing counted.
    let after_midnight = noon(&db, "2026-11-25").await - 11 * 3_600_000;
    record(&db, after_midnight, &[]).await.unwrap();
    let before_midnight = after_midnight - 2 * 3_600_000;
    record(&db, after_midnight, &[(before_midnight, window(), 2)])
        .await
        .unwrap();
    let next_day = noon(&db, "2026-11-26").await;
    generate(&db, next_day, &host()).await.unwrap();
    let reports = waiting(&db, next_day).await;
    let days: Vec<&str> = reports.iter().map(|r| r.date.as_str()).collect();
    assert_eq!(days, ["2026-11-24", "2026-11-25"]);
    assert_eq!(reports[0].counts.get("window.open"), Some(&2));

    // A day reported takes no more counts.
    record(&db, next_day, &[(before_midnight, window(), 1)])
        .await
        .unwrap();
    let counts: i64 =
        sqlx::query_scalar("SELECT count(*) FROM telemetry_count WHERE day < '2026-11-26'")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(counts, 0);
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn turned_on_again_on_a_day_reported_it_keeps_that_report(db: SqlitePool) {
    let monday = noon(&db, "2026-11-23").await;
    let tuesday = noon(&db, "2026-11-24").await;
    set_enabled(&db, true, monday).await.unwrap();
    record(&db, monday, &[(monday, window(), 1)]).await.unwrap();
    record(&db, tuesday, &[]).await.unwrap();
    generate(&db, tuesday, &host()).await.unwrap();
    let report = next_unsent(&db, tuesday).await.unwrap().unwrap();
    sent(&db, &report.date, tuesday).await.unwrap();

    // With the clock set back to Monday.
    set_enabled(&db, false, monday).await.unwrap();
    set_enabled(&db, true, monday).await.unwrap();
    record(&db, monday, &[(monday, window(), 1)]).await.unwrap();
    generate(&db, tuesday, &host()).await.unwrap();
    assert!(next_unsent(&db, tuesday).await.unwrap().is_none());
    let last = status(&db, tuesday, &host()).await.unwrap().last.unwrap();
    assert_eq!(last.body, readable(&report).unwrap());
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn turned_off_it_counts_nothing_and_deletes_what_was_not_sent(db: SqlitePool) {
    let days = [
        noon(&db, "2026-11-23").await,
        noon(&db, "2026-11-24").await,
        noon(&db, "2026-11-25").await,
        noon(&db, "2026-11-26").await,
    ];
    record(&db, days[0], &[]).await.unwrap();
    record(&db, days[0], &[(days[0], window(), 1)])
        .await
        .unwrap();
    record(&db, days[1], &[]).await.unwrap();
    generate(&db, days[1], &host()).await.unwrap();
    record(&db, days[1], &[(days[1], window(), 1)])
        .await
        .unwrap();
    assert_eq!(waiting(&db, days[1]).await.len(), 1);

    set_enabled(&db, false, days[1]).await.unwrap();
    assert!(!enabled(&db).await.unwrap());
    assert!(waiting(&db, days[1]).await.is_empty());
    record(&db, days[1], &[(days[1], window(), 1)])
        .await
        .unwrap();
    record(&db, days[2], &[]).await.unwrap();
    generate(&db, days[2], &host()).await.unwrap();
    assert!(waiting(&db, days[2]).await.is_empty());
    let counts: i64 = sqlx::query_scalar("SELECT count(*) FROM telemetry_count")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(counts, 0);
    assert!(status(&db, days[2], &host()).await.unwrap().next.is_none());

    set_enabled(&db, true, days[2]).await.unwrap();
    record(&db, days[2], &[(days[2], window(), 1)])
        .await
        .unwrap();
    generate(&db, days[3], &host()).await.unwrap();
    let reports = waiting(&db, days[3]).await;
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0].date, "2026-11-25");
    assert_eq!(reports[0].counts.get("window.open"), Some(&1));
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn none_is_sent_before_the_user_chooses_in_the_notice(db: SqlitePool) {
    let monday = noon(&db, "2026-11-23").await;
    let tuesday = noon(&db, "2026-11-24").await;
    record(&db, monday, &[(monday, window(), 1)]).await.unwrap();
    generate(&db, tuesday, &host()).await.unwrap();
    assert!(next_unsent(&db, tuesday).await.unwrap().is_none());
    set_enabled(&db, true, tuesday).await.unwrap();
    let report = next_unsent(&db, tuesday).await.unwrap().unwrap();
    assert_eq!(report.date, "2026-11-23");
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn reports_more_than_30_days_old_are_given_up(db: SqlitePool) {
    let long_ago = noon(&db, "2026-10-01").await;
    record(&db, long_ago, &[]).await.unwrap();
    generate(&db, noon(&db, "2026-11-10").await, &host())
        .await
        .unwrap();
    let day = noon(&db, "2026-11-11").await;
    record(&db, day, &[]).await.unwrap();
    generate(&db, noon(&db, "2026-11-12").await, &host())
        .await
        .unwrap();
    let reports = waiting(&db, noon(&db, "2026-12-11").await).await;
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0].date, "2026-11-11");
    // The first day the app ran stays the first, though its report was given up.
    assert_eq!(reports[0].first_used, "2026-10-01");
    assert!(waiting(&db, noon(&db, "2026-12-12").await).await.is_empty());
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn the_database_is_read_as_counts_and_the_apps_own_names(db: SqlitePool) {
    let day = noon(&db, "2026-11-23").await;
    test_fixtures::mail::mailbox(&mut db.acquire().await.unwrap())
        .await
        .unwrap();
    sqlx::raw_sql(
        r#"INSERT INTO mentor (id, name, created_at, updated_at) VALUES (1, '张伟', 0, 0);
        INSERT INTO mentor_detail (mentor_id) VALUES (1);
        INSERT INTO model_config (id, provider, base_url, model, api_key, agreed, created_at)
        VALUES (1, 'custom', 'https://llm.example.edu.cn/v1', 'lab-model-7b', 'k', 1, 0);"#,
    )
    .execute(&db)
    .await
    .unwrap();
    let email = test_fixtures::mail::first_email(&db, 1, "sent", day)
        .await
        .unwrap();
    sqlx::query("UPDATE email SET mailbox_id = 1 WHERE id = ?")
        .bind(email)
        .execute(&db)
        .await
        .unwrap();
    let reply = sqlx::query_scalar::<_, i64>(
        r#"INSERT INTO message (mailbox_id, folder, uidvalidity, uid, kind, sent_at, from_address,
            truncated, outcome, received_at)
        VALUES (1, 'INBOX', 1, 1, 'reply', ?1, 'zhangwei@example.edu.cn', 0, 'interested', ?1)
        RETURNING id"#,
    )
    .bind(day + 3_600_000)
    .fetch_one(&db)
    .await
    .unwrap();
    sqlx::query("INSERT INTO message_mentor (mentor_id, message_id) VALUES (1, ?)")
        .bind(reply)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        r#"INSERT INTO usage (at, model_config_id, model, purpose, email_id, input_tokens,
            cached_tokens, output_tokens, took_ms, error, failure_kind)
        VALUES (?1, 1, 'lab-model-7b', 'draft', ?2, 1500, 0, 300, 2000, NULL, NULL),
            (?1, 1, 'lab-model-7b', 'match', NULL, NULL, NULL, NULL, NULL,
                '{"message":"x","details":null}', 'unreachable')"#,
    )
    .bind(day)
    .bind(email)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO telemetry_ever (name) VALUES ('ever.phone'), ('ever.example.edu.cn'), ('ever.a@qq.com')",
    )
    .execute(&db)
    .await
    .unwrap();
    // Counted as written down, such as emails the official server sent.
    record(&db, day, &[(day, Name::new(&["sent", "qq"]), 2)])
        .await
        .unwrap();
    generate(&db, noon(&db, "2026-11-24").await, &host())
        .await
        .unwrap();
    let report = waiting(&db, noon(&db, "2026-11-24").await).await.remove(0);
    assert!(report.valid());
    for (name, n) in [
        ("sent.qq", 3),
        ("sent_kind.first", 1),
        ("mailbox.qq", 1),
        ("daily_limit.lt100", 1),
        ("interval.lt180s", 1),
        ("model.custom.other", 1),
        ("model_call.draft.custom", 1),
        ("model_failed.custom.unreachable", 1),
        ("draft.first", 1),
        ("tokens_k.input", 2),
        ("reply", 1),
        ("first_reply.0-1d", 1),
    ] {
        assert_eq!(report.counts.get(name), Some(&n), "{name}");
    }
    assert_eq!(report.amounts.get("mentors"), Some(&Amount::Ones));
    assert_eq!(
        report.amounts.get("replies.interested"),
        Some(&Amount::Ones)
    );
    for flag in [
        "ever.sent",
        "ever.reply",
        "ever.interested",
        "ever.ai_writing",
        "ever.phone",
        "onboarding.mailbox",
        "onboarding.mentor",
    ] {
        assert!(report.flags.contains(flag), "{flag}");
    }
    let body = serde_json::to_string(&report).unwrap();
    for private in ["张伟", "qq.com", "example.edu.cn", "lab-model"] {
        assert!(!body.contains(private), "{private}");
    }
    // What was ever done stays in the reports after.
    sqlx::query("DELETE FROM email").execute(&db).await.unwrap();
    let next = status(&db, noon(&db, "2026-11-24").await, &host())
        .await
        .unwrap()
        .next
        .unwrap();
    assert!(next.contains("ever.sent"));
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn what_ends_after_midnight_counts_on_the_day_it_is_written_down(db: SqlitePool) {
    let monday = noon(&db, "2026-11-23").await;
    let midnight = monday + 12 * 3_600_000;
    test_fixtures::mail::mailbox(&mut db.acquire().await.unwrap())
        .await
        .unwrap();
    sqlx::raw_sql(
        r#"INSERT INTO model_config (id, provider, base_url, model, api_key, agreed, created_at)
        VALUES (1, 'deepseek', NULL, 'deepseek-chat', 'k', 1, 0);"#,
    )
    .execute(&db)
    .await
    .unwrap();
    // Asked before midnight, answered after it.
    sqlx::query(
        r#"INSERT INTO usage (at, model_config_id, model, purpose, input_tokens, cached_tokens,
            output_tokens, took_ms)
        VALUES (?, 1, 'deepseek-chat', 'match', 100, 0, 10, 40000)"#,
    )
    .bind(midnight - 10_000)
    .execute(&db)
    .await
    .unwrap();
    // Sent on Saturday, received on Tuesday.
    sqlx::query(
        r#"INSERT INTO message (mailbox_id, folder, uidvalidity, uid, kind, sent_at, from_address,
            truncated, received_at)
        VALUES (1, 'INBOX', 1, 1, 'reply', ?, 'a@example.edu.cn', 0, ?)"#,
    )
    .bind(monday - 2 * DAY)
    .bind(midnight + 3_600_000)
    .execute(&db)
    .await
    .unwrap();
    record(&db, monday, &[]).await.unwrap();
    record(&db, midnight + 1, &[]).await.unwrap();

    // Not yet, while what was under way at midnight may still be written down.
    generate(&db, midnight + GRACE - 1, &host()).await.unwrap();
    assert!(waiting(&db, midnight + GRACE).await.is_empty());
    generate(&db, midnight + GRACE, &host()).await.unwrap();
    let wednesday = noon(&db, "2026-11-25").await;
    record(&db, wednesday, &[]).await.unwrap();
    generate(&db, wednesday, &host()).await.unwrap();
    let reports = waiting(&db, wednesday).await;
    let calls = |r: &Report| r.counts.get("model_call.match.deepseek").copied();
    let replies = |r: &Report| r.counts.get("reply").copied();
    assert_eq!(
        reports
            .iter()
            .map(|r| (calls(r), replies(r)))
            .collect::<Vec<_>>(),
        [(None, None), (Some(1), Some(1))]
    );
}

#[test]
fn the_ui_counts_only_its_own_kinds_of_names() {
    for name in [
        "page.mentors",
        "settings.mailboxes",
        "help.cloud-send",
        "ui_error.internal",
        "pay_dialog",
    ] {
        assert!(Name::ui(name).is_some(), "{name}");
    }
    for name in [
        "page.",
        "launch",
        "window.open",
        "op.agent.addMentor",
        "page.mentors?id=12",
        "page.张伟",
        "bug.api/src/tasks.rs:1",
    ] {
        assert!(Name::ui(name).is_none(), "{name}");
    }
}

#[test]
fn defects_are_named_by_their_place_in_the_code() {
    let name = Name::bug(std::panic::Location::caller());
    assert!(
        name.0.starts_with("bug.telemetry/src/tests.rs:"),
        "{}",
        name.0
    );
}
