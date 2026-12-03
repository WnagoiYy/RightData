package server_test

import (
	"encoding/json"
	"testing"

	"server/app"
)

func TestConfigOptimisticVersionIdempotencyAndExecutionPolicy(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "sales-db")
	owner := persistedUser(t, a, "config-owner", "config.write", "config.read")
	otherWriter := persistedUser(t, a, "config-writer", "config.write", "config.read")
	reader := persistedUser(t, a, "config-reader", "config.read", "data.read")
	grantTable(t, a, reader.ID, "sales-db", "sales", []string{"read"}, []string{"id", "region", "amount"}, app.Filter{Field: "region", Op: "eq", Value: "north"})
	controller := &app.ConfigController{App: a}
	body := json.RawMessage(`{"datasetId":"sales-db","query":{"datasetId":"sales-db","table":"sales","fields":["id","region","amount"],"orderBy":[{"field":"id","direction":"asc"}]}}`)
	request := &app.ConfigSaveReq{
		ID: "north-sales", Kind: "query", Name: "North sales", Body: body,
		Version: 0, IdempotencyKey: "save-v1",
	}
	first, err := controller.Save(userContext(t, owner), request)
	if err != nil {
		t.Fatal(err)
	}
	if first.Version != 1 || first.OwnerID != owner.ID {
		t.Fatalf("unexpected first version: %#v", first)
	}
	replayed, err := controller.Save(userContext(t, owner), request)
	if err != nil {
		t.Fatal(err)
	}
	if replayed.Version != first.Version || replayed.UpdatedAt != first.UpdatedAt {
		t.Fatalf("idempotent replay changed the saved config: first=%#v replay=%#v", first, replayed)
	}

	changed := *request
	changed.Name = "Changed under reused key"
	_, err = controller.Save(userContext(t, owner), &changed)
	requireAPIError(t, err, 409, "idempotency_conflict")
	stale := *request
	stale.IdempotencyKey = "different-key-with-stale-version"
	_, err = controller.Save(userContext(t, owner), &stale)
	requireAPIError(t, err, 409, "version_conflict")

	updatedRequest := *request
	updatedRequest.Name = "North sales updated"
	updatedRequest.Version = first.Version
	updatedRequest.IdempotencyKey = "save-by-other-writer"
	updated, err := controller.Save(userContext(t, otherWriter), &updatedRequest)
	if err != nil {
		t.Fatal(err)
	}
	if updated.Version != first.Version+1 || updated.OwnerID != owner.ID {
		t.Fatalf("cross-user update changed config ownership or version: %#v", updated)
	}
	listed, err := controller.List(userContext(t, reader), &app.ConfigListReq{Kind: "query"})
	if err != nil {
		t.Fatal(err)
	}
	matches := 0
	for _, item := range listed.Items {
		if item.ID == first.ID {
			matches++
			if item.OwnerID != owner.ID || item.Version != updated.Version {
				t.Fatalf("listed config differs from cross-user update: listed=%#v updated=%#v", item, updated)
			}
		}
	}
	if matches != 1 {
		t.Fatalf("updated config appears %d times in query list: %#v", matches, listed.Items)
	}

	result, err := controller.Execute(userContext(t, reader), &app.DefinitionExecuteReq{ID: first.ID})
	if err != nil {
		t.Fatal(err)
	}
	if result.Total != 2 || len(result.Rows) != 2 || result.Rows[0]["region"] != "north" || result.Rows[1]["region"] != "south" {
		t.Fatalf("legacy personal grant restricted saved-query execution: %#v", result)
	}
	for _, row := range result.Rows {
		if _, ok := row["secret"]; ok {
			t.Fatalf("saved query returned a column outside its business projection: %#v", row)
		}
	}
}
