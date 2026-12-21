package app

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"mime/multipart"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const importCSVMediaType = "application/vnd.rightdata.import+csv"

var managedDatabaseName = regexp.MustCompile(`^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.duckdb$`)
var safeUploadedDefault = regexp.MustCompile(`(?is)^(NULL|TRUE|FALSE|[+-]?[0-9]+(?:\.[0-9]+)?|'(?:[^']|'')*')$`)

type DataFile struct {
	DatabaseName string           `json:"databaseName"`
	Remark       string           `json:"remark"`
	ID           string           `json:"id"`
	Name         string           `json:"name"`
	Kind         string           `json:"kind"`
	SourceID     string           `json:"sourceId,omitempty"`
	OwnerID      string           `json:"ownerId"`
	Size         int64            `json:"size"`
	HasPassword  bool             `json:"hasPassword"`
	CreatedAt    time.Time        `json:"createdAt"`
	Connections  []FileConnection `json:"connections"`
}

type FileConnection struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	FileID    string    `json:"fileId,omitempty"`
	OwnerID   string    `json:"ownerId,omitempty"`
	CreatedAt time.Time `json:"createdAt,omitempty"`
}

type StoredFile struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	OwnerID   string    `json:"ownerId"`
	Size      int64     `json:"size"`
	SHA256    string    `json:"sha256"`
	MediaType string    `json:"mediaType"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type dataFileRecord struct {
	DataFile
	Path     string
	Password string
}

type storedFileRecord struct {
	StoredFile
	Path string
}

func (a *App) dataFilesDir() string { return filepath.Join(a.Config.DataDir, "databases") }
func (a *App) sqlStage() string     { return filepath.Join(a.dataFilesDir(), "sql-stage") }
func (a *App) snapshotsDir() string { return filepath.Join(a.dataFilesDir(), "snapshots") }
func (a *App) filesDir() string     { return filepath.Join(a.Config.DataDir, "files") }
func (a *App) resultsDir() string   { return filepath.Join(a.Config.DataDir, "results") }

func pathWithin(root, path string) bool {
	rootAbs, rootErr := filepath.Abs(root)
	pathAbs, pathErr := filepath.Abs(path)
	if rootErr != nil || pathErr != nil {
		return false
	}
	rel, err := filepath.Rel(rootAbs, pathAbs)
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

func ensurePrivateDir(path string) error {
	if err := os.MkdirAll(path, 0o700); err != nil {
		return err
	}
	return os.Chmod(path, 0o700)
}

func randomDatabasePassword() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func validateDatabaseName(name string) error {
	if !managedDatabaseName.MatchString(name) || strings.Contains(name, "..") {
		return Error(400, "invalid_file_name", "数据库文件名必须以 .duckdb 结尾且不能包含目录")
	}
	for _, reserved := range []string{"system.duckdb", "log.duckdb", "attachments.duckdb", "memory.duckdb", "temp.duckdb"} {
		if strings.EqualFold(name, reserved) {
			return Error(400, "reserved_file_name", "该数据库文件名不可使用")
		}
	}
	return nil
}

func (a *App) createDataFile(ctx context.Context, ownerID, name, password, databaseName, remark string) (DataFile, error) {
	if err := validateDatabaseName(name); err != nil {
		return DataFile{}, err
	}
	if password == "" {
		var err error
		password, err = randomDatabasePassword()
		if err != nil {
			return DataFile{}, Error(500, "password_generation_failed", "无法生成数据库密码")
		}
	}
	if len(password) < 12 || len(password) > 1024 {
		return DataFile{}, Error(400, "invalid_password", "数据库密码长度必须为 12 至 1024 个字符")
	}
	if err := ensurePrivateDir(a.dataFilesDir()); err != nil {
		return DataFile{}, Error(500, "storage_unavailable", "数据库存储不可用")
	}
	id := NewID()
	path := filepath.Join(a.dataFilesDir(), id+".duckdb")
	db, err := OpenEncrypted(ctx, path, password)
	if err != nil {
		return DataFile{}, Error(422, "database_create_failed", "无法创建加密数据库")
	}
	if _, err = db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS _rd_operations(key VARCHAR PRIMARY KEY, actor VARCHAR NOT NULL, fingerprint VARCHAR NOT NULL, result VARCHAR NOT NULL, created_at TIMESTAMPTZ NOT NULL)`); err == nil {
		_, err = db.ExecContext(ctx, `CHECKPOINT`)
	}
	closeErr := db.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(path)
		return DataFile{}, Error(422, "database_create_failed", "无法初始化加密数据库")
	}
	now := time.Now().UTC()
	if _, err = a.DB.ExecContext(ctx, `INSERT INTO data_files(id,name,kind,source_id,path,password,owner_id,created_at,database_name,remark) VALUES(?,?,?,?,?,?,?,?,?,?)`, id, name, "business", "", path, password, ownerID, now, databaseName, remark); err != nil {
		_ = os.Remove(path)
		return DataFile{}, err
	}
	info, _ := os.Stat(path)
	item := DataFile{ID: id, Name: name, DatabaseName: databaseName, Remark: remark, Kind: "business", OwnerID: ownerID, HasPassword: true, CreatedAt: now, Connections: []FileConnection{}}
	if info != nil {
		item.Size = info.Size()
	}
	return item, nil
}

func copyUploadToTemp(file *multipart.FileHeader, dir, suffix string, max int64) (string, int64, string, error) {
	if file == nil || file.Size <= 0 {
		return "", 0, "", Error(400, "empty_upload", "上传文件为空")
	}
	if max > 0 && file.Size > max {
		return "", 0, "", Error(413, "upload_too_large", "上传文件超过大小限制")
	}
	if err := ensurePrivateDir(dir); err != nil {
		return "", 0, "", Error(500, "storage_unavailable", "文件存储不可用")
	}
	source, err := file.Open()
	if err != nil {
		return "", 0, "", Error(400, "upload_read_failed", "无法读取上传文件")
	}
	defer source.Close()
	temp, err := os.CreateTemp(dir, ".upload-*"+suffix)
	if err != nil {
		return "", 0, "", Error(500, "storage_unavailable", "文件存储不可用")
	}
	path := temp.Name()
	complete := false
	defer func() {
		_ = temp.Close()
		if !complete {
			_ = os.Remove(path)
		}
	}()
	hash := sha256.New()
	reader := io.Reader(source)
	if max > 0 {
		reader = io.LimitReader(source, max+1)
	}
	written, err := io.Copy(io.MultiWriter(temp, hash), reader)
	if err == nil && max > 0 && written > max {
		err = Error(413, "upload_too_large", "上传文件超过大小限制")
	}
	if err == nil {
		err = temp.Sync()
	}
	if err == nil {
		err = temp.Close()
	}
	if err != nil {
		return "", 0, "", err
	}
	complete = true
	return path, written, hex.EncodeToString(hash.Sum(nil)), nil
}

func (a *App) registerUploadedDatabase(ctx context.Context, ownerID, name, password, databaseName, remark string, file *multipart.FileHeader) (DataFile, error) {
	if err := validateDatabaseName(name); err != nil {
		return DataFile{}, err
	}
	if password == "" {
		return DataFile{}, Error(400, "password_required", "必须提供数据库密码")
	}
	temp, _, _, err := copyUploadToTemp(file, a.dataFilesDir(), ".duckdb", a.Config.MaxUploadBytes)
	if err != nil {
		return DataFile{}, err
	}
	defer os.Remove(temp)
	db, err := OpenEncrypted(ctx, temp, password)
	if err != nil {
		return DataFile{}, Error(422, "invalid_database", "数据库文件或密码无效")
	}
	var one int
	err = db.QueryRowContext(ctx, `SELECT 1`).Scan(&one)
	if err == nil {
		err = validateUploadedDatabase(ctx, db)
	}
	if err == nil {
		_, err = db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS _rd_operations(key VARCHAR PRIMARY KEY, actor VARCHAR NOT NULL, fingerprint VARCHAR NOT NULL, result VARCHAR NOT NULL, created_at TIMESTAMPTZ NOT NULL)`)
	}
	if err == nil {
		_, err = db.ExecContext(ctx, `CHECKPOINT`)
	}
	closeErr := db.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil || one != 1 {
		return DataFile{}, Error(422, "invalid_database", "数据库文件或密码无效")
	}
	id := NewID()
	path := filepath.Join(a.dataFilesDir(), id+".duckdb")
	if err = os.Rename(temp, path); err != nil {
		return DataFile{}, Error(500, "storage_unavailable", "无法保存数据库文件")
	}
	now := time.Now().UTC()
	if _, err = a.DB.ExecContext(ctx, `INSERT INTO data_files(id,name,kind,source_id,path,password,owner_id,created_at,database_name,remark) VALUES(?,?,?,?,?,?,?,?,?,?)`, id, name, "business", "", path, password, ownerID, now, databaseName, remark); err != nil {
		_ = os.Remove(path)
		return DataFile{}, err
	}
	a.refreshRegisteredTableCatalog(context.WithoutCancel(ctx), id)
	info, _ := os.Stat(path)
	item := DataFile{ID: id, Name: name, DatabaseName: databaseName, Remark: remark, Kind: "business", OwnerID: ownerID, HasPassword: true, CreatedAt: now, Connections: []FileConnection{}}
	if info != nil {
		item.Size = info.Size()
	}
	return item, nil
}

func validateUploadedDatabase(ctx context.Context, db *sql.DB) error {
	var count int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM information_schema.tables WHERE table_catalog=current_database() AND table_schema='main' AND table_type<>'BASE TABLE'`).Scan(&count); err != nil || count != 0 {
		return Error(422, "unsafe_database_schema", "上传数据库包含不支持的视图或表类型")
	}
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM duckdb_functions() WHERE database_name=current_database() AND function_type IN ('macro','table_macro')`).Scan(&count); err != nil || count != 0 {
		return Error(422, "unsafe_database_schema", "上传数据库包含不支持的自定义宏")
	}
	rows, err := db.QueryContext(ctx, `SELECT column_default FROM information_schema.columns WHERE table_catalog=current_database() AND table_schema='main' AND column_default IS NOT NULL`)
	if err != nil {
		return Error(422, "unsafe_database_schema", "无法验证上传数据库字段默认值")
	}
	defer rows.Close()
	for rows.Next() {
		var value string
		if rows.Scan(&value) != nil || !safeUploadedDefault.MatchString(strings.TrimSpace(value)) {
			return Error(422, "unsafe_database_schema", "上传数据库包含不支持的字段默认表达式")
		}
	}
	if err = rows.Err(); err != nil {
		return Error(422, "unsafe_database_schema", "无法验证上传数据库字段默认值")
	}
	return nil
}

func (a *App) dataFile(ctx context.Context, id string) (dataFileRecord, error) {
	var item dataFileRecord
	var source sql.NullString
	err := a.DB.QueryRowContext(ctx, `SELECT id,name,kind,source_id,path,password,owner_id,created_at,database_name,remark FROM data_files WHERE id=?`, id).
		Scan(&item.ID, &item.Name, &item.Kind, &source, &item.Path, &item.Password, &item.OwnerID, &item.CreatedAt, &item.DatabaseName, &item.Remark)
	if errors.Is(err, sql.ErrNoRows) {
		return item, Error(404, "data_file_not_found", "数据库文件不存在")
	}
	if err != nil {
		return item, err
	}
	if source.Valid {
		item.SourceID = source.String
	}
	if !a.validDataFilePath(item.Kind, item.Path) {
		return item, Error(409, "invalid_storage_record", "数据库文件登记路径无效")
	}
	item.HasPassword = item.Password != ""
	item.Connections = []FileConnection{}
	rows, err := a.DB.QueryContext(ctx, `SELECT id,name FROM connections WHERE file_id=? ORDER BY created_at,id`, id)
	if err != nil {
		return item, err
	}
	defer rows.Close()
	for rows.Next() {
		var c FileConnection
		if err = rows.Scan(&c.ID, &c.Name); err != nil {
			return item, err
		}
		item.Connections = append(item.Connections, c)
	}
	if err = rows.Err(); err != nil {
		return item, err
	}
	if info, statErr := os.Stat(item.Path); statErr == nil {
		item.Size = info.Size()
	}
	return item, nil
}

func (a *App) validDataFilePath(kind, path string) bool {
	if kind != "system" {
		return pathWithin(a.dataFilesDir(), path)
	}
	expected, e := filepath.Abs(filepath.Join(a.Config.DataDir, "system.duckdb"))
	actual, err := filepath.Abs(path)
	return e == nil && err == nil && actual == expected
}

func (a *App) listDataFiles(ctx context.Context, user *User) ([]DataFile, error) {
	// One snapshot for both the files and their connections. Never fetch passwords here.
	query := `SELECT d.id,d.name,d.kind,d.source_id,d.path,d.password<>'',d.owner_id,d.created_at,d.database_name,d.remark,c.id,c.name
 FROM data_files d LEFT JOIN connections c ON c.file_id=d.id`
	if !HasPermission(user, "*") {
		query += ` WHERE d.kind='business' OR (d.kind='backup' AND d.source_id<>'system')`
	}
	rows, err := a.DB.QueryContext(ctx, query+" ORDER BY d.created_at DESC,d.id,c.created_at,c.id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []DataFile{}
	for rows.Next() {
		var f DataFile
		var path string
		var source, id, name sql.NullString
		if err = rows.Scan(&f.ID, &f.Name, &f.Kind, &source, &path, &f.HasPassword, &f.OwnerID, &f.CreatedAt, &f.DatabaseName, &f.Remark, &id, &name); err != nil {
			return nil, err
		}
		if len(items) == 0 || items[len(items)-1].ID != f.ID {
			if !a.validDataFilePath(f.Kind, path) {
				return nil, Error(409, "invalid_storage_record", "数据库文件登记路径无效")
			}
			f.SourceID = source.String
			f.Connections = []FileConnection{}
			if info, e := os.Stat(path); e == nil {
				f.Size = info.Size()
			}
			items = append(items, f)
		}
		last := &items[len(items)-1]
		if id.Valid {
			last.Connections = append(last.Connections, FileConnection{ID: id.String, Name: name.String})
		}
	}
	return items, rows.Err()
}

func (a *App) registerConnection(ctx context.Context, user *User, fileID, name string) (FileConnection, error) {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > 128 {
		return FileConnection{}, Error(400, "invalid_connection_name", "连接名称不能为空且不能超过 128 个字符")
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return FileConnection{}, Error(503, "unavailable", "服务正在停止")
	}
	item, err := a.dataFile(ctx, fileID)
	if err != nil {
		return FileConnection{}, err
	}
	if item.Kind != "business" {
		return FileConnection{}, Error(409, "file_not_connectable", "该数据库文件不能登记为业务连接")
	}
	result := FileConnection{ID: NewID(), Name: name, FileID: fileID, OwnerID: user.ID, CreatedAt: time.Now().UTC()}
	_, err = a.DB.ExecContext(ctx, `INSERT INTO connections(id,name,file_id,owner_id,created_at) VALUES(?,?,?,?,?)`, result.ID, result.Name, fileID, user.ID, result.CreatedAt)
	if err != nil {
		return FileConnection{}, err
	}
	return result, nil
}

func (a *App) connection(ctx context.Context, id string) (FileConnection, error) {
	var item FileConnection
	err := a.DB.QueryRowContext(ctx, `SELECT id,name,file_id,owner_id,created_at FROM connections WHERE id=?`, id).Scan(&item.ID, &item.Name, &item.FileID, &item.OwnerID, &item.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return item, Error(404, "connection_not_found", "数据库连接不存在")
	}
	return item, err
}

func (a *App) listConnections(ctx context.Context, user *User) ([]FileConnection, error) {
	query := "SELECT id,name,file_id,owner_id,created_at FROM connections"
	if !HasPermission(user, "*") {
		query += " WHERE file_id IN (SELECT id FROM data_files WHERE kind='business')"
	}
	rows, err := a.DB.QueryContext(ctx, query+" ORDER BY created_at DESC,id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []FileConnection{}
	for rows.Next() {
		var item FileConnection
		if err = rows.Scan(&item.ID, &item.Name, &item.FileID, &item.OwnerID, &item.CreatedAt); err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func (a *App) renameConnection(ctx context.Context, user *User, id, name string) (FileConnection, error) {
	item, err := a.connection(ctx, id)
	if err != nil {
		return item, err
	}
	if item.FileID == "system" && !HasPermission(user, "*") {
		return item, Error(403, "forbidden", "仅管理员可以修改系统连接")
	}
	name = strings.TrimSpace(name)
	if name == "" || len(name) > 128 {
		return item, Error(400, "invalid_connection_name", "连接名称不能为空且不能超过 128 个字符")
	}
	if _, err = a.DB.ExecContext(ctx, `UPDATE connections SET name=? WHERE id=?`, name, id); err != nil {
		return item, err
	}
	item.Name = name
	return item, nil
}

func (a *App) deleteConnection(ctx context.Context, user *User, id string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return Error(503, "unavailable", "服务正在停止")
	}
	item, err := a.connection(ctx, id)
	if err != nil {
		return err
	}
	if item.FileID == "system" && !HasPermission(user, "*") {
		return Error(403, "forbidden", "仅管理员可以删除系统连接")
	}
	_, err = a.DB.ExecContext(ctx, `DELETE FROM connections WHERE id=?`, id)
	return err
}

// copyEncryptedDatabase uses DuckDB's database copy command so the destination
// is a transactionally consistent, independently openable encrypted database.
// The caller serializes access to sourceDB when it is a business dataset.
func copyEncryptedDatabase(ctx context.Context, sourceDB *sql.DB, destination, password, id string) error {
	return copyEncryptedCatalog(ctx, sourceDB, destination, password, id, "vault")
}
func copyEncryptedCatalog(ctx context.Context, sourceDB *sql.DB, destination, password, id, catalog string) error {
	alias := "_rd_backup_" + id
	connection, err := sourceDB.Conn(ctx)
	if err != nil {
		return err
	}
	attached := false
	defer func() {
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if attached {
			_, _ = connection.ExecContext(cleanupCtx, `DETACH `+jobQuote(alias))
		}
		_ = connection.Close()
	}()
	allowedPath := filepath.ToSlash(destination)
	attachSQL := `ATTACH ` + sqlLiteral(allowedPath) + ` AS ` + jobQuote(alias) + ` (TYPE DUCKDB, ENCRYPTION_KEY ` + sqlLiteral(password) + `, STORAGE_VERSION 'latest')`
	if _, err = connection.ExecContext(ctx, attachSQL); err != nil {
		return err
	}
	attached = true
	if _, err = connection.ExecContext(ctx, `COPY FROM DATABASE `+jobQuote(catalog)+` TO `+jobQuote(alias)); err != nil {
		return err
	}
	if _, err = connection.ExecContext(ctx, `CHECKPOINT `+jobQuote(alias)); err != nil {
		return err
	}
	if _, err = connection.ExecContext(ctx, `DETACH `+jobQuote(alias)); err != nil {
		return err
	}
	attached = false
	return nil
}

func (a *App) createBackup(ctx context.Context, user *User, sourceID string) (DataFile, error) {
	return a.createBackupWithID(ctx, user, sourceID, NewID())
}

func (a *App) createBackupWithID(ctx context.Context, user *User, sourceID, id string) (DataFile, error) {
	source, err := a.dataFile(ctx, sourceID)
	if err != nil {
		return DataFile{}, err
	}
	if !canAccessDataFile(user, source) {
		return DataFile{}, Error(403, "forbidden", "无权备份此数据库文件")
	}
	if source.Kind == "backup" {
		return DataFile{}, Error(409, "backup_source_invalid", "备份文件不能再次生成备份")
	}
	if err = requireRegularFile(source.Path); err != nil {
		return DataFile{}, Error(409, "file_missing", "数据库文件不可用")
	}
	if err = ensurePrivateDir(a.snapshotsDir()); err != nil {
		return DataFile{}, Error(500, "storage_unavailable", "数据库存储不可用")
	}
	path := filepath.Join(a.snapshotsDir(), id+".duckdb")
	if source.Kind == "system" {
		if err = copyEncryptedDatabase(ctx, a.DB, path, source.Password, id); err != nil {
			_ = os.Remove(path)
			return DataFile{}, Error(422, "backup_failed", "无法生成一致系统数据库快照")
		}
	}
	// Every business file is backed by a managed handle. Holding its mutex while
	// checkpointing and copying keeps the encrypted file and WAL at one commit.
	var database *Database
	if source.Kind != "system" {
		database, err = a.DatasetDB(ctx, source.ID)
	}
	if source.Kind == "system" {
		err = nil
	} else if err == nil {
		database.Mu.Lock()
		defer database.Mu.Unlock()
		staged := filepath.Join(a.sqlStage(), id+".duckdb")
		defer os.Remove(staged)
		defer os.Remove(staged + ".wal")
		err = copyEncryptedCatalog(ctx, database.DB, staged, source.Password, id, database.Catalog)
		if err == nil {
			err = os.Rename(staged, path)
		}
	}
	if err != nil {
		_ = os.Remove(path)
		return DataFile{}, Error(422, "backup_failed", "无法生成一致数据库快照")
	}
	// Verify the copied encrypted file before publishing its record.
	check, err := OpenEncrypted(ctx, path, source.Password)
	if err == nil {
		var one int
		err = check.QueryRowContext(ctx, `SELECT 1`).Scan(&one)
		closeErr := check.Close()
		if err == nil {
			err = closeErr
		}
	}
	if err != nil {
		_ = os.Remove(path)
		return DataFile{}, Error(422, "backup_failed", "数据库快照校验失败")
	}
	now := time.Now().UTC()
	name := strings.TrimSuffix(source.Name, ".duckdb") + "-" + now.Format("20060102-150405") + ".duckdb"
	if _, err = a.DB.ExecContext(ctx, `INSERT INTO data_files(id,name,kind,source_id,path,password,owner_id,created_at) VALUES(?,?,?,?,?,?,?,?)`, id, name, "backup", source.ID, path, source.Password, user.ID, now); err != nil {
		_ = os.Remove(path)
		return DataFile{}, err
	}
	info, _ := os.Stat(path)
	item := DataFile{ID: id, Name: name, Kind: "backup", SourceID: source.ID, OwnerID: user.ID, HasPassword: true, CreatedAt: now, Connections: []FileConnection{}}
	if info != nil {
		item.Size = info.Size()
	}
	return item, nil
}

func (item dataFileRecord) requireOwner(user *User) error {
	if item.Kind == "system" || item.ID == "system" {
		return Error(409, "system_file_protected", "系统数据库不允许此操作")
	}
	if user == nil || user.ID == "" || user.ID != item.OwnerID {
		return Error(403, "forbidden", "仅数据库创建人可执行此操作")
	}
	return nil
}

// A checkpoint can move bytes from the WAL into the main file.
func databaseFootprint(path string) (int64, error) {
	data, err := os.Stat(path)
	if err != nil {
		return 0, err
	}
	wal, err := os.Stat(path + ".wal")
	if errors.Is(err, os.ErrNotExist) {
		return data.Size(), nil
	}
	if err != nil {
		return 0, err
	}
	return data.Size() + wal.Size(), nil
}

func (a *App) reclaimDataFile(ctx context.Context, user *User, id string) (*ReclaimDataFileRes, error) {
	item, err := a.dataFile(ctx, id)
	if err != nil {
		return nil, err
	}
	if err = item.requireOwner(user); err != nil {
		return nil, err
	}
	if item.Kind != "business" {
		return nil, Error(409, "not_business", "仅业务库支持释放空间")
	}
	db, err := a.DatasetDB(ctx, id)
	if err != nil {
		return nil, err
	}
	if !db.Mu.TryLock() {
		return nil, Error(409, "file_in_use", "数据库正在使用，请稍后重试")
	}
	defer db.Mu.Unlock()
	before, err := databaseFootprint(db.Path)
	if err != nil {
		return nil, err
	}
	// All business files share one engine. Checkpoint only this catalog.
	if _, err = db.DB.ExecContext(ctx, "CHECKPOINT "+quoteIdentifier(db.Catalog)); err != nil {
		return nil, err
	}
	after, err := databaseFootprint(db.Path)
	if err != nil {
		return nil, err
	}
	return &ReclaimDataFileRes{BeforeBytes: before, AfterBytes: after, ReclaimedBytes: max(0, before-after)}, nil
}

func (a *App) deleteDataFile(ctx context.Context, user *User, id string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return Error(503, "unavailable", "服务正在停止")
	}
	item, err := a.dataFile(ctx, id)
	if err != nil {
		return err
	}
	if err = item.requireOwner(user); err != nil {
		return err
	}
	if item.Kind == "backup" && item.SourceID == "system" && !HasPermission(user, "*") {
		return Error(403, "forbidden", "系统数据库备份需要系统管理权限")
	}
	if len(item.Connections) > 0 {
		return Error(409, "file_in_use", "数据库文件仍被连接引用")
	}
	var managed *Database
	if item.Kind == "business" {
		managed = a.handles[id]
		if managed != nil {
			if !managed.Mu.TryLock() {
				return Error(409, "file_in_use", "数据库文件正在使用")
			}
			defer managed.Mu.Unlock()
			if err = a.detachBusiness(ctx, managed); err != nil {
				return Error(409, "file_in_use", "数据库文件暂时无法关闭")
			}
			delete(a.handles, id)
		}
	}
	// Keep the handle detached. DatasetDB verifies the file before reopening it.
	pending := item.Path + deleteSuffix
	if _, statErr := os.Lstat(pending); !errors.Is(statErr, os.ErrNotExist) {
		return Error(409, "delete_conflict", "存在未完成的删除，请检查数据库文件")
	}
	if err = os.Rename(item.Path, pending); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Error(409, "file_missing", "数据库文件缺失，未删除登记")
		}
		return Error(500, "storage_unavailable", "数据库文件暂时不可删除")
	}
	if err = a.deleteDataFileRegistration(ctx, id); err != nil {
		// Commit errors can be ambiguous. Check the persisted registration first.
		recovery, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if e := a.reconcileDeletion(recovery, item.Path); e != nil {
			return Error(500, "delete_recovery", "删除中断，已保留数据库文件，请检查登记")
		}
		return err
	}
	a.tableCatalogPending.Delete(id)
	if err = os.Remove(pending); err != nil {
		return Error(500, "delete_pending", "登记已删除，文件清理将在服务重启时重试")
	}
	return nil
}

var pendingDatabaseName = regexp.MustCompile(`^[0-9a-f]{48}\.duckdb$`)

const deleteSuffix = ".rd-deleting"

func (a *App) reconcileDeletion(ctx context.Context, path string) error {
	pending := path + deleteSuffix
	if err := requireRegularFile(pending); err != nil {
		return err
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("删除恢复路径冲突 %s", path)
	}
	var registered string
	id := strings.TrimSuffix(filepath.Base(path), ".duckdb")
	err := a.DB.QueryRowContext(ctx, "SELECT path FROM data_files WHERE id=?", id).Scan(&registered)
	if err == nil {
		if filepath.Clean(registered) != filepath.Clean(path) {
			return fmt.Errorf("删除恢复登记冲突 %s", id)
		}
		return os.Rename(pending, path)
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	return os.Remove(pending)
}

func (a *App) recoverDeletions(ctx context.Context) error {
	for _, dir := range []string{a.dataFilesDir(), a.snapshotsDir()} {
		info, err := os.Lstat(dir)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return fmt.Errorf("无效的数据库目录 %s", dir)
		}
		entries, err := os.ReadDir(dir)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		for _, entry := range entries {
			name, ok := strings.CutSuffix(entry.Name(), deleteSuffix)
			if !ok || !pendingDatabaseName.MatchString(name) || !entry.Type().IsRegular() {
				continue
			}
			if err = a.reconcileDeletion(ctx, filepath.Join(dir, name)); err != nil {
				// An inaccessible file must not stop every other dataset from opening.
				log.Printf("数据库删除恢复未完成 %s: %v", name, err)
			}
		}
	}
	return nil
}

func (a *App) deleteDataFileRegistration(ctx context.Context, id string) error {
	a.tableCatalogMu.Lock()
	defer a.tableCatalogMu.Unlock()
	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM _rd_table_catalog WHERE dataset_id=?`, id); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM data_files WHERE id=? AND kind<>'system'`, id); err != nil {
		return err
	}
	return tx.Commit()
}

func (a *App) storeFile(ctx context.Context, ownerID, name, mediaType string, upload *multipart.FileHeader, folderID string) (StoredFile, error) {
	name = strings.TrimSpace(filepath.Base(name))
	if name == "." || name == "" || len(name) > 255 {
		return StoredFile{}, Error(400, "invalid_file_name", "文件名无效")
	}
	id := NewID()
	temp, size, sum, err := copyUploadToTemp(upload, a.filesDir(), ".bin", a.Config.MaxUploadBytes)
	if err != nil {
		return StoredFile{}, err
	}
	defer os.Remove(temp)
	a.folderMu.Lock()
	defer a.folderMu.Unlock()
	if _, err = folderPath(ctx, a.DB, "files", folderID); err != nil {
		return StoredFile{}, err
	}
	path := filepath.Join(a.filesDir(), id+".bin")
	if err = os.Rename(temp, path); err != nil {
		return StoredFile{}, Error(500, "storage_unavailable", "无法保存上传文件")
	}
	now := time.Now().UTC()
	item := StoredFile{ID: id, Name: name, OwnerID: ownerID, Size: size, SHA256: sum, MediaType: mediaType, CreatedAt: now, UpdatedAt: now}
	if _, err = a.DB.ExecContext(ctx, `INSERT INTO files(id,name,path,owner_id,size,sha256,media_type,created_at,updated_at,folder_id) VALUES(?,?,?,?,?,?,?,?,?,?)`, id, name, path, ownerID, size, sum, mediaType, now, now, folderID); err != nil {
		_ = os.Remove(path)
		return StoredFile{}, err
	}
	return item, nil
}

func (a *App) storedFile(ctx context.Context, id string) (storedFileRecord, error) {
	var item storedFileRecord
	err := a.DB.QueryRowContext(ctx, `SELECT id,name,path,owner_id,size,sha256,media_type,created_at,updated_at FROM files WHERE id=?`, id).
		Scan(&item.ID, &item.Name, &item.Path, &item.OwnerID, &item.Size, &item.SHA256, &item.MediaType, &item.CreatedAt, &item.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return item, Error(404, "file_not_found", "文件不存在")
	}
	if err == nil && !pathWithin(a.filesDir(), item.Path) {
		return item, Error(409, "invalid_storage_record", "文件登记路径无效")
	}
	return item, err
}

func canAccessOwnedFile(user *User, ownerID string) bool {
	return user != nil && (user.ID == ownerID || HasPermission(user, "system.manage"))
}

func canAccessDataFile(user *User, item dataFileRecord) bool {
	if user == nil || user.Disabled {
		return false
	}
	if HasPermission(user, "*") {
		return true
	}
	if item.Kind == "system" || item.Kind == "backup" && item.SourceID == "system" {
		return false
	}
	return item.Kind == "business" || item.Kind == "backup"
}

func (a *App) replaceStoredFile(ctx context.Context, user *User, id string, upload *multipart.FileHeader) (StoredFile, error) {
	item, err := a.storedFile(ctx, id)
	if err != nil {
		return StoredFile{}, err
	}
	if !canAccessOwnedFile(user, item.OwnerID) {
		return StoredFile{}, Error(403, "forbidden", "不能替换其他用户的文件")
	}
	if item.MediaType == importCSVMediaType {
		return StoredFile{}, Error(409, "managed_upload_immutable", "导入上传内容不可替换，请重新上传并创建任务")
	}
	temp, size, sum, err := copyUploadToTemp(upload, a.filesDir(), ".bin", a.Config.MaxUploadBytes)
	if err != nil {
		return StoredFile{}, err
	}
	defer os.Remove(temp)
	old := item.Path + ".replaced-" + NewID()
	if err = os.Rename(item.Path, old); err != nil {
		return StoredFile{}, Error(500, "storage_unavailable", "文件暂时不可替换")
	}
	if err = os.Rename(temp, item.Path); err != nil {
		_ = os.Rename(old, item.Path)
		return StoredFile{}, Error(500, "storage_unavailable", "文件暂时不可替换")
	}
	now := time.Now().UTC()
	if _, err = a.DB.ExecContext(ctx, `UPDATE files SET size=?,sha256=?,updated_at=? WHERE id=?`, size, sum, now, id); err != nil {
		_ = os.Remove(item.Path)
		_ = os.Rename(old, item.Path)
		return StoredFile{}, err
	}
	_ = os.Remove(old)
	item.Size, item.SHA256, item.UpdatedAt = size, sum, now
	return item.StoredFile, nil
}

func (a *App) deleteStoredFile(ctx context.Context, user *User, id string) error {
	item, err := a.storedFile(ctx, id)
	if err != nil {
		return err
	}
	if !canAccessOwnedFile(user, item.OwnerID) {
		return Error(403, "forbidden", "不能删除其他用户的文件")
	}
	pending := item.Path + ".deleting-" + NewID()
	if err = os.Rename(item.Path, pending); err != nil {
		return Error(500, "storage_unavailable", "文件暂时不可删除")
	}
	if _, err = a.DB.ExecContext(ctx, `DELETE FROM files WHERE id=?`, id); err != nil {
		_ = os.Rename(pending, item.Path)
		return err
	}
	return os.Remove(pending)
}

func contentDispositionName(name string) string {
	name = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == '"' || r == '\\' {
			return '_'
		}
		return r
	}, filepath.Base(name))
	return name
}

func safePublicError(err error, fallback string) error {
	if IsAPIError(err) {
		return err
	}
	return Error(500, "internal_error", fallback)
}

func requireRegularFile(path string) error {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("managed file unavailable")
	}
	return nil
}
