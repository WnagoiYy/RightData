package app

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gogf/gf/v2/frame/g"
)

const collaborationSchema = `CREATE TABLE IF NOT EXISTS collaboration (
 id VARCHAR PRIMARY KEY,kind VARCHAR NOT NULL,owner_id VARCHAR NOT NULL,
 menu_id VARCHAR NOT NULL,status VARCHAR NOT NULL,body VARCHAR NOT NULL,
 version BIGINT NOT NULL,updated_at TIMESTAMP NOT NULL,folder_id VARCHAR DEFAULT '')`
const collaborationAttachments = `CREATE TABLE IF NOT EXISTS collaboration_files (
 item_id VARCHAR,stage VARCHAR,content BLOB NOT NULL,PRIMARY KEY(item_id,stage))`
const readApprovedMenus = `SELECT owner_id,menu_id FROM collaboration
 WHERE kind='menu-requests' AND status='approved' AND (?='' OR owner_id=?) ORDER BY menu_id`

type CollaborationController struct{ App *App }
type CollaborationListReq struct {
	PeopleOnly bool `json:"peopleOnly" in:"query"`
	g.Meta     `path:"/api/v1/collaboration" method:"get" tags:"协作事务" summary:"读取协作记录"`
	Kind       string `json:"kind" in:"query"`
	ID         string `json:"id" in:"query"`
}
type CollaborationItem struct {
	ID         string    `json:"id"`
	Title      string    `json:"title"`
	Content    string    `json:"content,omitempty"`
	Category   string    `json:"category,omitempty"`
	Owner      string    `json:"owner"`
	Reviewer   string    `json:"reviewer,omitempty"`
	Assignee   string    `json:"assignee,omitempty"`
	Due        string    `json:"due,omitempty"`
	File       string    `json:"file,omitempty"`
	ResultFile string    `json:"resultFile,omitempty"`
	Review     string    `json:"review,omitempty"`
	Result     string    `json:"result,omitempty"`
	ReviewedAt string    `json:"reviewedAt,omitempty"`
	FinishedAt string    `json:"finishedAt,omitempty"`
	Resolution string    `json:"resolution,omitempty"`
	Menu       string    `json:"menu,omitempty"`
	Status     string    `json:"status"`
	CreatedAt  time.Time `json:"createdAt"`
	UpdatedAt  time.Time `json:"updatedAt"`
	Version    int       `json:"version"`
}
type RequestableMenu struct {
	ConfigID  string    `json:"configId"`
	ParentID  string    `json:"parentId"`
	Directory bool      `json:"directory"`
	System    bool      `json:"system"`
	Order     int       `json:"order"`
	OwnerID   string    `json:"ownerId"`
	Version   int64     `json:"version"`
	UpdatedAt time.Time `json:"updatedAt"`
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Granted   bool      `json:"granted"`
	Disabled  bool      `json:"disabled"`
}
type CollaborationListRes struct {
	Accounts map[string]string    `json:"accounts,omitempty"`
	Policy   *CollaborationPolicy `json:"policy,omitempty"`
	Items    []CollaborationItem  `json:"items"`
	Eligible []string             `json:"eligible,omitempty"`
	People   map[string]string    `json:"people,omitempty"`
	Menus    []RequestableMenu    `json:"menus,omitempty"`
	Admin    bool                 `json:"admin"`
}

func collaborationUser(ctx context.Context, kind string) (*User, error) {
	u := CurrentUser(ctx)
	switch kind {
	case "knowledge", "tasks", "feedback", "menu-requests":
		if HasPage(u, kind) {
			return u, nil
		}
	}
	return nil, Error(403, "forbidden", "没有该协作菜单的权限")
}
func canSeeItem(u *User, kind string, item CollaborationItem) bool {
	return kind == "knowledge" || HasPermission(u, "*") || item.Owner == u.ID || item.Reviewer == u.ID || item.Assignee == u.ID
}
func requestableMenus(u *User, records map[string]menuRecord) []RequestableMenu {
	var list []RequestableMenu
	for id, m := range records {
		if m.Page == "resource-series" || m.Page == "collaboration-settings" || m.Page == "" && m.ResourceID == "" || !menuNavigationVisible(id, records) || m.Page == "agent" {
			continue
		}
		entry := RequestableMenu{ConfigID: id, ID: id, Name: m.Name, Disabled: !enabledMenuPath(id, records)}
		if m.System {
			entry.Granted = systemMenuAccessible(u, id, records)
		} else {
			entry.ID = "menu:" + id
			entry.Granted = HasPermission(u, "resources.read") && menuAccessible(u, id, records)
		}
		for parent := m.ParentID; parent != ""; parent = records[parent].ParentID {
			if entry.Disabled {
				break
			}
			entry.Name = records[parent].Name + " / " + entry.Name
		}
		list = append(list, entry)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Name < list[j].Name })
	return list
}

// Keep the grant ID and the original application title independent of the display tree.
func (a *App) applicationMenuTree(ctx context.Context, u *User) ([]RequestableMenu, error) {
	rows, err := a.DB.QueryContext(ctx, "SELECT id,name,body,owner_id,version,updated_at FROM configs WHERE kind='menu'")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	records := map[string]menuRecord{}
	metadata := map[string]RequestableMenu{}
	for rows.Next() {
		var entry RequestableMenu
		var raw string
		if err = rows.Scan(&entry.ConfigID, &entry.Name, &raw, &entry.OwnerID, &entry.Version, &entry.UpdatedAt); err != nil {
			return nil, err
		}
		policy, parseErr := parseMenuPolicy(json.RawMessage(raw))
		if parseErr != nil {
			continue
		}
		records[entry.ConfigID] = menuRecord{ID: entry.ConfigID, Name: entry.Name, MenuPolicy: policy}
		entry.ParentID, entry.System, entry.Order = policy.ParentID, policy.System, policy.Order
		entry.Directory = policy.Page == "" && policy.ResourceID == ""
		metadata[entry.ConfigID] = entry
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	list := make([]RequestableMenu, 0, len(records))
	for id, entry := range metadata {
		if entry.Directory && menuNavigationVisible(id, records) {
			entry.ID = id
			list = append(list, entry)
		}
	}
	for _, grant := range requestableMenus(u, records) {
		entry := metadata[grant.ConfigID]
		entry.ID, entry.Disabled, entry.Granted = grant.ID, grant.Disabled, grant.Granted
		list = append(list, entry)
	}
	return list, nil
}

func (c *CollaborationController) List(ctx context.Context, r *CollaborationListReq) (*CollaborationListRes, error) {
	u, err := collaborationUser(ctx, r.Kind)
	if err != nil {
		return nil, err
	}
	out := &CollaborationListRes{Items: []CollaborationItem{}, Admin: HasPermission(u, "*")}
	if r.Kind == "menu-requests" {
		out.Menus, err = c.App.applicationMenuTree(ctx, u)
		if err != nil {
			return nil, err
		}
	}
	if r.ID == "" {
		out.People = map[string]string{}
		if r.Kind == "menu-requests" && out.Admin {
			out.Accounts = map[string]string{}
		}
		rows, err := c.App.listUsers.QueryContext(ctx)
		if err != nil {
			return nil, err
		}
		var users []*User
		var revision string
		for rows.Next() {
			candidate, err := scanUser(rows, &revision)
			if err != nil {
				rows.Close()
				return nil, err
			}
			name := candidate.DisplayName
			if name == "" {
				name = candidate.Username
			}
			out.People[candidate.ID] = name
			if !candidate.Disabled {
				users = append(users, candidate)
				if out.Accounts != nil && candidate.ID != u.ID {
					out.Accounts[candidate.ID] = candidate.Username
				}
			}
		}
		if err = rows.Err(); err != nil {
			return nil, err
		}
		rows.Close()
		if r.Kind != "menu-requests" {
			if err = c.App.resolveVersionedGrants(ctx, revision, users, ""); err != nil {
				return nil, err
			}
			for _, candidate := range users {
				if HasPage(candidate, r.Kind) {
					out.Eligible = append(out.Eligible, candidate.ID)
				}
			}
		}
	}
	if r.ID == "" && (r.Kind == "tasks" || r.Kind == "feedback") {
		p, e := readPolicy(ctx, c.App.DB, r.Kind)
		if e != nil {
			return nil, e
		}
		p.filter(out.Eligible)
		out.Policy = &p
	}
	if r.PeopleOnly {
		return out, nil
	}
	projection := "body"
	if r.Kind == "knowledge" && r.ID == "" {
		projection = "CAST(json_merge_patch(body,'{\"content\":null}') AS VARCHAR)"
	}
	rows, err := c.App.DB.QueryContext(ctx, "SELECT "+projection+" FROM collaboration WHERE kind=? AND (?='' OR id=?) ORDER BY updated_at DESC,id", r.Kind, r.ID, r.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var body string
		var item CollaborationItem
		if err = rows.Scan(&body); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(body), &item); err != nil {
			return nil, err
		}
		if canSeeItem(u, r.Kind, item) {
			out.Items = append(out.Items, item)
		}
	}
	return out, rows.Err()
}

type CollaborationSaveReq struct {
	FolderID string `json:"folderId"`
	g.Meta   `path:"/api/v1/collaboration" method:"post" tags:"协作事务" summary:"提交协作操作"`
	Kind     string `json:"kind"`
	Action   string `json:"action"`
	ID       string `json:"id"`
	Version  int    `json:"version"`
	Title    string `json:"title" v:"length:0,200"`
	Content  string `json:"content"`
	Category string `json:"category" v:"length:0,80"`
	Reviewer string `json:"reviewer"`
	Assignee string `json:"assignee"`
	Due      string `json:"due"`
	File     string `json:"file" v:"length:0,180"`
	Data     string `json:"data"`
	Note     string `json:"note" v:"length:0,10000"`
	Menu     string `json:"menu"`
}

func (c *CollaborationController) Save(ctx context.Context, r *CollaborationSaveReq) (*CollaborationItem, error) {
	return c.save(ctx, r, nil)
}

func (c *CollaborationController) save(ctx context.Context, r *CollaborationSaveReq, images map[string]string) (*CollaborationItem, error) {
	u, err := collaborationUser(ctx, r.Kind)
	if err != nil {
		return nil, err
	}
	denied := Error(403, "forbidden", "没有此操作权限")
	invalid := Error(400, "invalid_collaboration", "请检查填写内容和操作状态")
	conflict := Error(409, "conflict", "记录已更新，请刷新后重试")
	if len(r.Content) > 1024*1024 || len(r.Data) > 8*1024*1024 {
		return nil, Error(413, "too_large", "正文或附件过大")
	}
	if r.Kind == "knowledge" {
		c.App.folderMu.Lock()
		defer c.App.folderMu.Unlock()
	}
	if r.Kind == "menu-requests" || r.Kind == "tasks" || r.Kind == "feedback" {
		c.App.authMu.Lock()
		defer c.App.authMu.Unlock()
	}
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := time.Now().UTC()
	var item CollaborationItem
	create := r.Action == "create"
	if create {
		if r.ID != "" || r.Version != 0 {
			return nil, invalid
		}
		item = CollaborationItem{ID: NewID(), Owner: u.ID, CreatedAt: now, Status: "pending", Title: strings.TrimSpace(r.Title), Content: r.Content}
	} else {
		var raw string
		err = tx.QueryRowContext(ctx, "SELECT body FROM collaboration WHERE id=? AND kind=?", r.ID, r.Kind).Scan(&raw)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Error(404, "not_found", "记录不存在")
		}
		if err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(raw), &item); err != nil {
			return nil, err
		}
		if !canSeeItem(u, r.Kind, item) {
			return nil, denied
		}
		if item.Version != r.Version {
			return nil, conflict
		}
	}
	person := func(id string) bool {
		if id == "" {
			return false
		}
		candidate, err := scanUser(tx.StmtContext(ctx, c.App.userByID).QueryRowContext(ctx, id))
		return err == nil && !candidate.Disabled && resolveUserRolesWith(ctx, tx, candidate) == nil && HasPage(candidate, r.Kind)
	}
	note := strings.TrimSpace(r.Note)
	admin := HasPermission(u, "*")
	switch r.Kind {
	case "knowledge":
		if item.Owner != u.ID {
			return nil, denied
		}
		switch r.Action {
		case "create", "edit":
			item.Status = "published"
			if create {
				if _, err = folderPath(ctx, tx, r.Kind, r.FolderID); err != nil {
					return nil, err
				}
				// Older clients still create documents by category.
				if category := strings.TrimSpace(r.Category); category != "" && r.FolderID == "" {
					if _, err = tx.ExecContext(ctx, "INSERT INTO resource_folders(id,kind,parent_id,name,owner_id) VALUES(?, 'knowledge','',?,?) ON CONFLICT DO NOTHING", NewID(), category, u.ID); err != nil {
						return nil, err
					}
					if err = tx.QueryRowContext(ctx, "SELECT id FROM resource_folders WHERE kind='knowledge' AND parent_id='' AND name=?", category).Scan(&r.FolderID); err != nil {
						return nil, err
					}
					item.Category = category
				}
			}
			item.Title = strings.TrimSpace(r.Title)
			item.Content = r.Content
			if item.Title == "" || strings.TrimSpace(item.Content) == "" {
				return nil, invalid
			}
			if len(images) > 0 || strings.Contains(item.Content, "rd-image/") || !create {
				defer c.App.pruneDocumentImages(item.ID)
				if err = c.App.stageDocumentImages(ctx, &item, images); err != nil {
					return nil, err
				}
			}
		case "transfer":
			if !person(r.Assignee) || r.Assignee == u.ID {
				return nil, invalid
			}
			item.Owner = r.Assignee
		default:
			return nil, invalid
		}
	case "menu-requests":
		if create {
			records, err := menuRecordsWith(ctx, tx)
			if err != nil {
				return nil, err
			}
			for _, m := range requestableMenus(u, records) {
				if m.ID == r.Menu && !m.Granted && !m.Disabled {
					item.Menu = m.ID
					item.Title = m.Name
					break
				}
			}
			if item.Menu == "" {
				return nil, invalid
			}
			var n int
			if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM collaboration WHERE owner_id=? AND menu_id=? AND status IN ('pending','approved')", u.ID, item.Menu).Scan(&n); err != nil {
				return nil, err
			}
			if n > 0 {
				return nil, conflict
			}
		} else {
			if !admin || item.Owner == u.ID {
				return nil, denied
			}
			switch {
			case item.Status == "pending" && r.Action == "approve":
				if !person(item.Owner) {
					return nil, invalid
				}
				records, err := menuRecordsWith(ctx, tx)
				if err != nil {
					return nil, err
				}
				found := false
				for _, m := range requestableMenus(u, records) {
					if m.ID == item.Menu && m.Name == item.Title && !m.Disabled {
						found = true
					}
				}
				if !found {
					return nil, invalid
				}
				item.Status = "approved"
			case item.Status == "pending" && r.Action == "reject":
				item.Status = "rejected"
			case item.Status == "approved" && r.Action == "revoke":
				item.Status = "revoked"
			default:
				return nil, invalid
			}
			item.Reviewer = u.ID
			item.Review = note
			item.ReviewedAt = now.Format(time.RFC3339)
			if err = bumpAuthorization(ctx, tx); err != nil {
				return nil, err
			}
		}
	case "tasks", "feedback":
		p, e := readPolicy(ctx, tx, r.Kind)
		if e != nil {
			return nil, e
		}
		switch r.Action {
		case "create":
			if r.Reviewer == "" {
				r.Reviewer = p.DefaultReviewer
			}
			if r.Reviewer == u.ID || !slices.Contains(p.Reviewers, r.Reviewer) || !person(r.Reviewer) {
				return nil, Error(400, "invalid_reviewer", "请指定本人以外的有效审核人")
			}
			if item.Title == "" || strings.TrimSpace(item.Content) == "" {
				return nil, invalid
			}
			if r.Due != "" {
				if _, err = time.Parse(time.DateOnly, r.Due); err != nil {
					return nil, invalid
				}
			}
			item.Reviewer = r.Reviewer
			item.Due = r.Due
		case "approve", "reject":
			if item.Status != "pending" || u.ID == item.Owner || (!admin && (item.Reviewer != u.ID || !slices.Contains(p.Reviewers, u.ID) || !person(u.ID))) {
				return nil, denied
			}
			if r.Action == "approve" {
				if r.Assignee == "" {
					r.Assignee = p.DefaultAssignee
				}
				if !slices.Contains(p.Assignees, r.Assignee) || !person(r.Assignee) {
					return nil, Error(400, "invalid_assignee", "请选择有效处理人")
				}
				item.Assignee = r.Assignee
				item.Status = "assigned"
			} else {
				if note == "" {
					return nil, invalid
				}
				item.Status = "rejected"
			}
			item.Reviewer = u.ID
			item.Review = note
			item.ReviewedAt = now.Format(time.RFC3339)
		case "start", "complete", "confirm", "resolve":
			if !admin && (item.Assignee != u.ID || !slices.Contains(p.Assignees, u.ID) || !person(u.ID)) {
				return nil, denied
			}
			switch {
			case r.Action == "start" && item.Status == "assigned":
				item.Assignee = u.ID
				item.Status = "working"
			case r.Action == "complete" && (item.Status == "assigned" || item.Status == "working") && note != "":
				item.Assignee = u.ID
				item.Result = note
				item.Status = "done"
				item.FinishedAt = now.Format(time.RFC3339)
				if r.Kind == "feedback" {
					item.Status = "testing"
					item.FinishedAt = ""
				}
			case r.Kind == "feedback" && r.Action == "confirm" && item.Status == "testing":
				item.Status = "confirmed"
			case r.Kind == "feedback" && r.Action == "resolve" && item.Status == "confirmed" && note != "":
				item.Status = "done"
				item.Resolution = note
				item.FinishedAt = now.Format(time.RFC3339)
			default:
				return nil, invalid
			}
		default:
			return nil, invalid
		}
	}
	if r.File != "" || r.Data != "" {
		if (r.Kind != "tasks" && r.Kind != "feedback") || (!create && r.Action != "complete") || r.File == "" || strings.ContainsAny(r.File, "/\\\x00\r\n") {
			return nil, invalid
		}
		binary, e := base64.StdEncoding.DecodeString(r.Data)
		if e != nil || len(binary) == 0 || len(binary) > 5<<20 {
			return nil, invalid
		}
		if _, err = tx.ExecContext(ctx, "INSERT INTO collaboration_files VALUES (?,?,?)", item.ID, r.Action, binary); err != nil {
			return nil, err
		}
		if create {
			item.File = r.File
		} else {
			item.ResultFile = r.File
		}
	}
	if err = writeCollaborationItem(ctx, tx, &item, r.Kind, r.FolderID, now); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return &item, nil
}

type CollaborationFileReq struct {
	g.Meta `path:"/api/v1/collaboration/file" method:"get" tags:"协作事务" summary:"获取任务附件"`
	Kind   string `json:"kind" in:"query"`
	ID     string `json:"id" in:"query"`
	Stage  string `json:"stage" in:"query"`
}
type CollaborationFileRes struct {
	Mime string `json:"mime,omitempty"`
	Data string `json:"data"`
}

func (c *CollaborationController) File(ctx context.Context, r *CollaborationFileReq) (*CollaborationFileRes, error) {
	if r.ID == "" {
		return nil, Error(400, "invalid", "请选择附件")
	}
	res, err := c.List(ctx, &CollaborationListReq{ID: r.ID, Kind: r.Kind})
	if err != nil {
		return nil, err
	}
	if len(res.Items) != 1 {
		return nil, Error(403, "forbidden", "无权读取附件")
	}
	var data []byte
	query := "SELECT content FROM collaboration_files WHERE item_id=? AND stage=?"
	if r.Kind == "knowledge" {
		if !strings.HasPrefix(r.Stage, "image:") || !strings.Contains(res.Items[0].Content, "rd-image/"+strings.TrimPrefix(r.Stage, "image:")) {
			return nil, Error(404, "not_found", "图片不存在")
		}
		query = "SELECT content FROM rdattachments.main.document_images WHERE item_id=? AND stage=?"
	}
	if err = c.App.DB.QueryRowContext(ctx, query, r.ID, r.Stage).Scan(&data); err != nil {
		return nil, err
	}
	return &CollaborationFileRes{Data: base64.StdEncoding.EncodeToString(data), Mime: http.DetectContentType(data)}, nil
}

func writeCollaborationItem(ctx context.Context, tx *sql.Tx, item *CollaborationItem, kind, folder string, now time.Time) error {
	previous := item.Version
	item.Version++
	item.UpdatedAt = now
	raw, err := json.Marshal(item)
	if err != nil {
		return err
	}
	if previous == 0 {
		_, err = tx.ExecContext(ctx, "INSERT INTO collaboration(id,kind,owner_id,menu_id,status,body,version,updated_at,folder_id) VALUES (?,?,?,?,?,?,?,?,?)", item.ID, kind, item.Owner, item.Menu, item.Status, string(raw), item.Version, now, folder)
		return err
	}
	result, err := tx.ExecContext(ctx, "UPDATE collaboration SET owner_id=?,status=?,body=?,version=?,updated_at=? WHERE id=? AND version=?", item.Owner, item.Status, string(raw), item.Version, now, item.ID, previous)
	if err != nil {
		return err
	}
	if n, e := result.RowsAffected(); e != nil || n != 1 {
		return Error(409, "conflict", "记录已更新，请刷新后重试")
	}
	return nil
}

type MenuGrantsReq struct {
	g.Meta   `path:"/api/v1/collaboration/menu-grants" method:"post" tags:"协作事务" summary:"保存菜单单独授权"`
	Menu     string   `json:"menu"`
	Users    []string `json:"users"`
	Expected []string `json:"expected"`
}

func (c *CollaborationController) MenuGrants(ctx context.Context, r *MenuGrantsReq) (*Empty, error) {
	const kind = "menu-requests"
	admin, err := collaborationUser(ctx, kind)
	if err != nil {
		return nil, err
	}
	if !HasPermission(admin, "*") {
		return nil, Error(403, "forbidden", "仅管理员可单独授权")
	}
	if r.Users == nil || r.Expected == nil || r.Menu == "" {
		return nil, Error(400, "invalid_grants", "请提交完整的授权名单")
	}
	c.App.authMu.Lock()
	defer c.App.authMu.Unlock()
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	records, err := menuRecordsWith(ctx, tx)
	if err != nil {
		return nil, err
	}
	var menu RequestableMenu
	for _, m := range requestableMenus(admin, records) {
		if m.ID == r.Menu && !m.Disabled {
			menu = m
			break
		}
	}
	if menu.ID == "" {
		return nil, Error(400, "invalid_menu", "该菜单不可授权")
	}
	rows, err := tx.QueryContext(ctx, "SELECT body FROM collaboration WHERE kind=? AND menu_id=? AND status IN ('pending','approved')", kind, r.Menu)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	active := map[string]CollaborationItem{}
	var expected []string
	for rows.Next() {
		var raw string
		var item CollaborationItem
		if err = rows.Scan(&raw); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(raw), &item); err != nil {
			return nil, err
		}
		active[item.Owner] = item
		expected = append(expected, item.ID+":"+strconv.Itoa(item.Version))
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if !sameIDs(expected, r.Expected) {
		return nil, Error(409, "conflict", "申请或授权已变更，请刷新后重新选择")
	}
	now := time.Now().UTC()
	changed := false
	save := func(item CollaborationItem, status string) error {
		item.Status, item.Reviewer, item.ReviewedAt, item.Review = status, admin.ID, now.Format(time.RFC3339), ""
		changed = true
		return writeCollaborationItem(ctx, tx, &item, kind, "", now)
	}
	var restrictions [][]string
	for key := menu.ConfigID; key != ""; key = records[key].ParentID {
		if roles := records[key].RoleIDs; len(roles) > 0 {
			restrictions = append(restrictions, roles)
		}
	}
	lookup := tx.StmtContext(ctx, c.App.userByID)
	selected := map[string]bool{}
	for _, id := range r.Users {
		if selected[id] {
			continue
		}
		selected[id] = true
		item := active[id]
		if item.Status == "approved" {
			continue
		}
		if id == "" || id == admin.ID {
			return nil, Error(400, "invalid_user", "不能给自己授权")
		}
		candidate, e := scanUser(lookup.QueryRowContext(ctx, id))
		if errors.Is(e, sql.ErrNoRows) || e == nil && candidate.Disabled {
			return nil, Error(400, "invalid_user", "所选用户不存在或已停用")
		}
		if e != nil {
			return nil, e
		}
		if len(restrictions) > 0 {
			if err = resolveUserRolesWith(ctx, tx, candidate); err != nil {
				return nil, err
			}
		}
		for _, roles := range restrictions {
			if !roleRestrictionAllows(candidate, roles) {
				return nil, Error(400, "role_restricted", candidate.Username+" 不符合菜单的限定角色")
			}
		}
		if item.ID == "" {
			item = CollaborationItem{ID: NewID(), Owner: id, CreatedAt: now, Title: menu.Name, Menu: r.Menu}
		}
		if err = save(item, "approved"); err != nil {
			return nil, err
		}
	}
	for id, item := range active {
		if item.Status == "approved" && !selected[id] {
			if err = save(item, "revoked"); err != nil {
				return nil, err
			}
		}
	}
	if changed {
		if err = bumpAuthorization(ctx, tx); err != nil {
			return nil, err
		}
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return &Empty{}, nil
}
