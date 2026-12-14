package server_test

import (
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"server/app"
)

func TestOverviewSnapshots(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	admin := userContext(t, &app.User{ID: "reader", Permissions: []string{"*"}})
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := a.DB.ExecContext(admin, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	zone := time.FixedZone("Beijing", 8*3600)
	first := time.Date(2026, 12, 13, 8, 59, 59, 0, zone)
	// Keep fixture dates independent of the system clock and seeded examples.
	exec("DELETE FROM configs WHERE kind IN ('report','dashboard','h5','screen')")
	exec("DELETE FROM rdlog.main.audit")
	read := func(at time.Time) *app.OverviewRes {
		t.Helper()
		r, err := a.OverviewAt(admin, at)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	empty := read(first)
	if len(empty.Days) != 7 || len(empty.Items) != 0 || empty.Days[0].Date != "2026-12-07" || empty.Days[6].Date != "2026-12-13" {
		t.Fatalf("empty: %+v", empty)
	}
	for i, kind := range []string{"report", "dashboard", "h5", "report", "screen"} {
		id := fmt.Sprintf("private-id-%d", i)
		enabled := i != 3
		exec("INSERT INTO configs VALUES (?,?,?,?,?,?,?)", id, kind, "resource "+kind, fmt.Sprintf(`{"enabled":%t}`, enabled), "owner", 1, first.UTC().Add(time.Duration(i)*time.Millisecond))
		exec("INSERT INTO configs VALUES (?,?,?,?,?,?,?)", fmt.Sprintf("link-%d", i), "menu", "menu", fmt.Sprintf(`{"enabled":true,"resourceKind":"%s","resourceId":"%s"}`, kind, id), "owner", 1, first.UTC())
	}
	for i, event := range []struct {
		actor, action, outcome string
		offset                 time.Duration
	}{
		{"a", "view_report", "ok", 0}, {"a", "view_report", "ok", -time.Minute}, {"b", "view_h5", "ok", -time.Hour}, {"c", "view_report", "failed", 0},
		{"d", "view_report", "ok", -9 * time.Hour}, {"x", "view_report", "ok", -7 * 24 * time.Hour},
	} {
		exec("INSERT INTO rdlog.main.audit VALUES (?, ?, ?, 'resource', ?, 'r', ?, 0, '', '')", fmt.Sprint(i), first.Add(event.offset).UTC(), event.actor, event.action, event.outcome)
	}
	if len(read(first.Add(time.Millisecond)).Items) != 0 {
		t.Fatal("cache missed before schedule")
	}
	nine := first.Add(time.Second)
	versions := make(chan time.Time, 8)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := a.OverviewAt(admin, nine.Add(time.Duration(i)*time.Millisecond))
			if err != nil || len(r.Items) != 3 {
				t.Errorf("concurrent snapshot %v %v", r, err)
				return
			}
			versions <- r.UpdatedAt
		}()
	}
	wg.Wait()
	close(versions)
	r := read(nine.Add(time.Second))
	for v := range versions {
		if !v.Equal(r.UpdatedAt) {
			t.Fatal("duplicate concurrent refresh")
		}
	}
	if len(r.Items) != 3 || r.Items[0].Kind != "h5" || r.Items[2].MenuID != "link-0" || r.Counts.Reports != 1 || r.Counts.Dashboards != 1 || r.Counts.Bulletins != 1 || r.Counts.Screens != 0 {
		t.Fatalf("unexpected releases: %+v", r)
	}
	if r.Days[6].Users != 2 || r.Days[6].Reports != 2 || r.Days[5].Reports != 1 || r.Days[4].Users != 0 || r.Days[0].Users != 0 {
		t.Fatalf("days: %+v", r.Days)
	}
	viewer := &app.User{ID: "limited", Permissions: []string{"resources.read"}, MenuIDs: []string{"page:overview"}}
	limited := userContext(t, viewer)
	locked, err := a.OverviewAt(limited, nine.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if !locked.UpdatedAt.Equal(r.UpdatedAt) || len(locked.Items) != 3 {
		t.Fatal("snapshot not shared")
	}
	for _, item := range locked.Items {
		payload, _ := json.Marshal(item)
		var fields map[string]any
		_ = json.Unmarshal(payload, &fields)
		if len(fields) != 3 || item.MenuID != "" || item.ScreenID != "" {
			t.Fatalf("locked data exposed %s", payload)
		}
	}
	viewer.MenuIDs = append(viewer.MenuIDs, "menu:link-0")
	granted, err := a.OverviewAt(limited, nine.Add(2*time.Minute))
	if err != nil || granted.Items[2].MenuID != "link-0" || granted.Items[1].MenuID != "" {
		t.Fatalf("grant %v %v", granted, err)
	}
	viewer.MenuIDs = []string{}
	if _, err = a.OverviewAt(limited, nine); err == nil {
		t.Fatal("overview allowed without page grant")
	}
	if read(nine.Add(time.Hour)).Items[2].MenuID != "link-0" {
		t.Fatal("cross-user leak")
	}
	for _, hours := range []int{4, 8, 24} {
		at := nine.Add(time.Duration(hours) * time.Hour)
		before := read(at.Add(-time.Second))
		if !before.UpdatedAt.Equal(r.UpdatedAt) {
			t.Fatal("unscheduled refresh")
		}
		if hours == 24 && (before.Days[6].Date != "2026-12-14" || before.Days[5].Reports != 2 || before.Days[6].Reports != 0) {
			t.Fatalf("midnight: %+v", before.Days)
		}
		r = read(at)
		if !r.UpdatedAt.Equal(at) {
			t.Fatalf("missed refresh %v", at)
		}
	}
	exec("ALTER TABLE connections RENAME TO connections_paused")
	stale := read(nine.Add(28 * time.Hour))
	if !stale.UpdatedAt.Equal(r.UpdatedAt) {
		t.Fatal("failed refresh replaced successful snapshot")
	}
	exec("ALTER TABLE connections_paused RENAME TO connections")
	if read(nine.Add(28*time.Hour + time.Minute)).UpdatedAt.Equal(r.UpdatedAt) {
		t.Fatal("refresh did not recover")
	}
}
