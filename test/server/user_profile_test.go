package server_test

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"server/app"
)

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
