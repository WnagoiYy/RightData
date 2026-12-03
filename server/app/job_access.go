package app

import (
	"context"
	"encoding/json"
)

// Explicit job permissions retain their existing scope. The owner can also
// follow and cancel a business operation through its current business access;
// this does not grant access to anyone else's task or to its exported bytes.
func (a *App) requireJobAccess(ctx context.Context, job Job, permission string) (*User, error) {
	user, err := authenticatedUser(ctx)
	if err != nil {
		return nil, err
	}
	if job.ActorID != user.ID {
		if !HasPermission(user, permission) || !HasPermission(user, "system.manage") {
			return nil, Error(403, "forbidden", "不能操作其他用户的任务")
		}
		return user, nil
	}
	if HasPermission(user, permission) {
		return user, nil
	}
	var payload jobPayload
	if json.Unmarshal(job.Payload, &payload) != nil {
		return nil, Error(403, "forbidden", "没有操作权限")
	}
	switch job.Kind {
	case "export":
		if payload.Export == nil {
			return nil, Error(403, "forbidden", "没有操作权限")
		}
		if payload.ReportExport != nil {
			_, _, err = a.reportExportAccess(ctx, payload.ReportExport.ResourceID)
		} else {
			_, err = RequirePage(ctx, "data.export", "data", "databases")
		}
		if err == nil {
			err = RequireTableOperation(ctx, payload.Export.Table, "export")
		}
	case "import":
		if payload.Import == nil {
			return nil, Error(403, "forbidden", "没有操作权限")
		}
		_, err = RequirePage(ctx, "data.write", "data", "import", "databases")
		if err == nil {
			err = RequireTableOperation(ctx, payload.Import.Table, "write")
		}
	case "backup":
		if payload.Backup == nil {
			return nil, Error(403, "forbidden", "没有操作权限")
		}
		if _, err = RequirePage(ctx, "datasets.manage", "databases"); err == nil {
			var source dataFileRecord
			source, err = a.dataFile(ctx, payload.Backup.SourceID)
			if err == nil && !canAccessDataFile(user, source) {
				err = Error(403, "forbidden", "不能操作其他用户的数据库任务")
			}
		}
	default:
		err = Error(403, "forbidden", "没有操作权限")
	}
	if err != nil {
		return nil, err
	}
	return user, nil
}
