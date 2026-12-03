import { describe, it, expect } from "vitest";
import {
  describirComisiones, errorDeMeses, mesAnteriorA, mesDeFecha, nombreArchivoComisiones, nombreMes, rangoDelMes, textoMesVentas,
} from "@/lib/payroll/planilla-comisiones";
import { construirBoleta, type DetalleBoleta } from "@/lib/payroll/boleta";
import { filasDelTrabajador, tituloDelComprobante } from "@/lib/payroll/comprobante";
import { generarPartidaContable, type DetalleParaPartida } from "@/lib/payroll/partida-contable";
import { columnasDetalle, consolidarPorEmpleado, type LineaPlanilla } from "@/lib/reportes/planilla-estructura";
import { CERO, money } from "@/lib/payroll/money";

const d = (s: string) => new Date(`${s}T00:00:00Z`);

describe("fechas de la planilla de comisiones", () => {
  it("el mes de pago va del primer al último día", () => {
    const { desde, hasta } = rangoDelMes("2026-02");
    expect(desde.toISOString().slice(0, 10)).toBe("2026-02-01");
    expect(hasta.toISOString().slice(0, 10)).toBe("2026-02-28");
    expect(mesDeFecha(rangoDelMes("2026-12").hasta)).toBe("2026-12");
  });

  it("el mes anterior cruza el año", () => {
    expect(mesAnteriorA("2026-11")).toBe("2026-10");
    expect(mesAnteriorA("2027-01")).toBe("2026-12");
  });

  it("las ventas no pueden ser de después del pago ni de más de un año antes", () => {
    expect(errorDeMeses("2026-11", "2026-10")).toBeNull();
    expect(errorDeMeses("2026-11", "2026-11")).toBeNull();
    expect(errorDeMeses("2026-11", "2025-11")).toBeNull();
    expect(errorDeMeses("2026-11", "2026-12")).toMatch(/posterior/);
    expect(errorDeMeses("2026-11", "2025-10")).toMatch(/más de un año/);
    expect(errorDeMeses("2026-13", "2026-10")).toMatch(/mes de pago/);
    expect(errorDeMeses("2026-11", "")).toMatch(/mes de las ventas/);
  });

  it("textos: «Ventas de octubre de 2026, pagadas en noviembre de 2026»", () => {
    expect(nombreMes("2026-10")).toBe("octubre de 2026");
    expect(textoMesVentas(d("2026-10-01"))).toBe("octubre de 2026");
    expect(textoMesVentas(null)).toBeNull();
    expect(describirComisiones({ fechaInicio: d("2026-11-01"), mesVentas: d("2026-10-01") })).toBe("Ventas de octubre de 2026, pagadas en noviembre de 2026");
    expect(describirComisiones({ fechaInicio: d("2026-11-01"), mesVentas: null })).toBe("Pagadas en noviembre de 2026");
  });

  it("nombre del archivo sin tildes ni espacios", () => {
    expect(nombreArchivoComisiones("Pagsa San Pedro Sula", d("2026-11-01"))).toBe("comisiones_Pagsa-San-Pedro-Sula_2026-11.xlsx");
    expect(nombreArchivoComisiones("Tegucigalpa · Comayagüela", d("2026-11-01"))).toBe("comisiones_Tegucigalpa-Comayaguela_2026-11.xlsx");
  });
});

// Una línea de comisiones tal como la escribe `escribirLineasComisiones`.
const CEROS = {
  salarioBase: 0, montoHorasExtra: 0, bonificaciones: 0, otrosIngresos: 0, ihssEmpleado: 0, ivmEmpleado: 0, rapEmpleado: 0,
  impuestoVecinal: 0, ausencias: 0, incapacidad: 0, ihssEmpleador: 0, rapEmpleador: 0, infop: 0, reservaLaboral: 0, ivmEmpleador: 0,
  provision13vo: 0, provision14vo: 0, provisionVacaciones: 0, diasTrabajados: 0, horasExtra: 0,
};
const lineaComision = {
  ...CEROS,
  comisiones: "15000.00", totalBruto: "15000.00", isr: "820.50", prestamos: "1000.00", adelantos: 0, cooperativa: "250.00",
  afpEmpleado: "200.00", otrosDeducciones: "100.00", totalDeducciones: "2370.50", salarioNeto: "12629.50",
  deducciones: [
    { codigo: "PREST-CXC", nombre: "Préstamo CxC", monto: "1000.00" },
    { codigo: "COOP-ELGA", nombre: "Cooperativa ELGA", monto: "250.00" },
    { codigo: "AFP-FICO", nombre: "AFP Ficohsa", monto: "200.00" },
    { codigo: "SEG-MED", nombre: "Seguro médico", monto: "100.00" },
  ],
};

describe("la partida de una planilla de comisiones", () => {
  it("lleva la comisión al gasto de comisiones y cuadra", () => {
    const p = generarPartidaContable([lineaComision as unknown as DetalleParaPartida]);
    expect(p.cuadra).toBe(true);
    const comision = p.lineas.find((l) => l.clave === "comisiones")!;
    expect(comision.cuenta).toBe("610206");
    expect(comision.debe.toFixed(2)).toBe("15000.00");
    expect(p.lineas.some((l) => l.clave === "sueldos")).toBe(false);
    expect(p.lineas.find((l) => l.clave === "isrPorPagar")!.haber.toFixed(2)).toBe("820.50");
    expect(p.lineas.find((l) => l.clave === "sueldosPorPagar")!.haber.toFixed(2)).toBe("12629.50");
  });

  it("una línea ordinaria sin el campo sigue igual", () => {
    const ordinaria = { ...CEROS, salarioBase: "10000.00", totalBruto: "10000.00", isr: 0, prestamos: 0, adelantos: 0, cooperativa: 0, afpEmpleado: 0, otrosDeducciones: 0, totalDeducciones: 0, salarioNeto: "10000.00" };
    const p = generarPartidaContable([ordinaria as unknown as DetalleParaPartida]);
    expect(p.cuadra).toBe(true);
    expect(p.lineas.some((l) => l.clave === "comisiones")).toBe(false);
  });
});

describe("el comprobante de comisiones", () => {
  const ctx = {
    empresa: { nombre: "Empresa", rtn: "08011999000001" },
    empleado: { codigo: "V001", identidad: "0801199900001", primerNombre: "Ana", primerApellido: "López", salarioBase: 12000 },
    planilla: { tipo: "MENSUAL", clase: "COMISIONES", mesVentas: d("2026-10-01"), fechaInicio: d("2026-11-01"), fechaFin: d("2026-11-30"), estado: "APROBADA" },
  };

  it("dice qué ventas paga, lleva la comisión en ingresos y no muestra días ni sueldo", () => {
    const b = construirBoleta(lineaComision as unknown as DetalleBoleta, ctx);
    expect(b.tipoPlanilla).toBe("Planilla de comisiones");
    expect(b.periodo).toBe("Ventas de octubre de 2026, pagadas en noviembre de 2026");
    expect(b.ingresos.map(([n]) => n)).toEqual(["Comisiones"]);
    expect(b.deducciones.map(([n]) => n)).toEqual(expect.arrayContaining(["ISR retenido", "Préstamo CxC", "Cooperativa ELGA", "AFP Ficohsa", "Seguro médico"]));
    expect(b.salarioMensual).toBeNull();
    expect(filasDelTrabajador(b).flat().map(([n]) => n)).not.toContain("Días trabajados");
    expect(tituloDelComprobante(b)).toBe("Comprobante de comisiones — Ventas de octubre de 2026, pagadas en noviembre de 2026");
  });

  it("el de una ordinaria no cambia", () => {
    const b = construirBoleta({ ...lineaComision, comisiones: 0, salarioBase: "15000.00", diasTrabajados: 30 } as unknown as DetalleBoleta,
      { ...ctx, planilla: { ...ctx.planilla, clase: "ORDINARIA", mesVentas: null } });
    expect(b.tipoPlanilla).toBe("Planilla mensual");
    expect(b.ingresos.map(([n]) => n)).toEqual(["Salario base"]);
    expect(tituloDelComprobante(b)).toMatch(/^Comprobante de pago del /);
  });
});

describe("la planilla detallada impresa", () => {
  const base = (o: Partial<LineaPlanilla>): LineaPlanilla => ({
    empleadoId: "e1", nombre: "Ana", ubicacion: { sucursal: { id: "s", nombre: "S" }, division: null, departamento: { id: "d", nombre: "D" } },
    dias: 0, salario: CERO, horasExtra: CERO, otrosIngresos: CERO, devengado: CERO, ihss: CERO, rap: CERO, isr: CERO, vecinal: CERO,
    porTipo: new Map(), ausencias: CERO, incapacidad: CERO, deducciones: CERO, neto: CERO, patronal: CERO, ...o,
  });

  it("sólo de comisiones: columna «Comisiones», sin salario, horas extra, IHSS ni RAP en cero", () => {
    const cols = columnasDetalle([base({ comisiones: money(15000), devengado: money(15000), isr: money(820.5), neto: money(14179.5) })]).map((c) => c.titulo);
    expect(cols).toContain("Comisiones");
    expect(cols).toContain("ISR");
    expect(cols).not.toContain("Salario");
    expect(cols).not.toContain("IHSS");
    expect(cols).not.toContain("RAP");
  });

  it("mezclada con la ordinaria (el mes): las columnas de siempre y la de comisiones, sumadas por persona", () => {
    const lineas = consolidarPorEmpleado([
      base({ salario: money(10000), devengado: money(10000), ihss: money(300), neto: money(9700), dias: 30 }),
      base({ comisiones: money(5000), devengado: money(5000), neto: money(5000) }),
    ]);
    expect(lineas).toHaveLength(1);
    expect(lineas[0].comisiones?.toFixed(2)).toBe("5000.00");
    expect(lineas[0].devengado.toFixed(2)).toBe("15000.00");
    const cols = columnasDetalle(lineas).map((c) => c.titulo);
    expect(cols.slice(0, 5)).toEqual(["Salario", "Horas extra", "Otros ingresos", "Comisiones", "Total devengado"]);
    expect(cols).toContain("IHSS");
  });

  it("sin comisiones, las columnas de siempre", () => {
    const cols = columnasDetalle([base({ salario: money(10000), devengado: money(10000), neto: money(10000) })]).map((c) => c.titulo);
    expect(cols).not.toContain("Comisiones");
    expect(cols.slice(0, 4)).toEqual(["Salario", "Horas extra", "Otros ingresos", "Total devengado"]);
  });
});
