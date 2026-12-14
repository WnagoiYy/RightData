import { Button, ColorPicker, Empty, Input, InputNumber, Select, Switch } from 'antd'
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import type { ConfigApi } from './types'
import type { DashboardFilter, DashboardWidget, DashboardWidgetType, DashboardValueFormat, DashboardLegendPosition } from './dashboard-types'
import { dashboardColumnWidths, validDashboardColumnWidths, createDashboardFilter } from './dashboard-utils'
import { DashboardSourcePanel } from './DashboardSourcePanel'
import { DashboardAnalysisPanel } from './DashboardAnalysisPanel'
import { ResourceFilterEditor } from './ResourceFilterEditor'
import { dashboardShelves, metricNames } from './dashboard-shelves'
const dashboardValueFormatOptions: Array<{ value: DashboardValueFormat; label: string }> = [{ value: 'raw', label: '无' }, { value: 'auto', label: '自动' }, { value: 'integer', label: '整数' }, { value: 'decimal', label: '两位小数' }, { value: 'percent', label: '百分比' }]
export function WidgetPropertyPanel({ api, widget, onChange, onEditChart }: { onEditChart?: () => void; api: ConfigApi; widget: DashboardWidget; onChange: (patch: Partial<DashboardWidget>) => void }) {
  const fields = widget.source?.fields ?? []
  const widths: Record<string, number> = widget.type === 'table' ? dashboardColumnWidths(widget, fields.map(field => field.fieldName)) : {}
  const widthTotal = Math.round(Object.values(widths).reduce((sum, width) => sum + width, 0) * 100) / 100

  const isAnalysisChart = ['bar', 'line', 'progress'].includes(widget.type)
  const usesData = widget.type !== 'text'
  return (
    <div className="dashboard-property-form">
      <label><span>{widget.type === 'kpi' ? '组件名称（仅编辑器）' : '组件标题'}</span><Input value={widget.title} maxLength={80} onChange={(event) => onChange({ title: event.target.value })} /></label>
      {isAnalysisChart && <label><span>图形类型</span><Select aria-label="图形类型" value={widget.type} options={[{ value: 'bar', label: '柱状图' }, { value: 'line', label: '折线图' }, { value: 'progress', label: '进度排行' }]} onChange={(type: DashboardWidgetType) => onChange({ type })} /></label>}
      {widget.type !== 'kpi' && <div className="dashboard-toggle-setting">
        <span><strong>显示组件标题</strong></span>
        <Switch size="small" checked={!widget.hideTitle} onChange={(checked) => onChange({ hideTitle: !checked })} />
      </div>}
      <label><span>指标解释</span><Input.TextArea rows={2} value={widget.helpText} maxLength={500} showCount placeholder="配置后在标题旁显示信息图标" onChange={(event) => onChange({ helpText: event.target.value })} /></label>
      {!widget.source && widget.definitionId && <label><span>小数位数</span><InputNumber aria-label={`小数位数 ${widget.title}`} min={0} max={6} value={widget.decimalPlaces ?? 2} onChange={decimalPlaces => onChange({ decimalPlaces: decimalPlaces ?? 2 })} /></label>}
      {widget.type === 'text' ? (
        <>
          <label><span>说明文字</span><Input.TextArea rows={8} value={widget.text} maxLength={2000} placeholder="支持筛选参数占位符，例如：{{reportDate}} 经营分析" onChange={(event) => onChange({ text: event.target.value })} /></label>
          <div className="dashboard-toggle-setting"><span><strong>透明背景</strong></span><Switch size="small" checked={widget.textTransparent ?? false} onChange={(textTransparent) => onChange({ textTransparent })} /></div>
          <div className="dashboard-property-row">
            <label><span>字号</span><InputNumber min={8} max={120} addonAfter="px" value={widget.textFontSize ?? 14} onChange={(textFontSize) => onChange({ textFontSize: textFontSize ?? 14 })} /></label>
            <label><span>文字颜色</span><ColorPicker value={widget.textColor ?? '#334155'} showText onChangeComplete={(color) => onChange({ textColor: color.toHexString() })} /></label>
          </div>
          <div className="dashboard-property-row">
            <label><span>水平对齐</span><Select value={widget.textHorizontalAlign ?? 'left'} options={[{ value: 'left', label: '左对齐' }, { value: 'center', label: '水平居中' }, { value: 'right', label: '右对齐' }]} onChange={(textHorizontalAlign) => onChange({ textHorizontalAlign })} /></label>
            <label><span>垂直对齐</span><Select value={widget.textVerticalAlign ?? 'top'} options={[{ value: 'top', label: '顶部' }, { value: 'center', label: '垂直居中' }, { value: 'bottom', label: '底部' }]} onChange={(textVerticalAlign) => onChange({ textVerticalAlign })} /></label>
          </div>
          
        </>
      ) : <>
        {!onEditChart && <DashboardSourcePanel api={api} widget={widget} onChange={onChange} />}
        {onEditChart && <div className="worksheet-entry"><Button block type="primary" onClick={onEditChart}>编辑图表 · 行列字段</Button>{(['columns', 'rows'] as const).map(shelf => <div key={shelf}><span>{shelf === 'columns' ? '列' : '行'}</span><strong>{dashboardShelves(widget)[shelf].map(item => { const name = fields.find(field => field.fieldName === item.field)?.labelName || item.field || '记录数'; return item.role === 'metric' ? `${metricNames[item.aggregation]}(${name})` : name }).join(' / ') || '未选择'}</strong></div>)}{widget.analysis?.encoding.series.field && <div><span>颜色</span><strong>{widget.analysis.encoding.series.field}</strong></div>}</div>}
        {isAnalysisChart && !onEditChart && <DashboardAnalysisPanel widget={widget} fields={fields} onChange={onChange} />}
        {widget.type === 'pie' && <label><span>分类维度</span><Select showSearch optionFilterProp="label" value={widget.dimension || undefined} placeholder="选择维度字段" options={fields.map((field) => ({ value: field.fieldName, label: field.labelName || field.fieldName }))} onChange={(dimension) => onChange({ dimension })} /></label>}
        {widget.type !== 'table' && !isAnalysisChart && <div className="dashboard-property-row">
          <label><span>聚合方式</span><Select value={widget.aggregation} options={[...(!widget.source && widget.definitionId ? [['none', '不聚合']] : []), ['count', '计数'], ['sum', '求和'], ['avg', '平均'], ['min', '最小'], ['max', '最大']].map(([value, label]) => ({ value, label }))} onChange={(aggregation) => onChange({ aggregation })} /></label>
          <label><span>指标字段</span><Select allowClear showSearch optionFilterProp="label" value={widget.measure || undefined} placeholder={widget.aggregation === 'count' ? '可留空' : '请选择'} options={fields.map((field) => ({ value: field.fieldName, label: field.labelName || field.fieldName }))} onChange={(measure) => onChange({ measure: measure ?? '' })} /></label>
        </div>}
        {widget.type === 'table'
          ? <label><span>最大行数</span><InputNumber min={1} max={200} value={widget.limit} onChange={(value) => onChange({ limit: value ?? 100 })} /></label>
          : widget.type === 'kpi' || isAnalysisChart
            ? <label><span>数值格式</span><Select value={widget.valueFormat} options={dashboardValueFormatOptions} onChange={(valueFormat) => onChange({ valueFormat })} /></label>
            : <div className="dashboard-property-row"><label><span>最大行数</span><InputNumber min={1} max={1000} value={widget.limit} onChange={(value) => onChange({ limit: value ?? 20 })} /></label><label><span>数值格式</span><Select value={widget.valueFormat} options={dashboardValueFormatOptions} onChange={(valueFormat) => onChange({ valueFormat })} /></label></div>}
        {widget.type === 'gauge' && <label><span>仪表盘最大值</span><InputNumber min={0.000001} max={1_000_000_000_000} value={widget.gaugeMax ?? 100} onChange={(gaugeMax) => onChange({ gaugeMax: gaugeMax ?? 100 })} /></label>}
        {widget.type === 'kpi' && <div className="dashboard-property-row">
          <label><span>指标文字</span><Input value={widget.metricLabel} maxLength={80} placeholder="默认使用组件标题" onChange={(event) => onChange({ metricLabel: event.target.value })} /></label>
          <label><span>文字位置</span><Select value={widget.metricLabelPosition || 'below'} options={[{ value: 'above', label: '指标值上方' }, { value: 'below', label: '指标值下方' }]} onChange={(metricLabelPosition) => onChange({ metricLabelPosition })} /></label>
        </div>}
        {!isAnalysisChart && <label><span>主题色</span><ColorPicker value={widget.color} showText onChangeComplete={(color) => onChange({ color: color.toHexString() })} /></label>}
        {widget.type === 'pie' && <div className="dashboard-property-row compact">
          <label><span>显示图例</span><Switch checked={widget.showLegend} onChange={(showLegend) => onChange({ showLegend })} /></label>
          <label><span>图例位置</span><Select disabled={!widget.showLegend} value={widget.legendPosition ?? 'bottom'} options={[
            { value: 'top', label: '上方' }, { value: 'bottom', label: '下方' }, { value: 'left', label: '左侧' }, { value: 'right', label: '右侧' },
          ]} onChange={(legendPosition: DashboardLegendPosition) => onChange({ legendPosition })} /></label>
        </div>}
        {widget.type === 'table' && fields.length > 0 && <div className="dashboard-table-format-settings">
          <strong>字段显示设置</strong>
          <header className="dashboard-table-field-header"><span>字段</span><span>显示格式</span><span>展示宽度 %</span></header>
          <div>{fields.map((field) => {
            const fieldName = field.fieldName
            const formats = widget.columnFormats ?? {}
            return <label key={fieldName}><span title={field.labelName || fieldName}>{field.labelName || fieldName}</span><Select size="small" value={formats[fieldName] ?? 'raw'} options={dashboardValueFormatOptions} onChange={(format: DashboardValueFormat) => {
              const columnFormats = { ...formats }
              if (format === 'raw') delete columnFormats[fieldName]
              else columnFormats[fieldName] = format
              onChange({ columnFormats })
            }} /><InputNumber size="small" aria-label={`${field.labelName || fieldName}展示宽度百分比`} min={0.01} max={Math.max(0.01, Math.round((100 - widthTotal + widths[fieldName]) * 100) / 100)} precision={2} step={1} value={widths[fieldName]} onChange={(value) => {
              if (value === null) return
              const columnWidths = { ...widths, [fieldName]: value }
              if (validDashboardColumnWidths(columnWidths)) onChange({ columnWidths })
            }} /></label>
          })}</div>
        </div>}
        {usesData && !onEditChart && fields.length > 0 && <div className="dashboard-query-builder-wrap">
          <strong>组件筛选</strong>
          <ResourceFilterEditor fields={fields.map(field => ({ value: field.fieldName, label: field.labelName }))} value={widget.filterQuery?.rules?.length || widget.filterQuery?.field ? [widget.filterQuery] : []} onChange={rules => onChange({ filterQuery: rules.length === 1 && rules[0].rules ? rules[0] : { logic: 'and', rules } })} />
        </div>}
      </>}
    </div>
  )
}

export function FilterPropertyPanel({ filters, widgets, onChange }: { filters: DashboardFilter[]; widgets: DashboardWidget[]; onChange: (filters: DashboardFilter[]) => void }) {
  const add = () => onChange([...filters, createDashboardFilter(filters.length)])
  const update = (id: string, patch: Partial<DashboardFilter>) => onChange(filters.map((filter) => filter.id === id ? { ...filter, ...patch } : filter))
  return (
    <div className="dashboard-filter-editor">
      <Button block icon={<PlusOutlined />} onClick={add}>添加全局筛选</Button>
      {!filters.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无全局筛选" />}
      {filters.map((filter, index) => (
        <div className="dashboard-filter-card" key={filter.id}>
          <div className="dashboard-filter-card-head"><strong>{filter.label || `筛选 ${index + 1}`}</strong><Button danger type="text" size="small" icon={<DeleteOutlined />} onClick={() => onChange(filters.filter((item) => item.id !== filter.id))} /></div>
          <div className="dashboard-property-row"><label><span>名称</span><Input value={filter.label} onChange={(event) => update(filter.id, { label: event.target.value })} /></label><label><span>Key</span><Input value={filter.key} onChange={(event) => update(filter.id, { key: event.target.value.replace(/[^A-Za-z0-9_-]/g, '') })} /></label></div>
          <div className="dashboard-property-row"><label><span>类型</span><Select value={filter.type} options={[['text', '文本'], ['number', '数字'], ['date', '日期'], ['dateRange', '日期范围'], ['select', '单选'], ['multiSelect', '多选']].map(([value, label]) => ({ value, label }))} onChange={(type) => update(filter.id, { type, defaultValue: type === 'multiSelect' ? [] : '', mappings: type === 'date' ? filter.mappings : filter.mappings.filter(mapping => mapping.binding !== 'anchor') })} /></label><label><span>必填</span><Switch checked={filter.required} onChange={(required) => update(filter.id, { required })} /></label></div>
          {['select', 'multiSelect'].includes(filter.type) && <label><span>选项（回车分隔）</span><Select mode="tags" value={filter.options} onChange={(options) => update(filter.id, { options })} tokenSeparators={[',']} /></label>}
          <div className="dashboard-filter-mappings"><strong>映射到组件字段</strong>{widgets.filter((widget) => widget.source?.table).map((widget) => {
            const mapping = filter.mappings.find((item) => item.widgetId === widget.id)
            const anchorOption = filter.type === 'date' && (widget.analysis?.version === 2 && widget.analysis.time.range === 'relative' && widget.analysis.time.field) ? [{ value: '__analysis_anchor__', label: '统计基准日期（联动时间窗口）' }] : []
            return <label key={widget.id}><span title={widget.title}>{widget.title}</span><Select allowClear showSearch optionFilterProp="label" value={mapping?.binding === 'anchor' ? '__analysis_anchor__' : mapping?.field} placeholder="不作用于此组件" options={[...anchorOption, ...(widget.source?.fields ?? []).map((field) => ({ value: field.fieldName, label: field.labelName || field.fieldName }))]} onChange={(field) => update(filter.id, { mappings: field ? [...filter.mappings.filter((item) => item.widgetId !== widget.id), { widgetId: widget.id, field: field === '__analysis_anchor__' ? widget.analysis!.time.field : field, binding: field === '__analysis_anchor__' ? 'anchor' : 'filter' }] : filter.mappings.filter((item) => item.widgetId !== widget.id) })} /></label>
          })}</div>
        </div>
      ))}
    </div>
  )
}


