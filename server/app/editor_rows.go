package app

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/gogf/gf/v2/frame/g"
)

type editorRowClaim struct {
	Purpose    string         `json:"purpose"`
	UserID     string         `json:"userId"`
	ResourceID string         `json:"resourceId"`
	Version    int64          `json:"version"`
	DatasetID  string         `json:"datasetId"`
	Table      string         `json:"table"`
	RowID      *int64         `json:"rowId,omitempty"`
	Keys       map[string]any `json:"keys,omitempty"`
	Hash       string         `json:"hash"`
	Expires    int64          `json:"expires"`
}

func editorRowHash(row map[string]any) (string, error) {
	encoded, err := json.Marshal(row)
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(encoded)
	return hex.EncodeToString(digest[:]), nil
}

func (a *App) signEditorRow(ctx context.Context, cfg *SharedConfig, source EditorSource, identity reportRowIdentity, rowID *int64, row map[string]any) (string, error) {
	digest, err := editorRowHash(row)
	if err != nil {
		return "", err
	}
	claim := editorRowClaim{Purpose: "resource-row-v1", UserID: CurrentUser(ctx).ID, ResourceID: cfg.ID, Version: cfg.Version, DatasetID: source.DatasetID, Table: source.Table, RowID: rowID, Hash: digest, Expires: time.Now().Add(2 * time.Hour).Unix()}
	if len(identity.Keys) > 0 {
		claim.Keys = map[string]any{}
		for _, name := range identity.Keys {
			claim.Keys[name] = row[name]
		}
	}
	encoded, err := json.Marshal(claim)
	if err != nil {
		return "", err
	}
	payload := base64.RawURLEncoding.EncodeToString(encoded)
	mac := hmac.New(sha256.New, []byte(a.systemPassword))
	mac.Write([]byte(payload))
	return payload + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}

func (a *App) verifyEditorRow(ctx context.Context, cfg *SharedConfig, source EditorSource, token string) (editorRowClaim, error) {
	var claim editorRowClaim
	if token == "" || len(token) > 16384 {
		return claim, Error(400, "invalid_row_token", "请刷新报表后选择记录")
	}
	parts := strings.Split(token, ".")
	if len(parts) != 2 {
		return claim, Error(403, "invalid_row_token", "记录令牌无效")
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[1])
	mac := hmac.New(sha256.New, []byte(a.systemPassword))
	mac.Write([]byte(parts[0]))
	if err != nil || !hmac.Equal(signature, mac.Sum(nil)) {
		return claim, Error(403, "invalid_row_token", "记录令牌无效")
	}
	encoded, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil || json.Unmarshal(encoded, &claim) != nil || claim.Purpose != "resource-row-v1" || claim.UserID != CurrentUser(ctx).ID || claim.ResourceID != cfg.ID || claim.DatasetID != source.DatasetID || claim.Table != source.Table {
		return claim, Error(403, "invalid_row_token", "记录令牌不属于当前用户和报表")
	}
	if claim.Version != cfg.Version || claim.Expires < time.Now().Unix() {
		return claim, Error(409, "stale_row_token", "报表配置或记录令牌已更新，请刷新后重试")
	}
	return claim, nil
}

func editorRowCondition(claim editorRowClaim, identity reportRowIdentity, schema []Field) (string, []any, error) {
	if len(identity.Keys) == 0 {
		if claim.RowID == nil || identity.RowIDAlias == "" {
			return "", nil, Error(403, "invalid_row_token", "记录定位信息无效")
		}
		return "rowid=?", []any{*claim.RowID}, nil
	}
	if len(claim.Keys) != len(identity.Keys) {
		return "", nil, Error(403, "invalid_row_token", "记录主键信息不完整")
	}
	rules := []Filter{}
	for _, name := range identity.Keys {
		value, exists := claim.Keys[name]
		if !exists {
			return "", nil, Error(403, "invalid_row_token", "记录主键信息不完整")
		}
		rules = append(rules, Filter{Field: name, Op: "eq", Value: value})
	}
	clause, args, _, err := compileFilter(combineQueryFilters(rules), fieldMap(schema), func(field Field) (string, []any) { return quoteIdentifier(field.Name), nil })
	return clause, args, err
}

func loadEditorRow(ctx context.Context, tx *sql.Tx, source EditorSource, schema []Field, report ReportConfig, claim editorRowClaim) (map[string]any, string, []any, error) {
	identity, err := reportIdentity(schema, source.Table)
	if err != nil {
		return nil, "", nil, err
	}
	condition, keyArgs, err := editorRowCondition(claim, identity, schema)
	if err != nil {
		return nil, "", nil, err
	}
	where, args, err := editorWhere(report.FixedFilters, schema)
	if err != nil {
		return nil, "", nil, err
	}
	where, args = appendDashboardClause(where, condition), append(args, keyArgs...)
	columns := make([]string, len(schema))
	for i, field := range schema {
		columns[i] = quoteIdentifier(field.Name)
	}
	rows, err := tx.QueryContext(ctx, "SELECT "+strings.Join(columns, ",")+" FROM "+qualifiedTable(source.Table)+where+" LIMIT 2", args...)
	if err != nil {
		return nil, "", nil, err
	}
	_, values, scanErr := scanRows(rows)
	closeErr := rows.Close()
	if scanErr != nil {
		return nil, "", nil, scanErr
	}
	if closeErr != nil {
		return nil, "", nil, closeErr
	}
	if len(values) != 1 {
		return nil, "", nil, Error(409, "row_changed", "记录已删除或已不符合固定筛选，请刷新报表")
	}
	hash, err := editorRowHash(values[0])
	if err != nil {
		return nil, "", nil, err
	}
	if hash != claim.Hash {
		return nil, "", nil, Error(409, "row_changed", "记录已变更，请刷新后重试")
	}
	return values[0], where, args, nil
}

type ResourceRecordOperation struct {
	Action   string         `json:"action"`
	RowToken string         `json:"rowToken,omitempty"`
	Values   map[string]any `json:"values,omitempty"`
}

type ResourceMutateReq struct {
	g.Meta         `path:"/api/v1/resources/{id}/records:mutate" method:"post" tags:"资源访问" summary:"按报表字段能力和记录令牌维护数据"`
	ID             string                    `json:"id" in:"path" v:"required|length:1,100"`
	Version        int64                     `json:"version" v:"min:1"`
	Operations     []ResourceRecordOperation `json:"operations"`
	IdempotencyKey string                    `p:"Idempotency-Key" in:"header" json:"-"`
}

func (c *ResourceController) MutateRecords(ctx context.Context, req *ResourceMutateReq) (*MutationResult, error) {
	// Keep the saved field rules and resource version stable through commit.
	c.App.authMu.Lock()
	defer c.App.authMu.Unlock()
	cfg, _, err := c.App.visibleResource(ctx, req.ID)
	if err != nil {
		return nil, err
	}
	if cfg.Kind != "report" {
		return nil, Error(400, "invalid_resource_kind", "只有报表支持记录维护")
	}
	report, err := editorBody[ReportConfig](cfg.Body)
	if err != nil || report.Source == nil {
		return nil, Error(400, "report_source_required", "请先为报表配置直接数据来源")
	}
	bindings, err := applyReportPermission(ctx, &report)
	if err != nil {
		return nil, err
	}
	if req.Version != cfg.Version {
		return nil, Error(409, "version_conflict", "报表配置已变化，请刷新后重试")
	}
	if len(req.Operations) == 0 || len(req.Operations) > 500 {
		return nil, Error(400, "invalid_operations", "每次提交 1 到 500 个记录操作")
	}
	source, err := normalizedEditorSource(*report.Source)
	if err != nil {
		return nil, err
	}
	if err = RequireTableOperation(ctx, source.Table, "write"); err != nil {
		return nil, err
	}
	key := requestIdempotencyKey(ctx, req.IdempotencyKey)
	if key == "" || len(key) > 200 {
		return nil, Error(400, "idempotency_required", "需要有效的 Idempotency-Key")
	}
	fingerprint, err := requestFingerprint(req)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, c.App.Config.QueryTimeout)
	defer cancel()
	database, err := c.App.DatasetDB(ctx, source.DatasetID)
	if err != nil {
		return nil, err
	}
	if err = lockDatabase(ctx, database); err != nil {
		return nil, err
	}
	defer database.Mu.Unlock()
	schema, err := c.App.rawSchema(ctx, database, source.Table)
	if err != nil {
		return nil, err
	}
	if err = validateEditorFields(report.Fields, schema, true); err != nil {
		return nil, err
	}
	if report.FilterTerm != "" {
		return nil, Error(400, "structured_filter_required", "请使用结构化固定筛选")
	}
	result, err := runIdempotentLocked(ctx, database, CurrentUser(ctx).ID, "report:"+cfg.ID+":"+key, fingerprint, func(tx *sql.Tx) (MutationResult, error) {
		result := MutationResult{}
		for _, operation := range req.Operations {
			allowed := (operation.Action == "insert" && report.CanAdd) || (operation.Action == "update" && report.CanEdit) || (operation.Action == "delete" && report.CanDelete)
			if !allowed {
				return MutationResult{}, Error(403, "report_operation_forbidden", "报表未开放该记录操作")
			}
			where, whereArgs := "", []any{}
			if operation.Action != "insert" {
				claim, err := c.App.verifyEditorRow(ctx, cfg, source, operation.RowToken)
				if err != nil {
					return MutationResult{}, err
				}
				if _, where, whereArgs, err = loadEditorRow(ctx, tx, source, schema, report, claim); err != nil {
					return MutationResult{}, err
				}
			}
			if operation.Action == "delete" {
				if len(operation.Values) != 0 {
					return MutationResult{}, Error(400, "invalid_operation", "删除操作不能携带字段值")
				}
				if _, err = tx.ExecContext(ctx, "DELETE FROM "+qualifiedTable(source.Table)+where, whereArgs...); err != nil {
					return MutationResult{}, err
				}
				result.Deleted++
				continue
			}
			columns, values, err := editorWriteValues(report, schema, operation, bindings)
			if err != nil {
				return MutationResult{}, err
			}
			parts := make([]string, len(columns))
			for index, column := range columns {
				if operation.Action == "insert" {
					parts[index] = "?"
				} else {
					parts[index] = quoteIdentifier(column) + "=?"
				}
			}
			query := "UPDATE " + qualifiedTable(source.Table) + " SET " + strings.Join(parts, ",") + where + " RETURNING *"
			args := append(values, whereArgs...)
			if operation.Action == "insert" {
				quoted := make([]string, len(columns))
				for index, column := range columns {
					quoted[index] = quoteIdentifier(column)
				}
				query = "INSERT INTO " + qualifiedTable(source.Table) + " (" + strings.Join(quoted, ",") + ") VALUES (" + strings.Join(parts, ",") + ") RETURNING *"
				args = values
			}
			rows, err := tx.QueryContext(ctx, query, args...)
			if err != nil {
				return MutationResult{}, err
			}
			_, written, scanErr := scanRows(rows)
			closeErr := rows.Close()
			if scanErr != nil {
				return MutationResult{}, scanErr
			}
			if closeErr != nil {
				return MutationResult{}, closeErr
			}
			if len(written) != 1 {
				return MutationResult{}, Error(409, "row_changed", "记录发生变化，请刷新后重试")
			}
			if err = validateEditorWrittenScope(ctx, tx, schema, report.FixedFilters, written[0]); err != nil {
				return MutationResult{}, err
			}
			if operation.Action == "insert" {
				result.Inserted++
			} else {
				result.Updated++
			}
		}
		return result, nil
	})
	outcome := "success"
	if err != nil {
		outcome = "failed"
	}
	c.App.Audit(ctx, CurrentUser(ctx).ID, "data", "report_mutate", cfg.ID, outcome, 0)
	return &result, err
}

func editorWriteValues(report ReportConfig, schema []Field, operation ResourceRecordOperation, bindings map[string]string) ([]string, []any, error) {
	configured, actual := reportFieldMap(report.Fields), fieldMap(schema)
	values := map[string]any{}
	for name, value := range operation.Values {
		key := strings.ToLower(name)
		if val, bound := bindings[configured[key].FieldName]; bound {
			if operation.Action != "insert" || value != val {
				return nil, nil, Error(403, "report_binding_forbidden", "数据权限关联字段不能修改")
			}
			continue
		}
		field, exists := configured[key]
		if !exists || (operation.Action == "insert" && !field.CanAdd) || (operation.Action == "update" && !field.CanEdit) {
			return nil, nil, Error(403, "report_field_forbidden", "字段未开放该操作："+name)
		}
		if _, duplicate := values[actual[key].Name]; duplicate {
			return nil, nil, Error(400, "duplicate_field", "写入字段重复")
		}
		values[actual[key].Name] = value
	}
	if operation.Action == "insert" {
		for name, val := range bindings {
			if val == "" {
				return nil, nil, Error(403, "report_profile_missing", "用户资料缺少新增记录所需的字段，请联系管理员")
			}
			values[actual[strings.ToLower(name)].Name] = val
		}
		for key, field := range configured {
			name := actual[key].Name
			_, options := parameterArray(field.DefaultData)
			if _, supplied := values[name]; !supplied && field.DefaultData != nil && !options && field.EditType != "下拉选项" && normalizedReportSearch(field) != "下拉选项" {
				values[name] = field.DefaultData
			}
		}
	}
	if len(values) == 0 {
		return nil, nil, Error(400, "empty_values", "请填写至少一个允许操作的字段")
	}
	columns := make([]string, 0, len(values))
	for name := range values {
		columns = append(columns, name)
	}
	sort.Strings(columns)
	args := make([]any, len(columns))
	for index, name := range columns {
		value, err := coerceValue(values[name], actual[strings.ToLower(name)])
		if err != nil {
			return nil, nil, err
		}
		args[index] = value
	}
	return columns, args, nil
}

func validateEditorWrittenScope(ctx context.Context, tx *sql.Tx, schema []Field, filters []Filter, row map[string]any) error {
	clause, args, _, err := compileFilter(combineQueryFilters(filters), fieldMap(schema), func(field Field) (string, []any) {
		return "CAST(? AS " + field.DataType + ")", []any{row[field.Name]}
	})
	if err != nil || clause == "" {
		return err
	}
	var matches bool
	if err = tx.QueryRowContext(ctx, "SELECT COALESCE(("+clause+"),FALSE)", args...).Scan(&matches); err != nil {
		return fmt.Errorf("校验固定筛选失败: %w", err)
	}
	if !matches {
		return Error(403, "report_scope_violation", "保存后的记录必须符合报表固定筛选")
	}
	return nil
}
