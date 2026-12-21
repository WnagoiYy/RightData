package app

import (
	"context"
	"database/sql"
	"errors"
	"sync"
	"time"

	"golang.org/x/sync/semaphore"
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
	business            *businessEngine
	analytics           databaseMutex
	tableCatalogMu      sync.Mutex
	tableCatalogPending sync.Map
	folderMu            sync.Mutex
	linkKeys            map[string]struct{} // hashed duplicate candidates, guarded by folderMu
	todoMu              sync.Mutex
	authMu              sync.RWMutex
	profileLocks        [32]sync.Mutex
	grants              grantMemo
	overview            overviewCache
	systemStatements
	logWrites         auditQueue
	pendingJobResults sync.Map // job ID -> *jobCompletion after a transient system store failure
	taskMu            sync.Mutex
	tasks             map[string]activeJob
	jobWaiters        int
	taskSlots         chan struct{}
	wg                sync.WaitGroup
	ctx               context.Context
	cancel            context.CancelFunc
	closed            bool
	unlock            func()
}

type Database struct {
	Catalog  string
	DB       *sql.DB
	Mu       databaseMutex
	Path     string
	Password string

	writer           databaseMutex
	readers, reports chan *Database
	reportDB         *sql.DB
	viewMu           sync.Mutex
	catalogMu        sync.Mutex
	// Each reader leases its own plans. The primary plans belong to the writer.
	views                map[string]bool
	columns, constraints *sql.Stmt
	page, total          recentSelect
}

// Readers and one writer share the catalog. DDL, backups and detach take
// all permits. Weighted acquisition queues waiting DDL without polling.
const catalogPermits = 1 << 30

type databaseMutex struct {
	once sync.Once
	gate *semaphore.Weighted
}

func (m *databaseMutex) slots() *semaphore.Weighted {
	m.once.Do(func() { m.gate = semaphore.NewWeighted(catalogPermits) })
	return m.gate
}
func (m *databaseMutex) acquire(ctx context.Context) error {
	return m.slots().Acquire(ctx, catalogPermits)
}
func (m *databaseMutex) Lock()         { _ = m.acquire(context.Background()) }
func (m *databaseMutex) TryLock() bool { return m.slots().TryAcquire(catalogPermits) }
func (m *databaseMutex) Unlock()       { m.slots().Release(catalogPermits) }
func lockDatabase(ctx context.Context, db *Database) error {
	return db.Mu.acquire(ctx)
}
func (db *Database) share(ctx context.Context) error { return db.Mu.slots().Acquire(ctx, 1) }
func (db *Database) unshare()                        { db.Mu.slots().Release(1) }
func (db *Database) lockWrite(ctx context.Context) error {
	if err := db.writer.acquire(ctx); err != nil {
		return err
	}
	if err := db.share(ctx); err != nil {
		db.writer.Unlock()
		return err
	}
	return nil
}
func (db *Database) unlockWrite() { db.unshare(); db.writer.Unlock() }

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
	RoleIDs                []string  `json:"roleIds"`
	MenuIDs                []string  `json:"menuIds"`
	Disabled               bool      `json:"disabled"`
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
		if p == "*" || p == permission {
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
