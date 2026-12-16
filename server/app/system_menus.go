package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"strings"
	"time"
)

// Routes and capabilities belong to the application. Their saved menu records
// supply the editable label, placement, visibility and role restrictions.
var systemMenuCatalog = func() []menuRecord {
	groups := []menuRecord{
		{ID: "group:admin", Name: "权限管理"},
		{ID: "group:config", Name: "应用配置"},
		{ID: "group:resources", Name: "资源中心"},
		{ID: "group:data-management", Name: "数据管理"},
		{ID: "group:logs", Name: "系统日志"},
		{ID: "group:collaboration", Name: "协作事务"},
	}
	for index := range groups {
		groups[index].MenuPolicy = MenuPolicy{Enabled: true, System: true, Order: (index + 2) * 100, RoleIDs: []string{}}
	}
	items := append([]menuRecord{}, groups...)
	builtinOrder := map[string]int{
		"page:todos": 1, "page:development": 1, "page:import": 2, "page:data": 3, "page:collector": 4,
		"page:dacp": 5, "page:databases": 6, "page:table-info": 7,
	}
	for index, page := range permissionPages {
		order := (index + 1) * 10
		if n, ok := builtinOrder[page.ID]; ok {
			order = n
		}
		items = append(items, menuRecord{ID: page.ID, Name: page.Name, MenuPolicy: MenuPolicy{
			Enabled: true, System: true, Page: strings.TrimPrefix(page.ID, "page:"),
			ParentID: page.ParentID, Order: order,
			RoleIDs: []string{},
		}})
	}
	return items
}()

func systemMenuDefinition(id string) (menuRecord, bool) {
	for _, item := range systemMenuCatalog {
		if item.ID == id {
			return item, true
		}
	}
	return menuRecord{}, false
}

func initializeSystemMenus(ctx context.Context, tx *sql.Tx, ownerID string) error {
	var missing, names, bodies []any
	for _, item := range systemMenuCatalog {
		body, err := json.Marshal(item.MenuPolicy)
		if err != nil {
			return err
		}
		if err = validateSystemMenuSave(item.ID, "menu", body); err != nil {
			return err
		}
		missing = append(missing, item.ID)
		names = append(names, item.Name)
		bodies = append(bodies, string(body))
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO configs(id,kind,name,body,owner_id,version,updated_at)
		SELECT unnest(?::VARCHAR[]),'menu',unnest(?::VARCHAR[]),unnest(?::VARCHAR[]),?,1,? ON CONFLICT DO NOTHING`,
		missing, names, bodies, ownerID, time.Now().UTC())
	return err
}

// Reject changing a built-in route into arbitrary content. The frontend edits
// the same config record and uses its version for optimistic concurrency.
func validateSystemMenuSave(id, kind string, body json.RawMessage) error {
	definition, builtin := systemMenuDefinition(id)
	var menu MenuPolicy
	if kind == "menu" {
		_ = json.Unmarshal(body, &menu)
	}
	if !builtin {
		if menu.System || menu.Page != "" || strings.HasPrefix(id, "page:") || strings.HasPrefix(id, "group:") {
			return Error(400, "reserved_menu", "系统菜单标识与页面路由不能自定义")
		}
		return nil
	}
	if kind != "menu" || !menu.System || menu.Page != definition.Page || menu.ResourceID != "" || menu.ResourceKind != "" || menu.Hidden {
		return Error(400, "system_menu_identity", "系统菜单的类型和页面不能修改")
	}
	if definition.ParentID == "" {
		if menu.ParentID != "" {
			return Error(400, "invalid_menu_parent", "此系统菜单必须位于顶层")
		}
	} else {
		parent, exists := systemMenuDefinition(menu.ParentID)
		if !exists || parent.Page != "" {
			return Error(400, "invalid_menu_parent", "系统页面必须放在系统分组下")
		}
	}
	return nil
}

func roleRestrictionAllows(user *User, roleIDs []string) bool {
	if len(roleIDs) == 0 || HasPermission(user, "*") {
		return true
	}
	for _, roleID := range roleIDs {
		if slices.Contains(user.activeRoles, roleID) {
			return true
		}
	}
	return false
}

func systemMenuAccessible(user *User, id string, records map[string]menuRecord) bool {
	if user == nil || user.Disabled {
		return false
	}
	page, exists := records[id]
	if !exists || !page.System || page.Page == "" {
		return false
	}
	if user.MenuIDs != nil && !HasPermission(user, "*") && !slices.Contains(user.MenuIDs, id) {
		return false
	}
	if !hasAnyMenuCapability(user, menuPermissions(id)) {
		return false
	}
	return systemMenuStateAllows(user, id, records)
}

func systemMenuStateAllows(user *User, id string, records map[string]menuRecord) bool {
	seen := map[string]bool{}
	for id != "" {
		menu, exists := records[id]
		if !exists || !menu.System || seen[id] || len(seen) >= 64 || !menu.Enabled || !roleRestrictionAllows(user, menu.RoleIDs) {
			return false
		}
		seen[id] = true
		id = menu.ParentID
	}
	return true
}

func hasAnyMenuCapability(user *User, permissions []string) bool {
	if len(permissions) == 0 {
		return true
	}
	for _, permission := range permissions {
		if HasPermission(user, permission) {
			return true
		}
	}
	return false
}

func filterSystemMenuGrants(user *User, records map[string]menuRecord) {
	filtered := make([]string, 0, len(user.MenuIDs))
	for _, id := range user.MenuIDs {
		switch {
		case strings.HasPrefix(id, "page:"):
			// Explicit operation grants (for example schema.manage) can exist
			// without the page's read capability. Visibility is checked separately.
			if systemMenuStateAllows(user, id, records) {
				filtered = append(filtered, id)
			}
		case id == "menu:*":
			filtered = append(filtered, id)
		case strings.HasPrefix(id, "menu:"):
			menuID := strings.TrimPrefix(id, "menu:")
			if menu, exists := records[menuID]; exists && !menu.System && menuAccessible(user, menuID, records) {
				filtered = append(filtered, id)
			}
		}
	}
	user.MenuIDs = filtered
}
