package server_test

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"server/app"
)

// Separate the actual job, its HTTP download and verification. The latter is
// deliberately outside both timers. No in-memory copy of the artifact is kept.
func measureExportCapacity(t *testing.T, a *app.App, session app.SessionResult, client *http.Client, base string) {
	ctx := userContext(t, session.User)
	db, err := a.DatasetDB(ctx, "capacity")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.ExecContext(ctx, `CREATE TABLE ledger AS SELECT
		9007199254740993::BIGINT+i AS id,i::INTEGER AS line,
		1234567890123456.1250::DECIMAL(24,4) AS amount,
		CASE WHEN i%13=0 THEN NULL ELSE '华南,"甲"'||chr(10)||'第'||i||'行' END AS team,
		i%2=0 AS active,i/4.0 AS ratio,DATE '2026-01-01' AS day
		FROM range(100000) AS r(i)`); err != nil {
		t.Fatal(err)
	}

	fields := []string{"id", "line", "amount", "team", "active", "ratio", "day"}
	order := []app.Order{{Field: "id", Direction: "desc"}}
	controller := &app.JobsController{App: a}
	for iteration := range 3 {
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		begin := time.Now()
		created, err := controller.CreateExportJob(ctx, &app.CreateExportJobReq{
			ExportJobSpec:  app.ExportJobSpec{DatasetID: "capacity", Table: "ledger", Fields: fields, OrderBy: order},
			IdempotencyKey: fmt.Sprintf("ledger-%d", iteration),
		})
		if err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(90 * time.Second)
		for {
			job, err := controller.GetJob(ctx, &app.GetJobReq{ID: created.JobID})
			if err != nil {
				t.Fatal(err)
			}
			if job.State == "succeeded" {
				break
			}
			if job.State != "queued" && job.State != "running" || time.Now().After(deadline) {
				t.Fatalf("export stopped: %s", job.State)
			}
			time.Sleep(20 * time.Millisecond)
		}
		elapsed := time.Since(begin)
		runtime.ReadMemStats(&after)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/v1/jobs/"+created.JobID+"/download", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+session.AccessToken)
		begin = time.Now()
		response, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		downloadHash := sha256.New()
		size, err := io.Copy(downloadHash, response.Body)
		response.Body.Close()
		download := time.Since(begin)
		if err != nil || response.StatusCode != http.StatusOK || size < 1 {
			t.Fatalf("download %d: %v", response.StatusCode, err)
		}
		t.Logf("export n=100000 run=%d elapsed=%v allocatedKiB=%d bytes=%d download=%v", iteration, elapsed, (after.TotalAlloc-before.TotalAlloc)>>10, size, download)
		file := filepath.Join(a.Config.DataDir, "results", created.JobID+".ndjson")
		verifyLedgerArtifact(t, file, fields, hex.EncodeToString(downloadHash.Sum(nil)), strings.Trim(response.Header.Get("ETag"), `"`))
	}
	measureSmallExport(t, session, client, base)
}

func verifyLedgerArtifact(t *testing.T, file string, fields []string, downloadSHA, etag string) {
	t.Helper()
	f, err := os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	content, whole := sha256.New(), sha256.New()
	r := bufio.NewScanner(io.TeeReader(f, whole))
	r.Buffer(make([]byte, 256<<10), 2<<20)
	lines, total := 0, 0
	finished := false
	for r.Scan() {
		var record struct {
			Type      string
			Fields    []app.Field
			Rows      [][]any
			Sequence  int
			TotalRows int
			SHA256    string
			Complete  bool
		}
		if finished || json.Unmarshal(r.Bytes(), &record) != nil {
			t.Fatalf("invalid record %d", lines)
		}
		if record.Type == "complete" {
			if !record.Complete || total != 100000 || record.TotalRows != total || record.SHA256 != hex.EncodeToString(content.Sum(nil)) || record.SHA256 != etag {
				t.Fatalf("invalid completion after %d rows; valid ETag=%v", total, record.SHA256 == etag)
			}
			finished = true
			continue
		}
		content.Write(r.Bytes())
		content.Write([]byte{'\n'})
		if lines == 0 {
			if record.Type != "schema" || len(record.Fields) != len(fields) {
				t.Fatal("invalid export schema")
			}
			for i, field := range record.Fields {
				if field.Name != fields[i] {
					t.Fatalf("field %d=%s", i, field.Name)
				}
			}
		} else {
			if record.Type != "chunk" || record.Sequence != lines-1 || len(record.Rows) != 1000 {
				t.Fatalf("invalid chunk %d", lines-1)
			}
			for _, row := range record.Rows {
				n := 99999 - total
				var team any
				if n%13 != 0 {
					team = "华南,\"甲\"\n第" + strconv.Itoa(n) + "行"
				}
				if len(row) != 7 || row[0] != strconv.FormatInt(9007199254740993+int64(n), 10) || row[1] != strconv.Itoa(n) ||
					(row[2] != "1234567890123456.125" && row[2] != "1234567890123456.1250") || row[3] != team ||
					row[4] != (n%2 == 0) || row[5] != float64(n)/4 || row[6] != "2026-01-01" {
					t.Fatalf("invalid row %d: %v", total, row)
				}
				total++
			}
		}
		lines++
	}
	if r.Err() != nil || !finished || hex.EncodeToString(whole.Sum(nil)) != downloadSHA {
		t.Fatalf("invalid file or download: %v", r.Err())
	}
	t.Logf("export verified rows=%d cells=%d chunks=%d", total, total*len(fields), lines-1)
}

// Exercise the same first status request as each client generation. The
// advertised capability is optional so the same test runs on the old server.
func measureSmallExport(t *testing.T, session app.SessionResult, client *http.Client, base string) {
	t.Helper()
	for i := range 6 {
		interval := 1400
		if i%2 != 0 {
			interval = 1000
		}
		start := time.Now()
		res := httpJSON(t, client, http.MethodPost, base+"/api/v1/export-jobs", session.AccessToken, map[string]any{
			"datasetId": "capacity", "table": "imports", "fields": []string{"id", "segment"},
			"orderBy": []app.Order{{Field: "id"}}, "idempotencyKey": fmt.Sprintf("small-%d", i),
		}, http.StatusOK)
		var receipt struct {
			JobID   string
			CanWait bool
		}
		if json.Unmarshal(res.Data, &receipt) != nil || receipt.JobID == "" {
			t.Fatal("no receipt for small export")
		}
		path := base + "/api/v1/jobs/" + receipt.JobID
		reads := 0
		for {
			url := path
			if reads == 0 && receipt.CanWait {
				url += "?waitMs=" + strconv.Itoa(interval)
			} else {
				time.Sleep(time.Duration(interval) * time.Millisecond)
			}
			reply := httpJSON(t, client, http.MethodGet, url, session.AccessToken, nil, http.StatusOK)
			reads++
			var job app.Job
			if json.Unmarshal(reply.Data, &job) != nil || job.ID != receipt.JobID {
				t.Fatal("bad status response")
			}
			if job.State == "succeeded" {
				break
			}
			if reads >= 20 || (job.State != "running" && job.State != "queued") {
				t.Fatalf("small export state %q after %d reads", job.State, reads)
			}
		}
		end := time.Since(start)
		download := screenDo(t, client, http.MethodGet, path+"/download", session.AccessToken, nil, nil)
		if download.Status != http.StatusOK || !strings.Contains(string(download.Body), `"totalRows":2`) || !strings.Contains(string(download.Body), `[["1","a"],["2","b"]]`) {
			t.Fatalf("small export verification failed: status %d", download.Status)
		}
		t.Logf("export-ready interval=%d wait=%t reads=%d elapsed=%v", interval, receipt.CanWait, reads, end)
	}
}
