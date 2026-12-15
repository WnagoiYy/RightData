package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"

	"github.com/gogf/gf/v2/frame/g"
)

const collaborationSettingsSchema = `CREATE TABLE IF NOT EXISTS collaboration_settings (
 kind VARCHAR PRIMARY KEY, body VARCHAR NOT NULL, version BIGINT NOT NULL)`

type CollaborationPolicy struct {
	Reviewers       []string `json:"reviewers"`
	Assignees       []string `json:"assignees"`
	DefaultReviewer string   `json:"defaultReviewer"`
	DefaultAssignee string   `json:"defaultAssignee"`
	Version         int      `json:"version"`
}

type CollaborationSettingsReq struct {
	g.Meta `path:"/api/v1/collaboration/settings" method:"get" tags:"协作事务"`
	Kind   string `json:"kind" in:"query"`
}
type CollaborationSettingsRes struct {
	Policy CollaborationPolicy `json:"policy"`
	People map[string]string   `json:"people"`
}
type SetCollaborationSettingsReq struct {
	g.Meta `path:"/api/v1/collaboration/settings" method:"post" tags:"协作事务"`
	Kind   string              `json:"kind"`
	Policy CollaborationPolicy `json:"policy"`
}

func readPolicy(ctx context.Context, db interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, kind string) (p CollaborationPolicy, err error) {
	var body string
	err = db.QueryRowContext(ctx, "SELECT body FROM collaboration_settings WHERE kind=?", kind).Scan(&body)
	if errors.Is(err, sql.ErrNoRows) {
		var id string
		err = db.QueryRowContext(ctx, "SELECT u.id FROM users u JOIN user_roles r ON r.user_id=u.id WHERE u.builtin AND NOT u.disabled AND r.role_id='role:administrator' ORDER BY u.id LIMIT 1").Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			return p, nil
		}
		if err == nil {
			p = CollaborationPolicy{Reviewers: []string{id}, Assignees: []string{id}, DefaultReviewer: id, DefaultAssignee: id}
		}
		return
	}
	if err == nil {
		err = json.Unmarshal([]byte(body), &p)
	}
	return
}

func (p *CollaborationPolicy) filter(ids []string) {
	invalid := func(id string) bool { return !slices.Contains(ids, id) }
	p.Reviewers = slices.DeleteFunc(p.Reviewers, invalid)
	p.Assignees = slices.DeleteFunc(p.Assignees, invalid)
	if invalid(p.DefaultReviewer) {
		p.DefaultReviewer = ""
	}
	if invalid(p.DefaultAssignee) {
		p.DefaultAssignee = ""
	}
}

func (c *CollaborationController) Settings(ctx context.Context, r *CollaborationSettingsReq) (*CollaborationSettingsRes, error) {
	if !HasPermission(CurrentUser(ctx), "*") {
		return nil, Error(403, "forbidden", "仅管理员可配置协作人员")
	}
	if r.Kind != "tasks" && r.Kind != "feedback" {
		return nil, Error(400, "invalid_kind", "请选择任务系统或问题反馈")
	}
	list, err := c.List(ctx, &CollaborationListReq{Kind: r.Kind, PeopleOnly: true})
	if err != nil {
		return nil, err
	}
	people := map[string]string{}
	for _, id := range list.Eligible {
		people[id] = list.People[id]
	}
	return &CollaborationSettingsRes{Policy: *list.Policy, People: people}, nil
}

func (c *CollaborationController) SetSettings(ctx context.Context, r *SetCollaborationSettingsReq) (*Empty, error) {
	if !HasPermission(CurrentUser(ctx), "*") {
		return nil, Error(403, "forbidden", "仅管理员可配置协作人员")
	}
	c.App.authMu.Lock()
	defer c.App.authMu.Unlock()
	current, err := c.Settings(ctx, &CollaborationSettingsReq{Kind: r.Kind})
	if err != nil {
		return nil, err
	}
	p := r.Policy
	if p.Version != current.Policy.Version {
		return nil, Error(409, "conflict", "协作配置已更改，请重新打开")
	}
	for _, group := range []struct {
		ids []string
		def string
	}{{p.Reviewers, p.DefaultReviewer}, {p.Assignees, p.DefaultAssignee}} {
		if !slices.Contains(group.ids, group.def) {
			return nil, Error(400, "invalid_default", "请从对应人员中选择默认人员")
		}
		seen := map[string]bool{}
		for _, id := range group.ids {
			if _, ok := current.People[id]; !ok || seen[id] {
				return nil, Error(400, "invalid_member", "人员重复、已停用或无对应菜单权限")
			}
			seen[id] = true
		}
	}
	p.Version++
	body, err := json.Marshal(p)
	if err != nil {
		return nil, err
	}
	_, err = c.App.DB.ExecContext(ctx, "INSERT INTO collaboration_settings VALUES(?,?,?) ON CONFLICT(kind) DO UPDATE SET body=excluded.body,version=excluded.version", r.Kind, string(body), p.Version)
	return &Empty{}, err
}
