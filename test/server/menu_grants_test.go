package server_test

import (
	"encoding/json"
	"net/http"
	"server/app"
	"testing"
)

func TestMenuAloneAuthorizesSharedDataAndBoundResources(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	admin := persistedUser(t, a, "grants-admin", "*")
	ctx := userContext(t, admin)
	prepareBusinessDataset(t, a, "shared-sales")
	_, disableErr := (&app.ConfigController{App: a}).Save(ctx, &app.ConfigSaveReq{ID: "role:administrator", Kind: "role", Name: "管理员", Version: 1, Body: json.RawMessage(`{"enabled":false}`), IdempotencyKey: "disable-admin"})
	requireAPIError(t, disableErr, 409, "administrator_required")
	roleUser := func(id string, menus ...string) *app.User {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"menuIds": menus, "permissions": []string{"*", "datasets.password", "datasets.download"}})
		role, err := (&app.ConfigController{App: a}).Save(ctx, &app.ConfigSaveReq{ID: id + "-role", Name: id, Kind: "role", Body: body, IdempotencyKey: id + "-create"})
		if err != nil {
			t.Fatal(err)
		}
		var saved map[string]any
		if json.Unmarshal(role.Body, &saved) != nil || saved["permissions"] != nil {
			t.Fatalf("stored obsolete role permissions: %s", role.Body)
		}
		user, err := (&app.AuthController{App: a}).CreateUser(ctx, &app.SaveUserReq{Username: id, Password: testAdminPassword, RoleIDs: []string{role.ID}})
		if err != nil {
			t.Fatal(err)
		}
		if app.HasPermission(user, "*") || app.HasPermission(user, "system.manage") {
			t.Fatal("role gained administrative access")
		}
		return user
	}
	importer := roleUser("menu-import", "page:import")
	ic := userContext(t, importer)
	_, err := a.MutateSchema(ic, app.SchemaMutationRequest{DatasetID: "shared-sales", Table: "new_rows", Action: "create_table", IdempotencyKey: "menu-create-table", Fields: []app.FieldDefinition{{Name: "id", DataType: "BIGINT", PrimaryKey: true}}})
	if err != nil {
		t.Fatal(err)
	}
	requireJobSucceeded(t, createImportAndWait(t, a, importer, "menu-import-job", app.ImportJobSpec{
		DatasetID: "shared-sales", Table: "new_rows", Mode: "replace_all", UploadID: storeImportCSV(t, a, importer.ID, "id\n1\n2\n"),
	}))
	reader := roleUser("menu-query", "page:data")
	if !app.HasPermission(reader, "data.export") || app.HasPermission(reader, "schema.manage") || app.HasPermission(reader, "data.write") {
		t.Fatal(reader.Permissions)
	}
	result, err := a.Query(userContext(t, reader), app.QueryRequest{DatasetID: "shared-sales", Table: "new_rows", Fields: []string{"id"}})
	if err != nil || len(result.Rows) != 2 {
		t.Fatalf("imported rows: %v %v", result, err)
	}
	files := &app.FilesController{App: a}
	manager := roleUser("menu-ops", "page:databases")
	mc := userContext(t, manager)
	list, err := files.ListDataFiles(mc, &app.ListDataFilesReq{})
	if err != nil || len(list.Items) == 0 {
		t.Fatalf("no shared database: %v", err)
	}
	_, err = files.DataFilePassword(mc, &app.DataFilePasswordReq{ID: "shared-sales"})
	requireAPIError(t, err, 403, "forbidden")
	_, err = files.DownloadDataFile(mc, &app.DownloadDataFileReq{ID: "shared-sales"})
	requireAPIError(t, err, 403, "forbidden")
	insertResourceConfig(t, a, "shared-query", "query", "query", resourceQueryDefinition("shared-sales", []string{"id", "region"}))
	for _, kind := range []string{"report", "dashboard", "h5"} {
		t.Run(kind, func(t *testing.T) {
			id := "shared-" + kind
			insertResourceConfig(t, a, id, kind, id, app.ResourcePolicy{Enabled: true, DefinitionIDs: []string{"shared-query"}})
			insertResourceConfig(t, a, id+"-entry", "menu", id, map[string]any{"enabled": true, "resourceId": id, "resourceKind": kind, "roleIds": []string{"obsolete"}})
			viewer := roleUser("view-"+kind, "menu:"+id+"-entry")
			if app.HasPage(viewer, "data") || app.HasPermission(viewer, "config.read") || app.HasPermission(viewer, "data.write") {
				t.Fatal(viewer.Permissions)
			}
			req := &app.ResourceExecuteReq{ID: id, DefinitionID: "shared-query"}
			rc := &app.ResourceController{App: a}
			data, err := rc.Execute(userContext(t, viewer), req)
			if err != nil || len(data.Rows) != 2 {
				t.Fatalf("bound query failed: %v %v", data, err)
			}
			if _, err = rc.Execute(userContext(t, reader), req); err == nil {
				t.Fatal("unassigned resource available")
			}
		})
	}
}

func httpMenuRole(t *testing.T, client *http.Client, base, token, id string, menus ...string) []string {
	t.Helper()
	if len(menus) == 0 {
		return []string{}
	}
	roleID := "test-role-" + id
	screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/"+roleID, token, map[string]string{"Idempotency-Key": "create-" + roleID}, map[string]any{"kind": "role", "name": roleID, "body": map[string]any{"menuIds": menus}}, http.StatusOK)
	return []string{roleID}
}
