#![cfg(test)]
use model::usage::About;
use sqlx::SqlitePool;
use stats::{Range, Window};
use std::num::NonZeroU32;
async fn contact(
    db: &SqlitePool,
    window: &Window,
    page: NonZeroU32,
) -> Result<stats::ContactProgress, sqlx::Error> {
    let mut tx = db.begin().await?;
    let result = stats::contact(&mut tx, window, page).await?;
    tx.commit().await?;
    Ok(result)
}
const DAY: i64 = 86_400_000;
fn at(s: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(s)
        .unwrap()
        .timestamp_millis()
}
async fn mentor(db: &SqlitePool, n: i64) {
    sqlx::query("INSERT INTO mentor(id,name,created_at,updated_at) VALUES(?,'导师',0,0)")
        .bind(n)
        .execute(db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO mentor_detail(mentor_id) VALUES(?)")
        .bind(n)
        .execute(db)
        .await
        .unwrap();
}
/// A model configured at 1 USD per million tokens in and 2 out.
async fn chosen(db: &SqlitePool, model: &str) -> model::Chosen {
    let form = model::ModelForm {
        name: String::new(),
        provider: "openai".into(),
        region: None,
        base_url: String::new(),
        model: model.into(),
        currency: None,
        prices: model::pricing::Prices::official(1.0, None, 2.0),
        off_peak: model::pricing::Prices::default(),
    };
    let id = model::create(db, &form.check().unwrap(), "k", 0)
        .await
        .unwrap();
    model::selected(db, Some(id), model::Feature::Match)
        .await
        .unwrap()
        .unwrap()
}
async fn sent(db: &SqlitePool, n: i64, time: i64, state: &str) {
    let id = test_fixtures::mail::first_email(db, n, "sent", time)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE email SET state=?,error=CASE WHEN ?='sent' THEN NULL ELSE '示例' END WHERE id=?",
    )
    .bind(state)
    .bind(state)
    .bind(id)
    .execute(db)
    .await
    .unwrap();
}
async fn message(db: &SqlitePool, mentors: &[i64], time: i64, kind: &str, bounced: bool) {
    let id = sqlx::query(
        r#"INSERT INTO message (mailbox_id, folder, uidvalidity, uid, kind, sent_at,
            from_address, truncated, received_at)
        VALUES (1, 'INBOX', 1,
            (SELECT coalesce(max(uid), 0) + 1 FROM message), ?, ?, 'mentor@example.cn',
            0, 0)"#,
    )
    .bind(kind)
    .bind(time)
    .execute(db)
    .await
    .unwrap()
    .last_insert_rowid();
    for n in mentors {
        sqlx::query("INSERT INTO message_mentor(mentor_id,message_id,bounce_reason) VALUES(?,?,?)")
            .bind(n)
            .bind(id)
            .bind(bounced.then_some(r#"{"message":"退信"}"#))
            .execute(db)
            .await
            .unwrap();
    }
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn contact_cohort_shares_contact_rules_and_counts_real_mail(db: SqlitePool) {
    test_fixtures::mail::mailbox(&mut db.acquire().await.unwrap())
        .await
        .unwrap();
    for n in 1..=10 {
        mentor(&db, n).await;
    }
    let start = at("2026-09-25T00:00:00+08:00");
    let now = at("2026-10-24T23:30:00+08:00");
    for (n, time, state) in [
        (1, start, "sent"),
        (2, start + DAY, "maybe_sent"),
        (3, start + DAY, "bounced"),
        (4, start - 1, "sent"),
        (5, start, "sent"),
        (6, start, "sent"),
        (7, start, "failed"),
    ] {
        sent(&db, n, time, state).await;
    }
    // A reply before our first outgoing mail still means replied; its negative wait is excluded.
    message(&db, &[1], start + DAY, "reply", false).await;
    message(&db, &[2], start + DAY, "auto_reply", false).await;
    message(&db, &[3], start - 1, "reply", false).await;
    message(&db, &[4], now, "reply", false).await;
    message(&db, &[5], start + 2 * DAY, "reply", false).await;
    message(&db, &[6], start + 3 * DAY, "reply", false).await;
    message(&db, &[8], start + DAY, "sent", true).await;
    message(&db, &[8], start + 21 * DAY, "reply", false).await;
    // A single reply linked to several mentors is one received message in the trend.
    message(&db, &[5, 6], now, "reply", false).await;
    message(&db, &[9], now, "auto_reply", false).await;
    message(&db, &[10], now, "reply", false).await;
    sqlx::query("UPDATE mentor SET trashed_at=1 WHERE id=6")
        .execute(&db)
        .await
        .unwrap();
    for (n, pos, school) in [
        (1, 0, "甲大学"),
        (1, 1, "甲大学"),
        (1, 2, "乙大学"),
        (2, 0, "甲大学"),
        (3, 0, "乙大学"),
        (6, 0, "丙大学"),
    ] {
        sqlx::query("INSERT INTO mentor_affiliation(mentor_id,position,university) VALUES(?,?,?)")
            .bind(n)
            .bind(pos)
            .bind(school)
            .execute(&db)
            .await
            .unwrap();
    }
    let w = Window::new(Range::Month, "Asia/Shanghai", now, None).unwrap();
    let s = contact(&db, &w, NonZeroU32::MIN).await.unwrap();
    assert_eq!(
        (s.numbers.contacted, s.numbers.replied, s.numbers.bounced),
        (5, 4, 2)
    );
    assert_eq!(s.numbers.median_days, Some(2.0));
    assert_eq!(s.numbers.waiting, [1, 1, 0, 0, 1]);
    assert_eq!(s.trend.len(), 30);
    assert_eq!(s.trend[0].date, "2026-09-25");
    assert_eq!((s.trend[0].sent, s.trend[0].replies), (2, 0));
    assert_eq!(s.trend.last().unwrap().replies, 3);
    assert_eq!(
        s.school_page
            .schools
            .iter()
            .map(|s| (s.university.as_str(), s.contacted, s.replied))
            .collect::<Vec<_>>(),
        [("乙大学", 2, 2), ("甲大学", 2, 1)]
    );
    assert_eq!(s.school_page.school_count, 2);
    assert!(
        contact(&db, &w, NonZeroU32::new(2).unwrap())
            .await
            .unwrap()
            .school_page
            .schools
            .is_empty()
    );
    let conn = &mut db.acquire().await.unwrap();
    test_fixtures::contact::reconciled(conn).await.unwrap();
    for replied in [false, true] {
        let first_ids: Vec<i64> = sqlx::query_scalar(
            r#"SELECT f.mentor_id
            FROM mentor_contact_first f
            JOIN mentor m ON m.id = f.mentor_id
            WHERE m.trashed_at IS NULL AND CASE WHEN ? THEN f.reply_at IS NOT NULL
            ELSE f.first_at IS NOT NULL END
            ORDER BY f.mentor_id"#,
        )
        .bind(replied)
        .fetch_all(&db)
        .await
        .unwrap();
        let summary_ids: Vec<i64> = sqlx::query_scalar(
            r#"SELECT c.mentor_id
            FROM mentor_contact c
            JOIN mentor m ON m.id = c.mentor_id
            WHERE m.trashed_at IS NULL AND CASE WHEN ? THEN c.status = 'replied'
            ELSE c.last_out_at IS NOT NULL END
            ORDER BY c.mentor_id"#,
        )
        .bind(replied)
        .fetch_all(&db)
        .await
        .unwrap();
        assert_eq!(first_ids, summary_ids);
    }

    for (status, expected) in [
        (mentor::ContactStatus::Contacted, "contacted"),
        (mentor::ContactStatus::Replied, "replied"),
    ] {
        let query = mentor::MentorQuery {
            filter: mentor::filters::MentorFilter {
                status: Some(status),
                ..Default::default()
            },
            sort: mentor::MentorSort::Match,
            page: NonZeroU32::MIN,
        };
        let listed = mentor::list(&db, &query, now).await.unwrap();
        let ids: Vec<i64> = sqlx::query_scalar(
            r#"SELECT c.mentor_id
            FROM mentor_contact c
            JOIN mentor m ON m.id = c.mentor_id
            WHERE c.status = ? AND m.trashed_at IS NULL
            ORDER BY c.mentor_id"#,
        )
        .bind(expected)
        .fetch_all(&db)
        .await
        .unwrap();
        let mut actual: Vec<_> = listed.mentors.iter().map(|m| m.id).collect();
        actual.sort();
        assert_eq!(actual, ids);
    }
    let all = Window::new(
        Range::All,
        "Asia/Shanghai",
        now,
        stats::first_event(&db).await.unwrap(),
    )
    .unwrap();
    let all = contact(&db, &all, NonZeroU32::MIN).await.unwrap();
    assert_eq!(
        all.trend
            .iter()
            .map(|t| t.date.as_str())
            .collect::<Vec<_>>(),
        ["2026-09", "2026-10"]
    );
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn overview_deduplicates_schools_and_keeps_unanalyzed_and_missing_fields(db: SqlitePool) {
    for n in 1..=14 {
        mentor(&db, n).await;
    }
    for (n, score) in [
        (1, 0),
        (2, 19),
        (3, 20),
        (4, 39),
        (5, 40),
        (6, 59),
        (7, 60),
        (8, 79),
        (9, 80),
        (10, 100),
    ] {
        sqlx::query(
            "UPDATE mentor SET match_score=?,matched_at=1,match_model='fixture' WHERE id=?",
        )
        .bind(score)
        .bind(n)
        .execute(&db)
        .await
        .unwrap();
    }
    sqlx::query("UPDATE mentor SET trashed_at=1 WHERE id=14")
        .execute(&db)
        .await
        .unwrap();
    for n in 1..=14 {
        sqlx::query("INSERT INTO mentor_affiliation(mentor_id,position,university) VALUES(?,0,?)")
            .bind(n)
            .bind(format!("学校{n:02}"))
            .execute(&db)
            .await
            .unwrap();
    }
    sqlx::query(
        "INSERT INTO mentor_affiliation(mentor_id,position,university) VALUES(1,1,'学校01')",
    )
    .execute(&db)
    .await
    .unwrap();
    sqlx::query("INSERT INTO mentor_email VALUES('a@example.cn',1,0),('b@example.cn',1,1)")
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        r#"UPDATE mentor_detail SET research='方向',papers='["论文"]' WHERE mentor_id IN (1,14)"#,
    )
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO mentor_homepage VALUES(1,0,'https://example.cn'),(1,1,'https://example.org')",
    )
    .execute(&db)
    .await
    .unwrap();
    let s = stats::mentors(&db).await.unwrap();
    assert_eq!(s.distribution.total, 13);
    assert_eq!(s.distribution.matching, [2, 2, 2, 2, 2, 3]);
    assert_eq!(
        (
            s.completeness.email,
            s.completeness.research,
            s.completeness.papers,
            s.completeness.homepage
        ),
        (1, 1, 1, 1)
    );
    assert_eq!(s.school_distribution.schools.len(), 10);
    assert_eq!(s.school_distribution.other_schools, 3);
    assert_eq!(s.school_distribution.schools[0].count, 1);
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn tokens_use_local_days_and_keep_unpriced_usage(db: SqlitePool) {
    let now = at("2026-03-01T00:10:00+08:00");
    let start = at("2026-02-23T00:00:00+08:00");
    sqlx::query(
        r#"INSERT INTO model_config (id, provider, model, api_key, agreed, input_price,
            output_price, created_at)
        VALUES (1, 'deepseek', 'fixture', '', 0, 2, 8, 0),
            (2, 'deepseek', 'fixture', '', 0, NULL, NULL, 0),
            (3, 'deepseek', 'fixture', '', 0, 1, 1, 0)"#,
    )
    .execute(&db)
    .await
    .unwrap();
    for (t, config, purpose, input, cached, output) in [
        (start - 1, Some(1), "crawl", 9999, 0, 0),
        (start, Some(1), "match", 1000, 200, 500),
        (now, Some(1), "draft", 2000, 1000, 250),
        (now, Some(2), "draft", 3000, 0, 100),
        (now, Some(3), "rewrite", 4000, 1000, 200),
        (
            at("2026-03-02T00:00:00+08:00"),
            Some(1),
            "crawl",
            9999,
            0,
            0,
        ),
    ] {
        sqlx::query(
            r#"INSERT INTO usage (at, model_config_id, model, purpose, input_tokens,
                cached_tokens, output_tokens, took_ms)
            VALUES (?, ?, 'fixture', ?, ?, ?, ?, 1)"#,
        )
        .bind(t)
        .bind(config)
        .bind(purpose)
        .bind(input)
        .bind(cached)
        .bind(output)
        .execute(&db)
        .await
        .unwrap();
    }
    sqlx::query("DELETE FROM model_config WHERE id=3")
        .execute(&db)
        .await
        .unwrap();
    let w = Window::new(Range::Week, "Asia/Shanghai", now, None).unwrap();
    let s = stats::tokens(&db, &w).await.unwrap();
    assert_eq!(
        (
            s.total.input,
            s.total.cached,
            s.total.output,
            s.total.unpriced_calls
        ),
        (10000, 2200, 1050, 2)
    );
    assert!((s.total.estimated_cost.cny.unwrap() - 0.012).abs() < 1e-10);
    assert_eq!(s.purposes.len(), 3);
    assert!(
        s.purposes
            .iter()
            .find(|p| matches!(p.purpose, model::usage::Purpose::Rewrite))
            .unwrap()
            .tokens
            .estimated_cost
            .cny
            .is_none()
    );
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn costs_take_cache_prices_and_off_peak_hours_and_keep_currencies_apart(db: SqlitePool) {
    use model::pricing::Prices;
    use model::usage::{Purpose, Usage};
    let config = async |provider: &str, prices, off_peak| {
        let form = model::ModelForm {
            name: String::new(),
            provider: provider.into(),
            region: None,
            base_url: String::new(),
            model: "m".into(),
            currency: None,
            prices,
            off_peak,
        };
        let id = model::create(&db, &form.check().unwrap(), "k", 0)
            .await
            .unwrap();
        model::selected(&db, Some(id), model::Feature::Match)
            .await
            .unwrap()
            .unwrap()
    };
    let deepseek = config(
        "deepseek",
        Prices::official(2.0, Some(0.5), 8.0),
        Prices::official(1.0, Some(0.25), 4.0),
    )
    .await;
    let openai = config(
        "openai",
        Prices::official(1.0, Some(0.1), 5.0),
        Prices::default(),
    )
    .await;
    let tokens = |input, cached, output| Usage {
        input,
        cached,
        output,
    };
    // A Tuesday morning is in DeepSeek's peak hours, a Saturday's is not.
    for (chosen, purpose, usage, time) in [
        (
            &deepseek,
            Purpose::Draft,
            tokens(1000, 400, 100),
            "2026-11-10T10:00:00+08:00",
        ),
        (
            &deepseek,
            Purpose::Draft,
            tokens(1000, 400, 100),
            "2026-11-14T10:00:00+08:00",
        ),
        (
            &openai,
            Purpose::Match,
            tokens(2000, 1000, 200),
            "2026-11-14T10:00:00+08:00",
        ),
    ] {
        let call = model::usage::Outcome::Answered {
            at: at(time),
            took_ms: 1,
            usage: Some(usage),
        };
        model::usage::record(&db, chosen, purpose, About::default(), call)
            .await
            .unwrap();
    }
    let now = at("2026-11-14T12:00:00+08:00");
    let w = Window::new(Range::Week, "Asia/Shanghai", now, None).unwrap();
    let s = stats::tokens(&db, &w).await.unwrap();
    let close = |cost: Option<f64>, expected: f64| {
        assert!(
            (cost.unwrap() - expected).abs() < 1e-12,
            "{cost:?} {expected}"
        );
    };
    // 600 input tokens not from the cache, 400 from it and 100 output at the peak prices, and
    // the same at half the prices.
    close(s.total.estimated_cost.cny, 0.0022 + 0.0011);
    close(s.total.estimated_cost.usd, 0.0021);
    assert_eq!(s.total.unpriced_calls, 0);
    let costs: Vec<_> = s
        .purposes
        .iter()
        .map(|p| {
            let c = &p.tokens.estimated_cost;
            (p.purpose, c.cny.is_some(), c.usd.is_some())
        })
        .collect();
    assert_eq!(
        costs,
        [(Purpose::Draft, true, false), (Purpose::Match, false, true)]
    );
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn empty_sections_and_daylight_saving_boundaries(db: SqlitePool) {
    let now = at("2026-03-08T23:30:00-04:00");
    test_fixtures::mail::mailbox(&mut db.acquire().await.unwrap())
        .await
        .unwrap();
    mentor(&db, 1).await;
    for t in [
        "2026-03-02T00:00:00-05:00",
        "2026-03-08T23:59:59-04:00",
        "2026-03-09T00:00:00-04:00",
    ] {
        message(&db, &[1], at(t), "sent", false).await;
    }
    let w = Window::new(Range::Week, "America/New_York", now, None).unwrap();
    let s = contact(&db, &w, NonZeroU32::MIN).await.unwrap();
    assert_eq!(
        s.trend.iter().map(|t| t.sent).collect::<Vec<_>>(),
        [1, 0, 0, 0, 0, 0, 1]
    );
    assert_eq!(s.numbers.median_days, None);
    assert_eq!(s.numbers.waiting, [0; 5]);
    assert!(stats::tokens(&db, &w).await.unwrap().purposes.is_empty());
    assert!(Window::new(Range::Week, "invalid", now, None).is_err());
    let fall = at("2026-11-01T23:30:00-05:00");
    for t in ["2026-11-01T01:30:00-04:00", "2026-11-01T01:30:00-05:00"] {
        message(&db, &[1], at(t), "sent", false).await;
    }
    let window = Window::new(Range::Week, "America/New_York", fall, None).unwrap();
    let s = contact(&db, &window, NonZeroU32::MIN).await.unwrap();
    assert_eq!(
        s.trend.iter().map(|t| t.sent).collect::<Vec<_>>(),
        [0, 0, 0, 0, 0, 0, 2]
    );
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn waiting_buckets_and_even_median_use_elapsed_time(db: SqlitePool) {
    test_fixtures::mail::mailbox(&mut db.acquire().await.unwrap())
        .await
        .unwrap();
    let first = at("2026-10-01T00:00:00+08:00");
    for (i, hours) in [12, 24, 72, 168, 336, 360].into_iter().enumerate() {
        let n = i as i64 + 1;
        mentor(&db, n).await;
        sent(&db, n, first, "sent").await;
        let kind = match i % 3 {
            0 => "first",
            1 => "follow_up",
            _ => "reply",
        };
        sqlx::query("UPDATE email SET kind=?,reply_to=? WHERE mentor_id=?")
            .bind(kind)
            .bind((kind != "first").then_some("<parent@example.cn>"))
            .bind(n)
            .execute(&db)
            .await
            .unwrap();

        message(&db, &[n], first + hours * 3_600_000, "reply", false).await;
    }
    let window = Window::new(
        Range::Month,
        "Asia/Shanghai",
        at("2026-10-25T12:00:00+08:00"),
        None,
    )
    .unwrap();
    let s = contact(&db, &window, NonZeroU32::MIN).await.unwrap();
    assert_eq!(s.numbers.waiting, [2, 1, 1, 1, 1]);
    assert_eq!(s.numbers.median_days, Some(5.0));
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn contact_schools_are_sorted_and_paginated(db: SqlitePool) {
    mentor(&db, 1).await;
    let first = at("2026-10-01T00:00:00+08:00");
    sent(&db, 1, first, "sent").await;
    for n in 0..13 {
        sqlx::query("INSERT INTO mentor_affiliation(mentor_id,position,university) VALUES(1,?,?)")
            .bind(n)
            .bind(format!("学校{n:02}"))
            .execute(&db)
            .await
            .unwrap();
    }
    let w = Window::new(Range::All, "Asia/Shanghai", first, Some(first)).unwrap();
    let first_page = contact(&db, &w, NonZeroU32::MIN).await.unwrap().school_page;
    let second_page = contact(&db, &w, NonZeroU32::new(2).unwrap())
        .await
        .unwrap()
        .school_page;
    assert_eq!(first_page.school_count, 13);
    assert_eq!(first_page.schools.len(), 10);
    assert_eq!(first_page.schools[0].university, "学校00");
    assert_eq!(second_page.schools.len(), 3);
    assert_eq!(second_page.schools[0].university, "学校10");
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn every_call_is_listed_and_the_totals_take_those_with_tokens(db: SqlitePool) {
    use model::usage::{Outcome, Purpose, Usage};
    use stats::CallResult;
    mentor(&db, 1).await;
    let (m, n) = (chosen(&db, "m").await, chosen(&db, "n").await);
    let now = at("2026-11-14T12:00:00+08:00");
    let mentor = About {
        mentor: Some(1),
        ..About::default()
    };
    let answered = |minutes: i64, usage| Outcome::Answered {
        at: now - minutes * 60_000,
        took_ms: 1,
        usage,
    };
    let tokens = Usage {
        input: 1_000_000,
        cached: 0,
        output: 1_000_000,
    };
    for (chosen, purpose, about, call) in [
        (&m, Purpose::Match, mentor, answered(4, Some(tokens))),
        (
            &m,
            Purpose::Draft,
            mentor,
            Outcome::Failed {
                at: now - 3 * 60_000,
                failure: failure::Failure::new("连不上服务商"),
                kind: "unreachable",
            },
        ),
        // The provider did not say what it took.
        (&n, Purpose::Crawl, About::default(), answered(2, None)),
        (&n, Purpose::Match, mentor, answered(1, Some(tokens))),
    ] {
        model::usage::record(&db, chosen, purpose, about, call)
            .await
            .unwrap();
    }
    let w = Window::new(Range::Week, "Asia/Shanghai", now, None).unwrap();
    let first = NonZeroU32::MIN;

    let all = stats::calls(&db, &w, None, None, first).await.unwrap();
    assert_eq!(
        (all.total, all.models),
        (4, vec!["m".to_owned(), "n".to_owned()])
    );
    let shown: Vec<_> = all
        .calls
        .iter()
        .map(|c| {
            let result = match &c.result {
                CallResult::Answered { tokens, cost } => {
                    format!("{:?} {:?}", tokens.map(|t| t.input), cost.usd)
                }
                CallResult::Failed { failure } => failure.message.clone(),
            };
            (
                c.purpose,
                c.model.as_str(),
                c.mentor.as_ref().map(|m| m.id),
                result,
            )
        })
        .collect();
    assert_eq!(
        shown,
        [
            (
                Purpose::Match,
                "n",
                Some(1),
                "Some(1000000) Some(3.0)".to_owned()
            ),
            (Purpose::Crawl, "n", None, "None None".to_owned()),
            (Purpose::Draft, "m", Some(1), "连不上服务商".to_owned()),
            (
                Purpose::Match,
                "m",
                Some(1),
                "Some(1000000) Some(3.0)".to_owned()
            ),
        ]
    );
    let matched = stats::calls(&db, &w, Some(Purpose::Match), Some("m"), first)
        .await
        .unwrap();
    assert_eq!((matched.total, matched.calls.len()), (1, 1));

    // The totals hold the two calls whose tokens are known.
    let totals = stats::tokens(&db, &w).await.unwrap().total;
    assert_eq!(
        (totals.input, totals.output, totals.unpriced_calls),
        (2_000_000, 2_000_000, 0)
    );
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn calls_are_paged(db: SqlitePool) {
    let now = at("2026-11-14T12:00:00+08:00");
    let size = stats::CALLS_PER_PAGE;
    for i in 0..=i64::from(size) {
        sqlx::query(
            r#"INSERT INTO usage (at, model, purpose, input_tokens, cached_tokens, output_tokens,
                took_ms)
            VALUES (?, 'm', 'match', 1, 0, 1, 1)"#,
        )
        .bind(now - i)
        .execute(&db)
        .await
        .unwrap();
    }
    let w = Window::new(Range::Week, "Asia/Shanghai", now, None).unwrap();
    let page = |n| stats::calls(&db, &w, None, None, NonZeroU32::new(n).unwrap());
    let (first, second) = (page(1).await.unwrap(), page(2).await.unwrap());
    assert_eq!(
        (first.calls.len(), second.calls.len(), second.total),
        (usize::try_from(size).unwrap(), 1, i64::from(size) + 1)
    );
    assert_eq!(second.calls[0].at, now - i64::from(size));
}

#[sqlx::test(migrator = "db::MIGRATOR")]
async fn a_call_is_for_its_mentor_or_the_one_kept_if_merged_meanwhile(db: SqlitePool) {
    use model::usage::{Outcome, Purpose};
    mentor(&db, 1).await;
    mentor(&db, 2).await;
    let to_one = test_fixtures::mail::first_email(&db, 1, "sent", 0)
        .await
        .unwrap();
    let draft = test_fixtures::mail::first_email(&db, 2, "review", 0)
        .await
        .unwrap();
    let m = chosen(&db, "m").await;
    let call = || Outcome::Answered {
        at: 1,
        took_ms: 1,
        usage: None,
    };
    let w = Window::new(Range::All, "Asia/Shanghai", 2, Some(0)).unwrap();
    let mentor_of_latest = async || {
        let page = stats::calls(&db, &w, None, None, NonZeroU32::MIN)
            .await
            .unwrap();
        page.calls
            .iter()
            .max_by_key(|c| c.id)
            .unwrap()
            .mentor
            .as_ref()
            .map(|m| m.id)
    };
    // Mentor 2 answered in the thread of the letter to mentor 1: the reply is mentor 2's.
    let reply = About {
        mentor: Some(2),
        email: Some(to_one),
        ..About::default()
    };
    model::usage::record(&db, &m, Purpose::ReplyOutcome, reply, call())
        .await
        .unwrap();
    assert_eq!(mentor_of_latest().await, Some(2));
    // A rewrite began for mentor 2; the merge went in before its answer.
    mentor::merge::merge(&db, 1, 2, &[], 0).await.unwrap();
    let rewrite = About {
        mentor: Some(2),
        email: Some(draft),
        ..About::default()
    };
    model::usage::record(&db, &m, Purpose::Rewrite, rewrite, call())
        .await
        .unwrap();
    assert_eq!(mentor_of_latest().await, Some(1));
}
