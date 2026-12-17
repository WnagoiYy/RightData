package server_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"server/app"
)

func TestReportSchemaSync(t *testing.T) {
	a, base, client := screenStartServer(t)
	prepareBusinessDataset(t, a, "editor-db")
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	report := editorReport()
	report.DataPermission = &app.ReportDataPermission{Enabled: true, Rules: []app.ReportBinding{{Field: "region", UserField: "company"}}}
	save := func(version int, key string, status int) {
		screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/sync-report", admin.AccessToken, map[string]string{"Idempotency-Key": key}, map[string]any{"kind": "report", "name": "同步", "body": report, "version": version}, status)
	}
	save(0, "sync-create", http.StatusOK)
	screenJSON(t, client, http.MethodPost, base+"/api/v1/datasets/editor-db/schema:mutate", admin.AccessToken, map[string]string{"Idempotency-Key": "sync-add"}, map[string]any{"action": "add_column", "table": "sales", "field": app.FieldDefinition{Name: "新增列", DataType: "VARCHAR", Nullable: true}}, http.StatusOK)
	url := base + "/api/v1/configs/report/schema-sync"
	draft := []app.ReportSchemaColumn{
		{Name: "id", DataType: "BIGINT"}, {Name: "region", DataType: "VARCHAR"},
		{Name: "amount", DataType: "INTEGER"}, {Name: "secret", DataType: "VARCHAR"}, {Name: "旧列", DataType: "VARCHAR"},
	}
	reader := userContext(t, &app.User{ID: "reader", Permissions: []string{"config.read"}})
	_, err := (&app.ConfigController{App: a}).ReportSchemaSync(reader, &app.ReportSchemaSyncReq{DatasetID: "editor-db", Table: "sales"})
	requireAPIError(t, err, 403, "forbidden")
	sync := func() app.ReportSchemaSyncRes {
		response := screenJSON(t, client, http.MethodPost, url, admin.AccessToken, nil, map[string]any{"datasetId": "editor-db", "table": "sales", "fields": draft}, http.StatusOK)
		var diff app.ReportSchemaSyncRes
		if err := json.Unmarshal(response.Data, &diff); err != nil {
			t.Fatal(err)
		}
		return diff
	}
	diff := sync()
	if len(diff.Added) != 1 || diff.Added[0].Name != "新增列" || len(diff.Changed) != 1 || diff.Changed[0].DataType != "DECIMAL(20,2)" || len(diff.Removed) != 1 || diff.Removed[0] != "旧列" {
		t.Fatalf("diff: %+v", diff)
	}
	draft[2] = diff.Changed[0]
	draft[4] = diff.Added[0]
	if next := sync(); len(next.Added)+len(next.Changed)+len(next.Removed) != 0 {
		t.Fatalf("repeat: %+v", next)
	}
	report.Fields = append(report.Fields, app.ReportField{FieldName: "新增列", DataType: "VARCHAR", IsShow: true})
	save(1, "sync-save", http.StatusOK)
	report.DataPermission.Rules[0].Field = "旧列"
	save(2, "sync-invalid", http.StatusBadRequest)
}
