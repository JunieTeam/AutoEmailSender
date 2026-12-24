//! Saving what is typed: the computer, a phone and an Agent may have the same text open, so a save
//! over what changed since the text was read is refused rather than written over it
//! (docs/development.md#界面).

use email::StoredLetter;
use serde::Deserialize;
use tokio::sync::{Mutex, MutexGuard};
use ts_rs::TS;

use crate::{CallError, Context, ErrorCode};

/// Held from the comparison to the save, so that no other save comes in between.
#[derive(Default)]
pub struct Saves(Mutex<()>);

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
    /// An email no longer being written is left to the save, which refuses it with why.
    pub(crate) async fn save_letter_over(
        &self,
        letter: email::Writing,
        before: Option<&[StoredLetter]>,
    ) -> Result<MutexGuard<'_, ()>, CallError> {
        let saving = self.saves.0.lock().await;
        if let Some(before) = before
            && let Some(stored) = StoredLetter::read(&self.db, letter).await?
        {
            let files = sqlx::query_scalar!("SELECT id FROM material")
                .fetch_all(&self.db)
                .await?
                .into_iter()
                .collect();
            if !before.iter().any(|b| b.same(&stored, &files)) {
                return Err(changed());
            }
        }
        Ok(saving)
    }

    pub(crate) async fn save_note_over(
        &self,
        mentor: i64,
        before: Option<&[Option<String>]>,
    ) -> Result<MutexGuard<'_, ()>, CallError> {
        let saving = self.saves.0.lock().await;
        if let Some(before) = before {
            let stored = mentor::note(&self.db, mentor).await?.unwrap_or_default();
            let text = |note: &Option<String>| {
                let note = note.as_deref().unwrap_or_default();
                if note.trim().is_empty() { "" } else { note }.to_owned()
            };
            if !before.iter().any(|b| text(b) == stored) {
                return Err(changed());
            }
        }
        Ok(saving)
    }
}

fn changed() -> CallError {
    CallError::new(ErrorCode::Changed, "刚在别处改过，这里写的尚未保存")
}
