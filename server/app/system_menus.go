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
	for index, page := range permissionPages {
		items = append(items, menuRecord{ID: page.ID, Name: page.Name, MenuPolicy: MenuPolicy{
			Enabled: true, System: true, Page: strings.TrimPrefix(page.ID, "page:"),
			ParentID: page.ParentID, Order: (index + 1) * 10,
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
	// Rename only known defaults for each built-in ID. Keep customized labels.
	legacyNames := map[string][]string{
		"group:admin":          {"系统管理"},
		"group:config":         {"配置管理"},
		"group:resources":      {"资源管理"},
		"page:system-settings": {"系统配置"},
		"page:collector":       {"数据采集", "采集日志", "流程编排"},
		"page:collector-log":   {"数据采集", "采集日志", "流程编排"},
	}
	ids := make([]any, len(systemMenuCatalog))
	for i, item := range systemMenuCatalog {
		ids[i] = item.ID
	}
	rows, err := tx.QueryContext(ctx, `SELECT id,kind,name,body FROM configs WHERE id IN (SELECT unnest(?::VARCHAR[]))`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	type storedMenu struct{ kind, name, body string }
	existing := make(map[string]storedMenu, len(ids))
	for rows.Next() {
		var id string
		var value storedMenu
		if err = rows.Scan(&id, &value.kind, &value.name, &value.body); err != nil {
			return err
		}
		existing[id] = value
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if err = rows.Close(); err != nil {
		return err
	}
	var missing, names, bodies []any
	for _, item := range systemMenuCatalog {
		value, found := existing[item.ID]
		if !found {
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
			continue
		}
		kind, saved := value.kind, value.body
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
				body, err := json.Marshal(fields)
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
		if slices.Contains(legacyNames[item.ID], value.name) {
			_, err = tx.ExecContext(ctx, `UPDATE configs SET name=? WHERE id=?`, item.Name, item.ID)
			if err != nil {
				return err
			}
		}
	}
	// Upgrade only the unchanged built-in user role once. Preserve edited role selections.
	if slices.Contains(missing, "group:collaboration") {
		if _, err = tx.ExecContext(ctx, `UPDATE configs SET body=CAST(json_merge_patch(body,json_object('menuIds',list_concat(json_extract_string(body,'$.menuIds[*]'),['page:knowledge','page:tasks','page:feedback','page:menu-requests']))) AS VARCHAR),version=version+1,updated_at=?
  WHERE id='role:user' AND kind='role' AND version=1 AND list_sort(json_extract_string(body,'$.menuIds[*]'))=list_sort(['page:overview','page:screens','page:data','menu:example-menu-sales-pulse','menu:example-menu-fulfillment-board'])`, time.Now().UTC()); err != nil {
			return err
		}
	}
	if len(missing) == 0 {
		return nil
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO configs(id,kind,name,body,owner_id,version,updated_at)
		SELECT unnest(?::VARCHAR[]),'menu',unnest(?::VARCHAR[]),unnest(?::VARCHAR[]),?,1,?`,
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
