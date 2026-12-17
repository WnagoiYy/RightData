package app

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"os"
	"path/filepath"

	"github.com/duckdb/duckdb-go/v2"
)

// Only admin owns the engine. Closing a dataset pool must not close its siblings.
type businessEngine struct {
	admin *sql.DB
	base  driver.Connector
}

type catalogConnector struct {
	driver.Connector
	catalog string
}

func (c catalogConnector) Connect(ctx context.Context) (driver.Conn, error) {
	raw, err := c.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	if _, err = raw.(driver.ExecerContext).ExecContext(ctx, "USE "+quoteIdentifier(c.catalog), nil); err != nil {
		raw.Close()
		return nil, err
	}
	return raw, nil
}

func newBusinessEngine(ctx context.Context, dir string) (*businessEngine, error) {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	temp := filepath.Join(dir, "tmp")
	if err = os.MkdirAll(temp, 0700); err != nil {
		return nil, err
	}
	base, err := duckdb.NewConnector(":memory:?threads=2&memory_limit=512MB&autoinstall_known_extensions=false&autoload_known_extensions=false", nil)
	if err != nil {
		return nil, err
	}
	admin := sql.OpenDB(base)
	admin.SetMaxOpenConns(1)
	setup, err := admin.Conn(ctx)
	if err != nil {
		admin.Close()
		return nil, err
	}
	err = loadEncryption(ctx, setup)
	for _, q := range []string{
		"SET temp_directory=" + sqlLiteral(filepath.ToSlash(temp)),
		"SET max_temp_directory_size='1GB'",
		"SET allowed_directories=[" + sqlLiteral(filepath.ToSlash(dir)) + "]",
		"SET enable_external_access=false",
		"SET lock_configuration=true",
	} {
		if err != nil {
			break
		}
		_, err = setup.ExecContext(ctx, q)
	}
	setup.Close()
	if err != nil {
		admin.Close()
		return nil, err
	}
	return &businessEngine{admin, base}, nil
}

// Caller holds App.mu. Use immutable IDs so saved views survive connection renames.
func (a *App) attachBusiness(ctx context.Context, id, path, password string) (*Database, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	root, err := filepath.Abs(a.dataFilesDir())
	if err != nil || filepath.Dir(abs) != root || len(password) < 12 {
		return nil, errors.New("无效的业务库路径或凭据")
	}
	if a.business == nil {
		a.business, err = newBusinessEngine(ctx, root)
		if err != nil {
			return nil, err
		}
	}
	catalog := "db_" + id
	_, err = a.business.admin.ExecContext(ctx, "ATTACH "+sqlLiteral(filepath.ToSlash(abs))+" AS "+quoteIdentifier(catalog)+" (TYPE DUCKDB, ENCRYPTION_KEY "+sqlLiteral(password)+", STORAGE_VERSION 'latest')")
	if err != nil {
		return nil, err
	}
	pool := sql.OpenDB(catalogConnector{a.business.base, catalog})
	// Two general readers, a workspace connection and a writer. Reports
	// use an independent pool, so exports and analysis cannot occupy it.
	pool.SetMaxOpenConns(4)
	reports := sql.OpenDB(catalogConnector{a.business.base, catalog})
	reports.SetMaxOpenConns(2)
	db := &Database{DB: pool, reportDB: reports, Path: path, Password: password, Catalog: catalog}
	db.readers = readerSlots(pool)
	db.reports = readerSlots(reports)
	return db, nil
}

func (a *App) detachBusiness(ctx context.Context, d *Database) error {
	if _, err := a.business.admin.ExecContext(ctx, "DETACH "+quoteIdentifier(d.Catalog)); err != nil {
		return err
	}
	return d.closePools()
}

func readerSlots(pool *sql.DB) chan *Database {
	slots := make(chan *Database, 2)
	for range cap(slots) {
		slots <- &Database{DB: pool}
	}
	return slots
}

func (d *Database) closePools() error { return errors.Join(d.reportDB.Close(), d.DB.Close()) }
