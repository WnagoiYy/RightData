package app

// Migrated from RightDataPlatform; database access is adapted to editorRuntime.

import (
	"fmt"
	"math"
	"sort"
	"time"
)

func dashboardRunningValues(values []*float64, dates []time.Time, active []bool, reset string) {
	total, complete, previousBucket := 0.0, true, ""
	for i, value := range values {
		if !active[i] {
			continue
		}
		bucket := "all"
		if reset != "none" && !dates[i].IsZero() {
			bucket = dashboardBucketStart(dates[i], reset).Format(dashboardDateLayout)
		}
		if bucket != previousBucket {
			total, complete, previousBucket = 0, true, bucket
		}
		if value == nil {
			complete = false
		} else {
			total += *value
		}
		if complete {
			values[i] = dashboardNumber(total)
		} else {
			values[i] = nil
		}
	}
}

func dashboardChange(current, previous *float64) (*float64, *float64) {
	if current == nil || previous == nil {
		return nil, nil
	}
	difference := dashboardNumber(*current - *previous)
	if *previous == 0 {
		return difference, nil
	}
	return difference, dashboardNumber((*current - *previous) / *previous)
}

func finishDashboardAnalysis(result DashboardWidgetResult, a *DashboardAnalysis, primaryCount int, eligible [][]bool, window dashboardWindow) DashboardWidgetResult {
	if primaryCount == 0 {
		result.Categories = []string{}
		result.Series = []DashboardSeries{}
		return result
	}
	primary := make([][]*float64, primaryCount)
	for i := range primary {
		primary[i] = append([]*float64{}, result.Series[i].Values...)
	}
	if dashboardEnum(a.Calculation.Type, "difference", "percentDifference") {
		for s := 0; s < primaryCount; s++ {
			for i, current := range primary[s] {
				difference, rate := dashboardChange(current, result.Series[s+primaryCount].Values[i])
				result.Series[s].Values[i] = difference
				if a.Calculation.Type == "percentDifference" {
					result.Series[s].Values[i] = rate
				}
				eligible[s][i] = eligible[s][i] && eligible[s+primaryCount][i]
			}
			if a.Calculation.Type == "difference" {
				result.Series[s].Name += " · 差值"
			} else {
				result.Series[s].Name += " · 增长率"
			}
		}
	}
	rows := make([]map[string]any, len(result.Categories))
	maximum, total := 0.0, 0.0
	selected := a.Sort.Series
	for i, category := range result.Categories {
		value := result.Series[selected].Values[i]
		row := map[string]any{"dimension": category, "value": value, "series": result.Series[selected].Name}
		if value != nil {
			maximum = math.Max(maximum, *value)
			total += *value
		}
		if a.Time.Compare {
			previous := result.Series[selected+primaryCount].Values[i]
			difference, rate := dashboardChange(primary[selected][i], previous)
			row["current"], row["previous"], row["change"], row["changeRate"] = primary[selected][i], previous, difference, rate
		}
		rows[i] = row
	}
	if dashboardEnum(a.Calculation.Type, "difference", "percentDifference") {
		result.Series = result.Series[:primaryCount]
		eligible = eligible[:primaryCount]
	}
	for _, series := range result.Series {
		present := false
		for _, value := range series.Values {
			if value != nil {
				present = true
				break
			}
		}
		if !present {
			if result.Meta == nil {
				result.Meta = &DashboardAnalysisMeta{}
			}
			result.Meta.Warnings = append(result.Meta.Warnings, series.Name+" 无数据或计算区间不完整")
		}
	}
	addDashboardReference(&result, a, eligible)
	indices := []int{}
	for i, category := range result.Categories {
		if a.Encoding.Axis.Transform == "date" {
			date, _ := time.Parse(dashboardDateLayout, category)
			if dashboardBucketEnd(date, a.Encoding.Axis.Grain).Before(window.start) || date.After(window.end) {
				continue
			}
		}
		indices = append(indices, i)
	}
	get := func(i int) *float64 {
		field := a.Sort.By
		if field == "rate" {
			field = "changeRate"
		}
		value, _ := rows[i][field].(*float64)
		return value
	}
	less := func(i, j int, direction string) bool {
		left, right := indices[i], indices[j]
		if a.Sort.By == "axis" {
			if direction == "desc" {
				return left > right
			}
			return left < right
		}
		x, y := get(left), get(right)
		if x == nil || y == nil {
			if x == nil && y == nil {
				return left < right
			}
			return x != nil
		}
		if *x == *y {
			return left < right
		}
		if direction == "asc" {
			return *x < *y
		}
		return *x > *y
	}
	// Select from a fixed ascending domain before applying display direction.
	sort.SliceStable(indices, func(i, j int) bool { return less(i, j, "asc") })
	if len(indices) > a.Sort.Limit {
		if result.Meta == nil {
			result.Meta = &DashboardAnalysisMeta{}
		}
		position := "前"
		if a.Sort.Take == "last" {
			position = "后"
			indices = indices[len(indices)-a.Sort.Limit:]
		} else {
			indices = indices[:a.Sort.Limit]
		}
		result.Meta.Warnings = append(result.Meta.Warnings, fmt.Sprintf("按排序依据升序取%s %d 项；展示顺序独立，参考线及排行分母基于完整筛选结果", position, a.Sort.Limit))
	}
	sort.SliceStable(indices, func(i, j int) bool { return less(i, j, a.Sort.Direction) })
	denominator := maximum
	if a.Ranking.Base == "total" {
		denominator = total
	}
	if a.Ranking.Base == "target" {
		denominator = a.Ranking.Target
	}
	categories := make([]string, len(indices))
	for position, i := range indices {
		categories[position] = result.Categories[i]
		row := rows[i]
		row["rank"], row["target"], row["progressBase"] = position+1, denominator, a.Ranking.Base
		if value, _ := row["value"].(*float64); value != nil && denominator > 0 {
			row["progress"] = dashboardNumber(*value / denominator * 100)
		}
		result.Rows = append(result.Rows, row)
	}
	result.Categories = categories
	for s := range result.Series {
		series := &result.Series[s]
		values, dates := make([]*float64, len(indices)), make([]string, len(indices))
		for position, i := range indices {
			values[position] = series.Values[i]
			if i < len(series.Dates) {
				dates[position] = series.Dates[i]
			}
		}
		series.Values, series.Dates = values, dates
	}
	if a.Calculation.Type == "runningTotal" {
		if result.Meta == nil {
			result.Meta = &DashboardAnalysisMeta{}
		}
		result.Meta.Warnings = append(result.Meta.Warnings, "累计按各系列的时间顺序计算；缺失点后保留为空，直到下一个重置周期")
	}
	return result
}

func addDashboardReference(result *DashboardWidgetResult, a *DashboardAnalysis, eligible [][]bool) {
	ref := a.Reference
	if ref.Type == "none" {
		return
	}
	if ref.Series >= len(result.Series) {
		if result.Meta == nil {
			result.Meta = &DashboardAnalysisMeta{}
		}
		result.Meta.Warnings = append(result.Meta.Warnings, "所选参考系列不存在，未绘制参考线")
		return
	}
	base := result.Series[ref.Series]
	reference := DashboardSeries{Key: "reference", Name: ref.Label, Values: make([]*float64, len(base.Values)), Auxiliary: true, Dashed: true}
	switch ref.Type {
	case "constant":
		if reference.Name == "" {
			reference.Name = "参考值"
		}
		for i := range reference.Values {
			reference.Values[i] = dashboardNumber(ref.Value)
		}
	case "average":
		if reference.Name == "" {
			reference.Name = base.Name + " · 平均"
		}
		sum, count := 0.0, 0
		for i, value := range base.Values {
			if value != nil && eligible[ref.Series][i] {
				sum += *value
				count++
			}
		}
		if count == 0 {
			if result.Meta == nil {
				result.Meta = &DashboardAnalysisMeta{}
			}
			result.Meta.Warnings = append(result.Meta.Warnings, "没有符合完整周期口径的数据点，未绘制平均参考线")
			return
		}
		for i := range reference.Values {
			reference.Values[i] = dashboardNumber(sum / float64(count))
		}
	case "moving":
		if reference.Name == "" {
			reference.Name = fmt.Sprintf("%s · %d 点移动平均", base.Name, ref.Window)
		}
		for i := ref.Window - 1; i < len(base.Values); i++ {
			sum, valid := 0.0, true
			for j := i - ref.Window + 1; j <= i; j++ {
				if base.Values[j] == nil {
					valid = false
					break
				}
				sum += *base.Values[j]
			}
			if valid {
				reference.Values[i] = dashboardNumber(sum / float64(ref.Window))
			}
		}
	}
	result.Series = append(result.Series, reference)
}
