package server_test

import (
	"database/sql"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEncryptedBusinessHTTPFSProbe(t *testing.T) {
	catalogKey := os.Getenv("RIGHTDATA_AUDIT_CATALOG_KEY")
	if catalogKey == "" {
		t.Skip("requires local catalog credential")
	}
	const id = "1230733823dc9a2cf4ee3de91adcbc5d2b38c08fba1e437b"
	dir := runtimeTempDir(t)
	catalog := filepath.Join(dir, "catalog.duckdb")
	source := filepath.Join(dir, "source.duckdb")
	copyCheckpointedFile(t, "../../server/data/system.duckdb", catalog)
	copyCheckpointedFile(t, "../../server/data/databases/"+id+".duckdb", source)
	ext, err := filepath.Abs("../../server/resource/duckdb/v2.0.1/windows_amd64_mingw/httpfs.duckdb_extension")
	if err != nil {
		t.Fatal(err)
	}
	literal := func(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }
	attach := func(db *sql.DB, path, alias, key string, ro bool) error {
		options := "TYPE DUCKDB, ENCRYPTION_KEY " + literal(key) + ", STORAGE_VERSION 'latest'"
		if ro {
			options += ", READ_ONLY"
		}
		_, err := db.Exec("ATTACH " + literal(filepath.ToSlash(path)) + " AS " + alias + " (" + options + ")")
		if err != nil {
			line, _, _ := strings.Cut(err.Error(), "\n")
			return errors.New(strings.ReplaceAll(line, key, "<redacted>"))
		}
		return nil
	}
	check := func(t *testing.T, db *sql.DB, loaded bool) {
		t.Helper()
		var version string
		var httpfs, autoLoad, autoInstall bool
		err := db.QueryRow("SELECT version(), (SELECT loaded FROM duckdb_extensions() WHERE extension_name='httpfs'),current_setting('autoload_known_extensions'),current_setting('autoinstall_known_extensions')").Scan(&version, &httpfs, &autoLoad, &autoInstall)
		if err != nil || version != "v2.0.1" || httpfs != loaded || autoLoad || autoInstall {
			t.Fatalf("unexpected engine state: %s httpfs=%v autoLoad=%v autoInstall=%v err=%v", version, httpfs, autoLoad, autoInstall, err)
		}
	}
	engine := func(t *testing.T, loaded bool) *sql.DB {
		t.Helper()
		db, err := sql.Open("duckdb", ":memory:?threads=2&autoinstall_known_extensions=false&autoload_known_extensions=false")
		if err != nil {
			t.Fatal(err)
		}
		db.SetMaxOpenConns(1)
		t.Cleanup(func() { db.Close() })
		if loaded {
			if _, err = db.Exec("LOAD " + literal(filepath.ToSlash(ext))); err != nil {
				t.Fatal(err)
			}
		}
		check(t, db, loaded)
		return db
	}
	cat := engine(t, false)
	if err = attach(cat, catalog, "catalog_copy", catalogKey, true); err != nil {
		t.Fatal(err)
	}
	var password string
	if err = cat.QueryRow("SELECT password FROM catalog_copy.main.data_files WHERE id=?", id).Scan(&password); err != nil {
		t.Fatal(err)
	}
	check(t, cat, false)
	cat.Close()
	inspect := func(t *testing.T, db *sql.DB, path string) map[string]tableDigest {
		t.Helper()
		if err := attach(db, path, "vault", password, true); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec("USE vault"); err != nil {
			t.Fatal(err)
		}
		var encrypted bool
		if err := db.QueryRow("SELECT encrypted FROM duckdb_databases() WHERE database_name='vault'").Scan(&encrypted); err != nil || !encrypted {
			t.Fatal("expected encrypted database", err)
		}
		return snapshotDigests(t, db)
	}
	read := engine(t, false)
	baseline := inspect(t, read, source)
	var rows int64
	for _, d := range baseline {
		rows += d.rows
	}
	check(t, read, false)
	if len(baseline) == 0 || rows == 0 {
		t.Fatal("empty fixture")
	}
	t.Logf("no httpfs: encrypted READ_ONLY scan succeeded, %d tables, %d total rows", len(baseline), rows)
	read.Close()
	wrong := engine(t, false)
	if err := attach(wrong, source, "wrong_key_probe", "deliberately-wrong-db-key", true); err == nil {
		t.Fatal("wrong database key accepted")
	}
	check(t, wrong, false)
	wrong.Close()
	t.Log("no httpfs: incorrect database password rejected")
	for _, loaded := range []bool{false, true} {
		t.Run(fmt.Sprintf("httpfs_loaded=%t", loaded), func(t *testing.T) {
			checkWritableAttach := func(t *testing.T, stage string, err error) {
				t.Helper()
				if loaded {
					if err != nil {
						t.Fatalf("%s: %v", stage, err)
					}
					return
				}
				if err == nil || !strings.Contains(err.Error(), "read-only crypto module") {
					t.Fatalf("%s: expected the read-only crypto module to reject the operation; got %v", stage, err)
				}
				t.Logf("%s failed: %v", stage, err)
			}
			t.Run("persistent_write", func(t *testing.T) {
				path := filepath.Join(runtimeTempDir(t), "write.duckdb")
				copyCheckpointedFile(t, source, path)
				db := engine(t, loaded)
				defer check(t, db, loaded)
				checkWritableAttach(t, "read/write ATTACH", attach(db, path, "vault", password, false))
				if !loaded {
					return
				}
				t.Log("read/write ATTACH succeeded")
				for _, query := range []string{"CREATE TABLE vault.main.httpfs_probe(n INTEGER)", "INSERT INTO vault.main.httpfs_probe VALUES(42)", "CHECKPOINT vault", "DETACH vault"} {
					if _, err := db.Exec(query); err != nil {
						t.Fatalf("%s: %v", query, err)
					}
				}
				fresh := engine(t, loaded)
				if err := attach(fresh, path, "vault", password, true); err != nil {
					t.Fatal(err)
				}
				var n int
				if err := fresh.QueryRow("SELECT n FROM vault.main.httpfs_probe").Scan(&n); err != nil || n != 42 {
					t.Fatal("persisted write not found", err)
				}
				check(t, fresh, loaded)
				t.Log("committed, checkpointed and reopened; stored value=42")
			})
			t.Run("encrypted_backup", func(t *testing.T) {
				db := engine(t, loaded)
				defer check(t, db, loaded)
				if err := attach(db, source, "vault", password, true); err != nil {
					t.Fatal(err)
				}
				path := filepath.Join(runtimeTempDir(t), "backup.duckdb")
				checkWritableAttach(t, "ATTACH new encrypted backup", attach(db, path, "backup", password, false))
				if !loaded {
					return
				}
				for _, query := range []string{"COPY FROM DATABASE vault TO backup", "CHECKPOINT backup", "DETACH backup"} {
					if _, err := db.Exec(query); err != nil {
						t.Fatalf("%s: %v", query, err)
					}
				}
				restored := engine(t, loaded)
				if !maps.Equal(baseline, inspect(t, restored, path)) {
					t.Fatal("restored backup differs from source")
				}
				check(t, restored, loaded)
				t.Logf("encrypted backup reopened and verified across %d tables", len(baseline))
			})
		})
	}
}
