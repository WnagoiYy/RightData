package app

import (
	"context"
	"encoding/json"
	"strings"
	"time"
)

func h5FilterOperator(value string) string {
	value = strings.ToLower(strings.TrimSpace(value))
	if op, ok := map[string]string{"=": "eq", "!=": "ne", "<>": "ne", ">": "gt", ">=": "gte", "<": "lt", "<=": "lte"}[value]; ok {
		return op
	}
	return value
}

func flattenEditorFilter(filter *Filter) {
	for i := range filter.Rules {
		flattenEditorFilter(&filter.Rules[i])
	}
	if dashboardEnum(filter.Op, "in", "not_in") && len(filter.Values) == 1 {
		if values, ok := parameterArray(filter.Values[0]); ok {
			filter.Values = values
		}
	}
}

func h5Query(source H5DataSource, params map[string]any) (QueryRequest, map[string]string, error) {
	if source.DatasetID != "" && source.ConnectionID != "" && source.DatasetID != source.ConnectionID {
		return QueryRequest{}, nil, Error(400, "source_conflict", "数据源标识不一致")
	}
	if source.DatasetID == "" {
		source.DatasetID = source.ConnectionID
	}
	if source.DatasetID == "" {
		return QueryRequest{}, nil, Error(400, "invalid_source", "请选择业务数据库")
	}
	aliases := map[string]string{}
	if source.Mode == "sql" {
		query, err := ParseControlledSelect(source.SQL, params, source.DatasetID)
		for i := range query.Filters {
			flattenEditorFilter(&query.Filters[i])
		}
		if source.MaxRows > 0 && (query.Limit == 0 || query.Limit > source.MaxRows) {
			query.Limit = source.MaxRows
		}
		return query, aliases, err
	}
	if source.Mode != "visual" {
		return QueryRequest{}, nil, Error(400, "invalid_source_mode", "数据源模式无效")
	}
	visual := source.VisualQuery
	if _, err := normalizedEditorSource(EditorSource{DatasetID: source.DatasetID, Table: visual.Table, Database: visual.Catalog, Schema: visual.Schema}); err != nil {
		return QueryRequest{}, nil, err
	}
	query := QueryRequest{DatasetID: source.DatasetID, Table: visual.Table, GroupBy: visual.GroupBy, OrderBy: append([]Order{}, visual.OrderBy...), Limit: source.MaxRows}
	if len(visual.Fields) == 0 || len(visual.Fields) > 500 {
		return query, nil, Error(400, "invalid_source_fields", "请选择 1 到 500 个查询字段")
	}
	seen, outputs := map[string]bool{}, map[string]bool{}
	for _, field := range visual.Fields {
		alias := field.Alias
		if alias == "" {
			alias = field.Field
		}
		if alias == "*" {
			alias = "count"
		}
		if err := validatePublicIdentifier(alias, "输出字段"); err != nil {
			return query, nil, err
		}
		if outputs[strings.ToLower(alias)] {
			return query, nil, Error(400, "invalid_source_fields", "查询输出字段重复")
		}
		outputs[strings.ToLower(alias)] = true
		if field.Aggregate != "" {
			aggregate := strings.ToLower(field.Aggregate)
			if !dashboardEnum(aggregate, "count", "sum", "avg", "min", "max", "count_distinct") {
				return query, nil, Error(400, "invalid_aggregate", "聚合方式无效")
			}
			name := field.Field
			if name == "*" && aggregate == "count" {
				name = ""
			}
			query.Aggregates = append(query.Aggregates, Aggregate{Function: aggregate, Field: name, Alias: alias})
		} else {
			if seen[strings.ToLower(field.Field)] {
				return query, nil, Error(400, "invalid_source_fields", "查询字段重复")
			}
			seen[strings.ToLower(field.Field)] = true
			query.Fields = append(query.Fields, field.Field)
			aliases[field.Field] = alias
		}
	}
	for _, filter := range visual.Filters {
		value := filter.Value
		if filter.ParamKey != "" {
			var exists bool
			value, exists = params[filter.ParamKey]
			if !exists {
				continue
			}
		}
		item := Filter{Field: filter.Field, Op: h5FilterOperator(filter.Operator), Value: value}
		if item.Op == "in" || item.Op == "between" || item.Op == "not_in" {
			values, ok := parameterArray(value)
			if !ok {
				return query, nil, Error(400, "invalid_filter", "IN 或范围过滤值必须为数组")
			}
			item.Value, item.Values = nil, values
		}
		query.Filters = append(query.Filters, item)
	}
	for i, order := range query.OrderBy {
		for field, alias := range aliases {
			if strings.EqualFold(order.Field, alias) {
				query.OrderBy[i].Field = field
				break
			}
		}
	}
	return query, aliases, nil
}

func h5ParameterSamples(parameters []ResourceParameter) map[string]any {
	values := map[string]any{}
	for _, p := range parameters {
		if value := parameterDefault(p); parameterPresent(value) {
			values[p.Key] = value
			continue
		}
		switch parameterType(p) {
		case "number":
			values[p.Key] = "1"
		case "date":
			values[p.Key] = "2026-01-01"
		case "month":
			values[p.Key] = "2026-01"
		case "daterange":
			values[p.Key] = []any{"2026-01-01", "2026-01-31"}
		case "multiselect":
			values[p.Key] = []any{"1"}
		default:
			values[p.Key] = "1"
		}
	}
	return values
}

func (a *App) validateH5Editor(ctx context.Context, body json.RawMessage) error {
	config, err := editorBody[H5Config](body)
	if err != nil {
		return err
	}
	if len(config.DataSources) == 0 {
		return nil
	} // Legacy definitionId resources.
	if len(config.DataSources) > 100 {
		return Error(400, "invalid_sources", "具名数据源不能超过 100 个")
	}
	keys := map[string]bool{}
	for _, source := range config.DataSources {
		if err := validatePublicIdentifier(source.Key, "数据源"); err != nil {
			return err
		}
		if keys[source.Key] {
			return Error(400, "invalid_sources", "数据源名称重复")
		}
		keys[source.Key] = true
		if source.MaxRows < 0 || source.MaxRows > a.Config.MaxResultRows || source.TimeoutSeconds < 0 || source.TimeoutSeconds > 120 || source.CacheSeconds != 0 {
			return Error(400, "invalid_source_limits", "查询限制无效；当前具名数据源不支持缓存")
		}
	}
	if err = validateResourceParameters(config.Parameters, keys); err != nil {
		return err
	}
	samples := h5ParameterSamples(config.Parameters)
	for _, source := range config.DataSources {
		for _, filter := range source.VisualQuery.Filters {
			if filter.ParamKey != "" {
				if _, ok := samples[filter.ParamKey]; !ok {
					return Error(400, "unknown_parameter", "数据源引用了未定义参数")
				}
			}
		}
		query, _, err := h5Query(source, samples)
		if err != nil {
			return err
		}
		schema, err := a.Schema(ctx, query.DatasetID, query.Table)
		if err != nil {
			return err
		}
		if _, err = a.prepareQuery(query, schema, true); err != nil {
			return err
		}
	}
	return nil
}

func (a *App) queryEditorH5(ctx context.Context, cfg *SharedConfig, req *ResourceExecuteReq) (*ResourceDataResult, error) {
	config, err := editorBody[H5Config](cfg.Body)
	if err != nil {
		return nil, err
	}
	var source H5DataSource
	found := false
	for _, candidate := range config.DataSources {
		if candidate.Key == req.SourceKey {
			source, found = candidate, true
			break
		}
	}
	if !found {
		return nil, Error(403, "source_forbidden", "数据源未绑定到此通报")
	}
	if len(req.Filters) > 0 || len(req.OrderBy) > 0 || req.Limit != 0 || req.Offset != 0 {
		return nil, Error(400, "source_query_fixed", "数据源查询由配置和具名参数决定")
	}
	if source.CacheSeconds != 0 || source.TimeoutSeconds < 0 || source.MaxRows < 0 || source.MaxRows > a.Config.MaxResultRows {
		return nil, Error(400, "invalid_source_limits", "数据源查询限制无效")
	}
	params, err := resolveResourceParameters(config.Parameters, req.Params, source.Key, nil)
	if err != nil {
		return nil, err
	}
	query, aliases, err := h5Query(source, params)
	if err != nil {
		return nil, err
	}
	if source.TimeoutSeconds > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, time.Duration(source.TimeoutSeconds)*time.Second)
		defer cancel()
	}
	result, err := a.Query(WithQueryKind(ctx, "h5_source"), query)
	if err != nil {
		return nil, err
	}
	// Rename in one pass so aliases cannot overwrite another original column.
	for index := range result.Fields {
		field := &result.Fields[index]
		for from, to := range aliases {
			if strings.EqualFold(field.Name, from) {
				field.Name = to
				break
			}
		}
	}
	for index, row := range result.Rows {
		renamed := map[string]any{}
		for key, value := range row {
			name := key
			for from, to := range aliases {
				if strings.EqualFold(key, from) {
					name = to
					break
				}
			}
			renamed[name] = value
		}
		result.Rows[index] = renamed
	}
	return &ResourceDataResult{QueryResult: result}, nil
}
