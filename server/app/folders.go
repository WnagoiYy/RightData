package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"github.com/gogf/gf/v2/frame/g"
	"strings"
	"time"
)

type FolderController struct{ App *App }
type FolderQuery struct {
	g.Meta `path:"/api/v1/folders" method:"get" tags:"资源目录"`
	Kind   string `json:"kind" in:"query"`
	Parent string `json:"parent" in:"query"`
	Scope  string `json:"scope" in:"query"`
	Search string `json:"search" in:"query"`
	Tag    string `json:"tag" in:"query"`
	Rating int    `json:"rating" in:"query"`
	Page   int    `json:"page" in:"query"`
	Size   int    `json:"size" in:"query"`
}
type Folder struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Parent string `json:"parent"`
	Owner  string `json:"ownerId"`
}
type FolderPage struct {
	Path     []Folder         `json:"path"`
	Children []Folder         `json:"children"`
	Items    []map[string]any `json:"items"`
	Total    int              `json:"total"`
	Tags     []string         `json:"tags,omitempty"`
}
type FolderAction struct {
	g.Meta `path:"/api/v1/folders" method:"post" tags:"资源目录"`
	Kind   string   `json:"kind"`
	Action string   `json:"action"`
	ID     string   `json:"id"`
	Name   string   `json:"name"`
	Parent string   `json:"parent"`
	IDs    []string `json:"ids"`
}
type folderDB interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func folderPath(ctx context.Context, db folderDB, kind, id string) ([]Folder, error) {
	path := []Folder{}
	for id != "" {
		var f Folder
		err := db.QueryRowContext(ctx, "SELECT id,name,parent_id,owner_id FROM resource_folders WHERE kind=? AND id=?", kind, id).Scan(&f.ID, &f.Name, &f.Parent, &f.Owner)
		if err == sql.ErrNoRows {
			return nil, Error(404, "folder_missing", "目录已不存在")
		}
		if err != nil {
			return nil, err
		}
		if len(path) >= 64 {
			return nil, Error(400, "folder_depth", "目录层级过深")
		}
		path = append(path, f)
		id = f.Parent
	}
	for i, j := 0, len(path)-1; i < j; i, j = i+1, j-1 {
		path[i], path[j] = path[j], path[i]
	}
	return path, nil
}

func folderAccess(ctx context.Context, kind string) (*User, string, error) {
	switch kind {
	case "knowledge":
		u, e := collaborationUser(ctx, kind)
		return u, "collaboration", e
	case "files":
		u, e := RequirePage(ctx, "files.read", "files")
		return u, "files", e
	case "online-links":
		u, e := RequirePage(ctx, "resources.read", "online-links")
		return u, "online_links", e
	}
	return nil, "", Error(400, "folder_kind", "资源类型无效")
}

// Only trusted table names returned by folderAccess enter SQL.
func resourceRestriction(kind string, u *User, write bool) (string, []any) {
	switch kind {
	case "knowledge":
		return " AND kind='knowledge'", nil
	case "files":
		if !HasPermission(u, "system.manage") {
			return " AND media_type<>? AND owner_id=?", []any{importCSVMediaType, u.ID}
		}
		return " AND media_type<>?", []any{importCSVMediaType}
	case "online-links":
		if write && !HasPermission(u, "*") {
			return " AND owner_id=?", []any{u.ID}
		}
	}
	return "", nil
}

func (c *FolderController) Browse(ctx context.Context, r *FolderQuery) (*FolderPage, error) {
	u, table, err := folderAccess(ctx, r.Kind)
	if err != nil {
		return nil, err
	}
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	out := &FolderPage{Items: []map[string]any{}, Children: []Folder{}}
	out.Path, err = folderPath(ctx, tx, r.Kind, r.Parent)
	if err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(ctx, "SELECT id,name,parent_id,owner_id FROM resource_folders WHERE kind=? AND parent_id=? ORDER BY lower(name),id", r.Kind, r.Parent)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var f Folder
		if err = rows.Scan(&f.ID, &f.Name, &f.Parent, &f.Owner); err != nil {
			rows.Close()
			return nil, err
		}
		out.Children = append(out.Children, f)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if r.Scope == "tree" {
		return out, nil
	}
	if r.Size != 20 && r.Size != 100 && r.Size != 200 {
		r.Size = 50
	}
	if r.Page < 1 || r.Page > 10000000 {
		r.Page = 1
	}
	name, extra, filter := "name", "json_object('size',size,'mediaType',media_type)", ""
	var filterArgs []any
	switch r.Kind {
	case "online-links":
		extra = "json_object('url',url,'passwordConfigured',password<>'','tags',CAST(tags_json AS JSON),'rating',rating,'version',version,'createdAt',created_at)"
		if r.Tag != "" {
			filter += " AND list_contains(CAST(tags_json AS VARCHAR[]),?)"
			filterArgs = append(filterArgs, r.Tag)
		}
		if r.Rating > 0 {
			filter += " AND rating=?"
			filterArgs = append(filterArgs, r.Rating)
		}
		tags, e := tx.QueryContext(ctx, "SELECT DISTINCT unnest(CAST(tags_json AS VARCHAR[])) AS tag FROM online_links ORDER BY tag")
		if e != nil {
			return nil, e
		}
		for tags.Next() {
			var tag string
			if e = tags.Scan(&tag); e != nil {
				tags.Close()
				return nil, e
			}
			out.Tags = append(out.Tags, tag)
		}
		if e = tags.Err(); e != nil {
			return nil, e
		}
	case "knowledge":
		name = "json_extract_string(body,'$.title')"
		extra = "json_object('title'," + name + ",'owner',owner_id,'version',version)"
	}
	restriction, args := resourceRestriction(r.Kind, u, false)
	args = append(args, filterArgs...)
	legacyCategory := "NULL"
	if r.Kind == "knowledge" {
		// Only legacy documents without a folder reference use the original category.
		legacyCategory = "CASE WHEN folder_id IS NULL THEN nullif(json_extract_string(body,'$.category'),'') END"
	}
	sqlText := `WITH RECURSIVE subtree(id) AS (SELECT CAST(? AS VARCHAR) UNION ALL SELECT f.id FROM resource_folders f JOIN subtree s ON f.parent_id=s.id WHERE f.kind=?),
 entries AS (SELECT id,` + name + ` AS entry_name,coalesce(folder_id,'') AS folder_id,owner_id,updated_at,false AS directory,` + extra + ` AS details,` + legacyCategory + ` AS legacy_category FROM ` + table + " WHERE true" + restriction + filter
	args = append([]any{r.Parent, r.Kind}, args...)
	if r.Scope == "" && filter == "" {
		sqlText += " UNION ALL SELECT id,name,parent_id,owner_id,updated_at,true,json_object(),NULL FROM resource_folders WHERE kind=?"
		args = append(args, r.Kind)
	}
	sqlText += `) SELECT e.id,e.entry_name,e.folder_id,e.owner_id,e.updated_at,e.directory,CAST(e.details AS VARCHAR),
 coalesce(nullif(u.nickname,''),u.username,''),coalesce(p.name,e.legacy_category,'根目录'),count(*) OVER()
 FROM entries e LEFT JOIN users u ON u.id=e.owner_id LEFT JOIN resource_folders p ON p.id=e.folder_id`
	order := "e.directory DESC,CASE WHEN e.directory THEN lower(e.entry_name) END,e.updated_at DESC,e.id"
	if r.Scope == "recent" {
		sqlText += " JOIN resource_recent recent ON recent.item_id=e.id AND recent.user_id=? AND recent.kind=?"
		args = append(args, u.ID, r.Kind)
		order = "recent.opened_at DESC,e.id"
	}
	sqlText += " WHERE true"
	search := strings.TrimSpace(r.Search)
	switch r.Scope {
	case "mine":
		sqlText += " AND e.owner_id=?"
		args = append(args, u.ID)
	case "all", "recent":
	default:
		if search != "" || filter != "" {
			if r.Parent != "" {
				sqlText += " AND e.folder_id IN (SELECT id FROM subtree)"
			}
		} else {
			sqlText += " AND e.folder_id=?"
			args = append(args, r.Parent)
		}
	}
	if search != "" {
		sqlText += " AND contains(lower(concat_ws(' ',e.entry_name,u.nickname,u.username,json_extract_string(e.details,'$.url'),json_extract_string(e.details,'$.tags'))),lower(?))"
		args = append(args, search)
	}
	sqlText += " ORDER BY " + order + " LIMIT ? OFFSET ?"
	args = append(args, r.Size, (r.Page-1)*r.Size)
	rows, err = tx.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, n, parent, owner, raw, creator, location string
		var updated time.Time
		var dir bool
		if err = rows.Scan(&id, &n, &parent, &owner, &updated, &dir, &raw, &creator, &location, &out.Total); err != nil {
			return nil, err
		}
		var item map[string]any
		if err = json.Unmarshal([]byte(raw), &item); err != nil {
			return nil, err
		}
		item["id"], item["name"], item["folderId"], item["ownerId"], item["updatedAt"], item["directory"], item["ownerName"], item["location"] = id, n, parent, owner, updated, dir, creator, location
		out.Items = append(out.Items, item)
	}
	return out, rows.Err()
}

func (c *FolderController) Change(ctx context.Context, r *FolderAction) (*Folder, error) {
	u, table, err := folderAccess(ctx, r.Kind)
	if err != nil {
		return nil, err
	}
	denied := Error(403, "folder_denied", "无权管理该资源")
	invalid := Error(400, "folder_invalid", "请检查目录名称和操作对象")
	if r.Kind == "files" && r.Action != "recent" && !HasPermission(u, "files.write") {
		return nil, denied
	}
	c.App.folderMu.Lock()
	defer c.App.folderMu.Unlock()
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	path, err := folderPath(ctx, tx, r.Kind, r.Parent)
	if err != nil {
		return nil, err
	}
	f := Folder{ID: r.ID, Name: strings.TrimSpace(r.Name), Parent: r.Parent, Owner: u.ID}
	if r.Action == "rename" || r.Action == "delete" || r.Action == "moveFolder" {
		current, e := folderPath(ctx, tx, r.Kind, r.ID)
		if e != nil {
			return nil, e
		}
		if len(current) == 0 {
			return nil, invalid
		}
		f = current[len(current)-1]
		if f.Owner != u.ID && !HasPermission(u, "*") {
			return nil, denied
		}
		if r.Action == "rename" {
			f.Name = strings.TrimSpace(r.Name)
		}
		if r.Action == "moveFolder" {
			for _, ancestor := range path {
				if ancestor.ID == r.ID {
					return nil, Error(400, "folder_cycle", "不能移动到自身或子目录")
				}
			}
			var depth int
			if err = tx.QueryRowContext(ctx, `WITH RECURSIVE descendants(id,d) AS (SELECT CAST(? AS VARCHAR),1 UNION ALL SELECT f.id,d+1 FROM resource_folders f JOIN descendants s ON f.parent_id=s.id) SELECT max(d) FROM descendants`, r.ID).Scan(&depth); err != nil {
				return nil, err
			}
			if len(path)+depth > 64 {
				return nil, invalid
			}
			f.Parent = r.Parent
		}
	}
	if r.Action == "create" || r.Action == "rename" || r.Action == "moveFolder" {
		if f.Name == "" || len([]rune(f.Name)) > 100 || strings.ContainsAny(f.Name, "/\\\r\n") || len(path) >= 64 {
			return nil, invalid
		}
		var exists bool
		if err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM resource_folders WHERE kind=? AND parent_id=? AND lower(name)=lower(?) AND id<>?)", r.Kind, f.Parent, f.Name, f.ID).Scan(&exists); err != nil {
			return nil, err
		}
		if exists {
			return nil, Error(409, "folder_duplicate", "当前目录已有同名文件夹")
		}
	}
	switch r.Action {
	case "create":
		f.ID = NewID()
		_, err = tx.ExecContext(ctx, "INSERT INTO resource_folders(id,kind,parent_id,name,owner_id) VALUES(?,?,?,?,?)", f.ID, r.Kind, f.Parent, f.Name, u.ID)
	case "rename", "moveFolder":
		_, err = tx.ExecContext(ctx, "UPDATE resource_folders SET parent_id=?,name=?,updated_at=now() WHERE id=?", f.Parent, f.Name, f.ID)
	case "delete":
		var occupied bool
		if err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM resource_folders WHERE parent_id=?) OR EXISTS(SELECT 1 FROM "+table+" WHERE folder_id=?)", f.ID, f.ID).Scan(&occupied); err != nil {
			return nil, err
		}
		if occupied {
			return nil, Error(409, "folder_not_empty", "请先移出目录中的文件夹和资源")
		}
		_, err = tx.ExecContext(ctx, "DELETE FROM resource_folders WHERE id=?", f.ID)
	case "move", "recent":
		if r.Action == "recent" {
			r.IDs = []string{r.ID}
		}
		if len(r.IDs) == 0 || len(r.IDs) > 200 {
			return nil, invalid
		}
		restriction, args := resourceRestriction(r.Kind, u, true)
		if r.Action == "move" && r.Kind == "knowledge" && !HasPermission(u, "*") {
			restriction += " AND owner_id=?"
			args = append(args, u.ID)
		}
		ids, _ := json.Marshal(r.IDs)
		where := " WHERE id IN (SELECT unnest(CAST(CAST(? AS JSON) AS VARCHAR[])))" + restriction
		args = append([]any{string(ids)}, args...)
		var count int
		if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM "+table+where, args...).Scan(&count); err != nil {
			return nil, err
		}
		if count != len(r.IDs) {
			return nil, denied
		}
		if r.Action == "recent" {
			_, err = tx.ExecContext(ctx, "INSERT INTO resource_recent VALUES(?,?,?,now()) ON CONFLICT(user_id,kind,item_id) DO UPDATE SET opened_at=excluded.opened_at", u.ID, r.Kind, r.ID)
		} else {
			_, err = tx.ExecContext(ctx, "UPDATE "+table+" SET folder_id=?"+where, append([]any{r.Parent}, args...)...)
		}
	default:
		return nil, invalid
	}
	if err != nil {
		return nil, err
	}
	return &f, tx.Commit()
}
