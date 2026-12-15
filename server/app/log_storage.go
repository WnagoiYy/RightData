package app

import (
	"context"
)

const auditColumns = `(id VARCHAR PRIMARY KEY,created_at TIMESTAMP NOT NULL,actor_id VARCHAR NOT NULL,category VARCHAR NOT NULL,action VARCHAR NOT NULL,target VARCHAR NOT NULL,outcome VARCHAR NOT NULL,duration_ms BIGINT NOT NULL,request_id VARCHAR NOT NULL,actor_name VARCHAR NOT NULL DEFAULT '')`

func (a *App) initializeLogStore(ctx context.Context) error {
	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, table := range []struct {
		name, definition string
	}{
		{"audit", auditColumns},
		{"query_logs", `(id VARCHAR PRIMARY KEY,created_at TIMESTAMP NOT NULL,actor_id VARCHAR NOT NULL,dataset_id VARCHAR NOT NULL,table_name VARCHAR NOT NULL,source VARCHAR NOT NULL,query_kind VARCHAR NOT NULL,sql_template VARCHAR NOT NULL,outcome VARCHAR NOT NULL,duration_ms BIGINT NOT NULL,request_id VARCHAR NOT NULL,actor_name VARCHAR NOT NULL DEFAULT '')`},
		{"client_events", `(actor_id VARCHAR NOT NULL,event_id VARCHAR NOT NULL,fingerprint VARCHAR NOT NULL,category VARCHAR NOT NULL,action VARCHAR NOT NULL,target_id VARCHAR NOT NULL,outcome VARCHAR NOT NULL,occurred_at VARCHAR NOT NULL,received_at TIMESTAMP NOT NULL,applied BOOLEAN NOT NULL,audit_id VARCHAR NOT NULL,PRIMARY KEY(actor_id,event_id),actor_name VARCHAR NOT NULL DEFAULT '')`},
		{"client_event_latest", `(actor_id VARCHAR NOT NULL,target_id VARCHAR NOT NULL,stage VARCHAR NOT NULL,event_id VARCHAR NOT NULL,occurred_at VARCHAR NOT NULL,PRIMARY KEY(actor_id,target_id,stage))`},
	} {
		dst := "rdlog.main." + table.name
		if _, err = tx.ExecContext(ctx, "CREATE TABLE IF NOT EXISTS "+dst+" "+table.definition); err != nil {
			return err
		}
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	return a.flushPendingAudit(ctx)
}

// Screen mutations enqueue their audit in the same system transaction. A
// crash between delivery and acknowledgement is safe to replay by audit ID.
func (a *App) flushPendingAudit(ctx context.Context) error {
	if _, err := a.DB.ExecContext(ctx, `INSERT INTO rdlog.main.audit BY NAME SELECT * FROM _rd_pending_audit ON CONFLICT DO NOTHING`); err != nil {
		return err
	}
	_, err := a.DB.ExecContext(ctx, `DELETE FROM _rd_pending_audit WHERE id IN (SELECT id FROM rdlog.main.audit)`)
	return err
}
