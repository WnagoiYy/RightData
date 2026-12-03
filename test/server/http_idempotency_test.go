package server_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"testing"
	"time"

	"server/app"
)

func TestHTTPHeaderIdempotencyAndAuthorizationRevision(t *testing.T) {
	base, client := startTestServer(t)
	client.Timeout = time.Minute
	session := loginHTTP(t, client, base, "admin", testAdminPassword)
	request := func(method, path, key string, body any, wantStatus int) httpEnvelope {
		t.Helper()
		encoded, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequest(method, base+path, bytes.NewReader(encoded))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+session.AccessToken)
		if key != "" {
			req.Header.Set("Idempotency-Key", key)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		raw, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != wantStatus {
			t.Fatalf("%s %s returned %d, want %d: %s", method, path, res.StatusCode, wantStatus, raw)
		}
		var result httpEnvelope
		if err = json.Unmarshal(raw, &result); err != nil {
			t.Fatalf("invalid JSON response: %s: %v", raw, err)
		}
		return result
	}
	created := request(http.MethodPost, "/api/v1/data-files", "", map[string]any{
		"name": "header-idempotency.duckdb", "password": "Header-test-database-key-2026",
	}, http.StatusOK)
	var dataFile app.DataFile
	if err := json.Unmarshal(created.Data, &dataFile); err != nil || dataFile.ID == "" {
		t.Fatalf("invalid created database: %s: %v", created.Data, err)
	}
	datasetPath := "/api/v1/datasets/" + dataFile.ID
	schema := map[string]any{
		"action": "create_table", "table": "header_rows",
		"fields": []app.FieldDefinition{{Name: "id", DataType: "BIGINT", PrimaryKey: true}, {Name: "name", DataType: "VARCHAR"}},
	}
	missing := request(http.MethodPost, datasetPath+"/schema:mutate", "", schema, http.StatusBadRequest)
	if missing.Code != "idempotency_required" {
		t.Fatalf("missing header returned unexpected error: %#v", missing)
	}
	firstSchema := request(http.MethodPost, datasetPath+"/schema:mutate", "schema-header-1", schema, http.StatusOK)
	secondSchema := request(http.MethodPost, datasetPath+"/schema:mutate", "schema-header-1", schema, http.StatusOK)
	if !bytes.Equal(firstSchema.Data, secondSchema.Data) {
		t.Fatalf("schema retry did not return original result: %s != %s", firstSchema.Data, secondSchema.Data)
	}
	mutation := map[string]any{"operations": []app.RecordMutation{{Action: "insert", Values: map[string]any{"id": "1", "name": "once"}}}}
	mutationPath := datasetPath + "/tables/header_rows/records:mutate"
	firstWrite := request(http.MethodPost, mutationPath, "write-header-1", mutation, http.StatusOK)
	secondWrite := request(http.MethodPost, mutationPath, "write-header-1", mutation, http.StatusOK)
	if !bytes.Equal(firstWrite.Data, secondWrite.Data) {
		t.Fatalf("write retry did not return original result: %s != %s", firstWrite.Data, secondWrite.Data)
	}
	conflicting := map[string]any{"operations": []app.RecordMutation{{Action: "insert", Values: map[string]any{"id": "2", "name": "twice"}}}}
	conflict := request(http.MethodPost, mutationPath, "write-header-1", conflicting, http.StatusConflict)
	if conflict.Code != "idempotency_conflict" {
		t.Fatalf("reused key returned unexpected error: %#v", conflict)
	}
	queried := request(http.MethodPost, datasetPath+"/tables/header_rows/query", "", map[string]any{}, http.StatusOK)
	var result app.QueryResult
	if err := json.Unmarshal(queried.Data, &result); err != nil {
		t.Fatal(err)
	}
	if result.Total != 1 || len(result.Rows) != 1 || result.Rows[0]["name"] != "once" {
		t.Fatalf("header retries changed stored data: %#v", result)
	}
	config := map[string]any{"kind": "settings", "name": "Header settings", "version": 0, "body": map[string]any{"theme": "light"}}
	firstConfig := request(http.MethodPut, "/api/v1/configs/header-settings", "config-header-1", config, http.StatusOK)
	secondConfig := request(http.MethodPut, "/api/v1/configs/header-settings", "config-header-1", config, http.StatusOK)
	if !bytes.Equal(firstConfig.Data, secondConfig.Data) {
		t.Fatalf("config retry did not return original version: %s != %s", firstConfig.Data, secondConfig.Data)
	}
	var saved app.SharedConfig
	if err := json.Unmarshal(secondConfig.Data, &saved); err != nil || saved.Version != 1 {
		t.Fatalf("invalid replayed config version: %s: %v", secondConfig.Data, err)
	}
	roleBody := map[string]any{
		"enabled":     true,
		"permissions": []string{"data.read", "data.export", "jobs.read"},
		"menuIds":     []string{"page:data"},
	}
	createdRole := request(http.MethodPut, "/api/v1/configs/revision-viewer-role", "revision-viewer-role-create", map[string]any{
		"kind": "role", "name": "Revision viewer", "version": 0, "body": roleBody,
	}, http.StatusOK)
	var viewerRole app.SharedConfig
	if err := json.Unmarshal(createdRole.Data, &viewerRole); err != nil || viewerRole.ID == "" {
		t.Fatalf("invalid viewer role: %s: %v", createdRole.Data, err)
	}
	createdViewer := request(http.MethodPost, "/api/v1/users", "", map[string]any{
		"username": "revision-viewer", "password": testAdminPassword, "roleIds": []string{viewerRole.ID},
	}, http.StatusOK)
	var viewer app.User
	if err := json.Unmarshal(createdViewer.Data, &viewer); err != nil || viewer.ID == "" {
		t.Fatalf("invalid viewer: %s: %v", createdViewer.Data, err)
	}
	viewerSession := loginHTTP(t, client, base, viewer.Username, testAdminPassword)
	assertMissingGrantRoute := func(method string, body io.Reader) {
		t.Helper()
		req, err := http.NewRequest(method, base+"/api/v1/users/"+viewer.ID+"/grants", body)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+session.AccessToken)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		raw, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != http.StatusNotFound {
			t.Fatalf("removed %s grants route returned %d, want 404: %s", method, res.StatusCode, raw)
		}
	}
	assertMissingGrantRoute(http.MethodGet, nil)
	assertMissingGrantRoute(http.MethodPut, bytes.NewBufferString(`{"datasetId":"ignored","table":"ignored"}`))
	readMe := func() app.MeRes {
		t.Helper()
		envelope := httpJSON(t, client, http.MethodGet, base+"/api/v1/auth/me", viewerSession.AccessToken, nil, http.StatusOK)
		var me app.MeRes
		if err := json.Unmarshal(envelope.Data, &me); err != nil || me.User == nil || me.ID != viewer.ID || me.Username != viewer.Username || me.Disabled || me.AuthzRevision == "" {
			t.Fatalf("incompatible or incomplete me response: %s: %v", envelope.Data, err)
		}
		return me
	}
	beforeRevocation := readMe()
	if !app.HasPermission(beforeRevocation.User, "data.read") || !app.HasPermission(beforeRevocation.User, "data.export") || !app.HasPermission(beforeRevocation.User, "jobs.read") || !slices.Contains(beforeRevocation.MenuIDs, "page:data") {
		t.Fatalf("viewer role did not provide the expected access: %#v", beforeRevocation)
	}
	readRows := func() int64 {
		t.Helper()
		envelope := httpJSON(t, client, http.MethodPost, base+datasetPath+"/tables/header_rows/query", viewerSession.AccessToken, map[string]any{}, http.StatusOK)
		var query app.QueryResult
		if err := json.Unmarshal(envelope.Data, &query); err != nil {
			t.Fatal(err)
		}
		return query.Total
	}
	if readRows() != 1 {
		t.Fatal("viewer could not read role-authorized data without a personal grant")
	}

	createdExport := httpJSON(t, client, http.MethodPost, base+"/api/v1/export-jobs", viewerSession.AccessToken, map[string]any{
		"datasetId": dataFile.ID, "table": "header_rows", "fields": []string{"id", "name"}, "idempotencyKey": "revision-export-before-revoke",
	}, http.StatusOK)
	var exportReceipt app.CreateExportJobRes
	if err := json.Unmarshal(createdExport.Data, &exportReceipt); err != nil || exportReceipt.JobID == "" {
		t.Fatalf("invalid export receipt: %s: %v", createdExport.Data, err)
	}
	deadline := time.Now().Add(15 * time.Second)
	var exportJob app.GetJobRes
	for time.Now().Before(deadline) {
		exportJob = readHTTPJob(t, client, base, viewerSession.AccessToken, exportReceipt.JobID)
		if exportJob.State == "succeeded" || exportJob.State == "failed" || exportJob.State == "canceled" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if exportJob.State != "succeeded" {
		t.Fatalf("export job ended in %q: %s", exportJob.State, exportJob.Error)
	}
	download := func(wantStatus int) (httpEnvelope, []byte) {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, base+"/api/v1/jobs/"+exportReceipt.JobID+"/download", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+viewerSession.AccessToken)
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		raw, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != wantStatus {
			t.Fatalf("download returned %d, want %d: %s", res.StatusCode, wantStatus, raw)
		}
		var envelope httpEnvelope
		if wantStatus >= http.StatusBadRequest {
			if err = json.Unmarshal(raw, &envelope); err != nil {
				t.Fatalf("invalid download error response: %s: %v", raw, err)
			}
		}
		return envelope, raw
	}
	if _, raw := download(http.StatusOK); len(raw) == 0 {
		t.Fatal("authorized export download was empty")
	}

	revokedRoleBody := map[string]any{
		"enabled":     true,
		"permissions": []string{"data.read", "jobs.read"},
		"menuIds":     []string{"page:data"},
	}
	revokedRoleEnvelope := request(http.MethodPut, "/api/v1/configs/revision-viewer-role", "revision-viewer-role-revoke-export", map[string]any{
		"kind": "role", "name": viewerRole.Name, "version": viewerRole.Version, "body": revokedRoleBody,
	}, http.StatusOK)
	var revokedRole app.SharedConfig
	if err := json.Unmarshal(revokedRoleEnvelope.Data, &revokedRole); err != nil {
		t.Fatal(err)
	}
	afterRevocation := readMe()
	if afterRevocation.AuthzRevision == beforeRevocation.AuthzRevision || app.HasPermission(afterRevocation.User, "data.export") || !app.HasPermission(afterRevocation.User, "data.read") || !app.HasPermission(afterRevocation.User, "jobs.read") {
		t.Fatalf("role export revocation did not update effective authorization: before=%#v after=%#v", beforeRevocation, afterRevocation)
	}
	deniedExport := httpJSON(t, client, http.MethodPost, base+"/api/v1/export-jobs", viewerSession.AccessToken, map[string]any{
		"datasetId": dataFile.ID, "table": "header_rows", "fields": []string{"id"}, "idempotencyKey": "revision-export-after-revoke",
	}, http.StatusForbidden)
	if deniedExport.Code != "forbidden" {
		t.Fatalf("new export after capability revocation returned %#v", deniedExport)
	}

	restoredRoleEnvelope := request(http.MethodPut, "/api/v1/configs/revision-viewer-role", "revision-viewer-role-restore-export", map[string]any{
		"kind": "role", "name": viewerRole.Name, "version": revokedRole.Version, "body": roleBody,
	}, http.StatusOK)
	var restoredRole app.SharedConfig
	if err := json.Unmarshal(restoredRoleEnvelope.Data, &restoredRole); err != nil || restoredRole.Version <= revokedRole.Version {
		t.Fatalf("invalid restored role: %s: %v", restoredRoleEnvelope.Data, err)
	}
	afterRestore := readMe()
	if afterRestore.AuthzRevision == afterRevocation.AuthzRevision || !app.HasPermission(afterRestore.User, "data.export") {
		t.Fatalf("restoring export capability did not advance authorization: %#v", afterRestore)
	}
	invalidated, _ := download(http.StatusForbidden)
	if invalidated.Code != "export_authorization_changed" {
		t.Fatalf("old export artifact survived authorization revision changes: %#v", invalidated)
	}
}
