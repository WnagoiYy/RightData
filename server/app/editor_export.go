package app

import (
	"context"

	"github.com/gogf/gf/v2/frame/g"
)

type ReportExportSpec struct {
	MaxRows        int            `json:"maxRows,omitempty"`
	ClientMaxBytes int64          `json:"clientMaxBytes,omitempty"`
	ScopeHash      string         `json:"scopeHash,omitempty"`
	ResourceID     string         `json:"resourceId"`
	Version        int64          `json:"version"`
	Params         map[string]any `json:"params,omitempty"`
	Filters        []Filter       `json:"filters,omitempty"`
	OrderBy        []Order        `json:"orderBy,omitempty"`
	ClearSort      bool           `json:"clearSort,omitempty"`
}

type ResourceExportReq struct {
	MaxRows        int   `json:"maxRows,omitempty"`
	ClientMaxBytes int64 `json:"clientMaxBytes,omitempty"`
	g.Meta         `path:"/api/v1/resources/{id}/export-jobs" method:"post" tags:"资源访问" summary:"按报表配置导出全部匹配记录"`
	ID             string         `json:"id" in:"path" v:"required|length:1,100"`
	Version        int64          `json:"version" v:"min:1"`
	Params         map[string]any `json:"params,omitempty"`
	Filters        []Filter       `json:"filters,omitempty"`
	OrderBy        []Order        `json:"orderBy,omitempty"`
	ClearSort      bool           `json:"clearSort,omitempty"`
	IdempotencyKey string         `p:"Idempotency-Key" in:"header" json:"-"`
}

func (a *App) reportExportAccess(ctx context.Context, resourceID string) (*SharedConfig, ReportConfig, error) {
	if _, err := Require(ctx, "data.export"); err != nil {
		return nil, ReportConfig{}, err
	}
	cfg, _, err := a.visibleResource(ctx, resourceID)
	if err != nil {
		return nil, ReportConfig{}, err
	}
	report, err := editorBody[ReportConfig](cfg.Body)
	if err != nil || cfg.Kind != "report" || report.Source == nil || !report.CanDownload {
		return nil, ReportConfig{}, Error(403, "report_export_forbidden", "该报表未开放下载")
	}
	return cfg, report, nil
}

func (a *App) reportExportSpec(ctx context.Context, request *ReportExportSpec, submitting bool) (ExportJobSpec, error) {
	if request.MaxRows < 0 || request.MaxRows > 1048575 {
		return ExportJobSpec{}, Error(400, "invalid_export_rows", "每张报表最多导出 1048575 行")
	}
	cfg, report, err := a.reportExportAccess(ctx, request.ResourceID)
	if err != nil {
		return ExportJobSpec{}, err
	}
	if cfg.Version != request.Version {
		return ExportJobSpec{}, Error(409, "version_conflict", "报表配置已变化，请重新发起导出")
	}
	if report.DataPermission != nil && report.DataPermission.Enabled {
		start := len(report.FixedFilters)
		if _, err = applyReportPermission(ctx, &report); err != nil {
			return ExportJobSpec{}, err
		}
		hash, err := requestFingerprint(report.FixedFilters[start:])
		if err != nil {
			return ExportJobSpec{}, err
		}
		if !submitting && request.ScopeHash != hash {
			return ExportJobSpec{}, Error(403, "report_scope_changed", "数据权限已变化，请重新导出")
		}
		request.ScopeHash = hash
	}
	source, schema, err := a.editorSchema(ctx, *report.Source)
	if err != nil {
		return ExportJobSpec{}, err
	}
	if err = validateEditorFields(report.Fields, schema, true); err != nil {
		return ExportJobSpec{}, err
	}
	if report.FilterTerm != "" {
		return ExportJobSpec{}, Error(400, "structured_filter_required", "请使用结构化固定筛选")
	}
	filters, err := reportFilters(report, &ResourceExecuteReq{Params: request.Params, Filters: request.Filters})
	if err != nil {
		return ExportJobSpec{}, err
	}
	orders, err := reportOrders(report, request.OrderBy, request.ClearSort)
	if err != nil {
		return ExportJobSpec{}, err
	}
	orders = stableReportOrders(orders, schema)
	fields := []string{}
	for _, field := range report.Fields {
		if field.IsShow {
			fields = append(fields, field.FieldName)
		}
	}
	query := QueryRequest{DatasetID: source.DatasetID, Table: source.Table, Fields: fields, Filters: filters, OrderBy: orders, allowHiddenOrder: true}
	if _, err = a.prepareQuery(query, schema, false); err != nil {
		return ExportJobSpec{}, err
	}
	return ExportJobSpec{reportMaxRows: request.MaxRows, ClientMaxBytes: request.ClientMaxBytes, DatasetID: source.DatasetID, Table: source.Table, Fields: fields, Filters: filters, OrderBy: orders}, nil
}

func (c *ResourceController) CreateExport(ctx context.Context, req *ResourceExportReq) (*CreateExportJobRes, error) {
	request := ReportExportSpec{MaxRows: req.MaxRows, ClientMaxBytes: req.ClientMaxBytes, ResourceID: req.ID, Version: req.Version, Params: req.Params, Filters: req.Filters, OrderBy: req.OrderBy, ClearSort: req.ClearSort}
	spec, err := c.App.reportExportSpec(ctx, &request, true)
	if err != nil {
		return nil, err
	}
	user := CurrentUser(ctx)
	job, err := c.App.submitJob(ctx, user, "export", spec.DatasetID, requestIdempotencyKey(ctx, req.IdempotencyKey), jobPayload{Export: &spec, ReportExport: &request})
	if err != nil {
		return nil, safePublicError(err, "创建报表导出任务失败")
	}
	c.App.Audit(ctx, user.ID, "job", "submit_report_export", job.ID, "success", 0)
	return &CreateExportJobRes{JobID: job.ID, State: job.State, CanWait: c.App.Config.MaxConcurrentRequests >= 8}, nil
}
