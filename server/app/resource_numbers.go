package app

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/gogf/gf/v2/frame/g"
)

type ResourceSeries struct {
	Prefix   string `json:"prefix"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
	Assigned int64  `json:"assigned"`
	Next     string `json:"next"`
}
type SeriesList struct {
	Items []ResourceSeries `json:"items"`
}
type ResourceSeriesReq struct {
	g.Meta `path:"/api/v1/resource-series" method:"get" tags:"平台管理" summary:"资源编号系列"`
}
type ReportSeriesReq struct {
	g.Meta `path:"/api/v1/report-series" method:"get" tags:"共享配置" summary:"新增报表可选系列"`
}
type SaveSeriesReq struct {
	g.Meta       `path:"/api/v1/resource-series" method:"post" tags:"平台管理" summary:"新增或修改编号系列"`
	Prefix       string `json:"prefix"`
	Name         string `json:"name"`
	OriginalName string `json:"originalName"`
}

func (c *ConfigController) ResourceSeries(ctx context.Context, _ *ResourceSeriesReq) (*SeriesList, error) {
	if !HasPermission(CurrentUser(ctx), "*") {
		return nil, Error(403, "forbidden", "仅管理员可管理资源编号")
	}
	return c.seriesList(ctx, false)
}

func (c *ConfigController) ReportSeries(ctx context.Context, _ *ReportSeriesReq) (*SeriesList, error) {
	if _, err := Require(ctx, "config.write"); err != nil {
		return nil, err
	}
	if err := requireConfigPage(ctx, "report"); err != nil {
		return nil, err
	}
	return c.seriesList(ctx, true)
}

func (c *ConfigController) seriesList(ctx context.Context, reportsOnly bool) (*SeriesList, error) {
	rows, err := c.App.DB.QueryContext(ctx, `SELECT prefix,name,kind,assigned FROM resource_series WHERE NOT ? OR (kind='report' AND name<>'') ORDER BY prefix`, reportsOnly)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := &SeriesList{Items: []ResourceSeries{}}
	for rows.Next() {
		var s ResourceSeries
		if err = rows.Scan(&s.Prefix, &s.Name, &s.Kind, &s.Assigned); err != nil {
			return nil, err
		}
		s.Next = fmt.Sprintf("%s%02d", s.Prefix, s.Assigned+1)
		result.Items = append(result.Items, s)
	}
	return result, rows.Err()
}

func (c *ConfigController) SaveSeries(ctx context.Context, r *SaveSeriesReq) (*Empty, error) {
	if !HasPermission(CurrentUser(ctx), "*") {
		return nil, Error(403, "forbidden", "仅管理员可管理资源编号")
	}
	prefix := strings.ToUpper(strings.TrimSpace(r.Prefix))
	name := strings.TrimSpace(r.Name)
	if len(prefix) != 1 || prefix[0] < 'A' || prefix[0] > 'Z' || name == "" || len([]rune(name)) > 40 {
		return nil, Error(400, "invalid_series", "请输入一位英文字母和 1 至 40 字的分类名称")
	}
	c.App.authMu.Lock()
	defer c.App.authMu.Unlock()
	if strings.Contains("RTKD", prefix) {
		return nil, Error(409, "series_fixed", "固定编号不可修改")
	}
	result, err := c.App.DB.ExecContext(ctx, "UPDATE resource_series SET name=? WHERE prefix=? AND name=? AND kind='report'", name, prefix, r.OriginalName)
	if err != nil {
		return nil, err
	}
	if n, err := result.RowsAffected(); err != nil {
		return nil, err
	} else if n != 1 {
		return nil, Error(409, "series_changed", "分类名称已更改，请刷新后重试")
	}
	return &Empty{}, nil
}

// The caller holds authMu and commits the counter, binding and save receipt together.
func saveResourceNumber(ctx context.Context, tx *sql.Tx, r *ConfigSaveReq) (string, error) {
	if r.Version > 0 {
		var code string
		err := tx.QueryRowContext(ctx, "SELECT code FROM resource_numbers WHERE resource_id=?", r.ID).Scan(&code)
		if errors.Is(err, sql.ErrNoRows) {
			return "", nil
		}
		if err != nil {
			return "", err
		}
		if r.SeriesPrefix != "" && !strings.EqualFold(r.SeriesPrefix, code[:1]) {
			return "", Error(409, "number_locked", "已分配的资源编号不能修改")
		}
		return code, nil
	}
	prefix := strings.ToUpper(strings.TrimSpace(r.SeriesPrefix))
	if prefix == "" {
		prefix = map[string]string{"report": "R", "dashboard": "K", "h5": "T", "screen": "D"}[r.Kind]
	}
	var number int64
	err := tx.QueryRowContext(ctx, "UPDATE resource_series SET assigned=assigned+1 WHERE prefix=? AND kind=? AND name<>'' RETURNING assigned", prefix, r.Kind).Scan(&number)
	if errors.Is(err, sql.ErrNoRows) {
		return "", Error(400, "invalid_series", "编号系列不存在或与资源类型不匹配")
	}
	if err != nil {
		return "", err
	}
	code := fmt.Sprintf("%s%02d", prefix, number)
	_, err = tx.ExecContext(ctx, "INSERT INTO resource_numbers(resource_id,code) VALUES (?,?)", r.ID, code)
	return code, err
}
