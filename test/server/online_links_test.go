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
	if _, err = controller.Open(userContext(t, other), &app.OnlineLinkOpenReq{ID: created.ID}); err == nil {
		t.Fatal("non-owner opened another user's online link")
	} else {
		requireAPIError(t, err, 403, "forbidden")
	}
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
