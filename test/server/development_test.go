package server_test

import (
	"fmt"
	"server/app"
	"testing"
	"time"
)

func TestDevelopmentPeriod(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	prepareBusinessDataset(t, a, "daily")
	ctx := userContext(t, &app.User{ID: "operator", Permissions: []string{"*"}})
	c := &app.CollectorController{App: a}
	db, err := a.DatasetDB(ctx, "daily")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.DB.ExecContext(ctx, "CREATE TABLE daily_metrics(day VARCHAR,n INTEGER);INSERT INTO daily_metrics VALUES ('20261213',1),('20261214',2)"); err != nil {
		t.Fatal(err)
	}
	send := func(key string, count int, mixed bool) error {
		upload, err := c.Start(ctx, &app.CollectorStartReq{IdempotencyKey: key, DatasetID: "daily", Table: "daily_metrics", Mode: "partition", PeriodField: "day", Period: "20261214"})
		if err != nil {
			return err
		}
		for i := 0; i < count; i += 5000 {
			rows := make([]map[string]any, min(5000, count-i))
			for j := range rows {
				rows[j] = map[string]any{"day": "20261214", "n": i + j}
			}
			if mixed {
				rows[0]["day"] = "20261213"
			}
			_, err = c.Chunks(ctx, &app.CollectorUploadReq{ID: upload.ID, Offset: &i, Rows: rows})
			if err != nil {
				return err
			}
		}
		_, err = c.Commit(ctx, &app.CollectorCommitReq{ID: upload.ID, ExpectedRows: &count})
		return err
	}
	check := func(count int64) {
		out, err := c.Dates(ctx, &app.CollectionDatesReq{DatasetID: "daily", Table: "daily_metrics", Field: "day", Dates: []string{"20261213", "20261214"}})
		if err != nil || out.Counts["20261213"] != 1 || out.Counts["20261214"] != count {
			t.Fatalf("%v %v", out, err)
		}
	}
	if err = send("mix", 3, true); err == nil {
		t.Fatal("mixed dates accepted")
	}
	check(1)
	start := time.Now()
	if err = send("good", 100000, false); err != nil {
		t.Fatal(err)
	}
	t.Log("100000 rows, 20 batches", time.Since(start))
	check(100000)
	if _, err = c.Start(ctx, &app.CollectorStartReq{IdempotencyKey: "good", DatasetID: "daily", Table: "daily_metrics", Mode: "partition", PeriodField: "day", Period: "20261213"}); err == nil {
		t.Fatal("accepted replay with different period")
	}
	if err = send("refresh", 2, false); err != nil {
		t.Fatal(err)
	}
	check(2)
	if _, err = db.DB.ExecContext(ctx, "CREATE TABLE numeric_metrics(day INTEGER,n INTEGER)"); err != nil {
		t.Fatal(err)
	}
	for _, day := range []any{20261214.5, 20261214, "20261214"} {
		upload, err := c.Start(ctx, &app.CollectorStartReq{IdempotencyKey: fmt.Sprintf("number-%T", day), DatasetID: "daily", Table: "numeric_metrics", Mode: "partition", PeriodField: "day", Period: "20261214"})
		if err != nil {
			t.Fatal(err)
		}
		offset, count := 0, 1
		if _, err = c.Chunks(ctx, &app.CollectorUploadReq{ID: upload.ID, Offset: &offset, Rows: []map[string]any{{"day": day, "n": 1}}}); err != nil {
			t.Fatal(err)
		}
		_, err = c.Commit(ctx, &app.CollectorCommitReq{ID: upload.ID, ExpectedRows: &count})
		if day == 20261214.5 {
			requireAPIError(t, err, 400, "period_mismatch")
		} else if err != nil {
			t.Fatal(err)
		}
	}
	out, err := c.Dates(ctx, &app.CollectionDatesReq{DatasetID: "daily", Table: "numeric_metrics", Field: "day", Dates: []string{"20261214"}})
	if err != nil || out.Counts["20261214"] != 1 {
		t.Fatal(out, err)
	}
}
