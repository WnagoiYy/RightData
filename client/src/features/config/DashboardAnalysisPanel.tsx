import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import { Alert, Button, Collapse, ColorPicker, DatePicker, Input, InputNumber, Select, Switch } from 'antd'
import dayjs from 'dayjs'
import type { ReportField } from './types'
import type { DashboardAnalysis, DashboardWidget } from './dashboard-types'
import { createDashboardAnalysis } from './dashboard-utils'
import { dashboardChartPalette } from './dashboard-chart-theme'
import { dashboardShelves, dashboardShelfPlans } from './dashboard-shelves'
type Update = (patch: Partial<DashboardWidget>) => void
export function DashboardAnalysisPanel({ widget, fields, onChange, showFields = true, collapsible = false }: { widget: DashboardWidget; fields: ReportField[]; onChange: Update; showFields?: boolean; collapsible?: boolean }) {
  if (widget.analysis?.version !== 2) return <Alert type="warning" showIcon title="请重新配置图表" description="旧分析配置已停止使用。重置后，请明确选择横轴、指标和系列字段。" action={<Button size="small" onClick={() => onChange({ analysis: createDashboardAnalysis() })}>重置图表配置</Button>} />
  return <ComposableAnalysisPanel widget={widget} analysis={widget.analysis} fields={fields} onChange={onChange} showFields={showFields} collapsible={collapsible} />
}

function ComposableAnalysisPanel({ widget, analysis: a, fields, onChange, showFields, collapsible }: { widget: DashboardWidget; analysis: DashboardAnalysis; fields: ReportField[]; onChange: Update; showFields: boolean; collapsible: boolean }) {
  const update = (patch: Partial<DashboardAnalysis>) => onChange({ analysis: { ...a, ...patch } })
  const axis = (patch: Partial<DashboardAnalysis['encoding']['axis']>) => {
    const next = { ...a.encoding.axis, ...patch }
    const temporal = next.transform !== 'value'
    if (next.transform === 'dayOfMonth') next.grain = 'day'
    if (next.transform === 'monthOfYear') next.grain = 'month'
    update({
      encoding: { ...a.encoding, axis: next },
      ...(temporal ? { time: { ...a.time, field: next.field } } : {}),
      ...(!temporal && a.calculation.type === 'runningTotal' ? { calculation: { type: 'none', reset: 'none' } } : {}),
      ...(!temporal && a.reference.type === 'moving' ? { reference: { ...a.reference, type: 'none' } } : {}),
    })
  }
  const metric = (patch: Partial<DashboardAnalysis['encoding']['metric']>) => {
    const next = { ...a.encoding.metric, ...patch }
    update({ encoding: { ...a.encoding, metric: next }, ...(!['sum', 'count'].includes(next.aggregation) && a.calculation.type === 'runningTotal' ? { calculation: { type: 'none', reset: 'none' } } : {}) })
  }
  const series = (patch: Partial<DashboardAnalysis['encoding']['series']>) => {
    const next = { ...a.encoding.series, ...patch }
    update({ encoding: { ...a.encoding, series: next }, sort: { ...a.sort, series: 0 }, reference: { ...a.reference, series: 0 }, ...(next.field && next.transform !== 'value' ? { time: { ...a.time, field: next.field } } : {}) })
  }
  const time = (patch: Partial<DashboardAnalysis['time']>) => {
    const next = { ...a.time, ...patch }
    if (next.range === 'all') next.compare = false
    if (next.compare && a.calculation.type === 'runningTotal') {
      if (a.calculation.reset === 'year') next.compareUnit = 'year'
      if (a.calculation.reset === 'month' && !['month', 'year'].includes(next.compareUnit)) next.compareUnit = 'month'
    }
    update({ time: next, ...(!next.compare ? {
      calculation: ['difference', 'percentDifference'].includes(a.calculation.type) ? { type: 'none', reset: 'none' } : a.calculation,
      sort: ['change', 'rate'].includes(a.sort.by) ? { ...a.sort, by: 'axis' } : a.sort,
    } : {}) })
  }
  const options = fields.map(field => ({ value: field.fieldName, label: field.labelName || field.fieldName }))
  const numeric = fields.filter(field => /INT|DECIMAL|NUMERIC|REAL|DOUBLE|FLOAT/i.test(field.dataType)).map(field => ({ value: field.fieldName, label: field.labelName || field.fieldName }))
  const units = [{ value: 'day' as const, label: '日' }, { value: 'week' as const, label: '周' }, { value: 'month' as const, label: '月' }, { value: 'year' as const, label: '年' }]
  const temporalAxis = a.encoding.axis.transform !== 'value'
  const boundTime = temporalAxis || Boolean(a.encoding.series.field && a.encoding.series.transform !== 'value')
  const usesTime = a.time.range !== 'all' || boundTime
  const palette = dashboardChartPalette(widget)
  const shelfPlans = dashboardShelfPlans(dashboardShelves(widget))
  const cumulativeAllowed = temporalAxis && shelfPlans.every(plan => plan.axis?.transform !== 'value' && ['sum', 'count'].includes(plan.metric.aggregation))
  const compareUnits = units.map(unit => ({ ...unit, disabled: a.calculation.type === 'runningTotal' && (a.calculation.reset === 'year' ? unit.value !== 'year' : a.calculation.reset === 'month' && !['month', 'year'].includes(unit.value)) }))
  const sections = <>
    {showFields && <section className="dashboard-config-section">
      <header><strong>字段映射</strong></header>
      <label><span>横轴 / 分类字段</span><Select aria-label="横轴字段" showSearch optionFilterProp="label" placeholder="选择字段" value={a.encoding.axis.field || undefined} options={options} onChange={field => axis({ field })} /></label>
      <div className={a.encoding.axis.transform === 'date' ? 'dashboard-property-row' : undefined}>
        <label><span>字段处理</span><Select aria-label="横轴处理" value={a.encoding.axis.transform} options={[{ value: 'value', label: '原始值（分类）' }, { value: 'date', label: '连续日期' }, { value: 'dayOfMonth', label: '日期部分 · 日' }, { value: 'monthOfYear', label: '日期部分 · 月' }]} onChange={transform => axis({ transform })} /></label>
        {a.encoding.axis.transform === 'date' && <label><span>聚合粒度</span><Select aria-label="横轴粒度" value={a.encoding.axis.grain} options={units} onChange={grain => axis({ grain })} /></label>}
      </div>
      <label><span>指标字段</span><Select aria-label="指标字段" allowClear showSearch optionFilterProp="label" placeholder={a.encoding.metric.aggregation === 'count' ? '留空统计记录数' : '选择数值字段'} value={a.encoding.metric.field || undefined} options={a.encoding.metric.aggregation === 'count' ? options : numeric} onChange={field => metric({ field: field ?? '' })} /></label>
      <div className="dashboard-property-row">
        <label><span>聚合方式</span><Select aria-label="指标聚合" value={a.encoding.metric.aggregation} options={[{ value: 'count', label: '计数 COUNT' }, { value: 'sum', label: '求和 SUM' }, { value: 'avg', label: '平均 AVG' }, { value: 'min', label: '最小 MIN' }, { value: 'max', label: '最大 MAX' }]} onChange={aggregation => metric({ aggregation })} /></label>
        <label><span>指标名称</span><Input aria-label="指标名称" maxLength={80} value={a.encoding.metric.label} placeholder="默认字段名" onChange={event => metric({ label: event.target.value })} /></label>
      </div>
      <label><span>系列 / 颜色字段</span><Select aria-label="系列字段" allowClear showSearch optionFilterProp="label" placeholder="不拆分系列" value={a.encoding.series.field || undefined} options={options} onChange={field => series({ field: field ?? '', transform: 'value', values: [] })} /></label>
      {a.encoding.series.field && <>
        <div className="dashboard-property-row">
          <label><span>系列分组</span><Select aria-label="系列分组" value={a.encoding.series.transform} options={[{ value: 'value', label: '原始值' }, { value: 'month', label: '日期 · 年月', disabled: temporalAxis && a.encoding.axis.field !== a.encoding.series.field }, { value: 'year', label: '日期 · 年份', disabled: temporalAxis && a.encoding.axis.field !== a.encoding.series.field }]} onChange={transform => series({ transform, values: [] })} /></label>
          <label><span>系列上限</span><InputNumber aria-label="系列上限" min={1} max={24} precision={0} value={a.encoding.series.limit} onChange={value => series({ limit: value ?? 8 })} /></label>
        </div>
        <label><span>指定系列值（可选）</span><Select aria-label="指定系列值" mode="tags" maxCount={24} value={a.encoding.series.values} placeholder={a.encoding.series.transform === 'month' ? '例如 2026-04；留空自动分组' : '留空自动分组，输入后回车'} onChange={values => series({ values })} /></label>
        
      </>}
    </section>}
    <section className="dashboard-config-section">
      <header><strong>时间窗口</strong></header>
      <label><span>时间字段</span><Select aria-label="时间字段" allowClear disabled={boundTime} showSearch optionFilterProp="label" value={a.time.field || undefined} placeholder="不做时间分析时可留空" options={options} onChange={field => time({ field: field ?? '' })} /></label>
      {a.time.field && <label><span>日期存储格式</span><Select aria-label="日期格式" value={a.time.format} options={[{ value: 'date', label: '日期 / 时间戳 / YYYY-MM-DD' }, { value: 'yyyymmdd', label: 'YYYYMMDD（数字或文本）' }]} onChange={format => time({ format })} /></label>}
      <label><span>日期范围</span><Select aria-label="日期范围" value={a.time.range} options={[{ value: 'all', label: '全部日期' }, { value: 'relative', label: '相对日期窗口' }, { value: 'fixed', label: '固定日期范围' }]} onChange={range => time({ range })} /></label>
      {a.time.range === 'relative' && <>
        <div className="dashboard-property-row"><label><span>最近周期数</span><InputNumber aria-label="最近周期数" min={1} max={a.time.unit === 'year' ? 10 : a.time.unit === 'month' ? 120 : 3660} precision={0} value={a.time.count} onChange={value => time({ count: value ?? 1 })} /></label><label><span>周期单位</span><Select aria-label="周期单位" value={a.time.unit} options={units} onChange={unit => time({ unit, count: Math.min(a.time.count, unit === 'year' ? 10 : unit === 'month' ? 120 : 3660) })} /></label></div>
        <label><span>区间截止</span><Select aria-label="区间截止" value={a.time.endMode} options={[{ value: 'anchor', label: '截至基准日（同进度）' }, { value: 'periodEnd', label: '截至周期末（完整周期）' }]} onChange={endMode => time({ endMode })} /></label>
      </>}
      {a.time.range === 'fixed' && <label><span>起止日期</span><DatePicker.RangePicker separator="-" value={[a.time.start ? dayjs(a.time.start) : null, a.time.end ? dayjs(a.time.end) : null]} onChange={values => time({ start: values?.[0]?.format('YYYY-MM-DD') ?? '', end: values?.[1]?.format('YYYY-MM-DD') ?? '' })} /></label>}
      {usesTime && a.time.range !== 'fixed' && <>
        <label><span>基准日期</span><Select aria-label="基准日期来源" value={a.time.anchor} options={[{ value: 'latest', label: '数据最新日期' }, { value: 'today', label: '今天（北京时间）' }, { value: 'fixed', label: '指定日期' }]} onChange={anchor => time({ anchor })} /></label>
        {a.time.anchor === 'fixed' && <label><span>指定基准日</span><DatePicker aria-label="指定基准日期" value={a.time.anchorDate ? dayjs(a.time.anchorDate) : null} onChange={value => time({ anchorDate: value?.format('YYYY-MM-DD') ?? '' })} /></label>}
      </>}
      {a.time.range !== 'all' && <>
        <div className="dashboard-toggle-setting"><span><strong>增加对比区间</strong></span><Switch aria-label="增加对比区间" size="small" checked={a.time.compare} onChange={compare => time({ compare })} /></div>
        {a.time.compare && <div className="dashboard-property-row"><label><span>向前偏移</span><InputNumber aria-label="对比偏移数量" min={1} max={3660} precision={0} value={a.time.offset} onChange={value => time({ offset: value ?? 1 })} /></label><label><span>偏移单位</span><Select aria-label="对比偏移单位" value={a.time.compareUnit} options={compareUnits} onChange={compareUnit => time({ compareUnit })} /></label></div>}
      </>}
    </section>
    <section className="dashboard-config-section">
      <header><strong>数值计算</strong></header>
      <label><span>计算方式</span><Select aria-label="计算方式" value={a.calculation.type} options={[{ value: 'none', label: '不计算（聚合原值）' }, { value: 'runningTotal', label: '累计值', disabled: !cumulativeAllowed }, { value: 'difference', label: '与对比期的差值', disabled: !a.time.compare }, { value: 'percentDifference', label: '与对比期的增长率', disabled: !a.time.compare }]} onChange={type => update({ calculation: { ...a.calculation, type }, ...(type === 'runningTotal' ? { sort: { ...a.sort, by: 'axis', direction: 'asc' } } : {}) })} /></label>
      {a.calculation.type === 'runningTotal' && <label><span>累计重置</span><Select aria-label="累计重置" value={a.calculation.reset} options={[{ value: 'none', label: '不重置（当前区间）' }, { value: 'month', label: '每月重置', disabled: ['week', 'year'].includes(a.encoding.axis.grain) || (a.time.compare && !['month', 'year'].includes(a.time.compareUnit)) }, { value: 'year', label: '每年重置', disabled: a.time.compare && a.time.compareUnit !== 'year' }]} onChange={reset => update({ calculation: { ...a.calculation, reset } })} /></label>}
      
    </section>
    <section className="dashboard-config-section">
      <header><strong>{widget.type === 'progress' ? '排序与排行' : '排序与数量'}</strong></header>
      <div className="dashboard-property-row">
        <label><span>排序依据</span><Select aria-label="排序依据" disabled={a.calculation.type === 'runningTotal' || a.reference.type === 'moving'} value={a.sort.by} options={[{ value: 'axis', label: '横轴 / 分类' }, { value: 'value', label: '计算后数值' }, { value: 'change', label: '对比差值', disabled: !a.time.compare }, { value: 'rate', label: '对比增长率', disabled: !a.time.compare }]} onChange={by => update({ sort: { ...a.sort, by } })} /></label>
        <label><span>展示顺序</span><Select aria-label="排序顺序" disabled={a.calculation.type === 'runningTotal' || a.reference.type === 'moving'} value={a.sort.direction} options={[{ value: 'asc', label: '升序' }, { value: 'desc', label: '降序' }]} onChange={direction => update({ sort: { ...a.sort, take: a.sort.take ?? (a.sort.direction === 'desc' ? 'last' : 'first'), direction } })} /></label>
      </div>
      <div className="dashboard-property-row">
        <label><span>取项范围</span><Select aria-label="取项范围" value={a.sort.take ?? (a.sort.direction === 'desc' ? 'last' : 'first')} options={[{ value: 'first', label: '前 N 项' }, { value: 'last', label: '后 N 项' }]} onChange={take => update({ sort: { ...a.sort, take } })} /></label>
        <label><span>显示数量 N</span><InputNumber aria-label="显示数量" min={1} max={1000} precision={0} value={a.sort.limit} onChange={value => update({ sort: { ...a.sort, limit: value ?? 100 } })} /></label>
      </div>
      
      <div className="dashboard-property-row">
        {a.encoding.series.field && <label><span>排序 / 排行系列</span><InputNumber aria-label="排序系列序号" min={1} max={a.encoding.series.limit} precision={0} value={a.sort.series + 1} onChange={value => update({ sort: { ...a.sort, series: (value ?? 1) - 1 } })} /></label>}
      </div>
      
      {widget.type === 'progress' && <>
        <label><span>进度条基准</span><Select aria-label="进度条基准" value={a.ranking.base} options={[{ value: 'max', label: '相对最高值' }, { value: 'total', label: '占全部分类总量' }, { value: 'target', label: '固定目标值' }]} onChange={base => update({ ranking: { ...a.ranking, base } })} /></label>
        {a.ranking.base === 'target' && <label><span>目标值</span><InputNumber aria-label="排行目标值" min={0.000001} max={1e15} value={a.ranking.target} onChange={value => update({ ranking: { ...a.ranking, target: value ?? 100 } })} /></label>}
      </>}
    </section>
    {widget.type !== 'progress' && <section className="dashboard-config-section">
      <header><strong>参考线</strong></header>
      <label><span>参考线类型</span><Select aria-label="参考线类型" value={a.reference.type} options={[{ value: 'none', label: '无' }, { value: 'average', label: '平均值' }, { value: 'moving', label: '移动平均', disabled: !temporalAxis }, { value: 'constant', label: '固定参考值' }]} onChange={type => update({ reference: { ...a.reference, type }, ...(type === 'moving' ? { sort: { ...a.sort, by: 'axis', direction: 'asc' } } : {}) })} /></label>
      {a.reference.type !== 'none' && <>
        {a.reference.type !== 'constant' && <label><span>参考系列序号</span><InputNumber aria-label="参考系列序号" min={1} max={48} precision={0} value={a.reference.series + 1} onChange={value => update({ reference: { ...a.reference, series: (value ?? 1) - 1 } })} /></label>}
        {a.reference.type === 'moving' && <label><span>窗口点数</span><InputNumber aria-label="移动窗口点数" min={2} max={366} precision={0} value={a.reference.window} onChange={value => update({ reference: { ...a.reference, window: value ?? 7 } })} /></label>}
        {a.reference.type === 'constant' && <label><span>参考值（原始单位）</span><InputNumber aria-label="固定参考值" min={-1e15} max={1e15} value={a.reference.value} onChange={value => update({ reference: { ...a.reference, value: value ?? 0 } })} /></label>}
        {a.reference.type === 'average' && temporalAxis && <div className="dashboard-toggle-setting"><span><strong>排除不完整时间桶</strong></span><Switch size="small" checked={a.reference.excludePartial} onChange={excludePartial => update({ reference: { ...a.reference, excludePartial } })} /></div>}
        <label><span>参考线名称</span><Input aria-label="参考线名称" maxLength={80} value={a.reference.label} placeholder="自动命名" onChange={event => update({ reference: { ...a.reference, label: event.target.value } })} /></label>
      </>}
    </section>}
    <section className="dashboard-config-section">
      <header><strong>图形样式</strong></header>
      <div className="dashboard-property-row">
        <label><span>主题色</span><ColorPicker value={widget.color} showText onChangeComplete={color => onChange({ color: color.toHexString() })} /></label>
        {widget.type !== 'progress' && <label><span>数值标签</span><Select aria-label="数值标签" value={a.marks.labels} options={[{ value: 'auto', label: '自动（按密度）' }, { value: 'none', label: '不显示' }, { value: 'all', label: '全部（避免重叠）' }]} onChange={labels => update({ marks: { ...a.marks, labels } })} /></label>}
      </div>
      {widget.type === 'line' && <>
        <div className="dashboard-toggle-setting"><span><strong>平滑曲线</strong></span><Switch size="small" checked={a.marks.smooth} onChange={smooth => update({ marks: { ...a.marks, smooth } })} /></div>
        <label><span>渐变填充</span><Select aria-label="渐变填充" value={a.marks.area} options={[{ value: 'auto', label: '自动（多系列弱化）' }, { value: 'none', label: '无填充' }, { value: 'fill', label: '标准填充' }]} onChange={area => update({ marks: { ...a.marks, area } })} /></label>
      </>}
      {widget.type !== 'progress' && <div className="dashboard-property-row"><label><span>显示图例</span><Switch checked={widget.showLegend} onChange={showLegend => onChange({ showLegend })} /></label><label><span>图例位置</span><Select disabled={!widget.showLegend} value={widget.legendPosition ?? 'bottom'} options={[{ value: 'top', label: '上方' }, { value: 'bottom', label: '下方' }, { value: 'left', label: '左侧' }, { value: 'right', label: '右侧' }]} onChange={legendPosition => onChange({ legendPosition })} /></label></div>}
      <div className="dashboard-property-row">
        <label><span>数值除以</span><InputNumber aria-label="数值除以" min={0.000001} max={1e12} value={a.marks.divisor} disabled={a.calculation.type === 'percentDifference'} onChange={value => update({ marks: { ...a.marks, divisor: value ?? 1 } })} /></label>
        <label><span>单位后缀</span><Input aria-label="单位后缀" maxLength={12} disabled={a.calculation.type === 'percentDifference'} placeholder="可选" value={a.marks.unit} onChange={event => update({ marks: { ...a.marks, unit: event.target.value } })} /></label>
      </div>
      <div className="dashboard-toggle-setting"><span><strong>自定义系列颜色</strong></span><Switch size="small" checked={a.marks.colors.length > 0} onChange={checked => update({ marks: { ...a.marks, colors: checked ? palette.slice(0, a.encoding.series.field ? a.encoding.series.limit : a.time.compare ? 2 : 1) : [] } })} /></div>
      {a.marks.colors.length > 0 && <div className="dashboard-series-colors">{a.marks.colors.map((color, index) => <label key={index}><span>系列 {index + 1}</span><ColorPicker value={color} onChangeComplete={value => update({ marks: { ...a.marks, colors: a.marks.colors.map((item, i) => i === index ? value.toHexString() : item) } })} /></label>)}</div>}
    </section>
  </>
  if (!collapsible) return sections
  return <Collapse ghost items={Children.toArray(sections.props.children).filter(isValidElement).map((section, index) => {
    const children = Children.toArray((section.props as { children: ReactNode }).children)
    const header = children.shift() as ReactElement<{ children: ReactNode }>
    return { key: String(index), label: header.props.children, children: <div className="dashboard-config-section">{children}</div> }
  })} />
}


