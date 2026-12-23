use std::time::Duration;
use tokio::{sync::mpsc, time::timeout};

const LIMIT: Duration = Duration::from_secs(30);

/// What a background loop does with the database, step by step, for a test to wait on: also for a
/// result that is dropped, which changes nothing.
pub struct Steps(mpsc::UnboundedReceiver<String>);

impl Steps {
    pub fn of(writes: &::db::Writes) -> Self {
        Self(writes.steps())
    }

    /// Waits until the loop has done `what`, by the name it gives its step.
    pub async fn wait(&mut self, what: &str) {
        let done = timeout(LIMIT, async { while self.next().await != what {} }).await;
        assert!(done.is_ok(), "the loop did not {what}");
    }

    /// Waits until the `queue` has written down what came of a claim, or dropped it, and seen what
    /// is left: a clock moved on while it reads would time the reading out.
    pub async fn saved(&mut self, queue: &str) {
        self.wait(&format!("save ({queue})")).await;
        self.wait(&format!("read what is left ({queue})")).await;
    }

    /// Waits until `met`, looking again after each step.
    pub async fn until(&mut self, met: impl AsyncFn() -> bool) {
        let done = timeout(LIMIT, async {
            while !met().await {
                self.next().await;
            }
        });
        assert!(done.await.is_ok(), "not met in time");
    }

    /// Forgets the steps done so far, so that only later ones are waited for.
    pub fn skip(&mut self) {
        while self.0.try_recv().is_ok() {}
    }

    #[expect(clippy::expect_used, reason = "a loop that ended fails the test")]
    async fn next(&mut self) -> String {
        self.0.recv().await.expect("the loop goes on")
    }
}
