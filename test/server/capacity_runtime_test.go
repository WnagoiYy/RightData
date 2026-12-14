package server_test

import (
	"os"
	"runtime"
	"runtime/debug"
	"runtime/pprof"
	"strings"
	"testing"

	"server/app"
)

// Optional downward-only variations of the fixture's resource limits.
// Production configuration and deployed databases are never modified.
func tuneCapacity(t *testing.T, a *app.App) {
	t.Helper()
	preset := os.Getenv("RIGHTDATA_CAPACITY_TUNE")
	switch preset {
	case "":
		return
	case "observe", "arena2":
	case "threads1":
		if _, err := a.DB.Exec("SET threads=1"); err != nil {
			t.Fatal(err)
		}
	case "pool3":
		a.DB.SetMaxOpenConns(3)
		a.DB.SetMaxIdleConns(3)
	case "gomax4":
		previous := runtime.GOMAXPROCS(min(4, runtime.GOMAXPROCS(0)))
		t.Cleanup(func() { runtime.GOMAXPROCS(previous) })
	case "gc70":
		previous := debug.SetGCPercent(70)
		t.Cleanup(func() { debug.SetGCPercent(previous) })
	default:
		t.Fatalf("unknown capacity preset %q", preset)
	}
	t.Logf("preset=%s maxProcs=%d pool=%d", preset, runtime.GOMAXPROCS(0), a.DB.Stats().MaxOpenConnections)
}

func capacityMemory(t *testing.T, a *app.App, stage string) {
	t.Helper()
	if os.Getenv("RIGHTDATA_CAPACITY_TUNE") == "" && os.Getenv("RIGHTDATA_CAPACITY_SUSTAINED") != "1" && os.Getenv("RIGHTDATA_CAPACITY_NETWORK") != "1" {
		return
	}
	var memory runtime.MemStats
	runtime.ReadMemStats(&memory)
	var duck int64
	if err := a.DB.QueryRow("SELECT COALESCE(sum(memory_usage_bytes),0)::BIGINT FROM duckdb_memory()").Scan(&duck); err != nil {
		t.Fatal(err)
	}
	// Only read this process's counters. Non-Linux hosts omit these values.
	counters := map[string]string{}
	status, _ := os.ReadFile("/proc/self/status")
	for _, line := range strings.Split(string(status), "\n") {
		key, value, _ := strings.Cut(line, ":")
		if key == "VmRSS" || key == "VmHWM" || key == "Threads" {
			counters[key] = strings.TrimSpace(value)
		}
	}
	t.Logf("memory %s heapKiB=%d goKiB=%d totalAllocKiB=%d gc=%d duckKiB=%d counters=%v",
		stage, memory.HeapAlloc>>10, (memory.Sys-memory.HeapReleased)>>10, memory.TotalAlloc>>10, memory.NumGC, duck>>10, counters)
}

func checkCapacityActors(t *testing.T, a *app.App, ids, actors []any, clients int) {
	t.Helper()
	var total, distinct, users int
	var mean float64
	err := a.DB.QueryRow(`WITH expected AS (SELECT unnest(?::VARCHAR[]) AS rid, unnest(?::VARCHAR[]) AS uid)
		SELECT count(*),count(DISTINCT request_id),count(DISTINCT actor_id),avg(duration_ms)
		FROM rdlog.main.audit JOIN expected ON request_id=rid AND actor_id=uid WHERE category='access' AND outcome='ok'`,
		ids, actors).Scan(&total, &distinct, &users, &mean)
	if err != nil || total != len(ids) || distinct != total || users != 8 {
		t.Fatalf("audits=%d unique=%d users=%d expected=%d error=%v", total, distinct, users, len(ids), err)
	}
	t.Logf("verified c=%d requests=%d actors=%d meanHandlerMs=%.2f", clients, total, users, mean)
}

func profileCapacityRuntime(t *testing.T) func() {
	t.Helper()
	if os.Getenv("RIGHTDATA_CAPACITY_TRACE") != "1" {
		return func() {}
	}
	file, err := os.Create("../runtime/capacity.cpu")
	if err != nil {
		t.Fatal(err)
	}
	if err := pprof.StartCPUProfile(file); err != nil {
		file.Close()
		t.Fatal(err)
	}
	return func() {
		pprof.StopCPUProfile()
		if err := file.Close(); err != nil {
			t.Error(err)
		}
		file, err := os.Create("../runtime/capacity.allocs")
		if err != nil {
			t.Error(err)
			return
		}
		defer file.Close()
		if err := pprof.Lookup("allocs").WriteTo(file, 0); err != nil {
			t.Error(err)
		}
	}
}
