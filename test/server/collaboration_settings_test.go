package server_test

import (
	"encoding/json"
	"server/app"
	"testing"
)

func TestCollaborationSettings(t *testing.T) {
	_, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	member := func(name string) app.SessionResult {
		httpJSON(t, client, "POST", base+"/api/v1/users", admin.AccessToken, map[string]any{"username": name, "password": testAdminPassword, "roleIds": []string{"role:user"}}, 200)
		return screenLogin(t, client, base, name, testAdminPassword)
	}
	owner, review, worker := member("applicant"), member("reviewer"), member("worker")
	endpoint := base + "/api/v1/collaboration"
	settings := endpoint + "/settings"
	httpJSON(t, client, "GET", settings+"?kind=tasks", owner.AccessToken, nil, 403)
	set := func(actor app.SessionResult, kind string, version int, r, w, def string, status int) {
		httpJSON(t, client, "POST", settings, actor.AccessToken, map[string]any{"kind": kind, "policy": app.CollaborationPolicy{Reviewers: []string{r}, Assignees: []string{w}, DefaultReviewer: def, DefaultAssignee: w, Version: version}}, status)
	}
	a, r, w := admin.User.ID, review.User.ID, worker.User.ID
	set(owner, "tasks", 0, r, w, r, 403)
	for _, kind := range []string{"tasks", "feedback"} {
		set(admin, kind, 0, r, w, w, 400)
		set(admin, kind, 0, r, "missing", r, 400)
		set(admin, kind, 0, r, w, r, 200)
		set(admin, kind, 0, r, w, r, 409)
		var saved app.CollaborationSettingsRes
		res := httpJSON(t, client, "GET", settings+"?kind="+kind, admin.AccessToken, nil, 200)
		if json.Unmarshal(res.Data, &saved) != nil || saved.Policy.DefaultReviewer != r || saved.Policy.DefaultAssignee != w || saved.Policy.Version != 1 {
			t.Fatal("policy not saved")
		}
		var item app.CollaborationItem
		act := func(actor app.SessionResult, action, reviewer, assignee string, status int) {
			v := httpJSON(t, client, "POST", endpoint, actor.AccessToken, map[string]any{"kind": kind, "action": action, "title": "测试", "content": "描述", "reviewer": reviewer, "assignee": assignee, "id": item.ID, "version": item.Version, "note": "结果"}, status)
			if status == 200 && json.Unmarshal(v.Data, &item) != nil {
				t.Fatal("bad item")
			}
		}
		act(review, "create", "", "", 400)
		act(owner, "create", w, "", 400)
		act(owner, "create", "", "", 200)
		if item.Reviewer != r {
			t.Fatal("default reviewer")
		}
		act(worker, "approve", "", "", 403)
		set(admin, kind, 1, a, w, a, 200)
		act(review, "approve", "", "", 403)
		set(admin, kind, 2, r, w, r, 200)
		act(review, "approve", "", r, 400)
		act(review, "approve", "", "", 200)
		if item.Assignee != w {
			t.Fatal("default assignee")
		}
		act(review, "start", "", "", 403)
		act(worker, "start", "", "", 200)
		set(admin, kind, 3, r, a, r, 200)
		act(worker, "complete", "", "", 403)
		set(admin, kind, 4, r, w, r, 200)
		act(worker, "complete", "", "", 200)
		if kind == "feedback" {
			act(worker, "confirm", "", "", 200)
			act(worker, "resolve", "", "", 200)
		}
		if item.Status != "done" {
			t.Fatal("not completed")
		}
	}
}
