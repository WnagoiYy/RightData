package app

import "encoding/json"

// Resource and query access is derived from menu assignments and data grants.
// Discard the retired per-config permission list.
func withoutConfigAccess(kind string, body json.RawMessage) json.RawMessage {
	if !isResourceKind(kind) && kind != "menu" && kind != "query" {
		return body
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(body, &fields) != nil || fields == nil {
		return body
	}
	if _, exists := fields["permissions"]; !exists {
		return body
	}
	delete(fields, "permissions")
	cleaned, err := json.Marshal(fields)
	if err != nil {
		return body
	}
	return cleaned
}
