package app

import (
	"context"
	"database/sql"
	"errors"
	"sync"
	"time"
)

type Config struct {
	Address               string
	DataDir               string
	AdminUsername         string
	AdminPassword         string
	TestPassword          string
	QueryTimeout          time.Duration
	TaskTimeout           time.Duration
	MaxUploadBytes        int64
	MaxResultRows         int
	MaxConcurrentTasks    int
	MaxConcurrentRequests int
	ResultTTL             time.Duration
	CookieSecure          bool
}

type App struct {
	DB                  *sql.DB
	Config              Config
	EngineVersion       string
	systemPassword      string
	logPassword         string
	transferMu          sync.Mutex
	snapshotMu          sync.RWMutex
	mu                  sync.Mutex
	handles             map[string]*Database
	tableCatalogMu      sync.Mutex
	tableCatalogPending sync.Map
	folderMu            sync.Mutex
	todoMu              sync.Mutex
	authMu              sync.RWMutex
	profileLocks        [32]sync.Mutex
	grants              grantMemo
	overview            overviewCache
	systemStatements
	logWrites  auditQueue
	taskMu     sync.Mutex
	tasks      map[string]activeJob
	jobWaiters int
	taskSlots  chan struct{}
	wg         sync.WaitGroup
	ctx        context.Context
	cancel     context.CancelFunc
	closed     bool
	unlock     func()
}

type Database struct {
	DB       *sql.DB
	Mu       databaseMutex
	Path     string
	Password string

	// Guarded by Mu. These plans read the live catalog, never saved fields.
	columns, constraints *sql.Stmt
	page, total          recentSelect
}

// The single connection also protects physical snapshots and file removal.
// A waiter can be canceled and wakes directly on handoff, without polling.
type databaseMutex struct {
	once sync.Once
	held chan struct{}
}

func (m *databaseMutex) slot() chan struct{} {
	m.once.Do(func() { m.held = make(chan struct{}, 1) })
	return m.held
}

func (m *databaseMutex) Lock() { m.slot() <- struct{}{} }

func (m *databaseMutex) TryLock() bool {
	select {
	case m.slot() <- struct{}{}:
		return true
	default:
		return false
	}
}

func (m *databaseMutex) Unlock() {
	select {
	case <-m.slot():
	default:
		panic("unlock of unlocked database")
	}
}

func lockDatabase(ctx context.Context, db *Database) error {
	select {
	case db.Mu.slot() <- struct{}{}:
		if err := ctx.Err(); err != nil {
			db.Mu.Unlock()
			return err
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type User struct {
	ProtectedProfileFields []string  `json:"protectedProfileFields,omitempty"`
	ID                     string    `json:"id"`
	Username               string    `json:"username"`
	DisplayName            string    `json:"displayName"`
	Phone                  string    `json:"phone"`
	Email                  string    `json:"email"`
	Company                string    `json:"company"`
	Department             string    `json:"department"`
	Section                string    `json:"section"`
	Position               string    `json:"position"`
	Builtin                bool      `json:"builtin"`
	CreatedAt              time.Time `json:"createdAt"`
	UpdatedAt              time.Time `json:"updatedAt"`
	Permissions            []string  `json:"permissions"`
	DirectPermissions      []string  `json:"directPermissions"`
	RoleIDs                []string  `json:"roleIds"`
	MenuIDs                []string  `json:"menuIds"`
	activeRoles            []string
	Disabled               bool `json:"disabled"`
}
type APIError struct {
	Status  int
	Code    string
	Message string
}

func (e *APIError) Error() string                  { return e.Message }
func Error(status int, code, message string) error { return &APIError{status, code, message} }
func HasPermission(u *User, permission string) bool {
	if u == nil || u.Disabled {
		return false
	}
	for _, p := range u.Permissions {
		if p == "*" {
			return true
		}
		if p == permission && permissionMenuAllowed(u, permission) {
			return true
		}
	}
	return false
}

type userContextKey struct{}

func CurrentUser(ctx context.Context) *User { u, _ := ctx.Value(userContextKey{}).(*User); return u }
func WithUser(ctx context.Context, u *User) context.Context {
	return context.WithValue(ctx, userContextKey{}, u)
}
func Require(ctx context.Context, permission string) (*User, error) {
	u := CurrentUser(ctx)
	if u == nil {
		return nil, Error(401, "unauthenticated", "请先登录")
	}
	if !HasPermission(u, permission) {
		return nil, Error(403, "forbidden", "没有操作权限")
	}
	return u, nil
}
func IsAPIError(err error) bool { var e *APIError; return errors.As(err, &e) }

// DatasetDB opens only server-registered business files. Callers enforce operation capabilities.
func (a *App) DatasetDB(ctx context.Context, id string) (*Database, error) {
	return a.datasetDB(ctx, id)
}

func (a *App) Audit(ctx context.Context, userID, category, action, target, outcome string, duration time.Duration) {
	if u := CurrentUser(ctx); a.accessInsert != nil && u != nil && u.ID == userID && u.Username != "" {
		a.writeLogs(ctx, eventValues(ctx, u, category, action, target, outcome, duration), nil)
		return
	}
	logCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_, _ = a.DB.ExecContext(logCtx, `INSERT INTO rdlog.main.audit VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT username FROM users WHERE id=?),''))`, NewID(), time.Now().UTC(), userID, category, action, target, outcome, duration.Milliseconds(), RequestID(ctx), userID)
}

type querySourceKey struct{}
type queryKindKey struct{}

func QuerySource(ctx context.Context) string {
	s, _ := ctx.Value(querySourceKey{}).(string)
	if s == "" {
		return "api"
	}
	return s
}
func WithQueryKind(ctx context.Context, kind string) context.Context {
	return context.WithValue(ctx, queryKindKey{}, kind)
}
func QueryKind(ctx context.Context) string {
	k, _ := ctx.Value(queryKindKey{}).(string)
	if k == "" {
		return "structured"
	}
	return k
}
func (a *App) QueryAudit(ctx context.Context, datasetID, table, kind, sqlTemplate, outcome string, duration time.Duration) {
	u := CurrentUser(ctx)
	if u == nil {
		return
	}
	if u.Username != "" && a.queryInsert != nil {
		a.writeLogs(ctx, nil, queryValues(ctx, u, datasetID, table, kind, sqlTemplate, outcome, duration))
		return
	}
	logCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_, _ = a.DB.ExecContext(logCtx, `INSERT INTO rdlog.main.query_logs VALUES (?,?,?,?,?,?,?,?,?,?,?,COALESCE(NULLIF(?,''),(SELECT username FROM users WHERE id=?),''))`, NewID(), time.Now().UTC(), u.ID, datasetID, table, QuerySource(ctx), kind, sqlTemplate, outcome, duration.Milliseconds(), RequestID(ctx), u.Username, u.ID)
}
