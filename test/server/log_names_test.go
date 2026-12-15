package server_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"server/app"
)

func TestLogNamesResolveExistingReferencesWithoutManagementPermissions(t *testing.T) {
	a := openTestApp(t, runtimeTempDir(t))
	ctx := testContext(t)
	var actorID string
	if err := a.DB.QueryRowContext(ctx, `SELECT id FROM users WHERE username='admin'`).Scan(&actorID); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	for _, statement := range []string{
		`INSERT INTO data_files(id,name,kind,source_id,path,password,owner_id,created_at) VALUES ('seed','physical.duckdb','business','','not-opened','private-password','owner',CURRENT_TIMESTAMP)`,
		`INSERT INTO connections VALUES ('connection-name','权益业务库','seed','owner',CURRENT_TIMESTAMP)`,
	} {
		if _, err := a.DB.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	for _, kind := range []string{"import", "export"} {
		id := kind + "-named-job"
		seedClientEventJob(t, a, id, actorID, kind, "succeeded")
		payload := `{"` + kind + `":{"datasetId":"seed","table":"权益明细","uploadId":"private-upload"}}`
		if _, err := a.DB.ExecContext(ctx, `UPDATE jobs SET payload=? WHERE id=?`, payload, id); err != nil {
			t.Fatal(err)
		}
		a.Audit(ctx, actorID, "job", "submit_"+kind, id, "success", 0)
	}
	a.Audit(ctx, actorID, "job", "download", "export-named-job", "success", 0)
	a.Audit(ctx, "deleted-user", "job", "submit_import", "removed-job", "success", 0)
	a.Audit(ctx, actorID, "access", "GET", "/api/v1/datasets", "success", 0)
	actor := &app.User{ID: actorID, Permissions: []string{"*"}}
	a.QueryAudit(userContext(t, actor), "seed", "权益明细", "structured", "SELECT 1", "success", 0)
	_, err := a.AcceptClientEvent(ctx, actor, app.ClientEventInput{
		EventID: "018f47d2-bb75-7b64-8f12-7bb36b975ba2",
		OccurredAt: now.Format(time.RFC3339Nano), Category: "client_export", Action: "file_generation", TargetID: "export-named-job", Outcome: "success",
	})
	if err != nil {
		t.Fatal(err)
	}
	controller := &app.ConfigController{App: a}
	reader := &app.User{ID: "logs-only-reader", Permissions: []string{"logs.read"}, MenuIDs: []string{"page:import-log", "page:export-log", "page:query-log", "page:access-log"}}
	readerCtx := userContext(t, reader)
	logs, err := controller.Logs(readerCtx, &app.AuditReq{Category: "job"})
	if err != nil {
		t.Fatal(err)
	}
	if len(logs.Items) != 4 {
		t.Fatalf("unexpected log count: %d", len(logs.Items))
	}
	for _, kind := range []string{"import", "export"} {
		for offset := 0; offset < 2; offset++ {
			page, err := controller.Logs(readerCtx, &app.AuditReq{Category: "job", JobKind: kind, Limit: 1, Offset: offset})
			if err != nil || len(page.Items) != 1 {
				t.Fatalf("%s log page %d: %#v, %v", kind, offset, page, err)
			}
			action := page.Items[0].Action
			if action != "submit_"+kind && !(kind == "export" && action == "download") {
				t.Fatalf("unexpected action on %s log page %d: %s", kind, offset, action)
			}
		}
	}
	for _, item := range logs.Items {
		if item.Target == "removed-job" {
			if item.TargetName != "任务详情不可用" || item.ActorID != "deleted-user" {
				t.Fatalf("lost missing reference: %+v", item)
			}
			continue
		}
		if item.ActorName != "admin" || item.ActorID != actorID || item.DatasetName != "权益业务库" || item.Table != "权益明细" || item.TargetName != "权益业务库 / 权益明细" {
			t.Fatalf("unresolved log names: %+v", item)
		}
	}
	encoded, _ := json.Marshal(logs)
	if strings.Contains(string(encoded), "private-upload") || strings.Contains(string(encoded), "private-password") || strings.Contains(string(encoded), "payload") {
		t.Fatalf("internal fields leaked in log response: %s", encoded)
	}
	queries, err := controller.QueryLogs(readerCtx, &app.QueryLogsReq{DatasetID: "seed"})
	if err != nil {
		t.Fatal(err)
	}
	if len(queries.Items) != 1 || queries.Items[0].ActorName != "admin" || queries.Items[0].TargetName != "权益业务库 / 权益明细" {
		t.Fatalf("query names: %+v", queries)
	}
	events, err := controller.ListClientEvents(readerCtx, &app.ListClientEventsReq{Category: "client_export"})
	if err != nil {
		t.Fatal(err)
	}
	if len(events.Items) != 1 || events.Items[0].ActorName != "admin" || events.Items[0].TargetName != "权益业务库 / 权益明细" {
		t.Fatalf("event names: %+v", events)
	}
	access, err := controller.Logs(readerCtx, &app.AuditReq{Category: "access"})
	if err != nil || len(access.Items) != 1 || access.Items[0].ActorName != "admin" {
		t.Fatalf("access names: %+v %v", access, err)
	}
	// Name changes are reflected through the registry without rewriting historical identifiers.
	if _, err = a.DB.ExecContext(ctx, `UPDATE connections SET name='新业务名称' WHERE id='connection-name'`); err != nil {
		t.Fatal(err)
	}
	queries, err = controller.QueryLogs(readerCtx, &app.QueryLogsReq{})
	if err != nil || queries.Items[0].DatasetName != "新业务名称" {
		t.Fatalf("renamed dataset: %+v %v", queries, err)
	}
	reader.MenuIDs = []string{"page:import-log"}
	restricted, err := controller.Logs(readerCtx, &app.AuditReq{Category: "job"})
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range restricted.Items {
		if item.Action != "submit_import" {
			t.Fatalf("log menu scope widened: %+v", item)
		}
	}
	_, err = controller.ListClientEvents(readerCtx, &app.ListClientEventsReq{Category: "client_export"})
	requireAPIError(t, err, 403, "forbidden")
}
