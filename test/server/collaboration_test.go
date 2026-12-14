package server_test

import (
	"context"
	"encoding/json"
	"net/http"
	"server/app"
	"testing"
)

func TestCollaboration(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	c := app.CollaborationController{App: a}
	var adminID, readerID string
	if err := a.DB.QueryRow("SELECT id FROM users WHERE username='admin'").Scan(&adminID); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.QueryRow("SELECT id FROM users WHERE id<>? LIMIT 1", adminID).Scan(&readerID); err != nil {
		t.Fatal(err)
	}
	admin := userContext(t, &app.User{ID: adminID, Permissions: []string{"*"}})
	reader := userContext(t, &app.User{ID: readerID, MenuIDs: []string{"page:tasks", "page:knowledge", "page:feedback", "page:menu-requests"}})
	save := func(ctx context.Context, r app.CollaborationSaveReq) *app.CollaborationItem {
		t.Helper()
		i, err := c.Save(ctx, &r)
		if err != nil {
			t.Fatal(err)
		}
		return i
	}
	doc := save(reader, app.CollaborationSaveReq{Kind: "knowledge", Action: "create", Title: "文档", Content: "# 标题", Category: "开发"})
	change := app.CollaborationSaveReq{Kind: "knowledge", ID: doc.ID, Version: 1, Action: "transfer", Assignee: adminID}
	if _, err := c.Save(admin, &change); err == nil {
		t.Fatal("admin edited another user's document")
	}
	save(reader, change)
	change.Action = "edit"
	change.Category = "测试"
	change.Title = "修改"
	change.Content = "更新"
	change.Version = 2
	if _, err := c.Save(reader, &change); err == nil {
		t.Fatal("old owner retained rights")
	}
	save(admin, change)
	if _, err := c.Save(admin, &change); err == nil {
		t.Fatal("stale update")
	}
	for _, kind := range []string{"tasks", "feedback"} {
		it := save(reader, app.CollaborationSaveReq{Kind: kind, Action: "create", Title: "需求", Content: "明细", Reviewer: adminID, File: "sample.txt", Data: "b2s="})
		if _, err := c.Save(reader, &app.CollaborationSaveReq{Kind: kind, Action: "approve", ID: it.ID, Version: 1, Assignee: readerID}); err == nil {
			t.Fatal("self approval")
		}
		other := userContext(t, &app.User{ID: "outside", MenuIDs: []string{"page:" + kind}})
		if _, err := c.File(other, &app.CollaborationFileReq{ID: it.ID, Kind: kind, Stage: "create"}); err == nil {
			t.Fatal("private attachment leaked")
		}
		if f, err := c.File(admin, &app.CollaborationFileReq{ID: it.ID, Kind: kind, Stage: "create"}); err != nil || f.Data != "b2s=" {
			t.Fatal(err)
		}
		actions := []string{"approve", "start", "complete"}
		if kind == "feedback" {
			actions = append(actions, "confirm", "resolve")
		}
		for _, action := range actions {
			if action == "confirm" {
				if _, err := c.Save(admin, &app.CollaborationSaveReq{Kind: kind, Action: "resolve", ID: it.ID, Version: it.Version, Note: "未确认"}); err == nil {
					t.Fatal("skipped confirmation")
				}
			}
			it = save(admin, app.CollaborationSaveReq{Kind: kind, Action: action, ID: it.ID, Version: it.Version, Note: "通过", Assignee: adminID})
		}
		if it.Status != "done" {
			t.Fatal(it)
		}
	}
}
func TestCollaborationMenuApproval(t *testing.T) {
	_, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	user := httpJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, map[string]any{"username": "apply-user", "password": testAdminPassword, "permissions": []string{"data.read"}}, 200)
	if len(user.Data) == 0 {
		t.Fatal("missing account")
	}
	reader := screenLogin(t, client, base, "apply-user", testAdminPassword)
	endpoint := base + "/api/v1/collaboration"
	canSee := func(want bool) {
		resp := httpJSON(t, client, http.MethodGet, base+"/api/v1/menus", reader.AccessToken, nil, 200)
		var m app.MenuListRes
		_ = json.Unmarshal(resp.Data, &m)
		for _, i := range m.SystemItems {
			if i.ID == "page:files" {
				if !want {
					t.Fatal("unexpected grant")
				}
				return
			}
		}
		if want {
			t.Fatal("missing grant")
		}
	}
	canSee(false)
	req := map[string]any{"kind": "menu-requests", "action": "create", "menu": "page:files"}
	r := httpJSON(t, client, http.MethodPost, endpoint, reader.AccessToken, req, 200)
	var item app.CollaborationItem
	_ = json.Unmarshal(r.Data, &item)
	httpJSON(t, client, http.MethodPost, endpoint, reader.AccessToken, req, 409)
	req = map[string]any{"kind": "menu-requests", "action": "approve", "id": item.ID, "version": 1}
	httpJSON(t, client, http.MethodPost, endpoint, reader.AccessToken, req, 403)
	httpJSON(t, client, http.MethodPost, endpoint, admin.AccessToken, req, 200)
	canSee(true)
	req["action"] = "revoke"
	req["version"] = 2
	httpJSON(t, client, http.MethodPost, endpoint, admin.AccessToken, req, 200)
	canSee(false)
}

func TestCollaborationRoleUpgrade(t *testing.T) {
	screenSetDuckDBExtension(t)
	config := app.Config{DataDir: runtimeTempDir(t), AdminUsername: "admin", AdminPassword: testAdminPassword, TestPassword: "test-user-password-at-least-12"}
	a, err := app.Open(testContext(t), config)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if a != nil {
			_ = a.Close()
		}
	}()
	original := []string{"page:overview", "page:screens", "page:data", "menu:example-menu-sales-pulse", "menu:example-menu-fulfillment-board"}
	for _, custom := range []bool{false, true} {
		ids := original
		if custom {
			ids = []string{"page:overview"}
		}
		raw, _ := json.Marshal(ids)
		if _, err = a.DB.Exec("DELETE FROM configs WHERE id IN ('group:collaboration','page:tasks','page:knowledge','page:feedback','page:menu-requests')"); err != nil {
			t.Fatal(err)
		}
		if _, err = a.DB.Exec("UPDATE configs SET version=1,body=CAST(json_merge_patch(body,json_object('menuIds',?::JSON)) AS VARCHAR) WHERE id='role:user'", string(raw)); err != nil {
			t.Fatal(err)
		}
		if err = a.Close(); err != nil {
			t.Fatal(err)
		}
		a, err = app.Open(testContext(t), config)
		if err != nil {
			t.Fatal(err)
		}
		var role bootstrapRolePolicy
		bootstrapConfig(t, a, "role:user", &role)
		if !custom {
			ids = append(ids, "page:knowledge", "page:tasks", "page:feedback", "page:menu-requests")
		}
		requireStringSet(t, role.MenuIDs, ids)
	}
}
