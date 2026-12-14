use super::catalog::invalid;
use crate::{dacp::DacpManager, error::Result, transport::AppState, workflow};
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};

fn selected<'a>(items: &'a [Value], args: &Value) -> Result<&'a Value> {
    let mut matches =
        items.iter().filter(
            |item| match (args["id"].as_str(), args["flowName"].as_str()) {
                (Some(id), None) if !id.is_empty() => item["id"] == id,
                (None, Some(name)) if !name.trim().is_empty() => item["name"] == name.trim(),
                _ => false,
            },
        );
    let item = matches
        .next()
        .ok_or_else(|| invalid("未找到流程，请核对名称和所属位置"))?;
    if matches.next().is_some() {
        return Err(invalid("存在同名流程，请在流程开发中确认目标"));
    }
    Ok(item)
}

fn daily_flow(args: &Value) -> Result<Value> {
    for key in [
        "name",
        "sql",
        "readinessSql",
        "readinessField",
        "dsName",
        "dsSchema",
        "datasetId",
        "table",
    ] {
        if args[key].as_str().is_none_or(|s| s.trim().is_empty()) {
            return Err(invalid(format!("每日导入缺少参数 {key}")));
        }
    }
    let mut dacp = json!({"dsName":args["dsName"],"dsSchema":args["dsSchema"]});
    for key in ["teamName", "queueName"] {
        if let Some(value) = args.get(key) {
            dacp[key] = value.clone();
        }
    }
    let condition = json!({"mode":"gate","field":args["readinessField"],"op":"eq","value":args["expected"].as_str().unwrap_or("${taskid}")});
    let target = json!({"datasetId":args["datasetId"],"table":args["table"],"mode":"append"});
    let steps = [
        ("start", "start", "开始", json!({})),
        (
            "period",
            "source",
            "查询源表账期",
            json!({"sql":args["readinessSql"]}),
        ),
        ("check", "condition", "核对源表账期", condition),
        ("source", "source", "DACP 查询", json!({"sql":args["sql"]})),
        ("write", "write", "写入业务数据库", target),
        ("end", "end", "结束", json!({})),
    ];
    let nodes: Vec<_> = steps
        .iter()
        .enumerate()
        .map(|(i, (id, kind, label, config))| {
            json!({
                "id":id,"type":"workflow","position":{"x":60+i*285,"y":120},
                "data":{"kind":kind,"label":label,"config":config}
            })
        })
        .collect();
    let edges: Vec<_> = steps
        .windows(2)
        .map(|pair| {
            json!({
                "id":format!("{}-{}",pair[0].0,pair[1].0),"source":pair[0].0,"target":pair[1].0
            })
        })
        .collect();
    Ok(
        json!({"flowVersion":1,"dacp":dacp,"nodes":nodes,"edges":edges,"writeMode":"append","uploadPolicy":"manual",
            "schedule":{"enabled":true,"mode":"daily-until-success","startAt":"09:00","endAt":"23:00",
                "intervalMinutes":60,"timezone":"Asia/Shanghai","dateOffsetDays":-1}
        }),
    )
}

pub(super) async fn execute(
    app: &AppHandle,
    generation: u64,
    action: &str,
    args: &Value,
) -> Result<Value> {
    let state = app.state::<AppState>();
    let manager = app.state::<DacpManager>();
    let scope = match (action, args["action"].as_str(), args["scope"].as_str()) {
        ("desktop/list-flows", _, Some("cloud"))
        | ("desktop/transfer-flow", Some("download"), _) => "cloud",
        ("desktop/list-flows", _, Some(scope)) if scope != "local" => {
            return Err(invalid("请选择 local 或 cloud"));
        }
        _ => "local",
    };
    let jobs = workflow::list(&state, &manager, scope).await?;
    let items = jobs["items"]
        .as_array()
        .ok_or_else(|| invalid("无法读取流程列表"))?;
    if state.mcp_generation().await? != generation {
        return Err(invalid("登录账号已切换，请重新发起操作"));
    }
    match action {
        "desktop/list-flows" => Ok(jobs),
        "desktop/save-flow" | "desktop/create-daily-flow" => {
            let name = args["name"].as_str().unwrap_or_default().trim();
            if name.is_empty() {
                return Err(invalid("请输入流程名称"));
            }
            if items
                .iter()
                .any(|item| item["name"] == name && item["id"] != args["id"])
            {
                return Err(invalid("已有同名流程，请选择其他名称或指定要编辑的流程"));
            }
            let daily = action == "desktop/create-daily-flow";
            let flow = if daily {
                daily_flow(args)?
            } else {
                args["flow"].clone()
            };
            let job = json!({"id":args.get("id"),"name":name,"flow":flow,"enabled":daily && args["enabled"]==true,
                "source":args["source"].as_str().unwrap_or(if daily{"DACP"}else{""}),"table":args["table"].as_str().unwrap_or("")});
            workflow::save(&state, &manager, job).await
        }
        "desktop/transfer-flow" if args["action"] == "import" => {
            workflow::transfer(
                &state,
                &manager,
                json!({"action":"import","text":args["text"]}),
            )
            .await
        }
        _ => {
            let job = selected(items, args)?;
            let id = job["id"].as_str().ok_or_else(|| invalid("无法识别流程"))?;
            match action {
                "desktop/delete-flow" => workflow::delete(&state, &manager, id).await,
                "desktop/run-flow" => {
                    workflow::run(
                        &state,
                        &manager,
                        json!({"jobId":id,"date":args.get("businessDate")}),
                    )
                    .await
                }
                "desktop/flow-runs" => workflow::logs(&state, &manager, id).await,
                "desktop/transfer-flow" => {
                    workflow::transfer(&state, &manager, json!({"action":args["action"],"id":id}))
                        .await
                }
                "desktop/enable-flow" => {
                    let mut updated = job.clone();
                    updated["enabled"] = args["enabled"].clone();
                    if args["enabled"] == true {
                        if !updated["flow"]["schedule"].is_object() {
                            return Err(invalid("请先为流程设置调度时间"));
                        }
                        updated["flow"]["schedule"]["enabled"] = json!(true);
                    }
                    workflow::save(&state, &manager, updated).await
                }
                _ => Err(invalid("未知流程操作")),
            }
        }
    }
}
