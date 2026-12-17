package server_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"server/app"
)

// Opt-in, including on the phone. Never opens a deployed database or remote listener.
func TestCapacity(t *testing.T) {
	if os.Getenv("RIGHTDATA_CAPACITY") != "1" {
		t.Skip("set RIGHTDATA_CAPACITY=1 for the isolated capacity run")
	}
	cfg := app.Config{Address: "127.0.0.1:0", DataDir: runtimeTempDir(t),
		AdminUsername: "admin", AdminPassword: testAdminPassword}
	begin := time.Now()
	a, err := app.Open(testContext(t), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	t.Logf("setup open elapsed=%v", time.Since(begin))
	tuneCapacity(t, a)
	begin = time.Now()
	prepareImportDataset(t, a, "capacity")
	user := persistedUser(t, a, "capacity-user", "*")
	for _, query := range []string{
		`INSERT INTO users(id,username,password_hash,permissions,created_at) SELECT 'u'||i,'user'||i,'unused','[]',now() FROM range(56) r(i)`,
		`INSERT INTO user_roles SELECT 'u'||i,'role:user' FROM range(56) r(i)`,
		`INSERT INTO configs SELECT 'r'||i,'report','报表'||i,'{"enabled":true}', 'admin',1,now() FROM range(128) r(i)`,
		`INSERT INTO configs SELECT 'm'||i,'menu','菜单'||i,'{"enabled":true,"resourceKind":"report","resourceId":"r'||i||'"}','admin',1,now() FROM range(128) r(i)`,
		`INSERT INTO rdlog.main.query_logs SELECT 'q'||i,now()-i*INTERVAL 1 SECOND,'capacity-user','capacity','imports','api','structured','SELECT * FROM imports','success',1,'req'||i,'user' FROM range(1000) r(i)`,
		`INSERT INTO rdlog.main.audit SELECT 'a'||i,now()-i*INTERVAL 1 SECOND,'capacity-user','access','GET','/api/v1/users','ok',1,'req'||i,'user' FROM range(1000) r(i)`,
	} {
		if _, err = a.DB.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("setup seed elapsed=%v", time.Since(begin))
	network := os.Getenv("RIGHTDATA_CAPACITY_NETWORK") == "1"
	sustained := network || os.Getenv("RIGHTDATA_CAPACITY_SUSTAINED") == "1"
	if sustained {
		// Only the disposable fixture uses this password hash. Each account
		// still logs in through the normal HTTP endpoint.
		if _, err := a.DB.Exec(`INSERT INTO user_roles SELECT 'u'||i,'role:administrator' FROM range(8) r(i); UPDATE users SET
			password_hash=(SELECT password_hash FROM users WHERE username='admin')
			WHERE id IN ('u0','u1','u2','u3','u4','u5','u6','u7')`); err != nil {
			t.Fatal(err)
		}
	}
	if os.Getenv("RIGHTDATA_CAPACITY_FAILURE") == "1" {
		measureLateImportError(t, a, user)
		return
	}
	if os.Getenv("RIGHTDATA_CAPACITY_IMPORT") == "1" {
		measureImportLimit(t, a, user)
		return
	}
	if os.Getenv("RIGHTDATA_CAPACITY_KEYS") == "1" {
		measureKeyedImports(t, a, user)
		return
	}
	if os.Getenv("RIGHTDATA_CAPACITY_REOPEN") == "1" {
		if err := a.Close(); err != nil {
			t.Fatal(err)
		}
		for range 3 {
			begin = time.Now()
			reopened, err := app.Open(testContext(t), cfg)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("setup reopen elapsed=%v", time.Since(begin))
			var n int
			err = reopened.DB.QueryRow("SELECT count(*) FROM configs WHERE kind='menu' AND id LIKE 'm%'").Scan(&n)
			if closeErr := reopened.Close(); closeErr != nil || err != nil || n < 128 {
				t.Fatalf("reopen: %d menus, read %v, close %v", n, err, closeErr)
			}
		}
		return
	}
	begin = time.Now()
	server := app.NewServer(a)
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	defer server.Shutdown()
	for deadline := time.Now().Add(5 * time.Second); server.GetListenedPort() == 0 && time.Now().Before(deadline); {
		time.Sleep(10 * time.Millisecond)
	}
	base := fmt.Sprintf("http://127.0.0.1:%d", server.GetListenedPort())
	client := &http.Client{Timeout: 30 * time.Second}
	defer client.CloseIdleConnections()
	session := loginHTTP(t, client, base, "admin", testAdminPassword)
	t.Logf("setup start-login elapsed=%v", time.Since(begin))
	begin = time.Now()
	token := session.AccessToken
	paths := []string{"/api/v1/users", "/api/v1/logs?category=access&limit=50", "/api/v1/query-logs?limit=50", "/api/v1/auth/me", "/api/v1/menus"}
	for i, path := range paths {
		reply := httpJSON(t, client, "GET", base+path, token, nil, 200)
		var data struct {
			Items []json.RawMessage
			ID    string
		}
		if err := json.Unmarshal(reply.Data, &data); err != nil {
			t.Fatal(err)
		}
		if (i == 0 && len(data.Items) < 59) || ((i == 1 || i == 2) && len(data.Items) != 50) || (i == 3 && data.ID == "") || (i == 4 && len(data.Items) < 128) {
			t.Fatalf("invalid %s response: %d", path, len(data.Items))
		}
	}
	t.Logf("setup warm elapsed=%v", time.Since(begin))
	if network {
		serveCapacityNetwork(t, a, base)
		return
	}
	sessions := []app.SessionResult{session}
	if sustained {
		sessions = nil
		for i := range 8 {
			sessions = append(sessions, loginHTTP(t, client, base, fmt.Sprintf("user%d", i), testAdminPassword))
		}
	}
	defer profileCapacityRuntime(t)()
	capacityMemory(t, a, "warm")
	if os.Getenv("RIGHTDATA_CAPACITY_EXPORT") == "1" {
		measureExportCapacity(t, a, session, client, base)
		return
	}
	if os.Getenv("RIGHTDATA_CAPACITY_HISTORY") == "1" {
		measureLogHistory(t, a, session.User)
		return
	}
	if os.Getenv("RIGHTDATA_CAPACITY_BUSINESS") == "1" {
		measureBusinessCapacity(t, a, session, client, base)
		return
	}
	if os.Getenv("RIGHTDATA_CAPACITY_PROFILE") == "1" {
		profileCapacity(t, a, session, client, base)
		return
	}
	type workload struct {
		name                         string
		first, width, clients, count int
	}
	runs := []workload{
		{"users", 0, 1, 1, 20}, {"access", 1, 1, 1, 20}, {"query", 2, 1, 1, 20},
		{"me", 3, 1, 1, 20}, {"menus", 4, 1, 1, 12}, {"read", 0, 4, 8, 96}, {"mixed", 0, 3, 8, 24},
	}
	sweep := os.Getenv("RIGHTDATA_CAPACITY_SWEEP") == "1"
	if sustained {
		runs = []workload{{"read", 0, 4, 4, 512}, {"read", 0, 4, 8, 768},
			{"read", 0, 4, 16, 768}, {"read", 0, 4, 32, 1024}}
	} else if sweep {
		runs = nil
		for _, concurrency := range []int{1, 4, 8, 16, 32} {
			runs = append(runs, workload{"read", 0, 4, concurrency, 128})
		}
	}
	for _, run := range runs {
		durations := make([]time.Duration, run.count)
		audits := make([]string, run.count)
		var wg sync.WaitGroup
		pool := a.DB.Stats()
		started := time.Now()
		for n := 0; n < run.clients; n++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := n; i < run.count; i += run.clients {
					path := paths[run.first+i%run.width]
					req, _ := http.NewRequest("GET", base+path, nil)
					if run.name == "mixed" && i%3 == 2 {
						req, _ = http.NewRequest("PATCH", fmt.Sprintf("%s/api/v1/users/u%d", base, i/3), strings.NewReader(`{"department":"capacity"}`))
						req.Header.Set("Content-Type", "application/json")
					}
					account := sessions[(i+i/4)%len(sessions)]
					req.Header.Set("Authorization", "Bearer "+account.AccessToken)
					begin := time.Now()
					res, err := client.Do(req)
					if err != nil {
						t.Error(err)
						return
					}
					var reply httpEnvelope
					err = json.NewDecoder(res.Body).Decode(&reply)
					res.Body.Close()
					if err != nil || res.StatusCode != 200 || reply.Code != "ok" || reply.RequestID == "" || res.Header.Get("X-Request-ID") != reply.RequestID {
						t.Errorf("%s: %v %d", path, err, res.StatusCode)
						return
					}
					durations[i] = time.Since(begin)
					if sustained && path == paths[3] {
						var me struct{ ID string }
						if json.Unmarshal(reply.Data, &me) != nil || me.ID != account.User.ID {
							t.Error("identity did not match the active session")
							return
						}
					}
					if path != paths[3] && path != paths[4] {
						audits[i] = reply.RequestID
					}
				}
			}()
		}
		wg.Wait()
		elapsed := time.Since(started)
		waited := a.DB.Stats().WaitDuration - pool.WaitDuration
		var ids []any
		var actors []any
		for i, id := range audits {
			if id != "" {
				ids = append(ids, id)
				if sustained {
					actors = append(actors, sessions[(i+i/4)%len(sessions)].User.ID)
				}
			}
		}
		if sustained {
			checkCapacityActors(t, a, ids, actors, run.clients)
		} else if len(ids) > 0 {
			var recorded int
			if err := a.DB.QueryRow("SELECT count(DISTINCT request_id) FROM rdlog.main.audit WHERE category='access' AND outcome='ok' AND request_id IN (?"+strings.Repeat(",?", len(ids)-1)+")", ids...).Scan(&recorded); err != nil || recorded != len(ids) {
				t.Fatalf("audits %d/%d: %v", recorded, len(ids), err)
			}
		}
		if run.name == "mixed" {
			var written int
			if err := a.DB.QueryRow("SELECT count(*) FROM users WHERE department='capacity'").Scan(&written); err != nil || written != 8 {
				t.Fatalf("writes %d/8: %v", written, err)
			}
		}
		sort.Slice(durations, func(i, j int) bool { return durations[i] < durations[j] })
		t.Logf("capacity %s n=%d c=%d rps=%.2f p50=%v p95=%v poolWaitPerRequest=%v", run.name, run.count, run.clients, float64(run.count)/elapsed.Seconds(), durations[(run.count-1)/2], durations[(run.count*95-1)/100], waited/time.Duration(run.count))
		capacityMemory(t, a, fmt.Sprintf("%s-%d", run.name, run.clients))
	}
	if sweep || sustained {
		// Measure synchronous logging by itself, with no HTTP, session lookup
		// or business query. Never disable it in the actual request workloads.
		ctx := userContext(t, user)
		count, loads := 128, []int{1, 4, 8}
		if sustained {
			count, loads = 1024, []int{8, 16}
		}
		for _, clients := range loads {
			target := app.NewID()
			var wg sync.WaitGroup
			started := time.Now()
			for range clients {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for range count / clients {
						a.Audit(ctx, user.ID, "access", "GET", target, "ok", 0)
					}
				}()
			}
			wg.Wait()
			elapsed := time.Since(started)
			var recorded int
			if err := a.DB.QueryRow("SELECT count(*) FROM rdlog.main.audit WHERE target=? AND actor_id=? AND actor_name=?", target, user.ID, user.Username).Scan(&recorded); err != nil || recorded != count {
				t.Fatalf("audit-only: %d/%d: %v", recorded, count, err)
			}
			t.Logf("capacity audit-only n=%d c=%d rps=%.2f", count, clients, float64(count)/elapsed.Seconds())
			capacityMemory(t, a, fmt.Sprintf("audit-%d", clients))
		}
		return
	}
	var csv strings.Builder
	csv.WriteString("id,segment,note\n")
	for i := 1; i <= 4096; i++ {
		fmt.Fprintf(&csv, "%d,华南,\"第%d条\"\n", i, i)
	}
	spec := app.ImportJobSpec{DatasetID: "capacity", Table: "imports", Mode: "replace_all", UploadID: storeImportCSV(t, a, user.ID, csv.String())}
	for range 3 {
		started := time.Now()
		requireJobSucceeded(t, waitForImport(t, a, user, app.NewID(), spec, 2*time.Minute))
		elapsed := time.Since(started)
		db, err := a.DatasetDB(testContext(t), "capacity")
		if err != nil {
			t.Fatal(err)
		}
		var matches int
		if err = db.DB.QueryRow(`SELECT count(*) FROM imports WHERE segment='华南' AND note='第'||id||'条' AND id BETWEEN 1 AND 4096`).Scan(&matches); err != nil || matches != 4096 {
			t.Fatalf("import: %d %v", matches, err)
		}
		t.Logf("capacity import n=%d elapsed=%v rows/s=%.2f", matches, elapsed, float64(matches)/elapsed.Seconds())
	}
	db, err := a.DatasetDB(testContext(t), "capacity")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.Exec(`CREATE TABLE metrics AS SELECT i AS id, i%100 AS department, i*10 AS amount FROM range(100000) r(i)`); err != nil {
		t.Fatal(err)
	}
	ctx := userContext(t, user)
	for _, offset := range []int{0, 980, 2000} {
		req := app.QueryRequest{DatasetID: "capacity", Table: "metrics", Fields: []string{"id", "amount"},
			Filters: []app.Filter{{Field: "department", Op: "eq", Value: "7"}}, OrderBy: []app.Order{{Field: "id"}}, Limit: 50, Offset: offset}
		started := time.Now()
		for range 12 {
			result, err := a.Query(ctx, req)
			if err != nil || result.Total != 1000 || len(result.Rows) != max(0, min(50, 1000-offset)) {
				t.Fatalf("page %d: %v, total=%d size=%d", offset, err, result.Total, len(result.Rows))
			}
			for j, row := range result.Rows {
				id := (offset+j)*100 + 7
				if row["id"] != fmt.Sprint(id) || row["amount"] != fmt.Sprint(id*10) {
					t.Fatalf("row mismatch %v", row)
				}
			}
		}
		t.Logf("capacity page offset=%d n=12 mean=%v", offset, time.Since(started)/12)
	}
}

func measureKeyedImports(t *testing.T, a *app.App, user *app.User) {
	db, err := a.DatasetDB(testContext(t), "capacity")
	if err != nil {
		t.Fatal(err)
	}
	var csv strings.Builder
	csv.WriteString("note,id,segment\n")
	for n := 1; n <= 4096; n++ {
		fmt.Fprintf(&csv, "\"第%d条\",%d,华南\n", n, n)
	}
	upload := storeImportCSV(t, a, user.ID, csv.String())
	for _, mode := range []string{"merge", "skip_existing"} {
		if _, err := db.DB.Exec(`DELETE FROM imports; INSERT INTO imports SELECT i,'华东','原记录' FROM range(1,2049) r(i)`); err != nil {
			t.Fatal(err)
		}
		spec := app.ImportJobSpec{DatasetID: "capacity", Table: "imports", Mode: mode, KeyFields: []string{"id"}, UploadID: upload}
		started := time.Now()
		job := waitForImport(t, a, user, app.NewID(), spec, 3*time.Minute)
		elapsed := time.Since(started)
		requireJobSucceeded(t, job)
		var stats struct{ InsertedRows, UpdatedRows, SkippedRows int }
		if err := json.Unmarshal(job.Result, &stats); err != nil {
			t.Fatal(err)
		}
		unchanged := 0
		if mode == "skip_existing" {
			unchanged = 2048
		}
		var total, old, fresh int
		err := db.DB.QueryRow(`SELECT count(*),countif(id<=2048 AND segment='华东' AND note='原记录'),
			countif(id>? AND id<=4096 AND segment='华南' AND note='第'||id||'条') FROM imports`, unchanged).Scan(&total, &old, &fresh)
		if err != nil || total != 4096 || old != unchanged || fresh != 4096-unchanged ||
			stats.InsertedRows != 2048 || stats.SkippedRows != unchanged || stats.UpdatedRows != 2048-unchanged {
			t.Fatalf("%s got %d total, %d old, %d new, %+v, %v", mode, total, old, fresh, stats, err)
		}
		t.Logf("capacity %s n=4096 elapsed=%v rows/s=%.2f inserted=%d updated=%d skipped=%d",
			mode, elapsed, 4096/elapsed.Seconds(), stats.InsertedRows, stats.UpdatedRows, stats.SkippedRows)
	}
}
