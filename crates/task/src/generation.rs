//! The background draft queue (docs/development.md#异步和后台任务).
use super::*;
use email::fact_check::FactCheck;
use failure::Failure;
use model::{
    Feature,
    background::{Effect, LASTING, Priority, classify},
    queue::{Blamed, Call, Called, Handle, Outcome, Queue, Stop, Tally, Tools},
};
use std::{
    collections::HashSet,
    sync::atomic::{AtomicU64, Ordering},
};

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DraftsFinished {
    pub task_id: i64,
    pub name: String,
    pub generated: i64,
    pub failed: i64,
}

/// A letter written, with what checking it found.
pub struct Written {
    letter: writing::Letter,
    model: String,
    fact_check: Option<FactCheck>,
    /// Checking cannot go on for the task's other letters either.
    pause: Option<(Failure, Blamed)>,
}

/// Writes the letters of the tasks AI writes.
pub async fn run(
    tools: Tools,
    generator: Handle<i64>,
    changed: impl Fn() + Send,
    finished: impl Fn(DraftsFinished) + Send + Sync + 'static,
) {
    model::queue::run(Generating { finished }, tools, generator, changed).await;
}

struct Generating<F> {
    finished: F,
}

impl<F: Fn(DraftsFinished) + Send + Sync + 'static> Queue for Generating<F> {
    /// A task.
    type Key = i64;
    type Claim = emails::Claim;
    type Done = Written;

    const NAME: &'static str = "draft";
    const UNREADABLE: &'static str = "草稿数据暂时无法读取，请继续或重启应用；仍然出错的，\
        可在电脑上的 设置 › 关于和日志 里反馈问题";
    const INTERRUPTED: &'static str = "草稿生成意外中断，请继续或重启应用；仍然出错的，\
        可在电脑上的 设置 › 关于和日志 里反馈问题";

    fn key(claim: &emails::Claim) -> i64 {
        claim.task
    }

    async fn recover(&self, db: &SqlitePool) -> std::result::Result<(), sqlx::Error> {
        emails::recover(db).await
    }

    async fn left(&self, db: &SqlitePool) -> std::result::Result<HashSet<i64>, sqlx::Error> {
        let tasks = sqlx::query_scalar!(
            r#"SELECT DISTINCT task_id AS "task_id!"
            FROM email
            WHERE state = 'generating' AND task_id IS NOT NULL"#
        )
        .fetch_all(db)
        .await?;
        Ok(tasks.into_iter().collect())
    }

    async fn next(
        &self,
        db: &SqlitePool,
    ) -> std::result::Result<Option<emails::Claim>, sqlx::Error> {
        emails::next(db).await
    }

    async fn work(
        &self,
        call: Call<'_, i64>,
        claim: &emails::Claim,
    ) -> std::result::Result<Written, Stop> {
        write(call, *claim).await
    }

    async fn save(
        &self,
        db: &SqlitePool,
        &claim: &emails::Claim,
        outcome: Outcome<'_, Written>,
    ) -> std::result::Result<bool, sqlx::Error> {
        let at = db::now();
        let mut tx = db.begin().await?;
        let (applied, pause) = match outcome {
            Outcome::Done(written) => {
                let applied = emails::complete(
                    &mut tx,
                    claim,
                    &written.letter.subject,
                    &written.letter.body_md,
                    &written.model,
                    written.fact_check.as_ref(),
                    at,
                )
                .await?;
                (applied, written.pause.as_ref().map(|(r, b)| (r, b)))
            }
            Outcome::Failed(reason) => (emails::fail(&mut tx, claim, reason, at).await?, None),
            Outcome::Pause(reason, blamed) => (
                emails::requeue(&mut tx, claim).await?,
                Some((reason, blamed)),
            ),
            Outcome::Requeue => (emails::requeue(&mut tx, claim).await?, None),
        };
        if applied && let Some((reason, blamed)) = pause {
            pause_task(&mut tx, claim.task, reason, blamed, at).await?;
        }
        tx.commit().await?;
        Ok(applied)
    }

    async fn finished(
        &self,
        db: &SqlitePool,
        task: i64,
        _: Tally,
    ) -> std::result::Result<(), sqlx::Error> {
        let task = sqlx::query!(
            r#"SELECT id, name, state, (
                SELECT count(*)
                FROM email
                WHERE task_id = t.id AND model IS NOT NULL
                AND state NOT IN ('generating', 'generation_failed',
                    'canceled')
            ) AS generated, (
                SELECT count(*)
                FROM email
                WHERE task_id = t.id AND state = 'generation_failed'
            ) AS failed
            FROM task t
            WHERE id = ?"#,
            task
        )
        .fetch_optional(db)
        .await?;
        if let Some(t) = task
            && t.state != "stopped"
            && t.generated + t.failed > 0
        {
            (self.finished)(DraftsFinished {
                task_id: t.id,
                name: t.name,
                generated: t.generated,
                failed: t.failed,
            });
        }
        Ok(())
    }
}

/// Pauses the task's drafts if what is blamed still is so: for writing the configuration the task
/// fixed, for AI 核对 its own, which no task fixes.
async fn pause_task(
    conn: &mut SqliteConnection,
    task: i64,
    reason: &Failure,
    blamed: &Blamed,
    at: i64,
) -> std::result::Result<(), sqlx::Error> {
    let fixed = match blamed {
        Blamed::NoModel(Feature::Writing)
        | Blamed::Model(Called {
            feature: Feature::Writing,
            ..
        }) => sqlx::query_scalar!("SELECT model_config_id FROM task WHERE id = ?", task)
            .fetch_optional(&mut *conn)
            .await?
            .flatten(),
        _ => None,
    };
    if blamed.stands(conn, fixed).await? {
        sqlx::query!(
            r#"UPDATE task
            SET state = 'paused', generation_paused_at = ?,
                generation_pause_reason = ?
            WHERE id = ? AND state = 'active' AND generation_paused_at IS NULL"#,
            at,
            Json(reason),
            task
        )
        .execute(conn)
        .await?;
    }
    Ok(())
}

async fn write(call: Call<'_, i64>, claim: emails::Claim) -> std::result::Result<Written, Stop> {
    let Tools {
        db, writes, net, ..
    } = call.tools;
    let fixed = sqlx::query_scalar!("SELECT model_config_id FROM task WHERE id = ?", claim.task)
        .fetch_optional(db)
        .await?
        .ok_or(Stop::Requeue)?;
    let (turn, called) = call
        .turn(
            Feature::Writing,
            || model::selected(db, fixed, Feature::Writing),
            emails::valid(db, claim),
            (
                "尚未添加模型，请在设置中添加后继续",
                "模型配置已改变，请先确认发给服务商的内容",
            ),
        )
        .await?;
    let mut tx = db.begin().await?;
    let t = sqlx::query!(
        r#"SELECT kind AS "kind: Kind", template_subject, template_body_md
        FROM task
        WHERE id = ?"#,
        claim.task
    )
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(Stop::Requeue)?;
    // AI 核对 can have been turned on or moved to another model since the task started; asking
    // first spares drafts whose checks could not go out.
    if profile::ai_fact_check(&mut *tx).await?
        && let Some(checker) = model::chosen(&mut *tx, Feature::Check).await?
        && !checker.agreed
    {
        return Err(Stop::Pause(
            Failure::new("请先确认 AI 核对发给模型服务商的内容"),
            Blamed::Model(Called {
                chosen: Box::new(checker),
                feature: Feature::Check,
            }),
        ));
    }
    let refs = sqlx::query_as!(
        material::Reference,
        r#"SELECT m.file_name, m.extracted_text AS "text!"
        FROM material m
        JOIN task_material t ON t.material_id = m.id
        WHERE t.task_id = ? AND t.role = 'reference'
        ORDER BY m.id"#,
        claim.task
    )
    .fetch_all(&mut *tx)
    .await?;
    let previous = if t.kind == Kind::FollowUp {
        Some(history(&mut tx, claim.mentor).await?)
    } else {
        None
    };
    let attachments = email::attached(&mut tx, claim.id).await?;
    let subject = if t.kind == Kind::FollowUp {
        sqlx::query_scalar!("SELECT subject FROM email WHERE id = ?", claim.id)
            .fetch_one(&mut *tx)
            .await?
    } else {
        None
    };
    tx.commit().await?;
    let about = model::usage::About {
        crawl: None,
        mentor: Some(claim.mentor),
        email: Some(claim.id),
    };
    let answer = async {
        let input = writing::prepare(
            db,
            claim.mentor,
            &attachments,
            writing::Basis {
                chosen: &called.chosen,
                references: &refs,
                kind: previous
                    .as_deref()
                    .map_or(writing::Kind::First, writing::Kind::FollowUp),
            },
        )
        .await?;
        let current = match (t.template_subject, t.template_body_md) {
            (Some(subject), Some(body)) => {
                fill(&subject, &body, &input.mentor, input.me.name.as_deref())
            }
            _ => writing::Letter {
                subject: String::new(),
                body_md: String::new(),
            },
        };
        writing::write(net, &turn, &input, &current, |purpose, made| {
            let chosen = &called.chosen;
            async move {
                writes
                    .retry("record draft usage", || {
                        model::usage::record(db, chosen, purpose, about, made.clone())
                    })
                    .await;
                Ok(())
            }
        })
        .await
    };
    let round = call.round();
    let answer = answer.await;
    // Let go before waiting at the checking model, which can be the same: letters holding all of
    // its turns while waiting there would wait for one another.
    drop(turn);
    let mut letter = match answer {
        Ok(letter) => letter,
        Err(writing::Error::Model(error)) => {
            tracing::warn!(
                email_id = claim.id,
                model = called.chosen.model,
                diagnostic = error.diagnostic(),
                "draft model failed: {error}"
            );
            return Err(call.failed(&error, &called, round));
        }
        Err(writing::Error::NotALetter { .. }) => {
            return Err(Stop::Failed(Failure::new(
                "模型未能写出完整的草稿，请重试或更换模型",
            )));
        }
        Err(writing::Error::Db(error)) => return Err(error.into()),
        Err(writing::Error::NoMentor) => return Err(Stop::Requeue),
        #[expect(
            clippy::unreachable,
            reason = "the model and agreement were checked above"
        )]
        Err(writing::Error::NoModel | writing::Error::NotAgreed) => {
            unreachable!("configuration checked above")
        }
    };
    if let Some(subject) = subject {
        letter.subject = subject;
    }
    let (fact_check, pause) = check(call, claim, &letter, &refs).await?;
    Ok(Written {
        letter,
        model: called.chosen.model,
        fact_check,
        pause,
    })
}

/// What AI 核对 finds in the letter, if it is on now: the settings, configuration or consent may
/// have changed while the letter was written. With what keeps the task's other letters from being
/// checked too, if anything does.
async fn check(
    call: Call<'_, i64>,
    claim: emails::Claim,
    letter: &writing::Letter,
    refs: &[material::Reference],
) -> std::result::Result<(Option<FactCheck>, Option<(Failure, Blamed)>), Stop> {
    let Tools {
        db,
        writes,
        net,
        turns,
    } = call.tools;
    if !profile::ai_fact_check(db).await? {
        return Ok((None, None));
    }
    let Some((turn, chosen)) = turns
        .take_current(Priority::Background, || model::chosen(db, Feature::Check))
        .await?
    else {
        let reason = writing::fact_check::Error::NoModel.failure();
        return Ok((Some(FactCheck::Failed { reason }), None));
    };
    if !emails::valid(db, claim).await? {
        return Err(Stop::Requeue);
    }
    // The round of its latest request: one answered in the wrong form goes out again from inside.
    let round = AtomicU64::new(call.round());
    let checked = writing::fact_check::check(
        db,
        net,
        &turn,
        claim.id,
        letter,
        &chosen,
        refs,
        || async {
            let go_on = profile::ai_fact_check(db).await? && emails::valid(db, claim).await?;
            round.store(call.round(), Ordering::Relaxed);
            Ok(go_on)
        },
        |made| {
            let chosen = &chosen;
            async move {
                writes
                    .retry("record fact check usage", || {
                        model::usage::record(
                            db,
                            chosen,
                            model::usage::Purpose::FactCheck,
                            model::usage::About {
                                crawl: None,
                                mentor: Some(claim.mentor),
                                email: Some(claim.id),
                            },
                            made.clone(),
                        )
                    })
                    .await;
                Ok(())
            }
        },
    )
    .await;
    let error = match checked {
        // Stopped or paused while checking: as before the check.
        Ok(None) if !emails::valid(db, claim).await? => return Err(Stop::Requeue),
        // None: checks were turned off meanwhile, so the letter goes unchecked.
        Ok(findings) => {
            return Ok((
                findings.map(|findings| FactCheck::Completed { findings }),
                None,
            ));
        }
        Err(writing::fact_check::Error::Db(error)) => return Err(error.into()),
        Err(writing::fact_check::Error::Model(error)) => error,
        Err(error) => {
            let reason = error.failure();
            return Ok((Some(FactCheck::Failed { reason }), None));
        }
    };
    tracing::warn!(
        email_id = claim.id,
        model = chosen.model,
        diagnostic = error.diagnostic(),
        "fact check model failed: {error}"
    );
    let (reason, pause) = match classify(&error, &chosen.access) {
        Effect::Pause(reason) => (reason.clone(), Some(reason)),
        Effect::Failed(reason) => (reason, None),
        Effect::RateLimit(limit) => {
            let round = round.load(Ordering::Relaxed);
            // The letter got through, which starts the limits afresh: only one that alone asks to
            // wait longer than they may last pauses the task.
            let pause = (limit.wait > LASTING && round == call.round()).then_some(limit.lasting);
            if pause.is_none() {
                call.hold_back(round, limit.wait);
            }
            (error.failure(), pause)
        }
    };
    let blamed = Blamed::Model(Called {
        chosen: Box::new(chosen),
        feature: Feature::Check,
    });
    Ok((
        Some(FactCheck::Failed { reason }),
        pause.map(|reason| (reason, blamed)),
    ))
}
