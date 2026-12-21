package server_test

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"os"
	"server/app"
	"testing"
)

func TestDatabaseMaintenanceHTTP(t *testing.T) {
	base, client := startTestServer(t)
	session := loginHTTP(t, client, base, "admin", testAdminPassword)
	token := session.AccessToken
	endpoint := base + "/api/v1/data-files"
	fields := map[string]string{"name": "maintenance.duckdb", "password": "test-database-maintenance"}
	created := httpJSON(t, client, "POST", endpoint, token, fields, 200)
	var file app.DataFile
	if json.Unmarshal(created.Data, &file) != nil || file.ID == "" || file.OwnerID == "" {
		t.Fatal("missing database registration")
	}
	original := endpoint + "/" + file.ID
	download := screenDo(t, client, "GET", original+"/download", token, nil, nil)
	if download.Status != 200 {
		t.Fatal(download.Status)
	}
	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	for key, value := range fields {
		if err := w.WriteField(key, value); err != nil {
			t.Fatal(err)
		}
	}
	part, err := w.CreateFormFile("file", file.Name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = part.Write(download.Body); err != nil {
		t.Fatal(err)
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	upload := screenDo(t, client, "POST", endpoint+"/upload", token, map[string]string{"Content-Type": w.FormDataContentType()}, &body)
	var envelope httpEnvelope
	var uploaded app.DataFile
	if upload.Status != 200 || json.Unmarshal(upload.Body, &envelope) != nil || json.Unmarshal(envelope.Data, &uploaded) != nil ||
		uploaded.ID == "" || uploaded.ID == file.ID || uploaded.OwnerID != session.User.ID {
		t.Fatalf("upload failed: %d %s", upload.Status, envelope.Message)
	}
	url := endpoint + "/" + uploaded.ID
	result := httpJSON(t, client, "POST", url+"/reclaim", token, map[string]any{}, 200)
	var sizes app.ReclaimDataFileRes
	if json.Unmarshal(result.Data, &sizes) != nil || sizes.BeforeBytes <= 0 || sizes.AfterBytes <= 0 {
		t.Fatal(string(result.Data))
	}
	httpJSON(t, client, "DELETE", url, token, nil, 200)
	httpJSON(t, client, "POST", url+"/reclaim", token, map[string]any{}, 404)
	httpJSON(t, client, "POST", original+"/reclaim", token, map[string]any{}, 200)
}

func TestDatabaseMaintenance(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	path := prepareBusinessDataset(t, a, "space")
	files := &app.FilesController{App: a}
	owner := userContext(t, &app.User{ID: "test-owner", Permissions: []string{"datasets.manage"}, MenuIDs: []string{"page:databases"}})
	reclaim := &app.ReclaimDataFileReq{ID: "space"}
	del := &app.DeleteDataFileReq{ID: "space"}
	for _, user := range []*app.User{editorAdmin(), {ID: "other", Permissions: []string{"datasets.manage"}}, {ID: "test-owner", Permissions: []string{"datasets.manage"}, MenuIDs: []string{"page:connections"}}} {
		ctx := userContext(t, user)
		_, err := files.ReclaimDataFile(ctx, reclaim)
		requireAPIError(t, err, 403, "forbidden")
		_, err = files.DeleteDataFile(ctx, del)
		requireAPIError(t, err, 403, "forbidden")
	}
	admin := userContext(t, editorAdmin())
	_, err := files.ReclaimDataFile(admin, &app.ReclaimDataFileReq{ID: "system"})
	requireAPIError(t, err, 409, "system_file_protected")
	_, err = files.DeleteDataFile(admin, &app.DeleteDataFileReq{ID: "system"})
	requireAPIError(t, err, 409, "system_file_protected")
	d, err := a.DatasetDB(owner, "space")
	if err != nil {
		t.Fatal(err)
	}
	d.Mu.Lock()
	_, busy := files.ReclaimDataFile(owner, reclaim)
	_, inUse := files.DeleteDataFile(owner, del)
	d.Mu.Unlock()
	requireAPIError(t, busy, 409, "file_in_use")
	requireAPIError(t, inUse, 409, "file_in_use")
	conn, err := files.CreateConnection(admin, &app.CreateConnectionReq{FileID: "space", Name: "linked"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = files.DeleteDataFile(owner, del)
	requireAPIError(t, err, 409, "file_in_use")
	for _, q := range []string{"create table trash as select i, md5(i::varchar) s from range(400000) t(i)", "CHECKPOINT db_space", "drop table trash"} {
		if _, err = d.DB.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	res, err := files.ReclaimDataFile(owner, reclaim)
	if err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("database %d -> %d bytes, including WAL: %+v", before.Size(), after.Size(), res)
	if after.Size() >= before.Size() || res.ReclaimedBytes <= 0 || res.ReclaimedBytes != res.BeforeBytes-res.AfterBytes {
		t.Fatal(res)
	}
	again, err := files.ReclaimDataFile(owner, reclaim)
	if err != nil || again.ReclaimedBytes != 0 {
		t.Fatal(again, err)
	}
	var n int
	if err = d.DB.QueryRow("select count(*) from sales").Scan(&n); err != nil || n != 2 {
		t.Fatal(n, err)
	}
	if _, err = files.DeleteConnection(admin, &app.DeleteConnectionReq{ID: conn.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err = files.DeleteDataFile(owner, del); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("file not removed", err)
	}
	_, err = files.DeleteDataFile(owner, del)
	requireAPIError(t, err, 404, "data_file_not_found")
}
