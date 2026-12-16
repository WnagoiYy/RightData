package app

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"github.com/gogf/gf/v2/frame/g"
	"strings"
	"time"
)

// Private data never joins the shared collaboration catalog, even for administrators.
const todoSchema = "CREATE TABLE IF NOT EXISTS personal_todos(owner_id VARCHAR PRIMARY KEY, version BIGINT NOT NULL, body VARCHAR NOT NULL)"
const todoFileSchema = "CREATE TABLE IF NOT EXISTS personal_todo_files(owner_id VARCHAR, task_id VARCHAR, content BLOB NOT NULL, PRIMARY KEY(owner_id,task_id))"

type TodoList struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Color string `json:"color"`
}
type TodoStep struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Done  bool   `json:"done"`
}
type PersonalTask struct {
	ID       string     `json:"id"`
	List     string     `json:"list"`
	Title    string     `json:"title"`
	Note     string     `json:"note"`
	Done     bool       `json:"done"`
	Due      string     `json:"due"`
	Priority int        `json:"priority"`
	Repeat   string     `json:"repeat"`
	Remind   bool       `json:"remind"`
	Steps    []TodoStep `json:"steps"`
	File     string     `json:"file"`
}
type TodoBoard struct {
	Version int64          `json:"version"`
	Lists   []TodoList     `json:"lists"`
	Tasks   []PersonalTask `json:"tasks"`
}
type TodosReq struct {
	g.Meta `path:"/api/v1/collaboration/todos" method:"get" tags:"协作事务" summary:"我的待办"`
}
type SaveTodosReq struct {
	g.Meta   `path:"/api/v1/collaboration/todos" method:"post" tags:"协作事务" summary:"保存我的待办"`
	Board    *TodoBoard `json:"board"`
	UploadID string     `json:"uploadId"`
	Data     string     `json:"data"`
}
type TodoSaved struct {
	Version int64 `json:"version"`
}
type TodoFileReq struct {
	g.Meta `path:"/api/v1/collaboration/todos/download" method:"get" tags:"协作事务" summary:"我的待办附件"`
	ID     string `json:"id" in:"query"`
}
type TodoFileRes struct {
	Data string `json:"data"`
}

func todoOwner(ctx context.Context) (string, error) {
	u := CurrentUser(ctx)
	if !HasPage(u, "todos") || u.ID == "" {
		return "", Error(403, "forbidden", "没有个人待办权限")
	}
	return u.ID, nil
}
func (c *CollaborationController) Todos(ctx context.Context, _ *TodosReq) (*TodoBoard, error) {
	owner, err := todoOwner(ctx)
	if err != nil {
		return nil, err
	}
	var raw string
	b := &TodoBoard{Lists: []TodoList{}, Tasks: []PersonalTask{}}
	err = c.App.DB.QueryRowContext(ctx, "SELECT body FROM personal_todos WHERE owner_id=?", owner).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return b, nil
	}
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal([]byte(raw), b); err != nil {
		return nil, err
	}
	return b, nil
}
func (c *CollaborationController) TodoFile(ctx context.Context, r *TodoFileReq) (*TodoFileRes, error) {
	owner, err := todoOwner(ctx)
	if err != nil {
		return nil, err
	}
	var data []byte
	err = c.App.DB.QueryRowContext(ctx, "SELECT content FROM personal_todo_files WHERE owner_id=? AND task_id=?", owner, r.ID).Scan(&data)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Error(404, "not_found", "附件不存在")
	}
	if err != nil {
		return nil, err
	}
	return &TodoFileRes{base64.StdEncoding.EncodeToString(data)}, nil
}
func (b *TodoBoard) valid() bool {
	ids := map[string]bool{"": true, "today": true, "week": true, "inbox": true, "done": true, "all": true}
	lists := map[string]bool{"": true}
	accept := func(id, title string) bool {
		if ids[id] || len(id) > 80 || strings.TrimSpace(title) == "" || len(title) > 1024 {
			return false
		}
		ids[id] = true
		return true
	}
	for _, l := range b.Lists {
		if !accept(l.ID, l.Name) || len(l.Color) > 20 {
			return false
		}
		lists[l.ID] = true
	}
	for _, t := range b.Tasks {
		if !accept(t.ID, t.Title) || !lists[t.List] || t.Priority < 0 || t.Priority > 3 || len(t.Note) > 65536 || len(t.File) > 512 || strings.ContainsAny(t.File, "/\\\x00") {
			return false
		}
		switch t.Repeat {
		case "", "day", "week", "month", "year":
		default:
			return false
		}
		if t.Due != "" {
			if _, err := time.Parse("2006-01-02 15:04", t.Due); err != nil {
				return false
			}
		} else if t.Remind || t.Repeat != "" {
			return false
		}
		for _, step := range t.Steps {
			if !accept(step.ID, step.Title) {
				return false
			}
		}
	}
	return true
}
func (c *CollaborationController) SaveTodos(ctx context.Context, r *SaveTodosReq) (*TodoSaved, error) {
	owner, err := todoOwner(ctx)
	if err != nil {
		return nil, err
	}
	b := r.Board
	invalid := Error(400, "invalid_todo", "请检查待办内容、日期和附件")
	if b == nil || b.Tasks == nil || b.Lists == nil || !b.valid() {
		return nil, invalid
	}
	var data []byte
	if r.UploadID != "" {
		data, err = base64.StdEncoding.DecodeString(r.Data)
		if err != nil || len(data) == 0 || len(data) > 5<<20 {
			return nil, invalid
		}
	}
	c.App.todoMu.Lock()
	defer c.App.todoMu.Unlock()
	prev, err := c.Todos(ctx, &TodosReq{})
	if err != nil {
		return nil, err
	}
	if b.Version != prev.Version {
		return nil, Error(409, "conflict", "待办已在其他窗口更新，请刷新后重试")
	}
	b.Version++
	body, err := json.Marshal(b)
	if err != nil {
		return nil, err
	}
	if len(body) > 4<<20 {
		return nil, Error(413, "too_large", "待办内容过大，请清理已完成的任务")
	}
	files := map[string]string{}
	for _, t := range prev.Tasks {
		if t.File != "" {
			files[t.ID] = t.File
		}
	}
	upload := false
	for _, t := range b.Tasks {
		if t.File == "" {
			continue
		}
		if t.ID == r.UploadID {
			upload = true
		} else if files[t.ID] != t.File {
			return nil, invalid
		}
		delete(files, t.ID)
	}
	if r.UploadID != "" && !upload {
		return nil, invalid
	}
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	for id := range files {
		if _, err = tx.ExecContext(ctx, "DELETE FROM personal_todo_files WHERE owner_id=? AND task_id=?", owner, id); err != nil {
			return nil, err
		}
	}
	if upload {
		if _, err = tx.ExecContext(ctx, "INSERT INTO personal_todo_files VALUES(?,?,?) ON CONFLICT(owner_id,task_id) DO UPDATE SET content=excluded.content", owner, r.UploadID, data); err != nil {
			return nil, err
		}
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO personal_todos VALUES(?,?,?) ON CONFLICT(owner_id) DO UPDATE SET version=excluded.version, body=excluded.body", owner, b.Version, string(body)); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return &TodoSaved{b.Version}, nil
}
