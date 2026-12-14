use super::catalog::{Tool, invalid};
use crate::dacp::{DacpManager, credential_status};
use crate::error::Result;
use crate::transport::AppState;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};

fn identifier(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|name| {
            !name.is_empty()
                && name.len() <= 128
                && name.chars().all(|ch| ch.is_alphanumeric() || ch == '_')
        })
        .ok_or_else(|| invalid("库、表和字段名只能使用字母、数字与下划线"))
}

fn table_query(args: &Value) -> Result<(String, u64)> {
    let schema = identifier(&args["dsSchema"])?;
    let table = identifier(&args["table"])?;
    let columns = args["fields"]
        .as_array()
        .ok_or_else(|| invalid("请选择查询字段"))?;
    if columns.is_empty() || columns.len() > 128 {
        return Err(invalid("请选择 1 到 128 个字段"));
    }
    let names = columns
        .iter()
        .map(|c| identifier(c).map(|name| format!("\"{name}\"")))
        .collect::<Result<Vec<_>>>()?
        .join(", ");
    let limit = args["limit"].as_u64().unwrap_or(100);
    if !(1..=1000).contains(&limit) {
        return Err(invalid("DACP 查询行数范围为 1 到 1000"));
    }
    Ok((
        format!("SELECT {names} FROM \"{schema}\".\"{table}\" LIMIT {limit}"),
        limit,
    ))
}

pub(super) async fn execute(
    app: &AppHandle,
    state: &AppState,
    generation: u64,
    tool: &Tool,
    args: &Value,
) -> Result<Value> {
    let manager = app.state::<DacpManager>();
    if tool.path == "desktop/dacp-status" {
        return Ok(json!(credential_status(state, &manager).await?));
    }
    let (sql, limit) = table_query(args)?;
    let credential = manager.load_credential(state).await?;
    if state.mcp_generation().await? != generation {
        return Err(invalid("登录用户已变化"));
    }
    let body = json!({"dsName":args["dsName"],"dsSchema":args["dsSchema"],"env":"prod","runEnv":"METADBS",
        "queueName":args["queueName"].as_str().unwrap_or(""),"teamName":args["teamName"].as_str().unwrap_or(""),"limit":limit,
        "dimcode":"","isExplain":false,"hasRemote":"false"});
    crate::dacp_rows::fetch(&credential, body, sql).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constructs_only_a_bounded_table_projection() {
        let mut args = json!({"dsSchema":"public","table":"sales","fields":["地区","amount"]});
        assert_eq!(
            table_query(&args).unwrap(),
            (
                "SELECT \"地区\", \"amount\" FROM \"public\".\"sales\" LIMIT 100".into(),
                100
            )
        );
        args["limit"] = json!(1001);
        assert!(table_query(&args).is_err());
        args["limit"] = json!(1);
        args["fields"] = json!(["total(amount)"]);
        assert!(table_query(&args).is_err());
    }
}
