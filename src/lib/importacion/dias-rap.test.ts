/**
 * Días trabajados en el formato y retención del RAP en manual (pedido de Edbin, 2026-12-02).
 */
import { describe, it, expect } from "vitest";
import ExcelJS from "exceljs";
import { money } from "@/lib/payroll/money";
import { calcularPlanilla, PARAMETROS_DEFAULT, type EntradaCalculoPlanilla } from "@/lib/payroll/calculos-hn";
import { decidirDias, descuentoPorDias, diasPorOmision, esColumnaDias } from "@/lib/payroll/dias-trabajados";
import { esColumnaRap } from "@/lib/deducciones/tipos";
import { columnasDelFormato, construirFormato, construirFormatoGrupo, encabezadoDosLineas, notasFormato, type DatosFormato } from "@/lib/importacion/formato-captura";
import {
  armarMatriz, ETIQUETA_RAP, validarMontos,
  type ContextoMontos, type EmpleadoMatriz, type EstadoCelda, type OperacionDiasTrabajados, type OperacionMonto, type TipoColumna,
} from "@/lib/importacion/montos-periodo";
import { xlsxATexto } from "@/lib/importacion/xlsx";

const PERIODO = { tipo: "QUINCENAL" as const, desde: "2026-12-01", hasta: "2026-12-15" };
const d = (s: string) => new Date(`${s}T00:00:00Z`);

// ─── Días trabajados: lo puro ───────────────────────────────────────────────

describe("la columna de los días trabajados", () => {
  it("se reconoce por su código o por como la llaman las planillas", () => {
    for (const c of ["Días trabajados", "Dias Trab.", "Días laborados", "DIAS LAB", "Días", "Días pagados", "Días trabajados (DIAS)", "trabajados (DIAS)", "No. días"]) {
      expect(esColumnaDias(c), c).toBe(true);
    }
    for (const c of ["Días de vacaciones", "Horas extra 25 %", "Salario", "Total días", "Dietas"]) expect(esColumnaDias(c), c).toBe(false);
  });
});

describe("cuántos días se pagan si no se escribe nada", () => {
  it("la quincena completa son 15; quien entró el 5 tiene 11; quien salió el 10, 10", () => {
    expect(diasPorOmision({ fechaIngreso: d("2020-01-01"), fechaSalida: null }, PERIODO)).toBe(15);
    expect(diasPorOmision({ fechaIngreso: d("2026-12-05"), fechaSalida: null }, PERIODO)).toBe(11);
    expect(diasPorOmision({ fechaIngreso: d("2020-01-01"), fechaSalida: d("2026-12-10") }, PERIODO)).toBe(10);
    expect(diasPorOmision({ fechaIngreso: d("2020-01-01"), fechaSalida: null }, { tipo: "MENSUAL", desde: "2026-12-01", hasta: "2026-12-31" })).toBe(30);
  });
});

describe("qué hacer con los días escritos", () => {
  it("igual a lo de hoy, nada; menos, se fija; volver a todos sus días quita lo fijado", () => {
    expect(decidirDias(null, 15, 15)).toEqual({ accion: "IGUAL" });
    expect(decidirDias(null, 15, 13)).toEqual({ accion: "PONER", valor: 13, antes: 15, despues: 13 });
    expect(decidirDias(13, 15, 12.5)).toEqual({ accion: "PONER", valor: 12.5, antes: 13, despues: 12.5 });
    expect(decidirDias(13, 15, 13)).toEqual({ accion: "IGUAL" });
    expect(decidirDias(13, 15, 15)).toEqual({ accion: "QUITAR", antes: 13, despues: 15 });
  });
  it("más días de los que tiene derecho cuenta como el período completo", () => {
    expect(decidirDias(null, 11, 15)).toEqual({ accion: "IGUAL" });
    expect(decidirDias(9, 11, 15)).toEqual({ accion: "QUITAR", antes: 9, despues: 11 });
  });
});

describe("lo que se descuenta por los días no trabajados", () => {
  it("quincena con 24,000 al mes y 13 días: dos días a 800", () => {
    const r = descuentoPorDias({ salarioMensual: money(24000), tipo: "QUINCENAL", diasPagables: 15, diasTrabajados: 13, diasIncapacidad: 0 });
    expect(r.dias).toBe(2);
    expect(r.monto.toFixed(2)).toBe("1600.00");
  });
  it("los días de incapacidad no se descuentan dos veces, se cuenten o no como trabajados", () => {
    // 3 días de incapacidad: con 12 escritos (no los contó) o con 15 (sí los contó), nada más que descontar.
    expect(descuentoPorDias({ salarioMensual: money(24000), tipo: "QUINCENAL", diasPagables: 15, diasTrabajados: 12, diasIncapacidad: 3 }).dias).toBe(0);
    expect(descuentoPorDias({ salarioMensual: money(24000), tipo: "QUINCENAL", diasPagables: 15, diasTrabajados: 15, diasIncapacidad: 3 }).dias).toBe(0);
    expect(descuentoPorDias({ salarioMensual: money(24000), tipo: "QUINCENAL", diasPagables: 15, diasTrabajados: 10, diasIncapacidad: 3 }).dias).toBe(2);
  });
  it("mensual de 30,000 con 28.5 días: día y medio a 1,000", () => {
    expect(descuentoPorDias({ salarioMensual: money(30000), tipo: "MENSUAL", diasPagables: 30, diasTrabajados: 28.5, diasIncapacidad: 0 }).monto.toFixed(2)).toBe("1500.00");
  });
  it("en la planilla: el salario de la quincena menos los días que faltan, en la línea de ausencias", () => {
    const entrada: EntradaCalculoPlanilla = {
      salarioMensual: 24000, tipoPlanilla: "QUINCENAL", diasPagables: 15, diasMes: 15, horasExtra: {}, bonificaciones: 0, otrosIngresos: 0,
      diasAusentes: 2, descuentoAsistencia: descuentoPorDias({ salarioMensual: money(24000), tipo: "QUINCENAL", diasPagables: 15, diasTrabajados: 13, diasIncapacidad: 0 }).monto,
      otrosDeducciones: 0, afpEmpleado: 0, aniosTrabajados: 3,
    };
    const r = calcularPlanilla(entrada, PARAMETROS_DEFAULT);
    expect(r.salarioBase.toFixed(2)).toBe("12000.00");
    expect(r.ausencias.toFixed(2)).toBe("1600.00");
  });
});

// ─── RAP en manual: el motor ────────────────────────────────────────────────

describe("la retención del RAP escrita para el período", () => {
  const base: EntradaCalculoPlanilla = {
    salarioMensual: 40000, tipoPlanilla: "QUINCENAL", diasPagables: 15, diasMes: 15, horasExtra: {}, bonificaciones: 0, otrosIngresos: 0,
    diasAusentes: 0, otrosDeducciones: 0, afpEmpleado: 0, aniosTrabajados: 3,
  };
  const auto = calcularPlanilla(base, PARAMETROS_DEFAULT);
  it("reemplaza sólo la del trabajador: lo patronal y la Reserva se calculan igual", () => {
    const r = calcularPlanilla({ ...base, rapDelPeriodo: 312.5 }, PARAMETROS_DEFAULT);
    expect(auto.rapEmpleado.isZero()).toBe(false);
    expect(r.rapEmpleado.toFixed(2)).toBe("312.50");
    expect(r.rapEmpleador.toFixed(2)).toBe(auto.rapEmpleador.toFixed(2));
    expect(r.reservaLaboral.toFixed(2)).toBe(auto.reservaLaboral.toFixed(2));
    expect(r.totalDeducciones.minus(auto.totalDeducciones).toFixed(2)).toBe(money(312.5).minus(auto.rapEmpleado).toFixed(2));
  });
  it("en cero (manual sin nada escrito) no retiene; con la ficha que no cotiza, tampoco", () => {
    expect(calcularPlanilla({ ...base, rapDelPeriodo: 0 }, PARAMETROS_DEFAULT).rapEmpleado.isZero()).toBe(true);
    const sinRap = calcularPlanilla({ ...base, rapDelPeriodo: 500, aplicaRap: false }, PARAMETROS_DEFAULT);
    expect(sinRap.rapEmpleado.isZero()).toBe(true);
    expect(sinRap.rapEmpleador.isZero()).toBe(true);
  });
});

describe("la columna del RAP en una planilla", () => {
  it("«Aportación RAP», «Ret. RAP», «RAP» y el tipo de ley sí; un préstamo, la base o la Reserva no", () => {
    for (const c of ["Aportación RAP", "Aport. RAP", "Ret. RAP", "RAP", "Retención RAP (RAP-FIJO)", "RAP - Fondo de Vivienda (FOVIIF)", "Aporte al RAP"]) expect(esColumnaRap(c), c).toBe(true);
    for (const c of ["Préstamo RAP", "Ptmo. RAP", "Base RAP (mes anterior)", "Fondo de Reserva Laboral (RAP)", "Rapidito", "CxC RAP"]) expect(esColumnaRap(c), c).toBe(false);
  });
});

// ─── El formato con los días y la retención RAP ─────────────────────────────

const T = (id: string, codigo: string, nombre: string, categoria: string): TipoColumna => ({ id, codigo, nombre, categoria });
const ISR = { ...T("isr", "ISR-FIJO", "Retención de ISR fija por período", "IMPUESTO"), etiqueta: "ISR del período (ISR-FIJO)" };
const RAP = { ...T("rap", "RAP-FIJO", "Retención de RAP por período", "LEGAL"), etiqueta: ETIQUETA_RAP, alias: ["RAP", "Aportación RAP", "Ret. RAP"] };
const AUDI = T("audi", "COOP-AUDI", "Cooperativa AUDI", "COOPERATIVA");
const COLUMNAS = [ISR, RAP, AUDI];

const EMPLEADOS = { e1: { id: "e1", codigo: "010001", nombre: "Alba Luz Garcia" }, e2: { id: "e2", codigo: "010114", nombre: "Rafael Acosta" } };
/** Hoy: e2 tiene 13 días escritos; e1, ninguno (15). e1 tiene 500 de cooperativa. */
const DIAS_FIJADOS = new Map([["e2", 13]]);
const diasHoy = (e: string) => DIAS_FIJADOS.get(e) ?? 15;
const HOY: Record<string, number> = { "e1|audi": 500, "e1|rap": 312.5 };

function datos(o: Partial<DatosFormato> = {}): DatosFormato {
  return {
    grupo: "Grupo Demo", sucursal: "Centro", etiquetaSucursal: "Sucursal", periodo: PERIODO, columnas: COLUMNAS,
    departamentos: [{ nombre: "Ventas", empleados: [EMPLEADOS.e1, EMPLEADOS.e2] }],
    monto: (e, t) => (HOY[`${e}|${t}`] ? money(HOY[`${e}|${t}`]) : null),
    dias: diasHoy,
    ...o,
  };
}

function contexto(o: Partial<ContextoMontos> = {}, empleados: Partial<Record<"e1" | "e2", Partial<EmpleadoMatriz>>> = {}): ContextoMontos {
  const estados = new Map<string, EstadoCelda>(Object.entries(HOY).map(([k, v]) => [k, { novedad: null, cadaPlanilla: money(v), otros: money(0) }]));
  const mapa = new Map(Object.entries(EMPLEADOS).map(([k, e]) => [e.codigo.toLowerCase(), {
    id: e.id, codigo: e.codigo, nombre: e.nombre, sucursalId: "s", departamentoId: "d", tipoPlanilla: "QUINCENAL" as const, cobra: true, aplicaRap: true,
    ...empleados[k as "e1" | "e2"],
  }]));
  return {
    periodo: PERIODO, tipos: COLUMNAS, noImportables: new Map(), empleados: mapa, estados, planillas: new Map(),
    dias: { fijados: DIAS_FIJADOS, porOmision: new Map([["e1", 15], ["e2", 15]]) }, ...o,
  };
}

async function leerLibro(bytes: Uint8Array) {
  const libro = new ExcelJS.Workbook();
  await libro.xlsx.load(bytes as unknown as Parameters<typeof libro.xlsx.load>[0]);
  return libro;
}
const textoDe = (v: unknown) =>
  v && typeof v === "object" && "richText" in (v as object) ? (v as { richText: { text: string }[] }).richText.map((x) => x.text).join("") : String(v ?? "");

describe("el formato con los días trabajados y la retención RAP", () => {
  it("los días van primero, con su código debajo, sin total; la retención RAP después del ISR", async () => {
    const hoja = (await leerLibro(await construirFormato(datos()))).getWorksheet("Deducciones")!;
    const t = (r: number, c: number) => textoDe(hoja.getCell(r, c).value);
    expect([t(6, 3), t(7, 3)]).toEqual(["Días", "trabajados\n(DIAS)"]);
    expect([t(6, 4), t(6, 5), t(7, 5), t(6, 6)]).toEqual(["Retención", "Retención", "RAP\n(RAP-FIJO)", "Coop."]);
    expect(t(3, 1)).toMatch(/^Días trabajados y deducciones/);
    expect(hoja.getCell(9, 3).value).toBe(15);
    expect(hoja.getCell(10, 3).value).toBe(13);
    expect(hoja.getCell(9, 3).protection?.locked).toBe(false);
    expect(hoja.getCell(9, 3).dataValidation).toMatchObject({ type: "decimal", formulae: [0, 15] });
    // Fila 11: total del departamento. Los días no se suman; la retención RAP sí.
    expect(t(11, 2)).toBe("Total Depto. 01");
    expect(hoja.getCell(11, 3).value).toBeNull();
    expect((hoja.getCell(11, 5).value as { formula: string }).formula).toBe("SUBTOTAL(9,E9:E10)");
  });

  it("con horas extra: días, luego las cuatro de horas, luego las deducciones", async () => {
    const hoja = (await leerLibro(await construirFormato(datos({ horas: () => null })))).getWorksheet("Deducciones")!;
    const t = (r: number, c: number) => textoDe(hoja.getCell(r, c).value);
    expect([t(6, 3), t(6, 4), t(6, 7), t(6, 8)]).toEqual(["Días", "Horas extra", "Horas extra", "Retención"]);
    expect(t(3, 1)).toMatch(/^Días trabajados, horas extra y deducciones/);
  });

  it("las instrucciones explican los días y la retención RAP; la nota de ley ya no menciona el RAP", () => {
    const notas = notasFormato(datos()).join("\n");
    expect(notas).toMatch(/«Días trabajados»: los días que trabajó cada empleado en el período, de 0 a 15/);
    expect(notas).toMatch(/«Retención RAP»: el RAP está en manual/);
    expect(notas).toMatch(/Las demás deducciones de ley \(IHSS, INFOP, impuesto vecinal\)/);
  });

  it("descargado y subido sin tocarlo, no cambia nada", async () => {
    const lectura = await xlsxATexto(await construirFormato(datos()));
    if (!lectura.ok) throw new Error(lectura.error);
    const r = validarMontos(lectura.texto, contexto(), () => true);
    expect(r.columnasLeidas.map((c) => c.codigo).sort()).toEqual(["COOP-AUDI", "DIAS", "ISR-FIJO", "RAP-FIJO"]);
    expect(r.columnasDesconocidas).toEqual([]);
    expect(r.incidencias).toEqual([]);
    expect(r.operaciones).toEqual([]);
  });

  it("lo escrito entra: días fijados o quitados, y la retención RAP como monto del período", async () => {
    const libro = await leerLibro(await construirFormato(datos()));
    const hoja = libro.getWorksheet("Deducciones")!;
    hoja.getCell(9, 3).value = 12.5;  // 010001: de 15 a 12.5 días
    hoja.getCell(10, 3).value = 15;   // 010114: de 13 a 15, todos sus días: se quita lo fijado
    hoja.getCell(10, 5).value = 280;  // 010114: retención RAP nueva
    hoja.getCell(9, 5).value = 0;     // 010001: no se le retiene RAP este período
    const lectura = await xlsxATexto(new Uint8Array(await libro.xlsx.writeBuffer()));
    if (!lectura.ok) throw new Error(lectura.error);
    const r = validarMontos(lectura.texto, contexto(), () => true);
    const dias = r.operaciones.filter((o): o is OperacionDiasTrabajados => o.clase === "DIAS_TRABAJADOS");
    expect(dias.map((o) => `${o.empleadoId}|${o.accion}|${o.dias}`)).toEqual(["e1|PONER|12.50", "e2|QUITAR|null"]);
    const montos = r.operaciones.filter((o): o is OperacionMonto => o.clase === "MONTO_PERIODO");
    expect(montos.map((o) => `${o.empleadoId}|${o.tipoDeduccionId}|${o.monto}`).sort()).toEqual(["e1|rap|0.00", "e2|rap|280.00"]);
    expect(r.previsualizacion.find((p) => p.referencia.includes("días"))?.cambios).toEqual(["15 días → 12.5 días", "se descuentan 2.5 días a salario diario"]);
    expect(r.incidencias).toEqual([]);
  });

  it("más días de la quincena es un error; más de los que tiene derecho, un aviso", async () => {
    const texto = ["Codigo Empleado,Días trabajados", "010001,16", "010114,15"].join("\n");
    const ctx = contexto({ dias: { fijados: new Map(), porOmision: new Map([["e1", 15], ["e2", 11]]) } });
    const r = validarMontos(texto, ctx, () => true);
    expect(r.incidencias.filter((i) => i.severidad === "ERROR").map((i) => i.linea)).toEqual([2]);
    expect(r.incidencias.find((i) => i.severidad === "AVISO")?.mensaje).toMatch(/010114 tiene 11 días con derecho a salario/);
    expect(r.operaciones).toEqual([]);
  });

  it("la ficha que no deduce RAP: lo escrito se ignora con un aviso", () => {
    const r = validarMontos(["Codigo Empleado,Aportación RAP", "010114,250"].join("\n"), contexto({}, { e2: { aplicaRap: false } }), () => true);
    expect(r.operaciones).toEqual([]);
    expect(r.incidencias.map((i) => `${i.severidad}|${i.mensaje}`)).toEqual([
      expect.stringMatching(/^AVISO\|La ficha de 010114 no deduce RAP/),
    ]);
  });

  it("con el RAP en automático, la columna del RAP se ignora y dice por qué", () => {
    const r = validarMontos(["Codigo Empleado,Aportación RAP,Cooperativa AUDI (COOP-AUDI)", "010001,250,600"].join("\n"), contexto({ tipos: [ISR, AUDI] }), () => true);
    expect(r.incidencias.map((i) => i.mensaje)).toEqual([expect.stringMatching(/El RAP está en automático/)]);
    expect(r.operaciones.map((o) => (o as OperacionMonto).tipoDeduccionId)).toEqual(["audi"]);
  });
});

describe("el orden y el libro por grupo", () => {
  it("sin formato guardado, la retención RAP va después del ISR", () => {
    expect(columnasDelFormato([AUDI, RAP, ISR], null).map((c) => c.tipo.codigo)).toEqual(["ISR-FIJO", "RAP-FIJO", "COOP-AUDI"]);
    expect(encabezadoDosLineas(RAP)).toEqual(["Retención", "RAP"]);
  });

  it("el libro por grupo lleva los días en cada hoja, con el tope de su planilla", async () => {
    const mensual = { tipo: "MENSUAL" as const, desde: "2026-12-01", hasta: "2026-12-31" };
    const libro = await leerLibro(await construirFormatoGrupo({
      grupo: "Grupo Demo", etiquetaSucursal: "Sucursal", columnas: [AUDI], conHoras: false, conDias: true,
      hojas: [
        { periodo: PERIODO, secciones: [{ nombre: "Centro", departamentos: [{ nombre: "Ventas", empleados: [EMPLEADOS.e1] }] }], monto: () => null, dias: () => 15 },
        { periodo: mensual, secciones: [{ nombre: "Centro", departamentos: [{ nombre: "Ventas", empleados: [EMPLEADOS.e2] }] }], monto: () => null, dias: () => 30 },
      ],
    }));
    const q = libro.getWorksheet("Quincenal")!;
    const m = libro.getWorksheet("Mensual")!;
    // Fila 8: la sucursal; 9: el departamento; 10: el empleado.
    expect(q.getCell(10, 3).value).toBe(15);
    expect(q.getCell(10, 3).dataValidation).toMatchObject({ formulae: [0, 15] });
    expect(m.getCell(10, 3).value).toBe(30);
    expect(m.getCell(10, 3).dataValidation).toMatchObject({ formulae: [0, 30] });
  });

  it("la lista de empleados lleva los días después del departamento y el RAP después del ISR", () => {
    const { columnas, filas } = armarMatriz(
      [{ id: "e1", codigo: "010001", nombre: "Alba", departamento: "Ventas" }],
      [AUDI, RAP, ISR],
      new Map([["e1|audi", { novedad: null, cadaPlanilla: money(500), otros: money(0) }]]),
      null,
      { tipo: "QUINCENAL", valor: () => 13 },
    );
    expect(columnas.map((c) => c.etiqueta)).toEqual(["Codigo Empleado", "Empleado", "Departamento", "Días trabajados", "ISR del período (ISR-FIJO)", ETIQUETA_RAP, "Cooperativa AUDI (COOP-AUDI)"]);
    expect(filas[0]).toEqual(["010001", "Alba", "Ventas", "13.00", "", "", "500.00"]);
  });
});
