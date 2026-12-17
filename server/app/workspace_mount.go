package app

import (
	"context"
	"sort"
	"strings"
)

// Only the registry can supply a filename. Resolve public SQL names to stable
// catalogs and lock the participating datasets in a consistent order.
func (a *App) mountWorkspace(ctx context.Context, id string, primary *Database, batch []workspaceStatement) (func(), error) {
	datasets, err := a.ListDatasets(ctx)
	if err != nil {
		return nil, err
	}
	aliases := map[string]string{}
	for _, d := range datasets {
		aliases[strings.ToLower(d.SQLName)] = d.ID
		aliases[strings.ToLower("db_"+d.ID)] = d.ID
	}
	var refs []workspaceRef
	for index := range batch {
		s := &batch[index]
		var text strings.Builder
		start := 0
		for i, word := range s.tokens {
			if i == 0 || i+1 >= len(s.tokens) || s.tokens[i+1] != "." {
				continue
			}
			target, ok := aliases[word]
			if !ok {
				continue
			}
			prev := s.tokens[i-1]
			if !dashboardEnum(prev, "from", "join", "into", "update", "table", "view", "index", "using", "exists", "describe", "desc", "summarize", "pivot", "unpivot", "truncate", ",") && !(i+3 < len(s.tokens) && s.tokens[i+3] == ".") {
				continue
			}
			if target != id && (s.write || s.ddl) && (dashboardEnum(prev, "into", "update", "view", "index", "exists", "truncate") || prev == "table" && s.ddl || prev == "from" && i >= 2 && s.tokens[i-2] == "delete") {
				return nil, sqlDenied()
			}
			refs = append(refs, workspaceReference(s.tokens, i))
			p := s.positions[i]
			text.WriteString(s.text[start:p[0]])
			text.WriteString(quoteIdentifier("db_" + target))
			start = p[1]
		}
		if start != 0 {
			text.WriteString(s.text[start:])
			s.text = text.String()
		}
	}
	if err = workspaceViewRefs(ctx, primary, batch, &refs); err != nil {
		return nil, err
	}
	mounts := map[string]*Database{id: primary}
	ids := []string{id}
	// Follow references in persisted views, including chains across catalogs.
	seen := map[workspaceRef]bool{}
	for len(refs) > 0 {
		ref := refs[0]
		refs = refs[1:]
		other, ok := aliases[ref.catalog]
		if !ok || seen[ref] {
			continue
		}
		seen[ref] = true
		db := mounts[other]
		if db == nil {
			db, err = a.DatasetDB(ctx, other)
			if err != nil {
				return nil, err
			}
			mounts[other] = db
			ids = append(ids, other)
		}
		if err = workspaceViewRefs(ctx, db, []workspaceStatement{{tokens: []string{ref.table}}}, &refs); err != nil {
			return nil, err
		}
	}
	sort.Strings(ids)
	var ddl, write bool
	for _, s := range batch {
		ddl = ddl || s.ddl
		write = write || s.write
	}
	var held []func()
	release := func() {
		for i := len(held) - 1; i >= 0; i-- {
			held[i]()
		}
	}
	for _, key := range ids {
		db := mounts[key]
		var unlock func()
		switch {
		case db == primary && ddl:
			err = lockDatabase(ctx, db)
			unlock = db.Mu.Unlock
		case db == primary && write:
			err = db.lockWrite(ctx)
			unlock = db.unlockWrite
		default:
			err = db.share(ctx)
			unlock = db.unshare
		}
		if err != nil {
			release()
			return nil, err
		}
		held = append(held, unlock)
	}
	return release, nil
}

func sqlDatasetNames(items []DatasetSummary) {
	counts := map[string]int{}
	for _, item := range items {
		counts[strings.ToLower(item.Name)]++
	}
	for i, item := range items {
		name := strings.ToLower(item.Name)
		items[i].SQLName = item.Name
		if counts[name] > 1 || name == "" || strings.ContainsAny(name, "/\\") || strings.HasPrefix(name, "db_") || strings.HasPrefix(name, "_rd_") || dashboardEnum(name, "main", "memory", "temp", "vault", "system", "rdlog", "rdattachments", "information_schema", "pg_catalog") {
			items[i].SQLName = "db_" + item.ID
		}
	}
}

type workspaceRef struct{ catalog, table string }

func workspaceReference(tokens []string, i int) workspaceRef {
	ref := workspaceRef{catalog: tokens[i]}
	if i+4 < len(tokens) && tokens[i+3] == "." && tokens[i+2] == "main" {
		ref.table = tokens[i+4]
	} else if i+2 < len(tokens) {
		ref.table = tokens[i+2]
	}
	return ref
}

func workspaceViewRefs(ctx context.Context, db *Database, batch []workspaceStatement, refs *[]workspaceRef) error {
	if err := db.share(ctx); err != nil {
		return err
	}
	defer db.unshare()
	rows, err := db.DB.QueryContext(ctx, `SELECT view_name,sql FROM duckdb_views() WHERE database_name=current_database() AND schema_name='main' AND NOT internal AND NOT temporary`)
	if err != nil {
		return err
	}
	defer rows.Close()
	views := map[string]string{}
	for rows.Next() {
		var name, definition string
		if err := rows.Scan(&name, &definition); err != nil {
			return err
		}
		views[strings.ToLower(name)] = definition
	}
	if err := rows.Err(); err != nil {
		return err
	}
	queue := append([]workspaceStatement(nil), batch...)
	for len(queue) > 0 && len(views) > 0 {
		s := queue[0]
		queue = queue[1:]
		for _, word := range s.tokens {
			definition, ok := views[word]
			if !ok {
				continue
			}
			delete(views, word)
			parsed, err := workspaceStatements(definition)
			if err != nil {
				continue
			}
			for _, v := range parsed {
				for i := range v.tokens {
					if i+1 < len(v.tokens) && v.tokens[i+1] == "." {
						*refs = append(*refs, workspaceReference(v.tokens, i))
					}
				}
				queue = append(queue, v)
			}
		}
	}
	return nil
}

// Ordinary tables keep their original locking path. A view can reference
// another business catalog, including through other local views.
func (a *App) lockDatasetRead(ctx context.Context, id, table string, db *Database) (func(), error) {
	if err := db.share(ctx); err != nil {
		return nil, err
	}
	isView, err := db.isView(ctx, table)
	if err != nil {
		db.unshare()
		return nil, err
	}
	if !isView {
		return db.unshare, nil
	}
	db.unshare()
	return a.mountWorkspace(ctx, id, db, []workspaceStatement{{tokens: []string{strings.ToLower(table)}}})
}

func (db *Database) isView(ctx context.Context, table string) (bool, error) {
	db.viewMu.Lock()
	defer db.viewMu.Unlock()
	if db.views == nil {
		rows, err := db.DB.QueryContext(ctx, `SELECT view_name FROM duckdb_views() WHERE database_name=current_database() AND schema_name='main' AND NOT internal AND NOT temporary`)
		if err != nil {
			return false, err
		}
		names := map[string]bool{}
		for rows.Next() {
			var name string
			if err = rows.Scan(&name); err != nil {
				break
			}
			names[strings.ToLower(name)] = true
		}
		rows.Close()
		if err == nil {
			err = rows.Err()
		}
		if err != nil {
			return false, err
		}
		db.views = names
	}
	return db.views[strings.ToLower(table)], nil
}

func (a *App) borrowReader(ctx context.Context, id, table string, db *Database, report bool) (*Database, func(), error) {
	slots := db.readers
	if report {
		slots = db.reports
	}
	select {
	case <-ctx.Done():
		return nil, nil, ctx.Err()
	case reader := <-slots:
		release, err := a.lockDatasetRead(ctx, id, table, db)
		if err != nil {
			slots <- reader
			return nil, nil, err
		}
		return reader, func() { slots <- reader; release() }, nil
	}
}
