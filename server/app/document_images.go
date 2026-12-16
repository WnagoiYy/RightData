package app

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"log"
	"regexp"
	"strings"
	"time"

	"github.com/gogf/gf/v2/frame/g"
)

// Older servers must reject an illustrated document rather than silently discard its files.
type DocumentSaveReq struct {
	g.Meta   `path:"/api/v1/collaboration/document" method:"post" tags:"协作事务" summary:"保存带图片的系统文档"`
	Action   string            `json:"action"`
	ID       string            `json:"id"`
	Version  int               `json:"version"`
	FolderID string            `json:"folderId"`
	Title    string            `json:"title" v:"length:0,200"`
	Content  string            `json:"content"`
	Images   map[string]string `json:"images"`
}

func (c *CollaborationController) SaveDocument(ctx context.Context, r *DocumentSaveReq) (*CollaborationItem, error) {
	if r.Action != "create" && r.Action != "edit" {
		return nil, Error(400, "invalid_document", "请选择新建或编辑文档")
	}
	return c.save(ctx, &CollaborationSaveReq{Kind: "knowledge", Action: r.Action, ID: r.ID, Version: r.Version, FolderID: r.FolderID, Title: r.Title, Content: r.Content}, r.Images)
}

var documentReference = regexp.MustCompile(`rd-image/([a-f0-9]{32})\b`)

func attachmentPassword(system string) string { return tokenHash("RightData/attachments/v1/" + system) }

const cleanupDocumentImages = `DELETE FROM rdattachments.main.document_images i WHERE (?='' OR i.item_id=?) AND NOT EXISTS
 (SELECT 1 FROM vault.main.collaboration c WHERE c.kind='knowledge' AND c.id=i.item_id AND contains(json_extract_string(c.body,'$.content'), 'rd-image/' || substr(i.stage,7)))`

func prepareAttachments(ctx context.Context, db *sql.DB, initialized bool) error {
	if !initialized {
		if _, err := db.ExecContext(ctx, "CREATE TABLE IF NOT EXISTS rdattachments.main.document_images(item_id VARCHAR,stage VARCHAR,content BLOB NOT NULL,PRIMARY KEY(item_id,stage))"); err != nil {
			return err
		}
	}
	// A restore must not silently accept a missing or incomplete image store.
	var missing bool
	err := db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM
 (SELECT id,unnest(regexp_extract_all(json_extract_string(body,'$.content'),'rd-image/([a-f0-9]{32})\b',1)) AS ref FROM collaboration WHERE kind='knowledge') docs
 WHERE NOT EXISTS (SELECT 1 FROM rdattachments.main.document_images i WHERE i.item_id=docs.id AND i.stage='image:'||docs.ref))`).Scan(&missing)
	if err != nil {
		return err
	}
	if missing {
		return Error(422, "missing_images", "附件库缺少文档图片")
	}
	_, err = db.ExecContext(ctx, cleanupDocumentImages, "", "")
	return err
}

func (a *App) pruneDocumentImages(id string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := a.DB.ExecContext(ctx, cleanupDocumentImages, id, id); err != nil {
		log.Printf("文档图片清理失败，下次启动重试: %v", err)
	}
}

// DuckDB only allows writes to one attached catalog per transaction. Publish
// new blobs first, then remove unreferenced blobs after the document transaction.
func (a *App) stageDocumentImages(ctx context.Context, item *CollaborationItem, uploads map[string]string) error {
	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	refs := map[string]bool{}
	for _, m := range documentReference.FindAllStringSubmatch(item.Content, -1) {
		refs[m[1]] = true
	}
	if len(refs) > 32 {
		return Error(400, "too_many_images", "每篇文档最多保存 32 张图片")
	}
	rows, err := tx.QueryContext(ctx, "SELECT stage,octet_length(content) FROM rdattachments.main.document_images WHERE item_id=? AND starts_with(stage,'image:')", item.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	var total int

	for rows.Next() {
		var stage string
		var size int
		if err = rows.Scan(&stage, &size); err != nil {
			return err
		}
		id := strings.TrimPrefix(stage, "image:")
		if refs[id] {
			total += size
			delete(refs, id)
		}
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if len(refs) != len(uploads) {
		return Error(400, "missing_image", "文档图片缺失，请重新插入")
	}
	for id, raw := range uploads {
		if !refs[id] {
			return Error(400, "invalid_image", "图片与文档引用不匹配")
		}
		data, e := base64.StdEncoding.DecodeString(raw)
		if e != nil || len(data) > 5<<20 {
			return Error(400, "invalid_image", "图片无效或超过 5 MB")
		}
		total += len(data)
		if total > 12<<20 {
			return Error(400, "images_too_large", "每篇文档的图片合计不能超过 12 MB")
		}
		cfg, format, e := image.DecodeConfig(bytes.NewReader(data))
		if e != nil || (format != "png" && format != "jpeg" && format != "gif") || cfg.Width < 1 || cfg.Height < 1 || int64(cfg.Width)*int64(cfg.Height) > 32000000 {
			return Error(400, "invalid_image", "请使用不超过 3200 万像素的 PNG、JPEG 或 GIF 图片")
		}
		if _, err = tx.ExecContext(ctx, "INSERT INTO rdattachments.main.document_images(item_id,stage,content) VALUES (?,?,?)", item.ID, "image:"+id, data); err != nil {
			return err
		}
	}
	return tx.Commit()
}
