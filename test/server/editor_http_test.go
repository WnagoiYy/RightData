package server_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"server/app"
)

func TestEditorHTTPReportPreviewSaveExecuteAndMutation(t *testing.T) {
	a, base, client := screenStartServer(t)
	prepareBusinessDataset(t, a, "editor-db")
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	report := editorReport()
	preview := screenJSON(t, client, http.MethodPost, base+"/api/v1/resources/preview", admin.AccessToken, nil, map[string]any{"kind": "report", "body": report, "params": map[string]any{"amount": []string{"1", "20"}}, "limit": 1}, http.StatusOK)
	var previewData app.ResourcePreviewRes
	if err := json.Unmarshal(preview.Data, &previewData); err != nil {
		t.Fatal(err)
	}
	if previewData.Data == nil || previewData.Data.Total != 1 || previewData.Data.Rows[0]["region"] != "north" {
		t.Fatalf("HTTP preview lost nested body/params: %#v", previewData)
	}
	screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/http-report", admin.AccessToken, map[string]string{"Idempotency-Key": "http-save"}, map[string]any{"kind": "report", "name": "HTTP report", "version": 0, "body": report}, http.StatusOK)
	screenJSON(t, client, http.MethodPut, base+"/api/v1/configs/http-menu", admin.AccessToken, map[string]string{"Idempotency-Key": "http-menu"}, map[string]any{"kind": "menu", "name": "HTTP report", "version": 0, "body": app.MenuPolicy{Enabled: true, ResourceID: "http-report", ResourceKind: "report"}}, http.StatusOK)
	executed := screenJSON(t, client, http.MethodPost, base+"/api/v1/resources/http-report/execute", admin.AccessToken, nil, map[string]any{"limit": 10, "source": map[string]any{"datasetId": "missing", "table": "injected"}}, http.StatusOK)
	var rows app.ResourceDataResult
	if err := json.Unmarshal(executed.Data, &rows); err != nil {
		t.Fatal(err)
	}
	if rows.Total != 1 || len(rows.RowTokens) != 1 {
		t.Fatalf("HTTP saved source or row tokens: %#v", rows)
	}
	body := map[string]any{"version": 1, "operations": []map[string]any{{"action": "update", "rowToken": rows.RowTokens[0], "values": map[string]any{"amount": "12.34"}}}}
	changed := screenJSON(t, client, http.MethodPost, base+"/api/v1/resources/http-report/records:mutate", admin.AccessToken, map[string]string{"Idempotency-Key": "http-change"}, body, http.StatusOK)
	var mutation app.MutationResult
	if err := json.Unmarshal(changed.Data, &mutation); err != nil || mutation.Updated != 1 {
		t.Fatalf("HTTP mutation binding: %#v %v", mutation, err)
	}
	screenJSON(t, client, http.MethodPost, base+"/api/v1/resources/http-report/records:mutate", admin.AccessToken, map[string]string{"Idempotency-Key": "http-change"}, body, http.StatusOK)
	screenJSON(t, client, http.MethodPost, base+"/api/v1/resources/http-report/records:mutate", admin.AccessToken, nil, body, http.StatusBadRequest)
	screenJSON(t, client, http.MethodPost, base+"/api/v1/resources/http-report/execute", admin.AccessToken, nil, map[string]any{"definitionId": "unbound"}, http.StatusForbidden)
}
