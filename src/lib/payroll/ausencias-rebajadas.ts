/**
 * Los días no trabajados rebajan el salario en vez de aparecer como deducción: «si faltó un
 * día, que diga 14» (comprobante, pedido de Edbin, 2026-12-07) y «da el total de ingresos
 * como si hubiera laborado los 15 días» (planilla, 2026-12-16). PURO.
 *
 * El cálculo guarda el salario completo del período y, aparte, `ausencias`: de ahí salen la
 * partida contable, el ISR y el promedio de la liquidación, que no cambian. Esto es sólo
 * cómo se muestra: salario, bruto y total de deducciones bajan lo mismo, así que el neto es
 * el que se paga. La incapacidad no entra aquí: tiene su propia línea.
 */

import { CERO, maximo, minimo, money, type Money, type MoneyInput } from "./money";

export interface LineaConAusencias {
  salarioBase: MoneyInput;
  totalBruto: MoneyInput;
  totalDeducciones: MoneyInput;
  ausencias: MoneyInput;
}

export interface LineaRebajada {
  /** Lo que se le rebajó al salario por los días no trabajados. */
  rebajado: Money;
  salario: Money;
  bruto: Money;
  deducciones: Money;
  /** Lo que pasara del salario del período; el cálculo no lo permite, así que es cero. */
  ausencias: Money;
}

export function rebajarAusencias(l: LineaConAusencias): LineaRebajada {
  const salario = money(l.salarioBase);
  const ausencias = maximo(l.ausencias, CERO);
  const rebajado = minimo(ausencias, salario);
  return {
    rebajado,
    salario: salario.minus(rebajado),
    bruto: money(l.totalBruto).minus(rebajado),
    deducciones: money(l.totalDeducciones).minus(rebajado),
    ausencias: ausencias.minus(rebajado),
  };
}
