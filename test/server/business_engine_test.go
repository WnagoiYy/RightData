package server_test

import (
	"fmt"
	"server/app"
	"testing"
)

func TestBusinessEngineLiveViews(t *testing.T) {
	dir := runtimeTempDir(t)
	a := openTestApp(t, dir)
	for _, id := range []string{"east", "west"} {
		prepareBusinessDataset(t, a, id)
	}
	ctx := userContext(t, editorAdmin())
	query := func(id, q string) int {
		t.Helper()
		r, e := (&app.DataController{App: a}).WorkspaceSQL(ctx, &app.WorkspaceSQLReq{DatasetID: id, SQL: q, Confirm: true, Key: app.NewID()})
		if e != nil {
			t.Fatal(q, e)
		}
		return int(r.Total)
	}
	prepareBusinessDataset(t, a, "central")
	query("central", `create view via_west as select id from "west.duckdb".sales`)
	query("east", `create view live_sales as select id from "central.duckdb".via_west`)
	query("west", "delete from sales where region='south'")
	if query("east", "select * from live_sales") != 1 || query("east", "select * from sales") != 2 {
		t.Fatal("stale view or wrong default catalog")
	}
	if e := a.Close(); e != nil {
		t.Fatal(e)
	}
	a = openTestApp(t, dir)
	if query("east", "select * from live_sales") != 1 {
		t.Fatal("view not restored")
	}
	for _, id := range []string{"east", "west"} {
		d, e := a.DatasetDB(ctx, id)
		if e != nil {
			t.Fatal(e)
		}
		var n int
		if e = d.DB.QueryRow("select count(*) from duckdb_databases() where not internal and database_name not in ('memory','db_east','db_west','db_central')").Scan(&n); e != nil || n != 0 {
			t.Fatal(n, e)
		}
		d.DB.SetMaxIdleConns(0)
	}
	done := make(chan error, 2)
	for _, id := range []string{"east", "west"} {
		go func(id string) {
			other := "east"
			if id == "east" {
				other = "west"
			}
			for i := 0; i < 5; i++ {
				r, e := (&app.DataController{App: a}).WorkspaceSQL(ctx, &app.WorkspaceSQLReq{DatasetID: id, SQL: fmt.Sprintf(`select a.id from sales a join "%s.duckdb".sales b using(id) where current_database()='db_%s'`, other, id)})
				if e != nil || r.Total != 1 {
					done <- fmt.Errorf("catalog %s: %v %v", id, r, e)
					return
				}
			}
			done <- nil
		}(id)
	}
	for i := 0; i < 2; i++ {
		if e := <-done; e != nil {
			t.Error(e)
		}
	}
}

func TestBusinessEngineDetach(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	ctx := userContext(t, editorAdmin())
	for _, id := range []string{"left", "right"} {
		prepareBusinessDataset(t, a, id)
		d, err := a.DatasetDB(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = d.DB.Exec("select * from sales"); err != nil {
			t.Fatal(err)
		}
	}
	files := &app.FilesController{App: a}
	owner := userContext(t, &app.User{ID: "test-owner", Permissions: []string{"datasets.manage"}, MenuIDs: []string{"page:databases"}})
	if _, err := files.DeleteDataFile(owner, &app.DeleteDataFileReq{ID: "right"}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.DatasetDB(ctx, "right"); err == nil {
		t.Fatal("deleted catalog reused")
	}
	d, err := a.DatasetDB(ctx, "left")
	if err != nil {
		t.Fatal(err)
	}
	var n int
	if err = d.DB.QueryRow("select count(*) from sales where not exists(select 1 from duckdb_databases() where database_name='db_right')").Scan(&n); err != nil || n != 2 {
		t.Fatal(n, err)
	}
}
