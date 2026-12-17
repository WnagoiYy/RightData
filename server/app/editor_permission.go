package app

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/gogf/gf/v2/frame/g"
)

type ReportDataPermission struct {
	Enabled    bool              `json:"enabled"`
	Logic      string            `json:"logic,omitempty"`
	Rules      []ReportBinding   `json:"rules"`
	Exemptions []ReportExemption `json:"exemptions,omitempty"`
}
type ReportBinding struct {
	Field     string `json:"field"`
	UserField string `json:"userField"`
}
type ReportExemption struct {
	UserField string   `json:"userField"`
	Values    []string `json:"values"`
}

func reportProfile(username string, p userProfileValues) map[string]string {
	return map[string]string{"username": username, "displayName": p.DisplayName, "phone": p.Phone, "email": p.Email, "company": p.Company, "department": p.Department, "section": p.Section, "position": p.Position}
}

func validateReportPermission(report ReportConfig) error {
	p := report.DataPermission
	if p == nil || !p.Enabled {
		return nil
	}
	invalid := func(msg string) error { return Error(400, "invalid_data_permission", msg) }
	if report.Source == nil || len(report.DefinitionIDs) > 0 {
		return invalid("数据权限仅支持直接绑定数据表的报表")
	}
	if len(p.Rules) == 0 || len(p.Rules) > 16 || (p.Logic != "" && p.Logic != "and" && p.Logic != "or") {
		return invalid("请配置 1 至 16 条有效的数据权限规则")
	}
	fields, profile := reportFieldMap(report.Fields), reportProfile("", userProfileValues{})
	seen := map[string]bool{}
	for _, r := range p.Rules {
		key := strings.ToLower(r.Field)
		f, ok := fields[key]
		if !ok || f.FieldName != r.Field || seen[key] {
			return invalid("请选择有效且不重复的报表字段")
		}
		seen[key] = true
		if _, ok := profile[r.UserField]; !ok {
			return invalid("请选择有效的用户字段")
		}
	}
	for _, e := range p.Exemptions {
		if _, ok := profile[e.UserField]; !ok || len(e.Values) == 0 {
			return invalid("请选择免过滤用户字段并选择或输入固定值")
		}
		for _, v := range e.Values {
			if strings.TrimSpace(v) == "" {
				return invalid("免过滤值不能为空")
			}
		}
	}
	return nil
}

// Work only on a request-local config. User filters can narrow this group, never replace it.
func applyReportPermission(ctx context.Context, report *ReportConfig) (map[string]string, error) {
	p := report.DataPermission
	if p == nil || !p.Enabled {
		return nil, nil
	}
	if err := validateReportPermission(*report); err != nil {
		return nil, err
	}
	u := CurrentUser(ctx)
	if u == nil {
		return nil, Error(401, "unauthenticated", "请先登录")
	}
	profile := reportProfile(u.Username, profileValuesFromUser(u))
	bindings := map[string]string{}
	group := Filter{Logic: p.Logic}
	for _, r := range p.Rules {
		v := strings.TrimSpace(profile[r.UserField])
		bindings[r.Field] = v
		if v != "" {
			group.Rules = append(group.Rules, Filter{Field: r.Field, Op: "eq", Value: v})
		}
	}
	for _, e := range p.Exemptions {
		v := strings.TrimSpace(profile[e.UserField])
		for _, value := range e.Values {
			if v != "" && v == strings.TrimSpace(value) {
				return bindings, nil
			}
		}
	}
	if len(group.Rules) == 0 || (p.Logic != "or" && len(group.Rules) != len(p.Rules)) {
		return nil, Error(403, "report_profile_missing", "用户资料缺少报表所需的字段，请联系管理员")
	}
	report.FixedFilters = append(report.FixedFilters, group)
	return bindings, nil
}

// Self-service changes must not allow users to grant themselves access.
func (a *App) protectedProfileFields(ctx context.Context) ([]string, error) {
	if _, err := RequirePage(ctx, "users.manage", "users"); err == nil {
		return nil, nil
	}
	rows, err := a.DB.QueryContext(ctx, "SELECT body FROM configs WHERE kind='report'")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	keys := map[string]bool{}
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var config struct {
			Permission *ReportDataPermission `json:"dataPermission"`
		}
		if err := json.Unmarshal([]byte(raw), &config); err != nil {
			return nil, err
		}
		if p := config.Permission; p != nil && p.Enabled {
			for _, r := range p.Rules {
				keys[r.UserField] = true
			}
			for _, e := range p.Exemptions {
				keys[e.UserField] = true
			}
		}
	}
	var out []string
	for k := range keys {
		out = append(out, k)
	}
	return out, rows.Err()
}

type ReportProfileOptionsReq struct {
	g.Meta `path:"/api/v1/report-profile-options" method:"get" tags:"配置管理" summary:"报表免过滤候选值"`
	Field  string `json:"field" in:"query" v:"required"`
}

type ReportProfileOptionsRes struct {
	Values []string `json:"values"`
}

func (c *ConfigController) ReportProfileOptions(ctx context.Context, r *ReportProfileOptionsReq) (*ReportProfileOptionsRes, error) {
	u, err := RequirePage(ctx, "config.write", "reports")
	if err != nil {
		return nil, err
	}
	// Only expose distinct values for the current field, never complete user profiles.
	column := map[string]string{"company": "company", "department": "department", "section": "section", "position": "position", "username": "username", "displayName": "nickname", "phone": "phone", "email": "email"}[r.Field]
	if column == "" {
		return nil, Error(400, "invalid_user_field", "请选择有效的用户字段")
	}
	out := &ReportProfileOptionsRes{Values: []string{}}
	switch r.Field {
	case "username", "displayName", "phone", "email":
		if !HasPermission(u, "users.manage") || !HasPage(u, "users", "user-roles") {
			return out, nil
		}
	}
	rows, err := c.App.DB.QueryContext(ctx, "SELECT DISTINCT trim("+column+") AS option_value FROM users WHERE NOT disabled AND trim("+column+")<>'' ORDER BY option_value")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var value string
		if err = rows.Scan(&value); err != nil {
			return nil, err
		}
		out.Values = append(out.Values, value)
	}
	return out, rows.Err()
}
