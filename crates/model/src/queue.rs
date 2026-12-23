//! The loop that works through a persisted queue of model work: it claims what is next, works on a
//! few claims at once, writes down what came of each, waits out rate limits and pauses what cannot
//! go on. Each queue says what its work is (docs/development.md#异步和后台任务).

use std::{
    collections::{HashMap, HashSet},
    fmt::Display,
    future::Future,
    hash::Hash,
    sync::Arc,
    time::Duration,
};

use failure::Failure;
use sqlx::{SqliteConnection, SqlitePool};
use tokio::{sync::Notify, task::JoinSet, time::Instant};
use tracing::{Instrument, Span};

use crate::background::{
    CONCURRENCY, Cooldown, Effect, Limited, Priority, RateLimit, Rounds, Turn, Turns, classify,
    same_config,
};
use crate::usage::{self, About, Purpose};
use crate::{CUT_OFF, Chosen, Feature, Finish, ModelError};

/// What the work of every queue is done with.
#[derive(Clone)]
pub struct Tools {
    pub db: SqlitePool,
    pub writes: db::Writes,
    pub net: net::Net,
    pub turns: Turns,
}

/// A queue's loop as the rest of the app reaches it. `K` is what the user pauses and goes on with
/// by itself: one task or crawl by its id, or the whole queue.
#[derive(Clone, Default)]
pub struct Handle<K = ()> {
    wake: Arc<Notify>,
    rounds: Arc<Rounds<K>>,
}

impl<K: Eq + Hash> Handle<K> {
    /// There may be something to claim, or something came to its end.
    pub fn wake(&self) {
        self.wake.notify_one();
    }

    /// The user started or went on with `key`, which rate limits met before no longer hold back.
    pub fn restart(&self, key: K) {
        self.rounds.next(key);
        self.wake();
    }
}

pub trait Queue: Send + Sync + 'static {
    type Key: Copy + Eq + Hash + Send + Sync + 'static;
    /// One piece of the work, taken by one worker. Taken back meanwhile, as by canceling, it no
    /// longer counts, and what comes of it is dropped.
    type Claim: Clone + Send + Sync + 'static;
    type Done: Send + Sync + 'static;

    /// Its name in the log.
    const NAME: &'static str;
    /// What the user is told when the database fails a worker, and when a worker breaks off.
    const UNREADABLE: &'static str;
    const INTERRUPTED: &'static str;

    fn key(claim: &Self::Claim) -> Self::Key;

    /// Where the log lines about a claim belong.
    fn span(_: &Self::Claim) -> Span {
        Span::none()
    }

    /// Puts back what was claimed when the app last quit.
    fn recover(&self, db: &SqlitePool) -> impl Future<Output = Result<(), sqlx::Error>> + Send;

    /// What there still is work of.
    fn left(
        &self,
        db: &SqlitePool,
    ) -> impl Future<Output = Result<HashSet<Self::Key>, sqlx::Error>> + Send;

    fn next(
        &self,
        db: &SqlitePool,
    ) -> impl Future<Output = Result<Option<Self::Claim>, sqlx::Error>> + Send;

    fn work(
        &self,
        call: Call<'_, Self::Key>,
        claim: &Self::Claim,
    ) -> impl Future<Output = Result<Self::Done, Stop>> + Send;

    /// Writes down what came of the claim; false when it was taken back meanwhile.
    fn save(
        &self,
        db: &SqlitePool,
        claim: &Self::Claim,
        outcome: Outcome<'_, Self::Done>,
    ) -> impl Future<Output = Result<bool, sqlx::Error>> + Send;

    /// Nothing is left of `key`; the tally is of what was worked through since something first was.
    fn finished(
        &self,
        _db: &SqlitePool,
        _key: Self::Key,
        _tally: Tally,
    ) -> impl Future<Output = Result<(), sqlx::Error>> + Send {
        async { Ok(()) }
    }
}

/// How many claims were done, and how many could not be.
#[derive(Debug, Default, Clone, Copy)]
pub struct Tally {
    pub done: i64,
    pub failed: i64,
}

/// What the queue writes down for a claim.
pub enum Outcome<'a, T> {
    Done(&'a T),
    Failed(&'a Failure),
    /// The claim goes back, and all of its key pauses if what is blamed still is so.
    Pause(&'a Failure, &'a Blamed),
    /// The claim goes back.
    Requeue,
}

impl<T> Clone for Outcome<'_, T> {
    fn clone(&self) -> Self {
        *self
    }
}
impl<T> Copy for Outcome<'_, T> {}

impl<'a, T> Outcome<'a, T> {
    pub fn of(result: &'a Result<T, Stop>) -> Self {
        match result {
            Ok(done) => Self::Done(done),
            Err(Stop::Failed(reason)) => Self::Failed(reason),
            Err(Stop::Pause(reason, blamed)) => Self::Pause(reason, blamed),
            Err(Stop::RateLimit(..) | Stop::Requeue | Stop::Database(_)) => Self::Requeue,
        }
    }
}

/// Why a worker did not do its claim.
#[derive(Debug)]
pub enum Stop {
    /// This one cannot be done.
    Failed(Failure),
    /// Nothing of its key can, until the user does something about it.
    Pause(Failure, Blamed),
    /// With what was called and the round the request went out in.
    RateLimit(RateLimit, Called, u64),
    /// It was taken back, or a rate limit began before it called a model.
    Requeue,
    Database(sqlx::Error),
}

impl From<sqlx::Error> for Stop {
    fn from(error: sqlx::Error) -> Self {
        Self::Database(error)
    }
}

/// A configuration, and the feature it was called for.
#[derive(Debug, Clone)]
pub struct Called {
    /// Boxed so that every `Stop` stays small.
    pub chosen: Box<Chosen>,
    pub feature: Feature,
}

/// What the work cannot go on for.
#[derive(Debug)]
pub enum Blamed {
    /// The feature has no model to call.
    NoModel(Feature),
    Model(Called),
    /// Nothing the user could have changed since.
    App,
}

impl Blamed {
    /// Whether it still is so, asked in the write that pauses: what a configuration changed
    /// meanwhile did pauses nothing. `fixed` is the one the work started with, if it keeps to one.
    pub async fn stands(
        &self,
        conn: &mut SqliteConnection,
        fixed: Option<i64>,
    ) -> Result<bool, sqlx::Error> {
        Ok(match self {
            Self::NoModel(feature) => crate::selected(conn, fixed, *feature).await?.is_none(),
            Self::Model(called) => crate::selected(conn, fixed, called.feature)
                .await?
                .is_some_and(|current| same_config(&current, &called.chosen)),
            Self::App => true,
        })
    }
}

/// How the work on a claim calls models.
#[derive(Clone, Copy)]
pub struct Call<'a, K> {
    pub tools: &'a Tools,
    pub cooldown: &'a Cooldown<K>,
    pub key: K,
}

/// What to ask a model for a claim.
pub struct Question<'a> {
    pub system: &'a str,
    pub message: &'a str,
    pub purpose: Purpose,
    pub about: About,
    /// What the user is told when no answer is as asked.
    pub invalid: &'a str,
}

impl<K: Copy + Eq + Hash> Call<'_, K> {
    /// A turn at the configuration `read` gives for the feature, once the claim's comes; `missing`
    /// and `unagreed` say what the user has to do before there can be one. Waiting for it can take
    /// a while, so whether the claim is still `valid` is asked after.
    pub async fn turn<F: Future<Output = Result<Option<Chosen>, sqlx::Error>>>(
        &self,
        feature: Feature,
        read: impl Fn() -> F,
        valid: impl Future<Output = Result<bool, sqlx::Error>>,
        (missing, unagreed): (&str, &str),
    ) -> Result<(Turn, Called), Stop> {
        let Some((turn, chosen)) = self
            .tools
            .turns
            .take_current(Priority::Background, read)
            .await?
        else {
            return Err(Stop::Pause(Failure::new(missing), Blamed::NoModel(feature)));
        };
        if self.cooldown.until().is_some() || !valid.await? {
            return Err(Stop::Requeue);
        }
        let called = Called {
            chosen: Box::new(chosen),
            feature,
        };
        if !called.chosen.agreed {
            return Err(Stop::Pause(Failure::new(unagreed), Blamed::Model(called)));
        }
        Ok((turn, called))
    }

    /// The round a request going out now belongs to.
    pub fn round(&self) -> u64 {
        self.cooldown.round(&self.key)
    }

    /// What a request of `round` failing means for the claim.
    pub fn failed(&self, error: &ModelError, called: &Called, round: u64) -> Stop {
        match classify(error, &called.chosen.access) {
            Effect::Pause(reason) => Stop::Pause(reason, Blamed::Model(called.clone())),
            Effect::Failed(reason) => Stop::Failed(reason),
            Effect::RateLimit(limit) => {
                self.hold_back(round, limit.wait);
                Stop::RateLimit(limit, called.clone(), round)
            }
        }
    }

    /// Holds the queue back for a limit met in `round`, at once, not when the claim is done: its
    /// other requests may take a while yet. One met in a round the user has since gone on from
    /// holds nothing back: the new round's own requests find out whether it still does.
    pub fn hold_back(&self, round: u64, wait: Duration) {
        if round == self.round() {
            self.cooldown.defer(self.key, round, wait);
        }
    }

    /// The JSON answer to a question, as `parse` takes it. A first answer that is not as asked is
    /// asked for once more with what was wrong, while the claim is still `valid` and no rate limit
    /// holds the queue back.
    pub async fn ask<T, E: Display, F: Future<Output = Result<bool, sqlx::Error>>>(
        &self,
        turn: &Turn,
        called: &Called,
        question: Question<'_>,
        valid: impl Fn() -> F,
        parse: impl Fn(&str) -> Result<T, E>,
    ) -> Result<T, Stop> {
        let Tools {
            db, writes, net, ..
        } = self.tools;
        let about = question.about;
        let mut system = question.system.to_owned();
        let mut asked_again = false;
        loop {
            let round = self.round();
            let answer = crate::ask(net, turn, &system, question.message, true).await;
            let call = usage::Outcome::of(&answer);
            writes
                .retry("record model usage", || {
                    usage::record(db, &called.chosen, question.purpose, about, call.clone())
                })
                .await;
            let answer = match answer {
                Ok(answer) if answer.text.trim().is_empty() => Err(ModelError::NoAnswer {
                    finish_reason: answer.finish_reason,
                }),
                answer => answer,
            };
            let answer = match answer {
                Ok(answer) => answer,
                Err(error) => {
                    tracing::warn!(
                        purpose = ?question.purpose,
                        ?about,
                        model = called.chosen.model,
                        diagnostic = error.diagnostic(),
                        "background model call failed: {error}"
                    );
                    return Err(self.failed(&error, called, round));
                }
            };
            tracing::info!(
                purpose = ?question.purpose,
                ?about,
                model = called.chosen.model,
                usage = ?answer.usage,
                finish_reason = ?answer.finish_reason,
                "background model call answered"
            );
            if answer.finish_reason == Some(Finish::Length) {
                return Err(Stop::Failed(Failure::new(CUT_OFF)));
            }
            match parse(&answer.text) {
                Ok(parsed) => return Ok(parsed),
                Err(_) if asked_again => {
                    return Err(Stop::Failed(Failure::new(question.invalid)));
                }
                Err(error) => {
                    if self.cooldown.until().is_some() || !valid().await? {
                        return Err(Stop::Requeue);
                    }
                    system = format!(
                        "{}\n上一次回答的校验错误：{error}。请重新输出一个完整的 JSON 对象。",
                        question.system
                    );
                    asked_again = true;
                }
            }
        }
    }
}

/// What the loop keeps of a key while something of it is left.
#[derive(Default)]
struct Kept {
    tally: Tally,
    /// The rate limits met since something last got through.
    limited: Limited,
}

/// Works through the queue as long as the app runs, calling `changed` when what the UI shows of it
/// may differ. The queue, not the view, owns the work: leaving a page does not interrupt it.
pub async fn run<Q: Queue>(
    queue: Q,
    tools: Tools,
    handle: Handle<Q::Key>,
    changed: impl Fn() + Send,
) {
    let queue = Arc::new(queue);
    let (db, writes) = (&tools.db, &tools.writes);
    let step = |what: &str| format!("{what} ({})", Q::NAME);
    writes
        .retry(&step("recover the queue"), || queue.recover(db))
        .await;
    let cooldown = Cooldown::new(handle.rounds.clone());
    let mut workers = JoinSet::new();
    let mut claims: HashMap<_, Q::Claim> = HashMap::new();
    let mut kept: HashMap<Q::Key, Kept> = HashMap::new();
    loop {
        let left = writes
            .retry(&step("read what is left"), || queue.left(db))
            .await;
        for &key in &left {
            kept.entry(key).or_default();
        }
        let working: HashSet<_> = claims.values().map(Q::key).collect();
        let over: Vec<_> = kept
            .extract_if(|key, _| !left.contains(key) && !working.contains(key))
            .collect();
        for (key, Kept { tally, .. }) in over {
            writes
                .retry(&step("finish"), || queue.finished(db, key, tally))
                .await;
        }
        let held = cooldown.until();
        if held.is_none()
            && workers.len() < CONCURRENCY
            && let Some(claim) = writes.retry(&step("claim"), || queue.next(db)).await
        {
            let (queue, tools, cooldown) = (queue.clone(), tools.clone(), cooldown.clone());
            let claimed = claim.clone();
            let worker = workers.spawn(async move {
                let call = Call {
                    tools: &tools,
                    cooldown: &cooldown,
                    key: Q::key(&claimed),
                };
                queue.work(call, &claimed).await
            });
            claims.insert(worker.id(), claim);
            changed();
            continue;
        }
        tokio::select! {
            Some(joined) = workers.join_next_with_id(), if !workers.is_empty() => {
                let (id, result) = match joined {
                    Ok((id, result)) => (id, Ok(result)),
                    Err(error) => (error.id(), Err(error)),
                };
                let Some(claim) = claims.remove(&id) else {
                    continue;
                };
                let (key, span) = (Q::key(&claim), Q::span(&claim));
                let kept = kept.entry(key).or_default();
                let result = result.unwrap_or_else(|error| {
                    span.in_scope(|| tracing::error!(queue = Q::NAME, "worker: {error}"));
                    Err(Stop::Pause(Failure::new(Q::INTERRUPTED), Blamed::App))
                });
                let result = result.map_err(|stop| match stop {
                    Stop::RateLimit(limit, called, round)
                        if round == cooldown.round(&key)
                            && kept.limited.lasting(
                                round,
                                Instant::now(),
                                limit.wait,
                                &called.chosen,
                            ) =>
                    {
                        // Paused, it holds the rest of the queue back no longer.
                        cooldown.lift(&key);
                        Stop::Pause(limit.lasting, Blamed::Model(called))
                    }
                    Stop::Database(error) => {
                        span.in_scope(|| tracing::error!(queue = Q::NAME, "database: {error}"));
                        Stop::Pause(Failure::new(Q::UNREADABLE), Blamed::App)
                    }
                    stop => stop,
                });
                let applied = writes
                    .retry(&step("save"), || queue.save(db, &claim, Outcome::of(&result)))
                    .instrument(span)
                    .await;
                if applied && matches!(result, Ok(_) | Err(Stop::Failed(_))) {
                    kept.limited = Limited::default();
                    match result {
                        Ok(_) => kept.tally.done += 1,
                        Err(_) => kept.tally.failed += 1,
                    }
                }
                changed();
            }
            () = handle.wake.notified() => {}
            () = async {
                if let Some(at) = held {
                    tokio::time::sleep_until(at).await;
                }
            }, if held.is_some() => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Source;
    use std::{collections::VecDeque, sync::Mutex};
    use tokio::sync::mpsc;

    /// What comes of a call.
    #[derive(Clone, Copy)]
    enum Reply {
        Answer,
        /// Limited, with how many seconds to wait.
        Limit(u64),
        Panic,
    }

    /// Claims in memory, each called for once with the reply it is to get.
    #[derive(Clone)]
    struct Scripted {
        queued: Arc<Mutex<VecDeque<(i64, Reply)>>>,
        paused: Arc<Mutex<HashSet<i64>>>,
        /// The calls made, by their key, and when.
        calls: mpsc::UnboundedSender<(i64, Instant)>,
        ends: mpsc::UnboundedSender<(i64, String)>,
    }

    impl Queue for Scripted {
        type Key = i64;
        type Claim = (i64, Reply);
        type Done = ();

        const NAME: &'static str = "scripted";
        const UNREADABLE: &'static str = "unreadable";
        const INTERRUPTED: &'static str = "interrupted";

        fn key(claim: &(i64, Reply)) -> i64 {
            claim.0
        }

        async fn recover(&self, _: &SqlitePool) -> Result<(), sqlx::Error> {
            Ok(())
        }

        async fn left(&self, _: &SqlitePool) -> Result<HashSet<i64>, sqlx::Error> {
            Ok(self.queued.lock().unwrap().iter().map(Self::key).collect())
        }

        async fn next(&self, _: &SqlitePool) -> Result<Option<(i64, Reply)>, sqlx::Error> {
            let (mut queued, paused) = (self.queued.lock().unwrap(), self.paused.lock().unwrap());
            let next = queued.iter().position(|(key, _)| !paused.contains(key));
            Ok(next.and_then(|at| queued.remove(at)))
        }

        async fn work(
            &self,
            call: Call<'_, i64>,
            &(key, reply): &(i64, Reply),
        ) -> Result<(), Stop> {
            let chosen = Chosen {
                id: 1,
                provider: "custom".into(),
                model: "m".into(),
                agreed: true,
                access: Source::check("custom", None, "https://relay.example.com/v1")
                    .unwrap()
                    .access(Some("k".into())),
            };
            let read = || async { Ok(Some(chosen.clone())) };
            let valid = async { Ok(true) };
            let (_turn, called) = call.turn(Feature::Match, read, valid, ("", "")).await?;
            self.calls.send((key, Instant::now())).unwrap();
            match reply {
                Reply::Answer => Ok(()),
                Reply::Limit(wait) => {
                    let limited = ModelError::Refused {
                        status: 429,
                        reply: "slow down".into(),
                        retry_after: Some(Duration::from_secs(wait)),
                        code: None,
                    };
                    Err(call.failed(&limited, &called, call.round()))
                }
                Reply::Panic => panic!("broken off"),
            }
        }

        async fn save(
            &self,
            _: &SqlitePool,
            &(key, _): &(i64, Reply),
            outcome: Outcome<'_, ()>,
        ) -> Result<bool, sqlx::Error> {
            let end = match outcome {
                Outcome::Done(()) => "done",
                Outcome::Failed(_) => "failed",
                Outcome::Pause(reason, _) => {
                    self.paused.lock().unwrap().insert(key);
                    &reason.message
                }
                Outcome::Requeue => {
                    self.queued.lock().unwrap().push_back((key, Reply::Answer));
                    "requeued"
                }
            };
            self.ends.send((key, end.to_owned())).unwrap();
            Ok(true)
        }
    }

    struct Runner {
        queue: Scripted,
        handle: Handle<i64>,
        started: Instant,
        calls: mpsc::UnboundedReceiver<(i64, Instant)>,
        ends: mpsc::UnboundedReceiver<(i64, String)>,
        task: tokio::task::JoinHandle<()>,
    }
    impl Drop for Runner {
        fn drop(&mut self) {
            self.task.abort();
        }
    }
    impl Runner {
        fn start(turns: Turns, queued: &[(i64, Reply)]) -> Self {
            let (call, calls) = mpsc::unbounded_channel();
            let (end, ends) = mpsc::unbounded_channel();
            let queue = Scripted {
                queued: Arc::new(Mutex::new(queued.iter().copied().collect())),
                paused: Arc::default(),
                calls: call,
                ends: end,
            };
            let tools = Tools {
                db: SqlitePool::connect_lazy("sqlite::memory:").unwrap(),
                writes: db::Writes::default(),
                net: net::Net::new(Vec::new()).unwrap(),
                turns,
            };
            let handle = Handle::default();
            Self {
                task: tokio::spawn(run(queue.clone(), tools, handle.clone(), || {})),
                queue,
                handle,
                started: Instant::now(),
                calls,
                ends,
            }
        }
        /// The next call made, by its key, and how many seconds after the start.
        async fn call(&mut self) -> (i64, u64) {
            let (key, at) = self.calls.recv().await.unwrap();
            (key, (at - self.started).as_secs())
        }
        async fn end(&mut self) -> (i64, String) {
            self.ends.recv().await.unwrap()
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_claim_whose_turn_comes_once_a_limit_began_is_called_for_after_it() {
        let turns = Turns::default();
        let access = Source::check("custom", None, "https://relay.example.com/v1")
            .unwrap()
            .access(Some("k".into()));
        // Others leave the queue one call at once.
        let mut others = Vec::new();
        for _ in 1..CONCURRENCY {
            others.push(turns.take(&access, "m", Priority::Background).await);
        }
        let mut runner = Runner::start(turns, &[(1, Reply::Limit(60)), (2, Reply::Answer)]);
        assert_eq!(runner.call().await, (1, 0));
        let mut later = [runner.call().await, runner.call().await];
        later.sort_unstable();
        assert_eq!(later, [(1, 60), (2, 60)]);
    }

    #[tokio::test(start_paused = true)]
    async fn what_a_lasting_limit_paused_holds_nothing_else_back() {
        let mut runner = Runner::start(Turns::default(), &[(1, Reply::Limit(601))]);
        assert_eq!(runner.call().await, (1, 0));
        assert!(runner.end().await.1.contains("限流超过 10 分钟"));
        runner
            .queue
            .queued
            .lock()
            .unwrap()
            .push_back((2, Reply::Answer));
        runner.handle.wake();
        assert_eq!(runner.call().await, (2, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn a_worker_breaking_off_pauses_its_own_key_alone() {
        let mut runner = Runner::start(Turns::default(), &[(1, Reply::Panic), (2, Reply::Answer)]);
        let mut ends = [runner.end().await, runner.end().await];
        ends.sort_unstable();
        assert_eq!(ends, [(1, "interrupted".into()), (2, "done".into())]);
    }
}
