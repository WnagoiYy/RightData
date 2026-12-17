package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/gogf/gf/v2/frame/g"
	"github.com/gogf/gf/v2/net/ghttp"
)

type ConfigController struct{ App *App }
type SharedConfig struct {
	ResourceCode string          `json:"resourceCode,omitempty"`
	ID           string          `json:"id"`
	Kind         string          `json:"kind"`
	Name         string          `json:"name"`
	Body         json.RawMessage `json:"body"`
	OwnerID      string          `json:"ownerId"`
	OwnerName    string          `json:"ownerName,omitempty"`
	Version      int64           `json:"version"`
	UpdatedAt    time.Time       `json:"updatedAt"`
}
type ConfigListReq struct {
	g.Meta `path:"/api/v1/configs" method:"get" tags:"共享配置" summary:"共享配置列表"`
	Kind   string `json:"kind" in:"query"`
	Name   string `json:"name" in:"query" dc:"精确匹配配置名称"`
}
type ConfigListRes struct {
	Items []SharedConfig `json:"items"`
}

func (c *ConfigController) List(ctx context.Context, r *ConfigListReq) (*ConfigListRes, error) {
	u := CurrentUser(ctx)
	if !HasPermission(u, "config.read") && !HasPermission(u, "users.manage") {
		return nil, Error(403, "forbidden", "没有配置查看权限")
	}
	rows, err := c.App.DB.QueryContext(ctx, "SELECT c.id,c.kind,c.name,c.body,c.owner_id,c.version,c.updated_at,COALESCE(NULLIF(u.nickname,''),u.username,''),COALESCE(n.code,'') FROM configs c LEFT JOIN resource_numbers n ON n.resource_id=c.id LEFT JOIN users u ON u.id=c.owner_id WHERE (?='' OR kind=?) AND (?='' OR c.name=?) AND ((kind='role' AND ?) OR (kind<>'role' AND ? AND (? OR kind='query'))) ORDER BY c.updated_at DESC LIMIT 1000", r.Kind, r.Kind, r.Name, r.Name, HasPermission(u, "users.manage"), HasPermission(u, "config.read"), HasPermission(u, "config.write"))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	res := &ConfigListRes{Items: []SharedConfig{}}
	for rows.Next() {
		var cfg SharedConfig
		var body string
		if err = rows.Scan(&cfg.ID, &cfg.Kind, &cfg.Name, &body, &cfg.OwnerID, &cfg.Version, &cfg.UpdatedAt, &cfg.OwnerName, &cfg.ResourceCode); err != nil {
			return nil, err
		}
		cfg.Body = json.RawMessage(body)
		if requireConfigPage(ctx, cfg.Kind) != nil {
			continue
		}
		res.Items = append(res.Items, cfg)
	}
	return res, rows.Err()
}

type ConfigSaveReq struct {
	SeriesPrefix   string `json:"seriesPrefix,omitempty"`
	g.Meta         `path:"/api/v1/configs/{id}" method:"put" tags:"共享配置" summary:"按版本保存共享配置"`
	ID             string          `json:"id" in:"path" v:"required|length:1,100"`
	Kind           string          `json:"kind" v:"required|in:report,dashboard,h5,screen,query,settings,menu,role"`
	Name           string          `json:"name" v:"required|length:1,200"`
	Body           json.RawMessage `json:"body"`
	Version        int64           `json:"version"`
	IdempotencyKey string          `p:"Idempotency-Key" in:"header" json:"-"`
}

func (c *ConfigController) Save(ctx context.Context, r *ConfigSaveReq) (*SharedConfig, error) {
	if r.ID == "role:administrator" && !HasPermission(CurrentUser(ctx), "*") {
		return nil, Error(403, "forbidden", "仅管理员可修改管理员角色")
	}
	permission := "config.write"
	if r.Kind == "role" {
		permission = "users.manage"
	}
	u, err := Require(ctx, permission)
	if err != nil {
		return nil, err
	}
	if err = requireConfigPage(ctx, r.Kind); err != nil {
		return nil, err
	}
	// Preserve nested arrays and objects; generic parameter conversion does not
	// reliably populate json.RawMessage from a parsed JSON object.
	if request := ghttp.RequestFromCtx(ctx); request != nil {
		var payload struct {
			Body json.RawMessage `json:"body"`
		}
		if err = json.Unmarshal(request.GetBody(), &payload); err != nil {
			return nil, Error(400, "invalid_config", "配置请求必须是有效的 JSON")
		}
		r.Body = payload.Body
	}
	if !json.Valid(r.Body) || len(r.Body) > 1<<20 {
		return nil, Error(400, "invalid_config", "配置必须是有效且不超过1MiB的JSON")
	}
	r.Body = withoutConfigAccess(r.Kind, r.Body)
	if err = validateResourceConfig(r.Kind, r.Body); err != nil {
		return nil, err
	}
	if err = validateSystemMenuSave(r.ID, r.Kind, r.Body); err != nil {
		return nil, err
	}
	if err = c.App.validateEditorConfig(ctx, r.ID, r.Kind, r.Body); err != nil {
		return nil, err
	}
	if r.ID == defaultScreenConfigID {
		return nil, Error(409, "default_screen_endpoint", "请通过默认大屏设置接口修改")
	}
	r.IdempotencyKey = requestIdempotencyKey(ctx, r.IdempotencyKey)
	if r.IdempotencyKey == "" || len(r.IdempotencyKey) > 200 {
		return nil, Error(400, "idempotency_required", "需要有效的 Idempotency-Key")
	}
	payload, _ := json.Marshal(r)
	fingerprint := tokenHash(string(payload))
	key := "config:" + u.ID + ":" + r.IdempotencyKey
	c.App.authMu.Lock()
	defer c.App.authMu.Unlock()
	if r.Kind == "role" {
		var role rolePolicy
		if err = json.Unmarshal(r.Body, &role); err != nil {
			return nil, Error(400, "invalid_role", "角色配置无效")
		}
		if r.ID == "role:administrator" && role.Enabled != nil && !*role.Enabled {
			return nil, Error(409, "administrator_required", "内置管理员角色不能停用")
		}
		if err = c.App.validateMenuIDs(ctx, role.MenuIDs); err != nil {
			return nil, err
		}
	}
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var oldFingerprint, oldResult string
	err = tx.QueryRowContext(ctx, "SELECT fingerprint,result FROM _rd_operations WHERE key=?", key).Scan(&oldFingerprint, &oldResult)
	if err == nil {
		if oldFingerprint != fingerprint {
			return nil, Error(409, "idempotency_conflict", "同一幂等标识不能用于不同请求")
		}
		var result SharedConfig
		if json.Unmarshal([]byte(oldResult), &result) != nil {
			return nil, Error(500, "invalid_operation", "操作记录不可读")
		}
		return &result, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	var current int64
	var currentKind string
	ownerID := u.ID
	err = tx.QueryRowContext(ctx, "SELECT version,owner_id,kind FROM configs WHERE id=?", r.ID).Scan(&current, &ownerID, &currentKind)
	if errors.Is(err, sql.ErrNoRows) {
		ownerID = u.ID
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if current != r.Version {
		return nil, Error(409, "version_conflict", "配置已更新，请重新读取后保存")
	}
	if currentKind != "" && currentKind != r.Kind && (isResourceKind(currentKind) || isResourceKind(r.Kind)) {
		return nil, Error(409, "config_kind_mismatch", "资源类型不可更改")
	}
	if currentKind == "role" && !HasPermission(u, "users.manage") {
		return nil, Error(403, "forbidden", "没有角色管理权限")
	}
	if err = requireConfigPage(ctx, currentKind); err != nil {
		return nil, err
	}
	result := &SharedConfig{ID: r.ID, Kind: r.Kind, Name: r.Name, Body: r.Body, OwnerID: ownerID, Version: current + 1, UpdatedAt: time.Now().UTC()}
	if err = validateMenuMutation(ctx, tx, r.ID, r.Kind, currentKind, r.Body, &result.Name); err != nil {
		return nil, err
	}
	if err = tx.QueryRowContext(ctx, "SELECT COALESCE(NULLIF(nickname,''),username) FROM users WHERE id=?", ownerID).Scan(&result.OwnerName); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO configs VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,name=excluded.name,body=excluded.body,version=excluded.version,updated_at=excluded.updated_at`, result.ID, result.Kind, result.Name, string(result.Body), result.OwnerID, result.Version, result.UpdatedAt)
	if err != nil {
		return nil, err
	}
	if isResourceKind(r.Kind) {
		result.ResourceCode, err = saveResourceNumber(ctx, tx, r)
		if err != nil {
			return nil, err
		}
		if current > 0 {
			if err = syncBoundMenuNames(ctx, tx, r.ID); err != nil {
				return nil, err
			}
		}
	}
	encoded, _ := json.Marshal(result)
	if _, err = tx.ExecContext(ctx, "INSERT INTO _rd_operations VALUES (?,?,?,?,?)", key, u.ID, fingerprint, string(encoded), time.Now().UTC()); err != nil {
		return nil, err
	}
	if r.Kind == "role" || currentKind == "role" || r.Kind == "menu" || currentKind == "menu" {
		if err = bumpAuthorization(ctx, tx); err != nil {
			return nil, err
		}
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return result, nil
}

type ConfigDeleteReq struct {
	g.Meta  `path:"/api/v1/configs/{id}" method:"delete" tags:"共享配置" summary:"按版本删除共享配置"`
	ID      string `json:"id" in:"path"`
	Kind    string `json:"kind,omitempty" in:"query"`
	Version int64  `json:"version" in:"query" v:"min:1"`
}

func (c *ConfigController) Delete(ctx context.Context, r *ConfigDeleteReq) (*Empty, error) {
	if r.ID == "role:administrator" {
		return nil, Error(403, "forbidden", "内置管理员角色不可删除")
	}
	c.App.authMu.Lock()
	defer c.App.authMu.Unlock()
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var kind string
	if err = tx.QueryRowContext(ctx, "SELECT kind FROM configs WHERE id=?", r.ID).Scan(&kind); err != nil {
		return nil, Error(409, "version_conflict", "配置不存在或版本已更新")
	}
	if r.Kind != "" && r.Kind != kind {
		return nil, Error(409, "config_kind_mismatch", "配置类型与请求不符")
	}
	permission := "config.write"
	if kind == "role" {
		permission = "users.manage"
	}
	if _, err = Require(ctx, permission); err != nil {
		return nil, err
	}
	if err = requireConfigPage(ctx, kind); err != nil {
		return nil, err
	}
	if _, builtin := systemMenuDefinition(r.ID); builtin {
		return nil, Error(409, "system_menu_delete", "系统菜单不能删除，可调整角色权限或停用菜单")
	}
	if r.ID == defaultScreenConfigID {
		return nil, Error(409, "default_screen_endpoint", "请通过默认大屏设置接口修改")
	}
	if kind == "menu" {
		if err = validateMenuDelete(ctx, tx, r.ID); err != nil {
			return nil, err
		}
	}
	res, err := tx.ExecContext(ctx, "DELETE FROM configs WHERE id=? AND version=?", r.ID, r.Version)
	if err != nil {
		return nil, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return nil, Error(409, "version_conflict", "配置不存在或版本已更新")
	}
	if isResourceKind(kind) {
		if _, err = tx.ExecContext(ctx, "DELETE FROM resource_numbers WHERE resource_id=?", r.ID); err != nil {
			return nil, err
		}
	}
	if kind == "role" {
		if _, err = tx.ExecContext(ctx, "DELETE FROM user_roles WHERE role_id=?", r.ID); err != nil {
			return nil, err
		}
	}
	if kind == "role" || kind == "menu" {
		if err = bumpAuthorization(ctx, tx); err != nil {
			return nil, err
		}
	}
	return &Empty{}, tx.Commit()
}

type DefinitionExecuteReq struct {
	g.Meta `path:"/api/v1/configs/{id}/execute" method:"post" tags:"共享配置" summary:"执行查询定义"`
	ID     string         `json:"id" in:"path"`
	Params map[string]any `json:"params"`
}
type queryDefinition struct {
	DatasetID string        `json:"datasetId"`
	SQL       string        `json:"sql"`
	Query     *QueryRequest `json:"query"`
}

func (c *ConfigController) Execute(ctx context.Context, r *DefinitionExecuteReq) (*QueryResult, error) {
	if _, err := RequirePage(ctx, "config.read", "queries"); err != nil {
		return nil, err
	}
	return c.App.executeDefinition(ctx, r.ID, r.Params)
}

func (a *App) executeDefinition(ctx context.Context, id string, params map[string]any) (*QueryResult, error) {
	var body string
	if err := a.DB.QueryRowContext(ctx, "SELECT body FROM configs WHERE id=? AND kind='query'", id).Scan(&body); err != nil {
		return nil, Error(404, "definition_not_found", "查询定义不存在")
	}
	var def queryDefinition
	if json.Unmarshal([]byte(body), &def) != nil {
		return nil, Error(400, "invalid_definition", "查询定义无效")
	}
	var query QueryRequest
	if def.SQL != "" {
		ctx = WithQueryKind(ctx, "controlled_sql")
		q, err := ParseControlledSelect(def.SQL, params, def.DatasetID)
		if err != nil {
			return nil, err
		}
		query = q
	} else if def.Query != nil {
		query = *def.Query
		if query.DatasetID == "" {
			query.DatasetID = def.DatasetID
		}
	} else {
		return nil, Error(400, "invalid_definition", "查询定义缺少取数条件")
	}
	result, err := a.Query(ctx, query)
	return &result, err
}

type AuditReq struct {
	g.Meta   `path:"/api/v1/logs" method:"get" tags:"运行状态" summary:"审计及访问日志"`
	Category string `json:"category" in:"query"`
	JobKind  string `json:"jobKind" in:"query" v:"in:import,export" dc:"任务日志类型"`
	Limit    int    `json:"limit" in:"query"`
	Offset   int    `json:"offset" in:"query"`
}
type AuditRecord struct {
	JobState string `json:"jobState,omitempty"`
	LogDisplay
	ID         string    `json:"id"`
	CreatedAt  time.Time `json:"createdAt"`
	ActorID    string    `json:"actorId"`
	Category   string    `json:"category"`
	Action     string    `json:"action"`
	Target     string    `json:"target"`
	Outcome    string    `json:"outcome"`
	DurationMS int64     `json:"durationMs"`
	RequestID  string    `json:"requestId"`
}
type AuditRes struct {
	Items []AuditRecord `json:"items"`
}

const accessPageSQL = `SELECT id,created_at,actor_id,category,action,target,outcome,duration_ms,request_id,actor_name,'','','',''
	FROM rdlog.main.audit WHERE category='access' ORDER BY created_at DESC LIMIT ? OFFSET ?`

func (c *ConfigController) Logs(ctx context.Context, r *AuditReq) (*AuditRes, error) {
	u, err := RequirePage(ctx, "logs.read", "access-log", "relay-log", "import-log", "export-log", "collector-log")
	if err != nil {
		return nil, err
	}
	if r.Limit <= 0 {
		r.Limit = 100
	}
	if r.Limit > 1000 || r.Offset < 0 {
		return nil, Error(400, "invalid_page", "分页参数无效")
	}
	if r.Category == "access" {
		if !HasPage(u, "access-log") {
			return &AuditRes{Items: []AuditRecord{}}, nil
		}
		rows, err := c.App.accessPage.QueryContext(ctx, r.Limit, r.Offset)
		if err != nil {
			return nil, err
		}
		return scanAuditPage(rows, r.Limit)
	}
	includeImport := HasPage(u, "import-log") && r.JobKind != "export"
	includeExport := HasPage(u, "export-log") && r.JobKind != "import"
	const page = `WITH page AS (SELECT id,created_at,actor_id,category,action,target,outcome,duration_ms,request_id,actor_name FROM rdlog.main.audit WHERE (?='' OR category=?) AND (
		(category='job' AND ((? AND action='submit_import') OR (? AND action IN ('submit_export','download'))))
		OR (category='client_export' AND ?) OR (category='relay' AND ?)
		OR (category='collector' AND ?)
		OR (category NOT IN ('job','client_export','relay','collector') AND ?)
	) ORDER BY created_at DESC LIMIT ? OFFSET ?) `
	details := `
	SELECT p.*,COALESCE(j.payload,''),COALESCE((SELECT name FROM collector_jobs WHERE id=p.target),''),COALESCE((SELECT NULLIF(c.name,'') FROM connections c WHERE c.file_id=j.dataset_id ORDER BY c.created_at,c.id LIMIT 1),f.name,''),CASE WHEN p.category='job' THEN COALESCE(j.state,'') ELSE '' END
	FROM page p LEFT JOIN jobs j ON p.category IN ('job','client_export') AND j.id=p.target LEFT JOIN data_files f ON f.id=j.dataset_id ORDER BY p.created_at DESC`
	if r.Category != "" && r.Category != "job" && r.Category != "client_export" && r.Category != "collector" {
		details = "SELECT p.*,'','','','' FROM page p ORDER BY p.created_at DESC"
	}
	rows, err := c.App.DB.QueryContext(ctx, page+details, r.Category, r.Category, includeImport, includeExport, HasPage(u, "export-log"), HasPage(u, "relay-log"), HasPage(u, "collector-log"), HasPage(u, "access-log"), r.Limit, r.Offset)
	if err != nil {
		return nil, err
	}
	return scanAuditPage(rows, r.Limit)
}

func scanAuditPage(rows *sql.Rows, limit int) (*AuditRes, error) {
	defer rows.Close()
	res := &AuditRes{Items: []AuditRecord{}}
	var payload, collectorName string
	for rows.Next() {
		if len(res.Items) == 0 {
			res.Items = make([]AuditRecord, 0, min(limit, 100))
		}
		res.Items = append(res.Items, AuditRecord{})
		item := &res.Items[len(res.Items)-1]
		if err := rows.Scan(&item.ID, &item.CreatedAt, &item.ActorID, &item.Category, &item.Action, &item.Target, &item.Outcome, &item.DurationMS, &item.RequestID, &item.ActorName, &payload, &collectorName, &item.DatasetName, &item.JobState); err != nil {
			return nil, err
		}
		if item.Category == "job" || item.Category == "client_export" {
			item.resolveJobTarget(payload)
		}
		if item.Category == "collector" && collectorName != "" {
			item.TargetName = collectorName
		}
	}
	return res, rows.Err()
}
