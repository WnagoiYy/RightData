use crate::error::{Result, TransportError};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::sync::LazyLock;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub name: String,
    pub title: String,
    pub group: String,
    pub description: String,
    pages: Vec<String>,
    permissions: Vec<String>,
    pub method: String,
    pub path: String,
    pub required: Vec<String>,
    pub optional: Vec<String>,
    #[serde(default)]
    pub fixed: BTreeMap<String, Value>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub export: bool,
    pub report_capability: Option<String>,
    pub upload: Option<String>,
}
pub static TOOLS: LazyLock<Vec<Tool>> =
    LazyLock::new(|| serde_json::from_str(include_str!("tools.json")).expect("valid MCP catalog"));

pub fn invalid(message: impl Into<String>) -> TransportError {
    TransportError::validation("invalid_tool_arguments", message)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Access {
    pub items: Vec<Value>,
    system_items: Vec<Value>,
    #[serde(default)]
    permissions: HashSet<String>,
}
impl Access {
    pub fn menu_path(&self, item: &Value) -> String {
        let mut parts = vec![item["name"].as_str().unwrap_or_default()];
        let mut parent = &item["parentId"];
        for _ in 0..64 {
            let Some(p) = parent.as_str().filter(|v| !v.is_empty()).and_then(|id| {
                self.items
                    .iter()
                    .chain(&self.system_items)
                    .find(|v| v["id"] == id)
            }) else {
                break;
            };
            parts.push(p["name"].as_str().unwrap_or_default());
            parent = &p["parentId"];
        }
        parts.reverse();
        parts.join(" / ")
    }
    pub fn resolve_resource(&self, name: &str, report_only: bool) -> Result<String> {
        let mut matches = std::collections::BTreeMap::new();
        for item in &self.items {
            let Some(id) = item["resourceId"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            if report_only && item["resourceKind"] != "report" {
                continue;
            }
            let path = self.menu_path(item);
            if item["name"] == name.trim() || path == name.trim() {
                matches.insert(id, path);
            }
        }
        match matches.len() {
            1 => Ok(matches.into_keys().next().unwrap().to_owned()),
            0 => Err(invalid("当前菜单找不到此名称，请搜索可见报表")),
            _ => Err(invalid(format!(
                "有多个同名资源，请按菜单路径选择：{}",
                matches.into_values().collect::<Vec<_>>().join("、")
            ))),
        }
    }
    pub fn has_page(&self, page: &str) -> bool {
        self.system_items.iter().any(|item| item["page"] == page)
    }
    pub fn grants(&self, tool: &Tool) -> bool {
        self.has_page("mcp")
            && tool
                .permissions
                .iter()
                .all(|p| self.permissions.contains("*") || self.permissions.contains(p))
            && tool.pages.iter().any(|p| match p.as_str() {
                "@resource" => self
                    .items
                    .iter()
                    .any(|v| v["resourceId"].as_str().is_some_and(|id| !id.is_empty())),
                "@report" => self.items.iter().any(|item| tool.report_allowed(item)),
                page => self.has_page(page),
            })
    }
    pub fn check_object(&self, tool: &Tool, args: &Value) -> Result<()> {
        if !tool.path.starts_with("/resources/{id}") {
            return Ok(());
        }
        if self.items.iter().any(|v| {
            v["resourceId"] == args["id"]
                && (!tool.pages.iter().any(|p| p == "@report") || tool.report_allowed(v))
        }) {
            return Ok(());
        }
        Err(TransportError::server(
            403,
            "resource_forbidden",
            "此资源或操作未向当前用户开放",
            None,
        ))
    }
}
fn field_schema(name: &str) -> Value {
    match name {
        "version" | "limit" | "offset" | "expectedRevision" | "rating" => {
            json!({"type":"integer","minimum":0})
        }
        "disabled" | "enabled" => json!({"type":"boolean"}),
        "params" | "body" | "field" | "condition" | "flow" => json!({"type":"object"}),
        "filters" => json!({"type":"array","items":{"type":"object","properties":{
            "field":{"type":"string"},"op":{"type":"string","description":"例如 eq、gt、lt、in"},
            "value":{},"values":{"type":"array"},"logic":{"enum":["and","or"]},"rules":{"type":"array","items":{"type":"object"}}
        }}}),
        "operations" => json!({"type":"array","items":{"type":"object","properties":{
            "action":{"enum":["insert","update","delete"]},"values":{"type":"object"},"filter":{"type":"object"},"rowToken":{"type":"string"}
        },"required":["action"]}}),
        "fieldDefinitions" => {
            json!({"type":"array","items":{"type":"object"}})
        }
        "aggregates" => {
            json!({"type":"array","items":{"type":"object","properties":{"function":{"type":"string"},"field":{"type":"string"},"alias":{"type":"string"}},"required":["function","alias"]}})
        }
        "orderBy" => {
            json!({"type":"array","items":{"type":"object","properties":{"field":{"type":"string"},"direction":{"enum":["asc","desc"]}},"required":["field"]}})
        }
        "uniqueKeys" => json!({"type":"array","items":{"type":"array","items":{"type":"string"}}}),
        "fields" | "columns" | "groupBy" | "primaryKey" | "keyFields" | "permissions"
        | "roleIds" | "expectedRoleIds" | "menuIds" | "tags" => {
            json!({"type":"array","items":{"type":"string"}})
        }
        "operationId" => {
            json!({"type":"string","description":"本次操作的唯一标识，重试同一操作时重用。","minLength":1,"maxLength":160})
        }
        _ => json!({"type":"string"}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_entries_have_distinct_names_and_valid_argument_contracts() {
        let mut names = HashSet::new();
        for tool in TOOLS.iter() {
            assert!(names.insert(&tool.name), "duplicate tool {}", tool.name);
            assert!(!tool.pages.is_empty() && !tool.description.is_empty());
            let schema = tool.definition();
            let properties = schema["inputSchema"]["properties"].as_object().unwrap();
            assert_eq!(
                properties.len(),
                tool.required.len() + tool.optional.len(),
                "{}",
                tool.name
            );
            for component in tool.path.split('/') {
                if let Some(key) = component
                    .strip_prefix('{')
                    .and_then(|s| s.strip_suffix('}'))
                {
                    assert!(
                        tool.required
                            .iter()
                            .chain(&tool.optional)
                            .any(|name| name == key),
                        "{}",
                        tool.name
                    );
                }
            }
        }
    }

    #[test]
    fn feedback_requires_both_menus_and_fixed_workflow() {
        let tool = TOOLS.iter().find(|t| t.name == "resolve_feedback").unwrap();
        for (pages, allowed) in [
            (json!([{"page":"mcp"}]), false),
            (json!([{"page":"feedback"}]), false),
            (json!([{"page":"mcp"},{"page":"feedback"}]), true),
        ] {
            let access: Access = serde_json::from_value(json!({"systemItems":pages,"items":[]})).unwrap();
            assert_eq!(access.grants(tool), allowed);
        }
        assert_eq!(tool.fixed["kind"], "feedback");
        assert_eq!(tool.fixed["action"], "resolve");
        assert!(tool.validate(&json!({"id":"a","version":2,"note":"已发布"})).is_ok());
        assert!(tool.validate(&json!({"id":"a","version":2,"note":"ok","action":"confirm"})).is_err());
        assert!(tool.validate(&json!({"id":"a","note":"ok"})).is_err());
    }

    #[test]
    fn report_permissions_apply_to_the_requested_resource() {
        let export = TOOLS.iter().find(|t| t.name == "export_report").unwrap();
        let access: Access = serde_json::from_value(json!({
            "systemItems":[{"page":"mcp"}],"permissions":["resources.read","data.export"],
            "items":[{"resourceKind":"report","resourceId":"a","canExport":true},{"resourceKind":"report","resourceId":"b"}]
        })).unwrap();
        assert!(access.grants(export));
        assert!(access.check_object(export, &json!({"id":"a"})).is_ok());
        assert!(access.check_object(export, &json!({"id":"b"})).is_err());
        assert!(
            access
                .check_object(export, &json!({"id":"unknown"}))
                .is_err()
        );
    }

    #[test]
    fn same_report_name_requires_a_visible_menu_path() {
        let access: Access = serde_json::from_value(json!({
            "systemItems":[], "items":[
                {"id":"a","name":"运营"}, {"id":"b","name":"维护"},
                {"id":"ma","name":"周报","parentId":"a","resourceKind":"report","resourceId":"first"},
                {"id":"mb","name":"周报","parentId":"b","resourceKind":"report","resourceId":"second"}
            ]
        })).unwrap();
        assert!(access.resolve_resource("周报", true).is_err());
        assert_eq!(
            access.resolve_resource("运营 / 周报", true).unwrap(),
            "first"
        );
        assert!(access.resolve_resource("其他 / 周报", true).is_err());
    }
}
impl Tool {
    pub fn uses_resource_menus(&self) -> bool {
        self.pages.iter().any(|p| p.starts_with('@'))
    }
    fn report_allowed(&self, item: &Value) -> bool {
        item["resourceKind"] == "report"
            && self
                .report_capability
                .as_ref()
                .is_none_or(|key| item[key] == true)
    }
    pub fn definition(&self) -> Value {
        let properties: Map<String, Value> = self
            .required
            .iter()
            .chain(&self.optional)
            .map(|name| (name.clone(), field_schema(name)))
            .collect();
        json!({"name":self.name,"title":self.title,"description":self.description,
            "inputSchema":{"type":"object","properties":properties,"required":self.required,"additionalProperties":false},
            "annotations":{"title":self.title,"readOnlyHint":self.method=="GET" || self.read_only,"openWorldHint":false}})
    }
    pub fn validate(&self, args: &Value) -> Result<()> {
        let fields = args.as_object().ok_or_else(|| invalid("参数必须是对象"))?;
        for key in &self.required {
            if !fields.contains_key(key) {
                return Err(invalid(format!("缺少参数 {key}")));
            }
        }
        for (key, value) in fields {
            if !self.required.contains(key) && !self.optional.contains(key) {
                return Err(invalid(format!("未知参数 {key}")));
            }
            let valid = match field_schema(key)["type"].as_str() {
                Some("integer") => value.as_u64().is_some(),
                Some("array") => value.is_array(),
                Some("object") => value.is_object(),
                Some("boolean") => value.is_boolean(),
                _ => value.is_string(),
            };
            if !valid {
                return Err(invalid(format!("参数 {key} 类型无效")));
            }
        }
        Ok(())
    }
}
