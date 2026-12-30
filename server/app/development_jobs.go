package app

import (
	"context"
	"encoding/json"
	"github.com/gogf/gf/v2/frame/g"
	"strings"
)

// Cloud copies store definitions only. Scheduling and execution stay on the client.
type DevelopmentJobsReq struct {
	g.Meta `path:"/api/v1/development/jobs" method:"get" tags:"数据开发"`
}
type DevelopmentJobsRes struct {
	Items []json.RawMessage `json:"items"`
}
type DevelopmentUploadReq struct {
	g.Meta     `path:"/api/v1/development/jobs" method:"post" tags:"数据开发"`
	Definition string `json:"definition"`
}
type DevelopmentDeleteReq struct {
	g.Meta `path:"/api/v1/development/jobs/{id}" method:"delete" tags:"数据开发"`
	ID     string `json:"id" in:"path" v:"required"`
}

func (c *CollectorController) DevelopmentJobs(ctx context.Context, _ *DevelopmentJobsReq) (*DevelopmentJobsRes, error) {
	u, e := RequirePage(ctx, "data.read", "development")
	if e != nil {
		return nil, e
	}
	rows, e := c.App.DB.QueryContext(ctx, "SELECT definition FROM development_jobs WHERE owner_id=? ORDER BY updated_at DESC,id", u.ID)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := &DevelopmentJobsRes{Items: []json.RawMessage{}}
	for rows.Next() {
		var raw string
		if e = rows.Scan(&raw); e != nil {
			return nil, e
		}
		out.Items = append(out.Items, json.RawMessage(raw))
	}
	return out, rows.Err()
}
func (c *CollectorController) UploadDevelopment(ctx context.Context, r *DevelopmentUploadReq) (*Empty, error) {
	u, e := RequirePage(ctx, "data.write", "development")
	if e != nil {
		return nil, e
	}
	var job struct {
		ID, Name, SQL, Table, DatasetID string
		Sources                         []struct{ Type, Language, Script string }
		Schedule                        *struct{ Enabled bool }
	}
	if len(r.Definition) > 2<<20 || json.Unmarshal([]byte(r.Definition), &job) != nil || job.ID == "" || len(job.ID) > 100 || strings.TrimSpace(job.Name) == "" || job.Schedule == nil || job.Sources == nil || job.Table == "" || job.DatasetID == "" {
		return nil, Error(400, "invalid_job", "任务定义不完整")
	}
	for _, src := range job.Sources {
		if src.Type == "script" {
			if (src.Language != "javascript" && src.Language != "python") || strings.TrimSpace(src.Script) == "" || len(src.Script) > 512*1024 {
				return nil, Error(400, "invalid_job", "采集脚本配置无效")
			}
			continue
		}
		if src.Type != "file" && src.Type != "dacp" && src.Type != "sql" {
			return nil, Error(400, "invalid_job", "任务来源无效")
		}
	}
	_, e = c.App.DB.ExecContext(ctx, "INSERT INTO development_jobs VALUES(?,?,?,now()) ON CONFLICT(owner_id,id) DO UPDATE SET definition=excluded.definition,updated_at=excluded.updated_at", u.ID, job.ID, r.Definition)
	return &Empty{}, e
}
func (c *CollectorController) DeleteDevelopment(ctx context.Context, r *DevelopmentDeleteReq) (*Empty, error) {
	u, e := RequirePage(ctx, "data.write", "development")
	if e != nil {
		return nil, e
	}
	_, e = c.App.DB.ExecContext(ctx, "DELETE FROM development_jobs WHERE owner_id=? AND id=?", u.ID, r.ID)
	return &Empty{}, e
}
