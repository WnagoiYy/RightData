use super::{AppState, DacpManager, DateVariables, Result, Value, invalid, json, string};
use std::{
    collections::{BTreeMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

const LIMIT: usize = 64 * 1024 * 1024;
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workbook_keeps_text_and_types() {
        use std::io::{Cursor, Read, Write};
        let input = include_bytes!("../../../test/client/fixtures/workflow-sources/sheet.xlsx");
        let mut original = zip::ZipArchive::new(Cursor::new(input)).unwrap();
        let mut output = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for n in 0..original.len() {
            let mut file = original.by_index(n).unwrap();
            if file.name() == "xl/worksheets/sheet2.xml" {
                let mut xml = String::new();
                file.read_to_string(&mut xml).unwrap();
                output
                    .start_file(file.name(), zip::write::SimpleFileOptions::default())
                    .unwrap();
                output
                    .write_all(xml.replace("贵阳", "00123\t贵阳,\n第二行").as_bytes())
                    .unwrap();
            } else {
                output.raw_copy_file(file).unwrap();
            }
        }
        let bytes = output.finish().unwrap().into_inner();
        let result = parse_xlsx(bytes, Some("明细".into()), 1).unwrap();
        assert_eq!(result["rows"][0]["城市"], "00123\t贵阳,\n第二行");
        assert_eq!(result["rows"][0]["数量"].as_f64(), Some(42.0));
        assert_eq!(result["rows"][0]["启用"], true);
    }
    #[tokio::test]
    async fn period_and_shape() {
        let calendar = DateVariables::new(super::super::super::parse_date("20240229").unwrap());
        let mut ctx = json!(calendar.script_values());
        ctx["env"] = json!({});
        let script=calendar.expand(r#"function main(ctx){return [{first:ctx.d_taskid,last:ctx.taskid_endday,month:ctx.month_id,day:'${taskid}',date:'${taskdate}'}]}"#,true).unwrap();
        let result = execute(None, script, ctx).await.unwrap();
        assert_eq!(
            result["rows"][0],
            json!({"first":"2024-02-01","last":"2024-02-29","month":"202402","day":"20240229","date":"2024-02-29"})
        );
        assert!(table(json!({"rows":[],"columns":["id","id"]})).is_err());
        assert!(table(json!({"rows":[],"columns":["id"]})).is_ok());
        assert!(table(json!({"rows":[{"id":{}}],"columns":["id"]})).is_err());
    }
    #[tokio::test]
    #[ignore = "requires authorized report service and local Python"]
    async fn live_report() {
        let ctx = json!({"taskdate":"2026-10-01","env":{
            "REPORT_URL":std::env::var("REPORT_URL").unwrap(),
            "REPORT_TOKEN":std::env::var("REPORT_TOKEN").unwrap(),
            "REPORT_CA_PEM":std::env::var("REPORT_CA_PEM").unwrap()
        }});
        for (path, code) in [
            (
                None,
                include_str!("../../src/features/data/examples/report.js"),
            ),
            (
                Some(std::env::var("RIGHTDATA_TEST_PYTHON").unwrap()),
                include_str!("../../src/features/data/examples/report.py"),
            ),
        ] {
            let result = execute(path, code.into(), ctx.clone()).await.unwrap();
            let count = result["rows"].as_array().unwrap().len();
            let cols = result["columns"].as_array().unwrap().len();
            println!("rows={count}, columns={cols}");
            assert!(count > 0 && cols > 0);
            if std::env::var("RD_IMPORT_FIXTURE").is_ok() {
                let root =
                    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/runtime");
                let date = crate::workflow::parse_date("20261001").unwrap();
                let mut req = json!({"job":{"name":"live","sources":[{"type":"script","script":code}],"sql":""}});
                let page = super::super::import::preview(&root, &req, date, result);
                assert_eq!(page["rows"].as_array().unwrap().len(), 100);
                req["cacheKey"] = page["cacheKey"].clone();
                let cached = super::super::import::cached(&root, &req, date).unwrap();
                let full = super::super::import::for_import(cached).unwrap();
                assert_eq!(full["rows"].as_array().unwrap().len(), count);
                let file = std::fs::File::create_new(root.join("dev-import-fixture.json")).unwrap();
                serde_json::to_writer(file, &full).unwrap();
                break;
            }
        }
    }
    async fn check(path: Option<String>, code: &str) {
        let ctx = json!({"taskid":"20261001","env":{"KEY":"test-key"}});
        let data = execute(path, code.into(), ctx).await.unwrap();
        assert_eq!(data["columns"], json!(["z", "a"]));
        assert_eq!(data["rows"][0], json!({"z":"20261001","a":"001"}));
    }
    #[tokio::test]
    async fn quickjs_rows() {
        for code in ["function main(){return []}", "function main(){return {columns:['id'],rows:[]}}"] {
            let data = execute(None, code.into(), json!({})).await.unwrap();
            assert_eq!(super::super::checked_script(data).unwrap_err().code, "development_script_empty");
        }
        let preview = execute(
            None,
            "function main(ctx){return [{flag:ctx.preview}]}".into(),
            json!({"preview":true}),
        )
        .await
        .unwrap();
        assert_eq!(preview["previewRead"], true);
        assert!(
            execute(
                None,
                "function main(){return {rows:[{id:1}],rowCount:123}}".into(),
                json!({})
            )
            .await
            .is_err()
        );
        check(None, r#"async function main(ctx){if(ctx.env.KEY!=="test-key")throw Error(); await sleep(1);return csv.parse("z,a\n"+ctx.taskid+",001")}"#).await;
        assert!(
            execute(
                None,
                "function main(){return [{a:1},{b:1}]}".into(),
                json!({})
            )
            .await
            .is_err()
        );
        let e = execute(
            None,
            "function main(ctx){throw Error(ctx.env.KEY)}".into(),
            json!({"env":{"KEY":"hidden-sample"}}),
        )
        .await
        .unwrap_err();
        assert!(!e.message.contains("hidden-sample"));
    }
    #[tokio::test]
    async fn python_rows() {
        let Ok(path) = std::env::var("RIGHTDATA_TEST_PYTHON") else {
            return;
        };
        check(Some(path), "def main(ctx):\n assert ctx['env']['KEY']=='test-key'\n return csv.parse('z,a\\n'+ctx['taskid']+',001')").await;
    }
}
type Vars = BTreeMap<String, String>;
pub(super) fn validate(src: &Value) -> Result<()> {
    if !matches!(string(src, "language"), "javascript" | "python")
        || string(src, "script").trim().is_empty()
    {
        return Err(invalid("请选择语言并填写采集脚本"));
    }
    if string(src, "script").len() > 512 * 1024 {
        return Err(invalid("脚本不能超过 512 KB"));
    }
    Ok(())
}

pub(super) async fn run(
    state: &AppState,
    manager: &DacpManager,
    root: &std::path::Path,
    job: &Value,
    src: &Value,
    calendar: &DateVariables,
    preview: bool,
) -> Result<Value> {
    validate(src)?;
    let mut vars = Vars::new();
    if let Some(names) = src["variables"].as_array().filter(|x| !x.is_empty()) {
        let saved = crate::environment::for_script(state, manager).await?;
        for name in names {
            let name = name.as_str().ok_or_else(|| invalid("环境变量名无效"))?;
            vars.insert(
                name.to_owned(),
                saved
                    .get(name)
                    .ok_or_else(|| invalid(format!("请在系统设置中配置环境变量 {name}")))?
                    .clone(),
            );
        }
    }
    let mut ctx = json!(calendar.script_values());
    ctx["taskmonth"] = ctx["month_id"].clone();
    ctx["taskname"] = job["name"].clone();
    ctx["preview"] = json!(preview);
    ctx["env"] = json!(vars);
    let runtime = if src["language"] == "python" {
        Some(super::super::configured_runtime(state, manager).await?)
    } else {
        None
    };
    if manager.scope(state).await? != root {
        return Err(invalid("登录用户已变更"));
    }
    execute(runtime, calendar.expand(string(src, "script"), true)?, ctx).await
}

fn table(mut result: Value) -> Result<Value> {
    if !result.is_object() {
        return Err(invalid("无效的脚本结果"));
    }
    let mut columns = result["columns"].take();
    let rows = result["rows"].take();
    let rows = rows
        .as_array()
        .ok_or_else(|| invalid("脚本应返回对象数组或 {columns, rows}"))?;
    if rows.len() > 100000 {
        return Err(invalid("脚本返回超过 10 万行"));
    }
    if columns.is_null() {
        columns = json!(
            rows.first()
                .and_then(Value::as_object)
                .map(|o| o.keys().collect::<Vec<_>>())
                .unwrap_or_default()
        );
    }
    let names = columns
        .as_array()
        .ok_or_else(|| invalid("columns 应为字段名数组"))?;
    let mut keys = HashSet::new();
    for name in names {
        if !name
            .as_str()
            .is_some_and(|k| !k.trim().is_empty() && keys.insert(k))
        {
            return Err(invalid("字段名为空或重复"));
        }
    }
    if rows.iter().any(|r| {
        !r.as_object().is_some_and(|o| {
            !o.is_empty()
                && o.len() == keys.len()
                && o.keys().all(|k| keys.contains(k.as_str()))
                && o.values().all(|v| !v.is_object() && !v.is_array())
        })
    }) {
        return Err(invalid("脚本返回的每行必须是字段一致的扁平对象"));
    }
    Ok(
        json!({"columns":columns,"rows":rows,"rowCount":rows.len(),"previewRead":result["previewRead"]==true}),
    )
}

fn parse_csv(text: &str, sep: &str) -> Result<Value> {
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(match sep {
            "" | "," => b',',
            "\t" => b'\t',
            ";" => b';',
            "|" => b'|',
            _ => return Err(invalid("CSV 分隔符无效")),
        })
        .from_reader(text.trim_start_matches('\u{feff}').as_bytes());
    let columns = reader.headers().map_err(super::io_error)?.clone();
    if columns.is_empty() {
        return Err(invalid("CSV 缺少表头"));
    }
    let mut rows = Vec::new();
    for row in reader.records() {
        let row = row.map_err(super::io_error)?;
        if rows.len() >= 100000 {
            return Err(invalid("CSV 超过 10 万行"));
        }
        rows.push(Value::Object(
            columns
                .iter()
                .zip(row.iter())
                .map(|(k, v)| (k.to_owned(), json!(v)))
                .collect(),
        ));
    }
    Ok(json!({"columns":columns.iter().collect::<Vec<_>>(),"rows":rows}))
}

fn parse_xlsx(bytes: Vec<u8>, sheet: Option<String>, header: u32) -> Result<Value> {
    use calamine::{Data, DataRef, Reader, Xlsx};
    use std::io::{Cursor, Read};
    let mut archive = zip::ZipArchive::new(Cursor::new(&bytes))
        .map_err(|_| invalid("下载结果不是 XLSX 工作簿"))?;
    // Streamed workbooks use ZIP data descriptors, so decompressed_size can be unknown.
    let mut remaining = 128 * 1024 * 1024u64;
    for i in 0..archive.len() {
        let member = archive
            .by_index(i)
            .map_err(|_| invalid("工作簿压缩结构无效"))?;
        let used = std::io::copy(&mut member.take(remaining + 1), &mut std::io::sink())
            .map_err(|_| invalid("工作簿解压失败"))?;
        remaining = remaining
            .checked_sub(used)
            .ok_or_else(|| invalid("XLSX 解压后超过 128 MB"))?;
    }
    drop(archive);
    let mut book = Xlsx::new(Cursor::new(bytes)).map_err(|_| invalid("工作簿格式无效"))?;
    let name = sheet
        .or_else(|| book.sheet_names().first().cloned())
        .ok_or_else(|| invalid("没有工作表"))?;
    let mut cells = book
        .worksheet_cells_reader(&name)
        .map_err(|_| invalid("工作表不存在或无法读取"))?;
    let mut columns = Vec::<String>::new();
    let mut seen = HashSet::new();
    let mut rows = Vec::<Value>::new();
    let mut previous = header;
    let mut size = 0usize;
    while let Some(cell) = cells
        .next_cell()
        .map_err(|_| invalid("无法读取工作表单元格"))?
    {
        let (r, c) = cell.get_position();
        if r < header || matches!(cell.get_value(), DataRef::Empty) {
            continue;
        }
        let c = c as usize;
        let data = Data::from(cell.get_value().clone());
        if r == header {
            let key = data.to_string();
            if c != columns.len() || key.trim().is_empty() || !seen.insert(key.clone()) {
                return Err(invalid("XLSX 表头包含空列或重复列名"));
            }
            size += key.len() + 4;
            columns.push(key);
            continue;
        }
        let key = columns
            .get(c)
            .ok_or_else(|| invalid("XLSX 数据超出表头范围，请检查 headerRow"))?;
        if r != previous {
            if rows.len() >= 100000 || (rows.len() + 1) * columns.len() > 2_000_000 {
                return Err(invalid("XLSX 超过 10 万行或 200 万个单元格"));
            }
            let row: serde_json::Map<String, Value> =
                columns.iter().map(|k| (k.clone(), Value::Null)).collect();
            size += columns.iter().map(|s| s.len() + 8).sum::<usize>();
            rows.push(Value::Object(row));
            previous = r;
        }
        let value = super::super::sources::cell_value(&data)?;
        size += value.as_str().map_or(0, str::len);
        if size > LIMIT {
            return Err(invalid("XLSX 解析结果超过 64 MB"));
        }
        rows.last_mut().unwrap()[key] = value;
    }
    if columns.is_empty() {
        return Err(invalid("XLSX 缺少表头"));
    }
    Ok(json!({"columns":columns,"rows":rows}))
}

async fn call(v: Value) -> Result<Value> {
    match v[0].as_str().unwrap_or_default() {
        "sleep" => {
            tokio::time::sleep(Duration::from_millis(
                v[1].as_u64()
                    .filter(|n| *n <= 60000)
                    .ok_or_else(|| invalid("等待时间应为 0 到 60000 毫秒"))?,
            ))
            .await;
            return Ok(Value::Null);
        }
        "csv" => {
            return parse_csv(
                v[1].as_str().ok_or_else(|| invalid("需要 CSV 文本"))?,
                v[2].as_str().unwrap_or(","),
            );
        }
        "get" | "post" | "download" | "xlsx" => {}
        _ => return Err(invalid("不支持的脚本方法")),
    }
    let url = reqwest::Url::parse(v[1].as_str().unwrap_or_default())
        .map_err(|_| invalid("HTTP 地址无效"))?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid("仅支持 HTTP(S) 地址"));
    }
    let opts = &v[3];
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(90));
    if let Some(pem) = opts["caPem"].as_str().filter(|s| !s.is_empty()) {
        // Password inputs may flatten pasted PEM lines.
        let body = pem
            .trim()
            .strip_prefix("-----BEGIN CERTIFICATE-----")
            .and_then(|s| s.strip_suffix("-----END CERTIFICATE-----"))
            .ok_or_else(|| invalid("需要 PEM 证书"))?;
        let pem = format!(
            "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n",
            body.split_whitespace().collect::<String>()
        );
        builder = builder.add_root_certificate(
            reqwest::Certificate::from_pem(pem.as_bytes())
                .map_err(|_| invalid("证书 PEM 格式无效"))?,
        );
    }
    let client = builder.build().map_err(|_| invalid("HTTP 初始化失败"))?;
    let mut request = if v[0] == "post" {
        client.post(url).json(&v[2])
    } else {
        client.get(url)
    };
    if let Some(headers) = opts["headers"].as_object() {
        for (name, value) in headers {
            request = request.header(
                name,
                value
                    .as_str()
                    .ok_or_else(|| invalid("请求头必须是字符串"))?,
            );
        }
    }
    let mut response = request.send().await.map_err(|e| {
        invalid(if e.is_timeout() {
            "HTTP 请求超时"
        } else {
            "HTTP 请求失败，请检查网络、证书及请求头"
        })
    })?;
    if !response.status().is_success() {
        return Err(invalid(format!("HTTP {}", response.status())));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| invalid("下载中断"))? {
        if bytes.len() + chunk.len() > LIMIT {
            return Err(invalid("响应超过 64 MB"));
        }
        bytes.extend_from_slice(&chunk);
    }
    if v[0] == "xlsx" {
        let sheet = opts["sheet"].as_str().map(str::to_owned);
        let header = opts
            .get("headerRow")
            .map_or(Some(1), Value::as_u64)
            .filter(|n| (1..=1048576).contains(n))
            .ok_or_else(|| invalid("表头行号无效"))?;
        return tokio::task::spawn_blocking(move || parse_xlsx(bytes, sheet, header as u32 - 1))
            .await
            .map_err(|_| invalid("XLSX 解析中断"))?;
    }
    if v[0] == "download" {
        return Ok(Value::String(
            String::from_utf8(bytes).map_err(|_| invalid("下载内容不是 UTF-8 文本"))?,
        ));
    }
    serde_json::from_slice(&bytes).map_err(|_| invalid("响应不是 JSON"))
}

async fn reply(v: Value) -> String {
    match call(v).await {
        Ok(value) => json!({"data":value}),
        Err(e) => json!({"error":e.message}),
    }
    .to_string()
}

struct Stop(Arc<AtomicBool>);
impl Drop for Stop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

async fn javascript(code: String, ctx: Value) -> Result<String> {
    use rquickjs::{CatchResultExt, Context, Function, Promise, Runtime};
    let handle = tokio::runtime::Handle::current();
    let stop = Stop(Arc::new(AtomicBool::new(false)));
    let cancelled = stop.0.clone();
    let result = tokio::task::spawn_blocking(move || {
        let rt = Runtime::new().map_err(super::io_error)?;
        rt.set_memory_limit(192 * 1024 * 1024);
        rt.set_max_stack_size(512 * 1024);
        let interrupt = cancelled.clone();
        rt.set_interrupt_handler(Some(Box::new(move || interrupt.load(Ordering::Relaxed))));
        let context = Context::full(&rt).map_err(super::io_error)?;
        context.with(|js| {
            let rpc = Function::new(js.clone(), move |arg: String| -> String {
                if cancelled.load(Ordering::Relaxed) {
                    return r#"{"error":"已停止"}"#.into();
                }
                handle.block_on(reply(serde_json::from_str(&arg).unwrap_or_default()))
            })
            .map_err(super::io_error)?;
            js.globals().set("__rpc", rpc).map_err(super::io_error)?;
            js.globals()
                .set("__input", ctx.to_string())
                .map_err(super::io_error)?;
            let program = format!(
                "{}\n{}\n{}",
                include_str!("development_bridge.js"),
                code,
                "Promise.resolve(main(ctx)).then(pack)"
            );
            js.eval::<Promise, _>(program)
                .and_then(|p| p.finish::<String>())
                .catch(&js)
                .map_err(|e| invalid(format!("QuickJS: {e}")))
        })
    })
    .await
    .map_err(|_| invalid("QuickJS 执行中断"))?;
    drop(stop);
    result
}

async fn python(path: String, code: String, ctx: Value) -> Result<String> {
    use std::process::Stdio;
    let mut command = tokio::process::Command::new(path);
    command
        .args([
            "-I",
            "-B",
            "-u",
            "-X",
            "utf8",
            "-c",
            include_str!("development_bridge.py"),
        ])
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command
        .spawn()
        .map_err(|_| invalid("无法启动 Python，请检查系统设置中的默认 Python 环境"))?;
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut send = json!({"ctx":ctx,"code":code}).to_string();
    loop {
        send.push('\n');
        input
            .write_all(send.as_bytes())
            .await
            .map_err(|_| invalid("Python 输入失败"))?;
        let mut line = String::new();
        (&mut output)
            .take(LIMIT as u64 + 1)
            .read_line(&mut line)
            .await
            .map_err(|_| invalid("Python 输出无效"))?;
        if line.len() > LIMIT || line.is_empty() {
            return Err(invalid("Python 输出为空或超过 64 MB"));
        }
        let mut msg: Value =
            serde_json::from_str(&line).map_err(|_| invalid("Python 返回格式无效"))?;
        if let Some(err) = msg["error"].as_str() {
            return Err(invalid(err.to_owned()));
        }
        if msg["call"].is_array() {
            send = reply(msg["call"].take()).await;
        } else {
            return Ok(line);
        }
    }
}

async fn execute(runtime: Option<String>, code: String, ctx: Value) -> Result<Value> {
    let vars = ctx["env"].clone();
    let result = tokio::time::timeout(Duration::from_secs(1800), async {
        let raw = match runtime {
            Some(path) => python(path, code, ctx).await?,
            None => javascript(code, ctx).await?,
        };
        if raw.len() > LIMIT {
            return Err(invalid("脚本输出超过 64 MB"));
        }
        table(serde_json::from_str(&raw).map_err(|_| invalid("脚本返回格式无效"))?)
    })
    .await
    .map_err(|_| invalid("采集脚本执行超时"))?;
    result.map_err(|mut e| {
        if let Some(vars) = vars.as_object() {
            for value in vars
                .values()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                e.message = e.message.replace(value, "***");
            }
        }
        e.message = e.message.chars().take(512).collect();
        e
    })
}
