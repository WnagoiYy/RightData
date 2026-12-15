package server_test

import (
	"encoding/json"
	"server/app"
	"strings"
	"testing"
)

func TestDevelopmentCloudAndDatabaseDetails(t *testing.T) {
	base, client := startTestServer(t)
	auth := loginHTTP(t, client, base, "admin", testAdminPassword)
	token := auth.AccessToken
	endpoint := base + "/api/v1/development/jobs"
	for _, name := range []string{"原始", "修改"} {
		raw := map[string]string{"definition": `{"id":"abc","name":"` + name + `","datasetId":"d","table":"orders","sources":[{"type":"sql","alias":"本地 SQL","sql":"select 1"}],"schedule":{"enabled":false}}`}
		httpJSON(t, client, "POST", endpoint, token, raw, 200)
	}
	result := httpJSON(t, client, "GET", endpoint, token, nil, 200)
	var jobs app.DevelopmentJobsRes
	if json.Unmarshal(result.Data, &jobs) != nil || len(jobs.Items) != 1 || !strings.Contains(string(jobs.Items[0]), "修改") {
		t.Fatal(string(result.Data))
	}
	httpJSON(t, client, "DELETE", endpoint+"/abc", token, nil, 200)
	result = httpJSON(t, client, "GET", endpoint, token, nil, 200)
	if json.Unmarshal(result.Data, &jobs) != nil || len(jobs.Items) != 0 {
		t.Fatal("delete failed")
	}
	endpoint = base + "/api/v1/data-files"
	file := httpJSON(t, client, "POST", endpoint, token, map[string]string{"name": "orders.duckdb", "databaseName": "订单", "remark": "日表"}, 200)
	var f app.DataFile
	if json.Unmarshal(file.Data, &f) != nil || f.DatabaseName != "订单" || f.Remark != "日表" {
		t.Fatal(string(file.Data))
	}
	httpJSON(t, client, "PATCH", endpoint+"/"+f.ID+"/details", token, map[string]string{"databaseName": "业务订单", "remark": "周表"}, 200)
	list := httpJSON(t, client, "GET", endpoint, token, nil, 200)
	if !strings.Contains(string(list.Data), "业务订单") || !strings.Contains(string(list.Data), "周表") {
		t.Fatal("database details missing")
	}
}
