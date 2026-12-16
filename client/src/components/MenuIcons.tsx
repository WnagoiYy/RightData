import {
  CheckCircleOutlined, ApiOutlined, AppstoreOutlined, ApartmentOutlined, BookOutlined, CheckSquareOutlined,
  CloudDownloadOutlined, CodeOutlined, CommentOutlined, DatabaseOutlined, DesktopOutlined,
  ExportOutlined, FileAddOutlined, FileSearchOutlined, FileTextOutlined, FolderOpenOutlined,
  FolderOutlined, HistoryOutlined, HomeOutlined, ImportOutlined, LinkOutlined, LockOutlined,
  MenuOutlined, NotificationOutlined, SafetyCertificateOutlined, SearchOutlined, SettingOutlined,
  SolutionOutlined, SwapOutlined, TableOutlined, TeamOutlined, ToolOutlined, UserOutlined,
  UserSwitchOutlined,
} from '@ant-design/icons';
import type { PageKey, DynamicMenu } from '../lib/navigation';
import type { ResourceKind } from '../features/config/types';

const pageIcons: Record<PageKey, typeof HomeOutlined> = {
  'system-settings': SettingOutlined,
  overview: HomeOutlined,
  screens: DesktopOutlined,
  todos: CheckCircleOutlined,
  knowledge: BookOutlined,
  tasks: CheckSquareOutlined,
  feedback: CommentOutlined,
  'menu-requests': FileAddOutlined,
  users: UserOutlined,
  roles: SafetyCertificateOutlined,
  'user-roles': UserSwitchOutlined,
  menus: MenuOutlined,
  'menu-permissions': LockOutlined,
  connections: DatabaseOutlined,
  queries: SearchOutlined,
  reports: TableOutlined,
  dashboards: AppstoreOutlined,
  bulletins: NotificationOutlined,
  'screen-resources': DesktopOutlined,
  files: FolderOpenOutlined,
  mcp: ApartmentOutlined,
  docs: ApiOutlined,
  'online-links': LinkOutlined,
  data: SearchOutlined,
  'table-info': TableOutlined,
  dacp: FileSearchOutlined,
  import: ImportOutlined,
  development: CodeOutlined,
  databases: ToolOutlined,
  collector: ApartmentOutlined,
  'access-log': HistoryOutlined,
  'relay-log': SwapOutlined,
  'collection-log': CloudDownloadOutlined,
  'collector-log': SolutionOutlined,
  'query-log': FileSearchOutlined,
  'import-log': ImportOutlined,
  'export-log': ExportOutlined,
};

const groupIcons: Record<string, typeof HomeOutlined> = {
  collaboration: TeamOutlined,
  admin: TeamOutlined,
  config: SettingOutlined,
  resources: FolderOutlined,
  'data-management': DatabaseOutlined,
  logs: FileTextOutlined,
};

const resourceIcons: Record<ResourceKind, typeof HomeOutlined> = {
  report: TableOutlined,
  dashboard: AppstoreOutlined,
  h5: FileTextOutlined,
  screen: DesktopOutlined,
};

function icon(Icon: typeof HomeOutlined) {
  return <Icon className="side-menu-icon" aria-hidden="true" />;
}

export function pageIcon(page: PageKey) {
  return icon(pageIcons[page]);
}

export function groupIcon(key: string) {
  return icon(Object.prototype.hasOwnProperty.call(groupIcons, key) ? groupIcons[key] : FolderOutlined);
}

export function resourceIcon({ resourceId, resourceKind }: DynamicMenu) {
  if (!resourceId) return icon(FolderOutlined);
  if (!resourceKind || !Object.prototype.hasOwnProperty.call(resourceIcons, resourceKind)) return icon(FileTextOutlined);
  return icon(resourceIcons[resourceKind as ResourceKind]);
}
