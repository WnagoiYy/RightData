package app

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"time"
)

func parameterPresent(value any) bool {
	if value == nil {
		return false
	}
	switch v := value.(type) {
	case string:
		return strings.TrimSpace(v) != ""
	case []any:
		return len(v) > 0
	case []string:
		return len(v) > 0
	}
	return true
}

func parameterArray(value any) ([]any, bool) {
	if v, ok := value.([]any); ok {
		return v, true
	}
	if v, ok := value.([]string); ok {
		result := make([]any, len(v))
		for i := range v {
			result[i] = v[i]
		}
		return result, true
	}
	return nil, false
}

func parameterType(p ResourceParameter) string {
	if p.Type == "" {
		return "text"
	}
	return strings.ToLower(p.Type)
}

func parameterDynamicOptions(p ResourceParameter) bool {
	return p.OptionsMode == "dynamic" || p.OptionsMode == "source"
}

func validateParameterValue(p ResourceParameter, value any) error {
	fail := func() error { return Error(400, "invalid_parameter", "参数格式无效："+p.Key) }
	validDate := func(value any, layout string) bool {
		s, ok := value.(string)
		if !ok {
			return false
		}
		t, err := time.Parse(layout, s)
		return err == nil && t.Format(layout) == s
	}
	switch parameterType(p) {
	case "text", "select":
		s, ok := value.(string)
		if !ok || len(s) > 10000 {
			return fail()
		}
		if parameterType(p) == "select" && !parameterDynamicOptions(p) && len(p.Options) > 0 && !dashboardEnum(s, p.Options...) {
			return fail()
		}
	case "number":
		var number float64
		var err error
		switch v := value.(type) {
		case string:
			number, err = strconv.ParseFloat(v, 64)
		case float64:
			number = v
		case int:
			number = float64(v)
		case int64:
			number = float64(v)
		case json.Number:
			number, err = v.Float64()
		default:
			return fail()
		}
		if err != nil || math.IsNaN(number) || math.IsInf(number, 0) {
			return fail()
		}
	case "date":
		if !validDate(value, "2006-01-02") {
			return fail()
		}
	case "month":
		if !validDate(value, "2006-01") {
			return fail()
		}
	case "daterange", "multiselect":
		values, ok := parameterArray(value)
		if !ok || len(values) > 500 {
			return fail()
		}
		if parameterType(p) == "daterange" {
			if len(values) != 2 || !validDate(values[0], "2006-01-02") || !validDate(values[1], "2006-01-02") || values[0].(string) > values[1].(string) {
				return fail()
			}
		} else {
			for _, value := range values {
				s, ok := value.(string)
				if !ok || len(s) > 10000 || (!parameterDynamicOptions(p) && len(p.Options) > 0 && !dashboardEnum(s, p.Options...)) {
					return fail()
				}
			}
		}
	default:
		return fail()
	}
	return nil
}

func parameterDefault(p ResourceParameter) any {
	now := time.Now().In(time.FixedZone("Asia/Shanghai", 8*60*60))
	switch p.DefaultMode {
	case "today":
		if parameterType(p) == "month" {
			return now.Format("2006-01")
		}
		if parameterType(p) == "daterange" {
			return []any{now.Format("2006-01-02"), now.Format("2006-01-02")}
		}
		return now.Format("2006-01-02")
	case "currentMonth":
		if parameterType(p) == "month" {
			return now.Format("2006-01")
		}
		first := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, now.Location())
		if parameterType(p) == "daterange" {
			return []any{first.Format("2006-01-02"), first.AddDate(0, 1, -1).Format("2006-01-02")}
		}
		return first.Format("2006-01-02")
	}
	return p.DefaultValue
}

func validateResourceParameters(parameters []ResourceParameter, sources map[string]bool) error {
	if len(parameters) > 100 {
		return Error(400, "invalid_parameters", "参数不能超过 100 个")
	}
	seen := map[string]bool{}
	for _, p := range parameters {
		if err := validatePublicIdentifier(p.Key, "参数"); err != nil {
			return err
		}
		if seen[p.Key] || !dashboardEnum(parameterType(p), "text", "number", "date", "month", "daterange", "select", "multiselect") {
			return Error(400, "invalid_parameters", "参数名称重复或类型无效")
		}
		seen[p.Key] = true
		if !dashboardEnum(p.DefaultMode, "", "fixed", "today", "currentMonth") || (dashboardEnum(p.DefaultMode, "today", "currentMonth") && !dashboardEnum(parameterType(p), "date", "month", "daterange")) {
			return Error(400, "invalid_parameters", "参数默认值模式无效")
		}
		if !dashboardEnum(p.OptionsMode, "", "static", "dynamic", "source") || len(p.Options) > 500 {
			return Error(400, "invalid_parameters", "参数选项配置无效")
		}
		if parameterDynamicOptions(p) && (sources == nil || !sources[p.OptionsSourceKey] || !dashboardEnum(parameterType(p), "select", "multiselect")) {
			return Error(400, "invalid_parameters", "动态选项数据源不存在或参数类型无效")
		}
		if value := parameterDefault(p); parameterPresent(value) {
			if err := validateParameterValue(p, value); err != nil {
				return err
			}
		}
	}
	return nil
}

func resolveResourceParameters(parameters []ResourceParameter, requested map[string]any, sourceKey string, relevant map[string]bool) (map[string]any, error) {
	known, result := map[string]bool{}, map[string]any{}
	for _, p := range parameters {
		known[p.Key] = true
		value, supplied := requested[p.Key]
		if !supplied {
			value = parameterDefault(p)
		}
		if relevant != nil && !relevant[p.Key] {
			continue
		}
		if !parameterPresent(value) {
			if p.Required && !(sourceKey != "" && parameterDynamicOptions(p) && p.OptionsSourceKey == sourceKey) {
				return nil, Error(400, "missing_parameter", "请填写参数："+p.Key)
			}
			continue
		}
		if err := validateParameterValue(p, value); err != nil {
			return nil, err
		}
		result[p.Key] = value
	}
	for key := range requested {
		if !known[key] {
			return nil, Error(400, "unknown_parameter", "未知参数："+key)
		}
	}
	return result, nil
}

func parameterFilter(p ResourceParameter, field string, value any) (Filter, error) {
	filter := Filter{Field: field, Op: "eq", Value: value}
	switch parameterType(p) {
	case "daterange", "multiselect":
		values, ok := parameterArray(value)
		if !ok {
			return Filter{}, Error(400, "invalid_parameter", "参数必须为数组")
		}
		filter.Value, filter.Values = nil, values
		filter.Op = "in"
		if parameterType(p) == "daterange" {
			filter.Op = "between"
		}
	case "month":
		start, err := time.Parse("2006-01", value.(string))
		if err != nil {
			return Filter{}, err
		}
		filter = Filter{Logic: "and", Rules: []Filter{{Field: field, Op: "gte", Value: start.Format("2006-01-02")}, {Field: field, Op: "lt", Value: start.AddDate(0, 1, 0).Format("2006-01-02")}}}
	}
	return filter, nil
}
