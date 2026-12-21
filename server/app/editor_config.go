package app

import (
	"context"
	"encoding/json"
	"math"
	"strings"
)

func normalizedReportSearch(field ReportField) string {
	switch field.SearchType {
	case "", "无":
		return "无"
	case "文本":
		if field.SearchFunc == "范围" {
			return "数字范围"
		}
		if field.SearchFunc == "精确" {
			return "文本精确匹配"
		}
		return "文本模糊匹配"
	case "精确匹配":
		return "文本精确匹配"
	case "模糊匹配":
		return "文本模糊匹配"
	case "数值范围":
		return "数字范围"
	case "下拉":
		return "下拉选项"
	default:
		return field.SearchType
	}
}

func reportFieldMap(fields []ReportField) map[string]ReportField {
	result := map[string]ReportField{}
	for _, field := range fields {
		result[strings.ToLower(field.FieldName)] = field
	}
	return result
}

func validateEditorFields(fields []ReportField, schema []Field, requireVisible bool) error {
	if len(fields) == 0 || len(fields) > 500 {
		return Error(400, "invalid_report_fields", "请读取并配置 1 到 500 个字段")
	}
	actual, seen, visible := fieldMap(schema), map[string]bool{}, false
	for _, field := range fields {
		key := strings.ToLower(field.FieldName)
		column, exists := actual[key]
		if !exists || seen[key] {
			return Error(400, "invalid_report_fields", "配置字段不存在或重复："+field.FieldName)
		}
		seen[key], visible = true, visible || field.IsShow
		if !dashboardEnum(field.ShowType, "", "文本", "整数", "小数", "百分比", "复选", "日期", "日期时间", "标签") || !dashboardEnum(field.Align, "", "left", "center", "right") {
			return Error(400, "invalid_report_fields", "字段显示类型或对齐方式无效")
		}
		if !dashboardEnum(field.WidthUnit, "", "px", "%") || math.IsNaN(field.Width) || math.IsInf(field.Width, 0) || field.Width < 0 || field.Width > 2000 || (field.WidthUnit == "%" && (field.Width < 1 || field.Width > 100)) {
			return Error(400, "invalid_report_fields", "字段列宽无效")
		}
		if !dashboardEnum(normalizedReportSearch(field), "无", "文本精确匹配", "文本模糊匹配", "日期", "日期范围", "日期时间", "日期时间范围", "年份", "年份范围", "月份", "月份范围", "下拉选项(自动读取)", "下拉选项", "数字", "数字范围") {
			return Error(400, "invalid_report_fields", "字段筛选类型无效")
		}
		if field.CanSummary && !isNumericDuckDBType(column.DataType) {
			return Error(400, "invalid_summary_field", "只有数值字段可以汇总："+field.FieldName)
		}
		if field.UnitFormat != "" {
			valid := (field.ShowType == "整数" && dashboardEnum(field.UnitFormat, "raw", "wan", "yi")) ||
				((field.ShowType == "小数" || field.ShowType == "百分比") && dashboardEnum(field.UnitFormat, "0", "1", "2")) ||
				(field.ShowType == "日期" && dashboardEnum(field.UnitFormat, "YYYY-MM-DD", "YYYYMMDD"))
			if !valid {
				return Error(400, "invalid_report_fields", "单位格式与字段显示类型不匹配")
			}
		}
	}
	if requireVisible && !visible {
		return Error(400, "invalid_report_fields", "至少显示一个字段")
	}
	return nil
}

func reportOrders(report ReportConfig, requested []Order, clearSort bool) ([]Order, error) {
	orders := append([]Order{}, requested...)
	if len(orders) == 0 && !clearSort {
		for _, rule := range report.SortRules {
			name, direction := strings.TrimSpace(rule), "asc"
			if index := strings.LastIndexAny(name, " \t"); index >= 0 {
				last := strings.TrimSpace(name[index+1:])
				if strings.EqualFold(last, "asc") || strings.EqualFold(last, "desc") {
					direction, name = strings.ToLower(last), strings.TrimSpace(name[:index])
				}
			}
			orders = append(orders, Order{Field: name, Direction: direction})
		}
	}
	if len(orders) > 32 {
		return nil, Error(400, "invalid_sort", "排序字段过多")
	}
	configured := reportFieldMap(report.Fields)
	for index, order := range orders {
		field, ok := configured[strings.ToLower(order.Field)]
		if !ok || !dashboardEnum(strings.ToLower(order.Direction), "", "asc", "desc") {
			return nil, Error(400, "invalid_sort", "排序字段或方向无效")
		}
		orders[index].Field = field.FieldName
	}
	return orders, nil
}

func (a *App) validateEditorConfig(ctx context.Context, id, kind string, body json.RawMessage) error {
	switch kind {
	case "report":
		report, err := editorBody[ReportConfig](body)
		if err == nil {
			err = validateReportPermission(report)
		}
		if err != nil || report.Source == nil {
			return err // Existing definition-only documents stay readable.
		}
		source, fields, err := a.editorSchema(ctx, *report.Source)
		if err != nil {
			return err
		}
		if err = validateEditorFields(report.Fields, fields, true); err != nil {
			return err
		}
		if strings.TrimSpace(report.FilterTerm) != "" {
			return Error(400, "structured_filter_required", "请使用结构化固定筛选，不支持原始 SQL 过滤条件")
		}
		if _, _, err = editorWhere(report.FixedFilters, fields); err != nil {
			return err
		}
		if _, err = reportOrders(report, nil, false); err != nil {
			return err
		}
		if report.PageSize < 0 || report.PageSize > a.Config.MaxResultRows {
			return Error(400, "invalid_limit", "报表每页条数超出实例限制")
		}
		if _, err = reportIdentity(fields, source.Table); err != nil && (report.CanEdit || report.CanDelete || report.CanDrillDown) {
			return err
		}
		if report.CanDrillDown {
			if report.DrillDownReportID == "" || report.DrillDownReportID == id {
				return Error(400, "invalid_drilldown", "请选择其他报表作为下钻目标")
			}
			target, _, err := a.resource(ctx, report.DrillDownReportID)
			if err != nil {
				return err
			}
			targetReport, err := editorBody[ReportConfig](target.Body)
			if err != nil || target.Kind != "report" || targetReport.Source == nil || !targetReport.Enabled || !targetReport.CanSearch {
				return Error(400, "invalid_drilldown", "下钻目标必须是已启用且允许筛选的直接来源报表")
			}
			if _, err = reportDrillMappings(report, targetReport); err != nil {
				return err
			}
		}
	case "dashboard":
		return a.validateDashboardEditor(ctx, body)
	case "h5":
		return a.validateH5Editor(ctx, body)
	}
	return nil
}
