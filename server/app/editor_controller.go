package app

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/gogf/gf/v2/frame/g"
)

func directReportBody(config *SharedConfig) bool {
	if config == nil || config.Kind != "report" {
		return false
	}
	var body struct {
		Source *EditorSource `json:"source"`
	}
	return json.Unmarshal(config.Body, &body) == nil && body.Source != nil
}

func (a *App) executeResourceBody(ctx context.Context, cfg *SharedConfig, policy ResourcePolicy, req *ResourceExecuteReq) (*ResourceDataResult, error) {
	selectors := 0
	for _, value := range []string{req.DefinitionID, req.WidgetID, req.SourceKey} {
		if value != "" {
			selectors++
		}
	}
	if selectors > 1 {
		return nil, Error(400, "ambiguous_source", "每次只能指定一个资源数据来源")
	}
	ctx, cancel := context.WithTimeout(ctx, a.Config.QueryTimeout)
	defer cancel()
	if req.DefinitionID != "" {
		if cfg.Kind == "report" {
			report, err := editorBody[ReportConfig](cfg.Body)
			if err != nil {
				return nil, err
			}
			if report.DataPermission != nil && report.DataPermission.Enabled {
				return nil, Error(403, "report_definition_forbidden", "该报表仅允许按数据权限查询")
			}
		}
		if !containsDefinition(policy, req.DefinitionID) {
			return nil, Error(403, "definition_forbidden", "查询定义未绑定到此资源")
		}
		result, err := a.executeDefinition(ctx, req.DefinitionID, req.Params)
		if err != nil {
			return nil, err
		}
		return &ResourceDataResult{QueryResult: *result}, nil
	}
	if req.WidgetID != "" {
		if cfg.Kind != "dashboard" {
			return nil, Error(403, "widget_forbidden", "组件不属于此资源")
		}
		return a.queryEditorDashboard(ctx, cfg, req)
	}
	if req.SourceKey != "" {
		if cfg.Kind != "h5" {
			return nil, Error(403, "source_forbidden", "具名数据源不属于此资源")
		}
		return a.queryEditorH5(ctx, cfg, req)
	}
	if directReportBody(cfg) {
		return a.queryEditorReport(ctx, cfg, req)
	}
	return nil, Error(400, "source_required", "请选择资源已绑定的数据来源")
}

type ResourceDrilldownReq struct {
	g.Meta   `path:"/api/v1/resources/{id}/drilldown" method:"post" tags:"资源访问" summary:"从当前报表记录下钻至已授权目标报表"`
	ID       string   `json:"id" in:"path" v:"required|length:1,100"`
	RowToken string   `json:"rowToken"`
	Filters  []Filter `json:"filters,omitempty"`
	Limit    int      `json:"limit,omitempty"`
	Offset   int      `json:"offset,omitempty"`
}

type ResourceDrilldownRes struct {
	ResourceID string              `json:"resourceId"`
	Params     map[string]any      `json:"params"`
	Filters    []Filter            `json:"filters"`
	Data       *ResourceDataResult `json:"data"`
}

func (c *ResourceController) Drilldown(ctx context.Context, req *ResourceDrilldownReq) (*ResourceDrilldownRes, error) {
	ctx, cancel := context.WithTimeout(ctx, c.App.Config.QueryTimeout)
	defer cancel()
	cfg, _, err := c.App.visibleResource(ctx, req.ID)
	if err != nil {
		return nil, err
	}
	report, err := editorBody[ReportConfig](cfg.Body)
	if err != nil || cfg.Kind != "report" || report.Source == nil || !report.CanDrillDown || report.DrillDownReportID == "" {
		return nil, Error(403, "drilldown_forbidden", "该报表未开放下钻")
	}
	source, err := normalizedEditorSource(*report.Source)
	if err != nil {
		return nil, err
	}
	claim, err := c.App.verifyEditorRow(ctx, cfg, source, req.RowToken)
	if err != nil {
		return nil, err
	}
	if _, err = applyReportPermission(ctx, &report); err != nil {
		return nil, err
	}
	row, err := c.App.readEditorTokenRow(ctx, source, report, claim)
	if err != nil {
		return nil, err
	}
	target, policy, err := c.App.visibleResource(ctx, report.DrillDownReportID)
	if err != nil {
		return nil, err
	}
	targetReport, err := editorBody[ReportConfig](target.Body)
	if err != nil || target.Kind != "report" || targetReport.Source == nil || !targetReport.CanSearch {
		return nil, Error(409, "invalid_drilldown", "目标报表的筛选配置已变化")
	}
	mappings, err := reportDrillMappings(report, targetReport)
	if err != nil {
		return nil, err
	}
	params, filters := map[string]any{}, append([]Filter{}, req.Filters...)
	for sourceField, targetField := range mappings {
		var value any
		for name, item := range row {
			if strings.EqualFold(name, sourceField) {
				value = item
				break
			}
		}
		params[targetField] = value
		filters = append(filters, Filter{Field: targetField, Op: "eq", Value: value})
	}
	data, err := c.App.executeResourceBody(ctx, target, policy, &ResourceExecuteReq{ID: target.ID, Filters: filters, Limit: req.Limit, Offset: req.Offset})
	if err != nil {
		return nil, err
	}
	return &ResourceDrilldownRes{ResourceID: target.ID, Params: params, Filters: filters, Data: data}, nil
}

func (a *App) readEditorTokenRow(ctx context.Context, source EditorSource, report ReportConfig, claim editorRowClaim) (map[string]any, error) {
	if err := RequireTableOperation(ctx, source.Table, "read"); err != nil {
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
	defer release()
	schema, err := a.rawSchema(ctx, database, source.Table)
	if err != nil {
		return nil, err
	}
	tx, err := database.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	row, _, _, err := loadEditorRow(ctx, tx, source, schema, report, claim)
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return row, nil
}
