package app

import (
	"context"
	"slices"
	"sync"
)

// Memoize only the policy projection. Session validity, disabled state, user
// fields, direct permissions and the revision still come from the same live
// database snapshot. No tokens, profile data or time-based grace period.
type grantMemo struct {
	mu       sync.Mutex
	revision string
	entries  map[string]resolvedGrants
	size     int
}

type resolvedGrants struct {
	direct, effective, roles, active, menus []string
	disabled                                bool
	size                                    int
}

// Caller holds authMu while reading the revision and resolving any misses.
// Transactional checks and background operations continue to read their own
// grants directly, without consulting this projection.
func (a *App) resolveVersionedGrants(ctx context.Context, revision string, users []*User, userID string) error {
	if len(users) == 0 {
		return nil
	}
	if a.grants.apply(revision, users) {
		return nil
	}
	if err := resolveRoles(ctx, a.grantReads, users, userID); err != nil {
		return err
	}
	a.grants.remember(revision, users)
	return nil
}

func (m *grantMemo) apply(revision string, users []*User) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if revision == "" || m.revision != revision || len(users) > len(m.entries) {
		return false
	}
	// Check all inputs before modifying any user. A miss resolves the list in
	// one query, with each user's original direct permissions still intact.
	for _, u := range users {
		entry, ok := m.entries[u.ID]
		if !ok || entry.disabled != u.Disabled || !slices.Equal(entry.direct, u.Permissions) {
			return false
		}
	}
	for _, u := range users {
		entry := m.entries[u.ID]
		u.DirectPermissions = slices.Clone(entry.direct)
		u.Permissions = slices.Clone(entry.effective)
		u.RoleIDs = slices.Clone(entry.roles)
		u.activeRoles = slices.Clone(entry.active)
		u.MenuIDs = slices.Clone(entry.menus)
	}
	return true
}

func (m *grantMemo) remember(revision string, users []*User) {
	const maxEntries, maxBytes = 128, 256 << 10
	if revision == "" || len(users) > maxEntries {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if revision != m.revision || len(users) > 1 || len(m.entries) >= maxEntries {
		m.entries, m.revision, m.size = make(map[string]resolvedGrants), revision, 0
	}
	for _, u := range users {
		// A repeated concurrent miss must not charge the same projection twice.
		if old, ok := m.entries[u.ID]; ok {
			m.size -= old.size
		}
		size := len(u.ID) + 160
		for _, values := range [][]string{u.DirectPermissions, u.Permissions, u.RoleIDs, u.activeRoles, u.MenuIDs} {
			for _, value := range values {
				size += len(value) + 16
			}
		}
		if m.size+size > maxBytes {
			delete(m.entries, u.ID)
			return
		}
		m.entries[u.ID] = resolvedGrants{
			size:   size,
			direct: slices.Clone(u.DirectPermissions), effective: slices.Clone(u.Permissions),
			roles: slices.Clone(u.RoleIDs), active: slices.Clone(u.activeRoles),
			menus: slices.Clone(u.MenuIDs), disabled: u.Disabled,
		}
		m.size += size
	}
}
