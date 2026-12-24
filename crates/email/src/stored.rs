//! A letter being written as it is stored, for a save to tell whether it changed elsewhere since.

use std::collections::BTreeSet;

use serde::Deserialize;
use sqlx::SqliteConnection;
use ts_rs::TS;

/// The letter of a draft, blank where there is none.
#[derive(Debug, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StoredLetter {
    /// The message a reply answers.
    pub reply_to: Option<String>,
    /// None for a reply or a follow-up, whose subject follows from the letter before.
    pub subject: Option<String>,
    pub body_md: Option<String>,
    /// Materials, by id.
    pub attachments: Vec<i64>,
}

/// A letter being written, as its editor knows it.
#[derive(Debug, Clone, Copy)]
pub enum Writing {
    /// To this mentor, outside a task.
    First {
        mentor: i64,
    },
    Reply {
        mentor: i64,
    },
    /// A follow-up or a task's letter, which is there before anything is written in it.
    Email {
        id: i64,
    },
}

impl Writing {
    /// None for an email no longer being written, such as one approved meanwhile.
    pub async fn stored(
        self,
        conn: &mut SqliteConnection,
    ) -> Result<Option<StoredLetter>, sqlx::Error> {
        let (id, mentor, kind) = match self {
            Writing::First { mentor } => (None, Some(mentor), Some("first")),
            Writing::Reply { mentor } => (None, Some(mentor), Some("reply")),
            Writing::Email { id } => (Some(id), None, None),
        };
        let row = sqlx::query!(
            r#"SELECT id AS "id!", CASE WHEN kind = 'reply' THEN reply_to END AS reply_to,
                CASE WHEN kind = 'first' THEN subject END AS subject, body_md
            FROM email
            WHERE state = 'review'
              AND (id = ?1 OR (mentor_id = ?2 AND kind = ?3 AND task_id IS NULL))"#,
            id,
            mentor,
            kind,
        )
        .fetch_optional(&mut *conn)
        .await?;
        let Some(row) = row else {
            return Ok(id.is_none().then(StoredLetter::default));
        };
        Ok(Some(StoredLetter {
            reply_to: row.reply_to,
            subject: row.subject,
            body_md: row.body_md,
            attachments: super::attached(conn, row.id).await?,
        }))
    }

    /// Whether saving either would store the same letter; `files` are the materials there still are.
    pub fn same(self, a: &StoredLetter, b: &StoredLetter, files: &BTreeSet<i64>) -> bool {
        let stored = |letter: &StoredLetter| {
            let subject = letter.subject.as_deref().unwrap_or_default().trim();
            let body = letter.body_md.as_deref().unwrap_or_default();
            let body = if body.trim().is_empty() { "" } else { body };
            let files: BTreeSet<_> = letter
                .attachments
                .iter()
                .copied()
                .filter(|id| files.contains(id))
                .collect();
            // What is left of these is no draft, whatever else came with it.
            let none = match self {
                Writing::First { .. } => subject.is_empty() && body.is_empty(),
                Writing::Reply { .. } => body.is_empty() && files.is_empty(),
                Writing::Email { .. } => false,
            };
            (!none).then(|| {
                let reply_to = matches!(self, Writing::Reply { .. })
                    .then(|| letter.reply_to.clone())
                    .flatten();
                (reply_to, subject.to_owned(), body.to_owned(), files)
            })
        };
        stored(a) == stored(b)
    }
}
