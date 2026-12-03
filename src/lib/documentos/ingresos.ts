/**
 * La tabla de ingresos de la constancia con ingresos (pedido de Edbin, 2026-12-03, con su
 * formato: Detalle | Mensual, salario ordinario, otros ingresos, deducciones, neto). PURO.
 *
 * Los montos son los del ÚLTIMO MES PAGADO: la suma de las líneas de las planillas aprobadas
 * o pagadas de ese mes (las dos quincenas o la mensual, y las comisiones). Cuadran con los
 * comprobantes de ese mes. Ver `ingresos-bd.ts` para cuál mes es.
 *
 * - Salario ordinario: lo devengado de salario, ya sin ausencias ni incapacidad. En la
 *   planilla esas dos van como deducción; en una constancia confunden, y el neto no cambia.
 * - Otros ingresos: horas extra, bonificaciones, otros ingresos y comisiones, en una línea.
 * - Deducciones: ISR, RAP y Seguro social siempre (aunque sean 0.00); el vecinal si se cobró;
 *   después cada deducción del empleado con su nombre, en el orden de las columnas de la
 *   planilla (Edbin eligió «Ley + las del empleado»).
 * - Ingresos netos: lo que se le pagó. Si las filas no llegan a lo que dicen las líneas
 *   (una línea vieja sin detalle), la diferencia va en «Otras deducciones» para que la tabla
 *   cuadre con lo pagado.
 */

import { CERO, money, sumar, type Money, type MoneyInput } from "@/lib/payroll/money";
import { columnasDeDeducciones, deduccionesPorNombre, type LineaConDeducciones } from "@/lib/payroll/deducciones-de-linea";
import type { FilaTabla, TablaDoc } from "./bloques";

/** Lo que hace falta de una línea de planilla. */
export interface LineaIngresos extends LineaConDeducciones {
  salarioBase: MoneyInput;
  ausencias: MoneyInput;
  incapacidad?: MoneyInput | null;
  montoHorasExtra: MoneyInput;
  bonificaciones: MoneyInput;
  otrosIngresos: MoneyInput;
  comisiones?: MoneyInput | null;
  isr: MoneyInput;
  rapEmpleado: MoneyInput;
  ihssEmpleado: MoneyInput;
  impuestoVecinal: MoneyInput;
  totalDeducciones: MoneyInput;
  salarioNeto: MoneyInput;
}

export const ROTULOS_INGRESOS = {
  columnas: ["Detalle", "Mensual"] as [string, string],
  salario: "Salario ordinario",
  otros: "Otros ingresos",
  totalIngresos: "Total ingresos",
  deducciones: "Deducciones",
  isr: "Impuesto sobre la renta",
  rap: "RAP",
  ihss: "Seguro social (IHSS)",
  vecinal: "Impuesto vecinal",
  otrasDeducciones: "Otras deducciones",
  totalDeducciones: "Total deducciones",
  neto: "Ingresos netos",
} as const;

export interface ResumenIngresos {
  salarioOrdinario: Money;
  otrosIngresos: Money;
  totalIngresos: Money;
  deducciones: Array<{ concepto: string; monto: Money }>;
  totalDeducciones: Money;
  neto: Money;
}

/**
 * Los totales del mes. `cobradas`: lo cobrado por tipo de cada línea vieja que no guardó su
 * detalle, en el mismo orden que `lineas` (ver `cobradasSinDetalle`).
 */
export function resumirIngresos(
  lineas: readonly LineaIngresos[],
  o: { ordenDeducciones?: readonly string[]; cobradas?: ReadonlyArray<ReadonlyArray<{ nombre: string; monto: MoneyInput }> | undefined> } = {},
): ResumenIngresos {
  const suma = (f: (l: LineaIngresos) => MoneyInput | null | undefined) => sumar(...lineas.map((l) => money(f(l) ?? 0)));

  const descuentos = suma((l) => sumar(l.ausencias, l.incapacidad ?? 0));
  const salarioOrdinario = suma((l) => l.salarioBase).minus(descuentos);
  const otrosIngresos = suma((l) => sumar(l.montoHorasExtra, l.bonificaciones, l.otrosIngresos, l.comisiones ?? 0));
  const totalIngresos = salarioOrdinario.plus(otrosIngresos);

  // Por tipo, sumando las líneas del mes; el nombre es la llave, como en las columnas.
  const mapas = lineas.map((l, i) => deduccionesPorNombre(l, o.cobradas?.[i]));
  const porNombre = new Map<string, Money>();
  for (const m of mapas) for (const [nombre, monto] of m) porNombre.set(nombre, (porNombre.get(nombre) ?? CERO).plus(monto));
  const deEmpleado = columnasDeDeducciones([porNombre], o.ordenDeducciones ?? []).map((nombre) => ({ concepto: nombre, monto: porNombre.get(nombre)! }));

  const vecinal = suma((l) => l.impuestoVecinal);
  const filas: Array<{ concepto: string; monto: Money }> = [
    { concepto: ROTULOS_INGRESOS.isr, monto: suma((l) => l.isr) },
    { concepto: ROTULOS_INGRESOS.rap, monto: suma((l) => l.rapEmpleado) },
    { concepto: ROTULOS_INGRESOS.ihss, monto: suma((l) => l.ihssEmpleado) },
    ...(vecinal.isZero() ? [] : [{ concepto: ROTULOS_INGRESOS.vecinal, monto: vecinal }]),
    ...deEmpleado,
  ];

  // Lo que las líneas dicen que se dedujo, sin ausencias ni incapacidad (ya restadas del salario).
  const deduccionesDeLineas = suma((l) => l.totalDeducciones).minus(descuentos);
  const diferencia = deduccionesDeLineas.minus(sumar(...filas.map((f) => f.monto)));
  if (!diferencia.isZero()) filas.push({ concepto: ROTULOS_INGRESOS.otrasDeducciones, monto: diferencia });

  const totalDeducciones = sumar(...filas.map((f) => f.monto));
  return { salarioOrdinario, otrosIngresos, totalIngresos, deducciones: filas, totalDeducciones, neto: totalIngresos.minus(totalDeducciones) };
}

/** La tabla de la constancia, lista para el texto del documento. */
export function tablaDeIngresos(r: ResumenIngresos, o: { formato: (n: number) => string; nota?: string }): TablaDoc {
  const f = (m: Money) => o.formato(m.toNumber());
  const fila = (tipo: FilaTabla["tipo"], concepto: string, monto = ""): FilaTabla => ({ tipo, concepto, monto });
  return {
    columnas: ROTULOS_INGRESOS.columnas,
    filas: [
      fila("concepto", ROTULOS_INGRESOS.salario, f(r.salarioOrdinario)),
      fila("concepto", ROTULOS_INGRESOS.otros, f(r.otrosIngresos)),
      fila("total", ROTULOS_INGRESOS.totalIngresos, f(r.totalIngresos)),
      fila("seccion", ROTULOS_INGRESOS.deducciones),
      ...r.deducciones.map((d) => fila("concepto", d.concepto, f(d.monto))),
      fila("total", ROTULOS_INGRESOS.totalDeducciones, f(r.totalDeducciones)),
      fila("neto", ROTULOS_INGRESOS.neto, f(r.neto)),
    ],
    ...(o.nota ? { nota: o.nota } : {}),
  };
}

const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/** «noviembre de 2026» para un mes «2026-11». */
export function textoMes(mes: string): string {
  const [a, m] = mes.split("-").map(Number);
  return `${MESES[m - 1]} de ${a}`;
}
