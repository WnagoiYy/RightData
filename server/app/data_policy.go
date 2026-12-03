package app

import "context"

func globalPermissionForOperation(operation string) string {
	switch operation {
	case "read":
		return "data.read"
	case "write":
		return "data.write"
	case "schema":
		return "schema.manage"
	case "export":
		return "data.export"
	default:
		return ""
	}
}

// RequireTableOperation authorizes a public business-table operation through
// the caller's effective role and menu capabilities.
func RequireTableOperation(ctx context.Context, table, operation string) error {
	if err := validatePublicIdentifier(table, "表"); err != nil {
		return err
	}
	permission := globalPermissionForOperation(operation)
	if permission == "" {
		return Error(400, "invalid_operation", "不支持的授权操作")
	}
	if _, err := Require(ctx, permission); err != nil {
		return err
	}
	return nil
}
