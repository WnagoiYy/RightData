package app

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"database/sql/driver"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/duckdb/duckdb-go/v2"
)

const systemStoreConnections = 4

func NewID() string {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}
func tokenHash(s string) string  { h := sha256.Sum256([]byte(s)); return hex.EncodeToString(h[:]) }
func sqlLiteral(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }

// OpenEncrypted is for trusted storage operations only. No user SQL is executed here.
func OpenEncrypted(ctx context.Context, path, password string) (*sql.DB, error) {
	return openVault(ctx, path, password, "", "")
}

func openVault(ctx context.Context, path, password, backupDirectory, logPassword string) (*sql.DB, error) {
	if len(password) < 12 {
		return nil, Error(400, "invalid_password", "数据库密码至少需要12个字符")
	}
	var initialized atomic.Bool
	connector, err := duckdb.NewConnector(":memory:?threads=2&memory_limit=512MB&autoinstall_known_extensions=false&autoload_known_extensions=false", func(conn driver.ExecerContext) error {
		if !initialized.Load() {
			return nil
		}
		// Attachments are shared by the engine, while USE applies to each connection.
		_, err := conn.ExecContext(context.Background(), "USE vault", nil)
		return err
	})
	if err != nil {
		return nil, errors.New("数据库引擎初始化失败")
	}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	defer func() {
		if !initialized.Load() {
			db.Close()
		}
	}()
	openError := errors.New("加密数据库打开失败，请核对数据库文件、启动凭据与运行权限")
	setup, err := db.Conn(ctx)
	if err != nil {
		return nil, openError
	}
	defer setup.Close()
	if err := loadEncryption(ctx, setup); err != nil {
		return nil, err
	}
	temp := filepath.Join(filepath.Dir(path), "tmp")
	if err = os.MkdirAll(temp, 0700); err != nil {
		return nil, openError
	}
	settings := []string{"SET temp_directory = " + sqlLiteral(filepath.ToSlash(temp)), "SET max_temp_directory_size = '1GB'", "ATTACH " + sqlLiteral(filepath.ToSlash(path)) + " AS vault (TYPE DUCKDB, ENCRYPTION_KEY " + sqlLiteral(password) + ", STORAGE_VERSION 'latest')", "USE vault"}
	if logPassword != "" {
		imagePath := filepath.ToSlash(filepath.Join(filepath.Dir(path), "attachments.duckdb"))
		settings = append(settings, "ATTACH "+sqlLiteral(imagePath)+" AS rdattachments (TYPE DUCKDB, ENCRYPTION_KEY "+sqlLiteral(attachmentPassword(password))+", STORAGE_VERSION 'latest')")
		logPath := filepath.ToSlash(filepath.Join(filepath.Dir(path), "log.duckdb"))
		settings = append(settings, "ATTACH "+sqlLiteral(logPath)+" AS rdlog (TYPE DUCKDB, ENCRYPTION_KEY "+sqlLiteral(logPassword)+", STORAGE_VERSION 'latest')")
	}
	if backupDirectory != "" {
		backupAbs, e := filepath.Abs(backupDirectory)
		if e != nil {
			return nil, openError
		}
		settings = append(settings, "SET allowed_directories=["+sqlLiteral(filepath.ToSlash(backupAbs))+"]")
	}
	settings = append(settings, "SET enable_external_access=false")
	for _, q := range settings {
		if _, err = setup.ExecContext(ctx, q); err != nil {
			return nil, openError
		}
	}
	initialized.Store(true)
	return db, nil
}

func defaults(c Config) Config {
	if c.Address == "" {
		c.Address = "127.0.0.1:8003"
	}
	if c.DataDir == "" {
		c.DataDir = "data"
	}
	if c.AdminUsername == "" {
		c.AdminUsername = "admin"
	}
	if c.QueryTimeout <= 0 {
		c.QueryTimeout = 30 * time.Second
	}
	if c.TaskTimeout <= 0 {
		c.TaskTimeout = 15 * time.Minute
	}
	if c.MaxUploadBytes <= 0 {
		c.MaxUploadBytes = 50 << 20
	}
	if c.MaxResultRows <= 0 {
		c.MaxResultRows = 10000
	}
	if c.MaxConcurrentTasks <= 0 {
		c.MaxConcurrentTasks = 2
	}
	if c.MaxConcurrentRequests <= 0 {
		c.MaxConcurrentRequests = 32
	}
	if c.ResultTTL <= 0 {
		c.ResultTTL = 24 * time.Hour
	}
	return c
}

type bootRecord struct {
	AttachmentsInitialized bool   `json:"attachmentsInitialized,omitempty"`
	LogPassword            string `json:"logPassword,omitempty"`
	LogInitialized         bool   `json:"logInitialized,omitempty"`
	Password               string `json:"password"`
	Initialized            bool   `json:"initialized"`
}

func protect(data []byte, decrypt bool) ([]byte, error) {
	keyText := os.Getenv("RIGHTDATA_MASTER_KEY")
	if keyText == "" {
		return platformProtect(data, decrypt)
	}
	key, err := base64.StdEncoding.DecodeString(keyText)
	if err != nil || len(key) != 32 {
		return nil, errors.New("RIGHTDATA_MASTER_KEY 必须为32字节密钥的Base64编码")
	}
	block, _ := aes.NewCipher(key)
	gcm, _ := cipher.NewGCM(block)
	if decrypt {
		if len(data) < gcm.NonceSize() {
			return nil, errors.New("启动凭据损坏")
		}
		return gcm.Open(nil, data[:gcm.NonceSize()], data[gcm.NonceSize():], []byte("RightData boot v1"))
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err = rand.Read(nonce); err != nil {
		return nil, err
	}
	return gcm.Seal(nonce, nonce, data, []byte("RightData boot v1")), nil
}
func saveBoot(path string, b bootRecord) error {
	raw, _ := json.Marshal(b)
	enc, err := protect(raw, false)
	if err != nil {
		return err
	}
	tmp := path + ".pending"
	if err = os.WriteFile(tmp, enc, 0600); err != nil {
		return err
	}
	f, err := os.OpenFile(tmp, os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	err = f.Sync()
	f.Close()
	if err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func Open(ctx context.Context, c Config) (*App, error) {
	c = defaults(c)
	abs, err := filepath.Abs(c.DataDir)
	if err != nil {
		return nil, err
	}
	c.DataDir = abs
	if err = os.MkdirAll(abs, 0700); err != nil {
		return nil, err
	}
	unlock, err := lockInstance(filepath.Join(abs, "instance.lock"))
	if err != nil {
		return nil, errors.New("实例已运行或无法锁定数据目录")
	}
	ok := false
	defer func() {
		if !ok {
			unlock()
		}
	}()
	if err = activatePackage(ctx, abs); err != nil {
		return nil, fmt.Errorf("恢复数据库失败: %w", err)
	}
	bootPath := filepath.Join(abs, "startup.credential")
	dbPath := filepath.Join(abs, "system.duckdb")
	var boot bootRecord
	raw, readErr := os.ReadFile(bootPath)
	if errors.Is(readErr, os.ErrNotExist) {
		if _, e := os.Stat(dbPath); !errors.Is(e, os.ErrNotExist) {
			return nil, errors.New("系统库已存在但启动凭据缺失，停止初始化")
		}
		boot = bootRecord{Password: NewID()}
		if err = saveBoot(bootPath, boot); err != nil {
			return nil, err
		}
	} else if readErr != nil {
		return nil, readErr
	} else {
		dec, e := protect(raw, true)
		if e != nil || json.Unmarshal(dec, &boot) != nil || boot.Password == "" {
			return nil, errors.New("启动凭据解密失败")
		}
	}
	if boot.Initialized {
		if _, err = os.Stat(dbPath); err != nil {
			return nil, errors.New("已初始化实例的系统库缺失，停止启动")
		}
	}
	if boot.AttachmentsInitialized {
		if err = requireRegularFile(filepath.Join(abs, "attachments.duckdb")); err != nil {
			return nil, errors.New("已初始化实例的附件库缺失，停止启动")
		}
	}
	logPath := filepath.Join(abs, "log.duckdb")
	if boot.LogInitialized {
		if _, err = os.Stat(logPath); err != nil || boot.LogPassword == "" {
			return nil, errors.New("已初始化实例的日志库或日志库凭据缺失")
		}
	}
	if boot.LogPassword == "" {
		if _, e := os.Stat(logPath); !errors.Is(e, os.ErrNotExist) {
			return nil, errors.New("日志库已存在但日志凭据缺失")
		}
		boot.LogPassword = NewID()
		if err = saveBoot(bootPath, boot); err != nil {
			return nil, err
		}
	}
	db, err := openVault(ctx, dbPath, boot.Password, filepath.Join(c.DataDir, "databases", "snapshots"), boot.LogPassword)
	if err != nil {
		return nil, err
	}
	appCtx, cancel := context.WithCancel(context.Background())
	a := &App{DB: db, Config: c, systemPassword: boot.Password, logPassword: boot.LogPassword, handles: map[string]*Database{}, taskSlots: make(chan struct{}, c.MaxConcurrentTasks), ctx: appCtx, cancel: cancel, unlock: unlock}
	if err = a.initializeSchema(ctx, !boot.Initialized); err != nil {
		db.Close()
		cancel()
		return nil, fmt.Errorf("系统库初始化失败: %w", err)
	}
	if err = a.initializeLogStore(ctx); err != nil {
		db.Close()
		cancel()
		return nil, fmt.Errorf("日志库初始化失败: %w", err)
	}
	if err = db.QueryRowContext(ctx, "SELECT version()").Scan(&a.EngineVersion); err != nil {
		db.Close()
		cancel()
		return nil, err
	}
	if !boot.Initialized {
		if err = a.initializeExample(ctx); err != nil {
			db.Close()
			cancel()
			return nil, fmt.Errorf("示例数据库初始化失败: %w", err)
		}
		if err = a.initializeIdentity(ctx); err != nil {
			db.Close()
			cancel()
			return nil, fmt.Errorf("初始角色和用户创建失败: %w", err)
		}
		if err = a.initializeExampleScreens(ctx); err != nil {
			db.Close()
			cancel()
			return nil, fmt.Errorf("示例大屏初始化失败: %w", err)
		}
	}
	if err = prepareAttachments(ctx, db, boot.AttachmentsInitialized); err != nil {
		db.Close()
		cancel()
		return nil, fmt.Errorf("附件库初始化失败: %w", err)
	}
	boot.AttachmentsInitialized = true
	boot.Initialized = true
	boot.LogInitialized = true
	if err = saveBoot(bootPath, boot); err != nil {
		db.Close()
		cancel()
		return nil, err
	}
	if err = a.recoverDeletions(ctx); err != nil {
		db.Close()
		cancel()
		return nil, fmt.Errorf("恢复数据库删除失败: %w", err)
	}
	if err = a.RecoverJobs(ctx); err != nil {
		db.Close()
		cancel()
		return nil, err
	}
	db.SetMaxOpenConns(systemStoreConnections)
	db.SetMaxIdleConns(systemStoreConnections)
	if err = a.systemStatements.prepare(ctx, db); err != nil {
		a.Close()
		ok = true
		return nil, err
	}
	if err = a.indexTableCatalog(ctx); err != nil {
		a.Close()
		ok = true
		return nil, fmt.Errorf("数据表目录初始化失败: %w", err)
	}
	a.StartCleanup()
	a.startOverviewRefresh()
	ok = true
	return a, nil
}

const collectionUploadColumns = `(id VARCHAR PRIMARY KEY,actor_id VARCHAR NOT NULL,dataset_id VARCHAR NOT NULL,table_name VARCHAR NOT NULL,mode VARCHAR NOT NULL,state VARCHAR NOT NULL,schema_json VARCHAR NOT NULL,rows_json VARCHAR NOT NULL,row_count BIGINT NOT NULL,bytes BIGINT NOT NULL,idempotency_key VARCHAR NOT NULL,created_at TIMESTAMP NOT NULL,updated_at TIMESTAMP NOT NULL,UNIQUE(actor_id,idempotency_key))`

const schemaVersion = "2"

func checkSchema(ctx context.Context, db *sql.DB) error {
	var v string
	if err := db.QueryRowContext(ctx, "SELECT value FROM metadata WHERE key='schema_version'").Scan(&v); err != nil || v != schemaVersion {
		return errors.New("系统库版本不匹配，请使用新数据目录或同版本恢复包")
	}
	return nil
}

func (a *App) initializeSchema(ctx context.Context, firstStartup bool) error {
	if !firstStartup {
		if err := checkSchema(ctx, a.DB); err != nil {
			return err
		}
		return a.syncBuiltinMenus(ctx)
	}
	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	statements := []string{
		"CREATE TABLE IF NOT EXISTS resource_folders(id VARCHAR PRIMARY KEY,kind VARCHAR NOT NULL,parent_id VARCHAR NOT NULL,name VARCHAR NOT NULL,owner_id VARCHAR NOT NULL,created_at TIMESTAMP DEFAULT now(),updated_at TIMESTAMP DEFAULT now(),UNIQUE(kind,parent_id,name))",
		"CREATE TABLE IF NOT EXISTS resource_recent(user_id VARCHAR,kind VARCHAR,item_id VARCHAR,opened_at TIMESTAMP,PRIMARY KEY(user_id,kind,item_id))",
		todoSchema, todoFileSchema, collaborationSchema, collaborationAttachments, collaborationSettingsSchema,
		"CREATE TABLE IF NOT EXISTS development_jobs(owner_id VARCHAR,id VARCHAR,definition VARCHAR NOT NULL,updated_at TIMESTAMP NOT NULL,PRIMARY KEY(owner_id,id))",
		"CREATE TABLE IF NOT EXISTS _rd_pending_audit " + auditColumns,
		`CREATE TABLE IF NOT EXISTS metadata (key VARCHAR PRIMARY KEY,value VARCHAR NOT NULL)`,
		"CREATE TABLE IF NOT EXISTS users " + usersDefinition,
		`CREATE TABLE IF NOT EXISTS user_roles (user_id VARCHAR NOT NULL,role_id VARCHAR NOT NULL,PRIMARY KEY(user_id,role_id))`,
		`CREATE TABLE IF NOT EXISTS sessions (id VARCHAR PRIMARY KEY,user_id VARCHAR NOT NULL,access_hash VARCHAR UNIQUE NOT NULL,refresh_hash VARCHAR UNIQUE NOT NULL,access_expires TIMESTAMP NOT NULL,refresh_expires TIMESTAMP NOT NULL,revoked BOOLEAN NOT NULL DEFAULT false)`,
		`CREATE TABLE IF NOT EXISTS doc_tickets (hash VARCHAR PRIMARY KEY,session_id VARCHAR NOT NULL,expires_at TIMESTAMP NOT NULL,used BOOLEAN NOT NULL DEFAULT false)`,
		`CREATE TABLE IF NOT EXISTS doc_sessions (hash VARCHAR PRIMARY KEY,session_id VARCHAR NOT NULL,expires_at TIMESTAMP NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS data_files (id VARCHAR PRIMARY KEY,name VARCHAR NOT NULL,kind VARCHAR NOT NULL,source_id VARCHAR NOT NULL,path VARCHAR NOT NULL,password VARCHAR NOT NULL,owner_id VARCHAR NOT NULL,created_at TIMESTAMP NOT NULL,database_name VARCHAR DEFAULT '',remark VARCHAR DEFAULT '')`,
		tableCatalogDefinition,
		`CREATE TABLE IF NOT EXISTS connections (id VARCHAR PRIMARY KEY,name VARCHAR NOT NULL,file_id VARCHAR NOT NULL,owner_id VARCHAR NOT NULL,created_at TIMESTAMP NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS grants (user_id VARCHAR NOT NULL,dataset_id VARCHAR NOT NULL,table_name VARCHAR NOT NULL,operations VARCHAR NOT NULL,columns_json VARCHAR NOT NULL,row_filter VARCHAR NOT NULL,PRIMARY KEY(user_id,dataset_id,table_name))`,
		`CREATE TABLE IF NOT EXISTS resource_series (prefix VARCHAR PRIMARY KEY,name VARCHAR NOT NULL,kind VARCHAR NOT NULL,assigned BIGINT NOT NULL)`,
		`INSERT INTO resource_series VALUES ('R','通用报表','report',0),('K','看板','dashboard',0),('T','通报','h5',0),('D','大屏','screen',0) ON CONFLICT DO NOTHING`,
		`INSERT INTO resource_series SELECT chr(i::INTEGER),'','report',0 FROM range(65,91) AS letters(i) WHERE i NOT IN (68,75,82,84) ON CONFLICT DO NOTHING`,
		`CREATE TABLE IF NOT EXISTS resource_numbers (resource_id VARCHAR PRIMARY KEY,code VARCHAR UNIQUE NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS configs (id VARCHAR PRIMARY KEY,kind VARCHAR NOT NULL,name VARCHAR NOT NULL,body VARCHAR NOT NULL,owner_id VARCHAR NOT NULL,version BIGINT NOT NULL,updated_at TIMESTAMP NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS online_links (id VARCHAR PRIMARY KEY,name VARCHAR NOT NULL,url VARCHAR NOT NULL,password VARCHAR NOT NULL,tags_json VARCHAR NOT NULL,rating INTEGER NOT NULL,owner_id VARCHAR NOT NULL,created_at TIMESTAMP NOT NULL,updated_at TIMESTAMP NOT NULL,version BIGINT NOT NULL,folder_id VARCHAR DEFAULT '')`,
		`CREATE TABLE IF NOT EXISTS screen_versions (screen_id VARCHAR NOT NULL,version VARCHAR NOT NULL,manifest VARCHAR NOT NULL,path VARCHAR NOT NULL,size BIGINT NOT NULL,sha256 VARCHAR NOT NULL,created_by VARCHAR NOT NULL,created_at TIMESTAMP NOT NULL,PRIMARY KEY(screen_id,version))`,
		`CREATE TABLE IF NOT EXISTS screen_publications (screen_id VARCHAR PRIMARY KEY,version VARCHAR NOT NULL,revision BIGINT NOT NULL,published_by VARCHAR NOT NULL,published_at TIMESTAMP NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS files (id VARCHAR PRIMARY KEY,name VARCHAR NOT NULL,path VARCHAR NOT NULL,owner_id VARCHAR NOT NULL,size BIGINT NOT NULL,sha256 VARCHAR NOT NULL,media_type VARCHAR NOT NULL,created_at TIMESTAMP NOT NULL,updated_at TIMESTAMP NOT NULL,folder_id VARCHAR DEFAULT '')`,
		`CREATE TABLE IF NOT EXISTS client_updates (id VARCHAR PRIMARY KEY,version VARCHAR NOT NULL,platform VARCHAR NOT NULL,arch VARCHAR NOT NULL,signature VARCHAR NOT NULL,path VARCHAR NOT NULL,size BIGINT NOT NULL,sha256 VARCHAR NOT NULL,file_name VARCHAR NOT NULL,publisher_id VARCHAR NOT NULL,active BOOLEAN NOT NULL DEFAULT true,created_at TIMESTAMP NOT NULL,disabled_at TIMESTAMP,UNIQUE(platform,arch,version))`,
		`CREATE TABLE IF NOT EXISTS jobs (id VARCHAR PRIMARY KEY,actor_id VARCHAR NOT NULL,kind VARCHAR NOT NULL,dataset_id VARCHAR NOT NULL,state VARCHAR NOT NULL,progress VARCHAR NOT NULL,fingerprint VARCHAR NOT NULL,idempotency_key VARCHAR NOT NULL,payload VARCHAR NOT NULL,result VARCHAR,error VARCHAR,created_at TIMESTAMP NOT NULL,updated_at TIMESTAMP NOT NULL,expires_at TIMESTAMP NOT NULL,UNIQUE(actor_id,dataset_id,idempotency_key))`,
		`CREATE TABLE IF NOT EXISTS _rd_operations (key VARCHAR PRIMARY KEY,actor VARCHAR NOT NULL,fingerprint VARCHAR NOT NULL,result VARCHAR NOT NULL,created_at TIMESTAMP NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS collection_uploads ` + collectionUploadColumns,
		`CREATE TABLE IF NOT EXISTS collector_jobs (id VARCHAR PRIMARY KEY,actor_id VARCHAR NOT NULL,name VARCHAR NOT NULL,source VARCHAR NOT NULL,table_name VARCHAR NOT NULL,enabled BOOLEAN NOT NULL DEFAULT true,status VARCHAR NOT NULL,flow_json VARCHAR NOT NULL,created_at TIMESTAMP NOT NULL,updated_at TIMESTAMP NOT NULL)`,
	}
	for _, q := range statements {
		if _, err = tx.ExecContext(ctx, q); err != nil {
			return errors.New("系统表结构不兼容")
		}
	}
	var n int
	if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM users").Scan(&n); err != nil {
		return err
	}
	if n == 0 {
		password := a.Config.AdminPassword
		if password == "" {
			password = NewID()
			enc, e := protect([]byte(password), false)
			if e != nil {
				return e
			}
			if e = os.WriteFile(filepath.Join(a.Config.DataDir, "admin.credential"), enc, 0600); e != nil {
				return e
			}
		}
		if len(password) < 12 {
			return errors.New("初始管理员密码至少12个字符")
		}
		hash, e := hashPassword(password)
		if e != nil {
			return e
		}
		if _, err = tx.ExecContext(ctx, "INSERT INTO users(id,username,password_hash,permissions,disabled,created_at) VALUES (?, ?, ?, ?, false, ?)", NewID(), a.Config.AdminUsername, hash, `[]`, time.Now().UTC()); err != nil {
			return err
		}
	}
	var menuOwner string
	if err = tx.QueryRowContext(ctx, `SELECT id FROM users ORDER BY created_at,id LIMIT 1`).Scan(&menuOwner); err != nil {
		return err
	}
	if err = initializeSystemMenus(ctx, tx, menuOwner); err != nil {
		return err
	}
	if err = syncBoundMenuNames(ctx, tx, ""); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO data_files(id,name,kind,source_id,path,password,owner_id,created_at) VALUES ('system','system.duckdb','system','',?,?, 'system',?) ON CONFLICT(id) DO NOTHING`, filepath.Join(a.Config.DataDir, "system.duckdb"), a.systemPassword, time.Now().UTC())
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO connections(id,name,file_id,owner_id,created_at)
			VALUES ('system-connection','系统数据','system',(SELECT id FROM users WHERE username=?),?)
			ON CONFLICT(id) DO NOTHING`, a.Config.AdminUsername, time.Now().UTC())
	if err != nil {
		return fmt.Errorf("登记系统数据连接失败: %w", err)
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO metadata VALUES ('schema_version',?) ON CONFLICT(key) DO NOTHING`, schemaVersion)
	if err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO metadata VALUES ('authz_revision','1') ON CONFLICT(key) DO NOTHING`); err != nil {
		return err
	}
	return tx.Commit()
}

func (a *App) AuthorizationRevision(ctx context.Context) (string, error) {
	var revision string
	if a.revision == nil {
		err := a.DB.QueryRowContext(ctx, readAuthzRevision).Scan(&revision)
		return revision, err
	}
	err := a.revision.QueryRowContext(ctx).Scan(&revision)
	return revision, err
}
func bumpAuthorization(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, `UPDATE metadata SET value=CAST(CAST(value AS BIGINT)+1 AS VARCHAR) WHERE key='authz_revision'`)
	return err
}

func (a *App) datasetDB(ctx context.Context, id string) (*Database, error) {
	if id == "system" {
		return nil, Error(403, "system_database", "系统库不作为业务数据集开放")
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if d := a.handles[id]; d != nil {
		return d, nil
	}
	if a.closed {
		return nil, Error(503, "unavailable", "服务正在停止")
	}
	var path, password, kind string
	if err := a.DB.QueryRowContext(ctx, "SELECT path,password,kind FROM data_files WHERE id=?", id).Scan(&path, &password, &kind); err != nil {
		return nil, Error(404, "dataset_not_found", "数据集不存在")
	}
	if kind != "business" {
		return nil, Error(400, "not_dataset", "该文件不是业务数据集")
	}
	if err := requireRegularFile(path); err != nil {
		return nil, Error(503, "dataset_missing", "数据集文件缺失")
	}
	if err := ensurePrivateDir(a.sqlStage()); err != nil {
		return nil, err
	}
	d, err := a.attachBusiness(ctx, id, path, password)
	if err != nil {
		return nil, Error(503, "dataset_unavailable", "数据集无法打开")
	}

	a.handles[id] = d
	return d, nil
}

func (a *App) Close() error {
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil
	}
	a.closed = true
	a.mu.Unlock()
	a.cancel()
	a.wg.Wait()
	a.logWrites.drain()
	a.mu.Lock()
	defer a.mu.Unlock()
	var err error
	for _, d := range a.handles {
		d.Mu.Lock()
		err = errors.Join(err, d.closePools())
		d.Mu.Unlock()
	}
	if a.business != nil {
		err = errors.Join(err, a.business.admin.Close())
	}
	err = errors.Join(err, a.DB.Close())
	if a.unlock != nil {
		a.unlock()
	}
	return err
}

// InitialPassword is a local operator command; never exposed by an HTTP endpoint.
func InitialPassword(dataDir string) (string, error) {
	raw, err := os.ReadFile(filepath.Join(dataDir, "admin.credential"))
	if err != nil {
		return "", err
	}
	p, err := protect(raw, true)
	return string(p), err
}

func loadEncryption(ctx context.Context, setup *sql.Conn) error {
	var platform, engine string
	if setup.QueryRowContext(ctx, "PRAGMA platform").Scan(&platform) != nil || setup.QueryRowContext(ctx, "SELECT version()").Scan(&engine) != nil {
		return errors.New("无法读取数据库引擎版本")
	}
	extension := os.Getenv("RIGHTDATA_DUCKDB_EXTENSION")
	if extension == "" {
		exe, _ := os.Executable()
		for _, base := range []string{"resource", "../server/resource", "../../server/resource", filepath.Join(filepath.Dir(exe), "resource"), filepath.Join(filepath.Dir(exe), "../resource")} {
			candidate := filepath.Join(base, "duckdb", engine, platform, "httpfs.duckdb_extension")
			if _, e := os.Stat(candidate); e == nil {
				extension, _ = filepath.Abs(candidate)
				break
			}
		}
	}
	if extension == "" {
		return errors.New("缺少匹配引擎平台的离线 httpfs 扩展；请运行 deploy/scripts/prepare-duckdb.ps1 或设置 RIGHTDATA_DUCKDB_EXTENSION")
	}
	if _, err := setup.ExecContext(ctx, "LOAD "+sqlLiteral(filepath.ToSlash(extension))); err != nil {
		return fmt.Errorf("离线 httpfs 扩展无法加载（%s / %s）: %w", engine, platform, err)
	}
	if !strings.HasPrefix(engine, "v2.") {
		return errors.New("需要 DuckDB 2.x 引擎")
	}
	return nil
}
