//! Dates and times of day as the UI sends them and the database keeps them.

use jiff::civil::{Date, Time};

/// The date written `2026-10-26`, in full, as dates are also compared as text.
pub fn date(text: &str) -> Option<Date> {
    let date = Date::strptime("%Y-%m-%d", text).ok()?;
    (date.to_string() == text).then_some(date)
}

/// The time written `09:00`, in full too.
pub fn time(text: &str) -> Option<Time> {
    let time = Time::strptime("%H:%M", text).ok()?;
    (time.strftime("%H:%M").to_string() == text).then_some(time)
}
