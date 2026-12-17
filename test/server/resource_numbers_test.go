package server_test

import (
	"encoding/json"
	"server/app"
	"testing"
)

func TestResourceNumberLifecycle(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	c := app.ConfigController{App: a}
	ctx := userContext(t, persistedUser(t, a, "series-admin", "*"))
	writer := userContext(t, persistedUser(t, a, "series-writer", "config.read", "config.write"))
	series := &app.SaveSeriesReq{Prefix: "a", Name: "航空"}
	_, err := c.SaveSeries(writer, series)
	requireAPIError(t, err, 403, "forbidden")
	_, err = c.ResourceSeries(writer, &app.ResourceSeriesReq{})
	requireAPIError(t, err, 403, "forbidden")
	if _, err = c.SaveSeries(ctx, series); err != nil {
		t.Fatal(err)
	}
	if list, err := c.ReportSeries(writer, &app.ReportSeriesReq{}); err != nil || len(list.Items) != 2 || list.Items[0].Next != "A01" {
		t.Fatal(list, err)
	}
	save := func(id, kind, prefix, key, want string, version int64) {
		t.Helper()
		got, err := c.Save(ctx, &app.ConfigSaveReq{ID: id, Kind: kind, Name: key, SeriesPrefix: prefix, Body: json.RawMessage(`{"enabled":true}`), Version: version, IdempotencyKey: key})
		if err != nil || got.ResourceCode != want {
			t.Fatalf("%s: %#v %v", want, got, err)
		}
	}
	save("air", "report", "A", "first", "A01", 0)
	save("air", "report", "A", "first", "A01", 0)
	save("air", "report", "", "rename", "A01", 1)
	save("copy", "report", "A", "copy", "A02", 0)
	if _, err = c.SaveSeries(ctx, &app.SaveSeriesReq{Prefix: "A", OriginalName: "航空", Name: "航空业务"}); err != nil {
		t.Fatal(err)
	}
	for _, prefix := range []string{"R", "T", "K", "D"} {
		_, err = c.SaveSeries(ctx, &app.SaveSeriesReq{Prefix: prefix, Name: "覆盖"})
		requireAPIError(t, err, 409, "series_fixed")
	}
	if _, err = c.Delete(ctx, &app.ConfigDeleteReq{ID: "air", Version: 2}); err != nil {
		t.Fatal(err)
	}
	save("air", "report", "A", "recreate", "A03", 0)
	save("common", "report", "", "common", "R01", 0)
	save("screen", "screen", "", "screen", "D01", 0)
	save("board", "dashboard", "", "board", "K01", 0)
	editorSave(t, a, "board-link", "menu", app.MenuPolicy{ResourceID: "board", ResourceKind: "dashboard", Enabled: true}, 0)
	save("board", "dashboard", "", "renamed-board", "K01", 1)
	var menuName string
	if err := a.DB.QueryRow("SELECT name FROM configs WHERE id='board-link'").Scan(&menuName); err != nil || menuName != "[K01]renamed-board" {
		t.Fatalf("renamed menu: %q %v", menuName, err)
	}
	save("bulletin", "h5", "", "bulletin", "T01", 0)
	if _, err = a.DB.ExecContext(ctx, "UPDATE resource_series SET assigned=99 WHERE prefix='R'"); err != nil {
		t.Fatal(err)
	}
	save("hundred", "report", "", "hundred", "R100", 0)
	list, err := c.List(ctx, &app.ConfigListReq{Name: "hundred"})
	if err != nil || len(list.Items) != 1 || list.Items[0].ResourceCode != "R100" {
		t.Fatal(list, err)
	}
}

func TestResourceNumbersHTTP(t *testing.T) {
	_, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword).AccessToken
	url := base + "/api/v1/resource-series"
	httpJSON(t, client, "POST", base+"/api/v1/users", admin, map[string]any{"username": "series-reader", "password": testAdminPassword, "roleIds": httpMenuRole(t, client, base, admin, "series", "page:menu-requests")}, 200)
	reader := screenLogin(t, client, base, "series-reader", testAdminPassword).AccessToken
	for _, id := range []string{"group:platform-management", "page:resource-series", "page:collaboration-settings"} {
		httpJSON(t, client, "PUT", base+"/api/v1/roles/role:user/menus", admin, map[string]any{"menuIds": []string{id}, "version": 1}, 400)
		httpJSON(t, client, "POST", base+"/api/v1/collaboration", reader, map[string]any{"kind": "menu-requests", "action": "create", "menu": id}, 400)
	}
	body := map[string]any{"prefix": "A", "name": "航空"}
	httpJSON(t, client, "GET", url, reader, nil, 403)
	httpJSON(t, client, "POST", url, reader, body, 403)
	response := screenJSON(t, client, "GET", url, admin, nil, nil, 200)
	var list app.SeriesList
	if json.Unmarshal(response.Data, &list) != nil || len(list.Items) != 26 {
		t.Fatal(string(response.Data))
	}
	for i, item := range list.Items {
		if item.Prefix != string(rune('A'+i)) {
			t.Fatal(item)
		}
	}
	save := func(key string, status int) screenEnvelope {
		return screenJSON(t, client, "PUT", base+"/api/v1/configs/airline", admin, map[string]string{"Idempotency-Key": key}, map[string]any{"kind": "report", "name": "东方航空", "seriesPrefix": "A", "body": map[string]bool{"enabled": true}}, status)
	}
	save("unassigned", 400)
	httpJSON(t, client, "POST", url, admin, body, 200)
	result := save("assigned", 200)
	var cfg app.SharedConfig
	if json.Unmarshal(result.Data, &cfg) != nil || cfg.ResourceCode != "A01" {
		t.Fatal(string(result.Data))
	}
}
