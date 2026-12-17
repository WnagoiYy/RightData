package app

import (
	"context"
	"strings"

	"github.com/gogf/gf/v2/frame/g"
)

type ReportSchemaSyncReq struct {
	g.Meta    `path:"/api/v1/configs/report/schema-sync" method:"post" tags:"共享配置" summary:"比对报表草稿和当前数据表结构"`
	DatasetID string               `json:"datasetId" v:"required"`
	Table     string               `json:"table" v:"required"`
	Fields    []ReportSchemaColumn `json:"fields"`
}

type ReportSchemaColumn struct {
	Name     string `json:"name"`
	DataType string `json:"dataType"`
}

type ReportSchemaSyncRes struct {
	Added   []ReportSchemaColumn `json:"added"`
	Changed []ReportSchemaColumn `json:"changed"`
	Removed []string             `json:"removed"`
}

// Compare the unsaved editor draft with the live table. Never infer renames
// from column positions or transfer access rules to a different column.
func (c *ConfigController) ReportSchemaSync(ctx context.Context, r *ReportSchemaSyncReq) (*ReportSchemaSyncRes, error) {
	if _, err := Require(ctx, "config.write"); err != nil {
		return nil, err
	}
	if err := requireConfigPage(ctx, "report"); err != nil {
		return nil, err
	}
	fields, err := c.App.Schema(ctx, r.DatasetID, r.Table)
	if err != nil {
		return nil, err
	}
	if len(fields) == 0 || len(fields) > 500 || len(r.Fields) > 500 {
		return nil, Error(400, "invalid_report_fields", "报表仅支持 1 到 500 个字段，未同步表结构")
	}
	previous := make(map[string]string, len(r.Fields))
	for _, f := range r.Fields {
		if _, exists := previous[f.Name]; exists || f.Name == "" {
			return nil, Error(400, "invalid_report_fields", "报表字段名称为空或重复")
		}
		previous[f.Name] = f.DataType
	}
	res := &ReportSchemaSyncRes{Added: []ReportSchemaColumn{}, Changed: []ReportSchemaColumn{}, Removed: []string{}}
	for _, f := range fields {
		column := ReportSchemaColumn{Name: f.Name, DataType: f.DataType}
		if old, ok := previous[f.Name]; !ok {
			res.Added = append(res.Added, column)
		} else if !strings.EqualFold(old, f.DataType) {
			res.Changed = append(res.Changed, column)
		}
		delete(previous, f.Name)
	}
	for _, f := range r.Fields {
		if _, missing := previous[f.Name]; missing {
			res.Removed = append(res.Removed, f.Name)
		}
	}
	return res, nil
}
