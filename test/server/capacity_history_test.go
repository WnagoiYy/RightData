package server_test

import (
	"fmt"
	"sort"
	"testing"
	"time"

	"server/app"
)

// Use a disjoint time range so the setup's own HTTP audits never affect
// the expected page. Append in timestamp order as the live log writer does.
func measureLogHistory(t *testing.T, a *app.App, user *app.User) {
	const size = 250_000
	ctx := userContext(t, user)
	controller := &app.ConfigController{App: a}
	started := time.Now()
	for first := 0; first < size; first += 25_000 {
		for _, insert := range []string{
			`INSERT INTO rdlog.main.query_logs SELECT 'h'||i,TIMESTAMP '2050-01-01'+i*INTERVAL 1 SECOND,
				'capacity-user','capacity','imports','api','structured','SELECT * FROM imports WHERE id=?','success',1,'req'||i,'user'`,
			`INSERT INTO rdlog.main.audit SELECT 'h'||i,TIMESTAMP '2050-01-01'+i*INTERVAL 1 SECOND,
				'capacity-user','access','GET','/api/v1/users','ok',1,'req'||i,'user'`,
		} {
			if _, err := a.DB.ExecContext(ctx, insert+" FROM range(?,?) r(i)", first, first+25_000); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err := a.DB.ExecContext(ctx, "CHECKPOINT rdlog"); err != nil {
		t.Fatal(err)
	}
	t.Logf("history seed rowsPerTable=%d elapsed=%v", size, time.Since(started))
	for _, offset := range []int{0, 150} {
		for _, name := range []string{"access", "query"} {
			const limit, count = 50, 20
			samples := make([]time.Duration, count)
			var cold time.Duration
			for i := -1; i < count; i++ {
				var ids [limit]string
				begin := time.Now()
				if name == "access" {
					result, err := controller.Logs(ctx, &app.AuditReq{Category: "access", Limit: limit, Offset: offset})
					if err != nil || len(result.Items) != limit {
						t.Fatalf("invalid access page: %v", err)
					}
					for n, item := range result.Items {
						ids[n] = item.ID
					}
				} else {
					result, err := controller.QueryLogs(ctx, &app.QueryLogsReq{Limit: limit, Offset: offset})
					if err != nil || len(result.Items) != limit {
						t.Fatalf("invalid query page: %v", err)
					}
					for n, item := range result.Items {
						ids[n] = item.ID
					}
				}
				elapsed := time.Since(begin)
				if i < 0 {
					cold = elapsed
				} else {
					samples[i] = elapsed
				}
				for n, id := range ids {
					if want := fmt.Sprintf("h%d", size-1-offset-n); id != want {
						t.Fatalf("%s offset=%d row=%d got=%s want=%s", name, offset, n, id, want)
					}
				}
			}
			sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
			t.Logf("history %s offset=%d n=%d first=%v p50=%v p95=%v", name, offset, count, cold, samples[9], samples[18])
		}
	}
}
