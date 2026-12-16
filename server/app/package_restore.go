package app

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/gogf/gf/v2/net/ghttp"
)

var packageEntry = regexp.MustCompile(`^(system\.duckdb|log\.duckdb|attachments\.duckdb|databases/[0-9a-f]{48}\.duckdb|(files|updates)/[0-9a-f]{48}\.bin|screens/[0-9a-f]{48}\.zip)$`)

const readyDir = ".restore-ready"

func (a *App) receivePackage(r *ghttp.Request) error {
	root := a.Config.DataDir
	if _, err := os.Stat(filepath.Join(root, readyDir)); !errors.Is(err, os.ErrNotExist) {
		return Error(409, "pending_restore", "已有恢复包等待重启")
	}
	reader, err := r.Request.MultipartReader()
	if err != nil {
		return Error(400, "missing_package", "请上传恢复包")
	}
	part, err := reader.NextPart()
	if err != nil || part.FormName() != "file" {
		return Error(400, "missing_package", "请上传恢复包")
	}
	f, err := os.CreateTemp(root, ".upload-*.zip")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	size, err := io.Copy(f, io.LimitReader(part, packageLimit+1))
	if err != nil {
		return err
	}
	if size > packageLimit {
		return Error(413, "package_size", "恢复包超过 8 GiB")
	}
	if _, err = reader.NextPart(); err != io.EOF {
		return Error(400, "invalid_package", "只能上传一个完整恢复包")
	}
	return preparePackage(r.Context(), root, f, size)
}

// Only server-generated, uncompressed entries are accepted. Never extract names
// supplied by the archive without matching the managed file layout first.
func preparePackage(ctx context.Context, root string, f *os.File, size int64) error {
	invalid := Error(422, "invalid_package", "恢复包不完整、已损坏或版本不匹配")
	if size <= 0 || size > packageLimit {
		return invalid
	}
	z, err := zip.NewReader(f, size)
	if err != nil {
		return invalid
	}
	seen := map[string]bool{}
	remaining := uint64(size)
	for _, entry := range z.File {
		if err = ctx.Err(); err != nil {
			return err
		}
		name := entry.Name
		if seen[name] || !entry.Mode().IsRegular() || entry.Method != zip.Store || entry.CompressedSize64 != entry.UncompressedSize64 || entry.UncompressedSize64 > remaining {
			return invalid
		}
		remaining -= entry.UncompressedSize64
		seen[name] = true
		if name != "manifest.json" && name != inventoryName && !packageEntry.MatchString(name) {
			return invalid
		}
	}
	if !seen[inventoryName] || !seen["manifest.json"] {
		return invalid
	}
	m, err := readManifest(z)
	if err != nil || len(seen) != len(m.Sums)+2 {
		return invalid
	}
	return stageFiles(ctx, root, z, m)
}

func readManifest(source fs.FS) (packageManifest, error) {
	var m packageManifest
	invalid := Error(422, "invalid_package", "恢复清单缺失、损坏或版本不匹配")
	info, err := fs.Stat(source, "manifest.json")
	if err != nil || !info.Mode().IsRegular() || info.Size() > 16<<20 {
		return m, invalid
	}
	data, err := fs.ReadFile(source, "manifest.json")
	if err != nil || json.Unmarshal(data, &m) != nil || m.Sums["system.duckdb"] == "" || m.Sums["log.duckdb"] == "" || m.Version != schemaVersion || len(m.System) < 12 || len(m.Log) < 12 {
		return m, invalid
	}
	return m, nil
}

func stageFiles(ctx context.Context, root string, source fs.FS, m packageManifest) error {
	stage, err := os.MkdirTemp(root, ".restore-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	for name, expected := range m.Sums {
		if err = ctx.Err(); err != nil {
			return err
		}
		if !packageEntry.MatchString(name) {
			return Error(422, "invalid_path", "恢复清单含无效路径")
		}
		sum, e := extractEntry(stage, source, name)
		if e != nil || sum != expected {
			return Error(422, "invalid_package", "恢复包文件缺失或校验失败")
		}
	}
	if err = validatePackage(ctx, stage, root, m); err != nil {
		return Error(422, "restore_validation", "数据库、密码或关联文件校验失败")
	}
	if err = saveBoot(filepath.Join(stage, "startup.credential"), bootRecord{Password: m.System, LogPassword: m.Log, Initialized: true, LogInitialized: true, AttachmentsInitialized: true}); err != nil {
		return err
	}
	if err = os.WriteFile(filepath.Join(stage, "generation"), []byte(NewID()), 0600); err != nil {
		return err
	}
	return os.Rename(stage, filepath.Join(root, readyDir))
}

func extractEntry(stage string, source fs.FS, name string) (string, error) {
	path := filepath.Join(stage, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return "", err
	}
	stream, err := source.Open(name)
	if err != nil {
		return "", err
	}
	defer stream.Close()
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	_, err = io.Copy(io.MultiWriter(f, h), stream)
	closeErr := f.Close()
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), closeErr
}

func validatePackage(ctx context.Context, stage, root string, m packageManifest) error {
	db, err := openVault(ctx, filepath.Join(stage, "system.duckdb"), m.System, "", m.Log)
	if err != nil {
		return err
	}
	defer db.Close()
	if err = checkSchema(ctx, db); err != nil {
		return err
	}
	var valid bool
	if err = db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM data_files WHERE id='system' AND kind='system' AND password=?)
 AND EXISTS(SELECT 1 FROM users u WHERE NOT u.disabled AND (json_contains(u.permissions,'"*"') OR EXISTS(
 SELECT 1 FROM user_roles ur JOIN configs c ON c.id=ur.role_id AND c.kind='role'
 WHERE ur.user_id=u.id AND coalesce(json_extract_string(c.body,'$.enabled'),'true')='true'
 AND json_contains(json_extract(c.body,'$.permissions'),'"*"'))))
 AND NOT EXISTS(SELECT 1 FROM data_files WHERE kind NOT IN ('business','backup') AND id<>'system')`, m.System).Scan(&valid); err != nil || !valid {
		return errors.New("系统库登记或管理员无效")
	}
	if _, err = db.ExecContext(ctx, "SELECT id FROM rdlog.main.audit LIMIT 1"); err != nil {
		return err
	}
	if err = prepareAttachments(ctx, db, m.Sums["attachments.duckdb"] != ""); err != nil {
		return err
	}
	delete(m.Sums, "attachments.duckdb")
	delete(m.Sums, "system.duckdb")
	delete(m.Sums, "log.duckdb")
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range []string{
		"DELETE FROM sessions", "DELETE FROM doc_tickets", "DELETE FROM doc_sessions",
		"DELETE FROM connections WHERE file_id IN (SELECT id FROM data_files WHERE kind='backup')",
		"DELETE FROM data_files WHERE kind='backup'",
		"UPDATE jobs SET state='expired',result=NULL WHERE json_extract_string(result,'$.path') IS NOT NULL",
	} {
		if _, err = tx.ExecContext(ctx, q); err != nil {
			return err
		}
	}
	if _, err = tx.ExecContext(ctx, "UPDATE data_files SET path=? WHERE id='system'", filepath.Join(root, "system.duckdb")); err != nil {
		return err
	}
	if err = rebaseFiles(ctx, tx, stage, root, "data_files", "databases", m.Sums); err != nil {
		return err
	}
	for _, asset := range managedAssets {
		if err = rebaseFiles(ctx, tx, stage, root, asset.table, asset.dir, m.Sums); err != nil {
			return err
		}
	}
	if len(m.Sums) != 0 {
		return errors.New("存在未登记文件")
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	if _, err = db.ExecContext(ctx, "CHECKPOINT vault"); err != nil {
		return err
	}
	return db.Close()
}

func rebaseFiles(ctx context.Context, tx *sql.Tx, stage, root, table, dir string, sums map[string]string) error {
	q := "SELECT DISTINCT path,sha256 FROM " + table
	if table == "data_files" {
		q = "SELECT path,password FROM data_files WHERE kind='business'"
	}
	rows, err := tx.QueryContext(ctx, q)
	if err != nil {
		return err
	}
	defer rows.Close()
	paths := map[string]string{}
	for rows.Next() {
		var old, value string
		if err = rows.Scan(&old, &value); err != nil {
			return err
		}
		name := dir + "/" + filepath.Base(strings.ReplaceAll(old, "\\", "/"))
		if !packageEntry.MatchString(name) || sums[name] == "" {
			return errors.New("缺少登记文件")
		}
		if table == "data_files" {
			db, e := OpenEncrypted(ctx, filepath.Join(stage, name), value)
			if e != nil {
				return e
			}
			if e = db.Close(); e != nil {
				return e
			}
		} else if !strings.EqualFold(sums[name], value) {
			return errors.New("资源摘要不匹配")
		}
		delete(sums, name)
		paths[old] = filepath.Join(root, name)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if err = rows.Close(); err != nil {
		return err
	}
	for old, path := range paths {
		if _, err = tx.ExecContext(ctx, "UPDATE "+table+" SET path=? WHERE path=?", path, old); err != nil {
			return err
		}
	}
	return nil
}

// The data-directory lock is held and no catalog has been attached. Finish
// retiring every old component before publishing any new one. Both phases
// can resume after an interrupted rename without mixing old and new files.
func activatePackage(ctx context.Context, root string) error {
	stage := filepath.Join(root, readyDir)
	offline := filepath.Join(root, "restore.zip")
	folder := filepath.Join(root, "restore")
	if info, err := os.Lstat(folder); err == nil {
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return errors.New("恢复目录无效")
		}
		if _, err = os.Lstat(offline); !errors.Is(err, os.ErrNotExist) {
			return errors.New("restore 目录和 restore.zip 只能保留一个")
		}
		if _, err = os.Stat(stage); !errors.Is(err, os.ErrNotExist) {
			return errors.New("已有待恢复数据，请先移走 restore 目录")
		}
		if err = filepath.WalkDir(folder, func(path string, d fs.DirEntry, e error) error {
			if e != nil {
				return e
			}
			if d.Type()&os.ModeSymlink != 0 || (!d.IsDir() && !d.Type().IsRegular()) {
				return errors.New("恢复目录含特殊文件")
			}
			return nil
		}); err != nil {
			return err
		}
		source := os.DirFS(folder)
		m, e := readManifest(source)
		if e != nil {
			return e
		}
		if e = stageFiles(ctx, root, source, m); e != nil {
			return e
		}
		if e = os.Rename(folder, filepath.Join(root, ".imported-"+NewID())); e != nil {
			return e
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if info, err := os.Lstat(offline); err == nil {
		if !info.Mode().IsRegular() {
			return errors.New("恢复包路径无效")
		}
		if _, err = os.Stat(stage); err == nil {
			return errors.New("已有待恢复数据，请先移走 restore.zip")
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		} else {
			f, e := os.Open(offline)
			if e != nil {
				return e
			}
			e = preparePackage(ctx, root, f, info.Size())
			f.Close()
			if e != nil {
				return e
			}
		}
		if err = os.Remove(offline); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if _, err := os.Stat(stage); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	id, err := os.ReadFile(filepath.Join(stage, "generation"))
	if err != nil || !validExampleID(string(id)) {
		return errors.New("恢复标记无效")
	}
	previous := filepath.Join(root, ".previous-"+string(id))
	if err = os.MkdirAll(previous, 0700); err != nil {
		return err
	}
	marker := filepath.Join(stage, "retired")
	if _, err = os.Stat(marker); errors.Is(err, os.ErrNotExist) {
		for _, name := range []string{"system.duckdb.wal", "log.duckdb.wal", "attachments.duckdb.wal", "admin.credential", "test.credential", "results", "databases", "files", "screens", "updates", "system.duckdb", "log.duckdb", "attachments.duckdb", "startup.credential"} {
			if err = os.Rename(filepath.Join(root, name), filepath.Join(previous, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
		if err = os.WriteFile(marker, nil, 0600); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	for _, name := range []string{"databases", "files", "screens", "updates", "system.duckdb", "log.duckdb", "attachments.duckdb", "startup.credential"} {
		if err = os.Rename(filepath.Join(stage, name), filepath.Join(root, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	for _, name := range []string{"system.duckdb", "log.duckdb", "attachments.duckdb", "startup.credential"} {
		if err = requireRegularFile(filepath.Join(root, name)); err != nil {
			return err
		}
	}
	return os.RemoveAll(stage)
}
