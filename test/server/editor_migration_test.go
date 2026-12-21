package server_test

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"server/app"
)

func editorAdmin() *app.User { return &app.User{ID: "editor-admin", Permissions: []string{"*"}} }

func editorSave(t *testing.T, a *app.App, id, kind string, body any, version int64) *app.SharedConfig {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	result, err := (&app.ConfigController{App: a}).Save(userContext(t, editorAdmin()), &app.ConfigSaveReq{ID: id, Kind: kind, Name: id, Body: raw, Version: version, IdempotencyKey: fmt.Sprintf("%s-%d", id, version)})
	if err != nil {
		t.Fatalf("save %s: %v", id, err)
	}
	return result
}

func editorMenu(t *testing.T, a *app.App, id, resource, kind string) {
	t.Helper()
	insertResourceConfig(t, a, id, "menu", id, app.MenuPolicy{Enabled: true, ResourceID: resource, ResourceKind: kind})
}

func editorRoleUser(t *testing.T, a *app.App, menus ...string) *app.User {
	t.Helper()
	user := persistedUser(t, a, "editor-user")
	insertResourceConfig(t, a, "editor-role", "role", "editor-role", map[string]any{"menuIds": menus})
	if _, err := a.DB.ExecContext(testContext(t), "INSERT INTO user_roles(user_id,role_id) VALUES(?,?)", user.ID, "editor-role"); err != nil {
		t.Fatal(err)
	}
	resolved, err := (&app.AuthController{App: a}).GetUser(userContext(t, editorAdmin()), &app.GetUserReq{ID: user.ID})
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

func editorReport() app.ReportConfig {
	return app.ReportConfig{ResourcePolicy: app.ResourcePolicy{Enabled: true}, Source: &app.EditorSource{DatasetID: "editor-db", Table: "sales"}, CanSearch: true, CanAdd: true, CanEdit: true, CanDelete: true, CanDownload: true, UseSummary: true, SortRules: []string{"id asc"}, FixedFilters: []app.Filter{{Field: "region", Op: "eq", Value: "north"}}, Fields: []app.ReportField{
		{FieldName: "id", CanAdd: true, SearchType: "文本精确匹配"},
		{FieldName: "region", IsShow: true, CanAdd: true, CanEdit: true, SearchType: "文本精确匹配", DefaultData: "north"},
		{FieldName: "amount", IsShow: true, CanAdd: true, CanEdit: true, CanSummary: true, SearchType: "数字范围"},
		{FieldName: "secret", DefaultData: "configured-default"},
	}}
}

func TestEditorReportAnalysisUsesVisibleColumnsFiltersAndPermissions(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "editor-db")
	report := editorReport()
	report.CanDownload = false
	report.Fields[2].LabelName = "订单金额"
	editorSave(t, a, "analysis-report", "report", report, 0)
	editorMenu(t, a, "analysis-menu", "analysis-report", "report")
	controller := &app.ResourceController{App: a}
	user := &app.User{ID: "analysis-user", Permissions: []string{"agent.use", "data.read", "resources.read"}, MenuIDs: []string{"page:agent", "menu:analysis-menu"}}
	request := &app.ResourceAnalysisReq{ID: "analysis-report", Version: 1, Filters: []app.Filter{{Field: "amount", Op: "gte", Value: "10"}}}
	result, err := controller.AnalysisRows(userContext(t, user), request)
	if err != nil {
		t.Fatal(err)
	}
	if result.Total != 1 || len(result.Rows) != 1 || len(result.Rows[0]) != 2 || result.Rows[0]["region"] != "north" || result.Rows[0]["amount"] != "10.25" || result.Fields[1].Label != "订单金额" || !result.HasFilters {
		t.Fatalf("incorrect report analysis: %#v", result)
	}
	user.MenuIDs = []string{"menu:analysis-menu"}
	if _, err = controller.AnalysisRows(userContext(t, user), request); err == nil {
		t.Fatal("analysis available without AI assistant menu access")
	}
	user.MenuIDs = []string{"page:agent"}
	if _, err = controller.AnalysisRows(userContext(t, user), request); err == nil {
		t.Fatal("analysis available without report menu access")
	}
	user.MenuIDs = append(user.MenuIDs, "menu:analysis-menu")
	request.Version = 2
	if _, err = controller.AnalysisRows(userContext(t, user), request); err == nil {
		t.Fatal("analysis accepted a stale report version")
	}

	insertResourceConfig(t, a, "legacy-analysis-query", "query", "legacy-analysis-query", map[string]any{
		"query": app.QueryRequest{DatasetID: "editor-db", Table: "sales", Limit: 1},
	})
	editorSave(t, a, "legacy-analysis-report", "report", map[string]any{
		"enabled": true, "definitionIds": []string{"legacy-analysis-query"},
		"columns": []map[string]any{{"key": "amount", "title": "订单金额"}, {"key": "secret", "visible": false}},
	}, 0)
	editorMenu(t, a, "legacy-analysis-menu", "legacy-analysis-report", "report")
	user.MenuIDs = append(user.MenuIDs, "menu:legacy-analysis-menu")
	legacy, err := controller.AnalysisRows(userContext(t, user), &app.ResourceAnalysisReq{
		ID: "legacy-analysis-report", Version: 1, DefinitionID: "legacy-analysis-query",
	})
	if err != nil || legacy.Total <= 1 || len(legacy.Rows) != 1 || len(legacy.Rows[0]) != 1 || len(legacy.Fields) != 1 || legacy.Fields[0].Name != "amount" {
		t.Fatalf("legacy report did not preserve the query limit and displayed columns: %#v %v", legacy, err)
	}
}

func TestEditorReportScopeSummaryMaintenanceAndTokens(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "editor-db")
	db, err := a.DatasetDB(userContext(t, editorAdmin()), "editor-db")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.ExecContext(testContext(t), `INSERT INTO main.sales VALUES(9007199254740995,'north',30.00,'third')`); err != nil {
		t.Fatal(err)
	}
	report := editorReport()
	editorSave(t, a, "editor-report", "report", report, 0)
	editorMenu(t, a, "editor-menu", "editor-report", "report")
	user := editorRoleUser(t, a, "menu:editor-menu")
	ctx := userContext(t, user)
	c := &app.ResourceController{App: a}
	query := func() *app.ResourceDataResult {
		r, e := c.Execute(ctx, &app.ResourceExecuteReq{ID: "editor-report", Limit: 1})
		if e != nil {
			t.Fatal(e)
		}
		return r
	}
	result := query()
	wire, marshalErr := json.Marshal(result)
	if marshalErr != nil || strings.Contains(string(wire), `"summary":`) {
		t.Fatal("report response must not include server aggregates")
	}
	if result.Total != 2 || len(result.Rows) != 1 || len(result.RowTokens) != 1 {
		t.Fatalf("unpaged summary or tokens incorrect: %#v", result)
	}
	if _, exists := result.Rows[0]["id"]; exists {
		t.Fatal("hidden key leaked into report projection")
	}
	filtered, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "editor-report", Params: map[string]any{"amount": []any{"20", "40"}}})
	if err != nil || filtered.Total != 1 {
		t.Fatalf("range filter failed: %#v %v", filtered, err)
	}
	pastEnd, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "editor-report", Offset: 99, Limit: 1})
	if err != nil || pastEnd.Total != 2 || len(pastEnd.Rows) != 0 {
		t.Fatalf("off-page totals: %#v %v", pastEnd, err)
	}
	empty, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "editor-report", Params: map[string]any{"amount": []any{"50", "70"}}})
	if err != nil || empty.Total != 0 || len(empty.Rows) != 0 {
		t.Fatalf("empty result must retain SQL NULL: %#v %v", empty, err)
	}
	mutate := func(key, token string, values map[string]any) (*app.MutationResult, error) {
		return c.MutateRecords(ctx, &app.ResourceMutateReq{ID: "editor-report", Version: 1, IdempotencyKey: key, Operations: []app.ResourceRecordOperation{{Action: "update", RowToken: token, Values: values}}})
	}
	_, err = mutate("readonly", result.RowTokens[0], map[string]any{"secret": "changed"})
	requireAPIError(t, err, 403, "report_field_forbidden")
	_, err = mutate("escape", result.RowTokens[0], map[string]any{"region": "south"})
	requireAPIError(t, err, 403, "report_scope_violation")
	_, err = mutate("tamper", result.RowTokens[0]+"x", map[string]any{"amount": "11.50"})
	requireAPIError(t, err, 403, "invalid_row_token")
	// A validly signed old claim must still be rejected by its time boundary.
	parts := strings.Split(result.RowTokens[0], ".")
	payload, _ := base64.RawURLEncoding.DecodeString(parts[0])
	var claim map[string]any
	_ = json.Unmarshal(payload, &claim)
	claim["expires"] = time.Now().Add(-time.Hour).Unix()
	payload, _ = json.Marshal(claim)
	var secret string
	if err = a.DB.QueryRowContext(testContext(t), "SELECT password FROM data_files WHERE id='system'").Scan(&secret); err != nil {
		t.Fatal(err)
	}
	encoded := base64.RawURLEncoding.EncodeToString(payload)
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(encoded))
	expired := encoded + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	_, err = mutate("expired", expired, map[string]any{"amount": "11.50"})
	requireAPIError(t, err, 409, "stale_row_token")
	other := *user
	other.ID = "another-user"
	_, err = c.MutateRecords(userContext(t, &other), &app.ResourceMutateReq{ID: "editor-report", Version: 1, IdempotencyKey: "cross-user", Operations: []app.ResourceRecordOperation{{Action: "delete", RowToken: result.RowTokens[0]}}})
	requireAPIError(t, err, 403, "invalid_row_token")
	updated, err := mutate("update", result.RowTokens[0], map[string]any{"amount": "11.50"})
	if err != nil || updated.Updated != 1 {
		t.Fatalf("update: %#v %v", updated, err)
	}
	replayed, err := mutate("update", result.RowTokens[0], map[string]any{"amount": "11.50"})
	if err != nil || replayed.Updated != 1 {
		t.Fatalf("idempotent replay: %#v %v", replayed, err)
	}
	_, err = mutate("stale", result.RowTokens[0], map[string]any{"amount": "15"})
	requireAPIError(t, err, 409, "row_changed")
	fresh := query()
	_, err = c.MutateRecords(ctx, &app.ResourceMutateReq{ID: "editor-report", Version: 1, IdempotencyKey: "rollback", Operations: []app.ResourceRecordOperation{{Action: "update", RowToken: fresh.RowTokens[0], Values: map[string]any{"amount": "99"}}, {Action: "update", RowToken: fresh.RowTokens[0], Values: map[string]any{"secret": "blocked"}}}})
	if err == nil {
		t.Fatal("mixed invalid batch succeeded")
	}
	if fmt.Sprint(query().Rows[0]["amount"]) != "11.5" {
		t.Fatal("batch failure did not roll back")
	}
	inserted, err := c.MutateRecords(ctx, &app.ResourceMutateReq{ID: "editor-report", Version: 1, IdempotencyKey: "insert", Operations: []app.ResourceRecordOperation{{Action: "insert", Values: map[string]any{"id": "9007199254740996", "amount": "25"}}}})
	if err != nil || inserted.Inserted != 1 || query().Total != 3 {
		t.Fatalf("insert configured defaults: %#v %v", inserted, err)
	}
	_, err = (&app.DataController{App: a}).Mutate(ctx, &app.MutateAPIRequest{DatasetID: "editor-db", Table: "sales", IdempotencyKey: "bypass", Operations: []app.RecordMutation{{Action: "delete", Filter: &app.Filter{Field: "region", Op: "eq", Value: "north"}}}})
	requireAPIError(t, err, 403, "forbidden")
	_, err = (&app.JobsController{App: a}).CreateExportJob(ctx, &app.CreateExportJobReq{ExportJobSpec: app.ExportJobSpec{DatasetID: "editor-db", Table: "sales", Fields: []string{"secret"}}, IdempotencyKey: "bypass-export"})
	requireAPIError(t, err, 403, "forbidden")
	editorSave(t, a, "editor-report", "report", report, 1)
	_, err = c.MutateRecords(ctx, &app.ResourceMutateReq{ID: "editor-report", Version: 2, IdempotencyKey: "old-version-token", Operations: []app.ResourceRecordOperation{{Action: "delete", RowToken: fresh.RowTokens[0]}}})
	requireAPIError(t, err, 409, "stale_row_token")
}

func TestEditorReportNoPrimaryKeyAndDrilldown(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "editor-db")
	db, err := a.DatasetDB(userContext(t, editorAdmin()), "editor-db")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.ExecContext(testContext(t), `CREATE TABLE main.notes(region VARCHAR, amount DOUBLE); INSERT INTO main.notes VALUES('north',1),('north',1),('south',2)`); err != nil {
		t.Fatal(err)
	}
	target := editorReport()
	target.FixedFilters = nil
	editorSave(t, a, "target-report", "report", target, 0)
	editorMenu(t, a, "target-menu", "target-report", "report")
	report := editorReport()
	report.Source.Table = "notes"
	report.Fields = []app.ReportField{{FieldName: "region", IsShow: true, SearchType: "下拉选项", CanEdit: true, DrillDownField: "region"}, {FieldName: "amount", IsShow: true, CanEdit: true, CanSummary: true}}
	report.SortRules = []string{"amount asc"}
	report.CanDrillDown = true
	report.DrillDownReportID = "target-report"
	editorSave(t, a, "notes-report", "report", report, 0)
	editorMenu(t, a, "notes-menu", "notes-report", "report")
	user := editorRoleUser(t, a, "menu:notes-menu", "menu:target-menu")
	ctx := userContext(t, user)
	c := &app.ResourceController{App: a}
	rows, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "notes-report"})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.RowTokens) != 2 || rows.RowTokens[0] == rows.RowTokens[1] {
		t.Fatal("duplicate-valued rows do not have distinct identities")
	}
	drilled, err := c.Drilldown(ctx, &app.ResourceDrilldownReq{ID: "notes-report", RowToken: rows.RowTokens[0]})
	if err != nil || drilled.Data.Total != 1 || drilled.Params["region"] != "north" {
		t.Fatalf("drilldown: %#v %v", drilled, err)
	}
	deleted, err := c.MutateRecords(ctx, &app.ResourceMutateReq{ID: "notes-report", Version: 1, IdempotencyKey: "delete-one", Operations: []app.ResourceRecordOperation{{Action: "delete", RowToken: rows.RowTokens[0]}}})
	if err != nil || deleted.Deleted != 1 {
		t.Fatalf("no-PK deletion: %#v %v", deleted, err)
	}
	after, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "notes-report"})
	if err != nil || after.Total != 1 {
		t.Fatalf("delete affected duplicate neighbor: %#v %v", after, err)
	}
	user.MenuIDs = []string{"menu:notes-menu"}
	_, err = c.Drilldown(userContext(t, user), &app.ResourceDrilldownReq{ID: "notes-report", RowToken: after.RowTokens[0]})
	requireAPIError(t, err, 403, "resource_forbidden")
}

func TestEditorReportExportUsesConfiguredScope(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "editor-db")
	db, err := a.DatasetDB(userContext(t, editorAdmin()), "editor-db")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.ExecContext(testContext(t), `INSERT INTO main.sales VALUES (9007199254740995,'north',30.00,'third')`); err != nil {
		t.Fatal(err)
	}
	editorSave(t, a, "export-report", "report", editorReport(), 0)
	editorMenu(t, a, "export-menu", "export-report", "report")
	user := editorRoleUser(t, a, "menu:export-menu")
	ctx := userContext(t, user)
	c := &app.ResourceController{App: a}
	_, err = c.CreateExport(ctx, &app.ResourceExportReq{ID: "export-report", Version: 1, MaxRows: 1048576, IdempotencyKey: "oversized"})
	requireAPIError(t, err, 400, "invalid_export_rows")
	created, err := c.CreateExport(ctx, &app.ResourceExportReq{ID: "export-report", Version: 1, MaxRows: 1, IdempotencyKey: "export"})
	if err != nil {
		t.Fatal(err)
	}
	jobs := &app.JobsController{App: a}
	var job *app.GetJobRes
	for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); {
		job, err = jobs.GetJob(ctx, &app.GetJobReq{ID: created.JobID})
		if err != nil {
			t.Fatal(err)
		}
		if job.State == "succeeded" || job.State == "failed" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	requireJobSucceeded(t, job.Job)
	var raw string
	if err = a.DB.QueryRowContext(testContext(t), "SELECT result FROM jobs WHERE id=?", created.JobID).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var artifact struct {
		Path  string `json:"path"`
		Total int64  `json:"totalRows"`
	}
	if err = json.Unmarshal([]byte(raw), &artifact); err != nil {
		t.Fatal(err)
	}
	content, err := os.ReadFile(artifact.Path)
	if err != nil {
		t.Fatal(err)
	}
	if artifact.Total != 1 || !strings.Contains(string(content), "10.25") || strings.Contains(string(content), "secret") || strings.Contains(string(content), "south") || strings.Contains(string(content), "9007199254740993") {
		t.Fatalf("export escaped configured projection/filter: %s", content)
	}
	report := editorReport()
	report.CanDownload = false
	editorSave(t, a, "export-report", "report", report, 1)
	_, err = c.CreateExport(ctx, &app.ResourceExportReq{ID: "export-report", Version: 2, IdempotencyKey: "denied"})
	requireAPIError(t, err, 403, "report_export_forbidden")
	_, err = jobs.DownloadJob(ctx, &app.DownloadJobReq{ID: created.JobID})
	requireAPIError(t, err, 403, "report_export_forbidden")
}

func TestFilteredReportOrder(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "editor-db")
	db, err := a.DatasetDB(userContext(t, editorAdmin()), "editor-db")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.ExecContext(testContext(t), `INSERT INTO main.sales VALUES (9007199254740995,'north',30.00,'third'),(9007199254740996,'south',15.00,'fourth')`); err != nil {
		t.Fatal(err)
	}
	report := editorReport()
	report.FixedFilters = nil
	report.SortRules = []string{"region asc", "amount desc"}
	editorSave(t, a, "ordered-report", "report", report, 0)
	editorMenu(t, a, "ordered-menu", "ordered-report", "report")
	ctx := userContext(t, editorRoleUser(t, a, "menu:ordered-menu"))
	c := &app.ResourceController{App: a}
	unsorted, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "ordered-report", ClearSort: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(unsorted.Rows) != 4 || unsorted.Rows[0]["amount"] != "10.25" {
		t.Fatalf("cleared sort still applied report order: %#v", unsorted.Rows)
	}
	for i, expected := range []string{"30", "10.25", "20.5", "15"} {
		page, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "ordered-report", Filters: []app.Filter{{Field: "amount", Op: "gte", Value: "10"}}, Limit: 1, Offset: i})
		if err != nil {
			t.Fatal(err)
		}
		if len(page.Rows) != 1 || page.Rows[0]["amount"] != expected {
			t.Fatalf("page %d: %#v", i, page.Rows)
		}
	}
}

func TestReportAutoOptions(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "editor-db")
	db, err := a.DatasetDB(userContext(t, editorAdmin()), "editor-db")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.ExecContext(testContext(t), `INSERT INTO main.sales VALUES (9007199254740995,'north',30.00,'third')`); err != nil {
		t.Fatal(err)
	}
	report := editorReport()
	report.Fields[1].SearchType = "下拉选项(自动读取)"
	report.Fields[2].SearchType = "月份范围"
	editorSave(t, a, "opt-report", "report", report, 0)
	editorMenu(t, a, "opt-menu", "opt-report", "report")
	ctx := userContext(t, editorRoleUser(t, a, "menu:opt-menu"))
	c := &app.ResourceController{App: a}
	for keyword, count := range map[string]int{"": 1, "ORT": 1, "south": 0, "'": 0} {
		page, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "opt-report", OptionField: "region", OptionSearch: keyword})
		if err != nil {
			t.Fatal(err)
		}
		if len(page.Rows) != count || count > 0 && (page.Rows[0]["region"] != "north" || len(page.Rows[0]) != 1) {
			t.Fatalf("%s: %#v", keyword, page.Rows)
		}
	}
	if _, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "opt-report", OptionField: "secret"}); err == nil {
		t.Fatal("unexpected secret options")
	}
}
