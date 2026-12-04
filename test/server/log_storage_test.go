package server_test

import (
	"database/sql"
	"net/http"
	"testing"

	"server/app"
)

func TestSystemStorePoolUsesEncryptedCatalogs(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	if size := a.DB.Stats().MaxOpenConnections; size != 4 {
		t.Fatalf("system pool size = %d, want 4", size)
	}
	ctx := testContext(t)
	checkConnections := func() {
		t.Helper()
		for i := 0; i < 4; i++ {
			conn, err := a.DB.Conn(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			checkSystemConnection(t, conn)
		}
	}
	checkConnections()
	a.DB.SetMaxIdleConns(0)
	a.DB.SetMaxIdleConns(4)
	checkConnections()
}

func checkSystemConnection(t *testing.T, conn *sql.Conn) {
	t.Helper()
	ctx := testContext(t)
	var catalog string
	var external bool
	if err := conn.QueryRowContext(ctx, "SELECT current_database(), current_setting('enable_external_access')").Scan(&catalog, &external); err != nil || catalog != "vault" || external {
		t.Fatalf("catalog=%q external access=%v err=%v", catalog, external, err)
	}
	var users, audits int
	err := conn.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM rdlog.main.audit)").Scan(&users, &audits)
	if err != nil || users == 0 {
		t.Fatalf("encrypted catalogs unavailable: users=%d audits=%d err=%v", users, audits, err)
	}
}

func TestAccessAuditRefreshAndSensitiveReads(t *testing.T) {
	a, base, client := startClientEventServer(t)
	admin := loginHTTP(t, client, base, "admin", testAdminPassword)
	for _, path := range []string{"/api/v1/menus", "/api/v1/auth/me", "/api/v1/collector/jobs"} {
		httpJSON(t, client, http.MethodGet, base+path, admin.AccessToken, nil, http.StatusOK)
		httpJSON(t, client, http.MethodGet, base+path, "", nil, http.StatusUnauthorized)
		var success, failed int
		err := a.DB.QueryRow("SELECT countif(outcome='ok'),countif(outcome='failed') FROM rdlog.main.audit WHERE category='access' AND target=?", path).Scan(&success, &failed)
		if err != nil || success != 0 || failed != 1 {
			t.Fatalf("%s success=%d failed=%d err=%v", path, success, failed, err)
		}
	}
	httpJSON(t, client, http.MethodGet, base+"/api/v1/users", admin.AccessToken, nil, http.StatusOK)
	var username string
	if err := a.DB.QueryRow("SELECT actor_name FROM rdlog.main.audit WHERE category='access' AND target='/api/v1/users' AND outcome='ok'").Scan(&username); err != nil || username != "admin" {
		t.Fatalf("sensitive read actor=%q err=%v", username, err)
	}
	var local int
	if err := a.DB.QueryRow("SELECT count(*) FROM duckdb_tables() WHERE database_name='vault' AND table_name IN ('audit','query_logs','client_events','client_event_latest')").Scan(&local); err != nil || local != 0 {
		t.Fatalf("system log tables=%d err=%v", local, err)
	}
	event := map[string]any{"eventId": "018f47d2-bb75-7b64-8f12-7bb36b975b77", "instanceId": a.InstanceID, "occurredAt": "2026-10-23T03:00:00Z", "category": "relay", "action": "connect", "outcome": "success", "actorId": "another-user"}
	postClientEvent(t, client, base, admin.AccessToken, event, http.StatusForbidden)
	event["actorId"] = admin.User.ID
	postClientEvent(t, client, base, admin.AccessToken, event, http.StatusOK)
	// A later account rename must not change the user recorded at upload.
	if _, err := a.DB.Exec("UPDATE users SET username='renamed-admin' WHERE id=?", admin.User.ID); err != nil {
		t.Fatal(err)
	}
	logs := &app.ConfigController{App: a}
	got, err := logs.ListClientEvents(userContext(t, admin.User), &app.ListClientEventsReq{Category: "relay"})
	if err != nil || len(got.Items) != 1 || got.Items[0].ActorName != "admin" {
		t.Fatalf("uploaded identity: %#v err=%v", got, err)
	}
}
