package server_test

import (
	"encoding/json"
	"fmt"
	"testing"

	"server/app"
)

func TestEditorDashboardIndependentSourcesAndDateAnalysis(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "editor-db")
	prepareBusinessDataset(t, a, "second-db")
	db, err := a.DatasetDB(userContext(t, editorAdmin()), "editor-db")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.ExecContext(testContext(t), `CREATE TABLE vault.main.daily(day DATE, region VARCHAR, amount DOUBLE); INSERT INTO vault.main.daily VALUES ('2026-02-01','north',5),('2026-02-02','north',15),('2026-03-01','north',10),('2026-03-02','north',20),('2026-03-31','south',1000)`); err != nil {
		t.Fatal(err)
	}
	other, err := a.DatasetDB(userContext(t, editorAdmin()), "second-db")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = other.DB.ExecContext(testContext(t), `UPDATE vault.main.sales SET amount=100`); err != nil {
		t.Fatal(err)
	}
	analysis := &app.DashboardAnalysis{Version: 2, Encoding: app.DashboardEncoding{Axis: app.DashboardAxis{Field: "day", Transform: "date", Grain: "day"}, Metric: app.DashboardMetric{Field: "amount", Aggregation: "sum"}}, Time: app.DashboardTimeWindow{Field: "day", Range: "relative", Unit: "month", Count: 1, Anchor: "latest", Compare: true, CompareUnit: "month", Offset: 1}, Calculation: app.DashboardCalculation{Type: "difference"}}
	config := app.DashboardConfig{ResourcePolicy: app.ResourcePolicy{Enabled: true}, Widgets: []app.DashboardWidget{
		{ID: "trend", Type: "line", Source: &app.EditorSource{ConnectionID: "editor-db", Schema: "main", Table: "daily"}, Analysis: analysis},
		{ID: "first", Type: "metric", Source: &app.EditorSource{DatasetID: "editor-db", Table: "sales"}, ValueField: "amount", Aggregation: "sum", FilterQuery: &app.Filter{Logic: "and", Rules: []app.Filter{}}},
		{ID: "second", Type: "kpi", Source: &app.EditorSource{DatasetID: "second-db", Table: "sales"}, Measure: "amount", Aggregation: "sum"},
		{ID: "pie", Type: "pie", Source: &app.EditorSource{DatasetID: "editor-db", Table: "sales"}, CategoryField: "region", ValueField: "amount", Aggregation: "sum"},
	}, Filters: []app.DashboardFilter{
		{ResourceParameter: app.ResourceParameter{Key: "region", Type: "select", Required: true, DefaultValue: "north", Options: []string{"north", "south"}}, Mappings: []app.DashboardFilterMapping{{WidgetID: "trend", Field: "region"}}},
		{ResourceParameter: app.ResourceParameter{Key: "anchor", Type: "date"}, Mappings: []app.DashboardFilterMapping{{WidgetID: "trend", Binding: "anchor"}}},
	}}
	editorSave(t, a, "analysis-board", "dashboard", config, 0)
	editorMenu(t, a, "board-menu", "analysis-board", "dashboard")
	user := editorRoleUser(t, a, "menu:board-menu")
	ctx := userContext(t, user)
	c := &app.ResourceController{App: a}
	trend, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "analysis-board", WidgetID: "trend"})
	if err != nil {
		t.Fatal(err)
	}
	if trend.Meta == nil || trend.Meta.AnchorDate != "2026-03-02" || len(trend.Categories) != 2 || len(trend.Series) == 0 {
		t.Fatalf("filtered latest anchor or window failed: %#v", trend)
	}
	if trend.Series[0].Values[0] == nil || *trend.Series[0].Values[0] != 5 || trend.Series[0].Values[1] == nil || *trend.Series[0].Values[1] != 5 {
		t.Fatalf("server comparison values: %#v", trend.Series)
	}
	anchored, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "analysis-board", WidgetID: "trend", Params: map[string]any{"anchor": "2026-03-01"}})
	if err != nil || anchored.Meta.AnchorDate != "2026-03-01" || len(anchored.Categories) != 1 || *anchored.Series[0].Values[0] != 5 {
		t.Fatalf("anchor became WHERE filter or wrong window: %#v %v", anchored, err)
	}
	for id, want := range map[string]string{"first": "30.75", "second": "200"} {
		result, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "analysis-board", WidgetID: id})
		if err != nil || len(result.Rows) != 1 || fmt.Sprint(result.Rows[0]["value"]) != want {
			t.Fatalf("independent source %s: %#v %v", id, result, err)
		}
	}
	pie, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "analysis-board", WidgetID: "pie"})
	if err != nil || pie.Rows[0]["dimension"] != "south" {
		t.Fatalf("pie alias: %#v %v", pie, err)
	}
	_, err = c.Execute(ctx, &app.ResourceExecuteReq{ID: "analysis-board", WidgetID: "unknown"})
	requireAPIError(t, err, 403, "widget_forbidden")
	_, err = c.Execute(ctx, &app.ResourceExecuteReq{ID: "analysis-board", WidgetID: "first", Filters: []app.Filter{{Field: "secret", Op: "eq", Value: "north-secret"}}})
	requireAPIError(t, err, 400, "widget_query_fixed")
	analysis.Calculation = app.DashboardCalculation{Type: "runningTotal"}
	analysis.Time.Compare = false
	editorSave(t, a, "analysis-board", "dashboard", config, 1)
	running, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "analysis-board", WidgetID: "trend"})
	if err != nil || *running.Series[0].Values[1] != 30 {
		t.Fatalf("running total: %#v %v", running, err)
	}
}

func TestEditorH5NamedSourcesTypedParametersAndAliases(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "editor-db")
	config := app.H5Config{ResourcePolicy: app.ResourcePolicy{Enabled: true}, Parameters: []app.ResourceParameter{
		{Key: "region", Type: "select", Required: true, OptionsMode: "source", OptionsSourceKey: "regions"},
		{Key: "ids", Type: "multiSelect", DefaultValue: []string{"9007199254740993"}},
		{Key: "day", Type: "date"},
		{Key: "today", Type: "dateRange", DefaultMode: "today", Required: true},
		{Key: "month", Type: "dateRange", DefaultMode: "currentMonth", Required: true},
		{Key: "monthStart", Type: "date", DefaultMode: "currentMonth", Required: true},
	}, DataSources: []app.H5DataSource{
		{Key: "regions", DatasetID: "editor-db", Mode: "visual", VisualQuery: app.H5VisualQuery{Table: "sales", Fields: []app.H5VisualField{{Field: "region"}}, GroupBy: []string{"region"}}},
		{Key: "detail", ConnectionID: "editor-db", Mode: "visual", MaxRows: 10, VisualQuery: app.H5VisualQuery{Table: "sales", Fields: []app.H5VisualField{{Field: "id", Alias: "order_id"}, {Field: "region", Alias: "area"}}, Filters: []app.H5VisualFilter{{Field: "region", Operator: "=", ParamKey: "region"}}, OrderBy: []app.Order{{Field: "order_id", Direction: "asc"}}}},
		{Key: "total", DatasetID: "editor-db", Mode: "visual", VisualQuery: app.H5VisualQuery{Table: "sales", Fields: []app.H5VisualField{{Field: "amount", Alias: "total", Aggregate: "sum"}}, Filters: []app.H5VisualFilter{{Field: "region", Operator: "=", ParamKey: "region"}}}},
		{Key: "sql_rows", DatasetID: "editor-db", Mode: "sql", SQL: "SELECT id, region FROM sales WHERE id IN (:ids) ORDER BY id", MaxRows: 10},
		{Key: "pattern", DatasetID: "editor-db", Mode: "visual", VisualQuery: app.H5VisualQuery{Table: "sales", Fields: []app.H5VisualField{{Field: "region", Alias: "area"}}, Filters: []app.H5VisualFilter{{Field: "region", Operator: "LIKE", Value: "n%"}}}},
	}}
	editorSave(t, a, "source-h5", "h5", config, 0)
	editorMenu(t, a, "h5-menu", "source-h5", "h5")
	user := editorRoleUser(t, a, "menu:h5-menu")
	ctx := userContext(t, user)
	c := &app.ResourceController{App: a}
	options, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "source-h5", SourceKey: "regions"})
	if err != nil || options.Total != 2 {
		t.Fatalf("options loading requires its own parameter: %#v %v", options, err)
	}
	_, err = c.Execute(ctx, &app.ResourceExecuteReq{ID: "source-h5", SourceKey: "detail"})
	requireAPIError(t, err, 400, "missing_parameter")
	detail, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "source-h5", SourceKey: "detail", Params: map[string]any{"region": "north"}})
	if err != nil || detail.Total != 1 || detail.Rows[0]["order_id"] != "9007199254740993" || detail.Rows[0]["area"] != "north" || detail.Fields[0].Name != "order_id" {
		t.Fatalf("visual aliases/parameters: %#v %v", detail, err)
	}
	total, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "source-h5", SourceKey: "total", Params: map[string]any{"region": "north"}})
	if err != nil || fmt.Sprint(total.Rows[0]["total"]) != "10.25" {
		t.Fatalf("aggregate source: %#v %v", total, err)
	}
	sqlRows, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "source-h5", SourceKey: "sql_rows", Params: map[string]any{"region": "north"}})
	if err != nil || sqlRows.Total != 1 || sqlRows.Rows[0]["id"] != "9007199254740993" {
		t.Fatalf("controlled SQL array parameter: %#v %v", sqlRows, err)
	}
	pattern, err := c.Execute(ctx, &app.ResourceExecuteReq{ID: "source-h5", SourceKey: "pattern", Params: map[string]any{"region": "north"}})
	if err != nil || pattern.Total != 1 || pattern.Rows[0]["area"] != "north" {
		t.Fatalf("LIKE semantics: %#v %v", pattern, err)
	}
	_, err = c.Execute(ctx, &app.ResourceExecuteReq{ID: "source-h5", SourceKey: "detail", Params: map[string]any{"region": "north", "day": "2026-02-30"}})
	requireAPIError(t, err, 400, "invalid_parameter")
	_, err = c.Execute(ctx, &app.ResourceExecuteReq{ID: "source-h5", SourceKey: "external"})
	requireAPIError(t, err, 403, "source_forbidden")
	_, err = c.Execute(ctx, &app.ResourceExecuteReq{ID: "source-h5", SourceKey: "detail", DefinitionID: "unbound"})
	requireAPIError(t, err, 400, "ambiguous_source")
	config.DataSources[3].SQL = "SELECT * FROM read_csv_auto('outside.csv')"
	raw, _ := json.Marshal(config)
	_, err = (&app.ConfigController{App: a}).Save(userContext(t, editorAdmin()), &app.ConfigSaveReq{ID: "source-h5", Kind: "h5", Name: "h5", Body: raw, Version: 1, IdempotencyKey: "unsafe-sql"})
	if err == nil {
		t.Fatal("external SQL source saved")
	}
}

func TestEditorMenuHierarchyValidationAndNavigation(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	ctx := userContext(t, editorAdmin())
	c := &app.ConfigController{App: a}
	insertResourceConfig(t, a, "menu-report", "report", "report", app.ResourcePolicy{Enabled: true})
	root := app.MenuPolicy{Enabled: true}
	editorSave(t, a, "root-menu", "menu", root, 0)
	child := app.MenuPolicy{Enabled: true, ParentID: "root-menu", ResourceID: "menu-report", ResourceKind: "report"}
	editorSave(t, a, "child-menu", "menu", child, 0)
	user := editorRoleUser(t, a, "menu:child-menu")
	resource := &app.ResourceController{App: a}
	menus, err := resource.Menus(userContext(t, user), &app.MenuListReq{})
	if err != nil || len(menus.Items) != 2 {
		t.Fatalf("ancestor navigation: %#v %v", menus, err)
	}
	_, err = c.Delete(ctx, &app.ConfigDeleteReq{ID: "root-menu", Version: 1})
	requireAPIError(t, err, 409, "menu_has_children")
	trySave := func(id string, menu app.MenuPolicy, version int64) error {
		body, _ := json.Marshal(menu)
		_, err := c.Save(ctx, &app.ConfigSaveReq{ID: id, Kind: "menu", Name: id, Body: body, Version: version, IdempotencyKey: "invalid-" + id})
		return err
	}
	cycle := root
	cycle.ParentID = "root-menu"
	requireAPIError(t, trySave("root-menu", cycle, 1), 400, "menu_cycle")
	invalid := child
	invalid.ParentID = "missing"
	requireAPIError(t, trySave("child-menu", invalid, 1), 400, "invalid_menu_parent")
	invalid = child
	invalid.ResourceKind = "h5"
	requireAPIError(t, trySave("child-menu", invalid, 1), 400, "invalid_menu_resource")
	root.Hidden = true
	editorSave(t, a, "root-menu", "menu", root, 1)
	menus, err = resource.Menus(userContext(t, user), &app.MenuListReq{})
	if err != nil || len(menus.Items) != 0 {
		t.Fatalf("hidden ancestor descendants visible: %#v %v", menus, err)
	}
	_, err = resource.View(userContext(t, user), &app.ResourceViewReq{ID: "menu-report"})
	if err != nil {
		t.Fatalf("hidden incorrectly revoked access: %v", err)
	}
	root.Enabled = false
	editorSave(t, a, "root-menu", "menu", root, 2)
	_, err = resource.View(userContext(t, user), &app.ResourceViewReq{ID: "menu-report"})
	requireAPIError(t, err, 403, "resource_forbidden")
}
