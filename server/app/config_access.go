package app

import "encoding/json"

// Resource and query access is derived from menu assignments.
// Discard the retired per-config permission list.
func withoutConfigAccess(kind string, body json.RawMessage) json.RawMessage {
	if !isResourceKind(kind) && kind != "menu" && kind != "query" && kind != "role" {
		return body
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(body, &fields) != nil || fields == nil {
		return body
	}
	_, hasPermissions := fields["permissions"]
	_, hasRoles := fields["roleIds"]
	if !hasPermissions && !(kind == "menu" && hasRoles) {
		return body
	}
	delete(fields, "permissions")
	if kind == "menu" {
		delete(fields, "roleIds")
	}
	cleaned, err := json.Marshal(fields)
	if err != nil {
		return body
	}
	return cleaned
}
