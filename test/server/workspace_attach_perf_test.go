package server_test

import (
	"os"
	"path/filepath"
	"server/app"
	"sync/atomic"
	"testing"
	"time"
)

func TestWorkspaceAttachPerformance(t *testing.T) {
	if os.Getenv("RIGHTDATA_ATTACH_PERF") != "1" {
		t.Skip("opt-in")
	}
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "east")
	prepareBusinessDataset(t, a, "west")
	ctx := userContext(t, editorAdmin())
	d, e := a.DatasetDB(ctx, "west")
	if e != nil {
		t.Fatal(e)
	}
	for _, q := range []string{"create table payload as select i,md5(i::varchar) pad from range(1000000) t(i)", "checkpoint"} {
		if _, e = d.DB.ExecContext(ctx, q); e != nil {
			t.Fatal(e)
		}
	}
	info, e := os.Stat(d.Path)
	if e != nil {
		t.Fatal(e)
	}
	var peak atomic.Int64
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		ticker := time.NewTicker(time.Millisecond * 3)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				files, _ := os.ReadDir(filepath.Join(a.Config.DataDir, "databases", "sql-stage"))
				for _, f := range files {
					if s, e := f.Info(); e == nil && s.Size() > peak.Load() {
						peak.Store(s.Size())
					}
				}
			}
		}
	}()
	c := &app.DataController{App: a}
	for i := 0; i < 4; i++ {
		start := time.Now()
		r, e := c.WorkspaceSQL(ctx, &app.WorkspaceSQLReq{DatasetID: "east", SQL: `select a.id,b.id from sales a join "west.duckdb".sales b on a.id=b.id`})
		if e != nil || r.Total != 2 {
			t.Fatal(e, r)
		}
		t.Logf("file=%d join=%v peak=%d", info.Size(), time.Since(start), peak.Load())
	}

	east, e := a.DatasetDB(ctx, "east")
	if e != nil {
		t.Fatal(e)
	}
	if _, e = east.DB.ExecContext(ctx, "create table keys_to_join as select i from range(1000000) t(i)"); e != nil {
		t.Fatal(e)
	}
	for i := 0; i < 3; i++ {
		start := time.Now()
		r, err := c.WorkspaceSQL(ctx, &app.WorkspaceSQLReq{DatasetID: "east", SQL: "select count(*) as n from keys_to_join join \"west.duckdb\".payload using(i) having count(*)=1000000"})
		if err != nil || r.Total != 1 {
			t.Fatal(err, r)
		}
		t.Logf("1M x 1M join=%s peak=%d", time.Since(start), peak.Load())
	}
	if peak.Load() != 0 {
		t.Fatal("cross-catalog query staged a database copy")
	}
}
