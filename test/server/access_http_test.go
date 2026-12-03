package server_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"testing"

	"server/app"
)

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
	assignmentRole := saveConfig("assignment-role", "role", map[string]any{"permissions": []string{}, "menuIds": []string{"page:user-roles"}})
	for _, id := range []string{"one", "two"} {
		saveConfig("report-"+id, "report", map[string]any{"enabled": true})
		saveConfig("menu-"+id, "menu", map[string]any{"enabled": true, "resourceId": "report-" + id, "resourceKind": "report"})
	}
	created := httpJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, map[string]any{"username": "scoped-reader", "password": testAdminPassword, "permissions": []string{"data.read"}}, 200)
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
	changed := httpJSON(t, client, http.MethodPut, menusURL, admin.AccessToken, map[string]any{"menuIds": []string{"page:docs", "menu:menu-one"}, "version": role.Version}, 200)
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
	httpJSON(t, client, http.MethodGet, base+"/api/v1/resources/report-one", reader.AccessToken, nil, 200)
	httpJSON(t, client, http.MethodGet, base+"/api/v1/resources/report-two", reader.AccessToken, nil, 403)
	httpJSON(t, client, http.MethodPut, menusURL, admin.AccessToken, map[string]any{"menuIds": []string{}, "version": updated.Version}, 200)
	httpJSON(t, client, http.MethodGet, base+"/api/v1/resources/report-one", reader.AccessToken, nil, 403)
	httpJSON(t, client, http.MethodPost, base+"/api/v1/auth/document-ticket", reader.AccessToken, nil, 403)
	// Assignment updates preserve direct permissions and a disabled account.
	httpJSON(t, client, http.MethodPut, base+"/api/v1/users/"+account.ID, admin.AccessToken, map[string]any{"permissions": []string{"data.read"}, "disabled": true}, 200)
	httpJSON(t, client, http.MethodPut, rolesURL, admin.AccessToken, map[string]any{"roleIds": []string{role.ID}, "expectedRoleIds": []string{}}, 409)
	httpJSON(t, client, http.MethodPut, rolesURL, admin.AccessToken, map[string]any{"roleIds": []string{}, "expectedRoleIds": assigned}, 200)
	var permissions string
	var disabled bool
	if err := a.DB.QueryRowContext(testContext(t), "SELECT permissions,disabled FROM users WHERE id=?", account.ID).Scan(&permissions, &disabled); err != nil {
		t.Fatal(err)
	}
	if permissions != `["data.read"]` || !disabled {
		t.Fatalf("role update clobbered user: %s %v", permissions, disabled)
	}
}
