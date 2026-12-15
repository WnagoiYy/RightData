package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
)

// Editor sources resolve through the existing registered business databases.
// connectionId is retained for the migrated editors, not a new connection path.
type EditorSource struct {
	DatasetID    string        `json:"datasetId,omitempty"`
	ConnectionID string        `json:"connectionId,omitempty"`
	Database     string        `json:"database,omitempty"`
	Schema       string        `json:"schema,omitempty"`
	Table        string        `json:"table"`
	Fields       []ReportField `json:"fields,omitempty"`
	LegacyFilter string        `json:"legacyFilter,omitempty"`
}

type ReportField struct {
	FieldName      string  `json:"fieldName"`
	LabelName      string  `json:"labelName"`
	DataType       string  `json:"dataType,omitempty"`
	IsShow         bool    `json:"isShow"`
	ShowType       string  `json:"showType,omitempty"`
	UnitFormat     string  `json:"unitFormat,omitempty"`
	Width          float64 `json:"width,omitempty"`
	WidthUnit      string  `json:"widthUnit,omitempty"`
	Align          string  `json:"align,omitempty"`
	SearchType     string  `json:"searchType,omitempty"`
	SearchFunc     string  `json:"searchFunc,omitempty"`
	CanAdd         bool    `json:"canAdd"`
	CanEdit        bool    `json:"canEdit"`
	CanSummary     bool    `json:"canSummary"`
	EditType       string  `json:"editType,omitempty"`
	DefaultData    any     `json:"defaultData,omitempty"`
	DrillDownField string  `json:"drillDownField,omitempty"`
}

type ReportConfig struct {
	DataPermission *ReportDataPermission `json:"dataPermission,omitempty"`
	ResourcePolicy
	Source            *EditorSource `json:"source,omitempty"`
	Fields            []ReportField `json:"fields,omitempty"`
	CanDownload       bool          `json:"canDownload"`
	CanSearch         bool          `json:"canSearch"`
	CanAdd            bool          `json:"canAdd"`
	CanEdit           bool          `json:"canEdit"`
	CanDelete         bool          `json:"canDelete"`
	UseSummary        bool          `json:"useSummary"`
	CanDrillDown      bool          `json:"canDrillDown"`
	DrillDownReportID string        `json:"drillDownReportId,omitempty"`
	SortRules         []string      `json:"sortRules,omitempty"`
	FixedFilters      []Filter      `json:"fixedFilters,omitempty"`
	FilterTerm        string        `json:"filterTerm,omitempty"`
	PageSize          int           `json:"pageSize,omitempty"`
}

type ResourceParameter struct {
	Key              string   `json:"key"`
	Label            string   `json:"label"`
	Type             string   `json:"type"`
	Required         bool     `json:"required"`
	DefaultValue     any      `json:"defaultValue,omitempty"`
	DefaultMode      string   `json:"defaultMode,omitempty"`
	OptionsMode      string   `json:"optionsMode,omitempty"`
	Options          []string `json:"options,omitempty"`
	OptionsSourceKey string   `json:"optionsSourceKey,omitempty"`
}

type DashboardWidget struct {
	ID            string             `json:"id"`
	Type          string             `json:"type"`
	Title         string             `json:"title,omitempty"`
	Source        *EditorSource      `json:"source,omitempty"`
	DefinitionID  string             `json:"definitionId,omitempty"`
	Analysis      *DashboardAnalysis `json:"analysis,omitempty"`
	Dimension     string             `json:"dimension,omitempty"`
	Measure       string             `json:"measure,omitempty"`
	CategoryField string             `json:"categoryField,omitempty"`
	ValueField    string             `json:"valueField,omitempty"`
	Aggregation   string             `json:"aggregation,omitempty"`
	Limit         int                `json:"limit,omitempty"`
	FilterQuery   *Filter            `json:"filterQuery,omitempty"`
	OrderBy       []Order            `json:"orderBy,omitempty"`
}

type DashboardFilterMapping struct {
	WidgetID string `json:"widgetId"`
	Field    string `json:"field"`
	Binding  string `json:"binding,omitempty"`
}

type DashboardFilter struct {
	ResourceParameter
	Mappings []DashboardFilterMapping `json:"mappings"`
}

type DashboardConfig struct {
	ResourcePolicy
	Widgets []DashboardWidget `json:"widgets"`
	Filters []DashboardFilter `json:"filters,omitempty"`
}

type H5VisualField struct {
	Field     string `json:"field"`
	Alias     string `json:"alias,omitempty"`
	Aggregate string `json:"aggregate,omitempty"`
}

type H5VisualFilter struct {
	Field    string `json:"field"`
	Operator string `json:"operator"`
	Value    any    `json:"value,omitempty"`
	ParamKey string `json:"paramKey,omitempty"`
}

type H5VisualQuery struct {
	Catalog string           `json:"catalog,omitempty"`
	Schema  string           `json:"schema,omitempty"`
	Table   string           `json:"table"`
	Fields  []H5VisualField  `json:"fields"`
	Filters []H5VisualFilter `json:"filters,omitempty"`
	GroupBy []string         `json:"groupBy,omitempty"`
	OrderBy []Order          `json:"orderBy,omitempty"`
}

type H5DataSource struct {
	Key            string        `json:"key"`
	Name           string        `json:"name,omitempty"`
	DatasetID      string        `json:"datasetId,omitempty"`
	ConnectionID   string        `json:"connectionId,omitempty"`
	Mode           string        `json:"mode"`
	SQL            string        `json:"sql,omitempty"`
	VisualQuery    H5VisualQuery `json:"visualQuery,omitempty"`
	MaxRows        int           `json:"maxRows,omitempty"`
	TimeoutSeconds int           `json:"timeoutSeconds,omitempty"`
	CacheSeconds   int           `json:"cacheSeconds,omitempty"`
}

type H5Config struct {
	ResourcePolicy
	Parameters  []ResourceParameter `json:"parameters,omitempty"`
	DataSources []H5DataSource      `json:"dataSources,omitempty"`
}

// Extra result members are additive; definitionId clients still receive the
// same fields/rows/total wire shape they used before the editor migration.
type ResourceDataResult struct {
	BoundValues map[string]string `json:"boundValues,omitempty"`
	QueryResult

	RowTokens  []string               `json:"rowTokens,omitempty"`
	Categories []string               `json:"categories,omitempty"`
	Series     []DashboardSeries      `json:"series,omitempty"`
	Panels     []DashboardPanel       `json:"panels,omitempty"`
	Meta       *DashboardAnalysisMeta `json:"meta,omitempty"`
}

type editorRuntime struct {
	DB            *sql.Tx
	Table         string
	Schema        []Field
	Fields        []ReportField
	VisibleFields []ReportField
	ActualNames   map[string]string
	ActualTypes   map[string]string
	Where         string
	WhereArgs     []any
}

func normalizedEditorSource(source EditorSource) (EditorSource, error) {
	if strings.TrimSpace(source.LegacyFilter) != "" {
		return source, Error(400, "structured_filter_required", "请将旧 SQL 过滤条件改为结构化筛选")
	}
	if source.DatasetID != "" && source.ConnectionID != "" && source.DatasetID != source.ConnectionID {
		return source, Error(400, "source_conflict", "数据源标识不一致")
	}
	if source.DatasetID == "" {
		source.DatasetID = source.ConnectionID
	}
	if source.DatasetID == "" || len(source.DatasetID) > 100 {
		return source, Error(400, "invalid_source", "请选择业务数据库")
	}
	if (source.Schema != "" && source.Schema != "main") || (source.Database != "" && source.Database != "vault") {
		return source, Error(400, "invalid_source", "当前业务库仅支持 main 架构")
	}
	if err := validatePublicIdentifier(source.Table, "表"); err != nil {
		return source, err
	}
	return source, nil
}

func newEditorRuntime(tx *sql.Tx, source EditorSource, fields []Field, configured []ReportField) *editorRuntime {
	runtime := &editorRuntime{DB: tx, Table: qualifiedTable(source.Table), Schema: fields, ActualNames: map[string]string{}, ActualTypes: map[string]string{}}
	for _, field := range fields {
		runtime.ActualNames[strings.ToLower(field.Name)] = field.Name
		runtime.ActualTypes[strings.ToLower(field.Name)] = field.DataType
	}
	if len(configured) == 0 {
		for _, field := range fields {
			configured = append(configured, ReportField{FieldName: field.Name, LabelName: field.Name, DataType: field.DataType, IsShow: true})
		}
	}
	for _, field := range configured {
		if actual, ok := runtime.ActualNames[strings.ToLower(field.FieldName)]; ok {
			field.FieldName = actual
			field.DataType = runtime.ActualTypes[strings.ToLower(actual)]
		}
		runtime.Fields = append(runtime.Fields, field)
		if field.IsShow {
			runtime.VisibleFields = append(runtime.VisibleFields, field)
		}
	}
	return runtime
}

func editorWhere(filters []Filter, schema []Field) (string, []any, error) {
	clause, args, _, err := compileFilter(combineQueryFilters(filters), fieldMap(schema), func(field Field) (string, []any) { return quoteIdentifier(field.Name), nil })
	if err != nil || clause == "" {
		return "", args, err
	}
	return " WHERE (" + clause + ")", args, nil
}

func editorBody[T any](body json.RawMessage) (T, error) {
	var value T
	if json.Unmarshal(body, &value) != nil {
		return value, Error(400, "invalid_resource", "资源配置结构无效")
	}
	return value, nil
}

func (a *App) editorSchema(ctx context.Context, source EditorSource) (EditorSource, []Field, error) {
	source, err := normalizedEditorSource(source)
	if err != nil {
		return source, nil, err
	}
	fields, err := a.Schema(ctx, source.DatasetID, source.Table)
	return source, fields, err
}
