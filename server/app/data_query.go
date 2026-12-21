package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Prepare lazily so a database used only for a backup or startup scan does
// not retain plans. Callers already hold the dataset lock.
func (db *Database) catalogRows(ctx context.Context, stmt **sql.Stmt, query, table string) (*sql.Rows, error) {
	db.catalogMu.Lock()
	if *stmt == nil {
		plan, err := db.DB.PrepareContext(ctx, query)
		if err != nil {
			db.catalogMu.Unlock()
			return nil, err
		}
		*stmt = plan
	}
	plan := *stmt
	db.catalogMu.Unlock()
	return plan.QueryContext(ctx, table)
}

// Plain reads only need the columns. Always read the current catalog.
func rawColumns(ctx context.Context, database *Database, table string) ([]Field, error) {
	if err := validatePublicIdentifier(table, "表"); err != nil {
		return nil, err
	}
	rows, err := database.catalogRows(ctx, &database.columns, `SELECT c.column_name,c.data_type,c.is_nullable,c.column_default,c.column_index
		FROM duckdb_columns() c
		WHERE c.database_name=current_database() AND c.schema_name='main' AND c.table_name=?
		  AND NOT c.internal ORDER BY c.column_index`, table)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var fields []Field
	for rows.Next() {
		var f Field
		var defaultValue sql.NullString
		if err := rows.Scan(&f.Name, &f.DataType, &f.Nullable, &defaultValue, &f.Ordinal); err != nil {
			return nil, err
		}
		normalized, err := normalizeFieldType(f.DataType)
		if err != nil {
			return nil, err
		}
		f.DataType = normalized
		if defaultValue.Valid {
			f.Default = defaultValue.String
		}
		fields = append(fields, f)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if len(fields) == 0 {
		return nil, Error(404, "table_not_found", "数据表不存在")
	}
	return fields, nil
}

func (a *App) rawSchema(ctx context.Context, database *Database, table string) ([]Field, error) {
	fields, err := rawColumns(ctx, database, table)
	if err != nil {
		return nil, err
	}
	constraints, err := database.catalogRows(ctx, &database.constraints, `SELECT constraint_type,unnest(constraint_column_names)
		FROM duckdb_constraints() WHERE database_name=current_database() AND schema_name='main'
		  AND table_name=? AND constraint_type IN ('PRIMARY KEY','UNIQUE')`, table)
	if err != nil {
		return nil, err
	}
	defer constraints.Close()
	indexes := map[string]int{}
	for i, f := range fields {
		indexes[strings.ToLower(f.Name)] = i
	}
	for constraints.Next() {
		var kind, column string
		if err := constraints.Scan(&kind, &column); err != nil {
			return nil, err
		}
		if i, ok := indexes[strings.ToLower(column)]; ok {
			if kind == "PRIMARY KEY" {
				fields[i].PrimaryKey = true
			}
			if kind == "UNIQUE" {
				fields[i].Unique = true
			}
		}
	}
	if err := constraints.Err(); err != nil {
		return nil, err
	}
	return fields, nil
}

func fieldMap(fields []Field) map[string]Field {
	out := make(map[string]Field, len(fields))
	for _, f := range fields {
		out[strings.ToLower(f.Name)] = f
	}
	return out
}

// ListDatasets returns the minimal client-facing registry. Storage paths,
// passwords and ownership remain confined to database operations APIs.
func (a *App) ListDatasets(ctx context.Context) ([]DatasetSummary, error) {
	if _, err := Require(ctx, "data.read"); err != nil {
		return nil, err
	}
	rows, err := a.DB.QueryContext(ctx, `SELECT f.id,COALESCE((SELECT NULLIF(c.name,'') FROM connections c WHERE c.file_id=f.id ORDER BY c.created_at,c.id LIMIT 1),f.name) FROM data_files f WHERE f.kind='business' ORDER BY 2,f.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []DatasetSummary
	for rows.Next() {
		var item DatasetSummary
		if err := rows.Scan(&item.ID, &item.Name); err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	sqlDatasetNames(result)
	return result, rows.Err()
}

// Schema returns the public fields of a business table to data readers.
func (a *App) Schema(ctx context.Context, datasetID, table string) ([]Field, error) {
	return a.SchemaForOperation(ctx, datasetID, table, "read")
}

// SchemaForOperation is useful to imports where a writer may not have read permission.
func (a *App) SchemaForOperation(ctx context.Context, datasetID, table, operation string) ([]Field, error) {
	if err := RequireTableOperation(ctx, table, operation); err != nil {
		return nil, err
	}
	database, err := a.DatasetDB(ctx, datasetID)
	if err != nil {
		return nil, err
	}
	if err := database.share(ctx); err != nil {
		return nil, err
	}
	defer database.unshare()
	return a.rawSchema(ctx, database, table)
}

func (a *App) ListTables(ctx context.Context, datasetID string) ([]string, error) {
	selection, err := a.tableSelection(ctx, datasetID, "", false, false)
	if err != nil {
		return nil, err
	}
	return selection.Tables, nil
}

// The optional preview only visits the first visible dataset if it is already
// open and idle. Explicit requests keep their original cancellable wait.
func (a *App) tableSelection(ctx context.Context, datasetID, preferred string, withSchema, preview bool) (*TablesAPIResponse, error) {
	if _, err := Require(ctx, "data.read"); err != nil {
		return nil, err
	}
	var database *Database
	if preview {
		if !a.mu.TryLock() {
			return nil, nil
		}
		database = a.handles[datasetID]
		ready := !a.closed && database != nil && database.Mu.TryLock()
		a.mu.Unlock()
		if !ready {
			return nil, nil
		}
		defer database.Mu.Unlock()
	} else {
		var err error
		database, err = a.DatasetDB(ctx, datasetID)
		if err != nil {
			return nil, err
		}
		if err = database.share(ctx); err != nil {
			return nil, err
		}
		defer database.unshare()
	}
	tables, views, err := tableNames(ctx, database)
	if err != nil {
		return nil, err
	}
	res := &TablesAPIResponse{Tables: tables, Views: views}
	if withSchema && len(tables) > 0 {
		selected := tables[0]
		if preferred != "" && slices.Contains(tables, preferred) {
			selected = preferred
		}
		// An unsupported schema must not hide other tables. The client can
		// request it separately and surface the normal schema error.
		if RequireTableOperation(ctx, selected, "read") == nil {
			if fields, err := a.rawSchema(ctx, database, selected); err == nil {
				res.Selected, res.Fields = selected, fields
			}
		}
	}
	return res, nil
}

func tableNames(ctx context.Context, database *Database) ([]string, []string, error) {
	rows, err := database.DB.QueryContext(ctx, `SELECT table_name, table_type='VIEW' FROM information_schema.tables
 WHERE table_catalog=current_database() AND table_schema='main' AND NOT starts_with(lower(table_name),'_rd_')
 ORDER BY table_name`)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var tables, views []string
	names := map[string]bool{}
	for rows.Next() {
		var table string
		var view bool
		if err := rows.Scan(&table, &view); err != nil {
			return nil, nil, err
		}
		tables = append(tables, table)
		if view {
			views = append(views, table)
			names[strings.ToLower(table)] = true
		}
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	database.viewMu.Lock()
	database.views = names
	database.viewMu.Unlock()
	return tables, views, nil
}

type filterCompiler struct {
	fields map[string]Field
	ref    func(Field) (string, []any)
	count  int
}

func (c *filterCompiler) compile(f Filter, depth int) (string, []any, []string, error) {
	if depth > 16 {
		return "", nil, nil, Error(400, "filter_too_deep", "筛选条件嵌套过深")
	}
	if len(f.Rules) > 0 || f.Logic != "" {
		logic := strings.ToLower(strings.TrimSpace(f.Logic))
		if logic == "" {
			logic = "and"
		}
		if logic != "and" && logic != "or" {
			return "", nil, nil, Error(400, "invalid_filter", "筛选逻辑仅支持 and 或 or")
		}
		if len(f.Rules) == 0 {
			return "", nil, nil, Error(400, "invalid_filter", "组合筛选不能为空")
		}
		parts := make([]string, 0, len(f.Rules))
		var args []any
		var cols []string
		for _, rule := range f.Rules {
			part, partArgs, partCols, err := c.compile(rule, depth+1)
			if err != nil {
				return "", nil, nil, err
			}
			parts = append(parts, "("+part+")")
			args = append(args, partArgs...)
			cols = append(cols, partCols...)
		}
		return strings.Join(parts, " "+strings.ToUpper(logic)+" "), args, cols, nil
	}
	c.count++
	if c.count > 100 {
		return "", nil, nil, Error(400, "too_many_filters", "筛选条件过多")
	}
	field, ok := c.fields[strings.ToLower(f.Field)]
	if !ok {
		return "", nil, nil, Error(400, "unknown_field", "筛选字段不存在")
	}
	ref, refArgs := c.ref(field)
	op := strings.ToLower(strings.TrimSpace(f.Op))
	col := []string{field.Name}
	switch op {
	case "eq", "ne", "lt", "lte", "gt", "gte":
		if f.Value == nil {
			if op == "eq" {
				return ref + " IS NULL", refArgs, col, nil
			}
			if op == "ne" {
				return ref + " IS NOT NULL", refArgs, col, nil
			}
			return "", nil, nil, Error(400, "invalid_filter", "空值只支持 eq 或 ne")
		}
		value, err := coerceValue(f.Value, field)
		if err != nil {
			return "", nil, nil, err
		}
		operators := map[string]string{"eq": "=", "ne": "<>", "lt": "<", "lte": "<=", "gt": ">", "gte": ">="}
		return ref + " " + operators[op] + " CAST(? AS " + field.DataType + ")", append(refArgs, value), col, nil
	case "in", "not_in":
		if len(f.Values) == 0 {
			if op == "in" {
				return "FALSE", nil, col, nil
			}
			return "TRUE", nil, col, nil
		}
		marks := make([]string, len(f.Values))
		values := make([]any, len(f.Values))
		for i := range marks {
			marks[i] = "CAST(? AS " + field.DataType + ")"
			value, err := coerceValue(f.Values[i], field)
			if err != nil {
				return "", nil, nil, err
			}
			values[i] = value
		}
		keyword := "IN"
		if op == "not_in" {
			keyword = "NOT IN"
		}
		return ref + " " + keyword + " (" + strings.Join(marks, ",") + ")", append(refArgs, values...), col, nil
	case "between":
		if len(f.Values) != 2 {
			return "", nil, nil, Error(400, "invalid_filter", "between 需要两个值")
		}
		first, err := coerceValue(f.Values[0], field)
		if err != nil {
			return "", nil, nil, err
		}
		second, err := coerceValue(f.Values[1], field)
		if err != nil {
			return "", nil, nil, err
		}
		return ref + " BETWEEN CAST(? AS " + field.DataType + ") AND CAST(? AS " + field.DataType + ")", append(refArgs, first, second), col, nil
	case "is_null":
		return ref + " IS NULL", refArgs, col, nil
	case "is_not_null":
		return ref + " IS NOT NULL", refArgs, col, nil
	case "like":
		value, ok := f.Value.(string)
		if field.DataType != "VARCHAR" || !ok {
			return "", nil, nil, Error(400, "invalid_filter", "LIKE 需要文本字段和字符串值")
		}
		return ref + " LIKE CAST(? AS VARCHAR)", append(refArgs, value), col, nil
	case "contains", "starts_with", "ends_with":
		if field.DataType != "VARCHAR" {
			return "", nil, nil, Error(400, "invalid_filter", "文本匹配仅支持 VARCHAR 字段")
		}
		value, ok := f.Value.(string)
		if !ok {
			return "", nil, nil, Error(400, "invalid_filter", "文本匹配值必须是字符串")
		}
		value = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(value)
		if op == "contains" {
			value = "%" + value + "%"
		} else if op == "starts_with" {
			value += "%"
		} else {
			value = "%" + value
		}
		return ref + ` LIKE CAST(? AS VARCHAR) ESCAPE '\'`, append(refArgs, value), col, nil
	default:
		return "", nil, nil, Error(400, "unsupported_filter", "不支持的筛选操作")
	}
}

func compileFilter(f *Filter, fields map[string]Field, ref func(Field) (string, []any)) (string, []any, []string, error) {
	if f == nil {
		return "", nil, nil, nil
	}
	return (&filterCompiler{fields: fields, ref: ref}).compile(*f, 0)
}

func combineQueryFilters(filters []Filter) *Filter {
	if len(filters) == 0 {
		return nil
	}
	if len(filters) == 1 {
		return &filters[0]
	}
	return &Filter{Logic: "and", Rules: filters}
}

func (a *App) Query(ctx context.Context, req QueryRequest) (result QueryResult, err error) {
	started := nowUTC()
	if a.Config.QueryTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, a.Config.QueryTimeout)
		defer cancel()
	}
	sqlTemplate := ""
	defer func() {
		outcome := "success"
		if err != nil {
			outcome = "failed"
		}
		a.auditDataQuery(ctx, req, sqlTemplate, outcome, since(started))
	}()
	if err = RequireTableOperation(ctx, req.Table, "read"); err != nil {
		return QueryResult{}, err
	}
	database, err := a.DatasetDB(ctx, req.DatasetID)
	if err != nil {
		return QueryResult{}, err
	}
	// Backup and schema operations share this lock. Hold it through row scanning
	// so a completed checkpoint can be copied without a new query starting.
	database, release, err := a.borrowReader(ctx, req.DatasetID, req.Table, database, false)
	if err != nil {
		return QueryResult{}, err
	}
	defer release()
	fields, err := rawColumns(ctx, database, req.Table)
	if err != nil {
		return QueryResult{}, err
	}
	plan, err := a.prepareQuery(req, fields, true)
	if err != nil {
		return QueryResult{}, err
	}
	sqlTemplate = plan.querySQL
	plan.countStmt = database.total.prepare(ctx, database.DB, plan.countSQL, plan.countArgs)
	tx, rows, err := database.openPage(ctx, plan.querySQL, plan.queryArgs)
	if err != nil {
		return QueryResult{}, err
	}
	defer tx.Rollback()
	defer rows.Close()
	resultFields, resultRows, err := scanRows(rows)
	if err != nil {
		return QueryResult{}, err
	}
	if err := rows.Close(); err != nil {
		return QueryResult{}, err
	}
	total, err := plan.pageTotal(ctx, tx, len(resultRows))
	if err != nil {
		return QueryResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return QueryResult{}, err
	}
	return QueryResult{Fields: resultFields, Rows: resultRows, Total: total}, nil
}

type queryPlan struct {
	querySQL      string
	queryArgs     []any
	countSQL      string
	countArgs     []any
	countStmt     *sql.Stmt
	limit, offset int
}

// An incomplete page reaches the end, except when the offset is past it.
// Call only on a fully consumed result, never a byte-truncated preview.
func (p queryPlan) pageTotal(ctx context.Context, tx *sql.Tx, size int) (int64, error) {
	if size < p.limit && (size != 0 || p.offset == 0) {
		return int64(p.offset) + int64(size), nil
	}
	var total int64
	if p.countStmt != nil {
		err := tx.StmtContext(ctx, p.countStmt).QueryRowContext(ctx, p.countArgs...).Scan(&total)
		return total, err
	}
	err := tx.QueryRowContext(ctx, p.countSQL, p.countArgs...).Scan(&total)
	return total, err
}

// Only compiler-selected function names and catalog-resolved fields enter SQL.
func aggregateSQL(aggregate Aggregate, fields map[string]Field) (string, error) {
	fn := strings.ToLower(aggregate.Function)
	sqlFn := map[string]string{"sum": "SUM", "count": "COUNT", "count_distinct": "COUNT", "avg": "AVG", "min": "MIN", "max": "MAX"}[fn]
	if sqlFn == "" {
		return "", Error(400, "unsupported_aggregate", "不支持的聚合函数")
	}
	target := "*"
	if aggregate.Field != "" && aggregate.Field != "*" {
		field, ok := fields[strings.ToLower(aggregate.Field)]
		if !ok {
			return "", Error(400, "unknown_field", "查询字段不存在")
		}
		target = quoteIdentifier(field.Name)
	} else if fn != "count" {
		return "", Error(400, "invalid_aggregate", "该聚合函数必须指定字段")
	}
	if fn == "count_distinct" {
		target = "DISTINCT " + target
	}
	return sqlFn + "(" + target + ")", nil
}

func (a *App) prepareQuery(req QueryRequest, fields []Field, paged bool) (queryPlan, error) {
	allFields := fieldMap(fields)
	available := make([]string, 0, len(fields))
	for _, field := range fields {
		available = append(available, field.Name)
	}
	selected := append([]string(nil), req.Fields...)
	if len(selected) == 0 {
		if len(req.Aggregates) > 0 {
			selected = append(selected, req.GroupBy...)
		} else {
			selected = available
		}
	}
	required := append(append(append([]string{}, selected...), req.GroupBy...), filterColumns(req.Filters...)...)
	for _, aggregate := range req.Aggregates {
		if aggregate.Field != "" && aggregate.Field != "*" {
			required = append(required, aggregate.Field)
		}
	}
	for i, column := range required {
		field, ok := allFields[strings.ToLower(column)]
		if !ok {
			return queryPlan{}, Error(400, "unknown_field", "查询字段不存在")
		}
		required[i] = field.Name
	}
	if len(req.Aggregates) > 0 {
		groups := map[string]struct{}{}
		for _, group := range req.GroupBy {
			groups[strings.ToLower(group)] = struct{}{}
		}
		for _, column := range selected {
			if _, ok := groups[strings.ToLower(column)]; !ok {
				return queryPlan{}, Error(400, "invalid_group", "非聚合字段必须出现在 groupBy 中")
			}
		}
	}
	selectParts := make([]string, 0, len(selected)+len(req.Aggregates))
	outputNames := map[string]struct{}{}
	for _, column := range selected {
		field := allFields[strings.ToLower(column)]
		if _, exists := outputNames[strings.ToLower(field.Name)]; exists {
			return queryPlan{}, Error(400, "duplicate_field", "查询结果字段重名")
		}
		selectParts = append(selectParts, quoteIdentifier(field.Name))
		outputNames[strings.ToLower(field.Name)] = struct{}{}
	}
	for _, aggregate := range req.Aggregates {
		expression, err := aggregateSQL(aggregate, allFields)
		if err != nil {
			return queryPlan{}, err
		}
		if validatePublicIdentifier(aggregate.Alias, "聚合别名") != nil {
			return queryPlan{}, Error(400, "invalid_alias", "聚合别名无效")
		}
		if _, exists := outputNames[strings.ToLower(aggregate.Alias)]; exists {
			return queryPlan{}, Error(400, "duplicate_alias", "查询结果字段重名")
		}
		selectParts = append(selectParts, expression+" AS "+quoteIdentifier(aggregate.Alias))
		outputNames[strings.ToLower(aggregate.Alias)] = struct{}{}
	}
	if len(selectParts) == 0 {
		return queryPlan{}, Error(400, "empty_select", "查询字段不能为空")
	}
	userWhere, userArgs, _, err := compileFilter(combineQueryFilters(req.Filters), allFields, func(f Field) (string, []any) { return quoteIdentifier(f.Name), nil })
	if err != nil {
		return queryPlan{}, err
	}
	whereParts := []string{}
	args := []any{}
	if userWhere != "" {
		whereParts = append(whereParts, "("+userWhere+")")
		args = append(args, userArgs...)
	}
	fromWhere := " FROM " + qualifiedTable(req.Table)
	if len(whereParts) > 0 {
		fromWhere += " WHERE " + strings.Join(whereParts, " AND ")
	}
	groupSQL := ""
	if len(req.GroupBy) > 0 {
		parts := make([]string, len(req.GroupBy))
		for i, group := range req.GroupBy {
			parts[i] = quoteIdentifier(allFields[strings.ToLower(group)].Name)
		}
		groupSQL = " GROUP BY " + strings.Join(parts, ",")
	}
	querySQL := "SELECT " + strings.Join(selectParts, ",") + fromWhere + groupSQL
	for _, order := range req.OrderBy {
		if _, ok := outputNames[strings.ToLower(order.Field)]; !ok {
			_, actual := allFields[strings.ToLower(order.Field)]
			if !req.allowHiddenOrder || !actual || len(req.Aggregates) > 0 || len(req.GroupBy) > 0 {
				return queryPlan{}, Error(400, "invalid_order", "排序字段必须出现在查询结果中")
			}
		}
		direction := strings.ToUpper(order.Direction)
		if direction == "" {
			direction = "ASC"
		}
		if direction != "ASC" && direction != "DESC" {
			return queryPlan{}, Error(400, "invalid_order", "排序方向仅支持 ASC 或 DESC")
		}
		if validatePublicIdentifier(order.Field, "排序字段") != nil {
			return queryPlan{}, Error(400, "invalid_order", "排序字段无效")
		}
		if !strings.Contains(querySQL, " ORDER BY ") {
			querySQL += " ORDER BY "
		} else {
			querySQL += ","
		}
		querySQL += quoteIdentifier(order.Field) + " " + direction
	}
	if req.workflowPage {
		// A partial user sort (or none) needs deterministic tie breakers across
		// pages. Use only output positions, so aggregates and SELECT * work too.
		seen := make(map[string]bool, len(req.OrderBy))
		for _, order := range req.OrderBy {
			seen[strings.ToLower(order.Field)] = true
		}
		for i := range selectParts {
			var name string
			if i < len(selected) {
				name = selected[i]
			} else {
				name = req.Aggregates[i-len(selected)].Alias
			}
			if seen[strings.ToLower(name)] {
				continue
			}
			if len(seen) == 0 {
				querySQL += " ORDER BY "
			} else {
				querySQL += ","
			}
			querySQL += strconv.Itoa(i + 1)
			seen[strings.ToLower(name)] = true
		}
	}
	queryArgs := append([]any(nil), args...)
	limit := req.Limit
	if paged {
		maxRows := a.Config.MaxResultRows
		if maxRows <= 0 {
			maxRows = 1000
		}
		if limit <= 0 {
			limit = maxRows
		}
		if limit > maxRows {
			return queryPlan{}, Error(400, "result_limit_exceeded", "查询条数超过限制")
		}
		if req.Offset < 0 {
			return queryPlan{}, Error(400, "invalid_offset", "分页偏移不能为负数")
		}
		querySQL += " LIMIT ? OFFSET ?"
		queryArgs = append(queryArgs, limit, req.Offset)
	} else if req.Limit != 0 || req.Offset != 0 {
		return queryPlan{}, Error(400, "export_pagination_forbidden", "全量流式查询不接受分页参数")
	}
	countSQL := "SELECT COUNT(*)" + fromWhere
	countArgs := append([]any(nil), args...)
	if groupSQL != "" {
		countSQL = "SELECT COUNT(*) FROM (SELECT 1" + fromWhere + groupSQL + ") AS " + quoteIdentifier("_rd_count")
	} else if len(req.Aggregates) > 0 {
		// An ungrouped aggregate returns one row, including for an empty input.
		countSQL = "SELECT 1"
		countArgs = nil
	}
	return queryPlan{querySQL: querySQL, queryArgs: queryArgs, countSQL: countSQL, countArgs: countArgs, limit: limit, offset: req.Offset}, nil
}

// StreamQuery emits one authorized, lossless row at a time from a single
// DuckDB snapshot. Export requires both read and export scopes.
func (a *App) StreamQuery(ctx context.Context, req QueryRequest, operation string, onSchema func([]Field) error, onRow func([]any) error) (total int64, err error) {
	// Callers of the public stream may retain each row.
	return a.streamQuery(ctx, req, operation, onSchema, func(width int) []any {
		return make([]any, width)
	}, onRow)
}

func (a *App) streamQuery(ctx context.Context, req QueryRequest, operation string, onSchema func([]Field) error, newRow func(int) []any, onRow func([]any) error) (total int64, err error) {
	started := nowUTC()
	sqlTemplate := ""
	queryKind := QueryKind(ctx)
	if operation == "export" {
		queryKind = "export"
	}
	defer func() {
		if sqlTemplate == "" {
			return
		}
		outcome := "success"
		if err != nil {
			outcome = "failed"
		}
		a.QueryAudit(ctx, req.DatasetID, req.Table, queryKind, sqlTemplate, outcome, since(started))
	}()
	operations := []string{"read"}
	if operation == "export" {
		operations = append(operations, "export")
	} else if operation != "read" {
		return 0, Error(400, "invalid_operation", "流式查询仅支持 read 或 export")
	}
	for _, op := range operations {
		if err := RequireTableOperation(ctx, req.Table, op); err != nil {
			return 0, err
		}
	}
	database, err := a.DatasetDB(ctx, req.DatasetID)
	if err != nil {
		return 0, err
	}
	database, release, err := a.borrowReader(ctx, req.DatasetID, req.Table, database, false)
	if err != nil {
		return 0, err
	}
	defer release()
	fields, err := rawColumns(ctx, database, req.Table)
	if err != nil {
		return 0, err
	}
	plan, err := a.prepareQuery(req, fields, false)
	if err != nil {
		return 0, err
	}
	if req.exportMaxRows > 0 {
		plan.querySQL += " LIMIT ?"
		plan.queryArgs = append(plan.queryArgs, req.exportMaxRows)
	}
	sqlTemplate = plan.querySQL
	tx, err := database.DB.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, plan.querySQL, plan.queryArgs...)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	resultFields, err := rowFields(rows)
	if err != nil {
		return 0, err
	}
	if onSchema != nil {
		if err = onSchema(resultFields); err != nil {
			return 0, err
		}
	}
	pointers := make([]any, len(resultFields))
	for rows.Next() {
		values := newRow(len(resultFields))
		for i := range values {
			pointers[i] = &values[i]
		}
		if err = rows.Scan(pointers...); err != nil {
			return 0, err
		}
		for i := range values {
			values[i] = normalizeWireValue(values[i], resultFields[i].DataType)
		}
		if onRow != nil {
			if err = onRow(values); err != nil {
				return 0, err
			}
		}
		total++
	}
	if err = rows.Err(); err != nil {
		return 0, err
	}
	if err = rows.Close(); err != nil {
		return 0, err
	}
	if err = tx.Commit(); err != nil {
		return 0, err
	}
	return total, nil
}

func filterColumns(filters ...Filter) []string {
	var out []string
	var walk func(Filter)
	walk = func(f Filter) {
		if f.Field != "" {
			out = append(out, f.Field)
		}
		for _, r := range f.Rules {
			walk(r)
		}
	}
	for _, f := range filters {
		walk(f)
	}
	return out
}

func scanRows(rows *sql.Rows) ([]Field, []map[string]any, error) {
	return scanRowsWithin(rows, 0)
}

func scanRowsWithin(rows *sql.Rows, byteLimit int) ([]Field, []map[string]any, error) {
	fields, err := rowFields(rows)
	if err != nil {
		return nil, nil, err
	}
	columns, err := rows.Columns()
	if err != nil {
		return nil, nil, err
	}
	result := make([]map[string]any, 0)
	values := make([]any, len(columns))
	pointers := make([]any, len(columns))
	for i := range values {
		pointers[i] = &values[i]
	}
	for rows.Next() {
		if err := rows.Scan(pointers...); err != nil {
			return nil, nil, err
		}
		row := make(map[string]any, len(columns))
		for i, name := range columns {
			row[name] = normalizeWireValue(values[i], fields[i].DataType)
		}
		if byteLimit > 0 {
			encoded, err := json.Marshal(row)
			if err != nil {
				return nil, nil, err
			}
			cost := len(encoded) + 1
			if cost >= byteLimit {
				break
			}
			byteLimit -= cost
		}
		result = append(result, row)
	}
	return fields, result, rows.Err()
}

func rowFields(rows *sql.Rows) ([]Field, error) {
	columns, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	types, err := rows.ColumnTypes()
	if err != nil {
		return nil, err
	}
	fields := make([]Field, len(columns))
	for i, name := range columns {
		typ := types[i].DatabaseTypeName()
		normalized, e := normalizeFieldType(typ)
		if e != nil {
			return nil, e
		}
		fields[i] = Field{Name: name, DataType: normalized, Nullable: true, Ordinal: i + 1}
	}
	return fields, nil
}

func nowUTC() int64                   { return timeNow().UnixNano() }
func since(start int64) time.Duration { return time.Duration(timeNow().UnixNano() - start) }

var timeNow = func() time.Time { return time.Now().UTC() }
