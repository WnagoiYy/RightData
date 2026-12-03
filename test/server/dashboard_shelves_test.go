package server_test

import (
	"encoding/json"
	"math"
	"testing"

	"server/app"
)

func shelfDimension(id, field, transform string) app.DashboardShelfField {
	return app.DashboardShelfField{ID: id, Role: "dimension", Field: field, Transform: transform, Grain: "day"}
}
func shelfMetric(id, field, aggregate string) app.DashboardShelfField {
	return app.DashboardShelfField{ID: id, Role: "metric", Field: field, Aggregation: aggregate}
}
func shelfPreview(t *testing.T, a *app.App, id string) *app.ResourceDataResult {
	t.Helper()
	result, err := (&app.ResourceController{App: a}).Preview(userContext(t, editorAdmin()), &app.ResourcePreviewReq{ID: id, WidgetID: "chart"})
	if err != nil || result.Data == nil {
		t.Fatalf("preview: %v %#v", err, result)
	}
	return result.Data
}
func shelfValue(t *testing.T, panel app.DashboardPanel, category string, series int, want float64) {
	t.Helper()
	for index, value := range panel.Data.Categories {
		if value == category {
			actual := panel.Data.Series[series].Values[index]
			if actual == nil || math.Abs(*actual-want) > 1e-9 {
				t.Fatalf("%s/%s want %v got %v", panel.MetricID, category, want, actual)
			}
			return
		}
	}
	t.Fatalf("category %s missing", category)
}

func TestDashboardShelvesGroupingAggregatesAndSavedOrder(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "shelves-db")
	db, err := a.DatasetDB(userContext(t, editorAdmin()), "shelves-db")
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.DB.ExecContext(testContext(t), `CREATE TABLE vault.main.shelf_sales(region VARCHAR,product VARCHAR,channel VARCHAR,amount DOUBLE,units INTEGER); INSERT INTO vault.main.shelf_sales VALUES ('north','A','retail',10,1),('north','A','retail',30,3),('north','A','online',100,10),('north','B','retail',50,5),('south','A','retail',20,2)`)
	if err != nil {
		t.Fatal(err)
	}
	analysis := &app.DashboardAnalysis{Version: 2, Shelves: &app.DashboardShelves{Columns: []app.DashboardShelfField{shelfDimension("region", "region", "value"), shelfDimension("product", "product", "value")}, Rows: []app.DashboardShelfField{shelfDimension("channel", "channel", "value"), shelfMetric("sum", "amount", "sum"), shelfMetric("avg", "amount", "avg"), shelfMetric("units", "units", "sum")}}}
	config := app.DashboardConfig{ResourcePolicy: app.ResourcePolicy{Enabled: true}, Widgets: []app.DashboardWidget{{ID: "chart", Type: "bar", Source: &app.EditorSource{DatasetID: "shelves-db", Table: "shelf_sales"}, Analysis: analysis}}}
	saved := editorSave(t, a, "shelf-grouping", "dashboard", config, 0)
	result := shelfPreview(t, a, saved.ID)
	if len(result.Panels) != 9 {
		t.Fatalf("want 3 metrics × 3 row/column groups, got %d", len(result.Panels))
	}
	for _, panel := range result.Panels {
		if panel.RowHeaders[0].Value == "retail" && panel.ColumnHeaders[0].Value == "north" {
			want := map[string]float64{"sum": 40, "avg": 20, "units": 4}[panel.MetricID]
			shelfValue(t, panel, "A", 0, want)
		}
	}
	analysis.Shelves.Columns[0], analysis.Shelves.Columns[1] = analysis.Shelves.Columns[1], analysis.Shelves.Columns[0]
	analysis.Shelves.Rows[1], analysis.Shelves.Rows[2] = analysis.Shelves.Rows[2], analysis.Shelves.Rows[1]
	saved = editorSave(t, a, saved.ID, "dashboard", config, saved.Version)
	var reread app.DashboardConfig
	if err = json.Unmarshal(saved.Body, &reread); err != nil {
		t.Fatal(err)
	}
	if reread.Widgets[0].Analysis.Shelves.Columns[0].ID != "product" || reread.Widgets[0].Analysis.Shelves.Rows[1].ID != "avg" {
		t.Fatal("saved field ordering lost")
	}
	result = shelfPreview(t, a, saved.ID)
	if result.Panels[0].MetricID != "avg" || result.Panels[0].Axis.Field != "region" {
		t.Fatal("field reordering did not change query layout")
	}
	for _, panel := range result.Panels {
		if panel.MetricID == "avg" && panel.ColumnHeaders[0].Value == "A" && panel.RowHeaders[0].Value == "retail" {
			shelfValue(t, panel, "north", 0, 20)
			shelfValue(t, panel, "south", 0, 20)
		}
	}
}

func TestDashboardShelvesThreeMonthsDailyAndAlignedCalculations(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "daily-shelves")
	db, err := a.DatasetDB(userContext(t, editorAdmin()), "daily-shelves")
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.DB.ExecContext(testContext(t), `CREATE TABLE vault.main.daily AS SELECT CAST(day AS DATE) AS day, 'north' AS region, EXTRACT(DAY FROM day)*factor AS amount FROM generate_series(DATE '2026-07-01',DATE '2026-10-29',INTERVAL '1 day') AS dates(day) CROSS JOIN (VALUES (10),(30)) AS factors(factor)`)
	if err != nil {
		t.Fatal(err)
	}
	analysis := &app.DashboardAnalysis{Version: 2, Shelves: &app.DashboardShelves{Columns: []app.DashboardShelfField{shelfDimension("day", "day", "date")}, Rows: []app.DashboardShelfField{shelfMetric("sum", "amount", "sum"), shelfMetric("avg", "amount", "avg")}}, Time: app.DashboardTimeWindow{Field: "day", Range: "relative", Unit: "month", Count: 3, Anchor: "latest"}}
	config := app.DashboardConfig{ResourcePolicy: app.ResourcePolicy{Enabled: true}, Widgets: []app.DashboardWidget{{ID: "chart", Type: "line", Source: &app.EditorSource{DatasetID: "daily-shelves", Table: "daily"}, Analysis: analysis}}}
	saved := editorSave(t, a, "shelf-daily", "dashboard", config, 0)
	result := shelfPreview(t, a, saved.ID)
	if len(result.Panels) != 2 || len(result.Panels[0].Data.Categories) != 90 || result.Meta.AnchorDate != "2026-10-29" {
		t.Fatalf("three-month continuous domain: %#v", result.Meta)
	}
	shelfValue(t, result.Panels[0], "2026-10-29", 0, 1160)
	shelfValue(t, result.Panels[1], "2026-10-29", 0, 580)
	analysis.Shelves.Columns[0].Transform = "dayOfMonth"
	analysis.Encoding.Series = app.DashboardSeriesBinding{Field: "day", Transform: "month", Limit: 3}
	saved = editorSave(t, a, saved.ID, "dashboard", config, saved.Version)
	result = shelfPreview(t, a, saved.ID)
	for _, panel := range result.Panels {
		if len(panel.Data.Categories) != 31 || len(panel.Data.Series) != 3 {
			t.Fatal("monthly aligned daily domain lost")
		}
		if panel.Data.Series[0].Name != "2026-08" || panel.Data.Series[2].Name != "2026-10" || panel.Data.Series[1].Values[30] != nil || panel.Data.Series[2].Values[29] != nil {
			t.Fatal("month labels, nonexistent dates, or future points are wrong")
		}
	}
	analysis.Shelves.Rows = analysis.Shelves.Rows[:1]
	analysis.Calculation = app.DashboardCalculation{Type: "runningTotal", Reset: "month"}
	saved = editorSave(t, a, saved.ID, "dashboard", config, saved.Version)
	result = shelfPreview(t, a, saved.ID)
	shelfValue(t, result.Panels[0], "3", 0, 240)
	shelfValue(t, result.Panels[0], "3", 2, 240)
	analysis.Calculation = app.DashboardCalculation{Type: "none"}
	analysis.Reference = app.DashboardReference{Type: "moving", Window: 3}
	saved = editorSave(t, a, saved.ID, "dashboard", config, saved.Version)
	result = shelfPreview(t, a, saved.ID)
	if len(result.Panels[0].Data.Series) != 4 {
		t.Fatal("moving reference not generated")
	}
	shelfValue(t, result.Panels[0], "3", 3, 80)
	analysis.Shelves.Columns[0].Transform = "date"
	analysis.Encoding.Series = app.DashboardSeriesBinding{}
	analysis.Reference = app.DashboardReference{}
	analysis.Time.Count, analysis.Time.Compare, analysis.Time.CompareUnit, analysis.Time.Offset = 1, true, "month", 1
	analysis.Calculation = app.DashboardCalculation{Type: "difference"}
	saved = editorSave(t, a, saved.ID, "dashboard", config, saved.Version)
	result = shelfPreview(t, a, saved.ID)
	shelfValue(t, result.Panels[0], "2026-10-03", 0, 0)
}

func TestDashboardShelvesRejectInvalidFieldsAndRepeatedIDs(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "shelves-invalid")
	for _, testCase := range []struct {
		name              string
		dimension, metric app.DashboardShelfField
	}{
		{"missing-field", shelfDimension("d", "missing", "value"), shelfMetric("m", "amount", "sum")},
		{"same-id", shelfDimension("same", "region", "value"), shelfMetric("same", "amount", "sum")},
		{"text-average", shelfDimension("d", "region", "value"), shelfMetric("m", "region", "avg")},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			config := app.DashboardConfig{ResourcePolicy: app.ResourcePolicy{Enabled: true}, Widgets: []app.DashboardWidget{{ID: "chart", Type: "bar", Source: &app.EditorSource{DatasetID: "shelves-invalid", Table: "sales"}, Analysis: &app.DashboardAnalysis{Version: 2, Shelves: &app.DashboardShelves{Columns: []app.DashboardShelfField{testCase.dimension}, Rows: []app.DashboardShelfField{testCase.metric}}}}}}
			raw, _ := json.Marshal(config)
			_, err := (&app.ConfigController{App: a}).Save(userContext(t, editorAdmin()), &app.ConfigSaveReq{ID: testCase.name, Kind: "dashboard", Name: testCase.name, Body: raw, IdempotencyKey: testCase.name})
			if err == nil {
				t.Fatal("invalid shelf configuration was accepted")
			}
		})
	}
}
