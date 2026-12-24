#![cfg(test)]

use api::Context;
use api::cloud_send::{self, Blocked, Choice, HandOff, PreviewInput, Reason, Withdraw};
use cloud_api::cloud_send::Outcome;
use failure::Failure;
use serde_json::json;
use sqlx::SqlitePool;
use test_fixtures::cloud_send::{Sending, Server, State};

const NOW: i64 = 1_800_000_000_000;
const MINUTE: i64 = 60 * 1000;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;
const QQ: &str = "me@qq.com";

struct Setup {
    _dir: tempfile::TempDir,
    ctx: Context,
    server: Server,
}

impl Setup {
    /// Logged in with Plus, with a QQ mailbox (id 1) and a Gmail one (id 2).
    async fn new(db: SqlitePool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let server = Server::start(State {
            now: NOW,
            plus_until: Some(NOW + 30 * DAY),
            ..Default::default()
        })
        .await
        .unwrap();
        let mut ctx = Context::new(db, net::Net::new(vec![]).unwrap(), dir.path());
        ctx.account = account::Client::with_address(&ctx.net, server.address.clone());
        test_fixtures::mail::mailbox(&mut ctx.db.acquire().await.unwrap())
            .await
            .unwrap();
        sqlx::raw_sql(
            r#"INSERT INTO account (terms, id, email, token, server_id, backup_key)
            VALUES ('9999-12-31', 1, 'student@example.invalid', 'token', 1, zeroblob(32));
            INSERT INTO mailbox (id, address, sender_name, provider, smtp_host, smtp_port,
                smtp_security, imap_host, imap_port, imap_security, auth, secret, daily_limit,
                min_interval_s, rotation_order, created_at)
              VALUES (2, 'me@gmail.com', '我', 'gmail', 'smtp.gmail.com', 465, 'tls',
                'imap.gmail.com', 993, 'tls', 'password', 'secret', 50, 60, 2, 0);"#,
        )
        .execute(&ctx.db)
        .await
        .unwrap();
        Self {
            _dir: dir,
            ctx,
            server,
        }
    }

    /// An approved first letter to a new mentor, to go at `at` or within the hour after.
    async fn scheduled(&self, name: &str, at: i64) -> i64 {
        let mentor = sqlx::query_scalar::<_, i64>(
            "INSERT INTO mentor (name, created_at, updated_at) VALUES (?, 0, 0) RETURNING id",
        )
        .bind(name)
        .fetch_one(&self.ctx.db)
        .await
        .unwrap();
        sqlx::query("INSERT INTO mentor_email (address, mentor_id, position) VALUES (?, ?, 0)")
            .bind(format!("{mentor}@example.edu.cn"))
            .bind(mentor)
            .execute(&self.ctx.db)
            .await
            .unwrap();
        sqlx::query_scalar(
            r#"INSERT INTO email (mentor_id, kind, state, planned_at, latest_at, subject, body_md,
                html, text, created_at, updated_at)
            VALUES (?1, 'first', 'approved', ?2, ?2 + 3600000, '申请硕士', '您好',
                '<p>您好</p>', '您好', 0, 0)
            RETURNING id"#,
        )
        .bind(mentor)
        .bind(at)
        .fetch_one(&self.ctx.db)
        .await
        .unwrap()
    }

    async fn preview(&self, emails: Option<Vec<i64>>) -> cloud_send::Preview {
        cloud_send::preview(&self.ctx, PreviewInput { emails, task: None }, NOW)
            .await
            .unwrap()
    }

    /// Hands over all that can go, agreeing to give the QQ mailbox's secret.
    async fn hand_off(&self) -> cloud_send::HandedOff {
        let preview = self.preview(None).await;
        let emails = preview.emails.iter().map(|p| p.choice.clone()).collect();
        cloud_send::hand_off(
            &self.ctx,
            HandOff {
                emails,
                consents: vec![1],
            },
            NOW,
        )
        .await
        .unwrap()
    }

    /// State, cloud id and whether the official server sent it.
    async fn email(&self, id: i64) -> (String, Option<String>, bool) {
        sqlx::query_as("SELECT state, cloud_id, by_cloud FROM email WHERE id = ?")
            .bind(id)
            .fetch_one(&self.ctx.db)
            .await
            .unwrap()
    }

    async fn cloud_id(&self, id: i64) -> String {
        self.email(id).await.1.unwrap()
    }

    /// Logs in on this computer as `email`, numbered `server_id` on the server.
    async fn log_in(&self, email: &str, server_id: i64) {
        sqlx::query("DELETE FROM account")
            .execute(&self.ctx.db)
            .await
            .unwrap();
        sqlx::query(
            r#"INSERT INTO account (terms, id, email, server_id, token, backup_key)
            VALUES ('9999-12-31', 1, ?, ?, ?, zeroblob(32))"#,
        )
        .bind(email)
        .bind(server_id)
        .bind(format!("{email}-token"))
        .execute(&self.ctx.db)
        .await
        .unwrap();
    }

    async fn sync(&self) {
        cloud_send::sync(&self.ctx, NOW).await.unwrap();
    }

    fn server(&self) -> std::sync::MutexGuard<'_, State> {
        self.server.state.lock().unwrap()
    }
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn only_scheduled_first_emails_a_domestic_mailbox_can_send_are_handed_over(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let first = setup.scheduled("王伟", NOW + DAY).await;
    let second = setup.scheduled("李娜", NOW + DAY).await;
    let soon = setup.scheduled("张敏", NOW + MINUTE).await;
    let late = setup.scheduled("刘洋", NOW + 40 * DAY).await;
    let foreign = setup.scheduled("陈静", NOW + DAY).await;
    sqlx::query(
        "UPDATE mentor SET mailbox_id = 2 WHERE id = (SELECT mentor_id FROM email WHERE id = ?)",
    )
    .bind(foreign)
    .execute(&setup.ctx.db)
    .await
    .unwrap();
    let paused = setup.scheduled("杨帆", NOW + DAY).await;
    sqlx::query(
        r#"INSERT INTO task (id, name, kind, writer, schedule, state, created_at)
          VALUES (7, '暂停的任务', 'first', 'ai', 'now', 'paused', 0)"#,
    )
    .execute(&setup.ctx.db)
    .await
    .unwrap();
    sqlx::query("UPDATE email SET task_id = 7 WHERE id = ?")
        .bind(paused)
        .execute(&setup.ctx.db)
        .await
        .unwrap();

    let preview = setup.preview(None).await;
    assert_eq!(preview.blocked, None);
    // The second keeps the mailbox's interval after the first, from the same mailbox: the Gmail
    // one cannot send from the server.
    let planned: Vec<Choice> = preview.emails.iter().map(|p| p.choice.clone()).collect();
    assert_eq!(
        planned,
        [
            Choice {
                id: first,
                mailbox_id: 1,
                at: NOW + DAY
            },
            Choice {
                id: second,
                mailbox_id: 1,
                at: NOW + DAY + MINUTE
            }
        ]
    );
    let mut unfit: Vec<(i64, Reason)> = preview.unfit.iter().map(|u| (u.id, u.reason)).collect();
    unfit.sort_by_key(|(id, _)| *id);
    assert_eq!(
        unfit,
        [
            (soon, Reason::TooSoon),
            (late, Reason::AfterPlus),
            (foreign, Reason::ForeignMailbox),
            (paused, Reason::TaskPaused)
        ]
    );
    assert_eq!(preview.mailboxes.len(), 1);
    assert!(preview.mailboxes[0].needs_consent);

    setup.server().plus_until = None;
    assert_eq!(setup.preview(None).await.blocked, Some(Blocked::NoPlus));
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn handing_over_uploads_the_message_and_the_secret_once_agreed_to(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let id = setup.scheduled("王伟", NOW + DAY).await;
    let preview = setup.preview(None).await;
    let emails: Vec<Choice> = preview.emails.iter().map(|p| p.choice.clone()).collect();
    let refused = cloud_send::hand_off(
        &setup.ctx,
        HandOff {
            emails: emails.clone(),
            consents: vec![],
        },
        NOW,
    )
    .await;
    assert!(refused.is_err());
    assert_eq!(setup.email(id).await.0, "approved");

    let handed = setup.hand_off().await;
    assert_eq!(handed.handed, [id]);
    assert_eq!(setup.email(id).await.0, "cloud");
    let message_id: String = sqlx::query_scalar("SELECT message_id FROM email WHERE id = ?")
        .bind(id)
        .fetch_one(&setup.ctx.db)
        .await
        .unwrap();
    {
        let server = setup.server();
        assert_eq!(server.mailboxes[QQ].upload.secret, "secret");
        let email = server.emails.values().next().unwrap();
        assert_eq!(email.upload.planned_at, NOW + DAY);
        assert!(email.message.contains(&format!("Message-ID: {message_id}")));
        // The server dates it as it goes out.
        assert!(!email.message.contains("\r\nDate:"));
    }
    // Once the server has the secret, nothing more is asked.
    setup.scheduled("李娜", NOW + 2 * DAY).await;
    assert!(!setup.preview(None).await.mailboxes[0].needs_consent);
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn a_mailbox_the_server_cannot_log_in_to_keeps_its_emails_here(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let id = setup.scheduled("王伟", NOW + DAY).await;
    setup
        .server()
        .refused
        .insert(QQ.into(), "授权码不对".into());
    let handed = setup.hand_off().await;
    assert!(handed.handed.is_empty());
    assert_eq!(handed.login_failed[0].address, QQ);
    assert_eq!(setup.email(id).await, ("approved".into(), None, false));
    assert!(setup.server().emails.is_empty());
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn what_became_of_the_emails_comes_back_once(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let sent = setup.scheduled("王伟", NOW + DAY).await;
    let failed = setup.scheduled("李娜", NOW + DAY).await;
    let waiting = setup.scheduled("张敏", NOW + 2 * DAY).await;
    setup.hand_off().await;
    let (sent_id, failed_id) = (setup.cloud_id(sent).await, setup.cloud_id(failed).await);
    {
        let mut server = setup.server();
        server.finish(&sent_id, Outcome::Sent { at: NOW + DAY });
        server.finish(
            &failed_id,
            Outcome::Failed {
                at: NOW + DAY,
                reason: Failure::new("收件人不存在"),
            },
        );
        server.mailboxes.get_mut(QQ).unwrap().pause = Some(transport::pause::Pause {
            until: NOW + HOUR,
            reason: Failure::new("发信太频繁"),
        });
        server.fail_ack = true;
    }
    // Written down before the server is told: told again next time, they change nothing.
    assert!(cloud_send::sync(&setup.ctx, NOW).await.is_err());
    assert_eq!(setup.email(sent).await, ("sent".into(), None, true));
    assert_eq!(setup.email(failed).await, ("failed".into(), None, true));
    assert_eq!(setup.email(waiting).await.0, "cloud");
    let mentor_mailbox: Option<i64> = sqlx::query_scalar(
        "SELECT mailbox_id FROM mentor WHERE id = (SELECT mentor_id FROM email WHERE id = ?)",
    )
    .bind(sent)
    .fetch_one(&setup.ctx.db)
    .await
    .unwrap();
    assert_eq!(mentor_mailbox, Some(1));
    let mailboxes = mailbox::list(&setup.ctx.db, NOW).await.unwrap();
    assert_eq!(mailboxes[0].cloud_emails, 1);
    assert_eq!(
        mailboxes[0]
            .cloud_pause
            .as_ref()
            .map(|p| p.reason.message.as_str()),
        Some("发信太频繁")
    );

    setup.server().fail_ack = false;
    setup.sync().await;
    assert!(!setup.server().emails.contains_key(&sent_id));
    assert!(!setup.server().emails.contains_key(&failed_id));
    setup.sync().await;
    // Counted for usage statistics once each, as they came back.
    let counts: Vec<(String, i64)> =
        sqlx::query_as("SELECT name, n FROM telemetry_count WHERE name LIKE 'sen%' ORDER BY name")
            .fetch_all(&setup.ctx.db)
            .await
            .unwrap();
    let names = [
        "send_failed.qq.cloud",
        "sent.qq",
        "sent_cloud",
        "sent_kind.first",
    ];
    assert_eq!(counts, names.map(|name| (name.to_string(), 1)));
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn an_upload_the_server_may_have_kept_is_withdrawn_not_left_to_go_twice(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let id = setup.scheduled("王伟", NOW + DAY).await;
    // Kept, though the answer says otherwise.
    setup.server().fail_after_keeping = true;
    let preview = setup.preview(None).await;
    let emails = preview.emails.iter().map(|p| p.choice.clone()).collect();
    let handed = cloud_send::hand_off(
        &setup.ctx,
        HandOff {
            emails,
            consents: vec![1],
        },
        NOW,
    )
    .await;
    assert!(handed.is_err());
    assert_eq!(setup.email(id).await.0, "cloud");
    assert_eq!(setup.server().emails.len(), 1);

    setup.sync().await;
    assert_eq!(setup.email(id).await, ("approved".into(), None, false));
    assert!(setup.server().emails.is_empty());
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn the_limits_count_only_what_can_go(db: SqlitePool) {
    let setup = Setup::new(db).await;
    // 45 MB each: four come to 180 MB of the 200 allowed, a fifth would not fit.
    let mut ids = Vec::new();
    for name in ["陈静", "王伟", "李娜", "张敏", "刘洋"] {
        ids.push(setup.scheduled(name, NOW + DAY).await);
    }
    for id in &ids {
        sqlx::query(
            r#"INSERT INTO email_attachment (email_id, material_id, file_name, size)
            VALUES (?, NULL, '论文.pdf', 45 * 1024 * 1024)"#,
        )
        .bind(id)
        .execute(&setup.ctx.db)
        .await
        .unwrap();
    }
    // The first goes from the Gmail mailbox, which the server cannot use.
    sqlx::query(
        "UPDATE mentor SET mailbox_id = 2 WHERE id = (SELECT mentor_id FROM email WHERE id = ?)",
    )
    .bind(ids[0])
    .execute(&setup.ctx.db)
    .await
    .unwrap();

    let preview = setup.preview(None).await;
    let planned: Vec<i64> = preview.emails.iter().map(|p| p.choice.id).collect();
    assert_eq!(planned, ids[1..]);
    let unfit: Vec<(i64, Reason)> = preview.unfit.iter().map(|u| (u.id, u.reason)).collect();
    assert_eq!(unfit, [(ids[0], Reason::ForeignMailbox)]);
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn withdrawing_takes_back_what_is_not_being_sent(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let back = setup.scheduled("王伟", NOW + DAY).await;
    let going = setup.scheduled("李娜", NOW + DAY).await;
    let gone = setup.scheduled("张敏", NOW + DAY).await;
    setup.hand_off().await;
    let (going_id, gone_id) = (setup.cloud_id(going).await, setup.cloud_id(gone).await);
    {
        let mut server = setup.server();
        server.emails.get_mut(&going_id).unwrap().state = Sending::Sending;
        server.finish(&gone_id, Outcome::Sent { at: NOW + DAY });
    }
    let withdraw = |id| cloud_send::withdraw(&setup.ctx, Withdraw::Email(id), NOW);
    assert_eq!(withdraw(back).await.unwrap().sending, 0);
    assert_eq!(setup.email(back).await, ("approved".into(), None, false));
    assert_eq!(withdraw(going).await.unwrap().sending, 1);
    assert_eq!(setup.email(going).await.0, "cloud");
    withdraw(gone).await.unwrap();
    assert_eq!(setup.email(gone).await, ("sent".into(), None, true));
    assert_eq!(setup.server().emails.len(), 2);
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn canceled_emails_are_withdrawn_at_the_next_sync(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let back = setup.scheduled("王伟", NOW + DAY).await;
    let gone = setup.scheduled("李娜", NOW + DAY).await;
    setup.hand_off().await;
    let gone_id = setup.cloud_id(gone).await;
    setup
        .server()
        .finish(&gone_id, Outcome::Sent { at: NOW + DAY });
    let mentors: Vec<i64> = sqlx::query_scalar("SELECT mentor_id FROM email ORDER BY id")
        .fetch_all(&setup.ctx.db)
        .await
        .unwrap();
    api::call(&setup.ctx, "trashMentors", json!({ "ids": mentors }))
        .await
        .unwrap();
    // Still with the server until withdrawn, so not deleted for good.
    assert_eq!(setup.email(back).await.0, "cloud");
    assert!(
        api::call(&setup.ctx, "deleteMentors", json!({ "ids": mentors }))
            .await
            .is_err()
    );

    setup.sync().await;
    assert_eq!(setup.email(back).await, ("canceled".into(), None, false));
    // One the server sent before counts as sent.
    assert_eq!(setup.email(gone).await, ("sent".into(), None, true));
    assert!(setup.server().emails.is_empty());
    api::call(&setup.ctx, "deleteMentors", json!({ "ids": mentors }))
        .await
        .unwrap();
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn an_upload_cut_short_goes_back_without_being_sent_twice(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let up = setup.scheduled("王伟", NOW + DAY).await;
    let never = setup.scheduled("李娜", NOW + DAY).await;
    // The app quit after marking both, with only the first up.
    setup.hand_off().await;
    let never_id = setup.cloud_id(never).await;
    setup.server().emails.remove(&never_id);
    setup.server().ids.remove(&never_id);
    sqlx::query("UPDATE email SET cloud_uploading = 1")
        .execute(&setup.ctx.db)
        .await
        .unwrap();

    setup.sync().await;
    assert_eq!(setup.email(up).await, ("approved".into(), None, false));
    assert_eq!(setup.email(never).await, ("approved".into(), None, false));
    assert!(setup.server().emails.is_empty());
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn one_whose_outcome_the_server_no_longer_has_may_have_gone(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let away = setup.scheduled("王伟", NOW + DAY).await;
    let restored = setup.scheduled("李娜", NOW + DAY).await;
    setup.hand_off().await;
    // Both came and their outcomes are gone: kept past what the server keeps while this computer
    // was away, or written down, acknowledged and then lost to a backup restored from before.
    for id in [away, restored] {
        let cloud_id = setup.cloud_id(id).await;
        setup.server().emails.remove(&cloud_id);
    }
    // The backup was taken while it was being uploaded.
    sqlx::query("UPDATE email SET cloud_uploading = 1 WHERE id = ?")
        .bind(restored)
        .execute(&setup.ctx.db)
        .await
        .unwrap();
    setup.sync().await;
    assert_eq!(
        setup.email(restored).await,
        ("maybe_sent".into(), None, true)
    );
    assert_eq!(setup.email(away).await.0, "cloud");

    // Past its latest time it is asked about too.
    cloud_send::sync(&setup.ctx, NOW + 2 * DAY).await.unwrap();
    assert_eq!(setup.email(away).await, ("maybe_sent".into(), None, true));
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn what_a_deleted_account_handed_over_may_have_gone(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let id = setup.scheduled("王伟", NOW + DAY).await;
    setup.hand_off().await;
    // Deleted on another computer with all it had on the server, then registered again with the
    // same email: the server never had this email of the new account.
    {
        let mut server = setup.server();
        server.emails.clear();
        server.ids.clear();
        server.mailboxes.clear();
    }
    setup.log_in("student@example.invalid", 2).await;
    setup.sync().await;
    assert_eq!(setup.email(id).await, ("maybe_sent".into(), None, true));
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn emails_wait_for_the_account_that_handed_them_over(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let id = setup.scheduled("王伟", NOW + DAY).await;
    setup.hand_off().await;
    let cloud_id = setup.cloud_id(id).await;
    setup
        .server()
        .finish(&cloud_id, Outcome::Sent { at: NOW + DAY });
    let withdrawn = || async {
        cloud_send::withdraw(&setup.ctx, Withdraw::Email(id), NOW)
            .await
            .err()
            .unwrap()
            .message
    };
    sqlx::query("DELETE FROM account")
        .execute(&setup.ctx.db)
        .await
        .unwrap();
    assert!(withdrawn().await.contains("student@example.invalid"));
    setup.log_in("other@example.invalid", 2).await;
    setup.sync().await;
    assert_eq!(setup.email(id).await.0, "cloud");
    // Its mailbox goes from the server for that account until then.
    let mine = setup.scheduled("李娜", NOW + 2 * DAY).await;
    let any = setup.scheduled("张敏", NOW + 2 * DAY).await;
    sqlx::query(
        "UPDATE mentor SET mailbox_id = 1 WHERE id = (SELECT mentor_id FROM email WHERE id = ?)",
    )
    .bind(mine)
    .execute(&setup.ctx.db)
    .await
    .unwrap();
    let unfit: Vec<(i64, Reason)> = setup
        .preview(None)
        .await
        .unfit
        .iter()
        .map(|u| (u.id, u.reason))
        .collect();
    assert_eq!(
        unfit,
        [(mine, Reason::OtherAccount), (any, Reason::NoMailbox)]
    );
    assert!(withdrawn().await.contains("student@example.invalid"));

    setup.log_in("student@example.invalid", 1).await;
    setup.sync().await;
    assert_eq!(setup.email(id).await.0, "sent");
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn logging_in_again_brings_back_what_became_of_them_at_once(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let id = setup.scheduled("王伟", NOW + DAY).await;
    setup.hand_off().await;
    let cloud_id = setup.cloud_id(id).await;
    setup
        .server()
        .finish(&cloud_id, Outcome::Sent { at: NOW + DAY });
    sqlx::query("DELETE FROM account")
        .execute(&setup.ctx.db)
        .await
        .unwrap();
    let ctx = std::sync::Arc::new(setup.ctx);
    let running = tokio::spawn(cloud_send::run(ctx.clone()));
    ctx.account
        .login(
            &ctx.db,
            "student@example.invalid",
            "a password".into(),
            false,
        )
        .await
        .unwrap();
    // Far sooner than the next round every few minutes.
    tokio::time::timeout(std::time::Duration::from_secs(30), async {
        loop {
            let state: String = sqlx::query_scalar("SELECT state FROM email WHERE id = ?")
                .bind(id)
                .fetch_one(&ctx.db)
                .await
                .unwrap();
            if state == "sent" {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("logging in did not bring the result back");
    running.abort();
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn a_changed_secret_goes_up_while_emails_wait(db: SqlitePool) {
    let setup = Setup::new(db).await;
    setup.scheduled("王伟", NOW + DAY).await;
    setup.hand_off().await;
    setup.server().mailboxes.get_mut(QQ).unwrap().pause = Some(transport::pause::Pause {
        until: NOW + DAY,
        reason: Failure::new("云端登录被拒"),
    });
    setup.sync().await;
    let edit = |address: &str| {
        json!({
            "id": 1, "address": address, "senderName": "我", "provider": "qq",
            "smtp": { "host": "smtp.qq.com", "port": 465, "security": "tls" },
            "imap": { "host": "imap.qq.com", "port": 993, "security": "tls" },
            "dailyLimit": 50, "minIntervalS": 60, "secret": "new-secret",
        })
    };
    // The server knows the mailbox by its address.
    assert!(
        api::call(&setup.ctx, "updateMailbox", edit("you@qq.com"))
            .await
            .is_err()
    );
    api::call(&setup.ctx, "updateMailbox", edit(QQ))
        .await
        .unwrap();
    setup.sync().await;
    assert_eq!(setup.server().mailboxes[QQ].upload.secret, "new-secret");
    // The new secret ends the pause, as the same sync brings back.
    let mailboxes = mailbox::list(&setup.ctx.db, NOW).await.unwrap();
    assert!(mailboxes[0].cloud_pause.is_none());
    let stale: bool = sqlx::query_scalar("SELECT cloud_stale FROM mailbox WHERE id = 1")
        .fetch_one(&setup.ctx.db)
        .await
        .unwrap();
    assert!(!stale);
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn a_mailbox_changed_to_what_the_server_cannot_log_in_with_takes_no_more_emails(
    db: SqlitePool,
) {
    let setup = Setup::new(db).await;
    setup.scheduled("王伟", NOW + DAY).await;
    setup.hand_off().await;
    setup
        .server()
        .refused
        .insert(QQ.into(), "授权码不对".into());
    sqlx::query("UPDATE mailbox SET secret = 'wrong', cloud_stale = 1 WHERE id = 1")
        .execute(&setup.ctx.db)
        .await
        .unwrap();
    // The server is not made to log in with it again at every sync.
    let uploads = setup.server().mailbox_uploads;
    setup.sync().await;
    setup.sync().await;
    assert_eq!(setup.server().mailbox_uploads, uploads + 1);

    let id = setup.scheduled("李娜", NOW + DAY + HOUR).await;
    let handed = setup.hand_off().await;
    assert_eq!(handed.login_failed[0].address, QQ);
    assert_eq!(setup.email(id).await, ("approved".into(), None, false));
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn after_a_restore_the_server_gives_back_what_the_backup_does_not_know_of(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let before = setup.scheduled("王伟", NOW + DAY).await;
    let since = setup.scheduled("李娜", NOW + DAY).await;
    setup.hand_off().await;
    // As a backup made between the two has it.
    sqlx::query(
        r#"UPDATE email SET state = 'failed', error = '{"message": ""}', latest_at = NULL,
            cloud_id = NULL, cloud_account = NULL, cloud_account_id = NULL, cloud_at = NULL,
            message_id = NULL, from_address = NULL, to_address = NULL
        WHERE id = ?"#,
    )
    .bind(since)
    .execute(&setup.ctx.db)
    .await
    .unwrap();
    let waiting = |setup: &Setup| setup.server().emails.keys().cloned().collect::<Vec<_>>();
    let made_as = async |account: &str| {
        sqlx::query("UPDATE profile SET cloud_reclaim = ?")
            .bind(account)
            .execute(&setup.ctx.db)
            .await
            .unwrap();
    };
    // Logged in to another account than the backup was made in: its emails are another matter.
    made_as("other@example.com").await;
    setup.sync().await;
    assert_eq!(waiting(&setup).len(), 2);
    let account: String = sqlx::query_scalar("SELECT email FROM account")
        .fetch_one(&setup.ctx.db)
        .await
        .unwrap();
    made_as(&account).await;
    setup.sync().await;
    assert_eq!(waiting(&setup), [setup.cloud_id(before).await]);

    // Once: what is handed over later, here or on another computer, stays.
    setup.server().ids.clear();
    let other = setup.scheduled("张敏", NOW + DAY).await;
    setup.hand_off().await;
    sqlx::query("DELETE FROM email WHERE id = ?")
        .bind(other)
        .execute(&setup.ctx.db)
        .await
        .unwrap();
    setup.sync().await;
    assert_eq!(waiting(&setup).len(), 2);
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn its_copy_in_the_sent_folder_shows_the_server_sent_it(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let id = setup.scheduled("王伟", NOW + DAY).await;
    setup.hand_off().await;
    let (message_id, to): (String, String) =
        sqlx::query_as("SELECT message_id, to_address FROM email WHERE id = ?")
            .bind(id)
            .fetch_one(&setup.ctx.db)
            .await
            .unwrap();
    // Kept an hour and a half late, after a pause on the server.
    let late = NOW + DAY + 90 * MINUTE;
    sqlx::query("UPDATE email SET latest_at = ? WHERE id = ?")
        .bind(NOW + DAY + 3 * HOUR)
        .bind(id)
        .execute(&setup.ctx.db)
        .await
        .unwrap();
    let mut conn = setup.ctx.db.acquire().await.unwrap();
    // As QQ keeps it, under a Message-ID of its own.
    let candidates = email::copy_candidates(
        &mut conn,
        &email::Copy {
            from_address: QQ,
            recipient: &to,
            subject: "申请硕士",
            at: late,
        },
    )
    .await
    .unwrap();
    assert_eq!(candidates.iter().map(|c| c.id).collect::<Vec<_>>(), [id]);
    let found = email::sent_copy(&mut conn, &message_id, &[to], late, late)
        .await
        .unwrap();
    assert!(matches!(found, email::SentCopy::FromCloud(_)));
    drop(conn);
    assert_eq!(setup.email(id).await, ("sent".into(), None, true));
    let sent_at: i64 = sqlx::query_scalar("SELECT sent_at FROM email WHERE id = ?")
        .bind(id)
        .fetch_one(&setup.ctx.db)
        .await
        .unwrap();
    assert_eq!(sent_at, late);
    // The server's result is no longer wanted.
    let cloud_id = setup.server().emails.keys().next().unwrap().clone();
    setup
        .server()
        .finish(&cloud_id, Outcome::Sent { at: NOW + DAY });
    setup.sync().await;
    assert!(setup.server().emails.is_empty());
}

/// Makes the write `trigger` names fail, as a full disk would.
async fn block(db: &SqlitePool, trigger: &'static str) {
    sqlx::raw_sql(trigger).execute(db).await.unwrap();
}

async fn unblock(db: &SqlitePool) {
    sqlx::query("DROP TRIGGER blocked")
        .execute(db)
        .await
        .unwrap();
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn a_result_waits_to_be_written_down_without_asking_the_server_again(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let id = setup.scheduled("王伟", NOW + DAY).await;
    setup.hand_off().await;
    let cloud_id = setup.cloud_id(id).await;
    setup
        .server()
        .finish(&cloud_id, Outcome::Sent { at: NOW + DAY });
    block(
        &setup.ctx.db,
        "CREATE TRIGGER blocked BEFORE UPDATE OF state ON email WHEN NEW.state = 'sent'
        BEGIN SELECT RAISE(FAIL, 'storage unavailable'); END",
    )
    .await;
    test_fixtures::db::waits_for_storage(
        &setup.ctx.writes,
        cloud_send::sync(&setup.ctx, NOW),
        unblock(&setup.ctx.db),
    )
    .await
    .unwrap();
    assert_eq!(setup.email(id).await, ("sent".into(), None, true));
    assert_eq!(setup.server().results_asked, 1);
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn a_read_after_the_results_waits_without_asking_the_server_again(db: SqlitePool) {
    let setup = Setup::new(db).await;
    setup.scheduled("王伟", NOW + DAY).await;
    setup.hand_off().await;
    // Only what is left to acknowledge cannot be read; the email still waits, so nothing is.
    sqlx::query("ALTER TABLE cloud_ack RENAME TO cloud_ack_away")
        .execute(&setup.ctx.db)
        .await
        .unwrap();
    test_fixtures::db::waits_for_storage(
        &setup.ctx.writes,
        cloud_send::sync(&setup.ctx, NOW),
        async {
            assert_eq!(setup.server().results_asked, 1);
            sqlx::query("ALTER TABLE cloud_ack_away RENAME TO cloud_ack")
                .execute(&setup.ctx.db)
                .await
                .unwrap();
        },
    )
    .await
    .unwrap();
    assert_eq!(setup.server().results_asked, 1);
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn an_edited_mailbox_waits_to_be_written_down_without_another_server_login(db: SqlitePool) {
    let setup = Setup::new(db).await;
    setup.scheduled("王伟", NOW + DAY).await;
    setup.hand_off().await;
    let uploads = setup.server().mailbox_uploads;
    sqlx::query("UPDATE mailbox SET secret = 'new-secret', cloud_stale = 1 WHERE id = 1")
        .execute(&setup.ctx.db)
        .await
        .unwrap();
    block(
        &setup.ctx.db,
        "CREATE TRIGGER blocked BEFORE UPDATE OF cloud_stale ON mailbox WHEN NEW.cloud_stale = 0
        BEGIN SELECT RAISE(FAIL, 'storage unavailable'); END",
    )
    .await;
    test_fixtures::db::waits_for_storage(
        &setup.ctx.writes,
        cloud_send::sync(&setup.ctx, NOW),
        unblock(&setup.ctx.db),
    )
    .await
    .unwrap();
    // Each upload has the server log in to the mailbox.
    assert_eq!(setup.server().mailbox_uploads, uploads + 1);
    assert_eq!(setup.server().mailboxes[QQ].upload.secret, "new-secret");
    let stale: bool = sqlx::query_scalar("SELECT cloud_stale FROM mailbox WHERE id = 1")
        .fetch_one(&setup.ctx.db)
        .await
        .unwrap();
    assert!(!stale);
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn a_synchronization_the_database_stops_shows_why_and_runs_again(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let id = setup.scheduled("王伟", NOW + DAY).await;
    setup.hand_off().await;
    let cloud_id = setup.cloud_id(id).await;
    setup
        .server()
        .finish(&cloud_id, Outcome::Sent { at: NOW + DAY });
    let Setup {
        _dir,
        ctx,
        server: _server,
    } = setup;
    let ctx = std::sync::Arc::new(ctx);
    // Not even the login can be read.
    sqlx::query("ALTER TABLE account RENAME TO account_away")
        .execute(&ctx.db)
        .await
        .unwrap();
    let running = tokio::spawn(cloud_send::run(ctx.clone()));
    // Its first synchronization starts at once, on a timer paused time would hold back.
    tokio::time::timeout(std::time::Duration::from_secs(30), async {
        while ctx.writes.failure().is_none() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the synchronization did not wait for the database");
    let state = test_fixtures::db::waits_for_storage(
        &ctx.writes,
        async {
            loop {
                let state: String = sqlx::query_scalar("SELECT state FROM email WHERE id = ?")
                    .bind(id)
                    .fetch_one(&ctx.db)
                    .await
                    .unwrap();
                // Once the synchronization that wrote it down is over.
                if state == "sent" && ctx.writes.failure().is_none() {
                    return state;
                }
                tokio::task::yield_now().await;
            }
        },
        async {
            sqlx::query("ALTER TABLE account_away RENAME TO account")
                .execute(&ctx.db)
                .await
                .unwrap();
        },
    )
    .await;
    running.abort();
    assert_eq!(state, "sent");
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn a_failing_synchronization_shows_since_when_until_one_succeeds(db: SqlitePool) {
    let setup = Setup::new(db).await;
    let id = setup.scheduled("王伟", NOW + DAY).await;
    setup.hand_off().await;
    let cloud_id = setup.cloud_id(id).await;
    {
        let mut server = setup.server();
        server.finish(&cloud_id, Outcome::Sent { at: NOW + DAY });
        server.fail_ack = true;
    }
    let failure = async || {
        api::call(&setup.ctx, "cloudSendFailure", json!({}))
            .await
            .unwrap()
    };
    for now in [NOW, NOW + DAY] {
        assert!(cloud_send::sync(&setup.ctx, now).await.is_err());
    }
    assert_eq!(
        failure().await,
        json!({ "since": NOW, "message": "服务器暂时无法处理，请稍后重试" })
    );
    setup.server().fail_ack = false;
    setup.sync().await;
    assert_eq!(failure().await, json!(null));
}
