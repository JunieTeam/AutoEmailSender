//! An in-memory usage statistics endpoint following the official server's rules (the server
//! repository's docs/telemetry.md): it keeps each report it takes once, by its id.
use cloud_api::telemetry::{PATH, Report};
use serde_json::json;

use crate::http::{Reply, error, ok};

#[derive(Default)]
pub struct State {
    /// The reports taken, in order.
    pub received: Vec<Report>,
    /// The status and error code answered instead, such as while the server is down.
    pub answer: Option<(u16, &'static str)>,
}

pub type Server = crate::http::Server<State>;

impl Server {
    pub async fn start() -> std::io::Result<Self> {
        crate::http::Server::serve(State::default(), respond).await
    }
}

fn respond(state: &mut State, method: &str, path: &str, body: Vec<u8>) -> Reply {
    if (method, path) != ("POST", PATH) {
        return error(404, "not_found");
    }
    if let Some((status, code)) = state.answer {
        return error(status, code);
    }
    match serde_json::from_slice::<Report>(&body) {
        Ok(report) if report.valid() => {
            if state.received.iter().all(|r| r.id != report.id) {
                state.received.push(report);
            }
            ok(json!({}))
        }
        _ => error(400, "invalid_input"),
    }
}
