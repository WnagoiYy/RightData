package app

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
)

// Resource and query access is derived from menu assignments and data grants.
// Discard the retired per-config permission list, including from older clients.
func withoutConfigAccess(kind string, body json.RawMessage) json.RawMessage {
	if !isResourceKind(kind) && kind != "menu" && kind != "query" {
		return body
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(body, &fields) != nil || fields == nil {
		return body
	}
	if _, exists := fields["permissions"]; !exists {
		return body
	}
	delete(fields, "permissions")
	cleaned, err := json.Marshal(fields)
	if err != nil {
		return body
	}
	return cleaned
}

func migrateConfigAccess(ctx context.Context, tx *sql.Tx) error {
	rows, err := tx.QueryContext(ctx, `SELECT id,kind,body FROM configs WHERE kind IN ('report','dashboard','h5','screen','menu','query')`)
	if err != nil {
		return err
	}
	type change struct {
		id   string
		body json.RawMessage
	}
	var changes []change
	for rows.Next() {
		var id, kind, body string
		if err = rows.Scan(&id, &kind, &body); err != nil {
			rows.Close()
			return err
		}
		cleaned := withoutConfigAccess(kind, json.RawMessage(body))
		if !bytes.Equal(cleaned, []byte(body)) {
			changes = append(changes, change{id, cleaned})
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, item := range changes {
		if _, err = tx.ExecContext(ctx, `UPDATE configs SET body=? WHERE id=?`, string(item.body), item.id); err != nil {
			return err
		}
	}
	return nil
}
