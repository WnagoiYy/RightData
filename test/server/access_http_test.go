package server_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"testing"

	"server/app"
)

func TestAgentMenuAuthorizationIsHiddenAndRevocable(t *testing.T) {
	_, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	roleURL := base + "/api/v1/configs/agent-test-role"
	createdRole := screenJSON(t, client, http.MethodPut, roleURL, admin.AccessToken, map[string]string{"Idempotency-Key": "agent-test-role"}, map[string]any{
		"kind": "role", "name": "Agent 测试角色", "version": 0,
		"body": map[string]any{"enabled": true, "permissions": []string{"*"}, "menuIds": []string{"page:overview"}},
	}, 200)
	var role app.SharedConfig
	if err := json.Unmarshal(createdRole.Data, &role); err != nil {
		t.Fatal(err)
	}
	httpJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, map[string]any{
		"username": "agent-role-user", "password": testAdminPassword, "roleIds": []string{role.ID},
	}, 200)
	reader := loginHTTP(t, client, base, "agent-role-user", testAdminPassword)
	check := func(want bool) {
		t.Helper()
		result := httpJSON(t, client, http.MethodGet, base+"/api/v1/menus", reader.AccessToken, nil, 200)
		var menus app.MenuListRes
		if err := json.Unmarshal(result.Data, &menus); err != nil {
			t.Fatal(err)
		}
		index := slices.IndexFunc(menus.SystemItems, func(item app.MenuItem) bool { return item.ID == "page:agent" })
		if (index != -1) != want || (index != -1 && !menus.SystemItems[index].Hidden) {
			t.Fatalf("unexpected agent menu (want hidden grant=%v): %s", want, result.Data)
		}
		httpJSON(t, client, http.MethodGet, base+"/api/v1/files", reader.AccessToken, nil, 403)
	}
	check(false)
	menuURL := base + "/api/v1/roles/" + role.ID + "/menus"
	grant := httpJSON(t, client, http.MethodPut, menuURL, admin.AccessToken, map[string]any{
		"version": role.Version, "menuIds": []string{"page:overview", "page:agent"},
	}, 200)
	if err := json.Unmarshal(grant.Data, &role); err != nil {
		t.Fatal(err)
	}
	check(true)
	httpJSON(t, client, http.MethodPut, menuURL, admin.AccessToken, map[string]any{
		"version": role.Version, "menuIds": []string{"page:overview"},
	}, 200)
	check(false)
}

func TestHTTPMenuAssignmentsEnforceAccessAndLiveRevocation(t *testing.T) {
	a, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	saveConfig := func(id, kind string, body any) app.SharedConfig {
		res := screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/"+id, admin.AccessToken, map[string]string{"Idempotency-Key": id}, map[string]any{"kind": kind, "name": id, "body": body, "version": 0}, 200)
		var cfg app.SharedConfig
		if err := json.Unmarshal(res.Data, &cfg); err != nil {
			t.Fatal(err)
		}
		return cfg
	}
	role := saveConfig("reader-role", "role", map[string]any{"enabled": true, "description": "preserve description", "permissions": []string{"docs.read", "resources.read"}, "menuIds": []string{}})
	assignmentRole := saveConfig("assignment-role", "role", map[string]any{"permissions": []string{}, "menuIds": []string{"page:user-roles", "page:data"}})
	for _, id := range []string{"one", "two"} {
		saveConfig("report-"+id, "report", map[string]any{"enabled": true})
		saveConfig("menu-"+id, "menu", map[string]any{"enabled": true, "resourceId": "report-" + id, "resourceKind": "report"})
	}
	created := httpJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, map[string]any{"username": "scoped-reader", "password": testAdminPassword, "permissions": []string{"*"}}, 200)
	var account app.User
	if err := json.Unmarshal(created.Data, &account); err != nil {
		t.Fatal(err)
	}
	rolesURL := base + "/api/v1/users/" + account.ID + "/roles"
	assigned := []string{role.ID, assignmentRole.ID}
	httpJSON(t, client, http.MethodPut, rolesURL, admin.AccessToken, map[string]any{"roleIds": assigned, "expectedRoleIds": []string{}}, 200)
	reader := loginHTTP(t, client, base, "scoped-reader", testAdminPassword)
	if app.HasPermission(reader.User, "docs.read") || !app.HasPermission(reader.User, "data.read") || !slices.Contains(reader.User.MenuIDs, "page:user-roles") {
		t.Fatalf("incorrect effective policy: %#v", reader.User)
	}
	target := httpJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, map[string]any{"username": "other-account", "password": testAdminPassword}, 200)
	var other app.User
	if err := json.Unmarshal(target.Data, &other); err != nil {
		t.Fatal(err)
	}
	httpJSON(t, client, http.MethodPut, base+"/api/v1/users/"+other.ID+"/roles", reader.AccessToken, map[string]any{"roleIds": []string{"role:administrator"}, "expectedRoleIds": []string{}}, 403)
	httpJSON(t, client, http.MethodPut, base+"/api/v1/users/"+admin.User.ID+"/roles", reader.AccessToken, map[string]any{"roleIds": []string{}, "expectedRoleIds": []string{"role:administrator"}}, 403)
	// An assigned user-role page can list accounts, but cannot edit accounts,
	// rewrite roles, or enter the separate menu-permissions workflow.
	httpJSON(t, client, http.MethodGet, base+"/api/v1/users", reader.AccessToken, nil, 200)
	httpJSON(t, client, http.MethodPut, base+"/api/v1/users/"+account.ID, reader.AccessToken, map[string]any{"permissions": []string{"*"}}, 403)
	httpJSON(t, client, http.MethodGet, base+"/api/v1/permission-menus", reader.AccessToken, nil, 403)
	httpJSON(t, client, http.MethodPut, base+"/api/v1/roles/reader-role/menus", reader.AccessToken, map[string]any{"menuIds": []string{"page:users"}, "version": role.Version}, 403)
	screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/reader-role", reader.AccessToken, map[string]string{"Idempotency-Key": "forbidden-rewrite"}, map[string]any{"kind": "role", "name": "reader-role", "version": role.Version, "body": map[string]any{"permissions": []string{"*"}}}, 403)
	httpJSON(t, client, http.MethodPut, rolesURL, reader.AccessToken, map[string]any{"roleIds": []string{}, "expectedRoleIds": assigned}, 409)
	menusURL := base + "/api/v1/roles/reader-role/menus"
	before := httpJSON(t, client, http.MethodGet, base+"/api/v1/auth/me", reader.AccessToken, nil, 200)
	changed := httpJSON(t, client, http.MethodPut, menusURL, admin.AccessToken, map[string]any{"menuIds": []string{"page:overview", "page:docs", "menu:menu-one"}, "version": role.Version}, 200)
	var updated app.SharedConfig
	if err := json.Unmarshal(changed.Data, &updated); err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	_ = json.Unmarshal(updated.Body, &body)
	if body["description"] != "preserve description" || body["enabled"] != true {
		t.Fatal("menu save replaced unrelated role fields")
	}
	httpJSON(t, client, http.MethodPut, menusURL, admin.AccessToken, map[string]any{"menuIds": []string{}, "version": role.Version}, 409)
	httpJSON(t, client, http.MethodPut, menusURL, admin.AccessToken, map[string]any{"menuIds": []string{"menu:missing"}, "version": updated.Version}, 400)
	after := httpJSON(t, client, http.MethodGet, base+"/api/v1/auth/me", reader.AccessToken, nil, 200)
	var oldMe, newMe app.MeRes
	_ = json.Unmarshal(before.Data, &oldMe)
	_ = json.Unmarshal(after.Data, &newMe)
	if oldMe.AuthzRevision == newMe.AuthzRevision || !app.HasPermission(newMe.User, "docs.read") || !slices.Contains(newMe.MenuIDs, "page:user-roles") {
		t.Fatalf("live update or multi-role union failed: %#v", newMe)
	}
	nav := httpJSON(t, client, http.MethodGet, base+"/api/v1/menus", reader.AccessToken, nil, 200)
	var menuList app.MenuListRes
	_ = json.Unmarshal(nav.Data, &menuList)
	if len(menuList.Items) != 1 || menuList.Items[0].ID != "menu-one" {
		t.Fatalf("unassigned resource leaked: %s", nav.Data)
	}
	overview := func(token string) app.OverviewRes {
		var result app.OverviewRes
		response := httpJSON(t, client, http.MethodGet, base+"/api/v1/overview", token, nil, 200)
		if err := json.Unmarshal(response.Data, &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	adminSnapshot := overview(admin.AccessToken)
	readerSnapshot := overview(reader.AccessToken)
	if !adminSnapshot.UpdatedAt.Equal(readerSnapshot.UpdatedAt) {
		t.Fatal("readers did not share the snapshot")
	}
	targets := func(snapshot app.OverviewRes) map[string]string {
		out := map[string]string{}
		for _, item := range snapshot.Items {
			out[item.Name] = item.MenuID
		}
		return out
	}
	if targets(adminSnapshot)["report-two"] != "menu-two" || targets(readerSnapshot)["report-one"] != "menu-one" || targets(readerSnapshot)["report-two"] != "" {
		t.Fatal("overview menu grants were not isolated")
	}
	httpJSON(t, client, http.MethodGet, base+"/api/v1/resources/report-one", reader.AccessToken, nil, 200)
	httpJSON(t, client, http.MethodGet, base+"/api/v1/resources/report-two", reader.AccessToken, nil, 403)
	httpJSON(t, client, http.MethodPut, menusURL, admin.AccessToken, map[string]any{"menuIds": []string{"page:overview"}, "version": updated.Version}, 200)
	if targets(overview(reader.AccessToken))["report-one"] != "" {
		t.Fatal("overview retained revoked link")
	}
	var views int
	if err := a.DB.QueryRow("SELECT count(*) FROM rdlog.main.audit WHERE category='resource' AND action='view_report' AND actor_id=? AND outcome='ok'", account.ID).Scan(&views); err != nil || views != 1 {
		t.Fatalf("logged report views %d: %v", views, err)
	}
	httpJSON(t, client, http.MethodGet, base+"/api/v1/resources/report-one", reader.AccessToken, nil, 403)
	httpJSON(t, client, http.MethodPost, base+"/api/v1/auth/document-ticket", reader.AccessToken, nil, 403)
	// Obsolete account grants are ignored and role updates preserve disabled state.
	httpJSON(t, client, http.MethodPut, base+"/api/v1/users/"+account.ID, admin.AccessToken, map[string]any{"permissions": []string{"*"}, "disabled": true}, 200)
	httpJSON(t, client, http.MethodPut, rolesURL, admin.AccessToken, map[string]any{"roleIds": []string{role.ID}, "expectedRoleIds": []string{}}, 409)
	httpJSON(t, client, http.MethodPut, rolesURL, admin.AccessToken, map[string]any{"roleIds": []string{}, "expectedRoleIds": assigned}, 200)
	var permissions string
	var disabled bool
	if err := a.DB.QueryRowContext(testContext(t), "SELECT permissions,disabled FROM users WHERE id=?", account.ID).Scan(&permissions, &disabled); err != nil {
		t.Fatal(err)
	}
	if permissions != `[]` || !disabled {
		t.Fatalf("role update clobbered user: %s %v", permissions, disabled)
	}
}
