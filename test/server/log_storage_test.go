package server_test

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"sync"
	"testing"
	"time"

	"server/app"
)

func TestConcurrentAccessAuditIsDurableWhenCallReturns(t *testing.T) {
	dir := runtimeTempDir(t)
	a := openTestApp(t, dir)
	const writes = 32
	now := time.Now().UTC().Add(-time.Second)
	actor := persistedUser(t, a, "audit-owner", "*")
	ctx, cancel := context.WithCancel(userContext(t, actor))
	cancel() // A disconnected caller must still be audited.
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range writes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			target := fmt.Sprintf("/audit/中文/%d", i)
			a.Audit(ctx, actor.ID, "access", "GET", target, "ok", time.Duration(i)*time.Millisecond)
			var count int
			err := a.DB.QueryRow(`SELECT count(*) FROM rdlog.main.audit WHERE category='access' AND action='GET'
				AND target=? AND actor_id=? AND actor_name=? AND outcome='ok' AND duration_ms=? AND created_at>=?`,
				target, actor.ID, actor.Username, i, now).Scan(&count)
			if err != nil || count != 1 {
				t.Errorf("write %d visible %d times after return: %v", i, count, err)
			}
		}()
	}
	close(start)
	wg.Wait()
	if err := a.Close(); err != nil {
		t.Fatal(err)
	}
	reopened := openTestApp(t, dir)
	var total, distinct int
	if err := reopened.DB.QueryRow(`SELECT count(*),count(DISTINCT target) FROM rdlog.main.audit WHERE actor_id=?`, actor.ID).Scan(&total, &distinct); err != nil || total != writes || distinct != writes {
		t.Fatalf("after restart: total=%d distinct=%d err=%v", total, distinct, err)
	}
}

func TestConcurrentAuditRejectsOnlyConflictingEvents(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	actor := persistedUser(t, a, "audit-conflict", "*")
	ctx := userContext(t, actor)
	// A unique target forces an otherwise valid multi-row insert to fail.
	if _, err := a.DB.Exec("CREATE UNIQUE INDEX audit_unique_target ON rdlog.main.audit(target)"); err != nil {
		t.Fatal(err)
	}
	a.Audit(ctx, actor.ID, "access", "GET", "/duplicate", "ok", 0)
	// Keep the first writer in the pool queue while the others arrive.
	held := make([]*sql.Conn, a.DB.Stats().MaxOpenConnections)
	for i := range held {
		conn, err := a.DB.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		held[i] = conn
		defer conn.Close()
	}
	var wg sync.WaitGroup
	run := func(target string) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			a.Audit(ctx, actor.ID, "access", "GET", target, "ok", 0)
		}()
	}
	before := a.DB.Stats().WaitCount
	run("/first")
	for deadline := time.Now().Add(time.Second); a.DB.Stats().WaitCount == before; {
		if time.Now().After(deadline) {
			t.Fatal("first audit did not wait for the pool")
		}
		time.Sleep(time.Millisecond)
	}
	const good = 16
	for i := range good {
		if i%4 == 0 {
			run("/duplicate")
		}
		run(fmt.Sprintf("/audit/%d", i))
	}
	time.Sleep(20 * time.Millisecond)
	for _, conn := range held {
		conn.Close()
	}
	wg.Wait()
	var total, accepted, duplicates int
	err := a.DB.QueryRow(`SELECT count(*),countif(target LIKE '/audit/%'),countif(target='/duplicate')
		FROM rdlog.main.audit WHERE actor_id=?`, actor.ID).Scan(&total, &accepted, &duplicates)
	if err != nil || total != good+2 || accepted != good || duplicates != 1 {
		t.Fatalf("total=%d accepted=%d duplicates=%d err=%v", total, accepted, duplicates, err)
	}
}

func TestPairedQueryAuditsIsolateFailures(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "log-pair")
	actor := persistedUser(t, a, "paired-writer", "*")
	ctx := userContext(t, actor)
	db, err := a.DatasetDB(ctx, "log-pair")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.Exec("CREATE TABLE more AS SELECT * FROM imports"); err != nil {
		t.Fatal(err)
	}
	if _, err = a.DB.Exec(`CREATE UNIQUE INDEX unique_audit_target ON rdlog.main.audit(target);
		CREATE UNIQUE INDEX unique_query_kind ON rdlog.main.query_logs(query_kind)`); err != nil {
		t.Fatal(err)
	}
	// The second call collides only on the event. The third collides only on
	// the query. In each case the other log must survive the rollback.
	for _, tc := range []struct {
		table, kind     string
		events, queries int
	}{
		{"imports", "first", 1, 1},
		{"imports", "second", 1, 2},
		{"more", "first", 2, 2},
	} {
		result, err := a.Query(app.WithQueryKind(ctx, tc.kind), app.QueryRequest{DatasetID: "log-pair", Table: tc.table, Limit: 5})
		if err != nil || result.Total != 2 {
			t.Fatalf("%s result: %v %d", tc.table, err, result.Total)
		}
		var events, queries int
		err = a.DB.QueryRow(`SELECT
			(SELECT count(*) FROM rdlog.main.audit WHERE actor_id=? AND category='data' AND action='query' AND outcome='success'),
			(SELECT count(*) FROM rdlog.main.query_logs WHERE actor_id=? AND dataset_id='log-pair' AND outcome='success')`,
			actor.ID, actor.ID).Scan(&events, &queries)
		if err != nil || events != tc.events || queries != tc.queries {
			t.Fatalf("after %+v: events=%d queries=%d err=%v", tc, events, queries, err)
		}
	}
}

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
