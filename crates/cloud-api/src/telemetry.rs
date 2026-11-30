//! Anonymous usage statistics: one report for each day the app ran, with counts, amounts in
//! ranges and the app's own names for things, never anything the user wrote or the app read.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

pub const PATH: &str = "/v1/telemetry";
/// The most entries of `flags`, `amounts` and `counts` together.
pub const MAX_ENTRIES: usize = 2000;
pub const MAX_COUNT: u32 = 10_000_000;
/// The most bytes of a request's body.
pub const REQUEST_BYTES: usize = 128 * 1024;
/// The longest a name may be, in bytes.
const NAME_BYTES: usize = 120;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Report {
    /// A random id for this report alone, so that the server keeps one sent again only once:
    /// nothing tells two days of one computer apart from two computers.
    pub id: String,
    /// The day of the computer's calendar the report covers, as YYYY-MM-DD.
    pub date: String,
    /// The day the app was first used on this computer.
    pub first_used: String,
    pub version: String,
    pub os: Os,
    /// Digits and dots, such as 15.4.1.
    pub os_version: String,
    pub arch: Arch,
    /// Days the app ran, from the first through this one.
    pub days_used: Days,
    /// What was true of the day, such as a switch that was on or a step of the first run done.
    pub flags: BTreeSet<String>,
    pub amounts: BTreeMap<String, Amount>,
    /// How many times each thing happened in the day.
    pub counts: BTreeMap<String, u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Os {
    Windows,
    Macos,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Arch {
    X86_64,
    Aarch64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Amount {
    #[serde(rename = "0")]
    None,
    #[serde(rename = "1-9")]
    Ones,
    #[serde(rename = "10-49")]
    Tens,
    #[serde(rename = "50-199")]
    Fifties,
    #[serde(rename = "200-999")]
    Hundreds,
    #[serde(rename = "1000+")]
    Thousands,
}

impl Amount {
    pub fn of(n: u64) -> Self {
        match n {
            0 => Amount::None,
            1..10 => Amount::Ones,
            10..50 => Amount::Tens,
            50..200 => Amount::Fifties,
            200..1000 => Amount::Hundreds,
            _ => Amount::Thousands,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Days {
    #[serde(rename = "1")]
    One,
    #[serde(rename = "2-3")]
    Few,
    #[serde(rename = "4-7")]
    Week,
    #[serde(rename = "8-30")]
    Month,
    #[serde(rename = "31-90")]
    Quarter,
    #[serde(rename = "91+")]
    More,
}

impl Days {
    pub fn of(n: u64) -> Self {
        match n {
            0 | 1 => Days::One,
            2..4 => Days::Few,
            4..8 => Days::Week,
            8..31 => Days::Month,
            31..91 => Days::Quarter,
            _ => Days::More,
        }
    }
}

impl Report {
    /// Whether every field has a form the server takes: names are the app's own, which no
    /// address, sentence or other text can pass for.
    pub fn valid(&self) -> bool {
        crate::backup::valid_id(&self.id)
            && valid_date(&self.date)
            && valid_date(&self.first_used)
            && self.first_used <= self.date
            && (1..=40).contains(&self.version.len())
            && self
                .version
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".+-".contains(&c))
            && (1..=20).contains(&self.os_version.len())
            && self
                .os_version
                .bytes()
                .all(|c| c.is_ascii_digit() || c == b'.')
            && self.flags.len() + self.amounts.len() + self.counts.len() <= MAX_ENTRIES
            && self
                .flags
                .iter()
                .chain(self.amounts.keys())
                .chain(self.counts.keys())
                .all(|name| valid_name(name))
            && self.counts.values().all(|n| (1..=MAX_COUNT).contains(n))
    }
}

/// A lowercase letter, then letters, digits and `_./-`, and at the end an optional `:` with a
/// line number, as in `bug.api/src/tasks.rs:120`.
pub fn valid_name(name: &str) -> bool {
    let (path, line) = name.split_once(':').unwrap_or((name, "1"));
    name.len() <= NAME_BYTES
        && path.starts_with(|c: char| c.is_ascii_lowercase())
        && path
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_./-".contains(&c))
        && !line.is_empty()
        && line.len() <= 6
        && line.bytes().all(|c| c.is_ascii_digit())
}

/// YYYY-MM-DD with a month and a day in range; the server checks the calendar itself.
pub fn valid_date(date: &str) -> bool {
    let b = date.as_bytes();
    let number = |range: std::ops::Range<usize>| {
        b[range.clone()].iter().all(u8::is_ascii_digit).then(|| {
            b[range]
                .iter()
                .fold(0u32, |n, c| n * 10 + u32::from(c - b'0'))
        })
    };
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && number(0..4).is_some_and(|y| y >= 2026)
        && number(5..7).is_some_and(|m| (1..=12).contains(&m))
        && number(8..10).is_some_and(|d| (1..=31).contains(&d))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_take_only_the_apps_own_words() {
        for name in [
            "send.ok.qq",
            "agent.getMentors",
            "bug.api/src/tasks.rs:120",
            "model.time.deepseek.lt10s",
        ] {
            assert!(valid_name(name), "{name}");
        }
        for name in [
            "",
            "Send",
            "send.张伟",
            "send.a b",
            "mailbox.me@qq.com",
            "page.https://example.com",
            "bug.x.rs:",
            "bug.x.rs:12a",
            "bug.x.rs:1:2",
            "page.a?b=c",
            &"a".repeat(NAME_BYTES + 1),
        ] {
            assert!(!valid_name(name), "{name}");
        }
    }

    #[test]
    fn dates_are_calendar_days() {
        assert!(valid_date("2026-11-27"));
        for date in [
            "2026-13-01",
            "2026-00-10",
            "2026-11-32",
            "26-11-27",
            "2026/11/27",
            "２026-11-27",
        ] {
            assert!(!valid_date(date), "{date}");
        }
    }
}
