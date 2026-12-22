import { actionColumns } from './TableActions';
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Table, type TableProps } from 'antd';

export function WorkspaceTable<T extends object>({ scroll, ...props }: TableProps<T>) {
  const pagination = props.pagination === false ? false : { hideOnSinglePage: true, ...props.pagination };
  const region = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(240);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = region.current;
    if (!element) return;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        // A hidden keep-alive page has zero dimensions. Keep the last real
        // scroll region until ResizeObserver reports the visible size again.
        const available = element.clientHeight;
        if (!available || !element.clientWidth) return;
        const header = element.querySelector('.ant-table-header')?.getBoundingClientRect().height ?? 40;
        const pagination = element.querySelector('.ant-table-pagination');
        const pagerStyle = pagination && getComputedStyle(pagination);
        const pager = pagination && pagerStyle ? pagination.getBoundingClientRect().height
          + parseFloat(pagerStyle.marginTop) + parseFloat(pagerStyle.marginBottom) : 0;
        const body = element.querySelector('.ant-table-body, .ant-table-tbody-virtual-holder');
        const width = body?.clientWidth ?? element.clientWidth;
        if (body) {
          const height = body.clientHeight + 'px';
          if (element.style.getPropertyValue('--workspace-table-empty-height') !== height)
            element.style.setProperty('--workspace-table-empty-height', height);
          if (element.style.getPropertyValue('--workspace-table-body-width') !== width + 'px')
            element.style.setProperty('--workspace-table-body-width', width + 'px');
        }
        setHeight(Math.max(100, Math.floor(available - header - pager - 2)));
        if (props.virtual) setWidth(width);
      });
    };
    // Observe the flex region only. Observing the table body as well creates a
    // feedback loop: changing scroll.y resizes the body, which schedules another
    // measurement while the parent is still settling and makes the table appear
    // to slowly shrink.
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    // A percentage column can wrap its heading without resizing the table region.
    const reportHeader = element.closest('.rd-report-runtime') && element.querySelector('.ant-table-header');
    if (reportHeader) observer.observe(reportHeader);
    measure();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [pagination === false, pagination && pagination.total, pagination && pagination.pageSize, props.dataSource?.length, props.virtual]);
  return <div className="workspace-table" ref={region} style={{ '--workspace-table-body-height': `${height}px` } as CSSProperties}><Table<T> {...props} columns={actionColumns(props.columns)} pagination={pagination} scroll={{ ...scroll, x: props.virtual ? Math.max(Number(scroll?.x) || 0, width) : scroll?.x, y: height }} /></div>;
}
