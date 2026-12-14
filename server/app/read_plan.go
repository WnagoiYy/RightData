package app

import (
	"context"
	"database/sql"
)

// Only for compiler-generated SELECTs on a locked business database. One
// template per slot, no result cache. A one-off query uses the ordinary
// QueryContext path, and a different template evicts the previous statement.
type recentSelect struct {
	template string
	stmt     *sql.Stmt
}

func (s *recentSelect) prepare(ctx context.Context, db *sql.DB, query string, args []any) *sql.Stmt {
	// Drivers can retain bindings on a prepared statement. Keep large filter
	// lists and large strings on the short-lived statement path.
	if len(query) > 4096 || len(args) > 32 {
		return nil
	}
	size := 0
	for _, arg := range args {
		switch value := arg.(type) {
		case string:
			size += len(value)
		case []byte:
			size += len(value)
		}
	}
	if size > 4096 {
		return nil
	}
	if s.template != query {
		if s.stmt != nil {
			s.stmt.Close()
		}
		*s = recentSelect{template: query}
		return nil
	}
	if s.stmt == nil {
		stmt, err := db.PrepareContext(ctx, query)
		if err != nil {
			return nil
		}
		s.stmt = stmt
	}
	return s.stmt
}

// Prepare before BeginTx. The transaction holds the file's sole connection
// until the caller has read both the page and its totals.
func (db *Database) openPage(ctx context.Context, query string, args []any) (*sql.Tx, *sql.Rows, error) {
	stmt := db.page.prepare(ctx, db.DB, query, args)
	tx, err := db.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, nil, err
	}
	var rows *sql.Rows
	if stmt != nil {
		rows, err = tx.StmtContext(ctx, stmt).QueryContext(ctx, args...)
	} else {
		rows, err = tx.QueryContext(ctx, query, args...)
	}
	if err != nil {
		tx.Rollback()
		return nil, nil, err
	}
	return tx, rows, nil
}
