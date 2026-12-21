package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/url"
	"strings"
	"time"
	"unicode"

	"github.com/gogf/gf/v2/frame/g"
)

type OnlineLinkController struct{ App *App }

type OnlineLinkMatch struct {
	Name string `json:"name"`
	URL  string `json:"url"`
}

type OnlineLink struct {
	Duplicates         []OnlineLinkMatch `json:"duplicates,omitempty"`
	ID                 string            `json:"id"`
	Name               string            `json:"name"`
	URL                string            `json:"url"`
	PasswordConfigured bool              `json:"passwordConfigured"`
	Tags               []string          `json:"tags"`
	Rating             int               `json:"rating"`
	OwnerID            string            `json:"ownerId"`
	OwnerName          string            `json:"ownerName"`
	CreatedAt          time.Time         `json:"createdAt"`
	UpdatedAt          time.Time         `json:"updatedAt"`
	Version            int64             `json:"version"`
}

type OnlineLinkListReq struct {
	g.Meta `path:"/api/v1/online-links" method:"get" tags:"在线链接" summary:"在线链接列表"`
}

type OnlineLinkListRes struct {
	Items []OnlineLink `json:"items"`
}

func (c *OnlineLinkController) List(ctx context.Context, _ *OnlineLinkListReq) (*OnlineLinkListRes, error) {
	if _, err := RequirePage(ctx, "resources.read", "online-links"); err != nil {
		return nil, err
	}
	rows, err := c.App.DB.QueryContext(ctx, `
		SELECT l.id,l.name,l.url,l.password,l.tags_json,l.rating,l.owner_id,
		       COALESCE(NULLIF(u.nickname,''),u.username,''),
		       l.created_at,l.updated_at,l.version
		FROM online_links l
		LEFT JOIN users u ON u.id=l.owner_id
		ORDER BY l.updated_at DESC,l.id
		LIMIT 5000`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := &OnlineLinkListRes{Items: []OnlineLink{}}
	for rows.Next() {
		var item OnlineLink
		var password, encodedTags string
		if err = rows.Scan(&item.ID, &item.Name, &item.URL, &password, &encodedTags, &item.Rating, &item.OwnerID, &item.OwnerName, &item.CreatedAt, &item.UpdatedAt, &item.Version); err != nil {
			return nil, err
		}
		item.PasswordConfigured = password != ""
		item.Tags = decodeOnlineLinkTags(encodedTags)
		result.Items = append(result.Items, item)
	}
	return result, rows.Err()
}

type OnlineLinkPayload struct {
	DuplicatePolicy string   `json:"duplicatePolicy,omitempty"`
	Name            string   `json:"name"`
	URL             string   `json:"url"`
	Password        *string  `json:"password"`
	Tags            []string `json:"tags"`
	Rating          int      `json:"rating"`
}

type OnlineLinkCreateReq struct {
	FolderID string `json:"folderId"`
	g.Meta   `path:"/api/v1/online-links" method:"post" tags:"在线链接" summary:"创建在线链接"`
	OnlineLinkPayload
}

type OnlineLinkUpdateReq struct {
	g.Meta  `path:"/api/v1/online-links/{id}" method:"put" tags:"在线链接" summary:"更新在线链接"`
	ID      string `json:"id" in:"path" v:"required|length:1,100"`
	Version int64  `json:"version"`
	OnlineLinkPayload
}

type OnlineLinkDeleteReq struct {
	g.Meta `path:"/api/v1/online-links/{id}" method:"delete" tags:"在线链接" summary:"删除在线链接"`
	ID     string `json:"id" in:"path" v:"required|length:1,100"`
}

type OnlineLinkOpenReq struct {
	g.Meta `path:"/api/v1/online-links/{id}/open" method:"post" tags:"在线链接" summary:"打开在线链接"`
	ID     string `json:"id" in:"path" v:"required|length:1,100"`
}

type OnlineLinkOpenRes struct {
	URL string `json:"url"`
}

func (c *OnlineLinkController) Open(ctx context.Context, req *OnlineLinkOpenReq) (*OnlineLinkOpenRes, error) {
	if _, err := RequirePage(ctx, "resources.read", "online-links"); err != nil {
		return nil, err
	}
	var target string
	if err := c.App.DB.QueryRowContext(ctx, "SELECT url FROM online_links WHERE id=?", req.ID).Scan(&target); err != nil {
		if err == sql.ErrNoRows {
			return nil, Error(404, "online_link_not_found", "在线链接不存在")
		}
		return nil, err
	}
	return &OnlineLinkOpenRes{URL: target}, nil
}

func (c *OnlineLinkController) Create(ctx context.Context, req *OnlineLinkCreateReq) (*OnlineLink, error) {
	user, err := RequirePage(ctx, "resources.read", "online-links")
	if err != nil {
		return nil, err
	}
	if err = validateOnlineLinkPayload(&req.OnlineLinkPayload, true); err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	item := OnlineLink{
		ID:        NewID(),
		Name:      strings.TrimSpace(req.Name),
		URL:       strings.TrimSpace(req.URL),
		Tags:      normalizeOnlineLinkTags(req.Tags),
		Rating:    req.Rating,
		OwnerID:   user.ID,
		OwnerName: onlineLinkOwnerName(user),
		CreatedAt: now,
		UpdatedAt: now,
		Version:   1,
	}
	password := onlineLinkPassword(req.Password)
	encodedTags, _ := json.Marshal(item.Tags)
	c.App.folderMu.Lock()
	defer c.App.folderMu.Unlock()
	if _, err = folderPath(ctx, c.App.DB, "online-links", req.FolderID); err != nil {
		return nil, err
	}
	if prompt, err := c.App.duplicatePrompt(ctx, &req.OnlineLinkPayload, c.App.DB, ""); err != nil || prompt != nil {
		return prompt, err
	}
	if _, err = c.App.DB.ExecContext(ctx, `
		INSERT INTO online_links(id,name,url,password,tags_json,rating,owner_id,created_at,updated_at,version,folder_id)
		VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		item.ID, item.Name, item.URL, password, string(encodedTags), item.Rating, item.OwnerID, item.CreatedAt, item.UpdatedAt, item.Version, req.FolderID); err != nil {
		return nil, err
	}
	c.App.rememberLink(item.URL)
	item.PasswordConfigured = password != ""
	return &item, nil
}

func (c *OnlineLinkController) Update(ctx context.Context, req *OnlineLinkUpdateReq) (*OnlineLink, error) {
	user, err := RequirePage(ctx, "resources.read", "online-links")
	if err != nil {
		return nil, err
	}
	if err = validateOnlineLinkPayload(&req.OnlineLinkPayload, false); err != nil {
		return nil, err
	}
	// Serialize URL changes with creation so two simultaneous saves cannot pass the same check.
	c.App.folderMu.Lock()
	defer c.App.folderMu.Unlock()
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var item OnlineLink
	var oldPassword, encodedTags string
	if err = tx.QueryRowContext(ctx, `
		SELECT l.id,l.name,l.url,l.password,l.tags_json,l.rating,l.owner_id,
		       COALESCE(NULLIF(u.nickname,''),u.username,''),
		       l.created_at,l.updated_at,l.version
		FROM online_links l
		LEFT JOIN users u ON u.id=l.owner_id
		WHERE l.id=?`, req.ID).Scan(&item.ID, &item.Name, &item.URL, &oldPassword, &encodedTags, &item.Rating, &item.OwnerID, &item.OwnerName, &item.CreatedAt, &item.UpdatedAt, &item.Version); err != nil {
		if err == sql.ErrNoRows {
			return nil, Error(404, "online_link_not_found", "在线链接不存在")
		}
		return nil, err
	}
	if item.OwnerID != user.ID && !HasPermission(user, "*") {
		return nil, Error(403, "forbidden", "只能修改自己创建的在线链接")
	}
	if req.Version != item.Version {
		return nil, Error(409, "version_conflict", "在线链接已更新，请刷新后重试")
	}
	if onlineLinkKey(item.URL) != onlineLinkKey(req.URL) {
		if prompt, err := c.App.duplicatePrompt(ctx, &req.OnlineLinkPayload, tx, item.ID); err != nil || prompt != nil {
			return prompt, err
		}
	}
	password := oldPassword
	if req.Password != nil {
		password = strings.TrimSpace(*req.Password)
	}
	item.Name = strings.TrimSpace(req.Name)
	item.URL = strings.TrimSpace(req.URL)
	item.Tags = normalizeOnlineLinkTags(req.Tags)
	item.Rating = req.Rating
	item.UpdatedAt = time.Now().UTC()
	item.Version++
	encodedTagsBytes, _ := json.Marshal(item.Tags)
	if _, err = tx.ExecContext(ctx, `
		UPDATE online_links SET name=?,url=?,password=?,tags_json=?,rating=?,updated_at=?,version=?
		WHERE id=? AND version=?`,
		item.Name, item.URL, password, string(encodedTagsBytes), item.Rating, item.UpdatedAt, item.Version, item.ID, req.Version); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	c.App.rememberLink(item.URL)
	item.PasswordConfigured = password != ""
	return &item, nil
}

func (c *OnlineLinkController) Delete(ctx context.Context, req *OnlineLinkDeleteReq) (*Empty, error) {
	user, err := RequirePage(ctx, "resources.read", "online-links")
	if err != nil {
		return nil, err
	}
	var ownerID string
	if err = c.App.DB.QueryRowContext(ctx, "SELECT owner_id FROM online_links WHERE id=?", req.ID).Scan(&ownerID); err != nil {
		if err == sql.ErrNoRows {
			return nil, Error(404, "online_link_not_found", "在线链接不存在")
		}
		return nil, err
	}
	if ownerID != user.ID && !HasPermission(user, "*") {
		return nil, Error(403, "forbidden", "只能删除自己创建的在线链接")
	}
	result, err := c.App.DB.ExecContext(ctx, "DELETE FROM online_links WHERE id=?", req.ID)
	if err != nil {
		return nil, err
	}
	if count, _ := result.RowsAffected(); count == 0 {
		return nil, Error(404, "online_link_not_found", "在线链接不存在")
	}
	return &Empty{}, nil
}

func stripLinkWhitespace(value string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || r == '\uFEFF' {
			return -1
		}
		return r
	}, value)
}

func onlineLinkKey(raw string) string {
	// Keep hash routes distinct, ignoring query parameters on either side of '#'.
	base, fragment, _ := strings.Cut(stripLinkWhitespace(raw), "#")
	base, _, _ = strings.Cut(base, "?")
	fragment, _, _ = strings.Cut(fragment, "?")
	if u, err := url.Parse(base); err == nil {
		u.Host = strings.ToLower(u.Host)
		if u.Path == "" {
			u.Path = "/"
		}
		base = u.String()
	}
	return base + "#" + fragment
}

// A negative lookup avoids rescanning all URLs on every new link. Always
// verify hits in SQL so deletes, hash collisions and renames are harmless.
func (a *App) rememberLink(raw string) {
	if a.linkKeys == nil {
		return
	}
	if len(a.linkKeys) >= 65536 {
		a.linkKeys = nil
		return
	}
	a.linkKeys[tokenHash(onlineLinkKey(raw))] = struct{}{}
}
func (a *App) duplicatePrompt(ctx context.Context, p *OnlineLinkPayload, db interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, excludeID string) (*OnlineLink, error) {
	if p.DuplicatePolicy == "allow" {
		return nil, nil
	}
	key := onlineLinkKey(p.URL)
	if a.linkKeys != nil {
		if _, ok := a.linkKeys[tokenHash(key)]; !ok {
			return nil, nil
		}
	}
	rows, err := db.QueryContext(ctx, "SELECT name,url FROM online_links WHERE id <> ? ORDER BY updated_at DESC,id", excludeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	keys := map[string]struct{}{}
	var matches []OnlineLinkMatch
	for rows.Next() {
		var existing OnlineLinkMatch
		if err := rows.Scan(&existing.Name, &existing.URL); err != nil {
			return nil, err
		}
		candidate := onlineLinkKey(existing.URL)
		if keys != nil {
			if len(keys) >= 65536 {
				keys = nil
			} else {
				keys[tokenHash(candidate)] = struct{}{}
			}
		}
		if candidate != key {
			continue
		}
		// Older clients expect a saved record on success.
		if p.DuplicatePolicy != "prompt" {
			return nil, Error(409, "online_link_duplicate", "该链接已存在，请确认后再保存")
		}
		matches = append(matches, existing)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if excludeID == "" {
		a.linkKeys = keys
	}
	if len(matches) == 0 {
		return nil, nil
	}
	return &OnlineLink{Duplicates: matches}, nil
}

func validateOnlineLinkPayload(payload *OnlineLinkPayload, creating bool) error {
	payload.Name = strings.TrimSpace(payload.Name)
	if creating {
		payload.Name = stripLinkWhitespace(payload.Name)
	}
	payload.URL = stripLinkWhitespace(payload.URL)
	if payload.Name == "" || len([]rune(payload.Name)) > 200 {
		return Error(400, "invalid_online_link", "在线链接名称不能为空且不能超过200个字符")
	}
	if len(payload.URL) > 2048 {
		return Error(400, "invalid_online_link", "在线链接地址过长")
	}
	parsed, err := url.Parse(payload.URL)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return Error(400, "invalid_online_link", "请输入有效的 HTTP 或 HTTPS 链接")
	}
	if payload.Password != nil && len([]rune(*payload.Password)) > 1024 {
		return Error(400, "invalid_online_link", "链接密码不能超过1024个字符")
	}
	payload.Tags = normalizeOnlineLinkTags(payload.Tags)
	if len(payload.Tags) > 20 {
		return Error(400, "invalid_online_link", "标签最多20个")
	}
	if payload.Rating < 0 || payload.Rating > 5 {
		return Error(400, "invalid_online_link", "星级必须在0到5之间")
	}
	if !creating && payload.Password != nil {
		trimmed := strings.TrimSpace(*payload.Password)
		payload.Password = &trimmed
	}
	return nil
}

func normalizeOnlineLinkTags(tags []string) []string {
	result := make([]string, 0, len(tags))
	seen := map[string]bool{}
	for _, tag := range tags {
		tag = strings.TrimSpace(tag)
		if tag == "" || seen[tag] {
			continue
		}
		if len([]rune(tag)) > 50 {
			tag = string([]rune(tag)[:50])
		}
		seen[tag] = true
		result = append(result, tag)
	}
	return result
}

func decodeOnlineLinkTags(encoded string) []string {
	var tags []string
	if json.Unmarshal([]byte(encoded), &tags) != nil {
		return []string{}
	}
	return normalizeOnlineLinkTags(tags)
}

func onlineLinkPassword(password *string) string {
	if password == nil {
		return ""
	}
	return strings.TrimSpace(*password)
}

func onlineLinkOwnerName(user *User) string {
	if user.DisplayName != "" {
		return user.DisplayName
	}
	return user.Username
}
