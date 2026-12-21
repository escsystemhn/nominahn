/**
 * Llenar el archivo de un período con los montos de otro ANTERIOR (pedido de Edbin,
 * 2026-12-21: «algunos valores no cambian»). Se descarga el formato de la quincena nueva ya
 * lleno con lo que se importó para la anterior, se cambia sólo lo que varía y se importa.
 *
 * SÓLO SE TRAEN LOS MONTOS DEL PERÍODO: lo que alguien escribió o importó para aquellas
 * fechas. Lo demás no hace falta copiarlo y sería un error hacerlo:
 *  · lo de cada planilla ya sale solo en todos los períodos, con el monto de hoy;
 *  · las cuotas de préstamos son las que tocan ahora: copiar la de la quincena pasada
 *    cobraría un préstamo que ya se terminó de pagar;
 *  · los días trabajados y las horas extra son de cada quincena.
 *
 * Lo que ya haya escrito en el período nuevo manda sobre lo de la anterior. Nada se guarda
 * al descargar: los montos traídos son propuestas (van en amarillo) y entran al importar.
 *
 * SÓLO PARA PLANILLAS EN BORRADOR O SIN CREAR (Edbin, 2026-12-21): a quien ya tiene la del
 * período nuevo confirmada, aprobada o pagada no se le trae nada, porque no entraría.
 */

import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { MARCA_EN_LUGAR_DE_CUOTA, MARCA_MONTO_PERIODO } from "@/lib/payroll/deducciones";
import { errorDePeriodo, etiquetaPeriodo, mismoPeriodo, type PeriodoPlanilla, type TipoPlanillaPeriodo } from "@/lib/payroll/periodos-planilla";
import {
  ESTADO_PLANILLA, admiteCambios, cargarDeduccionesDelPeriodo, cargarPlanillasDelPeriodo, estadosDelPeriodo, totalDeCelda,
  type EstadoCelda, type PlanillaDelPeriodo,
} from "./montos-periodo";

type Db = PrismaClient | Prisma.TransactionClient;
type Fechas = Pick<PeriodoPlanilla, "desde" | "hasta">;

/** Con qué montos sale el archivo: los que ya hay en el período, los de uno anterior o ninguno. */
export const ORIGENES_MONTOS = ["PERIODO", "ANTERIOR", "BLANCO"] as const;
export type OrigenMontos = (typeof ORIGENES_MONTOS)[number];

const zFecha = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** El período anterior del que se traen los montos. */
export const zAnterior = z.object({ desde: zFecha, hasta: zFecha });

/** Por qué no se pueden traer los montos de ese período, o null. */
export function errorDeAnterior(anterior: Fechas | null | undefined, periodo: Fechas): string | null {
  if (!anterior) return "Elija de qué período se traen los montos.";
  const error = errorDePeriodo(anterior);
  if (error) return error;
  return anterior.desde < periodo.desde ? null : "Los montos se traen de un período anterior al del archivo.";
}

export interface Propuesta {
  /** Lo que dirá cada celda: lo de hoy del período con lo traído encima. */
  estados: Map<string, EstadoCelda>;
  /** `${empleadoId}|${tipoId}` de las celdas que traen un monto del período anterior. */
  traidos: Set<string>;
}

/** Junta lo de hoy del período con los montos del anterior. Pura. */
export function proponerDelAnterior(actuales: ReadonlyMap<string, EstadoCelda>, anteriores: ReadonlyMap<string, EstadoCelda>): Propuesta {
  const estados = new Map(actuales);
  const traidos = new Set<string>();
  for (const [clave, antes] of anteriores) {
    const n = antes.novedad;
    // Lo que se cobró en lugar de una cuota fue de aquella vez: ahora toca la cuota. Y un
    // cero era «no cobrar en este período»: lo de cada planilla vuelve en el siguiente.
    if (!n || n.enLugarDeCuota || n.monto.lessThanOrEqualTo(0)) continue;
    const hoy = actuales.get(clave);
    if (hoy?.novedad) continue;
    const base: EstadoCelda = hoy ?? { novedad: null, cadaPlanilla: n.monto.minus(n.monto), otros: n.monto.minus(n.monto) };
    const propuesto: EstadoCelda = { ...base, novedad: { id: "", monto: n.monto } };
    // Igual a lo que ya se cobraría: no hay nada que traer.
    if (totalDeCelda(propuesto).equals(totalDeCelda(base))) continue;
    estados.set(clave, propuesto);
    traidos.add(clave);
  }
  return { estados, traidos };
}

/** Lo que dirá cada celda del archivo, según de dónde salgan los montos. */
export async function cargarMontosDelArchivo(
  db: Db,
  empleadoIds: readonly string[],
  tipoIds: readonly string[],
  periodo: PeriodoPlanilla,
  origen: OrigenMontos,
  anterior: Fechas | null | undefined,
): Promise<Propuesta> {
  if (origen === "BLANCO") return { estados: new Map(), traidos: new Set() };
  const de = async (p: Fechas) => estadosDelPeriodo(await cargarDeduccionesDelPeriodo(db, empleadoIds, tipoIds, p), p);
  const actuales = await de(periodo);
  if (origen !== "ANTERIOR" || !anterior) return { estados: actuales, traidos: new Set() };
  const planillas = await cargarPlanillasDelPeriodo(db, empleadoIds, periodo);
  const abiertos = new Map([...(await de(anterior))].filter(([clave]) => admiteCambios(planillas.get(clave.split("|")[0]))));
  return proponerDelAnterior(actuales, abiertos);
}

// ─── DE QUÉ PERÍODOS SE PUEDEN TRAER ─────────────────────────────────────────

export interface PeriodoConMontos {
  desde: string;
  hasta: string;
  /** «1.ª quincena de diciembre de 2026», o el rango si no es un período estándar. */
  etiqueta: string;
  /** Cuántos montos se escribieron o importaron para esas fechas. */
  montos: number;
}

export interface PeriodosParaTraer {
  /** Montos que ya hay escritos o importados en el período del archivo. */
  enEste: number;
  anteriores: PeriodoConMontos[];
  /** Personas del archivo cuya planilla de ese período ya no está en borrador: lo suyo no entra. */
  cerradas: { personas: number; de: number; estados: string[] };
}

/** Cuántas personas ya no admiten cambios en el período, y por qué. Pura. */
export function personasCerradas(planillas: ReadonlyMap<string, PlanillaDelPeriodo>, de: number): PeriodosParaTraer["cerradas"] {
  const cerradas = [...planillas.values()].filter((p) => !admiteCambios(p));
  return { personas: cerradas.length, de, estados: [...new Set(cerradas.map((p) => ESTADO_PLANILLA[p.estado]))] };
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const fecha = (s: string) => new Date(`${s}T00:00:00.000Z`);

/** Los días que puede durar un período de cada tipo: una quincena no se llena con lo de un mes. */
const DURACION: Record<TipoPlanillaPeriodo, [number, number]> = { SEMANAL: [1, 10], QUINCENAL: [11, 20], MENSUAL: [21, 45] };
const MAX_ANTERIORES = 8;

/** Agrupa las fechas con montos: el mismo período escrito hasta el 30 y hasta el 31 es uno. Pura. */
export function periodosParaTraer(
  grupos: ReadonlyArray<{ desde: string; hasta: string; montos: number }>,
  periodo: PeriodoPlanilla,
): { enEste: number; anteriores: PeriodoConMontos[] } {
  const [min, max] = DURACION[periodo.tipo];
  let enEste = 0;
  const lista: PeriodoConMontos[] = [];
  for (const g of [...grupos].sort((a, b) => b.desde.localeCompare(a.desde) || b.hasta.localeCompare(a.hasta))) {
    if (mismoPeriodo(g, periodo)) { enEste += g.montos; continue; }
    const dias = (fecha(g.hasta).getTime() - fecha(g.desde).getTime()) / 86_400_000 + 1;
    if (g.desde >= periodo.desde || dias < min || dias > max) continue;
    const igual = lista.find((p) => mismoPeriodo(g, p));
    if (igual) igual.montos += g.montos;
    else lista.push({ desde: g.desde, hasta: g.hasta, etiqueta: etiquetaPeriodo({ tipo: periodo.tipo, desde: g.desde, hasta: g.hasta }), montos: g.montos });
  }
  return { enEste, anteriores: lista.slice(0, MAX_ANTERIORES) };
}

/**
 * Los períodos anteriores con montos de esos empleados, del más reciente al más antiguo,
 * cuántos hay ya en este y a cuántas personas ya no les entra nada.
 */
export async function cargarPeriodosParaTraer(db: Db, empleados: Prisma.EmpleadoWhereInput, periodo: PeriodoPlanilla): Promise<PeriodosParaTraer> {
  // Un año atrás: lo que se repite es lo reciente.
  const limite = fecha(periodo.desde);
  limite.setUTCFullYear(limite.getUTCFullYear() - 1);
  const ids = (await db.empleado.findMany({ where: empleados, select: { id: true } })).map((e) => e.id);
  const [grupos, planillas] = await Promise.all([
    db.deduccionEmpleado.groupBy({
      by: ["fechaInicio", "fechaFin"],
      where: {
        activo: true,
        monto: { gt: 0 },
        observacion: { startsWith: MARCA_MONTO_PERIODO },
        NOT: { observacion: { contains: MARCA_EN_LUGAR_DE_CUOTA } },
        fechaInicio: { gte: limite, lte: fecha(periodo.desde) },
        empleadoId: { in: ids },
      },
      _count: { _all: true },
    }),
    cargarPlanillasDelPeriodo(db, ids, periodo),
  ]);
  return {
    ...periodosParaTraer(
      grupos.flatMap((g) => (g.fechaFin ? [{ desde: iso(g.fechaInicio), hasta: iso(g.fechaFin), montos: g._count._all }] : [])),
      periodo,
    ),
    cerradas: personasCerradas(planillas, ids.length),
  };
}
