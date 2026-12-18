package server_test

import (
	"encoding/json"
	"fmt"
	"server/app"
	"testing"
)

func TestFolders(t *testing.T) {
	dir := runtimeTempDir(t)
	a := openTestApp(t, dir)
	var id string
	if err := a.DB.QueryRow("SELECT id FROM users WHERE username='admin'").Scan(&id); err != nil {
		t.Fatal(err)
	}
	ctx := userContext(t, &app.User{ID: id, Permissions: []string{"*"}})
	reader := userContext(t, &app.User{ID: "other", Permissions: []string{"files.read", "files.write", "resources.read"}, MenuIDs: []string{"page:knowledge", "page:files", "page:online-links"}})
	c := app.FolderController{App: a}
	for _, k := range []string{"files", "online-links", "knowledge"} {
		f, e := c.Change(ctx, &app.FolderAction{Kind: k, Action: "create", Name: "业务"})
		if e != nil {
			t.Fatal(e)
		}
		child, e := c.Change(ctx, &app.FolderAction{Kind: k, Action: "create", Name: "周报", Parent: f.ID})
		if e != nil {
			t.Fatal(e)
		}
		if _, e := c.Change(ctx, &app.FolderAction{Kind: k, Action: "moveFolder", ID: f.ID, Parent: child.ID}); e == nil {
			t.Fatal("cycle")
		}
		if _, e := c.Change(reader, &app.FolderAction{Kind: k, Action: "rename", Name: "changed", ID: f.ID}); e == nil {
			t.Fatal("owner")
		}
		if _, e := c.Change(ctx, &app.FolderAction{Kind: k, Action: "delete", ID: f.ID}); e == nil {
			t.Fatal("nonempty")
		}
		var item string
		switch k {
		case "files":
			item = "file1"
			_, e = a.DB.Exec("INSERT INTO files(id,name,path,owner_id,size,sha256,media_type,created_at,updated_at,folder_id) VALUES(?,?,?,?,1,'','text/plain',now(),now(),?)", item, "测试.txt", "unused", id, child.ID)
		case "online-links":
			l := app.OnlineLinkController{App: a}
			for i := 0; i < 23; i++ {
				link, err := l.Create(ctx, &app.OnlineLinkCreateReq{FolderID: child.ID, OnlineLinkPayload: app.OnlineLinkPayload{Name: fmt.Sprintf("测试%d", i), URL: fmt.Sprintf("https://example.org/reports/%d", i), Tags: []string{"工作"}, Rating: 3}})
				if err != nil {
					t.Fatal(err)
				}
				item = link.ID
			}
			page, err := c.Browse(ctx, &app.FolderQuery{Kind: k, Page: 2, Size: 20, Tag: "工作", Rating: 3})
			if err != nil || page.Total != 23 || len(page.Items) != 3 {
				t.Fatal(page, err)
			}
		case "knowledge":
			d := app.CollaborationController{App: a}
			doc, err := d.Save(ctx, &app.CollaborationSaveReq{Action: "create", Kind: k, Title: "测试文档", Content: "正文", FolderID: child.ID})
			if err != nil {
				t.Fatal(err)
			}
			item = doc.ID
		}
		if e != nil {
			t.Fatal(e)
		}
		page, e := c.Browse(ctx, &app.FolderQuery{Kind: k, Parent: f.ID, Search: "测试"})
		if e != nil || len(page.Items) == 0 || page.Items[0]["location"] != "周报" || page.Items[0]["content"] != nil {
			t.Fatal(page, e)
		}
		if _, e = c.Change(ctx, &app.FolderAction{Kind: k, Action: "delete", ID: child.ID}); e == nil {
			t.Fatal("occupied")
		}
		if _, e = c.Change(reader, &app.FolderAction{Kind: k, Action: "move", IDs: []string{item}}); e == nil {
			t.Fatal("foreign move")
		}
		if _, e = c.Change(ctx, &app.FolderAction{Kind: k, Action: "recent", ID: item}); e != nil {
			t.Fatal(e)
		}
		if _, e = c.Change(ctx, &app.FolderAction{Kind: k, Action: "move", IDs: []string{item}, Parent: f.ID}); e != nil {
			t.Fatal(e)
		}
		page, e = c.Browse(ctx, &app.FolderQuery{Kind: k, Scope: "recent"})
		if e != nil || page.Total != 1 || page.Items[0]["folderId"] != f.ID {
			t.Fatal(page, e)
		}
		page, e = c.Browse(reader, &app.FolderQuery{Kind: k, Scope: "recent"})
		if e != nil || page.Total != 0 {
			t.Fatal(page, e)
		}
	}
	if _, err := a.DB.Exec(`UPDATE collaboration SET folder_id=NULL,body=json_merge_patch(body,'{"category":"旧分类"}') WHERE kind='knowledge'`); err != nil {
		t.Fatal(err)
	}
	if err := a.Close(); err != nil {
		t.Fatal(err)
	}
	c.App = openTestApp(t, dir)
	page, err := c.Browse(ctx, &app.FolderQuery{Kind: "knowledge", Scope: "all"})
	if err != nil || page.Items[0]["location"] != "旧分类" {
		t.Fatal(page, err)
	}
}

func TestFoldersHTTP(t *testing.T) {
	base, client := startTestServer(t)
	token := loginHTTP(t, client, base, "admin", testAdminPassword).AccessToken
	for _, kind := range []string{"knowledge", "online-links", "files"} {
		endpoint := base + "/api/v1/folders"
		created := httpJSON(t, client, "POST", endpoint, token, map[string]string{"action": "create", "kind": kind, "name": "运营资料"}, 200)
		var f app.Folder
		if err := json.Unmarshal(created.Data, &f); err != nil || f.ID == "" {
			t.Fatal(err, string(created.Data))
		}
		if kind == "knowledge" {
			httpJSON(t, client, "POST", base+"/api/v1/collaboration", token, map[string]string{"kind": kind, "action": "create", "title": "操作指南", "content": "正文", "folderId": f.ID}, 200)
		}
		response := httpJSON(t, client, "GET", endpoint+"?kind="+kind+"&parent="+f.ID+"&page=1&size=50", token, nil, 200)
		var list app.FolderPage
		if err := json.Unmarshal(response.Data, &list); err != nil || len(list.Path) != 1 || list.Path[0].ID != f.ID || kind == "knowledge" && list.Total != 1 {
			t.Fatal(err, string(response.Data))
		}
		httpJSON(t, client, "GET", endpoint+"?kind="+kind+"&scope=tree", token, nil, 200)
	}
}
