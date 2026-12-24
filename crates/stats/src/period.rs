use jiff::civil::Date;
use jiff::tz::TimeZone;
use jiff::{Timestamp, ToSpan};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Range {
    Week,
    Month,
    Quarter,
    All,
}

#[derive(Debug, Serialize)]
pub(crate) struct Bucket {
    date: String,
    start: i64,
    end: i64,
}

pub struct Window {
    pub(crate) start: Option<i64>,
    pub(crate) end: i64,
    pub(crate) buckets: Vec<Bucket>,
}

impl Window {
    /// `first` is the earliest contact event, needed only for the monthly all-time series.
    pub fn new(range: Range, timezone: &str, now: i64, first: Option<i64>) -> Result<Self, String> {
        let zone = TimeZone::get(timezone).map_err(|_| "时区不正确，请重新打开统计页")?;
        Self::in_zone(range, &zone, now, first).map_err(|_| "时间超出范围".into())
    }

    fn in_zone(
        range: Range,
        zone: &TimeZone,
        now: i64,
        first: Option<i64>,
    ) -> Result<Self, jiff::Error> {
        let day = |at| Timestamp::from_millisecond(at).map(|at| zone.to_datetime(at).date());
        // Some zones move the clock at midnight, or skip a civil date entirely.
        let start_of = |date: Date| {
            let start = date.to_zoned_datetime(zone.clone())?;
            Ok::<_, jiff::Error>(start.timestamp().as_millisecond())
        };
        let today = day(now)?;
        let tomorrow = today.tomorrow()?;
        let days = match range {
            Range::Week => Some(7),
            Range::Month => Some(30),
            Range::Quarter => Some(90),
            Range::All => None,
        };
        let (mut date, step, format) = match days {
            Some(days) => (today.checked_sub((days - 1).days())?, 1.day(), "%Y-%m-%d"),
            None => {
                let first = first.map(day).transpose()?.unwrap_or(today).min(today);
                (first.first_of_month(), 1.month(), "%Y-%m")
            }
        };
        let start = days.map(|_| start_of(date)).transpose()?;
        let mut buckets = Vec::new();
        while date < tomorrow {
            let next = date.checked_add(step)?;
            buckets.push(Bucket {
                date: date.strftime(format).to_string(),
                start: start_of(date)?,
                end: start_of(next.min(tomorrow))?,
            });
            date = next;
        }
        Ok(Self {
            start,
            end: start_of(tomorrow)?,
            buckets,
        })
    }
}

pub async fn first_event<'e>(
    db: impl sqlx::Executor<'e, Database = sqlx::Sqlite>,
) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar!(
        r#"SELECT min(at)
        FROM (
            SELECT min(e.sent_at) AS at
            FROM contact_email e
            JOIN mentor m ON m.id = e.mentor_id
            WHERE m.trashed_at IS NULL
            UNION ALL
            SELECT min(msg.sent_at)
            FROM contact_message msg
            JOIN message_mentor mm ON mm.message_id = msg.id
            JOIN mentor m ON m.id = mm.mentor_id
            WHERE m.trashed_at IS NULL
        )"#
    )
    .fetch_one(db)
    .await
}
