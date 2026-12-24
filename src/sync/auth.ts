/**
 * Signing in with GitHub (OAuth device flow). GitHub's token endpoints do
 * not allow browser requests from other origins, so this only works inside
 * the Android app, where CapacitorHttp makes the request natively. It also
 * needs the client id of a GitHub App (or OAuth App) with device flow
 * switched on, given at build time as VITE_GITHUB_CLIENT_ID. Without either,
 * the app falls back to a personal access token.
 */
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import type { SyncConfig } from './local';

export const CLIENT_ID: string = (import.meta.env.VITE_GITHUB_CLIENT_ID as string | undefined) ?? '';

export function canSignIn(): boolean {
  return CLIENT_ID !== '' && Capacitor.isNativePlatform();
}

export interface DeviceCode {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export interface Tokens {
  token: string;
  refreshToken?: string;
  tokenExpiresAt?: number;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
  interval?: number;
}

async function post<T>(url: string, data: Record<string, string>): Promise<T> {
  const res = await CapacitorHttp.post({ url, data, headers: { Accept: 'application/json', 'Content-Type': 'application/json' } });
  return (typeof res.data === 'string' ? JSON.parse(res.data) : res.data) as T;
}

function tokens(r: TokenResponse, now: number): Tokens {
  const out: Tokens = { token: r.access_token! };
  if (r.refresh_token) out.refreshToken = r.refresh_token;
  if (r.expires_in) out.tokenExpiresAt = now + r.expires_in * 1000;
  return out;
}

export async function requestDeviceCode(): Promise<DeviceCode> {
  // `scope` applies to OAuth Apps only; a GitHub App's access is set where it is installed.
  const code = await post<DeviceCode & { error_description?: string }>('https://github.com/login/device/code', { client_id: CLIENT_ID, scope: 'repo' });
  if (!code.device_code) throw new Error(code.error_description ?? 'GitHub did not start the sign-in');
  return code;
}

/** Wait for the user to enter the code on github.com. Rejects when it expires, is refused or `cancelled()` turns true. */
export async function waitForSignIn(code: DeviceCode, cancelled: () => boolean): Promise<Tokens> {
  let interval = Math.max(code.interval, 1) * 1000;
  const deadline = Date.now() + code.expires_in * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, interval));
    if (cancelled()) throw new Error('Sign-in cancelled');
    const r = await post<TokenResponse>('https://github.com/login/oauth/access_token', {
      client_id: CLIENT_ID,
      device_code: code.device_code,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    if (r.access_token) return tokens(r, Date.now());
    if (r.error === 'slow_down') interval = (r.interval ?? interval / 1000 + 5) * 1000;
    else if (r.error !== 'authorization_pending') throw new Error(r.error_description ?? r.error ?? 'Sign-in failed');
  }
  throw new Error('The sign-in code expired');
}

/** A new token for a config whose token expires soon; null when it cannot be renewed here. */
export async function refresh(config: SyncConfig): Promise<Tokens | null> {
  if (!config.refreshToken || !canSignIn()) return null;
  const r = await post<TokenResponse>('https://github.com/login/oauth/access_token', {
    client_id: CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: config.refreshToken,
  });
  return r.access_token ? tokens(r, Date.now()) : null;
}
