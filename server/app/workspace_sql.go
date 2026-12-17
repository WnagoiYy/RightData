package app

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	bindings "github.com/duckdb/duckdb-go-bindings"
	"github.com/duckdb/duckdb-go/v2"
	"github.com/gogf/gf/v2/frame/g"
)

type WorkspaceSQLReq struct {
	g.Meta    `path:"/api/v1/datasets/{datasetId}/sql:execute" method:"post" tags:"Data" summary:"执行数据查询工作区 SQL"`
	DatasetID string `json:"datasetId" in:"path"`
	SQL       string `json:"sql" v:"required"`
	Confirm   bool   `json:"confirm"`
	Key       string `p:"Idempotency-Key" in:"header" json:"-"`
}
type WorkspaceSQLRes struct {
	QueryResult
	Confirm   bool `json:"confirm,omitempty"`
	Changed   bool `json:"changed,omitempty"`
	Truncated bool `json:"truncated,omitempty"`
}
type workspaceStatement struct {
	text       string
	tokens     []string
	positions  [][2]int
	write, ddl bool
}

func sqlDenied() error {
	return Error(403, "sql_forbidden", "仅可操作业务表和视图，禁止访问内部对象、文件、外部服务或执行系统命令")
}

// Split outside comments and literals. DuckDB independently verifies each
// statement's type and cardinality before execution.
func workspaceStatements(input string) ([]workspaceStatement, error) {
	if len(input) > 1<<20 || !utf8.ValidString(input) || strings.ContainsRune(input, 0) {
		return nil, Error(400, "invalid_sql", "SQL 无效或超过 1 MiB")
	}
	var batch []workspaceStatement
	var tokens []string
	var positions [][2]int
	start := 0
	input += "\n;"
	for i := 0; i < len(input); {
		c := input[i]
		switch {
		case c == ';':
			if len(tokens) > 0 {
				s := workspaceStatement{text: input[start:i], tokens: tokens, positions: positions}
				first := tokens[0]
				switch first {
				case "select", "with", "from", "values", "pivot", "unpivot", "table", "describe", "desc", "summarize":
				case "show":
					if len(tokens) != 2 || tokens[1] != "tables" {
						return nil, sqlDenied()
					}
					s.text = `SELECT table_name AS name FROM information_schema.tables WHERE table_catalog=current_database() AND table_schema='main' AND NOT starts_with(lower(table_name),'_rd_') ORDER BY table_name`
				case "explain":
					j := 1
					if len(tokens) > 1 && tokens[1] == "analyze" {
						j++
					}
					if len(tokens) <= j || !dashboardEnum(tokens[j], "select", "with", "from", "values") {
						return nil, sqlDenied()
					}
				case "insert", "update", "delete", "merge", "replace":
					s.write = true
				case "create", "drop", "alter", "truncate":
					j := 1
					if len(tokens) > 3 && tokens[1] == "or" && tokens[2] == "replace" {
						j = 3
					}
					if len(tokens) > j && tokens[j] == "unique" {
						j++
					}
					if len(tokens) <= j || !dashboardEnum(tokens[j], "table", "view", "index") {
						return nil, sqlDenied()
					}
					s.ddl = true
				default:
					return nil, sqlDenied()
				}
				batch = append(batch, s)
			}
			tokens = nil
			positions = nil
			i++
			start = i
		case strings.HasPrefix(input[i:], "--"):
			i += strings.IndexAny(input[i:], "\r\n")
		case strings.HasPrefix(input[i:], "/*"):
			n := strings.Index(input[i+2:], "*/")
			if n < 0 || strings.Contains(input[i+2:i+2+n], "/*") {
				return nil, sqlDenied()
			}
			i += n + 4
		case c == '\'' || c == '"':
			j := i
			i++
			for ; i < len(input); i++ {
				if input[i] != c {
					continue
				}
				if i+1 < len(input) && input[i+1] == c {
					i++
					continue
				}
				break
			}
			if i >= len(input) {
				return nil, Error(400, "invalid_sql", "SQL 引号未闭合")
			}
			positions = append(positions, [2]int{j - start, i + 1 - start})
			word := strings.ReplaceAll(input[j+1:i], string(c)+string(c), string(c))
			i++
			if c == '\'' {
				if strings.HasPrefix(strings.ToLower(word), "_rd_") {
					return nil, sqlDenied()
				}
				if i < len(input) && input[i] == '(' {
					return nil, sqlDenied()
				}
				tokens = append(tokens, "'")
				continue
			}
			if strings.ContainsAny(word, "/\\") {
				return nil, sqlDenied()
			}
			tokens = append(tokens, strings.ToLower(word))
		case c == '$' || c == '\\':
			return nil, sqlDenied()
		default:
			r, n := utf8.DecodeRuneInString(input[i:])
			if unicode.IsSpace(r) {
				i += n
				continue
			}
			j := i
			i += n
			if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' {
				for i < len(input) {
					r, n = utf8.DecodeRuneInString(input[i:])
					if !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_' {
						break
					}
					i += n
				}
			}
			positions = append(positions, [2]int{j - start, i - start})
			tokens = append(tokens, strings.ToLower(input[j:i]))
		}
	}
	if len(batch) == 0 {
		return nil, Error(400, "invalid_sql", "请输入 SQL")
	}
	for idx := range batch {
		s := &batch[idx]
		for i, t := range s.tokens {
			if strings.HasPrefix(t, "_rd_") || strings.HasPrefix(t, "duckdb_") || strings.HasPrefix(t, "pragma_") || strings.HasPrefix(t, "sqlite_") || strings.HasPrefix(t, "pg_") || strings.HasPrefix(t, "read_") || strings.HasSuffix(t, "_scan") {
				return nil, sqlDenied()
			}
			switch t {
			case "information_schema", "pg_catalog", "attach", "detach", "copy", "export", "import", "pragma", "install", "load", "call", "execute", "prepare", "glob", "query_table", "query", "getenv", "current_setting", "current_query", "current_query_id", "which_secret", "shell", "system", "rdlog", "rdattachments", "json_execute_serialized_sql", "parquet_metadata", "parquet_schema", "parquet_file_metadata", "parquet_kv_metadata", "parquet_full_metadata", "sniff_csv", "nextval", "setval", "write_log", "checkpoint", "force_checkpoint", "create_function", "http_get", "http_post", "http_put", "http_delete", "http_head", "http_request", "httpfs":
				return nil, sqlDenied()
			case "insert", "update", "delete", "merge":
				if dashboardEnum(s.tokens[0], "explain", "summarize", "describe", "desc") {
					return nil, sqlDenied()
				}
				if s.tokens[0] == "with" {
					s.write = true
				}
			case "'":
				if i > 0 && dashboardEnum(s.tokens[i-1], "from", "join", "table", "into", "update", "view", "as") || i+1 < len(s.tokens) && s.tokens[i+1] == "(" {
					return nil, sqlDenied()
				}
			}
		}
	}
	return batch, nil
}

func (c *DataController) WorkspaceSQL(ctx context.Context, r *WorkspaceSQLReq) (res *WorkspaceSQLRes, err error) {
	user, err := RequirePage(ctx, "sql.execute", "data")
	if err != nil {
		return nil, err
	}
	if _, err = Require(ctx, "data.read"); err != nil {
		return nil, err
	}
	batch, err := workspaceStatements(r.SQL)
	if err != nil {
		return nil, err
	}
	changes := false
	for _, s := range batch {
		if s.write || s.ddl {
			permission := "data.write"
			if s.ddl {
				permission = "schema.manage"
			}
			if _, err = Require(ctx, permission); err != nil {
				return nil, err
			}
			changes = true
		}
	}
	if changes && !r.Confirm {
		return &WorkspaceSQLRes{Confirm: true}, nil
	}
	a := c.App
	start := nowUTC()
	defer func() {
		outcome := "success"
		if err != nil {
			outcome = "failed"
		}
		a.QueryAudit(ctx, r.DatasetID, "", "workspace_sql", batch[0].tokens[0], outcome, since(start))
	}()
	ctx, cancel := context.WithTimeout(ctx, a.Config.QueryTimeout)
	defer cancel()
	// Limit ad-hoc SQL across all catalogs, before taking any dataset lock.
	if err = a.analytics.acquire(ctx); err != nil {
		return nil, workspaceError(ctx, 0, err)
	}
	defer a.analytics.Unlock()
	db, err := a.DatasetDB(ctx, r.DatasetID)
	if err != nil {
		return nil, err
	}
	release, err := a.mountWorkspace(ctx, r.DatasetID, db, batch)
	if err != nil {
		return nil, err
	}
	defer release()
	conn, err := db.DB.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	run := func(tx *sql.Tx) (WorkspaceSQLRes, error) {
		var result WorkspaceSQLRes
		for i, s := range batch {
			e := conn.Raw(func(raw any) error {
				stmt, e := raw.(driver.Conn).Prepare(s.text)
				if e != nil {
					return e
				}
				defer stmt.Close()
				kind, e := stmt.(*duckdb.Stmt).StatementType()
				if e != nil {
					return e
				}
				switch kind {
				case duckdb.STATEMENT_TYPE_SELECT:
					if !s.write && !s.ddl {
						return nil
					}
				case duckdb.STATEMENT_TYPE_EXPLAIN:
					if s.tokens[0] == "explain" {
						return nil
					}
				case duckdb.STATEMENT_TYPE_INSERT, duckdb.STATEMENT_TYPE_UPDATE, duckdb.STATEMENT_TYPE_DELETE, duckdb.StmtType(bindings.StatementTypeMergeInto):
					if s.write || s.tokens[0] == "truncate" {
						return nil
					}
				case duckdb.STATEMENT_TYPE_CREATE, duckdb.STATEMENT_TYPE_DROP, duckdb.STATEMENT_TYPE_ALTER:
					if s.ddl {
						return nil
					}
				}
				return sqlDenied()
			})
			if e != nil {
				return result, workspaceError(ctx, i, e)
			}
			rows, e := tx.QueryContext(ctx, s.text)
			if e != nil {
				return result, workspaceError(ctx, i, e)
			}
			result, e = workspaceRows(rows, a.Config.MaxResultRows)
			rows.Close()
			if e != nil {
				return result, workspaceError(ctx, i, e)
			}
		}
		result.Changed = changes
		return result, nil
	}
	var result WorkspaceSQLRes
	if changes {
		fingerprint, _ := requestFingerprint([]string{"workspace", r.DatasetID, r.SQL})
		result, err = runIdempotentOn(ctx, conn, user.ID, r.Key, fingerprint, run)
		if err == nil {
			conn.Close()
			for _, s := range batch {
				if s.ddl {
					db.views = nil
					a.refreshTableCatalog(ctx, r.DatasetID, db)
					break
				}
			}
		}
	} else {
		tx, e := conn.BeginTx(ctx, nil)
		if e != nil {
			return nil, e
		}
		defer tx.Rollback()
		result, err = run(tx)
	}
	return &result, err
}

func workspaceError(ctx context.Context, index int, err error) error {
	if ctx.Err() != nil {
		return Error(408, "sql_timeout", "SQL 已取消或超时")
	}
	msg := strings.SplitN(err.Error(), "\n", 2)[0]
	if strings.ContainsAny(msg, "/\\") || len(msg) > 320 || strings.Contains(strings.ToLower(msg), "key") {
		msg = "请检查对象名称、权限和 SQL 语法"
	}
	return Error(400, "sql_failed", fmt.Sprintf("第 %d 条 SQL 执行失败：%s", index+1, msg))
}

func workspaceRows(rows *sql.Rows, limit int) (WorkspaceSQLRes, error) {
	var out WorkspaceSQLRes
	types, err := rows.ColumnTypes()
	if err != nil {
		return out, err
	}
	used := map[string]bool{}
	vals := make([]any, len(types))
	ptrs := make([]any, len(types))
	for i, col := range types {
		name := col.Name()
		for suffix := 2; used[name]; suffix++ {
			name = fmt.Sprintf("%s_%d", col.Name(), suffix)
		}
		used[name] = true
		out.Fields = append(out.Fields, Field{Name: name, DataType: col.DatabaseTypeName(), Ordinal: i + 1, Nullable: true})
		ptrs[i] = &vals[i]
	}
	out.Rows = []map[string]any{}
	if limit <= 0 {
		limit = 1000
	}
	remaining := 8 << 20
	for rows.Next() {
		if len(out.Rows) >= limit {
			out.Truncated = true
			break
		}
		if err = rows.Scan(ptrs...); err != nil {
			return out, err
		}
		row := map[string]any{}
		for i, f := range out.Fields {
			row[f.Name] = normalizeWireValue(vals[i], f.DataType)
		}
		raw, e := json.Marshal(row)
		if e != nil {
			return out, e
		}
		remaining -= len(raw)
		if remaining < 0 {
			out.Truncated = true
			break
		}
		out.Rows = append(out.Rows, row)
	}
	out.Total = int64(len(out.Rows))
	return out, rows.Err()
}
