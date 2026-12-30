//! One calendar for the full run, shared by SQL, scripts, paths and node inputs.
use crate::error::{Result as CommandResult, TransportError};
use std::{collections::BTreeMap, sync::OnceLock};
use time::{Date, Month};

fn shift_months(date: Date, offset: i32) -> Date {
    let month_index = date.year() * 12 + (date.month() as i32 - 1) + offset;
    let year = month_index.div_euclid(12);
    let month = (month_index.rem_euclid(12) + 1) as u8;
    let month = Month::try_from(month).expect("valid month");
    let next = if month == Month::December {
        Date::from_calendar_date(year + 1, Month::January, 1).expect("valid date")
    } else {
        Date::from_calendar_date(
            year,
            Month::try_from(month as u8 + 1).expect("valid month"),
            1,
        )
        .expect("valid date")
    };
    let last_day = (next - time::Duration::days(1)).day();
    Date::from_calendar_date(year, month, date.day().min(last_day)).expect("valid shifted date")
}

fn month_start(date: Date) -> Date {
    Date::from_calendar_date(date.year(), date.month(), 1).expect("valid month start")
}
fn month_end(date: Date) -> Date {
    shift_months(month_start(date), 1) - time::Duration::days(1)
}
fn date_iso(value: Date) -> String {
    format!(
        "{:04}-{:02}-{:02}",
        value.year(),
        value.month() as u8,
        value.day()
    )
}
fn date_compact(value: Date) -> String {
    format!(
        "{:04}{:02}{:02}",
        value.year(),
        value.month() as u8,
        value.day()
    )
}
fn date_month(value: Date) -> String {
    format!("{:04}{:02}", value.year(), value.month() as u8)
}
fn date_year(value: Date) -> String {
    format!("{:04}", value.year())
}
fn put_date(values: &mut std::collections::BTreeMap<String, String>, value: String, names: &str) {
    for name in names.split_whitespace() {
        values.insert(name.to_string(), value.clone());
    }
}

fn taskid_comment(sql: &str) -> CommandResult<Option<String>> {
    let bytes = sql.as_bytes();
    let mut index = 0usize;
    let mut result = None;
    while index < bytes.len() {
        if matches!(bytes[index], b'\'' | b'"' | b'`') {
            let quote = bytes[index];
            index += 1;
            while index < bytes.len() {
                if bytes[index] == quote {
                    index += 1;
                    if index < bytes.len() && bytes[index] == quote {
                        index += 1;
                        continue;
                    }
                    break;
                }
                index += 1;
            }
            continue;
        }
        let comment = if bytes[index..].starts_with(b"--") {
            index += 2;
            let start = index;
            while index < bytes.len() && bytes[index] != b'\n' {
                index += 1;
            }
            Some(&sql[start..index])
        } else if bytes[index..].starts_with(b"/*") {
            index += 2;
            let start = index;
            let Some(end) = sql[index..].find("*/") else {
                return Err(TransportError::validation(
                    "collector_sql_comment_invalid",
                    "SQL 注释未闭合",
                ));
            };
            index += end + 2;
            Some(&sql[start..index - 2])
        } else {
            index += 1;
            None
        };
        let Some(comment) = comment.map(str::trim) else {
            continue;
        };
        let Some(value) = comment
            .get(..7)
            .filter(|word| word.eq_ignore_ascii_case("@taskid"))
            .map(|_| &comment[7..])
        else {
            continue;
        };
        let Some(value) = value.trim().strip_prefix('=') else {
            return Err(TransportError::validation(
                "collector_taskid_comment_invalid",
                "日期注释格式应为 @taskid=YYYYMMDD",
            ));
        };
        if result.is_some() {
            return Err(TransportError::validation(
                "collector_taskid_comment_duplicate",
                "一条 SQL 只能指定一个 @taskid 日期注释",
            ));
        }
        result = Some(value.trim().to_string());
    }
    Ok(result)
}

pub(crate) struct DateVariables {
    date: Date,
    values: OnceLock<BTreeMap<String, String>>,
}

impl DateVariables {
    pub(crate) fn script_values(&self) -> &BTreeMap<String, String> {
        self.values.get_or_init(|| calendar(self.date))
    }
    pub(crate) fn new(date: Date) -> Self {
        Self {
            date,
            values: OnceLock::new(),
        }
    }

    pub(crate) fn expand_values(&self, value: &mut serde_json::Value) -> CommandResult<()> {
        use serde_json::Value;
        match value {
            Value::String(text) if text.contains("${") => *text = self.expand(text, true)?,
            Value::Array(items) => {
                for item in items {
                    self.expand_values(item)?;
                }
            }
            Value::Object(fields) => {
                for value in fields.values_mut() {
                    self.expand_values(value)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    pub(crate) fn sql(&self, input: &str) -> CommandResult<String> {
        if input.to_ascii_lowercase().contains("@taskid")
            && let Some(selected) = taskid_comment(input)?
        {
            let date = super::parse_date(&selected.replace('/', "-"))?;
            return Self::new(date).expand(input, false);
        }
        self.expand(input, false)
    }

    // Do not reinterpret braces in Python dicts or f-strings. Only known
    // placeholders are part of our date grammar in a user-supplied script.
    pub(crate) fn expand(&self, input: &str, script: bool) -> CommandResult<String> {
        if !input.contains("${") {
            return Ok(input.to_owned());
        }
        if !(1..=9998).contains(&self.date.year()) {
            return Err(TransportError::validation(
                "collector_date_invalid",
                "账期超出支持范围",
            ));
        }
        let values = self.values.get_or_init(|| calendar(self.date));
        let mut rest = input;
        let mut output = String::with_capacity(input.len());
        while let Some((literal, suffix)) = rest.split_once("${") {
            output.push_str(literal);
            if let Some((name, tail)) = suffix.split_once('}') {
                if let Some(value) = values.get(name) {
                    output.push_str(value);
                    rest = tail;
                    continue;
                }
                if !script {
                    return Err(TransportError::validation(
                        "collector_date_variable_unknown",
                        format!(
                            "未定义日期变量：{}",
                            name.chars().take(60).collect::<String>()
                        ),
                    ));
                }
            } else if !script {
                return Err(TransportError::validation(
                    "collector_date_variable_unknown",
                    "日期变量缺少右花括号",
                ));
            }
            output.push_str("${");
            rest = suffix;
        }
        output.push_str(rest);
        Ok(output)
    }
}

fn calendar(date: Date) -> BTreeMap<String, String> {
    let start = month_start(date);
    let end = month_end(date);
    let yesterday = date - time::Duration::days(1);
    let tomorrow = date + time::Duration::days(1);
    let last_year = shift_months(date, -12);
    let quarter = Date::from_calendar_date(
        date.year(),
        Month::try_from(((date.month() as u8 - 1) / 3) * 3 + 1).expect("valid quarter"),
        1,
    )
    .expect("valid quarter");
    let previous_quarter_end = quarter - time::Duration::days(1);
    let monday =
        date - time::Duration::days(((date.weekday().number_from_monday() + 6) % 7) as i64);
    let week_number = date.iso_week().to_string();
    let mut values = std::collections::BTreeMap::new();
    put_date(&mut values, date_compact(date), "taskid");
    put_date(&mut values, date_iso(date), "taskdate");
    put_date(&mut values, date_month(date), "taskidyyyymm month_id");
    put_date(
        &mut values,
        date_iso(date)[..7].to_string(),
        "taskid_yyyymm",
    );
    put_date(&mut values, date_year(date), "yyyy");
    put_date(&mut values, format!("{:02}", date.month() as u8), "mm");
    put_date(&mut values, format!("{:02}", date.day()), "dd");
    put_date(&mut values, end.day().to_string(), "days");
    put_date(&mut values, week_number, "weeks");
    put_date(&mut values, date_iso(monday), "Monday");
    put_date(&mut values, "DWD".into(), "dwd");
    put_date(&mut values, "/d2_data1/aiapp/wqs/log".into(), "logpath");
    put_date(&mut values, String::new(), "hh");
    put_date(&mut values, date_iso(start), "d_taskid");
    put_date(&mut values, date_compact(start), "dtaskid");
    put_date(&mut values, date_iso(end), "taskid_endday");
    put_date(&mut values, date_compact(end), "ldtaskid");
    let next_month = shift_months(start, 1);
    put_date(&mut values, date_iso(next_month), "aftermonth_beginday");
    put_date(&mut values, date_compact(next_month), "aftermonthbeginday");
    put_date(&mut values, date_month(next_month), "aftermonthyyyymm");
    for i in 1..=12 {
        let last = shift_months(start, -(i - 1)) - time::Duration::days(1);
        let prefix = if i == 1 {
            "lastmonth".to_string()
        } else {
            format!("last{}month", i)
        };
        put_date(&mut values, date_iso(last), &format!("{}_endday", prefix));
        put_date(
            &mut values,
            date_compact(last),
            &format!("{}endday", prefix),
        );
    }
    put_date(&mut values, date_compact(yesterday), "pdtaskid preday");
    put_date(&mut values, date_iso(yesterday), "pd_taskid");
    put_date(&mut values, date_month(yesterday), "pdyyyymm");
    put_date(&mut values, date_year(yesterday), "pdyyyy");
    for i in 2..=8 {
        let d = date - time::Duration::days(i);
        put_date(&mut values, date_compact(d), &format!("p{}dtaskid", i));
        if i == 2 || (4..=6).contains(&i) {
            put_date(&mut values, date_iso(d), &format!("p{}d_taskid", i));
        }
    }
    put_date(
        &mut values,
        date_month(date - time::Duration::days(2)),
        "p2dyyyymm",
    );
    put_date(
        &mut values,
        date_compact(date - time::Duration::days(30)),
        "p30d_taskid",
    );
    put_date(&mut values, date_compact(tomorrow), "ntaskday today");
    put_date(&mut values, date_iso(tomorrow), "curday");
    let prev_month_day = shift_months(date, -1);
    put_date(
        &mut values,
        date_compact(prev_month_day),
        "mtaskday permrateday",
    );
    put_date(&mut values, date_iso(prev_month_day), "m_taskday");
    put_date(
        &mut values,
        date_iso(prev_month_day)[..7].to_string(),
        "p_taskid",
    );
    put_date(
        &mut values,
        format!("{:02}", prev_month_day.month() as u8),
        "pmm",
    );
    put_date(
        &mut values,
        date_year(start - time::Duration::days(1)),
        "lastmonth_year",
    );
    for i in 1..=4 {
        put_date(
            &mut values,
            date_month(shift_months(date, -i)),
            &format!("{}taskid", "p".repeat(i as usize)),
        );
    }
    for i in [2, 3] {
        put_date(
            &mut values,
            date_iso(shift_months(start, -i)),
            &format!("last{}month_beginday", i),
        );
    }
    for i in [2, 3, 6] {
        put_date(
            &mut values,
            date_year(shift_months(date, -i)),
            &format!("first{}month_year", i),
        );
    }
    put_date(&mut values, date_iso(shift_months(date, -2)), "p2m_taskid");
    put_date(
        &mut values,
        date_compact(shift_months(date, -2)),
        "p2m_taskid_day",
    );
    put_date(
        &mut values,
        date_iso(shift_months(date, -3)),
        "last3month_taskid",
    );
    put_date(
        &mut values,
        date_month(shift_months(date, -5)),
        "last5month",
    );
    put_date(
        &mut values,
        date_iso(shift_months(date, -6)),
        "last6month_taskid first6month_day",
    );
    put_date(
        &mut values,
        date_compact(shift_months(date, -6)),
        "p6month_day",
    );
    put_date(&mut values, date_month(shift_months(date, 3)), "nnntaskid");
    put_date(
        &mut values,
        date_iso(shift_months(date, 6)),
        "last6month_day",
    );
    put_date(
        &mut values,
        date_compact(shift_months(date, 6)),
        "last6monthday",
    );
    put_date(
        &mut values,
        date_compact(last_year),
        "lytaskday ytask_day predrateday",
    );
    put_date(&mut values, date_iso(last_year), "lytask_day ly_taskday");
    put_date(&mut values, date_month(last_year), "ytask_mon lytaskid");
    put_date(
        &mut values,
        date_iso(last_year)[..7].to_string(),
        "ly_taskmonth",
    );
    put_date(&mut values, date_year(last_year), "pyyyy");
    put_date(
        &mut values,
        date_month(shift_months(date, -24)),
        "l2ytaskday",
    );
    put_date(
        &mut values,
        date_iso(shift_months(yesterday, -12)),
        "ply_taskday",
    );
    put_date(
        &mut values,
        date_month(shift_months(yesterday, -12)),
        "plytaskid",
    );
    put_date(
        &mut values,
        date_compact(shift_months(tomorrow, -1)),
        "premonthday",
    );
    put_date(
        &mut values,
        date_compact(shift_months(tomorrow, -12)),
        "preyearday",
    );
    put_date(&mut values, date_iso(quarter), "q_taskid");
    put_date(&mut values, date_month(quarter), "q_taskidyyyymm");
    put_date(
        &mut values,
        (((date.month() as u8 - 1) / 3) + 1).to_string(),
        "quarter_num",
    );
    put_date(
        &mut values,
        date_iso(shift_months(quarter, 3) - time::Duration::days(1)),
        "q_lastdate",
    );
    put_date(
        &mut values,
        date_iso(shift_months(quarter, 3)),
        "xjd_firstday",
    );
    put_date(&mut values, date_iso(previous_quarter_end), "lq_lastdate");
    put_date(
        &mut values,
        date_month(previous_quarter_end),
        "lq_lastdate_ym",
    );
    put_date(
        &mut values,
        date_year(previous_quarter_end),
        "lq_lastdate_y",
    );
    values
}

#[cfg(test)]
pub(crate) fn expand_dates(sql: &str, selected: Option<&str>) -> CommandResult<String> {
    let date = super::parse_date(selected.unwrap_or_default())?;
    DateVariables::new(date).sql(sql)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn applied_dates_preserve_literals_and_non_date_variables() {
        let dates = DateVariables::new(Date::from_calendar_date(2026, Month::December, 8).unwrap());
        let mut filters =
            serde_json::json!({"range":["${pdtaskid}","${taskid}"], "raw":"{{x}} ${other}"});
        dates.expand_values(&mut filters).unwrap();
        assert_eq!(
            filters,
            serde_json::json!({"range":["20261207","20261208"], "raw":"{{x}} ${other}"})
        );
    }

    #[test]
    fn aliases_leap_day_year_boundaries_and_scripts() {
        let d = DateVariables::new(super::super::parse_date("2024-12-30").unwrap());
        assert_eq!(
            d.expand("${weeks} ${Monday} ${lastmonth_endday}", false)
                .unwrap(),
            "1 2024-12-30 2024-11-30"
        );
        let code = r#"url = f"https://host/${taskid}/{table}?day=${taskdate}"
d = {"task": "${pdtaskid}", "env": "${TOKEN}", "braces":"{{x.rows}}"}"#;
        let expanded = d.expand(code, true).unwrap();
        assert!(expanded.contains("/20241230/{table}?day=2024-12-30"));
        assert!(
            expanded.contains("20241229")
                && expanded.contains("${TOKEN}")
                && expanded.contains("{{x.rows}}")
        );
        assert_eq!(
            d.sql("/* @taskid=20240301 */ SELECT '${pd_taskid}'")
                .unwrap(),
            "/* @taskid=20240301 */ SELECT '2024-02-29'"
        );
        for bad in ["20260229", "123中文", "20261301"] {
            assert!(d.sql(&format!("-- @taskid={bad}\nSELECT 1")).is_err());
        }
        assert_eq!(
            d.expand("x/${yyyy}/${mm}/${taskid}.xlsx", false).unwrap(),
            "x/2024/12/20241230.xlsx"
        );
        assert!(d.expand("${typo}", false).is_err());
    }
}
