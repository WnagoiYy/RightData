package app

// Migrated from RightDataPlatform; database access is adapted to editorRuntime.

import (
	"math"
	"regexp"
	"strings"
	"time"

	"github.com/gogf/gf/v2/errors/gerror"
)

var dashboardHexColor = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

func normalizeDashboardAnalysis(a *DashboardAnalysis) {
	if a == nil || a.Version != 2 {
		return
	}
	set := func(value *string, fallback string) {
		if *value == "" {
			*value = fallback
		}
	}
	set(&a.Encoding.Axis.Transform, "value")
	set(&a.Encoding.Axis.Grain, "day")
	set(&a.Encoding.Metric.Aggregation, "count")
	set(&a.Encoding.Series.Transform, "value")
	if a.Encoding.Series.Limit == 0 {
		a.Encoding.Series.Limit = 8
	}
	if a.Encoding.Series.Values == nil {
		a.Encoding.Series.Values = []string{}
	}
	set(&a.Time.Format, "date")
	set(&a.Time.Range, "all")
	set(&a.Time.Unit, "month")
	set(&a.Time.Anchor, "latest")
	set(&a.Time.EndMode, "anchor")
	set(&a.Time.CompareUnit, "month")
	if a.Time.Count == 0 {
		a.Time.Count = 1
	}
	if a.Time.Offset == 0 {
		a.Time.Offset = 1
	}
	set(&a.Calculation.Type, "none")
	set(&a.Calculation.Reset, "none")
	set(&a.Sort.By, "axis")
	set(&a.Sort.Direction, "asc")
	if a.Sort.Take == "" {
		a.Sort.Take = "first"
		if a.Sort.Direction == "desc" {
			a.Sort.Take = "last"
		}
	}
	if a.Sort.Limit == 0 {
		a.Sort.Limit = 100
	}
	set(&a.Reference.Type, "none")
	if a.Reference.Window == 0 {
		a.Reference.Window = 7
	}
	set(&a.Marks.Labels, "auto")
	set(&a.Marks.Area, "auto")
	if a.Marks.Divisor == 0 {
		a.Marks.Divisor = 1
	}
	if a.Marks.Colors == nil {
		a.Marks.Colors = []string{}
	}
	set(&a.Ranking.Base, "max")
	if a.Ranking.Target == 0 {
		a.Ranking.Target = 100
	}
	normalizeDashboardShelves(a)
}

func dashboardEnum(value string, allowed ...string) bool {
	for _, item := range allowed {
		if value == item {
			return true
		}
	}
	return false
}

func dashboardTemporal(a *DashboardAnalysis) bool {
	if a.Shelves != nil {
		for _, fields := range [][]DashboardShelfField{a.Shelves.Columns, a.Shelves.Rows} {
			for _, field := range fields {
				if field.Role == "dimension" && field.Transform != "value" {
					return true
				}
			}
		}
	}
	return a.Time.Range != "all" || a.Time.Compare || a.Encoding.Axis.Transform != "value" || (a.Encoding.Series.Field != "" && a.Encoding.Series.Transform != "value")
}

func validateDashboardAnalysis(widget DashboardWidget) error {
	a := widget.Analysis
	if a != nil && a.Shelves != nil {
		return validateDashboardShelves(widget)
	}
	if !dashboardEnum(widget.Type, "bar", "line", "progress") && a == nil {
		return nil
	}
	if a == nil || a.Version != 2 {
		return gerror.New("请重新配置图表字段：当前仅支持通用图表配置 v2")
	}
	if !dashboardEnum(widget.Type, "bar", "line", "progress") {
		return gerror.New("该组件不支持通用图表配置")
	}
	if !dashboardEnum(a.Encoding.Axis.Transform, "value", "date", "dayOfMonth", "monthOfYear") ||
		!dashboardEnum(a.Encoding.Axis.Grain, "day", "week", "month", "year") ||
		!dashboardEnum(a.Encoding.Series.Transform, "value", "month", "year") ||
		!dashboardAggregations[a.Encoding.Metric.Aggregation] ||
		!dashboardEnum(a.Time.Format, "date", "yyyymmdd") || !dashboardEnum(a.Time.Range, "all", "relative", "fixed") ||
		!dashboardEnum(a.Time.Unit, "day", "week", "month", "year") || !dashboardEnum(a.Time.CompareUnit, "day", "week", "month", "year") ||
		!dashboardEnum(a.Time.Anchor, "latest", "today", "fixed") || !dashboardEnum(a.Time.EndMode, "anchor", "periodEnd") ||
		!dashboardEnum(a.Calculation.Type, "none", "runningTotal", "difference", "percentDifference") || !dashboardEnum(a.Calculation.Reset, "none", "month", "year") ||
		!dashboardEnum(a.Sort.By, "axis", "value", "change", "rate") || !dashboardEnum(a.Sort.Direction, "asc", "desc") || !dashboardEnum(a.Sort.Take, "first", "last") ||
		!dashboardEnum(a.Reference.Type, "none", "average", "moving", "constant") ||
		!dashboardEnum(a.Marks.Labels, "auto", "none", "all") || !dashboardEnum(a.Marks.Area, "auto", "none", "fill") ||
		!dashboardEnum(a.Ranking.Base, "max", "total", "target") {
		return gerror.New("通用图表配置包含无效选项")
	}
	if a.Encoding.Axis.Field == "" {
		return gerror.New("请选择横轴 / 分类字段")
	}
	if a.Encoding.Metric.Field == "" && a.Encoding.Metric.Aggregation != "count" {
		return gerror.New("请选择指标字段")
	}
	if dashboardTemporal(a) && a.Time.Field == "" {
		return gerror.New("请设置时间字段")
	}
	if a.Encoding.Axis.Transform != "value" && a.Encoding.Axis.Field != a.Time.Field {
		return gerror.New("时间横轴与时间窗口必须使用同一个日期字段")
	}
	if a.Encoding.Series.Field != "" && a.Encoding.Series.Transform != "value" && a.Encoding.Series.Field != a.Time.Field {
		return gerror.New("日期系列与时间窗口必须使用同一个日期字段")
	}
	if a.Encoding.Axis.Transform == "dayOfMonth" && a.Encoding.Axis.Grain != "day" {
		return gerror.New("日序号横轴使用日粒度")
	}
	if a.Encoding.Axis.Transform == "monthOfYear" && a.Encoding.Axis.Grain != "month" {
		return gerror.New("月份序号横轴使用月粒度")
	}
	if a.Time.Count < 1 || a.Time.Count > 3660 || a.Time.Offset < 1 || a.Time.Offset > 3660 {
		return gerror.New("时间窗口和偏移数量必须在 1–3660 之间")
	}
	if a.Time.Unit == "year" && a.Time.Count > 10 || a.Time.Unit == "month" && a.Time.Count > 120 {
		return gerror.New("时间窗口不能超过 10 年")
	}
	if a.Time.Anchor == "fixed" && a.Time.Range != "fixed" && dashboardTemporal(a) {
		if _, err := time.Parse(dashboardDateLayout, a.Time.AnchorDate); err != nil {
			return gerror.New("请设置有效的基准日期")
		}
	}
	if a.Time.Range == "fixed" {
		start, e1 := time.Parse(dashboardDateLayout, a.Time.Start)
		end, e2 := time.Parse(dashboardDateLayout, a.Time.End)
		if e1 != nil || e2 != nil || end.Before(start) || end.Sub(start) > 3660*24*time.Hour {
			return gerror.New("固定日期范围无效，且不能超过 10 年")
		}
	}
	if a.Time.Compare && a.Time.Range == "all" {
		return gerror.New("对比偏移需要明确的相对或固定日期范围")
	}
	if (dashboardEnum(a.Calculation.Type, "difference", "percentDifference") || dashboardEnum(a.Sort.By, "change", "rate")) && !a.Time.Compare {
		return gerror.New("差值、增长率及变化排序需要启用时间对比")
	}
	if a.Calculation.Type == "runningTotal" {
		if a.Time.Compare && ((a.Calculation.Reset == "month" && !dashboardEnum(a.Time.CompareUnit, "month", "year")) || (a.Calculation.Reset == "year" && a.Time.CompareUnit != "year")) {
			return gerror.New("累计周期重置需要对齐的偏移单位：按月重置使用月或年偏移，按年重置使用年偏移")
		}
		if a.Encoding.Axis.Transform == "value" || !dashboardEnum(a.Encoding.Metric.Aggregation, "sum", "count") {
			return gerror.New("累计需要有序时间横轴，并使用求和或计数")
		}
		if a.Sort.By != "axis" || a.Sort.Direction != "asc" {
			return gerror.New("累计图表必须按横轴升序显示")
		}
		if a.Calculation.Reset != "none" && a.Encoding.Axis.Transform != "date" {
			paired := a.Encoding.Axis.Transform == "dayOfMonth" && a.Encoding.Series.Transform == "month" || a.Encoding.Axis.Transform == "monthOfYear" && a.Encoding.Series.Transform == "year"
			if !paired || a.Encoding.Series.Field != a.Time.Field {
				return gerror.New("日期部分横轴的周期重置需要对应的年月或年份系列分组")
			}
		}
		if a.Calculation.Reset == "month" && dashboardEnum(a.Encoding.Axis.Grain, "week", "year") {
			return gerror.New("按月重置不适用于跨月的周或年粒度")
		}
	}
	if a.Reference.Type == "moving" && (a.Encoding.Axis.Transform == "value" || a.Sort.By != "axis" || a.Sort.Direction != "asc") {
		return gerror.New("移动平均需要按时间横轴升序排列")
	}
	if a.Sort.Limit < 1 || a.Sort.Limit > 1000 {
		return gerror.New("显示数量必须在 1–1000 之间")
	}
	if a.Sort.Series < 0 || a.Sort.Series > 23 {
		return gerror.New("排序 / 排行系列序号无效")
	}
	if a.Encoding.Series.Limit < 1 || a.Encoding.Series.Limit > 24 || len(a.Encoding.Series.Values) > 24 {
		return gerror.New("系列数量必须在 1–24 之间")
	}
	if a.Encoding.Series.Field == "" && len(a.Encoding.Series.Values) > 0 {
		return gerror.New("选择系列值前请设置系列字段")
	}
	seen := map[string]bool{}
	for _, value := range a.Encoding.Series.Values {
		if len(value) > 500 || seen[value] {
			return gerror.New("系列值不能重复或过长")
		}
		seen[value] = true
	}
	if a.Reference.Series < 0 || a.Reference.Series > 47 || a.Reference.Window < 2 || a.Reference.Window > 366 {
		return gerror.New("参考系列或窗口无效（2–366 点）")
	}
	finite := func(value float64) bool { return !math.IsNaN(value) && !math.IsInf(value, 0) }
	if !finite(a.Ranking.Target) || a.Ranking.Target <= 0 || a.Ranking.Target > 1e15 {
		return gerror.New("目标值必须为大于 0 的有限数值")
	}
	if !finite(a.Marks.Divisor) || a.Marks.Divisor <= 0 || a.Marks.Divisor > 1e12 || len([]rune(a.Marks.Unit)) > 12 {
		return gerror.New("单位或缩放比例无效")
	}
	if !finite(a.Reference.Value) || math.Abs(a.Reference.Value) > 1e15 || len([]rune(a.Reference.Label)) > 80 || len([]rune(a.Encoding.Metric.Label)) > 80 {
		return gerror.New("参考线数值或标签无效")
	}
	if len(a.Marks.Colors) > 24 {
		return gerror.New("最多配置 24 种系列颜色")
	}
	for _, color := range a.Marks.Colors {
		if !dashboardHexColor.MatchString(color) {
			return gerror.New("颜色必须为十六进制色值")
		}
	}
	return nil
}

func dashboardAnalysisMetricWidget(widget DashboardWidget) DashboardWidget {
	widget.Measure = widget.Analysis.Encoding.Metric.Field
	widget.Aggregation = widget.Analysis.Encoding.Metric.Aggregation
	widget.Dimension = widget.Analysis.Encoding.Axis.Field
	return widget
}

func validateDashboardAnalysisFields(widget DashboardWidget, runtime *editorRuntime) error {
	if widget.Analysis != nil && widget.Analysis.Shelves != nil {
		return validateDashboardShelfFields(widget, runtime)
	}
	if dashboardEnum(widget.Type, "bar", "line", "progress") {
		if err := validateDashboardAnalysis(widget); err != nil {
			return err
		}
		a := widget.Analysis
		if _, err := dashboardAggregationExpression(dashboardAnalysisMetricWidget(widget), runtime); err != nil {
			return err
		}
		if a.Encoding.Metric.Aggregation != "count" && !isNumericDuckDBType(runtime.ActualTypes[strings.ToLower(a.Encoding.Metric.Field)]) {
			return gerror.New("图形指标的求和、平均、最小和最大聚合需要数值字段")
		}
		for _, field := range []string{a.Encoding.Axis.Field, a.Encoding.Series.Field, a.Time.Field} {
			if field != "" {
				if _, ok := runtime.ActualNames[strings.ToLower(field)]; !ok {
					return gerror.New("图表配置中的字段不存在：" + field)
				}
			}
		}
		return nil
	}
	if widget.Type == "table" {
		if len(runtime.VisibleFields) == 0 {
			return gerror.New("明细表至少保留一个显示字段")
		}
		return nil
	}
	if _, err := dashboardAggregationExpression(widget, runtime); err != nil {
		return err
	}
	if widget.Type == "pie" {
		if _, ok := runtime.ActualNames[strings.ToLower(widget.Dimension)]; !ok {
			return gerror.New("分类维度字段不存在")
		}
	}
	return nil
}
