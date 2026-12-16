import { describe, expect, it } from "vitest";
import { rebajarAusencias } from "@/lib/payroll/ausencias-rebajadas";
import { calcularPlanilla, PARAMETROS_DEFAULT, type EntradaCalculoPlanilla } from "@/lib/payroll/calculos-hn";
import { descuentoPorDias } from "@/lib/payroll/dias-trabajados";
import { money } from "@/lib/payroll/money";

const en2 = (r: ReturnType<typeof rebajarAusencias>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.toFixed(2)]));

describe("los días no trabajados rebajan el salario, no son una deducción", () => {
  it("10 de 15 días: el total de ingresos baja lo mismo que las deducciones y el neto no cambia", () => {
    const { dias, monto } = descuentoPorDias({ salarioMensual: money(15000), tipo: "QUINCENAL", diasPagables: 15, diasTrabajados: 10, diasIncapacidad: 0 });
    const r = calcularPlanilla({
      salarioMensual: 15000, tipoPlanilla: "QUINCENAL", diasPagables: 15, diasMes: 15, horasExtra: {}, bonificaciones: 0, otrosIngresos: 0,
      diasAusentes: dias, descuentoAsistencia: monto, otrosDeducciones: 0, afpEmpleado: 0, aniosTrabajados: 2,
    } as EntradaCalculoPlanilla, PARAMETROS_DEFAULT);
    const p = rebajarAusencias(r);
    expect(p.salario.toFixed(2)).toBe("5000.00");
    expect(p.bruto.toFixed(2)).toBe("5000.00");
    expect(p.ausencias.toFixed(2)).toBe("0.00");
    expect(p.bruto.minus(p.deducciones).toFixed(2)).toBe(r.salarioNeto.toFixed(2));
  });

  it("las horas extra siguen en el bruto y sin ausencias no cambia nada", () => {
    expect(en2(rebajarAusencias({ salarioBase: "7500", totalBruto: "7812.50", totalDeducciones: "1570.81", ausencias: "1250" })))
      .toEqual({ rebajado: "1250.00", salario: "6250.00", bruto: "6562.50", deducciones: "320.81", ausencias: "0.00" });
    expect(en2(rebajarAusencias({ salarioBase: 7500, totalBruto: 7500, totalDeducciones: 320.81, ausencias: 0 })))
      .toEqual({ rebajado: "0.00", salario: "7500.00", bruto: "7500.00", deducciones: "320.81", ausencias: "0.00" });
  });

  it("no deja un salario negativo: lo que sobrara sigue como deducción", () => {
    expect(en2(rebajarAusencias({ salarioBase: 1000, totalBruto: 1000, totalDeducciones: 1200, ausencias: 1200 })))
      .toEqual({ rebajado: "1000.00", salario: "0.00", bruto: "0.00", deducciones: "200.00", ausencias: "200.00" });
  });
});
