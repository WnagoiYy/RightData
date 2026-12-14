package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

const (
	initialIdentityKey        = "initial_identity_v1"
	initialDefaultsUpgradeKey = "initial_defaults_upgrade_v1"
)

type initialIdentity struct {
	AdminID      string `json:"adminId"`
	TestID       string `json:"testId"`
	TestUsername string `json:"testUsername"`
}

// A receipt in the same transaction as the accounts and roles makes an
// interrupted first startup or legacy-instance upgrade resumable.
func (a *App) initializeIdentity(ctx context.Context) error {
	var completed string
	err := a.DB.QueryRowContext(ctx, `SELECT value FROM metadata WHERE key=?`, initialIdentityKey).Scan(&completed)
	if err == nil {
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	var state initialIdentity
	if err = a.DB.QueryRowContext(ctx, `SELECT id FROM users WHERE username=?`, a.Config.AdminUsername).Scan(&state.AdminID); err != nil {
		return err
	}
	state.TestID, state.TestUsername = NewID(), "test"
	for suffix := 0; ; suffix++ {
		var occupied int
		if err = a.DB.QueryRowContext(ctx, `SELECT count(*) FROM users WHERE username=?`, state.TestUsername).Scan(&occupied); err != nil {
			return err
		}
		if occupied == 0 {
			break
		}
		state.TestUsername = "test-user"
		if suffix > 0 {
			state.TestUsername = fmt.Sprintf("test-user-%d", suffix+1)
		}
	}
	password, err := a.initialTestCredential()
	if err != nil {
		return err
	}
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := time.Now().UTC()
	adminMenus := []string{"menu:example-menu-sales-pulse", "menu:example-menu-fulfillment-board"}
	for _, menu := range permissionPages {
		adminMenus = append(adminMenus, menu.ID)
	}
	roles := []struct {
		id, name string
		policy   rolePolicy
	}{
		{"role:administrator", "管理员", rolePolicy{Permissions: []string{"*"}, MenuIDs: adminMenus}},
		{"role:user", "普通用户", rolePolicy{Permissions: []string{"resources.read", "data.read"}, MenuIDs: []string{"page:overview", "page:screens", "page:data", "page:tasks", "page:knowledge", "page:feedback", "page:menu-requests", "menu:example-menu-sales-pulse", "menu:example-menu-fulfillment-board"}}},
	}
	for _, role := range roles {
		enabled := true
		role.policy.Enabled = &enabled
		body, _ := json.Marshal(role.policy)
		if _, err = tx.ExecContext(ctx, `INSERT INTO configs(id,kind,name,body,owner_id,version,updated_at) VALUES(?,'role',?,?,?,1,?)`, role.id, role.name, string(body), state.AdminID, now); err != nil {
			return err
		}
	}
	if _, err = tx.ExecContext(ctx, `UPDATE users SET nickname=CASE WHEN nickname='' THEN '管理员' ELSE nickname END,builtin=true,updated_at=? WHERE id=?`, now, state.AdminID); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO users(id,username,password_hash,permissions,disabled,created_at,nickname,builtin,updated_at) VALUES(?,?,?,'[]',false,?,'测试用户',true,?)`, state.TestID, state.TestUsername, hash, now, now); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO user_roles(user_id,role_id) VALUES(?,'role:administrator'),(?,'role:user')`, state.AdminID, state.TestID); err != nil {
		return err
	}
	encoded, _ := json.Marshal(state)
	if _, err = tx.ExecContext(ctx, `INSERT INTO metadata(key,value) VALUES(?,?)`, initialIdentityKey, string(encoded)); err != nil {
		return err
	}
	if err = bumpAuthorization(ctx, tx); err != nil {
		return err
	}
	return tx.Commit()
}

// Older releases marked the instance initialized before these defaults existed.
// Only instances with no previous default receipts and no reserved config IDs
// are upgraded. Existing receipts preserve intentional deletion, while a pending
// upgrade receipt resumes its own interrupted work.
func (a *App) upgradeInitialDefaults(ctx context.Context) error {
	var status string
	err := a.DB.QueryRowContext(ctx, `SELECT value FROM metadata WHERE key=?`, initialDefaultsUpgradeKey).Scan(&status)
	if err == nil && status == "ready" {
		return nil
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if errors.Is(err, sql.ErrNoRows) {
		var existing int
		if err = a.DB.QueryRowContext(ctx, `SELECT count(*) FROM metadata WHERE key IN (?,?)`, initialIdentityKey, exampleScreensKey).Scan(&existing); err != nil {
			return err
		}
		if existing != 0 {
			return nil
		}
		if err = a.DB.QueryRowContext(ctx, `SELECT count(*) FROM configs WHERE id IN ('role:administrator','role:user','example-query-sales-orders','example-screen-sales-pulse','example-screen-fulfillment-board','example-menu-sales-pulse','example-menu-fulfillment-board','system:screen-default')`).Scan(&existing); err != nil {
			return err
		}
		if existing != 0 {
			return nil
		}
		var permissions string
		if err = a.DB.QueryRowContext(ctx, `SELECT permissions FROM users WHERE username=? AND NOT disabled`, a.Config.AdminUsername).Scan(&permissions); errors.Is(err, sql.ErrNoRows) {
			return nil
		} else if err != nil {
			return err
		}
		var admin User
		if err = json.Unmarshal([]byte(permissions), &admin.Permissions); err != nil {
			return err
		}
		if !HasPermission(&admin, "*") {
			return nil
		}
		if _, err = a.DB.ExecContext(ctx, `INSERT INTO metadata(key,value) VALUES(?,'pending')`, initialDefaultsUpgradeKey); err != nil {
			return err
		}
	} else if status != "pending" {
		return errors.New("初始配置升级记录无效")
	}
	if err = a.initializeExample(ctx); err != nil {
		return fmt.Errorf("示例数据库初始化失败: %w", err)
	}
	if err = a.initializeIdentity(ctx); err != nil {
		return fmt.Errorf("初始角色和用户创建失败: %w", err)
	}
	if err = a.initializeExampleScreens(ctx); err != nil {
		return fmt.Errorf("示例大屏初始化失败: %w", err)
	}
	_, err = a.DB.ExecContext(ctx, `UPDATE metadata SET value='ready' WHERE key=?`, initialDefaultsUpgradeKey)
	return err
}

func (a *App) initialTestCredential() (string, error) {
	path := filepath.Join(a.Config.DataDir, "test.credential")
	if raw, err := os.ReadFile(path); err == nil {
		decoded, err := protect(raw, true)
		if err != nil {
			return "", err
		}
		return string(decoded), nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	password := a.Config.TestPassword
	if password == "" {
		password = NewID()
	}
	if len(password) < 12 || len(password) > 256 {
		return "", errors.New("初始测试用户密码长度必须为12至256个字符")
	}
	encoded, err := protect([]byte(password), false)
	if err != nil {
		return "", err
	}
	if err = os.WriteFile(path, encoded, 0600); err != nil {
		return "", err
	}
	return password, nil
}

// InitialTestPassword is available to a local operator, never over HTTP.
func InitialTestPassword(dataDir string) (string, error) {
	raw, err := os.ReadFile(filepath.Join(dataDir, "test.credential"))
	if err != nil {
		return "", err
	}
	decoded, err := protect(raw, true)
	return string(decoded), err
}
