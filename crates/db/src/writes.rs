use std::{
    future::Future,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use sqlx::{Connection, SqliteConnection, SqlitePool};
use tokio::sync::Notify;
#[cfg(feature = "testing")]
use tokio::sync::mpsc;

/// What becomes of the app's data, one for the whole host: that something changed, for the UI to
/// read again, and why the background loops cannot save, whose failed operations keep their
/// results until saved.
#[derive(Clone, Default)]
pub struct Writes(Arc<Shared>);

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    /// Something was committed, or changed in memory.
    stirred: Notify,
    /// Something kept only in memory changed.
    changed: AtomicBool,
    #[cfg(feature = "testing")]
    steps: Mutex<Option<mpsc::UnboundedSender<String>>>,
}

#[derive(Default)]
struct State {
    failing: usize,
    reason: Option<&'static str>,
}

impl Writes {
    /// Something the UI may show, which the app keeps only in memory, changed. What is in the
    /// database is heard of by itself.
    pub fn mark_changed(&self) {
        self.0.changed.store(true, Ordering::Relaxed);
        self.0.stirred.notify_one();
    }

    /// Called as a connection is about to commit.
    pub(crate) fn committing(&self) {
        self.0.stirred.notify_one();
    }

    /// What changes from now on, for the one loop that tells the UI.
    pub async fn changes(&self, db: &SqlitePool) -> Result<Changes, sqlx::Error> {
        let mut conn = db.acquire().await?.detach();
        let version = version(&mut conn).await?;
        Ok(Changes {
            writes: self.clone(),
            conn,
            version,
        })
    }

    pub fn failure(&self) -> Option<&'static str> {
        self.state().reason
    }

    /// What the background loops do with the database from now on, as each step is done, by what
    /// `retry` was told it is: a test follows them, also through steps that change nothing.
    #[cfg(feature = "testing")]
    pub fn steps(&self) -> mpsc::UnboundedReceiver<String> {
        let (sender, steps) = mpsc::unbounded_channel();
        *self.0.steps.lock().unwrap_or_else(PoisonError::into_inner) = Some(sender);
        steps
    }

    pub async fn retry<T, F: Future<Output = Result<T, sqlx::Error>>>(
        &self,
        what: &str,
        mut write: impl FnMut() -> F,
    ) -> T {
        let mut pending = Pending {
            writes: self,
            failed: false,
        };
        loop {
            match write().await {
                Ok(value) => {
                    #[cfg(feature = "testing")]
                    if let Some(steps) =
                        &*self.0.steps.lock().unwrap_or_else(PoisonError::into_inner)
                    {
                        let _ = steps.send(what.to_owned());
                    }
                    return value;
                }
                Err(error) => {
                    tracing::error!(
                        what,
                        error = %error,
                        "background database operation failed; retrying in 5 seconds"
                    );
                    {
                        let mut state = self.state();
                        if !pending.failed {
                            state.failing += 1;
                            pending.failed = true;
                        }
                        state.reason = Some(reason(&error));
                    }
                    self.mark_changed();
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            }
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The app's data as it changes.
pub struct Changes {
    writes: Writes,
    conn: SqliteConnection,
    /// Of the data when last looked at.
    version: i64,
}

impl Changes {
    /// Returns once something has changed since the last time, and can be read. A commit that
    /// changed no row is no change, so that what a change has read again cannot go on forever by
    /// writing down what is there already.
    pub async fn next(&mut self) {
        loop {
            self.writes.0.stirred.notified().await;
            let in_memory = self.writes.0.changed.swap(false, Ordering::Relaxed);
            let version = match version(&mut self.conn).await {
                Ok(version) => version,
                // The UI reads what there is to say about it.
                Err(error) => {
                    tracing::warn!("look for a change: {error}");
                    return;
                }
            };
            if in_memory || version != self.version {
                self.version = version;
                return;
            }
        }
    }
}

/// Different once another connection changed the data. A commit is told of just before it takes
/// effect, holding the lock for writing until it has, so this waits for the lock.
async fn version(conn: &mut SqliteConnection) -> Result<i64, sqlx::Error> {
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    let version = sqlx::query_scalar("PRAGMA data_version")
        .fetch_one(&mut *tx)
        .await?;
    tx.rollback().await?;
    Ok(version)
}

// Cancellation must release the failure too, even if the next attempt never runs.
struct Pending<'a> {
    writes: &'a Writes,
    failed: bool,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if self.failed {
            let mut state = self.writes.state();
            state.failing -= 1;
            if state.failing == 0 {
                state.reason = None;
            }
            drop(state);
            self.writes.mark_changed();
        }
    }
}

fn reason(error: &sqlx::Error) -> &'static str {
    use libsqlite3_sys::{
        SQLITE_CANTOPEN, SQLITE_FULL, SQLITE_IOERR, SQLITE_PERM, SQLITE_READONLY,
    };
    let code = error
        .as_database_error()
        .and_then(|error| error.code())
        .and_then(|code| code.parse::<i32>().ok());
    // SQLite's extended codes keep the primary result code in the low byte.
    match code.map(|code| code & 0xff) {
        Some(SQLITE_FULL) => "磁盘空间不足，腾出空间后会自动继续",
        Some(SQLITE_IOERR | SQLITE_CANTOPEN | SQLITE_READONLY | SQLITE_PERM) => {
            "数据文件读写出错，请确认数据所在的磁盘还连着"
        }
        _ => "数据暂时无法保存，请重试；仍然出错的，可在电脑上的 设置 › 关于和日志 里反馈问题",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::{Connection, SqliteConnection};
    use std::{collections::VecDeque, future::ready};
    use tokio::sync::mpsc;

    async fn connection() -> SqliteConnection {
        // Direct connections bypass the migrator's serialized SQLite initialization.
        crate::initialize_sqlite();
        SqliteConnection::connect(":memory:").await.unwrap()
    }

    async fn full() -> sqlx::Error {
        let mut conn = connection().await;
        sqlx::query("PRAGMA max_page_count = 1")
            .execute(&mut conn)
            .await
            .unwrap();
        sqlx::query("CREATE TABLE data (value TEXT)")
            .execute(&mut conn)
            .await
            .expect_err("the schema needs a second page")
    }

    async fn cant_open() -> sqlx::Error {
        // An executable is a file, so it cannot contain a database on either platform.
        let path = std::env::current_exe().unwrap().join("app.db");
        SqliteConnection::connect_with(
            &sqlx::sqlite::SqliteConnectOptions::new()
                .filename(path)
                .read_only(true),
        )
        .await
        .expect_err("the database parent is not a directory")
    }

    #[tokio::test]
    async fn sqlite_errors_give_actions_for_full_and_unavailable_storage() {
        assert_eq!(reason(&full().await), "磁盘空间不足，腾出空间后会自动继续");
        assert_eq!(
            reason(&cant_open().await),
            "数据文件读写出错，请确认数据所在的磁盘还连着"
        );
        let mut conn = connection().await;
        sqlx::query("CREATE TABLE data (value INTEGER UNIQUE)")
            .execute(&mut conn)
            .await
            .unwrap();
        sqlx::query("INSERT INTO data VALUES (1)")
            .execute(&mut conn)
            .await
            .unwrap();
        let error = sqlx::query("INSERT INTO data VALUES (1)")
            .execute(&mut conn)
            .await
            .expect_err("a duplicate violates the unique constraint");
        assert_eq!(
            reason(&error),
            "数据暂时无法保存，请重试；仍然出错的，可在电脑上的 设置 › 关于和日志 里反馈问题"
        );
        sqlx::query("PRAGMA query_only = ON")
            .execute(&mut conn)
            .await
            .unwrap();
        let error = sqlx::query("INSERT INTO data VALUES (2)")
            .execute(&mut conn)
            .await
            .expect_err("query-only connections cannot write");
        assert_eq!(
            reason(&error),
            "数据文件读写出错，请确认数据所在的磁盘还连着"
        );
    }

    #[tokio::test]
    async fn retries_every_five_seconds_and_clears_failure_after_success() {
        let mut results = VecDeque::from([Err(full().await), Err(full().await), Ok(42)]);
        tokio::time::pause();
        let writes = Writes::default();
        assert_eq!(writes.failure(), None);
        let worker_writes = writes.clone();
        let (tx, mut attempts) = mpsc::unbounded_channel();
        let worker = tokio::spawn(async move {
            worker_writes
                .retry("save result", || {
                    tx.send(()).unwrap();
                    ready(results.pop_front().unwrap())
                })
                .await
        });
        attempts.recv().await.unwrap();
        assert_eq!(writes.failure(), Some("磁盘空间不足，腾出空间后会自动继续"));
        tokio::time::advance(Duration::from_secs(4)).await;
        assert!(attempts.try_recv().is_err());
        tokio::time::advance(Duration::from_secs(1)).await;
        attempts.recv().await.unwrap();
        assert!(writes.failure().is_some());
        tokio::time::advance(Duration::from_secs(5)).await;
        assert_eq!(worker.await.unwrap(), 42);
        assert_eq!(writes.failure(), None);
    }

    #[tokio::test]
    async fn one_recovered_loop_does_not_clear_another_loops_failure() {
        let first = VecDeque::from([Err(full().await), Ok(1)]);
        let second = VecDeque::from([Err(cant_open().await), Err(cant_open().await), Ok(2)]);
        tokio::time::pause();
        let writes = Writes::default();
        let independent = Writes::default();
        let (tx, mut attempts) = mpsc::unbounded_channel();
        let mut workers = Vec::new();
        for mut results in [first, second] {
            let writes = writes.clone();
            let tx = tx.clone();
            workers.push(tokio::spawn(async move {
                writes
                    .retry("save result", || {
                        tx.send(()).unwrap();
                        ready(results.pop_front().unwrap())
                    })
                    .await
            }));
        }
        attempts.recv().await.unwrap();
        attempts.recv().await.unwrap();
        assert!(writes.failure().is_some());
        assert_eq!(independent.failure(), None);
        tokio::time::advance(Duration::from_secs(5)).await;
        assert_eq!(workers.remove(0).await.unwrap(), 1);
        attempts.recv().await.unwrap();
        attempts.recv().await.unwrap();
        assert_eq!(
            writes.failure(),
            Some("数据文件读写出错，请确认数据所在的磁盘还连着")
        );
        tokio::time::advance(Duration::from_secs(5)).await;
        assert_eq!(workers.remove(0).await.unwrap(), 2);
        assert_eq!(writes.failure(), None);
    }
}
