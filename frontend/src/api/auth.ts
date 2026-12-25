let csrf: string | undefined;

export function setCsrf(value?: string): void {
  csrf = value;
}

export async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  if (!csrf || new URL(url, location.href).origin !== location.origin) return fetch(url, init);
  const headers = new Headers(init?.headers);
  if (init?.method && !['GET', 'HEAD'].includes(init.method)) headers.set('X-CSRF-Token', csrf);
  const response = await fetch(url, { ...init, headers, redirect: 'error' });
  if (response.status === 401 && response.headers.get('X-AXR-Auth') === 'expired') location.reload();
  return response;
}
