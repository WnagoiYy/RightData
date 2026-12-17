package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
)

func normalizeEditorWidget(widget *DashboardWidget) {
	if filter := widget.FilterQuery; filter != nil && len(filter.Rules) == 0 && filter.Field == "" && filter.Op == "" && dashboardEnum(strings.ToLower(filter.Logic), "", "and") {
		widget.FilterQuery = nil // The migrated editor uses an empty AND group for no fixed conditions.
	}
	if widget.Type == "metric" {
		widget.Type = "kpi"
	}
	if widget.Dimension == "" {
		widget.Dimension = widget.CategoryField
	}
	if widget.Measure == "" {
		widget.Measure = widget.ValueField
	}
	if widget.Aggregation == "" {
		widget.Aggregation = "count"
	}
	widget.Aggregation = strings.ToLower(widget.Aggregation)
	normalizeDashboardAnalysis(widget.Analysis)
}

func validateEditorWidget(widget DashboardWidget, schema []Field) error {
	if !dashboardEnum(widget.Type, "text", "table", "kpi", "gauge", "pie", "bar", "line", "progress") {
		return Error(400, "invalid_widget", "组件类型无效")
	}
	if widget.Type == "text" {
		return nil
	}
	if widget.Limit < 0 || widget.Limit > 1000 {
		return Error(400, "invalid_widget", "组件显示数量必须在 1 到 1000 之间")
	}
	if len(widget.Source.Fields) > 0 {
		if err := validateEditorFields(widget.Source.Fields, schema, true); err != nil {
			return err
		}
	}
	if err := validateDashboardAnalysis(widget); err != nil {
		return Error(400, "invalid_analysis", err.Error())
	}
	runtime := newEditorRuntime(nil, *widget.Source, schema, widget.Source.Fields)
	if err := validateDashboardAnalysisFields(widget, runtime); err != nil {
		return Error(400, "invalid_analysis", err.Error())
	}
	if widget.FilterQuery != nil {
		if _, _, err := editorWhere([]Filter{*widget.FilterQuery}, schema); err != nil {
			return err
		}
	}
	return nil
}

func dashboardParameters(config DashboardConfig) []ResourceParameter {
	parameters := make([]ResourceParameter, len(config.Filters))
	for i, filter := range config.Filters {
		parameters[i] = filter.ResourceParameter
	}
	return parameters
}

func (a *App) validateDashboardEditor(ctx context.Context, body json.RawMessage) error {
	config, err := editorBody[DashboardConfig](body)
	if err != nil {
		return err
	}
	if len(config.Widgets) > 100 {
		return Error(400, "invalid_dashboard", "看板组件不能超过 100 个")
	}
	if err = validateResourceParameters(dashboardParameters(config), nil); err != nil {
		return err
	}
	widgets, schemas := map[string]DashboardWidget{}, map[string][]Field{}
	// A dashboard can have many widgets bound to the same physical table.
	// Share its schema only for this validation, never across saves or DDL.
	byTable := make(map[[2]string][]Field)
	for _, widget := range config.Widgets {
		if widget.ID == "" || len(widget.ID) > 100 {
			return Error(400, "invalid_widget", "组件 ID 无效")
		}
		if _, exists := widgets[widget.ID]; exists {
			return Error(400, "invalid_widget", "组件 ID 重复")
		}
		normalizeEditorWidget(&widget)
		widgets[widget.ID] = widget
		if widget.Source == nil {
			continue
		} // Legacy definition-bound components retain their contract.
		if widget.DefinitionID != "" {
			return Error(400, "ambiguous_source", "组件只能保存一个数据来源")
		}
		source, err := normalizedEditorSource(*widget.Source)
		if err != nil {
			return err
		}
		key := [2]string{source.DatasetID, source.Table}
		fields, found := byTable[key]
		if !found {
			fields, err = a.Schema(ctx, source.DatasetID, source.Table)
			if err != nil {
				return err
			}
			byTable[key] = fields
		}
		if err = validateEditorWidget(widget, fields); err != nil {
			return err
		}
		schemas[widget.ID] = fields
	}
	for _, filter := range config.Filters {
		seen := map[string]bool{}
		for _, mapping := range filter.Mappings {
			widget, ok := widgets[mapping.WidgetID]
			if !ok || widget.Source == nil || seen[mapping.WidgetID+"\x00"+mapping.Field+"\x00"+mapping.Binding] {
				return Error(400, "invalid_filter_mapping", "过滤器绑定的组件不存在或重复")
			}
			seen[mapping.WidgetID+"\x00"+mapping.Field+"\x00"+mapping.Binding] = true
			if !dashboardEnum(mapping.Binding, "", "filter", "anchor") {
				return Error(400, "invalid_filter_mapping", "过滤器绑定类型无效")
			}
			if mapping.Binding == "anchor" {
				if parameterType(filter.ResourceParameter) != "date" || widget.Analysis == nil {
					return Error(400, "invalid_filter_mapping", "基准日期只支持日期参数和分析组件")
				}
			} else if _, exists := fieldMap(schemas[mapping.WidgetID])[strings.ToLower(mapping.Field)]; !exists {
				return Error(400, "invalid_filter_mapping", "过滤器绑定字段不存在")
			}
		}
	}
	return nil
}

func (a *App) queryEditorDashboard(ctx context.Context, cfg *SharedConfig, req *ResourceExecuteReq) (result *ResourceDataResult, err error) {
	config, err := editorBody[DashboardConfig](cfg.Body)
	if err != nil {
		return nil, err
	}
	var widget DashboardWidget
	found := false
	for _, candidate := range config.Widgets {
		if candidate.ID == req.WidgetID {
			widget, found = candidate, true
			break
		}
	}
	if !found || widget.Source == nil {
		return nil, Error(403, "widget_forbidden", "组件未绑定直接数据来源")
	}
	if len(req.Filters) > 0 || len(req.OrderBy) > 0 || req.Limit != 0 || req.Offset != 0 {
		return nil, Error(400, "widget_query_fixed", "组件数据范围由配置和已绑定参数决定")
	}
	normalizeEditorWidget(&widget)
	source, err := normalizedEditorSource(*widget.Source)
	if err != nil {
		return nil, err
	}
	if err = RequireTableOperation(ctx, source.Table, "read"); err != nil {
		return nil, err
	}
	filters, err := dashboardWidgetFilters(config, &widget, req.Params)
	if err != nil {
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
	var start int64
	defer func() {
		release()
		if start != 0 {
			outcome := "success"
			if err != nil {
				outcome = "failed"
			}
			a.QueryAudit(ctx, source.DatasetID, source.Table, "dashboard", "configured dashboard query", outcome, since(start))
		}
	}()
	schema, err := rawColumns(ctx, database, source.Table)
	if err != nil {
		return nil, err
	}
	if err = validateEditorWidget(widget, schema); err != nil {
		return nil, err
	}
	start = nowUTC()
	// A scalar aggregate is a single statement, with no second count or
	// offset. Tables, grouped charts and analyses still need a shared snapshot.
	var tx *sql.Tx
	selectRows := database.DB.QueryContext
	if widget.Analysis != nil || widget.Type == "table" || widget.Type == "pie" {
		tx, err = database.DB.BeginTx(ctx, nil)
		if err != nil {
			return nil, err
		}
		defer tx.Rollback()
		selectRows = tx.QueryContext
	}
	runtime := newEditorRuntime(tx, source, schema, source.Fields)
	if widget.Analysis != nil {
		where, args, err := editorWhere(filters, schema)
		if err != nil {
			return nil, err
		}
		runtime.Where, runtime.WhereArgs = where, args
		data, queryErr := queryDashboardAnalysis(ctx, runtime, widget, where, args)
		if queryErr != nil {
			return nil, Error(400, "analysis_failed", queryErr.Error())
		}
		result = &ResourceDataResult{QueryResult: QueryResult{Rows: data.Rows, Total: int64(len(data.Rows)), Fields: []Field{}}, Categories: data.Categories, Series: data.Series, Panels: data.Panels, Meta: data.Meta}
		for i, field := range data.Columns {
			result.Fields = append(result.Fields, Field{Name: field.Name, DataType: field.Type, Nullable: true, Ordinal: i})
		}
	} else {
		query := QueryRequest{DatasetID: source.DatasetID, Table: source.Table, Filters: filters, Limit: minDashboardLimit(widget.Limit, a.Config.MaxResultRows), OrderBy: widget.OrderBy}
		if widget.Type == "table" {
			for _, field := range runtime.VisibleFields {
				query.Fields = append(query.Fields, field.FieldName)
			}
		} else {
			query.Aggregates = []Aggregate{{Function: widget.Aggregation, Field: widget.Measure, Alias: "value"}}
			if widget.Type == "pie" {
				query.Fields, query.GroupBy = []string{widget.Dimension}, []string{widget.Dimension}
			}
			if len(query.OrderBy) == 0 && widget.Type == "pie" {
				query.OrderBy = []Order{{Field: "value", Direction: "desc"}}
			}
		}
		plan, queryErr := a.prepareQuery(query, schema, true)
		if queryErr != nil {
			return nil, queryErr
		}
		result = &ResourceDataResult{}
		rows, queryErr := selectRows(ctx, plan.querySQL, plan.queryArgs...)
		if queryErr != nil {
			return nil, queryErr
		}
		result.Fields, result.Rows, err = scanRows(rows)
		rows.Close()
		if err != nil {
			return nil, err
		}
		if tx == nil {
			result.Total = int64(len(result.Rows))
			return result, nil
		}
		if result.Total, err = plan.pageTotal(ctx, tx, len(result.Rows)); err != nil {
			return nil, err
		}
		if widget.Type == "pie" {
			renameEditorColumn(&result.QueryResult, widget.Dimension, "dimension")
		}
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return result, nil
}

func renameEditorColumn(result *QueryResult, from, to string) {
	if from == to {
		return
	}
	for i := range result.Fields {
		if strings.EqualFold(result.Fields[i].Name, from) {
			from = result.Fields[i].Name
			result.Fields[i].Name = to
			break
		}
	}
	for _, row := range result.Rows {
		value, exists := row[from]
		if exists {
			delete(row, from)
			row[to] = value
		}
	}
}

func dashboardWidgetFilters(config DashboardConfig, widget *DashboardWidget, params map[string]any) ([]Filter, error) {
	relevant := map[string]bool{}
	for _, filter := range config.Filters {
		for _, mapping := range filter.Mappings {
			if mapping.WidgetID == widget.ID {
				relevant[filter.Key] = true
			}
		}
	}
	values, err := resolveResourceParameters(dashboardParameters(config), params, "", relevant)
	if err != nil {
		return nil, err
	}
	filters := []Filter{}
	if widget.FilterQuery != nil {
		filters = append(filters, *widget.FilterQuery)
	}
	for _, filter := range config.Filters {
		value, exists := values[filter.Key]
		if !exists {
			continue
		}
		for _, mapping := range filter.Mappings {
			if mapping.WidgetID != widget.ID {
				continue
			}
			if mapping.Binding == "anchor" {
				if parameterType(filter.ResourceParameter) != "date" || widget.Analysis == nil {
					return nil, Error(400, "invalid_anchor", "日期基准绑定无效")
				}
				widget.Analysis.Time.Anchor, widget.Analysis.Time.AnchorDate = "fixed", value.(string)
			} else {
				mapped, err := parameterFilter(filter.ResourceParameter, mapping.Field, value)
				if err != nil {
					return nil, err
				}
				filters = append(filters, mapped)
			}
		}
	}
	return filters, nil
}
