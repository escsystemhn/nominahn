/**
 * El formato de captura de la planilla de comisiones (Deducciones → Exportar, 2026-12-24): se
 * arma como el de las ordinarias y, descargado y llenado, lo lee el importador de comisiones.
 * Nombres y montos inventados.
 */
import { describe, it, expect } from "vitest";
import ExcelJS from "exceljs";
import { money } from "@/lib/payroll/money";
import {
  columnasDelFormato,
  construirFormatoComisiones,
  formatoConColumnasDeComisiones,
  nombreArchivoFormatoComisiones,
  notasFormatoComisiones,
  unidadesDe,
  type DatosFormatoComisiones,
} from "@/lib/importacion/formato-captura";
import { validarComisiones, type ContextoComisiones, type EmpleadoComision } from "@/lib/importacion/comisiones";
import { leerArchivoDeMontos, leerControlComisiones, escribirControlComisiones } from "@/lib/importacion/xlsx";
import { errorDeArchivoComisiones } from "@/lib/payroll/planilla-comisiones";
import type { TipoColumna } from "@/lib/importacion/montos-periodo";

/** Como `tiposDeComisiones`: las retenciones de ISR y RAP con su etiqueta y sus alias, y dos de la empresa. */
const ISR: TipoColumna = {
  id: "isr", codigo: "ISR-FIJO", nombre: "Retención de ISR fija por período", etiqueta: "Retención ISR (ISR-FIJO)", categoria: "IMPUESTO",
  alias: ["ISR", "Retención ISR", "Retención en la fuente", "Ret. en la fuente"],
};
const RAP: TipoColumna = {
  id: "rap", codigo: "RAP-FIJO", nombre: "Retención de RAP por período", etiqueta: "Retención RAP (RAP-FIJO)", categoria: "LEGAL",
  alias: ["RAP", "Retención RAP", "Aporte RAP"],
};
const CXC: TipoColumna = { id: "cxc", codigo: "PREST-CXC", nombre: "Préstamo CxC", categoria: "PRESTAMO" };
const ELGA: TipoColumna = { id: "elga", codigo: "COOP-ELGA", nombre: "Cooperativa ELGA", categoria: "COOPERATIVA" };
const TIPOS = [ISR, RAP, CXC, ELGA];

const V = (codigo: string, nombre: string) => ({ id: `id-${codigo}`, codigo, nombre });
const V001 = V("V001", "Ana Prueba Uno");
const V002 = V("V002", "Beto Prueba Dos");
const V003 = V("V003", "Carla Prueba Tres");
const T001 = V("T001", "Dora Prueba Cuatro");

/** Lo que ya tiene la planilla de comisiones del mes. */
const COMISION: Record<string, number> = { "id-V001": 15000, "id-V003": 8000, "id-T001": 4000 };
const MONTOS: Record<string, number> = { "id-V001|isr": 820.5, "id-V001|rap": 300, "id-V001|cxc": 1000, "id-V003|elga": 250 };

const CONTROL = { planillaId: null, sucursalId: "grupo-1", divisionId: "div-sps", mesPago: "2026-12", unidad: "Grupo Prueba / Prueba SPS" };

function datos(o: Partial<DatosFormatoComisiones> = {}): DatosFormatoComisiones {
  return {
    grupo: "Grupo Prueba", etiquetaSucursal: "Sucursal", etiquetaSucursales: "Sucursales",
    secciones: [{ nombre: "Prueba SPS", departamentos: [{ nombre: "Ventas", empleados: [V001, V002] }, { nombre: "Mayoreo", empleados: [V003] }, { nombre: "Vacío", empleados: [] }] }],
    columnas: TIPOS, mesPago: "2026-12", mesVentas: "2026-11",
    comision: (e) => (COMISION[e] ? money(COMISION[e]) : null),
    monto: (e, t) => (MONTOS[`${e}|${t}`] ? money(MONTOS[`${e}|${t}`]) : null),
    control: CONTROL, planillaExiste: false,
    ...o,
  };
}

const emp = (v: { id: string; codigo: string; nombre: string }, o: Partial<EmpleadoComision> = {}): [string, EmpleadoComision] =>
  [v.codigo.toLowerCase(), { ...v, enUnidad: true, ganaComisiones: true, situacion: "ACTIVO", ...o }];

function ctx(o: Partial<ContextoComisiones> = {}): ContextoComisiones {
  return {
    tipos: TIPOS, noImportables: new Map(), unidad: "Grupo Prueba / Prueba SPS",
    empleados: new Map([emp(V001), emp(V002), emp(V003), emp(T001)]),
    enOtraPlanilla: new Map(), conSaldo: new Set(),
    ...o,
  };
}

async function leerLibro(bytes: Uint8Array) {
  const libro = new ExcelJS.Workbook();
  await libro.xlsx.load(bytes as unknown as Parameters<typeof libro.xlsx.load>[0]);
  return libro;
}

async function leerTexto(bytes: Uint8Array) {
  const lectura = await leerArchivoDeMontos("comisiones_Prueba-SPS_2026-12.xlsx", bytes);
  if (!lectura.ok || lectura.hojas) throw new Error("no se leyó como una sola hoja");
  return lectura;
}

const errores = (r: ReturnType<typeof validarComisiones>) => r.incidencias.filter((i) => i.severidad === "ERROR");

describe("el formato de comisiones de una sucursal", () => {
  it("como el formato de las ordinarias: títulos, encabezados en dos líneas, departamentos y subtotales", async () => {
    const libro = await leerLibro(await construirFormatoComisiones(datos()));
    expect(libro.worksheets.map((w) => `${w.name}:${w.state}`)).toEqual(["Comisiones:visible", "Instrucciones:visible", "g360-comisiones:veryHidden"]);
    const hoja = libro.getWorksheet("Comisiones")!;
    const texto = (r: number, c: number) => String(hoja.getCell(r, c).value ?? "");
    const formula = (r: number, c: number) => (hoja.getCell(r, c).value as { formula: string }).formula;
    expect(texto(1, 1)).toBe("GRUPO PRUEBA");
    expect(texto(2, 1)).toBe("Planilla de comisiones: ventas de noviembre de 2026, pagadas en diciembre de 2026");
    expect(texto(3, 1)).toBe("Sucursal: Prueba SPS");
    // Código, nombre, la comisión, las retenciones del ISR y del RAP, las de la empresa y los totales.
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map((c) => texto(6, c))).toEqual(["Código", "Nombre del", "Comisión", "Retención", "Retención", "Ptamo.", "Coop.", "Total", "Total"]);
    expect([texto(7, 1), texto(7, 2), texto(7, 3), texto(7, 8), texto(7, 9)]).toEqual(["Empl.", "Empleado", "del mes", "deducciones", "a pagar"]);
    expect((hoja.getCell(7, 4).value as ExcelJS.CellRichTextValue).richText.map((t) => t.text).join("")).toBe("en la Fuente\n(ISR-FIJO)");
    expect([texto(8, 1), texto(8, 2), texto(9, 1), texto(9, 2), texto(10, 1)]).toEqual(["Depto. 01", "VENTAS", "V001", "ANA PRUEBA UNO", "V002"]);
    expect([hoja.getCell(9, 3).value, hoja.getCell(9, 4).value, hoja.getCell(9, 5).value, hoja.getCell(9, 6).value, hoja.getCell(9, 7).value]).toEqual([15000, 820.5, 300, 1000, null]);
    // Los totales de la fila, con fórmula.
    expect(formula(9, 8)).toBe("SUM(D9:G9)");
    expect(formula(9, 9)).toBe("C9-H9");
    expect(texto(11, 2)).toBe("Total Depto. 01");
    expect(formula(11, 3)).toBe("SUBTOTAL(9,C9:C10)");
    expect(formula(11, 9)).toBe("SUBTOTAL(9,I9:I10)");
    expect([texto(13, 1), texto(14, 1), texto(15, 2)]).toEqual(["Depto. 02", "V003", "Total Depto. 02"]);
    // El departamento sin nadie no sale.
    expect(texto(17, 2)).toBe("Total Prueba SPS");
    expect(hoja.rowCount).toBe(17);
  });

  it("sólo la comisión y las deducciones se pueden escribir; los totales, no", async () => {
    const hoja = (await leerLibro(await construirFormatoComisiones(datos()))).getWorksheet("Comisiones")!;
    expect((hoja as unknown as { sheetProtection?: { sheet?: boolean } }).sheetProtection?.sheet).toBe(true);
    for (const c of [3, 4, 5, 6, 7]) expect(hoja.getCell(9, c).protection?.locked).toBe(false);
    for (const c of [1, 2, 8, 9]) expect(hoja.getCell(9, c).protection?.locked).not.toBe(false);
    expect(hoja.getCell(9, 3).dataValidation).toMatchObject({ type: "decimal", operator: "between", errorTitle: "Comisión no válida" });
    expect(hoja.views[0]).toMatchObject({ state: "frozen", xSplit: 2, ySplit: 7 });
  });

  it("la hoja oculta dice de qué grupo, sucursal y mes es", async () => {
    const bytes = await construirFormatoComisiones(datos());
    expect(await leerControlComisiones(bytes)).toEqual(CONTROL);
    const lectura = await leerTexto(bytes);
    expect(lectura.deComisiones).toBe(true);
  });

  it("descargado y subido sin tocarlo, el importador de comisiones arma las mismas líneas", async () => {
    const r = validarComisiones((await leerTexto(await construirFormatoComisiones(datos()))).texto, ctx());
    expect(errores(r)).toEqual([]);
    expect(r.columnasLeidas.map((c) => c.codigo).sort()).toEqual(["COOP-ELGA", "ISR-FIJO", "PREST-CXC", "RAP-FIJO"]);
    expect(r.columnasDesconocidas).toEqual([]);
    expect(r.lineas.map((l) => [l.codigo, l.comision, l.isr, l.rap, l.deducciones.map((d) => `${d.codigo}=${d.monto}`).join(","), l.totalDeducciones, l.neto])).toEqual([
      ["V001", "15000.00", "820.50", "300.00", "PREST-CXC=1000.00", "2120.50", "12879.50"],
      ["V003", "8000.00", "0.00", "0.00", "COOP-ELGA=250.00", "250.00", "7750.00"],
    ]);
    // V002 viene sin montos; las filas «Depto.» no cuentan como suyas.
    expect(r.sinMontos).toBe(1);
  });

  it("lo que se escribe en Excel, con los totales ya calculados, entra; un total que no cuadra se detiene", async () => {
    const libro = await leerLibro(await construirFormatoComisiones(datos()));
    const hoja = libro.getWorksheet("Comisiones")!;
    hoja.getCell(10, 3).value = 5000;   // V002: comisión nueva
    hoja.getCell(10, 7).value = 100;    // V002: Coop. ELGA
    // Como al guardar en Excel: las fórmulas con su resultado.
    const conResultado = (r: number, c: number, result: number) => { hoja.getCell(r, c).value = { formula: (hoja.getCell(r, c).value as { formula: string }).formula, result }; };
    conResultado(9, 8, 2120.5); conResultado(9, 9, 12879.5);
    conResultado(10, 8, 100); conResultado(10, 9, 4900);
    conResultado(14, 8, 250); conResultado(14, 9, 7750);
    conResultado(11, 3, 20000); conResultado(15, 3, 8000); conResultado(17, 3, 28000);
    const bytes = new Uint8Array(await libro.xlsx.writeBuffer());
    const r = validarComisiones((await leerTexto(bytes)).texto, ctx());
    expect(errores(r)).toEqual([]);
    expect(r.lineas.map((l) => `${l.codigo}|${l.neto}`)).toEqual(["V001|12879.50", "V002|4900.00", "V003|7750.00"]);
    expect(r.filasTotales).toBe(3);
    expect(r.totales).toEqual({ comisiones: "28000.00", deducciones: "2470.50", neto: "25529.50" });

    // Alguien escribe encima del total a pagar de V002.
    conResultado(10, 9, 5000);
    const r2 = validarComisiones((await leerTexto(new Uint8Array(await libro.xlsx.writeBuffer()))).texto, ctx());
    expect(errores(r2).map((i) => i.mensaje)).toEqual([expect.stringMatching(/^Total a pagar dice L\s?5,000\.00 y la suma da L\s?4,900\.00/)]);
  });
});

describe("el formato de comisiones de todo un grupo", () => {
  const grupo = () => datos({
    secciones: [
      { nombre: "Prueba SPS", departamentos: [{ nombre: "Ventas", empleados: [V001, V002] }] },
      { nombre: "Prueba Tegucigalpa", departamentos: [{ nombre: "Ventas", empleados: [T001] }] },
      { nombre: "Prueba Tocoa", departamentos: [{ nombre: "Ventas", empleados: [] }] },
    ],
    control: { ...CONTROL, divisionId: null, unidad: "Grupo Prueba" },
  });

  it("las sucursales una debajo de otra, cada una con su total, y el total del grupo", async () => {
    const hoja = (await leerLibro(await construirFormatoComisiones(grupo()))).getWorksheet("Comisiones")!;
    const texto = (r: number, c: number) => String(hoja.getCell(r, c).value ?? "");
    expect(texto(3, 1)).toBe("Comisión y deducciones por sucursal, una debajo de otra.");
    expect([texto(8, 2), texto(9, 1), texto(10, 1), texto(11, 1), texto(12, 2)]).toEqual(["Sucursal: PRUEBA SPS", "Depto. 01", "V001", "V002", "Total Depto. 01"]);
    expect(texto(14, 2)).toBe("Total PRUEBA SPS");
    expect([texto(16, 2), texto(17, 1), texto(18, 1), texto(21, 2)]).toEqual(["Sucursal: PRUEBA TEGUCIGALPA", "Depto. 01", "T001", "Total PRUEBA TEGUCIGALPA"]);
    // La sucursal sin vendedores no sale.
    expect(texto(23, 2)).toBe("Total GRUPO PRUEBA");
    expect((hoja.getCell(23, 3).value as { formula: string }).formula).toBe("SUBTOTAL(9,C8:C22)");
  });

  it("el importador lee todas las sucursales del libro", async () => {
    const r = validarComisiones((await leerTexto(await construirFormatoComisiones(grupo()))).texto, ctx({ unidad: "Grupo Prueba" }));
    expect(errores(r)).toEqual([]);
    expect(r.lineas.map((l) => `${l.codigo}|${l.comision}|${l.neto}`)).toEqual(["V001|15000.00|12879.50", "T001|4000.00|4000.00"]);
  });

  it("las instrucciones dicen dónde se sube, exista o no la planilla", () => {
    const sin = notasFormatoComisiones(grupo());
    expect(sin[0]).toMatch(/^Planilla de comisiones de Grupo Prueba: ventas de noviembre de 2026, pagadas en diciembre de 2026\..*con las sucursales una debajo de otra/);
    expect(sin.join(" ")).toMatch(/Todavía no hay planilla de comisiones de Grupo Prueba de diciembre de 2026\. Créela en Planillas → Nueva planilla → Comisiones/);
    expect(sin.join(" ")).toMatch(/Deducciones → Importar, eligiendo «Comisiones» en «Planilla»/);
    // Se sube donde se importan las deducciones ordinarias (Edbin, 2026-12-28).
    expect(notasFormatoComisiones({ ...grupo(), planillaExiste: true }).join(" ")).toMatch(/Súbalo en Deducciones → Importar: en «Planilla» elija «Comisiones» y la de Grupo Prueba, pago de diciembre de 2026/);
  });

  it("el nombre del archivo lleva la unidad sin tildes y el mes de pago", () => {
    expect(nombreArchivoFormatoComisiones("Prueba Tegucigalpa / Ñ", "2026-12")).toBe("comisiones_Prueba-Tegucigalpa-N_2026-12.xlsx");
  });
});

describe("las secciones del grupo", () => {
  it("una por sucursal, con su id, y al final los departamentos sin sucursal", () => {
    const u = unidadesDe([{
      id: "g", nombre: "Grupo Prueba",
      divisiones: [{ id: "tgu", nombre: "Prueba Tegucigalpa" }, { id: "sps", nombre: "Prueba SPS" }],
      departamentos: [
        { id: "d2", nombre: "Ventas", codigo: "02", divisionId: "sps" },
        { id: "d1", nombre: "Admin", codigo: "01", divisionId: "sps" },
        { id: "d3", nombre: "Ventas", codigo: "01", divisionId: "tgu" },
        { id: "d4", nombre: "Bodega", codigo: null, divisionId: null },
      ],
    }], true, "Sin sucursal asignada");
    expect(u.map((x) => `${x.nombre}|${x.divisionId}|${x.departamentos.map((d) => d.id).join(",")}`)).toEqual([
      "Prueba SPS|sps|d1,d2", "Prueba Tegucigalpa|tgu|d3", "Grupo Prueba, sin sucursal asignada|null|d4",
    ]);
  });
});

describe("el archivo subido es de esta planilla de comisiones", () => {
  const P = { id: "pl-1", sucursalId: "grupo-1", divisionId: "div-sps", departamentoId: null, fechaInicio: new Date(Date.UTC(2026, 11, 1)) };
  const UNIDAD = "Grupo Prueba / Prueba SPS";

  it("sin hoja de control (el archivo del ERP) no hay nada que comprobar", () => {
    expect(errorDeArchivoComisiones(null, P, UNIDAD)).toBeNull();
  });

  it("la plantilla de la misma planilla, o el formato de su grupo, sucursal y mes aunque se bajara antes de crearla", () => {
    expect(errorDeArchivoComisiones({ planillaId: "pl-1", sucursalId: null, divisionId: null, mesPago: null, unidad: null }, P, UNIDAD)).toBeNull();
    expect(errorDeArchivoComisiones(CONTROL, P, UNIDAD)).toBeNull();
    // Descargado de una planilla que luego se anuló: vale para la nueva de la misma unidad y mes.
    expect(errorDeArchivoComisiones({ ...CONTROL, planillaId: "pl-anulada" }, P, UNIDAD)).toBeNull();
  });

  it("de otro mes, de otra sucursal o de todo el grupo: no, y dice de cuál es", () => {
    expect(errorDeArchivoComisiones({ ...CONTROL, mesPago: "2026-11" }, P, UNIDAD))
      .toBe("Ese archivo es de las comisiones de Grupo Prueba / Prueba SPS, pago de noviembre de 2026, y esta planilla es de Grupo Prueba / Prueba SPS, pago de diciembre de 2026. Súbalo en la planilla de su sucursal y mes, o descargue el de esta planilla.");
    expect(errorDeArchivoComisiones({ ...CONTROL, divisionId: null, unidad: "Grupo Prueba" }, P, UNIDAD)).toMatch(/^Ese archivo es de las comisiones de Grupo Prueba, pago de diciembre de 2026, y esta planilla es de Grupo Prueba \/ Prueba SPS/);
    expect(errorDeArchivoComisiones(CONTROL, { ...P, departamentoId: "d1" }, UNIDAD)).toMatch(/^Ese archivo es de las comisiones/);
  });

  it("la plantilla vieja de otra planilla (sólo trae su id): no", () => {
    expect(errorDeArchivoComisiones({ planillaId: "pl-2", sucursalId: null, divisionId: null, mesPago: null, unidad: null }, P, UNIDAD))
      .toBe("Esa plantilla es de otra planilla de comisiones (otra sucursal u otro mes). Descargue la de esta planilla.");
  });

  it("la hoja de control de antes del 2026-12-24 (sólo la planilla en A2) se sigue leyendo", async () => {
    const libro = new ExcelJS.Workbook();
    libro.addWorksheet("Comisiones").addRow(["Código", "Empleado", "Comisión"]);
    const vieja = libro.addWorksheet("g360-comisiones", { state: "veryHidden" });
    vieja.getCell(1, 1).value = "planilla";
    vieja.getCell(2, 1).value = "pl-viejo";
    const bytes = new Uint8Array(await libro.xlsx.writeBuffer());
    expect(await leerControlComisiones(bytes)).toEqual({ planillaId: "pl-viejo", sucursalId: null, divisionId: null, mesPago: null, unidad: null });
    // Y la nueva, escrita con `escribirControlComisiones`.
    const otro = new ExcelJS.Workbook();
    otro.addWorksheet("Comisiones");
    escribirControlComisiones(otro, CONTROL);
    expect(await leerControlComisiones(new Uint8Array(await otro.xlsx.writeBuffer()))).toEqual(CONTROL);
  });
});

describe("recordar las columnas del formato de comisiones", () => {
  const TODAS = ["ISR-FIJO", "RAP-FIJO", "PREST-CXC", "SEG-MED", "AFP-FICO", "COOP-ELGA"];

  it("sin formato guardado: las elegidas, en su orden; las demás, ocultas", () => {
    expect(formatoConColumnasDeComisiones(null, TODAS, ["COOP-ELGA", "PREST-CXC"])).toEqual({
      columnas: ["COOP-ELGA", "PREST-CXC"], ocultas: ["SEG-MED", "AFP-FICO"], horasExtra: false, diasTrabajados: true,
    });
  });

  it("no mueve la retención del ISR ni la del RAP de la ordinaria, ni los días y las horas extra", () => {
    const guardado = { columnas: ["ISR-FIJO", "COOP-ELGA", "PREST-CXC"], ocultas: ["RAP-FIJO", "SEG-MED"], horasExtra: true, diasTrabajados: false };
    const nuevo = formatoConColumnasDeComisiones(guardado, TODAS, ["PREST-CXC", "AFP-FICO"]);
    expect(nuevo).toEqual({ columnas: ["ISR-FIJO", "PREST-CXC", "AFP-FICO"], ocultas: ["SEG-MED", "COOP-ELGA", "RAP-FIJO"], horasExtra: true, diasTrabajados: false });
    // Y la ordinaria sale con ese orden.
    const T = (codigo: string): TipoColumna => ({ id: codigo, codigo, nombre: codigo, categoria: "OTRO" });
    expect(columnasDelFormato(TODAS.map(T), nuevo).map((c) => `${c.tipo.codigo}${c.incluida ? "" : "-"}`))
      .toEqual(["ISR-FIJO", "PREST-CXC", "AFP-FICO", "RAP-FIJO-", "COOP-ELGA-", "SEG-MED-"]);
  });
});
