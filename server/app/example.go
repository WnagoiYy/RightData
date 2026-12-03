package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"time"
)

const exampleDatasetKey = "example_dataset_v1"

type exampleDatasetState struct {
	FileID       string    `json:"fileId"`
	ConnectionID string    `json:"connectionId"`
	OwnerID      string    `json:"ownerId"`
	Password     string    `json:"password"`
	CreatedAt    time.Time `json:"createdAt"`
	Status       string    `json:"status"`
}

// initializeExample runs only before the instance's first successful startup.
// Persist the identity and key first so an interrupted initialization can resume
// the same encrypted file. Each database commits its own completion receipt.
func (a *App) initializeExample(ctx context.Context) error {
	var state exampleDatasetState
	var encoded string
	err := a.DB.QueryRowContext(ctx, `SELECT value FROM metadata WHERE key=?`, exampleDatasetKey).Scan(&encoded)
	if errors.Is(err, sql.ErrNoRows) {
		state = exampleDatasetState{FileID: NewID(), ConnectionID: NewID(), CreatedAt: time.Now().UTC().Truncate(time.Microsecond), Status: "pending"}
		if err = a.DB.QueryRowContext(ctx, `SELECT id FROM users WHERE username=?`, a.Config.AdminUsername).Scan(&state.OwnerID); err != nil {
			return err
		}
		if state.Password, err = randomDatabasePassword(); err != nil {
			return err
		}
		raw, _ := json.Marshal(state)
		if _, err = a.DB.ExecContext(ctx, `INSERT INTO metadata(key,value) VALUES(?,?)`, exampleDatasetKey, string(raw)); err != nil {
			return err
		}
	} else if err != nil {
		return err
	} else if json.Unmarshal([]byte(encoded), &state) != nil || !validExampleID(state.FileID) || !validExampleID(state.ConnectionID) || state.OwnerID == "" || len(state.Password) < 12 || state.CreatedAt.IsZero() || (state.Status != "pending" && state.Status != "ready") {
		return errors.New("示例数据库初始化记录无效")
	}
	if state.Status == "ready" {
		return nil
	}
	if err = ensurePrivateDir(a.dataFilesDir()); err != nil {
		return err
	}
	path := filepath.Join(a.dataFilesDir(), state.FileID+".duckdb")
	if err = seedExampleDatabase(ctx, path, state); err != nil {
		return err
	}

	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `INSERT INTO data_files(id,name,kind,source_id,path,password,owner_id,created_at) VALUES(?,?,'business','',?,?,?,?)`, state.FileID, "example.duckdb", path, state.Password, state.OwnerID, state.CreatedAt); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO connections(id,name,file_id,owner_id,created_at) VALUES(?,?,?,?,?)`, state.ConnectionID, "示例数据库", state.FileID, state.OwnerID, state.CreatedAt); err != nil {
		return err
	}
	state.Status = "ready"
	raw, _ := json.Marshal(state)
	if _, err = tx.ExecContext(ctx, `UPDATE metadata SET value=? WHERE key=?`, string(raw), exampleDatasetKey); err != nil {
		return err
	}
	return tx.Commit()
}

func validExampleID(value string) bool {
	if len(value) != 48 {
		return false
	}
	for _, character := range value {
		if !((character >= '0' && character <= '9') || (character >= 'a' && character <= 'f')) {
			return false
		}
	}
	return true
}

func seedExampleDatabase(ctx context.Context, path string, state exampleDatasetState) error {
	db, err := OpenEncrypted(ctx, path, state.Password)
	if err != nil {
		return err
	}
	defer db.Close()
	if err = writeExampleOrders(ctx, db, state); err != nil {
		return err
	}
	if _, err = db.ExecContext(ctx, `CHECKPOINT`); err != nil {
		return err
	}
	return db.Close()
}

func writeExampleOrders(ctx context.Context, db *sql.DB, state exampleDatasetState) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS _rd_operations(key VARCHAR PRIMARY KEY,actor VARCHAR NOT NULL,fingerprint VARCHAR NOT NULL,result VARCHAR NOT NULL,created_at TIMESTAMPTZ NOT NULL)`); err != nil {
		return err
	}
	var completed int
	if err = tx.QueryRowContext(ctx, `SELECT count(*) FROM _rd_operations WHERE key=?`, exampleDatasetKey).Scan(&completed); err != nil {
		return err
	}
	if completed != 0 {
		return nil
	}
	if _, err = tx.ExecContext(ctx, `CREATE TABLE sales_orders (
		order_id BIGINT PRIMARY KEY,
		order_date DATE NOT NULL,
		region VARCHAR NOT NULL,
		product VARCHAR NOT NULL,
		quantity INTEGER NOT NULL,
		unit_price DECIMAL(12,2) NOT NULL,
		amount DECIMAL(14,2) NOT NULL,
		status VARCHAR NOT NULL
	)`); err != nil {
		return err
	}
	insert, err := tx.PrepareContext(ctx, `INSERT INTO sales_orders VALUES(?,?,?,?,?,?,?,?)`)
	if err != nil {
		return err
	}
	defer insert.Close()
	regions := []string{"华东", "华南", "华北", "西南"}
	products := []string{"无线鼠标", "机械键盘", "显示器", "扩展坞", "电脑支架", "移动硬盘"}
	prices := []int{8990, 29900, 129950, 19990, 12900, 45900}
	statuses := []string{"已完成", "已完成", "已完成", "已发货", "待发货"}
	for index := 0; index < 120; index++ {
		product := index % len(products)
		quantity := (index*7)%9 + 1
		price := prices[product]
		amount := price * quantity
		date := state.CreatedAt.AddDate(0, 0, index-119).Format("2006-01-02")
		if _, err = insert.ExecContext(ctx, index+1, date, regions[(index/3)%len(regions)], products[product], quantity,
			fmt.Sprintf("%d.%02d", price/100, price%100), fmt.Sprintf("%d.%02d", amount/100, amount%100), statuses[index%len(statuses)]); err != nil {
			return err
		}
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO _rd_operations(key,actor,fingerprint,result,created_at) VALUES(?,?,?,?,?)`, exampleDatasetKey, state.OwnerID, exampleDatasetKey, "{}", state.CreatedAt); err != nil {
		return err
	}
	return tx.Commit()
}
