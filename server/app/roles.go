package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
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
	return resolveUserRolesWith(ctx, a.grantReads, user)
}

type roleQueryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func resolveUserRolesWith(ctx context.Context, queryer roleQueryer, user *User) error {
	return resolveRoles(ctx, queryer, []*User{user}, user.ID)
}

type assignedRole struct {
	id   string
	body string
}

const readAssignedRoles = `SELECT ur.user_id,c.id,c.body
	FROM user_roles ur JOIN configs c ON c.id=ur.role_id AND c.kind='role'
	WHERE (?='' OR ur.user_id=?) ORDER BY ur.user_id,c.id`

// An empty userID selects assignments for the complete user list.
func resolveRoles(ctx context.Context, queryer roleQueryer, users []*User, userID string) error {
	if len(users) == 0 {
		return nil
	}
	rows, err := queryer.QueryContext(ctx, readAssignedRoles, userID, userID)
	if err != nil {
		return err
	}
	defer rows.Close()
	assignments := make(map[string][]assignedRole)
	for rows.Next() {
		var id string
		var role assignedRole
		if err = rows.Scan(&id, &role.id, &role.body); err != nil {
			return err
		}
		assignments[id] = append(assignments[id], role)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if err = rows.Close(); err != nil {
		return err
	}
	approved, err := queryer.QueryContext(ctx, readApprovedMenus, userID, userID)
	if err != nil {
		return err
	}
	extra := map[string][]string{}
	for approved.Next() {
		var id, menu string
		if err := approved.Scan(&id, &menu); err != nil {
			approved.Close()
			return err
		}
		extra[id] = append(extra[id], menu)
	}
	if err := approved.Err(); err != nil {
		return err
	}
	approved.Close()
	// Wildcard and direct grants only need built-in page/group state here.
	// Explicit dynamic grants also depend on their saved ancestor chains.
	dynamic := false
	for _, user := range users {
		collectUserGrants(user, assignments[user.ID])
		for _, menu := range extra[user.ID] {
			if !slices.Contains(user.MenuIDs, menu) {
				user.MenuIDs = append(user.MenuIDs, menu)
			}
			for _, p := range menuPermissions(menu) {
				if !slices.Contains(user.Permissions, p) {
					user.Permissions = append(user.Permissions, p)
				}
			}
		}
		sort.Strings(user.MenuIDs)
		for _, id := range user.MenuIDs {
			if id != "menu:*" && strings.HasPrefix(id, "menu:") {
				dynamic = true
				break
			}
		}
	}
	records, err := readMenuRecords(ctx, queryer, !dynamic)
	if err != nil {
		return err
	}
	for _, user := range users {
		filterUserGrants(user, records)
	}
	return nil
}

func collectUserGrants(user *User, roles []assignedRole) {
	user.DirectPermissions = append([]string{}, user.Permissions...)
	user.RoleIDs = []string{}
	user.activeRoles = nil
	effective := map[string]bool{}
	menus := legacyMenuGrants(user.DirectPermissions)
	for _, permission := range user.DirectPermissions {
		effective[permission] = true
	}
	for _, assignment := range roles {
		user.RoleIDs = append(user.RoleIDs, assignment.id)
		var role rolePolicy
		if json.Unmarshal([]byte(assignment.body), &role) != nil || validatePermissions(role.Permissions) != nil || (role.Enabled != nil && !*role.Enabled) {
			continue
		}
		user.activeRoles = append(user.activeRoles, assignment.id)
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
	user.Permissions = []string{}
	for permission := range effective {
		user.Permissions = append(user.Permissions, permission)
	}
	user.MenuIDs = []string{}
	for id := range menus {
		user.MenuIDs = append(user.MenuIDs, id)
	}
	sort.Strings(user.MenuIDs)
}

func filterUserGrants(user *User, records map[string]menuRecord) {
	filterSystemMenuGrants(user, records)
	for _, id := range user.MenuIDs {
		if menuProvidesDataRead(id) {
			if !slices.Contains(user.Permissions, "data.read") {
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
