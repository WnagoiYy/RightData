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
        const header = element.querySelector('.ant-table-header')?.getBoundingClientRect().height ?? 40;
        const pagination = element.querySelector('.ant-table-pagination');
        const pager = pagination ? pagination.getBoundingClientRect().height + 32 : 0;
        const body = element.querySelector('.ant-table-body, .ant-table-tbody-virtual-holder');
        if (body) {
          element.style.setProperty('--workspace-table-empty-height', `${body.clientHeight}px`);
          element.style.setProperty('--workspace-table-body-width', `${body.clientWidth}px`);
        }
        setHeight(previous => {
          const next = Math.max(100, Math.floor(element.clientHeight - header - pager - 2));
          return previous === next ? previous : next;
        });
        if (props.virtual) setWidth(body?.clientWidth ?? element.clientWidth);
      });
    };
    // Observe the flex region only. Observing the table body as well creates a
    // feedback loop: changing scroll.y resizes the body, which schedules another
    // measurement while the parent is still settling and makes the table appear
    // to slowly shrink.
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [pagination === false, pagination && pagination.total, pagination && pagination.pageSize, props.dataSource?.length, props.virtual]);
  return <div className="workspace-table" ref={region} style={{ '--workspace-table-body-height': `${height}px` } as CSSProperties}><Table<T> {...props} columns={actionColumns(props.columns)} pagination={pagination} scroll={{ ...scroll, x: props.virtual ? Math.max(Number(scroll?.x) || 0, width) : scroll?.x, y: height }} /></div>;
}
