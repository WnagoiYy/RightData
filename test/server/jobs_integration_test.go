package server_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"server/app"
)

const importCSVMediaType = "application/vnd.rightdata.import+csv"

func persistedUser(t *testing.T, a *app.App, id string, permissions ...string) *app.User {
	t.Helper()
	encoded, err := json.Marshal(permissions)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = a.DB.ExecContext(testContext(t),
		`INSERT INTO users(id,username,password_hash,permissions,disabled,created_at) VALUES(?,?,?,?,false,?)`,
		id, id+"-name", "unused-by-job-tests", string(encoded), time.Now().UTC(),
	); err != nil {
		t.Fatal(err)
	}
	if len(permissions) == 1 && permissions[0] == "*" {
		if _, err = a.DB.Exec("INSERT INTO user_roles VALUES (?, 'role:administrator')", id); err != nil {
			t.Fatal(err)
		}
	}
	return &app.User{ID: id, Username: id + "-name", Permissions: permissions}
}

func persistedMenuUser(t *testing.T, a *app.App, id string, menus ...string) *app.User {
	t.Helper()
	persistedUser(t, a, id)
	roleID := "fixture-" + id
	insertResourceConfig(t, a, roleID, "role", roleID, map[string]any{"menuIds": menus})
	if _, err := a.DB.Exec("INSERT INTO user_roles VALUES (?,?)", id, roleID); err != nil {
		t.Fatal(err)
	}
	user, err := a.UserByID(testContext(t), id)
	if err != nil {
		t.Fatal(err)
	}
	return user
}

func grantTable(t *testing.T, a *app.App, userID, datasetID, table string, operations, columns []string, row any) {
	t.Helper()
	opsJSON, _ := json.Marshal(operations)
	columnsJSON, _ := json.Marshal(columns)
	rowJSON, _ := json.Marshal(row)
	if _, err := a.DB.ExecContext(testContext(t),
		`INSERT INTO grants(user_id,dataset_id,table_name,operations,columns_json,row_filter) VALUES(?,?,?,?,?,?)`,
		userID, datasetID, table, string(opsJSON), string(columnsJSON), string(rowJSON),
	); err != nil {
		t.Fatal(err)
	}
}

func prepareImportDataset(t *testing.T, a *app.App, id string) string {
	t.Helper()
	databaseDir := filepath.Join(a.Config.DataDir, "databases")
	if err := os.MkdirAll(databaseDir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(databaseDir, id+".duckdb")
	password := "import-password-at-least-12"
	db, err := app.OpenEncrypted(testContext(t), path, password)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`
		CREATE TABLE imports(id BIGINT PRIMARY KEY, segment VARCHAR NOT NULL, note VARCHAR);
		INSERT INTO imports VALUES (1, 'a', 'old-a'), (2, 'b', 'old-b');
		CREATE TABLE _rd_operations(
			key VARCHAR NOT NULL,
			actor VARCHAR NOT NULL,
			fingerprint VARCHAR NOT NULL,
			result VARCHAR NOT NULL,
			created_at TIMESTAMPTZ NOT NULL,
			PRIMARY KEY(key, actor)
		);
	`)
	if err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err = a.DB.ExecContext(testContext(t),
		`INSERT INTO data_files(id,name,kind,source_id,path,password,owner_id,created_at) VALUES(?,?,?,?,?,?,?,?)`,
		id, id+".duckdb", "business", "", path, password, "owner", time.Now().UTC(),
	); err != nil {
		t.Fatal(err)
	}
	return path
}

func storeImportCSV(t *testing.T, a *app.App, owner, contents string) string {
	t.Helper()
	id := app.NewID()
	dir := filepath.Join(a.Config.DataDir, "files")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, id+".csv")
	data := []byte(contents)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(data)
	now := time.Now().UTC()
	if _, err := a.DB.ExecContext(testContext(t),
		`INSERT INTO files(id,name,path,owner_id,size,sha256,media_type,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
		id, id+".csv", path, owner, len(data), hex.EncodeToString(digest[:]), importCSVMediaType, now, now,
	); err != nil {
		t.Fatal(err)
	}
	return id
}

func createImportAndWait(t *testing.T, a *app.App, user *app.User, key string, spec app.ImportJobSpec) app.Job {
	t.Helper()
	return waitForImport(t, a, user, key, spec, 15*time.Second)
}

func waitForImport(t *testing.T, a *app.App, user *app.User, key string, spec app.ImportJobSpec, timeout time.Duration) app.Job {
	t.Helper()
	controller := &app.JobsController{App: a}
	ctx := userContext(t, user)
	created, err := controller.CreateImportJob(ctx, &app.CreateImportJobReq{ImportJobSpec: spec, IdempotencyKey: key})
	if err != nil {
		t.Fatalf("create import %s: %v", key, err)
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		got, readErr := controller.GetJob(ctx, &app.GetJobReq{ID: created.JobID})
		if readErr != nil {
			t.Fatalf("read import %s: %v", key, readErr)
		}
		switch got.State {
		case "succeeded", "failed", "canceled", "expired":
			return got.Job
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("import %s did not finish", key)
	return app.Job{}
}

func requireJobSucceeded(t *testing.T, job app.Job) {
	t.Helper()
	if job.State != "succeeded" {
		t.Fatalf("job %s ended in %s: %s", job.ID, job.State, job.Error)
	}
}

func TestCSVImportDistinguishesQuotedNullAndSupportsAllModes(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "imports-db")
	user := persistedMenuUser(t, a, "importer", "page:import")

	job := createImportAndWait(t, a, user, "append-null-semantics", app.ImportJobSpec{
		DatasetID: "imports-db", Table: "imports", Mode: "append",
		UploadID: storeImportCSV(t, a, user.ID, "id,segment,note\n3,a,\"\\N\"\n4,a,\\N\n"),
	})
	requireJobSucceeded(t, job)
	database, err := a.DatasetDB(testContext(t), "imports-db")
	if err != nil {
		t.Fatal(err)
	}
	var quoted, unquoted *string
	if err = database.DB.QueryRow(`SELECT note FROM imports WHERE id=3`).Scan(&quoted); err != nil {
		t.Fatal(err)
	}
	if err = database.DB.QueryRow(`SELECT note FROM imports WHERE id=4`).Scan(&unquoted); err != nil {
		t.Fatal(err)
	}
	if quoted == nil || *quoted != `\N` || unquoted != nil {
		t.Fatalf("CSV null semantics changed: quoted=%v unquoted=%v", quoted, unquoted)
	}

	job = createImportAndWait(t, a, user, "replace-where", app.ImportJobSpec{
		DatasetID: "imports-db", Table: "imports", Mode: "replace_where",
		Condition: &app.ImportCondition{Field: "segment", Op: "eq", Value: "a"},
		UploadID:  storeImportCSV(t, a, user.ID, "id,segment,note\n5,a,new-a\n"),
	})
	requireJobSucceeded(t, job)

	job = createImportAndWait(t, a, user, "merge", app.ImportJobSpec{
		DatasetID: "imports-db", Table: "imports", Mode: "merge", KeyFields: []string{"id"},
		UploadID: storeImportCSV(t, a, user.ID, "id,segment,note\n2,b,merged\n6,c,inserted\n"),
	})
	requireJobSucceeded(t, job)

	job = createImportAndWait(t, a, user, "skip-existing", app.ImportJobSpec{
		DatasetID: "imports-db", Table: "imports", Mode: "skip_existing", KeyFields: []string{"id"},
		UploadID: storeImportCSV(t, a, user.ID, "id,segment,note\n2,b,must-not-overwrite\n7,d,inserted\n"),
	})
	requireJobSucceeded(t, job)
	var note string
	if err = database.DB.QueryRow(`SELECT note FROM imports WHERE id=2`).Scan(&note); err != nil || note != "merged" {
		t.Fatalf("skip_existing overwrote row: note=%q err=%v", note, err)
	}

	job = createImportAndWait(t, a, user, "replace-all", app.ImportJobSpec{
		DatasetID: "imports-db", Table: "imports", Mode: "replace_all",
		UploadID: storeImportCSV(t, a, user.ID, "id,segment,note\n8,z,only-row\n"),
	})
	requireJobSucceeded(t, job)
	var count int
	if err = database.DB.QueryRow(`SELECT count(*) FROM imports`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("replace_all left %d rows: %v", count, err)
	}
}

func TestCSVBatchNullsTypesAndRollback(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "batch")
	user := persistedUser(t, a, "batch-user", "*")
	db, err := a.DatasetDB(testContext(t), "batch")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.Exec(`CREATE TABLE typed(id BIGINT PRIMARY KEY, amount DECIMAL(20,2), day DATE, note VARCHAR, empty_col VARCHAR)`); err != nil {
		t.Fatal(err)
	}
	var csv strings.Builder
	csv.WriteString("note,day,id,amount,empty_col\n")
	for i := 1; i <= 2050; i++ {
		note := `"\N"`
		if i%2 == 0 {
			note = `\N`
		}
		fmt.Fprintf(&csv, "%s,2026-01-02,%d,9007199254740993.25,\\N\n", note, i)
	}
	spec := app.ImportJobSpec{DatasetID: "batch", Table: "typed", Mode: "append", UploadID: storeImportCSV(t, a, user.ID, csv.String())}
	job := createImportAndWait(t, a, user, app.NewID(), spec)
	requireJobSucceeded(t, job)
	var matched int
	if err = db.DB.QueryRow(`SELECT count(*) FROM typed WHERE amount=9007199254740993.25 AND day=DATE '2026-01-02'
		AND empty_col IS NULL AND ((id%2=0 AND note IS NULL) OR (id%2=1 AND note='\N'))`).Scan(&matched); err != nil || matched != 2050 {
		t.Fatalf("typed batch: %d %v", matched, err)
	}
	// A failure after a successful batch must also undo the initial deletion.
	if _, err = db.DB.Exec(`UPDATE typed SET empty_col='untouched' WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	csv.WriteString("bad,2026-01-02,1,1,wrong\n")
	spec.Mode = "replace_all"
	spec.UploadID = storeImportCSV(t, a, user.ID, csv.String())
	job = waitForImport(t, a, user, app.NewID(), spec, 90*time.Second)
	if job.State != "failed" || !strings.Contains(job.Error, "2052") {
		t.Fatalf("expected failing logical row 2052, got %s %s", job.State, job.Error)
	}
	if err = db.DB.QueryRow(`SELECT count(*) FROM typed WHERE (id=1 AND empty_col='untouched')
		OR (id<>1 AND empty_col IS NULL)`).Scan(&matched); err != nil || matched != 2050 {
		t.Fatalf("rollback: %d %v", matched, err)
	}
}

func TestCSVImportRejectsMoreThan1024Columns(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "imports-db")
	user := persistedMenuUser(t, a, "wide-importer", "page:import")

	columns := make([]string, 1025)
	for index := range columns {
		columns[index] = fmt.Sprintf("column_%d", index)
	}
	job := createImportAndWait(t, a, user, "too-many-columns", app.ImportJobSpec{
		DatasetID: "imports-db",
		Table:     "imports",
		Mode:      "append",
		UploadID:  storeImportCSV(t, a, user.ID, strings.Join(columns, ",")+"\n"),
	})
	if job.State != "failed" || !strings.Contains(job.Error, "1024") {
		t.Fatalf("wide CSV did not fail at the documented column limit: state=%s error=%q", job.State, job.Error)
	}
}

func TestCSVKeyedBatchCountsAndOrderedFallback(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "key-batch")
	user := persistedUser(t, a, "key-batch-user", "*")
	db, err := a.DatasetDB(testContext(t), "key-batch")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.Exec(`CREATE TABLE parts(region VARCHAR, id INTEGER, amount DECIMAL(20,2), PRIMARY KEY(region,id));
		INSERT INTO parts SELECT '京',i,10.12 FROM range(1,33) r(i);
		CREATE TABLE ids(id BIGINT PRIMARY KEY);
		INSERT INTO ids VALUES(1),(2)`); err != nil {
		t.Fatal(err)
	}
	run := func(table, mode, csv string, keys ...string) app.Job {
		t.Helper()
		spec := app.ImportJobSpec{DatasetID: "key-batch", Table: table, Mode: mode, KeyFields: keys, UploadID: storeImportCSV(t, a, user.ID, csv)}
		return waitForImport(t, a, user, app.NewID(), spec, time.Minute)
	}
	check := func(job app.Job, inserted, updated, skipped int) {
		t.Helper()
		requireJobSucceeded(t, job)
		var stats struct{ InsertedRows, UpdatedRows, SkippedRows int }
		if err := json.Unmarshal(job.Result, &stats); err != nil || stats.InsertedRows != inserted || stats.UpdatedRows != updated || stats.SkippedRows != skipped {
			t.Fatalf("unexpected counts %+v (%v), want %d %d %d", stats, err, inserted, updated, skipped)
		}
	}
	var csv strings.Builder
	csv.WriteString("amount,id,region\n")
	for i := 1; i <= 2050; i++ {
		fmt.Fprintf(&csv, "9007199254740993.25,%d,京\n", i)
	}
	check(run("parts", "merge", csv.String(), "ID", "region"), 2018, 32, 0)
	var count int
	if err := db.DB.QueryRow("SELECT count(*) FROM parts WHERE region='京' AND amount=9007199254740993.25").Scan(&count); err != nil || count != 2050 {
		t.Fatalf("composite merge %d: %v", count, err)
	}
	// Matched rows are skipped even if their other values cannot be cast.
	csv.Reset()
	csv.WriteString("region,id,amount\n")
	for i := 1; i <= 40; i++ {
		fmt.Fprintf(&csv, "京,%d,invalid\n", i)
	}
	csv.WriteString("沪,1,\\N\n")
	check(run("parts", "skip_existing", csv.String(), "region", "id"), 1, 0, 40)
	if err := db.DB.QueryRow("SELECT count(*) FROM parts WHERE (region='沪' AND amount IS NULL) OR (region='京' AND amount=9007199254740993.25)").Scan(&count); err != nil || count != 2051 {
		t.Fatalf("skipped rows changed: %d %v", count, err)
	}
	csv.Reset()
	csv.WriteString("id\n")
	for i := 1; i <= 32; i++ {
		fmt.Fprintf(&csv, "%d\n", i)
	}
	check(run("ids", "merge", csv.String(), "id"), 30, 2, 0)
	check(run("ids", "skip_existing", csv.String(), "id"), 0, 0, 32)
	csv.Reset()
	csv.WriteString("id,segment,note\n")
	for i := 1; i <= 20; i++ {
		fmt.Fprintf(&csv, "%d,华北,%d\n", i, i)
	}
	check(run("imports", "merge", csv.String()+"01,华南,last\n", "id"), 18, 3, 0)
	for _, bad := range []struct{ suffix, message string }{
		{"1,other,invalid\n", "重复键"},
		{"\\N,other,invalid\n", "键值不能为空"},
		{"21,\\N,invalid\n", "校验或写入失败"},
	} {
		job := run("imports", "merge", csv.String()+bad.suffix, "id")
		if job.State != "failed" || !strings.Contains(job.Error, "第 22 条") || !strings.Contains(job.Error, bad.message) {
			t.Fatalf("wrong error: %s %q", job.State, job.Error)
		}
		var note string
		if err := db.DB.QueryRow("SELECT note FROM imports WHERE id=1").Scan(&note); err != nil || note != "last" {
			t.Fatalf("transaction did not roll back: %q %v", note, err)
		}
	}
}

func TestCSVImportRequiresCapabilitiesAndIgnoresLegacyScopedGrant(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "imports-db")

	withoutGlobal := persistedUser(t, a, "grant-only", "jobs.read")
	grantTable(t, a, withoutGlobal.ID, "imports-db", "imports", []string{"write"}, []string{"*"}, nil)
	controller := &app.JobsController{App: a}
	_, err := controller.CreateImportJob(userContext(t, withoutGlobal), &app.CreateImportJobReq{
		ImportJobSpec:  app.ImportJobSpec{DatasetID: "imports-db", Table: "imports", Mode: "append", UploadID: storeImportCSV(t, a, withoutGlobal.ID, "id,segment,note\n9,a,x\n")},
		IdempotencyKey: "global-permission-required",
	})
	requireAPIError(t, err, 403, "forbidden")

	capable := persistedMenuUser(t, a, "capable", "page:import")
	grantTable(t, a, capable.ID, "imports-db", "imports", []string{"write"}, []string{"id", "segment"}, app.Filter{Field: "segment", Op: "eq", Value: "a"})
	job := createImportAndWait(t, a, capable, "legacy-filter-append-inside", app.ImportJobSpec{
		DatasetID: "imports-db", Table: "imports", Mode: "append",
		UploadID: storeImportCSV(t, a, capable.ID, "id,segment,note\n9,a,x\n"),
	})
	requireJobSucceeded(t, job)
	job = createImportAndWait(t, a, capable, "legacy-filter-append-outside", app.ImportJobSpec{
		DatasetID: "imports-db", Table: "imports", Mode: "append",
		UploadID: storeImportCSV(t, a, capable.ID, "id,segment,note\n10,b,outside\n"),
	})
	requireJobSucceeded(t, job)

	if !app.HasPermission(capable, "schema.manage") {
		t.Fatal("import menu did not authorize replace_all")
	}
	job = createImportAndWait(t, a, capable, "legacy-filter-replace", app.ImportJobSpec{
		DatasetID: "imports-db", Table: "imports", Mode: "replace_all",
		UploadID: storeImportCSV(t, a, capable.ID, "id,segment,note\n11,b,replacement\n"),
	})
	requireJobSucceeded(t, job)
	database, err := a.DatasetDB(testContext(t), "imports-db")
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err = database.DB.QueryRow(`SELECT count(*) FROM imports WHERE id=11 AND segment='b' AND note='replacement'`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("replace_all did not replace the table outside the legacy row filter: rows=%d", count)
	}
	if err = database.DB.QueryRow(`SELECT count(*) FROM imports`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("replace_all left %d rows: %v", count, err)
	}

	job = createImportAndWait(t, a, capable, "legacy-filter-merge-outside", app.ImportJobSpec{
		DatasetID: "imports-db", Table: "imports", Mode: "merge", KeyFields: []string{"id"},
		UploadID: storeImportCSV(t, a, capable.ID, "id,segment,note\n11,b,updated\n13,b,inserted\n"),
	})
	requireJobSucceeded(t, job)
	var updated, inserted int
	if err = database.DB.QueryRow(`SELECT count(*) FILTER (WHERE id=11 AND note='updated'), count(*) FILTER (WHERE id=13 AND note='inserted') FROM imports`).Scan(&updated, &inserted); err != nil {
		t.Fatal(err)
	}
	if updated != 1 || inserted != 1 {
		t.Fatalf("merge did not update and insert outside the legacy row filter: updated=%d inserted=%d", updated, inserted)
	}
}

func TestRecoverJobsUsesCommittedReceiptAndNeverReplaysUnknownImport(t *testing.T) {
	dir := runtimeTempDir(t)
	a := openTestApp(t, dir)
	prepareImportDataset(t, a, "imports-db")
	now := time.Now().UTC()
	payload := `{"import":{"datasetId":"imports-db","table":"imports","uploadId":"gone","mode":"append"}}`
	insert := func(id, state, fingerprint, key string) {
		t.Helper()
		_, err := a.DB.Exec(`INSERT INTO jobs(id,actor_id,kind,dataset_id,state,progress,fingerprint,idempotency_key,payload,result,error,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			id, "recover-user", "import", "imports-db", state, `{"phase":"running"}`, fingerprint, key, payload, nil, nil, now, now, now.Add(time.Hour))
		if err != nil {
			t.Fatal(err)
		}
	}
	insert("committed-job", "running", "receipt-fingerprint", "committed-key")
	insert("unknown-job", "queued", "missing-fingerprint", "missing-key")
	database, err := a.DatasetDB(testContext(t), "imports-db")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = database.DB.Exec(`INSERT INTO _rd_operations VALUES(?,?,?,?,?)`,
		"committed-key", "recover-user", "receipt-fingerprint", `{"insertedRows":1,"rolledBack":false}`, now); err != nil {
		t.Fatal(err)
	}
	if err = a.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := app.Open(testContext(t), app.Config{DataDir: dir, AdminUsername: "admin", AdminPassword: testAdminPassword})
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	for id, want := range map[string]string{"committed-job": "succeeded", "unknown-job": "failed"} {
		var got string
		if err = reopened.DB.QueryRow(`SELECT state FROM jobs WHERE id=?`, id).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Fatalf("recovered %s as %s, want %s", id, got, want)
		}
	}
	var rows int
	db, err := reopened.DatasetDB(testContext(t), "imports-db")
	if err != nil {
		t.Fatal(err)
	}
	if err = db.DB.QueryRow(`SELECT count(*) FROM imports`).Scan(&rows); err != nil || rows != 2 {
		t.Fatalf("recovery replayed an import: rows=%d err=%v", rows, err)
	}
}

func TestCancelImportEndsInAConsistentTerminalState(t *testing.T) {
	dir := runtimeTempDir(t)
	a, err := app.Open(testContext(t), app.Config{
		DataDir: dir, AdminUsername: "admin", AdminPassword: testAdminPassword,
		MaxConcurrentTasks: 1, TaskTimeout: time.Minute,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	prepareImportDataset(t, a, "imports-db")
	user := persistedMenuUser(t, a, "cancel-user", "page:import")
	var csv strings.Builder
	csv.WriteString("id,segment,note\n")
	for i := 1000; i < 6000; i++ {
		fmt.Fprintf(&csv, "%d,x,row-%d\n", i, i)
	}
	controller := &app.JobsController{App: a}
	ctx := userContext(t, user)
	created, err := controller.CreateImportJob(ctx, &app.CreateImportJobReq{
		ImportJobSpec:  app.ImportJobSpec{DatasetID: "imports-db", Table: "imports", Mode: "append", UploadID: storeImportCSV(t, a, user.ID, csv.String())},
		IdempotencyKey: "cancel-race",
	})
	if err != nil {
		t.Fatal(err)
	}
	// A second cancellation can arrive before the worker has finished.
	// All callers must observe a valid job, even if the import just committed.
	const callers = 6
	start := make(chan struct{})
	canceled := make(chan error, callers)
	for range callers {
		go func() {
			<-start
			got, cancelErr := controller.CancelJob(ctx, &app.CancelJobReq{ID: created.JobID})
			if cancelErr == nil && (got == nil || got.Job.ID != created.JobID) {
				cancelErr = fmt.Errorf("cancel returned a different job")
			}
			canceled <- cancelErr
		}()
	}
	close(start)
	for range callers {
		if cancelErr := <-canceled; cancelErr != nil {
			t.Errorf("concurrent cancel: %v", cancelErr)
		}
	}
	deadline := time.Now().Add(15 * time.Second)
	var terminal app.Job
	for time.Now().Before(deadline) {
		got, readErr := controller.GetJob(ctx, &app.GetJobReq{ID: created.JobID})
		if readErr != nil {
			t.Fatal(readErr)
		}
		if got.State == "canceled" || got.State == "succeeded" || got.State == "failed" {
			terminal = got.Job
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if terminal.State == "" {
		t.Fatal("canceled import never reached a terminal state")
	}
	database, err := a.DatasetDB(context.Background(), "imports-db")
	if err != nil {
		t.Fatal(err)
	}
	var imported int
	if err = database.DB.QueryRow(`SELECT count(*) FROM imports WHERE id>=1000`).Scan(&imported); err != nil {
		t.Fatal(err)
	}
	switch terminal.State {
	case "canceled", "failed":
		if imported != 0 {
			t.Fatalf("%s import committed %d rows", terminal.State, imported)
		}
	case "succeeded":
		if imported != 5000 {
			t.Fatalf("succeeded import committed only %d rows", imported)
		}
	}
}

func TestBackupJobIsIdempotentAndProducesIndependentlyOpenableSnapshot(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "imports-db")
	user := persistedMenuUser(t, a, "backup-user", "page:databases")
	ctx := userContext(t, user)
	if _, err := a.DB.ExecContext(ctx, `UPDATE data_files SET owner_id=? WHERE id=?`, user.ID, "imports-db"); err != nil {
		t.Fatal(err)
	}

	// Keep the source open and commit a change through the managed handle. The
	// backup must include this commit and remain readable through another handle.
	source, err := a.DatasetDB(ctx, "imports-db")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = source.DB.ExecContext(ctx, `INSERT INTO imports VALUES (9, 'snapshot', 'latest')`); err != nil {
		t.Fatal(err)
	}
	files := &app.FilesController{App: a}
	first, err := files.BackupDataFile(ctx, &app.BackupDataFileReq{ID: "imports-db", IdempotencyKey: "backup-once"})
	if err != nil {
		t.Fatal(err)
	}
	second, err := files.BackupDataFile(ctx, &app.BackupDataFileReq{ID: "imports-db", IdempotencyKey: "backup-once"})
	if err != nil {
		t.Fatal(err)
	}
	if second.JobID != first.JobID {
		t.Fatalf("backup idempotency returned two jobs: %s != %s", first.JobID, second.JobID)
	}
	jobs := &app.JobsController{App: a}
	deadline := time.Now().Add(15 * time.Second)
	var job app.Job
	for time.Now().Before(deadline) {
		got, readErr := jobs.GetJob(ctx, &app.GetJobReq{ID: first.JobID})
		if readErr != nil {
			t.Fatal(readErr)
		}
		job = got.Job
		if job.State == "succeeded" || job.State == "failed" || job.State == "canceled" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	requireJobSucceeded(t, job)
	var result struct {
		DataFileID string `json:"dataFileId"`
		Name       string `json:"name"`
		Size       int64  `json:"size"`
	}
	if err = json.Unmarshal(job.Result, &result); err != nil || result.DataFileID == "" || result.Name == "" || result.Size <= 0 {
		t.Fatalf("invalid backup result: %s err=%v", job.Result, err)
	}
	var path, password, kind, sourceID string
	if err = a.DB.QueryRowContext(ctx, `SELECT path,password,kind,source_id FROM data_files WHERE id=?`, result.DataFileID).
		Scan(&path, &password, &kind, &sourceID); err != nil {
		t.Fatal(err)
	}
	if kind != "backup" || sourceID != "imports-db" {
		t.Fatalf("invalid backup record kind=%q source=%q", kind, sourceID)
	}
	snapshot, err := app.OpenEncrypted(ctx, path, password)
	if err != nil {
		t.Fatalf("open backup independently: %v", err)
	}
	defer snapshot.Close()
	var note string
	if err = snapshot.QueryRowContext(ctx, `SELECT note FROM imports WHERE id=9`).Scan(&note); err != nil || note != "latest" {
		t.Fatalf("backup omitted latest commit: note=%q err=%v", note, err)
	}
}

func TestDuckDBEncryptedCopyPrimitive(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "copy-source")
	database, err := a.DatasetDB(testContext(t), "copy-source")
	if err != nil {
		t.Fatal(err)
	}
	snapshotsDir := filepath.Join(a.Config.DataDir, "databases", "snapshots")
	if err = os.MkdirAll(snapshotsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	destination := filepath.ToSlash(filepath.Join(snapshotsDir, "copy-probe.duckdb"))
	literal := func(value string) string { return "'" + strings.ReplaceAll(value, "'", "''") + "'" }
	alias := `"copy_probe"`
	database.Mu.Lock()
	defer database.Mu.Unlock()
	connection, err := database.DB.Conn(testContext(t))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	steps := []string{
		`ATTACH ` + literal(destination) + ` AS ` + alias + ` (TYPE DUCKDB, ENCRYPTION_KEY ` + literal("import-password-at-least-12") + `, STORAGE_VERSION 'latest')`,
		`COPY FROM DATABASE "` + database.Catalog + `" TO ` + alias,
		`CHECKPOINT ` + alias,
		`DETACH ` + alias,
	}
	for index, statement := range steps {
		if _, err = connection.ExecContext(testContext(t), statement); err != nil {
			t.Fatalf("encrypted database copy step %d failed (%s): %v", index+1, statement, err)
		}
	}
	copyDB, err := app.OpenEncrypted(testContext(t), filepath.FromSlash(destination), "import-password-at-least-12")
	if err != nil {
		t.Fatal(err)
	}
	defer copyDB.Close()
	var count int
	if err = copyDB.QueryRow(`SELECT count(*) FROM imports`).Scan(&count); err != nil || count != 2 {
		t.Fatalf("encrypted copy is incomplete: rows=%d err=%v", count, err)
	}
}

func TestExportJobRequiresCapabilityAndIgnoresLegacyScopedGrant(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "sales-db")
	withoutExport := persistedUser(t, a, "export-without-capability", "data.read", "jobs.read")
	grantTable(t, a, withoutExport.ID, "sales-db", "sales", []string{"read", "export"}, []string{"id"}, app.Filter{Field: "region", Op: "eq", Value: "north"})
	controller := &app.JobsController{App: a}
	_, err := controller.CreateExportJob(userContext(t, withoutExport), &app.CreateExportJobReq{
		ExportJobSpec:  app.ExportJobSpec{DatasetID: "sales-db", Table: "sales", Fields: []string{"id"}},
		IdempotencyKey: "export-capability-required",
	})
	requireAPIError(t, err, 403, "forbidden")

	user := persistedMenuUser(t, a, "export-user", "page:data")
	grantTable(t, a, user.ID, "sales-db", "sales", []string{"read", "export"}, []string{"id", "region", "amount"}, app.Filter{Field: "region", Op: "eq", Value: "north"})
	ctx := userContext(t, user)
	request := &app.CreateExportJobReq{
		ExportJobSpec:  app.ExportJobSpec{DatasetID: "sales-db", Table: "sales", Fields: []string{"id", "region", "amount"}},
		IdempotencyKey: "export-once",
	}
	created, err := controller.CreateExportJob(ctx, request)
	if err != nil {
		t.Fatal(err)
	}
	replayed, err := controller.CreateExportJob(ctx, request)
	if err != nil {
		t.Fatal(err)
	}
	if replayed.JobID != created.JobID {
		t.Fatalf("export replay created a second job: %s != %s", replayed.JobID, created.JobID)
	}
	deadline := time.Now().Add(15 * time.Second)
	var job app.Job
	for time.Now().Before(deadline) {
		got, readErr := controller.GetJob(ctx, &app.GetJobReq{ID: created.JobID})
		if readErr != nil {
			t.Fatal(readErr)
		}
		job = got.Job
		if job.State == "succeeded" || job.State == "failed" || job.State == "canceled" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	requireJobSucceeded(t, job)
	if bytes.Contains(job.Result, []byte(`"path"`)) {
		t.Fatalf("public job result leaked a server path: %s", job.Result)
	}
	var raw string
	if err = a.DB.QueryRowContext(ctx, `SELECT result FROM jobs WHERE id=?`, job.ID).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var artifact struct {
		Path      string `json:"path"`
		SHA256    string `json:"sha256"`
		TotalRows int64  `json:"totalRows"`
	}
	if err = json.Unmarshal([]byte(raw), &artifact); err != nil {
		t.Fatal(err)
	}
	if artifact.TotalRows != 2 || artifact.Path == "" || artifact.SHA256 == "" {
		t.Fatalf("invalid export artifact: %#v", artifact)
	}
	data, err := os.ReadFile(artifact.Path)
	if err != nil {
		t.Fatal(err)
	}
	trimmed := bytes.TrimSuffix(data, []byte("\n"))
	footerStart := bytes.LastIndexByte(trimmed, '\n') + 1
	var footer struct {
		Type      string `json:"type"`
		Complete  bool   `json:"complete"`
		TotalRows int64  `json:"totalRows"`
		SHA256    string `json:"sha256"`
	}
	if err = json.Unmarshal(trimmed[footerStart:], &footer); err != nil {
		t.Fatalf("invalid export footer: %v", err)
	}
	digest := sha256.Sum256(data[:footerStart])
	if footer.Type != "complete" || !footer.Complete || footer.TotalRows != 2 || footer.SHA256 != hex.EncodeToString(digest[:]) || artifact.SHA256 != footer.SHA256 {
		t.Fatalf("invalid export completion proof: artifact=%#v footer=%#v", artifact, footer)
	}
	amounts := make(map[string]string)
	for _, line := range bytes.Split(bytes.TrimSuffix(data[:footerStart], []byte("\n")), []byte("\n")) {
		var chunk struct {
			Type string              `json:"type"`
			Rows [][]json.RawMessage `json:"rows"`
		}
		if err = json.Unmarshal(line, &chunk); err != nil {
			t.Fatalf("invalid export chunk: %v", err)
		}
		if chunk.Type != "chunk" {
			continue
		}
		for _, row := range chunk.Rows {
			if len(row) != 3 {
				t.Fatalf("invalid export row: %s", row)
			}
			var id, amount string
			if err = json.Unmarshal(row[0], &id); err != nil {
				t.Fatalf("invalid exported id: %v", err)
			}
			if err = json.Unmarshal(row[2], &amount); err != nil {
				t.Fatalf("invalid exported amount: %v", err)
			}
			amounts[id] = amount
		}
	}
	if len(amounts) != 2 || amounts["9007199254740993"] != "10.25" || amounts["9007199254740994"] != "20.5" || bytes.Contains(data, []byte(`north-secret`)) || bytes.Contains(data, []byte(`south-secret`)) {
		t.Fatalf("export lost precision, fields, or rows: %s", data)
	}

	conflict := *request
	conflict.Fields = []string{"id"}
	_, err = controller.CreateExportJob(ctx, &conflict)
	requireAPIError(t, err, 409, "idempotency_key_reused")
}

func TestStreamRowsStayIndependentAfterReturn(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "rows-db")
	user := persistedUser(t, a, "stream-owner", "*")
	ctx := userContext(t, user)
	db, err := a.DatasetDB(ctx, "rows-db")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.ExecContext(ctx, "CREATE TABLE wide_ids AS SELECT 9007199254740993::BIGINT+i AS id, 18446744073709551615::UBIGINT-i::UBIGINT AS uid, (i%2=0) AS active, i::HUGEINT AS huge, i::DECIMAL(30,2) AS amount FROM range(2037) r(i)"); err != nil {
		t.Fatal(err)
	}
	rows := make([][]any, 0, 2037)
	spec := app.QueryRequest{DatasetID: "rows-db", Table: "wide_ids", Fields: []string{"id", "uid", "active", "huge", "amount"}, OrderBy: []app.Order{{Field: "id"}}}
	count, err := a.StreamQuery(ctx, spec, "export", nil, func(row []any) error {
		rows = append(rows, row)
		return nil
	})
	if err != nil || count != 2037 || len(rows) != 2037 {
		t.Fatalf("stream count %d, stored %d: %v", count, len(rows), err)
	}
	for i, row := range rows {
		if row[0] != fmt.Sprint(9007199254740993+int64(i)) || row[1] != fmt.Sprint(^uint64(0)-uint64(i)) || row[2] != (i%2 == 0) || row[3] != fmt.Sprint(i) || strings.TrimSuffix(fmt.Sprint(row[4]), ".00") != fmt.Sprint(i) {
			t.Fatalf("row %d changed: %v", i, row)
		}
	}
}

func TestFirstExportStatusWaitIsBoundedAndCancelable(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "status-db")
	owner := persistedUser(t, a, "waiting-owner", "*")
	ctx := userContext(t, owner)
	db, err := a.DatasetDB(ctx, "status-db")
	if err != nil {
		t.Fatal(err)
	}
	controller := &app.JobsController{App: a}
	// The application lock holds the worker before its first business read.
	// A status request must still finish at its own deadline.
	db.Mu.Lock()
	locked := true
	defer func() {
		if locked {
			db.Mu.Unlock()
		}
	}()
	created, err := controller.CreateExportJob(ctx, &app.CreateExportJobReq{
		ExportJobSpec:  app.ExportJobSpec{DatasetID: "status-db", Table: "imports", Fields: []string{"id"}},
		IdempotencyKey: "bounded-status",
	})
	if err != nil || !created.CanWait {
		t.Fatalf("receipt %v: %v", created, err)
	}
	wait := &app.GetJobReq{ID: created.JobID, WaitMS: 55}
	start := time.Now()
	pending, err := controller.GetJob(ctx, wait)
	if err != nil || time.Since(start) < 50*time.Millisecond || (pending.State != "queued" && pending.State != "running") {
		t.Fatalf("expected a bounded wait on a pending job: %v, %v", pending, err)
	}
	expiring, stop := context.WithTimeout(ctx, 20*time.Millisecond)
	defer stop()
	if _, err = controller.GetJob(expiring, &app.GetJobReq{ID: created.JobID, WaitMS: 60000}); err != context.DeadlineExceeded {
		t.Fatalf("status request ignored caller deadline: %v", err)
	}
	db.Mu.Unlock()
	locked = false
	for range 20 {
		got, err := controller.GetJob(ctx, &app.GetJobReq{ID: created.JobID, WaitMS: 1400})
		if err != nil {
			t.Fatal(err)
		}
		if got.State != "running" && got.State != "queued" {
			requireJobSucceeded(t, got.Job)
			return
		}
	}
	t.Fatal("worker did not finish after the waiting request was canceled")
}

func TestCSVKeyedImportBatchesPreserveCountsAndLateError(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareImportDataset(t, a, "batch-counts")
	user := persistedUser(t, a, "batch-counts-owner", "*")
	db, err := a.DatasetDB(userContext(t, user), "batch-counts")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.Exec("CREATE TABLE priced(id BIGINT PRIMARY KEY, amount DECIMAL(24,4))"); err != nil {
		t.Fatal(err)
	}
	var csv strings.Builder
	csv.WriteString("id,amount\n")
	for i := 1; i <= 2051; i++ {
		fmt.Fprintf(&csv, "%d,%d.8750\n", i, i)
	}
	for _, mode := range []string{"merge", "skip_existing"} {
		if _, err = db.DB.Exec("DELETE FROM priced; INSERT INTO priced SELECT i,0 FROM range(1,2052,2) r(i)"); err != nil {
			t.Fatal(err)
		}
		spec := app.ImportJobSpec{DatasetID: "batch-counts", Table: "priced", Mode: mode, KeyFields: []string{"id"}, UploadID: storeImportCSV(t, a, user.ID, csv.String())}
		job := waitForImport(t, a, user, app.NewID(), spec, time.Minute)
		requireJobSucceeded(t, job)
		var stats struct{ InsertedRows, UpdatedRows, SkippedRows int }
		if err = json.Unmarshal(job.Result, &stats); err != nil || stats.InsertedRows != 1025 || stats.UpdatedRows+stats.SkippedRows != 1026 ||
			(mode == "merge" && stats.SkippedRows != 0) || (mode == "skip_existing" && stats.UpdatedRows != 0) {
			t.Fatalf("incorrect %s stats: %+v, %v", mode, stats, err)
		}
		// Bad non-key value at the end must roll back changes to previous batches.
		_, err = db.DB.Exec("DELETE FROM priced; INSERT INTO priced VALUES (1,9007199254740993.1250)")
		if err != nil {
			t.Fatal(err)
		}
		spec.UploadID = storeImportCSV(t, a, user.ID, csv.String()+"2052,not-a-number\n")
		job = waitForImport(t, a, user, app.NewID(), spec, 2*time.Minute)
		if job.State != "failed" || !strings.Contains(job.Error, "2053") {
			t.Fatalf("bad %s failure: %s %q", mode, job.State, job.Error)
		}
		var total, kept int
		if err = db.DB.QueryRow("SELECT count(*),countif(id=1 AND amount=9007199254740993.1250) FROM priced").Scan(&total, &kept); err != nil || total != 1 || kept != 1 {
			t.Fatalf("%s rollback: total=%d kept=%d err=%v", mode, total, kept, err)
		}
	}
}
