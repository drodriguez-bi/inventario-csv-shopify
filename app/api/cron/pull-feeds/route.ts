import { NextRequest, NextResponse } from 'next/server';
import { waitUntil } from '@vercel/functions';
import { sql } from '@/lib/db';
import { pullFeed } from '@/lib/feedPull';
import { processPendingBatch } from '@/lib/feedProcessor';
import { pruneOldHistory } from '@/lib/retention';
import { fetchRemoteCsv } from '@/lib/ftpFetch';
import { parseInventoryCsv } from '@/lib/csvParse';
import {
  guardEnabled,
  loadFeedConfigs,
  saveFeedConfigs,
  isFullCheckDue,
  markFullCheckDone,
  contentHash,
  getSavedHash,
  recordCheck,
  isNewFetchError,
  clearFetchError,
  confirmFeedApplied,
} from '@/lib/feedGuard';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

// Este es el endpoint que hay que "tocar" cada 10-15 minutos (cron-job.org):
//   1) baja el archivo de cada feed configurado con FTP/SFTP (esto NO usa la base de datos),
//   2) calcula la "huella" del contenido y la compara con la de la última vez que se aplicó:
//        - si es igual, TERMINA AQUÍ sin tocar la base de datos (Neon se queda dormido y no gasta
//          horas de cómputo),
//        - si cambió, entra a la base de datos, encola solo los SKU que cambiaron y los procesa,
//   3) RESPONDE de inmediato (pocos segundos) y sigue procesando contra Shopify en segundo plano,
//      hasta ~45 s en total (cron-job.org corta a los 30 s).
//
// Para que la huella funcione hace falta Redis (Upstash). Sin él, el sistema funciona igual que
// antes: consulta la base de datos en cada lectura.
//
//   GET /api/cron/pull-feeds?token=TU_CRON_SECRET
//   (o header Authorization: Bearer TU_CRON_SECRET, como lo manda Vercel Cron)

type FeedOutcome = { feed: string; ok: boolean; status: string; baseDeDatos: boolean };

export async function GET(req: NextRequest) {
  const expected = process.env.CRON_SECRET?.trim();
  if (!expected) {
    return NextResponse.json({ ok: false, error: 'Falta configurar CRON_SECRET.' }, { status: 500 });
  }
  const authHeader = req.headers.get('authorization');
  const tokenParam = req.nextUrl.searchParams.get('token');
  if (authHeader !== `Bearer ${expected}` && tokenParam !== expected) {
    return NextResponse.json({ ok: false, error: 'No autorizado.' }, { status: 401 });
  }

  const startedAt = Date.now();
  const guard = guardEnabled();
  const outcomes: FeedOutcome[] = [];
  let dbError: string | null = null;

  const toConfirm: { feed: any; hash: string; rows: number; uploadId?: number }[] = [];
  let touchedDb = false;
  let anyDbFailure = false;
  let forceFull = false;

  try {
    if (!guard) {
      // -------------------------------------------------------------- modo sin Redis (como antes)
      const feeds = await sql`SELECT * FROM feeds WHERE ftp_host IS NOT NULL AND ftp_host <> ''`;
      for (const feed of feeds as any[]) {
        const r = await pullFeed(feed);
        outcomes.push({ feed: feed.name, ok: r.ok, status: r.status, baseDeDatos: true });
      }
      touchedDb = true;
    } else {
    // ---------------------------------------------------------------- modo con huella
    // 1) Configuración de los feeds: primero de Redis; solo si no está, de la base de datos.
    let feeds: any[] | null = await loadFeedConfigs();
    if (!feeds) {
      feeds = (await sql`SELECT * FROM feeds WHERE ftp_host IS NOT NULL AND ftp_host <> ''`) as any[];
      await saveFeedConfigs(feeds);
    }

    forceFull = await isFullCheckDue();
    const downloads = new Map<string, Promise<{ filename: string; text: string }>>(); // feeds con el mismo archivo lo bajan una vez

    for (const feed of feeds) {
      // 2) Bajar y leer el archivo (sin base de datos)
      const key = [feed.ftp_protocol, feed.ftp_host, feed.ftp_port, feed.ftp_user, feed.ftp_path].join('|');
      let remote: { filename: string; text: string };
      try {
        if (!downloads.has(key)) {
          downloads.set(
            key,
            fetchRemoteCsv({
              protocol: (feed.ftp_protocol || 'ftp') as 'ftp' | 'ftps' | 'sftp',
              host: feed.ftp_host,
              port: feed.ftp_port,
              user: feed.ftp_user,
              password: feed.ftp_password,
              path: feed.ftp_path,
            })
          );
        }
        remote = await downloads.get(key)!;
      } catch (e: any) {
        const status = `Error al conectar/descargar: ${e?.message || e}`;
        await reportReadError(feed, status, outcomes);
        continue;
      }

      const parsed = parseInventoryCsv(remote.text);
      if (!parsed.ok) {
        const status = `Archivo "${remote.filename}" no válido: ${parsed.error}`;
        await reportReadError(feed, status, outcomes);
        continue;
      }
      await clearFetchError(feed.id);

      // 3) ¿Cambió el contenido desde la última vez que se aplicó completo?
      const hash = contentHash(parsed.rows);
      if (!forceFull) {
        const saved = await getSavedHash(feed.id);
        if (saved && saved.hash === hash) {
          const status = `"${remote.filename}": ${parsed.rows.length} filas, sin cambios desde la última lectura`;
          await recordCheck(feed.id, status);
          outcomes.push({ feed: feed.name, ok: true, status, baseDeDatos: false });
          continue;
        }
      }

      // 4) Cambió (o toca revisión completa): ahora sí, a la base de datos
      try {
        const r = await pullFeed(feed, remote);
        touchedDb = true;
        outcomes.push({ feed: feed.name, ok: r.ok, status: r.status, baseDeDatos: true });
        if (r.ok && r.contentHash) {
          toConfirm.push({ feed, hash: r.contentHash, rows: r.totalRows ?? parsed.rows.length, uploadId: r.uploadId });
        }
      } catch (e: any) {
        anyDbFailure = true;
        const msg = `No se pudo usar la base de datos: ${e?.message || e}`;
        dbError = msg;
        console.error(JSON.stringify({ evento: 'pullFeedFallo', feed: feed.id, error: msg }));
        outcomes.push({ feed: feed.name, ok: false, status: msg, baseDeDatos: true });
      }
    }

    } // fin del modo con huella

    // 5) Procesamiento contra Shopify en segundo plano (solo si se usó la base de datos)
    if (!touchedDb) {
      return finish(startedAt, outcomes, { ok: !anyDbFailure, guard, dbError });
    }

    const budget = Math.max(5_000, 45_000 - (Date.now() - startedAt));
    const pendingRows = await sql`SELECT COUNT(*)::int AS c FROM upload_items WHERE status = 'pending'`;
    const pending = (pendingRows[0] as any).c as number;

    waitUntil(
      (async () => {
        try {
          if (pending > 0) await processPendingBatch(budget);
        } catch (e) {
          console.error('Error procesando pendientes en segundo plano:', e);
        }
        // Confirmar la huella solo de lo que quedó TODO aplicado.
        for (const c of toConfirm) {
          try {
            const r = await confirmFeedApplied(c.feed.id, c.hash, c.rows, c.uploadId);
            console.log(JSON.stringify({ evento: 'huella', feed: c.feed.id, resultado: r }));
          } catch (e) {
            console.error('Error guardando la huella:', e);
          }
        }
        if (forceFull && !anyDbFailure) await markFullCheckDone();
        try {
          const borradas = await pruneOldHistory();
          if (borradas > 0) console.log(JSON.stringify({ evento: 'limpiezaHistorial', cargasBorradas: borradas }));
        } catch (e) {
          console.error('Error limpiando historial viejo:', e);
        }
      })()
    );

    return finish(startedAt, outcomes, { ok: !anyDbFailure, guard, pending, budget, dbError });
  } catch (e: any) {
    // Típico: la base de datos no responde (por ejemplo, se acabaron las horas de cómputo).
    const msg = e?.message || String(e);
    console.error(JSON.stringify({ evento: 'cronFallo', error: msg }));
    return NextResponse.json({ ok: false, error: `Falló la lectura: ${msg}`, feeds: outcomes }, { status: 500 });
  }
}

/** Error al bajar/leer el archivo: solo se escribe en la base si es un error NUEVO (así no se la despierta en cada intento). */
async function reportReadError(feed: any, status: string, outcomes: FeedOutcome[]) {
  let wroteDb = false;
  if (await isNewFetchError(feed.id, status)) {
    try {
      await sql`UPDATE feeds SET last_pulled_at = NOW(), last_pull_status = ${status} WHERE id = ${feed.id}`;
      wroteDb = true;
    } catch (e) {
      console.error('No se pudo guardar el estado del feed:', e);
    }
  }
  outcomes.push({ feed: feed.name, ok: false, status, baseDeDatos: wroteDb });
}

function finish(
  startedAt: number,
  outcomes: FeedOutcome[],
  opts: { ok: boolean; guard: boolean; pending?: number; budget?: number; dbError?: string | null }
) {
  const pending = opts.pending ?? 0;
  const sinBase = outcomes.filter((o) => !o.baseDeDatos).length;
  return NextResponse.json(
    {
      ok: opts.ok,
      huella: opts.guard ? 'activa' : 'desactivada (falta Redis): se consulta la base de datos en cada lectura',
      baseDeDatosUsada: outcomes.some((o) => o.baseDeDatos),
      feedsSinTocarBaseDeDatos: sinBase,
      feeds: outcomes,
      pendingBeforeProcessing: pending,
      processing: pending > 0 ? `en segundo plano (hasta ${Math.round((opts.budget ?? 0) / 1000)} s)` : 'nada pendiente',
      ...(opts.dbError ? { error: opts.dbError } : {}),
      ms: Date.now() - startedAt,
    },
    { status: opts.ok ? 200 : 500 }
  );
}
