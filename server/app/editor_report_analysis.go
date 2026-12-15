package app

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/gogf/gf/v2/frame/g"
)

const reportAnalysisBytes = 4 << 20
const reportAnalysisRows = 20_000

type ResourceAnalysisReq struct {
	g.Meta       `path:"/api/v1/resources/{id}/analysis-rows" method:"post" tags:"资源访问" summary:"读取当前报表可见列供客户端分析"`
	ID           string         `json:"id" in:"path" v:"required|length:1,100"`
	Version      int64          `json:"version" v:"required|min:1"`
	DefinitionID string         `json:"definitionId" v:"length:0,100"`
	Params       map[string]any `json:"params"`
	Filters      []Filter       `json:"filters,omitempty"`
	OrderBy      []Order        `json:"orderBy,omitempty"`
}

type ResourceAnalysisField struct {
	Name       string `json:"name"`
	Label      string `json:"label"`
	DataType   string `json:"dataType"`
	PrimaryKey bool   `json:"primaryKey,omitempty"`
	CanFilter  bool   `json:"canFilter,omitempty"`
}

type ResourceAnalysisRes struct {
	Report     string                  `json:"report"`
	Fields     []ResourceAnalysisField `json:"fields"`
	Rows       []map[string]any        `json:"rows"`
	Total      int64                   `json:"total"`
	HasFilters bool                    `json:"hasFilters"`
}

func (c *ResourceController) AnalysisRows(ctx context.Context, req *ResourceAnalysisReq) (*ResourceAnalysisRes, error) {
	if _, err := RequirePage(ctx, "agent.use", "agent"); err != nil {
		return nil, err
	}
	cfg, policy, err := c.App.visibleResource(ctx, req.ID)
	if err != nil {
		return nil, err
	}
	if cfg.Kind != "report" {
		return nil, Error(400, "report_required", "当前资源不是报表")
	}
	if cfg.Version != req.Version {
		return nil, Error(409, "version_conflict", "报表配置已更新，请刷新报表后再分析")
	}
	limit := c.App.Config.MaxResultRows
	if limit <= 0 {
		limit = 1000
	}
	query := &ResourceExecuteReq{ID: cfg.ID, DefinitionID: req.DefinitionID, Params: req.Params, Filters: req.Filters, OrderBy: req.OrderBy, Limit: min(limit, reportAnalysisRows), analysis: true}
	direct := directReportBody(cfg)
	if direct && query.DefinitionID != "" {
		return nil, Error(400, "report_source_mismatch", "分析数据来源与当前报表不一致")
	}
	ctx = context.WithValue(ctx, querySourceKey{}, cfg.Kind)
	result, err := c.App.executeResourceBody(ctx, cfg, policy, query)
	if err != nil {
		return nil, err
	}
	res := &ResourceAnalysisRes{Report: cfg.Name, Fields: []ResourceAnalysisField{}, Rows: result.Rows, Total: result.Total, HasFilters: len(req.Filters) > 0}
	for _, value := range req.Params {
		res.HasFilters = res.HasFilters || parameterPresent(value)
	}
	if direct {
		report, err := editorBody[ReportConfig](cfg.Body)
		if err != nil {
			return nil, err
		}
		res.HasFilters = res.HasFilters || len(report.FixedFilters) > 0 || (report.DataPermission != nil && report.DataPermission.Enabled)
		fields := reportFieldMap(report.Fields)
		for _, field := range result.Fields {
			configured := fields[strings.ToLower(field.Name)]
			column := analysisField(field, configured.LabelName)
			column.CanFilter = report.CanSearch && normalizedReportSearch(configured) != "无"
			res.Fields = append(res.Fields, column)
		}
	} else if err := res.projectDefinition(cfg, result.Fields); err != nil {
		return nil, err
	}
	if len(res.Fields) == 0 {
		return nil, Error(400, "report_analysis_fields_required", "该报表没有可分析的显示列")
	}
	return res, nil
}

func analysisField(field Field, label string) ResourceAnalysisField {
	if label == "" {
		label = field.Name
	}
	return ResourceAnalysisField{Name: field.Name, Label: label, DataType: field.DataType, PrimaryKey: field.PrimaryKey}
}

func (res *ResourceAnalysisRes) projectDefinition(cfg *SharedConfig, resultFields []Field) error {
	var body struct {
		Columns []struct {
			Key     string `json:"key"`
			Title   string `json:"title"`
			Visible *bool  `json:"visible"`
		} `json:"columns"`
	}
	if err := json.Unmarshal(cfg.Body, &body); err != nil {
		return err
	}
	byName := make(map[string]Field, len(resultFields))
	for _, field := range resultFields {
		byName[field.Name] = field
	}
	configured := false
	for _, col := range body.Columns {
		if col.Key == "" {
			continue
		}
		configured = true
		if field, ok := byName[col.Key]; ok && (col.Visible == nil || *col.Visible) {
			res.Fields = append(res.Fields, analysisField(field, col.Title))
		}
	}
	if !configured {
		for _, field := range resultFields {
			res.Fields = append(res.Fields, analysisField(field, ""))
		}
	}
	rows := make([]map[string]any, 0, min(len(res.Rows), reportAnalysisRows))
	remaining := reportAnalysisBytes
	for _, row := range res.Rows[:min(len(res.Rows), reportAnalysisRows)] {
		projected := make(map[string]any, len(res.Fields))
		for _, field := range res.Fields {
			projected[field.Name] = row[field.Name]
		}
		encoded, err := json.Marshal(projected)
		if err != nil {
			return err
		}
		remaining -= len(encoded) + 1
		if remaining <= 0 {
			break
		}
		rows = append(rows, projected)
	}
	res.Rows = rows
	return nil
}
