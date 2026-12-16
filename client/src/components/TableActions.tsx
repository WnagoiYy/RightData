import { Children, cloneElement, isValidElement, type ReactNode } from 'react';
import { Button, Space, Tooltip, type TableProps } from 'antd';
import {
  EditOutlined,
  DeleteOutlined,
  EyeOutlined,
  CopyOutlined,
  FolderAddOutlined,
  LinkOutlined,
  HistoryOutlined,
  PlayCircleOutlined,
  CalendarOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  SendOutlined,
  UserSwitchOutlined,
  UserAddOutlined,
  StopOutlined,
  DownloadOutlined,
  FileSearchOutlined,
  UploadOutlined,
  FormOutlined,
} from '@ant-design/icons';

const icons: Record<string, ReactNode> = {
  编辑: <EditOutlined />,
  编辑文档: <EditOutlined />,
  删除: <DeleteOutlined />,
  复制: <CopyOutlined />,
  添加子菜单: <FolderAddOutlined />,
  查看: <EyeOutlined />,
  查看文档: <EyeOutlined />,
  预览: <EyeOutlined />,
  打开: <LinkOutlined />,
  下载: <DownloadOutlined />,
  发布: <UploadOutlined />,
  导出任务: <DownloadOutlined />,
  执行记录: <HistoryOutlined />,
  执行: <PlayCircleOutlined />,
  补数: <CalendarOutlined />,
  申请: <FormOutlined />,
  单独授权: <UserAddOutlined />,
  查看表结构: <FileSearchOutlined />,
  转交创建人: <UserSwitchOutlined />,
  审核通过: <CheckCircleOutlined />,
  驳回: <CloseCircleOutlined />,
  撤销授权: <StopOutlined />,
  开始处理: <PlayCircleOutlined />,
  提交完成: <CheckCircleOutlined />,
  确认修复: <CheckCircleOutlined />,
  发布后回复: <SendOutlined />,
};

// A dialog moves focus during React commit. Defer the tooltip update to the next task.
const focusTiming = { focusDelay: 0.01, blurDelay: 0.01 };

// Preserve event handlers, confirmation wrappers and the original accessible label.
function compact(node: ReactNode, described = false): ReactNode {
  if (Array.isArray(node)) return Children.map(node, (child) => compact(child, described));
  if (
    !isValidElement<{
      children?: ReactNode;
      icon?: ReactNode;
      'aria-label'?: string;
      size?: string | number;
      title?: string;
      type?: string;
    }>(node)
  )
    return node;
  const { children, icon } = node.props;
  if (node.type === Button) {
    const label = node.props['aria-label'] || (typeof children === 'string' ? children.trim() : '');
    // Use the theme's link palette, including danger, hover and disabled states.
    if (!label) return icon ? cloneElement(node, { type: 'link' }) : node;
    const button = cloneElement(
      node,
      { type: 'link', 'aria-label': label, icon: icon ?? icons[label] ?? <FormOutlined />, size: 'small' },
      null,
    );
    return described ? (
      button
    ) : (
      <Tooltip key={node.key ?? undefined} title={label} trigger={['hover', 'focus']} {...focusTiming}>
        {button}
      </Tooltip>
    );
  }
  if (!children) return node;
  return cloneElement(
    node,
    node.type === Space ? { size: 2 } : {},
    compact(children, described || node.type === Tooltip),
  );
}

export function actionColumns<T extends object>(columns: TableProps<T>['columns']): TableProps<T>['columns'] {
  return columns?.map((col) => {
    if (col.title !== '操作' || !('render' in col) || !col.render || ('dataIndex' in col && col.dataIndex != null))
      return col;
    const render = col.render;
    return {
      ...col,
      fixed: 'right' as const,
      align: 'center' as const,
      render: (v: unknown, row: T, index: number) => compact(render(v, row, index) as ReactNode),
    };
  });
}
