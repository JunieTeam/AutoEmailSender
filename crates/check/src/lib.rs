//! Checks before an email goes out (docs/design.md#联系): problems the user may fix or ignore.

use hickory_resolver::Resolver;
use hickory_resolver::net::NetError;
use hickory_resolver::proto::rr::RData;
use serde::Serialize;
use ts_rs::TS;

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Problem {
    /// Something left to fill in: a placeholder or a blank of a template, or a 【请补充：……】
    /// marker left for the student; `name` is the text as written.
    Placeholder {
        name: String,
    },
    /// The body never addresses the mentor; `salutation`, a Markdown paragraph, would.
    NoSalutation {
        salutation: String,
    },
    /// The body speaks of an attachment, but there is none.
    NoAttachment,
    /// The attachments add up to more than `LARGE_ATTACHMENTS` bytes.
    LargeAttachments {
        size: i64,
    },
    OtherMentor {
        name: String,
    },
    RecentlyContacted {
        count: i64,
        last_at: i64,
    },
    UnsupportedClaim {
        quote: String,
        reason: String,
    },
    /// The domain of the mentor's address names no server to take mail.
    NoMailServer {
        domain: String,
    },
}

/// Attachments larger than this in all are more often held back by the sender's provider or turned
/// away by the mentor's mailbox.
pub const LARGE_ATTACHMENTS: i64 = 2 * 1024 * 1024;

/// What follows a surname when addressing a mentor, as in 雷老师.
const TITLES: [&str; 9] = [
    "老师",
    "教授",
    "副教授",
    "助理教授",
    "博士",
    "研究员",
    "副研究员",
    "助理研究员",
    "讲师",
];

/// Surnames of two characters, the common ones.
const COMPOUND_SURNAMES: [&str; 20] = [
    "欧阳", "司马", "上官", "诸葛", "东方", "皇甫", "尉迟", "公孙", "慕容", "长孙", "宇文", "司徒",
    "夏侯", "轩辕", "令狐", "钟离", "端木", "南宫", "独孤", "呼延",
];

/// What is wrong with a letter to the mentor named `mentor`, who also goes by `aliases`, with
/// attachments of the sizes `attached`, in bytes.
pub fn letter(
    mentor: &str,
    aliases: &[String],
    subject: &str,
    body_md: &str,
    attached: &[i64],
) -> Vec<Problem> {
    let mut problems: Vec<Problem> = Vec::new();
    for name in [subject, body_md].into_iter().flat_map(unfilled) {
        let problem = Problem::Placeholder { name };
        if !problems.contains(&problem) {
            problems.push(problem);
        }
    }
    // Models asked for 【请补充：……】 now and then write it in other brackets.
    for (markdown, text) in [(false, subject), (true, body_md)] {
        for (open, close) in [('【', '】'), ('[', ']'), ('［', '］')] {
            for rest in text.split(open).skip(1) {
                let Some((content, after)) = rest.split_once(close) else {
                    continue;
                };
                // A link in the body, [请补充：…](https://…), which the editor shows as one: to a web or
                // mail address, with the brackets of plain text written escaped.
                let link = markdown
                    && open == '['
                    && !content.ends_with('\\')
                    && after
                        .strip_prefix('(')
                        .and_then(|a| a.split_once(')'))
                        .is_some_and(|(target, _)| {
                            let target = target.trim().trim_start_matches('<');
                            let scheme: String = target.chars().take(7).collect();
                            let scheme = scheme.to_ascii_lowercase();
                            ["http:", "https:", "mailto:"]
                                .iter()
                                .any(|s| scheme.starts_with(s))
                        });
                // The editor writes a line break as `\` before it and escapes square brackets.
                let content = content.strip_suffix('\\').unwrap_or(content);
                let prefix: String = content
                    .chars()
                    .filter(|c| !c.is_whitespace() && *c != '\\')
                    .take(4)
                    .collect();
                // The colon tells a marker from text such as 请补充材料的流程.
                if !matches!(prefix.as_str(), "请补充：" | "请补充:") || link {
                    continue;
                }
                let problem = Problem::Placeholder {
                    name: format!("{open}{content}{close}"),
                };
                if !problems.contains(&problem) {
                    problems.push(problem);
                }
            }
        }
    }
    if !body_md.trim().is_empty() && !addressed(body_md, mentor, aliases) {
        problems.push(Problem::NoSalutation {
            salutation: salutation(mentor),
        });
    }
    if attached.is_empty() && mentions_attachment(body_md) {
        problems.push(Problem::NoAttachment);
    }
    let size = attached.iter().sum();
    if size > LARGE_ATTACHMENTS {
        problems.push(Problem::LargeAttachments { size });
    }
    problems
}

/// What a template left for someone to fill in: a placeholder in braces, whether the app fills it in
/// or it was mistyped or came from elsewhere, and XX, 某某 or a blank to write on in place of a word.
fn unfilled(text: &str) -> Vec<String> {
    // As the editor shows it: Markdown escapes some of these.
    let text = text.replace('\\', "");
    let mut found = Vec::new();
    for (open, close) in [('{', '}'), ('｛', '｝')] {
        for rest in text.split(open).skip(1) {
            if let Some((name, _)) = rest.split_once(close)
                && !name.trim().is_empty()
                && name.chars().take(21).count() <= 20
                && !name.contains(['\n', open])
            {
                found.push(format!("{open}{name}{close}"));
            }
        }
    }
    let chars: Vec<char> = text.chars().collect();
    let kind = |c: char| match c {
        'X' | 'x' | 'Ｘ' | 'ｘ' | '×' => 'x',
        _ => c,
    };
    // Beside a letter or digit, or with only what joins the parts of an address in between, it is
    // part of a word or an address, such as XXL or xx@example.com.
    let word = |c: Option<&char>| c.is_some_and(|c| c.is_ascii_alphanumeric() && kind(*c) != 'x');
    let joins = |c: Option<&char>| c.is_some_and(|c| "/.-_@=&%#+~".contains(*c));
    let at = |i: Option<usize>| i.and_then(|i| chars.get(i));
    let mut start = 0;
    for run in chars.chunk_by(|a, b| kind(*a) == kind(*b)) {
        let end = start + run.len();
        let least = match kind(run[0]) {
            'x' | '某' => 2,
            '_' => 3,
            _ => usize::MAX,
        };
        let [before, further] = [1, 2].map(|n| at(start.checked_sub(n)));
        let [after, beyond] = [0, 1].map(|n| at(Some(end + n)));
        let joined = word(before)
            || word(after)
            || (joins(before) && word(further))
            || (joins(after) && word(beyond));
        if run.len() >= least && !joined {
            found.push(run.iter().collect());
        }
        start = end;
    }
    found
}

pub fn recent(count: i64, last: Option<i64>, now: i64) -> Option<Problem> {
    last.filter(|at| now - at < 7 * 86_400_000)
        .map(|last_at| Problem::RecentlyContacted { count, last_at })
}

/// Other task mentors' names outside occurrences of the recipient's names or aliases.
pub fn other_mentors(
    mentor: &str,
    aliases: &[String],
    others: &[String],
    subject: &str,
    body: &str,
) -> Vec<Problem> {
    let texts = [subject, body].map(|text| {
        let text = text.to_lowercase();
        let own: Vec<_> = std::iter::once(mentor)
            .chain(aliases.iter().map(String::as_str))
            .flat_map(|name| {
                text.match_indices(&name.to_lowercase())
                    .map(|(start, matched)| start..start + matched.len())
                    .collect::<Vec<_>>()
            })
            .collect();
        (text, own)
    });
    let mut found = Vec::new();
    for name in others {
        let folded = name.to_lowercase();
        let english = name.chars().any(latin);
        let short = name.chars().count() <= 2;
        let present = texts.iter().any(|(text, own)| {
            text.match_indices(&folded).any(|(start, matched)| {
                let end = start + matched.len();
                if own
                    .iter()
                    .any(|span| span.start <= start && end <= span.end)
                {
                    return false;
                }
                if english {
                    let word = |c: char| latin(c) || c.is_ascii_digit() || c == '_';
                    !text[..start].ends_with(word) && !text[end..].starts_with(word)
                } else {
                    !short || TITLES.iter().any(|title| text[end..].starts_with(title))
                }
            })
        });
        if !found.contains(name) && present {
            found.push(name.clone());
        }
    }
    found
        .into_iter()
        .map(|name| Problem::OtherMentor { name })
        .collect()
}

/// Whether `text` addresses the mentor named `mentor`, who also goes by `aliases`.
fn addressed(text: &str, mentor: &str, aliases: &[String]) -> bool {
    names(mentor, aliases).any(|name| addresses(text, name))
}

/// The mentor's names, each also without what follows it in parentheses: a title, as in 李明（教授）,
/// or the name in other letters, as in 张伟（Wei Zhang）, which the whole name still holds.
fn names<'a>(mentor: &'a str, aliases: &'a [String]) -> impl Iterator<Item = &'a str> {
    std::iter::once(mentor)
        .chain(aliases.iter().map(String::as_str))
        .flat_map(|name| [name, name.split(['（', '(']).next().unwrap_or(name).trim()])
        .filter(|name| !name.is_empty())
}

/// Whether `line` opens by addressing the mentor, as a letter's first line does: "李明老师：",
/// "尊敬的李老师：" or "Dear Prof. Li,".
pub fn salutes(line: &str, mentor: &str, aliases: &[String]) -> bool {
    let line = line.trim().trim_start_matches(['*', '_']);
    if let Some(rest) = line.strip_prefix("Dear ") {
        return addressed(rest, mentor, aliases);
    }
    let line = line.strip_prefix("尊敬的").unwrap_or(line);
    names(mentor, aliases).any(|name| {
        line.starts_with(name)
            || TITLES
                .iter()
                .any(|title| line.starts_with(&format!("{}{title}", surname(name))))
    })
}

/// Whether the body addresses the mentor: by full name, by surname and title, or by a word of the
/// name in Latin letters, as in "Dear Prof. Smith" or "Zhang老师".
fn addresses(body: &str, name: &str) -> bool {
    let surname = surname(name);
    let said = latin_words(body);
    body.contains(name)
        || TITLES
            .iter()
            .any(|title| body.contains(&format!("{surname}{title}")))
        || latin_words(name).iter().any(|w| said.contains(w))
}

fn surname(name: &str) -> String {
    let length = if COMPOUND_SURNAMES.iter().any(|s| name.starts_with(s)) {
        2
    } else {
        1
    };
    name.chars().take(length).collect()
}

/// As in "附件是我的简历" or "I have attached my CV".
fn mentions_attachment(body: &str) -> bool {
    body.contains("附件") || body.contains("附上") || body.to_lowercase().contains("attach")
}

/// Lowercased, of two letters or more: a single letter is an initial.
fn latin_words(text: &str) -> Vec<String> {
    text.split(|c: char| !latin(c))
        .filter(|w| w.chars().count() > 1)
        .map(str::to_lowercase)
        .collect()
}

/// A letter of the Latin alphabet, accented ones too, as in Inès or Łukasz.
fn latin(c: char) -> bool {
    c.is_ascii_alphabetic()
        || (c.is_alphabetic() && matches!(u32::from(c), 0xC0..=0x24F | 0x1E00..=0x1EFF))
}

fn salutation(name: &str) -> String {
    let written = template::markdown_text(name);
    if name.starts_with(latin) {
        format!("Dear {written},")
    } else {
        format!("{written}老师：")
    }
}

/// What DNS tells of the domain of `address`.
pub async fn mail_domain(address: &str) -> Result<Option<Problem>, NetError> {
    let Some((_, domain)) = address.rsplit_once('@') else {
        return Ok(None);
    };
    Ok(mail_servers(domain)
        .await?
        .is_empty()
        .then(|| Problem::NoMailServer {
            domain: domain.to_owned(),
        }))
}

/// The servers the mail of `domain` goes to, in lowercase; none when it takes no mail or does not
/// exist. MX records alone count: through a system proxy that answers with fake addresses, every name
/// has an A record. A domain may take mail at its A record instead, but so few do that a missing MX
/// more likely means a mistyped address.
pub async fn mail_servers(domain: &str) -> Result<Vec<String>, NetError> {
    // Built for each lookup, so that it follows the system's DNS settings as networks change.
    let resolver = Resolver::builder_tokio()?.build()?;
    // Fully qualified, so that the system's search domains are not tried.
    match resolver.mx_lookup(format!("{domain}.").as_str()).await {
        Ok(mx) => Ok(mx
            .answers()
            .iter()
            .filter_map(|r| match &r.data {
                // A domain that takes no mail says so with the single exchange "." (RFC 7505).
                RData::MX(mx) if !mx.exchange.is_root() => {
                    let name = mx.exchange.to_ascii().to_ascii_lowercase();
                    Some(name.trim_end_matches('.').to_owned())
                }
                _ => None,
            })
            .collect()),
        // Also when the domain does not exist.
        Err(e) if e.is_no_records_found() => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

/// Editing away the exact quote resolves a stored finding without another model call.
pub fn fact_check(
    result: Option<&email::fact_check::FactCheck>,
    subject: &str,
    body_md: &str,
) -> Vec<Problem> {
    let Some(email::fact_check::FactCheck::Completed { findings }) = result else {
        return vec![];
    };
    findings
        .iter()
        .filter(|f| subject.contains(&f.quote) || body_md.contains(&f.quote))
        .map(|f| Problem::UnsupportedClaim {
            quote: f.quote.clone(),
            reason: f.reason.clone(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn recent_contact_warning_expires_after_seven_days() {
        let now = 1_800_000_000_000;
        assert_eq!(super::recent(0, None, now), None);
        assert_eq!(super::recent(2, Some(now - 7 * 86_400_000), now), None);
        assert_eq!(
            super::recent(2, Some(now - 7 * 86_400_000 + 1), now),
            Some(super::Problem::RecentlyContacted {
                count: 2,
                last_at: now - 7 * 86_400_000 + 1
            })
        );
    }

    use super::*;

    #[test]
    fn ordinary_words_and_names_inside_the_recipients_names_are_not_other_mentors() {
        let results: Vec<_> = [
            (
                "李明",
                vec![],
                "高峰",
                "李明老师：我的课题研究交通高峰时段的预测。",
            ),
            ("李明", vec![], "明", "李明老师：您好！"),
            ("李明", vec![], "明", "李明副教授：您好！"),
            ("李明", vec![], "Ann", "Annual reports"),
            (
                "李明",
                vec!["欧阳晓明".into()],
                "晓明",
                "欧阳晓明老师：您好！",
            ),
            (
                "李明",
                vec!["欧阳晓明".into()],
                "晓明",
                "欧阳晓明助理研究员：您好！",
            ),
            (
                "李明",
                vec!["Joann Smith".into()],
                "Ann Smith",
                "Dear JOANN SMITH,",
            ),
        ]
        .into_iter()
        .map(|(mentor, aliases, other, body)| {
            other_mentors(mentor, &aliases, &[other.into()], "申请", body)
        })
        .collect();
        assert!(results.iter().all(Vec::is_empty), "{results:?}");
    }

    #[test]
    fn other_full_english_names_are_case_insensitive_whole_words() {
        for body in [
            "Dear john smith, I would like to apply.",
            "I read John Smith's paper.",
        ] {
            assert_eq!(
                other_mentors("李明", &[], &["John Smith".into()], "申请", body),
                [Problem::OtherMentor {
                    name: "John Smith".into()
                }],
                "{body}"
            );
        }
        assert!(other_mentors("李明", &[], &["John Smith".into()], "", "John Smithson").is_empty());
        assert!(
            other_mentors(
                "JOHN SMITH",
                &[],
                &["John Smith".into()],
                "",
                "Dear john smith,"
            )
            .is_empty()
        );
    }

    #[test]
    fn short_chinese_names_need_a_title_and_long_names_do_not() {
        for (name, text) in [
            ("张伟", "张伟老师：您好！"),
            ("高峰", "高峰教授：您好！"),
            ("明", "明研究员：您好！"),
            ("王伟", "尊敬的王伟副教授：您好！"),
            ("王伟", "王伟副研究员：您好！"),
            ("王伟", "王伟助理教授：您好！"),
            ("王伟", "王伟助理研究员：您好！"),
            ("王伟", "王伟讲师：您好！"),
            ("张小伟", "我读过张小伟的论文。"),
        ] {
            for (subject, body) in [(text, ""), ("申请", text)] {
                assert_eq!(
                    other_mentors("李明", &[], &[name.into()], subject, body),
                    [Problem::OtherMentor { name: name.into() }],
                    "{text}"
                );
            }
        }
        // A short shared name can still be a separate address outside the recipient's full name.
        assert_eq!(
            other_mentors(
                "李明",
                &[],
                &["明".into()],
                "",
                "李明老师：明博士也参与了课题。"
            ),
            [Problem::OtherMentor { name: "明".into() }]
        );
    }

    #[test]
    fn other_task_names_are_reported_once_and_own_aliases_are_excluded() {
        let names = vec![
            "王伟".into(),
            "李明".into(),
            "李明".into(),
            "Wei Wang".into(),
        ];
        assert_eq!(
            other_mentors(
                "王伟",
                &["Wei Wang".into()],
                &names,
                "给李明",
                "李明老师：王伟 Wei Wang"
            ),
            vec![Problem::OtherMentor {
                name: "李明".into()
            }]
        );
        assert!(other_mentors("王伟", &[], &names, "申请", "王伟老师：您好").is_empty());
    }

    #[test]
    fn each_placeholder_left_is_one_problem() {
        assert_eq!(
            letter(
                "雷娜",
                &[],
                "{学院}申请",
                "雷老师：\n\n我在{学院}，{我的姓名}。",
                &[]
            ),
            [
                Problem::Placeholder {
                    name: "{学院}".into()
                },
                Problem::Placeholder {
                    name: "{我的姓名}".into()
                }
            ]
        );
    }

    #[test]
    fn what_a_template_from_elsewhere_left_is_found() {
        for (body, left) in [
            ("您在{方向}方面的工作", Some("{方向}")),
            ("您在｛研究方向｝方面的工作", Some("｛研究方向｝")),
            ("我来自XX大学", Some("XX")),
            ("Dear Prof. XXX, I am", Some("XXX")),
            ("My name is XXX.", Some("XXX")),
            ("Name:XXX", Some("XXX")),
            ("方向是XX/XX", Some("XX")),
            ("我来自 ×× 大学", Some("××")),
            ("某某老师推荐我", Some("某某")),
            ("我的专业是\\_\\_\\_\\_。", Some("____")),
            ("集合 {} 和 {\n} 都不算", None),
            ("我参加了 XXL 项目，做过 2xx 的实验", None),
            ("主页 https://xx.example.com/xx/ 上有", None),
            ("写信到 xx@example.com 或 li.xx@example.com", None),
            ("某位老师推荐我，5×5 的网格", None),
        ] {
            let body = format!("王老师：{body}");
            let problems = letter("王伟", &[], "申请", &body, &[]);
            let names: Vec<_> = problems
                .iter()
                .map(|p| match p {
                    Problem::Placeholder { name } => name.as_str(),
                    other => panic!("{body}: {other:?}"),
                })
                .collect();
            assert_eq!(names, left.into_iter().collect::<Vec<_>>(), "{body}");
        }
    }

    #[test]
    fn student_decisions_are_unfilled_placeholders_until_replaced() {
        let marker = "【请补充：方便面谈的时间】";
        assert_eq!(
            letter(
                "王伟",
                &[],
                marker,
                &format!("王老师：{marker}，{marker}"),
                &[]
            ),
            [Problem::Placeholder {
                name: marker.into()
            }]
        );
        assert!(letter("王伟", &[], "", "王老师：周五下午方便面谈。", &[]).is_empty());
        assert!(letter("王伟", &[], "", "王老师：【请补充：尚未闭合", &[]).is_empty());
    }

    #[test]
    fn a_letter_opens_by_addressing_the_mentor() {
        let aliases = ["Ming Li".to_owned()];
        for line in [
            "李明老师：",
            "**李老师：**",
            "尊敬的李老师：",
            "Dear Prof. Li,",
        ] {
            assert!(salutes(line, "李明（教授）", &aliases), "{line}");
        }
        assert!(salutes("Dear Prof. Zhang,", "张伟（Wei Zhang）", &[]));
        for line in ["以下是写给李老师的信：", r#"{"body":"李明老师："}"#] {
            assert!(!salutes(line, "李明（教授）", &aliases), "{line}");
        }
    }

    #[test]
    fn student_decision_markers_are_found_in_any_bracket_with_either_colon_or_a_line_break() {
        for (body, marker) in [
            ("王老师：【重点】这是一段正常内容。", None),
            ("王老师：见[主页](https://example.com)。", None),
            ("王老师：见[请补充材料的流程](https://example.com)。", None),
            ("王老师：见[请补充：查看材料](https://example.com)。", None),
            (
                "王老师：时间为\\[请补充：面谈时间\\]。",
                Some("[请补充：面谈时间]"),
            ),
            (
                "王老师：时间为\\[请补充：面谈时间\\](北京时间)。",
                Some("[请补充：面谈时间]"),
            ),
            (
                "王老师：时间为[请补充：面谈时间](北京时间)。",
                Some("[请补充：面谈时间]"),
            ),
            (
                "王老师：见[请补充：个人主页](https://example.com",
                Some("[请补充：个人主页]"),
            ),
            (
                "王老师：见[请补充：表格](<https://example.com/form>)。",
                None,
            ),
            (
                "王老师：时间为【请补\\\n充：面谈时间】。",
                Some("【请补\\\n充：面谈时间】"),
            ),
            (
                "王老师：时间为[请补充：面谈时间]。",
                Some("[请补充：面谈时间]"),
            ),
            (
                "王老师：时间为［请补充：面谈时间］。",
                Some("［请补充：面谈时间］"),
            ),
            (
                "王老师：时间为【请补充：面谈时间】。",
                Some("【请补充：面谈时间】"),
            ),
            (
                "王老师：时间为【请补充:面谈时间】。",
                Some("【请补充:面谈时间】"),
            ),
            (
                "王老师：时间为【请补\n充：面谈时间】。",
                Some("【请补\n充：面谈时间】"),
            ),
        ] {
            let expected: Vec<_> = marker
                .map(|name| Problem::Placeholder { name: name.into() })
                .into_iter()
                .collect();
            assert_eq!(letter("王伟", &[], "", body, &[]), expected, "{body}");
        }
        // A subject is plain text: brackets before parentheses there are no link.
        assert_eq!(
            letter(
                "王伟",
                &[],
                "[请补充：项目名称](申请用)",
                "王老师：您好",
                &[]
            ),
            [Problem::Placeholder {
                name: "[请补充：项目名称]".into()
            }]
        );
    }

    #[test]
    fn a_letter_addresses_the_mentor_by_name_or_surname_and_title() {
        for (name, body) in [
            ("雷娜", "雷娜老师：您好！"),
            ("雷娜", "尊敬的雷教授："),
            ("雷娜", "雷副教授：您好！"),
            ("雷娜", "雷副研究员：您好！"),
            ("雷娜", "雷助理教授：您好！"),
            ("雷娜", "雷助理研究员：您好！"),
            ("雷娜", "雷讲师：您好！"),
            ("欧阳娜娜", "欧阳老师："),
            ("John Smith", "Dear Prof. smith,"),
            ("Wei Zhang", "Zhang老师您好！"),
            ("张伟（Wei Zhang）", "张老师您好！"),
            // Nothing to send yet, so nothing to address.
            ("雷娜", " \n"),
        ] {
            assert_eq!(letter(name, &[], "申请", body, &[]), [], "{body}");
        }
        let aliases = ["Na Lei".to_owned()];
        assert_eq!(letter("雷娜", &aliases, "申请", "Dear Prof. Lei,", &[]), []);
    }

    #[test]
    fn a_letter_that_never_addresses_the_mentor_gets_a_salutation() {
        for (name, body, salutation) in [
            ("雷娜", "您好！我做雷达方面的研究。", "雷娜老师："),
            ("欧阳娜娜", "欧老师：", "欧阳娜娜老师："),
            ("陈晓明", "陈晓老师：", "陈晓明老师："),
            // A word that only starts with the name is not the name.
            ("Li Wei", "I would like to apply.", "Dear Li Wei,"),
            ("A*B", "Hello", r"Dear A\*B,"),
            // Not "in", which only starts the name.
            (
                "Inès Martin",
                "I am interested in your research.",
                "Dear Inès Martin,",
            ),
        ] {
            assert_eq!(
                letter(name, &[], "申请", body, &[]),
                [Problem::NoSalutation {
                    salutation: salutation.into()
                }],
                "{body}"
            );
        }
    }

    #[test]
    fn a_letter_that_speaks_of_an_attachment_has_one() {
        let body = "雷老师：\n\n随信附上我的简历。";
        assert_eq!(
            letter("雷娜", &[], "申请", body, &[]),
            [Problem::NoAttachment]
        );
        assert_eq!(letter("雷娜", &[], "申请", body, &[300_000]), []);
        assert_eq!(
            letter(
                "John Smith",
                &[],
                "Application",
                "Dear Prof. Smith, my CV is Attached.",
                &[]
            ),
            [Problem::NoAttachment]
        );
    }

    #[test]
    fn attachments_over_two_megabytes_in_all_are_a_problem() {
        let body = "雷老师：\n\n附件是我的简历和成绩单。";
        assert_eq!(
            letter("雷娜", &[], "申请", body, &[1_500_000, 700_000]),
            [Problem::LargeAttachments { size: 2_200_000 }]
        );
        assert_eq!(letter("雷娜", &[], "申请", body, &[LARGE_ATTACHMENTS]), []);
    }
}
