//! The SQL process owns one in-memory database and exits after each request.
use super::{Result, invalid, string};
use libloading::Library;
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString, c_char, c_void},
    path::Path,
    ptr,
};

type Handle = *mut c_void;
#[repr(C)]
struct QueryResult {
    columns: usize,
    rows: usize,
    changed: usize,
    data: Handle,
    error: *mut c_char,
    internal: Handle,
}
type Destroy = unsafe extern "C" fn(*mut QueryResult);
struct Output(QueryResult, Destroy);
impl Drop for Output {
    fn drop(&mut self) {
        unsafe { (self.1)(&mut self.0) }
    }
}

struct Engine {
    lib: Library,
    db: Handle,
    conn: Handle,
}
macro_rules! sym {
 ($lib:expr,$name:ident,($($arg:ty),*) $(-> $ret:ty)?)=>{*$lib.get::<unsafe extern "C" fn($($arg),*) $(-> $ret)?>(concat!(stringify!($name),"\0").as_bytes()).map_err(|_|invalid(concat!("DuckDB 缺少接口 ",stringify!($name))))?};
}
fn literal(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}
impl Engine {
    fn open(path: &Path) -> Result<Self> {
        super::components::verify_core(path)?;
        unsafe {
            let lib = Library::new(path).map_err(|e| invalid(e.to_string()))?;
            let open = sym!(lib,duckdb_open,(*const c_char,*mut Handle)->u32);
            let connect = sym!(lib,duckdb_connect,(Handle,*mut Handle)->u32);
            let mut engine = Self {
                lib,
                db: ptr::null_mut(),
                conn: ptr::null_mut(),
            };
            if open(ptr::null(), &mut engine.db) != 0 || connect(engine.db, &mut engine.conn) != 0 {
                return Err(invalid("无法启动内存 DuckDB"));
            }
            Ok(engine)
        }
    }
    fn query(&self, sql: &str, single: bool) -> Result<Value> {
        let text = CString::new(sql).map_err(|_| invalid("SQL 含空字符"))?;
        unsafe {
            if single {
                let extract = sym!(self.lib,duckdb_extract_statements,(Handle,*const c_char,*mut Handle)->usize);
                let destroy = sym!(self.lib, duckdb_destroy_extracted, (*mut Handle));
                let mut parts = ptr::null_mut();
                let n = extract(self.conn, text.as_ptr(), &mut parts);
                destroy(&mut parts);
                if n != 1 {
                    return Err(invalid("请执行一条有效的 SELECT 或 WITH 查询"));
                }
            }
            let run = sym!(self.lib,duckdb_query,(Handle,*const c_char,*mut QueryResult)->u32);
            let mut out = Output(
                std::mem::zeroed(),
                sym!(self.lib, duckdb_destroy_result, (*mut QueryResult)),
            );
            let r = &mut out.0;
            if run(self.conn, text.as_ptr(), r) != 0 {
                let error = sym!(self.lib,duckdb_result_error,(*mut QueryResult)->*const c_char);
                let msg = error(r);
                return Err(invalid(if msg.is_null() {
                    "SQL 执行失败".to_owned()
                } else {
                    CStr::from_ptr(msg).to_string_lossy().into_owned()
                }));
            }
            if !single {
                return Ok(Value::Null);
            }
            let col_count = sym!(self.lib,duckdb_column_count,(*mut QueryResult)->usize);
            let row_count = sym!(self.lib,duckdb_row_count,(*mut QueryResult)->usize);
            let name = sym!(self.lib,duckdb_column_name,(*mut QueryResult,usize)->*const c_char);
            let value =
                sym!(self.lib,duckdb_value_varchar,(*mut QueryResult,usize,usize)->*mut c_char);
            let free = sym!(self.lib, duckdb_free, (Handle));
            let names: Vec<_> = (0..col_count(r))
                .map(|i| CStr::from_ptr(name(r, i)).to_string_lossy().into_owned())
                .collect();
            let n = row_count(r);
            if n > 100000 {
                return Err(invalid(
                    "结果超过 10 万行，请按账期拆分或先聚合，未写入部分数据",
                ));
            }
            let mut rows = Vec::with_capacity(n);
            for i in 0..n {
                let mut row = serde_json::Map::new();
                for (j, k) in names.iter().enumerate() {
                    let v = value(r, j, i);
                    let data = if v.is_null() {
                        Value::Null
                    } else {
                        let s = CStr::from_ptr(v).to_string_lossy().into_owned();
                        free(v.cast());
                        Value::String(s)
                    };
                    row.insert(k.clone(), data);
                }
                rows.push(Value::Object(row));
            }
            let mut result = json!({"columns":names,"rowCount":n});
            result["rows"] = Value::Array(rows);
            Ok(result)
        }
    }
}
impl Drop for Engine {
    fn drop(&mut self) {
        unsafe {
            for (ptr, name) in [
                (&mut self.conn, b"duckdb_disconnect\0".as_slice()),
                (&mut self.db, b"duckdb_close\0".as_slice()),
            ] {
                if !ptr.is_null() {
                    if let Ok(close) = self.lib.get::<unsafe extern "C" fn(*mut Handle)>(name) {
                        close(ptr)
                    }
                }
            }
        }
    }
}

pub(super) fn execute(input: &Value) -> Result<Value> {
    let root = Path::new(string(input, "root"));
    let engine = Engine::open(&root.join(super::components::LIB))?;
    engine.query("SET threads=2; SET memory_limit='512MB'; SET autoinstall_known_extensions=false; SET autoload_known_extensions=false; SET enable_progress_bar=false",false)?;
    let mut loaded = vec![];
    let folder = root.join("extensions");
    if folder.is_dir() {
        for file in std::fs::read_dir(&folder).map_err(super::io_error)? {
            let path = file.map_err(super::io_error)?.path();
            if path.extension().is_some_and(|s| s == "duckdb_extension") {
                let file = path.to_string_lossy();
                engine.query(&format!("LOAD {}", literal(&file)), false)?;
                loaded.push(path.file_name().unwrap().to_string_lossy().into_owned());
            }
        }
    }
    if input["probe"] == true {
        return Ok(json!({"loaded":loaded,"version":super::components::VERSION,"path":root}));
    }
    let temp = Path::new(string(input, "temp"));
    engine.query(
        &format!("SET temp_directory={}", literal(&temp.to_string_lossy())),
        false,
    )?;
    for source in input["sources"].as_array().into_iter().flatten() {
        let alias = string(source, "alias");
        if alias.is_empty() || !alias.chars().all(|c| c.is_alphanumeric() || c == '_') {
            return Err(invalid("数据源别名仅支持文字、数字和下划线"));
        }
        if source["rows"].as_array().is_some_and(Vec::is_empty) {
            let fields = source["columns"]
                .as_array()
                .filter(|v| !v.is_empty())
                .ok_or_else(|| invalid(format!("{alias}：合并 SQL 需要空数据源的列名")))?;
            let ddl = fields
                .iter()
                .map(|field| {
                    format!(
                        "{} VARCHAR",
                        crate::workflow_sql::identifier(field.as_str().unwrap_or(""))
                    )
                })
                .collect::<Vec<_>>()
                .join(",");
            engine.query(&format!("CREATE TEMP TABLE \"{alias}\" ({ddl})"), false)?;
            continue;
        }
        let path = temp.join(format!("{alias}.json"));
        let f = std::fs::File::create(&path).map_err(super::io_error)?;
        serde_json::to_writer(std::io::BufWriter::new(f), &source["rows"])
            .map_err(super::io_error)?;
        engine.query(&format!("CREATE TEMP TABLE \"{alias}\" AS SELECT * FROM read_json_auto({},format='array',convert_strings_to_integers=false,sample_size=-1)",literal(&path.to_string_lossy())),false)?;
    }
    let sql = string(input, "sql").trim().trim_end_matches(';');
    let limit = if input["check"] == true {
        2
    } else if input["preview"] == true {
        100
    } else {
        100001
    };
    engine.query(
        &format!("SELECT * FROM (\n{sql}\n) AS rd_query LIMIT {limit}"),
        true,
    )
}
pub(crate) fn worker() {
    let result = serde_json::from_reader::<_, Value>(std::io::stdin().lock())
        .map_err(super::io_error)
        .and_then(|v| execute(&v));
    let mut output = std::io::stdout().lock();
    let _ = serde_json::to_writer(&mut output, &result);
}
