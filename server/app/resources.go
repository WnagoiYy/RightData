package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strings"

	"github.com/gogf/gf/v2/frame/g"
	"github.com/gogf/gf/v2/net/ghttp"
)

// ResourcePolicy is read from the same saved JSON document as the resource layout.
// A missing enabled flag keeps incomplete drafts out of ordinary viewing.
type ResourcePolicy struct {
	Enabled       bool     `json:"enabled"`
	DefinitionIDs []string `json:"definitionIds"`
}

type MenuPolicy struct {
	System  bool   `json:"system,omitempty"`
	Page    string `json:"page,omitempty"`
	Hidden  bool   `json:"hidden,omitempty"`
	Enabled bool   `json:"enabled"`

	ParentID     string `json:"parentId"`
	Order        int    `json:"order"`
	ResourceID   string `json:"resourceId"`
	ResourceKind string `json:"resourceKind"`
}

func isResourceKind(kind string) bool {
	return kind == "report" || kind == "dashboard" || kind == "h5" || kind == "screen"
}

func validateResourceConfig(kind string, body json.RawMessage) error {
	if kind == "role" {
		var role rolePolicy
		if !strings.HasPrefix(strings.TrimSpace(string(body)), "{") || json.Unmarshal(body, &role) != nil {
			return Error(400, "invalid_role", "角色配置无效")
		}
		return nil
	}
	if !isResourceKind(kind) && kind != "menu" {
		return nil
	}
	if kind == "menu" {
		_, err := parseMenuPolicy(body)
		return err
	}
	if !strings.HasPrefix(strings.TrimSpace(string(body)), "{") {
		return Error(400, "invalid_resource", "资源和菜单配置必须是JSON对象")
	}
	var policy ResourcePolicy
	if err := json.Unmarshal(body, &policy); err != nil {
		return Error(400, "invalid_resource", "查询定义配置无效")
	}
	return validateDefinitionIDs(policy.DefinitionIDs)
}

func validateDefinitionIDs(ids []string) error {
	if len(ids) > 100 {
		return Error(400, "invalid_resource", "查询定义配置无效")
	}
	for _, id := range ids {
		if id == "" || len(id) > 100 {
			return Error(400, "invalid_resource", "查询定义标识无效")
		}
	}
	return nil
}

func parseMenuPolicy(body json.RawMessage) (MenuPolicy, error) {
	var menu struct {
		MenuPolicy
		DefinitionIDs []string `json:"definitionIds"`
	}
	if !strings.HasPrefix(strings.TrimSpace(string(body)), "{") {
		return MenuPolicy{}, Error(400, "invalid_resource", "资源和菜单配置必须是JSON对象")
	}
	if err := json.Unmarshal(body, &menu); err != nil || len(menu.ParentID) > 100 || len(menu.ResourceID) > 100 || (menu.ResourceID != "" && !isResourceKind(menu.ResourceKind)) || (menu.ResourceID == "" && menu.ResourceKind != "") {
		return MenuPolicy{}, Error(400, "invalid_resource", "菜单资源绑定无效")
	}
	if err := validateDefinitionIDs(menu.DefinitionIDs); err != nil {
		return MenuPolicy{}, err
	}
	return menu.MenuPolicy, nil
}

func (a *App) resource(ctx context.Context, id string) (*SharedConfig, ResourcePolicy, error) {
	var cfg SharedConfig
	var body string
	var policy ResourcePolicy
	err := a.resourceByID.QueryRowContext(ctx, id).
		Scan(&cfg.ID, &cfg.Kind, &cfg.Name, &body, &cfg.OwnerID, &cfg.Version, &cfg.UpdatedAt, &cfg.ResourceCode)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, policy, Error(404, "resource_not_found", "资源不存在")
	}
	if err != nil {
		return nil, policy, err
	}
	cfg.Body = json.RawMessage(body)
	if json.Unmarshal(cfg.Body, &policy) != nil || !strings.HasPrefix(strings.TrimSpace(body), "{") || validateDefinitionIDs(policy.DefinitionIDs) != nil {
		return nil, policy, Error(409, "invalid_resource", "资源配置不可用")
	}
	return &cfg, policy, nil
}

type menuRecord struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	MenuPolicy
}

func (a *App) menuRecords(ctx context.Context) (map[string]menuRecord, error) {
	return menuRecordsWith(ctx, a.grantReads)
}

func menuRecordsWith(ctx context.Context, queryer roleQueryer) (map[string]menuRecord, error) {
	return readMenuRecords(ctx, queryer, false)
}

const readAllMenus = `SELECT id,name,body FROM configs WHERE kind='menu'`
const readSystemMenus = readAllMenus + ` AND (starts_with(id,'page:') OR starts_with(id,'group:'))`

func readMenuRecords(ctx context.Context, queryer roleQueryer, systemOnly bool) (map[string]menuRecord, error) {
	query := readAllMenus
	if systemOnly {
		query = readSystemMenus
	}
	rows, err := queryer.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	records := map[string]menuRecord{}
	for rows.Next() {
		var record menuRecord
		var body string
		if err = rows.Scan(&record.ID, &record.Name, &body); err != nil {
			return nil, err
		}
		if record.MenuPolicy, err = parseMenuPolicy(json.RawMessage(body)); err == nil {
			records[record.ID] = record
		}
	}
	return records, rows.Err()
}

func menuAccessible(user *User, id string, records map[string]menuRecord) bool {
	granted := false
	seen := map[string]bool{}
	for id != "" {
		if hasDynamicMenu(user, id) {
			granted = true
		}
		menu, ok := records[id]
		if !ok || seen[id] || len(seen) >= 64 || !menu.Enabled || user == nil || user.Disabled {
			return false
		}
		seen[id] = true
		id = menu.ParentID
	}
	return len(seen) > 0 && granted
}

func (a *App) visibleResource(ctx context.Context, id string) (*SharedConfig, ResourcePolicy, error) {
	u, err := Require(ctx, "resources.read")
	if err != nil {
		return nil, ResourcePolicy{}, err
	}
	cfg, policy, err := a.resource(ctx, id)
	if err != nil {
		return nil, policy, err
	}
	if !policy.Enabled {
		return nil, policy, Error(403, "resource_forbidden", "没有资源访问权限")
	}
	records, err := a.menuRecords(ctx)
	if err != nil {
		return nil, policy, err
	}
	for _, menu := range records {
		if menu.ResourceID == id && menu.ResourceKind == cfg.Kind && menuAccessible(u, menu.ID, records) {
			if cfg.Kind == "screen" {
				publication, err := a.screenPublication(ctx, cfg.ID)
				if err != nil {
					return nil, policy, err
				}
				if publication.PublishedVersion == nil {
					return nil, policy, Error(404, "screen_not_published", "大屏尚未发布")
				}
			}
			return cfg, policy, nil
		}
	}
	return nil, policy, Error(403, "resource_forbidden", "资源没有可访问的菜单入口")
}

type ResourceController struct{ App *App }

type MenuListReq struct {
	g.Meta             `path:"/api/v1/menus" method:"get" tags:"资源访问" summary:"当前用户可访问的动态菜单"`
	IncludePermissions bool   `json:"includePermissions" in:"query"`
	SystemOnly         bool   `json:"systemOnly" in:"query"`
	ResourceID         string `json:"resourceId,omitempty" in:"query" v:"length:0,100"`
}
type MenuItem struct {
	ResourceCode string `json:"resourceCode,omitempty"`
	ID           string `json:"id"`
	Name         string `json:"name"`
	ParentID     string `json:"parentId"`
	Order        int    `json:"order"`
	ResourceID   string `json:"resourceId"`
	ResourceKind string `json:"resourceKind"`
	System       bool   `json:"system,omitempty"`
	Page         string `json:"page,omitempty"`
	Hidden       bool   `json:"hidden,omitempty"`
	CanExport    bool   `json:"canExport,omitempty"`
	CanDrill     bool   `json:"canDrill,omitempty"`
	CanMutate    bool   `json:"canMutate,omitempty"`
}
type MenuListRes struct {
	Permissions []string   `json:"permissions,omitempty"`
	Items       []MenuItem `json:"items"`
	SystemItems []MenuItem `json:"systemItems"`
}

func (c *ResourceController) Menus(ctx context.Context, req *MenuListReq) (*MenuListRes, error) {
	u := CurrentUser(ctx)
	if u == nil {
		return nil, Error(401, "unauthenticated", "请先登录")
	}
	records, err := c.App.menuRecords(ctx)
	if err != nil {
		return nil, err
	}
	res := &MenuListRes{Items: []MenuItem{}, SystemItems: []MenuItem{}}
	if req.IncludePermissions {
		res.Permissions = u.Permissions
	}
	visible := map[string]bool{}
	bindings := map[string]MenuItem{}
	systemVisible := map[string]bool{}
	candidates := make(map[string][]menuRecord)
	for _, menu := range records {
		if menu.System {
			if systemMenuAccessible(u, menu.ID, records) {
				for id := menu.ID; id != ""; id = records[id].ParentID {
					systemVisible[id] = true
				}
			}
			continue
		}
		if req.SystemOnly || (req.ResourceID != "" && req.ResourceID != menu.ResourceID) || !menuNavigationVisible(menu.ID, records) || !HasPermission(u, "resources.read") || menu.ResourceID == "" || !menuAccessible(u, menu.ID, records) {
			continue
		}
		candidates[menu.ResourceID] = append(candidates[menu.ResourceID], menu)
	}
	resources, err := c.App.menuResources(ctx, candidates, req.IncludePermissions)
	if err != nil {
		return nil, err
	}
	for resourceID, resource := range resources {
		if resource.kind == "screen" {
			publication, err := c.App.screenPublication(ctx, resourceID)
			if err != nil {
				return nil, err
			}
			if publication.PublishedVersion == nil {
				continue
			}
		}
		for _, menu := range candidates[resourceID] {
			if menu.ResourceKind != resource.kind {
				continue
			}
			if resource.hasSource {
				item := menuItem(menu)
				item.CanExport = resource.download && HasPermission(u, "data.export")
				item.CanDrill = resource.drill && HasPermission(u, "data.read")
				item.CanMutate = resource.mutate
				bindings[menu.ID] = item
			}
			for id := menu.ID; id != ""; id = records[id].ParentID {
				if records[id].System {
					systemVisible[id] = true
				} else {
					visible[id] = true
				}
			}
		}
	}
	for id := range visible {
		menu := records[id]
		if !menu.System {
			item, ok := bindings[id]
			if !ok {
				item = menuItem(menu)
			}
			item.ResourceCode = resources[menu.ResourceID].code
			if item.ResourceCode != "" {
				item.Name = strings.TrimPrefix(item.Name, "["+item.ResourceCode+"]")
			}
			res.Items = append(res.Items, item)
		}
	}
	for id := range systemVisible {
		res.SystemItems = append(res.SystemItems, menuItem(records[id]))
	}
	sort.Slice(res.Items, func(i, j int) bool {
		if res.Items[i].Order != res.Items[j].Order {
			return res.Items[i].Order < res.Items[j].Order
		}
		return res.Items[i].ID < res.Items[j].ID
	})
	sort.Slice(res.SystemItems, func(i, j int) bool {
		if res.SystemItems[i].Order != res.SystemItems[j].Order {
			return res.SystemItems[i].Order < res.SystemItems[j].Order
		}
		return res.SystemItems[i].ID < res.SystemItems[j].ID
	})
	return res, nil
}

type menuResource struct {
	code                               string
	kind                               string
	hasSource, download, drill, mutate bool
}

// Only fetch accessible bindings. Close each cursor before checking screen files
// so concurrent navigation cannot exhaust the system connection pool.
func (a *App) menuResources(ctx context.Context, candidates map[string][]menuRecord, permissions bool) (map[string]menuResource, error) {
	result := make(map[string]menuResource, len(candidates))
	ids := make([]any, 0, len(candidates))
	for id := range candidates {
		ids = append(ids, id)
	}
	for len(ids) > 0 {
		n := min(128, len(ids))
		query := "SELECT id,kind,body,COALESCE(n.code,'') FROM configs LEFT JOIN resource_numbers n ON n.resource_id=id WHERE id IN (?" + strings.Repeat(",?", n-1) + ")"
		rows, err := a.DB.QueryContext(ctx, query, ids[:n]...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id, kind, body, code string
			if err := rows.Scan(&id, &kind, &body, &code); err != nil {
				rows.Close()
				return nil, err
			}
			if !isResourceKind(kind) || !slices.ContainsFunc(candidates[id], func(m menuRecord) bool { return m.ResourceKind == kind }) {
				continue
			}
			var policy ResourcePolicy
			raw := json.RawMessage(body)
			if json.Unmarshal(raw, &policy) != nil || !policy.Enabled || validateDefinitionIDs(policy.DefinitionIDs) != nil {
				continue
			}
			item := menuResource{kind: kind, code: code}
			if permissions && kind == "report" {
				var report ReportConfig
				if json.Unmarshal(raw, &report) == nil && report.Source != nil {
					item.hasSource = true
					item.download = report.CanDownload
					item.drill = report.CanDrillDown && report.DrillDownReportID != ""
					item.mutate = report.CanAdd || report.CanEdit || report.CanDelete
				}
			}
			result[id] = item
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
		ids = ids[n:]
	}
	return result, nil
}

func menuItem(menu menuRecord) MenuItem {
	return MenuItem{ID: menu.ID, Name: menu.Name, ParentID: menu.ParentID, Order: menu.Order, ResourceID: menu.ResourceID, ResourceKind: menu.ResourceKind, System: menu.System, Page: menu.Page, Hidden: menu.Hidden || menu.Page == "agent"}
}

type ResourceViewReq struct {
	g.Meta `path:"/api/v1/resources/{id}" method:"get" tags:"资源访问" summary:"校验动态菜单绑定后查看已启用资源"`
	ID     string `json:"id" in:"path" v:"required|length:1,100"`
}
type ResourceViewRes struct {
	SharedConfig
	*ScreenPublication
	MetricBatchSize int `json:"metricBatchSize,omitempty"`
}

func (c *ResourceController) View(ctx context.Context, req *ResourceViewReq) (*ResourceViewRes, error) {
	cfg, _, err := c.App.visibleResource(ctx, req.ID)
	if err != nil {
		return nil, err
	}
	res := &ResourceViewRes{SharedConfig: *cfg}
	// The runtime only needs the switch. Exemptions may contain private profile values.
	if cfg.Kind == "report" {
		var body map[string]json.RawMessage
		if err := json.Unmarshal(cfg.Body, &body); err != nil {
			return nil, err
		}
		for key, raw := range body {
			if !strings.EqualFold(key, "dataPermission") {
				continue
			}
			var state struct {
				Enabled bool `json:"enabled"`
			}
			if err := json.Unmarshal(raw, &state); err != nil {
				return nil, err
			}
			body[key], err = json.Marshal(state)
			if err != nil {
				return nil, err
			}
			res.Body, err = json.Marshal(body)
			if err != nil {
				return nil, err
			}
		}
	}
	if cfg.Kind == "dashboard" {
		res.MetricBatchSize = maxDashboardMetrics
	}
	if cfg.Kind == "screen" {
		publication, err := c.App.screenPublication(ctx, cfg.ID)
		if err != nil {
			return nil, err
		}
		if publication.PublishedVersion == nil {
			return nil, Error(404, "screen_not_published", "大屏尚未发布")
		}
		res.ScreenPublication = &publication
	}
	c.App.Audit(ctx, CurrentUser(ctx).ID, "resource", "view_"+cfg.Kind, cfg.ID, "ok", 0)
	return res, nil
}

type ResourceExecuteReq struct {
	analysis     bool
	g.Meta       `path:"/api/v1/resources/{id}/execute" method:"post" tags:"资源访问" summary:"按当前资源、菜单和数据权限执行绑定查询"`
	ID           string         `json:"id" in:"path" v:"required|length:1,100"`
	DefinitionID string         `json:"definitionId" v:"length:0,100"`
	WidgetID     string         `json:"widgetId" v:"length:0,100"`
	SourceKey    string         `json:"sourceKey" v:"length:0,100"`
	Params       map[string]any `json:"params"`
	Filters      []Filter       `json:"filters,omitempty"`
	OrderBy      []Order        `json:"orderBy,omitempty"`
	ClearSort    bool           `json:"clearSort,omitempty"`
	VisibleOnly  bool           `json:"visibleOnly,omitempty"`
	OptionField  string         `json:"optionField,omitempty"`
	OptionSearch string         `json:"optionSearch,omitempty"`
	Limit        int            `json:"limit,omitempty"`
	Offset       int            `json:"offset,omitempty"`
}

func (c *ResourceController) Execute(ctx context.Context, req *ResourceExecuteReq) (*ResourceDataResult, error) {
	cfg, policy, err := c.App.visibleResource(ctx, req.ID)
	if err != nil {
		return nil, err
	}
	ctx = context.WithValue(ctx, querySourceKey{}, cfg.Kind)
	return c.App.executeResourceBody(ctx, cfg, policy, req)
}
func containsDefinition(policy ResourcePolicy, id string) bool {
	for _, definition := range policy.DefinitionIDs {
		if definition == id {
			return true
		}
	}
	return false
}

type ResourcePreviewReq struct {
	g.Meta       `path:"/api/v1/resources/preview" method:"post" tags:"资源访问" summary:"按配置权限预览已保存或未保存资源"`
	ID           string          `json:"id"`
	Kind         string          `json:"kind"`
	Body         json.RawMessage `json:"body"`
	DefinitionID string          `json:"definitionId"`
	WidgetID     string          `json:"widgetId"`
	SourceKey    string          `json:"sourceKey"`
	Params       map[string]any  `json:"params"`
	Filters      []Filter        `json:"filters,omitempty"`
	OrderBy      []Order         `json:"orderBy,omitempty"`
	ClearSort    bool            `json:"clearSort,omitempty"`
	VisibleOnly  bool            `json:"visibleOnly,omitempty"`
	OptionField  string          `json:"optionField,omitempty"`
	OptionSearch string          `json:"optionSearch,omitempty"`
	Limit        int             `json:"limit,omitempty"`
	Offset       int             `json:"offset,omitempty"`
}
type ResourcePreviewRes struct {
	Body json.RawMessage     `json:"body"`
	Data *ResourceDataResult `json:"data,omitempty"`
}

func (c *ResourceController) Preview(ctx context.Context, req *ResourcePreviewReq) (*ResourcePreviewRes, error) {
	if _, err := Require(ctx, "config.write"); err != nil {
		return nil, err
	}
	if request := ghttp.RequestFromCtx(ctx); request != nil {
		var payload struct {
			Body json.RawMessage `json:"body"`
		}
		if json.Unmarshal(request.GetBody(), &payload) != nil {
			return nil, Error(400, "invalid_resource", "预览请求必须是有效的 JSON")
		}
		req.Body = payload.Body
	}
	var policy ResourcePolicy
	var config *SharedConfig
	body := req.Body
	if len(body) == 0 {
		cfg, savedPolicy, err := c.App.resource(ctx, req.ID)
		if err != nil {
			return nil, err
		}
		body, policy = cfg.Body, savedPolicy
		config = cfg
		if err := requireConfigPage(ctx, cfg.Kind); err != nil {
			return nil, err
		}
		ctx = context.WithValue(ctx, querySourceKey{}, cfg.Kind)
	} else {
		if err := requireConfigPage(ctx, req.Kind); err != nil {
			return nil, err
		}
		if !isResourceKind(req.Kind) || len(body) > 1<<20 {
			return nil, Error(400, "invalid_resource", "预览资源无效")
		}
		if err := validateResourceConfig(req.Kind, body); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(body, &policy); err != nil {
			return nil, Error(400, "invalid_resource", "预览资源无效")
		}
		ctx = context.WithValue(ctx, querySourceKey{}, req.Kind)
		config = &SharedConfig{ID: req.ID, Kind: req.Kind, Body: body}
	}
	res := &ResourcePreviewRes{Body: body}
	if req.DefinitionID != "" || req.WidgetID != "" || req.SourceKey != "" || directReportBody(config) {
		var err error
		res.Data, err = c.App.executeResourceBody(ctx, config, policy, &ResourceExecuteReq{ID: req.ID, DefinitionID: req.DefinitionID, WidgetID: req.WidgetID, SourceKey: req.SourceKey, Params: req.Params, Filters: req.Filters, OrderBy: req.OrderBy, ClearSort: req.ClearSort, VisibleOnly: req.VisibleOnly, OptionField: req.OptionField, OptionSearch: req.OptionSearch, Limit: req.Limit, Offset: req.Offset})
		if err != nil {
			return nil, err
		}
	}
	return res, nil
}
