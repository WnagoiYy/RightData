package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/mail"
	"regexp"
	"strings"
	"unicode/utf8"
)

const userSelectColumns = `id,username,nickname,phone,email,company,department,section,position,builtin,created_at,updated_at,permissions,disabled`

const usersDefinition = `(id VARCHAR PRIMARY KEY, username VARCHAR UNIQUE NOT NULL, password_hash VARCHAR NOT NULL,
 permissions VARCHAR NOT NULL, disabled BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMP NOT NULL,
 nickname VARCHAR NOT NULL DEFAULT '', phone VARCHAR NOT NULL DEFAULT '', email VARCHAR NOT NULL DEFAULT '',
 company VARCHAR NOT NULL DEFAULT '', department VARCHAR NOT NULL DEFAULT '', section VARCHAR NOT NULL DEFAULT '',
 position VARCHAR NOT NULL DEFAULT '员工', builtin BOOLEAN NOT NULL DEFAULT false, updated_at TIMESTAMP)`

var phonePattern = regexp.MustCompile(`^\+?[0-9][0-9 ()-]{4,30}[0-9]$`)

type userScanner interface {
	Scan(dest ...any) error
}

type userProfileValues struct {
	DisplayName string
	Phone       string
	Email       string
	Company     string
	Department  string
	Position    string
	Section     string
}

type userProfilePatch struct {
	DisplayName *string
	Phone       *string
	Email       *string
	Company     *string
	Department  *string
	Position    *string
	Section     *string
}

// Rebuild the legacy table inside the caller's migration transaction.
func migrateUserProfiles(ctx context.Context, tx *sql.Tx) error {
	rows, err := tx.QueryContext(ctx, `SELECT column_name FROM information_schema.columns WHERE table_schema='main' AND table_name='users'`)
	if err != nil {
		return err
	}
	existing := map[string]bool{}
	for rows.Next() {
		var name string
		if err = rows.Scan(&name); err != nil {
			_ = rows.Close()
			return err
		}
		existing[strings.ToLower(name)] = true
	}
	if err = rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	if err = rows.Close(); err != nil {
		return err
	}
	if existing["position"] && !existing["work_group"] && !existing["avatar"] {
		return nil
	}
	// Older installations may contain only the original six account columns.
	optional := func(name, fallback string) string {
		if existing[name] {
			return name
		}
		return fallback
	}
	section := optional("section", "''")
	if existing["work_group"] {
		section = "concat_ws(' / ', nullif(" + section + ",''), nullif(nullif(work_group," + section + "),''))"
	}
	columns := []string{"id", "username", "password_hash", "permissions", "disabled", "created_at",
		optional("nickname", "''"), optional("phone", "''"), optional("email", "''"), optional("company", "''"),
		optional("department", "''"), section, optional("position", "'员工'"), optional("builtin", "false"),
		"coalesce(" + optional("updated_at", "created_at") + ",created_at)"}
	for _, query := range []string{
		"CREATE TABLE users_profile_migration " + usersDefinition,
		"INSERT INTO users_profile_migration SELECT " + strings.Join(columns, ",") + " FROM users",
		"DROP TABLE users",
		"ALTER TABLE users_profile_migration RENAME TO users",
	} {
		if _, err = tx.ExecContext(ctx, query); err != nil {
			return err
		}
	}
	return nil
}

func scanUser(scanner userScanner, extra ...any) (*User, error) {
	var (
		u           User
		permissions string
		updatedAt   sql.NullTime
	)
	// Reserve the trailing revision and session columns in the same scan slice.
	dest := make([]any, 0, 14+len(extra))
	dest = append(dest,
		&u.ID, &u.Username, &u.DisplayName, &u.Phone, &u.Email, &u.Company, &u.Department, &u.Section, &u.Position, &u.Builtin, &u.CreatedAt, &updatedAt, &permissions, &u.Disabled,
	)
	if err := scanner.Scan(append(dest, extra...)...); err != nil {
		return nil, err
	}
	if json.Unmarshal([]byte(permissions), &u.Permissions) != nil {
		return nil, errors.New("用户权限配置无效")
	}
	if updatedAt.Valid {
		u.UpdatedAt = updatedAt.Time
	} else {
		u.UpdatedAt = u.CreatedAt
	}
	return &u, nil
}

func (a *App) loadUser(ctx context.Context, id string) (*User, error) {
	return scanUser(a.userByID.QueryRowContext(ctx, id))
}

const updateUserProfile = `UPDATE users SET nickname=?,phone=?,email=?,company=?,department=?,section=?,position=?,updated_at=?
	WHERE id=? RETURNING ` + userSelectColumns

func normalizedProfile(values userProfileValues) (userProfileValues, error) {
	fields := []struct {
		label  string
		value  *string
		length int
	}{
		{"手机号", &values.Phone, 32},
		{"邮箱", &values.Email, 254},
		{"公司", &values.Company, 128},
		{"部门", &values.Department, 128},
		{"科室/组", &values.Section, 260},
		{"姓名", &values.DisplayName, 100},
		{"岗位", &values.Position, 128},
	}
	for _, field := range fields {
		*field.value = strings.TrimSpace(*field.value)
		if utf8.RuneCountInString(*field.value) > field.length {
			return values, Error(400, "invalid_user_profile", field.label+"长度超限")
		}
	}
	if values.Position == "" {
		values.Position = "员工"
	}
	if values.Phone != "" && !phonePattern.MatchString(values.Phone) {
		return values, Error(400, "invalid_phone", "手机号格式不正确")
	}
	if values.Email != "" {
		parsed, parseErr := mail.ParseAddress(values.Email)
		if parseErr != nil || !strings.EqualFold(parsed.Address, values.Email) {
			return values, Error(400, "invalid_email", "邮箱格式不正确")
		}
		values.Email = strings.ToLower(values.Email)
	}
	return values, nil
}

func (a *App) ensureUniqueUserContact(ctx context.Context, id, phone, email string) error {
	checks := []struct {
		query   string
		args    []any
		value   string
		code    string
		message string
	}{
		{`SELECT count(*) FROM users WHERE (translate(phone,' ()-','')=translate(?,' ()-','') OR translate(username,' ()-','')=translate(?,' ()-','')) AND id<>?`, []any{phone, phone, id}, phone, "phone_conflict", "手机号已存在"},
		{`SELECT count(*) FROM users WHERE lower(email)=lower(?) AND id<>?`, []any{email, id}, email, "email_conflict", "邮箱已存在"},
	}
	for _, check := range checks {
		if check.value == "" {
			continue
		}
		var count int
		if err := a.DB.QueryRowContext(ctx, check.query, check.args...).Scan(&count); err != nil {
			return err
		}
		if count != 0 {
			return Error(409, check.code, check.message)
		}
	}
	return nil
}

func profileValuesFromUser(user *User) userProfileValues {
	return userProfileValues{
		DisplayName: user.DisplayName,
		Phone:       user.Phone,
		Email:       user.Email,
		Company:     user.Company,
		Department:  user.Department,
		Section:     user.Section,
		Position:    user.Position,
	}
}

func applyProfilePatch(values userProfileValues, patch userProfilePatch) userProfileValues {
	if patch.DisplayName != nil {
		values.DisplayName = *patch.DisplayName
	}
	if patch.Phone != nil {
		values.Phone = *patch.Phone
	}
	if patch.Email != nil {
		values.Email = *patch.Email
	}
	if patch.Company != nil {
		values.Company = *patch.Company
	}
	if patch.Department != nil {
		values.Department = *patch.Department
	}
	if patch.Section != nil {
		values.Section = *patch.Section
	}
	if patch.Position != nil {
		values.Position = *patch.Position
	}
	return values
}
