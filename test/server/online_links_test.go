package server_test

import (
	"testing"

	"server/app"
)

func TestOnlineLinksOwnershipAndOpenAuthorization(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	owner := persistedUser(t, a, "link-owner", "resources.read")
	other := persistedUser(t, a, "link-other", "resources.read")
	admin := persistedUser(t, a, "link-admin", "*")
	controller := &app.OnlineLinkController{App: a}
	password := "site-password"
	created, err := controller.Create(userContext(t, owner), &app.OnlineLinkCreateReq{
		OnlineLinkPayload: app.OnlineLinkPayload{
			Name: "测试链接", URL: "https://example.com/login", Password: &password,
			Tags: []string{"测试", "内部"}, Rating: 4,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !created.PasswordConfigured || created.OwnerID != owner.ID || created.Rating != 4 {
		t.Fatalf("created online link lost owner/password/rating: %#v", created)
	}
	listed, err := controller.List(userContext(t, other), &app.OnlineLinkListReq{})
	if err != nil {
		t.Fatal(err)
	}
	if len(listed.Items) != 1 || !listed.Items[0].PasswordConfigured || listed.Items[0].OwnerID != owner.ID {
		t.Fatalf("online link list did not expose safe metadata: %#v", listed.Items)
	}
	if opened, err := controller.Open(userContext(t, other), &app.OnlineLinkOpenReq{ID: created.ID}); err != nil || opened.URL != created.URL {
		t.Fatalf("shared link failed to open: %#v %v", opened, err)
	}
	_, err = controller.Open(userContext(t, other), &app.OnlineLinkOpenReq{ID: "missing"})
	requireAPIError(t, err, 404, "online_link_not_found")
	if _, err = controller.Update(userContext(t, other), &app.OnlineLinkUpdateReq{
		ID: created.ID, Version: created.Version,
		OnlineLinkPayload: app.OnlineLinkPayload{Name: "篡改", URL: created.URL, Rating: 1},
	}); err == nil {
		t.Fatal("non-owner updated another user's online link")
	} else {
		requireAPIError(t, err, 403, "forbidden")
	}
	if _, err = controller.Delete(userContext(t, other), &app.OnlineLinkDeleteReq{ID: created.ID}); err == nil {
		t.Fatal("non-owner deleted another user's online link")
	} else {
		requireAPIError(t, err, 403, "forbidden")
	}
	if opened, err := controller.Open(userContext(t, admin), &app.OnlineLinkOpenReq{ID: created.ID}); err != nil || opened.URL != created.URL {
		t.Fatalf("administrator could not open another user's link: opened=%#v err=%v", opened, err)
	}
}

func TestOnlineLinkDuplicate(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	c := &app.OnlineLinkController{App: a}
	ctx := userContext(t, persistedUser(t, a, "link-owner", "resources.read"))
	create := func(raw string) (*app.OnlineLink, error) {
		return c.Create(ctx, &app.OnlineLinkCreateReq{OnlineLinkPayload: app.OnlineLinkPayload{Name: " 测\t试　链\n接 ", URL: raw}})
	}
	first, err := create(" https://example.com/ rep\tort?a=1 &b=2 ")
	if err != nil || first.Name != "测试链接" || first.URL != "https://example.com/report?a=1&b=2" {
		t.Fatalf("%#v %v", first, err)
	}
	for _, raw := range []string{"https://example.com/report", "https://EXAMPLE.com/report?c=3", first.URL} {
		_, err = create(raw)
		requireAPIError(t, err, 409, "online_link_duplicate")
	}
	req := &app.OnlineLinkCreateReq{OnlineLinkPayload: app.OnlineLinkPayload{Name: "另一页", URL: "https://example.com/report?a=2", DuplicatePolicy: "prompt"}}
	prompt, err := c.Create(ctx, req)
	if err != nil || prompt.ID != "" || len(prompt.Duplicates) != 1 || prompt.Duplicates[0].URL != first.URL || prompt.Duplicates[0].Name != first.Name {
		t.Fatalf("prompt: %#v %v", prompt, err)
	}
	list, err := c.List(ctx, &app.OnlineLinkListReq{})
	if err != nil || len(list.Items) != 1 {
		t.Fatalf("unexpected insert: %#v %v", list, err)
	}
	req.DuplicatePolicy = "allow"
	added, err := c.Create(ctx, req)
	if err != nil || added.ID == "" || added.ID == first.ID || added.URL != req.URL {
		t.Fatalf("confirmed: %#v %v", added, err)
	}
	second, err := create("https://example.com/other?x=2")
	if err != nil {
		t.Fatal(err)
	}
	update := func(raw string) error {
		_, err := c.Update(ctx, &app.OnlineLinkUpdateReq{ID: second.ID, Version: second.Version, OnlineLinkPayload: app.OnlineLinkPayload{Name: "修改", URL: raw}})
		return err
	}
	requireAPIError(t, update("https://example.com/report?a=2"), 409, "online_link_duplicate")
	if err := update("https://example.com/other?x=3"); err != nil {
		t.Fatal(err)
	}
	edit := &app.OnlineLinkUpdateReq{ID: second.ID, Version: second.Version + 1, OnlineLinkPayload: app.OnlineLinkPayload{Name: "编辑", URL: first.URL, DuplicatePolicy: "prompt"}}
	prompt, err = c.Update(ctx, edit)
	if err != nil || len(prompt.Duplicates) != 2 {
		t.Fatalf("edit prompt: %#v %v", prompt, err)
	}
	edit.DuplicatePolicy = "allow"
	saved, err := c.Update(ctx, edit)
	if err != nil || saved.URL != first.URL || saved.ID != second.ID {
		t.Fatalf("edit: %#v %v", saved, err)
	}
	for _, route := range []string{"one", "two"} {
		if _, err := create("https://example.com/#/" + route + "?x=1"); err != nil {
			t.Fatal(err)
		}
	}
	_, err = create("https://example.com/#/one?x=2")
	requireAPIError(t, err, 409, "online_link_duplicate")
}
