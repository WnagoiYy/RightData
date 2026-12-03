package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"sort"
	"strings"
)

type rolePolicy struct {
	Enabled     *bool    `json:"enabled"`
	Permissions []string `json:"permissions"`
	MenuIDs     []string `json:"menuIds"`
}

func validatePermissions(permissions []string) error {
	if len(permissions) > 100 {
		return Error(400, "invalid_permissions", "权限数量超限")
	}
	for _, permission := range permissions {
		if strings.TrimSpace(permission) != permission || permission == "" || len(permission) > 100 {
			return Error(400, "invalid_permissions", "权限标识无效")
		}
	}
	return nil
}

func (a *App) resolveUserRoles(ctx context.Context, user *User) error {
	return resolveUserRolesWith(ctx, a.DB, user)
}

type roleQueryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func resolveUserRolesWith(ctx context.Context, queryer roleQueryer, user *User) error {
	user.DirectPermissions = append([]string{}, user.Permissions...)
	user.RoleIDs = []string{}
	user.activeRoles = nil
	effective := map[string]bool{}
	menus := legacyMenuGrants(user.DirectPermissions)
	for _, permission := range user.DirectPermissions {
		effective[permission] = true
	}
	rows, err := queryer.QueryContext(ctx, `SELECT c.id,c.body FROM user_roles ur JOIN configs c ON c.id=ur.role_id AND c.kind='role' WHERE ur.user_id=? ORDER BY c.id`, user.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id, body string
		if err = rows.Scan(&id, &body); err != nil {
			return err
		}
		user.RoleIDs = append(user.RoleIDs, id)
		var role rolePolicy
		if json.Unmarshal([]byte(body), &role) != nil || validatePermissions(role.Permissions) != nil || (role.Enabled != nil && !*role.Enabled) {
			continue
		}
		user.activeRoles = append(user.activeRoles, id)
		for _, permission := range role.Permissions {
			effective[permission] = true
		}
		if role.MenuIDs == nil {
			for id := range legacyMenuGrants(role.Permissions) {
				menus[id] = true
			}
		} else {
			for _, id := range role.MenuIDs {
				menus[id] = true
				for _, permission := range menuPermissions(id) {
					effective[permission] = true
				}
			}
		}
	}
	if err = rows.Err(); err != nil {
		return err
	}
	rows.Close()
	user.Permissions = []string{}
	for permission := range effective {
		user.Permissions = append(user.Permissions, permission)
	}
	sort.Strings(user.Permissions)
	user.MenuIDs = []string{}
	for id := range menus {
		user.MenuIDs = append(user.MenuIDs, id)
	}
	sort.Strings(user.MenuIDs)
	if err = filterSystemMenuGrants(ctx, queryer, user); err != nil {
		return err
	}
	for _, id := range user.MenuIDs {
		if menuProvidesDataRead(id) {
			if !effective["data.read"] {
				user.Permissions = append(user.Permissions, "data.read")
			}
			break
		}
	}
	filtered := []string{}
	for _, permission := range user.Permissions {
		if permission == "*" || permissionMenuAllowed(user, permission) {
			filtered = append(filtered, permission)
		}
	}
	user.Permissions = filtered
	sort.Strings(user.Permissions)
	return nil
}

// A missing roleIds field preserves assignments for older clients.
func saveUserRoles(ctx context.Context, tx *sql.Tx, userID string, roleIDs []string) error {
	if roleIDs == nil {
		return nil
	}
	if len(roleIDs) > 100 {
		return Error(400, "invalid_roles", "角色数量超限")
	}
	seen := map[string]bool{}
	for _, id := range roleIDs {
		if id == "" || len(id) > 100 {
			return Error(400, "invalid_roles", "角色标识无效")
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		var count int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM configs WHERE id=? AND kind='role'`, id).Scan(&count); err != nil {
			return err
		}
		if count != 1 {
			return Error(400, "invalid_roles", "所选角色不存在，请刷新后重试")
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM user_roles WHERE user_id=?`, userID); err != nil {
		return err
	}
	for id := range seen {
		if _, err := tx.ExecContext(ctx, `INSERT INTO user_roles VALUES (?,?)`, userID, id); err != nil {
			return err
		}
	}
	return nil
}
