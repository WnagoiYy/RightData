package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/gogf/gf/v2/errors/gerror"
)

type dashboardShelfDimension struct {
	DashboardShelfField
	shelf string
}

type dashboardShelfPlan struct {
	metric DashboardShelfField
	shelf  string
	axis   int
}

func dashboardShelfLayout(shelves *DashboardShelves) ([]dashboardShelfDimension, []dashboardShelfPlan) {
	dimensions, plans := []dashboardShelfDimension{}, []dashboardShelfPlan{}
	for _, shelf := range []struct {
		name   string
		fields []DashboardShelfField
	}{{"columns", shelves.Columns}, {"rows", shelves.Rows}} {
		for _, field := range shelf.fields {
			if field.Role == "dimension" {
				dimensions = append(dimensions, dashboardShelfDimension{field, shelf.name})
			}
			if field.Role == "metric" {
				plans = append(plans, dashboardShelfPlan{metric: field, shelf: shelf.name, axis: -1})
			}
		}
	}
	for i := range plans {
		for index, dimension := range dimensions {
			if dimension.shelf != plans[i].shelf {
				plans[i].axis = index
			}
		}
		if plans[i].axis < 0 {
			plans[i].axis = len(dimensions) - 1
		}
	}
	return dimensions, plans
}

func dashboardShelfAxis(field DashboardShelfField) DashboardAxis {
	return DashboardAxis{Field: field.Field, Transform: field.Transform, Grain: field.Grain}
}

func dashboardShelfMetric(field DashboardShelfField) DashboardMetric {
	return DashboardMetric{Field: field.Field, Aggregation: field.Aggregation, Label: field.Label}
}

func normalizeDashboardShelves(a *DashboardAnalysis) {
	if a.Shelves == nil {
		return
	}
	for _, fields := range [][]DashboardShelfField{a.Shelves.Columns, a.Shelves.Rows} {
		for i := range fields {
			if fields[i].Transform == "" {
				fields[i].Transform = "value"
			}
			if fields[i].Grain == "" {
				fields[i].Grain = "day"
			}
			if fields[i].Aggregation == "" {
				fields[i].Aggregation = "count"
			}
			if a.Time.Field == "" && fields[i].Role == "dimension" && fields[i].Transform != "value" {
				a.Time.Field = fields[i].Field
			}
		}
	}
	dimensions, plans := dashboardShelfLayout(a.Shelves)
	if len(plans) > 0 && plans[0].axis >= 0 {
		a.Encoding.Axis = dashboardShelfAxis(dimensions[plans[0].axis].DashboardShelfField)
		a.Encoding.Metric = dashboardShelfMetric(plans[0].metric)
	}
}

func dashboardShelfWidget(widget DashboardWidget, dimensions []dashboardShelfDimension, plan dashboardShelfPlan) DashboardWidget {
	a := *widget.Analysis
	a.Shelves = nil
	a.Encoding.Axis = dashboardShelfAxis(dimensions[plan.axis].DashboardShelfField)
	a.Encoding.Metric = dashboardShelfMetric(plan.metric)
	widget.Analysis = &a
	return widget
}

func validateDashboardShelves(widget DashboardWidget) error {
	a := widget.Analysis
	if a.Version != 2 || !dashboardEnum(widget.Type, "bar", "line", "progress") {
		return gerror.New("该组件不支持行列图表配置")
	}
	if len(a.Shelves.Columns) > 8 || len(a.Shelves.Rows) > 8 {
		return gerror.New("行、列各支持最多 8 个字段")
	}
	seen := map[string]bool{}
	for _, fields := range [][]DashboardShelfField{a.Shelves.Columns, a.Shelves.Rows} {
		for _, field := range fields {
			if field.ID == "" || len(field.ID) > 100 || seen[field.ID] {
				return gerror.New("行列字段标识为空、重复或过长")
			}
			seen[field.ID] = true
			if !dashboardEnum(field.Role, "dimension", "metric") {
				return gerror.New("行列字段用途无效")
			}
			if field.Role == "dimension" && (field.Field == "" || !dashboardEnum(field.Transform, "value", "date", "dayOfMonth", "monthOfYear") || !dashboardEnum(field.Grain, "day", "week", "month", "year")) {
				return gerror.New("行列维度或日期粒度无效")
			}
			if field.Role == "metric" && (!dashboardAggregations[field.Aggregation] || field.Aggregation == "none" || field.Field == "" && field.Aggregation != "count" || len([]rune(field.Label)) > 80) {
				return gerror.New("行列指标或汇总方式无效")
			}
		}
	}
	dimensions, plans := dashboardShelfLayout(a.Shelves)
	if len(dimensions) == 0 || len(plans) == 0 {
		return gerror.New("请选择至少一个分类字段和汇总指标")
	}
	if len(dimensions) > 8 || len(plans) > 8 {
		return gerror.New("一个图表最多使用 8 个维度和 8 个指标")
	}
	for _, plan := range plans {
		if err := validateDashboardAnalysis(dashboardShelfWidget(widget, dimensions, plan)); err != nil {
			return err
		}
	}
	return nil
}

func validateDashboardShelfFields(widget DashboardWidget, runtime *editorRuntime) error {
	if err := validateDashboardShelves(widget); err != nil {
		return err
	}
	dimensions, plans := dashboardShelfLayout(widget.Analysis.Shelves)
	for _, dimension := range dimensions {
		if _, ok := runtime.ActualNames[strings.ToLower(dimension.Field)]; !ok {
			return gerror.New("图表配置中的字段不存在：" + dimension.Field)
		}
	}
	for _, plan := range plans {
		if err := validateDashboardAnalysisFields(dashboardShelfWidget(widget, dimensions, plan), runtime); err != nil {
			return err
		}
	}
	return nil
}

type dashboardShelfCell struct {
	coordinates []string
	series      string
	values      []*float64
	first, last string
	days        int
}

// Query all dimensions and aggregates together. Facets never aggregate already
// averaged values, and every measure uses the same filtered transaction snapshot.
func queryDashboardShelfCells(ctx context.Context, runtime *editorRuntime, widget DashboardWidget, dimensions []dashboardShelfDimension, plans []dashboardShelfPlan, where string, args []any, window dashboardWindow, date string) ([]dashboardShelfCell, error) {
	a := widget.Analysis
	args = append([]any{}, args...)
	projected := date
	if date != "" {
		where = appendDashboardClause(where, date+` BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)`)
		args = append(args, window.queryStart.Format(dashboardDateLayout), window.end.Format(dashboardDateLayout))
		if window.comparison {
			projected = fmt.Sprintf(`CAST(%s + INTERVAL '%d %s' AS DATE)`, date, a.Time.Offset, a.Time.CompareUnit)
			for _, dimension := range dimensions {
				if dimension.Field == a.Time.Field && dimension.Transform != "value" && dimension.Grain == "day" && dashboardEnum(a.Time.CompareUnit, "month", "year") {
					where = appendDashboardClause(where, `EXTRACT(DAY FROM `+date+`)=EXTRACT(DAY FROM `+projected+`)`)
					break
				}
			}
		}
	}
	selects, groups := []string{}, []string{}
	for index, dimension := range dimensions {
		axisAnalysis := *a
		axisAnalysis.Encoding.Axis = dashboardShelfAxis(dimension.DashboardShelfField)
		axisDate := projected
		if dimension.Transform != "value" && (dimension.Field != a.Time.Field || axisDate == "") {
			format := "date"
			if dimension.Field == a.Time.Field {
				format = a.Time.Format
			}
			var err error
			axisDate, err = dashboardDateExpression(dimension.Field, format, runtime)
			if err != nil {
				return nil, err
			}
		}
		selects = append(selects, dashboardAxisExpression(&axisAnalysis, runtime, axisDate))
		groups = append(groups, strconv.Itoa(index+1))
	}
	seriesExpression := dashboardSeriesExpression(a, runtime, projected)
	selects = append(selects, seriesExpression)
	groups = append(groups, strconv.Itoa(len(selects)))
	if len(a.Encoding.Series.Values) > 0 {
		placeholders := make([]string, len(a.Encoding.Series.Values))
		for i, value := range a.Encoding.Series.Values {
			placeholders[i] = "?"
			args = append(args, value)
		}
		where = appendDashboardClause(where, seriesExpression+` IN (`+strings.Join(placeholders, ",")+`)`)
	}
	for _, plan := range plans {
		metricWidget := widget
		metricWidget.Measure, metricWidget.Aggregation = plan.metric.Field, plan.metric.Aggregation
		aggregate, err := dashboardAggregationExpression(metricWidget, runtime)
		if err != nil {
			return nil, err
		}
		selects = append(selects, aggregate)
	}
	stats := `'' AS first_date,'' AS last_date,0 AS days`
	if date != "" {
		stats = `CAST(MIN(` + date + `) AS VARCHAR),CAST(MAX(` + date + `) AS VARCHAR),COUNT(DISTINCT ` + date + `)`
	}
	query := `SELECT ` + strings.Join(selects, ",") + `,` + stats + ` FROM ` + runtime.Table + where + ` GROUP BY ` + strings.Join(groups, ",") + ` ORDER BY ` + strings.Join(groups, ",") + ` LIMIT 20001`
	rows, err := runtime.DB.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, gerror.New("多字段图表查询失败，请检查字段类型和汇总方式")
	}
	defer rows.Close()
	cells := []dashboardShelfCell{}
	for rows.Next() {
		cell := dashboardShelfCell{coordinates: make([]string, len(dimensions)), values: make([]*float64, len(plans))}
		coordinates, values := make([]sql.NullString, len(dimensions)), make([]sql.NullFloat64, len(plans))
		destinations := make([]any, 0, len(dimensions)+len(plans)+4)
		for i := range coordinates {
			destinations = append(destinations, &coordinates[i])
		}
		destinations = append(destinations, &cell.series)
		for i := range values {
			destinations = append(destinations, &values[i])
		}
		destinations = append(destinations, &cell.first, &cell.last, &cell.days)
		if err = rows.Scan(destinations...); err != nil {
			return nil, gerror.New("读取多字段图表数据失败")
		}
		for i, value := range coordinates {
			cell.coordinates[i] = value.String
			if !value.Valid {
				cell.coordinates[i] = "（空）"
			}
		}
		for i, value := range values {
			if value.Valid {
				cell.values[i] = dashboardNumber(value.Float64)
			}
		}
		cells = append(cells, cell)
		if len(cells) > dashboardMaxCells {
			return nil, gerror.New("图表分组超过 20000 个，请增加筛选或减少行列维度")
		}
	}
	if rows.Err() != nil {
		return nil, gerror.New("多字段图表查询中断")
	}
	return cells, nil
}

func queryDashboardShelves(ctx context.Context, runtime *editorRuntime, widget DashboardWidget, where string, args []any) (DashboardWidgetResult, error) {
	a := widget.Analysis
	dimensions, plans := dashboardShelfLayout(a.Shelves)
	windows, meta, expression, err := dashboardWindows(ctx, runtime, a)
	if err != nil {
		return DashboardWidgetResult{}, err
	}
	all := make([][]dashboardShelfCell, len(windows))
	for i, window := range windows {
		all[i], err = queryDashboardShelfCells(ctx, runtime, widget, dimensions, plans, where, args, window, expression)
		if err != nil {
			return DashboardWidgetResult{}, err
		}
	}
	result := DashboardWidgetResult{Rows: []map[string]any{}, Panels: []DashboardPanel{}, Meta: meta}
	points := 0
	for metricIndex, plan := range plans {
		type facet struct {
			rows, columns []DashboardPanelHeader
			cells         [][]dashboardCell
			order         []string
		}
		facets := map[string]*facet{}
		for wi, cells := range all {
			for _, cell := range cells {
				rowHeaders, columnHeaders, keyParts := []DashboardPanelHeader{}, []DashboardPanelHeader{}, []string{}
				for index, dimension := range dimensions {
					if index == plan.axis {
						continue
					}
					header := DashboardPanelHeader{Field: dimension.Field, Label: configuredFieldLabel(runtime.Fields, dimension.Field), Value: cell.coordinates[index]}
					if dimension.shelf == "rows" {
						rowHeaders = append(rowHeaders, header)
					} else {
						columnHeaders = append(columnHeaders, header)
					}
					keyParts = append(keyParts, cell.coordinates[index])
				}
				encoded, _ := json.Marshal(keyParts)
				key := string(encoded)
				if facets[key] == nil {
					facets[key] = &facet{rows: rowHeaders, columns: columnHeaders, cells: make([][]dashboardCell, len(windows)), order: keyParts}
				}
				facets[key].cells[wi] = append(facets[key].cells[wi], dashboardCell{axis: cell.coordinates[plan.axis], series: cell.series, value: cell.values[metricIndex], first: cell.first, last: cell.last, days: cell.days})
			}
		}
		keys := make([]string, 0, len(facets))
		for key := range facets {
			keys = append(keys, key)
		}
		sort.Slice(keys, func(i, j int) bool {
			x, y := facets[keys[i]].order, facets[keys[j]].order
			for index := range x {
				if x[index] != y[index] {
					return x[index] < y[index]
				}
			}
			return keys[i] < keys[j]
		})
		for _, key := range keys {
			if len(result.Panels) >= 64 {
				return DashboardWidgetResult{}, gerror.New("分组图表超过 64 个，请增加筛选或减少行列维度")
			}
			group := facets[key]
			var panelMeta *DashboardAnalysisMeta
			if meta != nil {
				copy := *meta
				copy.Warnings = append([]string{}, meta.Warnings...)
				panelMeta = &copy
			}
			panelWidget := dashboardShelfWidget(widget, dimensions, plan)
			data, buildErr := buildDashboardAnalysis(runtime, panelWidget, windows, panelMeta, group.cells)
			if buildErr != nil {
				return DashboardWidgetResult{}, buildErr
			}
			points += len(data.Categories) * len(data.Series)
			if points > dashboardMaxCells {
				return DashboardWidgetResult{}, gerror.New("图表数据点超过 20000 个，请缩小范围或减少字段")
			}
			metric := panelWidget.Analysis.Encoding.Metric
			if metric.Label == "" {
				metric.Label = configuredFieldLabel(runtime.Fields, metric.Field)
				if metric.Label == "" {
					metric.Label = "记录数"
				}
			}
			panel := DashboardPanel{ID: plan.metric.ID + ":" + key, MetricID: plan.metric.ID, Metric: metric, Shelf: plan.shelf, Axis: panelWidget.Analysis.Encoding.Axis, RowHeaders: group.rows, ColumnHeaders: group.columns, Data: DashboardPanelData{Categories: data.Categories, Series: data.Series, Rows: data.Rows, Meta: data.Meta}}
			result.Panels = append(result.Panels, panel)
			if len(result.Panels) == 1 {
				result.Categories, result.Series, result.Columns = data.Categories, data.Series, data.Columns
			}
			for _, row := range data.Rows {
				copy := map[string]any{}
				for field, value := range row {
					copy[field] = value
				}
				copy["metricId"], copy["metric"] = plan.metric.ID, metric.Label
				copy["rowGroup"], copy["columnGroup"] = group.rows, group.columns
				result.Rows = append(result.Rows, copy)
			}
		}
	}
	return result, nil
}
