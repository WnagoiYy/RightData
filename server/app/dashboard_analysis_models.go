package app

// Migrated from RightDataPlatform; database access is adapted to editorRuntime.

type DashboardAnalysis struct {
	Version     int                  `json:"version"`
	Shelves     *DashboardShelves    `json:"shelves,omitempty"`
	Encoding    DashboardEncoding    `json:"encoding"`
	Time        DashboardTimeWindow  `json:"time"`
	Calculation DashboardCalculation `json:"calculation"`
	Sort        DashboardSort        `json:"sort"`
	Reference   DashboardReference   `json:"reference"`
	Marks       DashboardMarks       `json:"marks"`
	Ranking     DashboardRanking     `json:"ranking"`
}

type DashboardShelfField struct {
	ID          string `json:"id"`
	Role        string `json:"role"`
	Field       string `json:"field"`
	Transform   string `json:"transform"`
	Grain       string `json:"grain"`
	Aggregation string `json:"aggregation"`
	Label       string `json:"label"`
}

type DashboardShelves struct {
	Columns []DashboardShelfField `json:"columns"`
	Rows    []DashboardShelfField `json:"rows"`
}

type DashboardPanelHeader struct {
	Field string `json:"field"`
	Label string `json:"label"`
	Value string `json:"value"`
}

type DashboardPanelData struct {
	Categories []string               `json:"categories"`
	Series     []DashboardSeries      `json:"series"`
	Rows       []map[string]any       `json:"rows"`
	Meta       *DashboardAnalysisMeta `json:"meta,omitempty"`
}

type DashboardPanel struct {
	ID            string                 `json:"id"`
	MetricID      string                 `json:"metricId"`
	Metric        DashboardMetric        `json:"metric"`
	Shelf         string                 `json:"shelf"`
	Axis          DashboardAxis          `json:"axis"`
	RowHeaders    []DashboardPanelHeader `json:"rowHeaders"`
	ColumnHeaders []DashboardPanelHeader `json:"columnHeaders"`
	Data          DashboardPanelData     `json:"data"`
}

// Field transformations are independent of chart type and of business column names.
type DashboardAxis struct {
	Field     string `json:"field"`
	Transform string `json:"transform"` // value, date, dayOfMonth, monthOfYear
	Grain     string `json:"grain"`     // day, week, month, year
}
type DashboardMetric struct {
	Field       string `json:"field"`
	Aggregation string `json:"aggregation"`
	Label       string `json:"label"`
}
type DashboardSeriesBinding struct {
	Field     string   `json:"field"`
	Transform string   `json:"transform"` // value, month, year
	Values    []string `json:"values"`
	Limit     int      `json:"limit"`
}
type DashboardEncoding struct {
	Axis   DashboardAxis          `json:"axis"`
	Metric DashboardMetric        `json:"metric"`
	Series DashboardSeriesBinding `json:"series"`
}
type DashboardTimeWindow struct {
	Field       string `json:"field"`
	Format      string `json:"format"` // date, yyyymmdd
	Range       string `json:"range"`  // all, relative, fixed
	Unit        string `json:"unit"`   // day, week, month, year
	Count       int    `json:"count"`
	Anchor      string `json:"anchor"` // latest, today, fixed
	AnchorDate  string `json:"anchorDate"`
	Start       string `json:"start"`
	End         string `json:"end"`
	EndMode     string `json:"endMode"` // anchor, periodEnd
	Compare     bool   `json:"compare"`
	CompareUnit string `json:"compareUnit"`
	Offset      int    `json:"offset"`
}
type DashboardCalculation struct {
	Type  string `json:"type"`  // none, runningTotal, difference, percentDifference
	Reset string `json:"reset"` // none, month, year
}
type DashboardSort struct {
	By        string `json:"by"` // axis, value, change, rate
	Direction string `json:"direction"`
	Take      string `json:"take"` // first or last in ascending order, independent of display direction
	Limit     int    `json:"limit"`
	Series    int    `json:"series"` // primary series used for sorting and ranking
}
type DashboardReference struct {
	Type           string  `json:"type"` // none, average, moving, constant
	Series         int     `json:"series"`
	Window         int     `json:"window"`
	ExcludePartial bool    `json:"excludePartial"`
	Value          float64 `json:"value"`
	Label          string  `json:"label"`
}
type DashboardMarks struct {
	Labels  string   `json:"labels"` // auto, none, all
	Smooth  bool     `json:"smooth"`
	Area    string   `json:"area"` // auto, none, fill
	Unit    string   `json:"unit"`
	Divisor float64  `json:"divisor"`
	Colors  []string `json:"colors"` // optional overrides, otherwise platform theme
}
type DashboardRanking struct {
	Base   string  `json:"base"` // max, total, target
	Target float64 `json:"target"`
}

type DashboardSeries struct {
	Key        string     `json:"key"`
	Name       string     `json:"name"`
	Values     []*float64 `json:"values"`
	Dates      []string   `json:"dates,omitempty"`
	Auxiliary  bool       `json:"auxiliary,omitempty"`
	Dashed     bool       `json:"dashed,omitempty"`
	Comparison bool       `json:"comparison,omitempty"`
}

type DashboardPeriod struct {
	Name  string `json:"name"`
	Start string `json:"start"`
	End   string `json:"end"`
}

type DashboardAnalysisMeta struct {
	AnchorDate string            `json:"anchorDate,omitempty"`
	DataStart  string            `json:"dataStart,omitempty"`
	DataEnd    string            `json:"dataEnd,omitempty"`
	Periods    []DashboardPeriod `json:"periods,omitempty"`
	Warnings   []string          `json:"warnings,omitempty"`
}

type DashboardDataColumn struct {
	Name  string
	Label string
	Type  string
}

type DashboardWidgetResult struct {
	Panels     []DashboardPanel
	Columns    []DashboardDataColumn
	Rows       []map[string]any
	Categories []string
	Series     []DashboardSeries
	Meta       *DashboardAnalysisMeta
}
