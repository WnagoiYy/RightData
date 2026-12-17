package app

import (
	"context"
	"database/sql"
	"errors"
	"hash/maphash"
	"slices"
	"strconv"
	"strings"
)

// Keep the input as text until assignment so DuckDB performs the same casts
// as the single-row path. Return the first row not fully applied, including
// when an entire batch has to be rolled back.
func batchImport(ctx context.Context, tx *sql.Tx, table, mode string, columns []string, schema map[string]importColumn, keys []int, csv *importCSV, end int, result *jobArtifact) (int, error) {
	exprs := make([]string, len(columns))
	for i, col := range columns {
		exprs[i] = "unnest(?::VARCHAR[]) AS " + col
	}
	source := "SELECT " + strings.Join(exprs, ",")
	query := "INSERT INTO " + jobQuote(table) + " (" + strings.Join(columns, ",") + ") " + source
	if len(keys) > 0 {
		keyColumns := make([]importColumn, len(keys))
		for i, k := range keys {
			keyColumns[i] = schema[strings.ToLower(csv.cell(0, k).Text)]
		}
		ok, err := independentImportKeys(ctx, tx, table, keys, keyColumns, csv)
		if err != nil || !ok {
			return 1, err
		}
		query = mergeCSVQuery(table, mode, source, columns, keys, keyColumns)
	}
	stmt, err := tx.PrepareContext(ctx, query)
	if err != nil {
		return 1, err
	}
	defer stmt.Close()

	args := make([]any, len(columns))
	for start := 1; start < end; {
		if err := ctx.Err(); err != nil {
			return start, err
		}
		n := min(end-start, 1024, 8192/len(columns))
		for i := range columns {
			values := make([]any, n)
			for j := range n {
				cell := csv.cell(start+j, i)
				if cell.Quoted || cell.Text != `\N` {
					values[j] = cell.Text
				}
			}
			args[i] = values
		}
		if len(keys) == 0 {
			res, err := stmt.ExecContext(ctx, args...)
			if err != nil {
				return start, err
			}
			if count, err := res.RowsAffected(); err != nil || count != int64(n) {
				return start, errors.New("unexpected CSV batch row count")
			}
			result.Inserted += int64(n)
		} else if err := mergeCSVBatch(ctx, stmt, args, mode, n, result); err != nil {
			return start, err
		}
		start += n
	}
	return end, nil
}

// A set-based merge is only equivalent for independent keys. Other schemas,
// duplicate text, NULLs and aliases like "01" vs "1" use the original order.
func independentImportKeys(ctx context.Context, tx *sql.Tx, table string, keys []int, columns []importColumn, csv *importCSV) (bool, error) {
	names := make([]any, len(columns))
	for i, col := range columns {
		switch col.DataType {
		case "VARCHAR", "TINYINT", "SMALLINT", "INTEGER", "BIGINT":
			names[i] = col.Name
		default:
			return false, nil
		}
	}
	var safe bool
	err := tx.QueryRowContext(ctx, `SELECT EXISTS (
		SELECT 1 FROM duckdb_tables() t JOIN duckdb_constraints() c
		  ON c.database_oid=t.database_oid AND c.table_oid=t.table_oid
		WHERE t.database_name=current_database() AND t.schema_name='main' AND t.table_name=?
		  AND c.constraint_type='PRIMARY KEY' AND list_sort(c.constraint_column_names)=list_sort(?::VARCHAR[])
		  AND t.index_count=1 AND t.check_constraint_count=0
		  AND current_setting('default_collation')='' AND NOT contains(upper(t.sql),'COLLATE')
	)`, table, names).Scan(&safe)
	if err != nil || !safe {
		return false, err
	}
	// Never retain a second copy of every composite key. Equal keys always
	// hash identically. A collision only selects the exact, ordered row path.
	seen := make(map[uint64]struct{}, csv.height-1)
	var digest maphash.Hash
	for row := 1; row < csv.height; row++ {
		digest.Reset()
		for i, k := range keys {
			cell := csv.cell(row, k)
			if !cell.Quoted && cell.Text == `\N` {
				return false, nil
			}
			if columns[i].DataType != "VARCHAR" {
				value, err := strconv.ParseInt(cell.Text, 10, 64)
				if err != nil || strconv.FormatInt(value, 10) != cell.Text {
					return false, nil
				}
			}
			digest.WriteString(cell.Text)
			digest.WriteByte(0) // parseStrictCSV rejects NUL.
		}
		key := digest.Sum64()
		if _, exists := seen[key]; exists {
			return false, nil
		}
		seen[key] = struct{}{}
	}
	return true, nil
}

func mergeCSVQuery(table, mode, source string, columns []string, keys []int, keyColumns []importColumn) string {
	on := make([]string, len(keys))
	for i, k := range keys {
		on[i] = "d." + columns[k] + "=CAST(s." + columns[k] + " AS " + keyColumns[i].DataType + ")"
	}
	values := make([]string, len(columns))
	var sets []string
	for i, col := range columns {
		values[i] = "s." + col
		if mode == "merge" && !slices.Contains(keys, i) {
			sets = append(sets, col+"="+values[i])
		}
	}
	query := "MERGE INTO " + jobQuote(table) + " AS d USING (" + source + ") AS s ON " + strings.Join(on, " AND ")
	if len(sets) > 0 {
		query += " WHEN MATCHED THEN UPDATE SET " + strings.Join(sets, ",")
	}
	return query + " WHEN NOT MATCHED THEN INSERT (" + strings.Join(columns, ",") +
		") VALUES (" + strings.Join(values, ",") + ") RETURNING merge_action"
}

func mergeCSVBatch(ctx context.Context, stmt *sql.Stmt, args []any, mode string, n int, result *jobArtifact) error {
	rows, err := stmt.QueryContext(ctx, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var action string
		if err := rows.Scan(&action); err != nil {
			return err
		}
		switch action {
		case "INSERT":
			result.Inserted++
		case "UPDATE":
			result.Updated++
		default:
			return errors.New("unexpected CSV merge action")
		}
		n--
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if mode == "skip_existing" {
		result.Skipped += int64(n)
	} else {
		// A key-only match is counted as updated without rewriting the row.
		result.Updated += int64(n)
	}
	return rows.Close()
}
