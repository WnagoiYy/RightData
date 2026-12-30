use super::super::{due_slot, local_time, schedule_interval};
use super::*;
use std::sync::{Mutex, MutexGuard, atomic::Ordering};

static ACTIVE: Mutex<Option<(PathBuf, Value)>> = Mutex::new(None);
fn active() -> MutexGuard<'static, Option<(PathBuf, Value)>> {
    ACTIVE.lock().unwrap_or_else(|e| e.into_inner())
}

pub(super) struct Running(());
impl Drop for Running {
    fn drop(&mut self) {
        *active() = None;
    }
}
pub(super) fn begin(root: &Path, job: &Value, request: &Value) -> Running {
    let mut guard = active();
    CANCEL.store(false, Ordering::Relaxed);
    let origin = if request["scheduled"] == true {
        "定时执行"
    } else if request["manual"] == true {
        "手动补数"
    } else {
        "主动执行"
    };
    let token = request["runId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    *guard = Some((
        root.to_owned(),
        json!({
            "runId":token,"id":job["id"],"name":job["name"],"table":job["table"],
            "origin":origin,"at":OffsetDateTime::now_utc().unix_timestamp(),
            "stage":"准备采集","day":"","stopping":false
        }),
    ));
    Running(())
}
pub(super) fn stage(day: &str, text: &str) {
    if let Some((_, task)) = active().as_mut() {
        task["day"] = json!(day);
        task["stage"] = json!(text);
    }
}
fn current(root: &Path) -> Value {
    active()
        .as_ref()
        .filter(|(path, _)| path == root)
        .map(|(_, task)| task.clone())
        .unwrap_or(Value::Null)
}
pub(super) fn conflict(root: &Path) -> crate::error::TransportError {
    let task = current(root);
    match task["name"].as_str() {
        Some(name) => invalid(format!("「{name}」正在采集，请在任务监控中查看")),
        None => invalid("采集通道正忙，请稍后重试"),
    }
}
pub(super) fn cancel(root: &Path, token: &str) -> Result<Value> {
    let mut guard = active();
    let Some((path, task)) = guard.as_mut() else {
        return Ok(Value::Null);
    };
    if path.as_path() != root || task["runId"] != token {
        return Err(invalid("运行任务已变化，请刷新任务监控"));
    }
    task["stopping"] = json!(true);
    CANCEL.store(true, Ordering::Relaxed);
    Ok(Value::Null)
}

// Only predict today's next scheduler check. Data readiness is decided at execution.
fn next(schedule: &Value, last: Option<i64>, now: OffsetDateTime) -> Option<i64> {
    if schedule["enabled"] != true {
        return None;
    }
    let local = local_time(now);
    let midnight = local
        .date()
        .midnight()
        .assume_offset(local.offset())
        .unix_timestamp();
    let until = midnight + 86400;
    let slot = due_slot(schedule, now).ok()?;
    if slot.is_some() && slot != last {
        return slot;
    }
    if string(schedule, "mode") != "daily-until-success"
        && string(schedule, "expression").is_empty()
    {
        if !string(schedule, "dailyAt").is_empty() {
            let minute = super::super::minute_of_day(string(schedule, "dailyAt")).ok()?;
            let at = midnight + minute * 60;
            return (at > now.unix_timestamp() && Some(at) != last).then_some(at);
        }
        let at = slot?.checked_add(schedule_interval(schedule))?;
        return (at < until).then_some(at);
    }
    let mut at = now.unix_timestamp() / 60 * 60 + 60;
    while at < until {
        let candidate = due_slot(schedule, OffsetDateTime::from_unix_timestamp(at).ok()?).ok()?;
        if candidate.is_some() && candidate != last {
            return candidate;
        }
        at += 60;
    }
    None
}
pub(super) fn snapshot(root: &Path, tab: &str) -> Result<Value> {
    let running = current(root);
    let mut result = json!({"running":running});
    if tab == "running" {
        return Ok(result);
    }
    let db = db(root)?;
    let now = OffsetDateTime::now_utc();
    if tab == "logs" {
        let local = local_time(now);
        let start = local
            .date()
            .midnight()
            .assume_offset(local.offset())
            .unix_timestamp();
        let mut stmt = db
            .prepare("SELECT body FROM logs WHERE ts>=? AND ts<? ORDER BY ts DESC,rowid DESC")
            .map_err(io_error)?;
        let rows = stmt
            .query_map(params![start, start + 86400], |row| row.get::<_, String>(0))
            .map_err(io_error)?;
        let logs = rows
            .map(|r| serde_json::from_str(&r.map_err(io_error)?).map_err(io_error))
            .collect::<Result<Vec<Value>>>()?;
        result["logs"] = Value::Array(logs);
    } else if tab == "waiting" {
        let mut stmt = db
            .prepare("SELECT body,slot FROM tasks ORDER BY rowid DESC")
            .map_err(io_error)?;
        let rows = stmt
            .query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?))
            })
            .map_err(io_error)?;
        let mut waiting = Vec::new();
        for row in rows {
            let (body, last) = row.map_err(io_error)?;
            let job: Value = serde_json::from_str(&body).map_err(io_error)?;
            if job["id"] == running["id"] || super::done_today(&db, super::string(&job, "id"), now)? {
                continue;
            }
            if let Some(at) = next(&job["schedule"], last, now) {
                waiting.push(
                    json!({"id":job["id"],"name":job["name"],"table":job["table"],"at":at,
                    "due":at<=now.unix_timestamp()}),
                );
            }
        }
        waiting.sort_by_key(|r| r["at"].as_i64());
        result["waiting"] = Value::Array(waiting);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scheduled_slots_and_monitor_scope() {
        let now = OffsetDateTime::from_unix_timestamp(86400 + 600).unwrap();
        let schedule = json!({"enabled":true,"mode":"daily-until-success","startAt":"08:00","endAt":"18:00","intervalMinutes":30});
        assert_eq!(next(&schedule, None, now), Some(86400));
        assert_eq!(next(&schedule, Some(86400), now), Some(88200));
        assert_eq!(next(&schedule, None, now + Duration::hours(11)), None);
        assert_eq!(next(&json!({"enabled":false}), None, now), None);
        assert_eq!(
            next(
                &json!({"enabled":true,"expression":"30 9 * * *"}),
                None,
                now
            ),
            Some(91800)
        );
        let root = Path::new("user1");
        let other = Path::new("user2");
        let run = begin(
            root,
            &json!({"id":"one","name":"日报"}),
            &json!({"runId":"new","scheduled":true}),
        );
        stage("20261220", "写入目标表");
        assert_eq!(current(root)["day"], "20261220");
        assert!(current(other).is_null());
        assert!(cancel(root, "old").is_err());
        assert!(cancel(other, "new").is_err());
        assert!(!CANCEL.load(Ordering::Relaxed));
        cancel(root, "new").unwrap();
        assert_eq!(current(root)["stopping"], true);
        drop(run);
        assert!(current(root).is_null());
        CANCEL.store(false, Ordering::Relaxed);
    }
}
