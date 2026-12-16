package server_test

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"mime/multipart"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gogf/gf/v2/net/ghttp"
	"server/app"
)

func TestPortableDatabasePackage(t *testing.T) {
	ctx := screenTestContext(t)
	a, base, client := screenStartServer(t)
	token := screenLogin(t, client, base, "admin", screenAdminPassword).AccessToken
	const route = "/api/v1/data-files/package/"
	const imageID = "1234567890abcdef1234567890abcdef"
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
	resultDoc := httpJSON(t, client, "POST", base+"/api/v1/collaboration/document", token, map[string]any{"action": "create", "title": "图片备份", "content": "![图片](rd-image/" + imageID + ")", "images": map[string]string{imageID: png}}, 200)
	var doc app.CollaborationItem
	if err := json.Unmarshal(resultDoc.Data, &doc); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := a.DB.QueryRow("SELECT count(*) FROM collaboration_files WHERE item_id=?", doc.ID).Scan(&count); err != nil || count != 0 {
		t.Fatal("image leaked into system database", err)
	}

	screenJSON(t, client, "GET", base+route+"download", "", nil, nil, 401)
	var id string
	if err := a.DB.QueryRow("SELECT id FROM data_files WHERE kind='business' LIMIT 1").Scan(&id); err != nil {
		t.Fatal(err)
	}
	business, err := a.DatasetDB(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = business.DB.Exec("CREATE TABLE portability AS SELECT 4242 AS value"); err != nil {
		t.Fatal(err)
	}
	if _, err = a.DB.Exec("UPDATE users SET nickname='迁移验证' WHERE username='admin'"); err != nil {
		t.Fatal(err)
	}
	testPassword, err := app.InitialTestPassword(a.Config.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	readerToken := screenLogin(t, client, base, "test", testPassword).AccessToken
	screenJSON(t, client, "GET", base+route+"download", readerToken, nil, nil, 403)
	screenJSON(t, client, "POST", base+route+"restore", readerToken, nil, nil, 403)
	attachmentID := app.NewID()
	file := filepath.Join(a.Config.DataDir, "files", attachmentID+".bin")
	if err = os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		t.Fatal(err)
	}
	content := []byte("attachment")
	if os.Getenv("RIGHTDATA_LARGE_PACKAGE_TEST") == "1" {
		content = make([]byte, 45<<20)
	}
	if err = os.WriteFile(file, content, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = a.DB.Exec("INSERT INTO files(id,name,path,owner_id,size,sha256,media_type,created_at,updated_at) VALUES (?,'attachment',?,'system',?,?,'application/octet-stream',now(),now())", attachmentID, file, len(content), fmt.Sprintf("%x", sha256.Sum256(content))); err != nil {
		t.Fatal(err)
	}
	if _, err = a.DB.Exec("INSERT INTO data_files(id,name,kind,source_id,path,password,owner_id,created_at) VALUES ('skip-me','backup.duckdb','backup',?,?,'excluded-password','system',now())", id, filepath.Join(a.Config.DataDir, "databases", "snapshots", "skip-me.duckdb")); err != nil {
		t.Fatal(err)
	}
	client.Timeout = 2 * time.Minute
	result := screenDo(t, client, "GET", base+route+"download", token, nil, nil)
	if result.Status != 200 {
		t.Fatalf("export %d %.240s", result.Status, result.Body)
	}
	data := result.Body
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"manifest.json", "attachments.duckdb", "system.duckdb", "log.duckdb", "databases/" + id + ".duckdb", "数据库运维.xlsx"} {
		entry, e := z.Open(name)
		if e != nil {
			t.Fatal(e)
		}
		entry.Close()
	}
	for _, f := range z.File {
		if strings.Contains(f.Name, "snapshots") {
			t.Fatal("backup included")
		}
	}
	inventory, e := z.Open("数据库运维.xlsx")
	if e != nil {
		t.Fatal(e)
	}
	xlsx, e := io.ReadAll(inventory)
	inventory.Close()
	if e != nil {
		t.Fatal(e)
	}
	book, e := zip.NewReader(bytes.NewReader(xlsx), int64(len(xlsx)))
	if e != nil {
		t.Fatal(e)
	}
	sheet, e := book.Open("xl/worksheets/sheet1.xml")
	if e != nil {
		t.Fatal(e)
	}
	var cells struct {
		Rows []struct {
			Cells []string `xml:"c>is>t"`
		} `xml:"sheetData>row"`
	}
	if e = xml.NewDecoder(sheet).Decode(&cells); e != nil {
		t.Fatal(e)
	}
	sheet.Close()
	if len(cells.Rows) != 5 {
		t.Fatal("unexpected inventory row count")
	}
	var key string
	if e = a.DB.QueryRow("SELECT password FROM data_files WHERE id=?", id).Scan(&key); e != nil {
		t.Fatal(e)
	}
	found := false
	for _, row := range cells.Rows {
		if len(row.Cells) > 3 && row.Cells[3] == key {
			found = true
		}
	}
	if !found {
		t.Fatal("missing database password")
	}
	t.Logf("package %d bytes, %d entries", len(data), len(z.File))
	var cfg app.Config
	var srv *ghttp.Server
	{

		target, url, c := screenStartServer(t, func(s *ghttp.Server) { srv = s })
		cfg = target.Config
		auth := screenLogin(t, c, url, "admin", screenAdminPassword).AccessToken
		send := func(body []byte, status int) {
			var buf bytes.Buffer
			w := multipart.NewWriter(&buf)
			part, e := w.CreateFormFile("file", "restore.zip")
			if e != nil {
				t.Fatal(e)
			}
			part.Write(body)
			w.Close()
			r := screenDo(t, c, "POST", url+route+"restore", auth, map[string]string{"Content-Type": w.FormDataContentType()}, &buf)
			if r.Status != status {
				t.Fatalf("restore %d %.240s", r.Status, r.Body)
			}
		}
		send(data[:len(data)/2], 422)
		send(data, 200)
		send(data, 409)
		if _, e := os.Stat(filepath.Join(cfg.DataDir, ".restore-ready", "system.duckdb")); e != nil {
			t.Fatal(e)
		}
		srv.Shutdown()
		target.Close()
	}
	if t.Failed() {
		return
	}
	verify := func(cfg app.Config) {
		b, e := app.Open(ctx, cfg)
		if e != nil {
			t.Fatal(e)
		}
		defer b.Close()
		var saved []byte
		if e = b.DB.QueryRow("SELECT content FROM rdattachments.main.document_images WHERE item_id=? AND stage=?", doc.ID, "image:"+imageID).Scan(&saved); e != nil || base64.StdEncoding.EncodeToString(saved) != png {
			t.Fatal("document image missing after restore", e)
		}
		var n int
		if e = b.DB.QueryRow("SELECT count(*) FROM data_files WHERE kind='backup'").Scan(&n); e != nil || n != 0 {
			t.Fatal("backup entry retained")
		}
		if info, e := os.Stat(filepath.Join(cfg.DataDir, "files", attachmentID+".bin")); e != nil || info.Size() != int64(len(content)) {
			t.Fatal("attachment missing")
		}
		if e = b.DB.QueryRow("SELECT count(*) FROM sessions").Scan(&n); e != nil || n != 0 {
			t.Fatal("sessions", e, n)
		}
		auth, e := (&app.AuthController{App: b}).Login(ctx, &app.LoginReq{Username: "admin", Password: screenAdminPassword})
		if e != nil || auth.User.ID == "" {
			t.Fatal("login", e)
		}
		if e = b.DB.QueryRow("SELECT count(*) FROM users WHERE nickname='迁移验证'").Scan(&n); e != nil || n != 1 {
			t.Fatal("user", e, n)
		}
		d, e := b.DatasetDB(ctx, id)
		if e != nil {
			t.Fatal(e)
		}
		if e = d.DB.QueryRow("SELECT value FROM portability").Scan(&n); e != nil || n != 4242 {
			t.Fatal("business", e, n)
		}
		var path string
		if e = b.DB.QueryRow("SELECT path FROM screen_versions LIMIT 1").Scan(&path); e != nil {
			t.Fatal(e)
		}
		if _, e = os.Stat(path); e != nil || filepath.Dir(path) != filepath.Join(cfg.DataDir, "screens") {
			t.Fatal("screen", e)
		}
	}
	verify(cfg)
	t.Setenv("RIGHTDATA_MASTER_KEY", base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{17}, 32)))
	cfg.DataDir = screenRuntimeTempDir(t)
	if err = os.WriteFile(filepath.Join(cfg.DataDir, "restore.zip"), data, 0600); err != nil {
		t.Fatal(err)
	}
	verify(cfg)
	cfg.DataDir = screenRuntimeTempDir(t)
	for _, file := range z.File {
		if file.Name == "数据库运维.xlsx" {
			continue
		}
		path := filepath.Join(cfg.DataDir, "restore", file.Name)
		if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		reader, e := file.Open()
		if e != nil {
			t.Fatal(e)
		}
		content, e := io.ReadAll(reader)
		reader.Close()
		if e != nil {
			t.Fatal(e)
		}
		if e = os.WriteFile(path, content, 0600); e != nil {
			t.Fatal(e)
		}
	}
	verify(cfg)
	again, e := app.Open(ctx, cfg)
	if e != nil {
		t.Fatal(e)
	}
	if e = again.Close(); e != nil {
		t.Fatal(e)
	}
}
