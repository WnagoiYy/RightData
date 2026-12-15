package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/gogf/gf/v2/frame/g"
)

const tableCatalogDefinition = `CREATE TABLE IF NOT EXISTS _rd_table_catalog (
	dataset_id VARCHAR NOT NULL, schema_name VARCHAR NOT NULL, table_name VARCHAR NOT NULL,
	comment VARCHAR NOT NULL, created_at TIMESTAMPTZ, fields_json VARCHAR NOT NULL,
	PRIMARY KEY (dataset_id, schema_name, table_name))`

type TableInfo struct {
	DatasetID    string     `json:"datasetId"`
	DatabaseFile string     `json:"databaseFile"`
	SchemaName   string     `json:"schemaName"`
	TableName    string     `json:"tableName"`
	Comment      string     `json:"comment"`
	CreatedAt    *time.Time `json:"createdAt"`
}

type TableInfoField struct {
	Name         string  `json:"name"`
	Comment      string  `json:"comment"`
	DataType     string  `json:"dataType"`
	Nullable     bool    `json:"nullable"`
	DefaultValue *string `json:"defaultValue"`
	PrimaryKey   bool    `json:"primaryKey"`
	Ordinal      int     `json:"ordinal"`
	Unique       bool    `json:"unique"`
}

type tableCatalogEntry struct {
	schemaName string
	tableName  string
	comment    string
	fields     []TableInfoField
}

// Read the physical catalog without normalizing types to the supported query subset.
func readTableCatalog(ctx context.Context, db *sql.DB) ([]tableCatalogEntry, error) {
	const query = `WITH key_columns AS (
		SELECT table_oid, unnest(constraint_column_names) AS column_name, constraint_type,
		       len(constraint_column_names) AS column_count
		FROM duckdb_constraints()
		WHERE database_name='vault' AND constraint_type IN ('PRIMARY KEY', 'UNIQUE')
	), keys_by_column AS (
		SELECT table_oid, column_name, bool_or(constraint_type='PRIMARY KEY') AS primary_key,
		       bool_or(constraint_type='UNIQUE' AND column_count=1) AS unique_field
		FROM key_columns GROUP BY table_oid, column_name
	)
	SELECT t.schema_name, t.table_name, coalesce(t.comment, ''), c.column_name,
	       coalesce(c.comment, ''), c.data_type, c.is_nullable, c.column_default,
	       coalesce(k.primary_key, false), c.column_index, coalesce(k.unique_field, false)
	FROM duckdb_tables() t
	JOIN duckdb_columns() c ON c.database_oid=t.database_oid AND c.table_oid=t.table_oid
	LEFT JOIN keys_by_column k ON k.table_oid=c.table_oid AND k.column_name=c.column_name
	WHERE t.database_name='vault' AND NOT t.internal AND NOT t.temporary
	  AND NOT starts_with(lower(t.table_name), '_rd_')
	ORDER BY t.schema_name, t.table_name, c.column_index`
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var entries []tableCatalogEntry
	for rows.Next() {
		var entry tableCatalogEntry
		var field TableInfoField
		if err := rows.Scan(&entry.schemaName, &entry.tableName, &entry.comment, &field.Name, &field.Comment, &field.DataType,
			&field.Nullable, &field.DefaultValue, &field.PrimaryKey, &field.Ordinal, &field.Unique); err != nil {
			return nil, err
		}
		last := len(entries) - 1
		if last < 0 || entries[last].schemaName != entry.schemaName || entries[last].tableName != entry.tableName {
			entries = append(entries, entry)
			last++
		}
		entries[last].fields = append(entries[last].fields, field)
	}
	return entries, rows.Err()
}

// DuckDB has no table creation date. Recover exact times from committed RightData DDL records.
func readTableCreationTimes(ctx context.Context, db *sql.DB) (map[string]time.Time, error) {
	created := make(map[string]time.Time)
	var hasJournal bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM duckdb_tables() WHERE database_name='vault' AND schema_name='main' AND table_name='_rd_operations')`).Scan(&hasJournal); err != nil || !hasJournal {
		return created, err
	}
	const query = `WITH Journal AS (
		SELECT CASE WHEN key=? THEN 'create_table' ELSE json_extract_string(try_cast(result AS JSON), '$.action') END AS action,
		       CASE WHEN key=? THEN 'sales_orders' ELSE lower(json_extract_string(try_cast(result AS JSON), '$.table')) END AS name,
		       created_at
		FROM vault.main._rd_operations
	), Latest AS (
		SELECT action, name, created_at FROM Journal
		WHERE action IN ('create_table','drop_table') AND name IS NOT NULL
		QUALIFY row_number() OVER (PARTITION BY name ORDER BY created_at DESC, action DESC)=1
	)
	SELECT name, created_at FROM Latest WHERE action='create_table'`
	rows, err := db.QueryContext(ctx, query, exampleDatasetKey, exampleDatasetKey)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		var createdAt time.Time
		if err := rows.Scan(&name, &createdAt); err != nil {
			return nil, err
		}
		created[name] = createdAt.UTC()
	}
	return created, rows.Err()
}

// The caller holds the dataset lock, so a later DDL cannot overtake this snapshot.
func (a *App) refreshTableCatalog(ctx context.Context, datasetID string, database *Database) {
	if err := a.writeTableCatalog(ctx, datasetID, database.DB); err != nil {
		a.tableCatalogPending.Store(datasetID, struct{}{})
		slog.Warn("同步数据表目录失败", "datasetId", datasetID, "error", err)
		return
	}
	a.tableCatalogPending.Delete(datasetID)
}

func (a *App) writeTableCatalog(ctx context.Context, datasetID string, db *sql.DB) error {
	entries, err := readTableCatalog(ctx, db)
	if err != nil {
		return err
	}
	created, err := readTableCreationTimes(ctx, db)
	if err != nil {
		return err
	}
	a.tableCatalogMu.Lock()
	defer a.tableCatalogMu.Unlock()
	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM _rd_table_catalog WHERE dataset_id=?`, datasetID); err != nil {
		return err
	}
	if len(entries) > 0 {
		statement, err := tx.PrepareContext(ctx, `INSERT INTO _rd_table_catalog VALUES (?, ?, ?, ?, ?, ?)`)
		if err != nil {
			return err
		}
		defer statement.Close()
		for _, entry := range entries {
			var createdAt *time.Time
			if date, ok := created[strings.ToLower(entry.tableName)]; entry.schemaName == "main" && ok {
				createdAt = &date
			}
			fields, err := json.Marshal(entry.fields)
			if err != nil {
				return err
			}
			if _, err := statement.ExecContext(ctx, datasetID, entry.schemaName, entry.tableName, entry.comment, createdAt, string(fields)); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

func (a *App) refreshRegisteredTableCatalog(ctx context.Context, datasetID string) {
	ctx, cancel := context.WithTimeout(ctx, a.Config.QueryTimeout)
	defer cancel()
	database, err := a.DatasetDB(ctx, datasetID)
	if err == nil {
		err = lockDatabase(ctx, database)
	}
	if err != nil {
		var apiErr *APIError
		if errors.As(err, &apiErr) && apiErr.Code == "dataset_not_found" {
			a.tableCatalogPending.Delete(datasetID)
			return
		}
		a.tableCatalogPending.Store(datasetID, struct{}{})
		slog.Warn("无法读取数据表目录", "datasetId", datasetID, "error", err)
		return
	}
	defer database.Mu.Unlock()
	a.refreshTableCatalog(ctx, datasetID, database)
}

func (a *App) indexTableCatalog(ctx context.Context) error {
	if _, err := a.DB.ExecContext(ctx, `DELETE FROM _rd_table_catalog WHERE NOT EXISTS (
		SELECT 1 FROM data_files WHERE id=dataset_id AND kind='business')`); err != nil {
		return err
	}
	rows, err := a.DB.QueryContext(ctx, `SELECT id FROM data_files WHERE kind='business' ORDER BY id`)
	if err != nil {
		return err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	// Open calls this after synchronous job recovery and before publishing the
	// App or starting workers. Release each engine here so the catalog scan
	// doesn't pin every registered file and its buffer pool for the app lifetime.
	for _, id := range ids {
		a.refreshRegisteredTableCatalog(ctx, id)
		if d := a.handles[id]; d != nil {
			delete(a.handles, id)
			if err := d.DB.Close(); err != nil {
				return err
			}
		}
	}
	return nil
}

type TableInfoDatabase struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	File  string `json:"file"`
	Count int    `json:"count"`
}
type TableInfoListRequest struct {
	DatasetID string `json:"datasetId" in:"query"`
	Search    string `json:"search" in:"query"`
	Page      int    `json:"page" in:"query"`
	Size      int    `json:"size" in:"query"`
	g.Meta    `path:"/api/v1/table-info" method:"get" tags:"Data" summary:"List indexed business tables"`
}

type TableInfoListResponse struct {
	Databases []TableInfoDatabase `json:"databases"`
	Total     int                 `json:"total"`
	Items     []TableInfo         `json:"items"`
}

type TableInfoFieldsRequest struct {
	g.Meta     `path:"/api/v1/table-info/fields" method:"get" tags:"Data" summary:"Read indexed business table columns"`
	DatasetID  string `json:"datasetId" in:"query" v:"required"`
	SchemaName string `json:"schemaName" in:"query" v:"required"`
	TableName  string `json:"tableName" in:"query" v:"required"`
}

type TableInfoFieldsResponse struct {
	Fields []TableInfoField `json:"fields"`
}

func (c *DataController) TableInfoList(ctx context.Context, req *TableInfoListRequest) (*TableInfoListResponse, error) {
	if _, err := RequirePage(ctx, "data.read", "table-info"); err != nil {
		return nil, err
	}
	c.App.tableCatalogPending.Range(func(key, _ any) bool {
		c.App.refreshRegisteredTableCatalog(ctx, key.(string))
		return ctx.Err() == nil
	})
	tx, err := c.App.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	response := &TableInfoListResponse{Items: []TableInfo{}, Databases: []TableInfoDatabase{}}
	const source = " FROM _rd_table_catalog t JOIN data_files f ON f.id=t.dataset_id AND f.kind='business'"
	dbs, err := tx.QueryContext(ctx, "SELECT f.id,coalesce(nullif(f.database_name,''),f.name),f.name,count(*)"+source+" GROUP BY f.id,f.database_name,f.name ORDER BY 2,3")
	if err != nil {
		return nil, err
	}
	for dbs.Next() {
		var d TableInfoDatabase
		if err = dbs.Scan(&d.ID, &d.Name, &d.File, &d.Count); err != nil {
			dbs.Close()
			return nil, err
		}
		response.Databases = append(response.Databases, d)
	}
	if err = dbs.Err(); err != nil {
		return nil, err
	}
	clause := source + " WHERE (?='' OR f.id=?) AND contains(lower(t.schema_name||'.'||t.table_name||' '||t.comment),lower(?))"
	args := []any{req.DatasetID, req.DatasetID, strings.TrimSpace(req.Search)}
	if err = tx.QueryRowContext(ctx, "SELECT count(*)"+clause, args...).Scan(&response.Total); err != nil {
		return nil, err
	}
	query := "SELECT f.id,f.name,t.schema_name,t.table_name,t.comment,t.created_at" + clause + " ORDER BY f.name,t.schema_name,t.table_name,f.id"
	if req.Size > 0 {
		if req.Size > 200 {
			req.Size = 200
		}
		if req.Page < 1 || req.Page > 10000000 {
			req.Page = 1
		}
		query += " LIMIT ? OFFSET ?"
		args = append(args, req.Size, (req.Page-1)*req.Size)
	}
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var item TableInfo
		if err := rows.Scan(&item.DatasetID, &item.DatabaseFile, &item.SchemaName, &item.TableName, &item.Comment, &item.CreatedAt); err != nil {
			return nil, err
		}
		if item.CreatedAt != nil {
			value := item.CreatedAt.UTC()
			item.CreatedAt = &value
		}
		response.Items = append(response.Items, item)
	}
	return response, rows.Err()
}

func (c *DataController) TableInfoFields(ctx context.Context, req *TableInfoFieldsRequest) (*TableInfoFieldsResponse, error) {
	if _, err := RequirePage(ctx, "data.read", "table-info"); err != nil {
		return nil, err
	}
	if _, pending := c.App.tableCatalogPending.Load(req.DatasetID); pending {
		c.App.refreshRegisteredTableCatalog(ctx, req.DatasetID)
	}
	var raw string
	err := c.App.DB.QueryRowContext(ctx, `SELECT t.fields_json FROM _rd_table_catalog t
		JOIN data_files f ON f.id=t.dataset_id AND f.kind='business'
		WHERE t.dataset_id=? AND t.schema_name=? AND t.table_name=?`, req.DatasetID, req.SchemaName, req.TableName).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Error(404, "table_not_found", "数据表不存在")
	}
	if err != nil {
		return nil, err
	}
	var response TableInfoFieldsResponse
	if err := json.Unmarshal([]byte(raw), &response.Fields); err != nil {
		return nil, err
	}
	return &response, nil
}
