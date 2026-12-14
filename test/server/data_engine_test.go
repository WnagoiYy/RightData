package server_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"server/app"
)

func TestPreparedCatalogReflectsDDLAndNewConstraints(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "live-catalog")
	ctx := userContext(t, persistedUser(t, a, "schema-reader", "*"))
	db, err := a.DatasetDB(ctx, "live-catalog")
	if err != nil {
		t.Fatal(err)
	}
	run := func(sql string) {
		t.Helper()
		if _, err := db.DB.ExecContext(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	run("CREATE TABLE moving(id INTEGER PRIMARY KEY, amount DOUBLE)")
	fields, err := a.Schema(ctx, "live-catalog", "moving")
	if err != nil || len(fields) != 2 || !fields[0].PrimaryKey {
		t.Fatalf("initial schema: %+v %v", fields, err)
	}
	run("ALTER TABLE moving ADD COLUMN added DATE")
	fields, err = a.Schema(ctx, "live-catalog", "moving")
	if err != nil || len(fields) != 3 || fields[2].Name != "added" {
		t.Fatalf("stale columns: %+v %v", fields, err)
	}
	run("DROP TABLE moving")
	_, err = a.Schema(ctx, "live-catalog", "moving")
	requireAPIError(t, err, 404, "table_not_found")
	run("CREATE TABLE moving(id VARCHAR UNIQUE, other BIGINT PRIMARY KEY)")
	fields, err = a.Schema(ctx, "live-catalog", "moving")
	if err != nil || len(fields) != 2 || !fields[0].Unique || fields[0].PrimaryKey || !fields[1].PrimaryKey || fields[0].DataType != "VARCHAR" {
		t.Fatalf("stale constraints: %+v %v", fields, err)
	}
}

func TestRepeatedPageReadsLiveBindingsSchemaAndPermissions(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "page-plan")
	ctx := userContext(t, persistedUser(t, a, "page-reader", "*"))
	db, err := a.DatasetDB(ctx, "page-plan")
	if err != nil {
		t.Fatal(err)
	}
	exec := func(query string) {
		t.Helper()
		if _, err := db.DB.ExecContext(ctx, query); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TABLE mutable(id INTEGER, region VARCHAR, amount VARCHAR);
		INSERT INTO mutable VALUES (1,'east','001'),(2,'east','002'),(3,'west','003')`)
	req := app.QueryRequest{DatasetID: "page-plan", Table: "mutable", Fields: []string{"id", "amount"},
		Filters: []app.Filter{{Field: "region", Op: "eq", Value: "east"}}, OrderBy: []app.Order{{Field: "id"}}, Limit: 1}
	check := func(region string, offset int, total int64, kind, expected string) {
		t.Helper()
		req.Filters[0].Value, req.Offset = region, offset
		got, err := a.Query(ctx, req)
		if err != nil || got.Total != total || len(got.Fields) != 2 || got.Fields[1].DataType != kind ||
			len(got.Rows) != 1 || got.Rows[0]["amount"] != expected {
			t.Fatalf("region=%s offset=%d: %+v, %v", region, offset, got, err)
		}
	}
	check("east", 0, 2, "VARCHAR", "001")
	check("east", 1, 2, "VARCHAR", "002")
	check("west", 0, 1, "VARCHAR", "003")
	exec("UPDATE mutable SET amount='004' WHERE id=3")
	check("west", 0, 1, "VARCHAR", "004")
	exec("ALTER TABLE mutable ALTER COLUMN amount TYPE BIGINT")
	check("west", 0, 1, "BIGINT", "4")
	exec(`DROP TABLE mutable; CREATE TABLE mutable(id INTEGER, region VARCHAR, amount VARCHAR);
		INSERT INTO mutable VALUES (4,'east','replacement')`)
	check("east", 0, 1, "VARCHAR", "replacement")
	if _, err := a.Query(userContext(t, &app.User{ID: "denied"}), req); err == nil {
		t.Fatal("a prepared query must still require read access")
	}
	req.Filters[0].Value = strings.Repeat("x", 5000)
	if got, err := a.Query(ctx, req); err != nil || got.Total != 0 || len(got.Rows) != 0 {
		t.Fatalf("large binding: %+v, %v", got, err)
	}
	check("east", 0, 1, "VARCHAR", "replacement")
}

func TestDatabaseLockCancellationAndHandoff(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "handoff")
	ctx := userContext(t, persistedUser(t, a, "waiting-reader", "*"))
	db, err := a.DatasetDB(ctx, "handoff")
	if err != nil {
		t.Fatal(err)
	}
	db.Mu.Lock()
	waiting, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := a.Schema(waiting, "handoff", "sales")
		done <- err
	}()
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			db.Mu.Unlock()
			t.Fatalf("canceled wait returned %v", err)
		}
	case <-time.After(2 * time.Second):
		db.Mu.Unlock()
		t.Fatal("canceled waiter blocked on database")
	}
	if db.Mu.TryLock() {
		db.Mu.Unlock()
		t.Fatal("canceled waiter released another owner's lock")
	}
	go func() {
		_, err := a.Schema(ctx, "handoff", "sales")
		done <- err
	}()
	db.Mu.Unlock()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("database was not handed off")
	}
	if !db.Mu.TryLock() {
		t.Fatal("reader did not release lock")
	}
	db.Mu.Unlock()
}

func prepareBusinessDataset(t *testing.T, a *app.App, id string) string {
	t.Helper()
	ctx := testContext(t)
	databaseDir := filepath.Join(a.Config.DataDir, "databases")
	if err := os.MkdirAll(databaseDir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(databaseDir, id+".duckdb")
	password := "business-password-at-least-12"
	db, err := app.OpenEncrypted(ctx, path, password)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.ExecContext(ctx, `
		CREATE TABLE sales(
			id BIGINT PRIMARY KEY,
			region VARCHAR NOT NULL,
			amount DECIMAL(20,2) NOT NULL,
			secret VARCHAR NOT NULL
		);
		INSERT INTO sales VALUES
			(9007199254740993, 'north', 10.25, 'north-secret'),
			(9007199254740994, 'south', 20.50, 'south-secret');
	`)
	if err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	_, err = a.DB.ExecContext(ctx,
		`INSERT INTO data_files(id,name,kind,source_id,path,password,owner_id,created_at) VALUES(?,?,?,?,?,?,?,?)`,
		id, id+".duckdb", "business", "", path, password, "test-owner", time.Now().UTC(),
	)
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func menuReaderWithLegacyGrant(t *testing.T, a *app.App, userID, datasetID string) *app.User {
	t.Helper()
	operations, _ := json.Marshal([]string{"read"})
	columns, _ := json.Marshal([]string{"id"})
	rowFilter, _ := json.Marshal(app.Filter{Field: "region", Op: "eq", Value: "north"})
	if _, err := a.DB.ExecContext(testContext(t),
		`INSERT INTO grants(user_id,dataset_id,table_name,operations,columns_json,row_filter) VALUES(?,?,?,?,?,?)`,
		userID, datasetID, "sales", string(operations), string(columns), string(rowFilter),
	); err != nil {
		t.Fatal(err)
	}
	return &app.User{
		ID:          userID,
		Username:    "reader",
		Permissions: []string{"data.read", "sql.execute"},
		MenuIDs:     []string{"page:data"},
	}
}

func TestPageTotalIncludesRowsBeforeAndBeyondPage(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "pages")
	ctx := userContext(t, &app.User{ID: "reader", Permissions: []string{"*"}})
	for _, tc := range []struct{ limit, offset, size int }{
		{1, 0, 1}, {2, 0, 2}, {3, 0, 2}, {3, 1, 1}, {3, 2, 0}, {3, 99, 0},
	} {
		result, err := a.Query(ctx, app.QueryRequest{DatasetID: "pages", Table: "sales", Fields: []string{"region"}, GroupBy: []string{"region"}, Limit: tc.limit, Offset: tc.offset})
		if err != nil || result.Total != 2 || len(result.Rows) != tc.size {
			t.Fatalf("page %+v: got %+v, %v", tc, result, err)
		}
	}
}

func TestMenuAuthorizedReaderIgnoresLegacyPersonalGrant(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "sales-db")
	user := menuReaderWithLegacyGrant(t, a, "reader-1", "sales-db")
	ctx := userContext(t, user)

	result, err := a.Query(ctx, app.QueryRequest{
		DatasetID:  "sales-db",
		Table:      "sales",
		Fields:     []string{"region"},
		GroupBy:    []string{"region"},
		Aggregates: []app.Aggregate{{Function: "sum", Field: "amount", Alias: "total"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Total != 2 || len(result.Rows) != 2 {
		t.Fatalf("legacy row grant still restricted aggregation: total=%d rows=%#v", result.Total, result.Rows)
	}
	totals := map[any]any{}
	for _, row := range result.Rows {
		totals[row["region"]] = row["total"]
	}
	if totals["north"] != "10.25" || totals["south"] != "20.5" {
		t.Fatalf("unexpected complete aggregation: %#v", result.Rows)
	}

	secrets, err := a.Query(ctx, app.QueryRequest{
		DatasetID: "sales-db",
		Table:     "sales",
		Fields:    []string{"id", "secret"},
		OrderBy:   []app.Order{{Field: "id"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if secrets.Total != 2 || len(secrets.Rows) != 2 || secrets.Rows[0]["secret"] != "north-secret" || secrets.Rows[1]["secret"] != "south-secret" {
		t.Fatalf("legacy column or row grant still restricted data: %#v", secrets)
	}
}

func TestAggregateExportCountsResultRows(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "sales-db")
	ctx := userContext(t, &app.User{ID: "exporter", Permissions: []string{"data.read", "data.export"}})
	for _, filters := range [][]app.Filter{nil, {{Field: "region", Op: "eq", Value: "missing"}}} {
		req := app.QueryRequest{DatasetID: "sales-db", Table: "sales", Filters: filters,
			Aggregates: []app.Aggregate{{Function: "count", Alias: "row_count"}}}
		result, err := a.Query(ctx, req)
		if err != nil || result.Total != 1 || len(result.Rows) != 1 {
			t.Fatalf("aggregate result total=%d rows=%v err=%v", result.Total, result.Rows, err)
		}
		var written int64
		total, err := a.StreamQuery(ctx, req, "export", nil, func(row []any) error { written++; return nil })
		if err != nil || total != written || total != 1 {
			t.Fatalf("aggregate export total=%d written=%d err=%v", total, written, err)
		}
	}
}

func TestQueryBindsFilterValuesAndPreservesLargeIntegers(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "sales-db")
	ctx := userContext(t, menuReaderWithLegacyGrant(t, a, "reader-1", "sales-db"))

	result, err := a.Query(ctx, app.QueryRequest{
		DatasetID: "sales-db",
		Table:     "sales",
		Fields:    []string{"id", "region", "amount"},
		Filters:   []app.Filter{{Field: "region", Op: "eq", Value: `north' OR 1=1 --`}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Total != 0 || len(result.Rows) != 0 {
		t.Fatalf("filter value changed SQL semantics: total=%d rows=%#v", result.Total, result.Rows)
	}
	logs, err := (&app.ConfigController{App: a}).QueryLogs(
		userContext(t, &app.User{ID: "log-reader", Permissions: []string{"logs.read"}}),
		&app.QueryLogsReq{DatasetID: "sales-db"},
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(logs.Items) == 0 {
		t.Fatal("query execution did not produce a query log")
	}
	for _, item := range logs.Items {
		if strings.Contains(item.SQLTemplate, `north' OR 1=1 --`) {
			t.Fatalf("query log leaked a bound parameter: %#v", item)
		}
	}
	if !strings.Contains(logs.Items[0].SQLTemplate, "?") || logs.Items[0].Source != "api" || logs.Items[0].Outcome != "success" {
		t.Fatalf("query log did not retain a safe template/source/outcome: %#v", logs.Items[0])
	}

	result, err = a.Query(ctx, app.QueryRequest{
		DatasetID: "sales-db",
		Table:     "sales",
		Fields:    []string{"id", "amount"},
		OrderBy:   []app.Order{{Field: "id"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Rows) != 2 || result.Rows[0]["id"] != "9007199254740993" || result.Rows[0]["amount"] != "10.25" || result.Rows[1]["id"] != "9007199254740994" || result.Rows[1]["amount"] != "20.5" {
		t.Fatalf("lossless values not preserved: %#v", result.Rows)
	}
}

func TestControlledSQLUsesMenuAuthorizedDataAccess(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "sales-db")
	ctx := userContext(t, menuReaderWithLegacyGrant(t, a, "reader-1", "sales-db"))

	result, err := a.QueryControlledSQL(ctx, app.ControlledSQLRequest{
		DatasetID: "sales-db",
		SQL:       `SELECT id, region FROM sales WHERE amount >= :minimum AND region = :sensitive ORDER BY id`,
		Params:    map[string]any{"minimum": "0.00", "sensitive": "north"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Total != 1 || len(result.Rows) != 1 || result.Rows[0]["region"] != "north" {
		t.Fatalf("controlled SQL returned unexpected rows: %#v", result)
	}
	logs, err := (&app.ConfigController{App: a}).QueryLogs(
		userContext(t, &app.User{ID: "log-reader", Permissions: []string{"logs.read"}}),
		&app.QueryLogsReq{DatasetID: "sales-db"},
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(logs.Items) != 1 {
		t.Fatalf("controlled SQL query log count = %d, want 1", len(logs.Items))
	}
	log := logs.Items[0]
	if log.Kind != "controlled_sql" || log.Source != "api" || !strings.Contains(log.SQLTemplate, "?") {
		t.Fatalf("controlled SQL query log metadata is invalid: %#v", log)
	}
	if strings.Contains(log.SQLTemplate, "0.00") || strings.Contains(log.SQLTemplate, "north") {
		t.Fatalf("controlled SQL query log leaked bound parameters: %#v", log)
	}
}

func TestMenuAuthorizedReaderListsAllBusinessMetadata(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "sales-db")
	user := menuReaderWithLegacyGrant(t, a, "metadata-reader", "sales-db")
	ctx := userContext(t, user)

	datasets, err := a.ListDatasets(ctx)
	if err != nil {
		t.Fatal(err)
	}
	foundSales := false
	for _, dataset := range datasets {
		if dataset.ID == "system" {
			t.Fatalf("system database leaked into the business dataset list: %#v", datasets)
		}
		if dataset.ID == "sales-db" {
			foundSales = true
		}
	}
	if !foundSales {
		t.Fatalf("business dataset list was restricted by personal grants: %#v", datasets)
	}
	tables, err := a.ListTables(ctx, "sales-db")
	if err != nil {
		t.Fatal(err)
	}
	if len(tables) != 1 || tables[0] != "sales" {
		t.Fatalf("business table list was restricted by personal grants: %#v", tables)
	}
	fields, err := a.Schema(ctx, "sales-db", "sales")
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, len(fields))
	for i, field := range fields {
		names[i] = field.Name
	}
	if strings.Join(names, ",") != "id,region,amount,secret" {
		t.Fatalf("schema was restricted by personal grants: %#v", fields)
	}
}

func TestMutationIsAtomicAndIdempotent(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "sales-db")
	ctx := userContext(t, &app.User{ID: "admin-test", Username: "admin", Permissions: []string{"*"}})

	failed := app.MutationRequest{
		DatasetID:      "sales-db",
		Table:          "sales",
		IdempotencyKey: "atomic-failure",
		Operations: []app.RecordMutation{
			{Action: "insert", Values: map[string]any{"id": "9007199254740995", "region": "north", "amount": "30.75", "secret": "ok"}},
			{Action: "insert", Values: map[string]any{"id": "not-a-number", "region": "north", "amount": "40.00", "secret": "bad"}},
		},
	}
	if _, err := a.Mutate(ctx, failed); err == nil {
		t.Fatal("invalid second operation did not fail the transaction")
	}
	db, err := a.DatasetDB(ctx, "sales-db")
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err = db.DB.QueryRowContext(ctx, `SELECT count(*) FROM sales WHERE id=9007199254740995`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("partial transaction committed %d row(s)", count)
	}

	request := app.MutationRequest{
		DatasetID:      "sales-db",
		Table:          "sales",
		IdempotencyKey: "one-insert",
		Operations: []app.RecordMutation{{Action: "insert", Values: map[string]any{
			"id": "9007199254740995", "region": "north", "amount": "30.75", "secret": "once",
		}}},
	}
	first, err := a.Mutate(ctx, request)
	if err != nil {
		t.Fatal(err)
	}
	second, err := a.Mutate(ctx, request)
	if err != nil {
		t.Fatal(err)
	}
	if first != second || first.Inserted != 1 {
		t.Fatalf("idempotent replay returned inconsistent results: first=%#v second=%#v", first, second)
	}
	if err = db.DB.QueryRowContext(ctx, `SELECT count(*) FROM sales WHERE id=9007199254740995`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("idempotent replay committed %d rows", count)
	}

	conflict := request
	conflict.Operations = []app.RecordMutation{{Action: "delete", Filter: &app.Filter{Field: "id", Op: "eq", Value: "9007199254740995"}}}
	_, err = a.Mutate(ctx, conflict)
	requireAPIError(t, err, 409, "idempotency_conflict")
}

func TestUnicodeSchemaDefaultsConstraintsAndTimestampSemantics(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "sales-db")
	admin := &app.User{ID: "schema-admin", Username: "schema-admin", Permissions: []string{"*"}}
	ctx := userContext(t, admin)
	_, err := a.MutateSchema(ctx, app.SchemaMutationRequest{
		DatasetID: "sales-db", IdempotencyKey: "create-chinese-table", Action: "create_table", Table: "订单",
		Fields: []app.FieldDefinition{
			{Name: "编号", DataType: "BIGINT", PrimaryKey: true},
			{Name: "名称", DataType: "VARCHAR", Default: "未命名", Unique: true},
			{Name: "本地时间", DataType: "TIMESTAMP"},
			{Name: "绝对时间", DataType: "TIMESTAMP WITH TIME ZONE"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	fields, err := a.Schema(ctx, "sales-db", "订单")
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]app.Field{}
	for _, field := range fields {
		byName[field.Name] = field
	}
	if !byName["编号"].PrimaryKey || !byName["名称"].Unique || byName["名称"].Default == nil {
		t.Fatalf("schema metadata lost constraints/default: %#v", fields)
	}
	_, err = a.Mutate(ctx, app.MutationRequest{
		DatasetID: "sales-db", Table: "订单", IdempotencyKey: "insert-chinese-row",
		Operations: []app.RecordMutation{{Action: "insert", Values: map[string]any{
			"编号": "9007199254740993", "本地时间": "2024-01-02T03:04:05", "绝对时间": "2024-01-02T03:04:05+08:00",
		}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	result, err := a.Query(ctx, app.QueryRequest{
		DatasetID: "sales-db", Table: "订单", Fields: []string{"编号", "名称", "本地时间", "绝对时间"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Rows) != 1 {
		t.Fatalf("unexpected Unicode table rows: %#v", result)
	}
	row := result.Rows[0]
	if row["编号"] != "9007199254740993" || row["名称"] != "未命名" {
		t.Fatalf("default or bigint was not preserved: %#v", row)
	}
	if row["本地时间"] != "2024-01-02T03:04:05" {
		t.Fatalf("timezone-free timestamp changed semantics: %#v", row["本地时间"])
	}
	if row["绝对时间"] != "2024-01-01T19:04:05Z" {
		t.Fatalf("timezone-aware timestamp was not normalized to UTC: %#v", row["绝对时间"])
	}

	_, err = a.MutateSchema(ctx, app.SchemaMutationRequest{
		DatasetID: "sales-db", IdempotencyKey: "unsafe-default", Action: "add_column", Table: "订单",
		Field: &app.FieldDefinition{Name: "危险", DataType: "INTEGER", Nullable: true, Default: `0); DROP TABLE "订单";--`},
	})
	if err == nil {
		t.Fatal("SQL expression was accepted as a numeric default")
	}
	if _, err = a.Schema(ctx, "sales-db", "订单"); err != nil {
		t.Fatalf("unsafe default damaged the table: %v", err)
	}
}

func TestDatasetSelectionUsesIdleLiveSchemaOnly(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	const id = "000-selection"
	prepareImportDataset(t, a, id)
	ctx := userContext(t, persistedUser(t, a, "selection-owner", "*"))
	c := app.DataController{App: a}
	open := func() *app.DatasetsAPIResponse {
		t.Helper()
		r, err := c.Datasets(ctx, &app.DatasetsAPIRequest{IncludeFirst: true})
		if err != nil || len(r.Datasets) == 0 || r.Datasets[0].ID != id {
			t.Fatalf("directory %v: %v", r, err)
		}
		return r
	}
	if open().First != nil {
		t.Fatal("preview opened cold file")
	}
	db, err := a.DatasetDB(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	first := open().First
	if first == nil || first.Selected != "imports" || len(first.Fields) != 3 || !first.Fields[0].PrimaryKey {
		t.Fatalf("bad initial selection %+v", first)
	}
	func() {
		db.Mu.Lock()
		defer db.Mu.Unlock()
		if open().First != nil {
			t.Fatal("preview used busy file")
		}
	}()
	if _, err = db.DB.Exec("ALTER TABLE imports ADD COLUMN extra INTEGER; CREATE TABLE other_table(code VARCHAR)"); err != nil {
		t.Fatal(err)
	}
	if next := open().First; next == nil || len(next.Fields) != 4 {
		t.Fatalf("stale field list %+v", next)
	}
	tables, err := c.Tables(ctx, &app.TablesAPIRequest{DatasetID: id, IncludeSchema: true, Preferred: "other_table"})
	if err != nil || tables.Selected != "other_table" || len(tables.Fields) != 1 || tables.Fields[0].Name != "code" {
		t.Fatalf("selection %+v %v", tables, err)
	}
	legacy, err := c.Tables(ctx, &app.TablesAPIRequest{DatasetID: id})
	if err != nil || legacy.Fields != nil || len(legacy.Tables) != 2 {
		t.Fatalf("legacy response %+v %v", legacy, err)
	}
	denied := userContext(t, &app.User{ID: "no-reader"})
	if _, err = c.Datasets(denied, &app.DatasetsAPIRequest{IncludeFirst: true}); err == nil {
		t.Fatal("unauthorized directory")
	}
}
