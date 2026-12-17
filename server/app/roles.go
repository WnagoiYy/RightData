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
	Enabled *bool    `json:"enabled"`
	MenuIDs []string `json:"menuIds"`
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
	// Explicit dynamic grants also depend on their saved ancestor chains.
	dynamic := false
	for _, user := range users {
		collectUserGrants(user, assignments[user.ID], extra[user.ID])
		for _, id := range user.MenuIDs {
			if strings.HasPrefix(id, "menu:") {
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

func collectUserGrants(user *User, roles []assignedRole, approved []string) {
	user.Permissions = nil
	user.RoleIDs = []string{}
	menus := map[string]bool{}
	for _, id := range approved {
		menus[id] = true
	}
	for _, assignment := range roles {
		user.RoleIDs = append(user.RoleIDs, assignment.id)
		var role rolePolicy
		if json.Unmarshal([]byte(assignment.body), &role) != nil || (role.Enabled != nil && !*role.Enabled) {
			continue
		}
		if assignment.id == "role:administrator" {
			user.Permissions = append(user.Permissions, "*")
		}
		for _, id := range role.MenuIDs {
			menus[id] = true
		}
	}
	user.MenuIDs = []string{}
	for id := range menus {
		user.MenuIDs = append(user.MenuIDs, id)
	}
	sort.Strings(user.MenuIDs)
}

func filterUserGrants(user *User, records map[string]menuRecord) {
	filterSystemMenuGrants(user, records)
	capabilities := map[string]bool{}
	for _, id := range user.MenuIDs {
		for _, p := range menuPermissions(id) {
			capabilities[p] = true
		}
	}
	if slices.Contains(user.Permissions, "*") {
		capabilities["*"] = true
	}
	user.Permissions = []string{}
	for p := range capabilities {
		user.Permissions = append(user.Permissions, p)
	}
	sort.Strings(user.Permissions)
}

// A missing roleIds field preserves assignments on partial updates.
func saveUserRoles(ctx context.Context, tx *sql.Tx, userID string, roleIDs []string) error {
	if roleIDs == nil {
		return nil
	}
	if len(roleIDs) > 100 {
		return Error(400, "invalid_roles", "角色数量超限")
	}
	if !HasPermission(CurrentUser(ctx), "*") {
		var admin bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM user_roles WHERE user_id=? AND role_id='role:administrator')", userID).Scan(&admin); err != nil {
			return err
		}
		if admin != slices.Contains(roleIDs, "role:administrator") {
			return Error(403, "forbidden", "仅管理员可变更管理员角色")
		}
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
