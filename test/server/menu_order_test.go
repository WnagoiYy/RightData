package server_test

import (
	"encoding/json"
	"server/app"
	"testing"
)

func TestMenuOrderHTTP(t *testing.T) {
	_, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword).AccessToken
	for i, id := range []string{"order-folder", "order-a", "order-b"} {
		parent := ""
		if i > 0 {
			parent = "order-folder"
		}
		screenJSON(t, client, "PUT", base+"/api/v1/configs/"+id, admin, map[string]string{"Idempotency-Key": id}, map[string]any{"kind": "menu", "name": id, "body": map[string]any{"enabled": true, "parentId": parent, "order": 0}}, 200)
	}
	url := base + "/api/v1/menu-order"
	order := []app.MenuOrderItem{{ID: "order-b", Version: 1}, {ID: "order-a", Version: 1}}
	body := map[string]any{"parentId": "order-folder", "items": order}
	order[1].ID = "order-folder"
	httpJSON(t, client, "PUT", url, admin, body, 409)
	order[1].ID = "order-a"
	httpJSON(t, client, "PUT", url, admin, body, 200)
	httpJSON(t, client, "PUT", url, admin, body, 409)
	var catalog app.PermissionMenusRes
	response := screenJSON(t, client, "GET", base+"/api/v1/permission-menus", admin, nil, nil, 200)
	if err := json.Unmarshal(response.Data, &catalog); err != nil {
		t.Fatal(err)
	}
	positions := map[string]int{}
	for _, m := range catalog.Items {
		positions[m.ID] = m.Order
	}
	if positions["menu:order-b"] != 1 || positions["menu:order-a"] != 2 {
		t.Fatal(positions)
	}
}
