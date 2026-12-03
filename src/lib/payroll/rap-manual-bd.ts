/**
 * Retención del RAP en manual (pedido de Edbin, 2026-12-02: «por el momento no lo
 * calcularemos de forma automática, solamente el IHSS»). Como el ISR manual
 * (`isr-personalizado-bd.ts`):
 *
 *   RAP_MODO   AUTOMATICO (por omisión) | MANUAL
 *
 * MANUAL: la planilla no calcula lo que se le retiene al trabajador del RAP. Retiene lo
 * importado para el período (columna «Retención RAP» del formato o del archivo de montos
 * del período), si no la retención fija de la ficha y, si no hay ninguna, nada. El aporte
 * del patrono y la Reserva Laboral del 4 % se siguen calculando (Edbin: «sólo la
 * retención»). Una ficha con «Deducir RAP» apagado no retiene nada.
 *
 * Lo cambia quien tiene `configuracion.parametros`, en Configuración → Parámetros de ley.
 */

import type { Prisma, PrismaClient } from "@prisma/client";
import { CODIGO_RAP_FIJO } from "./deducciones";

type Db = PrismaClient | Prisma.TransactionClient;

export const CLAVE_MODO_RAP = "RAP_MODO";
export type ModoRap = "AUTOMATICO" | "MANUAL";

export async function leerModoRap(db: Db): Promise<ModoRap> {
  const fila = await db.configuracionSistema.findUnique({ where: { clave: CLAVE_MODO_RAP }, select: { valor: true } });
  return fila?.valor === "MANUAL" ? "MANUAL" : "AUTOMATICO";
}

export async function rapEsManual(db: Db): Promise<boolean> {
  return (await leerModoRap(db)) === "MANUAL";
}

/**
 * El RAP manual se guarda como monto del período de la retención de RAP: ese tipo tiene
 * que existir. Es del sistema (categoría de ley), pero no `esLegal`, para que lleve montos
 * del período como la retención fija de ISR.
 */
export async function asegurarTipoRapFijo(db: Db): Promise<void> {
  await db.tipoDeduccionConfig.upsert({
    where: { codigo: CODIGO_RAP_FIJO },
    update: {},
    create: {
      nombre: "Retención de RAP por período", codigo: CODIGO_RAP_FIJO, tipo: "LEGAL", esLegal: false,
      descripcion: "Con el RAP en manual, reemplaza la retención del RAP calculada por este monto en la planilla del período",
    },
  });
}

export async function guardarModoRap(db: Db, modo: ModoRap): Promise<void> {
  if (modo === "MANUAL") await asegurarTipoRapFijo(db);
  await db.configuracionSistema.upsert({
    where: { clave: CLAVE_MODO_RAP },
    update: { valor: modo },
    create: { clave: CLAVE_MODO_RAP, valor: modo, descripcion: "Retención del RAP del trabajador: AUTOMATICO (la calcula el sistema) o MANUAL (la de cada período se importa)" },
  });
}
