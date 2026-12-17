package app

import (
	"context"

	"github.com/gogf/gf/v2/frame/g"
)

type DataController struct{ App *App }

// Published resources execute their bound queries internally. Their viewers
// cannot use the generic HTTP endpoints to browse arbitrary business tables.
func requireDatasetPage(ctx context.Context) (*User, error) {
	return RequirePage(ctx, "data.read", "data", "import", "development", "collector", "table-info", "databases", "connections", "queries", "reports", "dashboards", "bulletins", "screen-resources")
}

type DatasetsAPIRequest struct {
	g.Meta       `path:"/api/v1/datasets" method:"get" tags:"Data" summary:"List accessible business datasets"`
	IncludeFirst bool `json:"includeFirst,omitempty" in:"query"`
}
type DatasetsAPIResponse struct {
	Datasets []DatasetSummary   `json:"datasets"`
	First    *TablesAPIResponse `json:"first,omitempty"`
}

type ReadConnectionsRequest struct {
	g.Meta `path:"/api/v1/data-connections" method:"get" tags:"Data" summary:"List readable registered database connections"`
}
type ReadConnection struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	DatasetID string `json:"datasetId"`
}
type ReadConnectionsResponse struct {
	Items []ReadConnection `json:"items"`
}

func (c *DataController) ReadConnections(ctx context.Context, _ *ReadConnectionsRequest) (*ReadConnectionsResponse, error) {
	user, err := requireDatasetPage(ctx)
	if err != nil {
		return nil, err
	}
	connections, err := c.App.listConnections(ctx, user)
	if err != nil {
		return nil, safePublicError(err, "读取连接失败")
	}
	datasets, err := c.App.ListDatasets(ctx)
	if err != nil {
		return nil, err
	}
	available := map[string]bool{}
	for _, d := range datasets {
		available[d.ID] = true
	}
	items := []ReadConnection{}
	for _, v := range connections {
		if available[v.FileID] {
			items = append(items, ReadConnection{v.ID, v.Name, v.FileID})
		}
	}
	return &ReadConnectionsResponse{Items: items}, nil
}

type TablesAPIRequest struct {
	g.Meta        `path:"/api/v1/datasets/{datasetId}/tables" method:"get" tags:"Data" summary:"List permitted tables"`
	DatasetID     string `json:"datasetId" in:"path"`
	IncludeSchema bool   `json:"includeSchema,omitempty" in:"query"`
	Preferred     string `json:"preferred,omitempty" in:"query"`
}
type TablesAPIResponse struct {
	Views    []string `json:"views,omitempty"`
	Tables   []string `json:"tables"`
	Selected string   `json:"selected,omitempty"`
	Fields   []Field  `json:"fields,omitempty"`
}

type SchemaAPIRequest struct {
	g.Meta    `path:"/api/v1/datasets/{datasetId}/tables/{table}/schema" method:"get" tags:"Data" summary:"Read permitted table schema"`
	DatasetID string `json:"datasetId" in:"path"`
	Table     string `json:"table" in:"path"`
}
type SchemaAPIResponse struct {
	Fields []Field `json:"fields"`
}

type QueryAPIRequest struct {
	g.Meta     `path:"/api/v1/datasets/{datasetId}/tables/{table}/query" method:"post" tags:"Data" summary:"Run a structured query"`
	DatasetID  string      `json:"datasetId" in:"path"`
	Table      string      `json:"table" in:"path"`
	Fields     []string    `json:"fields,omitempty"`
	Filters    []Filter    `json:"filters,omitempty"`
	GroupBy    []string    `json:"groupBy,omitempty"`
	Aggregates []Aggregate `json:"aggregates,omitempty"`
	OrderBy    []Order     `json:"orderBy,omitempty"`
	Limit      int         `json:"limit,omitempty"`
	Offset     int         `json:"offset,omitempty"`
}

type MutateAPIRequest struct {
	g.Meta         `path:"/api/v1/datasets/{datasetId}/tables/{table}/records:mutate" method:"post" tags:"Data" summary:"Atomically mutate records"`
	DatasetID      string           `json:"datasetId" in:"path"`
	Table          string           `json:"table" in:"path"`
	IdempotencyKey string           `p:"Idempotency-Key" in:"header" json:"-"`
	Operations     []RecordMutation `json:"operations"`
}

type SchemaMutateAPIRequest struct {
	g.Meta         `path:"/api/v1/datasets/{datasetId}/schema:mutate" method:"post" tags:"Data" summary:"Atomically mutate table schema"`
	DatasetID      string            `json:"datasetId" in:"path"`
	IdempotencyKey string            `p:"Idempotency-Key" in:"header" json:"-"`
	Action         string            `json:"action"`
	Table          string            `json:"table"`
	Field          *FieldDefinition  `json:"field,omitempty"`
	Fields         []FieldDefinition `json:"fields,omitempty"`
	PrimaryKey     []string          `json:"primaryKey,omitempty"`
	UniqueKeys     [][]string        `json:"uniqueKeys,omitempty"`
	Column         string            `json:"column,omitempty"`
	NewName        string            `json:"newName,omitempty"`
	NewType        string            `json:"newType,omitempty"`
}

type ControlledSQLAPIRequest struct {
	WorkflowOffset *int `json:"workflowOffset,omitempty"`
	g.Meta         `path:"/api/v1/datasets/{datasetId}/sql:query" method:"post" tags:"Data" summary:"Run the controlled SELECT subset"`
	DatasetID      string         `json:"datasetId" in:"path"`
	SQL            string         `json:"sql"`
	Params         map[string]any `json:"params,omitempty"`
}

func (c *DataController) Tables(ctx context.Context, req *TablesAPIRequest) (*TablesAPIResponse, error) {
	if _, err := requireDatasetPage(ctx); err != nil {
		return nil, err
	}
	return c.App.tableSelection(ctx, req.DatasetID, req.Preferred, req.IncludeSchema, false)
}
func (c *DataController) Datasets(ctx context.Context, req *DatasetsAPIRequest) (*DatasetsAPIResponse, error) {
	if _, err := requireDatasetPage(ctx); err != nil {
		return nil, err
	}
	items, err := c.App.ListDatasets(ctx)
	if err != nil {
		return nil, err
	}
	res := &DatasetsAPIResponse{Datasets: items}
	if req != nil && req.IncludeFirst && len(items) > 0 {
		// Keep the selector usable when a database is cold, busy, or unavailable.
		res.First, _ = c.App.tableSelection(ctx, items[0].ID, "", true, true)
	}
	return res, nil
}
func (c *DataController) Schema(ctx context.Context, req *SchemaAPIRequest) (*SchemaAPIResponse, error) {
	if _, err := requireDatasetPage(ctx); err != nil {
		return nil, err
	}
	fields, err := c.App.Schema(ctx, req.DatasetID, req.Table)
	if err != nil {
		return nil, err
	}
	return &SchemaAPIResponse{Fields: fields}, nil
}
func (c *DataController) Query(ctx context.Context, req *QueryAPIRequest) (*QueryResult, error) {
	if _, err := requireDatasetPage(ctx); err != nil {
		return nil, err
	}
	result, err := c.App.Query(ctx, QueryRequest{DatasetID: req.DatasetID, Table: req.Table, Fields: req.Fields, Filters: req.Filters, GroupBy: req.GroupBy, Aggregates: req.Aggregates, OrderBy: req.OrderBy, Limit: req.Limit, Offset: req.Offset})
	if err != nil {
		return nil, err
	}
	return &result, nil
}
func (c *DataController) Mutate(ctx context.Context, req *MutateAPIRequest) (*MutationResult, error) {
	if _, err := RequirePage(ctx, "data.write", "data", "import", "databases", "collector"); err != nil {
		return nil, err
	}
	result, err := c.App.Mutate(ctx, MutationRequest{DatasetID: req.DatasetID, Table: req.Table, IdempotencyKey: requestIdempotencyKey(ctx, req.IdempotencyKey), Operations: req.Operations})
	if err != nil {
		return nil, err
	}
	return &result, nil
}
func (c *DataController) MutateSchema(ctx context.Context, req *SchemaMutateAPIRequest) (*SchemaMutationResult, error) {
	result, err := c.App.MutateSchema(ctx, SchemaMutationRequest{DatasetID: req.DatasetID, IdempotencyKey: requestIdempotencyKey(ctx, req.IdempotencyKey), Action: req.Action, Table: req.Table, Field: req.Field, Fields: req.Fields, PrimaryKey: req.PrimaryKey, UniqueKeys: req.UniqueKeys, Column: req.Column, NewName: req.NewName, NewType: req.NewType})
	if err != nil {
		return nil, err
	}
	return &result, nil
}
func (c *DataController) ControlledSQL(ctx context.Context, req *ControlledSQLAPIRequest) (*QueryResult, error) {
	result, err := c.App.QueryControlledSQL(ctx, ControlledSQLRequest{DatasetID: req.DatasetID, SQL: req.SQL, Params: req.Params, WorkflowOffset: req.WorkflowOffset})
	if err != nil {
		return nil, err
	}
	return &result, nil
}
