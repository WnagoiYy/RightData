package app

import (
	"errors"
	"strings"
)

var dashboardAggregations = map[string]bool{"count": true, "sum": true, "avg": true, "min": true, "max": true}

func minDashboardLimit(value, max int) int {
	if value < 1 {
		return 20
	}
	if value > max {
		return max
	}
	return value
}

func appendDashboardClause(where, clause string) string {
	if strings.TrimSpace(clause) == "" {
		return where
	}
	if where == "" {
		return " WHERE (" + clause + ")"
	}
	return where + " AND (" + clause + ")"
}

func dashboardAggregationExpression(widget DashboardWidget, runtime *editorRuntime) (string, error) {
	aggregation := strings.ToUpper(widget.Aggregation)
	if !dashboardAggregations[strings.ToLower(aggregation)] {
		return "", errors.New("组件聚合方式无效")
	}
	if aggregation == "COUNT" && widget.Measure == "" {
		return "COUNT(*)", nil
	}
	actual, found := runtime.ActualNames[strings.ToLower(widget.Measure)]
	if !found {
		return "", errors.New("组件指标字段不存在")
	}
	if (aggregation == "SUM" || aggregation == "AVG") && !isNumericDuckDBType(runtime.ActualTypes[strings.ToLower(actual)]) {
		return "", errors.New("SUM/AVG 只能用于数值字段")
	}
	return aggregation + "(" + quoteIdentifier(actual) + ")", nil
}

func configuredFieldLabel(fields []ReportField, name string) string {
	for _, field := range fields {
		if strings.EqualFold(field.FieldName, name) {
			if field.LabelName != "" {
				return field.LabelName
			}
			return field.FieldName
		}
	}
	return name
}

func isNumericDuckDBType(dataType string) bool {
	upper := strings.ToUpper(strings.TrimSpace(dataType))
	if (strings.HasPrefix(upper, "DECIMAL(") || strings.HasPrefix(upper, "NUMERIC(")) && strings.HasSuffix(upper, ")") {
		return true
	}
	switch upper {
	case "TINYINT", "SMALLINT", "INTEGER", "INT", "BIGINT", "HUGEINT", "UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT", "UHUGEINT", "DECIMAL", "NUMERIC", "DOUBLE", "FLOAT", "REAL":
		return true
	}
	return false
}
