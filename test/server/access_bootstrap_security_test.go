package server_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"server/app"
)

func TestAccessBootstrapSecurityBoundaries(t *testing.T) {
	a, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)

	saveConfig := func(id, kind string, body any, version int64, key string, wantStatus int) screenEnvelope {
		t.Helper()
		return screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/"+id, admin.AccessToken,
			map[string]string{"Idempotency-Key": key},
			map[string]any{"kind": kind, "name": id, "body": body, "version": version}, wantStatus)
	}
	createRole := func(id string, menuIDs ...string) app.SharedConfig {
		t.Helper()
		envelope := saveConfig(id, "role", map[string]any{
			"enabled": true, "permissions": []string{}, "menuIds": menuIDs,
		}, 0, "create-"+id, http.StatusOK)
		var role app.SharedConfig
		if err := json.Unmarshal(envelope.Data, &role); err != nil || role.ID != id {
			t.Fatalf("invalid created role %s: %s: %v", id, envelope.Data, err)
		}
		return role
	}
	createRoleUser := func(username string, roleIDs ...string) app.SessionResult {
		t.Helper()
		envelope := screenJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, nil, map[string]any{
			"username": username, "password": screenAdminPassword, "permissions": []string{}, "roleIds": roleIDs,
		}, http.StatusOK)
		var user app.User
		if err := json.Unmarshal(envelope.Data, &user); err != nil || user.ID == "" {
			t.Fatalf("invalid created user %s: %s: %v", username, envelope.Data, err)
		}
		return screenLogin(t, client, base, username, screenAdminPassword)
	}
	readMe := func(token string) app.MeRes {
		t.Helper()
		envelope := screenJSON(t, client, http.MethodGet, base+"/api/v1/auth/me", token, nil, nil, http.StatusOK)
		var result app.MeRes
		if err := json.Unmarshal(envelope.Data, &result); err != nil || result.User == nil {
			t.Fatalf("invalid current-user response: %s: %v", envelope.Data, err)
		}
		return result
	}

	fakePage := saveConfig("fake-page-role", "role", map[string]any{
		"enabled": true, "permissions": []string{}, "menuIds": []string{"menu:page:users"},
	}, 0, "reject-fake-page-menu", http.StatusBadRequest)
	if fakePage.Code != "invalid_menus" {
		t.Fatalf("fake dynamic page menu returned %q, want invalid_menus", fakePage.Code)
	}

	dynamicMenuBody := map[string]any{"enabled": true}
	dynamicMenuEnvelope := saveConfig("temporary-dynamic-menu", "menu", dynamicMenuBody, 0, "create-temporary-dynamic-menu", http.StatusOK)
	var dynamicMenu app.SharedConfig
	if err := json.Unmarshal(dynamicMenuEnvelope.Data, &dynamicMenu); err != nil {
		t.Fatal(err)
	}
	dynamicRole := createRole("dynamic-menu-role", "menu:temporary-dynamic-menu")
	dynamicUser := createRoleUser("dynamic-menu-user", dynamicRole.ID)
	if current := readMe(dynamicUser.AccessToken); !app.HasPermission(current.User, "resources.read") {
		t.Fatalf("enabled dynamic menu did not contribute resources.read: %#v", current.User)
	}
	dynamicMenuBody["enabled"] = false
	saveConfig(dynamicMenu.ID, "menu", dynamicMenuBody, dynamicMenu.Version, "disable-temporary-dynamic-menu", http.StatusOK)
	if current := readMe(dynamicUser.AccessToken); app.HasPermission(current.User, "resources.read") {
		t.Fatalf("disabled dynamic menu left residual resources.read permission: %#v", current.User)
	}

	opsRole := createRole("business-ops-role", "page:databases")
	ops := createRoleUser("business-ops", opsRole.ID)
	httpJSON(t, client, http.MethodGet, base+"/api/v1/data-files/package/download", ops.AccessToken, nil, http.StatusForbidden)
	httpJSON(t, client, http.MethodPost, base+"/api/v1/data-files/package/restore", ops.AccessToken, map[string]any{}, http.StatusForbidden)

	exampleRole := createRole("example-screen-reader-role", "menu:example-menu-sales-pulse")
	exampleReader := createRoleUser("example-screen-reader", exampleRole.ID)
	exampleAccess := readMe(exampleReader.AccessToken)
	if !app.HasPermission(exampleAccess.User, "resources.read") || !app.HasPermission(exampleAccess.User, "data.read") {
		t.Fatalf("resource-only role did not derive read capabilities from its menu: %#v", exampleAccess.User)
	}
	if slices.Contains(exampleAccess.MenuIDs, "page:data") || !slices.Contains(exampleAccess.MenuIDs, "menu:example-menu-sales-pulse") {
		t.Fatalf("resource-only role received unexpected menus: %#v", exampleAccess.MenuIDs)
	}
	var personalGrants int
	if err := a.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM grants WHERE user_id=?`, exampleAccess.ID).Scan(&personalGrants); err != nil {
		t.Fatal(err)
	}
	if personalGrants != 0 {
		t.Fatalf("resource-only user has %d personal grants, want none", personalGrants)
	}
	resource := screenJSON(t, client, http.MethodGet, base+"/api/v1/resources/"+exampleSalesScreenID, exampleReader.AccessToken, nil, nil, http.StatusOK)
	if resource.Code != "ok" {
		t.Fatalf("resource-only role could not view its assigned screen: %#v", resource)
	}
	executed := screenJSON(t, client, http.MethodPost, base+"/api/v1/resources/"+exampleSalesScreenID+"/execute", exampleReader.AccessToken, nil,
		map[string]any{"definitionId": "example-query-sales-orders", "params": map[string]any{}}, http.StatusOK)
	var exampleRows app.QueryResult
	if err := json.Unmarshal(executed.Data, &exampleRows); err != nil {
		t.Fatal(err)
	}
	if exampleRows.Total != 120 || len(exampleRows.Rows) != 120 {
		t.Fatalf("resource-only role query returned total=%d rows=%d, want 120", exampleRows.Total, len(exampleRows.Rows))
	}
	httpJSON(t, client, http.MethodGet, base+"/api/v1/datasets", exampleReader.AccessToken, nil, http.StatusForbidden)
	httpJSON(t, client, http.MethodPost, base+"/api/v1/datasets/example/tables/sales/query", exampleReader.AccessToken, map[string]any{}, http.StatusForbidden)
	revokedExampleRole := screenJSON(t, client, http.MethodPut, base+"/api/v1/roles/"+exampleRole.ID+"/menus", admin.AccessToken, nil,
		map[string]any{"menuIds": []string{}, "version": exampleRole.Version}, http.StatusOK)
	if revokedExampleRole.Code != "ok" {
		t.Fatalf("revoking resource-only role menu failed: %#v", revokedExampleRole)
	}
	afterExampleRevocation := readMe(exampleReader.AccessToken)
	if afterExampleRevocation.AuthzRevision == exampleAccess.AuthzRevision || app.HasPermission(afterExampleRevocation.User, "data.read") || len(afterExampleRevocation.MenuIDs) != 0 {
		t.Fatalf("resource menu revocation did not update the same session: before=%#v after=%#v", exampleAccess, afterExampleRevocation)
	}
	deniedResource := screenJSON(t, client, http.MethodGet, base+"/api/v1/resources/"+exampleSalesScreenID, exampleReader.AccessToken, nil, nil, http.StatusForbidden)
	if deniedResource.Code != "forbidden" {
		t.Fatalf("revoked resource menu returned %q, want forbidden", deniedResource.Code)
	}

	reportsRole := createRole("reports-only-role", "page:reports")
	reportsUser := createRoleUser("reports-only-user", reportsRole.ID)
	if current := readMe(reportsUser.AccessToken); !app.HasPermission(current.User, "config.read") || !app.HasPermission(current.User, "config.write") {
		t.Fatalf("reports page did not contribute its configured capabilities: %#v", current.User)
	}
	queryDenied := screenJSON(t, client, http.MethodPost, base+"/api/v1/configs/missing-query/execute", reportsUser.AccessToken,
		nil, map[string]any{"params": map[string]any{}}, http.StatusForbidden)
	if queryDenied.Code != "forbidden" {
		t.Fatalf("reports-only query execution returned %q, want forbidden", queryDenied.Code)
	}

	screenInsertConfig(t, a, "role-managed-screen", "screen", "Role managed screen", map[string]any{
		"enabled": true, "permissions": []string{}, "definitionIds": []string{},
	})
	screenRole := createRole("screen-manager-role", "page:screen-resources")
	screenManager := createRoleUser("role-screen-manager", screenRole.ID)
	if !app.HasPermission(screenManager.User, "config.write") {
		t.Fatalf("screen manager did not receive config.write only through its role: %#v", screenManager.User)
	}

	bundle100, _ := screenValidBundle(t, "role-managed-screen", "1.0.0", []byte("<html>version 1</html>"))
	bundle200, _ := screenValidBundle(t, "role-managed-screen", "2.0.0", []byte("<html>version 2</html>"))
	screenUpload(t, client, base, screenManager.AccessToken, "role-managed-screen", bundle100, http.StatusOK)
	screenUpload(t, client, base, screenManager.AccessToken, "role-managed-screen", bundle200, http.StatusOK)
	screenAssertDownloadForbidden(t, client, base, reportsUser.AccessToken, "role-managed-screen", "1.0.0")

	published100 := screenJSON(t, client, http.MethodPost, base+"/api/v1/screens/role-managed-screen/publish", screenManager.AccessToken,
		map[string]string{"Idempotency-Key": "role-manager-publish-100"},
		map[string]any{"version": "1.0.0", "expectedRevision": 0}, http.StatusOK)
	var publication app.ScreenPublication
	if err := json.Unmarshal(published100.Data, &publication); err != nil || publication.PublishedVersion == nil || publication.PublishedVersion.Version != "1.0.0" {
		t.Fatalf("role-only screen manager could not publish: %s: %v", published100.Data, err)
	}
	published200 := screenJSON(t, client, http.MethodPost, base+"/api/v1/screens/role-managed-screen/publish", screenManager.AccessToken,
		map[string]string{"Idempotency-Key": "role-manager-publish-200"},
		map[string]any{"version": "2.0.0", "expectedRevision": 1}, http.StatusOK)
	if err := json.Unmarshal(published200.Data, &publication); err != nil || publication.PublishedVersion == nil || publication.PublishedVersion.Version != "2.0.0" {
		t.Fatalf("role-only screen manager could not republish: %s: %v", published200.Data, err)
	}
	screenAssertDownloadForbidden(t, client, base, reportsUser.AccessToken, "role-managed-screen", "1.0.0")

	managerDownload := screenDownload(t, client, base, screenManager.AccessToken, "role-managed-screen", "1.0.0", nil, http.StatusOK)
	if !bytes.Equal(managerDownload.Body, bundle100) {
		t.Fatal("role-only screen manager could not download a historical screen version")
	}
}

func screenAssertDownloadForbidden(t *testing.T, client *http.Client, base, token, screenID, version string) {
	t.Helper()
	response := screenDownload(t, client, base, token, screenID, version, nil, http.StatusForbidden)
	var envelope screenEnvelope
	if err := json.Unmarshal(response.Body, &envelope); err != nil || envelope.Code != "forbidden" {
		t.Fatalf("denied screen download returned invalid response: %s: %v", response.Body, err)
	}
}

func TestMenuPageScopesForFilesAndLogs(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))

	roleUser := func(roleID, userID, pageID string) *app.User {
		t.Helper()
		screenInsertConfig(t, a, roleID, "role", roleID, map[string]any{
			"enabled": true, "permissions": []string{}, "menuIds": []string{pageID},
		})
		persistedUser(t, a, userID)
		if _, err := a.DB.ExecContext(testContext(t), `INSERT INTO user_roles(user_id,role_id) VALUES(?,?)`, userID, roleID); err != nil {
			t.Fatal(err)
		}
		user, err := a.UserByID(testContext(t), userID)
		if err != nil {
			t.Fatalf("resolve %s: %v", userID, err)
		}
		return user
	}

	connectionsUser := roleUser("connections-page-role", "connections-page-user", "page:connections")
	prepareImportDataset(t, a, "connections-owned-db")
	if _, err := a.DB.ExecContext(testContext(t), `UPDATE data_files SET owner_id=? WHERE id=?`, connectionsUser.ID, "connections-owned-db"); err != nil {
		t.Fatal(err)
	}
	files := &app.FilesController{App: a}
	connectionsCtx := userContext(t, connectionsUser)
	for operation, err := range map[string]error{
		"create": func() error {
			_, err := files.CreateDataFile(connectionsCtx, &app.CreateDataFileReq{Name: "blocked.duckdb", Password: "blocked-password-at-least-12"})
			return err
		}(),
		"backup": func() error {
			_, err := files.BackupDataFile(connectionsCtx, &app.BackupDataFileReq{ID: "connections-owned-db", IdempotencyKey: "connections-page-backup"})
			return err
		}(),
		"delete": func() error {
			_, err := files.DeleteDataFile(connectionsCtx, &app.DeleteDataFileReq{ID: "connections-owned-db"})
			return err
		}(),
	} {
		if err == nil {
			t.Fatalf("connections page authorized data-file %s", operation)
		}
		requireAPIError(t, err, http.StatusForbidden, "forbidden")
	}
	listed, err := files.ListDataFiles(connectionsCtx, &app.ListDataFilesReq{})
	if err != nil || !slices.ContainsFunc(listed.Items, func(item app.DataFile) bool { return item.ID == "connections-owned-db" }) {
		t.Fatalf("connections page could not list its owned database: %#v err=%v", listed, err)
	}
	connection, err := files.CreateConnection(connectionsCtx, &app.CreateConnectionReq{FileID: "connections-owned-db", Name: "Owned database"})
	if err != nil || connection.FileID != "connections-owned-db" || connection.OwnerID != connectionsUser.ID {
		t.Fatalf("connections page could not register its owned database: %#v err=%v", connection, err)
	}

	accessLogUser := roleUser("access-log-page-role", "access-log-page-user", "page:access-log")
	logs := &app.ConfigController{App: a}
	accessLogCtx := userContext(t, accessLogUser)
	if _, err = logs.QueryLogs(accessLogCtx, &app.QueryLogsReq{}); err == nil {
		t.Fatal("access-log page authorized query-log access")
	} else {
		requireAPIError(t, err, http.StatusForbidden, "forbidden")
	}
	if _, err = logs.ListClientEvents(accessLogCtx, &app.ListClientEventsReq{}); err == nil {
		t.Fatal("access-log page authorized client-event access")
	} else {
		requireAPIError(t, err, http.StatusForbidden, "forbidden")
	}

	exportLogUser := roleUser("export-log-page-role", "export-log-page-user", "page:export-log")
	now := time.Now().UTC()
	clientEventRows := []struct {
		eventID, category, action, target string
	}{
		{"018f47d2-bb75-7b64-8f12-7bb36b975b70", "client_export", "file_generation", "export-target"},
		{"018f47d2-bb75-7b64-8f12-7bb36b975b71", "relay", "connect", "relay-target"},
	}
	for index, row := range clientEventRows {
		if _, err = a.DB.ExecContext(testContext(t), `INSERT INTO rdlog.main.client_events(actor_id,event_id,fingerprint,category,action,target_id,outcome,occurred_at,received_at,applied,audit_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
			exportLogUser.ID, row.eventID, "fingerprint-"+row.category, row.category, row.action, row.target, "success",
			now.Add(time.Duration(index)*time.Second).Format(time.RFC3339Nano), now.Add(time.Duration(index)*time.Second), true, "audit-"+row.category,
		); err != nil {
			t.Fatal(err)
		}
	}
	for index, action := range []string{"submit_import", "submit_export", "download"} {
		if _, err = a.DB.ExecContext(testContext(t), `INSERT INTO rdlog.main.audit(id,created_at,actor_id,category,action,target,outcome,duration_ms,request_id) VALUES(?,?,?,?,?,?,?,?,?)`,
			"job-audit-"+action, now.Add(time.Duration(index)*time.Second), exportLogUser.ID, "job", action, action+"-target", "success", 0, "request-"+action,
		); err != nil {
			t.Fatal(err)
		}
	}
	exportLogCtx := userContext(t, exportLogUser)
	events, err := logs.ListClientEvents(exportLogCtx, &app.ListClientEventsReq{})
	if err != nil || len(events.Items) != 1 || events.Items[0].Category != "client_export" {
		t.Fatalf("export-log page received events outside its scope: %#v err=%v", events, err)
	}
	audit, err := logs.Logs(exportLogCtx, &app.AuditReq{Category: "job"})
	if err != nil || len(audit.Items) != 2 {
		t.Fatalf("export-log page received unexpected job audit rows: %#v err=%v", audit, err)
	}
	for _, item := range audit.Items {
		if item.Category != "job" || item.Action != "submit_export" && item.Action != "download" {
			t.Fatalf("export-log page received non-export audit action: %#v", item)
		}
	}

	for _, permission := range []string{"schema.manage", "datasets.password", "datasets.download"} {
		userID := "direct-" + permission
		persistedUser(t, a, userID, permission)
		resolved, resolveErr := a.UserByID(testContext(t), userID)
		if resolveErr != nil || app.HasPermission(resolved, permission) {
			t.Fatalf("UserByID retained obsolete permission %s: %#v err=%v", permission, resolved, resolveErr)
		}
	}
}

func TestPermissionMenuCatalogSeparatesSystemGroups(t *testing.T) {
	a, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)

	createRole := func(id string, menuIDs []string) app.SharedConfig {
		t.Helper()
		envelope := screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/"+id, admin.AccessToken,
			map[string]string{"Idempotency-Key": "create-" + id},
			map[string]any{
				"kind": "role", "name": id, "version": 0,
				"body": map[string]any{"enabled": true, "permissions": []string{}, "menuIds": menuIDs},
			}, http.StatusOK)
		var role app.SharedConfig
		if err := json.Unmarshal(envelope.Data, &role); err != nil || role.ID != id {
			t.Fatalf("invalid created role %s: %s: %v", id, envelope.Data, err)
		}
		return role
	}

	accessRole := createRole("permission-catalog-role", []string{"page:menu-permissions"})
	markerRole := createRole("permission-catalog-marker-role", []string{})

	var groupPolicy bootstrapMenuPolicy
	groupConfig := bootstrapConfig(t, a, "group:config", &groupPolicy)
	groupPolicy.Enabled = false
	groupPolicy.RoleIDs = []string{markerRole.ID}
	updatedGroup := screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/group:config", admin.AccessToken,
		map[string]string{"Idempotency-Key": "customize-permission-catalog-group"},
		map[string]any{
			"kind": "menu", "name": "业务配置目录", "body": groupPolicy, "version": groupConfig.Version,
		}, http.StatusOK)
	if updatedGroup.Code != "ok" {
		t.Fatalf("updating system group returned %q, want ok", updatedGroup.Code)
	}

	userEnvelope := screenJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, nil,
		map[string]any{
			"username": "permission-catalog-user", "password": screenAdminPassword,
			"permissions": []string{}, "roleIds": []string{accessRole.ID},
		}, http.StatusOK)
	var user app.User
	if err := json.Unmarshal(userEnvelope.Data, &user); err != nil || user.ID == "" {
		t.Fatalf("invalid permission catalog user: %s: %v", userEnvelope.Data, err)
	}
	roleUser := screenLogin(t, client, base, user.Username, screenAdminPassword)

	catalogEnvelope := screenJSON(t, client, http.MethodGet, base+"/api/v1/permission-menus", roleUser.AccessToken, nil, nil, http.StatusOK)
	var catalog app.PermissionMenusRes
	if err := json.Unmarshal(catalogEnvelope.Data, &catalog); err != nil {
		t.Fatalf("decode permission menu catalog: %s: %v", catalogEnvelope.Data, err)
	}
	if len(catalog.Groups) != 6 {
		t.Fatalf("permission menu groups = %d, want 6: %#v", len(catalog.Groups), catalog.Groups)
	}
	var configGroup *app.PermissionMenu
	foundCollaboration := false
	for index := range catalog.Groups {
		if catalog.Groups[index].ID == "group:collaboration" {
			foundCollaboration = true
		}
		if catalog.Groups[index].ID == "group:home" {
			t.Fatal("permission menu groups still include the removed workbench")
		}
		if catalog.Groups[index].ID == "group:config" {
			configGroup = &catalog.Groups[index]
		}
	}
	if !foundCollaboration {
		t.Fatal("permission menu groups omitted group:collaboration")
	}
	if configGroup == nil {
		t.Fatalf("permission menu groups omitted group:config: %#v", catalog.Groups)
	}
	if configGroup.Name != "业务配置目录" || !configGroup.Disabled {
		t.Fatalf("permission menu group lost saved name or disabled state: %#v", configGroup)
	}
	if bytes.Contains(catalogEnvelope.Data, []byte(`"roleIds"`)) {
		t.Fatal("obsolete role filter still in menu catalog")
	}
	for _, item := range catalog.Items {
		if strings.HasPrefix(item.ID, "group:") {
			t.Fatalf("permission menu items contains system group: %#v", item)
		}
	}

	invalidSave := screenJSON(t, client, http.MethodPut, base+"/api/v1/roles/"+accessRole.ID+"/menus", roleUser.AccessToken, nil,
		map[string]any{"menuIds": []string{"group:config"}, "version": accessRole.Version}, http.StatusBadRequest)
	if invalidSave.Code != "invalid_menus" {
		t.Fatalf("saving a group as a role menu returned %q, want invalid_menus", invalidSave.Code)
	}
}
