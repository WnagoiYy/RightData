package app

import (
	"context"
	"encoding/json"
	"sort"
	"sync"
	"time"
	_ "time/tzdata"

	"github.com/gogf/gf/v2/frame/g"
)

var overviewZone = func() *time.Location {
	zone, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		panic(err)
	}
	return zone
}()

type OverviewReq struct {
	g.Meta `path:"/api/v1/overview" method:"get" tags:"资源访问" summary:"系统概览"`
}

type OverviewCounts struct {
	Connections int `json:"connections"`
	Reports     int `json:"reports"`
	Users       int `json:"users"`
	Dashboards  int `json:"dashboards"`
	Bulletins   int `json:"bulletins"`
	Screens     int `json:"screens"`
}

type OverviewDay struct {
	Date    string `json:"date"`
	Users   int    `json:"users"`
	Reports int    `json:"reports"`
}

type OverviewItem struct {
	ResourceCode string    `json:"resourceCode,omitempty"`
	Kind         string    `json:"kind"`
	Name         string    `json:"name"`
	PublishedAt  time.Time `json:"publishedAt"`
	MenuID       string    `json:"menuId,omitempty"`
	ScreenID     string    `json:"screenId,omitempty"`
}

type OverviewRes struct {
	Counts    OverviewCounts `json:"counts"`
	Days      []OverviewDay  `json:"days"`
	Items     []OverviewItem `json:"items"`
	UpdatedAt time.Time      `json:"updatedAt"`
}

// Snapshots never contain a user's grants or navigation targets.
type overviewRelease struct {
	id, kind, name, code string
	at                   time.Time
}
type overviewSnapshot struct {
	at       time.Time
	counts   OverviewCounts
	days     map[string]OverviewDay
	releases []overviewRelease
}
type overviewCache struct {
	mu      sync.Mutex
	current *overviewSnapshot
	next    time.Time
	lastErr error
}

func nextOverviewRefresh(now time.Time) time.Time {
	t := now.In(overviewZone)
	for _, hour := range []int{9, 13, 17} {
		next := time.Date(t.Year(), t.Month(), t.Day(), hour, 0, 0, 0, overviewZone)
		if next.After(t) {
			return next
		}
	}
	return time.Date(t.Year(), t.Month(), t.Day()+1, 9, 0, 0, 0, overviewZone)
}

func (a *App) startOverviewRefresh() {
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		next := nextOverviewRefresh(time.Now())
		for {
			timer := time.NewTimer(time.Until(next))
			select {
			case <-a.ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
				_, next, _ = a.overviewData(time.Now())
			}
		}
	}()
}

// The first reader fills a cold cache. The timer and concurrent readers share
// this lock so only one computation runs even at a refresh boundary.
func (a *App) overviewData(now time.Time) (*overviewSnapshot, time.Time, error) {
	cache := &a.overview
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if !now.Before(cache.next) {
		ctx, cancel := context.WithTimeout(a.ctx, 45*time.Second)
		defer cancel()
		snapshot, err := a.buildOverview(ctx, now)
		cache.next = nextOverviewRefresh(now)
		cache.lastErr = err
		if err == nil {
			cache.current = snapshot
		} else {
			if retry := now.Add(time.Minute); retry.Before(cache.next) {
				cache.next = retry
			}
			g.Log().Warningf(ctx, "系统概览刷新失败: %v", err)
		}
	}
	if cache.current != nil {
		return cache.current, cache.next, nil
	}
	return nil, cache.next, cache.lastErr
}

func overviewStart(now time.Time) time.Time {
	t := now.In(overviewZone)
	return time.Date(t.Year(), t.Month(), t.Day()-6, 0, 0, 0, 0, overviewZone)
}

func overviewEntry(m menuRecord, menus map[string]menuRecord) bool {
	return !m.System && m.ResourceID != "" && enabledMenuPath(m.ID, menus) &&
		(m.ResourceKind == "screen" || menuNavigationVisible(m.ID, menus))
}

func (a *App) buildOverview(ctx context.Context, now time.Time) (*overviewSnapshot, error) {
	s := &overviewSnapshot{at: now, days: make(map[string]OverviewDay)}
	err := a.DB.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM connections),(SELECT count(*) FROM users)").Scan(&s.counts.Connections, &s.counts.Users)
	if err != nil {
		return nil, err
	}
	rows, err := a.DB.QueryContext(ctx, `SELECT strftime(created_at+INTERVAL '8 hours','%Y-%m-%d'),
 count(DISTINCT actor_id), count(*) FILTER (WHERE category='resource' AND action='view_report')
 FROM rdlog.main.audit WHERE created_at>=? AND created_at<=? AND actor_id<>'' AND outcome='ok'
 AND (category IN ('resource','access') OR (category='auth' AND action='login')) GROUP BY 1`, overviewStart(now).UTC(), now.UTC())
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var d OverviewDay
		if err = rows.Scan(&d.Date, &d.Users, &d.Reports); err != nil {
			rows.Close()
			return nil, err
		}
		s.days[d.Date] = d
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	menus, err := a.menuRecords(ctx)
	if err != nil {
		return nil, err
	}
	online := map[[2]string]bool{}
	for _, m := range menus {
		if overviewEntry(m, menus) {
			online[[2]string{m.ResourceID, m.ResourceKind}] = true
		}
	}
	// Saving an enabled report, dashboard or bulletin puts that revision live.
	// Screens use their explicit publication time, never a draft save time.
	rows, err = a.DB.QueryContext(ctx, `SELECT c.id,c.kind,c.name,c.body,coalesce(p.published_at,c.updated_at),COALESCE(n.code,'')
 FROM configs c LEFT JOIN resource_numbers n ON n.resource_id=c.id LEFT JOIN screen_publications p ON c.id=p.screen_id
 WHERE c.kind IN ('report','dashboard','h5','screen') AND (c.kind<>'screen' OR p.screen_id IS NOT NULL)
 ORDER BY 5 DESC,c.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var r overviewRelease
		var body string
		if err = rows.Scan(&r.id, &r.kind, &r.name, &body, &r.at, &r.code); err != nil {
			return nil, err
		}
		var p ResourcePolicy
		if json.Unmarshal([]byte(body), &p) != nil || !p.Enabled || validateDefinitionIDs(p.DefinitionIDs) != nil {
			continue
		}
		switch r.kind {
		case "report":
			s.counts.Reports++
		case "dashboard":
			s.counts.Dashboards++
		case "h5":
			s.counts.Bulletins++
		case "screen":
			s.counts.Screens++
		}
		if len(s.releases) < 10 && online[[2]string{r.id, r.kind}] {
			s.releases = append(s.releases, r)
		}
	}
	return s, rows.Err()
}

func (c *ResourceController) Overview(ctx context.Context, _ *OverviewReq) (*OverviewRes, error) {
	return c.App.OverviewAt(ctx, time.Now())
}

// OverviewAt projects the shared snapshot onto the caller’s current grants and local calendar.
func (a *App) OverviewAt(ctx context.Context, now time.Time) (*OverviewRes, error) {
	u := CurrentUser(ctx)
	menus, err := a.menuRecords(ctx)
	if err != nil {
		return nil, err
	}
	if !systemMenuAccessible(u, "page:overview", menus) {
		return nil, Error(403, "forbidden", "没有系统概览访问权限")
	}
	s, _, err := a.overviewData(now)
	if err != nil {
		return nil, err
	}
	result := &OverviewRes{Counts: s.counts, Items: []OverviewItem{}, UpdatedAt: s.at.UTC()}
	start := overviewStart(now)
	for i := 0; i < 7; i++ {
		date := start.AddDate(0, 0, i).Format(time.DateOnly)
		d := s.days[date]
		d.Date = date
		result.Days = append(result.Days, d)
	}
	candidates := make(map[string][]menuRecord)
	for _, r := range s.releases {
		for _, m := range menus {
			if m.ResourceID == r.id && m.ResourceKind == r.kind && overviewEntry(m, menus) {
				candidates[r.id] = append(candidates[r.id], m)
			}
		}
	}
	live, err := a.menuResources(ctx, candidates, false)
	if err != nil {
		return nil, err
	}
	for _, r := range s.releases {
		if live[r.id].kind != r.kind {
			continue
		}
		if r.kind == "screen" {
			publication, err := a.screenPublication(ctx, r.id)
			if err != nil {
				return nil, err
			}
			if publication.PublishedVersion == nil {
				continue
			}
		}
		item := OverviewItem{ResourceCode: r.code, Kind: r.kind, Name: r.name, PublishedAt: r.at.In(overviewZone)}
		if HasPermission(u, "resources.read") {
			entries := candidates[r.id]
			sort.Slice(entries, func(i, j int) bool { return entries[i].ID < entries[j].ID })
			for _, m := range entries {
				if !menuAccessible(u, m.ID, menus) {
					continue
				}
				if r.kind == "screen" && systemMenuAccessible(u, "page:screens", menus) {
					item.ScreenID = r.id
					break
				}
				if menuNavigationVisible(m.ID, menus) {
					item.MenuID = m.ID
					break
				}
			}
		}
		result.Items = append(result.Items, item)
	}
	return result, nil
}
