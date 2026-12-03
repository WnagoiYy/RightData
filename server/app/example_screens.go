package app

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"time"
)

const (
	exampleScreensKey            = "example_screens_v1"
	exampleSalesQueryID          = "example-query-sales-orders"
	exampleSalesPulseScreenID    = "example-screen-sales-pulse"
	exampleFulfillmentScreenID   = "example-screen-fulfillment-board"
	exampleSalesPulseMenuID      = "example-menu-sales-pulse"
	exampleFulfillmentMenuID     = "example-menu-fulfillment-board"
	exampleDefaultScreenConfigID = "system:screen-default"
	exampleScreenVersion         = "1.0.0"
)

//go:embed example-screens/*
var exampleScreenAssets embed.FS

type exampleScreensState struct {
	Status    string    `json:"status"`
	CreatedAt time.Time `json:"createdAt"`
}

type exampleScreenSpec struct {
	ID             string
	Name           string
	MenuID         string
	AssetDirectory string
}

var exampleScreenSpecs = []exampleScreenSpec{
	{ID: exampleSalesPulseScreenID, Name: "销售脉搏", MenuID: exampleSalesPulseMenuID, AssetDirectory: "example-screens/sales-pulse"},
	{ID: exampleFulfillmentScreenID, Name: "履约作战板", MenuID: exampleFulfillmentMenuID, AssetDirectory: "example-screens/fulfillment-board"},
}

// initializeExampleScreens runs only during first-instance initialization. Its
// receipt and fixed IDs make an interrupted run resumable without overwriting a
// config or publication that already exists.
func (a *App) initializeExampleScreens(ctx context.Context) error {
	dataset, err := a.exampleScreenDataset(ctx)
	if err != nil {
		return err
	}
	state, exists, err := a.exampleScreensReceipt(ctx)
	if err != nil {
		return err
	}
	if exists && state.Status == "ready" {
		return nil
	}
	if !exists {
		state = exampleScreensState{Status: "pending", CreatedAt: time.Now().UTC().Truncate(time.Microsecond)}
	}
	if err = a.ensureExampleScreenConfigs(ctx, dataset, state); err != nil {
		return err
	}

	manager := &User{ID: dataset.OwnerID, Permissions: []string{"*"}}
	for _, spec := range exampleScreenSpecs {
		if err = a.ensureExampleScreenVersion(ctx, dataset.OwnerID, state.CreatedAt, spec); err != nil {
			return err
		}
		publication, publicationErr := a.screenPublication(ctx, spec.ID)
		if publicationErr != nil {
			return publicationErr
		}
		if publication.PublishedVersion == nil {
			if _, err = a.PublishScreen(ctx, manager, spec.ID, exampleScreenVersion, 0, "example-screen-seed-v1:"+spec.ID); err != nil {
				return err
			}
		}
	}

	state.Status = "ready"
	encoded, err := json.Marshal(state)
	if err != nil {
		return err
	}
	_, err = a.DB.ExecContext(ctx, `UPDATE metadata SET value=? WHERE key=?`, string(encoded), exampleScreensKey)
	return err
}

func (a *App) exampleScreenDataset(ctx context.Context) (exampleDatasetState, error) {
	var encoded string
	if err := a.DB.QueryRowContext(ctx, `SELECT value FROM metadata WHERE key=?`, exampleDatasetKey).Scan(&encoded); err != nil {
		return exampleDatasetState{}, fmt.Errorf("读取示例数据库初始化记录: %w", err)
	}
	var dataset exampleDatasetState
	if json.Unmarshal([]byte(encoded), &dataset) != nil || dataset.Status != "ready" || !validExampleID(dataset.FileID) || dataset.OwnerID == "" {
		return exampleDatasetState{}, errors.New("示例数据库尚未完成，无法初始化默认大屏")
	}
	return dataset, nil
}

func (a *App) exampleScreensReceipt(ctx context.Context) (exampleScreensState, bool, error) {
	var encoded string
	err := a.DB.QueryRowContext(ctx, `SELECT value FROM metadata WHERE key=?`, exampleScreensKey).Scan(&encoded)
	if errors.Is(err, sql.ErrNoRows) {
		return exampleScreensState{}, false, nil
	}
	if err != nil {
		return exampleScreensState{}, false, err
	}
	var state exampleScreensState
	if json.Unmarshal([]byte(encoded), &state) != nil || state.CreatedAt.IsZero() || (state.Status != "pending" && state.Status != "ready") {
		return exampleScreensState{}, false, errors.New("默认大屏初始化记录无效")
	}
	return state, true, nil
}

func (a *App) ensureExampleScreenConfigs(ctx context.Context, dataset exampleDatasetState, state exampleScreensState) error {
	queryBody, err := json.Marshal(struct {
		DatasetID string       `json:"datasetId"`
		Query     QueryRequest `json:"query"`
	}{
		DatasetID: dataset.FileID,
		Query: QueryRequest{
			DatasetID: dataset.FileID,
			Table:     "sales_orders",
			Fields:    []string{"order_id", "order_date", "region", "product", "quantity", "unit_price", "amount", "status"},
			OrderBy:   []Order{{Field: "order_date", Direction: "asc"}, {Field: "order_id", Direction: "asc"}},
			Limit:     1000,
		},
	})
	if err != nil {
		return err
	}
	screenBody, err := json.Marshal(struct {
		Enabled       bool     `json:"enabled"`
		DefinitionIDs []string `json:"definitionIds"`
	}{Enabled: true, DefinitionIDs: []string{exampleSalesQueryID}})
	if err != nil {
		return err
	}
	menuBody := func(screenID string, order int) ([]byte, error) {
		return json.Marshal(struct {
			Enabled      bool     `json:"enabled"`
			Hidden       bool     `json:"hidden"`
			RoleIDs      []string `json:"roleIds"`
			ParentID     string   `json:"parentId"`
			Order        int      `json:"order"`
			ResourceID   string   `json:"resourceId"`
			ResourceKind string   `json:"resourceKind"`
		}{true, true, []string{}, "", order, screenID, "screen"})
	}
	defaultBody, err := json.Marshal(struct {
		ScreenID string `json:"screenId"`
	}{ScreenID: exampleSalesPulseScreenID})
	if err != nil {
		return err
	}

	type configSeed struct {
		ID   string
		Kind string
		Name string
		Body []byte
	}
	configs := []configSeed{
		{exampleSalesQueryID, "query", "示例销售订单", queryBody},
	}
	for index, spec := range exampleScreenSpecs {
		body, bodyErr := menuBody(spec.ID, (index+1)*10)
		if bodyErr != nil {
			return bodyErr
		}
		configs = append(configs,
			configSeed{spec.ID, "screen", spec.Name, screenBody},
			configSeed{spec.MenuID, "menu", spec.Name, body},
		)
	}
	configs = append(configs, configSeed{exampleDefaultScreenConfigID, "settings", "数据大屏展示设置", defaultBody})

	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	receipt, err := json.Marshal(state)
	if err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING`, exampleScreensKey, string(receipt)); err != nil {
		return err
	}
	for _, config := range configs {
		if !json.Valid(config.Body) {
			return fmt.Errorf("默认大屏配置 %s 不是有效 JSON", config.ID)
		}
		if err = validateResourceConfig(config.Kind, config.Body); err != nil {
			return fmt.Errorf("校验默认大屏配置 %s: %w", config.ID, err)
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO configs(id,kind,name,body,owner_id,version,updated_at) VALUES(?,?,?,?,?,1,?) ON CONFLICT(id) DO NOTHING`, config.ID, config.Kind, config.Name, string(config.Body), dataset.OwnerID, state.CreatedAt); err != nil {
			return err
		}
		var existingKind string
		if err = tx.QueryRowContext(ctx, `SELECT kind FROM configs WHERE id=?`, config.ID).Scan(&existingKind); err != nil {
			return err
		}
		if existingKind != config.Kind {
			return fmt.Errorf("默认大屏配置 ID %s 已被其他类型占用", config.ID)
		}
	}
	return tx.Commit()
}

func (a *App) ensureExampleScreenVersion(ctx context.Context, ownerID string, createdAt time.Time, spec exampleScreenSpec) error {
	bundle, manifest, err := buildExampleScreenBundle(spec)
	if err != nil {
		return err
	}
	digestBytes := sha256.Sum256(bundle)
	digest := hex.EncodeToString(digestBytes[:])
	size := int64(len(bundle))

	existing, err := scanScreenVersion(a.DB.QueryRowContext(ctx, `SELECT `+screenVersionColumns+` FROM screen_versions v WHERE screen_id=? AND version=?`, spec.ID, exampleScreenVersion))
	if err == nil {
		if existing.SHA256 != digest || existing.SizeBytes != size {
			return fmt.Errorf("默认大屏 %s 的固定版本已存在且内容不同", spec.ID)
		}
		file, openErr := a.openScreenFile(ctx, existing, true)
		if openErr != nil {
			return openErr
		}
		return file.Close()
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err = ensurePrivateDir(a.screensDir()); err != nil {
		return err
	}
	temporaryFile, err := os.CreateTemp(a.screensDir(), ".upload-*.zip")
	if err != nil {
		return err
	}
	temporary := temporaryFile.Name()
	keepFile := false
	defer func() {
		_ = temporaryFile.Close()
		if !keepFile {
			_ = os.Remove(temporary)
		}
	}()
	if _, err = temporaryFile.Write(bundle); err != nil {
		return err
	}
	if err = temporaryFile.Sync(); err != nil {
		return err
	}
	if err = temporaryFile.Close(); err != nil {
		return err
	}
	validated, err := ValidateScreenBundle(ctx, temporary, spec.ID)
	if err != nil {
		return fmt.Errorf("校验默认大屏 %s: %w", spec.ID, err)
	}
	if validated.Version != manifest.Version || validated.Entry != manifest.Entry || len(validated.Files) != len(manifest.Files) {
		return fmt.Errorf("默认大屏 %s 的资源清单校验结果不一致", spec.ID)
	}

	destination := filepath.Join(a.screensDir(), NewID()+".zip")
	if err = persistScreenBundle(temporary, destination); err != nil {
		return err
	}
	temporary = destination
	encodedManifest, err := json.Marshal(manifest)
	if err != nil {
		return err
	}
	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `INSERT INTO screen_versions(screen_id,version,manifest,path,size,sha256,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)`, spec.ID, exampleScreenVersion, string(encodedManifest), destination, size, digest, ownerID, createdAt); err != nil {
		return err
	}
	// A failed commit has an unknown outcome, so preserve the immutable file just
	// like the ordinary upload path does.
	keepFile = true
	return tx.Commit()
}

func buildExampleScreenBundle(spec exampleScreenSpec) ([]byte, ScreenManifest, error) {
	entries, err := fs.ReadDir(exampleScreenAssets, spec.AssetDirectory)
	if err != nil {
		return nil, ScreenManifest{}, err
	}
	type asset struct {
		path string
		data []byte
	}
	assets := make([]asset, 0, len(entries))
	hasEntry := false
	for _, entry := range entries {
		if entry.IsDir() || !entry.Type().IsRegular() || entry.Name() == "manifest.json" {
			return nil, ScreenManifest{}, fmt.Errorf("默认大屏 %s 包含不支持的资源 %s", spec.ID, entry.Name())
		}
		data, readErr := fs.ReadFile(exampleScreenAssets, spec.AssetDirectory+"/"+entry.Name())
		if readErr != nil {
			return nil, ScreenManifest{}, readErr
		}
		assets = append(assets, asset{path: entry.Name(), data: data})
		if entry.Name() == "index.html" {
			hasEntry = true
		}
	}
	if !hasEntry {
		return nil, ScreenManifest{}, fmt.Errorf("默认大屏 %s 缺少 index.html", spec.ID)
	}
	sort.Slice(assets, func(left, right int) bool { return assets[left].path < assets[right].path })
	manifest := ScreenManifest{
		ScreenID:            spec.ID,
		Version:             exampleScreenVersion,
		Entry:               "index.html",
		ContainerAPIVersion: ScreenContainerAPIVersion,
		Files:               make([]ScreenManifestFile, 0, len(assets)),
	}
	for _, item := range assets {
		digest := sha256.Sum256(item.data)
		manifest.Files = append(manifest.Files, ScreenManifestFile{Path: item.path, Size: int64(len(item.data)), SHA256: hex.EncodeToString(digest[:])})
	}
	manifestJSON, err := json.Marshal(manifest)
	if err != nil {
		return nil, ScreenManifest{}, err
	}
	var output bytes.Buffer
	writer := zip.NewWriter(&output)
	write := func(name string, data []byte) error {
		header := &zip.FileHeader{Name: name, Method: zip.Store}
		header.SetMode(0o644)
		entry, createErr := writer.CreateHeader(header)
		if createErr != nil {
			return createErr
		}
		_, writeErr := entry.Write(data)
		return writeErr
	}
	if err = write("manifest.json", manifestJSON); err != nil {
		_ = writer.Close()
		return nil, ScreenManifest{}, err
	}
	for _, item := range assets {
		if err = write(item.path, item.data); err != nil {
			_ = writer.Close()
			return nil, ScreenManifest{}, err
		}
	}
	if err = writer.Close(); err != nil {
		return nil, ScreenManifest{}, err
	}
	return output.Bytes(), manifest, nil
}
