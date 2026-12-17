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
	user := httpJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, map[string]any{"username": "apply-user", "password": testAdminPassword, "roleIds": httpMenuRole(t, client, base, admin.AccessToken, "apply", "page:menu-requests")}, 200)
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

func TestCollaborationPersonalMenuGrants(t *testing.T) {
	_, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	endpoint := base + "/api/v1/collaboration"
	create := func(username string) app.SessionResult {
		httpJSON(t, client, "POST", base+"/api/v1/users", admin.AccessToken, map[string]any{"username": username, "password": testAdminPassword, "roleIds": httpMenuRole(t, client, base, admin.AccessToken, username, "page:menu-requests")}, 200)
		return screenLogin(t, client, base, username, testAdminPassword)
	}
	a, b := create("grant-user-a"), create("grant-user-b")
	list := func(token string) app.CollaborationListRes {
		var result app.CollaborationListRes
		r := httpJSON(t, client, "GET", endpoint+"?kind=menu-requests", token, nil, 200)
		if e := json.Unmarshal(r.Data, &result); e != nil {
			t.Fatal(e)
		}
		return result
	}
	if list(a.AccessToken).Accounts != nil || list(admin.AccessToken).Accounts[b.User.ID] != "grant-user-b" {
		t.Fatal("account visibility")
	}
	save := func(token, menu string, users, expected []string, status int) {
		t.Helper()
		httpJSON(t, client, "POST", endpoint+"/menu-grants", token, map[string]any{"menu": menu, "users": users, "expected": expected}, status)
	}
	const menu = "page:files"
	empty := []string{}
	users := []string{a.User.ID, b.User.ID}
	save(a.AccessToken, menu, users, empty, 403)
	for _, id := range []string{"group:resources", "page:resource-series", "page:collaboration-settings", "page:agent", "menu:missing"} {
		save(admin.AccessToken, id, users, empty, 400)
	}
	save(admin.AccessToken, menu, []string{a.User.ID, "missing"}, empty, 400)
	if len(list(admin.AccessToken).Items) != 0 {
		t.Fatal("partial update")
	}
	r := httpJSON(t, client, "POST", endpoint, a.AccessToken, map[string]any{"kind": "menu-requests", "action": "create", "menu": menu, "content": "原申请"}, 200)
	var pending app.CollaborationItem
	if err := json.Unmarshal(r.Data, &pending); err != nil {
		t.Fatal(err)
	}
	save(admin.AccessToken, menu, users, empty, 409)
	save(admin.AccessToken, menu, users, []string{pending.ID + ":1"}, 200)
	items := list(admin.AccessToken).Items
	if len(items) != 2 {
		t.Fatal(items)
	}
	var expected []string
	for _, it := range items {
		if it.Status != "approved" || it.Reviewer != admin.User.ID || it.Review != "" || it.ReviewedAt == "" {
			t.Fatal(it)
		}
		if it.Owner == a.User.ID {
			if it.ID != pending.ID || it.Content != "原申请" || it.Version != 2 {
				t.Fatal(it)
			}
			expected = append(expected, it.ID+":2")
		} else {
			if it.Owner != b.User.ID || it.Content != "" || it.Version != 1 {
				t.Fatal(it)
			}
			expected = append(expected, it.ID+":1")
		}
	}
	visible := func(token, id string) bool {
		var ms app.MenuListRes
		response := httpJSON(t, client, "GET", base+"/api/v1/menus", token, nil, 200)
		if err := json.Unmarshal(response.Data, &ms); err != nil {
			t.Fatal(err)
		}
		for _, m := range ms.SystemItems {
			if m.ID == id {
				return true
			}
		}
		return false
	}
	if !visible(a.AccessToken, menu) || !visible(b.AccessToken, menu) {
		t.Fatal("grant not effective")
	}
	save(admin.AccessToken, menu, users, expected, 200)
	save(admin.AccessToken, menu, empty, expected, 200)
	if visible(a.AccessToken, menu) || visible(b.AccessToken, menu) {
		t.Fatal("not revoked")
	}
	save(admin.AccessToken, menu, users, expected, 409)
	for _, it := range list(admin.AccessToken).Items {
		if it.Status != "revoked" {
			t.Fatal(it)
		}
	}
}

func TestCollaborationReportGrantWithRole(t *testing.T) {
	_, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	saveConfig := func(id, kind string, body any) {
		screenJSON(t, client, "PUT", base+"/api/v1/configs/"+id, admin.AccessToken, map[string]string{"Idempotency-Key": id}, map[string]any{"kind": kind, "name": id, "version": 0, "body": body}, 200)
	}
	saveConfig("grant-report", "report", map[string]any{"enabled": true})
	saveConfig("grant-menu", "menu", map[string]any{"enabled": true, "resourceKind": "report", "resourceId": "grant-report"})
	saveConfig("grant-role", "role", map[string]any{"enabled": true, "permissions": []string{}, "menuIds": []string{"menu:grant-menu"}})
	httpJSON(t, client, "POST", base+"/api/v1/users", admin.AccessToken, map[string]any{"username": "report-reader", "password": testAdminPassword}, 200)
	reader := screenLogin(t, client, base, "report-reader", testAdminPassword)
	check := func(status int) {
		t.Helper()
		httpJSON(t, client, "GET", base+"/api/v1/resources/grant-report", reader.AccessToken, nil, status)
	}
	grants := base + "/api/v1/collaboration/menu-grants"
	check(403)
	httpJSON(t, client, "POST", grants, admin.AccessToken, map[string]any{"menu": "menu:grant-menu", "users": []string{reader.User.ID}, "expected": []string{}}, 200)
	check(200)
	httpJSON(t, client, "PUT", base+"/api/v1/users/"+reader.User.ID+"/roles", admin.AccessToken, map[string]any{"roleIds": []string{"grant-role"}, "expectedRoleIds": []string{}}, 200)
	var list app.CollaborationListRes
	res := httpJSON(t, client, "GET", base+"/api/v1/collaboration?kind=menu-requests", admin.AccessToken, nil, 200)
	if err := json.Unmarshal(res.Data, &list); err != nil || len(list.Items) != 1 {
		t.Fatal(err, list.Items)
	}
	httpJSON(t, client, "POST", grants, admin.AccessToken, map[string]any{"menu": "menu:grant-menu", "users": []string{}, "expected": []string{list.Items[0].ID + ":1"}}, 200)
	check(200)
	httpJSON(t, client, "PUT", base+"/api/v1/users/"+reader.User.ID+"/roles", admin.AccessToken, map[string]any{"roleIds": []string{}, "expectedRoleIds": []string{"grant-role"}}, 200)
	check(403)
}

func TestDocumentImages(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	var id string
	if err := a.DB.QueryRow("SELECT id FROM users WHERE username='admin'").Scan(&id); err != nil {
		t.Fatal(err)
	}
	admin := userContext(t, &app.User{ID: id, Permissions: []string{"*"}})
	other := userContext(t, &app.User{ID: "other", MenuIDs: []string{"page:knowledge"}})
	denied := userContext(t, &app.User{ID: "no-docs", MenuIDs: []string{"page:overview"}})
	c := app.CollaborationController{App: a}
	const key = "0123456789abcdef0123456789abcdef"
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
	r := &app.DocumentSaveReq{Action: "create", Title: "文档", Content: "![图片](rd-image/" + key + ")", Images: map[string]string{key: png}}
	doc, err := c.SaveDocument(admin, r)
	if err != nil {
		t.Fatal(err)
	}
	f := &app.CollaborationFileReq{Kind: "knowledge", ID: doc.ID, Stage: "image:" + key}
	if _, err := c.File(denied, f); err == nil {
		t.Fatal("unauthorized image read")
	}
	r.Images = nil
	if _, err := c.SaveDocument(admin, r); err == nil {
		t.Fatal("cross-document reference accepted")
	}
	r.Action, r.ID, r.Version = "edit", doc.ID, doc.Version
	r.Content = "修改后" + r.Content
	if _, err := c.SaveDocument(other, r); err == nil {
		t.Fatal("unauthorized edit")
	}
	if _, err = c.SaveDocument(admin, r); err != nil {
		t.Fatal(err)
	}
	r.Version++
	r.Content += "![错误图片](rd-image/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)"
	r.Images = map[string]string{"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": "ZmFrZQ=="}
	if _, err := c.SaveDocument(admin, r); err == nil {
		t.Fatal("invalid image accepted")
	}
	if saved, err := c.File(other, f); err != nil || saved.Data != png || saved.Mime != "image/png" {
		t.Fatal("valid image lost", err)
	}
	if _, err = c.Save(admin, &app.CollaborationSaveReq{Kind: "knowledge", Action: "edit", Title: r.Title, ID: doc.ID, Version: r.Version, Content: "无图"}); err != nil {
		t.Fatal(err)
	}
	var n int
	if err = a.DB.QueryRow("SELECT count(*) FROM rdattachments.main.document_images WHERE item_id=?", doc.ID).Scan(&n); err != nil || n != 0 {
		t.Fatal("obsolete attachment", n, err)
	}
}
