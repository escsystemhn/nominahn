/** Horas extra del período: lo que necesita la base (ver `horas-extra-periodo.ts`). */

import type { Prisma, PrismaClient } from "@prisma/client";
import { combinarFijadas, sumarMarcajes, type HorasFijadas, type HorasPorRecargo } from "./horas-extra-periodo";
import { finesEquivalentes } from "./periodos-planilla";

type Db = PrismaClient | Prisma.TransactionClient;

const fecha = (d: Date | string) => (d instanceof Date ? d : new Date(`${d}T00:00:00.000Z`));
const dia = (d: Date | string) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);
/** Los últimos días con que se escribe ese período: el 30 y el 31 son el mismo (`finesEquivalentes`). */
const fines = (desde: Date | string, hasta: Date | string) => finesEquivalentes(dia(desde), dia(hasta)).map(fecha);

/** Dónde está el registro de una persona en un período, se haya escrito hasta el 30 o hasta el 31. */
export const registroDelPeriodo = (empleadoId: string, desde: Date | string, hasta: Date | string) =>
  ({ empleadoId, fechaInicio: fecha(desde), fechaFin: { in: fines(desde, hasta) } }) satisfies Prisma.HorasExtraPeriodoWhereInput;

/**
 * Lo fijado para la planilla de `desde` a `hasta`, por empleado: los registros que caen
 * dentro de esas fechas (uno de la quincena en su quincena; uno semanal, en la mensual).
 * Si un mismo período quedó escrito dos veces (hasta el 30 y hasta el 31), vale el último.
 */
export async function cargarHorasFijadas(db: Db, empleadoIds: readonly string[], desde: Date | string, hasta: Date | string): Promise<Map<string, HorasFijadas>> {
  if (!empleadoIds.length) return new Map();
  const filas = await db.horasExtraPeriodo.findMany({
    where: {
      empleadoId: { in: [...empleadoIds] }, fechaInicio: { gte: fecha(desde) },
      fechaFin: { lte: new Date(Math.max(...fines(desde, hasta).map((d) => d.getTime()))) },
    },
    select: { empleadoId: true, fechaInicio: true, fechaFin: true, diurnas: true, mixtas: true, nocturnas: true, feriado: true },
    orderBy: { updatedAt: "desc" },
  });
  const porEmpleado = new Map<string, typeof filas>();
  const vistos = new Set<string>();
  for (const f of filas) {
    const periodo = `${f.empleadoId}|${dia(f.fechaInicio)}|${finesEquivalentes(dia(f.fechaInicio), dia(f.fechaFin)).sort().at(-1)}`;
    if (vistos.has(periodo)) continue;
    vistos.add(periodo);
    porEmpleado.set(f.empleadoId, [...(porEmpleado.get(f.empleadoId) ?? []), f]);
  }
  const salida = new Map<string, HorasFijadas>();
  for (const [id, lista] of porEmpleado) {
    const c = combinarFijadas(lista);
    if (c) salida.set(id, c);
  }
  return salida;
}

/** Lo que suman los marcajes del período, por empleado. */
export async function cargarHorasDeMarcajes(db: Db, empleadoIds: readonly string[], desde: Date | string, hasta: Date | string): Promise<Map<string, HorasPorRecargo>> {
  if (!empleadoIds.length) return new Map();
  const marcajes = await db.marcaje.findMany({
    where: { empleadoId: { in: [...empleadoIds] }, fecha: { gte: fecha(desde), lte: fecha(hasta) } },
    select: { empleadoId: true, horasExtra: true, horasExtraDiurna: true, horasExtraMixta: true, horasExtraNocturna: true, horasFeriado: true },
  });
  const porEmpleado = new Map<string, typeof marcajes>();
  for (const m of marcajes) porEmpleado.set(m.empleadoId, [...(porEmpleado.get(m.empleadoId) ?? []), m]);
  return new Map([...porEmpleado].map(([id, lista]) => [id, sumarMarcajes(lista)]));
}

/**
 * Los días trabajados escritos para el período, por empleado. Sólo los del registro de ese
 * mismo período: los de una quincena no valen para el mes (`dias-trabajados.ts`). Hasta el 30
 * o hasta el 31 es el mismo; si quedó escrito con las dos fechas, vale el último.
 */
export async function cargarDiasFijados(db: Db, empleadoIds: readonly string[], desde: Date | string, hasta: Date | string): Promise<Map<string, number>> {
  if (!empleadoIds.length) return new Map();
  const filas = await db.horasExtraPeriodo.findMany({
    where: { empleadoId: { in: [...empleadoIds] }, fechaInicio: fecha(desde), fechaFin: { in: fines(desde, hasta) } },
    select: { empleadoId: true, diasTrabajados: true },
    orderBy: { updatedAt: "asc" },
  });
  // En orden de escritura: el último de cada persona queda.
  const ultimo = new Map(filas.map((f) => [f.empleadoId, f.diasTrabajados]));
  return new Map([...ultimo].flatMap(([id, d]) => (d === null ? [] : [[id, Number(d)] as const])));
}

/** Lo de hoy de cada empleado en el período: lo que el formato muestra y contra lo que se compara al importar. */
export interface HorasDelPeriodoBd {
  fijadas: Map<string, HorasFijadas>;
  marcajes: Map<string, HorasPorRecargo>;
}

export async function cargarHorasDelPeriodo(db: Db, empleadoIds: readonly string[], periodo: { desde: string | Date; hasta: string | Date }): Promise<HorasDelPeriodoBd> {
  const [fijadas, marcajes] = await Promise.all([
    cargarHorasFijadas(db, empleadoIds, periodo.desde, periodo.hasta),
    cargarHorasDeMarcajes(db, empleadoIds, periodo.desde, periodo.hasta),
  ]);
  return { fijadas, marcajes };
}
