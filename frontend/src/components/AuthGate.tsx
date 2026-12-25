import { LockKeyhole } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { setCsrf } from '@/api/auth';
import { ApiError, fetchJson } from '@/api/client';

interface AuthState {
  authenticated: boolean;
  csrf?: string;
}

export function AuthGate({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AuthState | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    fetchJson<AuthState>('/api/auth/me')
      .then((result) => {
        if (!active) return;
        setCsrf(result.csrf);
        setState(result);
      })
      .catch((cause) => {
        if (!active) return;
        if (cause instanceof ApiError && cause.status === 401 && location.protocol === 'https:') {
          setState({ authenticated: false });
        } else setError('无法确认访问权限，请检查服务和 HTTPS 地址后刷新。');
      });
    return () => {
      active = false;
    };
  }, []);

  async function login(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const next = await fetchJson<AuthState>('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      setCsrf(next.csrf);
      setState(next);
      setPassword('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '登录失败');
    } finally {
      setBusy(false);
    }
  }

  if (!state) return <div className="auth-loading">{error || '正在检查访问权限…'}</div>;
  if (state.authenticated) return <>{children}</>;

  return (
    <main className="auth-page">
      <form className="auth-card" onSubmit={login}>
        <LockKeyhole aria-hidden="true" size={28} />
        <h1>登录 AgentXRay</h1>
        <p>远程访问已启用，请输入访问密码。</p>
        <label htmlFor="agentxray-password">访问密码</label>
        <input
          id="agentxray-password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
          minLength={12}
        />
        {error && (
          <div className="auth-error" role="alert">
            {error}
          </div>
        )}
        <button type="submit" disabled={busy}>
          {busy ? '登录中…' : '登录'}
        </button>
      </form>
    </main>
  );
}
