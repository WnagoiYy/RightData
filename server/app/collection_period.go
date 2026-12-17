package app

import (
	"context"
	"github.com/gogf/gf/v2/frame/g"
	"strconv"
	"strings"
	"time"
)

type collectionPeriod struct{ Field, Value string }

func validCollectionPeriod(value string) bool {
	for _, layout := range []string{"20060102", "2006-01-02", "200601"} {
		if _, err := time.Parse(layout, value); err == nil {
			return true
		}
	}
	return false
}
func (p collectionPeriod) validate(rows []map[string]any) error {
	for _, row := range rows {
		// JSON numbers decode as float64. Scientific notation would reject eight-digit dates.
		value, _ := row[p.Field].(string)
		if number, ok := row[p.Field].(float64); ok {
			value = strconv.FormatFloat(number, 'f', -1, 64)
		}
		if value != p.Value {
			return Error(400, "period_mismatch", "数据包含其他账期或缺少账期字段，已取消覆盖")
		}
	}
	return nil
}

type CollectionDatesReq struct {
	g.Meta    `path:"/api/v1/collections/dates" method:"post" tags:"数据采集" summary:"查询待同步账期记录数"`
	DatasetID string   `json:"datasetId"`
	Table     string   `json:"table"`
	Field     string   `json:"field"`
	Dates     []string `json:"dates"`
}
type CollectionDatesRes struct {
	Counts map[string]int64 `json:"counts"`
}

func (c *CollectorController) Dates(ctx context.Context, r *CollectionDatesReq) (*CollectionDatesRes, error) {
	if _, err := RequirePage(ctx, "data.read", "development"); err != nil {
		return nil, err
	}
	if err := RequireTableOperation(ctx, r.Table, "read"); err != nil {
		return nil, err
	}
	if err := validatePublicIdentifier(r.Field, "账期字段"); err != nil {
		return nil, err
	}
	if len(r.Dates) < 1 || len(r.Dates) > 366 {
		return nil, Error(400, "invalid_period", "每次最多检查366个账期")
	}
	args := make([]any, len(r.Dates))
	for i, v := range r.Dates {
		if !validCollectionPeriod(v) {
			return nil, Error(400, "invalid_period", "无效账期")
		}
		args[i] = v
	}
	db, err := c.App.DatasetDB(ctx, r.DatasetID)
	if err != nil {
		return nil, err
	}
	db, release, err := c.App.borrowReader(ctx, r.DatasetID, r.Table, db, false)
	if err != nil {
		return nil, err
	}
	defer release()
	field := "CAST(" + quoteIdentifier(r.Field) + " AS VARCHAR)"
	rows, err := db.DB.QueryContext(ctx, "SELECT "+field+",count(*) FROM "+qualifiedTable(r.Table)+" WHERE "+field+" IN (?"+strings.Repeat(",?", len(args)-1)+") GROUP BY 1", args...)
	if err != nil {
		return nil, Error(400, "invalid_target", "请核对目标表及账期字段")
	}
	defer rows.Close()
	out := &CollectionDatesRes{Counts: map[string]int64{}}
	for rows.Next() {
		var day string
		var count int64
		if err = rows.Scan(&day, &count); err != nil {
			return nil, err
		}
		out.Counts[day] = count
	}
	return out, rows.Err()
}
