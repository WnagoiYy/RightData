package server_test

import (
	"encoding/json"
	"server/app"
	"slices"
	"testing"
)

func TestRolesEnforceMenuAccessAndLiveRevocation(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	admin := persistedUser(t, a, "roles-admin", "*")
	ctx := userContext(t, admin)
	configs := &app.ConfigController{App: a}
	auth := &app.AuthController{App: a}
	save := &app.ConfigSaveReq{ID: "analyst-role", Kind: "role", Name: "分析员", Body: json.RawMessage(`{"enabled":true,"permissions":["resources.read","docs.read"]}`), IdempotencyKey: "role-create"}
	role, err := configs.Save(ctx, save)
	if err != nil {
		t.Fatal(err)
	}
	user, err := auth.CreateUser(ctx, &app.SaveUserReq{Username: "role-reader", Password: testAdminPassword, Permissions: []string{"data.read"}, RoleIDs: []string{role.ID}})
	if err != nil {
		t.Fatal(err)
	}
	if !app.HasPermission(user, "docs.read") || len(user.DirectPermissions) != 1 || len(user.RoleIDs) != 1 {
		t.Fatalf("role not resolved: %#v", user)
	}
	insertResourceConfig(t, a, "role-report", "report", "Report", app.ResourcePolicy{Enabled: true})
	insertResourceConfig(t, a, "role-menu", "menu", "Menu", app.MenuPolicy{Enabled: true, RoleIDs: []string{role.ID}, ResourceID: "role-report", ResourceKind: "report"})
	resources := &app.ResourceController{App: a}
	menus, err := resources.Menus(userContext(t, user), &app.MenuListReq{})
	if err != nil || len(menus.Items) != 1 {
		t.Fatalf("assigned menu unavailable: %#v %v", menus, err)
	}
	outsider := persistedUser(t, a, "role-outsider", "resources.read")
	checkListedRoles := func() {
		t.Helper()
		list, err := auth.Users(ctx, &app.UsersReq{})
		if err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{user.ID, outsider.ID} {
			single, err := a.UserByID(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			index := slices.IndexFunc(list.Items, func(item *app.User) bool { return item.ID == id })
			if index < 0 {
				t.Fatalf("user %s missing from list", id)
			}
			item := list.Items[index]
			if !slices.Equal(item.RoleIDs, single.RoleIDs) ||
				!slices.Equal(item.Permissions, single.Permissions) ||
				!slices.Equal(item.MenuIDs, single.MenuIDs) {
				t.Fatalf("incorrect batched authorization for user %s", id)
			}
		}
	}
	checkListedRoles()
	menus, err = resources.Menus(userContext(t, outsider), &app.MenuListReq{})
	if err != nil || len(menus.Items) != 0 {
		t.Fatalf("role menu leaked: %#v %v", menus, err)
	}
	_, err = resources.View(userContext(t, outsider), &app.ResourceViewReq{ID: "role-report"})
	requireAPIError(t, err, 403, "resource_forbidden")
	revision, err := a.AuthorizationRevision(ctx)
	if err != nil {
		t.Fatal(err)
	}
	save.Version = role.Version
	save.IdempotencyKey = "role-disable"
	save.Body = json.RawMessage(`{"enabled":false,"permissions":["resources.read","docs.read"]}`)
	role, err = configs.Save(ctx, save)
	if err != nil {
		t.Fatal(err)
	}
	current, err := a.UserByID(ctx, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if app.HasPermission(current, "docs.read") || !app.HasPermission(current, "data.read") {
		t.Fatalf("disabled role still effective: %#v", current)
	}
	checkListedRoles()
	nextRevision, _ := a.AuthorizationRevision(ctx)
	if revision == nextRevision {
		t.Fatal("role revocation did not invalidate authorization")
	}
	// Removing assignments leaves direct permissions intact and is atomic.
	_, err = auth.UpdateUser(ctx, &app.UpdateUserReq{ID: user.ID, Permissions: []string{"data.read"}, RoleIDs: []string{}})
	if err != nil {
		t.Fatal(err)
	}
	current, err = a.UserByID(ctx, user.ID)
	if err != nil || len(current.RoleIDs) != 0 {
		t.Fatalf("assignment not removed: %#v %v", current, err)
	}
	_, err = auth.UpdateUser(ctx, &app.UpdateUserReq{ID: user.ID, Permissions: []string{"*"}, RoleIDs: []string{"missing"}})
	requireAPIError(t, err, 400, "invalid_roles")
	current, _ = a.UserByID(ctx, user.ID)
	if app.HasPermission(current, "*") {
		t.Fatal("invalid assignment partially committed permissions")
	}
	_, err = configs.Delete(ctx, &app.ConfigDeleteReq{ID: role.ID, Version: role.Version})
	if err != nil {
		t.Fatal(err)
	}
}

func TestConfigWriterCannotGrantOrRewriteRoles(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	writer := persistedUser(t, a, "role-writer", "config.write", "config.read")
	admin := persistedUser(t, a, "role-manager", "users.manage")
	configs := &app.ConfigController{App: a}
	req := &app.ConfigSaveReq{ID: "restricted-role", Kind: "role", Name: "Role", Body: json.RawMessage(`{"permissions":["*"]}`), IdempotencyKey: "save-role"}
	_, err := configs.Save(userContext(t, writer), req)
	requireAPIError(t, err, 403, "forbidden")
	role, err := configs.Save(userContext(t, admin), req)
	if err != nil {
		t.Fatal(err)
	}
	listed, err := configs.List(userContext(t, admin), &app.ConfigListReq{Kind: "role"})
	if err != nil {
		t.Fatalf("manager cannot list roles: %#v %v", listed, err)
	}
	matches := 0
	for _, item := range listed.Items {
		if item.ID == role.ID {
			matches++
			if item.OwnerID != role.OwnerID || item.Version != role.Version {
				t.Fatalf("listed role differs from saved role: listed=%#v saved=%#v", item, role)
			}
		}
	}
	if matches != 1 {
		t.Fatalf("saved role appears %d times in role list: %#v", matches, listed.Items)
	}
	req.Kind = "query"
	req.Version = role.Version
	req.IdempotencyKey = "rewrite-role"
	_, err = configs.Save(userContext(t, writer), req)
	requireAPIError(t, err, 403, "forbidden")
	_, err = configs.Delete(userContext(t, writer), &app.ConfigDeleteReq{ID: role.ID, Version: role.Version})
	requireAPIError(t, err, 403, "forbidden")
}
