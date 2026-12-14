package app

import (
	"context"
	"database/sql"
	"fmt"
	"strconv"
	"strings"
	"sync"
)

type reportRowIdentity struct {
	Keys       []string
	RowIDAlias string
}

func reportIdentity(fields []Field, table string) (reportRowIdentity, error) {
	identity := reportRowIdentity{}
	actual := fieldMap(fields)
	for _, field := range fields {
		if field.PrimaryKey {
			identity.Keys = append(identity.Keys, field.Name)
		}
	}
	if len(identity.Keys) > 0 {
		return identity, nil
	}
	if _, shadowed := actual["rowid"]; shadowed {
		return identity, Error(409, "row_identity_unavailable", "表 "+table+" 的 rowid 列遮蔽了内部记录标识，请设置主键后维护")
	}
	identity.RowIDAlias = "_rd_editor_rowid"
	for {
		if _, exists := actual[strings.ToLower(identity.RowIDAlias)]; !exists {
			break
		}
		identity.RowIDAlias += "_"
	}
	return identity, nil
}

func reportSearchFilter(field ReportField, value any) (Filter, error) {
	filter := Filter{Field: field.FieldName, Op: "eq", Value: value}
	switch normalizedReportSearch(field) {
	case "无":
		return filter, Error(403, "report_filter_forbidden", "该字段未开放筛选："+field.FieldName)
	case "文本模糊匹配":
		filter.Op = "contains"
	case "数字范围", "日期范围", "日期时间范围":
		values, ok := value.([]any)
		if !ok {
			return filter, Error(400, "invalid_filter", "范围筛选需要两个值")
		}
		filter.Op, filter.Value, filter.Values = "between", nil, values
	case "下拉选项":
		if values, ok := value.([]any); ok {
			filter.Op, filter.Value, filter.Values = "in", nil, values
		}
	}
	return filter, nil
}

func validateReportFilter(filter Filter, fields map[string]ReportField, depth int) error {
	if depth > 16 {
		return Error(400, "filter_too_deep", "筛选条件嵌套过深")
	}
	if filter.Logic != "" || len(filter.Rules) > 0 {
		for _, rule := range filter.Rules {
			if err := validateReportFilter(rule, fields, depth+1); err != nil {
				return err
			}
		}
		return nil
	}
	field, exists := fields[strings.ToLower(filter.Field)]
	if !exists || normalizedReportSearch(field) == "无" {
		return Error(403, "report_filter_forbidden", "该字段未开放筛选："+filter.Field)
	}
	op := strings.ToLower(filter.Op)
	allowed := dashboardEnum(op, "eq", "ne", "is_null", "is_not_null")
	switch normalizedReportSearch(field) {
	case "文本模糊匹配":
		allowed = allowed || dashboardEnum(op, "contains", "starts_with", "ends_with")
	case "数字", "数字范围", "日期", "日期范围", "日期时间", "日期时间范围":
		allowed = allowed || dashboardEnum(op, "lt", "lte", "gt", "gte", "between")
	case "下拉选项":
		allowed = allowed || dashboardEnum(op, "in", "not_in")
	}
	if !allowed {
		return Error(400, "report_filter_operator", "筛选操作与字段配置不匹配")
	}
	return nil
}

func reportFilters(report ReportConfig, req *ResourceExecuteReq) ([]Filter, error) {
	interactive := append([]Filter{}, req.Filters...)
	configured := reportFieldMap(report.Fields)
	for key, value := range req.Params {
		if !parameterPresent(value) {
			continue
		}
		field, exists := configured[strings.ToLower(key)]
		if !exists {
			return nil, Error(400, "unknown_parameter", "未知报表筛选字段："+key)
		}
		filter, err := reportSearchFilter(field, value)
		if err != nil {
			return nil, err
		}
		interactive = append(interactive, filter)
	}
	if len(interactive) > 0 && !report.CanSearch {
		return nil, Error(403, "report_search_disabled", "该报表未开放筛选")
	}
	for _, filter := range interactive {
		if err := validateReportFilter(filter, configured, 0); err != nil {
			return nil, err
		}
	}
	return append(append([]Filter{}, report.FixedFilters...), interactive...), nil
}

func reportProjection(report ReportConfig, schema []Field) ([]Field, []string) {
	actual := fieldMap(schema)
	fields, names := []Field{}, []string{}
	for _, configured := range report.Fields {
		if configured.IsShow || (report.CanDrillDown && configured.DrillDownField != "") {
			if field, exists := actual[strings.ToLower(configured.FieldName)]; exists {
				fields, names = append(fields, field), append(names, field.Name)
			}
		}
	}
	return fields, names
}

func (a *App) queryEditorReport(ctx context.Context, cfg *SharedConfig, req *ResourceExecuteReq) (result *ResourceDataResult, err error) {
	report, err := editorBody[ReportConfig](cfg.Body)
	if err != nil || report.Source == nil {
		return nil, Error(400, "report_source_required", "报表尚未配置直接数据来源")
	}
	source, err := normalizedEditorSource(*report.Source)
	if err != nil {
		return nil, err
	}
	if err = RequireTableOperation(ctx, source.Table, "read"); err != nil {
		return nil, err
	}
	database, err := a.DatasetDB(ctx, source.DatasetID)
	if err != nil {
		return nil, err
	}
	if err = lockDatabase(ctx, database); err != nil {
		return nil, err
	}
	var started int64
	var query string
	unlock := sync.OnceFunc(database.Mu.Unlock)
	defer func() {
		unlock()
		if started != 0 {
			outcome := "success"
			if err != nil {
				outcome = "failed"
			}
			a.QueryAudit(ctx, source.DatasetID, source.Table, "report", query, outcome, since(started))
		}
	}()
	schema, err := a.rawSchema(ctx, database, source.Table)
	if err != nil {
		return nil, err
	}
	if err = validateEditorFields(report.Fields, schema, true); err != nil {
		return nil, err
	}
	if strings.TrimSpace(report.FilterTerm) != "" {
		return nil, Error(400, "structured_filter_required", "请使用结构化固定筛选")
	}
	filters, err := reportFilters(report, req)
	if err != nil {
		return nil, err
	}
	orders, err := reportOrders(report, req.OrderBy)
	if err != nil {
		return nil, err
	}
	limit := req.Limit
	if limit == 0 {
		limit = report.PageSize
		if limit == 0 {
			limit = 50
		}
	}
	queryRequest := QueryRequest{DatasetID: source.DatasetID, Table: source.Table, Filters: filters, OrderBy: orders, Limit: limit, Offset: req.Offset}
	var analysisFields []Field
	if req.analysis {
		shapes := fieldMap(schema)
		for _, column := range report.Fields {
			if field, ok := shapes[strings.ToLower(column.FieldName)]; ok && column.IsShow {
				analysisFields = append(analysisFields, field)
				queryRequest.Fields = append(queryRequest.Fields, field.Name)
			}
		}
		if len(analysisFields) == 0 {
			return nil, Error(400, "report_analysis_fields_required", "该报表没有可分析的显示列")
		}
		queryRequest.allowHiddenOrder = true
	}
	plan, err := a.prepareQuery(queryRequest, schema, true)
	if err != nil {
		return nil, err
	}
	var identity reportRowIdentity
	var identityErr error
	if !req.analysis {
		identity, identityErr = reportIdentity(schema, source.Table)
		if identityErr != nil && (report.CanEdit || report.CanDelete || report.CanDrillDown) {
			return nil, identityErr
		}
	}
	query = plan.querySQL
	if identity.RowIDAlias != "" {
		query = "SELECT rowid AS " + quoteIdentifier(identity.RowIDAlias) + "," + strings.TrimPrefix(query, "SELECT ")
	}
	started = nowUTC()
	tx, rows, err := database.openPage(ctx, query, plan.queryArgs)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	result = &ResourceDataResult{QueryResult: QueryResult{Rows: []map[string]any{}}}
	byteLimit := 0
	if req.analysis {
		byteLimit = reportAnalysisBytes
	}
	_, fullRows, scanErr := scanRowsWithin(rows, byteLimit)
	closeErr := rows.Close()
	if scanErr != nil {
		return nil, scanErr
	}
	if closeErr != nil {
		return nil, closeErr
	}
	if req.analysis {
		if err = tx.QueryRowContext(ctx, plan.countSQL, plan.countArgs...).Scan(&result.Total); err != nil {
			return nil, err
		}
		result.Fields, result.Rows = analysisFields, fullRows
		return result, tx.Commit()
	}
	result.Total, result.Summary, err = queryEditorTotals(ctx, tx, source, report, schema, filters, plan, len(fullRows))
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	// The page and totals belong to one completed snapshot. Projection and
	// signing use only the copied rows and must not block the next query.
	unlock()
	var projection []string
	result.Fields, projection = reportProjection(report, schema)
	result.Rows = make([]map[string]any, 0, len(fullRows))
	if identityErr == nil {
		result.RowTokens = make([]string, 0, len(fullRows))
	}
	for _, full := range fullRows {
		var rowID *int64
		if identity.RowIDAlias != "" {
			value, parseErr := strconv.ParseInt(fmt.Sprint(full[identity.RowIDAlias]), 10, 64)
			if parseErr != nil {
				return nil, Error(500, "invalid_row_identity", "读取记录标识失败")
			}
			rowID = &value
			delete(full, identity.RowIDAlias)
		}
		item := make(map[string]any, len(projection))
		for _, name := range projection {
			item[name] = full[name]
		}
		result.Rows = append(result.Rows, item)
		if identityErr == nil {
			token, tokenErr := a.signEditorRow(ctx, cfg, source, identity, rowID, full)
			if tokenErr != nil {
				return nil, tokenErr
			}
			result.RowTokens = append(result.RowTokens, token)
		}
	}
	return result, nil
}

// Count and sums use the same authorized predicates. Scan by position so a
// business column cannot collide with the generated count column.
func queryEditorTotals(ctx context.Context, tx *sql.Tx, source EditorSource, report ReportConfig, schema []Field, filters []Filter, plan queryPlan, size int) (int64, map[string]any, error) {
	columns := []string{"COUNT(*)"}
	var names []string
	if report.UseSummary {
		actual := fieldMap(schema)
		for _, field := range report.Fields {
			if field.CanSummary {
				name := actual[strings.ToLower(field.FieldName)].Name
				columns = append(columns, "SUM("+quoteIdentifier(name)+")")
				names = append(names, name)
			}
		}
	}
	if len(names) == 0 {
		total, err := plan.pageTotal(ctx, tx, size)
		return total, nil, err
	}
	where, args, err := editorWhere(filters, schema)
	if err != nil {
		return 0, nil, err
	}
	rows, err := tx.QueryContext(ctx, "SELECT "+strings.Join(columns, ",")+" FROM "+qualifiedTable(source.Table)+where, args...)
	if err != nil {
		return 0, nil, err
	}
	defer rows.Close()
	fields, err := rowFields(rows)
	if err != nil {
		return 0, nil, err
	}
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return 0, nil, err
		}
		return 0, nil, sql.ErrNoRows
	}
	var total int64
	values := make([]any, len(names))
	dest := []any{&total}
	for i := range values {
		dest = append(dest, &values[i])
	}
	if err := rows.Scan(dest...); err != nil {
		return 0, nil, err
	}
	summary := make(map[string]any, len(names))
	for i, name := range names {
		summary[name] = normalizeWireValue(values[i], fields[i+1].DataType)
	}
	return total, summary, rows.Close()
}

func reportDrillMappings(source, target ReportConfig) (map[string]string, error) {
	fields, seen, mappings := reportFieldMap(target.Fields), map[string]bool{}, map[string]string{}
	for _, field := range source.Fields {
		if field.DrillDownField == "" {
			continue
		}
		targetField, exists := fields[strings.ToLower(field.DrillDownField)]
		if !exists || normalizedReportSearch(targetField) == "无" || seen[strings.ToLower(targetField.FieldName)] {
			return nil, Error(400, "invalid_drilldown", "下钻目标字段必须已开放筛选且不能重复绑定")
		}
		seen[strings.ToLower(targetField.FieldName)] = true
		mappings[field.FieldName] = targetField.FieldName
	}
	if len(mappings) == 0 {
		return nil, Error(400, "invalid_drilldown", "请至少绑定一个下钻筛选字段")
	}
	return mappings, nil
}
