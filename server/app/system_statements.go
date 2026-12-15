package app

import (
	"context"
	"database/sql"
)

const readAuthzRevision = "SELECT value FROM metadata WHERE key='authz_revision'"

// metadata.key is unique. Joining the one matching row avoids DuckDB's scalar
// subquery aggregate and keeps the version in the auth statement's snapshot.
const joinAuthzRevision = " CROSS JOIN (" + readAuthzRevision + ") AS authz(revision)"

// Only prepare fixed statements on the system pool. The statement handles
// belong to database/sql, are safe for concurrent use and close with the DB.
type systemStatements struct {
	sessionUser, userByID, listUsers, updateProfile    *sql.Stmt
	accessInsert, accessBatch, queryInsert, queryBatch *sql.Stmt
	accessPage, queryPage                              *sql.Stmt
	revision, resourceByID                             *sql.Stmt
	grantReads                                         grantStatements
}

func (s *systemStatements) prepare(ctx context.Context, db *sql.DB) error {
	for _, item := range []struct {
		dest **sql.Stmt
		sql  string
	}{
		{&s.sessionUser, `SELECT ` + userSelectColumns + `,s.session_id,authz.revision FROM users
			JOIN (SELECT user_id,id AS session_id FROM sessions
			WHERE access_hash=? AND NOT revoked AND access_expires>?) s ON s.user_id=users.id` + joinAuthzRevision},
		{&s.userByID, "SELECT " + userSelectColumns + " FROM users WHERE id=?"},
		{&s.listUsers, "SELECT " + userSelectColumns + ",authz.revision FROM users" + joinAuthzRevision},
		{&s.revision, readAuthzRevision},
		{&s.resourceByID, `SELECT id,kind,name,body,owner_id,version,updated_at,COALESCE(n.code,'') FROM configs LEFT JOIN resource_numbers n ON n.resource_id=id WHERE id=? AND kind IN ('report','dashboard','h5','screen')`},
		{&s.updateProfile, updateUserProfile},
		{&s.accessInsert, "INSERT INTO rdlog.main.audit VALUES (?,?,?,?,?,?,?,?,?,?)"},
		{&s.accessBatch, insertAccessBatch},
		{&s.queryInsert, "INSERT INTO rdlog.main.query_logs VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"},
		{&s.queryBatch, insertQueryBatch},
		{&s.accessPage, accessPageSQL},
		{&s.queryPage, queryPageSQL},
	} {
		stmt, err := db.PrepareContext(ctx, item.sql)
		if err != nil {
			return err
		}
		*item.dest = stmt
	}
	s.grantReads = grantStatements{db: db, plans: make(map[string]*sql.Stmt)}
	for _, query := range []string{readApprovedMenus, readAssignedRoles, readAllMenus, readSystemMenus} {
		stmt, err := db.PrepareContext(ctx, query)
		if err != nil {
			return err
		}
		s.grantReads.plans[query] = stmt
	}
	return nil
}

// Role resolution inside a mutation must still use its own transaction.
type grantStatements struct {
	db    *sql.DB
	plans map[string]*sql.Stmt
}

func (s grantStatements) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if stmt := s.plans[query]; stmt != nil {
		return stmt.QueryContext(ctx, args...)
	}
	return s.db.QueryContext(ctx, query, args...)
}
