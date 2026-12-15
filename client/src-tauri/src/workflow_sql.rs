//! A small lexer shared by the agent's read-only checks and the DACP wrapper.
//! Keep the original query intact, including CTEs, comments, quoted names and limits.
use crate::error::{Result, TransportError};

fn invalid(message: &str) -> TransportError {
    TransportError::validation("workflow_sql_invalid", message)
}

#[derive(Clone, Copy)]
struct Token<'a> {
    text: &'a str,
    depth: usize,
    start: usize,
}

impl Token<'_> {
    fn is(self, word: &str) -> bool {
        self.text.eq_ignore_ascii_case(word)
    }

    fn name(self) -> bool {
        self.text
            .starts_with(|c: char| c.is_alphabetic() || c == '_' || c == '"')
    }
}

pub(crate) struct Query<'a> {
    pub source: &'a str,
    tokens: Vec<Token<'a>>,
}

pub(crate) fn identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn tokenize(sql: &str, agent: bool) -> Result<Vec<Token<'_>>> {
    let bytes = sql.as_bytes();
    let mut tokens = Vec::new();
    let (mut i, mut depth) = (0, 0usize);
    let single = "仅支持单条只读 SELECT 或 WITH 查询";
    while i < bytes.len() {
        let start = i;
        let c = sql[i..].chars().next().unwrap();
        i += c.len_utf8();
        match c {
            _ if c.is_whitespace() => continue,
            '-' if bytes.get(i) == Some(&b'-') => {
                i += sql[i..].find('\n').unwrap_or(bytes.len() - i);
                continue;
            }
            '/' if bytes.get(i) == Some(&b'*') => {
                i += 1;
                let size = sql[i..]
                    .find("*/")
                    .ok_or_else(|| invalid("SQL 注释未闭合"))?;
                let comment = &sql[i..i + size];
                if comment.starts_with('!')
                    || (agent && comment.starts_with('+'))
                    || comment.contains("/*")
                    || comment
                        .to_ascii_uppercase()
                        .contains("ENABLE_WITH_CLAUSE_MATERIALIZATION")
                {
                    return Err(invalid("查询不支持嵌套注释或可执行指令注释"));
                }
                i += size + 2;
                continue;
            }
            ';' if depth == 0 => {}
            '\'' | '"' | '`' => {
                if c == '`' && !agent {
                    return Err(invalid("集市列名请使用双引号"));
                }
                let escape = c == '\'' && start > 0 && matches!(bytes[start - 1], b'e' | b'E');
                loop {
                    let ch = *bytes.get(i).ok_or_else(|| invalid("SQL 引号未闭合"))?;
                    i += 1;
                    if ch == c as u8 {
                        if bytes.get(i) != Some(&ch) {
                            break;
                        }
                        i += 1;
                    } else if ch == b'\\' {
                        if agent {
                            return Err(invalid("Agent 测试不支持反斜杠转义"));
                        }
                        if escape {
                            i += 1;
                        }
                    }
                }
            }
            '(' => depth += 1,
            ')' if depth > 0 => depth -= 1,
            ';' | ')' | '$' | '\\' | '\0' => return Err(invalid(single)),
            _ if c.is_alphanumeric() || c == '_' => {
                while let Some(next) = sql[i..].chars().next() {
                    if !next.is_alphanumeric() && next != '_' && (agent || next != '$') {
                        break;
                    }
                    i += next.len_utf8();
                }
            }
            _ => {}
        }
        tokens.push(Token {
            text: &sql[start..i],
            depth,
            start,
        });
    }
    if depth != 0 {
        return Err(invalid("SQL 括号不匹配"));
    }
    Ok(tokens)
}

// Split only at unquoted, top-level separators. A comment-only editor has no checks.
pub(crate) fn checks(input: &str) -> Result<Vec<&str>> {
    let mut statements = Vec::new();
    let mut begin = 0;
    let mut has_sql = false;
    for token in tokenize(input, false)? {
        if token.text == ";" {
            if has_sql {
                statements.push(read_only(&input[begin..token.start], false)?.source);
            }
            has_sql = false;
            begin = token.start + 1;
        } else {
            has_sql = true;
        }
    }
    if has_sql {
        statements.push(read_only(&input[begin..], false)?.source);
    }
    Ok(statements)
}

pub(crate) fn read_only(input: &str, agent: bool) -> Result<Query<'_>> {
    let sql = input.trim();
    let single = "仅支持单条只读 SELECT 或 WITH 查询";
    let mut tokens = tokenize(sql, agent)?;
    let end = if tokens.last().is_some_and(|t| t.text == ";") {
        tokens.pop().map(|t| t.start)
    } else {
        None
    };
    if tokens.iter().any(|t| t.text == ";") {
        return Err(invalid(single));
    }
    if !tokens
        .first()
        .is_some_and(|t| t.is("SELECT") || t.is("WITH"))
    {
        return Err(invalid(single));
    }
    for (i, token) in tokens.iter().enumerate().filter(|(_, t)| t.name()) {
        match token.text.to_ascii_uppercase().as_str() {
            "REPLACE" if tokens.get(i + 1).is_some_and(|t| t.text == "(") => {}
            "INSERT" | "DELETE" | "UPDATE" | "MERGE" | "CREATE" | "DROP" | "ALTER" | "REPLACE"
            | "TRUNCATE" | "COPY" | "INTO" | "ATTACH" | "DETACH" | "INSTALL" | "LOAD"
            | "EXPORT" | "IMPORT" | "CALL" | "PRAGMA" | "SET" | "RESET" | "GRANT" | "REVOKE"
            | "VACUUM" | "EXECUTE" | "EXEC" | "LOAD_EXTENSION" | "UNLOAD" | "UPSERT"
            | "NEXTVAL" | "SETVAL" => return Err(invalid(single)),
            _ => {}
        }
    }
    Ok(Query {
        source: sql[..end.unwrap_or(sql.len())].trim_end(),
        tokens,
    })
}

impl Query<'_> {
    fn ordering(&self) -> &[Token<'_>] {
        let Some(by) = self
            .tokens
            .windows(2)
            .position(|pair| pair[0].depth == 0 && pair[0].is("ORDER") && pair[1].is("BY"))
        else {
            return &[];
        };
        let tail = &self.tokens[by + 2..];
        let len = tail
            .iter()
            .position(|t| t.depth == 0 && (t.is("LIMIT") || t.is("OFFSET") || t.is("FETCH")));
        &tail[..len.unwrap_or(tail.len())]
    }

    // Use an outer window for projected names and ordinals. For hidden sort keys
    // such as "GROUP BY p.sort_no ORDER BY p.sort_no", only the original SELECT
    // can see p. Append an internal rank there without changing its projection order.
    pub fn ranked(&self, columns: &[&str], ordinal: &str, cap: usize) -> Result<String> {
        let order = self.ordering();
        let mut source = self.source.to_owned();
        let mut sort = String::new();
        if !order.is_empty() {
            let terms = order.split(|t| t.depth == 0 && t.text == ",");
            let bound = terms
                .clone()
                .map(|term| self.bind_term(term, columns))
                .collect::<Option<Vec<_>>>();
            if let Some(bound) = bound {
                sort = format!("ORDER BY {}", bound.join(", "));
            } else {
                let mut top = self.tokens.iter().filter(|t| t.depth == 0);
                let select = top.find(|t| t.is("SELECT"));
                let from = top.clone().find(|t| t.is("FROM"));
                let unsupported = top.any(|t| {
                    t.is("DISTINCT") || t.is("UNION") || t.is("INTERSECT") || t.is("EXCEPT")
                });
                let (Some(_), Some(from)) = (select, from) else {
                    return Err(invalid("请给排序表达式添加结果列别名，再按别名排序"));
                };
                if unsupported
                    || terms.clone().any(|term| {
                        term.first()
                            .is_some_and(|t| t.text.parse::<usize>().is_ok())
                    })
                {
                    return Err(invalid("复合查询请按结果列名或序号排序"));
                }
                let raw = self.slice(order);
                let helper = identifier(&format!("{ordinal}_sort"));
                source.insert_str(
                    from.start,
                    &format!(", ROW_NUMBER() OVER (ORDER BY {raw}) AS {helper} "),
                );
                sort = format!("ORDER BY src.{helper}");
            }
        }
        let id = identifier(ordinal);
        // The cap is a guard, not pagination. One excess row invalidates the
        // entire result, so we never commit the first N rows of a larger query.
        Ok(format!(
            "SELECT src.*, ROW_NUMBER() OVER ({sort}) AS {id} FROM (\n{source}\n) AS src LIMIT {cap}"
        ))
    }

    fn slice(&self, term: &[Token<'_>]) -> &str {
        let last = term.last().unwrap();
        &self.source[term[0].start..last.start + last.text.len()]
    }

    fn bind_term(&self, term: &[Token<'_>], columns: &[&str]) -> Option<String> {
        let mut n = term.len();
        if n >= 2 && term[n - 2].is("NULLS") {
            n -= 2;
        }
        if n > 0 && (term[n - 1].is("ASC") || term[n - 1].is("DESC")) {
            n -= 1;
        }
        if n == 0 {
            return None;
        }
        let suffix = if n == term.len() {
            ""
        } else {
            self.slice(&term[n..])
        };
        if n == 1
            && let Ok(pos) = term[0].text.parse::<usize>()
        {
            let name = columns.get(pos.checked_sub(1)?)?;
            return Some(format!("src.{} {suffix}", identifier(name)));
        }
        let mut expr = String::new();
        let mut i = 0;
        let mut cursor = term[0].start;
        while i < n {
            let start = term[i].start;
            let token = term[i];
            i += 1;
            if !token.name()
                || matches!(
                    token.text.to_ascii_uppercase().as_str(),
                    "CASE"
                        | "WHEN"
                        | "THEN"
                        | "ELSE"
                        | "END"
                        | "NULL"
                        | "IS"
                        | "NOT"
                        | "AND"
                        | "OR"
                        | "TRUE"
                        | "FALSE"
                        | "BETWEEN"
                        | "IN"
                        | "LIKE"
                        | "ILIKE"
                        | "CURRENT_DATE"
                        | "CURRENT_TIMESTAMP"
                )
            {
                continue;
            }
            while i + 1 < n && term[i].text == "." && term[i + 1].name() {
                i += 2;
            }
            if i < n && term[i].text == "(" {
                continue;
            }
            let name = term[i - 1].text;
            let bare = name
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .map(|s| s.replace("\"\"", "\""));
            let resolved = columns.iter().find(|col| {
                bare.as_ref()
                    .map_or_else(|| col.eq_ignore_ascii_case(name), |b| **col == b)
            })?;
            expr.push_str(&self.source[cursor..start]);
            expr.push_str(&format!("src.{}", identifier(resolved)));
            cursor = term[i - 1].start + name.len();
        }
        expr.push_str(&self.source[cursor..term[n - 1].start + term[n - 1].text.len()]);
        Some(format!("{expr} {suffix}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_select_only_and_preserve_original_ordering() {
        for bad in [
            "select 1;delete from t",
            "update t set a=1",
            "SELECT t INTO x FROM t",
            "SELECT 'oops",
            "SELECT 1) AS x",
            "WITH t AS (DELETE FROM a) SELECT 1",
            "SELECT NEXTVAL('n')",
        ] {
            assert!(read_only(bad, false).is_err(), "{bad}");
        }
        let query = read_only("-- q\nWITH t AS (SELECT 'a;''z' AS s ORDER BY 1) SELECT replace(s, 'z', ';') AS \"名\", 2 AS n FROM t ORDER BY 2 DESC, CASE WHEN \"名\" IS NULL THEN 1 ELSE 0 END LIMIT 6; -- ok", false).unwrap();
        let ranked = query.ranked(&["名", "n"], "_rn", 101).unwrap();
        assert!(
            ranked.contains(
                "ORDER BY src.\"n\" DESC, CASE WHEN src.\"名\" IS NULL THEN 1 ELSE 0 END"
            )
        );
        assert!(ranked.contains("LIMIT 6\n) AS src LIMIT 101"));
        let grouped = read_only(
            "SELECT p.name, SUM(v) FROM t p GROUP BY p.id,p.name ORDER BY p.id",
            false,
        )
        .unwrap();
        assert!(
            grouped
                .ranked(&["name", "v"], "_rn", 12)
                .unwrap()
                .contains("ROW_NUMBER() OVER (ORDER BY p.id)")
        );
    }
}
