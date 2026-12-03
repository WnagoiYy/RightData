import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Form, Input } from 'antd';
import { LockOutlined, SettingOutlined, UserOutlined } from '@ant-design/icons';
import { native, type User } from '../lib/api';
import { Failure } from './Feedback';
import logo from '../assets/logo.svg';

const REMEMBERED_USERNAME_KEY = 'rightdata.login.username.v1';

export function Login({ onLogin, onSettings, initialError, beforeLogin }: { onLogin: (user: User) => void; onSettings: () => void; initialError?: unknown; beforeLogin?: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [stage, setStage] = useState('正在登录…');
  const [error, setError] = useState<unknown>(initialError);
  const [rememberedUsername] = useState(() => {
    try { return localStorage.getItem(REMEMBERED_USERNAME_KEY) ?? ''; } catch { return ''; }
  });
  useEffect(() => { setError(initialError); }, [initialError]);
  const submit = async (values: { username: string; password: string; rememberUsername: boolean }) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true); setStage('正在连接…'); setError(undefined);
    try {
      const username = values.username.trim();
      try {
        if (values.rememberUsername) localStorage.setItem(REMEMBERED_USERNAME_KEY, username);
        else localStorage.removeItem(REMEMBERED_USERNAME_KEY);
      } catch { /* Account remembering is optional. */ }
      await beforeLogin?.();
      setStage('正在登录…');
      const result = await native<{ user: User }>('auth_login', { request: { username, password: values.password, remember: false } });
      onLogin(result.user);
    }
    catch (cause) { setError(cause); }
    finally { submitting.current = false; setBusy(false); }
  };
  return <main className="login-page">
    <section className="login-aside" aria-label="贵州权益数据平台">
      <div className="login-brand"><img src={logo} alt="" /><strong>贵州权益数据平台</strong></div>
      <div className="login-art" aria-hidden="true"><span /><span /><span /><span /><span /><span /><div className="art-grid" /></div>
      <div className="login-wordmark">RIGHTDATA<span>贵州权益数据平台</span></div>
    </section>
    <section className="login-main"><div className="login-card">
      <div className="login-mobile-brand"><img src={logo} alt="" />贵州权益数据平台</div>
      <h1>用户登录</h1>
      <Form layout="vertical" disabled={busy} initialValues={{ username: rememberedUsername, rememberUsername: true }} onFinish={submit} requiredMark={false}>
        <Form.Item name="username" label="账号或手机号" rules={[{ required: true, whitespace: true, message: '请输入账号或手机号' }]}><Input size="large" prefix={<UserOutlined />} autoComplete="username" autoCapitalize="none" spellCheck={false} placeholder="请输入账号或手机号" /></Form.Item>
        <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}><Input.Password size="large" prefix={<LockOutlined />} autoComplete="current-password" placeholder="请输入密码" /></Form.Item>
        <div className="login-options"><Form.Item name="rememberUsername" valuePropName="checked" noStyle><Checkbox>记住账号</Checkbox></Form.Item><Button type="text" aria-label="连接设置" icon={<SettingOutlined />} onClick={onSettings}>连接设置</Button></div>
        <Failure error={error} />
        <Button aria-label="登录" className="login-submit" type="primary" htmlType="submit" size="large" loading={busy} block>{busy ? stage : '登录'}</Button>
      </Form>
    </div></section>
  </main>;
}
