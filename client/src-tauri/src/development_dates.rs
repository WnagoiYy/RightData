use super::*;

// Keep wall-clock values independent of the desktop time zone.
fn normalize(text: &str, timestamp: bool) -> Option<String> {
    let text = text.trim();
    if !text.is_ascii() {
        return None;
    }
    let compact = matches!(text.len(), 8 | 14) && text.bytes().all(|b| b.is_ascii_digit());
    let (date, clock) = if compact {
        (&text[..8], &text[8..])
    } else {
        let date = text.get(..10)?;
        let separator = date.as_bytes()[4];
        if !matches!(separator, b'/' | b'-') || date.as_bytes()[7] != separator {
            return None;
        }
        let clock = match text.as_bytes().get(10) {
            None => "",
            Some(b'T' | b' ') if text.len() > 11 => &text[11..],
            _ => return None,
        };
        (date, clock)
    };
    let date = super::super::parse_date(&date.replace('/', "-")).ok()?;
    if date.year() < 1 {
        return None;
    }
    let mut result = super::super::iso_date(date);
    if clock.is_empty() {
        if timestamp {
            result.push_str(" 00:00:00");
        }
        return Some(result);
    }
    let (h, m, s, fraction) = if compact {
        (&clock[..2], &clock[2..4], &clock[4..], "")
    } else {
        let (time, fraction) = clock.split_at(clock.find('.').unwrap_or(clock.len()));
        if !fraction.is_empty()
            && (!(2..=10).contains(&fraction.len())
                || !fraction[1..].bytes().all(|b| b.is_ascii_digit()))
        {
            return None;
        }
        let mut parts = time.split(':');
        let h = parts.next()?;
        let m = parts.next()?;
        let s = parts.next().unwrap_or("00");
        if parts.next().is_some() {
            return None;
        }
        (h, m, s, fraction)
    };
    if [h, m, s]
        .iter()
        .any(|p| p.len() != 2 || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    time::Time::from_hms(h.parse().ok()?, m.parse().ok()?, s.parse().ok()?).ok()?;
    if timestamp {
        result.push_str(&format!(" {h}:{m}:{s}{fraction}"));
    }
    Some(result)
}

pub(super) fn convert(data: &mut Value, fields: &[Value]) -> Result<()> {
    let rows = data["rows"]
        .as_array_mut()
        .ok_or_else(|| invalid("无效记录"))?;
    for field in fields {
        let timestamp = match string(field, "dataType").to_ascii_uppercase().as_str() {
            "DATE" => false,
            "TIMESTAMP" => true,
            _ => continue,
        };
        let name = string(field, "name");
        let mut errors = 0;
        let mut example = String::new();
        for row in &mut *rows {
            let Some(cell) = row.get_mut(name) else {
                continue;
            };
            if cell.is_null() {
                continue;
            }
            let text = match &*cell {
                Value::String(s) => std::borrow::Cow::Borrowed(s.trim()),
                Value::Number(n) if n.is_f64() && n.as_f64().is_some_and(|x| x.fract() == 0.0) => {
                    std::borrow::Cow::Owned(format!("{:.0}", n.as_f64().unwrap()))
                }
                v => std::borrow::Cow::Owned(v.to_string()),
            };
            if text.is_empty() {
                *cell = Value::Null;
            } else if let Some(value) = normalize(&text, timestamp) {
                *cell = Value::String(value);
            } else {
                errors += 1;
                if errors == 1 {
                    example = text.chars().take(48).collect();
                }
            }
        }
        if errors > 0 {
            return Err(invalid(format!(
                "字段「{name}」有 {errors} 个无效日期，例如 {example}"
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn converts_by_target_after_mapping() {
        let schema = json!({"fields":[{"name":"日期","dataType":"DATE"},{"name":"时间","dataType":"TIMESTAMP"},{"name":"编号","dataType":"BIGINT"}]});
        let mut data = json!({"columns":["x","y","z"],"rows":[{"x":20240229,"y":"20261220153045","z":20261220},{"x":"2026/12/20","y":20261220.0,"z":3},{"x":null,"y":"2026-10-10 10:12:23.123","z":4}]});
        align_columns(&mut data, &json!({}), &schema).unwrap();
        assert_eq!(
            data["rows"][0],
            json!({"日期":"2024-02-29","时间":"2026-12-20 15:30:45","编号":20261220})
        );
        assert_eq!(data["rows"][1]["时间"], "2026-12-20 00:00:00");
        assert_eq!(data["rows"][1]["日期"], "2026-12-20");
        assert_eq!(data["rows"][2]["时间"], "2026-10-10 10:12:23.123");
        assert!(data["rows"][2]["日期"].is_null());
        assert!(normalize("20261220250000", true).is_none());
        let mut bad = json!({"columns":["x","y","z"],"rows":[{"x":"20260229","y":null,"z":1},{"x":20261301,"y":null,"z":2}]});
        assert!(
            align_columns(&mut bad, &json!({}), &schema)
                .unwrap_err()
                .message
                .contains("字段「日期」有 2 个无效日期，例如 20260229")
        );
    }
}
