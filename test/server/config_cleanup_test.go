package server_test

import (
	"encoding/json"
	"testing"

	"server/app"
)

func TestConfigAccessMigrationAndCreator(t *testing.T) {
	dir := runtimeTempDir(t)
	a := openTestApp(t, dir)
	creator := persistedUser(t, a, "config-creator", "*")
	if _, err := a.DB.ExecContext(testContext(t), `UPDATE users SET nickname='创建者' WHERE id=?`, creator.ID); err != nil {
		t.Fatal(err)
	}
	controller := &app.ConfigController{App: a}
	saved, err := controller.Save(userContext(t, creator), &app.ConfigSaveReq{ID: "creator-query", Kind: "query", Name: "中文查询", Body: json.RawMessage(`{"datasetId":"sample","sql":"SELECT 1","permissions":["obsolete"]}`), IdempotencyKey: "creator-save"})
	if err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	if err = json.Unmarshal(saved.Body, &body); err != nil {
		t.Fatal(err)
	}
	if _, exists := body["permissions"]; exists {
		t.Fatal("save retained retired access field")
	}
	if saved.OwnerID != creator.ID || saved.OwnerName != "创建者" {
		t.Fatalf("wrong creator: %#v", saved)
	}
	editor := persistedUser(t, a, "config-editor", "*")
	updated, err := controller.Save(userContext(t, editor), &app.ConfigSaveReq{ID: saved.ID, Kind: saved.Kind, Name: "修改后的查询", Body: saved.Body, Version: saved.Version, IdempotencyKey: "editor-save"})
	if err != nil {
		t.Fatal(err)
	}
	if updated.OwnerID != creator.ID || updated.OwnerName != "创建者" {
		t.Fatal("editing replaced creator")
	}
	listed, err := controller.List(userContext(t, editor), &app.ConfigListReq{Kind: "query"})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, item := range listed.Items {
		if item.ID == saved.ID {
			found = item.OwnerName == "创建者"
		}
	}
	if !found {
		t.Fatal("list omitted creator name")
	}
	for _, kind := range []string{"report", "dashboard", "h5", "screen", "menu", "query", "role"} {
		insertResourceConfig(t, a, "legacy-"+kind, kind, kind, map[string]any{"enabled": true, "permissions": []string{"docs.read"}, "marker": "preserved"})
	}
	if err = a.Close(); err != nil {
		t.Fatal(err)
	}
	a = openTestApp(t, dir)
	for _, kind := range []string{"report", "dashboard", "h5", "screen", "menu", "query", "role"} {
		var raw string
		if err = a.DB.QueryRowContext(testContext(t), `SELECT body FROM configs WHERE id=?`, "legacy-"+kind).Scan(&raw); err != nil {
			t.Fatal(err)
		}
		body = nil
		if err = json.Unmarshal([]byte(raw), &body); err != nil {
			t.Fatal(err)
		}
		_, exists := body["permissions"]
		if exists != (kind == "role") || body["marker"] != "preserved" {
			t.Fatalf("bad %s migration: %s", kind, raw)
		}
	}
}
