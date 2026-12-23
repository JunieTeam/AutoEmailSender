use std::error::Error;

use api::{Context, call_agent};
use serde_json::json;
use sqlx::SqlitePool;

type Result<T = ()> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn invalid_nested_input_reports_the_field_path(db: SqlitePool) -> Result {
    let ctx = Context::new(db, net::Net::new(vec![])?, std::path::Path::new(""));
    let error = api::call(
        &ctx,
        "submitCandidates",
        json!({"candidates":[
            {"name":"第一位", "sourceUrl":"https://example.edu/first"},
            {"name":"第二位", "sourceUrl":"https://example.edu/second", "emails":null}
        ]}),
    )
    .await
    .unwrap_err();
    assert!(matches!(error.code, api::ErrorCode::BadInput));
    assert!(
        error.message.contains("candidates[1].emails"),
        "{}",
        error.message
    );
    Ok(())
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn catalog_only_lists_agent_operations(db: SqlitePool) -> Result {
    let ctx = Context::new(db, net::Net::new(vec![])?, std::path::Path::new(""));
    let catalog = call_agent(
        &ctx,
        "listOperations",
        json!({}),
        |_| {},
        std::future::pending(),
    )
    .await
    .map_err(|e| e.message)?;
    let operations = catalog.as_array().ok_or("catalog is not an array")?;
    assert!(operations.iter().any(|op| op["name"] == "getProfile"));
    for name in [
        "getAgentAccess",
        "setAgentAccess",
        "listAgentRequests",
        "answerAgentRequest",
    ] {
        assert!(!operations.iter().any(|op| op["name"] == name));
    }
    Ok(())
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn description_provides_input_types_and_keeps_ui_operations_private(
    db: SqlitePool,
) -> Result {
    let ctx = Context::new(db, net::Net::new(vec![])?, std::path::Path::new(""));
    let description = call_agent(
        &ctx,
        "describeOperation",
        json!({"name":"rescheduleEmail"}),
        |_| {},
        std::future::pending(),
    )
    .await
    .map_err(|e| e.message)?;
    let types = description["typescript"].as_str().ok_or("missing types")?;
    assert!(types.contains("type RescheduleEmail ="));
    assert!(types.contains("plannedAt: number"));
    assert!(types.contains("type Input = RescheduleEmail;"));
    assert!(types.contains("type Output = null;"));
    assert!(
        call_agent(
            &ctx,
            "describeOperation",
            json!({"name":"answerAgentRequest"}),
            |_| {},
            std::future::pending(),
        )
        .await
        .is_err()
    );
    Ok(())
}

/// What the UI shows is read again at every change, so a read that made one would have everything
/// read again without end.
#[tokio::test]
async fn reading_changes_nothing() -> Result {
    let dir = tempfile::tempdir()?;
    let writes = db::Writes::default();
    let db = db::open(&dir.path().join("app.db"), &writes).await?;
    let net = net::Net::new(vec![])?;
    let ctx = Context::with_writes(db.clone(), writes.clone(), net, dir.path());
    let mentor = json!({"name": "王伟", "aliases": [], "emails": ["wang@example.edu.cn"],
        "affiliations": [], "homepages": [], "research": ""});
    api::call(&ctx, "addMentor", mentor)
        .await
        .map_err(|e| e.message)?;
    let mut changes = writes.changes(&db).await?;

    let declared = api::typescript();
    let (_, operations) = declared
        .split_once("export interface Operations {\n")
        .ok_or("no operations")?;
    let reads = operations
        .lines()
        .filter_map(|line| line.trim().split_once(": { input:"))
        .map(|(op, _)| op)
        .filter(|op| {
            [
                "get",
                "list",
                "preview",
                "plan",
                "check",
                "library",
                "mentorFilter",
            ]
            .iter()
            .any(|start| op.starts_with(start))
                || [
                    "Work", "Count", "Progress", "Status", "Failure", "Stats", "Usage",
                ]
                .iter()
                .any(|end| op.ends_with(end))
                || [
                    "replyProcessing",
                    "sendingPlan",
                    "crawlOptions",
                    "scheduleCapacity",
                    "cloudSendPreview",
                    "applyDefaultTemplate",
                    "prepareTaskApproval",
                    "restartTask",
                ]
                .contains(op)
        })
        // Asked once a run, it notes that it was.
        .filter(|op| *op != "getStarPrompt");
    // Enough for most of them to have what they take; none goes to a server.
    let input = json!({
        "id": 1, "ids": [1], "mentorId": 1, "taskId": 1, "crawlId": 1, "replyTo": "", "page": 1,
        "filter": "all", "processed": false, "column": "pending", "unread": false, "start": 0,
        "end": 1, "range": "all", "timezone": "Asia/Shanghai", "now": 1, "subject": "",
        "bodyMd": "", "attachments": [], "urls": "https://example.edu/", "redo": false,
        "decisions": {"take": [], "matches": [], "restore": []},
    });
    let mut read = Vec::new();
    for op in reads {
        if api::call(&ctx, op, input.clone()).await.is_ok() {
            read.push(op);
        }
    }
    assert!(read.len() > 50, "only read {read:?}");
    let changed = tokio::time::timeout(std::time::Duration::from_millis(100), changes.next());
    assert!(changed.await.is_err(), "one of {read:?} changes something");
    Ok(())
}
