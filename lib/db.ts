import { neon } from '@neondatabase/serverless';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { unstable_noStore as noStore } from 'next/cache';
import { createHash } from 'crypto';

// IMPORTANTE 1 — conexión perezosa: se crea al ejecutar la primera consulta, no al importar
// este módulo. Si se creara al importar, Next.js fallaría en el build al "recolectar datos de
// página" de cada ruta API, incluso sin ejecutar ninguna consulta.
//
// IMPORTANTE 2 — SIN CACHÉ: Next.js 14 guarda en su "Data Cache" las peticiones fetch, y este
// driver consulta la base de datos con fetch (HTTP). Sin `cache: 'no-store'`, una consulta
// idéntica (mismo SQL y mismos parámetros) devolvía la respuesta VIEJA guardada en vez de volver
// a preguntarle a la base de datos, incluso con `dynamic = 'force-dynamic'`, y ese caché sobrevive
// entre despliegues. Resultado: pantallas y rutas mostrando datos de hace horas.
let cached: NeonQueryFunction<false, false> | null = null;

function connectionStringInUse(): string | undefined {
  // Orden de prioridad:
  //  1) APP_DATABASE_URL — variable propia: se usa para apuntar a una base distinta a la que
  //     inyecta la integración de Neon con Vercel (ej. al migrar a una base nueva).
  //  2) DATABASE_URL — la que crea la integración de Neon con Vercel.
  //  3) POSTGRES_URL — alternativa de esa misma integración.
  return process.env.APP_DATABASE_URL?.trim() || process.env.DATABASE_URL || process.env.POSTGRES_URL;
}

/**
 * Identificador corto (8 caracteres) de la base de datos en uso. Se usa para que lo guardado en
 * Redis (huellas y copia de los feeds) quede separado por base de datos: al cambiar a una base
 * nueva, no se mezcla con lo de la anterior. No revela la cadena de conexión.
 */
export function dbFingerprint(): string {
  const cs = connectionStringInUse();
  if (!cs) return 'sin-base';
  return createHash('sha256').update(cs).digest('hex').slice(0, 8);
}

function getClient(): NeonQueryFunction<false, false> {
  if (cached) return cached;

  const connectionString = connectionStringInUse();

  if (!connectionString) {
    throw new Error(
      'Falta la variable de entorno APP_DATABASE_URL (o DATABASE_URL / POSTGRES_URL). Configúrala en Vercel > Settings > Environment Variables.'
    );
  }

  cached = neon(connectionString, { fetchOptions: { cache: 'no-store' } });
  return cached;
}

// Se exporta como función normal (no como valor ya creado) para poder usarse
// exactamente igual que antes: sql`SELECT ...`
export function sql(strings: TemplateStringsArray, ...values: unknown[]) {
  try {
    noStore(); // segunda barrera: la petición actual no usa el caché de datos de Next.js
  } catch {
    // fuera de una petición de Next.js (scripts, pruebas) no hace falta
  }
  return getClient()(strings, ...values);
}
