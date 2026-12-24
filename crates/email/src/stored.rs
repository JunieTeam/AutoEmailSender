//! A letter being written as it is stored, for an editor to tell whether it changed elsewhere since.

use std::collections::BTreeSet;

use serde::Deserialize;
use sqlx::SqlitePool;
use ts_rs::TS;

/// The letter of a draft, blank where there is none.
#[derive(Debug, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StoredLetter {
    /// None too for a reply or a follow-up, whose subject follows from the letter before.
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

impl StoredLetter {
    /// None for an email no longer being written, such as one approved meanwhile.
    pub async fn read(db: &SqlitePool, letter: Writing) -> Result<Option<Self>, sqlx::Error> {
        let (id, mentor, kind) = match letter {
            Writing::First { mentor } => (None, Some(mentor), Some("first")),
            Writing::Reply { mentor } => (None, Some(mentor), Some("reply")),
            Writing::Email { id } => (Some(id), None, None),
        };
        let mut tx = db.begin().await?;
        let row = sqlx::query!(
            r#"SELECT id AS "id!", CASE WHEN kind = 'first' THEN subject END AS subject, body_md
            FROM email
            WHERE state = 'review'
              AND (id = ?1 OR (mentor_id = ?2 AND kind = ?3 AND task_id IS NULL))"#,
            id,
            mentor,
            kind,
        )
        .fetch_optional(&mut *tx)
        .await?;
        let Some(row) = row else {
            return Ok(id.is_none().then(Self::default));
        };
        Ok(Some(Self {
            subject: row.subject,
            body_md: row.body_md,
            attachments: super::attached(&mut tx, row.id).await?,
        }))
    }

    /// Whether saving either would store the same letter; `files` are the materials there still are.
    pub fn same(&self, other: &Self, files: &BTreeSet<i64>) -> bool {
        let parts = |l: &Self| {
            (
                l.subject.as_deref().unwrap_or_default().trim().to_owned(),
                l.body_md
                    .clone()
                    .filter(|b| !b.trim().is_empty())
                    .unwrap_or_default(),
                l.attachments
                    .iter()
                    .copied()
                    .filter(|id| files.contains(id))
                    .collect::<BTreeSet<_>>(),
            )
        };
        parts(self) == parts(other)
    }
}
