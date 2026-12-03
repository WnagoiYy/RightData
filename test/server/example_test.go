package server_test

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"server/app"
)

type exampleFixture struct {
	fileID           string
	fileName         string
	path             string
	password         string
	ownerID          string
	connectionID     string
	connectionName   string
	connectionFileID string
	connectionOwner  string
}

func openExampleApp(t *testing.T, dataDir string) *app.App {
	t.Helper()
	a, err := app.Open(testContext(t), app.Config{
		DataDir:       dataDir,
		AdminUsername: "admin",
		AdminPassword: testAdminPassword,
		CookieSecure:  false,
	})
	if err != nil {
		t.Fatalf("open app with example dataset: %v", err)
	}
	t.Cleanup(func() { _ = a.Close() })
	return a
}

func readExampleFixture(t *testing.T, a *app.App) exampleFixture {
	t.Helper()
	ctx := testContext(t)
	var businessCount int
	if err := a.DB.QueryRowContext(ctx, `SELECT count(*) FROM data_files WHERE kind='business'`).Scan(&businessCount); err != nil {
		t.Fatal(err)
	}
	if businessCount != 1 {
		t.Fatalf("business data file count = %d, want 1", businessCount)
	}

	var fixture exampleFixture
	if err := a.DB.QueryRowContext(ctx, `SELECT id,name,path,password,owner_id FROM data_files WHERE kind='business'`).Scan(
		&fixture.fileID, &fixture.fileName, &fixture.path, &fixture.password, &fixture.ownerID,
	); err != nil {
		t.Fatal(err)
	}
	if fixture.fileName != "example.duckdb" {
		t.Fatalf("example data file name = %q, want example.duckdb", fixture.fileName)
	}
	if len(fixture.password) < 12 || fixture.password == testAdminPassword {
		t.Fatal("example database password is not an independent generated credential")
	}
	var systemPassword string
	if err := a.DB.QueryRowContext(ctx, `SELECT password FROM data_files WHERE id='system'`).Scan(&systemPassword); err != nil {
		t.Fatal(err)
	}
	if fixture.password == systemPassword {
		t.Fatal("example database reused the system database credential")
	}

	var adminID string
	if err := a.DB.QueryRowContext(ctx, `SELECT id FROM users WHERE username='admin'`).Scan(&adminID); err != nil {
		t.Fatal(err)
	}
	if fixture.ownerID != adminID {
		t.Fatalf("example owner = %q, want initial administrator %q", fixture.ownerID, adminID)
	}

	var connectionCount int
	if err := a.DB.QueryRowContext(ctx, `SELECT count(*) FROM connections WHERE file_id=?`, fixture.fileID).Scan(&connectionCount); err != nil {
		t.Fatal(err)
	}
	if connectionCount != 1 {
		t.Fatalf("example connection count = %d, want 1", connectionCount)
	}
	if err := a.DB.QueryRowContext(ctx, `SELECT id,name,file_id,owner_id FROM connections WHERE file_id=?`, fixture.fileID).Scan(
		&fixture.connectionID, &fixture.connectionName, &fixture.connectionFileID, &fixture.connectionOwner,
	); err != nil {
		t.Fatal(err)
	}
	if fixture.connectionName != "示例数据库" {
		t.Fatalf("example connection name = %q, want 示例数据库", fixture.connectionName)
	}
	if fixture.connectionFileID != fixture.fileID || fixture.connectionOwner != adminID {
		t.Fatal("example connection does not reference the administrator-owned example database")
	}

	databaseDir := filepath.Join(a.Config.DataDir, "databases")
	relative, err := filepath.Rel(databaseDir, fixture.path)
	if err != nil || filepath.IsAbs(relative) || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		t.Fatalf("example database path is outside %q", databaseDir)
	}
	if filepath.Ext(relative) != ".duckdb" || filepath.Dir(relative) != "." {
		t.Fatalf("example database path %q is not a managed DuckDB file", relative)
	}
	info, err := os.Stat(fixture.path)
	if err != nil {
		t.Fatalf("stat example database: %v", err)
	}
	if !info.Mode().IsRegular() {
		t.Fatal("example database path is not a regular file")
	}
	return fixture
}

func exampleAdmin(t *testing.T, a *app.App, ownerID string) *app.User {
	t.Helper()
	admin, err := a.UserByID(testContext(t), ownerID)
	if err != nil {
		t.Fatalf("load initial administrator: %v", err)
	}
	if admin.Username != "admin" || !app.HasPermission(admin, "*") {
		t.Fatalf("example owner is not the initial administrator: username=%q", admin.Username)
	}
	return admin
}

func assertExampleSchemaAndRows(t *testing.T, a *app.App, fixture exampleFixture) {
	t.Helper()
	admin := exampleAdmin(t, a, fixture.ownerID)
	ctx := userContext(t, admin)
	fields, err := a.Schema(ctx, fixture.fileID, "sales_orders")
	if err != nil {
		t.Fatalf("read example schema through application service: %v", err)
	}
	want := []struct {
		name       string
		dataType   string
		primaryKey bool
	}{
		{"order_id", "BIGINT", true},
		{"order_date", "DATE", false},
		{"region", "VARCHAR", false},
		{"product", "VARCHAR", false},
		{"quantity", "INTEGER", false},
		{"unit_price", "DECIMAL(12,2)", false},
		{"amount", "DECIMAL(14,2)", false},
		{"status", "VARCHAR", false},
	}
	if len(fields) != len(want) {
		t.Fatalf("sales_orders field count = %d, want %d", len(fields), len(want))
	}
	for index, expected := range want {
		actual := fields[index]
		if actual.Name != expected.name || actual.DataType != expected.dataType || actual.PrimaryKey != expected.primaryKey {
			t.Fatalf("sales_orders field %d = {%q %q primary=%v}, want {%q %q primary=%v}", index, actual.Name, actual.DataType, actual.PrimaryKey, expected.name, expected.dataType, expected.primaryKey)
		}
	}

	result, err := a.Query(ctx, app.QueryRequest{
		DatasetID: fixture.fileID,
		Table:     "sales_orders",
		Fields:    []string{"order_id", "order_date", "region", "product", "quantity", "unit_price", "amount", "status"},
		OrderBy:   []app.Order{{Field: "order_id", Direction: "asc"}},
		Limit:     5,
	})
	if err != nil {
		t.Fatalf("query example rows through application service: %v", err)
	}
	if result.Total != 120 || len(result.Rows) != 5 {
		t.Fatalf("example query returned total=%d rows=%d, want total=120 rows=5", result.Total, len(result.Rows))
	}
	readonly := persistedUser(t, a, "example-readonly", "data.read")
	readonlyResult, err := a.Query(userContext(t, readonly), app.QueryRequest{
		DatasetID: fixture.fileID,
		Table:     "sales_orders",
		Fields:    []string{"order_id", "status"},
		Limit:     5,
	})
	if err != nil {
		t.Fatalf("query example rows without a personal grant: %v", err)
	}
	if readonlyResult.Total != 120 || len(readonlyResult.Rows) != 5 {
		t.Fatalf("query without personal grant returned total=%d rows=%d, want total=120 rows=5", readonlyResult.Total, len(readonlyResult.Rows))
	}
	grantTable(t, a, readonly.ID, fixture.fileID, "sales_orders", []string{"read"}, []string{"order_id"}, app.Filter{Field: "order_id", Op: "eq", Value: "-1"})
	legacyGrantResult, err := a.Query(userContext(t, readonly), app.QueryRequest{
		DatasetID: fixture.fileID,
		Table:     "sales_orders",
		Fields:    []string{"order_id", "status"},
		Limit:     5,
	})
	if err != nil {
		t.Fatalf("query example rows with a legacy personal grant: %v", err)
	}
	if legacyGrantResult.Total != 120 || len(legacyGrantResult.Rows) != 5 {
		t.Fatalf("legacy personal grant restricted role-authorized data: total=%d rows=%d", legacyGrantResult.Total, len(legacyGrantResult.Rows))
	}
}

func assertExampleEncrypted(t *testing.T, fixture exampleFixture) {
	t.Helper()
	ctx := testContext(t)
	wrong, err := app.OpenEncrypted(ctx, fixture.path, "known-wrong-example-password")
	if err == nil {
		_ = wrong.Close()
		t.Fatal("example database opened with an unrelated credential")
	}
	db, err := app.OpenEncrypted(ctx, fixture.path, fixture.password)
	if err != nil {
		t.Fatalf("open registered example database: %v", err)
	}
	defer db.Close()
	var encrypted bool
	var cipher string
	if err = db.QueryRowContext(ctx, `SELECT encrypted,cipher FROM duckdb_databases() WHERE database_name=current_database()`).Scan(&encrypted, &cipher); err != nil {
		t.Fatal(err)
	}
	if !encrypted || !strings.EqualFold(cipher, "GCM") {
		t.Fatalf("example database encryption = encrypted:%v cipher:%q, want encrypted GCM", encrypted, cipher)
	}
	var rows int
	if err = db.QueryRowContext(ctx, `SELECT count(*) FROM sales_orders`).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 120 {
		t.Fatalf("encrypted example database row count = %d, want 120", rows)
	}
}

func removeExampleRegistration(t *testing.T, a *app.App, fixture exampleFixture, removeSeedMetadata bool) {
	t.Helper()
	ctx := testContext(t)
	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `DELETE FROM connections WHERE file_id=?`, fixture.fileID); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM data_files WHERE id=?`, fixture.fileID); err != nil {
		t.Fatal(err)
	}
	if removeSeedMetadata {
		if _, err = tx.ExecContext(ctx, `DELETE FROM metadata WHERE key='example_dataset_v1'`); err != nil {
			t.Fatal(err)
		}
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func assertExampleAbsent(t *testing.T, a *app.App, fixture exampleFixture) {
	t.Helper()
	ctx := testContext(t)
	var files, connections int
	if err := a.DB.QueryRowContext(ctx, `SELECT count(*) FROM data_files WHERE kind='business' AND name='example.duckdb'`).Scan(&files); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.QueryRowContext(ctx, `SELECT count(*) FROM connections WHERE file_id=?`, fixture.fileID).Scan(&connections); err != nil {
		t.Fatal(err)
	}
	if files != 0 || connections != 0 {
		t.Fatalf("removed example was recreated: files=%d connections=%d", files, connections)
	}
	if _, err := os.Stat(fixture.path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("removed example database file exists after restart: %v", err)
	}
}

func TestExampleDatasetLifecycle(t *testing.T) {
	t.Run("fresh seed survives restart without overwriting user changes", func(t *testing.T) {
		dataDir := runtimeTempDir(t)
		a := openExampleApp(t, dataDir)
		fixture := readExampleFixture(t, a)
		assertExampleEncrypted(t, fixture)
		assertExampleSchemaAndRows(t, a, fixture)

		other := openExampleApp(t, runtimeTempDir(t))
		otherFixture := readExampleFixture(t, other)
		if fixture.password == otherFixture.password {
			t.Fatal("independent instances generated the same example database credential")
		}
		if err := other.Close(); err != nil {
			t.Fatalf("close independent example app: %v", err)
		}

		admin := exampleAdmin(t, a, fixture.ownerID)
		mutation, err := a.Mutate(userContext(t, admin), app.MutationRequest{
			DatasetID:      fixture.fileID,
			Table:          "sales_orders",
			IdempotencyKey: "example-user-change",
			Operations: []app.RecordMutation{{
				Action: "update",
				Values: map[string]any{"status": "用户已修改"},
				Filter: &app.Filter{Field: "order_id", Op: "eq", Value: "1"},
			}},
		})
		if err != nil {
			t.Fatalf("mutate example row through application service: %v", err)
		}
		if mutation.Updated != 1 {
			t.Fatalf("updated example rows = %d, want 1", mutation.Updated)
		}
		if err = a.Close(); err != nil {
			t.Fatalf("close app before restart: %v", err)
		}

		reopened := openExampleApp(t, dataDir)
		after := readExampleFixture(t, reopened)
		if after.fileID != fixture.fileID || after.path != fixture.path || after.connectionID != fixture.connectionID {
			t.Fatal("example file or connection identity changed across restart")
		}
		if after.password != fixture.password {
			t.Fatal("example database credential changed across restart")
		}
		result, err := reopened.Query(userContext(t, exampleAdmin(t, reopened, after.ownerID)), app.QueryRequest{
			DatasetID: after.fileID,
			Table:     "sales_orders",
			Fields:    []string{"order_id", "status"},
			Filters:   []app.Filter{{Field: "order_id", Op: "eq", Value: "1"}},
			Limit:     1,
		})
		if err != nil {
			t.Fatalf("query changed example row after restart: %v", err)
		}
		if result.Total != 1 || len(result.Rows) != 1 || result.Rows[0]["status"] != "用户已修改" {
			t.Fatalf("user change was overwritten across restart: total=%d rows=%#v", result.Total, result.Rows)
		}
		var total int
		database, err := reopened.DatasetDB(testContext(t), after.fileID)
		if err != nil {
			t.Fatalf("open example dataset after restart: %v", err)
		}
		if err = database.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM sales_orders`).Scan(&total); err != nil {
			t.Fatal(err)
		}
		if total != 120 {
			t.Fatalf("example row count after restart = %d, want 120", total)
		}
	})

	t.Run("intentional deletion is not reversed", func(t *testing.T) {
		dataDir := runtimeTempDir(t)
		a := openExampleApp(t, dataDir)
		fixture := readExampleFixture(t, a)
		removeExampleRegistration(t, a, fixture, false)
		if err := a.Close(); err != nil {
			t.Fatalf("close app before deleting example file: %v", err)
		}
		if err := os.Remove(fixture.path); err != nil {
			t.Fatalf("remove example database file: %v", err)
		}
		reopened := openExampleApp(t, dataDir)
		assertExampleAbsent(t, reopened, fixture)
	})

	t.Run("initialized legacy instance is not backfilled", func(t *testing.T) {
		dataDir := runtimeTempDir(t)
		a := openExampleApp(t, dataDir)
		fixture := readExampleFixture(t, a)
		removeExampleRegistration(t, a, fixture, true)
		if err := a.Close(); err != nil {
			t.Fatalf("close app before simulating legacy instance: %v", err)
		}
		if err := os.Remove(fixture.path); err != nil {
			t.Fatalf("remove example database file: %v", err)
		}
		reopened := openExampleApp(t, dataDir)
		assertExampleAbsent(t, reopened, fixture)
	})

	t.Run("failed first initialization can resume", func(t *testing.T) {
		dataDir := runtimeTempDir(t)
		blocker := filepath.Join(dataDir, "databases")
		if err := os.WriteFile(blocker, []byte("block example directory creation"), 0o600); err != nil {
			t.Fatal(err)
		}
		failed, err := app.Open(testContext(t), app.Config{
			DataDir:       dataDir,
			AdminUsername: "admin",
			AdminPassword: testAdminPassword,
			CookieSecure:  false,
		})
		if err == nil {
			_ = failed.Close()
			t.Fatal("first startup succeeded despite an unusable database directory")
		}
		if err = os.Remove(blocker); err != nil {
			t.Fatal(err)
		}
		retried := openExampleApp(t, dataDir)
		fixture := readExampleFixture(t, retried)
		assertExampleSchemaAndRows(t, retried, fixture)
	})
}
