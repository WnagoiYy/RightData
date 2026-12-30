import { setExportUser } from './features/data/export-stamp';
import { TodoProvider } from './features/collaboration/TodoStore';
import { onDemand } from './components/onDemand';
import { ResourceHeaderTarget } from './lib/resource-header';
import { Component, lazy, memo, Suspense, useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { App as AntApp, Avatar, Input, Modal, Badge, Breadcrumb, Button, ConfigProvider, Drawer, Dropdown, Layout, Menu, Progress, Result, Space, Spin, Tooltip } from 'antd';
import type { MenuProps, ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { groupIcon, pageIcon, resourceIcon } from './components/MenuIcons';
import { SearchOutlined, NumberOutlined, TeamOutlined, ApiOutlined, LockOutlined, LogoutOutlined, MenuFoldOutlined, MenuUnfoldOutlined, SettingOutlined, SyncOutlined, UserOutlined } from '@ant-design/icons';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { api, errorMessage, hasPermission, native, type TransportState, type User } from './lib/api';
import { beginStartup } from './lib/startup';
import { ActivePage, AccountOverlay } from './lib/page-visibility';
import { resourceLabel, groupDynamicMenus, groupByParent, allowedPages, isPrimaryPage, navGroups, pages, primaryPages, systemPageLabel, type DynamicMenu, type MenuResponse, type SystemMenu, type PageKey } from './lib/navigation';
import type { PasswordValues } from './components/PasswordDialog';
import { Failure } from './components/Feedback';
import { useDacpFeedback } from './features/dacp/useDacpFeedback';
import logo from './assets/logo.svg';
import './App.css';
import { AgentPageProvider } from './features/agent/page-actions';

const Login = onDemand(async () => (await import('./components/Login')).Login, <div className="app-loading"><Spin size="large" /></div>);
const PasswordDialog = onDemand(async () => (await import('./components/PasswordDialog')).default, null);
const BatchExport = lazy(() => import('./features/config/BatchExport'));
const AgentEntry = lazy(() => import('./features/agent/AgentEntry'));

const pageLoading = <div className="page-loading"><Spin /></div>;
const ResourceSearch = onDemand(async () => (await import('./components/ResourceSearch')).ResourceSearch, null);
const CollaborationSettings = onDemand(async () => (await import('./features/collaboration/Settings')).CollaborationSettings, pageLoading);
const Overview = onDemand(async () => (await import('./features/admin/Overview')).Overview, pageLoading);
const McpExports = onDemand(async () => (await import('./features/mcp/McpExports')).McpExports, null);
const DataWorkspace = onDemand(async () => (await import('./features/data/DataWorkspace')).DataWorkspace, pageLoading);
const TableInfoWorkspace = onDemand(async () => (await import('./features/data/TableInfoWorkspace')).default, pageLoading);
const McpWorkspace = onDemand(async () => (await import('./features/mcp/McpWorkspace')).default, pageLoading);
const DacpWorkspace = onDemand(async () => (await import('./features/dacp/DacpWorkspace')).default, pageLoading);
const ImportWorkspace = onDemand(async () => (await import('./features/data/ImportWorkspace')).ImportWorkspace, pageLoading);
const DatabaseWorkspace = onDemand(async () => (await import('./features/data/DatabaseWorkspace')).DatabaseWorkspace, pageLoading);
const Development = onDemand(async () => (await import('./features/data/Development')).default, pageLoading);
const CollectorWorkspace = onDemand(async () => (await import('./features/data/CollectorWorkspace')).default, pageLoading);
const WorkflowLogs = onDemand(async () => (await import('./features/data/WorkflowLogs')).default, pageLoading);
const SystemSettingsPage = onDemand(async () => (await import('./features/config/SystemSettingsPage')).default, pageLoading);
const ConfigWorkspace = onDemand(async () => (await import('./features/config/ConfigWorkspace')).ConfigWorkspace, pageLoading);
const ResourceView = onDemand(async () => (await import('./features/config/ResourceView')).ResourceView, pageLoading);
const ResourceSeries = lazy(async () => ({ default: (await import('./features/config/ResourceSeries')).ResourceSeries }));
const PersonalTodos = onDemand(async () => (await import('./features/collaboration/PersonalTodos')).PersonalTodos, pageLoading);
const Collaboration = onDemand(async () => (await import('./features/collaboration/Workspace')).Collaboration, pageLoading);
const ScreenGallery = onDemand(async () => (await import('./features/config/ScreenGallery')).ScreenGallery, pageLoading);
const UserEditor = onDemand(async () => (await import('./features/admin/UserEditor')).UserEditor, pageLoading);
const UsersWorkspace = onDemand(async () => (await import('./features/admin/UsersWorkspace')).UsersWorkspace, pageLoading);
const UserRolesWorkspace = onDemand(async () => (await import('./features/admin/UserRolesWorkspace')).UserRolesWorkspace, pageLoading);
const MenuPermissionsWorkspace = onDemand(async () => (await import('./features/admin/MenuPermissionsWorkspace')).MenuPermissionsWorkspace, pageLoading);
const ConnectionsWorkspace = onDemand(async () => (await import('./features/admin/ConnectionsWorkspace')).ConnectionsWorkspace, pageLoading);
const FilesWorkspace = onDemand(async () => (await import('./features/admin/FilesWorkspace')).FilesWorkspace, pageLoading);
const LogsWorkspace = onDemand(async () => (await import('./features/admin/LogsWorkspace')).LogsWorkspace, pageLoading);
const DocsWorkspace = onDemand(async () => (await import('./features/admin/DocsWorkspace')).DocsWorkspace, pageLoading);
const OnlineLinksWorkspace = onDemand(async () => (await import('./features/admin/OnlineLinksWorkspace')).OnlineLinksWorkspace, pageLoading);
const PreviewWindow = onDemand(async () => (await import('./features/admin/PreviewWindow')).PreviewWindow, pageLoading);
const ConnectionDialog = lazy(() => import('./components/ConnectionDialog').then(module => ({ default: module.ConnectionDialog })));
const UpdateDialog = lazy(() => import('./components/UpdateDialog').then(module => ({ default: module.UpdateDialog })));

// Only prepare local page code. Permission checks, API calls and workspace
// state still belong to the mounted route.
const pageModules: Record<PageKey, { preload: () => Promise<unknown> } | undefined> = {
  todos: PersonalTodos, knowledge: Collaboration, tasks: Collaboration, feedback: Collaboration, 'menu-requests': Collaboration, overview: Overview, screens: ScreenGallery, development: Development, 'collection-log': Development, collector: CollectorWorkspace, 'collector-log': WorkflowLogs,
  data: DataWorkspace, 'table-info': TableInfoWorkspace, dacp: DacpWorkspace, import: ImportWorkspace,
  databases: DatabaseWorkspace, users: UsersWorkspace,
  'user-roles': UserRolesWorkspace, 'menu-permissions': MenuPermissionsWorkspace, connections: ConnectionsWorkspace,
  files: FilesWorkspace, mcp: McpWorkspace, docs: DocsWorkspace, 'online-links': OnlineLinksWorkspace,
  reports: ConfigWorkspace, dashboards: ConfigWorkspace, bulletins: ConfigWorkspace, menus: ConfigWorkspace,
  queries: ConfigWorkspace, roles: ConfigWorkspace, 'screen-resources': ConfigWorkspace,
  'access-log': LogsWorkspace, 'relay-log': LogsWorkspace, 'query-log': LogsWorkspace,
  'import-log': LogsWorkspace, 'export-log': LogsWorkspace,
};

function routePreload(route: string) {
  if (route.startsWith('resource:')) return ResourceView.preload;
  if (Object.prototype.hasOwnProperty.call(pageModules, route)) return pageModules[route as PageKey]?.preload;
}

function preparePage(route: string) {
  void routePreload(route)?.();
}

const theme: ThemeConfig = {
  token: { colorPrimary: '#0066ff', colorText: '#354b7d', colorTextHeading: '#142052', colorTextSecondary: '#7c8db1', colorBgLayout: '#f4f8ff', colorBorder: '#e1eaf9', fontFamily: 'var(--rd-font-family)', fontSize: 14, borderRadius: 6, controlHeight: 34, colorSuccess: '#169447', boxShadow: 'var(--rd-shadow-popup)', boxShadowSecondary: 'var(--rd-shadow-popup)' },
  components: {
    Button: { primaryShadow: 'var(--rd-shadow-primary)' },
    Tag: { colorSuccess: '#389e0d', colorSuccessBg: '#f6ffed', colorSuccessBorder: '#b7eb8f', colorWarning: '#d48806', colorWarningBg: '#fffbe6', colorWarningBorder: '#ffe58f', colorError: '#cf1322', colorErrorBg: '#fff1f0', colorErrorBorder: '#ffa39e', colorInfo: '#0958d9', colorInfoBg: '#e6f4ff', colorInfoBorder: '#91caff' },
    Table: {
      headerBg: 'var(--rd-table-header-bg)', headerColor: 'var(--rd-table-header-color)',
      headerSplitColor: 'var(--rd-table-header-split)', fontWeightStrong: 600,
      headerSortHoverBg: 'var(--rd-table-header-hover)', headerSortActiveBg: 'var(--rd-table-header-active)',
      fixedHeaderSortActiveBg: 'var(--rd-table-header-active)', headerFilterHoverBg: 'var(--rd-table-header-hover)',
      borderColor: '#edf2fa', colorBgContainer: '#ffffff', bodySortBg: '#ffffff', cellPaddingBlockSM: 5, cellPaddingInlineSM: 12,
    },
    Menu: { itemHeight: 38, itemMarginBlock: 2, itemMarginInline: 8, itemSelectedBg: '#eaf1ff', itemSelectedColor: '#2563eb' },
    Modal: { borderRadiusLG: 12 },
  },
};
const contentTheme = {
  token: { fontSize: 13, lineHeight: 22 / 13, fontSizeSM: 12, lineHeightSM: 20 / 12 },
} satisfies ThemeConfig;
const contentTypography = { fontSize: contentTheme.token.fontSize };

class PageBoundary extends Component<{ children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() { return this.state.error ? <Failure error={this.state.error} retry={() => {
    if (/dynamically imported|module script|Loading chunk|Importing a module/i.test(this.state.error?.message || '')) window.location.reload();
    else this.setState({ error: undefined });
  }} /> : this.props.children; }
}

type RouteRenderer = (pageRoute: string) => ReactNode;

// Keep drafts mounted without rerendering every visited workspace on shell updates.
const WorkspacePage = memo(function WorkspacePage({ pageRoute, active, revision, renderRoute, header }: {
  pageRoute: string; active: boolean; revision: number; renderRoute: RouteRenderer; header: HTMLElement | null;
}) {
  // Keep the element stable when switching pages. Visibility subscribers still update.
  const page = useMemo(() => renderRoute(pageRoute), [pageRoute, renderRoute]);
  return <ActivePage.Provider value={active}><div className="keep-alive-page" hidden={!active}>
    <PageBoundary key={revision}><Suspense fallback={pageLoading}>
      <ResourceHeaderTarget.Provider value={header}>{page}</ResourceHeaderTarget.Provider>
    </Suspense></PageBoundary>
  </div></ActivePage.Provider>;
});

function platformTitle(route: string) {
  return route === 'resource-series' ? '资源编号' : route === 'collaboration-settings' ? '协作配置' : undefined;
}
const readRoute = () => { try { return decodeURIComponent(window.location.hash.slice(1)) || 'overview'; } catch { return 'overview'; } };
function MenuLabel({ children, code }: { children: string; code?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const title = resourceLabel({ name: children, resourceCode: code });
  const toggle = (next: boolean) => {
    const label = ref.current;
    setOpen(next && !!label && label.scrollWidth > label.clientWidth && !label.closest('.ant-menu-inline-collapsed'));
  };
  return (
    <Tooltip title={title} placement="right" mouseEnterDelay={0.3} open={open} onOpenChange={toggle}>
      <span ref={ref} className="side-menu-label rd-fit-label" data-label={title} onClick={() => setOpen(false)}>
        <span>{code ? <><span className="side-menu-code">[{code}]</span><span className="side-menu-name"> {children}</span></> : children}</span>
      </span>
    </Tooltip>
  );
}

function StartupUpdate({ onContinue }: { onContinue: () => void }) {
  const [attempt, setAttempt] = useState(0);
  const [update, setUpdate] = useState<{ version: string; percent: number; installing?: boolean }>();
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    let fallback: number | undefined;
    const start = window.setTimeout(async () => {
      let version: string | undefined;
      try {
        const status = await native<{ available: boolean; configured: boolean; version?: string }>('client_update_check', { startup: true });
        if (!active) return;
        if (!status.available || !status.configured || !status.version) return onContinue();
        version = status.version;
        const request = { version };
        setUpdate({ version, percent: 0 });
        unlisten = await listen<number>('rightdata:client-update-progress', ({ payload }) => {
          if (active) setUpdate(current => current && !current.installing ? { ...current, percent: payload } : current);
        }).catch(() => undefined);
        if (!active) return;
        const result = await native<{ verified: boolean }>('client_update_download', { request });
        if (!active) return;
        if (!result.verified) throw new Error('安装包未通过验证');
        setUpdate({ version, percent: 100, installing: true });
        await native('client_update_install', { request, automatic: true });
      } catch (cause) {
        if (!active) return;
        if (!version) return onContinue();
        setError(errorMessage(cause));
        fallback = window.setTimeout(onContinue, 6000);
      } finally {
        unlisten?.();
        unlisten = undefined;
      }
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(start);
      window.clearTimeout(fallback);
      unlisten?.();
      unlisten = undefined;
    };
  }, [attempt, onContinue]);

  if (error) return <div className="app-loading startup-update" role="alert">
    <strong>客户端更新失败</strong>
    <span>{error}</span>
    <Space>
      <Button onClick={onContinue}>继续启动</Button>
      <Button type="primary" onClick={() => { setError(''); setUpdate(undefined); setAttempt(n => n + 1); }}>重试</Button>
    </Space>
  </div>;

  if (!update) return <div className="app-loading" role="status"><Spin size="large" />正在检查客户端更新…</div>;
  const phase = update.installing ? '正在安装更新' : update.percent === 100 ? '正在验证安装包' : '正在下载更新';
  return <div className="app-loading startup-update">
    <div className="startup-update-heading">
      <strong role="status">{phase} {update.version}</strong>
      <span>{update.percent}%</span>
    </div>
    <Progress aria-label="更新下载进度" percent={update.percent} showInfo={false} strokeColor="var(--rd-primary)" />
  </div>;
}

function Application() {
  const [resourceHeader, setResourceHeader] = useState<HTMLDivElement | null>(null);
  useDacpFeedback();
  const { message, notification } = AntApp.useApp();
  const previewId = new URLSearchParams(window.location.search).get('preview');
  const startupUpdate = import.meta.env.PROD && isTauri() && !previewId;
  const [user, setUser] = useState<User>();
  useLayoutEffect(() => { setExportUser(user); return () => setExportUser(); }, [user]);
  const [state, setState] = useState<TransportState>();
  const [booting, setBooting] = useState(true);
  const [slowBoot, setSlowBoot] = useState(false);
  const [bootError, setBootError] = useState<unknown>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [updating, setUpdating] = useState(startupUpdate);
  const [menus, setMenus] = useState<DynamicMenu[]>([]);
  const [systemMenus, setSystemMenus] = useState<SystemMenu[]>();
  const [menusLoaded, setMenusLoaded] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [systemSettingsOpen, setSystemSettingsOpen] = useState(false);
  const [runtimeOpen, setRuntimeOpen] = useState(false);
  const [runtime, setRuntime] = useState<{version?:string;loaded?:string[];path?:string;error?:string}>({});
  const [profileOpen, setProfileOpen] = useState(false);
  const [route, selectRoute] = useState(readRoute);
  const [agentLaunchTarget, setAgentLaunchTarget] = useState<HTMLSpanElement | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [mobile, setMobile] = useState(window.innerWidth < 900);
  const [drawer, setDrawer] = useState(false);
  const [openMenus, setOpenMenus] = useState<string[]>([]);
  const [contextError, setContextError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const [keptRoutes, setKeptRoutes] = useState<string[]>(() => [route]);
  const setRoute = useCallback((next: string) => {
    selectRoute(next);
    setKeptRoutes(current => current.includes(next) ? current : [...current, next]);
  }, []);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [passwordBusy, setPasswordBusy] = useState(false);
  const requestedScreen = useRef<string | undefined>(undefined);
  const startupVersion = useRef(0);
  const warmConnection = useRef<Promise<TransportState> | undefined>(undefined);
  const contextRequest = useRef(0);
  const contextPending = useRef<Promise<void> | undefined>(undefined);
  const userRef = useRef(user); userRef.current = user;
  const navigate = useCallback((next: string) => {
    const proceed = () => { preparePage(next); window.location.hash = encodeURIComponent(next); setRoute(next); setDrawer(false); };
    if (next === readRoute() || window.dispatchEvent(new CustomEvent('rightdata:before-navigate', { cancelable: true, detail: { proceed } }))) proceed();
  }, []);
  const clearSession = useCallback(() => { requestedScreen.current = undefined; contextRequest.current++; contextPending.current = undefined; userRef.current = undefined; setUser(undefined); setBatchOpen(false); setBatchBusy(false); setMenus([]); setSystemMenus(undefined); setMenusLoaded(false); setKeptRoutes([]); setSearchOpen(false); setProfileOpen(false); setSystemSettingsOpen(false); setContextError(undefined); setRevision(value => value + 1); setPasswordOpen(false); navigate('overview'); }, [navigate]);
  useEffect(() => {
    const resize = () => setMobile(window.innerWidth < 900);
    const change = () => setRoute(readRoute());
    window.addEventListener('resize', resize); window.addEventListener('hashchange', change); window.addEventListener('rightdata:session-expired', clearSession);
    return () => { window.removeEventListener('resize', resize); window.removeEventListener('hashchange', change); window.removeEventListener('rightdata:session-expired', clearSession); };
  }, [clearSession]);
  useEffect(() => {
    const section = navGroups.flatMap(group => group.groups).find(group => group.entries.some(page => page.key === route));
    const key = platformTitle(route) ? 'platform-management' : isPrimaryPage(route) ? undefined : systemMenus !== undefined ? systemMenus.find(item => item.page === route)?.parentId : section?.label ? section.key : undefined;
    const ancestors: string[] = key ? [key] : [];
    let parentId = route.startsWith('resource:') ? menus.find(item => item.id === route.slice(9))?.parentId : key;
    const seen = new Set<string>();
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const dynamic = menus.find(item => item.id === parentId);
      ancestors.push(dynamic ? `resource:${parentId}` : parentId);
      parentId = dynamic?.parentId || systemMenus?.find(item => item.id === parentId)?.parentId;
    }
    const next = [...new Set(ancestors)];
    setOpenMenus(current => current.length === next.length && next.every((key, index) => current[index] === key) ? current : next);
  }, [route, systemMenus, menus]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      document.querySelector('.side-menu .ant-menu-item-selected')?.scrollIntoView({ block: 'nearest' });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [route, openMenus, booting, mobile, drawer]);
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen('auth-session-expired', clearSession).then(stop => { if (disposed) stop(); else unlisten = stop; }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, [clearSession]);
  useEffect(() => {
    if (!isTauri() || previewId) return;
    if (booting) {
      // React unmount cleanup can be skipped by a hard reload.
      void native('dacp_set_visible', { visible: false }).catch(() => {});
      void native('online_link_reset').catch(() => {});
    } else if (!user) {
      void native('dacp_close').catch(() => {});
      void native('online_link_close').catch(() => {});
    }
  }, [booting, user, previewId]);
  useEffect(() => {
    let alive = true;
    const version = startupVersion.current;
    const current = () => alive && version === startupVersion.current;
    const slowTimer = window.setTimeout(() => { if (current()) setSlowBoot(true); }, 3000);
    beginStartup().then(result => {
      if (!current()) return;
      setState(result.state); setUser(result.user); setBooting(false);
      if (result.warmConnection && !warmConnection.current) {
        const pending = result.warmConnection.then(value => { if (!value.state) throw value.error; return value.state; });
        warmConnection.current = pending;
        void pending.then(value => { if (current()) { setState(value); setBootError(undefined); } }).catch(cause => {
          if (warmConnection.current === pending) warmConnection.current = undefined;
          if (current()) { setBootError(cause); void native<TransportState>('transport_get_state').then(value => { if (current()) setState(value); }).catch(() => {}); }
        });
      }
    }).catch(cause => { if (current()) { setBootError(cause); setBooting(false); void native<TransportState>('transport_get_state').then(value => { if (current()) setState(value); }).catch(() => {}); } })
      .finally(() => window.clearTimeout(slowTimer));
    return () => { alive = false; window.clearTimeout(slowTimer); };
  }, []);
  const beforeLogin = useCallback(async () => {
    const pending = warmConnection.current;
    if (!pending) return;
    try { await pending; }
    finally { if (warmConnection.current === pending) warmConnection.current = undefined; }
  }, []);
  useEffect(() => {
    if (!user?.id || previewId) return;
    const reload = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey || event.isComposing) return;
      if (event.key !== 'F5' && !((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r')) return;
      event.preventDefault();
      if (!event.repeat) window.location.reload();
    };
    window.addEventListener('keydown', reload);
    return () => window.removeEventListener('keydown', reload);
  }, [user?.id, previewId]);

  // Only a full main-window reload bypasses the native session snapshot.
  const loadLoginContext = useCallback(() => {
    const id = userRef.current?.id;
    if (!id || contextPending.current) return;
    setContextError(undefined);
    const request = ++contextRequest.current;
    const active = () => request === contextRequest.current && userRef.current?.id === id;
    const navigationEntry = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const query: Record<string, string> = { includeMenus: 'true' };
    if (!previewId && navigationEntry?.type === 'reload') query.refreshNavigation = 'true';
    const pending = api.request<User & { navigation: MenuResponse }>(
      '/api/v1/auth/me', { query },
    ).then(({ navigation, ...current }) => {
      if (!active()) return;
      if (current.id !== id || !Array.isArray(navigation?.items)) throw new Error('登录信息加载失败，请重试');
      setMenus(navigation.items);
      setSystemMenus(navigation.systemItems);
      setUser(current);
      setMenusLoaded(true);
      setContextError(undefined);
    }).catch(cause => {
      if (!active()) return;
      setContextError(cause);
      if (contextPending.current === pending) contextPending.current = undefined;
    });
    contextPending.current = pending;
  }, [previewId]);
  useEffect(() => { if (user) loadLoginContext(); }, [user?.id, loadLoginContext]);

  const updateProfile = useCallback((saved: User) => {
    const { displayName, phone, email, company, department, section, position } = saved;
    setUser(current => current?.id === saved.id
      ? { ...current, displayName, phone, email, company, department, section, position }
      : current);
  }, []);
  const loggedIn = async (current: User) => { setBootError(undefined); setContextError(undefined); setUser(current); setState(await native<TransportState>('transport_get_state')); navigate('overview'); };
  const logout = async () => { try { const result = await native<{ remoteRevoked: boolean }>('auth_logout'); if (!result.remoteRevoked) message.warning('本机已退出，服务端会话尚未注销'); clearSession(); } catch (cause) { message.error(errorMessage(cause)); } };
  const changePassword = async (values: PasswordValues) => {
    if (passwordBusy) return;
    setPasswordBusy(true);
    try { await api.request('/api/v1/auth/password', { method: 'PUT', body: { oldPassword: values.oldPassword, newPassword: values.newPassword } }); await native('auth_logout'); clearSession(); message.success('密码已修改，请重新登录'); }
    catch (cause) { message.error(errorMessage(cause)); } finally { setPasswordBusy(false); }
  };
  const connectionChanged = (next: TransportState) => {
    const version = ++startupVersion.current;
    warmConnection.current = undefined; setState(next); setBootError(undefined);
    if (booting && next.session.authenticated) {
      // Settings can finish before the original restore. Never trust cached users.
      void native<{ authenticated: boolean; user?: User }>('auth_restore').then(session => {
        if (version !== startupVersion.current) return;
        setUser(session.authenticated ? session.user : undefined); setBooting(false);
      }).catch(cause => { if (version === startupVersion.current) { setUser(undefined); setBootError(cause); setBooting(false); } });
    } else {
      setBooting(false);
      if (!next.session.authenticated) clearSession(); else if (!user && next.session.user) setUser(next.session.user);
    }
  };
  const openConnectionSettings = () => {
    void native<TransportState>('transport_get_state').then(value => { setState(value); setSettingsOpen(true); }).catch(cause => message.error(errorMessage(cause)));
  };
  const availablePages = useMemo(() => user ? allowedPages(user, systemMenus) : pages, [user, systemMenus]);
  const accessible = useMemo(() => new Set(menusLoaded ? availablePages.map(page => page.key) : []), [availablePages, menusLoaded]);
  const canDevelop = accessible.has('development');
  const loadRuntime = useCallback(async () => {
    setRuntime({});
    try { setRuntime(await native('development_command', { request: { action: 'components' } })); }
    catch (e) { setRuntime({error:errorMessage(e)}); }
  }, []);
  useEffect(() => {
    if (canDevelop && user?.id) void loadRuntime();
    else { setRuntimeOpen(false); setRuntime({}); }
  }, [canDevelop, user?.id, loadRuntime]);
  const warmDacp = accessible.has('dacp');
  const warmOnline = accessible.has('online-links');
  useEffect(() => {
    if (!isTauri() || previewId || !user || !menusLoaded) return;
    const timers = [warmDacp, warmOnline].map((allowed, index) => {
      if (!allowed) return;
      return window.setTimeout(() => {
        void native('embed_prewarm', { online: index === 1 }).catch(() => {});
      }, 1000 + index * 800);
    });
    return () => timers.forEach(timer => window.clearTimeout(timer));
  }, [previewId, user?.id, menusLoaded, warmDacp, warmOnline]);

  const resources = useMemo(() => new Map(menus.filter(menu => menu.resourceId).map(menu => [menu.id, menu])), [menus]);
  const agentAllowed = menusLoaded && systemMenus?.some(item => item.page === 'agent' && item.id === 'page:agent');
  const resourceForRoute = useCallback((pageRoute: string) => pageRoute.startsWith('resource:') ? resources.get(pageRoute.slice(9)) : undefined, [resources]);
  const activeResource = resourceForRoute(route);
  const currentPage = availablePages.find(page => page.key === route);
  const isAdmin = user?.permissions.includes('*') === true;
  const pageTitle = activeResource ? resourceLabel(activeResource) : (isAdmin && platformTitle(route)) || currentPage?.label || '工作台';
  // On direct opens, module loading can run alongside session revalidation.
  useEffect(() => {
    if (user && !previewId && !menusLoaded) preparePage(route);
  }, [user, previewId, menusLoaded, route]);
  const hoverTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(hoverTimer.current), [menus, systemMenus, user]);
  const menuItems = useMemo(() => {
    const warm = (key: string) => {
      const preload = routePreload(key);
      if (!preload) return {};
      const cancel = () => window.clearTimeout(hoverTimer.current);
      const start = () => { cancel(); void preload(); };
      return {
        onMouseEnter: () => { cancel(); hoverTimer.current = window.setTimeout(start, 70); },
        onMouseLeave: cancel, onFocus: start,
      };
    };
    const childrenByParent = groupDynamicMenus(menus);
    const buildDynamic = (parentId = '', depth = 0): NonNullable<MenuProps['items']> => depth > 32 ? [] : (childrenByParent.get(parentId) || []).flatMap(menu => {
      const children = buildDynamic(menu.id, depth + 1);
      if (!children.length && !menu.resourceId) return [];
      return [{ key: `resource:${menu.id}`, label: <MenuLabel code={menu.resourceCode}>{menu.name}</MenuLabel>, ...(menu.resourceId ? warm(`resource:${menu.id}`) : {}), icon: menu.resourceCode ? undefined : resourceIcon(menu), ...(children.length ? { children } : {}) }];
    });
    const items: NonNullable<MenuProps['items']> = [];
    if (menusLoaded && systemMenus !== undefined) {
      const order = new Map([...systemMenus.map(item => [item.page || item.id, item.order || 0] as const), ...menus.map(item => [`resource:${item.id}`, item.order || 0] as const)]);
      const sortItems = (items: NonNullable<MenuProps['items']>) => items.sort((a, b) => (order.get(String(a?.key)) || 0) - (order.get(String(b?.key)) || 0) || String(a?.key).localeCompare(String(b?.key)));
      const ordered = [...systemMenus].sort((a, b) => (a.order || 0) - (b.order || 0) || a.id.localeCompare(b.id));
      const systemByParent = groupByParent(ordered.filter(item => !item.hidden), item => isPrimaryPage(item.page) ? '' : item.parentId || '');
      const buildSystem = (parentId = '', depth = 0): NonNullable<MenuProps['items']> => depth > 32 ? [] : (systemByParent.get(parentId) || []).flatMap(item => {
        if (item.page) return accessible.has(item.page as PageKey) ? [{ ...warm(item.page), key: item.page, label: <MenuLabel>{systemPageLabel(item.page, item.name)}</MenuLabel>, icon: pageIcon(item.page as PageKey) }] : [];
        const children = sortItems([...buildSystem(item.id, depth + 1), ...buildDynamic(item.id)]);
        return children.length ? [{ key: item.id, label: <MenuLabel>{item.name}</MenuLabel>, icon: groupIcon(item.id.replace('group:', '')), children }] : [];
      });
      items.push(...sortItems([...buildSystem(), ...buildDynamic()]));
    } else if (menusLoaded) {
      items.push(...primaryPages.filter(page => accessible.has(page.key)).map(page => ({ ...warm(page.key), key: page.key, label: <MenuLabel>{page.label}</MenuLabel>, icon: pageIcon(page.key) })));
      items.push(...buildDynamic());
      for (const group of navGroups) {
        const children: NonNullable<MenuProps['items']> = [];
        for (const section of group.groups) {
          const entries = section.entries.filter(page => accessible.has(page.key)).map(page => ({ ...warm(page.key), key: page.key, label: <MenuLabel>{page.label}</MenuLabel>, icon: pageIcon(page.key) }));
          if (!entries.length) continue;
          if (section.label) children.push({ key: section.key, label: <MenuLabel>{section.label}</MenuLabel>, icon: groupIcon(section.key), children: entries });
          else children.push(...entries);
        }
        if (children.length) items.push({ type: 'group', key: group.key, label: group.label, children });
      }
    }
    // Administrator commands stay outside the grantable and requestable menu catalog.
    if (isAdmin && menusLoaded) items.push({
      key: 'platform-management', label: <MenuLabel>平台管理</MenuLabel>, icon: groupIcon('config'),
      children: [
        { key: 'resource-series', label: <MenuLabel>资源编号</MenuLabel>, icon: <NumberOutlined aria-hidden className="side-menu-icon" /> },
        { key: 'collaboration-settings', label: <MenuLabel>协作配置</MenuLabel>, icon: <TeamOutlined aria-hidden className="side-menu-icon" /> },
      ],
    });
    return items;
  }, [accessible, menus, menusLoaded, systemMenus, isAdmin]);
  const finishStartupUpdate = useCallback(() => setUpdating(false), []);
  const contextBlocked = !!contextError;
  const loginFailure = contextBlocked && <Result status="warning" title="暂时无法加载登录信息"
    subTitle={errorMessage(contextError)} extra={<Button onClick={loadLoginContext} aria-label="重试">重试</Button>} />;
  const serverUrl = state?.settings.serverUrl;
  const renderRoute = useCallback<RouteRenderer>(pageRoute => {
    if (!user) return null;
    const props = { api, permissions: user.permissions, taskScope: serverUrl ? `${serverUrl.replace(/\/+$/, '')}:${user.id}` : undefined };
    const resource = resourceForRoute(pageRoute);
    if (!menusLoaded) return <div className="page-loading"><Spin /></div>;
    if (resource?.resourceId) return <ResourceView api={api} resourceId={resource.resourceId} permissions={user.permissions} agentRoute={agentAllowed ? pageRoute : undefined} />;
    if (isAdmin && pageRoute === 'resource-series') return <ActivePage.Consumer>{active => <ResourceSeries api={api} active={active} />}</ActivePage.Consumer>;
    if (isAdmin && pageRoute === 'collaboration-settings') return <CollaborationSettings api={api} />;
    if (!accessible.has(pageRoute as PageKey)) return <Result status="403" title="无权访问此页面" extra={accessible.size ? <Button onClick={() => navigate([...accessible][0])}>返回工作台</Button> : undefined} />;
    switch (pageRoute) {
      case 'todos': return <ActivePage.Consumer>{active => <PersonalTodos active={active} />}</ActivePage.Consumer>;
      case 'knowledge': case 'tasks': case 'feedback': case 'menu-requests': return <Collaboration api={api} page={pageRoute} user={user} />;
      case 'overview': return <Overview api={api} menus={menus} preparePage={preparePage} navigate={navigate} openScreen={id => { requestedScreen.current = id; navigate('screens'); }} />;
      case 'screens': return <ScreenGallery api={api} permissions={user.permissions} requestedScreen={requestedScreen} />;
      case 'data': return <DataWorkspace {...props} />;
      case 'table-info': return <TableInfoWorkspace api={api} />;
      case 'dacp': return <ActivePage.Consumer>{active => <DacpWorkspace active={active} onSettings={() => setSystemSettingsOpen(true)} />}</ActivePage.Consumer>;
      case 'import': return <ImportWorkspace {...props} />;
      case 'databases': return <DatabaseWorkspace {...props} userId={user.id} />;
      case 'development': case 'collection-log': return <Development agentAllowed={agentAllowed} key={pageRoute} {...props} logsOnly={pageRoute === 'collection-log'} />;
      case 'collector': return <CollectorWorkspace api={api} permissions={user.permissions} />;
      case 'collector-log': return <WorkflowLogs />;
      case 'users': return <UsersWorkspace api={api} currentUser={user} onChanged={updateProfile} />;
      case 'user-roles': return <UserRolesWorkspace api={api} currentUser={user} />;
      case 'menu-permissions': return <MenuPermissionsWorkspace api={api} systemMenus={systemMenus} />;
      case 'connections': return <ConnectionsWorkspace api={api} />;
      case 'files': return <FilesWorkspace {...props} user={user} />;
      case 'mcp': return <McpWorkspace revision={revision} />;
      case 'docs': return <DocsWorkspace api={api} />;
      case 'online-links': return <ActivePage.Consumer>{active => <OnlineLinksWorkspace api={api} user={user} permissions={user.permissions} active={active} />}</ActivePage.Consumer>;
      case 'reports': case 'dashboards': case 'bulletins': case 'menus': case 'queries': case 'roles': case 'screen-resources': {
        const kinds = { reports: 'report', dashboards: 'dashboard', bulletins: 'bulletin', menus: 'menu', queries: 'query', roles: 'role', 'screen-resources': 'screen' } as const;
        return <ConfigWorkspace api={api} kind={kinds[pageRoute]}
          onManageMenus={accessible.has('menus') ? () => navigate('menus') : undefined}
          onManagePermissions={accessible.has('menu-permissions') ? () => navigate('menu-permissions') : undefined}
          historyScope={serverUrl ? `${serverUrl.replace(/\/+$/, '')}:${user.id}` : undefined} onOpenResource={(resource, previewParams) => {
          void native('preview_open', { request: { resourceId: resource.id, title: resource.name, draft: resource, params: previewParams } })
            .catch(cause => notification.error({ title: `无法打开「${resource.name}」`, description: errorMessage(cause) }));
        }} />;
      }
      case 'access-log': case 'relay-log': case 'query-log': case 'import-log': case 'export-log': return <LogsWorkspace api={api} permissions={user.permissions} category={pageRoute.replace('-log', '') as 'access' | 'relay' | 'query' | 'import' | 'export' | 'collector'} />;
      default: return null;
    }
  }, [isAdmin, user, serverUrl, resourceForRoute, menusLoaded, agentAllowed, accessible, navigate, menus, updateProfile, systemMenus, revision, notification]);
  const content = previewId
    ? user && (hasPermission(user.permissions, 'config.write') ? <PreviewWindow api={api} /> : <Result status="403" title="无权预览此资源" />)
    : null;

  const submenuPath = (items: NonNullable<MenuProps['items']>, key: string, parents: string[] = []): string[] | undefined => {
    for (const item of items) {
      if (!item || !('children' in item)) continue;
      const path = item.type === 'group' ? parents : [...parents, String(item.key)];
      if (item.key === key) return path;
      const found = submenuPath(item.children || [], key, path);
      if (found) return found;
    }
  };
  const changeOpenMenus: MenuProps['onOpenChange'] = keys => {
    const opening = keys.find(key => !openMenus.includes(key));
    setOpenMenus(opening ? submenuPath(menuItems, opening) || [opening] : keys);
  };
  const embedded = route === 'dacp' || route === 'online-links';
  const menuToggle = <Button className="header-menu-toggle" aria-label={mobile ? '打开菜单' : collapsed ? '展开菜单' : '收起菜单'} title={mobile ? '打开菜单' : collapsed ? '展开菜单' : '收起菜单'} aria-expanded={mobile ? drawer : !collapsed} type="text" icon={mobile || collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />} onClick={() => mobile ? setDrawer(true) : setCollapsed(value => !value)} />;
  const canBatchExport = !!user && menusLoaded && hasPermission(user.permissions, 'data.export') && menus.some(m => m.resourceKind === 'report' && !m.hidden);
  const showSidebar = !mobile || embedded;
  const menu = <Menu mode="inline" inlineIndent={12} items={menuItems} selectedKeys={[route]} openKeys={openMenus} onOpenChange={changeOpenMenus} onClick={({ key }) => navigate(key)} className="side-menu" />;
  return <>
    {updating ? <StartupUpdate onContinue={finishStartupUpdate} /> : booting ? <div className="app-loading" role="status"><Spin size="large" /><span>{slowBoot ? '连接耗时较长，正在恢复登录…' : '正在恢复登录…'}</span></div> : !user ? <Login onLogin={current => void loggedIn(current).catch(cause => message.error(errorMessage(cause)))} initialError={bootError} beforeLogin={beforeLogin} /> : previewId ? <ConfigProvider theme={contentTheme}>
      <main className="preview-main" style={contentTypography}><Suspense fallback={<Spin />}><PageBoundary key={`preview:${revision}`}>{contextBlocked ? loginFailure : menusLoaded ? content : <Spin />}</PageBoundary></Suspense></main>
    </ConfigProvider> : <AgentPageProvider key={`${state?.settings.serverUrl.replace(/\/+$/, '') || ''}:${user.id}`}><TodoProvider enabled={!contextBlocked && accessible.has('todos')} userId={user.id} open={() => navigate('todos')}><Layout hasSider={showSidebar} className="app-shell">
      <McpExports key={user.id} />
      {showSidebar && <Layout.Sider theme="light" width={212} collapsedWidth={64} collapsed={collapsed && !embedded} className="app-sider"><button type="button" className="brand" aria-label="返回系统概览" disabled={!accessible.has('overview')} onClick={() => navigate('overview')}><img src={logo} alt="" />{(!collapsed || embedded) && <span>贵州权益数据平台</span>}</button>{menu}</Layout.Sider>}
      <Drawer className="mobile-menu-drawer" title="贵州权益数据平台" placement="left" size={260} open={drawer} onClose={() => setDrawer(false)} styles={{ body: { padding: 0 } }}>{menu}</Drawer>
      <Layout className="main-layout">
      {!embedded && <Layout.Header className="app-header"><Space size={12}>{menuToggle}<div className="app-header-location"><Breadcrumb items={[{ title: '工作台' }, { title: pageTitle }]} /></div></Space><div ref={setResourceHeader} className="resource-header-slot" /><Space size={14}>
        {canBatchExport && <Button type="link" className="batch-export-trigger" loading={batchBusy} onClick={() => setBatchOpen(true)}>批量导出</Button>}
        {agentAllowed && !contextBlocked && <span ref={setAgentLaunchTarget} />}
        {(resources.size > 0 || accessible.has('screens')) && <Button type="text" icon={<SearchOutlined />} title="搜索资源" aria-label="搜索资源" onClick={() => setSearchOpen(true)} />}
        <Button className="connection-button" type="text" onClick={openConnectionSettings}><Badge status={state?.connection.ready ? 'success' : 'default'} />{state?.connection.ready ? state.connection.mode === 'peer' ? '节点中转' : '内网直连' : '连接设置'}</Button>
        <Dropdown trigger={['click']} menu={{
          items: [
            ...(canDevelop ? [{ key: 'runtime', label: '运行组件', icon: <SettingOutlined /> }] : []),
            { key: 'profile', label: '个人资料', icon: <UserOutlined /> },
            { key: 'connection', label: '连接设置', icon: <ApiOutlined /> },
            { key: 'system-settings', label: '系统设置', icon: <SettingOutlined /> },
            { key: 'password', label: '修改密码', icon: <LockOutlined /> },
            { key: 'updates', label: '检查更新', icon: <SyncOutlined /> },
            { type: 'divider' },
            { key: 'logout', label: '退出登录', icon: <LogoutOutlined />, danger: true },
          ],
          onClick: ({ key }) => {
            if (key === 'runtime') setRuntimeOpen(true);
            else if (key === 'profile') setProfileOpen(true);
            else if (key === 'connection') openConnectionSettings();
            else if (key === 'system-settings') setSystemSettingsOpen(true);
            else if (key === 'updates') setUpdatesOpen(true);
            else if (key === 'password') setPasswordOpen(true);
            else if (key === 'logout') void logout();
          },
        }}><Button type="text" className="user-button"><Avatar size={28} icon={<UserOutlined />} />{user.displayName || user.username}</Button></Dropdown>
      </Space></Layout.Header>}
      <ConfigProvider theme={contentTheme}>
        <Layout.Content className={`app-content${route === 'dacp' ? ' dacp-content' : ''}`} style={contentTypography}>
          {loginFailure}
          <AccountOverlay.Provider value={drawer || batchOpen || searchOpen || runtimeOpen || systemSettingsOpen || profileOpen || settingsOpen || passwordOpen || updatesOpen}>
            {!contextBlocked && keptRoutes.map(pageRoute => <WorkspacePage header={pageRoute === route && pageRoute.startsWith('resource:') ? resourceHeader : null} key={pageRoute} pageRoute={pageRoute} active={pageRoute === route} revision={revision} renderRoute={renderRoute} />)}
          </AccountOverlay.Provider>
        </Layout.Content>
      </ConfigProvider></Layout>
      {agentAllowed && !contextBlocked && <Suspense fallback={null}><AgentEntry hideLauncher={embedded} route={route} title={pageTitle} launchTarget={agentLaunchTarget} enabled onOpenWorkflow={accessible.has('collector') && hasPermission(user.permissions, 'data.write') ? () => navigate('collector') : undefined} /></Suspense>}
    </Layout></TodoProvider></AgentPageProvider>}
    {searchOpen && user && !contextBlocked && <ResourceSearch menus={menus} screens={accessible.has('screens')} onClose={() => setSearchOpen(false)}
      onSelect={item => {
        setSearchOpen(false);
        if (item.resourceKind === 'screen' && accessible.has('screens')) {
          requestedScreen.current = item.resourceId;
          if (route === 'screens') window.dispatchEvent(new Event('rightdata:select-screen'));
          else navigate('screens');
        } else navigate('resource:' + item.id);
      }} />}
    {systemSettingsOpen && user && <Modal open centered title="系统设置" width={820} footer={null} onCancel={() => setSystemSettingsOpen(false)}>
      <SystemSettingsPage />
    </Modal>}
    {runtimeOpen && <Modal open title="运行组件" centered onCancel={() => setRuntimeOpen(false)} footer={null}>
      {runtime.error ? <Space>{runtime.error}<Button onClick={loadRuntime}>重试</Button></Space> : !runtime.version ? <span>正在准备 DuckDB 和扩展…</span> :
        <div style={{display:'grid',gap:12}}><strong>DuckDB　v{runtime.version}</strong>{runtime.loaded?.map(file => <span key={file}>{file}　已加载</span>)}<Input readOnly value={runtime.path} aria-label="组件目录" /><Button onClick={loadRuntime}>重新加载</Button></div>}
    </Modal>}
    {profileOpen && user && <Suspense fallback={null}><UserEditor api={api} user={user} currentUser={user} onClose={() => setProfileOpen(false)} onSaved={updateProfile} /></Suspense>}
    {settingsOpen && <Suspense fallback={null}><ConnectionDialog open state={state} onClose={() => setSettingsOpen(false)} onChange={connectionChanged} beforeChange={booting ? () => beginStartup().then(() => {}, () => {}) : undefined} /></Suspense>}
    {user && (batchOpen || batchBusy) && <Suspense fallback={null}><BatchExport key={JSON.stringify([serverUrl, user.id])} scope={JSON.stringify([serverUrl, user.id])} menus={menus} open={batchOpen} onClose={() => setBatchOpen(false)} onBusy={setBatchBusy} /></Suspense>}
    {updatesOpen && <Suspense fallback={null}><UpdateDialog open onClose={() => setUpdatesOpen(false)} /></Suspense>}
    {passwordOpen && <PasswordDialog busy={passwordBusy} onCancel={() => setPasswordOpen(false)} onSubmit={changePassword} />}
  </>;
}

export default function App() { return <ConfigProvider locale={zhCN} theme={theme} button={{ autoInsertSpace: false }}><AntApp notification={{ placement: 'bottomRight' }}><Application /></AntApp></ConfigProvider>; }

