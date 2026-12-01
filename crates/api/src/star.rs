//! Inviting those who have sent enough emails to star the project on GitHub
//! (docs/design.md#桌面应用).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::telemetry::Name;
use crate::{CallError, Context, Nothing};

/// Where the next invitation comes after "later" at the first.
const LATER: i64 = 300;

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct StarPrompt {
    /// Emails sent so far.
    pub sent: i64,
}

#[derive(Debug, Clone, Copy, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum StarAnswer {
    /// Went to star it.
    Open,
    /// Had starred it already.
    Starred,
    Later,
}

#[derive(Deserialize, TS)]
pub struct StarAnswerInput {
    pub answer: StarAnswer,
}

pub async fn get_star_prompt(ctx: &Context, _: Nothing) -> Result<Option<StarPrompt>, CallError> {
    let sent = sqlx::query_scalar!(
        r#"SELECT count(*) AS "sent!: i64" FROM email
        WHERE state IN ('maybe_sent', 'sent', 'bounced')
        HAVING count(*) >= (SELECT star_ask_at FROM profile)"#
    )
    .fetch_optional(&ctx.db)
    .await?;
    Ok(sent.map(|sent| StarPrompt { sent }))
}

/// "Later" at the first invitation asks once more at `LATER` emails, unless they were sent already;
/// any other answer asks no more. Only an invitation that is due takes an answer, so a second
/// answer to the same one, such as from a double click, changes nothing.
pub async fn answer_star_prompt(ctx: &Context, input: StarAnswerInput) -> Result<(), CallError> {
    let later = matches!(input.answer, StarAnswer::Later);
    let answered = sqlx::query!(
        r#"WITH sent AS (
            SELECT count(*) AS n FROM email WHERE state IN ('maybe_sent', 'sent', 'bounced'))
        UPDATE profile SET star_ask_at = CASE WHEN ?1 AND (SELECT n FROM sent) < ?2 THEN ?2 END
        WHERE star_ask_at <= (SELECT n FROM sent)"#,
        later,
        LATER
    )
    .execute(&ctx.db)
    .await?;
    if answered.rows_affected() == 0 {
        return Ok(());
    }
    let name = match input.answer {
        StarAnswer::Open => "open",
        StarAnswer::Starred => "starred",
        StarAnswer::Later => "later",
    };
    ctx.telemetry.count(Name::new(&["star", name]), 1);
    Ok(())
}

#[cfg(test)]
mod tests {
    use sqlx::SqlitePool;

    use super::*;

    /// Sends first emails to new mentors `from..=to`.
    async fn sent(db: &SqlitePool, from: i64, to: i64) {
        const IDS: &str =
            "WITH RECURSIVE n(id) AS (VALUES(?1) UNION ALL SELECT id + 1 FROM n WHERE id < ?2)";
        for insert in [
            "INSERT INTO mentor (id, name, created_at, updated_at) SELECT id, '导师', 0, 0 FROM n",
            "INSERT INTO mentor_detail (mentor_id) SELECT id FROM n",
            "INSERT INTO email (mentor_id, kind, state, planned_at, from_address, to_address,
               message_id, sent_at, created_at, updated_at, subject, body_md, html, text)
             SELECT id, 'first', 'sent', 1, 'me@qq.com', 'li@pku.edu.cn', '<' || id || '@aes>', 1,
               0, 0, '申请', '信', '<p>信</p>', '信' FROM n",
        ] {
            sqlx::query(sqlx::AssertSqlSafe(format!("{IDS} {insert}")))
                .bind(from)
                .bind(to)
                .execute(db)
                .await
                .unwrap();
        }
    }

    async fn context(db: SqlitePool) -> (tempfile::TempDir, Context) {
        let dir = tempfile::tempdir().unwrap();
        let ctx = Context::new(db, net::Net::new(vec![]).unwrap(), dir.path());
        test_fixtures::mail::mailbox(&mut ctx.db.acquire().await.unwrap())
            .await
            .unwrap();
        (dir, ctx)
    }

    #[sqlx::test(migrator = "db::MIGRATOR")]
    async fn invites_at_50_emails_and_once_more_at_300_when_put_off(db: SqlitePool) {
        let (_dir, ctx) = context(db).await;
        let prompt = async || get_star_prompt(&ctx, Nothing {}).await.unwrap();
        let answer = async |answer| {
            answer_star_prompt(&ctx, StarAnswerInput { answer })
                .await
                .unwrap()
        };
        sent(&ctx.db, 1, 49).await;
        assert_eq!(prompt().await, None);
        sent(&ctx.db, 50, 50).await;
        assert_eq!(prompt().await, Some(StarPrompt { sent: 50 }));
        // Answered twice at once, it is put off once: the invitation at 300 stays.
        tokio::join!(answer(StarAnswer::Later), answer(StarAnswer::Later));
        assert_eq!(prompt().await, None);
        crate::telemetry::flush(&ctx).await;
        let counted: i64 =
            sqlx::query_scalar("SELECT n FROM telemetry_count WHERE name = 'star.later'")
                .fetch_one(&ctx.db)
                .await
                .unwrap();
        assert_eq!(counted, 1);
        sent(&ctx.db, 51, 300).await;
        assert_eq!(prompt().await, Some(StarPrompt { sent: 300 }));
        answer(StarAnswer::Later).await;
        sent(&ctx.db, 301, 1000).await;
        assert_eq!(prompt().await, None);
    }

    #[sqlx::test(migrator = "db::MIGRATOR")]
    async fn put_off_with_300_sent_already_or_starred_it_invites_no_more(db: SqlitePool) {
        let (_dir, ctx) = context(db).await;
        sent(&ctx.db, 1, 300).await;
        let prompt = async || get_star_prompt(&ctx, Nothing {}).await.unwrap();
        for answer in [StarAnswer::Later, StarAnswer::Open, StarAnswer::Starred] {
            sqlx::query("UPDATE profile SET star_ask_at = 50")
                .execute(&ctx.db)
                .await
                .unwrap();
            assert_eq!(prompt().await, Some(StarPrompt { sent: 300 }));
            answer_star_prompt(&ctx, StarAnswerInput { answer })
                .await
                .unwrap();
            assert_eq!(prompt().await, None);
        }
    }
}
