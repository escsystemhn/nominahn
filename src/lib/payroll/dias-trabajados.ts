/**
 * Días trabajados del período, escritos a mano en el formato de captura. Pedido de Edbin
 * (2026-12-02): «son días trabajados, no horas; por el momento lo haremos manualmente, el
 * reloj biométrico no está configurado todavía». PURO.
 *
 * Se guardan en `HorasExtraPeriodo.diasTrabajados`, con las fechas exactas del período.
 * En la planilla de esas fechas REEMPLAZAN a lo que diría el reloj: los días con derecho a
 * salario que no se trabajaron se descuentan en la línea de ausencias, a salario diario.
 * Las faltas, el séptimo y las llegadas tarde del reloj no cuentan para ese empleado en
 * ese período: ya están en el número escrito.
 *
 * Los días de incapacidad registrados en el sistema se descuentan aparte (subsidio del
 * IHSS). Por eso se restan antes: da igual si quien llena el formato los cuenta como
 * trabajados o no, no se descuentan dos veces.
 */

import { CERO, money, redondear as centavos, type Money } from "./money";
import { diasConDerechoASalario } from "./calculos-hn";

export type TipoPeriodoDias = "SEMANAL" | "QUINCENAL" | "MENSUAL";

/** Va entre paréntesis debajo del encabezado del formato: así se reconoce la columna. */
export const CODIGO_DIAS = "DIAS";
export const ETIQUETA_DIAS = "Días trabajados";

/** Los días del período por convención de nómina: el mes son 30 aunque el calendario diga 31. */
export function diasDelTipo(tipo: TipoPeriodoDias): number {
  return tipo === "MENSUAL" ? 30 : tipo === "QUINCENAL" ? 15 : 7;
}

const redondear = (n: number) => Math.round(n * 100) / 100;

/**
 * Los días que se pagan si no se escribe nada: los días con derecho a salario en el período,
 * según la fecha de ingreso y la de salida (15 en la quincena completa). Es lo que trae el
 * formato y contra lo que se compara al importar.
 */
export function diasPorOmision(
  empleado: { fechaIngreso: Date; fechaSalida: Date | null },
  periodo: { tipo: TipoPeriodoDias; desde: string; hasta: string },
): number {
  return diasConDerechoASalario({
    fechaIngreso: empleado.fechaIngreso,
    fechaSalida: empleado.fechaSalida,
    desde: new Date(`${periodo.desde}T00:00:00.000Z`),
    hasta: new Date(`${periodo.hasta}T00:00:00.000Z`),
    diasMes: diasDelTipo(periodo.tipo),
  });
}

/**
 * La columna de los días, por su código («(DIAS)», el del formato) o por como la llaman las
 * planillas hechas a mano: «Días trabajados», «Días trab.», «Dias Lab.», «Días laborados»,
 * «Días pagados», «Días».
 */
export function esColumnaDias(cabecera: string): boolean {
  if (/\(\s*DIAS\s*\)\s*$/i.test(cabecera.normalize("NFD").replace(/[̀-ͯ]/g, ""))) return true;
  const t = cabecera.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return /^(no |num |numero de )?dias?( (trabajados?|trab|trabaj|laborados?|lab|labor|pagados?|pag|del periodo))?$/.test(t);
}

export type DecisionDias =
  | { accion: "IGUAL" }
  | { accion: "PONER"; valor: number; antes: number; despues: number }
  | { accion: "QUITAR"; antes: number; despues: number };

/**
 * Qué hacer con la celda de un empleado. `porOmision` son sus días con derecho a salario en
 * el período (15 en la quincena completa; menos si entró o salió en ella). PONER los fija;
 * QUITAR vuelve a lo de siempre cuando lo nuevo es justo eso. Más días de los que tiene
 * derecho no se pagan: cuenta como el período completo.
 */
export function decidirDias(fijado: number | null, porOmision: number, nuevo: number): DecisionDias {
  const tope = Math.min(redondear(nuevo), porOmision);
  const antes = fijado ?? porOmision;
  if (tope === redondear(antes)) return { accion: "IGUAL" };
  if (fijado !== null && tope === porOmision) return { accion: "QUITAR", antes, despues: porOmision };
  return { accion: "PONER", valor: tope, antes, despues: tope };
}

/**
 * Lo que se deja de pagar por los días no trabajados: el salario diario del período por
 * cada día con derecho a salario que no se trabajó, sin contar los de incapacidad (tienen
 * su propia línea). En la quincena y el mes, el diario es el salario mensual entre 30.
 */
export function descuentoPorDias(e: {
  salarioMensual: Money;
  tipo: TipoPeriodoDias;
  /** Días con derecho a salario en el período (por ingreso y salida). */
  diasPagables: number;
  /** Los escritos en el formato. */
  diasTrabajados: number;
  /** Días de incapacidad a cargo del IHSS en el período. */
  diasIncapacidad: number;
}): { dias: number; monto: Money } {
  const diasMes = diasDelTipo(e.tipo);
  const factor = e.tipo === "SEMANAL" ? money(12).div(52) : e.tipo === "QUINCENAL" ? money(0.5) : money(1);
  const dias = Math.max(0, redondear(e.diasPagables - e.diasIncapacidad - e.diasTrabajados));
  const monto = dias === 0 ? CERO : centavos(e.salarioMensual.times(factor).div(diasMes).times(dias));
  return { dias, monto };
}

/** «13 días», «1 día», «12.5 días». */
export function textoDias(n: number): string {
  const v = redondear(n).toLocaleString("es-HN", { maximumFractionDigits: 2 });
  return n === 1 ? "1 día" : `${v} días`;
}
