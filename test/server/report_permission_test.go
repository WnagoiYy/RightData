package server_test

import (
	"encoding/json"
	"net/http"
	"server/app"
	"strings"
	"testing"
)

func scopedReport() app.ReportConfig {
	r := editorReport()
	r.FixedFilters = nil
	r.DataPermission = &app.ReportDataPermission{Enabled: true, Logic: "and", Rules: []app.ReportBinding{{Field: "region", UserField: "company"}, {Field: "secret", UserField: "department"}}, Exemptions: []app.ReportExemption{{UserField: "position", Values: []string{"总部", "运营中心"}}}}
	return r
}

func TestReportProfilePermission(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "editor-db")
	r := scopedReport()
	editorSave(t, a, "scope", "report", r, 0)
	editorMenu(t, a, "scope-menu", "scope", "report")
	user := editorRoleUser(t, a, "menu:scope-menu")
	user.Company = "north"
	user.Department = "north-secret"
	ctx := userContext(t, user)
	c := &app.ResourceController{App: a}
	query := func(n int, filters ...app.Filter) *app.ResourceDataResult {
		t.Helper()
		res, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "scope", Filters: filters})
		if err != nil || len(res.Rows) != n || int(res.Total) != n {
			t.Fatalf("want %d: %#v %v", n, res, err)
		}
		return res
	}
	view, err := c.View(ctx, &app.ResourceViewReq{ID: "scope"})
	if err != nil || strings.Contains(string(view.Body), "总部") {
		t.Fatalf("runtime exposed exemption: %v", err)
	}
	analyst := &app.User{ID: "analysis-user", Company: "north", Department: "north-secret", Permissions: []string{"agent.use", "data.read", "resources.read"}, MenuIDs: []string{"page:agent", "menu:scope-menu"}}
	analysis, err := c.AnalysisRows(userContext(t, analyst), &app.ResourceAnalysisReq{ID: "scope", Version: 1})
	if err != nil || analysis.Total != 1 || !analysis.HasFilters || analysis.Rows[0]["region"] != "north" {
		t.Fatalf("analysis scope: %#v %v", analysis, err)
	}
	res := query(1)
	if res.Rows[0]["region"] != "north" || res.Rows[0]["amount"] != "10.25" || res.BoundValues["secret"] != "north-secret" {
		t.Fatalf("wrong projection: %#v", res)
	}
	query(0, app.Filter{Field: "region", Op: "eq", Value: "south"})
	change := func(key, action, token string, values map[string]any) error {
		_, err := c.MutateRecords(ctx, &app.ResourceMutateReq{ID: "scope", Version: 1, IdempotencyKey: key, Operations: []app.ResourceRecordOperation{{Action: action, RowToken: token, Values: values}}})
		return err
	}
	token := res.RowTokens[0]
	requireAPIError(t, change("forge", "insert", "", map[string]any{"REGION": "south", "id": "10", "amount": "1"}), 403, "report_binding_forbidden")
	requireAPIError(t, change("move", "update", token, map[string]any{"region": "south"}), 403, "report_binding_forbidden")
	if err := change("add", "insert", "", map[string]any{"id": "11", "amount": "12"}); err != nil {
		t.Fatal(err)
	}
	query(2)
	user.Department = "south-secret"
	query(0)
	requireAPIError(t, change("old", "delete", token, nil), 409, "row_changed")
	user.Position = "总部"
	query(3)
	query(1, app.Filter{Field: "region", Op: "eq", Value: "south"})
	requireAPIError(t, change("exempt-forge", "insert", "", map[string]any{"region": "south"}), 403, "report_binding_forbidden")
	user.Position = ""
	user.Company = ""
	_, err = c.Execute(ctx, &app.ResourceExecuteReq{ID: "scope"})
	requireAPIError(t, err, 403, "report_profile_missing")
	r.DataPermission.Logic = "or"
	editorSave(t, a, "scope", "report", r, 1)
	query(1)
	user.Company = "north"
	query(3)
	query(1, app.Filter{Field: "region", Op: "eq", Value: "south"})
	r.FixedFilters = editorReport().FixedFilters
	editorSave(t, a, "scope", "report", r, 2)
	user.Position = "总部"
	query(2)
	r.DataPermission.Rules[0].UserField = "role"
	raw, _ := json.Marshal(r)
	_, err = (&app.ConfigController{App: a}).Save(userContext(t, editorAdmin()), &app.ConfigSaveReq{ID: "bad", Kind: "report", Name: "bad", Body: raw, IdempotencyKey: "bad"})
	requireAPIError(t, err, 400, "invalid_data_permission")
}

func TestReportPermissionHTTPExportAndProfile(t *testing.T) {
	a, base, client := screenStartServer(t)
	prepareBusinessDataset(t, a, "editor-db")
	r := scopedReport()
	r.DataPermission.Rules = r.DataPermission.Rules[:1]
	editorSave(t, a, "scope", "report", r, 0)
	editorSave(t, a, "scope-menu", "menu", app.MenuPolicy{Enabled: true, ResourceID: "scope", ResourceKind: "report"}, 0)
	editorSave(t, a, "scope-role", "role", map[string]any{"enabled": true, "permissions": []string{"resources.read", "data.export"}, "menuIds": []string{"menu:scope-menu"}}, 0)
	owner := businessJobUser(t, a, client, base, "scope-owner", "scope-role")
	admin := &app.AuthController{App: a}
	setCompany := func(company string) {
		if _, err := admin.PatchUser(userContext(t, editorAdmin()), &app.PatchUserReq{ID: owner.User.ID, Company: &company}); err != nil {
			t.Fatal(err)
		}
	}
	setCompany("north")
	position := "总部"
	_, err := admin.PatchUser(userContext(t, owner.User), &app.PatchUserReq{ID: owner.User.ID, Position: &position})
	requireAPIError(t, err, 403, "protected_profile_field")
	envelope := screenJSON(t, client, http.MethodPost, base+"/api/v1/resources/scope/export-jobs", owner.AccessToken, map[string]string{"Idempotency-Key": "scope-export"}, map[string]any{"version": 1}, http.StatusOK)
	var created app.CreateExportJobRes
	if err := json.Unmarshal(envelope.Data, &created); err != nil {
		t.Fatal(err)
	}
	job := waitBusinessHTTPJob(t, client, base, owner.AccessToken, created.JobID)
	requireJobSucceeded(t, job.Job)
	download := func(want int) {
		got := screenDo(t, client, http.MethodGet, base+"/api/v1/jobs/"+job.ID+"/download", owner.AccessToken, nil, nil)
		if got.Status != want {
			t.Fatalf("download %d, want %d", got.Status, want)
		}
	}
	download(200)
	setCompany("south")
	download(403)
}

func TestReportPermissionDrilldown(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "editor-db")
	target := scopedReport()
	editorSave(t, a, "detail", "report", target, 0)
	editorMenu(t, a, "detail-menu", "detail", "report")
	source := scopedReport()
	source.DataPermission.Rules = source.DataPermission.Rules[:1]
	source.CanDrillDown = true
	source.DrillDownReportID = "detail"
	source.Fields[1].DrillDownField = "region"
	editorSave(t, a, "source", "report", source, 0)
	editorMenu(t, a, "source-menu", "source", "report")
	u := editorRoleUser(t, a, "menu:source-menu", "menu:detail-menu")
	u.Company = "north"
	u.Department = "south-secret"
	ctx := userContext(t, u)
	c := &app.ResourceController{App: a}
	page, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "source"})
	if err != nil || len(page.RowTokens) != 1 {
		t.Fatalf("source: %#v %v", page, err)
	}
	req := &app.ResourceDrilldownReq{ID: "source", RowToken: page.RowTokens[0]}
	detail, err := c.Drilldown(ctx, req)
	if err != nil || detail.Data.Total != 0 {
		t.Fatalf("target restriction: %#v %v", detail, err)
	}
	u.Department = "north-secret"
	detail, err = c.Drilldown(ctx, req)
	if err != nil || detail.Data.Total != 1 {
		t.Fatalf("target access: %#v %v", detail, err)
	}
	u.Company = "south"
	_, err = c.Drilldown(ctx, req)
	requireAPIError(t, err, 409, "row_changed")
}

func TestReportProfileOptions(t *testing.T) {
	a, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	endpoint := base + "/api/v1/report-profile-options?field="
	if _, err := a.DB.Exec("UPDATE users SET company='  贵州团队 ',department='运营部'"); err != nil {
		t.Fatal(err)
	}
	get := func(field string) []string {
		t.Helper()
		result := httpJSON(t, client, "GET", endpoint+field, admin.AccessToken, nil, 200)
		var opts app.ReportProfileOptionsRes
		if err := json.Unmarshal(result.Data, &opts); err != nil {
			t.Fatal(err)
		}
		return opts.Values
	}
	if values := get("company"); len(values) != 1 || values[0] != "贵州团队" {
		t.Fatal(values)
	}
	if values := get("department"); len(values) != 1 || values[0] != "运营部" {
		t.Fatal(values)
	}
	if _, err := a.DB.Exec("UPDATE users SET company='停用团队',disabled=true WHERE username='test'"); err != nil {
		t.Fatal(err)
	}
	if values := get("company"); len(values) != 1 || values[0] != "贵州团队" {
		t.Fatal(values)
	}
	if values := get("username"); len(values) != 1 || values[0] != "admin" {
		t.Fatal(values)
	}
	httpJSON(t, client, "GET", endpoint+"password_hash", admin.AccessToken, nil, 400)
	c := app.ConfigController{App: a}
	ctx := userContext(t, &app.User{ID: "editor", Permissions: []string{"config.write"}, MenuIDs: []string{"page:reports"}})
	for _, field := range []string{"username", "phone", "email", "displayName"} {
		options, err := c.ReportProfileOptions(ctx, &app.ReportProfileOptionsReq{Field: field})
		if err != nil || len(options.Values) != 0 {
			t.Fatal(field, err)
		}
	}
	ctx = userContext(t, &app.User{ID: "reader", Permissions: []string{"data.read"}})
	if _, err := c.ReportProfileOptions(ctx, &app.ReportProfileOptionsReq{Field: "company"}); err == nil {
		t.Fatal("reader could read profile options")
	}
}
