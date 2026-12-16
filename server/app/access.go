package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/gogf/gf/v2/frame/g"
)

type PermissionMenu struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	ParentID    string   `json:"parentId"`
	Permissions []string `json:"permissions"`
	Disabled    bool     `json:"disabled,omitempty"`
	RoleIDs     []string `json:"roleIds,omitempty"`
}

var permissionPages = []PermissionMenu{
	{ID: "page:overview", Name: "系统概览", Permissions: []string{}},
	{ID: "page:screens", Name: "数据大屏", Permissions: []string{"resources.read"}},
	{ID: "page:users", Name: "用户管理", ParentID: "group:admin", Permissions: []string{"users.manage"}},
	{ID: "page:roles", Name: "角色管理", ParentID: "group:admin", Permissions: []string{"users.manage"}},
	{ID: "page:user-roles", Name: "用户角色", ParentID: "group:admin", Permissions: []string{"users.manage"}},
	{ID: "page:menus", Name: "菜单管理", ParentID: "group:admin", Permissions: []string{"config.write", "config.read"}},
	{ID: "page:menu-permissions", Name: "菜单权限", ParentID: "group:admin", Permissions: []string{"users.manage"}},
	{ID: "page:connections", Name: "连接管理", ParentID: "group:config", Permissions: []string{"datasets.manage"}},
	{ID: "page:queries", Name: "查询定义", ParentID: "group:config", Permissions: []string{"config.write", "config.read"}},
	{ID: "page:reports", Name: "报表配置", ParentID: "group:config", Permissions: []string{"config.write", "config.read"}},
	{ID: "page:dashboards", Name: "看板管理", ParentID: "group:config", Permissions: []string{"config.write", "config.read"}},
	{ID: "page:bulletins", Name: "通报配置", ParentID: "group:config", Permissions: []string{"config.write", "config.read"}},
	{ID: "page:screen-resources", Name: "大屏配置", ParentID: "group:config", Permissions: []string{"config.write", "config.read"}},
	{ID: "page:files", Name: "文件管理", ParentID: "group:resources", Permissions: []string{"files.read"}},
	{ID: "page:mcp", Name: "MCP管理", ParentID: "group:resources", Permissions: []string{}},
	{ID: "page:agent", Name: "AI 助手", ParentID: "group:resources", Permissions: []string{"agent.use"}},
	{ID: "page:docs", Name: "接口管理", ParentID: "group:resources", Permissions: []string{"docs.read"}},
	{ID: "page:online-links", Name: "在线链接", ParentID: "group:resources", Permissions: []string{"resources.read"}},
	{ID: "page:data", Name: "数据查询", ParentID: "group:data-management", Permissions: []string{"data.read"}},
	{ID: "page:table-info", Name: "数据表信息", ParentID: "group:data-management", Permissions: []string{"data.read"}},
	{ID: "page:dacp", Name: "DACP查询", ParentID: "group:data-management", Permissions: []string{}},
	{ID: "page:import", Name: "数据导入", ParentID: "group:data-management", Permissions: []string{"data.write"}},
	{ID: "page:development", Name: "数据开发", ParentID: "group:data-management", Permissions: []string{"data.write", "data.read"}},
	{ID: "page:databases", Name: "数据库运维", ParentID: "group:data-management", Permissions: []string{"datasets.manage"}},
	{ID: "page:collector", Name: "流程开发", ParentID: "group:data-management", Permissions: []string{"data.write"}},
	{ID: "page:system-settings", Name: "系统设置", ParentID: "group:config", Permissions: []string{"config.write"}},
	{ID: "page:access-log", Name: "访问日志", ParentID: "group:logs", Permissions: []string{"logs.read"}},
	{ID: "page:relay-log", Name: "中转日志", ParentID: "group:logs", Permissions: []string{"logs.read"}},
	{ID: "page:query-log", Name: "查询日志", ParentID: "group:logs", Permissions: []string{"logs.read"}},
	{ID: "page:import-log", Name: "导入日志", ParentID: "group:logs", Permissions: []string{"logs.read"}},
	{ID: "page:export-log", Name: "导出日志", ParentID: "group:logs", Permissions: []string{"logs.read"}},
	{ID: "page:collection-log", Name: "采集日志", ParentID: "group:logs", Permissions: []string{"logs.read"}},
	{ID: "page:collector-log", Name: "流程日志", ParentID: "group:logs", Permissions: []string{"logs.read"}},
	{ID: "page:knowledge", Name: "系统文档", ParentID: "group:collaboration", Permissions: []string{}},
	{ID: "page:tasks", Name: "任务系统", ParentID: "group:collaboration", Permissions: []string{}},
	{ID: "page:feedback", Name: "问题反馈", ParentID: "group:collaboration", Permissions: []string{}},
	{ID: "page:menu-requests", Name: "菜单申请", ParentID: "group:collaboration", Permissions: []string{}},
	{ID: "page:todos", Name: "个人待办", ParentID: "group:collaboration", Permissions: []string{}},
}

// Explicit menu assignments also constrain API capabilities. Direct permissions
// already contributed their matching menus when the user was resolved.
func permissionMenuAllowed(user *User, permission string) bool {
	if user.MenuIDs == nil {
		return true
	}
	pages := permissionScopePages(permission)
	if len(pages) == 0 {
		return true
	}
	for _, id := range user.MenuIDs {
		if permission == "data.read" && menuProvidesDataRead(id) {
			return true
		}
		if slices.Contains(pages, id) {
			return true
		}
		if strings.HasPrefix(id, "menu:") && (permission == "resources.read" || permission == "data.read" || permission == "config.read" || permission == "data.write" || permission == "data.export") {
			return true
		}
	}
	return false
}

// Data shown by an assigned page or resource is readable through that menu.
// Writes, exports and schema changes still require their operation capabilities.
func menuProvidesDataRead(id string) bool {
	if strings.HasPrefix(id, "menu:") {
		return true
	}
	switch id {
	case "page:screens", "page:connections", "page:queries", "page:reports", "page:dashboards", "page:bulletins", "page:screen-resources", "page:data", "page:table-info", "page:import", "page:development", "page:databases":
		return true
	}
	return false
}

// Derived from the static page catalogue only. Saved grants are resolved for
// every request and never stored here.
var pagesByPermission = func() map[string][]string {
	pages := make(map[string][]string)
	for _, page := range permissionPages {
		for _, permission := range page.Permissions {
			pages[permission] = append(pages[permission], page.ID)
		}
	}
	for _, permission := range []string{"datasets.password", "datasets.download"} {
		pages[permission] = append(pages[permission], "page:databases")
	}
	pages["files.write"] = append(pages["files.write"], "page:files")
	for _, permission := range []string{"data.write", "data.export", "schema.manage", "sql.execute"} {
		pages[permission] = append(pages[permission], "page:data", "page:databases")
	}
	return pages
}()

func permissionScopePages(permission string) []string {
	return pagesByPermission[permission]
}

func menuPermissions(id string) []string {
	for _, page := range permissionPages {
		if page.ID == id {
			return page.Permissions
		}
	}
	if strings.HasPrefix(id, "menu:") {
		return []string{"resources.read"}
	}
	return nil
}

// Existing direct grants and roles without menuIds keep their previous access.
func legacyMenuGrants(permissions []string) map[string]bool {
	result := map[string]bool{}
	user := &User{Permissions: permissions}
	for _, page := range permissionPages {
		if (len(page.Permissions) == 0 && len(permissions) > 0) || (len(page.Permissions) > 0 && HasPermission(user, page.Permissions[0])) {
			result[page.ID] = true
		}
	}
	for _, permission := range permissions {
		for _, id := range permissionScopePages(permission) {
			result[id] = true
		}
	}
	if HasPermission(user, "resources.read") {
		result["menu:*"] = true
	}
	return result
}

func HasPage(user *User, pages ...string) bool {
	if user == nil || user.Disabled {
		return false
	}
	if user.MenuIDs == nil || HasPermission(user, "*") {
		return true
	}
	for _, page := range pages {
		if slices.Contains(user.MenuIDs, "page:"+page) {
			return true
		}
	}
	return false
}

func RequirePage(ctx context.Context, permission string, pages ...string) (*User, error) {
	user, err := Require(ctx, permission)
	if err != nil {
		return nil, err
	}
	if !HasPage(user, pages...) {
		return nil, Error(403, "forbidden", "没有此菜单的操作权限")
	}
	return user, nil
}

func configPage(kind string) string {
	return map[string]string{"role": "roles", "menu": "menus", "query": "queries", "report": "reports", "dashboard": "dashboards", "h5": "bulletins", "screen": "screen-resources"}[kind]
}

func requireConfigPage(ctx context.Context, kind string) error {
	page := configPage(kind)
	if page != "" && !HasPage(CurrentUser(ctx), page) {
		return Error(403, "forbidden", "没有此配置的菜单权限")
	}
	return nil
}

func (a *App) validateMenuIDs(ctx context.Context, ids []string) error {
	if len(ids) > 2000 {
		return Error(400, "invalid_menus", "菜单数量超限")
	}
	records, err := a.menuRecords(ctx)
	if err != nil {
		return err
	}
	for _, id := range ids {
		valid := false
		for _, page := range permissionPages {
			if page.ID == id {
				valid = true
				break
			}
		}
		if strings.HasPrefix(id, "menu:") {
			menu, exists := records[strings.TrimPrefix(id, "menu:")]
			valid = exists && !menu.System
		}
		if !valid {
			return Error(400, "invalid_menus", "所选菜单不存在，请刷新后重试")
		}
	}
	return nil
}

func hasDynamicMenu(user *User, id string) bool {
	return user != nil && !user.Disabled && (user.MenuIDs == nil || HasPermission(user, "*") || slices.Contains(user.MenuIDs, "menu:*") || slices.Contains(user.MenuIDs, "menu:"+id))
}

type PermissionMenusReq struct {
	g.Meta `path:"/api/v1/permission-menus" method:"get" tags:"权限管理" summary:"菜单授权目录"`
}
type PermissionMenusRes struct {
	Items  []PermissionMenu `json:"items"`
	Groups []PermissionMenu `json:"groups"`
}

func (c *ConfigController) PermissionMenus(ctx context.Context, r *PermissionMenusReq) (*PermissionMenusRes, error) {
	if _, err := RequirePage(ctx, "users.manage", "menu-permissions"); err != nil {
		return nil, err
	}
	res := &PermissionMenusRes{Items: []PermissionMenu{}, Groups: []PermissionMenu{}}
	records, err := c.App.menuRecords(ctx)
	if err != nil {
		return nil, err
	}
	ordered := make([]menuRecord, 0, len(records))
	for _, record := range records {
		ordered = append(ordered, record)
	}
	sort.Slice(ordered, func(i, j int) bool {
		if ordered[i].Order != ordered[j].Order {
			return ordered[i].Order < ordered[j].Order
		}
		return ordered[i].ID < ordered[j].ID
	})
	for _, record := range ordered {
		if record.System {
			item := PermissionMenu{ID: record.ID, Name: record.Name, ParentID: record.ParentID, Permissions: menuPermissions(record.ID), Disabled: !record.Enabled, RoleIDs: record.RoleIDs}
			if record.Page != "" {
				res.Items = append(res.Items, item)
			} else {
				res.Groups = append(res.Groups, item)
			}
			continue
		}
		parent := "group:dynamic"
		if record.ParentID != "" {
			parent = "menu:" + record.ParentID
		}
		res.Items = append(res.Items, PermissionMenu{ID: "menu:" + record.ID, Name: record.Name, ParentID: parent, Permissions: []string{"resources.read"}, Disabled: !record.Enabled, RoleIDs: record.RoleIDs})
	}
	return res, nil
}

type UserRolesSaveReq struct {
	g.Meta          `path:"/api/v1/users/{id}/roles" method:"put" tags:"权限管理" summary:"分配用户角色"`
	ID              string   `json:"id" in:"path"`
	RoleIDs         []string `json:"roleIds"`
	ExpectedRoleIDs []string `json:"expectedRoleIds"`
}

func sameIDs(a, b []string) bool {
	a = slices.Clone(a)
	b = slices.Clone(b)
	slices.Sort(a)
	slices.Sort(b)
	return slices.Equal(slices.Compact(a), slices.Compact(b))
}

func (c *AuthController) SaveUserRoles(ctx context.Context, r *UserRolesSaveReq) (*Empty, error) {
	user, err := RequirePage(ctx, "users.manage", "user-roles")
	if err != nil {
		return nil, err
	}
	if user.ID == r.ID {
		return nil, Error(409, "self_admin_change", "不能修改自己的角色，请由其他管理员操作")
	}
	if r.RoleIDs == nil || r.ExpectedRoleIDs == nil {
		return nil, Error(400, "invalid_roles", "请提交角色及原始分配结果")
	}
	c.App.authMu.Lock()
	defer c.App.authMu.Unlock()
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var exists int
	if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM users WHERE id=?", r.ID).Scan(&exists); err != nil {
		return nil, err
	}
	if exists == 0 {
		return nil, Error(404, "user_not_found", "用户不存在")
	}
	rows, err := tx.QueryContext(ctx, "SELECT role_id FROM user_roles WHERE user_id=? ORDER BY role_id", r.ID)
	if err != nil {
		return nil, err
	}
	current := []string{}
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		current = append(current, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	if !sameIDs(current, r.ExpectedRoleIDs) && !sameIDs(current, r.RoleIDs) {
		return nil, Error(409, "version_conflict", "用户角色已被更新，请刷新后重试")
	}
	if err = saveUserRoles(ctx, tx, r.ID, r.RoleIDs); err != nil {
		return nil, err
	}
	if err = bumpAuthorization(ctx, tx); err != nil {
		return nil, err
	}
	return &Empty{}, tx.Commit()
}

type RoleMenusSaveReq struct {
	g.Meta  `path:"/api/v1/roles/{id}/menus" method:"put" tags:"权限管理" summary:"保存角色菜单权限"`
	ID      string   `json:"id" in:"path"`
	MenuIDs []string `json:"menuIds"`
	Version int64    `json:"version"`
}

func (c *ConfigController) SaveRoleMenus(ctx context.Context, r *RoleMenusSaveReq) (*SharedConfig, error) {
	if _, err := RequirePage(ctx, "users.manage", "menu-permissions"); err != nil {
		return nil, err
	}
	if r.MenuIDs == nil {
		return nil, Error(400, "invalid_menus", "请提交菜单授权列表")
	}
	c.App.authMu.Lock()
	defer c.App.authMu.Unlock()
	if err := c.App.validateMenuIDs(ctx, r.MenuIDs); err != nil {
		return nil, err
	}
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var cfg SharedConfig
	var body string
	err = tx.QueryRowContext(ctx, "SELECT id,kind,name,body,owner_id,version,updated_at FROM configs WHERE id=? AND kind='role'", r.ID).Scan(&cfg.ID, &cfg.Kind, &cfg.Name, &body, &cfg.OwnerID, &cfg.Version, &cfg.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Error(404, "role_not_found", "角色不存在")
	}
	if err != nil {
		return nil, err
	}
	if cfg.Version != r.Version {
		return nil, Error(409, "version_conflict", "角色已更新，请刷新后重试")
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal([]byte(body), &fields) != nil || fields == nil {
		return nil, Error(409, "invalid_role", "角色配置不可用")
	}
	ids := slices.Clone(r.MenuIDs)
	sort.Strings(ids)
	ids = slices.Compact(ids)
	fields["menuIds"], _ = json.Marshal(ids)
	cfg.Body, _ = json.Marshal(fields)
	cfg.Version++
	cfg.UpdatedAt = time.Now().UTC()
	if _, err = tx.ExecContext(ctx, "UPDATE configs SET body=?,version=?,updated_at=? WHERE id=?", string(cfg.Body), cfg.Version, cfg.UpdatedAt, cfg.ID); err != nil {
		return nil, err
	}
	if err = bumpAuthorization(ctx, tx); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return &cfg, nil
}
