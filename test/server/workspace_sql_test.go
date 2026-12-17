package server_test

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"server/app"
)

func TestWorkspaceSQL(t *testing.T) {
	a, base, client := screenStartServer(t)
	prepareBusinessDataset(t, a, "east")
	prepareBusinessDataset(t, a, "west")
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	exec := func(q string, confirm bool, code int) app.WorkspaceSQLRes {
		t.Helper()
		raw := screenJSON(t, client, http.MethodPost, base+"/api/v1/datasets/east/sql:execute", admin.AccessToken, map[string]string{"Idempotency-Key": app.NewID()}, map[string]any{"sql": q, "confirm": confirm}, code)
		var res app.WorkspaceSQLRes
		if code == 200 {
			if err := json.Unmarshal(raw.Data, &res); err != nil {
				t.Fatal(err)
			}
		}
		return res
	}
	if !exec("create view v as select region,amount from sales", false, 200).Confirm {
		t.Fatal("no confirmation")
	}
	exec("create view v as select region,amount from sales;create table extra as select * from v;alter table extra add column note varchar;update extra set note='a;b';", true, 200)
	if res := exec("with x as (select * from extra) select x.region, row_number() over(order by x.amount) n from x join v using(region)", false, 200); res.Total != 2 {
		t.Fatal(res)
	}
	if res := exec(`select a.id,b.id from "east.duckdb".sales a join "west.duckdb".sales b on a.id=b.id`, false, 200); res.Total != 2 {
		t.Fatal(res)
	}
	ctx := userContext(t, editorAdmin())
	reader := userContext(t, &app.User{ID: "reader", Permissions: []string{"data.read", "sql.execute"}})
	for _, q := range []string{"update sales set amount=0", "create table a as select 1"} {
		_, err := (&app.DataController{App: a}).WorkspaceSQL(reader, &app.WorkspaceSQLReq{DatasetID: "east", SQL: q, Confirm: true})
		requireAPIError(t, err, 403, "forbidden")
	}
	report := editorReport()
	report.Source.DatasetID = "east"
	report.Source.Table = "v"
	report.Fields = report.Fields[1:3]
	report.SortRules = []string{"region asc"}
	report.CanEdit = false
	report.CanDelete = false
	report.CanAdd = false
	editorSave(t, a, "sql-view-report", "report", report, 0)
	tables, err := a.ListTables(ctx, "east")
	if err != nil || !slices.Contains(tables, "v") {
		t.Fatal(tables, err)
	}
	if f, err := a.Schema(ctx, "east", "v"); err != nil || len(f) != 2 {
		t.Fatal(f, err)
	}
	exec("insert into extra(region,amount) values ('n',1);delete from extra where region='n'", true, 200)
	exec("delete from extra; select * from missing_table", true, 400)
	if res := exec("select * from extra", false, 200); res.Total != 2 {
		t.Fatal("rollback", res)
	}
	exec(`create view cross_v as select b.id from "west.duckdb".sales b`, true, 200)
	if res := exec("select * from cross_v", false, 200); res.Total != 2 {
		t.Fatal(res)
	}
	res, err := a.Query(ctx, app.QueryRequest{DatasetID: "east", Table: "cross_v"})
	if err != nil || res.Total != 2 {
		t.Fatal(res, err)
	}
	raw := screenJSON(t, client, http.MethodPost, base+"/api/v1/data-files/east/backups", admin.AccessToken, map[string]string{"Idempotency-Key": app.NewID()}, map[string]any{}, 200)
	var backup app.BackupDataFileRes
	if err := json.Unmarshal(raw.Data, &backup); err != nil {
		t.Fatal(err)
	}
	requireJobSucceeded(t, waitBusinessHTTPJob(t, client, base, admin.AccessToken, backup.JobID).Job)
	exec("drop view cross_v", true, 200)
	exec("show tables", false, 200)
	exec("describe extra", false, 200)
	exec("explain select * from extra", false, 200)
	exec("merge into extra using sales on extra.region=sales.region when matched then update set note='updated'", true, 200)
	exec("truncate table extra;drop table extra", true, 200)
	if _, err := a.DatasetDB(ctx, "system"); err == nil {
		t.Fatal("system database exposed")
	}
	if entries, err := os.ReadDir(filepath.Join(a.Config.DataDir, "databases", "sql-stage")); err != nil || len(entries) > 0 {
		t.Fatal("temporary snapshot leaked", entries, err)
	}
	for _, q := range []string{"attach 'test' as x", "select * from rdlog.main.audit", "select * from system.users", "select * from _rd_operations", "select * from read_csv('test.csv')", "copy sales to 'test'", "call shell('test')", "load httpfs", "set enable_external_access=true", "select * from query('select 1')", "select * from 'test.csv'"} {
		exec(q, true, 403)
	}
}
