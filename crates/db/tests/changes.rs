//! What the UI hears of the database: every change to the data, once it can be read, and nothing
//! else.
// Marks the whole file as test code, so clippy's test allowances cover it.
#![cfg(test)]

use std::path::Path;
use std::time::Duration;

use db::Writes;
use sqlx::SqlitePool;
use tokio::time::timeout;

async fn open(name: &str, writes: &Writes) -> SqlitePool {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
    if dir.exists() {
        std::fs::remove_dir_all(&dir).unwrap();
    }
    std::fs::create_dir_all(&dir).unwrap();
    db::open(&dir.join("app.db"), writes).await.unwrap()
}

async fn add_tag(db: &SqlitePool, n: i64) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO tag (name, color, position) VALUES (?, 'red', ?)")
        .bind(n.to_string())
        .bind(n)
        .execute(db)
        .await?;
    Ok(())
}

async fn tags(db: &SqlitePool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM tag")
        .fetch_one(db)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_commit_is_heard_of_once_it_can_be_read() {
    let writes = Writes::default();
    let db = open("commits", &writes).await;
    let mut changes = writes.changes(&db).await.unwrap();
    // A commit tells of itself just before it takes effect: read then, one in eight was missing.
    for n in 1..=100 {
        let saving = tokio::spawn({
            let db = db.clone();
            async move { add_tag(&db, n).await }
        });
        changes.next().await;
        assert_eq!(tags(&db).await, n);
        saving.await.unwrap().unwrap();
    }
}

#[tokio::test]
async fn reading_or_changing_nothing_is_not_heard_of() {
    let writes = Writes::default();
    let db = open("reads", &writes).await;
    let mut changes = writes.changes(&db).await.unwrap();
    tags(&db).await;
    sqlx::query("UPDATE tag SET color = 'blue' WHERE color = 'red'")
        .execute(&db)
        .await
        .unwrap();
    db.begin_with("BEGIN IMMEDIATE")
        .await
        .unwrap()
        .commit()
        .await
        .unwrap();
    let mut tx = db.begin().await.unwrap();
    sqlx::query("INSERT INTO tag (name, color, position) VALUES ('撤销', 'red', 1)")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert!(
        timeout(Duration::from_millis(100), changes.next())
            .await
            .is_err()
    );
    // What is only in memory cannot be told by the data.
    writes.mark_changed();
    changes.next().await;
}
