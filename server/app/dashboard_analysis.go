package app

// Migrated from RightDataPlatform; database access is adapted to editorRuntime.

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gogf/gf/v2/errors/gerror"
)

const dashboardDateLayout = "2006-01-02"
const dashboardMaxCells = 20000

func dashboardNumber(value float64) *float64 {
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return nil
	}
	return &value
}

func dashboardMonthStart(value time.Time) time.Time { return dashboardBucketStart(value, "month") }
func dashboardMonthEnd(value time.Time) time.Time {
	return dashboardMonthStart(value).AddDate(0, 1, -1)
}
func dashboardShiftMonth(value time.Time, months int) time.Time {
	start := dashboardMonthStart(value).AddDate(0, months, 0)
	return start.AddDate(0, 0, min(value.Day(), dashboardMonthEnd(start).Day())-1)
}
func dashboardBucketStart(value time.Time, unit string) time.Time {
	value = time.Date(value.Year(), value.Month(), value.Day(), 0, 0, 0, 0, time.UTC)
	switch unit {
	case "week":
		return value.AddDate(0, 0, -(int(value.Weekday())+6)%7)
	case "month":
		return time.Date(value.Year(), value.Month(), 1, 0, 0, 0, 0, time.UTC)
	case "year":
		return time.Date(value.Year(), 1, 1, 0, 0, 0, 0, time.UTC)
	default:
		return value
	}
}
func dashboardShift(value time.Time, unit string, count int) time.Time {
	switch unit {
	case "week":
		return value.AddDate(0, 0, 7*count)
	case "month":
		return dashboardShiftMonth(value, count)
	case "year":
		return dashboardShiftMonth(value, 12*count)
	default:
		return value.AddDate(0, 0, count)
	}
}
func dashboardBucketEnd(value time.Time, unit string) time.Time {
	return dashboardShift(dashboardBucketStart(value, unit), unit, 1).AddDate(0, 0, -1)
}

func dashboardDateExpression(field, format string, runtime *editorRuntime) (string, error) {
	actual, ok := runtime.ActualNames[strings.ToLower(field)]
	if !ok {
		return "", gerror.New("请选择有效的日期字段")
	}
	identifier := quoteIdentifier(actual)
	if format == "yyyymmdd" {
		return `CAST(TRY_STRPTIME(CAST(` + identifier + ` AS VARCHAR),'%Y%m%d') AS DATE)`, nil
	}
	return `TRY_CAST(` + identifier + ` AS DATE)`, nil
}

type dashboardWindow struct {
	start, end time.Time
	queryStart time.Time
	comparison bool
}

func dashboardWindows(ctx context.Context, runtime *editorRuntime, a *DashboardAnalysis) ([]dashboardWindow, *DashboardAnalysisMeta, string, error) {
	if !dashboardTemporal(a) {
		return []dashboardWindow{{}}, nil, "", nil
	}
	expression, err := dashboardDateExpression(a.Time.Field, a.Time.Format, runtime)
	if err != nil {
		return nil, nil, "", err
	}
	var first, last sql.NullString
	var invalid int64
	query := `SELECT CAST(MIN(` + expression + `) AS VARCHAR),CAST(MAX(` + expression + `) AS VARCHAR),COUNT(*) FILTER (WHERE ` + expression + ` IS NULL) FROM ` + runtime.Table
	if err = runtime.DB.QueryRowContext(ctx, query+runtime.Where, runtime.WhereArgs...).Scan(&first, &last, &invalid); err != nil {
		return nil, nil, "", gerror.New("读取日期范围失败，请检查日期字段格式")
	}
	if !first.Valid || !last.Valid {
		return nil, nil, "", gerror.New("时间字段没有可解析的日期")
	}
	meta := &DashboardAnalysisMeta{DataStart: first.String, DataEnd: last.String}
	if invalid > 0 {
		meta.Warnings = append(meta.Warnings, fmt.Sprintf("%d 行日期为空或无法解析，未参与时间分析", invalid))
	}
	anchorText := time.Now().In(time.FixedZone("Asia/Shanghai", 8*3600)).Format(dashboardDateLayout)
	if a.Time.Anchor == "latest" {
		anchorText = last.String
		if a.Time.Range != "fixed" {
			meta.Warnings = append(meta.Warnings, "基准取数据表最新日期，不代表所有分类的数据均完整")
		}
	}
	if a.Time.Anchor == "fixed" {
		anchorText = a.Time.AnchorDate
	}
	if a.Time.Range == "fixed" {
		anchorText = a.Time.End
	}
	anchor, err := time.Parse(dashboardDateLayout, anchorText)
	if err != nil {
		return nil, nil, "", gerror.New("基准日期无效")
	}
	start, _ := time.Parse(dashboardDateLayout, first.String)
	end := anchor
	switch a.Time.Range {
	case "relative":
		start = dashboardShift(dashboardBucketStart(anchor, a.Time.Unit), a.Time.Unit, -a.Time.Count+1)
		if a.Time.EndMode == "periodEnd" {
			end = dashboardBucketEnd(anchor, a.Time.Unit)
		}
	case "fixed":
		start, _ = time.Parse(dashboardDateLayout, a.Time.Start)
		end, _ = time.Parse(dashboardDateLayout, a.Time.End)
		anchor = end
	}
	if end.Before(start) || end.Sub(start) > 3660*24*time.Hour {
		return nil, nil, "", gerror.New("分析区间无效或超过 10 年，请缩小日期范围")
	}
	meta.AnchorDate = anchor.Format(dashboardDateLayout)
	if end.Format(dashboardDateLayout) > last.String {
		meta.Warnings = append(meta.Warnings, "数据仅更新至 "+last.String+"，其后保留为空")
	}
	windows := []dashboardWindow{{start: start, end: end}}
	if a.Time.Compare {
		previousStart, previousEnd := dashboardShift(start, a.Time.CompareUnit, -a.Time.Offset), dashboardShift(end, a.Time.CompareUnit, -a.Time.Offset)
		if a.Time.Range == "relative" && a.Time.EndMode == "periodEnd" {
			previousEnd = dashboardBucketEnd(previousEnd, a.Time.Unit)
		}
		windows = append(windows, dashboardWindow{start: previousStart, end: previousEnd, comparison: true})
	}
	for i := range windows {
		window := &windows[i]
		window.queryStart = window.start
		if a.Calculation.Type == "runningTotal" && a.Calculation.Reset != "none" {
			window.queryStart = dashboardBucketStart(window.start, a.Calculation.Reset)
		}
		name := "当前区间"
		if window.comparison {
			name = "对比区间"
		}
		meta.Periods = append(meta.Periods, DashboardPeriod{Name: name, Start: window.start.Format(dashboardDateLayout), End: window.end.Format(dashboardDateLayout)})
	}
	return windows, meta, expression, nil
}

// Every chart uses the same SQL grouping plan. No chart-type or business-field dispatch.
type dashboardCell struct {
	axis, series string
	value        *float64
	first, last  string
	days         int
}

func dashboardAxisExpression(a *DashboardAnalysis, runtime *editorRuntime, date string) string {
	switch a.Encoding.Axis.Transform {
	case "date":
		return `CAST(CAST(DATE_TRUNC('` + a.Encoding.Axis.Grain + `',` + date + `) AS DATE) AS VARCHAR)`
	case "dayOfMonth":
		return `CAST(CAST(EXTRACT(DAY FROM ` + date + `) AS INTEGER) AS VARCHAR)`
	case "monthOfYear":
		return `CAST(CAST(EXTRACT(MONTH FROM ` + date + `) AS INTEGER) AS VARCHAR)`
	default:
		return `COALESCE(CAST(` + quoteIdentifier(runtime.ActualNames[strings.ToLower(a.Encoding.Axis.Field)]) + ` AS VARCHAR),'（空）')`
	}
}
func dashboardSeriesExpression(a *DashboardAnalysis, runtime *editorRuntime, date string) string {
	if a.Encoding.Series.Field == "" {
		return `''`
	}
	switch a.Encoding.Series.Transform {
	case "month":
		return `STRFTIME(` + date + `,'%Y-%m')`
	case "year":
		return `STRFTIME(` + date + `,'%Y')`
	default:
		return `COALESCE(CAST(` + quoteIdentifier(runtime.ActualNames[strings.ToLower(a.Encoding.Series.Field)]) + ` AS VARCHAR),'（空）')`
	}
}
func queryDashboardCells(ctx context.Context, runtime *editorRuntime, widget DashboardWidget, where string, args []any, window dashboardWindow, date string) ([]dashboardCell, error) {
	a := widget.Analysis
	aggregate, err := dashboardAggregationExpression(dashboardAnalysisMetricWidget(widget), runtime)
	if err != nil {
		return nil, err
	}
	args = append([]any{}, args...)
	projected := date
	if date != "" {
		where = appendDashboardClause(where, date+` BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)`)
		args = append(args, window.queryStart.Format(dashboardDateLayout), window.end.Format(dashboardDateLayout))
		if window.comparison {
			projected = fmt.Sprintf(`CAST(%s + INTERVAL '%d %s' AS DATE)`, date, a.Time.Offset, a.Time.CompareUnit)
			// Calendar clamping must not merge the 30th and 31st into one daily value.
			if a.Encoding.Axis.Transform != "value" && a.Encoding.Axis.Grain == "day" && dashboardEnum(a.Time.CompareUnit, "month", "year") {
				where = appendDashboardClause(where, `EXTRACT(DAY FROM `+date+`)=EXTRACT(DAY FROM `+projected+`)`)
			}
		}
	}
	x, s := dashboardAxisExpression(a, runtime, projected), dashboardSeriesExpression(a, runtime, projected)
	if len(a.Encoding.Series.Values) > 0 {
		placeholders := make([]string, len(a.Encoding.Series.Values))
		for i, value := range a.Encoding.Series.Values {
			placeholders[i] = "?"
			args = append(args, value)
		}
		where = appendDashboardClause(where, s+` IN (`+strings.Join(placeholders, ",")+`)`)
	}
	stats := `'' AS first_date,'' AS last_date,0 AS days`
	if date != "" {
		stats = `CAST(MIN(` + date + `) AS VARCHAR),CAST(MAX(` + date + `) AS VARCHAR),COUNT(DISTINCT ` + date + `)`
	}
	query := `SELECT ` + x + `,` + s + `,` + aggregate + `,` + stats + ` FROM ` + runtime.Table + where + ` GROUP BY 1,2 ORDER BY 1,2 LIMIT 20001`
	rows, err := runtime.DB.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, gerror.New("图表分组查询失败，请检查字段类型及聚合配置")
	}
	defer rows.Close()
	cells := []dashboardCell{}
	for rows.Next() {
		var cell dashboardCell
		var value sql.NullFloat64
		if err = rows.Scan(&cell.axis, &cell.series, &value, &cell.first, &cell.last, &cell.days); err != nil {
			return nil, gerror.New("读取图表分组数据失败")
		}
		if value.Valid {
			cell.value = dashboardNumber(value.Float64)
		}
		cells = append(cells, cell)
		if len(cells) > dashboardMaxCells {
			return nil, gerror.New("图表分组超过 20000 个，请增加筛选或提高时间粒度")
		}
	}
	if err = rows.Err(); err != nil {
		return nil, gerror.New("图表查询中断")
	}
	return cells, nil
}

func dashboardAxisKey(date time.Time, a *DashboardAnalysis) string {
	switch a.Encoding.Axis.Transform {
	case "dayOfMonth":
		return strconv.Itoa(date.Day())
	case "monthOfYear":
		return strconv.Itoa(int(date.Month()))
	default:
		return dashboardBucketStart(date, a.Encoding.Axis.Grain).Format(dashboardDateLayout)
	}
}
func dashboardSeriesKey(date time.Time, a *DashboardAnalysis) string {
	if a.Encoding.Series.Transform == "month" {
		return date.Format("2006-01")
	}
	if a.Encoding.Series.Transform == "year" {
		return date.Format("2006")
	}
	return ""
}

func queryDashboardAnalysis(ctx context.Context, runtime *editorRuntime, widget DashboardWidget, where string, args []any) (DashboardWidgetResult, error) {
	if err := validateDashboardAnalysisFields(widget, runtime); err != nil {
		return DashboardWidgetResult{}, err
	}
	if widget.Analysis.Shelves != nil {
		return queryDashboardShelves(ctx, runtime, widget, where, args)
	}
	a := widget.Analysis
	windows, meta, expression, err := dashboardWindows(ctx, runtime, a)
	if err != nil {
		return DashboardWidgetResult{}, err
	}
	all := make([][]dashboardCell, len(windows))
	for i, window := range windows {
		all[i], err = queryDashboardCells(ctx, runtime, widget, where, args, window, expression)
		if err != nil {
			return DashboardWidgetResult{}, err
		}
	}
	return buildDashboardAnalysis(runtime, widget, windows, meta, all)
}

func buildDashboardAnalysis(runtime *editorRuntime, widget DashboardWidget, windows []dashboardWindow, meta *DashboardAnalysisMeta, all [][]dashboardCell) (DashboardWidgetResult, error) {
	a := widget.Analysis
	axisSet, seriesSet := map[string]bool{}, map[string]bool{}
	for _, cells := range all {
		for _, cell := range cells {
			axisSet[cell.axis] = true
			seriesSet[cell.series] = true
		}
	}
	if a.Encoding.Series.Field == "" {
		seriesSet[""] = true
	}
	for _, value := range a.Encoding.Series.Values {
		seriesSet[value] = true
	}
	if a.Encoding.Axis.Transform != "value" {
		axisSet = map[string]bool{}
		if a.Encoding.Axis.Transform == "dayOfMonth" {
			for i := 1; i <= 31; i++ {
				axisSet[strconv.Itoa(i)] = true
			}
		}
		if a.Encoding.Axis.Transform == "monthOfYear" {
			for i := 1; i <= 12; i++ {
				axisSet[strconv.Itoa(i)] = true
			}
		}
		if a.Encoding.Axis.Transform == "date" {
			for date := dashboardBucketStart(windows[0].queryStart, a.Encoding.Axis.Grain); !date.After(windows[0].end); date = dashboardShift(date, a.Encoding.Axis.Grain, 1) {
				axisSet[dashboardAxisKey(date, a)] = true
				if len(axisSet) > 4000 {
					return DashboardWidgetResult{}, gerror.New("时间横轴超过 4000 点，请提高时间粒度")
				}
			}
		}
	}
	// Complete date-series domain is derived from the selected window, never a fixed month count.
	if a.Encoding.Series.Field != "" && a.Encoding.Series.Transform != "value" {
		for date := windows[0].start; !date.After(windows[0].end); date = date.AddDate(0, 0, 1) {
			key := dashboardSeriesKey(date, a)
			if len(a.Encoding.Series.Values) == 0 || dashboardEnum(key, a.Encoding.Series.Values...) {
				seriesSet[key] = true
			}
		}
	}
	axes, names := []string{}, []string{}
	for key := range axisSet {
		axes = append(axes, key)
	}
	for key := range seriesSet {
		names = append(names, key)
	}
	sort.Strings(names)
	sort.Slice(axes, func(i, j int) bool {
		if dashboardEnum(a.Encoding.Axis.Transform, "dayOfMonth", "monthOfYear") {
			x, _ := strconv.Atoi(axes[i])
			y, _ := strconv.Atoi(axes[j])
			return x < y
		}
		return axes[i] < axes[j]
	})
	if len(names) > a.Encoding.Series.Limit {
		if meta == nil {
			meta = &DashboardAnalysisMeta{}
		}
		meta.Warnings = append(meta.Warnings, fmt.Sprintf("系列按名称排序，仅显示前 %d 个；可设置系列值或增大上限", a.Encoding.Series.Limit))
		names = names[:a.Encoding.Series.Limit]
	}
	if len(axes)*len(names)*len(windows) > dashboardMaxCells {
		return DashboardWidgetResult{}, gerror.New("图表数据点超过 20000 个，请缩小范围或减少系列")
	}
	result := DashboardWidgetResult{Categories: axes, Rows: []map[string]any{}, Columns: []DashboardDataColumn{{Name: "dimension", Label: configuredFieldLabel(runtime.Fields, a.Encoding.Axis.Field), Type: "VARCHAR"}, {Name: "value", Label: configuredFieldLabel(runtime.Fields, a.Encoding.Metric.Field), Type: "DOUBLE"}}, Meta: meta}
	if a.Sort.Series >= len(names) && len(names) > 0 {
		return DashboardWidgetResult{}, gerror.New("排序 / 排行所选主系列不存在，请调整系列序号")
	}
	metricLabel := a.Encoding.Metric.Label
	if metricLabel == "" {
		metricLabel = configuredFieldLabel(runtime.Fields, a.Encoding.Metric.Field)
	}
	if metricLabel == "" {
		metricLabel = "记录数"
	}
	eligible := [][]bool{}
	for wi, window := range windows {
		lookup := map[string]map[string]dashboardCell{}
		for _, cell := range all[wi] {
			if lookup[cell.series] == nil {
				lookup[cell.series] = map[string]dashboardCell{}
			}
			lookup[cell.series][cell.axis] = cell
		}
		for ni, name := range names {
			label := name
			if label == "" {
				label = metricLabel
			}
			if a.Time.Compare {
				if window.comparison {
					label += " · 对比期"
				} else {
					label += " · 本期"
				}
			}
			series := DashboardSeries{Key: fmt.Sprintf("s%d_%d", wi, ni), Name: label, Values: make([]*float64, len(axes)), Dates: make([]string, len(axes)), Comparison: window.comparison}
			valid := make([]bool, len(axes))
			active, visible, dates := make([]bool, len(axes)), make([]bool, len(axes)), make([]time.Time, len(axes))
			for i, axis := range axes {
				cell := lookup[name][axis]
				series.Values[i] = cell.value
				date, applicable := dashboardCoordinateDate(axis, name, a)
				dates[i] = date
				active[i], visible[i] = applicable, true
				if !date.IsZero() {
					actual := date
					if window.comparison {
						actual = dashboardShift(date, a.Time.CompareUnit, -a.Time.Offset)
					}
					coordinateValid := !window.comparison || a.Encoding.Axis.Grain != "day" || dashboardShift(actual, a.Time.CompareUnit, a.Time.Offset).Equal(date)
					bucketEnd := dashboardBucketEnd(actual, a.Encoding.Axis.Grain)
					active[i] = applicable && coordinateValid && !actual.After(window.end) && !bucketEnd.Before(window.queryStart)
					visible[i] = applicable && !date.After(windows[0].end) && !dashboardBucketEnd(date, a.Encoding.Axis.Grain).Before(windows[0].start)
					if coordinateValid && applicable {
						series.Dates[i] = actual.Format(dashboardDateLayout)
					}
					valid[i] = cell.value != nil && cell.days == int(bucketEnd.Sub(dashboardBucketStart(actual, a.Encoding.Axis.Grain)).Hours()/24)+1
				} else {
					valid[i] = cell.value != nil
				}
				if cell.first != "" {
					series.Dates[i] = cell.first
					if cell.last != cell.first {
						series.Dates[i] += " 至 " + cell.last
					}
				}
				if !active[i] {
					series.Values[i] = nil
				}
			}
			if a.Calculation.Type == "runningTotal" {
				dashboardRunningValues(series.Values, dates, active, a.Calculation.Reset)
			}
			for i := range series.Values {
				if !visible[i] {
					series.Values[i] = nil
					valid[i] = false
				}
				if !a.Reference.ExcludePartial {
					valid[i] = series.Values[i] != nil
				}
			}
			result.Series = append(result.Series, series)
			eligible = append(eligible, valid)
		}
	}
	return finishDashboardAnalysis(result, a, len(names), eligible, windows[0]), nil
}

// Resolve a temporal coordinate from independent axis/series transforms. A zero date
// means a categorical or aggregated ordinal coordinate; false means structurally absent.
func dashboardCoordinateDate(axis, series string, a *DashboardAnalysis) (time.Time, bool) {
	var date time.Time
	var err error
	switch a.Encoding.Axis.Transform {
	case "date":
		date, err = time.Parse(dashboardDateLayout, axis)
	case "dayOfMonth":
		if a.Encoding.Series.Transform != "month" || a.Encoding.Series.Field != a.Time.Field {
			return date, true
		}
		start, parseErr := time.Parse("2006-01", series)
		day, intErr := strconv.Atoi(axis)
		if parseErr != nil || intErr != nil || day > dashboardMonthEnd(start).Day() {
			return date, false
		}
		date = start.AddDate(0, 0, day-1)
	case "monthOfYear":
		if a.Encoding.Series.Transform != "year" || a.Encoding.Series.Field != a.Time.Field {
			return date, true
		}
		year, e1 := strconv.Atoi(series)
		month, e2 := strconv.Atoi(axis)
		if e1 != nil || e2 != nil {
			return date, false
		}
		date = time.Date(year, time.Month(month), 1, 0, 0, 0, 0, time.UTC)
	default:
		return date, true
	}
	if err != nil {
		return time.Time{}, false
	}
	if a.Encoding.Series.Field != "" && a.Encoding.Series.Transform != "value" && dashboardSeriesKey(date, a) != series {
		return date, false
	}
	return date, true
}
