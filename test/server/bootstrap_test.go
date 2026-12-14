package server_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"testing"

	"server/app"
)

const (
	exampleSalesScreenID       = "example-screen-sales-pulse"
	exampleFulfillmentScreenID = "example-screen-fulfillment-board"
)

type bootstrapRolePolicy struct {
	Enabled     *bool    `json:"enabled"`
	Permissions []string `json:"permissions"`
	MenuIDs     []string `json:"menuIds"`
}

type bootstrapMenuPolicy struct {
	System       bool     `json:"system"`
	Page         string   `json:"page"`
	Hidden       bool     `json:"hidden"`
	Enabled      bool     `json:"enabled"`
	Permissions  []string `json:"permissions"`
	RoleIDs      []string `json:"roleIds"`
	ParentID     string   `json:"parentId"`
	Order        int      `json:"order"`
	ResourceID   string   `json:"resourceId"`
	ResourceKind string   `json:"resourceKind"`
}

type bootstrapScreenList struct {
	Items []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"items"`
	DefaultScreenID *string `json:"defaultScreenId"`
	Version         int64   `json:"version"`
}

type bootstrapDefaultScreen struct {
	ScreenID string `json:"screenId"`
	Version  int64  `json:"version"`
}

func requireStringSet(t *testing.T, actual, expected []string) {
	t.Helper()
	actual = append([]string(nil), actual...)
	expected = append([]string(nil), expected...)
	sort.Strings(actual)
	sort.Strings(expected)
	if !slices.Equal(actual, expected) {
		t.Fatalf("string set = %v, want %v", actual, expected)
	}
}

func bootstrapConfig(t *testing.T, a *app.App, id string, target any) app.SharedConfig {
	t.Helper()
	var cfg app.SharedConfig
	var body string
	if err := a.DB.QueryRowContext(testContext(t),
		`SELECT id,kind,name,body,owner_id,version,updated_at FROM configs WHERE id=?`, id,
	).Scan(&cfg.ID, &cfg.Kind, &cfg.Name, &body, &cfg.OwnerID, &cfg.Version, &cfg.UpdatedAt); err != nil {
		t.Fatalf("read bootstrap config %s: %v", id, err)
	}
	cfg.Body = json.RawMessage(body)
	if target != nil {
		if err := json.Unmarshal(cfg.Body, target); err != nil {
			t.Fatalf("decode bootstrap config %s: %v", id, err)
		}
	}
	return cfg
}

func bootstrapIDs(items []app.MenuItem) []string {
	ids := make([]string, 0, len(items))
	for _, item := range items {
		ids = append(ids, item.ID)
	}
	return ids
}

func bootstrapPermissionIDs(items []app.PermissionMenu) []string {
	ids := make([]string, 0, len(items))
	for _, item := range items {
		ids = append(ids, item.ID)
	}
	return ids
}

func TestFreshInstanceBootstrapsAccountsRolesMenusAndScreens(t *testing.T) {
	a, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	response := screenJSON(t, client, http.MethodGet, base+"/api/v1/connections", admin.AccessToken, nil, nil, http.StatusOK)
	var connections app.ListConnectionsRes
	if err := json.Unmarshal(response.Data, &connections); err != nil {
		t.Fatal(err)
	}
	systemConnections := 0
	for _, conn := range connections.Items {
		if conn.FileID == "system" {
			systemConnections++
			if conn.Name != "系统数据" || conn.OwnerID != admin.User.ID {
				t.Fatalf("unexpected system connection: %#v", conn)
			}
		}
	}
	if systemConnections != 1 {
		t.Fatalf("expected one system connection, got %d", systemConnections)
	}
	testPassword, err := app.InitialTestPassword(a.Config.DataDir)
	if err != nil || len(testPassword) < 12 {
		t.Fatalf("read generated test credential: length=%d err=%v", len(testPassword), err)
	}
	testSession := screenLogin(t, client, base, "test", testPassword)

	if admin.User.DisplayName != "管理员" || !admin.User.Builtin {
		t.Fatalf("unexpected administrator profile: %#v", admin.User)
	}
	if testSession.User.DisplayName != "测试用户" || !testSession.User.Builtin {
		t.Fatalf("unexpected test profile: %#v", testSession.User)
	}
	requireStringSet(t, admin.User.DirectPermissions, []string{"*"})
	requireStringSet(t, admin.User.RoleIDs, []string{"role:administrator"})
	requireStringSet(t, testSession.User.DirectPermissions, []string{})
	requireStringSet(t, testSession.User.RoleIDs, []string{"role:user"})
	requireStringSet(t, testSession.User.Permissions, []string{"data.read", "resources.read"})
	requireStringSet(t, testSession.User.MenuIDs, []string{
		"menu:example-menu-fulfillment-board",
		"menu:example-menu-sales-pulse",
		"page:knowledge", "page:tasks", "page:feedback", "page:menu-requests",
		"page:data",
		"page:overview",
		"page:screens",
	})

	var administrator, ordinary bootstrapRolePolicy
	adminRole := bootstrapConfig(t, a, "role:administrator", &administrator)
	userRole := bootstrapConfig(t, a, "role:user", &ordinary)
	if adminRole.Kind != "role" || adminRole.Name != "管理员" || administrator.Enabled == nil || !*administrator.Enabled {
		t.Fatalf("unexpected administrator role: %#v %#v", adminRole, administrator)
	}
	if userRole.Kind != "role" || userRole.Name != "普通用户" || ordinary.Enabled == nil || !*ordinary.Enabled {
		t.Fatalf("unexpected ordinary role: %#v %#v", userRole, ordinary)
	}
	requireStringSet(t, administrator.Permissions, []string{"*"})
	for _, required := range []string{"page:overview", "page:screens", "page:data", "page:users", "page:screen-resources", "menu:example-menu-sales-pulse", "menu:example-menu-fulfillment-board"} {
		if !slices.Contains(administrator.MenuIDs, required) {
			t.Fatalf("administrator role is missing menu %s: %v", required, administrator.MenuIDs)
		}
	}
	requireStringSet(t, ordinary.Permissions, []string{"data.read", "resources.read"})
	requireStringSet(t, ordinary.MenuIDs, testSession.User.MenuIDs)

	var exampleState struct {
		FileID string `json:"fileId"`
		Status string `json:"status"`
	}
	var exampleRaw string
	if err = a.DB.QueryRowContext(testContext(t), `SELECT value FROM metadata WHERE key='example_dataset_v1'`).Scan(&exampleRaw); err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal([]byte(exampleRaw), &exampleState); err != nil || exampleState.FileID == "" || exampleState.Status != "ready" {
		t.Fatalf("unexpected example dataset receipt: %s err=%v", exampleRaw, err)
	}
	var grantCount int
	if err = a.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM grants`).Scan(&grantCount); err != nil {
		t.Fatal(err)
	}
	if grantCount != 0 {
		t.Fatalf("fresh bootstrap created %d personal data grants, want none", grantCount)
	}
	queryEnvelope := screenJSON(t, client, http.MethodPost, base+"/api/v1/datasets/"+exampleState.FileID+"/tables/sales_orders/query", testSession.AccessToken, nil,
		map[string]any{"fields": []string{"order_id", "status"}, "limit": 5}, http.StatusOK)
	var exampleRows app.QueryResult
	if err = json.Unmarshal(queryEnvelope.Data, &exampleRows); err != nil {
		t.Fatal(err)
	}
	if exampleRows.Total != 120 || len(exampleRows.Rows) != 5 {
		t.Fatalf("ordinary role query without personal grants returned total=%d rows=%d, want total=120 rows=5", exampleRows.Total, len(exampleRows.Rows))
	}
	queryConfig := bootstrapConfig(t, a, "example-query-sales-orders", nil)
	if queryConfig.Kind != "query" {
		t.Fatalf("unexpected example query config: %#v", queryConfig)
	}
	for _, expected := range []struct {
		id, resourceID string
	}{
		{"example-menu-sales-pulse", exampleSalesScreenID},
		{"example-menu-fulfillment-board", exampleFulfillmentScreenID},
	} {
		var dynamic bootstrapMenuPolicy
		cfg := bootstrapConfig(t, a, expected.id, &dynamic)
		if cfg.Kind != "menu" || !dynamic.Enabled || !dynamic.Hidden || dynamic.System || dynamic.ResourceKind != "screen" || dynamic.ResourceID != expected.resourceID {
			t.Fatalf("unexpected hidden example menu %s: %#v %#v", expected.id, cfg, dynamic)
		}
		requireStringSet(t, dynamic.RoleIDs, []string{})
	}

	var screensMenu bootstrapMenuPolicy
	screensMenuConfig := bootstrapConfig(t, a, "page:screens", &screensMenu)
	if screensMenuConfig.Kind != "menu" || !screensMenu.System || screensMenu.Page != "screens" || !screensMenu.Enabled || screensMenu.ParentID != "" {
		t.Fatalf("unexpected system screen menu: %#v %#v", screensMenuConfig, screensMenu)
	}
	requireStringSet(t, screensMenu.Permissions, []string{})
	var screenConfigMenu bootstrapMenuPolicy
	bootstrapConfig(t, a, "page:screen-resources", &screenConfigMenu)
	if screenConfigMenu.Page != "screen-resources" || screenConfigMenu.ParentID != "group:config" {
		t.Fatalf("screen configuration menu moved or changed identity: %#v", screenConfigMenu)
	}

	adminMenusEnvelope := screenJSON(t, client, http.MethodGet, base+"/api/v1/menus", admin.AccessToken, nil, nil, http.StatusOK)
	var adminMenus app.MenuListRes
	if err = json.Unmarshal(adminMenusEnvelope.Data, &adminMenus); err != nil {
		t.Fatal(err)
	}
	if len(adminMenus.Items) != 0 {
		t.Fatalf("hidden example menus leaked into dynamic navigation: %#v", adminMenus.Items)
	}
	for _, required := range []string{"group:config", "page:overview", "page:screens", "page:screen-resources", "page:system-settings"} {
		if !slices.Contains(bootstrapIDs(adminMenus.SystemItems), required) {
			t.Fatalf("administrator navigation is missing %s: %#v", required, adminMenus.SystemItems)
		}
	}
	for _, item := range adminMenus.SystemItems {
		if item.ID == "page:system-settings" && (!item.Hidden || item.Name != "系统设置") {
			t.Fatalf("expected settings to be available outside the sidebar: %#v", item)
		}
		if (item.ID == "page:overview" || item.ID == "page:screens") && item.ParentID != "" {
			t.Fatalf("expected a top-level menu: %#v", item)
		}
	}

	testMenusEnvelope := screenJSON(t, client, http.MethodGet, base+"/api/v1/menus", testSession.AccessToken, nil, nil, http.StatusOK)
	var testMenus app.MenuListRes
	if err = json.Unmarshal(testMenusEnvelope.Data, &testMenus); err != nil {
		t.Fatal(err)
	}
	if len(testMenus.Items) != 0 {
		t.Fatalf("hidden example menus leaked for ordinary user: %#v", testMenus.Items)
	}
	requireStringSet(t, bootstrapIDs(testMenus.SystemItems), []string{
		"group:collaboration", "page:knowledge", "page:tasks", "page:feedback", "page:menu-requests", "group:data-management", "page:data", "page:overview", "page:screens",
	})

	permissionEnvelope := screenJSON(t, client, http.MethodGet, base+"/api/v1/permission-menus", admin.AccessToken, nil, nil, http.StatusOK)
	var permissions app.PermissionMenusRes
	if err = json.Unmarshal(permissionEnvelope.Data, &permissions); err != nil {
		t.Fatal(err)
	}
	for _, required := range []string{"page:overview", "page:screens", "page:screen-resources", "menu:example-menu-sales-pulse", "menu:example-menu-fulfillment-board"} {
		if !slices.Contains(bootstrapPermissionIDs(permissions.Items), required) {
			t.Fatalf("permission catalog is missing %s: %#v", required, permissions.Items)
		}
	}

	screensEnvelope := screenJSON(t, client, http.MethodGet, base+"/api/v1/screens", testSession.AccessToken, nil, nil, http.StatusOK)
	var screens bootstrapScreenList
	if err = json.Unmarshal(screensEnvelope.Data, &screens); err != nil {
		t.Fatal(err)
	}
	if len(screens.Items) != 2 {
		t.Fatalf("initial screen list = %#v, want two examples", screens.Items)
	}
	requireStringSet(t, []string{screens.Items[0].ID, screens.Items[1].ID}, []string{exampleSalesScreenID, exampleFulfillmentScreenID})
	screenNames := map[string]string{}
	for _, screen := range screens.Items {
		screenNames[screen.ID] = screen.Name
	}
	if screenNames[exampleSalesScreenID] != "销售脉搏" || screenNames[exampleFulfillmentScreenID] != "履约作战板" {
		t.Fatalf("unexpected example screen names: %#v", screenNames)
	}
	if screens.DefaultScreenID == nil || *screens.DefaultScreenID != exampleSalesScreenID || screens.Version != 1 {
		t.Fatalf("unexpected initial screen selection: %#v", screens)
	}

	disabledRole := false
	ordinary.Enabled = &disabledRole
	screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/role:user", admin.AccessToken,
		map[string]string{"Idempotency-Key": "disable-bootstrap-user-role"},
		map[string]any{"kind": "role", "name": userRole.Name, "body": ordinary, "version": userRole.Version}, http.StatusOK)
	meEnvelope := screenJSON(t, client, http.MethodGet, base+"/api/v1/auth/me", testSession.AccessToken, nil, nil, http.StatusOK)
	var me app.MeRes
	if err = json.Unmarshal(meEnvelope.Data, &me); err != nil {
		t.Fatal(err)
	}
	requireStringSet(t, me.User.RoleIDs, []string{"role:user"})
	requireStringSet(t, me.User.Permissions, []string{})
	requireStringSet(t, me.User.MenuIDs, []string{})
	relogged := screenLogin(t, client, base, "test", testPassword)
	requireStringSet(t, relogged.User.RoleIDs, []string{"role:user"})
	requireStringSet(t, relogged.User.Permissions, []string{})
	requireStringSet(t, relogged.User.MenuIDs, []string{})
}

func TestSystemMenuEditingAndDefaultScreenCAS(t *testing.T) {
	a, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	testPassword, err := app.InitialTestPassword(a.Config.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	testSession := screenLogin(t, client, base, "test", testPassword)

	var policy bootstrapMenuPolicy
	menu := bootstrapConfig(t, a, "page:screens", &policy)
	policy.Order += 7
	policy.ParentID = ""
	updatedEnvelope := screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/page:screens", admin.AccessToken,
		map[string]string{"Idempotency-Key": "rename-system-screen-menu"},
		map[string]any{"kind": "menu", "name": "可视化大屏", "body": policy, "version": menu.Version}, http.StatusOK)
	var updated app.SharedConfig
	if err = json.Unmarshal(updatedEnvelope.Data, &updated); err != nil {
		t.Fatal(err)
	}
	if updated.Name != "可视化大屏" || updated.Version != menu.Version+1 {
		t.Fatalf("system menu edit was not persisted: %#v", updated)
	}

	menusEnvelope := screenJSON(t, client, http.MethodGet, base+"/api/v1/menus", admin.AccessToken, nil, nil, http.StatusOK)
	var menus app.MenuListRes
	if err = json.Unmarshal(menusEnvelope.Data, &menus); err != nil {
		t.Fatal(err)
	}
	foundNavigation := false
	for _, item := range menus.SystemItems {
		if item.ID == "page:screens" {
			foundNavigation = item.Name == "可视化大屏" && item.Order == policy.Order && item.ParentID == ""
		}
	}
	if !foundNavigation {
		t.Fatalf("edited system menu is absent from navigation: %#v", menus.SystemItems)
	}
	permissionEnvelope := screenJSON(t, client, http.MethodGet, base+"/api/v1/permission-menus", admin.AccessToken, nil, nil, http.StatusOK)
	var permissions app.PermissionMenusRes
	if err = json.Unmarshal(permissionEnvelope.Data, &permissions); err != nil {
		t.Fatal(err)
	}
	foundPermission := false
	for _, item := range permissions.Items {
		if item.ID == "page:screens" {
			foundPermission = item.Name == "可视化大屏" && item.ParentID == ""
		}
	}
	if !foundPermission {
		t.Fatalf("permission catalog did not use persisted system menu: %#v", permissions.Items)
	}

	tampered := policy
	tampered.Page = "users"
	rejected := screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/page:screens", admin.AccessToken,
		map[string]string{"Idempotency-Key": "tamper-system-screen-menu"},
		map[string]any{"kind": "menu", "name": "可视化大屏", "body": tampered, "version": updated.Version}, http.StatusBadRequest)
	if rejected.Code != "system_menu_identity" {
		t.Fatalf("unexpected system menu tamper response: %#v", rejected)
	}
	tampered = policy
	tampered.Permissions = []string{"obsolete.access"}
	cleaned := screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/page:screens", admin.AccessToken,
		map[string]string{"Idempotency-Key": "remove-system-screen-permission"},
		map[string]any{"kind": "menu", "name": "可视化大屏", "body": tampered, "version": updated.Version}, http.StatusOK)
	if err = json.Unmarshal(cleaned.Data, &updated); err != nil {
		t.Fatal(err)
	}
	var cleanedBody map[string]any
	if err = json.Unmarshal(updated.Body, &cleanedBody); err != nil {
		t.Fatal(err)
	}
	if _, exists := cleanedBody["permissions"]; exists {
		t.Fatal("retired config access was persisted")
	}
	rejected = screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/page:screens", admin.AccessToken,
		map[string]string{"Idempotency-Key": "change-system-screen-kind"},
		map[string]any{"kind": "report", "name": "可视化大屏", "body": map[string]any{"enabled": true}, "version": updated.Version}, http.StatusBadRequest)
	if rejected.Code != "system_menu_identity" {
		t.Fatalf("unexpected system menu kind response: %#v", rejected)
	}
	rejected = screenJSON(t, client, http.MethodDelete, base+"/api/v1/configs/page:screens?version="+strconv.FormatInt(updated.Version, 10), admin.AccessToken, nil, nil, http.StatusConflict)
	if rejected.Code != "system_menu_delete" {
		t.Fatalf("unexpected system menu delete response: %#v", rejected)
	}

	initialEnvelope := screenJSON(t, client, http.MethodGet, base+"/api/v1/screens", admin.AccessToken, nil, nil, http.StatusOK)
	var initial bootstrapScreenList
	if err = json.Unmarshal(initialEnvelope.Data, &initial); err != nil {
		t.Fatal(err)
	}
	if initial.Version < 1 {
		t.Fatalf("invalid default screen version: %#v", initial)
	}
	reserved := screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/system:screen-default", admin.AccessToken,
		map[string]string{"Idempotency-Key": "bypass-default-screen-endpoint"},
		map[string]any{"kind": "settings", "name": "默认大屏", "body": map[string]string{"screenId": exampleFulfillmentScreenID}, "version": initial.Version}, http.StatusConflict)
	if reserved.Code != "default_screen_endpoint" {
		t.Fatalf("generic config save bypassed default screen endpoint: %#v", reserved)
	}
	reserved = screenJSON(t, client, http.MethodDelete, base+"/api/v1/configs/system:screen-default?version="+strconv.FormatInt(initial.Version, 10), admin.AccessToken, nil, nil, http.StatusConflict)
	if reserved.Code != "default_screen_endpoint" {
		t.Fatalf("generic config delete bypassed default screen endpoint: %#v", reserved)
	}
	forbidden := screenJSON(t, client, http.MethodPut, base+"/api/v1/screens/default", testSession.AccessToken,
		map[string]string{"Idempotency-Key": "ordinary-user-default"}, map[string]any{"screenId": exampleFulfillmentScreenID, "version": initial.Version}, http.StatusForbidden)
	if forbidden.Code != "forbidden" {
		t.Fatalf("unexpected ordinary-user default response: %#v", forbidden)
	}
	missingKey := screenJSON(t, client, http.MethodPut, base+"/api/v1/screens/default", admin.AccessToken, nil,
		map[string]any{"screenId": exampleFulfillmentScreenID, "version": initial.Version}, http.StatusBadRequest)
	if missingKey.Code != "idempotency_required" {
		t.Fatalf("unexpected missing idempotency response: %#v", missingKey)
	}

	request := map[string]any{"screenId": exampleFulfillmentScreenID, "version": initial.Version}
	changedEnvelope := screenJSON(t, client, http.MethodPut, base+"/api/v1/screens/default", admin.AccessToken,
		map[string]string{"Idempotency-Key": "set-fulfillment-default"}, request, http.StatusOK)
	var changed bootstrapDefaultScreen
	if err = json.Unmarshal(changedEnvelope.Data, &changed); err != nil {
		t.Fatal(err)
	}
	if changed.ScreenID != exampleFulfillmentScreenID || changed.Version != initial.Version+1 {
		t.Fatalf("unexpected default screen update: %#v", changed)
	}
	replayedEnvelope := screenJSON(t, client, http.MethodPut, base+"/api/v1/screens/default", admin.AccessToken,
		map[string]string{"Idempotency-Key": "set-fulfillment-default"}, request, http.StatusOK)
	var replayed bootstrapDefaultScreen
	if err = json.Unmarshal(replayedEnvelope.Data, &replayed); err != nil || replayed != changed {
		t.Fatalf("default screen idempotency replay = %#v, want %#v, err=%v", replayed, changed, err)
	}
	stale := screenJSON(t, client, http.MethodPut, base+"/api/v1/screens/default", admin.AccessToken,
		map[string]string{"Idempotency-Key": "stale-default-screen"}, request, http.StatusConflict)
	if stale.Code != "version_conflict" {
		t.Fatalf("unexpected stale default response: %#v", stale)
	}

	var disabledBody map[string]any
	disabled := bootstrapConfig(t, a, exampleFulfillmentScreenID, &disabledBody)
	disabledBody["enabled"] = false
	screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/"+disabled.ID, admin.AccessToken,
		map[string]string{"Idempotency-Key": "disable-default-screen"},
		map[string]any{"kind": disabled.Kind, "name": disabled.Name, "body": disabledBody, "version": disabled.Version}, http.StatusOK)
	fallbackEnvelope := screenJSON(t, client, http.MethodGet, base+"/api/v1/screens", testSession.AccessToken, nil, nil, http.StatusOK)
	var fallback bootstrapScreenList
	if err = json.Unmarshal(fallbackEnvelope.Data, &fallback); err != nil {
		t.Fatal(err)
	}
	if len(fallback.Items) != 1 || fallback.Items[0].ID != exampleSalesScreenID || fallback.DefaultScreenID == nil || *fallback.DefaultScreenID != exampleSalesScreenID || fallback.Version != changed.Version {
		t.Fatalf("disabled configured default did not fall back to first visible screen: %#v", fallback)
	}
	screenAssertResourceDenied(t, client, base, testSession.AccessToken, disabled.ID)
	screenAssertDownloadDenied(t, client, base, testSession.AccessToken, disabled.ID, "1.0.0")
	screenAssertExecuteDenied(t, client, base, testSession.AccessToken, disabled.ID, "example-query-sales-orders")

	var lastBody map[string]any
	last := bootstrapConfig(t, a, exampleSalesScreenID, &lastBody)
	lastBody["enabled"] = false
	screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/"+last.ID, admin.AccessToken,
		map[string]string{"Idempotency-Key": "disable-last-screen"},
		map[string]any{"kind": last.Kind, "name": last.Name, "body": lastBody, "version": last.Version}, http.StatusOK)
	emptyEnvelope := screenJSON(t, client, http.MethodGet, base+"/api/v1/screens", testSession.AccessToken, nil, nil, http.StatusOK)
	var empty bootstrapScreenList
	if err = json.Unmarshal(emptyEnvelope.Data, &empty); err != nil {
		t.Fatal(err)
	}
	if empty.Items == nil || len(empty.Items) != 0 || empty.DefaultScreenID != nil || empty.Version != changed.Version {
		t.Fatalf("disabled final screen did not clear the catalog at the unchanged default-setting version: %#v", empty)
	}
	screenAssertResourceDenied(t, client, base, testSession.AccessToken, last.ID)
	screenAssertDownloadDenied(t, client, base, testSession.AccessToken, last.ID, "1.0.0")
	screenAssertExecuteDenied(t, client, base, testSession.AccessToken, last.ID, "example-query-sales-orders")
}

func TestExistingInstanceOnlyBackfillsMissingSystemMenus(t *testing.T) {
	screenSetDuckDBExtension(t)
	dir := runtimeTempDir(t)
	config := app.Config{DataDir: dir, AdminUsername: "admin", AdminPassword: testAdminPassword, TestPassword: "test-user-password-at-least-12", CookieSecure: false}
	a, err := app.Open(testContext(t), config)
	if err != nil {
		t.Fatal(err)
	}

	renames := map[string][2]string{
		"group:admin":          {"系统管理", "权限管理"},
		"group:config":         {"配置管理", "应用配置"},
		"group:resources":      {"资源管理", "资源中心"},
		"page:system-settings": {"系统配置", "系统设置"},
	}
	for id, names := range renames {
		if got := bootstrapConfig(t, a, id, nil).Name; got != names[1] {
			t.Fatalf("new instance %s = %q, want %q", id, got, names[1])
		}
		if _, err = a.DB.ExecContext(testContext(t), `UPDATE configs SET name=?,version=7 WHERE id=?`, names[0], id); err != nil {
			t.Fatal(err)
		}
	}
	var menu bootstrapMenuPolicy
	bootstrapConfig(t, a, "page:screens", &menu)
	menu.Enabled = false
	menu.ParentID = "group:resources"
	menu.Order = 777
	body, _ := json.Marshal(menu)
	if _, err = a.DB.ExecContext(testContext(t), `UPDATE configs SET name='保留的大屏入口',body=?,version=9 WHERE id='page:screens'`, string(body)); err != nil {
		t.Fatal(err)
	}
	if _, err = a.DB.ExecContext(testContext(t), `INSERT INTO configs(id,kind,name,body,owner_id,version,updated_at)
		SELECT 'group:home','menu','数据工作台','{"system":true,"enabled":true}',owner_id,1,updated_at
		FROM configs WHERE id='page:overview'`); err != nil {
		t.Fatal(err)
	}
	if _, err = a.DB.ExecContext(testContext(t), `UPDATE configs SET
		body=CAST(json_merge_patch(body, '{"parentId":"group:home"}') AS VARCHAR)
		WHERE id IN ('page:overview','page:data','example-menu-sales-pulse')`); err != nil {
		t.Fatal(err)
	}
	var initialTestID string
	if err = a.DB.QueryRowContext(testContext(t), `SELECT id FROM users WHERE username='test'`).Scan(&initialTestID); err != nil {
		t.Fatal(err)
	}
	if err = a.Close(); err != nil {
		t.Fatal(err)
	}

	restarted, err := app.Open(testContext(t), config)
	if err != nil {
		t.Fatal(err)
	}
	for id, names := range renames {
		got := bootstrapConfig(t, restarted, id, nil)
		if got.Name != names[1] || got.Version != 7 {
			t.Fatalf("migrated %s = %q v%d, want %q v7", id, got.Name, got.Version, names[1])
		}
	}
	if _, err = restarted.DB.ExecContext(testContext(t), `UPDATE configs SET name='业务配置' WHERE id='group:config'`); err != nil {
		t.Fatal(err)
	}
	var count int
	if err = restarted.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM users`).Scan(&count); err != nil || count != 2 {
		t.Fatalf("fresh restart changed bootstrap user count: count=%d err=%v", count, err)
	}
	if err = restarted.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM configs WHERE id='group:home'`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("retired menu group still exists: count=%d err=%v", count, err)
	}
	for id, parent := range map[string]string{"page:overview": "", "page:data": "group:data-management", "example-menu-sales-pulse": ""} {
		var migrated bootstrapMenuPolicy
		bootstrapConfig(t, restarted, id, &migrated)
		if migrated.ParentID != parent {
			t.Fatalf("incorrect parent after retiring group: %s = %q, want %q", id, migrated.ParentID, parent)
		}
	}
	if err = restarted.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM configs WHERE kind='role' AND id IN ('role:administrator','role:user')`).Scan(&count); err != nil || count != 2 {
		t.Fatalf("fresh restart changed bootstrap roles: count=%d err=%v", count, err)
	}
	if err = restarted.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM user_roles WHERE role_id IN ('role:administrator','role:user')`).Scan(&count); err != nil || count != 2 {
		t.Fatalf("fresh restart changed bootstrap assignments: count=%d err=%v", count, err)
	}
	if err = restarted.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM configs WHERE id IN ('example-query-sales-orders','example-screen-sales-pulse','example-screen-fulfillment-board','example-menu-sales-pulse','example-menu-fulfillment-board','system:screen-default')`).Scan(&count); err != nil || count != 6 {
		t.Fatalf("fresh restart changed example configs: count=%d err=%v", count, err)
	}
	if err = restarted.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM screen_publications WHERE screen_id IN ('example-screen-sales-pulse','example-screen-fulfillment-board')`).Scan(&count); err != nil || count != 2 {
		t.Fatalf("fresh restart changed example publications: count=%d err=%v", count, err)
	}
	var defaultSetting struct {
		ScreenID string `json:"screenId"`
	}
	defaultConfig := bootstrapConfig(t, restarted, "system:screen-default", &defaultSetting)
	if defaultConfig.Kind != "settings" || defaultConfig.Version != 1 || defaultSetting.ScreenID != exampleSalesScreenID {
		t.Fatalf("fresh restart changed default screen: %#v %#v", defaultConfig, defaultSetting)
	}
	var preserved bootstrapMenuPolicy
	preservedConfig := bootstrapConfig(t, restarted, "page:screens", &preserved)
	if preservedConfig.Name != "保留的大屏入口" || preservedConfig.Version != 10 || preserved.Enabled || preserved.ParentID != "" || preserved.Order != 777 {
		t.Fatalf("system menu customization was overwritten on fresh restart: %#v %#v", preservedConfig, preserved)
	}

	var testID, exampleRaw string
	if err = restarted.DB.QueryRowContext(testContext(t), `SELECT id FROM users WHERE username='test'`).Scan(&testID); err != nil {
		t.Fatal(err)
	}
	if testID != initialTestID {
		t.Fatalf("test user identity changed across restart: %s != %s", testID, initialTestID)
	}
	if err = restarted.DB.QueryRowContext(testContext(t), `SELECT value FROM metadata WHERE key='example_dataset_v1'`).Scan(&exampleRaw); err != nil {
		t.Fatal(err)
	}
	var example struct {
		FileID       string `json:"fileId"`
		ConnectionID string `json:"connectionId"`
	}
	if err = json.Unmarshal([]byte(exampleRaw), &example); err != nil {
		t.Fatal(err)
	}
	statements := []struct {
		query string
		args  []any
	}{
		{`DELETE FROM user_roles WHERE user_id=?`, []any{testID}},
		{`DELETE FROM grants WHERE user_id=?`, []any{testID}},
		{`DELETE FROM users WHERE id=?`, []any{testID}},
		{`DELETE FROM configs WHERE kind='role' OR id IN ('example-query-sales-orders','example-screen-sales-pulse','example-screen-fulfillment-board','example-menu-sales-pulse','example-menu-fulfillment-board','system:screen-default')`, nil},
		{`DELETE FROM screen_publications`, nil},
		{`DELETE FROM screen_versions`, nil},
		{`DELETE FROM connections WHERE id=?`, []any{example.ConnectionID}},
		{`DELETE FROM connections WHERE file_id='system'`, nil},
		{`DELETE FROM data_files WHERE id=?`, []any{example.FileID}},
		{`DELETE FROM configs WHERE id='page:data'`, nil},
	}
	for _, statement := range statements {
		if _, err = restarted.DB.ExecContext(testContext(t), statement.query, statement.args...); err != nil {
			t.Fatalf("prepare existing instance with %q: %v", statement.query, err)
		}
	}
	if err = restarted.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := app.Open(testContext(t), config)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if got := bootstrapConfig(t, reopened, "group:config", nil).Name; got != "业务配置" {
		t.Fatalf("customized group name was overwritten: %q", got)
	}
	if err = reopened.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM connections WHERE file_id='system'`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("removed system connection was recreated: count=%d err=%v", count, err)
	}
	if err = reopened.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM users WHERE username='test'`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("existing instance received test user: count=%d err=%v", count, err)
	}
	if err = reopened.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM configs WHERE kind='role'`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("existing instance received bootstrap roles: count=%d err=%v", count, err)
	}
	if err = reopened.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM data_files WHERE id=?`, example.FileID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("existing instance received example dataset again: count=%d err=%v", count, err)
	}
	if err = reopened.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM configs WHERE id IN ('example-query-sales-orders','example-screen-sales-pulse','example-screen-fulfillment-board','example-menu-sales-pulse','example-menu-fulfillment-board','system:screen-default')`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("existing instance received example configs again: count=%d err=%v", count, err)
	}

	preserved = bootstrapMenuPolicy{}
	preservedConfig = bootstrapConfig(t, reopened, "page:screens", &preserved)
	if preservedConfig.Name != "保留的大屏入口" || preservedConfig.Version != 10 || preserved.Enabled || preserved.ParentID != "" || preserved.Order != 777 {
		t.Fatalf("system menu customization was overwritten on restart: %#v %#v", preservedConfig, preserved)
	}
	var restored bootstrapMenuPolicy
	restoredConfig := bootstrapConfig(t, reopened, "page:data", &restored)
	if restoredConfig.Version != 1 || !restored.System || restored.Page != "data" || !restored.Enabled {
		t.Fatalf("missing system menu was not restored: %#v %#v", restoredConfig, restored)
	}
}

func TestBootstrapResumesAfterInitialFailure(t *testing.T) {
	screenSetDuckDBExtension(t)
	dir := runtimeTempDir(t)
	failedConfig := app.Config{
		DataDir: dir, AdminUsername: "admin", AdminPassword: testAdminPassword,
		TestPassword: "short", CookieSecure: false,
	}
	if failed, err := app.Open(testContext(t), failedConfig); err == nil {
		_ = failed.Close()
		t.Fatal("initialization accepted an invalid test-user credential")
	}

	recoveryPassword := "recovered-test-password-at-least-12"
	recoveredConfig := failedConfig
	recoveredConfig.TestPassword = recoveryPassword
	a, err := app.Open(testContext(t), recoveredConfig)
	if err != nil {
		t.Fatalf("resume initialization: %v", err)
	}
	defer a.Close()
	password, err := app.InitialTestPassword(dir)
	if err != nil || password != recoveryPassword {
		t.Fatalf("recovered credential = %q, want configured value, err=%v", password, err)
	}
	checks := []struct {
		query string
		want  int
		label string
	}{
		{`SELECT count(*) FROM users WHERE username IN ('admin','test')`, 2, "users"},
		{`SELECT count(*) FROM configs WHERE kind='role' AND id IN ('role:administrator','role:user')`, 2, "roles"},
		{`SELECT count(*) FROM user_roles WHERE role_id IN ('role:administrator','role:user')`, 2, "role assignments"},
		{`SELECT count(*) FROM data_files WHERE name='example.duckdb'`, 1, "example dataset"},
		{`SELECT count(*) FROM configs WHERE id IN ('example-query-sales-orders','example-screen-sales-pulse','example-screen-fulfillment-board','example-menu-sales-pulse','example-menu-fulfillment-board','system:screen-default')`, 6, "example configs"},
		{`SELECT count(*) FROM screen_versions WHERE screen_id IN ('example-screen-sales-pulse','example-screen-fulfillment-board')`, 2, "screen versions"},
		{`SELECT count(*) FROM screen_publications WHERE screen_id IN ('example-screen-sales-pulse','example-screen-fulfillment-board')`, 2, "screen publications"},
		{`SELECT count(*) FROM metadata WHERE key='initial_identity_v1'`, 1, "identity receipt"},
		{`SELECT count(*) FROM connections WHERE file_id='system' AND name='系统数据'`, 1, "system connection"},
	}
	for _, check := range checks {
		var count int
		if err = a.DB.QueryRowContext(testContext(t), check.query).Scan(&count); err != nil || count != check.want {
			t.Fatalf("recovered %s count=%d, want %d, err=%v", check.label, count, check.want, err)
		}
	}
}

func TestBootstrapAvoidsConfiguredAdminUsernameCollision(t *testing.T) {
	screenSetDuckDBExtension(t)
	dir := runtimeTempDir(t)
	a, err := app.Open(testContext(t), app.Config{
		DataDir: dir, AdminUsername: "test", AdminPassword: testAdminPassword,
		TestPassword: "test-user-password-at-least-12", CookieSecure: false,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	rows, err := a.DB.QueryContext(testContext(t), `SELECT username,nickname FROM users ORDER BY username`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	profiles := map[string]string{}
	for rows.Next() {
		var username, nickname string
		if err = rows.Scan(&username, &nickname); err != nil {
			t.Fatal(err)
		}
		profiles[username] = nickname
	}
	if err = rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(profiles) != 2 || profiles["test"] != "管理员" || profiles["test-user"] != "测试用户" {
		t.Fatalf("unexpected collision-safe bootstrap users: %#v", profiles)
	}
}
