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

const initialIdentityKey = "initial_identity_v1"

type initialIdentity struct {
	AdminID      string `json:"adminId"`
	TestID       string `json:"testId"`
	TestUsername string `json:"testUsername"`
}

// A receipt in the same transaction as the accounts and roles makes an
// interrupted first startup resumable.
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
		{"role:user", "普通用户", rolePolicy{Permissions: []string{"resources.read", "data.read"}, MenuIDs: []string{"page:overview", "page:screens", "page:data", "page:todos", "page:tasks", "page:knowledge", "page:feedback", "page:menu-requests", "menu:example-menu-sales-pulse", "menu:example-menu-fulfillment-board"}}},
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
