#![cfg(test)]

use api::{CallError, Context, ErrorCode, call};
use serde_json::{Value, json};
use sqlx::SqlitePool;

/// Four letters being written, all reading as `letter("老师：您好。")`, with the fields that say which
/// one a save is of.
async fn context(db: SqlitePool) -> (Context, [(&'static str, i64, Value); 4]) {
    sqlx::raw_sql(
        r#"INSERT INTO mentor (id, name, created_at, updated_at)
        VALUES (1, '王伟', 0, 0), (2, '李明', 0, 0), (3, '吴华', 0, 0);
        INSERT INTO mentor_detail (mentor_id) VALUES (1), (2), (3);
        INSERT INTO material (id, file_name, size, for_matching, for_writing, attach_by_default,
            created_at)
        VALUES (1, '成绩单.pdf', 100, 0, 0, 0, 0), (2, '简历.pdf', 100, 0, 0, 0, 0);
        INSERT INTO task (id, name, kind, writer, schedule, state, created_at)
        VALUES (1, '夏令营', 'first', 'ai', 'now', 'active', 0);
        INSERT INTO email (id, mentor_id, task_id, kind, reply_to, state, subject, body_md,
            created_at, updated_at)
        VALUES (1, 1, NULL, 'first', NULL, 'review', '申请', '老师：您好。', 0, 0),
            (2, 2, NULL, 'follow_up', '<sent@me>', 'review', 'Re: 申请', '老师：您好。', 0, 0),
            (3, 2, NULL, 'reply', '<reply@pku>', 'review', NULL, '老师：您好。', 0, 0),
            (4, 3, 1, 'first', NULL, 'review', '申请', '老师：您好。', 0, 0);
        INSERT INTO email (mentor_id, kind, state, planned_at, sent_at, message_id, from_address,
            to_address, subject, body_md, html, text, created_at, updated_at)
        VALUES (2, 'first', 'sent', 1, 1, '<sent@me>', 'me@pku', 'li@pku', '申请', '', '', '', 0, 0);
        INSERT INTO email_attachment (email_id, material_id, file_name, size)
        VALUES (1, 1, '成绩单.pdf', 100), (2, 1, '成绩单.pdf', 100), (3, 1, '成绩单.pdf', 100),
            (4, 1, '成绩单.pdf', 100);"#,
    )
    .execute(&db)
    .await
    .unwrap();
    let ctx = Context::new(db, net::Net::new(vec![]).unwrap(), std::path::Path::new(""));
    let letters = [
        ("saveFirstDraft", 1, json!({"mentorId": 1})),
        (
            "saveFollowUpDraft",
            2,
            json!({"draftId": 2, "mentorId": 2, "replyTo": "<sent@me>"}),
        ),
        (
            "saveReplyDraft",
            3,
            json!({"mentorId": 2, "replyTo": "<reply@pku>"}),
        ),
        ("saveTaskDraft", 4, json!({"id": 4, "taskId": 1})),
    ];
    (ctx, letters)
}

fn letter(body: &str) -> Value {
    json!({"subject": "申请", "bodyMd": body, "attachments": [1]})
}

/// What the core says a letter reads as; a follow-up and a reply have no subject of their own.
fn stored(op: &str, mut letter: Value) -> Value {
    if matches!(op, "saveFollowUpDraft" | "saveReplyDraft") {
        letter["subject"] = Value::Null;
    }
    letter
}

fn merged(which: &Value, letter: &Value, before: Option<&[Value]>) -> Value {
    let mut input = which.clone();
    let fields = input.as_object_mut().unwrap();
    fields.extend(letter.as_object().unwrap().clone());
    if let Some(before) = before {
        fields.insert("before".into(), before.into());
    }
    input
}

async fn body(ctx: &Context, email: i64) -> Option<String> {
    sqlx::query_scalar("SELECT body_md FROM email WHERE id = ?")
        .bind(email)
        .fetch_one(&ctx.db)
        .await
        .unwrap()
}

fn code(result: Result<Value, CallError>) -> Option<ErrorCode> {
    result.err().map(|e| e.code)
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn a_letter_changed_elsewhere_is_not_written_over(db: SqlitePool) {
    let (ctx, letters) = context(db).await;
    for (op, email, which) in &letters {
        let read = stored(op, letter("老师：您好。"));
        let computer = letter("电脑上写的");
        let phone = letter("手机上写的");
        let save = |letter: &Value, before: Option<&[Value]>| {
            call(&ctx, op, merged(which, letter, before))
        };
        let once = std::slice::from_ref(&read);
        save(&computer, Some(once)).await.unwrap();
        assert_eq!(
            code(save(&phone, Some(once)).await),
            Some(ErrorCode::Changed),
            "{op}"
        );
        assert_eq!(body(&ctx, *email).await.as_deref(), Some("电脑上写的"));
        // The page that wrote it never heard that it was saved.
        let sent = [read, stored(op, computer)];
        save(&phone, Some(&sent)).await.unwrap();
        assert_eq!(body(&ctx, *email).await.as_deref(), Some("手机上写的"));
        // An Agent says nothing of what it goes over.
        save(&letter("Agent 写的"), None).await.unwrap();
        assert_eq!(body(&ctx, *email).await.as_deref(), Some("Agent 写的"));
    }
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn files_changed_elsewhere_count_unless_the_material_was_deleted(db: SqlitePool) {
    let (ctx, letters) = context(db).await;
    for (op, _, which) in &letters {
        let read = stored(op, letter("老师：您好。"));
        let more = json!({"subject": "申请", "bodyMd": "老师：您好。", "attachments": [2, 1]});
        let save = |letter: &Value, before: &Value| {
            call(
                &ctx,
                op,
                merged(which, letter, Some(std::slice::from_ref(before))),
            )
        };
        save(&more, &read).await.unwrap();
        assert_eq!(code(save(&more, &read).await), Some(ErrorCode::Changed));
        // The order they were added in is not kept.
        let mut either = stored(op, more);
        either["attachments"] = json!([1, 2]);
        save(&letter("老师：您好。"), &either).await.unwrap();
    }
    sqlx::query("DELETE FROM material WHERE id = 1")
        .execute(&ctx.db)
        .await
        .unwrap();
    for (op, email, which) in &letters {
        let read = stored(op, letter("老师：您好。"));
        call(&ctx, op, merged(which, &letter("新写的"), Some(&[read])))
            .await
            .unwrap();
        assert_eq!(body(&ctx, *email).await.as_deref(), Some("新写的"));
    }
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn a_letter_approved_elsewhere_says_so(db: SqlitePool) {
    let (ctx, letters) = context(db).await;
    sqlx::query(
        "UPDATE email SET state = 'canceled', cancel_reason = '不发了' WHERE state = 'review'",
    )
    .execute(&ctx.db)
    .await
    .unwrap();
    for (op, email, which) in &letters {
        // Told apart from a letter changed elsewhere, which there is something to choose from.
        let expected = match *op {
            "saveFollowUpDraft" | "saveTaskDraft" => ErrorCode::Invalid,
            _ => ErrorCode::Changed,
        };
        let read = stored(op, letter("老师：您好。"));
        let result = call(&ctx, op, merged(which, &letter("新写的"), Some(&[read]))).await;
        assert_eq!(code(result), Some(expected), "{op}");
        assert_eq!(body(&ctx, *email).await.as_deref(), Some("老师：您好。"));
    }
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn a_note_changed_elsewhere_is_not_written_over(db: SqlitePool) {
    let (ctx, _) = context(db).await;
    let save = |note: &str, before: Value| {
        call(
            &ctx,
            "setMentorNote",
            json!({"id": 1, "note": note, "before": before}),
        )
    };
    save("电脑上写的", json!([null])).await.unwrap();
    assert_eq!(
        code(save("手机上写的", json!([null])).await),
        Some(ErrorCode::Changed)
    );
    save(" ", json!([null, "电脑上写的"])).await.unwrap();
    // Cleared is the same as never written.
    save("手机上写的", json!([" "])).await.unwrap();
    assert_eq!(
        mentor::note(&ctx.db, 1).await.unwrap().as_deref(),
        Some("手机上写的")
    );
}
