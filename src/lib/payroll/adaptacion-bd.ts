/**
 * Lectura y escritura del período de adaptación (`adaptacion.ts`) en `ConfiguracionSistema`.
 */

import type { Prisma, PrismaClient } from "@prisma/client";
import { CLAVE_ADAPTACION, leerAdaptacion, textoAdaptacion, type Adaptacion } from "./adaptacion";

type Db = PrismaClient | Prisma.TransactionClient;

const DESCRIPCION = "Período de adaptación: las planillas pagadas del mes elegido se pueden reabrir para corregirlas";

export async function cargarAdaptacion(db: Db): Promise<Adaptacion | null> {
  const fila = await db.configuracionSistema.findUnique({ where: { clave: CLAVE_ADAPTACION }, select: { valor: true } });
  return leerAdaptacion(fila?.valor);
}

export async function guardarAdaptacion(db: Db, a: Adaptacion): Promise<void> {
  const valor = textoAdaptacion(a);
  await db.configuracionSistema.upsert({
    where: { clave: CLAVE_ADAPTACION },
    update: { valor },
    create: { clave: CLAVE_ADAPTACION, valor, descripcion: DESCRIPCION },
  });
}

/** Lo que dice la bitácora de una planilla reabierta en el período de adaptación. */
const filtroReabierta = (ids: string[]): Prisma.AuditLogWhereInput => ({
  tabla: "Planilla",
  registroId: { in: ids },
  valorNuevo: { path: ["reabiertaEnAdaptacion"], equals: true },
});

/**
 * Cuáles de estas planillas ya estuvieron pagadas y se reabrieron para corregirlas. Aunque
 * vuelvan a borrador no se descartan ni se limpian: son pagos que existieron y sólo se anulan.
 */
export async function reabiertasEnAdaptacion(db: Db, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const filas = await db.auditLog.findMany({ where: filtroReabierta(ids), select: { registroId: true }, distinct: ["registroId"] });
  return new Set(filas.map((f) => f.registroId));
}

export const MOTIVO_NO_DESCARTAR_REABIERTA =
  "Esta planilla ya estuvo pagada y se reabrió para corregirla: no se descarta. Si no se va a pagar, anúlela.";
