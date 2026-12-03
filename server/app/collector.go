package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/gogf/gf/v2/frame/g"
	"github.com/gogf/gf/v2/net/ghttp"
)

type CollectorController struct{ App *App }

type CollectorJob struct {
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Source    string          `json:"source"`
	Table     string          `json:"table"`
	Enabled   bool            `json:"enabled"`
	Status    string          `json:"status"`
	Flow      json.RawMessage `json:"flow"`
	CreatedAt time.Time       `json:"createdAt"`
	UpdatedAt time.Time       `json:"updatedAt"`
}
type CollectorJobListReq struct {
	g.Meta `path:"/api/v1/collector/jobs" method:"get" tags:"数据采集" summary:"读取采集任务"`
}
type CollectorJobListRes struct {
	Items []CollectorJob `json:"items"`
}
type CollectorJobSaveReq struct {
	g.Meta  `path:"/api/v1/collector/jobs/{id}" method:"put" tags:"数据采集" summary:"保存采集任务"`
	ID      string          `json:"id" in:"path"`
	Name    string          `json:"name"`
	Source  string          `json:"source"`
	Table   string          `json:"table"`
	Enabled bool            `json:"enabled"`
	Flow    json.RawMessage `json:"flow"`
}
type CollectorJobDeleteReq struct {
	g.Meta `path:"/api/v1/collector/jobs/{id}" method:"delete" tags:"数据采集"`
	ID     string `json:"id" in:"path"`
}

func collectorWriteUser(ctx context.Context) (*User, error) {
	u := CurrentUser(ctx)
	if u == nil {
		return nil, Error(401, "unauthenticated", "请先登录")
	}
	if !HasPermission(u, "data.write") && !HasPermission(u, "data.import") && !HasPermission(u, "*") {
		return nil, Error(403, "forbidden", "没有数据采集权限")
	}
	return u, nil
}

func (c *CollectorController) ListJobs(ctx context.Context, _ *CollectorJobListReq) (*CollectorJobListRes, error) {
	u, err := collectorWriteUser(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := c.App.DB.QueryContext(ctx, `SELECT id,name,source,table_name,enabled,status,flow_json,created_at,updated_at FROM collector_jobs WHERE actor_id=? ORDER BY updated_at DESC`, u.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := &CollectorJobListRes{Items: []CollectorJob{}}
	for rows.Next() {
		var j CollectorJob
		var flow string
		if err = rows.Scan(&j.ID, &j.Name, &j.Source, &j.Table, &j.Enabled, &j.Status, &flow, &j.CreatedAt, &j.UpdatedAt); err != nil {
			return nil, err
		}
		j.Flow = json.RawMessage(flow)
		out.Items = append(out.Items, j)
	}
	return out, rows.Err()
}

func (c *CollectorController) SaveJob(ctx context.Context, r *CollectorJobSaveReq) (*CollectorJob, error) {
	u, err := collectorWriteUser(ctx)
	if err != nil {
		return nil, err
	}
	if request := ghttp.RequestFromCtx(ctx); request != nil {
		var body struct {
			Name    string          `json:"name"`
			Source  string          `json:"source"`
			Table   string          `json:"table"`
			Enabled bool            `json:"enabled"`
			Flow    json.RawMessage `json:"flow"`
		}
		if err = json.Unmarshal(request.GetBody(), &body); err != nil {
			return nil, Error(400, "invalid_collector_job", "任务请求必须是有效 JSON")
		}
		r.Name, r.Source, r.Table, r.Enabled, r.Flow = body.Name, body.Source, body.Table, body.Enabled, body.Flow
	}
	if strings.TrimSpace(r.Name) == "" || len(r.Name) > 200 || len(r.Source) > 1000 || len(r.Table) > 200 || !json.Valid(r.Flow) || len(r.Flow) > 1<<20 {
		return nil, Error(400, "invalid_collector_job", "采集任务字段无效")
	}
	if r.ID == "" {
		r.ID = NewID()
	}
	now := time.Now().UTC()
	var existing CollectorJob
	var flow string
	err = c.App.DB.QueryRowContext(ctx, `SELECT id,name,source,table_name,enabled,status,flow_json,created_at,updated_at FROM collector_jobs WHERE id=? AND actor_id=?`, r.ID, u.ID).Scan(&existing.ID, &existing.Name, &existing.Source, &existing.Table, &existing.Enabled, &existing.Status, &flow, &existing.CreatedAt, &existing.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		existing = CollectorJob{ID: r.ID, Status: "idle", CreatedAt: now}
		_, err = c.App.DB.ExecContext(ctx, `INSERT INTO collector_jobs(id,actor_id,name,source,table_name,enabled,status,flow_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`, r.ID, u.ID, r.Name, r.Source, r.Table, r.Enabled, existing.Status, string(r.Flow), now, now)
	} else if err == nil {
		_, err = c.App.DB.ExecContext(ctx, `UPDATE collector_jobs SET name=?,source=?,table_name=?,enabled=?,flow_json=?,updated_at=? WHERE id=? AND actor_id=?`, r.Name, r.Source, r.Table, r.Enabled, string(r.Flow), now, r.ID, u.ID)
		existing.UpdatedAt = now
	} else {
		return nil, err
	}
	if err != nil {
		return nil, err
	}
	c.App.Audit(ctx, u.ID, "collector", "save_job", r.ID, "success", 0)
	existing.Name, existing.Source, existing.Table, existing.Enabled, existing.Flow = r.Name, r.Source, r.Table, r.Enabled, r.Flow
	return &existing, nil
}

func (c *CollectorController) DeleteJob(ctx context.Context, r *CollectorJobDeleteReq) (*Empty, error) {
	u, err := collectorWriteUser(ctx)
	if err != nil {
		return nil, err
	}
	res, err := c.App.DB.ExecContext(ctx, `DELETE FROM collector_jobs WHERE id=? AND actor_id=?`, r.ID, u.ID)
	if err != nil {
		return nil, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return nil, Error(404, "collector_job_not_found", "采集任务不存在")
	}
	c.App.Audit(ctx, u.ID, "collector", "delete_job", r.ID, "success", 0)
	return &Empty{}, nil
}

type CollectorStartReq struct {
	g.Meta         `path:"/api/v1/collections/uploads" method:"post" tags:"数据采集" summary:"创建采集上传批次"`
	IdempotencyKey string  `p:"Idempotency-Key" in:"header" json:"-"`
	DatasetID      string  `json:"datasetId"`
	Table          string  `json:"table"`
	Mode           string  `json:"mode"`
	Schema         []Field `json:"schema"`
	TaskID         string  `json:"taskId"`
	RunID          string  `json:"runId"`
}
type CollectorUploadReq struct {
	g.Meta `path:"/api/v1/collections/uploads/{id}/chunks" method:"post" tags:"数据采集" summary:"提交采集行批次"`
	ID     string           `json:"id" in:"path"`
	Rows   []map[string]any `json:"rows"`
}
type CollectorCommitReq struct {
	g.Meta `path:"/api/v1/collections/uploads/{id}/commit" method:"post" tags:"数据采集" summary:"提交采集导入"`
	ID     string `json:"id" in:"path"`
}
type CollectorStatusReq struct {
	g.Meta `path:"/api/v1/collections/uploads/{id}" method:"get" tags:"数据采集" summary:"读取采集上传状态"`
	ID     string `json:"id" in:"path"`
}
type CollectorCancelReq struct {
	g.Meta `path:"/api/v1/collections/uploads/{id}/cancel" method:"post" tags:"数据采集" summary:"取消采集上传"`
	ID     string `json:"id" in:"path"`
}
type CollectorRunLogReq struct {
	g.Meta   `path:"/api/v1/collector/runs/log" method:"post" tags:"数据采集" summary:"记录采集运行日志"`
	JobID    string `json:"jobId"`
	RunID    string `json:"runId"`
	State    string `json:"state"`
	RowCount int    `json:"rowCount"`
	Error    string `json:"error"`
}
type CollectorUpload struct {
	ID        string `json:"id"`
	State     string `json:"state"`
	DatasetID string `json:"datasetId"`
	Table     string `json:"table"`
	Mode      string `json:"mode"`
	RowCount  int    `json:"rowCount"`
	TaskID    string `json:"taskId,omitempty"`
	RunID     string `json:"runId,omitempty"`
}

func collectorPermission(ctx context.Context) (*User, error) {
	u := CurrentUser(ctx)
	if u == nil {
		return nil, Error(401, "unauthenticated", "请先登录")
	}
	if !HasPermission(u, "data.write") && !HasPermission(u, "data.import") && !HasPermission(u, "*") {
		return nil, Error(403, "forbidden", "没有数据采集导入权限")
	}
	return u, nil
}
func collectorState(ctx context.Context, a *App, id string) (*CollectorUpload, string, error) {
	if _, err := collectorPermission(ctx); err != nil {
		return nil, "", err
	}
	var out CollectorUpload
	var rowsJSON string
	err := a.DB.QueryRowContext(ctx, `SELECT id,state,dataset_id,table_name,mode,row_count,rows_json FROM collection_uploads WHERE id=?`, id).Scan(&out.ID, &out.State, &out.DatasetID, &out.Table, &out.Mode, &out.RowCount, &rowsJSON)
	if err == sql.ErrNoRows {
		return nil, "", Error(404, "collection_not_found", "采集批次不存在")
	}
	if err != nil {
		return nil, "", err
	}
	return &out, rowsJSON, nil
}
func (c *CollectorController) Start(ctx context.Context, req *CollectorStartReq) (*CollectorUpload, error) {
	u, err := collectorPermission(ctx)
	if err != nil {
		return nil, err
	}
	if req.IdempotencyKey == "" || len(req.IdempotencyKey) > 200 {
		return nil, Error(400, "idempotency_required", "需要有效的 Idempotency-Key")
	}
	if req.Mode != "append" && req.Mode != "replace" && req.Mode != "upsert" {
		return nil, Error(400, "invalid_write_mode", "写入模式必须为 append、replace 或 upsert")
	}
	if req.DatasetID == "" || req.Table == "" || len(req.Schema) > 1000 {
		return nil, Error(400, "invalid_collection_target", "采集目标或字段无效")
	}
	if _, err = c.App.ListTables(ctx, req.DatasetID); err != nil {
		return nil, err
	}
	var existing CollectorUpload
	var ignored string
	err = c.App.DB.QueryRowContext(ctx, `SELECT id,state,dataset_id,table_name,mode,row_count,rows_json FROM collection_uploads WHERE actor_id=? AND idempotency_key=?`, u.ID, req.IdempotencyKey).Scan(&existing.ID, &existing.State, &existing.DatasetID, &existing.Table, &existing.Mode, &existing.RowCount, &ignored)
	if err == nil {
		return &existing, nil
	}
	if err != sql.ErrNoRows {
		return nil, err
	}
	id := NewID()
	now := time.Now().UTC()
	schema, _ := json.Marshal(req.Schema)
	var instanceID string
	_ = c.App.DB.QueryRowContext(ctx, `SELECT value FROM metadata WHERE key='instance_id'`).Scan(&instanceID)
	_, err = c.App.DB.ExecContext(ctx, `INSERT INTO collection_uploads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, u.ID, instanceID, req.DatasetID, req.Table, req.Mode, "open", string(schema), "[]", 0, 0, req.IdempotencyKey, now, now)
	if err != nil {
		return nil, err
	}
	c.App.Audit(ctx, u.ID, "collector", "start_upload", id, "success", 0)
	return &CollectorUpload{ID: id, State: "open", DatasetID: req.DatasetID, Table: req.Table, Mode: req.Mode}, nil
}
func (c *CollectorController) Chunks(ctx context.Context, req *CollectorUploadReq) (*CollectorUpload, error) {
	out, raw, err := collectorState(ctx, c.App, req.ID)
	if err != nil {
		return nil, err
	}
	if out.State != "open" {
		return out, nil
	}
	if len(req.Rows) == 0 || len(req.Rows) > 10000 {
		return nil, Error(400, "invalid_rows", "行批次为空或超限")
	}
	var rows []map[string]any
	if json.Unmarshal([]byte(raw), &rows) != nil {
		return nil, Error(500, "invalid_collection_state", "采集批次损坏")
	}
	rows = append(rows, req.Rows...)
	if len(rows) > 100000 {
		return nil, Error(413, "collection_rows_limit", "采集行数超限")
	}
	enc, _ := json.Marshal(rows)
	_, err = c.App.DB.ExecContext(ctx, `UPDATE collection_uploads SET rows_json=?,row_count=?,bytes=?,updated_at=? WHERE id=? AND state='open'`, string(enc), len(rows), len(enc), time.Now().UTC(), req.ID)
	if err != nil {
		return nil, err
	}
	out.RowCount = len(rows)
	return out, nil
}
func (c *CollectorController) Commit(ctx context.Context, req *CollectorCommitReq) (*CollectorUpload, error) {
	out, raw, err := collectorState(ctx, c.App, req.ID)
	if err != nil {
		return nil, err
	}
	if out.State == "committed" {
		return out, nil
	}
	if out.State != "open" {
		return nil, Error(409, "collection_not_open", "采集批次不可提交")
	}
	if _, err = c.App.DatasetDB(ctx, out.DatasetID); err != nil {
		return nil, err
	}
	var rows []map[string]any
	if json.Unmarshal([]byte(raw), &rows) != nil {
		return nil, Error(500, "invalid_collection_state", "采集批次损坏")
	}
	if len(rows) == 0 {
		return nil, Error(400, "collection_empty", "没有可导入数据")
	}
	db, err := c.App.DatasetDB(ctx, out.DatasetID)
	if err != nil {
		return nil, err
	}
	tx, err := db.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if out.Mode == "replace" {
		if _, err = tx.ExecContext(ctx, "DELETE FROM "+qualifiedTable(out.Table)); err != nil {
			return nil, Error(400, "collection_target_invalid", "采集目标不可写")
		}
	}
	verb := "INSERT"
	if out.Mode == "upsert" {
		verb = "INSERT OR REPLACE"
	}
	for _, row := range rows {
		cols := make([]string, 0, len(row))
		marks := make([]string, 0, len(row))
		args := make([]any, 0, len(row))
		for col, val := range row {
			cols = append(cols, quoteIdentifier(col))
			marks = append(marks, "?")
			args = append(args, val)
		}
		if len(cols) == 0 {
			continue
		}
		if _, err = tx.ExecContext(ctx, verb+" INTO "+qualifiedTable(out.Table)+" ("+strings.Join(cols, ",")+") VALUES ("+strings.Join(marks, ",")+")", args...); err != nil {
			return nil, Error(400, "collection_schema_mismatch", "采集字段或类型与目标表不匹配")
		}
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	_, err = c.App.DB.ExecContext(ctx, `UPDATE collection_uploads SET state='committed',updated_at=? WHERE id=? AND state='open'`, time.Now().UTC(), req.ID)
	if err != nil {
		return nil, err
	}
	out.State = "committed"
	if user := CurrentUser(ctx); user != nil {
		c.App.Audit(ctx, user.ID, "collector", "commit_upload", req.ID, "success", 0)
	}
	return out, nil
}
func (c *CollectorController) Status(ctx context.Context, req *CollectorStatusReq) (*CollectorUpload, error) {
	out, _, err := collectorState(ctx, c.App, req.ID)
	return out, err
}
func (c *CollectorController) Cancel(ctx context.Context, req *CollectorCancelReq) (*CollectorUpload, error) {
	out, _, err := collectorState(ctx, c.App, req.ID)
	if err != nil {
		return nil, err
	}
	if out.State == "committed" {
		return nil, Error(409, "collection_completed", "采集批次已提交")
	}
	_, err = c.App.DB.ExecContext(ctx, `UPDATE collection_uploads SET state='canceled',updated_at=? WHERE id=?`, time.Now().UTC(), req.ID)
	if err != nil {
		return nil, err
	}
	out.State = "canceled"
	return out, nil
}

func (c *CollectorController) LogRun(ctx context.Context, req *CollectorRunLogReq) (*Empty, error) {
	u, err := collectorPermission(ctx)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.JobID) == "" || strings.TrimSpace(req.RunID) == "" || len(req.State) > 32 || len(req.Error) > 2000 {
		return nil, Error(400, "invalid_collector_run_log", "采集运行日志字段无效")
	}
	outcome := "success"
	if req.State != "succeeded" {
		outcome = "failed"
	}
	target := req.JobID + ":" + req.RunID
	if strings.TrimSpace(req.Error) != "" {
		target += " error=" + strings.ReplaceAll(strings.TrimSpace(req.Error), "\n", " ")
		if len(target) > 2000 {
			target = target[:2000]
		}
	}
	c.App.Audit(ctx, u.ID, "collector", "run_"+req.State, target, outcome, 0)
	return &Empty{}, nil
}
