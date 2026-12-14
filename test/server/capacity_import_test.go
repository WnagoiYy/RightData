package server_test

import (
	"fmt"
	"runtime"
	"strings"
	"testing"
	"time"

	"server/app"
)

// The limits include the header. Verify every cell, including the last
// partial SQL batch, with one aggregate on the isolated encrypted database.
func measureImportLimit(t *testing.T, a *app.App, user *app.User) {
	t.Helper()
	const count = 249999
	ctx := userContext(t, user)
	db, err := a.DatasetDB(ctx, "capacity")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.DB.ExecContext(ctx, `CREATE TABLE import_limit (
		id BIGINT PRIMARY KEY, team VARCHAR, amount DECIMAL(24,4), active BOOLEAN,
		note VARCHAR, sequence_no INTEGER, empty_value VARCHAR, literal_value VARCHAR)`); err != nil {
		t.Fatal(err)
	}
	var csv strings.Builder
	csv.Grow(count * 86)
	csv.WriteString("id,team,amount,active,note,sequence_no,empty_value,literal_value\n")
	for i := 1; i <= count; i++ {
		fmt.Fprintf(&csv, "%d,华南,%d.1250,%t,\"第%d行,\"\"甲\"\"\n次行\",%d,\\N,\"\\N\"\n", 9007199254740993+int64(i), i, i%2 == 0, i, i)
	}
	bytes := csv.Len()
	id := storeImportCSV(t, a, user.ID, csv.String())
	csv.Reset()
	runtime.GC()
	spec := app.ImportJobSpec{DatasetID: "capacity", Table: "import_limit", UploadID: id, Mode: "replace_all"}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	start := time.Now()
	job := waitForImport(t, a, user, app.NewID(), spec, 6*time.Minute)
	elapsed := time.Since(start)
	runtime.ReadMemStats(&after)
	requireJobSucceeded(t, job)
	var total, matches int
	err = db.DB.QueryRowContext(ctx, `SELECT count(*),countif(sequence_no BETWEEN 1 AND ? AND id=9007199254740993::BIGINT+sequence_no
		AND team='华南' AND amount=sequence_no::DECIMAL(24,4)+0.1250 AND active=(sequence_no%2=0)
		AND note='第'||sequence_no||'行,"甲"'||chr(10)||'次行' AND empty_value IS NULL AND literal_value='\N')
		FROM import_limit`, count).Scan(&total, &matches)
	if err != nil || total != count || matches != count {
		t.Fatalf("imported=%d correct=%d err=%v", total, matches, err)
	}
	t.Logf("capacity import-limit n=%d cells=%d bytes=%d elapsed=%v rows/s=%.2f allocatedKiB=%d gc=%d", matches, matches*8, bytes, elapsed, float64(matches)/elapsed.Seconds(), (after.TotalAlloc-before.TotalAlloc)>>10, after.NumGC-before.NumGC)
}

// The bad key is in the last batch. Both implementations must report the
// logical record number and roll back both the deletion and all inserted rows.
func measureLateImportError(t *testing.T, a *app.App, user *app.User) {
	t.Helper()
	ctx := userContext(t, user)
	db, err := a.DatasetDB(ctx, "capacity")
	if err != nil {
		t.Fatal(err)
	}
	var source strings.Builder
	source.WriteString("id,segment,note\n")
	for i := 1; i <= 4099; i++ {
		fmt.Fprintf(&source, "%d,华南,\"记录%d\n次行\"\n", i, i)
	}
	source.WriteString("123,华南,冲突\n")
	spec := app.ImportJobSpec{DatasetID: "capacity", Table: "imports", UploadID: storeImportCSV(t, a, user.ID, source.String()), Mode: "replace_all"}
	start := time.Now()
	job := waitForImport(t, a, user, app.NewID(), spec, 4*time.Minute)
	elapsed := time.Since(start)
	if job.State != "failed" || !strings.Contains(job.Error, "4101") {
		t.Fatalf("bad error location: %s %q", job.State, job.Error)
	}
	var total, matches, receipts int
	err = db.DB.QueryRowContext(ctx, `SELECT count(*), countif((id=1 AND segment='a' AND note='old-a') OR (id=2 AND segment='b' AND note='old-b')), (SELECT count(*) FROM _rd_operations) FROM imports`).Scan(&total, &matches, &receipts)
	if err != nil || total != 2 || matches != 2 || receipts != 0 {
		t.Fatalf("rollback total=%d kept=%d receipts=%d err=%v", total, matches, receipts, err)
	}
	t.Logf("capacity late-error row=4101 kept=%d receipts=%d elapsed=%v", matches, receipts, elapsed)
}
