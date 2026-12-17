package server_test

import (
	"context"
	"fmt"
	"server/app"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestReportConcurrency(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	const id = "editor-db"
	prepareBusinessDataset(t, a, id)
	prepareBusinessDataset(t, a, "remote")
	editorSave(t, a, "editor-report", "report", editorReport(), 0)
	editorMenu(t, a, "editor-menu", "editor-report", "report")
	admin := userContext(t, editorAdmin())
	user := userContext(t, editorRoleUser(t, a, "menu:editor-menu"))
	db, err := a.DatasetDB(admin, id)
	if err != nil {
		t.Fatal(err)
	}
	reports := &app.ResourceController{App: a}
	sql := &app.DataController{App: a}
	read := func(total int64) error {
		ctx, cancel := context.WithTimeout(user, 3*time.Second)
		defer cancel()
		r, e := reports.Execute(ctx, &app.ResourceExecuteReq{ID: "editor-report", Limit: 1})
		if e != nil {
			return e
		}
		if r.Total != total || len(r.Rows) != 1 {
			return fmt.Errorf("unexpected report total %d, expected %d", r.Total, total)
		}
		return nil
	}
	start := time.Now()
	if e := read(1); e != nil {
		t.Fatal(e)
	}
	t.Log("initial report", time.Since(start))
	batch := func(label string, total int64) {
		const n = 8
		durations := make([]time.Duration, n)
		errs := make(chan error, n)
		for i := range n {
			go func() {
				begin := time.Now()
				err := read(total)
				durations[i] = time.Since(begin)
				errs <- err
			}()
		}
		for range n {
			if err := <-errs; err != nil {
				t.Fatal(err)
			}
		}
		slices.Sort(durations)
		t.Logf("%s: 8 concurrent report requests median=%v max=%v", label, (durations[3]+durations[4])/2, durations[n-1])
	}
	batch("idle", 1)
	// Occupy both streaming readers. A third regular read must be cancellable.
	hold := make(chan struct{})
	release := sync.OnceFunc(func() { close(hold) })
	defer release()
	ready := make(chan struct{}, 2)
	done := make(chan error, 2)
	for range 2 {
		go func() {
			n, e := a.StreamQuery(admin, app.QueryRequest{DatasetID: id, Table: "sales"}, "read", func([]app.Field) error { ready <- struct{}{}; <-hold; return nil }, func([]any) error { return nil })
			if e == nil && n != 2 {
				e = fmt.Errorf("stream changed during write: %d", n)
			}
			done <- e
		}()
	}
	for range 2 {
		select {
		case <-ready:
		case e := <-done:
			t.Fatal("stream ended early", e)
		case <-time.After(4 * time.Second):
			t.Fatal("readers serialized")
		}
	}
	wait, cancel := context.WithTimeout(admin, 100*time.Millisecond)
	_, e := a.Query(wait, app.QueryRequest{DatasetID: id, Table: "sales"})
	cancel()
	if e == nil {
		t.Fatal("unbounded regular readers")
	}
	start = time.Now()
	if e := read(1); e != nil {
		t.Fatal(e)
	}
	t.Log("report with both general readers occupied", time.Since(start))
	// Concurrent retries use the same receipt and commit just once.
	writes := make(chan error, 4)
	for range 4 {
		go func() {
			ctx, cancel := context.WithTimeout(admin, 4*time.Second)
			defer cancel()
			_, e := a.Mutate(ctx, app.MutationRequest{DatasetID: id, Table: "sales", IdempotencyKey: "parallel-insert", Operations: []app.RecordMutation{{Action: "insert", Values: map[string]any{"id": "9007199254740995", "region": "north", "amount": "30.75", "secret": "once"}}}})
			writes <- e
		}()
	}
	for range 4 {
		if e := <-writes; e != nil {
			t.Fatal(e)
		}
	}
	if e := read(2); e != nil {
		t.Fatal(e)
	}
	wait, cancel = context.WithTimeout(admin, 200*time.Millisecond)
	_, e = sql.WorkspaceSQL(wait, &app.WorkspaceSQLReq{DatasetID: id, SQL: "alter table sales add column extra varchar", Confirm: true, Key: app.NewID()})
	cancel()
	if e == nil {
		t.Fatal("DDL overlapped active streams")
	}
	release()
	for range 2 {
		if e := <-done; e != nil {
			t.Fatal(e)
		}
	}
	tx, e := db.DB.BeginTx(admin, nil)
	if e != nil {
		t.Fatal(e)
	}
	defer tx.Rollback()
	if _, e = tx.Exec("delete from sales where region='north'"); e != nil {
		t.Fatal(e)
	}
	if e = read(2); e != nil {
		t.Fatal(e)
	}
	if e = tx.Rollback(); e != nil {
		t.Fatal(e)
	}
	if e = read(2); e != nil {
		t.Fatal(e)
	}
	// Run an actual CPU-bound cross-catalog statement and check completion order.
	long := make(chan error, 1)
	start = time.Now()
	go func() {
		_, e := sql.WorkspaceSQL(admin, &app.WorkspaceSQLReq{DatasetID: id, SQL: `select sum(hash(i)) from range(150000000) t(i) cross join (select count(*) n from "remote.duckdb".sales) s where n>0`})
		long <- e
	}()
	for db.DB.Stats().InUse == 0 {
		select {
		case e := <-long:
			t.Fatal("SQL stopped early", e)
		case <-time.After(time.Millisecond):
		}
	}
	time.Sleep(40 * time.Millisecond)
	reportStart := time.Now()
	if e = read(2); e != nil {
		t.Fatal(e)
	}
	t.Log("report during cross-catalog SQL", time.Since(reportStart))
	batch("during SQL", 2)
	select {
	case e := <-long:
		t.Fatal("report did not finish first", e)
	default:
	}
	wait, cancel = context.WithTimeout(admin, 60*time.Millisecond)
	_, e = sql.WorkspaceSQL(wait, &app.WorkspaceSQLReq{DatasetID: "remote", SQL: "select 1"})
	cancel()
	if e == nil {
		t.Fatal("analysis limit not applied")
	}
	if e = <-long; e != nil {
		t.Fatal(e)
	}
	t.Log("cross-catalog SQL", time.Since(start))
	if _, e = sql.WorkspaceSQL(admin, &app.WorkspaceSQLReq{DatasetID: id, SQL: "alter table sales add column extra varchar", Confirm: true, Key: app.NewID()}); e != nil {
		t.Fatal(e)
	}
	if e = read(2); e != nil {
		t.Fatal(e)
	}
}
