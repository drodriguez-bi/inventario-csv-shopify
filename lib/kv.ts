// Cliente mínimo de Redis (Upstash) por HTTP. Se usa SOLO para guardar cosas pequeñas que el cron
// necesita consultar SIN despertar la base de datos de Neon (ver lib/feedGuard.ts).
//
// Variables que crea la integración de Upstash en Vercel (cualquiera de los dos juegos sirve):
//   KV_REST_API_URL + KV_REST_API_TOKEN
//   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
//
// Regla de oro: si Redis falla o no está configurado, NADA se rompe: las funciones devuelven
// null/false y el sistema funciona como antes (consultando la base de datos en cada lectura).

function creds(): { url: string; token: string } | null {
  const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').trim();
  const token = (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/$/, ''), token };
}

export function kvEnabled(): boolean {
  return creds() !== null;
}

async function command(args: (string | number)[]): Promise<{ ok: boolean; result: unknown }> {
  const c = creds();
  if (!c) return { ok: false, result: null };
  try {
    const res = await fetch(c.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
      cache: 'no-store', // nunca usar el caché de datos de Next.js
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      console.error(`Redis respondió ${res.status}`);
      return { ok: false, result: null };
    }
    const json = (await res.json()) as { result?: unknown; error?: string };
    if (json.error) {
      console.error('Redis error:', json.error);
      return { ok: false, result: null };
    }
    return { ok: true, result: json.result ?? null };
  } catch (e: any) {
    console.error('Redis no disponible:', e?.message || e);
    return { ok: false, result: null };
  }
}

export async function kvGet(key: string): Promise<string | null> {
  const r = await command(['GET', key]);
  return typeof r.result === 'string' ? r.result : null;
}

export async function kvSet(key: string, value: string, expireSeconds?: number): Promise<boolean> {
  const r = await command(expireSeconds ? ['SET', key, value, 'EX', expireSeconds] : ['SET', key, value]);
  return r.ok;
}

export async function kvDel(...keys: string[]): Promise<boolean> {
  if (keys.length === 0) return true;
  const r = await command(['DEL', ...keys]);
  return r.ok;
}
