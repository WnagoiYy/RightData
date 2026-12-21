package server_test

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"server/app"
)

func TestDatabaseMaintenanceInterruptedDelete(t *testing.T) {
	dir := runtimeTempDir(t)
	a := openTestApp(t, dir)
	id := app.NewID()
	path := prepareBusinessDataset(t, a, id)
	if err := a.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path, path+".rd-deleting"); err != nil {
		t.Fatal(err)
	}
	removed := filepath.Join(filepath.Dir(path), app.NewID()+".duckdb.rd-deleting")
	if err := os.WriteFile(removed, []byte("pending"), 0600); err != nil {
		t.Fatal(err)
	}
	restored := openTestApp(t, dir)
	if _, err := os.Stat(removed); !os.IsNotExist(err) {
		t.Fatal("deleted file not reclaimed", err)
	}
	db, err := restored.DatasetDB(testContext(t), id)
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err = db.DB.QueryRow("select count(*) from sales").Scan(&count); err != nil || count != 2 {
		t.Fatal(count, err)
	}
}

func TestDatabaseMaintenanceListScale(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	c := &app.FilesController{App: a}
	ctx := userContext(t, editorAdmin())
	tx, err := a.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	for i := 0; i < 200; i++ {
		id := fmt.Sprintf("list%d", i)
		path := filepath.Join(a.Config.DataDir, "databases", id+".duckdb")
		if err := os.WriteFile(path, []byte("test"), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec("insert into data_files(id,name,kind,source_id,path,password,owner_id,created_at) values(?,?,'business','',?,'pwd','owner',now())", id, id+".duckdb", path); err != nil {
			t.Fatal(err)
		}
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"first", "second"} {
		if _, err := c.CreateConnection(ctx, &app.CreateConnectionReq{FileID: "list0", Name: name}); err != nil {
			t.Fatal(err)
		}
	}
	var samples []time.Duration
	for i := 0; i < 6; i++ {
		start := time.Now()
		result, err := c.ListDataFiles(ctx, &app.ListDataFilesReq{})
		if err != nil {
			t.Fatal(err)
		}
		if i > 0 {
			samples = append(samples, time.Since(start))
		}
		n := 0
		for _, f := range result.Items {
			if !strings.HasPrefix(f.ID, "list") {
				continue
			}
			n++
			if f.Size != 4 || !f.HasPassword || f.Connections == nil {
				t.Fatal(f)
			}
			if f.ID == "list0" && (len(f.Connections) != 2 || f.Connections[0].Name != "first") {
				t.Fatal(f)
			}
		}
		if n != 200 {
			t.Fatal(n)
		}
	}
	slices.Sort(samples)
	t.Log("200 files median", samples[2])
}

func TestCSVPartialAppend(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "batch")
	user := persistedUser(t, a, "partial-user", "*")
	db, err := a.DatasetDB(testContext(t), "batch")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.Exec("CREATE TABLE partial_rows(id BIGINT PRIMARY KEY, amount INTEGER DEFAULT 7, note VARCHAR, extra VARCHAR)"); err != nil {
		t.Fatal(err)
	}
	var csv strings.Builder
	csv.WriteString("note,id\n")
	for i := 0; i < 2000; i++ {
		fmt.Fprintf(&csv, "note,%d\n", i)
	}
	spec := app.ImportJobSpec{DatasetID: "batch", Table: "partial_rows", Mode: "append", UploadID: storeImportCSV(t, a, user.ID, csv.String())}
	start := time.Now()
	requireJobSucceeded(t, createImportAndWait(t, a, user, app.NewID(), spec))
	t.Log("partial 2000", time.Since(start))
	var n int
	if err = db.DB.QueryRow("select count(*) from partial_rows where amount=7 and note='note' and extra is null").Scan(&n); err != nil || n != 2000 {
		t.Fatal(n, err)
	}
}

func TestImportStatusWriteConflict(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "conflict")
	user := persistedUser(t, a, "conflict-user", "*")
	ctx := userContext(t, user)
	db, err := a.DatasetDB(ctx, "conflict")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.Exec("create table imported(id integer)"); err != nil {
		t.Fatal(err)
	}
	spec := app.ImportJobSpec{DatasetID: "conflict", Table: "imported", Mode: "append", UploadID: storeImportCSV(t, a, user.ID, "id\n1\n")}
	c := &app.JobsController{App: a}
	key := app.NewID()
	// Hold the business write until the system job has entered running state.
	db.Mu.Lock()
	locked := true
	defer func() {
		if locked {
			db.Mu.Unlock()
		}
	}()
	created, err := c.CreateImportJob(ctx, &app.CreateImportJobReq{ImportJobSpec: spec, IdempotencyKey: key})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(20 * time.Second)
	for {
		current, e := c.GetJob(ctx, &app.GetJobReq{ID: created.JobID})
		if e != nil {
			t.Fatal(e)
		}
		if current.State == "running" {
			break
		}
		if current.State != "queued" || time.Now().After(deadline) {
			t.Fatal(current.State)
		}
		time.Sleep(10 * time.Millisecond)
	}
	tx, err := a.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.Exec("update jobs set state='blocked' where id=?", created.JobID); err != nil {
		t.Fatal(err)
	}
	db.Mu.Unlock()
	locked = false
	// Wait for the actual commit, then keep the system row locked past the retries.
	var count int
	for count == 0 {
		if err = db.DB.QueryRow("select count(*) from imported").Scan(&count); err != nil {
			t.Fatal(err)
		}
		if time.Now().After(deadline) {
			t.Fatal("import not committed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(600 * time.Millisecond)
	if err = tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	requireJobSucceeded(t, createImportAndWait(t, a, user, key, spec))
	if err = db.DB.QueryRow("select count(*) from imported").Scan(&count); err != nil || count != 1 {
		t.Fatal(count, err)
	}
}

func TestEditorReportVisibleProjection(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "editor-db")
	report := editorReport()
	report.CanEdit = false
	report.CanDelete = false
	report.FixedFilters = nil
	editorSave(t, a, "projected", "report", report, 0)
	editorMenu(t, a, "projected-menu", "projected", "report")
	ctx := userContext(t, editorRoleUser(t, a, "menu:projected-menu"))
	c := &app.ResourceController{App: a}
	full, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "projected"})
	if err != nil {
		t.Fatal(err)
	}
	reduced, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "projected", VisibleOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(full.RowTokens) != 2 || len(reduced.RowTokens) != 0 || reduced.Total != 2 || len(reduced.Rows) != 2 || len(reduced.Rows[0]) != 2 || reduced.Rows[0]["region"] != "north" {
		t.Fatal(reduced)
	}
}
