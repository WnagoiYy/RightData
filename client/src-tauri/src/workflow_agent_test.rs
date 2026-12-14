use super::{invalid, kind, string};
use crate::error::Result;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentWorkflowTest {
    pub(super) date_preset: Option<TestDatePreset>,
    #[serde(default)]
    pub(super) probe_dacp: bool,
    #[serde(default)]
    node_ids: Vec<String>,
    check: Option<Check>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) enum TestDatePreset {
    Yesterday,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Check {
    field: String,
    value: Value,
    node_id: Option<String>,
    group_by: Option<String>,
    #[serde(default)]
    expected_groups: Vec<String>,
    #[serde(default)]
    sum_fields: Vec<String>,
}

impl Check {
    fn valid(&self) -> bool {
        let field = |s: &str| !s.trim().is_empty() && s.chars().count() <= 100;
        field(&self.field)
            && scalar_text(&self.value).is_some_and(|value| value.len() <= 500)
            && self.group_by.as_deref().is_none_or(|name| {
                field(name) && !name.trim().eq_ignore_ascii_case(self.field.trim())
            })
            && self.node_id.as_deref().is_none_or(field)
            && (self.group_by.is_some() || self.expected_groups.is_empty())
            && self.expected_groups.len() <= 32
            && self.expected_groups.iter().all(|name| field(name))
            && self.sum_fields.len() <= 32
            && self.sum_fields.iter().all(|name| field(name))
    }

    fn evaluate(&self, rows: &[Value], include_sample: bool) -> Value {
        let expected = scalar_text(&self.value);
        let is_total = |row: &Value| {
            lookup(row, &self.field)
                .and_then(scalar_text)
                .is_some_and(|value| Some(value) == expected)
        };
        let matched_rows = rows.iter().filter(|row| is_total(row)).count();
        let mut result = json!({"field":self.field,"value":self.value,"matchedRows":matched_rows});
        if include_sample {
            let samples = rows
                .iter()
                .filter(|row| is_total(row))
                .take(2)
                .collect::<Vec<_>>();
            result["sample"] = json!(
                json!(samples)
                    .to_string()
                    .chars()
                    .take(1600)
                    .collect::<String>()
            );
        }
        if self.group_by.is_none() && self.sum_fields.is_empty() {
            return result;
        }
        let mut groups: BTreeMap<String, (Vec<&Value>, Vec<&Value>)> = self
            .expected_groups
            .iter()
            .cloned()
            .map(|group| (group, (Vec::new(), Vec::new())))
            .collect();
        let mut ungrouped = 0;
        if let Some(group_by) = &self.group_by {
            for row in rows {
                let Some(group) = lookup(row, group_by)
                    .and_then(scalar_text)
                    .filter(|group| !group.trim().is_empty())
                else {
                    ungrouped += 1;
                    continue;
                };
                let (totals, details) = groups.entry(group).or_default();
                if is_total(row) {
                    totals.push(row);
                } else {
                    details.push(row);
                }
            }
        } else {
            // Each selected SQL node can have one grand total without a second dimension.
            groups.insert("全部".into(), rows.iter().partition(|row| is_total(row)));
        }
        let mut passed = ungrouped == 0 && !groups.is_empty();
        let groups = groups.into_iter().map(|(name, (totals, details))| {
            let mismatches = self.sum_fields.iter().filter_map(|field| {
                let total = totals.first().and_then(|row| integer(row, field));
                let sum = details.iter().try_fold(0i128, |sum, row| sum.checked_add(integer(row, field)?));
                (total.is_none() || total != sum).then(|| json!({"field":field,
                    "total":total.map(|value| value.to_string()),"detailSum":sum.map(|value| value.to_string())}))
            }).collect::<Vec<_>>();
            let expected = self.expected_groups.is_empty() || self.expected_groups.contains(&name);
            let valid_details = details.iter().all(|row| lookup(row, &self.field).and_then(scalar_text).is_some_and(|value| !value.trim().is_empty()));
            let ok = expected && totals.len() == 1 && valid_details && mismatches.is_empty()
                && (self.group_by.is_some() || !details.is_empty());
            passed &= ok;
            json!({"name":name,"totalRows":totals.len(),"detailRows":details.len(),"passed":ok,"mismatches":mismatches})
        }).collect::<Vec<_>>();
        result["groups"] = Value::Array(groups);
        result["passed"] = json!(passed);
        result["ungroupedRows"] = json!(ungrouped);
        result
    }
}

pub(super) fn verify_rollup(check: &Value, rows: &[Value]) -> Result<()> {
    let check: Check =
        serde_json::from_value(check.clone()).map_err(|_| invalid("入库合计核对配置无效"))?;
    if !check.valid() || check.group_by.is_none() || check.sum_fields.is_empty() {
        return Err(invalid("入库合计核对需要分组和求和指标"));
    }
    let result = check.evaluate(rows, false);
    if result["passed"] != true {
        return Err(invalid(format!("合计与明细核对失败：{}", result["groups"])));
    }
    Ok(())
}

fn lookup<'a>(row: &'a Value, field: &str) -> Option<&'a Value> {
    row.get(field).or_else(|| {
        row.as_object()?
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(field))
            .map(|(_, value)| value)
    })
}

fn integer(row: &Value, field: &str) -> Option<i128> {
    let value = lookup(row, field)?;
    if !value.is_number() && !value.is_string() {
        return None;
    }
    scalar_text(value)?.trim().parse().ok()
}

impl AgentWorkflowTest {
    pub(super) fn select(&self, flow: &Value, nodes: Vec<Value>) -> Result<Vec<Value>> {
        if let Some(check) = &self.check {
            if check
                .group_by
                .as_deref()
                .is_some_and(|name| name.trim().eq_ignore_ascii_case(check.field.trim()))
            {
                return Err(invalid(
                    "合计标识不能同时作分组字段。每个节点只有一条合计时省略 groupBy 和 expectedGroups，用 sumFields 指定求和指标",
                ));
            }
            if !check.valid() {
                return Err(invalid(
                    "核对字段或值无效，expectedGroups 只能和 groupBy 一起使用",
                ));
            }
            if let Some(id) = &check.node_id
                && !nodes.iter().any(|node| {
                    string(node, "id") == id
                        && Self::allows(kind(node))
                        && !matches!(kind(node), "start" | "end")
                })
            {
                return Err(invalid("核对节点不存在或不支持只读测试"));
            }
        }
        if self.probe_dacp || self.node_ids.is_empty() {
            return Ok(nodes);
        }
        if self.node_ids.iter().any(|id| {
            !nodes.iter().any(|node| {
                string(node, "id") == id
                    && Self::allows(kind(node))
                    && !matches!(kind(node), "start" | "end")
            })
        }) {
            return Err(invalid("只能单独测试已连线的读取、统计或判断节点"));
        }
        let mut included = HashSet::new();
        let mut pending: Vec<&str> = self.node_ids.iter().map(String::as_str).collect();
        while let Some(id) = pending.pop() {
            if included.insert(id) {
                pending.extend(
                    flow["edges"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|edge| string(edge, "target") == id)
                        .map(|edge| string(edge, "source")),
                );
            }
        }
        if self
            .check
            .as_ref()
            .and_then(|check| check.node_id.as_deref())
            .is_some_and(|target| !included.contains(target))
        {
            return Err(invalid("核对节点不在本次测试范围内"));
        }
        Ok(nodes
            .into_iter()
            .filter(|node| included.contains(string(node, "id")))
            .collect())
    }

    pub(super) fn allows(kind: &str) -> bool {
        matches!(
            kind,
            "start"
                | "end"
                | "source"
                | "sql"
                | "system-source"
                | "merge-rows"
                | "report-analysis"
                | "condition"
        )
    }

    pub(super) fn check_rows(&self, id: &str, output: &Value) -> Option<Value> {
        if self.probe_dacp {
            return None;
        }
        let check = self.check.as_ref()?;
        if check.node_id.as_deref().is_some_and(|target| target != id)
            || (check.node_id.is_none()
                && !self.node_ids.is_empty()
                && !self.node_ids.iter().any(|node| node == id))
        {
            return None;
        }
        let rows = output["rows"].as_array()?;
        if let Some(group_by) = &check.group_by
            && !rows.is_empty()
            && !rows.iter().any(|row| lookup(row, group_by).is_some())
        {
            return None;
        }
        Some(check.evaluate(rows, true))
    }
}

fn scalar_text(value: &Value) -> Option<String> {
    match value {
        Value::String(value) => Some(value.clone()),
        Value::Bool(_) | Value::Number(_) => Some(value.to_string()),
        _ => None,
    }
}

pub(super) fn read_only_sql(input: &str) -> Result<&str> {
    Ok(crate::workflow_sql::read_only(input, true)?.source)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconciles_one_total_per_result_without_inventing_a_grouping_field() {
        let check: Check =
            serde_json::from_value(json!({"field":"city_id","value":999,"sumFields":["amount"]}))
                .unwrap();
        assert!(check.valid());
        let rows = vec![
            json!({"city_id":1,"amount":12}),
            json!({"city_id":2,"amount":"18"}),
            json!({"CITY_ID":"999","amount":30}),
        ];
        let verified = check.evaluate(&rows, true);
        assert_eq!(verified["passed"], true);
        assert_eq!(verified["groups"][0]["detailRows"], 2);
        assert_eq!(verified["groups"][0]["totalRows"], 1);
        let mut bad = rows.clone();
        bad[2]["amount"] = json!(29);
        let mismatch = check.evaluate(&bad, true);
        assert_eq!(mismatch["passed"], false);
        assert_eq!(mismatch["groups"][0]["mismatches"][0]["detailSum"], "30");
        assert_eq!(check.evaluate(&rows[..2], true)["passed"], false);
        bad.push(rows[2].clone());
        assert_eq!(check.evaluate(&bad, true)["passed"], false);
        assert_eq!(
            check.evaluate(&[json!({"city_id":999,"amount":0})], true)["passed"],
            false
        );
    }

    #[test]
    fn rejects_contradictory_or_out_of_scope_checks_before_execution() {
        let nodes = vec![
            json!({"id":"one","data":{"kind":"sql"}}),
            json!({"id":"two","data":{"kind":"sql"}}),
        ];
        for check in [
            json!({"field":"city_id","value":999,"groupBy":"CITY_ID"}),
            json!({"field":"city_id","value":999,"expectedGroups":["A"]}),
            json!({"field":"city_id","value":999,"nodeId":"missing"}),
            json!({"field":"city_id","value":999,"nodeId":"two"}),
        ] {
            let test: AgentWorkflowTest =
                serde_json::from_value(json!({"nodeIds":["one"],"check":check})).unwrap();
            assert!(test.select(&json!({"edges":[]}), nodes.clone()).is_err());
        }
    }

    #[test]
    fn agent_sql_accepts_ctes_and_rejects_writes() {
        assert!(read_only_sql("-- trace\nWITH t AS (SELECT 'delete;') SELECT * FROM t;").is_ok());
        assert!(read_only_sql("SELECT 1; DELETE FROM t").is_err());
        assert!(read_only_sql("WITH t AS (DELETE FROM t RETURNING *) SELECT * FROM t").is_err());
        assert!(read_only_sql("SELECT * INTO new_table FROM t").is_err());
    }
}
