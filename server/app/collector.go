package app

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gogf/gf/v2/frame/g"
	"github.com/gogf/gf/v2/net/ghttp"
)

type CollectorController struct {
	App         *App
	uploadLocks [64]sync.Mutex
}

func (c *CollectorController) lockUpload(id string) func() {
	lock := &c.uploadLocks[sha256.Sum256([]byte(id))[0]%64]
	lock.Lock()
	return lock.Unlock
}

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
	return RequirePage(ctx, "data.write", "collector")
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
	PeriodField    string `json:"periodField"`
	Period         string `json:"period"`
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
	Offset *int             `json:"offset,omitempty"`
}
type CollectorCommitReq struct {
	g.Meta       `path:"/api/v1/collections/uploads/{id}/commit" method:"post" tags:"数据采集" summary:"提交采集导入"`
	ID           string `json:"id" in:"path"`
	ExpectedRows *int   `json:"expectedRows,omitempty"`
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
	return RequirePage(ctx, "data.write", "development", "collector")
}
func collectorState(ctx context.Context, a *App, id string) (*CollectorUpload, string, error) {
	u, err := collectorPermission(ctx)
	if err != nil {
		return nil, "", err
	}
	var out CollectorUpload
	var rowsJSON string
	err = a.DB.QueryRowContext(ctx, `SELECT id,state,dataset_id,table_name,mode,row_count,rows_json FROM collection_uploads WHERE id=? AND actor_id=?`, id, u.ID).Scan(&out.ID, &out.State, &out.DatasetID, &out.Table, &out.Mode, &out.RowCount, &rowsJSON)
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
	if req.Mode != "append" && req.Mode != "replace" && req.Mode != "upsert" && req.Mode != "partition" {
		return nil, Error(400, "invalid_write_mode", "不支持该采集写入模式")
	}
	if req.DatasetID == "" || req.Table == "" || len(req.Schema) > 1000 {
		return nil, Error(400, "invalid_collection_target", "采集目标或字段无效")
	}
	if err = validatePublicIdentifier(req.Table, "表名"); err != nil {
		return nil, err
	}
	if req.Mode == "partition" {
		if _, err = RequirePage(ctx, "data.write", "development"); err != nil {
			return nil, err
		}
		if err = validatePublicIdentifier(req.PeriodField, "账期字段"); err != nil {
			return nil, err
		}
		if !validCollectionPeriod(req.Period) {
			return nil, Error(400, "invalid_period", "请选择有效的业务日期")
		}
	}
	defer c.lockUpload(u.ID + ":" + req.IdempotencyKey)()
	tables, err := c.App.ListTables(ctx, req.DatasetID)
	if err != nil {
		return nil, err
	}
	var existing CollectorUpload
	var savedSchema string
	err = c.App.DB.QueryRowContext(ctx, `SELECT id,state,dataset_id,table_name,mode,row_count,schema_json FROM collection_uploads WHERE actor_id=? AND idempotency_key=?`, u.ID, req.IdempotencyKey).Scan(&existing.ID, &existing.State, &existing.DatasetID, &existing.Table, &existing.Mode, &existing.RowCount, &savedSchema)
	if err == nil {
		if existing.DatasetID != req.DatasetID || existing.Table != req.Table || existing.Mode != req.Mode {
			return nil, Error(409, "idempotency_conflict", "该批次已用于不同目标或写入模式")
		}
		if req.Mode == "partition" {
			var prev collectionPeriod
			if json.Unmarshal([]byte(savedSchema), &prev) != nil || prev != (collectionPeriod{req.PeriodField, req.Period}) {
				return nil, Error(409, "idempotency_conflict", "该批次已用于不同账期")
			}
		}
		return &existing, nil
	}
	if err != sql.ErrNoRows {
		return nil, err
	}
	found := false
	for _, table := range tables {
		if strings.EqualFold(table, req.Table) {
			found = true
			break
		}
	}
	if !found {
		return nil, Error(404, "collection_target_missing", "目标表不存在："+req.Table)
	}
	id := NewID()
	now := time.Now().UTC()
	schema, _ := json.Marshal(req.Schema)
	if req.Mode == "partition" {
		schema, _ = json.Marshal(collectionPeriod{req.PeriodField, req.Period})
	}
	_, err = c.App.DB.ExecContext(ctx, `INSERT INTO collection_uploads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, u.ID, req.DatasetID, req.Table, req.Mode, "open", string(schema), "[]", 0, 0, req.IdempotencyKey, now, now)
	if err != nil {
		return nil, err
	}
	c.App.Audit(ctx, u.ID, "collector", "start_upload", id, "success", 0)
	return &CollectorUpload{ID: id, State: "open", DatasetID: req.DatasetID, Table: req.Table, Mode: req.Mode}, nil
}
func (c *CollectorController) Chunks(ctx context.Context, req *CollectorUploadReq) (*CollectorUpload, error) {
	defer c.lockUpload(req.ID)()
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
	for _, row := range req.Rows {
		if len(row) == 0 {
			return nil, Error(400, "invalid_rows", "采集数据行至少需要一个字段")
		}
	}
	if req.Offset != nil {
		offset := *req.Offset
		if offset < 0 || offset > out.RowCount {
			return nil, Error(409, "collection_offset_conflict", "采集批次行偏移与当前进度不符")
		}
		if offset < out.RowCount {
			var rows []map[string]any
			if json.Unmarshal([]byte(raw), &rows) != nil || len(rows) != out.RowCount {
				return nil, Error(500, "invalid_collection_state", "采集批次损坏")
			}
			if len(req.Rows) <= len(rows)-offset {
				stored, _ := json.Marshal(rows[offset : offset+len(req.Rows)])
				incoming, marshalErr := json.Marshal(req.Rows)
				if marshalErr == nil && string(stored) == string(incoming) {
					return out, nil
				}
			}
			return nil, Error(409, "collection_chunk_conflict", "重传的采集分块与已接收数据不一致")
		}
	}
	count := out.RowCount + len(req.Rows)
	if count > 100000 {
		return nil, Error(413, "collection_rows_limit", "采集行数超限")
	}
	// Previous chunks are already JSON arrays. Keep their exact bytes, and
	// decode the complete batch once at commit or for a replay comparison.
	raw = strings.TrimSpace(raw)
	if len(raw) < 2 || raw[0] != '[' || raw[len(raw)-1] != ']' || !json.Valid([]byte(raw)) {
		return nil, Error(500, "invalid_collection_state", "采集批次损坏")
	}
	chunk, err := json.Marshal(req.Rows)
	if err != nil {
		return nil, Error(400, "invalid_rows", "上传数据无法编码")
	}
	encoded := string(chunk)
	if out.RowCount != 0 {
		encoded = raw[:len(raw)-1] + "," + string(chunk[1:])
	} else if strings.TrimSpace(raw[1:len(raw)-1]) != "" {
		return nil, Error(500, "invalid_collection_state", "采集批次损坏")
	}
	_, err = c.App.DB.ExecContext(ctx, `UPDATE collection_uploads SET rows_json=?,row_count=?,bytes=?,updated_at=? WHERE id=? AND state='open'`, encoded, count, len(encoded), time.Now().UTC(), req.ID)
	if err != nil {
		return nil, err
	}
	out.RowCount = count
	return out, nil
}

type collectionWriteError struct {
	keys  []string
	cause error
}

func (e *collectionWriteError) Error() string { return "采集写入失败" }

// Read catalog metadata only after the failed transaction has rolled back.
// DuckDB errors may include actual cell values, so never return them directly.
func (e *collectionWriteError) explain(ctx context.Context, a *App, out *CollectorUpload) error {
	reason := "请核对字段类型及约束"
	if fields, err := a.SchemaForOperation(ctx, out.DatasetID, out.Table, "write"); err == nil {
		byName := fieldMap(fields)
		var missing []string
		for _, key := range e.keys {
			if _, ok := byName[strings.ToLower(key)]; !ok {
				missing = append(missing, key)
			}
		}
		msg := strings.ToLower(e.cause.Error())
		switch {
		case len(missing) > 0:
			reason = "目标表没有字段「" + strings.Join(missing[:min(8, len(missing))], "、") + "」，请检查字段映射"
		case strings.Contains(msg, "duplicate key"), strings.Contains(msg, "unique constraint"):
			reason = "主键或唯一字段重复"
		case strings.Contains(msg, "not null"):
			reason = "必填字段为空"
		case strings.Contains(msg, "conversion"), strings.Contains(msg, "could not convert"):
			reason = "数据类型转换失败，请检查对应列的类型和格式"
		}
	}
	return Error(400, "collection_schema_mismatch", "写入「"+out.Table+"」失败，"+reason)
}

// insertCollection keeps upload order and transaction boundaries. Only adjacent
// rows with the same fields share a statement. Upserts stay sequential so the
// last occurrence of a repeated key still wins.
func insertCollection(ctx context.Context, tx *sql.Tx, table, mode string, rows []map[string]any) error {
	verb := "INSERT"
	if mode == "upsert" {
		verb = "INSERT OR REPLACE"
	}
	for len(rows) != 0 {
		if len(rows[0]) == 0 {
			return Error(400, "invalid_rows", "采集数据行至少需要一个字段")
		}
		keys := make([]string, 0, len(rows[0]))
		for key := range rows[0] {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		cols := make([]string, len(keys))
		for i, key := range keys {
			cols[i] = quoteIdentifier(key)
		}
		prefix := verb + " INTO " + qualifiedTable(table) + " (" + strings.Join(cols, ",") + ") VALUES "
		marks := "(" + strings.Repeat("?,", len(keys)-1) + "?)"
		limit := min(500, max(1, 4096/len(keys)))
		if mode == "upsert" {
			limit = 1
		}
		size := 0
		for size < min(limit, len(rows)) && sameCollectionFields(rows[size], keys) {
			size++
		}
		args := make([]any, 0, len(keys)*size)
		for _, row := range rows[:size] {
			for _, key := range keys {
				args = append(args, row[key])
			}
		}
		query := prefix + marks + strings.Repeat(","+marks, size-1)
		if _, err := tx.ExecContext(ctx, query, args...); err != nil {
			return &collectionWriteError{keys: keys, cause: err}
		}
		rows = rows[size:]
	}
	return nil
}

func sameCollectionFields(row map[string]any, keys []string) bool {
	if len(row) != len(keys) {
		return false
	}
	for _, key := range keys {
		if _, ok := row[key]; !ok {
			return false
		}
	}
	return true
}

func (c *CollectorController) Commit(ctx context.Context, req *CollectorCommitReq) (*CollectorUpload, error) {
	defer c.lockUpload(req.ID)()
	out, raw, err := collectorState(ctx, c.App, req.ID)
	if err != nil {
		return nil, err
	}
	if req.ExpectedRows != nil && *req.ExpectedRows != out.RowCount {
		return nil, Error(409, "collection_incomplete", "已接收行数与待提交总行数不一致")
	}
	if out.State == "committed" {
		return out, nil
	}
	if out.State != "open" {
		return nil, Error(409, "collection_not_open", "采集批次不可提交")
	}
	var rows []map[string]any
	if json.Unmarshal([]byte(raw), &rows) != nil || len(rows) != out.RowCount {
		return nil, Error(500, "invalid_collection_state", "采集批次损坏")
	}
	if len(rows) == 0 {
		return nil, Error(400, "collection_empty", "没有可导入数据")
	}
	db, err := c.App.DatasetDB(ctx, out.DatasetID)
	if err != nil {
		return nil, err
	}
	var period collectionPeriod
	if out.Mode == "partition" {
		if _, err = RequirePage(ctx, "data.write", "development"); err != nil {
			return nil, err
		}
		var spec string
		if err = c.App.DB.QueryRowContext(ctx, "SELECT schema_json FROM collection_uploads WHERE id=?", req.ID).Scan(&spec); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(spec), &period); err != nil {
			return nil, err
		}
		if err = period.validate(rows); err != nil {
			return nil, err
		}
	}
	fingerprint, err := requestFingerprint([]any{out.DatasetID, out.Table, out.Mode, raw})
	if err != nil {
		return nil, err
	}
	_, err = runIdempotent(ctx, db, CurrentUser(ctx).ID, "collection:"+req.ID, fingerprint, func(tx *sql.Tx) (int, error) {
		if out.Mode == "partition" {
			if _, err := tx.ExecContext(ctx, "DELETE FROM "+qualifiedTable(out.Table)+" WHERE "+quoteIdentifier(period.Field)+"=?", period.Value); err != nil {
				return 0, Error(400, "invalid_period", "请核对目标账期字段及格式")
			}
		} else if out.Mode == "replace" {
			if _, err = tx.ExecContext(ctx, "DELETE FROM "+qualifiedTable(out.Table)); err != nil {
				return 0, Error(400, "collection_target_invalid", "采集目标不可写")
			}
		}
		if err := insertCollection(ctx, tx, out.Table, out.Mode, rows); err != nil {
			return 0, err
		}
		return len(rows), nil
	})
	if failure, ok := err.(*collectionWriteError); ok {
		return nil, failure.explain(ctx, c.App, out)
	}
	if err != nil {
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
	defer c.lockUpload(req.ID)()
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
	if req.State == "waiting" {
		outcome = "waiting"
	} else if req.State != "succeeded" {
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
