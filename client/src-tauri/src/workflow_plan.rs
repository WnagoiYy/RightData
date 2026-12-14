//! Keep only complete start-to-end paths. Ready nodes retain canvas order, while
//! per-node inputs retain edge order (not the order in which their parents ran).
use super::{invalid, kind, string};
use crate::error::Result;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, HashSet};

fn reachable(origin: usize, links: &[Vec<usize>]) -> Vec<bool> {
    let mut seen = vec![false; links.len()];
    let mut pending = vec![origin];
    while let Some(index) = pending.pop() {
        if !seen[index] {
            seen[index] = true;
            pending.extend_from_slice(&links[index]);
        }
    }
    seen
}

pub(super) fn plan(flow: &Value) -> Result<Vec<Value>> {
    let nodes = flow["nodes"]
        .as_array()
        .ok_or_else(|| invalid("缺少流程节点"))?;
    let edges = flow["edges"]
        .as_array()
        .ok_or_else(|| invalid("缺少流程连线"))?;
    let mut index = HashMap::with_capacity(nodes.len());
    let mut starts = Vec::new();
    let mut ends = Vec::new();
    for (i, node) in nodes.iter().enumerate() {
        let id = string(node, "id");
        if id.is_empty() || index.insert(id, i).is_some() {
            return Err(invalid("节点标识为空或重复"));
        }
        match kind(node) {
            "start" => starts.push(i),
            "end" => ends.push(i),
            _ => {}
        }
    }
    let (&[start], &[end]) = (starts.as_slice(), ends.as_slice()) else {
        return Err(invalid("流程必须恰有一个开始节点和一个结束节点"));
    };
    let mut next = vec![Vec::new(); nodes.len()];
    let mut prev = vec![Vec::new(); nodes.len()];
    for edge in edges {
        let (Some(&from), Some(&to)) = (
            index.get(string(edge, "source")),
            index.get(string(edge, "target")),
        ) else {
            return Err(invalid("连线指向不存在的节点"));
        };
        if to == start || from == end {
            return Err(invalid("开始不能有输入，结束不能有输出"));
        }
        if kind(&nodes[from]) != "comment" && kind(&nodes[to]) != "comment" {
            next[from].push(to);
            prev[to].push(from);
        }
    }
    let forward = reachable(start, &next);
    if !forward[end] {
        return Err(invalid("开始节点必须连接到结束节点"));
    }
    let backward = reachable(end, &prev);
    let active = |i: usize| forward[i] && backward[i];
    let mut degree = vec![0; nodes.len()];
    let mut count = 0;
    for i in (0..nodes.len()).filter(|&i| active(i)) {
        degree[i] = prev[i].iter().filter(|&&parent| active(parent)).count();
        count += 1;
        match kind(&nodes[i]) {
            "write" | "excel-write" if degree[i] != 1 => {
                return Err(invalid("写入节点必须连接一个直接上游"));
            }
            "start" | "end" | "source" | "python" | "condition" | "write" | "system-source"
            | "merge-rows" | "spreadsheet-source" | "text-source" | "json-source"
            | "report-analysis" | "sql" | "excel" | "excel-write" => {}
            other => return Err(invalid(format!("节点类型已移除：{other}"))),
        }
    }
    let mut ready = BTreeSet::from([start]);
    let mut ordered = Vec::with_capacity(count);
    while let Some(i) = ready.pop_first() {
        ordered.push(nodes[i].clone());
        for &child in &next[i] {
            if active(child) {
                degree[child] -= 1;
                if degree[child] == 0 {
                    ready.insert(child);
                }
            }
        }
    }
    if ordered.len() != count {
        return Err(invalid("流程包含循环"));
    }
    Ok(ordered)
}

/// References can point past the nearest parent. Count their last use before
/// moving large arrays through a preview or scheduled run.
pub(super) struct Dependencies<'a> {
    pub parents: HashMap<&'a str, Vec<&'a str>>,
    pub last_use: HashMap<String, usize>,
    pub release: Vec<Vec<String>>,
}

impl<'a> Dependencies<'a> {
    pub fn new(edges: &'a [Value], nodes: &[Value], release: bool, shared: &Value) -> Self {
        let active = nodes
            .iter()
            .map(|node| string(node, "id"))
            .collect::<HashSet<_>>();
        let mut parents = HashMap::<_, Vec<_>>::new();
        for edge in edges {
            let (source, target) = (string(edge, "source"), string(edge, "target"));
            if active.contains(source) && active.contains(target) {
                parents.entry(target).or_default().push(source);
            }
        }
        let mut last_use = HashMap::new();
        let mut expired = vec![Vec::new(); nodes.len()];
        if release {
            for (i, node) in nodes.iter().enumerate() {
                for &parent in parents.get(string(node, "id")).into_iter().flatten() {
                    last_use.insert(parent.to_owned(), i);
                }
                record_references(&node["data"]["config"], i, &mut last_use);
                if kind(node) == "source" {
                    record_references(shared, i, &mut last_use);
                }
            }
            // Direct inputs are consumed by node_input. A reference to an
            // earlier branch can outlive its outgoing edges, so retire it too.
            for (key, &i) in &last_use {
                if !parents
                    .get(string(&nodes[i], "id"))
                    .is_some_and(|ids| ids.contains(&key.as_str()))
                {
                    expired[i].push(key.clone());
                }
            }
        }
        Self {
            parents,
            last_use,
            release: expired,
        }
    }
}

fn record_references(config: &Value, i: usize, last: &mut HashMap<String, usize>) {
    match config {
        Value::Object(fields) => {
            for field in fields.values() {
                record_references(field, i, last);
            }
        }
        Value::Array(items) => {
            for item in items {
                record_references(item, i, last);
            }
        }
        Value::String(text) => {
            for part in text.split("{{").skip(1) {
                if let Some((variable, _)) = part.split_once("}}") {
                    let id = variable.trim().split('.').next().unwrap_or_default();
                    last.insert(id.to_owned(), i);
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn retains_ready_order_and_edge_order_with_disconnected_inputs() {
        let flow = json!({"nodes":[
            {"id":"join","data":{"kind":"merge-rows"}},
            {"id":"a","data":{"kind":"sql"}},
            {"id":"b","data":{"kind":"sql"}},
            {"id":"c","data":{"kind":"sql"}},
            {"id":"off","data":{"kind":"deprecated"}},
            {"id":"end","data":{"kind":"end"}},
            {"id":"start","data":{"kind":"start"}}
        ],"edges":[
            {"source":"start","target":"c"},{"source":"start","target":"b"},
            {"source":"b","target":"a"},{"source":"c","target":"join"},
            {"source":"a","target":"join"},{"source":"off","target":"join"},
            {"source":"join","target":"end"}
        ]});
        let nodes = plan(&flow).unwrap();
        assert_eq!(
            nodes.iter().map(|n| string(n, "id")).collect::<Vec<_>>(),
            ["start", "b", "a", "c", "join", "end"]
        );
        let links = Dependencies::new(
            flow["edges"].as_array().unwrap(),
            &nodes,
            true,
            &Value::Null,
        );
        assert_eq!(links.parents["join"], ["c", "a"]);
    }

    #[test]
    fn last_use_includes_transitive_variables_and_multiple_consumers() {
        let nodes = json!([{"id":"a"},{"id":"b"},{"id":"c"},{"id":"d","data":{"config":{
            "inputs":[{"source":"{{a.rows}}"},{"source":"prefix {{ b.value }} {{a.rows.0}}"}]
        }}}]);
        let edges = json!([{"source":"a","target":"b"},{"source":"a","target":"c"},{"source":"c","target":"d"}]);
        let dependencies = Dependencies::new(
            edges.as_array().unwrap(),
            nodes.as_array().unwrap(),
            true,
            &Value::Null,
        );
        assert!(dependencies.release[3].iter().any(|key| key == "a"));
        assert_eq!(dependencies.last_use["a"], 3);
        assert_eq!(dependencies.last_use["b"], 3);
        assert_eq!(dependencies.last_use["c"], 3);
    }
}
