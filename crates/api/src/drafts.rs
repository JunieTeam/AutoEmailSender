//! Saving what is typed: the computer, a phone and an Agent may have the same text open, so a save
//! over what changed since the text was read is refused rather than written over it
//! (docs/development.md#界面).

use email::StoredLetter;
use serde::Deserialize;
use sqlx::{Sqlite, Transaction};
use ts_rs::TS;

use crate::{CallError, Context, ErrorCode};

/// A save of what was typed.
#[derive(Debug, Deserialize, TS)]
pub struct Saving<T, B> {
    /// What it goes over: the text as it was read, and what the editor has since sent without
    /// hearing back. Left out, as by an Agent, it goes over anything.
    #[serde(default = "none")]
    #[ts(optional)]
    pub before: Option<Vec<B>>,
    #[serde(flatten)]
    pub edit: T,
}

fn none<B>() -> Option<Vec<B>> {
    None
}

impl Context {
    /// A transaction to save `edit` in, which holds off every other change to the letter until it
    /// ends. An email no longer being written is left to the save, which refuses it with why.
    pub(crate) async fn saving_letter(
        &self,
        letter: email::Writing,
        edit: &StoredLetter,
        before: Option<&[StoredLetter]>,
    ) -> Result<Transaction<'static, Sqlite>, CallError> {
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(before) = before
            && let Some(stored) = letter.stored(&mut tx).await?
        {
            let files = sqlx::query_scalar!("SELECT id FROM material")
                .fetch_all(&mut *tx)
                .await?
                .into_iter()
                .collect();
            // Another page may have saved this very text already.
            let mut known = before.iter().chain([edit]);
            if !known.any(|l| letter.same(l, &stored, &files)) {
                return Err(changed());
            }
        }
        Ok(tx)
    }

    /// The same for a mentor's note.
    pub(crate) async fn saving_note(
        &self,
        mentor: i64,
        edit: &str,
        before: Option<&[Option<String>]>,
    ) -> Result<Transaction<'static, Sqlite>, CallError> {
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(before) = before {
            let stored = mentor::note(&mut *tx, mentor).await?.unwrap_or_default();
            let mut known = before
                .iter()
                .map(|note| note.as_deref().unwrap_or_default())
                .chain([edit])
                .map(|note| if note.trim().is_empty() { "" } else { note });
            if !known.any(|note| note == stored) {
                return Err(changed());
            }
        }
        Ok(tx)
    }
}

fn changed() -> CallError {
    CallError::new(ErrorCode::Changed, "刚在别处改过，这里写的尚未保存")
}
