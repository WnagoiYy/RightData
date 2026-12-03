package server_test

import (
	"os"
	"path/filepath"
	"testing"

	"server/app"
)

// Recreate the pre-defaults schema state while keeping the initialized boot
// record, administrator, and unrelated application content.
func prepareLegacyDefaultsInstance(t *testing.T, existingTest bool) (app.Config, string, string) {
	t.Helper()
	screenSetDuckDBExtension(t)
	config := app.Config{DataDir: runtimeTempDir(t), AdminUsername: "admin", AdminPassword: testAdminPassword, CookieSecure: false}
	a, err := app.Open(testContext(t), config)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	var adminID, passwordHash string
	if err = a.DB.QueryRowContext(testContext(t), `SELECT id,password_hash FROM users WHERE username='admin'`).Scan(&adminID, &passwordHash); err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{
		`DELETE FROM user_roles`,
		`DELETE FROM users WHERE username='test'`,
		`UPDATE users SET nickname='已有管理员',builtin=false WHERE username='admin'`,
		`DELETE FROM screen_publications`,
		`DELETE FROM screen_versions`,
		`DELETE FROM _rd_operations WHERE key LIKE 'screen-publish:%:example-screen-seed-v1:%'`,
		`DELETE FROM configs WHERE kind='role' OR id IN ('example-query-sales-orders','example-screen-sales-pulse','example-screen-fulfillment-board','example-menu-sales-pulse','example-menu-fulfillment-board','system:screen-default')`,
		`DELETE FROM connections`,
		`DELETE FROM data_files WHERE kind='business'`,
		`DELETE FROM metadata WHERE key IN ('initial_identity_v1','example_dataset_v1','example_screens_v1','initial_defaults_upgrade_v1')`,
		`CREATE TABLE legacy_business_note (value VARCHAR)`,
		`INSERT INTO legacy_business_note VALUES ('原有数据保留')`,
	} {
		if _, err = a.DB.ExecContext(testContext(t), query); err != nil {
			t.Fatal(err)
		}
	}
	if existingTest {
		if _, err = a.DB.ExecContext(testContext(t), `INSERT INTO users(id,username,password_hash,permissions,disabled,created_at,nickname,builtin,updated_at) VALUES('existing-test','test',?,'[]',false,current_timestamp,'已有测试账号',false,current_timestamp)`, passwordHash); err != nil {
			t.Fatal(err)
		}
	}
	if err = os.Remove(filepath.Join(config.DataDir, "test.credential")); err != nil {
		t.Fatal(err)
	}
	return config, adminID, passwordHash
}

func TestLegacyInstanceBackfillsDefaultsOnceWithoutResettingData(t *testing.T) {
	config, adminID, passwordHash := prepareLegacyDefaultsInstance(t, false)
	a, err := app.Open(testContext(t), config)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	var currentHash, nickname, preserved string
	if err = a.DB.QueryRowContext(testContext(t), `SELECT password_hash,nickname FROM users WHERE id=?`, adminID).Scan(&currentHash, &nickname); err != nil {
		t.Fatal(err)
	}
	if currentHash != passwordHash || nickname != "已有管理员" {
		t.Fatal("legacy administrator credential or profile changed")
	}
	if err = a.DB.QueryRowContext(testContext(t), `SELECT value FROM legacy_business_note`).Scan(&preserved); err != nil || preserved != "原有数据保留" {
		t.Fatalf("legacy data changed: %v", err)
	}
	for _, check := range []struct {
		query string
		count int
	}{
		{`SELECT count(*) FROM users`, 2},
		{`SELECT count(*) FROM configs WHERE kind='role'`, 2},
		{`SELECT count(*) FROM user_roles`, 2},
		{`SELECT count(*) FROM screen_publications`, 2},
		{`SELECT count(*) FROM metadata WHERE key='initial_defaults_upgrade_v1' AND value='ready'`, 1},
	} {
		var count int
		if err = a.DB.QueryRowContext(testContext(t), check.query).Scan(&count); err != nil || count != check.count {
			t.Fatalf("%s: count=%d, err=%v", check.query, count, err)
		}
	}
	testPassword, err := app.InitialTestPassword(config.DataDir)
	if err != nil || len(testPassword) < 12 {
		t.Fatal("missing generated test credential")
	}
	// A completed upgrade must not restore defaults that the operator removes.
	for _, query := range []string{`DELETE FROM user_roles`, `DELETE FROM users WHERE username='test'`, `DELETE FROM configs WHERE kind='role'`, `DELETE FROM screen_publications`} {
		if _, err = a.DB.ExecContext(testContext(t), query); err != nil {
			t.Fatal(err)
		}
	}
	if err = a.Close(); err != nil {
		t.Fatal(err)
	}
	a, err = app.Open(testContext(t), config)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	var count int
	if err = a.DB.QueryRowContext(testContext(t), `SELECT (SELECT count(*) FROM users WHERE username='test')+(SELECT count(*) FROM configs WHERE kind='role')+(SELECT count(*) FROM screen_publications)`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("intentional deletion was reversed: %d, %v", count, err)
	}
}

func TestLegacyDefaultsUpgradeResumesAfterFailure(t *testing.T) {
	config, _, _ := prepareLegacyDefaultsInstance(t, false)
	config.TestPassword = "short"
	if a, err := app.Open(testContext(t), config); err == nil {
		a.Close()
		t.Fatal("upgrade accepted invalid test credential")
	}
	config.TestPassword = "upgrade-test-password-at-least-12"
	a, err := app.Open(testContext(t), config)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	var count int
	if err = a.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM users`).Scan(&count); err != nil || count != 2 {
		t.Fatalf("resumed users=%d: %v", count, err)
	}
	if err = a.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM screen_publications`).Scan(&count); err != nil || count != 2 {
		t.Fatalf("resumed publications=%d: %v", count, err)
	}
}

func TestLegacyDefaultsPreserveExistingTestAccount(t *testing.T) {
	config, _, passwordHash := prepareLegacyDefaultsInstance(t, true)
	a, err := app.Open(testContext(t), config)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	var actualHash, nickname string
	var builtin bool
	if err = a.DB.QueryRowContext(testContext(t), `SELECT password_hash,nickname,builtin FROM users WHERE id='existing-test' AND username='test'`).Scan(&actualHash, &nickname, &builtin); err != nil {
		t.Fatal(err)
	}
	if actualHash != passwordHash || nickname != "已有测试账号" || builtin {
		t.Fatal("existing test account was replaced or changed")
	}
	var count int
	if err = a.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM user_roles WHERE user_id='existing-test'`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("existing test account gained roles: %d, %v", count, err)
	}
	if err = a.DB.QueryRowContext(testContext(t), `SELECT count(*) FROM users u JOIN user_roles r ON u.id=r.user_id WHERE u.username='test-user' AND r.role_id='role:user'`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("new ordinary test account missing: %d, %v", count, err)
	}
}
