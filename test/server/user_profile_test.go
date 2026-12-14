package server_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"

	"server/app"
)

func TestProfileConcurrentPatchesAndGrantIsolation(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	ctrl := &app.AuthController{App: a}
	ctx := userContext(t, persistedUser(t, a, "profile-admin", "*"))
	const n = 12
	for i := range n {
		persistedUser(t, a, fmt.Sprint("target-", i), "data.read")
	}
	for _, name := range []string{"Z测试", "A", "a", "东", "中"} {
		persistedUser(t, a, name, "data.read")
	}
	list, err := ctrl.Users(ctx, &app.UsersReq{})
	if err != nil {
		t.Fatal(err)
	}
	var ordered []string
	rows, err := a.DB.Query("SELECT username FROM users ORDER BY username")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err = rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		ordered = append(ordered, name)
	}
	if rows.Err() != nil || len(ordered) != len(list.Items) {
		t.Fatalf("user list: %d of %d, %v", len(list.Items), len(ordered), rows.Err())
	}
	for i, u := range list.Items {
		if ordered[i] != u.Username {
			t.Fatalf("user %d: got %q, want %q", i, u.Username, ordered[i])
		}
	}
	for _, u := range list.Items {
		if u.ID == "target-0" {
			u.Permissions[0] = "*"
			u.DirectPermissions[0] = "*"
			u.MenuIDs[0] = "page:users"
		}
	}
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range n {
		for _, field := range []string{"company", "department"} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				id := fmt.Sprint("target-", i)
				value := field + id
				r := app.PatchUserReq{ID: id}
				if field == "company" {
					r.Company = &value
				} else {
					r.Department = &value
				}
				<-start
				u, err := ctrl.PatchUser(ctx, &r)
				if err != nil || app.HasPermission(u, "*") || !app.HasPermission(u, "data.read") {
					t.Errorf("%s %s: %+v %v", id, field, u, err)
				}
			}()
		}
	}
	close(start)
	wg.Wait()
	list, err = ctrl.Users(ctx, &app.UsersReq{})
	if err != nil {
		t.Fatal(err)
	}
	for i := range n {
		id := fmt.Sprint("target-", i)
		index := slices.IndexFunc(list.Items, func(u *app.User) bool { return u.ID == id })
		if index == -1 {
			t.Fatal("missing user", id)
		}
		u := list.Items[index]
		if u.Company != "company"+id || u.Department != "department"+id || app.HasPermission(u, "*") ||
			!slices.Equal(u.DirectPermissions, []string{"data.read"}) || slices.Contains(u.MenuIDs, "page:users") {
			t.Fatalf("concurrent edits or permissions changed: %+v", u)
		}
	}
	// Email uniqueness is global and must remain serialized across accounts.
	addr := "same@example.com"
	results := make(chan error, 2)
	for i := range 2 {
		go func() {
			_, err := ctrl.PatchUser(ctx, &app.PatchUserReq{ID: fmt.Sprint("target-", i), Email: &addr})
			results <- err
		}()
	}
	success, conflicts := 0, 0
	for range 2 {
		err := <-results
		var apiErr *app.APIError
		if err == nil {
			success++
		} else if errors.As(err, &apiErr) && apiErr.Code == "email_conflict" {
			conflicts++
		} else {
			t.Fatal(err)
		}
	}
	if success != 1 || conflicts != 1 {
		t.Fatalf("success=%d conflicts=%d", success, conflicts)
	}
}

func TestHTTPIdentityAlwaysChecksLiveAccountAndSession(t *testing.T) {
	a, base, client := startClientEventServer(t)
	admin := loginHTTP(t, client, base, "admin", testAdminPassword)
	created := httpJSON(t, client, "POST", base+"/api/v1/users", admin.AccessToken, map[string]any{
		"username": "revision-reader", "password": testAdminPassword, "permissions": []string{"users.manage"},
	}, 200)
	var user app.User
	if err := json.Unmarshal(created.Data, &user); err != nil {
		t.Fatal(err)
	}
	account := loginHTTP(t, client, base, user.Username, testAdminPassword)
	checkNavigation := func(token string) {
		t.Helper()
		plain := httpJSON(t, client, "GET", base+"/api/v1/auth/me", token, nil, 200)
		withMenus := httpJSON(t, client, "GET", base+"/api/v1/auth/me?includeMenus=true", token, nil, 200)
		navigation := httpJSON(t, client, "GET", base+"/api/v1/menus", token, nil, 200)
		var full, identity map[string]json.RawMessage
		if json.Unmarshal(withMenus.Data, &full) != nil || json.Unmarshal(plain.Data, &identity) != nil ||
			string(full["navigation"]) != string(navigation.Data) || identity["navigation"] != nil {
			t.Fatal("embedded menus differ from the authorized menu endpoint")
		}
		delete(full, "navigation")
		left, _ := json.Marshal(full)
		right, _ := json.Marshal(identity)
		if string(left) != string(right) {
			t.Fatal("requesting navigation changed the user identity")
		}
	}
	checkNavigation(admin.AccessToken)
	checkNavigation(account.AccessToken)
	for range 2 {
		httpJSON(t, client, "GET", base+"/api/v1/users", account.AccessToken, nil, 200)
	}
	// Account fields and direct permissions are live even if the version did
	// not move. Session expiry is always checked individually too.
	if _, err := a.DB.Exec(`UPDATE users SET permissions='[]',nickname='新姓名' WHERE id=?`, user.ID); err != nil {
		t.Fatal(err)
	}
	httpJSON(t, client, "GET", base+"/api/v1/users", account.AccessToken, nil, 403)
	checkNavigation(account.AccessToken)
	me := httpJSON(t, client, "GET", base+"/api/v1/auth/me", account.AccessToken, nil, 200)
	var current app.MeRes
	if err := json.Unmarshal(me.Data, &current); err != nil || current.User == nil || current.DisplayName != "新姓名" || current.AuthzRevision == "" || len(current.Permissions) != 0 {
		t.Fatalf("account state: %+v %v", current, err)
	}
	for _, disabled := range []bool{true, false} {
		if _, err := a.DB.Exec("UPDATE users SET disabled=? WHERE id=?", disabled, user.ID); err != nil {
			t.Fatal(err)
		}
		status := http.StatusUnauthorized
		if !disabled {
			status = http.StatusOK
		}
		httpJSON(t, client, "GET", base+"/api/v1/auth/me", account.AccessToken, nil, status)
	}
	// Sessions store UTC wall time in a TIMESTAMP, as in Login and Refresh.
	expired := time.Now().UTC().Add(-time.Minute)
	if _, err := a.DB.Exec("UPDATE sessions SET access_expires=? WHERE user_id=?", expired, user.ID); err != nil {
		t.Fatal(err)
	}
	var active int
	if err := a.DB.QueryRow("SELECT count(*) FROM sessions WHERE user_id=? AND access_expires>?", user.ID, time.Now().UTC()).Scan(&active); err != nil || active != 0 {
		t.Fatalf("session not expired in storage: %d %v", active, err)
	}
	httpJSON(t, client, "GET", base+"/api/v1/auth/me", account.AccessToken, nil, http.StatusUnauthorized)
	httpJSON(t, client, "GET", base+"/api/v1/auth/me?includeMenus=true", account.AccessToken, nil, http.StatusUnauthorized)
	if _, err := a.DB.Exec("DELETE FROM metadata WHERE key='authz_revision'"); err != nil {
		t.Fatal(err)
	}
	httpJSON(t, client, "GET", base+"/api/v1/auth/me", admin.AccessToken, nil, http.StatusUnauthorized)
	if _, err := (&app.AuthController{App: a}).Users(userContext(t, admin.User), &app.UsersReq{}); err == nil {
		t.Fatal("missing revision must not produce an empty user list")
	}
}

func TestUserProfileCreateLoginPatchAndConflicts(t *testing.T) {
	base, client := startTestServer(t)
	admin := loginHTTP(t, client, base, "admin", testAdminPassword)

	createdEnvelope := httpJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, map[string]any{
		"username":    "profile-user",
		"password":    testAdminPassword,
		"displayName": "资料用户",
		"phone":       "+86 138-0013-8000",
		"email":       "Profile.User@Example.COM",
		"company":     "示例公司",
		"department":  "研发部",
		"section":     "数据科",
		"permissions": []string{"docs.read"},
	}, http.StatusOK)
	var fields map[string]any
	if err := json.Unmarshal(createdEnvelope.Data, &fields); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"avatar", "province", "city", "county", "town", "address", "workGroup", "userMark", "areaLevel", "partLevel", "customLevel", "remarks", "nickname"} {
		if _, present := fields[field]; present {
			t.Fatalf("obsolete field %s", field)
		}
	}
	var created app.User
	if err := json.Unmarshal(createdEnvelope.Data, &created); err != nil {
		t.Fatal(err)
	}
	if created.ID == "" || created.DisplayName != "资料用户" {
		t.Fatal("created user is missing its ID or display name")
	}
	if created.Email != "profile.user@example.com" || created.Section != "数据科" || created.Position != "员工" {
		t.Fatalf("created profile fields were not normalized or persisted: %#v", created)
	}
	if created.Builtin || created.CreatedAt.IsZero() || created.UpdatedAt.IsZero() || created.UpdatedAt.Before(created.CreatedAt) {
		t.Fatalf("created profile metadata is invalid: %#v", created)
	}

	loginHTTP(t, client, base, "profile-user", testAdminPassword)
	session := loginHTTP(t, client, base, "+8613800138000", testAdminPassword)
	httpJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, map[string]any{
		"username": "+8613800138000", "password": testAdminPassword,
	}, http.StatusConflict)
	httpJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, map[string]any{
		"username": "disabled-profile", "password": testAdminPassword, "disabled": true, "phone": "13800138001",
	}, http.StatusOK)
	httpJSON(t, client, http.MethodPost, base+"/api/v1/auth/login", "", map[string]any{
		"username": "13800138001", "password": testAdminPassword,
	}, http.StatusUnauthorized)
	if session.User.DisplayName != created.DisplayName || session.User.Email != created.Email {
		t.Fatalf("login did not return the persisted profile: %#v", session.User)
	}
	meEnvelope := httpJSON(t, client, http.MethodGet, base+"/api/v1/auth/me", session.AccessToken, nil, http.StatusOK)
	var me app.MeRes
	if err := json.Unmarshal(meEnvelope.Data, &me); err != nil {
		t.Fatal(err)
	}
	if me.User == nil || me.User.Section != created.Section || me.User.Company != created.Company {
		t.Fatalf("current-user response did not include the full profile: %#v", me.User)
	}

	beforeUpdate := created.UpdatedAt
	time.Sleep(time.Millisecond)
	patchedEnvelope := httpJSON(t, client, http.MethodPatch, base+"/api/v1/users/"+created.ID, session.AccessToken, map[string]any{
		"phone":    "",
		"position": "负责人",
	}, http.StatusOK)
	var patched app.User
	if err := json.Unmarshal(patchedEnvelope.Data, &patched); err != nil {
		t.Fatal(err)
	}
	if patched.Phone != "" || patched.Position != "负责人" {
		t.Fatalf("explicit empty or self profile patch was not applied: %#v", patched)
	}
	httpJSON(t, client, http.MethodPost, base+"/api/v1/auth/login", "", map[string]any{
		"username": "+8613800138000", "password": testAdminPassword,
	}, http.StatusUnauthorized)
	if patched.Email != created.Email || patched.Department != created.Department || !patched.UpdatedAt.After(beforeUpdate) {
		t.Fatalf("profile patch did not preserve omitted fields or update metadata: %#v", patched)
	}

	forbidden := httpJSON(t, client, http.MethodPatch, base+"/api/v1/users/"+created.ID, session.AccessToken, map[string]any{
		"permissions": []string{"*"},
	}, http.StatusConflict)
	if forbidden.Code != "self_admin_change" {
		t.Fatalf("self authorization patch returned %q", forbidden.Code)
	}

	duplicateEmail := httpJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, map[string]any{
		"username": "other-profile-user",
		"password": testAdminPassword,
		"email":    "PROFILE.USER@EXAMPLE.COM",
	}, http.StatusConflict)
	if duplicateEmail.Code != "email_conflict" {
		t.Fatalf("duplicate email returned %q", duplicateEmail.Code)
	}
	duplicateUsername := httpJSON(t, client, http.MethodPost, base+"/api/v1/users", admin.AccessToken, map[string]any{
		"username": "profile-user",
		"password": testAdminPassword,
	}, http.StatusConflict)
	if duplicateUsername.Code != "username_conflict" {
		t.Fatalf("duplicate username returned %q", duplicateUsername.Code)
	}
}

func TestLegacyUserProfileMigration(t *testing.T) {
	dir := runtimeTempDir(t)
	a := openTestApp(t, dir)
	var oldID, oldHash, oldRoles string
	const identity = `SELECT id,password_hash,(SELECT string_agg(role_id,',' ORDER BY role_id)
		FROM user_roles WHERE user_id=users.id) FROM users WHERE username='admin'`
	if err := a.DB.QueryRow(identity).Scan(&oldID, &oldHash, &oldRoles); err != nil {
		t.Fatal(err)
	}
	for _, sql := range []string{
		"ALTER TABLE users DROP COLUMN position",
		"ALTER TABLE users ADD COLUMN work_group VARCHAR DEFAULT ''",
		"ALTER TABLE users ADD COLUMN remarks VARCHAR DEFAULT ''",
		"UPDATE users SET section='研发',work_group='平台组',remarks='旧资料' WHERE username='admin'",
	} {
		if _, err := a.DB.Exec(sql); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.Close(); err != nil {
		t.Fatal(err)
	}
	current := openTestApp(t, dir)
	var id, hash, roles, section, position string
	if err := current.DB.QueryRow(identity).Scan(&id, &hash, &roles); err != nil {
		t.Fatal(err)
	}
	if id != oldID || hash != oldHash || roles != oldRoles {
		t.Fatal("migration changed admin identity, credentials or roles")
	}
	if err := current.DB.QueryRow("SELECT section,position FROM users WHERE id=?", id).Scan(&section, &position); err != nil {
		t.Fatal(err)
	}
	if section != "研发 / 平台组" || position != "员工" {
		t.Fatalf("unexpected migrated profile %q, %q", section, position)
	}
	var obsolete int
	if err := current.DB.QueryRow("SELECT count(*) FROM information_schema.columns WHERE table_name='users' AND column_name IN ('work_group','remarks')").Scan(&obsolete); err != nil || obsolete != 0 {
		t.Fatalf("obsolete columns=%d err=%v", obsolete, err)
	}
}
