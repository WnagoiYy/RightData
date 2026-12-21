package app

import (
	"context"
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
	case "年份范围", "月份范围", "数字范围", "日期范围", "日期时间范围":
		values, ok := value.([]any)
		if !ok {
			return filter, Error(400, "invalid_filter", "范围筛选需要两个值")
		}
		filter.Op, filter.Value, filter.Values = "between", nil, values
	case "下拉选项", "下拉选项(自动读取)":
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
	case "年份", "年份范围", "月份", "月份范围", "数字", "数字范围", "日期", "日期范围", "日期时间", "日期时间范围":
		allowed = allowed || dashboardEnum(op, "lt", "lte", "gt", "gte", "between")
	case "下拉选项", "下拉选项(自动读取)":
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

// Use the same tie breakers for preview, paging and export. Clearing sort stays unordered.
func stableReportOrders(orders []Order, schema []Field) []Order {
	if len(orders) == 0 {
		return orders
	}
	for _, field := range schema {
		if !field.PrimaryKey || validatePublicIdentifier(field.Name, "排序字段") != nil {
			continue
		}
		found := false
		for _, order := range orders {
			if strings.EqualFold(order.Field, field.Name) {
				found = true
				break
			}
		}
		if !found {
			orders = append(orders, Order{Field: field.Name, Direction: "asc"})
		}
	}
	return orders
}

func (a *App) queryEditorReport(ctx context.Context, cfg *SharedConfig, req *ResourceExecuteReq) (result *ResourceDataResult, err error) {
	report, err := editorBody[ReportConfig](cfg.Body)
	if err != nil || report.Source == nil {
		return nil, Error(400, "report_source_required", "报表尚未配置直接数据来源")
	}
	bindings, err := applyReportPermission(ctx, &report)
	if err != nil {
		return nil, err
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
	database, release, err := a.borrowReader(ctx, source.DatasetID, source.Table, database, true)
	if err != nil {
		return nil, err
	}
	var started int64
	var query string
	unlock := sync.OnceFunc(release)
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
	if req.OptionField != "" {
		key := strings.ToLower(req.OptionField)
		field, ok := reportFieldMap(report.Fields)[key]
		actual := fieldMap(schema)
		column, exists := actual[key]
		if !report.CanSearch || !ok || !exists || normalizedReportSearch(field) != "下拉选项(自动读取)" {
			return nil, Error(403, "report_options_forbidden", "该字段未开放自动读取选项")
		}
		where, args, _, err := compileFilter(combineQueryFilters(filters), actual, func(f Field) (string, []any) { return quoteIdentifier(f.Name), nil })
		if err != nil {
			return nil, err
		}
		name := quoteIdentifier(column.Name)
		value := "CAST(" + name + " AS VARCHAR)"
		query = "SELECT DISTINCT " + name + " FROM " + qualifiedTable(source.Table) + " WHERE trim(" + value + ") <> ''"
		if where != "" {
			query += " AND (" + where + ")"
		}
		if req.OptionSearch != "" {
			query += " AND contains(lower(" + value + "), lower(?))"
			args = append(args, req.OptionSearch)
		}
		limit := 200
		if max := a.Config.MaxResultRows; max > 0 && max < limit {
			limit = max
		}
		query += " ORDER BY 1 LIMIT ?"
		started = nowUTC()
		tx, rows, err := database.openPage(ctx, query, append(args, limit))
		if err != nil {
			return nil, err
		}
		defer tx.Rollback()
		defer rows.Close()
		_, options, err := scanRowsWithin(rows, reportAnalysisBytes)
		if err != nil {
			return nil, err
		}
		return &ResourceDataResult{QueryResult: QueryResult{Fields: []Field{column}, Rows: options, Total: int64(len(options))}}, nil
	}
	orders, err := reportOrders(report, req.OrderBy, req.ClearSort)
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
	queryRequest := QueryRequest{DatasetID: source.DatasetID, Table: source.Table, Filters: filters, OrderBy: stableReportOrders(orders, schema), Limit: limit, Offset: req.Offset}
	project := req.VisibleOnly && !report.CanEdit && !report.CanDelete && !report.CanDrillDown
	var analysisFields []Field
	if req.analysis || project {
		shapes := fieldMap(schema)
		for _, column := range report.Fields {
			if field, ok := shapes[strings.ToLower(column.FieldName)]; ok && column.IsShow {
				analysisFields = append(analysisFields, field)
				queryRequest.Fields = append(queryRequest.Fields, field.Name)
			}
		}
		if len(analysisFields) == 0 && req.analysis {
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
	if !req.analysis && !project {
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
	result = &ResourceDataResult{BoundValues: bindings, QueryResult: QueryResult{Rows: []map[string]any{}}}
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
	result.Total, err = plan.pageTotal(ctx, tx, len(fullRows))
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	// The page and row count belong to one completed snapshot. Projection and
	// signing use only the copied rows and must not block the next query.
	unlock()
	if project {
		result.Fields = analysisFields
		if len(analysisFields) > 0 {
			result.Rows = fullRows
		} else {
			for range fullRows {
				result.Rows = append(result.Rows, map[string]any{})
			}
		}
		return result, nil
	}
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
