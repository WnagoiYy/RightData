package app

import (
	"context"
	"encoding/json"
	"time"

	"github.com/gogf/gf/v2/frame/g"
)

type MenuOrderItem struct {
	ID      string `json:"id"`
	Version int64  `json:"version"`
}
type MenuOrderReq struct {
	g.Meta   `path:"/api/v1/menu-order" method:"put" tags:"共享配置" summary:"同级子菜单排序"`
	ParentID string          `json:"parentId"`
	Items    []MenuOrderItem `json:"items"`
}

func (c *ConfigController) MenuOrder(ctx context.Context, r *MenuOrderReq) (*Empty, error) {
	if _, err := RequirePage(ctx, "config.write", "menus"); err != nil {
		return nil, err
	}
	if r.ParentID == "" || len(r.Items) < 2 {
		return nil, Error(400, "invalid_menu_order", "只能对同一目录下的子菜单排序")
	}
	c.App.authMu.Lock()
	defer c.App.authMu.Unlock()
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT id,version,body FROM configs WHERE kind='menu' AND json_extract_string(body,'$.parentId')=?`, r.ParentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type sibling struct {
		version int64
		body    string
		order   int
	}
	current := map[string]sibling{}
	for rows.Next() {
		var id string
		var s sibling
		if err = rows.Scan(&id, &s.version, &s.body); err != nil {
			return nil, err
		}
		menu, err := parseMenuPolicy(json.RawMessage(s.body))
		if err != nil {
			return nil, err
		}
		if !menu.Hidden {
			s.order = menu.Order
			current[id] = s
		}
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	conflict := Error(409, "version_conflict", "子菜单已变化，请刷新后重新排序")
	if len(current) != len(r.Items) {
		return nil, conflict
	}
	now := time.Now().UTC()
	for index, item := range r.Items {
		s, ok := current[item.ID]
		if !ok || item.Version != s.version {
			return nil, conflict
		}
		delete(current, item.ID)
		if s.order == index+1 {
			continue
		}
		var body map[string]json.RawMessage
		if err = json.Unmarshal([]byte(s.body), &body); err != nil {
			return nil, err
		}
		body["order"], _ = json.Marshal(index + 1)
		encoded, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		if _, err = tx.ExecContext(ctx, "UPDATE configs SET body=?,version=version+1,updated_at=? WHERE id=?", string(encoded), now, item.ID); err != nil {
			return nil, err
		}
	}
	if err = bumpAuthorization(ctx, tx); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return &Empty{}, nil
}
