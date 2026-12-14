package app

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"sync"
	"time"
)

const insertAccessBatch = `INSERT INTO rdlog.main.audit SELECT
	unnest(?::VARCHAR[]), unnest(?::TIMESTAMP[]), unnest(?::VARCHAR[]), unnest(?::VARCHAR[]),
	unnest(?::VARCHAR[]), unnest(?::VARCHAR[]), unnest(?::VARCHAR[]), unnest(?::BIGINT[]),
	unnest(?::VARCHAR[]), unnest(?::VARCHAR[])`

const insertQueryBatch = `INSERT INTO rdlog.main.query_logs SELECT
	unnest(?::VARCHAR[]), unnest(?::TIMESTAMP[]), unnest(?::VARCHAR[]), unnest(?::VARCHAR[]),
	unnest(?::VARCHAR[]), unnest(?::VARCHAR[]), unnest(?::VARCHAR[]), unnest(?::VARCHAR[]),
	unnest(?::VARCHAR[]), unnest(?::BIGINT[]), unnest(?::VARCHAR[]), unnest(?::VARCHAR[])`

type auditRow struct {
	event, query []any
}

func eventValues(ctx context.Context, u *User, category, action, target, outcome string, duration time.Duration) []any {
	return []any{NewID(), time.Now().UTC(), u.ID, category, action, target, outcome, duration.Milliseconds(), RequestID(ctx), u.Username}
}

func queryValues(ctx context.Context, u *User, datasetID, table, kind, template, outcome string, duration time.Duration) []any {
	return []any{NewID(), time.Now().UTC(), u.ID, datasetID, table, QuerySource(ctx), kind, template, outcome, duration.Milliseconds(), RequestID(ctx), u.Username}
}

func (a *App) auditDataQuery(ctx context.Context, req QueryRequest, template, outcome string, duration time.Duration) {
	u := CurrentUser(ctx)
	if u == nil {
		return
	}
	target := req.DatasetID + "/" + req.Table
	if template != "" && u.Username != "" && a.queryInsert != nil {
		query := queryValues(ctx, u, req.DatasetID, req.Table, QueryKind(ctx), template, outcome, duration)
		a.writeLogs(ctx, eventValues(ctx, u, "data", "query", target, outcome, duration), query)
		return
	}
	if template != "" {
		a.QueryAudit(ctx, req.DatasetID, req.Table, QueryKind(ctx), template, outcome, duration)
	}
	a.Audit(ctx, u.ID, "data", "query", target, outcome, duration)
}

type auditBatch struct {
	rows  []auditRow
	done  chan struct{}
	retry bool
}

// Only combine callers already waiting for a commit. The first caller writes
// immediately. No timer, background goroutine or acknowledgement before commit.
type auditQueue struct {
	mu      sync.Mutex
	writers sync.WaitGroup
	active  chan struct{}
	waiting *auditBatch
	closed  bool
}

func (a *App) writeLogs(ctx context.Context, event, query []any) {
	row := auditRow{event: event, query: query}
	q := &a.logWrites
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		a.writeSingleAudit(ctx, row)
		return
	}
	q.writers.Add(1)
	defer q.writers.Done()
	if b := q.waiting; b != nil {
		if len(b.rows) >= 32 {
			q.mu.Unlock()
			a.writeSingleAudit(ctx, row)
			return
		}
		b.rows = append(b.rows, row)
		q.mu.Unlock()
		<-b.done
		if b.retry {
			a.writeSingleAudit(ctx, row)
		}
		return
	}
	b := &auditBatch{rows: []auditRow{row}, done: make(chan struct{})}
	prev := q.active
	if prev == nil {
		q.active = b.done
	} else {
		q.waiting = b
	}
	q.mu.Unlock()
	if prev != nil {
		<-prev // The previous writer detaches this batch before waking us.
	}
	a.flushAuditBatch(ctx, b)
	// Retry in each original caller with its own write deadline. A conflicting
	// row must not consume other callers' time. Reuse IDs on ambiguous commits.
	if b.retry {
		a.writeSingleAudit(ctx, row)
	}
}

func (a *App) flushAuditBatch(ctx context.Context, b *auditBatch) {
	q := &a.logWrites
	defer func() {
		q.mu.Lock()
		q.active = nil
		if q.waiting != nil {
			q.active, q.waiting = q.waiting.done, nil
		}
		close(b.done)
		q.mu.Unlock()
	}()
	row := b.rows[0]
	if len(b.rows) == 1 && (row.event == nil || row.query == nil) {
		a.writeSingleAudit(ctx, row)
		return
	}
	b.retry = true
	b.retry = a.commitLogs(ctx, b.rows) != nil
}

func (a *App) commitLogs(ctx context.Context, rows []auditRow) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	var events, queries [][]any
	for _, row := range rows {
		if row.event != nil {
			events = append(events, row.event)
		}
		if row.query != nil {
			queries = append(queries, row.query)
		}
	}
	// Both tables belong to the same encrypted log catalog. If both need a
	// write, share the commit while retaining two independently keyed records.
	var tx *sql.Tx
	if len(events) > 0 && len(queries) > 0 {
		var err error
		tx, err = a.DB.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
	}
	if err := insertLogRows(ctx, tx, a.accessInsert, a.accessBatch, events); err != nil {
		return err
	}
	if err := insertLogRows(ctx, tx, a.queryInsert, a.queryBatch, queries); err != nil {
		return err
	}
	if tx != nil {
		return tx.Commit()
	}
	return nil
}

func insertLogRows(ctx context.Context, tx *sql.Tx, single, batch *sql.Stmt, rows [][]any) error {
	if len(rows) == 0 {
		return nil
	}
	stmt, args := single, rows[0]
	if len(rows) > 1 {
		stmt, args = batch, make([]any, len(rows[0]))
		for i := range args {
			column := make([]any, len(rows))
			for j, row := range rows {
				column[j] = row[i]
			}
			args[i] = column
		}
	}
	if tx != nil {
		stmt = tx.StmtContext(ctx, stmt)
	}
	result, err := stmt.ExecContext(ctx, args...)
	if err != nil {
		return err
	}
	if count, err := result.RowsAffected(); err != nil || count != int64(len(rows)) {
		return errors.New("unexpected log batch row count")
	}
	return nil
}

func (a *App) writeSingleAudit(ctx context.Context, row auditRow) {
	if row.query != nil {
		logCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		_, err := a.queryInsert.ExecContext(logCtx, row.query...)
		cancel()
		if err != nil {
			slog.Warn("写入查询记录失败", "requestId", RequestID(ctx))
		}
	}
	if row.event != nil {
		logCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		_, err := a.accessInsert.ExecContext(logCtx, row.event...)
		cancel()
		if err != nil {
			slog.Warn("写入审计记录失败", "requestId", RequestID(ctx))
		}
	}
}

func (q *auditQueue) drain() {
	q.mu.Lock()
	q.closed = true
	q.mu.Unlock()
	q.writers.Wait()
}
