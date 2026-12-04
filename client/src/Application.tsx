import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { App as AntApp, Avatar, Badge, Breadcrumb, Button, ConfigProvider, Drawer, Dropdown, Form, Input, Layout, Menu, Modal, Progress, Result, Space, Spin } from 'antd';
import type { MenuProps, ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { DatabaseOutlined, DesktopOutlined, FileTextOutlined, FolderOutlined, HomeOutlined, LockOutlined, LogoutOutlined, MenuFoldOutlined, MenuUnfoldOutlined, ReloadOutlined, SettingOutlined, TeamOutlined, UserOutlined } from '@ant-design/icons';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { api, ApiError, errorMessage, hasPermission, native, type TransportState, type User } from './lib/api';
import { beginStartup } from './lib/startup';
import { ActivePage } from './lib/page-visibility';
import { allowedPages, isPrimaryPage, navGroups, pages, primaryPages, systemPageLabel, type DynamicMenu, type MenuResponse, type SystemMenu, type PageKey } from './lib/navigation';
import { Login } from './components/Login';
import { Failure } from './components/Feedback';
import { useDacpFeedback } from './features/dacp/useDacpFeedback';
import { Overview } from './features/admin/Overview';
import logo from './assets/logo.svg';
import './App.css';

const DataWorkspace = lazy(() => import('./features/data/DataWorkspace').then(module => ({ default: module.DataWorkspace })));
const DacpWorkspace = lazy(() => import('./features/dacp/DacpWorkspace'));
const ImportWorkspace = lazy(() => import('./features/data/ImportWorkspace').then(module => ({ default: module.ImportWorkspace })));
const DatabaseWorkspace = lazy(() => import('./features/data/DatabaseWorkspace').then(module => ({ default: module.DatabaseWorkspace })));
const CollectorWorkspace = lazy(() => import('./features/data/CollectorWorkspace'));
const SystemSettingsWorkspace = lazy(() => import('./features/config/SystemSettingsWorkspace'));
const ConfigWorkspace = lazy(() => import('./features/config/ConfigWorkspace').then(module => ({ default: module.ConfigWorkspace })));
const ResourceView = lazy(() => import('./features/config/ResourceView').then(module => ({ default: module.ResourceView })));
const ScreenGallery = lazy(() => import('./features/config/ScreenGallery').then(module => ({ default: module.ScreenGallery })));
const UserEditor = lazy(() => import('./features/admin/UserEditor').then(module => ({ default: module.UserEditor })));
const UsersWorkspace = lazy(() => import('./features/admin/UsersWorkspace').then(module => ({ default: module.UsersWorkspace })));
const UserRolesWorkspace = lazy(() => import('./features/admin/UserRolesWorkspace').then(module => ({ default: module.UserRolesWorkspace })));
const MenuPermissionsWorkspace = lazy(() => import('./features/admin/MenuPermissionsWorkspace').then(module => ({ default: module.MenuPermissionsWorkspace })));
const ConnectionsWorkspace = lazy(() => import('./features/admin/ConnectionsWorkspace').then(module => ({ default: module.ConnectionsWorkspace })));
const FilesWorkspace = lazy(() => import('./features/admin/FilesWorkspace').then(module => ({ default: module.FilesWorkspace })));
const LogsWorkspace = lazy(() => import('./features/admin/LogsWorkspace').then(module => ({ default: module.LogsWorkspace })));
const DocsWorkspace = lazy(() => import('./features/admin/DocsWorkspace').then(module => ({ default: module.DocsWorkspace })));
const OnlineLinksWorkspace = lazy(() => import('./features/admin/OnlineLinksWorkspace').then(module => ({ default: module.OnlineLinksWorkspace })));
const PreviewWindow = lazy(() => import('./features/admin/PreviewWindow').then(module => ({ default: module.PreviewWindow })));
const ConnectionDialog = lazy(() => import('./components/ConnectionDialog').then(module => ({ default: module.ConnectionDialog })));
const UpdateDialog = lazy(() => import('./components/UpdateDialog').then(module => ({ default: module.UpdateDialog })));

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
      borderColor: '#edf2fa', colorBgContainer: '#ffffff', bodySortBg: '#ffffff', cellPaddingBlockSM: 9, cellPaddingInlineSM: 12,
    },
    Menu: { itemHeight: 38, itemMarginBlock: 2, itemMarginInline: 8, itemSelectedBg: '#eaf1ff', itemSelectedColor: '#2563eb' },
    Modal: { borderRadiusLG: 12 },
  },
};

class PageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <Failure error="页面加载失败" retry={() => this.setState({ failed: false })} /> : this.props.children; }
}

const readRoute = () => { try { return decodeURIComponent(window.location.hash.slice(1)) || 'overview'; } catch { return 'overview'; } };
function Application() {
  useDacpFeedback();
  const { message, notification } = AntApp.useApp();
  const previewId = new URLSearchParams(window.location.search).get('preview');
  const startupUpdate = import.meta.env.PROD && isTauri() && !previewId;
  const [user, setUser] = useState<User>();
  const [state, setState] = useState<TransportState>();
  const [booting, setBooting] = useState(true);
  const [slowBoot, setSlowBoot] = useState(false);
  const [bootError, setBootError] = useState<unknown>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [updating, setUpdating] = useState(startupUpdate);
  const [menus, setMenus] = useState<DynamicMenu[]>([]);
  const [systemMenus, setSystemMenus] = useState<SystemMenu[]>();
  const [refreshingContext, setRefreshingContext] = useState(false);
  const [menusLoaded, setMenusLoaded] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [route, setRoute] = useState(readRoute);
  const [collapsed, setCollapsed] = useState(false);
  const [mobile, setMobile] = useState(window.innerWidth < 900);
  const [drawer, setDrawer] = useState(false);
  const [openMenus, setOpenMenus] = useState<string[]>([]);
  const [contextError, setContextError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const [keptRoutes, setKeptRoutes] = useState<string[]>([]);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordForm] = Form.useForm();
  const startupVersion = useRef(0);
  const warmConnection = useRef<Promise<TransportState> | undefined>(undefined);
  const contextRequest = useRef(0);
  const contextPending = useRef<Promise<void> | undefined>(undefined);
  const userRef = useRef(user); userRef.current = user;
  const supportsSystemMenus = useRef(false);
  const navigate = useCallback((next: string) => {
    const proceed = () => { window.location.hash = encodeURIComponent(next); setRoute(next); setDrawer(false); };
    if (next === readRoute() || window.dispatchEvent(new CustomEvent('rightdata:before-navigate', { cancelable: true, detail: { proceed } }))) proceed();
  }, []);
  const clearSession = useCallback(() => { contextRequest.current++; contextPending.current = undefined; setRefreshingContext(false); userRef.current = undefined; setUser(undefined); setMenus([]); setSystemMenus(undefined); supportsSystemMenus.current = false; setMenusLoaded(false); setKeptRoutes([]); setProfileOpen(false); setContextError(undefined); setRevision(value => value + 1); setPasswordOpen(false); navigate('overview'); }, [navigate]);
  useEffect(() => {
    const resize = () => setMobile(window.innerWidth < 900);
    const change = () => setRoute(readRoute());
    window.addEventListener('resize', resize); window.addEventListener('hashchange', change); window.addEventListener('rightdata:session-expired', clearSession);
    return () => { window.removeEventListener('resize', resize); window.removeEventListener('hashchange', change); window.removeEventListener('rightdata:session-expired', clearSession); };
  }, [clearSession]);
  useEffect(() => {
    const section = navGroups.flatMap(group => group.groups).find(group => group.entries.some(page => page.key === route));
    const key = isPrimaryPage(route) ? undefined : systemMenus !== undefined ? systemMenus.find(item => item.page === route)?.parentId : section?.label ? section.key : undefined;
    const ancestors: string[] = key ? [key] : [];
    let parentId = route.startsWith('resource:') ? menus.find(item => item.id === route.slice(9))?.parentId : key;
    const seen = new Set<string>();
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const dynamic = menus.find(item => item.id === parentId);
      ancestors.push(dynamic ? `resource:${parentId}` : parentId);
      parentId = dynamic?.parentId || systemMenus?.find(item => item.id === parentId)?.parentId;
    }
    setOpenMenus([...new Set(ancestors)]);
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
    if (!isTauri() || booting || user) return;
    // A hard reload can skip React unmount cleanup while a native child WebView
    // remains alive. Never leave DACP visible over the platform login page.
    void native('dacp_close').catch(() => {});
  }, [booting, user]);
  useEffect(() => {
    if (!isTauri() || booting || !user) return;
    // Keep native child WebViews scoped to their owning route. A cached React
    // page can survive navigation, so route changes must also close stale
    // children at the application boundary.
    if (route !== 'dacp') void native('dacp_close').catch(() => {});
    if (route !== 'online-links') void native('online_link_close').catch(() => {});
  }, [booting, route, user]);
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
  const refreshContext = useCallback(() => {
    if (contextPending.current) return contextPending.current;
    const pending = (async () => {
    const before = userRef.current;
    if (!before) return;
    const request = ++contextRequest.current;
    try {
      const current = await api.request<User>('/api/v1/auth/me');
      if (request !== contextRequest.current || userRef.current?.id !== before.id) return;
      if (JSON.stringify(current.permissions) !== JSON.stringify(before.permissions) || current.authzRevision !== before.authzRevision || JSON.stringify(current.menuIds) !== JSON.stringify(before.menuIds)) {
        setRevision(value => value + 1); setMenus([]); setSystemMenus([]); setMenusLoaded(false);
      }
      userRef.current = current; setUser(previous => JSON.stringify(previous) === JSON.stringify(current) ? previous : current);
      const [transportState, nav] = await Promise.all([
        native<TransportState>('transport_get_state'),
        api.request<MenuResponse>('/api/v1/menus').catch(cause => {
          if (cause instanceof ApiError && cause.status === 403 && !hasPermission(current.permissions, 'resources.read') && !supportsSystemMenus.current) return { items: [] } as MenuResponse;
          throw cause;
        }),
      ]);
      if (request !== contextRequest.current || userRef.current?.id !== before.id) return;
      setState(transportState);
      if (nav.systemItems !== undefined) supportsSystemMenus.current = true;
      setMenus(previous => JSON.stringify(previous) === JSON.stringify(nav.items) ? previous : nav.items); setSystemMenus(previous => JSON.stringify(previous) === JSON.stringify(nav.systemItems) ? previous : nav.systemItems); setMenusLoaded(true); setContextError(undefined);
    } catch (cause) { if (request === contextRequest.current && userRef.current?.id === before.id) { if (cause instanceof ApiError && cause.status === 403) { setMenus([]); setSystemMenus([]); setMenusLoaded(true); } setContextError(cause); } }
    })();
    setRefreshingContext(true);
    contextPending.current = pending;
    void pending.finally(() => { if (contextPending.current === pending) { contextPending.current = undefined; setRefreshingContext(false); } });
    return pending;
  }, []);
  useEffect(() => {
    if (!user) return;
    void refreshContext();
  }, [user?.id, refreshContext]);
  useEffect(() => {
    setKeptRoutes(current => current.includes(route) ? current : [...current, route]);
  }, [route]);
  const loggedIn = async (current: User) => { setBootError(undefined); setContextError(undefined); setUser(current); setState(await native<TransportState>('transport_get_state')); navigate('overview'); };
  const logout = async () => { try { const result = await native<{ remoteRevoked: boolean }>('auth_logout'); if (!result.remoteRevoked) message.warning('本机已退出，服务端会话尚未注销'); clearSession(); } catch (cause) { message.error(errorMessage(cause)); } };
  const changePassword = async () => {
    const values = await passwordForm.validateFields(); setPasswordBusy(true);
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
      if (!next.session.authenticated) clearSession(); else if (next.session.user) setUser(next.session.user);
    }
  };
  const openConnectionSettings = () => {
    void native<TransportState>('transport_get_state').then(value => { setState(value); setSettingsOpen(true); }).catch(cause => message.error(errorMessage(cause)));
  };
  const accessible = useMemo(() => user && menusLoaded ? new Set(allowedPages(user, systemMenus).map(page => page.key)) : new Set<PageKey>(), [user, systemMenus, menusLoaded]);
  const resourceForRoute = (pageRoute: string) => pageRoute.startsWith('resource:') ? menus.find(menu => menu.id === pageRoute.slice(9) && menu.resourceId) : undefined;
  const activeResource = resourceForRoute(route);
  const currentPage = (user ? allowedPages(user, systemMenus) : pages).find(page => page.key === route);
  const pageTitle = activeResource?.name || currentPage?.label || '工作台';
  const buildDynamic = (parentId = '', depth = 0): NonNullable<MenuProps['items']> => depth > 32 ? [] : menus.filter(menu => !menu.hidden && (menu.parentId || '') === parentId).sort((a, b) => (a.order || 0) - (b.order || 0) || a.id.localeCompare(b.id)).flatMap(menu => {
    const children = buildDynamic(menu.id, depth + 1);
    if (!children.length && !menu.resourceId) return [];
    return [{ key: `resource:${menu.id}`, label: menu.name, icon: menu.resourceId ? <FileTextOutlined /> : <FolderOutlined />, ...(children.length ? { children } : {}) }];
  });
  const icons: Record<string, ReactNode> = { home: <HomeOutlined />, overview: <HomeOutlined />, screens: <DesktopOutlined />, admin: <TeamOutlined />, config: <SettingOutlined />, resources: <FolderOutlined />, 'data-management': <DatabaseOutlined />, logs: <FileTextOutlined /> };
  const menuItems: NonNullable<MenuProps['items']> = [];
  if (menusLoaded && systemMenus !== undefined) {
    const order = new Map([...systemMenus.map(item => [item.page || item.id, item.order || 0] as const), ...menus.map(item => [`resource:${item.id}`, item.order || 0] as const)]);
    const sortItems = (items: NonNullable<MenuProps['items']>) => items.sort((a, b) => (order.get(String(a?.key)) || 0) - (order.get(String(b?.key)) || 0) || String(a?.key).localeCompare(String(b?.key)));
    const ordered = [...systemMenus].sort((a, b) => (a.order || 0) - (b.order || 0) || a.id.localeCompare(b.id));
    const buildSystem = (parentId = '', depth = 0): NonNullable<MenuProps['items']> => depth > 32 ? [] : ordered.filter(item => (isPrimaryPage(item.page) ? '' : item.parentId || '') === parentId).flatMap(item => {
      if (item.page) return accessible.has(item.page as PageKey) ? [{ key: item.page, label: systemPageLabel(item.page, item.name), icon: icons[item.page] }] : [];
      const children = sortItems([...buildSystem(item.id, depth + 1), ...buildDynamic(item.id)]);
      return children.length ? [{ key: item.id, label: item.name, icon: icons[item.id.replace('group:', '')] || <FolderOutlined />, children }] : [];
    });
    menuItems.push(...sortItems([...buildSystem(), ...buildDynamic()]));
  } else if (menusLoaded) {
    menuItems.push(...primaryPages.filter(page => accessible.has(page.key)).map(page => ({ key: page.key, label: page.label, icon: icons[page.key] })));
    menuItems.push(...buildDynamic());
    for (const group of navGroups) {
      const children: NonNullable<MenuProps['items']> = [];
      for (const section of group.groups) {
        const entries = section.entries.filter(page => accessible.has(page.key)).map(page => ({ key: page.key, label: page.label }));
        if (!entries.length) continue;
        if (section.label) children.push({ key: section.key, label: section.label, icon: icons[section.key], children: entries });
        else children.push(...entries.map(entry => ({ ...entry, icon: icons[section.key] })));
      }
      if (children.length) menuItems.push({ type: 'group', key: group.key, label: group.label, children });
    }
  }
  useEffect(() => {
    if (!startupUpdate) return;
    let active = true;
    const key = 'client-startup-update';
    const start = window.setTimeout(async () => {
      let version: string | undefined;
      let unlisten: (() => void) | undefined;
      let launched = false;
      try {
        const status = await native<{ available: boolean; configured: boolean; version?: string }>('client_update_check', { startup: true });
        if (!active || !status.available || !status.configured || !status.version) return;
        version = status.version;
        const showDownload = (percent: number) => notification.info({
          key, title: `正在下载更新 ${version}`, description: <Progress percent={percent} size="small" />, duration: 0,
        });
        showDownload(0);
        unlisten = await listen<number>('rightdata:client-update-progress', ({ payload }) => {
          if (active) showDownload(payload);
        }).catch(() => undefined);
        const request = { version };
        const result = await native<{ verified: boolean }>('client_update_download', { request });
        if (!active) return;
        if (!result.verified) throw new Error('安装包未通过验证');
        unlisten?.();
        unlisten = undefined;
        notification.info({ key, title: `正在安装更新 ${version}`, duration: 0 });
        await native('client_update_install', { request, automatic: true });
        launched = true;
      } catch (cause) {
        if (active && version) notification.error({ key, title: '客户端更新失败', description: errorMessage(cause), duration: 6 });
      } finally {
        unlisten?.();
        if (active && !launched) setUpdating(false);
      }
    }, 0);
    return () => { active = false; window.clearTimeout(start); };
  }, [startupUpdate, notification]);
  const contextBlocked = contextError instanceof ApiError && contextError.status === 403;
  const renderRoute = (pageRoute: string): ReactNode => {
    if (!user) return null;
    const props = { api, permissions: user.permissions, taskScope: state?.connection.instanceId ? `${state.connection.instanceId}:${user.id}` : undefined };
    const resource = resourceForRoute(pageRoute);
    if (!menusLoaded) return <div className="page-loading"><Spin /></div>;
    if (resource?.resourceId) return <ResourceView api={api} resourceId={resource.resourceId} permissions={user.permissions} />;
    if (!accessible.has(pageRoute as PageKey)) return <Result status="403" title="无权访问此页面" extra={accessible.size ? <Button onClick={() => navigate([...accessible][0])}>返回工作台</Button> : undefined} />;
    switch (pageRoute) {
      case 'overview': return <Overview api={api} user={user} state={state} menus={menus} canQuery={accessible.has('data')} navigate={navigate} />;
      case 'screens': return <ScreenGallery api={api} permissions={user.permissions} />;
      case 'data': return <DataWorkspace {...props} />;
      case 'dacp': return <DacpWorkspace active={pageRoute === route} />;
      case 'import': return <ImportWorkspace {...props} />;
      case 'databases': return <DatabaseWorkspace {...props} />;
      case 'collector': return <CollectorWorkspace api={api} permissions={user.permissions} />;
      case 'system-settings': return <SystemSettingsWorkspace />;
      case 'users': return <UsersWorkspace api={api} currentUser={user} onChanged={refreshContext} />;
      case 'user-roles': return <UserRolesWorkspace api={api} currentUser={user} onChanged={() => void refreshContext()} />;
      case 'menu-permissions': return <MenuPermissionsWorkspace api={api} systemMenus={systemMenus} onChanged={() => void refreshContext()} />;
      case 'connections': return <ConnectionsWorkspace api={api} />;
      case 'files': return <FilesWorkspace {...props} />;
      case 'docs': return <DocsWorkspace api={api} />;
      case 'online-links': return <OnlineLinksWorkspace api={api} user={user} permissions={user.permissions} active={pageRoute === route} />;
      case 'reports': case 'dashboards': case 'bulletins': case 'menus': case 'queries': case 'roles': case 'screen-resources': {
        const kinds = { reports: 'report', dashboards: 'dashboard', bulletins: 'bulletin', menus: 'menu', queries: 'query', roles: 'role', 'screen-resources': 'screen' } as const;
        return <ConfigWorkspace api={api} kind={kinds[pageRoute]} historyScope={state?.connection.instanceId ? `${state.connection.instanceId}:${user.id}` : undefined} onChanged={() => void refreshContext()} onOpenResource={(resource, previewParams) => { void native('preview_open', { request: { resourceId: resource.id, title: resource.name, draft: resource, params: previewParams } }).catch(cause => message.error(errorMessage(cause))); }} />;
      }
      case 'access-log': case 'relay-log': case 'query-log': case 'import-log': case 'export-log': case 'collector-log': return <LogsWorkspace api={api} permissions={user.permissions} category={pageRoute.replace('-log', '') as 'access' | 'relay' | 'query' | 'import' | 'export' | 'collector'} />;
      default: return null;
    }
  };
  const content = previewId
    ? user && (hasPermission(user.permissions, 'config.write') ? <PreviewWindow api={api} /> : <Result status="403" title="无权预览此资源" />)
    : null;
  const visibleRoutes = keptRoutes.includes(route) ? keptRoutes : [...keptRoutes, route];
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
  const menu = <Menu mode="inline" items={menuItems} selectedKeys={[route]} openKeys={openMenus} onOpenChange={changeOpenMenus} onClick={({ key }) => navigate(key)} className="side-menu" />;
  return <>
    {updating ? <div className="app-loading" role="status"><Spin size="large" /><span>正在处理客户端更新…</span></div> : booting ? <div className="app-loading" role="status"><Spin size="large" /><span>{slowBoot ? '连接耗时较长，正在恢复登录…' : '正在恢复登录…'}</span>{slowBoot && <Button onClick={openConnectionSettings}>连接设置</Button>}</div> : !user ? <Login onLogin={current => void loggedIn(current).catch(cause => message.error(errorMessage(cause)))} onSettings={openConnectionSettings} initialError={bootError} beforeLogin={beforeLogin} /> : previewId ? <main className="preview-main"><Suspense fallback={<Spin />}><PageBoundary key={`preview:${revision}`}>{contextBlocked ? <Failure error={contextError} retry={() => void refreshContext()} /> : content}</PageBoundary></Suspense></main> : <Layout className="app-shell">
      {!mobile && <Layout.Sider theme="light" width={212} collapsedWidth={64} collapsed={collapsed} className="app-sider"><div className="brand"><img src={logo} alt="贵州权益数据平台" />{!collapsed && <span>贵州权益数据平台</span>}</div>{menu}</Layout.Sider>}
      <Drawer className="mobile-menu-drawer" title="贵州权益数据平台" placement="left" size={260} open={drawer} onClose={() => setDrawer(false)} styles={{ body: { padding: 0 } }}>{menu}</Drawer>
      <Layout className="main-layout"><Layout.Header className="app-header"><Space size={12}><Button className="header-menu-toggle" aria-label={mobile ? '打开菜单' : collapsed ? '展开菜单' : '收起菜单'} title={mobile ? '打开菜单' : collapsed ? '展开菜单' : '收起菜单'} aria-expanded={mobile ? drawer : !collapsed} type="text" icon={mobile || collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />} onClick={() => mobile ? setDrawer(true) : setCollapsed(value => !value)} /><Breadcrumb items={[{ title: '工作台' }, { title: pageTitle }]} /></Space><Space size={14}>
        <Button type="text" icon={<ReloadOutlined />} title="刷新权限和菜单" aria-label="刷新权限和菜单" loading={refreshingContext} onClick={() => void refreshContext()} />
        <Button className="connection-button" type="text" onClick={openConnectionSettings}><Badge status={state?.connection.ready ? 'success' : 'default'} />{state?.connection.ready ? state.connection.mode === 'peer' ? '节点中转' : '内网直连' : '连接设置'}</Button>
        <Dropdown menu={{ items: [{ key: 'profile', label: '个人资料', icon: <UserOutlined /> }, { key: 'connection', label: '连接设置', icon: <SettingOutlined /> }, { key: 'password', label: '修改密码', icon: <LockOutlined /> }, { key: 'updates', label: '检查更新' }, { type: 'divider' }, { key: 'logout', label: '退出登录', icon: <LogoutOutlined />, danger: true }], onClick: ({ key }) => { if (key === 'profile') setProfileOpen(true); else if (key === 'connection') openConnectionSettings(); else if (key === 'updates') setUpdatesOpen(true); else if (key === 'password') { passwordForm.resetFields(); setPasswordOpen(true); } else void logout(); } }}><Button type="text" className="user-button"><Avatar size={28} icon={<UserOutlined />} />{user.displayName || user.username}</Button></Dropdown>
      </Space></Layout.Header>
       <Layout.Content className={`app-content${route === 'dacp' ? ' dacp-content' : ''}`}><Failure error={contextError} retry={() => void refreshContext()} />{!contextBlocked && <PageBoundary key={`pages:${revision}`}><Suspense fallback={<div className="page-loading"><Spin /></div>}>{previewId ? content : visibleRoutes.map(pageRoute => <ActivePage.Provider key={pageRoute} value={pageRoute === route}><div className="keep-alive-page" hidden={pageRoute !== route}>{renderRoute(pageRoute)}</div></ActivePage.Provider>)}</Suspense></PageBoundary>}</Layout.Content></Layout>
    </Layout>}
    {profileOpen && user && <Suspense fallback={null}><UserEditor api={api} user={user} currentUser={user} onClose={() => setProfileOpen(false)} onSaved={refreshContext} /></Suspense>}
    {settingsOpen && <Suspense fallback={null}><ConnectionDialog open state={state} onClose={() => setSettingsOpen(false)} onChange={connectionChanged} beforeChange={booting ? () => beginStartup().then(() => {}, () => {}) : undefined} /></Suspense>}
    {updatesOpen && <Suspense fallback={null}><UpdateDialog open onClose={() => setUpdatesOpen(false)} /></Suspense>}
    <Modal title="修改密码" open={passwordOpen} onCancel={() => setPasswordOpen(false)} onOk={() => void changePassword()} confirmLoading={passwordBusy} destroyOnHidden><Form form={passwordForm} layout="horizontal" labelCol={{ flex: '104px' }} wrapperCol={{ flex: 1 }}><Form.Item name="oldPassword" label="当前密码" rules={[{ required: true }]}><Input.Password autoComplete="current-password" /></Form.Item><Form.Item name="newPassword" label="新密码" rules={[{ required: true }, { min: 12, message: '至少 12 个字符' }]}><Input.Password autoComplete="new-password" /></Form.Item><Form.Item name="confirmPassword" label="确认新密码" dependencies={['newPassword']} rules={[{ required: true }, ({ getFieldValue }) => ({ validator: (_, value) => !value || value === getFieldValue('newPassword') ? Promise.resolve() : Promise.reject(new Error('两次密码不一致')) })]}><Input.Password autoComplete="new-password" /></Form.Item></Form></Modal>
  </>;
}

export default function App() { return <ConfigProvider locale={zhCN} theme={theme} button={{ autoInsertSpace: false }}><AntApp notification={{ placement: 'bottomRight' }}><Application /></AntApp></ConfigProvider>; }

