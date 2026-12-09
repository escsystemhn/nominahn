import { describe, it, expect } from "vitest";
import ExcelJS from "exceljs";
import { money, type Money } from "@/lib/payroll/money";
import { periodoDeNombreArchivo } from "@/lib/payroll/periodos-planilla";
import { columnasDelFormato, construirFormato, construirFormatoGrupo, encabezadoDosLineas, nombreArchivoFormato, nombreArchivoGrupo, periodoDeHojaGrupo, type DatosFormato, type DatosFormatoGrupo } from "@/lib/importacion/formato-captura";
import { armarMatriz, validarMontos, type ContextoMontos, type EstadoCelda, type OperacionHorasExtra, type OperacionMonto, type TipoColumna } from "@/lib/importacion/montos-periodo";
import type { ClaveRecargo, HorasFijadas, HorasPorRecargo } from "@/lib/payroll/horas-extra-periodo";
import { leerArchivoDeMontos, plantillaXlsx, xlsxATexto } from "@/lib/importacion/xlsx";

const PERIODO = { tipo: "QUINCENAL" as const, desde: "2026-12-01", hasta: "2026-12-15" };
const T = (id: string, codigo: string, nombre: string, categoria: string): TipoColumna => ({ id, codigo, nombre, categoria });
const ISR = T("isr", "ISR-FIJO", "Retención de ISR fija por período", "IMPUESTO");
const AUDI = T("audi", "COOP-AUDI", "Cooperativa AUDI", "COOPERATIVA");
const BAT = T("bat", "PTMO-BANCATLAN", "Préstamo BANCATLAN", "VOLUNTARIA");
const VALES = T("vales", "VALES", "Vales", "ADELANTO");
const AFP = T("afp", "AFP-ATL", "AFP Atlántida", "AFP");

describe("encabezados en dos líneas, como la planilla de la empresa", () => {
  it("abrevia la primera palabra y deja el resto abajo", () => {
    expect(encabezadoDosLineas(AUDI)).toEqual(["Coop.", "AUDI"]);
    expect(encabezadoDosLineas(BAT)).toEqual(["Ptamo.", "BANCATLAN"]);
    expect(encabezadoDosLineas(AFP)).toEqual(["AFP", "Atlántida"]);
    expect(encabezadoDosLineas(VALES)).toEqual(["Vales", ""]);
    expect(encabezadoDosLineas(ISR)).toEqual(["Retención", "en la Fuente"]);
  });
});

describe("columnas del formato", () => {
  const tipos = [VALES, AFP, BAT, AUDI, ISR];
  it("sin formato guardado: el ISR primero y luego por categoría", () => {
    expect(columnasDelFormato(tipos, null).map((c) => `${c.tipo.codigo}${c.incluida ? "" : "-"}`)).toEqual(["ISR-FIJO", "COOP-AUDI", "PTMO-BANCATLAN", "VALES", "AFP-ATL"]);
  });
  it("lo guardado manda; lo oculto no va; un tipo nuevo va al final, incluido", () => {
    const r = columnasDelFormato([...tipos, T("nuevo", "CXC-X", "CxC X", "PRESTAMO")], { columnas: ["AFP-ATL", "COOP-AUDI", "NO-EXISTE"], ocultas: ["VALES", "ISR-FIJO"] });
    expect(r.map((c) => `${c.tipo.codigo}${c.incluida ? "" : "-"}`)).toEqual(["AFP-ATL", "COOP-AUDI", "ISR-FIJO-", "CXC-X", "PTMO-BANCATLAN", "VALES-"]);
  });
});

describe("el nombre del archivo", () => {
  it("lleva el período, que el importador reconoce, y la sucursal sin tildes", () => {
    const n = nombreArchivoFormato(PERIODO, "Pagsa San Pedro Sula / Ñ");
    expect(n).toBe("deducciones_quincenal_2026-12-01_al_2026-12-15_Pagsa-San-Pedro-Sula-N.xlsx");
    expect(periodoDeNombreArchivo(n)).toEqual(PERIODO);
  });
});

// ─── El libro ───────────────────────────────────────────────────────────────

const COLUMNAS = [ISR, AUDI, BAT, VALES, AFP];
const EMPLEADOS = {
  e1: { id: "e1", codigo: "010001", nombre: "Alba Luz Garcia Zuniga" },
  e2: { id: "e2", codigo: "010114", nombre: "rafael  acosta garcia" },
  e3: { id: "e3", codigo: "010003", nombre: "Julio Humberto Aragon Mejia" },
};
/** Lo que hay hoy: lo que debe salir en la celda y lo que, reimportado, no cambia nada. */
const HOY: Record<string, number> = { "e1|audi": 500, "e1|afp": 900, "e2|isr": 2500, "e3|bat": 1959.37 };

function datos(o: Partial<DatosFormato> = {}): DatosFormato {
  return {
    grupo: "Grupo PAGSA", sucursal: "Pagsa SPS", etiquetaSucursal: "Sucursal", periodo: PERIODO, columnas: COLUMNAS,
    departamentos: [
      // Desordenados a propósito: el orden lo pone quien llama (código del departamento y del empleado).
      { nombre: "Administracion", empleados: [EMPLEADOS.e1, EMPLEADOS.e2] },
      { nombre: "Ventas", empleados: [EMPLEADOS.e3] },
      { nombre: "Vacío", empleados: [] },
    ],
    monto: (e, t) => (HOY[`${e}|${t}`] ? money(HOY[`${e}|${t}`]) : null),
    ...o,
  };
}

function contexto(horas: ContextoMontos["horas"] = null): ContextoMontos {
  const estados = new Map<string, EstadoCelda>(
    Object.entries(HOY).map(([k, v]) => [k, { novedad: null, cadaPlanilla: money(v) as Money, otros: money(0) }]),
  );
  const empleados = new Map(Object.values(EMPLEADOS).map((e) => [e.codigo.toLowerCase(), {
    id: e.id, codigo: e.codigo, nombre: e.nombre, sucursalId: "s", departamentoId: "d", tipoPlanilla: "QUINCENAL" as const, cobra: true,
  }]));
  return { periodo: PERIODO, tipos: COLUMNAS, noImportables: new Map(), empleados, estados, planillas: new Map(), horas };
}

async function leerLibro(bytes: Uint8Array) {
  const libro = new ExcelJS.Workbook();
  await libro.xlsx.load(bytes as unknown as Parameters<typeof libro.xlsx.load>[0]);
  return libro;
}

describe("el formato de captura", () => {
  it("agrupa por departamento, con nombres en mayúsculas, subtotales y total de la sucursal", async () => {
    const hoja = (await leerLibro(await construirFormato(datos()))).getWorksheet("Deducciones")!;
    const texto = (r: number, c: number) => String(hoja.getCell(r, c).value ?? "");
    expect(texto(1, 1)).toBe("GRUPO PAGSA");
    expect(texto(2, 1)).toBe("Sucursal: Pagsa SPS");
    expect(texto(3, 1)).toMatch(/1\.ª quincena de diciembre de 2026/);
    expect([texto(6, 1), texto(7, 1), texto(6, 2), texto(7, 2), texto(6, 4)]).toEqual(["Código", "Empl.", "Nombre del", "Empleado", "Coop."]);
    expect([texto(8, 1), texto(8, 2)]).toEqual(["Depto. 01", "ADMINISTRACION"]);
    expect([texto(9, 1), texto(9, 2), texto(10, 2)]).toEqual(["010001", "ALBA LUZ GARCIA ZUNIGA", "RAFAEL ACOSTA GARCIA"]);
    expect(texto(11, 2)).toBe("Total Depto. 01");
    expect((hoja.getCell(11, 4).value as { formula: string }).formula).toBe("SUBTOTAL(9,D9:D10)");
    expect([texto(13, 1), texto(13, 2), texto(14, 1), texto(15, 2)]).toEqual(["Depto. 02", "VENTAS", "010003", "Total Depto. 02"]);
    // El departamento sin empleados no sale; el total de la sucursal suma todo sin contar los subtotales.
    expect(texto(17, 2)).toBe("Total Pagsa SPS");
    expect((hoja.getCell(17, 3).value as { formula: string }).formula).toBe("SUBTOTAL(9,C8:C16)");
    expect(hoja.getCell(9, 4).value).toBe(500);
    expect(hoja.getCell(10, 3).value).toBe(2500);
    expect(hoja.getCell(9, 3).value).toBeNull();
  });

  it("sólo los montos se pueden escribir; con validación; panel fijo e impresión en legal horizontal", async () => {
    const hoja = (await leerLibro(await construirFormato(datos()))).getWorksheet("Deducciones")!;
    expect((hoja as unknown as { sheetProtection?: { sheet?: boolean } }).sheetProtection?.sheet).toBe(true);
    expect(hoja.getCell(9, 4).protection?.locked).toBe(false);
    expect(hoja.getCell(9, 1).protection?.locked).not.toBe(false);
    expect(hoja.getCell(11, 4).protection?.locked).not.toBe(false);
    expect(hoja.getCell(9, 4).dataValidation).toMatchObject({ type: "decimal", operator: "between" });
    expect(hoja.views[0]).toMatchObject({ state: "frozen", xSplit: 2, ySplit: 7 });
    expect(hoja.pageSetup).toMatchObject({ orientation: "landscape", paperSize: 5, fitToWidth: 1 });
  });

  it("descargado y subido sin tocarlo, no cambia nada", async () => {
    const lectura = await xlsxATexto(await construirFormato(datos()));
    if (!lectura.ok) throw new Error(lectura.error);
    const r = validarMontos(lectura.texto, contexto(), () => true);
    expect(r.hoja).toMatchObject({ lineaCabecera: 6, dosFilas: true });
    expect(r.columnasLeidas.map((c) => `${c.codigo}|${c.por}`).sort()).toEqual(["AFP-ATL|NOMBRE", "COOP-AUDI|NOMBRE", "ISR-FIJO|NOMBRE", "PTMO-BANCATLAN|NOMBRE", "VALES|NOMBRE"]);
    expect(r.columnasDesconocidas).toEqual([]);
    expect(r.incidencias).toEqual([]);
    expect(r.operaciones).toEqual([]);
    expect(r.sinCambio).toBe(4);
  });

  it("lo que se escribe en Excel, con los totales ya calculados, entra como montos del período", async () => {
    const libro = await leerLibro(await construirFormato(datos()));
    const hoja = libro.getWorksheet("Deducciones")!;
    hoja.getCell(9, 4).value = 750;   // 010001, Coop. AUDI: de 500 a 750
    hoja.getCell(14, 6).value = 300;  // 010003, Vales: nuevo
    hoja.getCell(10, 3).value = 0;    // 010114, ISR: no se retiene este período
    // Como al guardar en Excel: las fórmulas llevan su resultado (el subtotal del departamento y el total).
    for (const [r, c, total] of [[11, 4, 750], [15, 6, 300], [17, 4, 750]]) hoja.getCell(r, c).value = { formula: (hoja.getCell(r, c).value as { formula: string }).formula, result: total };
    const lectura = await xlsxATexto(new Uint8Array(await libro.xlsx.writeBuffer()));
    if (!lectura.ok) throw new Error(lectura.error);
    const r = validarMontos(lectura.texto, contexto(), () => true);
    const ops = r.operaciones as OperacionMonto[];
    expect(ops.map((o) => `${o.empleadoId}|${o.tipoDeduccionId}|${o.monto}`).sort()).toEqual(["e1|audi|750.00", "e2|isr|0.00", "e3|vales|300.00"]);
    // Las filas «Total» se ignoran sin aviso: dicen lo que son.
    expect(r.filasTotales).toBe(3);
    expect(r.incidencias).toEqual([]);
    // Y cuadran con lo que suman las filas de empleados.
    expect(r.totalesColumnas.filter((c) => c.cuadra !== null).map((c) => `${c.cabecera}|${c.total}|${c.cuadra}`)).toEqual(["Coop. AUDI (COOP-AUDI)|750.00|true", "Vales (VALES)|300.00|true"]);
  });

  it("si un total de Excel no cuadra con las filas (se tecleó encima, o falta una fila), avisa", async () => {
    const libro = await leerLibro(await construirFormato(datos()));
    const hoja = libro.getWorksheet("Deducciones")!;
    hoja.getCell(9, 4).value = 750;
    for (const [r, c, total] of [[11, 4, 7500], [17, 4, 7500]]) hoja.getCell(r, c).value = { formula: (hoja.getCell(r, c).value as { formula: string }).formula, result: total };
    const lectura = await xlsxATexto(new Uint8Array(await libro.xlsx.writeBuffer()));
    if (!lectura.ok) throw new Error(lectura.error);
    const r = validarMontos(lectura.texto, contexto(), () => true);
    expect(r.incidencias.map((i) => `${i.severidad}|${i.columna}`)).toEqual(["AVISO|Coop. AUDI (COOP-AUDI)"]);
    expect(r.incidencias[0].mensaje).toMatch(/faltan L\s?6,750\.00/);
  });
});

// ─── Con las horas extra (pedido del 2026-11-23) ────────────────────────────

/** Hoy: e1 tiene 6 h al 25 % de los marcajes; e2, 8 h al 100 % fijadas para el período. */
const MARCAJES = new Map<string, HorasPorRecargo>([["e1", { diurnas: 6, mixtas: 0, nocturnas: 0, feriado: 0 }]]);
const FIJADAS = new Map<string, HorasFijadas>([["e2", { diurnas: null, mixtas: null, nocturnas: null, feriado: 8 }]]);
const horasHoy = (e: string, c: ClaveRecargo) => (FIJADAS.get(e)?.[c] ?? MARCAJES.get(e)?.[c] ?? 0) || null;

describe("el formato con las horas extra", () => {
  it("cuatro columnas de horas antes de las deducciones, con su código debajo y lo de hoy", async () => {
    const hoja = (await leerLibro(await construirFormato(datos({ horas: horasHoy })))).getWorksheet("Deducciones")!;
    const texto = (r: number, c: number) => {
      const v = hoja.getCell(r, c).value as unknown;
      return v && typeof v === "object" && "richText" in (v as object) ? (v as { richText: { text: string }[] }).richText.map((x) => x.text).join("") : String(v ?? "");
    };
    expect([3, 4, 5, 6].map((c) => texto(6, c))).toEqual(["Horas extra", "Horas extra", "Horas extra", "Horas extra"]);
    expect([3, 4, 5, 6].map((c) => texto(7, c))).toEqual(["25 %\n(HE-25)", "50 %\n(HE-50)", "75 %\n(HE-75)", "100 %\n(HE-100)"]);
    // Las deducciones empiezan después: el ISR en la 7.
    expect(texto(6, 7)).toBe("Retención");
    expect(texto(3, 1)).toMatch(/^Horas extra y deducciones/);
    expect(hoja.getCell(9, 3).value).toBe(6);    // 010001: 6 h al 25 % de los marcajes
    expect(hoja.getCell(10, 6).value).toBe(8);   // 010114: 8 h al 100 % fijadas
    expect(hoja.getCell(9, 8).value).toBe(500);  // la cooperativa de 010001, corrida a la derecha
    expect(hoja.getCell(9, 3).protection?.locked).toBe(false);
    expect(hoja.getCell(9, 3).dataValidation).toMatchObject({ type: "decimal", formulae: [0, 400] });
    expect((hoja.getCell(11, 3).value as { formula: string }).formula).toBe("SUBTOTAL(9,C9:C10)");
  });

  it("descargado y subido sin tocarlo, no cambia nada", async () => {
    const lectura = await xlsxATexto(await construirFormato(datos({ horas: horasHoy })));
    if (!lectura.ok) throw new Error(lectura.error);
    const r = validarMontos(lectura.texto, contexto({ fijadas: FIJADAS, marcajes: MARCAJES }), () => true);
    expect(r.columnasLeidas.filter((c) => c.codigo.startsWith("HE-")).map((c) => c.codigo)).toEqual(["HE-25", "HE-50", "HE-75", "HE-100"]);
    expect(r.columnasDesconocidas).toEqual([]);
    expect(r.incidencias).toEqual([]);
    expect(r.operaciones).toEqual([]);
  });

  it("las horas escritas entran como horas extra del período; las deducciones, como siempre", async () => {
    const libro = await leerLibro(await construirFormato(datos({ horas: horasHoy })));
    const hoja = libro.getWorksheet("Deducciones")!;
    hoja.getCell(9, 3).value = 10;    // 010001, 25 %: de 6 (marcajes) a 10
    hoja.getCell(9, 4).value = 2.5;   // 010001, 50 %: nuevo
    hoja.getCell(10, 6).value = 0;    // 010114, 100 %: de 8 (fijadas) a 0, que es lo de sus marcajes: se quita lo fijado
    hoja.getCell(14, 5).value = 4;    // 010003, 75 %: nuevo
    hoja.getCell(14, 10).value = 300; // 010003, Vales: nuevo (columna 6 + 4 de horas)
    const lectura = await xlsxATexto(new Uint8Array(await libro.xlsx.writeBuffer()));
    if (!lectura.ok) throw new Error(lectura.error);
    const r = validarMontos(lectura.texto, contexto({ fijadas: FIJADAS, marcajes: MARCAJES }), () => true);
    const horas = (r.operaciones as Array<OperacionHorasExtra | OperacionMonto>).filter((o): o is OperacionHorasExtra => o.clase === "HORAS_EXTRA");
    expect(horas.map((o) => `${o.empleadoId}|${JSON.stringify(o.horas)}`)).toEqual([
      'e1|{"diurnas":"10.00","mixtas":"2.50"}',
      'e2|{"feriado":null}',
      'e3|{"nocturnas":"4.00"}',
    ]);
    const montos = (r.operaciones as Array<OperacionHorasExtra | OperacionMonto>).filter((o): o is OperacionMonto => o.clase === "MONTO_PERIODO");
    expect(montos.map((o) => `${o.empleadoId}|${o.tipoDeduccionId}|${o.monto}`)).toEqual(["e3|vales|300.00"]);
    expect(r.previsualizacion.find((p) => p.referencia.startsWith("010001"))?.cambios).toEqual(["25 %: 6 h → 10 h", "50 %: — → 2.5 h"]);
    expect(r.incidencias).toEqual([]);
  });

  it("más de 4 horas extra por día en el período se avisa (puede ser un error de tecleo)", async () => {
    const libro = await leerLibro(await construirFormato(datos({ horas: horasHoy })));
    libro.getWorksheet("Deducciones")!.getCell(9, 3).value = 61; // 15 días × 4 = 60
    const lectura = await xlsxATexto(new Uint8Array(await libro.xlsx.writeBuffer()));
    if (!lectura.ok) throw new Error(lectura.error);
    const r = validarMontos(lectura.texto, contexto({ fijadas: FIJADAS, marcajes: MARCAJES }), () => true);
    expect(r.incidencias.map((i) => `${i.severidad}: ${i.mensaje}`)).toEqual([expect.stringMatching(/^AVISO: 010001 queda con 61 h extra en 15 días: pasa de 4 por día/)]);
    expect(r.operaciones).toHaveLength(1);
  });
});

// ─── El formato por grupo (pedido del 2026-11-27) ───────────────────────────

const Q = periodoDeHojaGrupo("QUINCENAL", "2026-12", 1);
const M = periodoDeHojaGrupo("MENSUAL", "2026-12", 1);
const GRUPO_EMP = {
  ...EMPLEADOS,
  e4: { id: "e4", codigo: "020004", nombre: "Bertha Lidia Mejia" },
  e5: { id: "e5", codigo: "010500", nombre: "Carlos Mensual Rivera" },
};
const HOY_GRUPO: Record<string, number> = { ...HOY, "e4|audi": 100, "e5|afp": 1200 };
const montoGrupo = (e: string, t: string) => (HOY_GRUPO[`${e}|${t}`] ? money(HOY_GRUPO[`${e}|${t}`]) : null);

function datosGrupo(o: Partial<DatosFormatoGrupo> = {}): DatosFormatoGrupo {
  return {
    grupo: "Grupo PAGSA", etiquetaSucursal: "Sucursal", columnas: COLUMNAS, conHoras: false,
    hojas: [
      {
        periodo: Q, monto: montoGrupo,
        secciones: [
          { nombre: "Pagsa SPS", departamentos: [{ nombre: "Administracion", empleados: [GRUPO_EMP.e1, GRUPO_EMP.e2] }, { nombre: "Ventas", empleados: [GRUPO_EMP.e3] }] },
          { nombre: "Audi Tegus", departamentos: [{ nombre: "Taller", empleados: [GRUPO_EMP.e4] }] },
          { nombre: "Sin nadie", departamentos: [{ nombre: "Vacío", empleados: [] }] },
        ],
      },
      { periodo: M, monto: montoGrupo, secciones: [{ nombre: "Pagsa SPS", departamentos: [{ nombre: "Gerencia", empleados: [GRUPO_EMP.e5] }] }] },
    ],
    ...o,
  };
}

/** El contexto de un período: e5 cobra mensual, los demás quincenal. */
function contextoDe(periodo: typeof Q): ContextoMontos {
  const estados = new Map<string, EstadoCelda>(
    Object.entries(HOY_GRUPO).map(([k, v]) => [k, { novedad: null, cadaPlanilla: money(v) as Money, otros: money(0) }]),
  );
  const empleados = new Map(Object.values(GRUPO_EMP).map((e) => [e.codigo.toLowerCase(), {
    id: e.id, codigo: e.codigo, nombre: e.nombre, sucursalId: "s", departamentoId: "d",
    tipoPlanilla: (e.id === "e5" ? "MENSUAL" : "QUINCENAL") as "MENSUAL" | "QUINCENAL", cobra: true,
  }]));
  return { periodo, tipos: COLUMNAS, noImportables: new Map(), empleados, estados, planillas: new Map(), horas: null };
}

async function hojasDelLibro(bytes: Uint8Array) {
  const lectura = await leerArchivoDeMontos("deducciones_grupo_Grupo-PAGSA_2026-12_1a-quincena.xlsx", bytes);
  if (!lectura.ok) throw new Error(lectura.error);
  if (!lectura.hojas) throw new Error("se esperaba el libro por grupo");
  return lectura.hojas;
}

describe("el formato por grupo", () => {
  it("la hoja quincenal es de la quincena elegida y la mensual, del mes completo", () => {
    expect(Q).toEqual({ tipo: "QUINCENAL", desde: "2026-12-01", hasta: "2026-12-15" });
    expect(periodoDeHojaGrupo("QUINCENAL", "2026-02", 2)).toEqual({ tipo: "QUINCENAL", desde: "2026-02-16", hasta: "2026-02-28" });
    expect(M).toEqual({ tipo: "MENSUAL", desde: "2026-12-01", hasta: "2026-12-31" });
    expect(periodoDeHojaGrupo("MENSUAL", "2026-12", 2)).toEqual(M);
  });

  it("el nombre del archivo lleva el grupo y la quincena, pero no la forma de un solo período", () => {
    const n = nombreArchivoGrupo("Grupo PAGSA / Ñ", "2026-12", 2);
    expect(n).toBe("deducciones_grupo_Grupo-PAGSA-N_2026-12_2a-quincena.xlsx");
    expect(periodoDeNombreArchivo(n)).toBeNull();
  });

  it("una hoja por planilla, con las sucursales una debajo de otra y el total del grupo al final", async () => {
    const libro = await leerLibro(await construirFormatoGrupo(datosGrupo()));
    expect(libro.worksheets.map((w) => `${w.name}:${w.state}`)).toEqual(["Quincenal:visible", "Mensual:visible", "Instrucciones:visible", "g360-exportado:veryHidden", "g360-periodos:veryHidden"]);
    const q = libro.getWorksheet("Quincenal")!;
    const texto = (r: number, c: number) => String(q.getCell(r, c).value ?? "");
    const formula = (r: number, c: number) => (q.getCell(r, c).value as { formula: string }).formula;
    expect(texto(1, 1)).toBe("GRUPO PAGSA");
    expect(texto(2, 1)).toBe("Planilla quincenal: 1.ª quincena de diciembre de 2026, del 01/12/2026 al 15/12/2026");
    expect(texto(3, 1)).toBe("Deducciones por sucursal, una debajo de otra.");
    expect([texto(8, 1), texto(8, 2)]).toEqual(["", "Sucursal: PAGSA SPS"]);
    expect([texto(9, 1), texto(9, 2), texto(10, 1), texto(11, 1)]).toEqual(["Depto. 01", "ADMINISTRACION", "010001", "010114"]);
    expect(formula(12, 3)).toBe("SUBTOTAL(9,C10:C11)");
    expect([texto(14, 1), texto(15, 1), texto(16, 2)]).toEqual(["Depto. 02", "010003", "Total Depto. 02"]);
    expect(texto(18, 2)).toBe("Total PAGSA SPS");
    expect(formula(18, 3)).toBe("SUBTOTAL(9,C9:C17)");
    // La segunda sucursal, después de una fila en blanco; los departamentos se numeran de nuevo.
    expect([texto(20, 2), texto(21, 1), texto(21, 2), texto(22, 1)]).toEqual(["Sucursal: AUDI TEGUS", "Depto. 01", "TALLER", "020004"]);
    expect(texto(25, 2)).toBe("Total AUDI TEGUS");
    expect(formula(25, 4)).toBe("SUBTOTAL(9,D21:D24)");
    // La sucursal sin nadie no sale; el total del grupo suma todo sin contar los subtotales.
    expect(texto(27, 2)).toBe("Total GRUPO PAGSA");
    expect(formula(27, 4)).toBe("SUBTOTAL(9,D8:D26)");
    expect(q.rowCount).toBe(27);
    expect(q.getCell(10, 4).value).toBe(500);
    expect(q.getCell(22, 4).value).toBe(100);
    expect(q.getCell(22, 4).protection?.locked).toBe(false);
    expect(q.getCell(20, 2).protection?.locked).not.toBe(false);
    expect((q as unknown as { sheetProtection?: { sheet?: boolean } }).sheetProtection?.sheet).toBe(true);

    const m = libro.getWorksheet("Mensual")!;
    expect(String(m.getCell(2, 1).value)).toBe("Planilla mensual: Diciembre de 2026, del 01/12/2026 al 31/12/2026");
    expect([String(m.getCell(8, 2).value), String(m.getCell(10, 1).value), String(m.getCell(13, 2).value), String(m.getCell(15, 2).value)])
      .toEqual(["Sucursal: PAGSA SPS", "010500", "Total PAGSA SPS", "Total GRUPO PAGSA"]);
    expect(m.getCell(10, 7).value).toBe(1200);
  });

  it("el lector devuelve cada hoja con su período, según la hoja oculta", async () => {
    const hojas = await hojasDelLibro(await construirFormatoGrupo(datosGrupo()));
    expect(hojas.map((h) => `${h.nombre}|${h.periodo.tipo}|${h.periodo.desde}|${h.periodo.hasta}`)).toEqual([
      "Quincenal|QUINCENAL|2026-12-01|2026-12-15",
      "Mensual|MENSUAL|2026-12-01|2026-12-31",
    ]);
    // Un archivo de una sola hoja sigue leyéndose como siempre.
    const una = await leerArchivoDeMontos("x.xlsx", await construirFormato(datos()));
    expect(una.ok && una.texto !== undefined && !una.hojas).toBe(true);
  });

  it("descargado y subido sin tocarlo, no cambia nada en ninguna hoja", async () => {
    for (const h of await hojasDelLibro(await construirFormatoGrupo(datosGrupo()))) {
      const r = validarMontos(h.texto, contextoDe(h.periodo), () => true);
      expect(r.columnasDesconocidas).toEqual([]);
      expect(r.incidencias).toEqual([]);
      expect(r.operaciones).toEqual([]);
      expect(r.sinCambio).toBe(h.nombre === "Quincenal" ? 5 : 1);
    }
  });

  it("lo escrito en la hoja mensual va al mes y lo de la quincenal, a la quincena", async () => {
    const libro = await leerLibro(await construirFormatoGrupo(datosGrupo()));
    libro.getWorksheet("Quincenal")!.getCell(22, 4).value = 150;  // 020004, Coop. AUDI: de 100 a 150
    libro.getWorksheet("Mensual")!.getCell(10, 6).value = 400;    // 010500, Vales: nuevo
    // Como al guardar en Excel: las fórmulas de los totales llevan su resultado.
    for (const [hoja, r, c, total] of [["Quincenal", 25, 4, 150], ["Quincenal", 27, 4, 650], ["Mensual", 13, 6, 400], ["Mensual", 15, 6, 400]] as const) {
      const celda = libro.getWorksheet(hoja)!.getCell(r, c);
      celda.value = { formula: (celda.value as { formula: string }).formula, result: total };
    }
    const hojas = await hojasDelLibro(new Uint8Array(await libro.xlsx.writeBuffer()));
    const ops = hojas.map((h) => {
      const r = validarMontos(h.texto, contextoDe(h.periodo), () => true);
      expect(r.incidencias).toEqual([]);
      return (r.operaciones as OperacionMonto[]).map((o) => `${h.periodo.tipo}|${o.empleadoId}|${o.tipoDeduccionId}|${o.monto}`);
    });
    expect(ops).toEqual([["QUINCENAL|e4|audi|150.00"], ["MENSUAL|e5|vales|400.00"]]);
  });

  it("con horas extra, las dos hojas las llevan antes de las deducciones", async () => {
    const libro = await leerLibro(await construirFormatoGrupo(datosGrupo({
      conHoras: true,
      hojas: datosGrupo().hojas.map((h) => ({ ...h, horas: horasHoy })),
    })));
    for (const nombre of ["Quincenal", "Mensual"]) {
      const hoja = libro.getWorksheet(nombre)!;
      expect(String(hoja.getCell(3, 1).value)).toBe("Horas extra y deducciones por sucursal, una debajo de otra.");
      expect(String(hoja.getCell(6, 3).value)).toBe("Horas extra");
    }
    expect(libro.getWorksheet("Quincenal")!.getCell(10, 3).value).toBe(6); // 010001: 6 h al 25 % de los marcajes
  });

  it("sin una de sus hojas, o con la de períodos dañada, el libro no se lee", async () => {
    const libro = await leerLibro(await construirFormatoGrupo(datosGrupo()));
    libro.removeWorksheet(libro.getWorksheet("Mensual")!.id);
    const sinHoja = await leerArchivoDeMontos("g.xlsx", new Uint8Array(await libro.xlsx.writeBuffer()));
    expect(sinHoja).toEqual({ ok: false, error: "Falta la hoja «Mensual» del formato por grupo: no la borre ni le cambie el nombre." });

    const otro = await leerLibro(await construirFormatoGrupo(datosGrupo()));
    otro.getWorksheet("g360-periodos")!.getCell(2, 3).value = "2026-13-01";
    const danado = await leerArchivoDeMontos("g.xlsx", new Uint8Array(await otro.xlsx.writeBuffer()));
    expect(danado.ok).toBe(false);
  });
});

// ─── Un monto borrado del archivo se quita (pedido del 2026-12-09) ──────────
//
// «Celda vacía: no cambia nada» hacía que un monto BORRADO tampoco se quitara: el archivo
// decía «no hay cambios». El libro guarda en una hoja muy oculta lo que traía cada celda.

describe("lo que se borra del formato se quita", () => {
  /** 010003 tiene su préstamo BANCATLAN como monto del período ya importado (no de cada planilla). */
  function conNovedad(o: Partial<ContextoMontos> = {}): ContextoMontos {
    const c = { ...contexto(), ...o };
    c.estados.set("e3|bat", { novedad: { id: "n1", monto: money(1959.37) }, cadaPlanilla: money(0), otros: money(0) });
    return c;
  }
  /** Descarga el formato, lo edita como en Excel y lo vuelve a leer como lo hace el importador. */
  async function editarYLeer(bytes: Uint8Array, editar: (libro: ExcelJS.Workbook) => void) {
    const libro = await leerLibro(bytes);
    editar(libro);
    const l = await leerArchivoDeMontos("x.xlsx", new Uint8Array(await libro.xlsx.writeBuffer()));
    if (!l.ok || l.texto === undefined) throw new Error("no se leyó");
    return l;
  }
  const montos = (r: ReturnType<typeof validarMontos>) =>
    (r.operaciones as OperacionMonto[]).filter((o) => o.clase === "MONTO_PERIODO").map((o) => `${o.empleadoId}|${o.tipoDeduccionId}|${o.accion}|${o.monto}`);

  it("el libro guarda, en una hoja que Excel no deja mostrar, lo que traía cada celda", async () => {
    const libro = await leerLibro(await construirFormato(datos()));
    expect(libro.getWorksheet("g360-exportado")?.state).toBe("veryHidden");
    const l = await leerArchivoDeMontos("x.xlsx", await construirFormato(datos()));
    if (!l.ok || !l.exportado) throw new Error("sin hoja oculta");
    expect([...l.exportado.entries()].sort()).toEqual([
      ["010001|AFP-ATL", 900], ["010001|COOP-AUDI", 500], ["010003|PTMO-BANCATLAN", 1959.37], ["010114|ISR-FIJO", 2500],
    ]);
  });

  it("borrado el único monto de una fila (como el caso de Edbin): se quita, aunque la fila quede vacía", async () => {
    const l = await editarYLeer(await construirFormato(datos()), (libro) => { libro.getWorksheet("Deducciones")!.getCell(14, 5).value = null; });
    const r = validarMontos(l.texto!, { ...conNovedad(), exportado: l.exportado }, () => true);
    expect(montos(r)).toEqual(["e3|bat|QUITAR|0.00"]);
    expect(r.seQuitan).toBe(1);
    expect(r.previsualizacion[0]).toMatchObject({ accion: "QUITAR", cambios: [expect.stringMatching(/1,959\.37 → —/), "lo borró en el archivo"] });
    expect(r.incidencias).toEqual([]);
  });

  it("borrado uno de cada planilla: no se cobra en este período, y vuelve en el siguiente", async () => {
    const l = await editarYLeer(await construirFormato(datos()), (libro) => { libro.getWorksheet("Deducciones")!.getCell(9, 4).value = null; });
    const r = validarMontos(l.texto!, { ...contexto(), exportado: l.exportado }, () => true);
    expect(montos(r)).toEqual(["e1|audi|PONER|0.00"]);
    expect(r.previsualizacion[0].cambios).toEqual([expect.stringMatching(/500\.00 → —/), "lo borró en el archivo", expect.stringMatching(/no se cobra en este período/)]);
  });

  it("una celda que ya venía vacía no quita nada, aunque en el sistema se haya puesto un monto después", async () => {
    const bytes = await construirFormato(datos());
    const ctx = contexto();
    ctx.estados.set("e2|vales", { novedad: { id: "n2", monto: money(100) }, cadaPlanilla: money(0), otros: money(0) });
    const l = await editarYLeer(bytes, () => {});
    const r = validarMontos(l.texto!, { ...ctx, exportado: l.exportado }, () => true);
    expect(r.operaciones).toEqual([]);
    expect(r.incidencias).toEqual([]);
  });

  it("borrada una cuota de préstamo, que sigue su curso: no se puede, y se explica", async () => {
    const ctx = contexto();
    ctx.estados.set("e3|bat", { novedad: null, cadaPlanilla: money(0), otros: money(1959.37) });
    const l = await editarYLeer(await construirFormato(datos()), (libro) => { libro.getWorksheet("Deducciones")!.getCell(14, 5).value = null; });
    const r = validarMontos(l.texto!, { ...ctx, exportado: l.exportado }, () => true);
    expect(r.operaciones).toEqual([]);
    expect(r.incidencias.map((i) => `${i.severidad}|${i.mensaje}`)).toEqual([expect.stringMatching(/^ERROR\|Borró el monto, pero este tipo lleva L\s?1,959\.37 en cuotas/)]);
  });

  it("sin la hoja oculta (un CSV, o un formato descargado antes): vacía no quita nada, pero avisa qué quedó", async () => {
    const l = await editarYLeer(await construirFormato(datos()), (libro) => {
      libro.getWorksheet("Deducciones")!.getCell(14, 5).value = null;
      libro.removeWorksheet(libro.getWorksheet("g360-exportado")!.id);
    });
    expect(l.exportado).toBeNull();
    const r = validarMontos(l.texto!, { ...conNovedad(), exportado: l.exportado }, () => true);
    expect(r.operaciones).toEqual([]);
    expect(r.incidencias.map((i) => `${i.severidad}|${i.mensaje}`)).toEqual([
      expect.stringMatching(/^AVISO\|Una celda vacía tiene monto en el sistema y no se cambia \(010003, Préstamo BANCATLAN: L\s?1,959\.37\)\..*escriba 0.*basta con borrarlo/),
    ]);
  });

  it("horas borradas: no se pagan en el período; días borrados: vuelven a los días con derecho a salario", async () => {
    const conDias = datos({ horas: horasHoy, dias: (e) => (e === "e1" ? 13 : 15) });
    // Columnas: código, nombre, días (3), horas 25/50/75/100 (4 a 7) y las deducciones.
    const l = await editarYLeer(await construirFormato(conDias), (libro) => {
      const h = libro.getWorksheet("Deducciones")!;
      h.getCell(9, 3).value = null;  // 010001: tenía 13 días escritos
      h.getCell(9, 4).value = null;  // 010001: 6 h al 25 % de los marcajes
    });
    const ctx: ContextoMontos = {
      ...contexto({ fijadas: FIJADAS, marcajes: MARCAJES }),
      dias: { fijados: new Map([["e1", 13]]), porOmision: new Map([["e1", 15], ["e2", 15], ["e3", 15]]) },
      exportado: l.exportado,
    };
    const r = validarMontos(l.texto!, ctx, () => true);
    const ops = r.operaciones as Array<{ clase: string; empleadoId: string; accion: string; horas?: unknown; dias?: unknown }>;
    expect(ops.map((o) => `${o.clase}|${o.empleadoId}|${o.accion}|${JSON.stringify(o.horas ?? o.dias ?? null)}`)).toEqual([
      "DIAS_TRABAJADOS|e1|QUITAR|null",
      'HORAS_EXTRA|e1|PONER|{"diurnas":"0.00"}',
    ]);
  });

  it("la lista por empleado también recuerda lo que traía cada celda", async () => {
    const empleados = Object.values(EMPLEADOS).map((e) => ({ ...e, departamento: "Ventas" }));
    const ctx = conNovedad();
    const { columnas, filas, exportado } = armarMatriz(empleados, COLUMNAS, ctx.estados);
    const libro = await leerLibro(await plantillaXlsx(columnas, filas, { exportado }));
    const datosHoja = libro.getWorksheet("Datos")!;
    const col = (datosHoja.getRow(1).values as unknown[]).findIndex((v) => String(v).includes("(PTMO-BANCATLAN)"));
    const fila = filas.findIndex((f) => f[0] === "010003") + 2;
    datosHoja.getCell(fila, col).value = null;
    const l = await leerArchivoDeMontos("x.xlsx", new Uint8Array(await libro.xlsx.writeBuffer()));
    if (!l.ok || l.texto === undefined) throw new Error("no se leyó");
    const r = validarMontos(l.texto, { ...ctx, exportado: l.exportado }, () => true);
    expect(montos(r)).toEqual(["e3|bat|QUITAR|0.00"]);
  });
});
