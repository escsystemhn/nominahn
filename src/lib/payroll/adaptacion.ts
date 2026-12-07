/**
 * Período de adaptación (pedido de Edbin, 2026-12-07): mientras la empresa se ajusta al
 * sistema, una planilla PAGADA del mes elegido se puede reabrir para corregir sus
 * deducciones, en lugar de anularla. Lo enciende el administrador en Configuración →
 * Sistema → Período de adaptación, con el mes (el primero de uso, «en este caso
 * noviembre») y, si quiere, una fecha límite; sin fecha, vale hasta que lo apague.
 * Fuera de eso, una planilla pagada sólo se anula (`estado-planilla.ts`).
 *
 * Se guarda en `ConfiguracionSistema` (clave `ADAPTACION_REABRIR_PAGADAS`) como JSON: sin
 * cambio de esquema. El candado de la base (`02-planilla-cerrada-inmutable.sql`) deja
 * cambiar el estado de una planilla cerrada; lo que la congela es estar APROBADA o PAGADA,
 * así que al volver a borrador sus líneas se pueden recalcular como las de cualquier otro.
 *
 * PURO: la lectura y escritura están en `adaptacion-bd.ts`.
 */

export const CLAVE_ADAPTACION = "ADAPTACION_REABRIR_PAGADAS";

export interface Adaptacion {
  activa: boolean;
  /** «2026-11»: las planillas cuyo período termina en ese mes. */
  mes: string;
  /** «2026-12-20»: último día para reabrirlas; null = hasta que se apague. */
  hasta: string | null;
}

const RE_MES = /^\d{4}-(0[1-9]|1[0-2])$/;
const RE_DIA = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export const esMes = (v: unknown): v is string => typeof v === "string" && RE_MES.test(v);
export const esDia = (v: unknown): v is string => typeof v === "string" && RE_DIA.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

/** Lo guardado; dañado o vacío, `null` (apagado). */
export function leerAdaptacion(valor: string | null | undefined): Adaptacion | null {
  if (!valor) return null;
  try {
    const x = JSON.parse(valor) as Partial<Adaptacion>;
    if (typeof x !== "object" || x === null || !esMes(x.mes)) return null;
    return { activa: x.activa === true, mes: x.mes, hasta: esDia(x.hasta) ? x.hasta : null };
  } catch {
    return null;
  }
}

export const textoAdaptacion = (a: Adaptacion): string => JSON.stringify({ activa: a.activa, mes: a.mes, hasta: a.hasta });

const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/** «noviembre de 2026». */
export function nombreDelMes(mes: string): string {
  const [a, m] = mes.split("-").map(Number);
  return `${MESES[m - 1]} de ${a}`;
}

/** «20/12/2026», de una fecha «2026-12-20». */
export const diaLegible = (dia: string) => dia.split("-").reverse().join("/");

/** Una fecha de calendario (`@db.Date`, medianoche UTC) como «2026-11». */
const mesDe = (d: Date) => d.toISOString().slice(0, 7);

export type DecisionReabrir = { ok: true } | { ok: false; motivo: string };

/**
 * Si esta planilla pagada se puede reabrir para corregirla. `hoy`, el día de Honduras como
 * medianoche UTC (`hoyHN()`).
 */
export function puedeReabrirPagada(
  planilla: { estado: string; fechaFin: Date },
  adaptacion: Adaptacion | null,
  hoy: Date,
): DecisionReabrir {
  if (planilla.estado !== "PAGADA") return { ok: false, motivo: "Sólo una planilla pagada se reabre por el período de adaptación." };
  if (!adaptacion?.activa) {
    return { ok: false, motivo: "Una planilla pagada sólo se puede anular: el período de adaptación no está encendido (Configuración → Sistema)." };
  }
  if (mesDe(planilla.fechaFin) !== adaptacion.mes) {
    return { ok: false, motivo: `Una planilla pagada sólo se puede anular: el período de adaptación es para las planillas de ${nombreDelMes(adaptacion.mes)}.` };
  }
  if (adaptacion.hasta && hoy.toISOString().slice(0, 10) > adaptacion.hasta) {
    return { ok: false, motivo: `Una planilla pagada sólo se puede anular: el período de adaptación terminó el ${diaLegible(adaptacion.hasta)}.` };
  }
  return { ok: true };
}

/** «hasta el 20/12/2026» o «mientras el período de adaptación esté encendido». */
export function plazoAdaptacion(a: Adaptacion): string {
  return a.hasta ? `hasta el ${diaLegible(a.hasta)}` : "mientras el período de adaptación esté encendido";
}
