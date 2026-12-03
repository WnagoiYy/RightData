package server_test

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"server/app"
)

// Opt-in check for the local business database and its archived acceptance snapshot.
func TestEncryptedAuditSnapshotUpgrade(t *testing.T) {
	key := os.Getenv("RIGHTDATA_AUDIT_CATALOG_KEY")
	if key == "" {
		t.Skip("requires the local acceptance catalog key")
	}
	ctx := testContext(t)
	dir := runtimeTempDir(t)
	catalog := filepath.Join(dir, "catalog.duckdb")
	copyCheckpointedFile(t, "../../server/data/system.duckdb", catalog)
	sys, err := app.OpenEncrypted(ctx, catalog, key)
	if err != nil {
		t.Fatal(err)
	}
	var password string
	const datasetID = "1230733823dc9a2cf4ee3de91adcbc5d2b38c08fba1e437b"
	err = sys.QueryRow("SELECT password FROM data_files WHERE id=?", datasetID).Scan(&password)
	sys.Close()
	if err != nil {
		t.Fatal(err)
	}
	t.Run("archive", func(t *testing.T) {
		checkSnapshotUpgrade(t, "../results/platform-audit-20261030/test.duckdb", password,
			map[string]int{"订单明细": 125, "导入验证": 5, "替换验证": 2, "性能明细": 12050, "结构验证": 0, "空表": 0})
	})
	t.Run("current", func(t *testing.T) {
		checkSnapshotUpgrade(t, "../../server/data/databases/"+datasetID+".duckdb", password, nil)
	})
}

func copyCheckpointedFile(t *testing.T, src, dst string) {
	t.Helper()
	if _, err := os.Stat(src + ".wal"); !os.IsNotExist(err) {
		t.Fatal("expected a checkpointed database without a WAL", err)
	}
	data, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(dst, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func checkSnapshotUpgrade(t *testing.T, source, password string, counts map[string]int) {
	a := openTestApp(t, runtimeTempDir(t))
	user := persistedUser(t, a, "upgrade-check", "*")
	ctx := userContext(t, user)
	path := filepath.Join(a.Config.DataDir, "databases", "upgrade.duckdb")
	copyCheckpointedFile(t, source, path)
	_, err := a.DB.Exec("INSERT INTO data_files(id,name,kind,source_id,path,password,owner_id,created_at) VALUES(?,?,?,?,?,?,?,?)", "upgrade", "upgrade.duckdb", "business", "", path, password, user.ID, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	db, err := a.DatasetDB(ctx, "upgrade")
	if err != nil {
		t.Fatal(err)
	}
	var version string
	if err = db.DB.QueryRow("SELECT version()").Scan(&version); err != nil {
		t.Fatal(err)
	}
	t.Log("engine", version)
	if version != "v2.0.1" {
		t.Fatalf("expected DuckDB v2.0.1, got %s", version)
	}
	for table, want := range counts {
		var n int
		if err = db.DB.QueryRow("SELECT count(*) FROM \"" + table + "\"").Scan(&n); err != nil || n != want {
			t.Fatalf("%s count=%d want=%d err=%v", table, n, want, err)
		}
	}
	_, err = db.DB.Exec("CREATE TABLE upgrade_probe(id BIGINT PRIMARY KEY,label VARCHAR); INSERT INTO upgrade_probe VALUES (1,'initial'); UPDATE upgrade_probe SET label='updated' WHERE id=1")
	if err != nil {
		t.Fatal(err)
	}
	job := createImportAndWait(t, a, user, "upload", app.ImportJobSpec{DatasetID: "upgrade", Table: "upgrade_probe", Mode: "append", UploadID: storeImportCSV(t, a, user.ID, "id,label\n9007199254740993,采集\n")})
	requireJobSucceeded(t, job)
	jobs := &app.JobsController{App: a}
	wait := func(id string) app.Job {
		t.Helper()
		for deadline := time.Now().Add(time.Minute); time.Now().Before(deadline); {
			j, e := jobs.GetJob(ctx, &app.GetJobReq{ID: id})
			if e != nil {
				t.Fatal(e)
			}
			if j.State == "failed" || j.State == "succeeded" {
				requireJobSucceeded(t, j.Job)
				return j.Job
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal("job timeout")
		return app.Job{}
	}
	export, err := jobs.CreateExportJob(ctx, &app.CreateExportJobReq{ExportJobSpec: app.ExportJobSpec{DatasetID: "upgrade", Table: "upgrade_probe", Fields: []string{"id", "label"}}, IdempotencyKey: "export"})
	if err != nil {
		t.Fatal(err)
	}
	wait(export.JobID)
	var artifact string
	if err = a.DB.QueryRow("SELECT json_extract_string(result,'$.path') FROM jobs WHERE id=?", export.JobID).Scan(&artifact); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(artifact)
	if err != nil || !bytes.Contains(data, []byte(`["9007199254740993","采集"]`)) || !bytes.Contains(data, []byte(`["1","updated"]`)) {
		t.Fatal("exported records differ", err)
	}
	backup, err := (&app.FilesController{App: a}).BackupDataFile(ctx, &app.BackupDataFileReq{ID: "upgrade", IdempotencyKey: "backup"})
	if err != nil {
		t.Fatal(err)
	}
	var receipt struct{ DataFileID string }
	if err = json.Unmarshal(wait(backup.JobID).Result, &receipt); err != nil {
		t.Fatal(err)
	}
	var backupPath, backupKey string
	if err = a.DB.QueryRow("SELECT path,password FROM data_files WHERE id=? AND kind='backup'", receipt.DataFileID).Scan(&backupPath, &backupKey); err != nil {
		t.Fatal(err)
	}
	restoredPath := filepath.Join(runtimeTempDir(t), "restored.duckdb")
	copyCheckpointedFile(t, backupPath, restoredPath)
	restored, err := app.OpenEncrypted(ctx, restoredPath, backupKey)
	if err != nil {
		t.Fatal(err)
	}
	defer restored.Close()
	var encrypted bool
	if err = restored.QueryRow("SELECT encrypted FROM duckdb_databases() WHERE database_name=current_database()").Scan(&encrypted); err != nil || !encrypted {
		t.Fatal("restore encryption", err)
	}
	want := snapshotDigests(t, db.DB)
	got := snapshotDigests(t, restored)
	if want[`"main"."upgrade_probe"`].rows != 2 || !maps.Equal(want, got) {
		t.Fatal("restored table names, counts or content differ")
	}
	t.Logf("verified read/write, CSV import, export and encrypted restore across %d tables", len(got))
}

type tableDigest struct {
	rows int64
	hash uint64
}

func snapshotDigests(t *testing.T, db *sql.DB) map[string]tableDigest {
	t.Helper()
	names, err := db.Query("SELECT schema_name, table_name FROM duckdb_tables() WHERE database_name=current_database() AND NOT internal")
	if err != nil {
		t.Fatal(err)
	}
	var tables []string
	quote := func(s string) string { return `"` + strings.ReplaceAll(s, `"`, `""`) + `"` }
	for names.Next() {
		var schema, name string
		if err := names.Scan(&schema, &name); err != nil {
			names.Close()
			t.Fatal(err)
		}
		tables = append(tables, quote(schema)+"."+quote(name))
	}
	names.Close()
	if err := names.Err(); err != nil {
		t.Fatal(err)
	}
	digests := make(map[string]tableDigest, len(tables))
	for _, table := range tables {
		var d tableDigest
		if err := db.QueryRow("SELECT count(*),coalesce(bit_xor(hash(t)),0) FROM "+table+" t").Scan(&d.rows, &d.hash); err != nil {
			t.Fatal(err)
		}
		digests[table] = d
	}
	return digests
}
