package server_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"server/app"
)

func businessJobUser(t *testing.T, a *app.App, client *http.Client, base, name, roleID string) app.SessionResult {
	t.Helper()
	_, err := (&app.AuthController{App: a}).CreateUser(userContext(t, editorAdmin()), &app.SaveUserReq{Username: name, Password: testAdminPassword, RoleIDs: []string{roleID}})
	if err != nil {
		t.Fatal(err)
	}
	session := loginHTTP(t, client, base, name, testAdminPassword)
	for _, permission := range []string{"jobs.read", "jobs.cancel", "system.manage", "*"} {
		if app.HasPermission(session.User, permission) {
			t.Fatalf("fixture unexpectedly grants %s", permission)
		}
	}
	return session
}

func waitBusinessHTTPJob(t *testing.T, client *http.Client, base, token, id string) app.GetJobRes {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		job := readHTTPJob(t, client, base, token, id)
		switch job.State {
		case "succeeded", "failed", "canceled", "expired":
			return job
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("business job did not complete")
	return app.GetJobRes{}
}

func TestBusinessExportOwnerCanTrackCancelDownloadAndReportWithoutJobPermissions(t *testing.T) {
	a, base, client := screenStartServer(t)
	prepareBusinessDataset(t, a, "editor-db")
	roleBody := map[string]any{"enabled": true, "permissions": []string{"data.export"}, "menuIds": []string{"page:data"}}
	editorSave(t, a, "job-export-role", "role", roleBody, 0)
	owner := businessJobUser(t, a, client, base, "job-export-owner", "job-export-role")
	other := businessJobUser(t, a, client, base, "job-export-other", "job-export-role")
	envelope := httpJSON(t, client, http.MethodPost, base+"/api/v1/export-jobs", owner.AccessToken, map[string]any{
		"datasetId": "editor-db", "table": "sales", "fields": []string{"id", "amount"}, "idempotencyKey": "business-export",
	}, http.StatusOK)
	var created app.CreateExportJobRes
	if err := json.Unmarshal(envelope.Data, &created); err != nil {
		t.Fatal(err)
	}
	job := waitBusinessHTTPJob(t, client, base, owner.AccessToken, created.JobID)
	requireJobSucceeded(t, job.Job)
	download := screenDo(t, client, http.MethodGet, base+"/api/v1/jobs/"+job.ID+"/download", owner.AccessToken, nil, nil)
	if download.Status != http.StatusOK || !strings.Contains(string(download.Body), `"totalRows":2`) {
		t.Fatalf("owner download: status=%d body=%s", download.Status, download.Body)
	}
	if strings.Contains(string(envelope.Data), "payload") || strings.Contains(string(envelope.Data), "fingerprint") {
		t.Fatal("job submission exposed internal state")
	}
	for _, suffix := range []string{"", "/download"} {
		httpJSON(t, client, http.MethodGet, base+"/api/v1/jobs/"+job.ID+suffix, other.AccessToken, nil, http.StatusForbidden)
	}
	httpJSON(t, client, http.MethodPost, base+"/api/v1/jobs/"+job.ID+"/cancel", other.AccessToken, map[string]any{}, http.StatusForbidden)
	seedClientEventJob(t, a, "owner-queued-export", owner.User.ID, "export", "queued")
	for attempt := 0; attempt < 2; attempt++ {
		result := httpJSON(t, client, http.MethodPost, base+"/api/v1/jobs/owner-queued-export/cancel", owner.AccessToken, map[string]any{}, http.StatusOK)
		var canceled app.Job
		if err := json.Unmarshal(result.Data, &canceled); err != nil || canceled.State != "canceled" {
			t.Fatalf("cancel result %s: %v", result.Data, err)
		}
	}
	postClientEvent(t, client, base, owner.AccessToken, map[string]any{
		"eventId": "018f47d2-bb75-7b64-8f12-7bb36b975ba1", "instanceId": a.InstanceID,
		"occurredAt": time.Now().UTC().Format(time.RFC3339Nano), "category": "client_export",
		"action": "file_generation", "targetId": job.ID, "outcome": "success",
	}, http.StatusOK)
	if report := readHTTPJob(t, client, base, owner.AccessToken, job.ID).ClientReport; report == nil || report.Outcome != "success" {
		t.Fatalf("client report missing: %#v", report)
	}
	// The same login must lose the business fallback when the role changes.
	roleBody["permissions"] = []string{}
	editorSave(t, a, "job-export-role", "role", roleBody, 1)
	for _, suffix := range []string{"", "/download"} {
		httpJSON(t, client, http.MethodGet, base+"/api/v1/jobs/"+job.ID+suffix, owner.AccessToken, nil, http.StatusForbidden)
	}
	httpJSON(t, client, http.MethodPost, base+"/api/v1/jobs/owner-queued-export/cancel", owner.AccessToken, map[string]any{}, http.StatusForbidden)
}

func TestReportOnlyJobOwnerAccessTracksMenuAndDownloadPolicy(t *testing.T) {
	a, base, client := screenStartServer(t)
	prepareBusinessDataset(t, a, "editor-db")
	report := editorReport()
	editorSave(t, a, "job-report", "report", report, 0)
	menu := app.MenuPolicy{Enabled: true, ResourceID: "job-report", ResourceKind: "report"}
	editorSave(t, a, "job-report-menu", "menu", menu, 0)
	editorSave(t, a, "job-report-role", "role", map[string]any{"enabled": true, "permissions": []string{"resources.read", "data.export"}, "menuIds": []string{"menu:job-report-menu"}}, 0)
	owner := businessJobUser(t, a, client, base, "job-report-owner", "job-report-role")
	if app.HasPage(owner.User, "data") || app.HasPage(owner.User, "databases") {
		t.Fatal("fixture has a generic data page")
	}
	envelope := screenJSON(t, client, http.MethodPost, base+"/api/v1/resources/job-report/export-jobs", owner.AccessToken, map[string]string{"Idempotency-Key": "report-only-export"}, map[string]any{"version": 1}, http.StatusOK)
	var created app.CreateExportJobRes
	if err := json.Unmarshal(envelope.Data, &created); err != nil {
		t.Fatal(err)
	}
	job := waitBusinessHTTPJob(t, client, base, owner.AccessToken, created.JobID)
	requireJobSucceeded(t, job.Job)
	if download := screenDo(t, client, http.MethodGet, base+"/api/v1/jobs/"+job.ID+"/download", owner.AccessToken, nil, nil); download.Status != http.StatusOK {
		t.Fatalf("report-only download: %d %s", download.Status, download.Body)
	}
	// A generic task does not acquire report scope merely because the actor has
	// data.export through an unrelated dynamic report menu.
	seedClientEventJob(t, a, "unscoped-export", owner.User.ID, "export", "queued")
	httpJSON(t, client, http.MethodGet, base+"/api/v1/jobs/unscoped-export", owner.AccessToken, nil, http.StatusForbidden)
	httpJSON(t, client, http.MethodPost, base+"/api/v1/jobs/unscoped-export/cancel", owner.AccessToken, map[string]any{}, http.StatusForbidden)
	report.CanDownload = false
	editorSave(t, a, "job-report", "report", report, 1)
	httpJSON(t, client, http.MethodGet, base+"/api/v1/jobs/"+job.ID, owner.AccessToken, nil, http.StatusForbidden)
	report.CanDownload = true
	editorSave(t, a, "job-report", "report", report, 2)
	readHTTPJob(t, client, base, owner.AccessToken, job.ID)
	// State can still be inspected after a content edit, but stale bytes cannot
	// bypass the existing report-version gate.
	httpJSON(t, client, http.MethodGet, base+"/api/v1/jobs/"+job.ID+"/download", owner.AccessToken, nil, http.StatusConflict)
	menu.Enabled = false
	editorSave(t, a, "job-report-menu", "menu", menu, 1)
	httpJSON(t, client, http.MethodGet, base+"/api/v1/jobs/"+job.ID, owner.AccessToken, nil, http.StatusForbidden)
	httpJSON(t, client, http.MethodPost, base+"/api/v1/jobs/"+job.ID+"/cancel", owner.AccessToken, map[string]any{}, http.StatusForbidden)
}

func TestImportAndBackupOwnersUseCurrentBusinessAccess(t *testing.T) {
	a, base, client := screenStartServer(t)
	prepareImportDataset(t, a, "imports-db")
	roleBody := map[string]any{"enabled": true, "permissions": []string{"data.write", "datasets.manage"}, "menuIds": []string{"page:import", "page:databases"}}
	editorSave(t, a, "job-maintenance-role", "role", roleBody, 0)
	owner := businessJobUser(t, a, client, base, "job-maintenance-owner", "job-maintenance-role")
	if _, err := a.DB.ExecContext(testContext(t), `UPDATE data_files SET owner_id=? WHERE id='imports-db'`, owner.User.ID); err != nil {
		t.Fatal(err)
	}
	uploadID := storeImportCSV(t, a, owner.User.ID, "id,segment,note\n3,c,new\n")
	envelope := httpJSON(t, client, http.MethodPost, base+"/api/v1/import-jobs", owner.AccessToken, map[string]any{"datasetId": "imports-db", "table": "imports", "uploadId": uploadID, "mode": "append", "idempotencyKey": "business-import"}, http.StatusOK)
	var imported app.CreateImportJobRes
	if err := json.Unmarshal(envelope.Data, &imported); err != nil {
		t.Fatal(err)
	}
	requireJobSucceeded(t, waitBusinessHTTPJob(t, client, base, owner.AccessToken, imported.JobID).Job)
	backupEnvelope := httpJSON(t, client, http.MethodPost, base+"/api/v1/data-files/imports-db/backups", owner.AccessToken, map[string]any{"idempotencyKey": "business-backup"}, http.StatusOK)
	var backup app.BackupDataFileRes
	if err := json.Unmarshal(backupEnvelope.Data, &backup); err != nil {
		t.Fatal(err)
	}
	requireJobSucceeded(t, waitBusinessHTTPJob(t, client, base, owner.AccessToken, backup.JobID).Job)
	roleBody["permissions"] = []string{}
	// These management menus themselves provide their required capability.
	// Removing both grants models an actual revocation of business access.
	roleBody["menuIds"] = []string{}
	editorSave(t, a, "job-maintenance-role", "role", roleBody, 1)
	for _, jobID := range []string{imported.JobID, backup.JobID} {
		httpJSON(t, client, http.MethodGet, base+"/api/v1/jobs/"+jobID, owner.AccessToken, nil, http.StatusForbidden)
		httpJSON(t, client, http.MethodPost, base+"/api/v1/jobs/"+jobID+"/cancel", owner.AccessToken, map[string]any{}, http.StatusForbidden)
	}
}
