import { describe, it, expect } from "vitest";
import { bloques, leerTabla, tablaComoTexto, type TablaDoc } from "./bloques";
import { resumirIngresos, tablaDeIngresos, textoMes, type LineaIngresos } from "./ingresos";
import { cierraElMes } from "./ingresos-bd";
import { encabezadoLegal } from "@/lib/payroll/boleta";

const f = (s: string) => new Date(`${s}T00:00:00Z`);
const formato = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Una línea de planilla en cero, para pisar sólo lo que importa. */
const linea = (o: Partial<LineaIngresos>): LineaIngresos => ({
  salarioBase: 0, ausencias: 0, incapacidad: 0, montoHorasExtra: 0, bonificaciones: 0, otrosIngresos: 0, comisiones: 0,
  isr: 0, rapEmpleado: 0, ihssEmpleado: 0, impuestoVecinal: 0,
  cooperativa: 0, prestamos: 0, adelantos: 0, afpEmpleado: 0, otrosDeducciones: 0,
  totalDeducciones: 0, salarioNeto: 0, deducciones: [],
  ...o,
});

describe("la tabla dentro del texto del documento", () => {
  const tabla: TablaDoc = {
    columnas: ["Detalle", "Mensual"],
    filas: [
      { tipo: "concepto", concepto: "Salario ordinario", monto: "11,080.00" },
      { tipo: "seccion", concepto: "Deducciones", monto: "" },
      { tipo: "neto", concepto: "Ingresos netos", monto: "10,000.00" },
    ],
    nota: "Montos en lempiras de noviembre de 2026.",
  };

  it("va y vuelve igual, en un solo párrafo", () => {
    const texto = `Antes:\n\n${tablaComoTexto(tabla)}\n\nDespués.`;
    expect(tablaComoTexto(tabla)).not.toContain("\n");
    expect(bloques(texto)).toEqual([
      { tipo: "parrafo", texto: "Antes:" },
      { tipo: "tabla", tabla },
      { tipo: "parrafo", texto: "Después." },
    ]);
  });

  it("una mal escrita se queda como texto", () => {
    expect(leerTabla("[[tabla:{no es json}]]")).toBeNull();
    expect(leerTabla('[[tabla:{"columnas":["A"],"filas":[]}]]')).toBeNull();
    expect(leerTabla('[[tabla:{"columnas":["A","B"],"filas":[{"tipo":"otro","concepto":"x","monto":"1"}]}]]')).toBeNull();
    expect(bloques("[[tabla:{roto}]]")).toEqual([{ tipo: "parrafo", texto: "[[tabla:{roto}]]" }]);
  });
});

describe("los ingresos del último mes pagado", () => {
  // Dos quincenas y la planilla de comisiones de noviembre (ficticias).
  const q1 = linea({
    salarioBase: "6000.00", montoHorasExtra: "250.00", isr: "120.00", rapEmpleado: "55.10", ihssEmpleado: "297.58",
    deducciones: [{ codigo: "PMED", nombre: "Plan médico", monto: "200.00" }, { codigo: "PRAP", nombre: "Préstamo RAP", monto: "650.00" }],
    totalDeducciones: "1322.68", salarioNeto: "4927.32",
  });
  const q2 = linea({
    salarioBase: "6000.00", ausencias: "400.00", isr: "120.00", rapEmpleado: "55.10", ihssEmpleado: "297.58",
    deducciones: [{ codigo: "PMED", nombre: "Plan médico", monto: "200.00" }, { codigo: "PRAP", nombre: "Préstamo RAP", monto: "650.00" }],
    totalDeducciones: "1722.68", salarioNeto: "4277.32",
  });
  const comisiones = linea({ comisiones: "7500.00", totalDeducciones: "0", salarioNeto: "7500.00" });

  it("suma el mes: ausencias fuera del salario, lo variable en otros ingresos, neto igual a lo pagado", () => {
    const r = resumirIngresos([q1, q2, comisiones], { ordenDeducciones: ["Préstamo RAP", "Plan médico"] });
    expect(r.salarioOrdinario.toFixed(2)).toBe("11600.00");
    expect(r.otrosIngresos.toFixed(2)).toBe("7750.00");
    expect(r.totalIngresos.toFixed(2)).toBe("19350.00");
    // Ley primero, siempre; luego las del empleado en el orden de la empresa.
    expect(r.deducciones.map((d) => [d.concepto, d.monto.toFixed(2)])).toEqual([
      ["Impuesto sobre la renta", "240.00"],
      ["RAP", "110.20"],
      ["Seguro social (IHSS)", "595.16"],
      ["Préstamo RAP", "1300.00"],
      ["Plan médico", "400.00"],
    ]);
    expect(r.totalDeducciones.toFixed(2)).toBe("2645.36");
    expect(r.neto.toFixed(2)).toBe("16704.64");
    expect(r.neto.toFixed(2)).toBe((4927.32 + 4277.32 + 7500).toFixed(2));
  });

  it("ISR, RAP y Seguro social salen aunque sean cero; el vecinal sólo si se cobró", () => {
    const sinNada = resumirIngresos([linea({ salarioBase: "10000.00", salarioNeto: "10000.00" })]);
    expect(sinNada.deducciones.map((d) => d.concepto)).toEqual(["Impuesto sobre la renta", "RAP", "Seguro social (IHSS)"]);
    const conVecinal = resumirIngresos([linea({ salarioBase: "10000.00", impuestoVecinal: "120.00", totalDeducciones: "120.00", salarioNeto: "9880.00" })]);
    expect(conVecinal.deducciones.map((d) => d.concepto)).toEqual(["Impuesto sobre la renta", "RAP", "Seguro social (IHSS)", "Impuesto vecinal"]);
  });

  it("una línea vieja sin detalle usa lo cobrado; si no cuadra, la diferencia va en «Otras deducciones»", () => {
    const vieja = linea({ salarioBase: "10000.00", prestamos: "500.00", otrosDeducciones: "200.00", totalDeducciones: "750.00", salarioNeto: "9250.00", deducciones: null });
    const conCobradas = resumirIngresos([vieja], { cobradas: [[{ nombre: "Préstamo empresa", monto: "500.00" }, { nombre: "Cooperativa", monto: "200.00" }]] });
    expect(conCobradas.deducciones.slice(3).map((d) => [d.concepto, d.monto.toFixed(2)])).toEqual([
      ["Préstamo empresa", "500.00"],
      ["Cooperativa", "200.00"],
      ["Otras deducciones", "50.00"],
    ]);
    expect(conCobradas.neto.toFixed(2)).toBe("9250.00");
  });

  it("la tabla lleva el formato de la constancia", () => {
    const t = tablaDeIngresos(resumirIngresos([q1, q2, comisiones]), { formato, nota: "Montos en lempiras de noviembre de 2026." });
    expect(t.columnas).toEqual(["Detalle", "Mensual"]);
    expect(t.filas.map((x) => `${x.tipo}|${x.concepto}|${x.monto}`)).toEqual([
      "concepto|Salario ordinario|11,600.00",
      "concepto|Otros ingresos|7,750.00",
      "total|Total ingresos|19,350.00",
      "seccion|Deducciones|",
      "concepto|Impuesto sobre la renta|240.00",
      "concepto|RAP|110.20",
      "concepto|Seguro social (IHSS)|595.16",
      "concepto|Plan médico|400.00",
      "concepto|Préstamo RAP|1,300.00",
      "total|Total deducciones|2,645.36",
      "neto|Ingresos netos|16,704.64",
    ]);
    expect(t.nota).toBe("Montos en lempiras de noviembre de 2026.");
    expect(textoMes("2026-11")).toBe("noviembre de 2026");
  });
});

describe("cuándo una planilla cierra su mes", () => {
  it("la segunda quincena y la mensual sí; la primera quincena no; la semanal si es la última semana", () => {
    expect(cierraElMes("QUINCENAL", f("2026-11-30"))).toBe(true);
    expect(cierraElMes("QUINCENAL", f("2026-11-15"))).toBe(false);
    expect(cierraElMes("MENSUAL", f("2026-10-31"))).toBe(true);
    expect(cierraElMes("MENSUAL", f("2026-02-28"))).toBe(true);
    expect(cierraElMes("SEMANAL", f("2026-11-27"))).toBe(true);
    expect(cierraElMes("SEMANAL", f("2026-11-20"))).toBe(false);
  });
});

describe("el membrete de la constancia", () => {
  const empresa = { nombre: "Comercial del Valle, S. de R.L.", rtn: "05019000123456", direccion: "Dirección principal", telefono: "2550-0000" };

  it("con la jerarquía de nómina: grupo y sucursal, y paga quien tiene RTN", () => {
    const e = encabezadoLegal(empresa, { nombre: "Grupo Norte", rtn: "08019000654321", direccion: "Barrio El Centro", telefono: "2550-1111" }, { nombre: "Mayoreo" }, true);
    expect(e.nombre).toBe("Grupo Norte");
    expect(e.rtn).toBe("08019000654321");
    // El grupo que ya encabeza no se repite; la sucursal donde trabaja, sí.
    expect(e.ubicacion).toEqual(["Sucursal Mayoreo"]);
    expect(e.direccion).toBe("Barrio El Centro");
  });

  it("sin jerarquía: la sucursal, salvo que se llame igual que la empresa", () => {
    expect(encabezadoLegal(empresa, { nombre: "La Ceiba" }, null, false).ubicacion).toEqual(["Sucursal La Ceiba"]);
    expect(encabezadoLegal(empresa, { nombre: "Comercial del Valle, S. de R.L." }, null, false).ubicacion).toEqual([]);
    expect(encabezadoLegal(empresa, { nombre: "La Ceiba" }, null, false).direccion).toBe("Dirección principal");
  });
});
