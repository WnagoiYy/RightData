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
	catalog, err := c.List(reader, &app.CollaborationListReq{Kind: "menu-requests"})
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]app.RequestableMenu{}
	for _, m := range catalog.Menus {
		byID[m.ID] = m
	}
	leaf := byID["page:files"]
	if leaf.Directory || !leaf.System || leaf.Name != "文件管理" || leaf.Version < 1 || leaf.UpdatedAt.IsZero() || leaf.ConfigID != "page:files" || leaf.Order == 0 {
		t.Fatalf("bad menu metadata: %#v", leaf)
	}
	parent := byID[leaf.ParentID]
	if !parent.Directory || parent.ID != "group:resources" || parent.Name == "" {
		t.Fatalf("missing directory: %#v", parent)
	}
	if _, err := c.Save(reader, &app.CollaborationSaveReq{Kind: "menu-requests", Action: "create", Menu: parent.ID}); err == nil {
		t.Fatal("directory was requestable")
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
