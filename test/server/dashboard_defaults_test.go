package server_test

import (
	"encoding/json"
	"fmt"
	"reflect"
	"testing"

	"server/app"
)

func TestDashboardOptionalFilterRoundTripAndCopy(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "editor-db")
	cases := []struct {
		name    string
		present bool
		filter  any
	}{
		{"missing", false, nil},
		{"null", true, nil},
		{"empty-object", true, map[string]any{}},
		{"empty-rules", true, map[string]any{"rules": []any{}}},
		{"empty-and", true, map[string]any{"logic": "and", "rules": []any{}}},
	}
	for _, item := range cases {
		t.Run(item.name, func(t *testing.T) {
			widget := map[string]any{"id": "total", "type": "kpi", "source": map[string]any{"datasetId": "editor-db", "table": "sales"}, "measure": "amount", "aggregation": "sum"}
			if item.present {
				widget["filterQuery"] = item.filter
			}
			body := map[string]any{"enabled": true, "widgets": []any{widget}}
			original := editorSave(t, a, "optional-filter-"+item.name, "dashboard", body, 0)
			var saved map[string]any
			if err := json.Unmarshal(original.Body, &saved); err != nil {
				t.Fatal(err)
			}
			savedFilter, present := saved["widgets"].([]any)[0].(map[string]any)["filterQuery"]
			if present != item.present || !reflect.DeepEqual(savedFilter, item.filter) {
				t.Fatalf("optional filter rewritten: %#v, present=%v", savedFilter, present)
			}
			copied := editorSave(t, a, original.ID+"-copy", "dashboard", json.RawMessage(original.Body), 0)
			for _, config := range []*app.SharedConfig{original, copied} {
				result, err := (&app.ResourceController{App: a}).Preview(userContext(t, editorAdmin()), &app.ResourcePreviewReq{ID: config.ID, WidgetID: "total"})
				if err != nil || result.Data == nil || len(result.Data.Rows) != 1 || fmt.Sprint(result.Data.Rows[0]["value"]) != "30.75" {
					t.Fatalf("minimum dashboard cannot execute: %#v %v", result, err)
				}
			}
			var version int64
			var owner string
			if err := a.DB.QueryRowContext(testContext(t), `SELECT version,owner_id FROM configs WHERE id=?`, original.ID).Scan(&version, &owner); err != nil {
				t.Fatal(err)
			}
			if version != original.Version || owner != original.OwnerID {
				t.Fatal("copy or preview changed original metadata")
			}
		})
	}
}
