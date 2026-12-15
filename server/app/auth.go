package app

import (
	"context"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"hash/maphash"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gogf/gf/v2/frame/g"
)

const passwordIterations = 210000

func hashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key, err := pbkdf2.Key(sha256.New, password, salt, passwordIterations, 32)
	if err != nil {
		return "", err
	}
	return "pbkdf2-sha256$" + base64.StdEncoding.EncodeToString(salt) + "$" + base64.StdEncoding.EncodeToString(key), nil
}
func verifyPassword(hash, password string) bool {
	parts := strings.Split(hash, "$")
	if len(parts) != 3 || parts[0] != "pbkdf2-sha256" {
		return false
	}
	salt, e := base64.StdEncoding.DecodeString(parts[1])
	if e != nil {
		return false
	}
	want, e := base64.StdEncoding.DecodeString(parts[2])
	if e != nil {
		return false
	}
	key, e := pbkdf2.Key(sha256.New, password, salt, passwordIterations, 32)
	return e == nil && subtle.ConstantTimeCompare(want, key) == 1
}
func (a *App) UserByID(ctx context.Context, id string) (*User, error) {
	u, err := a.loadUser(ctx, id)
	if err != nil || u.Disabled {
		return nil, Error(401, "unauthenticated", "登录已失效")
	}
	if err := a.resolveUserRoles(ctx, u); err != nil {
		return nil, err
	}
	return u, nil
}

type sessionContextKey struct{}
type meContextKey struct{}

func (a *App) authenticate(ctx context.Context, token string, includeRevision bool) (context.Context, error) {
	a.authMu.RLock()
	defer a.authMu.RUnlock()
	var id, revision string
	u, err := scanUser(a.sessionUser.QueryRowContext(ctx, tokenHash(token), time.Now().UTC()), &id, &revision)
	if err != nil || u.Disabled {
		return ctx, Error(401, "unauthenticated", "登录已失效")
	}
	if err = a.resolveVersionedGrants(ctx, revision, []*User{u}, u.ID); err != nil {
		return ctx, err
	}
	if includeRevision {
		ctx = context.WithValue(ctx, meContextKey{}, &MeRes{User: u, AuthzRevision: revision})
	}
	return context.WithValue(WithUser(ctx, u), sessionContextKey{}, id), nil
}

type AuthController struct{ App *App }
type LoginReq struct {
	g.Meta   `path:"/api/v1/auth/login" method:"post" tags:"认证" summary:"登录"`
	Username string `json:"username" v:"required|length:1,100"`
	Password string `json:"password" v:"required|length:1,256"`
	Remember *bool  `json:"remember"`
}
type SessionResult struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	ExpiresIn    int    `json:"expiresIn"`
	User         *User  `json:"user"`
}

func (c *AuthController) Login(ctx context.Context, r *LoginReq) (*SessionResult, error) {
	a := c.App
	a.authMu.Lock()
	defer a.authMu.Unlock()
	var id, hash string
	identifier := strings.TrimSpace(r.Username)
	var disabled bool
	err := a.DB.QueryRowContext(ctx, "SELECT id,password_hash,disabled FROM users WHERE username=?", identifier).Scan(&id, &hash, &disabled)
	if errors.Is(err, sql.ErrNoRows) && phonePattern.MatchString(identifier) {
		err = a.DB.QueryRowContext(ctx, `SELECT id,password_hash,disabled FROM users
			WHERE phone<>'' AND translate(phone,' ()-','')=translate(?,' ()-','')
			QUALIFY count(*) OVER ()=1`, identifier).Scan(&id, &hash, &disabled)
	}
	// Hash work also runs for an unknown account, avoiding a fast username oracle.
	if err != nil {
		hash = "pbkdf2-sha256$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
	}
	valid := verifyPassword(hash, r.Password)
	if err != nil || disabled || !valid {
		a.Audit(ctx, "", "auth", "login", "", "denied", 0)
		return nil, Error(401, "invalid_credentials", "用户名或密码错误")
	}
	u, err := a.UserByID(ctx, id)
	if err != nil {
		return nil, err
	}
	result := &SessionResult{NewID(), NewID(), 900, u}
	days := 30
	if r.Remember != nil && !*r.Remember {
		days = 1
	}
	_, err = a.DB.ExecContext(ctx, "INSERT INTO sessions VALUES (?,?,?,?,?,?,false)", NewID(), id, tokenHash(result.AccessToken), tokenHash(result.RefreshToken), time.Now().UTC().Add(15*time.Minute), time.Now().UTC().Add(time.Duration(days)*24*time.Hour))
	outcome := "ok"
	if err != nil {
		outcome = "failed"
	}
	a.Audit(ctx, id, "auth", "login", id, outcome, 0)
	return result, err
}

type RefreshReq struct {
	g.Meta       `path:"/api/v1/auth/refresh" method:"post" tags:"认证" summary:"轮换会话恢复凭据"`
	RefreshToken string `json:"refreshToken" v:"required|length:1,128"`
}

func (c *AuthController) Refresh(ctx context.Context, r *RefreshReq) (*SessionResult, error) {
	a := c.App
	a.authMu.Lock()
	defer a.authMu.Unlock()
	var id, userID string
	err := a.DB.QueryRowContext(ctx, "SELECT id,user_id FROM sessions WHERE refresh_hash=? AND NOT revoked AND refresh_expires>?", tokenHash(r.RefreshToken), time.Now().UTC()).Scan(&id, &userID)
	if err != nil {
		return nil, Error(401, "unauthenticated", "会话恢复凭据已失效")
	}
	u, err := a.UserByID(ctx, userID)
	if err != nil {
		return nil, err
	}
	result := &SessionResult{NewID(), NewID(), 900, u}
	_, err = a.DB.ExecContext(ctx, "UPDATE sessions SET access_hash=?,refresh_hash=?,access_expires=? WHERE id=?", tokenHash(result.AccessToken), tokenHash(result.RefreshToken), time.Now().UTC().Add(15*time.Minute), id)
	return result, err
}

type LogoutReq struct {
	g.Meta `path:"/api/v1/auth/logout" method:"post" tags:"认证" summary:"注销当前业务会话"`
}
type Empty struct{}

func (c *AuthController) Logout(ctx context.Context, r *LogoutReq) (*Empty, error) {
	id, _ := ctx.Value(sessionContextKey{}).(string)
	_, err := c.App.DB.ExecContext(ctx, "UPDATE sessions SET revoked=true WHERE id=?", id)
	return &Empty{}, err
}

type MeReq struct {
	g.Meta       `path:"/api/v1/auth/me" method:"get" tags:"认证" summary:"当前用户"`
	IncludeMenus bool `json:"includeMenus" in:"query"`
}
type MeRes struct {
	*User
	AuthzRevision string       `json:"authzRevision"`
	Navigation    *MenuListRes `json:"navigation,omitempty"`
}

func (c *AuthController) Me(ctx context.Context, r *MeReq) (*MeRes, error) {
	current := CurrentUser(ctx)
	if current == nil {
		return nil, Error(401, "unauthenticated", "请先登录")
	}
	me, ok := ctx.Value(meContextKey{}).(*MeRes)
	if !ok || current != me.User {
		var err error
		me, err = c.App.currentIdentity(ctx, current.ID)
		if err != nil {
			return nil, err
		}
	}
	if !r.IncludeMenus {
		return me, nil
	}
	// Use exactly the menu controller's visibility and publication checks.
	// Keep the authenticated identity in context free of response-only data.
	nav, err := (&ResourceController{App: c.App}).Menus(WithUser(ctx, me.User), &MenuListReq{})
	if err != nil {
		return nil, err
	}
	return &MeRes{User: me.User, AuthzRevision: me.AuthzRevision, Navigation: nav}, nil
}

func (a *App) currentIdentity(ctx context.Context, id string) (*MeRes, error) {
	a.authMu.RLock()
	defer a.authMu.RUnlock()
	user, err := a.UserByID(ctx, id)
	if err != nil {
		return nil, err
	}
	revision, err := a.AuthorizationRevision(ctx)
	if err != nil {
		return nil, err
	}
	return &MeRes{User: user, AuthzRevision: revision}, nil
}

type ChangePasswordReq struct {
	g.Meta      `path:"/api/v1/auth/password" method:"put" tags:"认证" summary:"修改密码并撤销所有会话"`
	OldPassword string `json:"oldPassword" v:"required"`
	NewPassword string `json:"newPassword" v:"required|length:12,256"`
}

func (c *AuthController) ChangePassword(ctx context.Context, r *ChangePasswordReq) (*Empty, error) {
	a := c.App
	a.authMu.Lock()
	defer a.authMu.Unlock()
	u := CurrentUser(ctx)
	var hash string
	if err := a.DB.QueryRowContext(ctx, "SELECT password_hash FROM users WHERE id=?", u.ID).Scan(&hash); err != nil {
		return nil, err
	}
	if !verifyPassword(hash, r.OldPassword) {
		return nil, Error(403, "invalid_password", "原密码不正确")
	}
	hash, err := hashPassword(r.NewPassword)
	if err != nil {
		return nil, err
	}
	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "UPDATE users SET password_hash=? WHERE id=?", hash, u.ID); err != nil {
		return nil, err
	}
	if _, err = tx.ExecContext(ctx, "UPDATE sessions SET revoked=true WHERE user_id=?", u.ID); err != nil {
		return nil, err
	}
	return &Empty{}, tx.Commit()
}

type UsersReq struct {
	g.Meta `path:"/api/v1/users" method:"get" tags:"权限管理" summary:"用户列表"`
}
type UsersRes struct {
	Items []*User `json:"items"`
}

type GetUserReq struct {
	g.Meta `path:"/api/v1/users/{id}" method:"get" tags:"权限管理" summary:"用户详情"`
	ID     string `json:"id" in:"path" v:"required"`
}

func (c *AuthController) GetUser(ctx context.Context, r *GetUserReq) (*User, error) {
	current := CurrentUser(ctx)
	if current == nil {
		return nil, Error(401, "unauthenticated", "请先登录")
	}
	if current.ID != r.ID {
		if _, err := RequirePage(ctx, "users.manage", "users", "user-roles"); err != nil {
			return nil, err
		}
	}
	user, err := c.App.loadUser(ctx, r.ID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Error(404, "user_not_found", "用户不存在")
	}
	if err != nil {
		return nil, err
	}
	if err = c.App.resolveUserRoles(ctx, user); err != nil {
		return nil, err
	}
	if current.ID == r.ID {
		user.ProtectedProfileFields, err = c.App.protectedProfileFields(ctx)
		if err != nil {
			return nil, err
		}
	}
	return user, nil
}

func (c *AuthController) Users(ctx context.Context, r *UsersReq) (*UsersRes, error) {
	if _, err := RequirePage(ctx, "users.manage", "users", "user-roles"); err != nil {
		return nil, err
	}
	c.App.authMu.RLock()
	defer c.App.authMu.RUnlock()
	rows, err := c.App.listUsers.QueryContext(ctx)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	res := &UsersRes{Items: []*User{}}
	var revision string
	for rows.Next() {
		u, scanErr := scanUser(rows, &revision)
		if scanErr != nil {
			return nil, scanErr
		}
		res.Items = append(res.Items, u)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()
	if len(res.Items) == 0 {
		// A missing authorization version must not masquerade as an empty list.
		if _, err = c.App.AuthorizationRevision(ctx); err != nil {
			return nil, err
		}
	}
	// Usernames are unique and use binary collation. Sort the returned pointers
	// after releasing the connection instead of sorting all projected columns.
	slices.SortFunc(res.Items, func(a, b *User) int { return strings.Compare(a.Username, b.Username) })
	if err = c.App.resolveVersionedGrants(ctx, revision, res.Items, ""); err != nil {
		return nil, err
	}
	return res, nil
}

type SaveUserReq struct {
	g.Meta      `path:"/api/v1/users" method:"post" tags:"权限管理" summary:"创建用户"`
	Username    string   `json:"username" v:"required|length:1,100"`
	Password    string   `json:"password" v:"required|length:12,256"`
	Permissions []string `json:"permissions"`
	RoleIDs     []string `json:"roleIds"`
	Disabled    bool     `json:"disabled"`
	DisplayName string   `json:"displayName"`
	Phone       string   `json:"phone"`
	Email       string   `json:"email"`
	Company     string   `json:"company"`
	Department  string   `json:"department"`
	Section     string   `json:"section"`
	Position    string   `json:"position"`
}

func (c *AuthController) CreateUser(ctx context.Context, r *SaveUserReq) (*User, error) {
	if _, err := RequirePage(ctx, "users.manage", "users"); err != nil {
		return nil, err
	}
	if err := validatePermissions(r.Permissions); err != nil {
		return nil, err
	}
	profile, err := normalizedProfile(userProfileValues{
		DisplayName: r.DisplayName, Phone: r.Phone, Email: r.Email, Company: r.Company, Department: r.Department, Section: r.Section, Position: r.Position,
	})
	if err != nil {
		return nil, err
	}
	username := strings.TrimSpace(r.Username)
	if username == "" || utf8.RuneCountInString(username) > 100 {
		return nil, Error(400, "invalid_username", "用户名不能为空且长度不能超过100个字符")
	}
	u := &User{ID: NewID(), Username: username, Permissions: r.Permissions}
	hash, err := hashPassword(r.Password)
	if err != nil {
		return nil, err
	}
	p, _ := json.Marshal(r.Permissions)
	c.App.authMu.Lock()
	defer c.App.authMu.Unlock()
	var usernameCount int
	if err = c.App.DB.QueryRowContext(ctx, `SELECT count(*) FROM users WHERE username=? OR (phone<>'' AND translate(phone,' ()-','')=translate(?,' ()-',''))`, username, username).Scan(&usernameCount); err != nil {
		return nil, err
	}
	if usernameCount != 0 {
		return nil, Error(409, "username_conflict", "用户名已存在")
	}
	if err = c.App.ensureUniqueUserContact(ctx, u.ID, profile.Phone, profile.Email); err != nil {
		return nil, err
	}
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := time.Now().UTC()
	_, err = tx.ExecContext(ctx, `INSERT INTO users(
		id,username,password_hash,permissions,disabled,created_at,nickname,phone,email,company,department,section,position,updated_at
	) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		u.ID, u.Username, hash, string(p), r.Disabled, now, profile.DisplayName, profile.Phone, profile.Email, profile.Company, profile.Department, profile.Section, profile.Position, now)
	if err != nil {
		return nil, Error(409, "user_conflict", "用户已存在或内容无效")
	}
	if err = saveUserRoles(ctx, tx, u.ID, r.RoleIDs); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return c.GetUser(ctx, &GetUserReq{ID: u.ID})
}

type UpdateUserReq struct {
	g.Meta      `path:"/api/v1/users/{id}" method:"put" tags:"权限管理" summary:"更新用户授权及启用状态"`
	ID          string   `json:"id" in:"path"`
	Permissions []string `json:"permissions"`
	RoleIDs     []string `json:"roleIds"`
	Disabled    bool     `json:"disabled"`
}

func (c *AuthController) UpdateUser(ctx context.Context, r *UpdateUserReq) (*Empty, error) {
	u, err := RequirePage(ctx, "users.manage", "users")
	if err != nil {
		return nil, err
	}
	if u.ID == r.ID {
		return nil, Error(409, "self_admin_change", "不能通过此接口撤销自己的管理权限")
	}
	if err = validatePermissions(r.Permissions); err != nil {
		return nil, err
	}
	p, _ := json.Marshal(r.Permissions)
	c.App.authMu.Lock()
	defer c.App.authMu.Unlock()
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, "UPDATE users SET permissions=?,disabled=?,updated_at=? WHERE id=?", string(p), r.Disabled, time.Now().UTC(), r.ID)
	if err != nil {
		return nil, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return nil, Error(404, "user_not_found", "用户不存在")
	}
	if err = saveUserRoles(ctx, tx, r.ID, r.RoleIDs); err != nil {
		return nil, err
	}
	if r.Disabled {
		if _, err = tx.ExecContext(ctx, "UPDATE sessions SET revoked=true WHERE user_id=?", r.ID); err != nil {
			return nil, err
		}
	}
	if err = bumpAuthorization(ctx, tx); err != nil {
		return nil, err
	}
	return &Empty{}, tx.Commit()
}

type PatchUserReq struct {
	g.Meta      `path:"/api/v1/users/{id}" method:"patch" tags:"权限管理" summary:"按字段更新用户"`
	ID          string    `json:"id" in:"path" v:"required"`
	Permissions *[]string `json:"permissions"`
	RoleIDs     *[]string `json:"roleIds"`
	Disabled    *bool     `json:"disabled"`
	DisplayName *string   `json:"displayName"`
	Phone       *string   `json:"phone"`
	Email       *string   `json:"email"`
	Company     *string   `json:"company"`
	Department  *string   `json:"department"`
	Section     *string   `json:"section"`
	Position    *string   `json:"position"`
}

var profileLockSeed = maphash.MakeSeed()

func (c *AuthController) PatchUser(ctx context.Context, r *PatchUserReq) (*User, error) {
	current := CurrentUser(ctx)
	if current == nil {
		return nil, Error(401, "unauthenticated", "请先登录")
	}
	authChanged := r.Permissions != nil || r.RoleIDs != nil || r.Disabled != nil
	if current.ID == r.ID {
		if authChanged {
			return nil, Error(409, "self_admin_change", "不能通过此接口撤销自己的管理权限")
		}
	} else if _, err := RequirePage(ctx, "users.manage", "users"); err != nil {
		return nil, err
	}
	if r.Permissions != nil {
		if err := validatePermissions(*r.Permissions); err != nil {
			return nil, err
		}
	}
	patch := userProfilePatch{DisplayName: r.DisplayName, Phone: r.Phone, Email: r.Email, Company: r.Company, Department: r.Department, Section: r.Section, Position: r.Position}
	a := c.App
	// Contacts share a uniqueness constraint across all users. For ordinary
	// profile edits only competing edits of the same row need to serialize.
	if authChanged || r.Email != nil || r.Phone != nil {
		a.authMu.Lock()
		defer a.authMu.Unlock()
	} else {
		lock := &a.profileLocks[maphash.String(profileLockSeed, r.ID)%uint64(len(a.profileLocks))]
		lock.Lock()
		defer lock.Unlock()
		a.authMu.RLock()
		defer a.authMu.RUnlock()
	}
	existing, err := a.loadUser(ctx, r.ID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Error(404, "user_not_found", "用户不存在")
	}
	if err != nil {
		return nil, err
	}
	profile := applyProfilePatch(profileValuesFromUser(existing), patch)
	profile, err = normalizedProfile(profile)
	if err != nil {
		return nil, err
	}
	if current.ID == r.ID {
		locked, err := a.protectedProfileFields(ctx)
		if err != nil {
			return nil, err
		}
		before, after := reportProfile(existing.Username, profileValuesFromUser(existing)), reportProfile(existing.Username, profile)
		for _, key := range locked {
			if before[key] != after[key] {
				return nil, Error(403, "protected_profile_field", "该字段用于报表数据权限，请联系用户管理员修改")
			}
		}
	}
	if err = a.ensureUniqueUserContact(ctx, r.ID, profile.Phone, profile.Email); err != nil {
		return nil, err
	}
	// A profile-only edit is a single atomic update. Don't rewrite permissions
	// or read the same row again after committing.
	if !authChanged {
		revision, err := a.AuthorizationRevision(ctx)
		if err != nil {
			return nil, err
		}
		updated, err := scanUser(a.updateProfile.QueryRowContext(ctx, profile.DisplayName, profile.Phone, profile.Email,
			profile.Company, profile.Department, profile.Section, profile.Position, time.Now().UTC(), r.ID))
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Error(404, "user_not_found", "用户不存在")
		}
		if err != nil {
			return nil, err
		}
		if err = a.resolveVersionedGrants(ctx, revision, []*User{updated}, updated.ID); err != nil {
			return nil, err
		}
		return updated, nil
	}
	permissions := existing.Permissions
	if r.Permissions != nil {
		permissions = *r.Permissions
	}
	disabled := existing.Disabled
	if r.Disabled != nil {
		disabled = *r.Disabled
	}
	permissionsJSON, _ := json.Marshal(permissions)
	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx, `UPDATE users SET nickname=?,phone=?,email=?,company=?,department=?,section=?,position=?,updated_at=?,permissions=?,disabled=? WHERE id=?`, profile.DisplayName, profile.Phone, profile.Email, profile.Company, profile.Department, profile.Section, profile.Position, time.Now().UTC(), string(permissionsJSON), disabled, r.ID)
	if err != nil {
		return nil, err
	}
	if count, _ := result.RowsAffected(); count == 0 {
		return nil, Error(404, "user_not_found", "用户不存在")
	}
	if r.RoleIDs != nil {
		if err = saveUserRoles(ctx, tx, r.ID, *r.RoleIDs); err != nil {
			return nil, err
		}
	}
	if r.Disabled != nil && *r.Disabled {
		if _, err = tx.ExecContext(ctx, "UPDATE sessions SET revoked=true WHERE user_id=?", r.ID); err != nil {
			return nil, err
		}
	}
	if err = bumpAuthorization(ctx, tx); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	updated, err := a.loadUser(ctx, r.ID)
	if err != nil {
		return nil, err
	}
	if err = a.resolveUserRoles(ctx, updated); err != nil {
		return nil, err
	}
	return updated, nil
}

type DocTicketReq struct {
	g.Meta `path:"/api/v1/auth/document-ticket" method:"post" tags:"认证" summary:"申请一次性文档访问票据"`
}
type DocTicketRes struct {
	Ticket    string `json:"ticket"`
	ExpiresIn int    `json:"expiresIn"`
}

func (c *AuthController) DocumentTicket(ctx context.Context, r *DocTicketReq) (*DocTicketRes, error) {
	if _, err := Require(ctx, "docs.read"); err != nil {
		return nil, err
	}
	ticket := NewID()
	id, _ := ctx.Value(sessionContextKey{}).(string)
	_, err := c.App.DB.ExecContext(ctx, "INSERT INTO doc_tickets VALUES (?,?,?,false)", tokenHash(ticket), id, time.Now().UTC().Add(time.Minute))
	return &DocTicketRes{ticket, 60}, err
}

func (a *App) documentUser(ctx context.Context, docToken string) (context.Context, error) {
	var userID, sessionID string
	err := a.DB.QueryRowContext(ctx, `SELECT s.user_id,s.id FROM doc_sessions d JOIN sessions s ON d.session_id=s.id WHERE d.hash=? AND d.expires_at>? AND s.refresh_expires>? AND NOT s.revoked`, tokenHash(docToken), time.Now().UTC(), time.Now().UTC()).Scan(&userID, &sessionID)
	if err != nil {
		return ctx, Error(401, "unauthenticated", "文档会话已失效")
	}
	u, err := a.UserByID(ctx, userID)
	if err != nil {
		return ctx, err
	}
	if !HasPermission(u, "docs.read") {
		return ctx, Error(403, "forbidden", "没有接口文档查看权限")
	}
	return context.WithValue(WithUser(ctx, u), sessionContextKey{}, sessionID), nil
}
