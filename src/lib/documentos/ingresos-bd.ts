/**
 * Cuál es el último mes pagado de un empleado y sus líneas de planilla (lado de la base).
 * La tabla la arma `ingresos.ts`.
 *
 * Un mes cuenta cuando ya se pagó su cierre: la planilla ordinaria que termina el último
 * día del mes (la segunda quincena o la mensual; en la semanal, la que termina en su última
 * semana) está aprobada o pagada, y no queda ninguna planilla ordinaria de ese mes en
 * borrador o sin aprobar. Así la constancia nunca certifica una planilla que todavía puede
 * cambiar. Las de comisiones de ese mes entran también (su período es el mes en que se pagan).
 */

import type { PrismaClient } from "@prisma/client";
import { claveDeLinea, cobradasSinDetalle } from "@/lib/payroll/deducciones-de-linea-bd";
import { nombresEnOrden } from "@/lib/deducciones/orden-columnas";
import { resumirIngresos, type ResumenIngresos } from "./ingresos";

const PAGADAS = ["APROBADA", "PAGADA"] as const;
const SIN_CERRAR = ["BORRADOR", "CALCULADA"] as const;

const DIA = 24 * 60 * 60 * 1000;
const mesDe = (d: Date) => d.toISOString().slice(0, 7);
const inicioDeMes = (mes: string) => new Date(`${mes}-01T00:00:00.000Z`);
const finDeMes = (mes: string) => {
  const d = inicioDeMes(mes);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
};

/** ¿Esta planilla cierra su mes? La semanal, si la semana siguiente ya cae en otro mes. */
export function cierraElMes(tipo: string, fechaFin: Date): boolean {
  const despues = new Date(fechaFin.getTime() + (tipo === "SEMANAL" ? 7 : 1) * DIA);
  return mesDe(despues) !== mesDe(fechaFin);
}

export interface IngresosDelMes {
  /** «2026-11». */
  mes: string;
  resumen: ResumenIngresos;
  /** Cuántas planillas se sumaron (las dos quincenas, la de comisiones…). */
  planillas: number;
}

export async function ingresosUltimoMesPagado(db: PrismaClient, empleadoId: string): Promise<IngresosDelMes | null> {
  const cierres = await db.planillaDetalle.findMany({
    where: { empleadoId, planilla: { estado: { in: [...PAGADAS] }, clase: "ORDINARIA" } },
    select: { planilla: { select: { tipo: true, fechaFin: true } } },
    orderBy: { planilla: { fechaFin: "desc" } },
    take: 60,
  });
  const meses = [...new Set(cierres.filter((c) => cierraElMes(c.planilla.tipo, c.planilla.fechaFin)).map((c) => mesDe(c.planilla.fechaFin)))];

  for (const mes of meses) {
    const enElMes = { gte: inicioDeMes(mes), lte: finDeMes(mes) };
    const pendiente = await db.planillaDetalle.count({
      where: { empleadoId, planilla: { estado: { in: [...SIN_CERRAR] }, clase: "ORDINARIA", fechaFin: enElMes } },
    });
    if (pendiente > 0) continue;

    const lineas = await db.planillaDetalle.findMany({
      where: { empleadoId, planilla: { estado: { in: [...PAGADAS] }, fechaFin: enElMes } },
      select: {
        planillaId: true, empleadoId: true, deducciones: true,
        salarioBase: true, ausencias: true, incapacidad: true,
        montoHorasExtra: true, bonificaciones: true, otrosIngresos: true, comisiones: true,
        isr: true, rapEmpleado: true, ihssEmpleado: true, impuestoVecinal: true,
        cooperativa: true, prestamos: true, adelantos: true, afpEmpleado: true, otrosDeducciones: true,
        totalDeducciones: true, salarioNeto: true,
      },
      orderBy: { planilla: { fechaFin: "asc" } },
    });
    if (lineas.length === 0) continue;

    const [orden, cobradas] = await Promise.all([nombresEnOrden(db), cobradasSinDetalle(db, lineas)]);
    return {
      mes,
      resumen: resumirIngresos(lineas, { ordenDeducciones: orden, cobradas: lineas.map((l) => cobradas.get(claveDeLinea(l))) }),
      planillas: lineas.length,
    };
  }
  return null;
}
