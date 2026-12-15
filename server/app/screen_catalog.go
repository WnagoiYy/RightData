package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/gogf/gf/v2/frame/g"
)

const defaultScreenConfigID = "system:screen-default"

type ScreenListReq struct {
	g.Meta `path:"/api/v1/screens" method:"get" tags:"数据大屏" summary:"已启用且可访问的大屏与默认选择"`
}

type ScreenSummary struct {
	ResourceCode string `json:"resourceCode,omitempty"`
	ID           string `json:"id"`
	Name         string `json:"name"`
}

type ScreenListRes struct {
	Items           []ScreenSummary `json:"items"`
	DefaultScreenID *string         `json:"defaultScreenId"`
	Version         int64           `json:"version"`
}

type DefaultScreenReq struct {
	g.Meta         `path:"/api/v1/screens/default" method:"put" tags:"数据大屏" summary:"设置数据大屏的默认显示项"`
	ScreenID       string `json:"screenId" v:"required|length:1,100"`
	Version        int64  `json:"version"`
	IdempotencyKey string `p:"Idempotency-Key" in:"header" json:"-"`
}

type DefaultScreenRes struct {
	ScreenID string `json:"screenId"`
	Version  int64  `json:"version"`
}

func (c *ScreensController) List(ctx context.Context, _ *ScreenListReq) (*ScreenListRes, error) {
	if _, err := RequirePage(ctx, "resources.read", "screens"); err != nil {
		return nil, err
	}
	rows, err := c.App.DB.QueryContext(ctx, `SELECT id,name,COALESCE(n.code,'') FROM configs LEFT JOIN resource_numbers n ON n.resource_id=id WHERE kind='screen' ORDER BY name,id`)
	if err != nil {
		return nil, err
	}
	var candidates []ScreenSummary
	for rows.Next() {
		var screen ScreenSummary
		if err = rows.Scan(&screen.ID, &screen.Name, &screen.ResourceCode); err != nil {
			rows.Close()
			return nil, err
		}
		candidates = append(candidates, screen)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	result := &ScreenListRes{Items: []ScreenSummary{}}
	var body string
	err = c.App.DB.QueryRowContext(ctx, `SELECT body,version FROM configs WHERE id=? AND kind='settings'`, defaultScreenConfigID).Scan(&body, &result.Version)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	var setting DefaultScreenRes
	_ = json.Unmarshal([]byte(body), &setting)
	for _, candidate := range candidates {
		if _, _, err = c.App.visibleResource(ctx, candidate.ID); err != nil {
			var api *APIError
			if errors.As(err, &api) && (api.Status == 403 || api.Status == 404 || api.Status == 409) {
				continue
			}
			return nil, err
		}
		result.Items = append(result.Items, candidate)
		if candidate.ID == setting.ScreenID {
			id := candidate.ID
			result.DefaultScreenID = &id
		}
	}
	if result.DefaultScreenID == nil && len(result.Items) > 0 {
		id := result.Items[0].ID
		result.DefaultScreenID = &id
	}
	return result, nil
}

func (c *ScreensController) Default(ctx context.Context, req *DefaultScreenReq) (*DefaultScreenRes, error) {
	user, err := RequirePage(ctx, "config.write", "screen-resources")
	if err != nil {
		return nil, err
	}
	key := requestIdempotencyKey(ctx, req.IdempotencyKey)
	if key == "" || len(key) > 200 {
		return nil, Error(400, "idempotency_required", "需要有效的 Idempotency-Key")
	}
	if req.Version < 0 {
		return nil, Error(400, "invalid_default_screen", "默认大屏版本无效")
	}
	payload, _ := json.Marshal(struct {
		ID      string
		Version int64
	}{req.ScreenID, req.Version})
	fingerprint := tokenHash(string(payload))
	key = "screen-default:" + user.ID + ":" + key
	c.App.authMu.Lock()
	defer c.App.authMu.Unlock()
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err = checkScreenMutation(ctx, tx, user.ID, req.ScreenID); err != nil {
		return nil, err
	}
	var oldFingerprint, oldResult string
	err = tx.QueryRowContext(ctx, `SELECT fingerprint,result FROM _rd_operations WHERE key=?`, key).Scan(&oldFingerprint, &oldResult)
	if err == nil {
		if oldFingerprint != fingerprint {
			return nil, Error(409, "idempotency_conflict", "同一幂等标识不能用于不同请求")
		}
		var result DefaultScreenRes
		if json.Unmarshal([]byte(oldResult), &result) != nil {
			return nil, Error(500, "invalid_operation", "操作记录不可读")
		}
		return &result, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	var body string
	if err = tx.QueryRowContext(ctx, `SELECT body FROM configs WHERE id=? AND kind='screen'`, req.ScreenID).Scan(&body); err != nil {
		return nil, err
	}
	var policy ResourcePolicy
	if json.Unmarshal([]byte(body), &policy) != nil || !policy.Enabled {
		return nil, Error(409, "screen_not_enabled", "默认大屏必须已启用")
	}
	records, err := menuRecordsWith(ctx, tx)
	if err != nil {
		return nil, err
	}
	bound := false
	for _, menu := range records {
		if menu.ResourceID == req.ScreenID && menu.ResourceKind == "screen" && enabledMenuPath(menu.ID, records) {
			bound = true
			break
		}
	}
	if !bound {
		return nil, Error(409, "screen_menu_required", "默认大屏必须绑定已启用的菜单")
	}
	item, err := scanScreenVersion(tx.QueryRowContext(ctx, `SELECT `+screenVersionColumns+` FROM screen_publications p JOIN screen_versions v ON v.screen_id=p.screen_id AND v.version=p.version WHERE p.screen_id=?`, req.ScreenID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Error(409, "screen_not_published", "默认大屏必须已发布")
	}
	if err != nil {
		return nil, err
	}
	file, err := c.App.openScreenFile(ctx, item, true)
	if err != nil {
		return nil, err
	}
	file.Close()
	var version int64
	err = tx.QueryRowContext(ctx, `SELECT version FROM configs WHERE id=?`, defaultScreenConfigID).Scan(&version)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if version != req.Version {
		return nil, Error(409, "version_conflict", "默认大屏已更新，请刷新后重试")
	}
	result := &DefaultScreenRes{ScreenID: req.ScreenID, Version: version + 1}
	setting, _ := json.Marshal(map[string]string{"screenId": req.ScreenID})
	now := time.Now().UTC()
	if _, err = tx.ExecContext(ctx, `INSERT INTO configs(id,kind,name,body,owner_id,version,updated_at) VALUES(?,'settings','默认大屏',?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,version=excluded.version,updated_at=excluded.updated_at`, defaultScreenConfigID, string(setting), user.ID, result.Version, now); err != nil {
		return nil, err
	}
	receipt, _ := json.Marshal(result)
	if _, err = tx.ExecContext(ctx, `INSERT INTO _rd_operations(key,actor,fingerprint,result,created_at) VALUES(?,?,?,?,?)`, key, user.ID, fingerprint, string(receipt), now); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return result, nil
}

func enabledMenuPath(id string, records map[string]menuRecord) bool {
	seen := map[string]bool{}
	for id != "" {
		menu, exists := records[id]
		if !exists || seen[id] || len(seen) >= 64 || !menu.Enabled {
			return false
		}
		seen[id] = true
		id = menu.ParentID
	}
	return len(seen) > 0
}
