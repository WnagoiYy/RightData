package server_test

import (
	"testing"

	"server/app"
)

func TestSharedBusinessDatabasesAndAdminOnlySecrets(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "alice-db")
	prepareImportDataset(t, a, "bob-db")
	alice := persistedUser(t, a, "alice", "datasets.manage", "datasets.password", "datasets.download", "jobs.read")
	bob := persistedUser(t, a, "bob", "datasets.manage", "datasets.password", "datasets.download", "jobs.read")
	if _, err := a.DB.Exec(`UPDATE data_files SET owner_id=? WHERE id=?`, alice.ID, "alice-db"); err != nil {
		t.Fatal(err)
	}
	if _, err := a.DB.Exec(`UPDATE data_files SET owner_id=? WHERE id=?`, bob.ID, "bob-db"); err != nil {
		t.Fatal(err)
	}
	files := &app.FilesController{App: a}
	aliceCtx := userContext(t, alice)
	listed, err := files.ListDataFiles(aliceCtx, &app.ListDataFilesReq{})
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]bool{}
	for _, f := range listed.Items {
		found[f.ID] = true
		if f.Kind == "system" {
			t.Fatal("system file exposed")
		}
	}
	if !found["alice-db"] || !found["bob-db"] {
		t.Fatal("missing shared business databases")
	}
	for _, id := range []string{"alice-db", "bob-db", "system"} {
		_, err = files.DataFilePassword(aliceCtx, &app.DataFilePasswordReq{ID: id})
		requireAPIError(t, err, 403, "forbidden")
		_, err = files.DownloadDataFile(aliceCtx, &app.DownloadDataFileReq{ID: id})
		requireAPIError(t, err, 403, "forbidden")
	}
	if _, err = files.BackupDataFile(aliceCtx, &app.BackupDataFileReq{ID: "system", IdempotencyKey: "system-denied"}); err == nil {
		t.Fatal("ordinary user backed up system database")
	}
	aliceConnection, err := files.CreateConnection(aliceCtx, &app.CreateConnectionReq{FileID: "alice-db", Name: "Alice connection"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = files.CreateConnection(aliceCtx, &app.CreateConnectionReq{FileID: "bob-db", Name: "Shared connection"}); err != nil {
		t.Fatal(err)
	}
	bobConnection, err := files.CreateConnection(userContext(t, bob), &app.CreateConnectionReq{FileID: "bob-db", Name: "Bob connection"})
	if err != nil {
		t.Fatal(err)
	}
	connections, err := files.ListConnections(aliceCtx, &app.ListConnectionsReq{})
	if err != nil {
		t.Fatal(err)
	}
	if len(connections.Items) < 3 {
		t.Fatal("missing shared connections")
	}
	for _, conn := range connections.Items {
		if conn.FileID == "system" {
			t.Fatal("system connection exposed")
		}
	}
	if _, err = files.UpdateConnection(aliceCtx, &app.UpdateConnectionReq{ID: bobConnection.ID, Name: "shared"}); err != nil {
		t.Fatal(err)
	}
	if _, err = files.DeleteConnection(aliceCtx, &app.DeleteConnectionReq{ID: bobConnection.ID}); err != nil {
		t.Fatal(err)
	}
	updated, err := files.UpdateConnection(aliceCtx, &app.UpdateConnectionReq{ID: aliceConnection.ID, Name: "Alice renamed"})
	if err != nil || updated.Name != "Alice renamed" {
		t.Fatalf("Alice could not rename her connection: %#v err=%v", updated, err)
	}
	if _, err = files.DeleteConnection(aliceCtx, &app.DeleteConnectionReq{ID: aliceConnection.ID}); err != nil {
		t.Fatalf("Alice could not delete her connection: %v", err)
	}

	reader := persistedUser(t, a, "plain-reader", "data.read")
	readerCtx := userContext(t, reader)
	if _, err = files.DataFilePassword(readerCtx, &app.DataFilePasswordReq{ID: "alice-db"}); err == nil {
		t.Fatal("data.read implied datasets.password")
	} else {
		requireAPIError(t, err, 403, "forbidden")
	}
	if _, err = files.DownloadDataFile(readerCtx, &app.DownloadDataFileReq{ID: "alice-db"}); err == nil {
		t.Fatal("data.read implied datasets.download")
	} else {
		requireAPIError(t, err, 403, "forbidden")
	}
}
