use super::*;
use std::sync::Mutex;
use std::time::{Duration as StdDuration, Instant};

// A single bounded, user-scoped snapshot. Never put result values into saved tasks.
struct Snapshot {
    key: String,
    root: PathBuf,
    fingerprint: Vec<u8>,
    created: Instant,
    data: Value,
}
static CACHE: Mutex<Option<Snapshot>> = Mutex::new(None);
const TTL: StdDuration = StdDuration::from_secs(900);

fn fingerprint(job: &Value, day: time::Date) -> Vec<u8> {
    Sha256::digest(json!([day.to_string(), job["name"], job["sources"], job["sql"]]).to_string())
        .to_vec()
}

pub(super) fn clear(key: &str) {
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if cache.as_ref().is_some_and(|v| v.key == key) {
        *cache = None;
    }
}

pub(super) fn cached(root: &Path, request: &Value, day: time::Date) -> Option<Value> {
    let cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache
        .as_ref()
        .filter(|v| {
            v.root == root
                && v.key == string(request, "cacheKey")
                && v.created.elapsed() < TTL
                && v.fingerprint == fingerprint(&request["job"], day)
        })
        .map(|v| v.data.clone())
}

pub(super) fn preview(root: &Path, request: &Value, day: time::Date, mut data: Value) -> Value {
    let job = &request["job"];
    let complete = string(job, "sql").trim().is_empty()
        && job["sources"].as_array().is_some_and(|s| {
            !s.is_empty()
                && s.iter().all(|src| match string(src, "type") {
                    "script" => data["previewRead"] != true,
                    "dacp" => request["listagg"] == true,
                    _ => false,
                })
        });
    if complete {
        let preview_rows: Vec<_> = data["rows"]
            .as_array()
            .into_iter()
            .flatten()
            .take(100)
            .cloned()
            .collect();
        let key = uuid::Uuid::new_v4().to_string();
        let output = json!({"cacheKey":key,"columns":data["columns"],"rowCount":data["rowCount"],"rows":preview_rows});
        *CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some(Snapshot {
            key: key.clone(),
            root: root.to_owned(),
            fingerprint: fingerprint(job, day),
            created: Instant::now(),
            data,
        });
        tokio::spawn(async move {
            tokio::time::sleep(TTL).await;
            clear(&key)
        });
        return output;
    }
    if let Some(rows) = data["rows"].as_array_mut() {
        rows.truncate(100)
    }
    data
}

pub(super) fn for_import(mut data: Value) -> Result<Value> {
    let columns = data["columns"].clone();
    let cols = columns
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(|| invalid("未取得可导入的字段"))?;
    let keys = cols
        .iter()
        .map(|v| v.as_str().ok_or_else(|| invalid("字段名无效")))
        .collect::<Result<Vec<_>>>()?;
    if keys.iter().collect::<HashSet<_>>().len() != keys.len() {
        return Err(invalid("查询结果包含重名字段"));
    }
    let mut rows = data["rows"].take();
    let count = rows
        .as_array()
        .ok_or_else(|| invalid("缺少完整结果"))?
        .len();
    if data["rowCount"].as_u64() != Some(count as u64) || data["truncated"] == true {
        return Err(invalid("结果行数不完整，已停止导入"));
    }
    for row in rows.as_array_mut().unwrap() {
        let obj = row.as_object_mut().ok_or_else(|| invalid("无效数据行"))?;
        let mut values = Vec::with_capacity(keys.len());
        for key in &keys {
            let mut value = obj.remove(*key).ok_or_else(|| invalid("结果缺少字段"))?;
            if let Value::Number(n) = &value
                && (n.is_i64() || n.is_u64())
            {
                value = json!(n.to_string());
            }
            values.push(value);
        }
        *row = Value::Array(values);
    }
    data["rows"] = rows;
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn preview_is_not_an_import_batch() {
        let date = crate::workflow::parse_date("20261001").unwrap();
        let root = Path::new("account1");
        let mut request = json!({"job":{"sources":[{"type":"script","script":"function main(){return []}"}],"sql":""}});
        let rows = (0..12341).map(|n| json!({"id":n})).collect::<Vec<_>>();
        let data = json!({"columns":["id"],"rowCount":rows.len(),"rows":rows});
        let page = preview(root, &request, date, data);
        assert_eq!(page["rows"].as_array().unwrap().len(), 100);
        assert!(for_import(page.clone()).is_err());
        request["cacheKey"] = page["cacheKey"].clone();
        let full = for_import(cached(root, &request, date).unwrap()).unwrap();
        assert_eq!(full["rows"][12340][0], "12340");
        assert!(cached(Path::new("account2"), &request, date).is_none());
        assert!(cached(root, &request, date.next_day().unwrap()).is_none());
        request["job"]["sources"][0]["type"] = json!("dacp");
        assert!(cached(root, &request, date).is_none());
        assert!(
            preview(root, &request, date, json!({"columns":["id"],"rows":[]}))
                .get("cacheKey")
                .is_none()
        );
        clear(string(&page, "cacheKey"));
    }
}
