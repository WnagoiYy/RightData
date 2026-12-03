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
func systemMenuCatalog() []menuRecord {
	groups := []menuRecord{
		{ID: "group:admin", Name: "系统管理"},
		{ID: "group:config", Name: "配置管理"},
		{ID: "group:resources", Name: "资源管理"},
		{ID: "group:data-management", Name: "数据管理"},
		{ID: "group:logs", Name: "系统日志"},
	}
	for index := range groups {
		groups[index].MenuPolicy = MenuPolicy{Enabled: true, System: true, Order: (index + 2) * 100, RoleIDs: []string{}}
	}
	items := append([]menuRecord{}, groups...)
	for index, page := range permissionPages {
		items = append(items, menuRecord{ID: page.ID, Name: page.Name, MenuPolicy: MenuPolicy{
			Enabled: true, System: true, Page: strings.TrimPrefix(page.ID, "page:"),
			ParentID: page.ParentID, Order: (index + 1) * 10,
			RoleIDs: []string{},
		}})
	}
	return items
}

func systemMenuDefinition(id string) (menuRecord, bool) {
	for _, item := range systemMenuCatalog() {
		if item.ID == id {
			return item, true
		}
	}
	return menuRecord{}, false
}

func migrateSystemMenus(ctx context.Context, tx *sql.Tx, ownerID string) error {
	// Keep custom menus from the retired directory accessible at the root.
	if _, err := tx.ExecContext(ctx, `UPDATE configs
		SET body=CAST(json_merge_patch(body, '{"parentId":""}') AS VARCHAR),
		    version=version+1,updated_at=?
		WHERE kind='menu' AND NOT starts_with(id, 'page:')
		  AND json_extract_string(body, '$.parentId')='group:home'`, time.Now().UTC()); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM configs WHERE id='group:home' AND kind='menu'`); err != nil {
		return err
	}
	for _, item := range systemMenuCatalog() {
		body, err := json.Marshal(item.MenuPolicy)
		if err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO configs(id,kind,name,body,owner_id,version,updated_at) VALUES(?,'menu',?,?,?,1,?) ON CONFLICT(id) DO NOTHING`, item.ID, item.Name, string(body), ownerID, time.Now().UTC()); err != nil {
			return err
		}
		var kind, saved string
		if err = tx.QueryRowContext(ctx, `SELECT kind,body FROM configs WHERE id=?`, item.ID).Scan(&kind, &saved); err != nil {
			return err
		}
		if item.Page != "" && kind == "menu" {
			var policy MenuPolicy
			if err = json.Unmarshal([]byte(saved), &policy); err != nil {
				return err
			}
			if policy.ParentID == "group:home" || (item.ParentID == "" && policy.ParentID != "") {
				var fields map[string]json.RawMessage
				if err = json.Unmarshal([]byte(saved), &fields); err != nil {
					return err
				}
				fields["parentId"], err = json.Marshal(item.ParentID)
				if err != nil {
					return err
				}
				body, err = json.Marshal(fields)
				if err != nil {
					return err
				}
				saved = string(body)
				if _, err = tx.ExecContext(ctx, `UPDATE configs SET body=?,version=version+1,updated_at=? WHERE id=?`, saved, time.Now().UTC(), item.ID); err != nil {
					return err
				}
			}
		}
		if err = validateSystemMenuSave(item.ID, kind, json.RawMessage(saved)); err != nil {
			return err
		}
		if item.ID == "page:collector" || item.ID == "page:collector-log" {
			_, err = tx.ExecContext(ctx, `UPDATE configs SET name=? WHERE id=? AND name IN ('数据采集','采集日志','流程编排')`, item.Name, item.ID)
			if err != nil {
				return err
			}
		}
	}
	return nil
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

func filterSystemMenuGrants(ctx context.Context, queryer roleQueryer, user *User) error {
	records, err := menuRecordsWith(ctx, queryer)
	if err != nil {
		return err
	}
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
	return nil
}
