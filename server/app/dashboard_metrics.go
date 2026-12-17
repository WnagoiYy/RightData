package app

import (
	"context"
	"database/sql"
	"strconv"
	"strings"
	"time"

	"github.com/gogf/gf/v2/frame/g"
)

const maxDashboardMetrics = 16

type DashboardMetricsReq struct {
	g.Meta    `path:"/api/v1/resources/{id}/metrics" method:"post" tags:"资源访问" summary:"查询同表看板指标"`
	ID        string         `json:"id" in:"path" v:"required|length:1,100"`
	Version   int64          `json:"version" v:"required|min:1"`
	WidgetIDs []string       `json:"widgetIds"`
	Params    map[string]any `json:"params"`
}

type DashboardMetricsRes struct {
	Items map[string]QueryResult `json:"items"`
}

// Only saved, scalar, same-table widgets can share a scan. Neither a dataset,
// SQL expression nor a filter can be supplied independently by the client.
func (c *ResourceController) Metrics(ctx context.Context, req *DashboardMetricsReq) (*DashboardMetricsRes, error) {
	if len(req.WidgetIDs) < 2 || len(req.WidgetIDs) > maxDashboardMetrics {
		return nil, Error(400, "invalid_widgets", "指标数量超出范围")
	}
	cfg, _, err := c.App.visibleResource(ctx, req.ID)
	if err != nil {
		return nil, err
	}
	if cfg.Kind != "dashboard" {
		return nil, Error(403, "widget_forbidden", "组件不属于此资源")
	}
	if cfg.Version != req.Version {
		return nil, Error(409, "version_conflict", "看板已更新，请刷新后重试")
	}
	config, err := editorBody[DashboardConfig](cfg.Body)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]DashboardWidget, len(config.Widgets))
	for _, widget := range config.Widgets {
		if _, exists := byID[widget.ID]; exists {
			return nil, metricsUnavailable()
		}
		byID[widget.ID] = widget
	}
	var source EditorSource
	widgets := make([]DashboardWidget, len(req.WidgetIDs))
	for i, id := range req.WidgetIDs {
		widget, ok := byID[id]
		if !ok || id == "" || widget.Source == nil {
			return nil, Error(403, "widget_forbidden", "组件未绑定直接数据来源")
		}
		delete(byID, id)
		normalizeEditorWidget(&widget)
		if !dashboardEnum(widget.Type, "kpi", "gauge") || widget.Analysis != nil || len(widget.OrderBy) != 0 ||
			widget.DefinitionID != "" || !dashboardEnum(widget.Aggregation, "sum", "count", "avg", "min", "max") {
			return nil, metricsUnavailable()
		}
		s, err := normalizedEditorSource(*widget.Source)
		if err != nil {
			return nil, metricsUnavailable()
		}
		if i > 0 && (s.DatasetID != source.DatasetID || s.Table != source.Table) {
			return nil, metricsUnavailable()
		}
		source, widgets[i] = s, widget
	}
	if err := RequireTableOperation(ctx, source.Table, "read"); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.WithValue(ctx, querySourceKey{}, "dashboard"), c.App.Config.QueryTimeout)
	defer cancel()
	return c.App.dashboardMetrics(ctx, config, source, widgets, req.Params)
}

func metricsUnavailable() error {
	return Error(409, "metric_batch_unavailable", "这些指标需要分别查询")
}

func (a *App) dashboardMetrics(ctx context.Context, config DashboardConfig, source EditorSource, widgets []DashboardWidget, params map[string]any) (result *DashboardMetricsRes, err error) {
	database, err := a.DatasetDB(ctx, source.DatasetID)
	if err != nil {
		return nil, err
	}
	database, release, err := a.borrowReader(ctx, source.DatasetID, source.Table, database, true)
	if err != nil {
		return nil, err
	}
	var started time.Time
	defer func() {
		release()
		if !started.IsZero() {
			a.auditDashboardMetrics(ctx, source, len(widgets), time.Since(started), err)
		}
	}()
	schema, err := rawColumns(ctx, database, source.Table)
	if err != nil {
		return nil, err
	}
	fields := fieldMap(schema)
	parts := make([]string, len(widgets))
	var args []any
	for i, widget := range widgets {
		filters, err := dashboardWidgetFilters(config, &widget, params)
		if err != nil || validateEditorWidget(widget, schema) != nil {
			return nil, metricsUnavailable()
		}
		expr, err := aggregateSQL(Aggregate{Function: widget.Aggregation, Field: widget.Measure}, fields)
		if err != nil {
			return nil, metricsUnavailable()
		}
		where, values, err := editorWhere(filters, schema)
		if err != nil {
			return nil, metricsUnavailable()
		}
		if where != "" {
			expr += " FILTER (" + where + ")"
			args = append(args, values...)
		}
		parts[i] = expr + " AS m" + strconv.Itoa(i)
	}
	started = time.Now()
	query := "SELECT " + strings.Join(parts, ",") + " FROM " + qualifiedTable(source.Table)
	var rows *sql.Rows
	if stmt := database.page.prepare(ctx, database.DB, query, args); stmt != nil {
		rows, err = stmt.QueryContext(ctx, args...)
	} else {
		rows, err = database.DB.QueryContext(ctx, query, args...)
	}
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, metricsUnavailable()
	}
	defer rows.Close()
	columns, data, err := scanRows(rows)
	if err != nil || len(data) != 1 || len(columns) != len(widgets) {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, metricsUnavailable()
	}
	result = &DashboardMetricsRes{Items: make(map[string]QueryResult, len(widgets))}
	for i, widget := range widgets {
		field := columns[i]
		value := data[0][field.Name]
		field.Name, field.Ordinal = "value", 1
		result.Items[widget.ID] = QueryResult{Fields: []Field{field}, Rows: []map[string]any{{"value": value}}, Total: 1}
	}
	return result, nil
}

// Preserve one logical query record per widget, all tied to this HTTP request.
func (a *App) auditDashboardMetrics(ctx context.Context, source EditorSource, count int, elapsed time.Duration, queryErr error) {
	outcome := "success"
	if queryErr != nil {
		outcome = "failed"
	}
	u := CurrentUser(ctx)
	if u == nil || u.Username == "" {
		for range count {
			a.QueryAudit(ctx, source.DatasetID, source.Table, "dashboard", "configured dashboard query", outcome, elapsed)
		}
		return
	}
	rows := make([]auditRow, count)
	for i := range rows {
		rows[i] = auditRow{query: queryValues(ctx, u, source.DatasetID, source.Table, "dashboard", "configured dashboard query", outcome, elapsed)}
	}
	if a.commitLogs(ctx, rows) != nil {
		for _, row := range rows {
			a.writeSingleAudit(ctx, row)
		}
	}
}
