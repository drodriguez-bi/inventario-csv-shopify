import { NextResponse } from 'next/server';
import { sql, dbFingerprint } from '@/lib/db';
import { kvEnabled } from '@/lib/kv';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// Diagnóstico: muestra QUÉ base de datos usa el sistema y qué tiendas ve en ella.
// Requiere sesión (lo protege el middleware). No muestra tokens, secretos ni contraseñas:
// solo el servidor de la base de datos (sin usuario ni clave) y el LARGO de cada token.
function hostOf(url?: string) {
  if (!url) return null;
  return url.replace(/^[a-z]+:\/\//i, '').replace(/^[^@]*@/, '').split(/[/?]/)[0];
}

export async function GET() {
  const usa = process.env.APP_DATABASE_URL?.trim()
    ? 'APP_DATABASE_URL'
    : process.env.DATABASE_URL
    ? 'DATABASE_URL'
    : process.env.POSTGRES_URL
    ? 'POSTGRES_URL'
    : 'ninguna';

  const info = (await sql`SELECT current_database() AS base_de_datos, NOW() AS hora_del_servidor`)[0];
  const stores = await sql`
    SELECT id, name, shop_domain,
           COALESCE(LENGTH(access_token), 0) AS largo_token,
           (oauth_state IS NOT NULL)          AS conexion_pendiente,
           created_at
    FROM stores
    ORDER BY id
  `;

  return NextResponse.json({
    variable_que_usa_el_sistema: usa,
    huella_redis_activa: kvEnabled(),
    identificador_de_la_base: dbFingerprint(),
    servidor_APP_DATABASE_URL: hostOf(process.env.APP_DATABASE_URL),
    servidor_DATABASE_URL: hostOf(process.env.DATABASE_URL),
    servidor_POSTGRES_URL: hostOf(process.env.POSTGRES_URL),
    ...info,
    tiendas_que_ve_el_sistema: stores,
  });
}
