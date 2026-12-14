package app

import (
	"context"
	"encoding/json"
	"time"

	"github.com/gogf/gf/v2/frame/g"
)

// ActorName is captured when the event is written.
type LogDisplay struct {
	ActorName   string `json:"actorName,omitempty"`
	TargetName  string `json:"targetName,omitempty"`
	DatasetName string `json:"datasetName,omitempty"`
	Table       string `json:"table,omitempty"`
}

func (d *LogDisplay) resolveJobTarget(payload string) {
	var spec jobPayload
	if json.Unmarshal([]byte(payload), &spec) == nil {
		if spec.Import != nil {
			d.Table = spec.Import.Table
		} else if spec.Export != nil {
			d.Table = spec.Export.Table
		}
	}
	d.resolveDatasetTarget()
	if d.TargetName == "" {
		d.TargetName = "任务详情不可用"
	}
}

func (d *LogDisplay) resolveDatasetTarget() {
	switch {
	case d.DatasetName == "":
		d.TargetName = d.Table
	case d.Table == "":
		d.TargetName = d.DatasetName
	default:
		d.TargetName = d.DatasetName + " / " + d.Table
	}
}

type QueryLogsReq struct {
	g.Meta    `path:"/api/v1/query-logs" method:"get" tags:"运行状态" summary:"查询模板及执行来源日志，不含参数值"`
	DatasetID string `json:"datasetId" in:"query"`
	Limit     int    `json:"limit" in:"query"`
	Offset    int    `json:"offset" in:"query"`
}
type QueryLog struct {
	LogDisplay
	ID          string    `json:"id"`
	CreatedAt   time.Time `json:"createdAt"`
	ActorID     string    `json:"actorId"`
	DatasetID   string    `json:"datasetId"`
	Source      string    `json:"source"`
	Kind        string    `json:"kind"`
	SQLTemplate string    `json:"sqlTemplate"`
	Outcome     string    `json:"outcome"`
	DurationMS  int64     `json:"durationMs"`
	RequestID   string    `json:"requestId"`
}
type QueryLogsRes struct {
	Items []QueryLog `json:"items"`
}

const queryPageSQL = `WITH page AS (
	SELECT id,created_at,actor_id,dataset_id,table_name,source,query_kind,sql_template,outcome,duration_ms,request_id,actor_name
	FROM rdlog.main.query_logs WHERE (?='' OR dataset_id=?) ORDER BY created_at DESC LIMIT ? OFFSET ?
), names AS (
	SELECT file_id,first(name ORDER BY created_at,id) AS name FROM connections GROUP BY file_id
)
SELECT p.*,COALESCE(NULLIF(c.name,''),f.name,'') FROM page p
LEFT JOIN names c ON c.file_id=p.dataset_id LEFT JOIN data_files f ON f.id=p.dataset_id ORDER BY p.created_at DESC`

func (c *ConfigController) QueryLogs(ctx context.Context, r *QueryLogsReq) (*QueryLogsRes, error) {
	if _, err := RequirePage(ctx, "logs.read", "query-log"); err != nil {
		return nil, err
	}
	if r.Limit <= 0 {
		r.Limit = 100
	}
	if r.Limit > 1000 || r.Offset < 0 {
		return nil, Error(400, "invalid_page", "分页参数无效")
	}
	rows, err := c.App.queryPage.QueryContext(ctx, r.DatasetID, r.DatasetID, r.Limit, r.Offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	res := &QueryLogsRes{Items: []QueryLog{}}
	for rows.Next() {
		if len(res.Items) == 0 {
			res.Items = make([]QueryLog, 0, min(r.Limit, 100))
		}
		res.Items = append(res.Items, QueryLog{})
		q := &res.Items[len(res.Items)-1]
		if err = rows.Scan(&q.ID, &q.CreatedAt, &q.ActorID, &q.DatasetID, &q.Table, &q.Source, &q.Kind, &q.SQLTemplate, &q.Outcome, &q.DurationMS, &q.RequestID, &q.ActorName, &q.DatasetName); err != nil {
			return nil, err
		}
		q.resolveDatasetTarget()
	}
	return res, rows.Err()
}

type ClientEventReq struct {
	ActorID    string `json:"actorId" v:"length:0,128"`
	g.Meta     `path:"/api/v1/client-events" method:"post" tags:"运行状态" summary:"幂等补报客户端导出或中转事件"`
	EventID    string `json:"eventId" v:"required"`
	InstanceID string `json:"instanceId" v:"required"`
	OccurredAt string `json:"occurredAt" v:"required"`
	Category   string `json:"category" v:"required"`
	Action     string `json:"action" v:"required"`
	TargetID   string `json:"targetId"`
	Outcome    string `json:"outcome" v:"required"`
}
type ClientEventRes struct{ ClientEventReceipt }

func (c *ConfigController) ClientEvent(ctx context.Context, r *ClientEventReq) (*ClientEventRes, error) {
	u := CurrentUser(ctx)
	if u == nil {
		return nil, Error(401, "unauthenticated", "请先登录")
	}
	if r.ActorID != "" && r.ActorID != u.ID {
		return nil, Error(403, "actor_mismatch", "日志用户与当前会话不一致")
	}
	receipt, err := c.App.AcceptClientEvent(ctx, u, ClientEventInput{
		EventID: r.EventID, InstanceID: r.InstanceID, OccurredAt: r.OccurredAt,
		Category: r.Category, Action: r.Action, TargetID: r.TargetID, Outcome: r.Outcome,
	})
	if err != nil {
		return nil, safePublicError(err, "接收客户端事件失败")
	}
	return &ClientEventRes{ClientEventReceipt: receipt}, nil
}

type ListClientEventsReq struct {
	g.Meta   `path:"/api/v1/client-events" method:"get" tags:"运行状态" summary:"检索客户端补报事件"`
	Category string `json:"category" in:"query"`
	TargetID string `json:"targetId" in:"query"`
	Limit    int    `json:"limit" in:"query"`
	Offset   int    `json:"offset" in:"query"`
}
type ClientEventRecord struct {
	LogDisplay
	EventID    string    `json:"eventId"`
	InstanceID string    `json:"instanceId"`
	ActorID    string    `json:"actorId"`
	Category   string    `json:"category"`
	Action     string    `json:"action"`
	TargetID   string    `json:"targetId"`
	Outcome    string    `json:"outcome"`
	OccurredAt time.Time `json:"occurredAt"`
	ReceivedAt time.Time `json:"receivedAt"`
	Applied    bool      `json:"applied"`
}
type ListClientEventsRes struct {
	Items []ClientEventRecord `json:"items"`
}

func (c *ConfigController) ListClientEvents(ctx context.Context, r *ListClientEventsReq) (*ListClientEventsRes, error) {
	u, err := RequirePage(ctx, "logs.read", "relay-log", "export-log")
	if err != nil {
		return nil, err
	}
	if (r.Category == "relay" && !HasPage(u, "relay-log")) || (r.Category == "client_export" && !HasPage(u, "export-log")) {
		return nil, Error(403, "forbidden", "没有此日志菜单的查看权限")
	}
	if r.Limit <= 0 {
		r.Limit = 100
	}
	if r.Limit > 1000 || r.Offset < 0 || len(r.Category) > 32 || len(r.TargetID) > 100 {
		return nil, Error(400, "invalid_page", "客户端事件查询参数无效")
	}
	rows, err := c.App.DB.QueryContext(ctx, `WITH page AS (
		SELECT event_id,instance_id,actor_id,category,action,target_id,outcome,occurred_at,received_at,applied,actor_name FROM rdlog.main.client_events WHERE (?='' OR category=?) AND (?='' OR target_id=?) AND ((category='relay' AND ?) OR (category='client_export' AND ?)) ORDER BY received_at DESC,actor_id,event_id LIMIT ? OFFSET ?
	) SELECT p.*,COALESCE(j.payload,''),COALESCE((SELECT NULLIF(c.name,'') FROM connections c WHERE c.file_id=j.dataset_id ORDER BY c.created_at,c.id LIMIT 1),f.name,'')
	FROM page p LEFT JOIN jobs j ON p.category='client_export' AND j.id=p.target_id LEFT JOIN data_files f ON f.id=j.dataset_id ORDER BY p.received_at DESC,p.actor_id,p.event_id`,
		r.Category, r.Category, r.TargetID, r.TargetID, HasPage(u, "relay-log"), HasPage(u, "export-log"), r.Limit, r.Offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := &ListClientEventsRes{Items: []ClientEventRecord{}}
	for rows.Next() {
		var (
			item        ClientEventRecord
			occurredRaw string
			payload     string
		)
		if err = rows.Scan(&item.EventID, &item.InstanceID, &item.ActorID, &item.Category, &item.Action, &item.TargetID, &item.Outcome, &occurredRaw, &item.ReceivedAt, &item.Applied, &item.ActorName, &payload, &item.DatasetName); err != nil {
			return nil, err
		}
		item.OccurredAt, err = time.Parse(time.RFC3339Nano, occurredRaw)
		if err != nil {
			return nil, Error(500, "invalid_client_event_record", "客户端事件记录无效")
		}
		if item.Category == "client_export" {
			item.resolveJobTarget(payload)
		}
		result.Items = append(result.Items, item)
	}
	return result, rows.Err()
}
