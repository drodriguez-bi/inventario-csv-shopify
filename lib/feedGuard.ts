import crypto from 'crypto';
import { sql, dbFingerprint } from '@/lib/db';
import { kvDel, kvEnabled, kvGet, kvSet } from '@/lib/kv';

// =====================================================================================
// "Huella" del archivo del proveedor — para NO despertar la base de datos (Neon) cuando
// el archivo no cambió.
//
// Idea: el cron baja el archivo del FTP (eso no usa la base de datos), calcula una huella del
// contenido y la compara con la de la última lectura que se aplicó completa en Shopify. Si es
// igual, termina ahí. Solo si cambió entra a la base de datos.
//
// Todo lo que se guarda aquí va en Redis (Upstash), separado por base de datos (dbFingerprint),
// para que al cambiar de base no se mezcle con lo de la anterior.
// Si Redis no está configurado o falla, todo funciona como antes (siempre consulta la base).
// =====================================================================================

export type CachedFeed = {
  id: number;
  name: string;
  store_id: number;
  location_id: string;
  location_name: string;
  ftp_protocol: string | null;
  ftp_host: string;
  ftp_port: number | null;
  ftp_user: string | null;
  ftp_password: string | null;
  ftp_path: string | null;
};

const P = () => `inv:${dbFingerprint()}`;
const kCfg = () => `${P()}:feedcfg`;
const kHash = (id: number) => `${P()}:f${id}:hash`;
const kCheck = (id: number) => `${P()}:f${id}:check`;
const kErr = (id: number) => `${P()}:f${id}:fetcherr`;
const kErrN = (id: number) => `${P()}:f${id}:errn`;
const kFull = () => `${P()}:lastfull`;

export const guardEnabled = kvEnabled;

// ---------- huella del contenido ----------

/** Huella del inventario leído: no depende del orden de las filas ni de espacios/saltos de línea. */
export function contentHash(rows: { sku: string; qty: number }[]): string {
  const lines = rows.map((r) => `${r.sku.toLowerCase()}:${r.qty}`).sort();
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

// ---------- copia cifrada de la configuración de los feeds (incluye la contraseña del FTP) ----------

function aesKey(): Buffer | null {
  const secret = process.env.AUTH_SECRET?.trim();
  if (!secret) return null;
  return crypto.createHash('sha256').update(`feedcfg:${secret}`).digest();
}

function encrypt(plain: string): string | null {
  const key = aesKey();
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ct].map((b) => b.toString('base64')).join('.');
}

function decrypt(payload: string): string | null {
  const key = aesKey();
  if (!key) return null;
  try {
    const [iv, tag, ct] = payload.split('.').map((p) => Buffer.from(p, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  } catch {
    return null; // cambió AUTH_SECRET o está dañado: se vuelve a leer de la base
  }
}

export function toCachedFeed(f: any): CachedFeed {
  return {
    id: f.id,
    name: f.name,
    store_id: f.store_id,
    location_id: f.location_id,
    location_name: f.location_name,
    ftp_protocol: f.ftp_protocol,
    ftp_host: f.ftp_host,
    ftp_port: f.ftp_port,
    ftp_user: f.ftp_user,
    ftp_password: f.ftp_password,
    ftp_path: f.ftp_path,
  };
}

export async function saveFeedConfigs(feeds: any[]): Promise<void> {
  if (!kvEnabled()) return;
  const enc = encrypt(JSON.stringify(feeds.map(toCachedFeed)));
  if (enc) await kvSet(kCfg(), enc);
}

export async function loadFeedConfigs(): Promise<CachedFeed[] | null> {
  if (!kvEnabled()) return null;
  const raw = await kvGet(kCfg());
  if (!raw) return null;
  const plain = decrypt(raw);
  if (!plain) return null;
  try {
    const list = JSON.parse(plain);
    return Array.isArray(list) ? (list as CachedFeed[]) : null;
  } catch {
    return null;
  }
}

/** Llamar cuando se crea o se borra un feed (o una tienda): la copia se vuelve a armar sola. */
export async function invalidateFeedConfigs(): Promise<void> {
  if (!kvEnabled()) return;
  await kvDel(kCfg());
}

export async function forgetFeed(id: number): Promise<void> {
  if (!kvEnabled()) return;
  await kvDel(kCfg(), kHash(id), kCheck(id), kErr(id), kErrN(id));
}

// ---------- huella guardada de cada feed ----------

export async function getSavedHash(id: number): Promise<{ hash: string; rows: number } | null> {
  const raw = await kvGet(kHash(id));
  if (!raw) return null;
  const [hash, rows] = raw.split('|');
  return { hash, rows: parseInt(rows, 10) || 0 };
}

async function commitHash(id: number, hash: string, rows: number) {
  await kvSet(kHash(id), `${hash}|${rows}`);
  await kvDel(kErrN(id));
}

/** Una lectura sin cambios no toca la base: deja su constancia en Redis (para mostrarla en Feeds). */
export async function recordCheck(id: number, status: string): Promise<void> {
  await kvSet(kCheck(id), JSON.stringify({ at: new Date().toISOString(), status }));
}

export async function getCheck(id: number): Promise<{ at: string; status: string } | null> {
  const raw = await kvGet(kCheck(id));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Error de conexión al FTP: solo conviene escribirlo en la base si es DISTINTO al anterior
 * (así, si el FTP está caído horas, no se despierta Neon en cada intento).
 */
export async function isNewFetchError(id: number, message: string): Promise<boolean> {
  if (!kvEnabled()) return true;
  const prev = await kvGet(kErr(id));
  if (prev === message) return false;
  await kvSet(kErr(id), message, 6 * 3600);
  return true;
}

export async function clearFetchError(id: number): Promise<void> {
  if (!kvEnabled()) return;
  await kvDel(kErr(id));
}

// ---------- revisión completa periódica ----------

export function fullCheckHours(): number {
  const raw = process.env.FULL_CHECK_HOURS?.trim();
  if (raw === undefined || raw === '') return 6;
  const n = parseFloat(raw);
  return Number.isFinite(n) && n >= 0 ? n : 6;
}

/**
 * Aunque el archivo no cambie, cada cierto número de horas (FULL_CHECK_HOURS, por defecto 6) se
 * hace una revisión completa contra la base de datos: reintenta errores viejos, limpia historial
 * y asegura que nada se quede sin aplicar. Con 0 nunca se fuerza.
 */
export async function isFullCheckDue(): Promise<boolean> {
  const hours = fullCheckHours();
  if (hours === 0) return false;
  const raw = await kvGet(kFull());
  const last = raw ? parseInt(raw, 10) : 0;
  return !last || Date.now() - last > hours * 3600_000;
}

export async function markFullCheckDone(): Promise<void> {
  await kvSet(kFull(), String(Date.now()));
}

// ---------- confirmar la huella DESPUÉS de procesar ----------

const MAX_ERROR_ROUNDS = 3;

/**
 * Se llama cuando ya se leyó y se procesó contra Shopify. Guarda la huella SOLO si todo quedó
 * aplicado (nada pendiente y sin errores). Así, si algo falla (Shopify, Neon bloqueado, timeout),
 * la próxima lectura vuelve a intentarlo y no se pierde ningún cambio.
 * Si un SKU da error una y otra vez, después de 3 intentos seguidos se guarda la huella igual
 * (ese SKU se reintenta en la siguiente revisión completa) para no mantener la base despierta.
 */
export async function confirmFeedApplied(
  feedId: number,
  hash: string,
  rows: number,
  uploadId: number | undefined
): Promise<'guardada' | 'pendiente' | 'con errores' | 'sin redis'> {
  if (!kvEnabled()) return 'sin redis';

  const pend = await sql`
    SELECT COUNT(*)::int AS c
    FROM upload_items ui JOIN uploads u ON u.id = ui.upload_id
    WHERE u.feed_id = ${feedId} AND ui.status = 'pending'
  `;
  if ((pend[0] as any).c > 0) return 'pendiente';

  if (uploadId) {
    const errs = await sql`SELECT COUNT(*)::int AS c FROM upload_items WHERE upload_id = ${uploadId} AND status = 'error'`;
    if ((errs[0] as any).c > 0) {
      const n = parseInt((await kvGet(kErrN(feedId))) || '0', 10) + 1;
      if (n < MAX_ERROR_ROUNDS) {
        await kvSet(kErrN(feedId), String(n), 24 * 3600);
        return 'con errores';
      }
    }
  }

  await commitHash(feedId, hash, rows);
  return 'guardada';
}
