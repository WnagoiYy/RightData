package server_test

import (
	"testing"

	"server/app"
)

func TestTableCatalogIndexesExistingFilesAndRefreshesSchemaChanges(t *testing.T) {
	root := runtimeTempDir(t)
	a := openTestApp(t, root)
	firstFile := prepareBusinessDataset(t, a, "catalog-a")
	prepareBusinessDataset(t, a, "catalog-b")
	ctx := testContext(t)
	business, err := app.OpenEncrypted(ctx, firstFile, "business-password-at-least-12")
	if err != nil {
		t.Fatal(err)
	}
	_, err = business.ExecContext(ctx, `COMMENT ON TABLE sales IS '现有业务表'; COMMENT ON COLUMN sales.id IS '订单编号'`)
	closeErr := business.Close()
	if err != nil || closeErr != nil {
		t.Fatalf("write existing comments: %v, close: %v", err, closeErr)
	}
	if err := a.Close(); err != nil {
		t.Fatal(err)
	}
	a = openTestApp(t, root)
	controller := &app.DataController{App: a}
	reader := userContext(t, &app.User{ID: "catalog-reader", Permissions: []string{"data.read"}, MenuIDs: []string{"page:table-info"}})
	writer := userContext(t, &app.User{ID: "catalog-admin", Permissions: []string{"*"}})
	list := func() []app.TableInfo {
		t.Helper()
		result, err := controller.TableInfoList(reader, &app.TableInfoListRequest{})
		if err != nil {
			t.Fatal(err)
		}
		return result.Items
	}
	find := func(dataset, name string) *app.TableInfo {
		t.Helper()
		for _, item := range list() {
			if item.DatasetID == dataset && item.TableName == name {
				return &item
			}
		}
		return nil
	}
	fields := func(dataset, name string) []app.TableInfoField {
		t.Helper()
		result, err := controller.TableInfoFields(reader, &app.TableInfoFieldsRequest{DatasetID: dataset, SchemaName: "main", TableName: name})
		if err != nil {
			t.Fatal(err)
		}
		return result.Fields
	}
	page, err := controller.TableInfoList(reader, &app.TableInfoListRequest{DatasetID: "catalog-a", Search: "现有业务表", Page: 1, Size: 1})
	if err != nil || page.Total != 1 || len(page.Items) != 1 || len(page.Databases) < 1 || page.Items[0].TableName != "sales" {
		t.Fatalf("catalog search: %#v %v", page, err)
	}
	if existing := find("catalog-a", "sales"); existing == nil || existing.DatabaseFile != "catalog-a.duckdb" || existing.Comment != "现有业务表" || existing.CreatedAt != nil {
		t.Fatalf("unexpected catalog entry for existing table: %#v", existing)
	}
	if existing := fields("catalog-a", "sales"); len(existing) != 4 || existing[0].Comment != "订单编号" || !existing[0].PrimaryKey {
		t.Fatalf("existing columns lost comments or keys: %#v", existing)
	}
	if _, err := controller.TableInfoList(userContext(t, &app.User{ID: "query-reader", Permissions: []string{"data.read"}, MenuIDs: []string{"page:data"}}), &app.TableInfoListRequest{}); err == nil {
		t.Fatal("a user authorized only for data query can read table info")
	}
	mutate := func(request app.SchemaMutationRequest) {
		t.Helper()
		request.DatasetID = "catalog-a"
		request.Table = "验收表"
		request.IdempotencyKey = "table-info-" + request.Action
		if _, err := a.MutateSchema(writer, request); err != nil {
			t.Fatal(err)
		}
	}
	mutate(app.SchemaMutationRequest{Action: "create_table", Fields: []app.FieldDefinition{{Name: "编号", DataType: "BIGINT", PrimaryKey: true}}})
	created := find("catalog-a", "验收表")
	if created == nil || created.CreatedAt == nil {
		t.Fatalf("new table creation time was not indexed: %#v", created)
	}
	mutate(app.SchemaMutationRequest{Action: "add_column", Field: &app.FieldDefinition{Name: "状态", DataType: "VARCHAR", Nullable: true, Default: "待处理"}})
	if updated := fields("catalog-a", "验收表"); len(updated) != 2 || !updated[1].Nullable || updated[1].DefaultValue == nil || *updated[1].DefaultValue != "'待处理'" {
		t.Fatalf("column mutation was not reflected in the catalog: %#v", updated)
	}
	if updated := find("catalog-a", "验收表"); updated == nil || updated.CreatedAt == nil || !updated.CreatedAt.Equal(*created.CreatedAt) {
		t.Fatalf("column mutation changed the table creation time: %#v", updated)
	}
	mutate(app.SchemaMutationRequest{Action: "drop_table"})
	if find("catalog-a", "验收表") != nil || find("catalog-b", "sales") == nil {
		t.Fatal("drop did not remove exactly the affected table")
	}
	_, err = controller.TableInfoFields(reader, &app.TableInfoFieldsRequest{DatasetID: "catalog-a", SchemaName: "main", TableName: "验收表"})
	requireAPIError(t, err, 404, "table_not_found")
}
