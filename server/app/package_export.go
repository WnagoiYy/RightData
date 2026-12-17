package app

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/gogf/gf/v2/net/ghttp"
)

const (
	packageDownload = "/api/v1/data-files/package/download"
	packageRestore  = "/api/v1/data-files/package/restore"
	packageLimit    = 8 << 30
	inventoryName   = "数据库运维.xlsx"
)

type packageManifest struct {
	Version string            `json:"version"`
	System  string            `json:"systemPassword"`
	Log     string            `json:"logPassword"`
	Sums    map[string]string `json:"sha256"`
}

var managedAssets = []struct{ table, dir string }{
	{"files", "files"}, {"screen_versions", "screens"}, {"client_updates", "updates"},
}

func (a *App) transferPackage(r *ghttp.Request) {
	if (r.URL.Path != packageDownload || r.Method != http.MethodGet) && (r.URL.Path != packageRestore || r.Method != http.MethodPost) {
		r.Response.WriteStatus(404)
		return
	}
	ctx := r.Context()
	user, err := RequirePage(ctx, "datasets.manage", "databases")
	if err != nil || !HasPermission(user, "*") {
		writeError(r, Error(403, "forbidden", "仅管理员可迁移全部数据库"))
		return
	}
	if !a.transferMu.TryLock() {
		writeError(r, Error(409, "transfer_busy", "已有迁移任务正在执行"))
		return
	}
	defer a.transferMu.Unlock()
	// Only these authenticated transfers may exceed normal request deadlines.
	rc := http.NewResponseController(r.Response.RawWriter())
	_ = rc.SetWriteDeadline(time.Now().Add(time.Hour))
	if r.URL.Path == packageRestore {
		_ = rc.SetReadDeadline(time.Now().Add(time.Hour))
		if err = a.receivePackage(r); err != nil {
			writeError(r, safePublicError(err, "恢复包校验失败，请检查文件和剩余空间"))
			return
		}
		r.Response.WriteJson(Envelope{"ok", "", map[string]bool{"restartRequired": true}, RequestID(ctx)})
		return
	}
	f, err := os.CreateTemp(a.Config.DataDir, ".export-*.zip")
	if err != nil {
		writeError(r, err)
		return
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if err = a.writePackage(ctx, f); err != nil {
		writeError(r, safePublicError(err, "导出失败，请检查数据库和剩余空间"))
		return
	}
	info, err := f.Stat()
	if err != nil || info.Size() > packageLimit {
		writeError(r, Error(413, "package_size", "恢复包超过 8 GiB"))
		return
	}
	if err = f.Close(); err != nil {
		writeError(r, err)
		return
	}
	r.Response.ServeFileDownload(f.Name(), "RightData.zip")
}

func (a *App) writePackage(ctx context.Context, out io.Writer) error {
	// Block changes only while creating the local snapshot, never for the download.
	a.snapshotMu.Lock()
	defer a.snapshotMu.Unlock()
	a.taskMu.Lock()
	busy := len(a.tasks) != 0
	a.taskMu.Unlock()
	if busy {
		return Error(409, "jobs_active", "请等待后台任务结束后再导出")
	}
	if err := ensurePrivateDir(a.snapshotsDir()); err != nil {
		return err
	}
	rows, err := a.DB.QueryContext(ctx, "SELECT id FROM data_files WHERE kind IN ('system','business') ORDER BY created_at,id")
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	m := packageManifest{schemaVersion, a.systemPassword, a.logPassword, map[string]string{}}
	z := zip.NewWriter(out)
	records := make([]dataFileRecord, 0, len(ids)+1)
	for _, id := range ids {
		record, err := a.dataFile(ctx, id)
		if err != nil {
			return err
		}
		records = append(records, record)
	}
	records = append(records, dataFileRecord{DataFile: DataFile{ID: "log", Name: "log.duckdb", Kind: "log", OwnerID: "system"}, Password: a.logPassword})
	records = append(records, dataFileRecord{DataFile: DataFile{ID: "attachments", Name: "attachments.duckdb", Kind: "attachments", OwnerID: "system"}, Password: attachmentPassword(a.systemPassword)})
	for i := range records {
		if err = a.packCatalog(ctx, z, &m, &records[i]); err != nil {
			return err
		}
	}
	for _, asset := range managedAssets {
		rows, e := a.DB.QueryContext(ctx, "SELECT DISTINCT path,sha256 FROM "+asset.table)
		if e != nil {
			return e
		}
		for rows.Next() {
			var path, sum string
			if e = rows.Scan(&path, &sum); e != nil {
				break
			}
			name := asset.dir + "/" + filepath.Base(path)
			if filepath.Join(a.Config.DataDir, filepath.FromSlash(name)) != path || !packageEntry.MatchString(name) {
				e = errors.New("资源路径无效")
				break
			}
			if e = m.add(z, name, path); e != nil {
				break
			}
			if !strings.EqualFold(sum, m.Sums[name]) {
				e = errors.New("资源校验失败")
				break
			}
		}
		rows.Close()
		if e != nil {
			return e
		}
		if e = rows.Err(); e != nil {
			return e
		}
	}
	w, err := z.CreateHeader(&zip.FileHeader{Name: inventoryName, Method: zip.Store})
	if err != nil {
		return err
	}
	if err = writeInventory(w, records); err != nil {
		return err
	}
	w, err = z.CreateHeader(&zip.FileHeader{Name: "manifest.json", Method: zip.Store})
	if err != nil {
		return err
	}
	if err = json.NewEncoder(w).Encode(m); err != nil {
		return err
	}
	return z.Close()
}

func (a *App) packCatalog(ctx context.Context, z *zip.Writer, m *packageManifest, record *dataFileRecord) error {
	source := a.DB
	catalog, name := "vault", "system.duckdb"
	var business *Database
	if record.Kind == "attachments" {
		catalog, name = "rdattachments", "attachments.duckdb"
	} else if record.Kind == "log" {
		catalog, name = "rdlog", "log.duckdb"
	} else if record.Kind == "business" {
		if err := requireRegularFile(record.Path); err != nil {
			return err
		}
		db, err := a.DatasetDB(ctx, record.ID)
		if err != nil {
			return err
		}
		business = db
		source = db.DB
		catalog = db.Catalog
		name = "databases/" + filepath.Base(record.Path)
	}
	if !packageEntry.MatchString(name) {
		return errors.New("无效的数据库文件名")
	}
	id := NewID()
	path := filepath.Join(a.snapshotsDir(), id+".duckdb")
	if business != nil {
		path = filepath.Join(a.sqlStage(), id+".duckdb")
	}
	defer os.Remove(path)
	defer os.Remove(path + ".wal")
	if business != nil {
		business.Mu.Lock()
		defer business.Mu.Unlock()
	}
	if err := copyEncryptedCatalog(ctx, source, path, record.Password, id, catalog); err != nil {
		return err
	}
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	record.Size = info.Size()
	record.Path = name
	return m.add(z, name, path)
}

func (m *packageManifest) add(z *zip.Writer, name, path string) error {
	if err := requireRegularFile(path); err != nil {
		return err
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	w, err := z.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
	if err != nil {
		return err
	}
	h := sha256.New()
	if _, err = io.Copy(io.MultiWriter(w, h), f); err != nil {
		return err
	}
	m.Sums[name] = hex.EncodeToString(h.Sum(nil))
	return nil
}
