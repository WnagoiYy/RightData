package app

import (
	"context"
	"errors"
)

const auditColumns = `(id VARCHAR PRIMARY KEY,created_at TIMESTAMP NOT NULL,actor_id VARCHAR NOT NULL,category VARCHAR NOT NULL,action VARCHAR NOT NULL,target VARCHAR NOT NULL,outcome VARCHAR NOT NULL,duration_ms BIGINT NOT NULL,request_id VARCHAR NOT NULL,actor_name VARCHAR NOT NULL DEFAULT '')`

// Each transaction writes to one DuckDB file. The source is retired only
// after the log copy commits and all original rows have been verified.
func (a *App) initializeLogStore(ctx context.Context) error {
	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var legacy []string
	for _, table := range []struct {
		name, definition string
		actor            bool
	}{
		{"audit", auditColumns, true},
		{"query_logs", `(id VARCHAR PRIMARY KEY,created_at TIMESTAMP NOT NULL,actor_id VARCHAR NOT NULL,dataset_id VARCHAR NOT NULL,table_name VARCHAR NOT NULL,source VARCHAR NOT NULL,query_kind VARCHAR NOT NULL,sql_template VARCHAR NOT NULL,outcome VARCHAR NOT NULL,duration_ms BIGINT NOT NULL,request_id VARCHAR NOT NULL,actor_name VARCHAR NOT NULL DEFAULT '')`, true},
		{"client_events", `(actor_id VARCHAR NOT NULL,event_id VARCHAR NOT NULL,fingerprint VARCHAR NOT NULL,instance_id VARCHAR NOT NULL,category VARCHAR NOT NULL,action VARCHAR NOT NULL,target_id VARCHAR NOT NULL,outcome VARCHAR NOT NULL,occurred_at VARCHAR NOT NULL,received_at TIMESTAMP NOT NULL,applied BOOLEAN NOT NULL,audit_id VARCHAR NOT NULL,PRIMARY KEY(actor_id,event_id),actor_name VARCHAR NOT NULL DEFAULT '')`, true},
		{"client_event_latest", `(actor_id VARCHAR NOT NULL,target_id VARCHAR NOT NULL,stage VARCHAR NOT NULL,event_id VARCHAR NOT NULL,occurred_at VARCHAR NOT NULL,PRIMARY KEY(actor_id,target_id,stage))`, false},
	} {
		dst := "rdlog.main." + table.name
		if _, err = tx.ExecContext(ctx, "CREATE TABLE IF NOT EXISTS "+dst+" "+table.definition); err != nil {
			return err
		}
		var exists bool
		if err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM duckdb_tables() WHERE database_name='vault' AND schema_name='main' AND table_name=?)", table.name).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			continue
		}
		src := "vault.main." + table.name
		projection := "s.*"
		if table.actor {
			projection += ", COALESCE((SELECT username FROM users u WHERE u.id=s.actor_id),'') AS actor_name"
		}
		if _, err = tx.ExecContext(ctx, "INSERT INTO "+dst+" BY NAME SELECT "+projection+" FROM "+src+" s ON CONFLICT DO NOTHING"); err != nil {
			return err
		}
		// Old installations can have the same columns in a different order.
		var fields string
		if err = tx.QueryRowContext(ctx, `SELECT string_agg('"' || replace(column_name,'"','""') || '"', ',' ORDER BY ordinal_position)
			FROM information_schema.columns WHERE table_catalog='vault' AND table_schema='main' AND table_name=?`, table.name).Scan(&fields); err != nil {
			return err
		}
		var missing bool
		if err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT "+fields+" FROM "+src+" EXCEPT SELECT "+fields+" FROM "+dst+")").Scan(&missing); err != nil {
			return err
		}
		if missing {
			return errors.New("历史日志校验失败: " + table.name)
		}
		legacy = append(legacy, src)
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	if len(legacy) > 0 {
		if _, err = a.DB.ExecContext(ctx, "CHECKPOINT rdlog"); err != nil {
			return err
		}
		cleanup, err := a.DB.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer cleanup.Rollback()
		for _, src := range legacy {
			if _, err = cleanup.ExecContext(ctx, "DROP TABLE "+src); err != nil {
				return err
			}
		}
		if err = cleanup.Commit(); err != nil {
			return err
		}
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
