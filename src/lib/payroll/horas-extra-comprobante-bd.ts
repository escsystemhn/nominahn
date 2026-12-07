/**
 * Para el comprobante: las horas extra de cada línea por recargo (25, 50, 75 y 100 %), como
 * las toma el cálculo de la planilla (`calculo-planilla-bd.ts`): lo fijado para el período en
 * el formato de captura y, en cada recargo sin fijar, lo que suman los marcajes. Con la
 * jornada diurna de los parámetros, que da el valor de la hora.
 *
 * Archivo aparte de `horas-extra-periodo-bd.ts` porque carga los parámetros de ley, que abren
 * la conexión de la aplicación, y aquel lo usa también la importación.
 */

import type { PrismaClient } from "@prisma/client";
import type { HorasExtraBoleta } from "./boleta";
import { claveDeLinea } from "./deducciones-de-linea-bd";
import { horasDelPeriodo, SIN_HORAS } from "./horas-extra-periodo";
import { cargarHorasDelPeriodo } from "./horas-extra-periodo-bd";
import { cargarParametrosLegales } from "./parametros-bd";

/**
 * Sólo de las líneas que pagaron horas extra; `construirBoleta` comprueba que reproduzcan lo
 * pagado antes de mostrarlas por recargo. La llave es `claveDeLinea`.
 */
export async function horasExtraDeLineas(
  db: PrismaClient,
  lineas: ReadonlyArray<{ planillaId: string; empleadoId: string; montoHorasExtra: unknown; planilla: { fechaInicio: Date; fechaFin: Date } }>,
): Promise<Map<string, HorasExtraBoleta>> {
  const salida = new Map<string, HorasExtraBoleta>();
  const conExtra = lineas.filter((l) => Number(l.montoHorasExtra) > 0);
  if (!conExtra.length) return salida;
  const { jornadaHoras } = await cargarParametrosLegales();
  // Una consulta por período, no por persona: el lote puede traer varias planillas.
  const porPeriodo = new Map<string, typeof conExtra>();
  for (const l of conExtra) {
    const k = `${l.planilla.fechaInicio.toISOString()}|${l.planilla.fechaFin.toISOString()}`;
    porPeriodo.set(k, [...(porPeriodo.get(k) ?? []), l]);
  }
  await Promise.all([...porPeriodo.values()].map(async (ls) => {
    const { fechaInicio, fechaFin } = ls[0].planilla;
    const { fijadas, marcajes } = await cargarHorasDelPeriodo(db, [...new Set(ls.map((l) => l.empleadoId))], { desde: fechaInicio, hasta: fechaFin });
    for (const l of ls) {
      salida.set(claveDeLinea(l), { horas: horasDelPeriodo(marcajes.get(l.empleadoId) ?? SIN_HORAS, fijadas.get(l.empleadoId)), jornadaHoras });
    }
  }));
  return salida;
}
