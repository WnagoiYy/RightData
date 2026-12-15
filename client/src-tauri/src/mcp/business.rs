use super::catalog::{Access, Tool, invalid};
use crate::error::{Result, TransportError};
use crate::transport::{AppState, build_api_url, parse_api_response};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::StreamExt;
use reqwest::Method;
use serde_json::{Value, json};
use std::time::Duration;
use zeroize::Zeroizing;

pub struct Business {
    client: crate::transport::ApiClient,
    base: String,
    token: Zeroizing<String>,
}
impl Business {
    pub async fn connect(state: &AppState, generation: u64) -> Result<Self> {
        let (client, base, token) = state.mcp_connection(generation).await?;
        Ok(Self {
            client,
            base,
            token,
        })
    }
    async fn data(&self, request: reqwest::RequestBuilder) -> Result<Value> {
        let response = request
            .bearer_auth(self.token.as_str())
            .timeout(Duration::from_secs(90))
            .send()
            .await
            .map_err(TransportError::from_reqwest)?;
        let envelope = parse_api_response(response).await?.data;
        if envelope["code"] != "ok" {
            return Err(invalid("业务服务返回了无效响应"));
        }
        Ok(envelope["data"].clone())
    }
    pub async fn access(
        &self,
        include_resources: bool,
        resource_id: Option<&str>,
    ) -> Result<Access> {
        let path = if include_resources {
            "/api/v1/menus?includePermissions=true"
        } else {
            "/api/v1/menus?includePermissions=true&systemOnly=true"
        };
        let mut url = build_api_url(&self.base, path, &Default::default())?;
        if let Some(id) = resource_id {
            url.query_pairs_mut().append_pair("resourceId", id);
        }
        let access: Access = serde_json::from_value(self.data(self.client.get(url)).await?)
            .map_err(|_| invalid("服务端未提供 MCP 菜单目录，请更新服务端"))?;
        if !access.has_page("mcp") {
            return Err(TransportError::server(
                403,
                "page_not_allowed",
                "没有 MCP管理 菜单权限",
                None,
            ));
        }
        Ok(access)
    }
    pub async fn resolve_args(&self, tool: &Tool, args: &mut Value, access: &Access) -> Result<()> {
        if tool.optional.iter().any(|key| key == "datasetName") {
            match (args.get("datasetName"), args.get("datasetId")) {
                (Some(name), None) => {
                    let url = build_api_url(&self.base, "/api/v1/datasets", &Default::default())?;
                    let data = self.data(self.client.get(url)).await?;
                    let name = name.as_str().unwrap_or_default().trim();
                    let mut matches = data["datasets"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|dataset| dataset["name"].as_str() == Some(name));
                    let id = matches
                        .next()
                        .and_then(|dataset| dataset["id"].as_str())
                        .ok_or_else(|| invalid("当前账号找不到这个数据库名称，请查看可用数据集"))?;
                    if matches.next().is_some() {
                        return Err(invalid("有多个同名数据库，请先在连接管理中确认目标"));
                    }
                    args.as_object_mut().unwrap().remove("datasetName");
                    args["datasetId"] = json!(id);
                }
                (None, Some(id)) if id.as_str().is_some_and(|s| !s.trim().is_empty()) => (),
                _ => return Err(invalid("请指定一个数据库名称或数据集编号")),
            }
        }
        if tool.optional.iter().any(|k| k == "resourceName") {
            let name = args.as_object_mut().and_then(|a| a.remove("resourceName"));
            if let Some(name) = name {
                if args.get("id").is_some() {
                    return Err(invalid("请选择业务名称或编号中的一种"));
                }
                args["id"] = json!(access.resolve_resource(
                    name.as_str().unwrap_or_default(),
                    tool.name == "export_report"
                )?);
            }
            if args["id"].as_str().is_none_or(str::is_empty) {
                return Err(invalid("请提供报表名称或菜单路径"));
            }
            access.check_object(tool, args)?;
        }
        if tool.name == "export_report" {
            if args.get("version").is_none() {
                let view = super::catalog::TOOLS
                    .iter()
                    .find(|t| t.name == "describe_resource")
                    .unwrap();
                let definition = self
                    .execute(view, &json!({"id":args["id"]}), access)
                    .await?;
                args["version"] = definition
                    .get("version")
                    .filter(|v| v.is_u64())
                    .cloned()
                    .ok_or_else(|| invalid("无法读取当前报表版本"))?;
            }
            if args.get("operationId").is_none() {
                args["operationId"] = json!(uuid::Uuid::new_v4().to_string());
            }
        }
        Ok(())
    }
    async fn named_reports(&self, name: &str) -> Result<Vec<Value>> {
        let url = build_api_url(&self.base, "/api/v1/configs", &Default::default())?;
        let data = self
            .data(
                self.client
                    .get(url)
                    .query(&[("kind", "report"), ("name", name)]),
            )
            .await?;
        let items = data["items"]
            .as_array()
            .ok_or_else(|| invalid("无法读取报表配置列表"))?;
        Ok(items
            .iter()
            .filter(|v| v["name"] == name)
            .cloned()
            .collect())
    }
    pub async fn copy_report(
        &self,
        args: &Value,
        state: &AppState,
        generation: u64,
    ) -> Result<Value> {
        let source = args["sourceName"].as_str().unwrap_or_default().trim();
        let new = args["newName"].as_str().unwrap_or_default().trim();
        if source.is_empty() || new.is_empty() || new.chars().count() > 200 {
            return Err(invalid("请提供原报表名称和有效的新名称"));
        }
        let mut matches = self.named_reports(source).await?;
        if let Some(owner) = args["sourceOwner"].as_str() {
            matches.retain(|v| v["ownerName"] == owner);
        }
        let original = match matches.as_slice() {
            [item] => item,
            [] => return Err(invalid("未找到原报表，请先按名称搜索报表配置")),
            _ => return Err(invalid("原报表重名，请按创建人选择来源")),
        };
        if !self.named_reports(new).await?.is_empty() {
            return Err(invalid("已有同名报表，请选择新的副本名称"));
        }
        if state.mcp_generation().await? != generation {
            return Err(invalid("账号已切换，请重新发起操作"));
        }
        let id = uuid::Uuid::new_v4();
        let url = build_api_url(
            &self.base,
            &format!("/api/v1/configs/{id}"),
            &Default::default(),
        )?;
        self.data(
            self.client
                .request(Method::PUT, url)
                .header("Idempotency-Key", id.to_string())
                .json(&json!({"kind":"report","name":new,"body":original["body"],"version":0})),
        )
        .await?;
        Ok(json!({"name":new}))
    }
    pub async fn execute(&self, tool: &Tool, args: &Value, access: &Access) -> Result<Value> {
        access.check_object(tool, args)?;
        let mut fields = args.as_object().cloned().unwrap_or_default();
        let search = fields
            .remove("search")
            .and_then(|v| v.as_str().map(str::to_lowercase))
            .unwrap_or_default();
        if tool.name == "inspect_api" {
            return self.inspect_api(args, &search).await;
        }
        if tool.name == "list_resources" {
            let items: Vec<_> = access
                .items
                .iter()
                .filter(|item| {
                    item["resourceId"].as_str().is_some_and(|s| !s.is_empty())
                        && item["name"]
                            .as_str()
                            .unwrap_or("")
                            .to_lowercase()
                            .contains(&search)
                        && fields
                            .get("kind")
                            .is_none_or(|kind| kind == &item["resourceKind"])
                })
                .map(|item| {
                    let mut view = item.clone();
                    view["menuPath"] = json!(access.menu_path(item));
                    view
                })
                .collect();
            return Ok(json!({"items":items}));
        }
        let mut url = build_api_url(&self.base, "/api/v1", &Default::default())?;
        {
            let mut segments = url
                .path_segments_mut()
                .map_err(|_| invalid("服务地址无效"))?;
            for part in tool.path.trim_start_matches('/').split('/') {
                if let Some(key) = part.strip_prefix('{').and_then(|v| v.strip_suffix('}')) {
                    let value = fields
                        .remove(key)
                        .ok_or_else(|| invalid(format!("缺少参数 {key}")))?;
                    let id = value.as_str().ok_or_else(|| invalid("标识必须为文本"))?;
                    if id.is_empty()
                        || id == "."
                        || id == ".."
                        || id.len() > 256
                        || id.contains(['/', '\\', '%', '?', '#'])
                        || id.chars().any(char::is_control)
                    {
                        return Err(invalid("资源标识无效"));
                    }
                    segments.push(id);
                } else {
                    segments.push(part);
                }
            }
        }
        let method = Method::from_bytes(tool.method.as_bytes()).expect("catalog method");
        let mut request = self.client.request(method.clone(), url);
        if let Some(key) = fields.remove("operationId") {
            let key = key.as_str().unwrap_or("");
            if key.is_empty() || key.len() > 160 || !key.bytes().all(|b| b.is_ascii_graphic()) {
                return Err(invalid("操作标识无效"));
            }
            request = request.header("Idempotency-Key", key);
        }
        fields.extend(tool.fixed.clone());
        for (from, to) in [("fieldDefinitions", "fields"), ("screenVersion", "version")] {
            if let Some(value) = fields.remove(from) {
                fields.insert(to.into(), value);
            }
        }
        if tool.name == "read_file" {
            let response = request
                .bearer_auth(self.token.as_str())
                .timeout(Duration::from_secs(60))
                .send()
                .await
                .map_err(TransportError::from_reqwest)?;
            if !response.status().is_success() {
                parse_api_response(response).await?;
                return Err(invalid("文件读取失败"));
            }
            let mime = response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream")
                .to_owned();
            let mut stream = response.bytes_stream();
            let mut data = Vec::new();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(TransportError::from_reqwest)?;
                if data.len() + chunk.len() > 4 * 1024 * 1024 {
                    return Err(invalid("单次读取最多 4 MiB，请使用文件管理下载完整文件"));
                }
                data.extend_from_slice(&chunk);
            }
            return Ok(match std::str::from_utf8(&data) {
                Ok(content) => json!({"mediaType":mime,"text":content}),
                Err(_) => json!({"mediaType":mime,"contentBase64":STANDARD.encode(data)}),
            });
        }
        if let Some(upload) = &tool.upload {
            let mut form = reqwest::multipart::Form::new();
            let part = if upload == "csv" || upload == "xlsx" {
                form = form.text("purpose", "import");
                let bytes = if upload == "xlsx" {
                    let encoded = args["contentBase64"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned();
                    let sheet = args["sheet"].as_str().map(str::to_owned);
                    tokio::task::spawn_blocking(move || {
                        super::workbook::to_csv(&encoded, sheet.as_deref())
                    })
                    .await
                    .map_err(|_| invalid("工作簿转换中断"))??
                } else {
                    args["csv"].as_str().unwrap_or_default().as_bytes().to_vec()
                };
                reqwest::multipart::Part::bytes(bytes).file_name("import.csv")
            } else {
                let bytes = STANDARD
                    .decode(args["contentBase64"].as_str().unwrap_or(""))
                    .map_err(|_| invalid("文件 Base64 无效"))?;
                let name = args["name"].as_str().unwrap_or("upload");
                let mime = args["mediaType"]
                    .as_str()
                    .unwrap_or("application/octet-stream");
                form = form
                    .text("name", name.to_owned())
                    .text("mediaType", mime.to_owned());
                reqwest::multipart::Part::bytes(bytes)
                    .file_name(name.to_owned())
                    .mime_str(mime)
                    .map_err(|_| invalid("文件类型无效"))?
            };
            request = request.multipart(form.part("file", part));
        } else if method == Method::GET || method == Method::DELETE {
            request = request.query(&fields);
        } else {
            request = request.json(&fields);
        }
        let mut data = self.data(request).await?;
        if tool.name == "list_feedback" {
            if let Some(object) = data.as_object_mut() {
                object.remove("people");
                object.remove("eligible");
                object.remove("policy");
            }
        }
        if !search.is_empty()
            && let Some(items) = data.get_mut("items").and_then(Value::as_array_mut)
        {
            items.retain(|item| {
                item["name"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&search)
            });
        }
        Ok(data)
    }

    async fn inspect_api(&self, args: &Value, search: &str) -> Result<Value> {
        let url = build_api_url(&self.base, "/api/api.json", &Default::default())?;
        let response = self
            .client
            .get(url)
            .bearer_auth(self.token.as_str())
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(TransportError::from_reqwest)?;
        let spec = parse_api_response(response).await?.data;
        let paths = spec["paths"]
            .as_object()
            .ok_or_else(|| invalid("服务端未返回接口目录"))?;
        let method_filter = args["method"].as_str().map(str::to_lowercase);
        let path_filter = args["path"].as_str();
        let mut items = Vec::new();
        for (path, operations) in paths {
            if path_filter.is_some_and(|p| p != path) {
                continue;
            }
            if let Some(operations) = operations.as_object() {
                for (method, operation) in operations {
                    if !matches!(method.as_str(), "get" | "put" | "post" | "patch" | "delete")
                        || method_filter
                            .as_ref()
                            .is_some_and(|filter| filter != method)
                    {
                        continue;
                    }
                    let summary = operation["summary"].as_str().unwrap_or_default();
                    if !search.is_empty()
                        && !format!("{method} {path} {summary}")
                            .to_lowercase()
                            .contains(search)
                    {
                        continue;
                    }
                    let mut item = json!({"path":path,"method":method,"summary":summary});
                    if path_filter.is_some() {
                        item["operation"] = operation.clone();
                    }
                    items.push(item);
                }
            }
        }
        Ok(json!({"items":items}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ConfigureInput, LoginInput};

    #[tokio::test]
    #[ignore = "requires the isolated collaboration UI fixture and server"]
    async fn feedback_tools_read_the_submitted_problem() {
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../test/runtime")
            .join(format!("feedback-{}", uuid::Uuid::new_v4()));
        let state = AppState::new(root.clone()).unwrap();
        let server_url = std::env::var("RIGHTDATA_TEST_SERVER").unwrap();
        assert!(server_url.starts_with("http://127.0.0.1:"));
        state.configure(ConfigureInput {server_url, discovery_url: None}).await.unwrap();
        state.login(LoginInput {
            username: std::env::var("RIGHTDATA_TEST_USERNAME").unwrap(),
            password: std::env::var("RIGHTDATA_TEST_PASSWORD").unwrap(),
            remember: false,
        }).await.unwrap();
        let business = Business::connect(&state, state.mcp_generation().await.unwrap()).await.unwrap();
        let access = business.access(false,None).await.unwrap();
        let tools = &super::super::catalog::TOOLS;
        let read = tools.iter().find(|tool|tool.name=="list_feedback").unwrap();
        assert!(access.grants(read));
        let data = business.execute(read,&json!({}),&access).await.unwrap();
        assert!(data.get("people").is_none() && data.get("eligible").is_none());
        let item = data["items"].as_array().unwrap().iter()
            .find(|item|item["file"]=="feedback.txt").expect("submit feedback in collaboration-ui first");
        let file = tools.iter().find(|tool|tool.name=="read_feedback_attachment").unwrap();
        let result = business.execute(file,&json!({"id":item["id"]}),&access).await.unwrap();
        assert_eq!(STANDARD.decode(result["data"].as_str().unwrap()).unwrap(),b"test feedback");
        state.logout().await.unwrap();
        drop(state);
        std::fs::remove_dir_all(root).unwrap();
    }
}
