package server_test

import (
	"fmt"
	"strings"
	"testing"

	"server/app"
)

func TestCollectorDeliveryReplaysChunksAndRecoversCommittedRows(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "daily")
	ctx := userContext(t, &app.User{ID: "operator", Permissions: []string{"*"}})
	c := &app.CollectorController{App: a}
	db, err := a.DatasetDB(ctx, "daily")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.ExecContext(ctx, "CREATE TABLE daily_metrics(city VARCHAR)"); err != nil {
		t.Fatal(err)
	}
	start := &app.CollectorStartReq{IdempotencyKey: "flow:20261123:metrics", DatasetID: "daily", Table: "daily_metrics", Mode: "append"}
	upload, err := c.Start(ctx, start)
	if err != nil {
		t.Fatal(err)
	}
	zero, one, two := 0, 1, 2
	chunk := &app.CollectorUploadReq{ID: upload.ID, Offset: &zero, Rows: []map[string]any{{"city": "贵阳"}}}
	for i := 0; i < 2; i++ {
		out, err := c.Chunks(ctx, chunk)
		if err != nil || out.RowCount != 1 {
			t.Fatalf("replay returned %v, %v", out, err)
		}
	}
	other := userContext(t, &app.User{ID: "another-operator", Permissions: []string{"*"}})
	_, err = c.Chunks(other, chunk)
	requireAPIError(t, err, 404, "collection_not_found")
	chunk.Rows[0]["city"] = "遵义"
	_, err = c.Chunks(ctx, chunk)
	requireAPIError(t, err, 409, "collection_chunk_conflict")
	commit := &app.CollectorCommitReq{ID: upload.ID, ExpectedRows: &two}
	_, err = c.Commit(ctx, commit)
	requireAPIError(t, err, 409, "collection_incomplete")
	chunk.Offset = &one
	if _, err = c.Chunks(ctx, chunk); err != nil {
		t.Fatal(err)
	}
	if _, err = c.Commit(ctx, commit); err != nil {
		t.Fatal(err)
	}
	// Model process loss between the business DB commit and the registry update.
	if _, err = a.DB.ExecContext(ctx, "UPDATE collection_uploads SET state='open' WHERE id=?", upload.ID); err != nil {
		t.Fatal(err)
	}
	out, err := c.Commit(ctx, commit)
	if err != nil || out.State != "committed" {
		t.Fatalf("recovery returned %v, %v", out, err)
	}
	out, err = c.Start(ctx, start)
	if err != nil || out.ID != upload.ID || out.State != "committed" {
		t.Fatalf("restart returned %v, %v", out, err)
	}
	var rows, cities int
	if err = db.DB.QueryRowContext(ctx, "SELECT count(*), count(DISTINCT city) FROM daily_metrics").Scan(&rows, &cities); err != nil || rows != 2 || cities != 2 {
		t.Fatalf("committed rows %d, cities %d, err %v", rows, cities, err)
	}
}

func TestCollectorBatchPreservesTypesDefaultsAndRollsBack(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "sync")
	ctx := userContext(t, &app.User{ID: "operator", Permissions: []string{"*"}})
	c := &app.CollectorController{App: a}
	db, err := a.DatasetDB(ctx, "sync")
	if err != nil {
		t.Fatal(err)
	}
	start := &app.CollectorStartReq{IdempotencyKey: "missing", DatasetID: "sync", Table: "sync_rows", Mode: "append"}
	_, err = c.Start(ctx, start)
	requireAPIError(t, err, 404, "collection_target_missing")
	if _, err := db.DB.ExecContext(ctx, "CREATE TABLE sync_rows(id INTEGER PRIMARY KEY, code VARCHAR, city VARCHAR DEFAULT '贵阳')"); err != nil {
		t.Fatal(err)
	}
	send := func(key, mode string, rows []map[string]any) error {
		t.Helper()
		start.IdempotencyKey, start.Mode = key, mode
		upload, err := c.Start(ctx, start)
		if err != nil {
			t.Fatal(err)
		}
		for offset := 0; offset < len(rows); offset += 250 {
			chunk := &app.CollectorUploadReq{ID: upload.ID, Offset: &offset, Rows: rows[offset:min(len(rows), offset+250)]}
			if _, err := c.Chunks(ctx, chunk); err != nil {
				t.Fatal(err)
			}
			if _, err := c.Chunks(ctx, chunk); err != nil {
				t.Fatal(err)
			}
		}
		expected := len(rows)
		_, err = c.Commit(ctx, &app.CollectorCommitReq{ID: upload.ID, ExpectedRows: &expected})
		return err
	}
	rows := make([]map[string]any, 1001)
	for i := range rows {
		rows[i] = map[string]any{"id": i, "code": fmt.Sprintf("%05d", i)}
	}
	rows[500]["city"] = "遵义"
	if err := send("append", "append", rows); err != nil {
		t.Fatal(err)
	}
	if err := send("bad-columns", "replace", []map[string]any{{"offer_id": "secret-value"}}); err == nil || !strings.Contains(err.Error(), "offer_id") || strings.Contains(err.Error(), "secret-value") {
		t.Fatalf("column diagnostic: %v", err)
	}
	rows[1000]["id"] = 0
	requireAPIError(t, send("replace", "replace", rows), 400, "collection_schema_mismatch")
	var count, expected int
	if err := db.DB.QueryRowContext(ctx, "SELECT count(*),count(*) FILTER (WHERE code=printf('%05d',id) AND city=IF(id=500,'遵义','贵阳')) FROM sync_rows").Scan(&count, &expected); err != nil || count != 1001 || expected != count {
		t.Fatalf("schema, ordering or transaction mismatch: count=%d valid=%d error=%v", count, expected, err)
	}
	if err := send("upsert", "upsert", []map[string]any{{"id": 0, "code": "a"}, {"id": 0, "code": "b"}}); err != nil {
		t.Fatal(err)
	}
	var code string
	if err := db.DB.QueryRowContext(ctx, "SELECT code FROM sync_rows WHERE id=0").Scan(&code); err != nil || code != "b" {
		t.Fatalf("upsert order %q %v", code, err)
	}
	if err := send("mixed", "append", []map[string]any{
		{"id": 1100, "code": "000321"}, {"id": 1101, "code": 12}, {"id": 1102, "code": "张三"}, {"id": 1103, "code": nil},
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.DB.QueryRowContext(ctx, "SELECT code FROM sync_rows WHERE id=1100").Scan(&code); err != nil || code != "000321" {
		t.Fatalf("identifier changed after mixed-type insert: %q %v", code, err)
	}
}

func TestCollectorSQLWindowIsPagedAndStable(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "pages")
	ctx := userContext(t, &app.User{ID: "operator", Permissions: []string{"*"}})
	db, err := a.DatasetDB(ctx, "pages")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.ExecContext(ctx, "CREATE TABLE sync_data AS SELECT i AS id, i%2 AS part FROM range(13) t(i)"); err != nil {
		t.Fatal(err)
	}
	a.Config.MaxResultRows = 3
	for _, tc := range []struct {
		suffix, expected string
		total            int
	}{
		{"", "0 1 2 3 4 5 6 7 8 9 10 11 12 ", 13},
		{"ORDER BY id DESC LIMIT 7 OFFSET 1", "11 10 9 8 7 6 5 ", 7},
		{"ORDER BY part DESC LIMIT 8", "1 3 5 7 9 11 0 2 ", 8},
		{"LIMIT 0", "", 0}, {"OFFSET 10", "10 11 12 ", 3}, {"OFFSET 100", "", 0},
	} {
		var ids string
		for offset := 0; ; {
			page, err := a.QueryControlledSQL(ctx, app.ControlledSQLRequest{DatasetID: "pages", SQL: "SELECT id,part FROM sync_data " + tc.suffix, WorkflowOffset: &offset})
			if err != nil {
				t.Fatal(err)
			}
			if page.WorkflowOffset == nil || *page.WorkflowOffset != offset || page.Total != int64(tc.total) || len(page.Rows) > 3 {
				t.Fatalf("invalid window %s %v", tc.suffix, page)
			}
			for _, row := range page.Rows {
				ids += fmt.Sprint(row["id"]) + " "
			}
			offset += len(page.Rows)
			if offset == tc.total {
				break
			}
			if len(page.Rows) == 0 || offset > tc.total {
				t.Fatal("incomplete workflow page")
			}
		}
		if ids != tc.expected {
			t.Fatalf("window %q got %q", tc.suffix, ids)
		}
	}
	normal, err := a.QueryControlledSQL(ctx, app.ControlledSQLRequest{DatasetID: "pages", SQL: "SELECT id FROM sync_data LIMIT 1 OFFSET 2"})
	if err != nil || normal.Total != 13 || normal.WorkflowOffset != nil || len(normal.Rows) != 1 {
		t.Fatalf("ordinary SQL result changed %#v %v", normal, err)
	}
	for _, statement := range []string{"SELECT part,COUNT(*) AS n FROM sync_data GROUP BY part", "SELECT * FROM sync_data WHERE id=:q"} {
		offset := 0
		page, err := a.QueryControlledSQL(ctx, app.ControlledSQLRequest{DatasetID: "pages", SQL: statement, Params: map[string]any{"q": "2"}, WorkflowOffset: &offset})
		if err != nil || len(page.Rows) < 1 {
			t.Fatalf("workflow query %q failed: %v", statement, err)
		}
	}
}
