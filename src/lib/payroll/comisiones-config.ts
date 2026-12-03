/**
 * Planilla de comisiones: módulo opcional (pedido de Edbin, 2026-12-02: «esta opción se debe
 * habilitar en administración, no es para todos los clientes»).
 *
 * Se enciende en Configuración → Sistema → Módulos opcionales (clave `PLANILLA_COMISIONES` de
 * `ConfiguracionSistema`). Apagado, nadie puede crear una planilla de comisiones; las que ya
 * existan se siguen viendo, aprobando y pagando: apagarlo no borra ni esconde lo ya hecho.
 */

import type { Prisma, PrismaClient } from "@prisma/client";

type Db = PrismaClient | Prisma.TransactionClient;

export const CLAVE_PLANILLA_COMISIONES = "PLANILLA_COMISIONES";
const DESCRIPCION = "Planilla de comisiones: comisiones sobre ventas y sus deducciones, importadas por plantilla";

export async function comisionesHabilitadas(db: Db): Promise<boolean> {
  const fila = await db.configuracionSistema.findUnique({ where: { clave: CLAVE_PLANILLA_COMISIONES }, select: { valor: true } });
  return fila?.valor.trim().toLowerCase() === "true";
}

export async function guardarComisionesHabilitadas(db: Db, habilitar: boolean): Promise<void> {
  const valor = habilitar ? "true" : "false";
  await db.configuracionSistema.upsert({
    where: { clave: CLAVE_PLANILLA_COMISIONES },
    update: { valor },
    create: { clave: CLAVE_PLANILLA_COMISIONES, valor, descripcion: DESCRIPCION },
  });
}
