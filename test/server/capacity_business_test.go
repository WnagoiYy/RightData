package server_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"sort"
	"sync"
	"testing"
	"time"

	"server/app"
)

// Exercise the same saved resources and HTTP endpoints as the workbench. All
// twelve widgets use one encrypted database, each with a different predicate.
func measureBusinessCapacity(t *testing.T, a *app.App, session app.SessionResult, client *http.Client, base string) {
	ctx := userContext(t, session.User)
	db, err := a.DatasetDB(ctx, "capacity")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.DB.Exec(`CREATE TABLE metrics(id BIGINT PRIMARY KEY, department INTEGER, amount DOUBLE, hidden_col VARCHAR);
		INSERT INTO metrics SELECT i,i%100,i*10,'hidden-'||i FROM range(100000) r(i)`); err != nil {
		t.Fatal(err)
	}
	source := &app.EditorSource{DatasetID: "capacity", Table: "metrics"}
	board := app.DashboardConfig{ResourcePolicy: app.ResourcePolicy{Enabled: true}}
	for i := range 12 {
		board.Widgets = append(board.Widgets, app.DashboardWidget{
			ID: fmt.Sprintf("sum-%d", i), Type: "kpi", Source: source, Measure: "amount", Aggregation: "sum",
			FilterQuery: &app.Filter{Field: "department", Op: "eq", Value: fmt.Sprint(i)},
		})
	}
	filter := []app.Filter{{Field: "department", Op: "eq", Value: "7"}}
	report := app.ReportConfig{
		ResourcePolicy: app.ResourcePolicy{Enabled: true}, Source: source,
		CanSearch: true, CanEdit: true, UseSummary: true, SortRules: []string{"id asc"},
		FixedFilters: filter, Fields: []app.ReportField{
			{FieldName: "id", IsShow: true}, {FieldName: "department"},
			{FieldName: "amount", IsShow: true, CanEdit: true, CanSummary: true},
		},
	}
	begin := time.Now()
	editorSave(t, a, "bench-board", "dashboard", board, 0)
	t.Logf("business save-dashboard widgets=12 elapsed=%v", time.Since(begin))
	editorMenu(t, a, "bench-menu-a", "bench-board", "dashboard")
	editorSave(t, a, "bench-report", "report", report, 0)
	editorMenu(t, a, "bench-menu-b", "bench-report", "report")
	if os.Getenv("RIGHTDATA_CAPACITY_DESKTOP") == "1" {
		serveDesktopCapacity(t, a, base, board)
		return
	}
	measureDashboardRefresh(t, a, client, base, session.AccessToken, board.Widgets)
	for _, op := range []string{"list-tables", "schema", "count", "query-audit", "data-audit"} {
		begin := time.Now()
		for range 12 {
			switch op {
			case "list-tables":
				names, err := a.ListTables(ctx, "capacity")
				if err != nil || len(names) != 2 {
					t.Fatalf("tables=%v err=%v", names, err)
				}
			case "schema":
				fields, err := a.Schema(ctx, "capacity", "metrics")
				if err != nil || len(fields) != 4 || !fields[0].PrimaryKey {
					t.Fatalf("schema=%v err=%v", fields, err)
				}
			case "count":
				var count int
				if err := db.DB.QueryRowContext(ctx, "SELECT count(*) FROM metrics WHERE department=?", 7).Scan(&count); err != nil || count != 1000 {
					t.Fatalf("count=%d err=%v", count, err)
				}
			case "query-audit":
				a.QueryAudit(ctx, "capacity", "metrics", "structured", "SELECT count(*) FROM metrics", "success", 0)
			case "data-audit":
				a.Audit(ctx, session.User.ID, "data", "query", "capacity/metrics", "success", 0)
			}
		}
		t.Logf("business %s n=12 mean=%v", op, time.Since(begin)/12)
	}
	const table = "/api/v1/datasets/capacity/tables/metrics/query"
	for _, run := range []struct{ name, path string }{
		{"structured", table}, {"report", "/api/v1/resources/bench-report/execute"}, {"dashboard", "/api/v1/resources/bench-board/execute"},
	} {
		for _, concurrency := range []int{1, 8} {
			n := 12
			if concurrency > 1 {
				n = 48
			}
			samples := make([]time.Duration, n)
			ids := make([]any, n)
			var wg sync.WaitGroup
			before := a.DB.Stats()
			begin := time.Now()
			for worker := range concurrency {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for i := worker; i < n; i += concurrency {
						body := map[string]any{"limit": 50, "offset": i % 10 * 50}
						switch run.name {
						case "structured":
							body["fields"], body["filters"], body["orderBy"] = []string{"id", "amount"}, filter, []app.Order{{Field: "id"}}
						case "dashboard":
							body = map[string]any{"widgetId": fmt.Sprintf("sum-%d", i%12)}
						}
						payload, err := json.Marshal(body)
						if err != nil {
							t.Error(err)
							return
						}
						started := time.Now()
						id, err := checkBusinessResponse(client, base+run.path, session.AccessToken, run.name, payload, i)
						if err != nil {
							t.Error(run.name, err)
							return
						}
						ids[i], samples[i] = id, time.Since(started)
					}
				}()
			}
			wg.Wait()
			if t.Failed() {
				t.FailNow()
			}
			elapsed := time.Since(begin)
			wait := a.DB.Stats().WaitDuration - before.WaitDuration
			sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
			checkBusinessAudits(t, a, ids, run.name)
			t.Logf("business %s n=%d c=%d rps=%.2f p50=%v p95=%v poolWaitPerRequest=%v", run.name,
				n, concurrency, float64(n)/elapsed.Seconds(), samples[(n-1)/2], samples[(n*95-1)/100], wait/time.Duration(n))
		}
	}
}

// Only the opt-in desktop benchmark uses the SSH session's stdin. The test
// server stays on loopback and is torn down on EOF, failure or timeout.
func serveDesktopCapacity(t *testing.T, a *app.App, base string, board app.DashboardConfig) {
	raw, err := json.Marshal(board)
	if err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	if err := json.Unmarshal(raw, &body); err != nil {
		t.Fatal(err)
	}
	body["editorVersion"], body["filters"], body["definitionIds"] = 2, []any{}, []string{}
	for i, item := range body["widgets"].([]any) {
		widget := item.(map[string]any)
		widget["title"], widget["valueFormat"] = fmt.Sprintf("部门 %d", i), "raw"
		source := widget["source"].(map[string]any)
		source["connectionId"], source["fields"] = "capacity", []any{}
		wide := map[string]int{"x": i % 4 * 3, "y": i / 4 * 3, "w": 3, "h": 3}
		narrow := map[string]int{"x": 0, "y": i * 3, "w": 4, "h": 3}
		widget["layouts"] = map[string]any{"lg": wide, "md": narrow, "sm": narrow}
	}
	editorSave(t, a, "bench-board", "dashboard", body, 1)
	fmt.Printf("DESKTOP_READY %s %s\n", base, a.InstanceID)
	var result struct {
		Runs int
		IDs  []any
	}
	done := make(chan error, 1)
	go func() { done <- json.NewDecoder(os.Stdin).Decode(&result) }()
	select {
	case err := <-done:
		if err != nil || result.Runs < 1 || len(result.IDs) < result.Runs {
			t.Fatalf("desktop run did not finish: %v", err)
		}
	case <-time.After(3 * time.Minute):
		t.Fatal("desktop run timed out")
	}
	checkDashboardRefreshAudits(t, a, result.IDs, result.Runs*len(board.Widgets))
	t.Logf("desktop verified runs=%d requests=%d queries=%d", result.Runs, len(result.IDs), result.Runs*len(board.Widgets))
}

// One user-visible refresh. Older servers execute the same twelve saved
// widgets separately. Both paths verify the numbers and all query records.
func measureDashboardRefresh(t *testing.T, a *app.App, client *http.Client, base, token string, widgets []app.DashboardWidget) {
	url := base + "/api/v1/resources/bench-board"
	view := httpJSON(t, client, "GET", url, token, nil, 200)
	var config struct{ MetricBatchSize, Version int }
	if err := json.Unmarshal(view.Data, &config); err != nil {
		t.Fatal(err)
	}
	keys := make([]string, len(widgets))
	for i, widget := range widgets {
		keys[i] = widget.ID
	}
	const runs = 12
	samples := make([]time.Duration, runs)
	var ids []any
	for n := range runs {
		start := time.Now()
		if config.MetricBatchSize >= len(keys) {
			res := httpJSON(t, client, "POST", url+"/metrics", token, map[string]any{"version": config.Version, "widgetIds": keys}, 200)
			var result struct{ Items map[string]app.QueryResult }
			if err := json.Unmarshal(res.Data, &result); err != nil || len(result.Items) != len(keys) {
				t.Fatalf("metric batch: %d %v", len(result.Items), err)
			}
			for i, id := range keys {
				item := result.Items[id]
				if item.Total != 1 || len(item.Rows) != 1 || item.Rows[0]["value"] != float64(499500000+10000*i) {
					t.Fatalf("widget %s: %+v", id, item)
				}
			}
			ids = append(ids, res.RequestID)
		} else {
			requests := make([]any, len(keys))
			var wg sync.WaitGroup
			for i, id := range keys {
				wg.Add(1)
				go func() {
					defer wg.Done()
					body, _ := json.Marshal(map[string]any{"widgetId": id})
					requestID, err := checkBusinessResponse(client, url+"/execute", token, "dashboard", body, i)
					if err != nil {
						t.Error(id, err)
						return
					}
					requests[i] = requestID
				}()
			}
			wg.Wait()
			if t.Failed() {
				t.FailNow()
			}
			ids = append(ids, requests...)
		}
		samples[n] = time.Since(start)
	}
	checkDashboardRefreshAudits(t, a, ids, runs*len(keys))
	sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
	t.Logf("business refresh n=%d widgets=%d requests=%d queries=%d p50=%v p95=%v",
		runs, len(keys), len(ids), runs*len(keys), samples[(runs-1)/2], samples[(runs*95-1)/100])
}

func checkDashboardRefreshAudits(t *testing.T, a *app.App, ids []any, expected int) {
	t.Helper()
	var queries, requests int
	err := a.DB.QueryRow(`SELECT
		(SELECT count(*) FROM rdlog.main.query_logs WHERE query_kind='dashboard' AND outcome='success' AND request_id IN (SELECT unnest(?::VARCHAR[]))),
		(SELECT count(DISTINCT request_id) FROM rdlog.main.audit WHERE category='access' AND outcome='ok' AND request_id IN (SELECT unnest(?::VARCHAR[])))`,
		ids, ids).Scan(&queries, &requests)
	if err != nil || queries != expected || requests != len(ids) {
		t.Fatalf("dashboard logs: %d queries, %d requests, %v", queries, requests, err)
	}
}

func checkBusinessResponse(client *http.Client, url, token, name string, body []byte, i int) (string, error) {
	req, err := http.NewRequest("POST", url, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	var reply struct {
		Code, Message, RequestID string
		Data                     app.ResourceDataResult
	}
	if err := json.NewDecoder(res.Body).Decode(&reply); err != nil || res.StatusCode != 200 || reply.Code != "ok" ||
		reply.RequestID == "" || res.Header.Get("X-Request-ID") != reply.RequestID {
		return "", fmt.Errorf("%d %s %s %v", res.StatusCode, reply.Code, reply.Message, err)
	}
	data := reply.Data
	if name == "dashboard" {
		if data.Total != 1 || len(data.Rows) != 1 || data.Rows[0]["value"] != float64(499500000+10000*(i%12)) {
			return "", fmt.Errorf("widget %d: %+v", i%12, data.Rows)
		}
		return reply.RequestID, nil
	}
	if data.Total != 1000 || len(data.Rows) != 50 {
		return "", fmt.Errorf("total=%d rows=%d", data.Total, len(data.Rows))
	}
	for row, got := range data.Rows {
		id := (i%10*50+row)*100 + 7
		if len(got) != 2 || got["id"] != fmt.Sprint(id) || got["amount"] != float64(id*10) {
			return "", fmt.Errorf("id %d got %v", id, got)
		}
	}
	if name == "report" && (len(data.RowTokens) != 50 || data.Summary["amount"] != float64(499570000)) {
		return "", fmt.Errorf("row tokens=%d summary=%v", len(data.RowTokens), data.Summary)
	}
	return reply.RequestID, nil
}

func checkBusinessAudits(t *testing.T, a *app.App, ids []any, kind string) {
	t.Helper()
	for _, query := range []struct {
		table, predicate string
		structuredOnly   bool
	}{
		{"query_logs", "dataset_id='capacity' AND table_name='metrics' AND outcome='success' AND query_kind=?", false},
		{"audit", "category='access' AND outcome='ok' AND action='POST'", false},
		{"audit", "category='data' AND outcome='success' AND action='query'", true},
	} {
		if query.structuredOnly && kind != "structured" {
			continue
		}
		args := []any{ids}
		if query.table == "query_logs" {
			args = append(args, kind)
		}
		var n, distinct int
		err := a.DB.QueryRow("SELECT count(*),count(DISTINCT request_id) FROM rdlog.main."+query.table+
			" WHERE request_id IN (SELECT unnest(?::VARCHAR[])) AND "+query.predicate, args...).Scan(&n, &distinct)
		if err != nil || n != len(ids) || distinct != n {
			t.Fatalf("%s %s: %d records, %d IDs for %d requests: %v", kind, query.predicate, n, distinct, len(ids), err)
		}
	}
}
