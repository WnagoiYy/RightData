package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

const boundResourceSQL = `SELECT c.id,c.kind,COALESCE('[' || NULLIF(n.code,'') || ']','') || c.name AS label
FROM configs c LEFT JOIN resource_numbers n ON n.resource_id=c.id
WHERE c.kind IN ('report','dashboard','h5','screen')`

// Keep existing bindings in sync without changing their hierarchy, grants or creator.
func syncBoundMenuNames(ctx context.Context, tx *sql.Tx, resourceID string) error {
	_, err := tx.ExecContext(ctx, `UPDATE configs AS m SET name=r.label FROM (`+boundResourceSQL+`) AS r
 WHERE m.kind='menu' AND (?='' OR r.id=?) AND m.name<>r.label
 AND json_extract_string(TRY_CAST(m.body AS JSON),'$.resourceId')=r.id`, resourceID, resourceID)
	return err
}

func validateMenuMutation(ctx context.Context, tx *sql.Tx, id, kind, previousKind string, body json.RawMessage, name *string) error {
	if kind != "menu" && previousKind != "menu" {
		return nil
	}
	records, err := menuRecordsWith(ctx, tx)
	if err != nil {
		return err
	}
	var menu MenuPolicy
	if kind == "menu" {
		if err = json.Unmarshal(body, &menu); err != nil {
			return Error(400, "invalid_menu", "菜单配置无效")
		}
	}
	for _, child := range records {
		if child.ParentID == id && (kind != "menu" || menu.ResourceID != "" || menu.Page != "") {
			return Error(409, "menu_has_children", "目录仍有子菜单，不能改为其他类型")
		}
	}
	if kind != "menu" {
		return nil
	}
	records[id] = menuRecord{ID: id, MenuPolicy: menu}
	seen := map[string]bool{id: true}
	for parentID := menu.ParentID; parentID != ""; {
		if seen[parentID] || len(seen) >= 64 {
			return Error(400, "menu_cycle", "菜单父子关系不能成环或超过 64 层")
		}
		parent, exists := records[parentID]
		if !exists || parent.ResourceID != "" || parent.Page != "" {
			return Error(400, "invalid_menu_parent", "父级必须是已存在的菜单目录")
		}
		seen[parentID] = true
		parentID = parent.ParentID
	}
	if menu.ResourceID != "" {
		var resourceKind string
		if err = tx.QueryRowContext(ctx, "SELECT kind,label FROM ("+boundResourceSQL+") WHERE id=?", menu.ResourceID).Scan(&resourceKind, name); errors.Is(err, sql.ErrNoRows) {
			return Error(400, "invalid_menu_resource", "绑定资源不存在")
		} else if err != nil {
			return err
		}
		if resourceKind != menu.ResourceKind {
			return Error(400, "invalid_menu_resource", "菜单绑定的资源类型不一致")
		}
	}
	return nil
}

func validateMenuDelete(ctx context.Context, tx *sql.Tx, id string) error {
	records, err := menuRecordsWith(ctx, tx)
	if err != nil {
		return err
	}
	for _, child := range records {
		if child.ParentID == id {
			return Error(409, "menu_has_children", "目录仍有子菜单，请先移动或删除子菜单")
		}
	}
	return nil
}

func menuNavigationVisible(id string, records map[string]menuRecord) bool {
	seen := map[string]bool{}
	for id != "" {
		menu, exists := records[id]
		if !exists || menu.Hidden || seen[id] || len(seen) >= 64 {
			return false
		}
		seen[id] = true
		id = menu.ParentID
	}
	return true
}
