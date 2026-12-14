package server_test

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"

	"server/app"
)

// The load generator runs on a separate computer. Only the randomized,
// loopback-only guest address and instance identifier cross this channel.
func serveCapacityNetwork(t *testing.T, a *app.App, base string) {
	input := json.NewDecoder(os.Stdin)
	fmt.Printf("NETWORK_READY %s %s\n", base, a.InstanceID)
	for _, level := range []struct{ clients, count int }{{4, 512}, {8, 768}, {16, 768}, {32, 1024}} {
		var report struct {
			Clients     int
			IDs, Actors []any
		}
		done := make(chan error, 1)
		go func() { done <- input.Decode(&report) }()
		select {
		case err := <-done:
			if err != nil || report.Clients != level.clients || len(report.IDs) != level.count*3/4 || len(report.Actors) != len(report.IDs) {
				t.Fatalf("incomplete network sample c=%d: %v", level.clients, err)
			}
		case <-time.After(3 * time.Minute):
			t.Fatalf("network load timed out at c=%d", level.clients)
		}
		capacityMemory(t, a, fmt.Sprintf("network-%d", level.clients))
		checkCapacityActors(t, a, report.IDs, report.Actors, report.Clients)
		fmt.Printf("NETWORK_VERIFIED %d\n", level.clients)
	}
}
