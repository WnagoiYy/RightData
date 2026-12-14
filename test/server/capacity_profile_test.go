package server_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"sync"
	"testing"
	"time"

	"server/app"
)

// Measure components independently. The timed controller calls include their
// normal business logic, but exclude HTTP middleware and its access audit.
func profileCapacity(t *testing.T, a *app.App, session app.SessionResult, client *http.Client, base string) {
	ctx := userContext(t, session.User)
	auth := app.AuthController{App: a}
	config := app.ConfigController{App: a}
	lookup, err := a.DB.PrepareContext(ctx, "SELECT user_id FROM sessions WHERE access_hash=? AND NOT revoked AND access_expires>?")
	if err != nil {
		t.Fatal(err)
	}
	defer lookup.Close()
	hash := sha256.Sum256([]byte(session.AccessToken))
	access := hex.EncodeToString(hash[:])
	users, err := auth.Users(ctx, &app.UsersReq{})
	if err != nil {
		t.Fatal(err)
	}
	measure := func(name string, run func() error) {
		t.Helper()
		if err := run(); err != nil {
			t.Fatal(name, err)
		}
		for _, clients := range []int{1, 8} {
			const perClient = 16
			samples := make([]time.Duration, perClient*clients)
			var wg sync.WaitGroup
			stats := a.DB.Stats()
			begin := time.Now()
			for n := range clients {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for i := range perClient {
						start := time.Now()
						if err := run(); err != nil {
							t.Error(name, err)
							return
						}
						samples[n*perClient+i] = time.Since(start)
					}
				}()
			}
			wg.Wait()
			if t.Failed() {
				t.FailNow()
			}
			elapsed := time.Since(begin)
			waited := a.DB.Stats().WaitDuration - stats.WaitDuration
			sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
			t.Logf("profile %s n=%d c=%d rps=%.2f p50=%v p95=%v poolWaitPerRequest=%v", name, len(samples), clients, float64(len(samples))/elapsed.Seconds(), samples[(len(samples)-1)/2], samples[(len(samples)*95-1)/100], waited/time.Duration(len(samples)))
		}
	}
	measure("http-probe", func() error {
		resp, err := client.Get(base + "/api/probe")
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		var reply struct {
			Data app.ProbeRes
		}
		if err := json.NewDecoder(resp.Body).Decode(&reply); err != nil || resp.StatusCode != 200 || !reply.Data.Ready {
			return fmt.Errorf("probe failed: %d, %v", resp.StatusCode, err)
		}
		return nil
	})
	measure("session-key", func() error {
		var id string
		if err := lookup.QueryRowContext(ctx, access, time.Now().UTC()).Scan(&id); err != nil || id != session.User.ID {
			return fmt.Errorf("lookup failed: %v", err)
		}
		return nil
	})
	const identity = `SELECT id,username,nickname,phone,email,company,department,section,position,builtin,created_at,updated_at,permissions,disabled,s.session_id`
	const lookupSession = ` FROM users JOIN (SELECT user_id,id AS session_id FROM sessions
		WHERE access_hash=? AND NOT revoked AND access_expires>?) s ON s.user_id=users.id`
	const expirySession = ` FROM users JOIN (SELECT user_id,id AS session_id,access_expires FROM sessions
		WHERE access_hash=? AND NOT revoked) s ON s.user_id=users.id`
	const revisionJoin = ` CROSS JOIN (SELECT value AS revision FROM metadata WHERE key='authz_revision')`
	const listColumns = `SELECT id,username,nickname,phone,email,company,department,section,position,builtin,created_at,updated_at,permissions,disabled`
	for _, check := range []struct{ name, query string }{
		{"session-user", identity + lookupSession},
		{"session-revision", identity + ",(SELECT value FROM metadata WHERE key='authz_revision')" + lookupSession},
		{"session-cross", identity + ",revision" + lookupSession + revisionJoin},
		{"session-expiry", identity + ",access_expires,revision" + expirySession + revisionJoin},
		{"session-expiry-raw", identity + ",access_expires" + expirySession},
		{"list-raw", listColumns + " FROM users ORDER BY username"},
		{"list-scalar", listColumns + ",(SELECT value FROM metadata WHERE key='authz_revision') FROM users ORDER BY username"},
		{"list-cross", listColumns + ",revision FROM users" + revisionJoin + " ORDER BY username"},
		{"list-unordered", listColumns + ",revision FROM users" + revisionJoin},
	} {
		stmt, err := a.DB.PrepareContext(ctx, check.query)
		if err != nil {
			t.Fatal(err)
		}
		measure(check.name, func() error {
			args := []any{access, time.Now().UTC()}
			want := 1
			switch check.name {
			case "session-expiry", "session-expiry-raw":
				args = args[:1]
			case "list-raw", "list-scalar", "list-cross", "list-unordered":
				args = nil
				want = len(users.Items)
			}
			rows, err := stmt.QueryContext(ctx, args...)
			if err != nil {
				return err
			}
			defer rows.Close()
			cols, err := rows.Columns()
			if err != nil {
				return err
			}
			values := make([]any, len(cols))
			for i := range values {
				values[i] = new(any)
			}
			n := 0
			for rows.Next() {
				if err := rows.Scan(values...); err != nil {
					return err
				}
				if want == 1 && *values[0].(*any) != session.User.ID {
					return fmt.Errorf("unexpected session holder")
				}
				if check.name == "session-expiry" || check.name == "session-expiry-raw" {
					if !(*values[15].(*any)).(time.Time).After(time.Now()) {
						return fmt.Errorf("session expired")
					}
				}
				n++
			}
			if n != want {
				return fmt.Errorf("%s got %d want %d", check.name, n, want)
			}
			return rows.Err()
		})
		stmt.Close()
	}
	measure("user-by-id", func() error {
		u, err := a.UserByID(ctx, session.User.ID)
		if err != nil || !app.HasPermission(u, "*") {
			return fmt.Errorf("missing current grant: %v", err)
		}
		return nil
	})
	measure("users", func() error {
		out, err := auth.Users(ctx, &app.UsersReq{})
		if err != nil || len(out.Items) != len(users.Items) {
			return fmt.Errorf("users: %v", err)
		}
		return nil
	})
	measure("users-json", func() error {
		_, err := json.Marshal(users)
		return err
	})
	measure("access-log", func() error {
		out, err := config.Logs(ctx, &app.AuditReq{Category: "access", Limit: 50})
		if err != nil || len(out.Items) != 50 {
			return fmt.Errorf("access logs: %v", err)
		}
		return nil
	})
	measure("query-log", func() error {
		out, err := config.QueryLogs(ctx, &app.QueryLogsReq{Limit: 50})
		if err != nil || len(out.Items) != 50 {
			return fmt.Errorf("query logs: %v", err)
		}
		return nil
	})
	dept := "profile"
	measure("profile-patch", func() error {
		u, err := auth.PatchUser(ctx, &app.PatchUserReq{ID: "u0", Department: &dept})
		if err != nil || u.Department != dept {
			return fmt.Errorf("patch: %v", err)
		}
		return nil
	})
}
