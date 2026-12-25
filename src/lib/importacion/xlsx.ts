/**
 * Plantillas de importación en Excel.
 *
 * El archivo .xlsx se convierte a texto CSV y entra por el mismo validador que un
 * CSV: una sola regla de negocio y un solo informe, venga de donde venga. Cada fila
 * de la hoja conserva su número de línea para que el informe coincida con lo que la
 * persona ve en Excel, incluso si dejó filas en blanco.
 */

import ExcelJS from "exceljs";
import { celdaCsv } from "@/lib/reportes/formato";
import { decodificar } from "./csv";
import { MAX_FILAS_ARCHIVO } from "./lote";
import type { ColumnaCsv } from "./tipos";
import { claveExportada, type CeldasExportadas } from "./celdas-exportadas";
import { TIPOS_PLANILLA, errorDePeriodo, periodoDeNombreArchivo, type PeriodoPlanilla, type TipoPlanillaPeriodo } from "@/lib/payroll/periodos-planilla";

/** Para `leerArchivo`: un .xls antiguo es otro formato que no sabemos leer. */
export const ACEPTA_PLANTILLA = {
  patron: /\.(csv|txt|xlsx)$/i,
  descripcion: "archivos .xlsx o .csv. Si es un .xls antiguo, ábralo en Excel y guárdelo como .xlsx.",
};

/**
 * Tope de lo que puede ocupar el archivo ya descomprimido. Un .xlsx es un zip: unos
 * pocos MB pueden inflarse hasta tumbar el servidor, y exceljs lo carga en memoria.
 */
const MAX_DESCOMPRIMIDO = 200 * 1024 * 1024;

const ERROR_LECTURA = "No se pudo leer el archivo de Excel. Ábralo y guárdelo de nuevo como .xlsx, o use la plantilla CSV.";

export type LecturaArchivo = { ok: true; texto: string } | { ok: false; error: string };

/** Suma el tamaño descomprimido que declara el directorio central del zip; `null` si no es un zip. */
function tamanoDescomprimido(bytes: Uint8Array): number | null {
  const vista = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const FIN_DIRECTORIO = 0x06054b50;
  const ENTRADA = 0x02014b50;

  let fin = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 65_535; i--) {
    if (vista.getUint32(i, true) === FIN_DIRECTORIO) {
      fin = i;
      break;
    }
  }
  if (fin < 0) return null;

  let total = 0;
  let pos = vista.getUint32(fin + 16, true);
  const entradas = vista.getUint16(fin + 10, true);
  for (let n = 0; n < entradas; n++) {
    if (pos + 46 > bytes.length || vista.getUint32(pos, true) !== ENTRADA) return null;
    total += vista.getUint32(pos + 24, true);
    pos += 46 + vista.getUint16(pos + 28, true) + vista.getUint16(pos + 30, true) + vista.getUint16(pos + 32, true);
  }
  return total;
}

/** Fecha de Excel: exceljs la entrega en UTC, así que se leen las partes en UTC. */
function fechaComoTexto(d: Date): string {
  const dos = (n: number) => String(n).padStart(2, "0");
  return `${dos(d.getUTCDate())}/${dos(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}

/**
 * Valor de una celda como lo leería una persona.
 *
 * Un número con decimales se escribe siempre con dos: como texto, «2.125» se leería
 * como dos mil ciento veinticinco (`normalizarNumero`, tres dígitos = agrupación),
 * y en una celda numérica no hay ambigüedad que resolver.
 */
export function textoDeCelda(valor: ExcelJS.CellValue): string {
  if (valor === null || valor === undefined) return "";
  if (valor instanceof Date) return fechaComoTexto(valor);
  if (typeof valor === "number") return Number.isInteger(valor) ? String(valor) : valor.toFixed(2);
  if (typeof valor === "boolean") return valor ? "Sí" : "No";
  if (typeof valor === "string") return valor;
  if ("richText" in valor) return valor.richText.map((t) => t.text).join("");
  if ("text" in valor) return textoDeCelda(valor.text as ExcelJS.CellValue);
  // Una fórmula aporta su último resultado; si nunca se calculó, no hay dato.
  if ("result" in valor) return textoDeCelda((valor.result ?? null) as ExcelJS.CellValue);
  return "";
}

/** El libro cargado en memoria, con el tope de tamaño descomprimido. */
async function cargarLibroXlsx(bytes: Uint8Array): Promise<{ ok: true; libro: ExcelJS.Workbook } | { ok: false; error: string }> {
  const tamano = tamanoDescomprimido(bytes);
  if (tamano === null) return { ok: false, error: ERROR_LECTURA };
  if (tamano > MAX_DESCOMPRIMIDO) return { ok: false, error: "El archivo de Excel es demasiado grande. Divídalo, por ejemplo por sucursal." };

  const libro = new ExcelJS.Workbook();
  try {
    await libro.xlsx.load(bytes as unknown as Parameters<typeof libro.xlsx.load>[0]);
  } catch {
    return { ok: false, error: ERROR_LECTURA };
  }
  return { ok: true, libro };
}

/** Primera hoja, o la llamada «Datos» si la persona movió las pestañas de la plantilla. */
export async function xlsxATexto(bytes: Uint8Array): Promise<LecturaArchivo> {
  const c = await cargarLibroXlsx(bytes);
  if (!c.ok) return c;
  return hojaPrincipal(c.libro);
}

function hojaPrincipal(libro: ExcelJS.Workbook): LecturaArchivo {
  const hoja = libro.getWorksheet("Datos") ?? libro.worksheets[0];
  if (!hoja) return { ok: false, error: "El archivo de Excel no tiene hojas." };
  return hojaATexto(hoja);
}

/** Una hoja como texto CSV: cada fila conserva su número, aunque haya filas en blanco. */
function hojaATexto(hoja: ExcelJS.Worksheet): LecturaArchivo {
  if (hoja.rowCount - 1 > MAX_FILAS_ARCHIVO) {
    return { ok: false, error: `El archivo trae ${hoja.rowCount - 1} filas y el máximo por lote es ${MAX_FILAS_ARCHIVO}. Divídalo, por ejemplo por sucursal.` };
  }

  const lineas: string[] = [];
  for (let r = 1; r <= hoja.rowCount; r++) {
    const fila = hoja.getRow(r);
    const celdas: string[] = [];
    for (let c = 1; c <= hoja.columnCount; c++) {
      // Un salto de línea dentro de una celda descuadraría la numeración del informe.
      celdas.push(textoDeCelda(fila.getCell(c).value).replace(/\s*[\r\n]+\s*/g, " "));
    }
    // Línea vacía y no `"",""`: el lector descarta las primeras, y una fila en blanco
    // de Excel no debe contar como una fila a la que le faltan todos los datos.
    lineas.push(celdas.some((v) => v.trim() !== "") ? celdas.map(celdaCsv).join(",") : "");
  }
  return { ok: true, texto: lineas.join("\r\n") };
}

export async function textoDeArchivo(nombre: string, bytes: Uint8Array): Promise<LecturaArchivo> {
  return /\.xlsx$/i.test(nombre) ? xlsxATexto(bytes) : { ok: true, texto: decodificar(bytes) };
}

// ─── LIBRO CON VARIOS PERÍODOS (formato por grupo) ──────────────────────────────
//
// El formato por grupo (2026-11-27) trae una hoja por frecuencia (Quincenal, Mensual),
// cada una de su período. Qué período es cada hoja lo dice una hoja MUY oculta, que la
// persona no ve ni puede mostrar desde Excel: no depende del título, que se lee pero
// podría tocarse.

/** La hoja oculta del formato por grupo: hoja | tipo | desde | hasta. */
export const HOJA_PERIODOS = "g360-periodos";

/**
 * La hoja oculta de los archivos de la planilla de comisiones (la plantilla de la planilla y el
 * formato de Deducciones → Exportar): de qué planilla, grupo, sucursal y mes es. Con ella, la
 * planilla de comisiones no acepta el de otra sucursal u otro mes y Montos del período lo rechaza.
 */
export const HOJA_CONTROL_COMISIONES = "g360-comisiones";

/** Lo que dice la hoja de control de un archivo de comisiones. Los de antes del 2026-12-24 sólo traen la planilla. */
export interface ControlComisiones {
  /** La planilla de la que se descargó, si ya existía. */
  planillaId: string | null;
  /** El grupo (modelo `Sucursal`) y la sucursal (`Division`; null, todo el grupo). */
  sucursalId: string | null;
  divisionId: string | null;
  /** «AAAA-MM». */
  mesPago: string | null;
  /** Para los mensajes: «Grupo PAGSA / Pagsa SPS». */
  unidad: string | null;
}

const COLUMNAS_CONTROL = ["planilla", "grupo", "sucursal", "mesPago", "unidad"] as const;

export function escribirControlComisiones(libro: ExcelJS.Workbook, c: ControlComisiones): void {
  // Oculta del todo: Excel no la deja mostrar.
  const hoja = libro.addWorksheet(HOJA_CONTROL_COMISIONES, { state: "veryHidden" });
  hoja.addRow([...COLUMNAS_CONTROL]);
  hoja.addRow([c.planillaId ?? "", c.sucursalId ?? "", c.divisionId ?? "", c.mesPago ?? "", c.unidad ?? ""]);
}

/** La hoja de control de un .xlsx subido; null si no la trae (o no se puede abrir: eso lo dice la lectura). */
export async function leerControlComisiones(bytes: Uint8Array): Promise<ControlComisiones | null> {
  const c = await cargarLibroXlsx(bytes);
  if (!c.ok) return null;
  const hoja = c.libro.getWorksheet(HOJA_CONTROL_COMISIONES);
  if (!hoja) return null;
  const valor = (col: number) => textoDeCelda(hoja.getRow(2).getCell(col).value).trim() || null;
  return { planillaId: valor(1), sucursalId: valor(2), divisionId: valor(3), mesPago: valor(4), unidad: valor(5) };
}

export interface HojaDePeriodo {
  /** El nombre de la pestaña: «Quincenal», «Mensual». */
  nombre: string;
  periodo: PeriodoPlanilla;
  texto: string;
  /** Lo que traía cada celda al descargarse (`HOJA_EXPORTADO`), o null si el libro no lo dice. */
  exportado: CeldasExportadas | null;
}

/** Un archivo de montos: una sola hoja (lo de siempre) o el libro por grupo, con varias. */
export type LecturaMontos =
  | {
      ok: true; texto: string; exportado: CeldasExportadas | null;
      /** El período para el que se descargó, si el archivo lo dice: puede no ser el que se elige al subirlo. */
      periodo: PeriodoPlanilla | null;
      /** Es un archivo de la planilla de comisiones (trae `HOJA_CONTROL_COMISIONES`). */
      deComisiones?: boolean;
      hojas?: undefined;
    }
  | { ok: true; hojas: HojaDePeriodo[]; texto?: undefined; exportado?: undefined; periodo?: undefined; deComisiones?: undefined }
  | { ok: false; error: string };

// ─── LO QUE TRAÍA CADA CELDA (pedido de Edbin, 2026-12-09) ──────────────────────
//
// «Celda vacía: no cambia nada» protege lo que nadie tocó, pero un monto que la persona
// BORRA del archivo también llegaba vacío y no se quitaba. El formato y la lista por
// empleado guardan en una hoja MUY oculta lo que traía cada celda al descargarse: una
// celda que venía con algo y llega vacía se borró a propósito. Sin esa hoja (un CSV, un
// archivo hecho a mano o descargado antes), vacía sigue sin cambiar nada.

/** La hoja oculta: hoja | código del empleado | columna (código del tipo, «HE-25», «DIAS») | valor. */
export const HOJA_EXPORTADO = "g360-exportado";

export { claveExportada, type CeldasExportadas } from "./celdas-exportadas";

export interface CeldaExportada {
  hoja: string;
  codigo: string;
  columna: string;
  valor: number;
  /** El monto viene de un período anterior: todavía no estaba en el sistema. */
  traida?: boolean;
}

/**
 * Escribe la hoja oculta. Va aunque no haya ninguna celda con algo: dice que el libro sabe lo
 * que traía. En el archivo de una sola hoja, el encabezado lleva además su período: así se
 * reconoce el de otra quincena aunque le cambien el nombre.
 */
export function escribirExportado(libro: ExcelJS.Workbook, celdas: readonly CeldaExportada[], periodo?: PeriodoPlanilla): void {
  const hoja = libro.addWorksheet(HOJA_EXPORTADO, { state: "veryHidden" });
  hoja.addRow(["hoja", "codigo", "columna", "valor", "traida", ...(periodo ? [periodo.tipo, periodo.desde, periodo.hasta] : [])]);
  for (const c of celdas) hoja.addRow([c.hoja, c.codigo, c.columna, c.valor, ...(c.traida ? [1] : [])]);
}

/** Hoja → celdas exportadas, o null si el libro no trae la hoja oculta. */
function leerExportado(libro: ExcelJS.Workbook): Map<string, CeldasExportadas> | null {
  const hoja = libro.getWorksheet(HOJA_EXPORTADO);
  if (!hoja) return null;
  const porHoja = new Map<string, CeldasExportadas>();
  for (let r = 2; r <= hoja.rowCount; r++) {
    const fila = hoja.getRow(r);
    const [nombre, codigo, columna] = [1, 2, 3].map((c) => textoDeCelda(fila.getCell(c).value).trim());
    const valor = Number(textoDeCelda(fila.getCell(4).value));
    if (!nombre || !codigo || !columna || !Number.isFinite(valor)) continue;
    const celdas: CeldasExportadas = porHoja.get(nombre) ?? new Map<string, number>();
    celdas.set(claveExportada(codigo, columna), valor);
    if (textoDeCelda(fila.getCell(5).value).trim()) celdas.traidas = new Set([...(celdas.traidas ?? []), claveExportada(codigo, columna)]);
    porHoja.set(nombre, celdas);
  }
  return porHoja;
}

const leerPeriodo = (tipo: string, desde: string, hasta: string): PeriodoPlanilla | null =>
  TIPOS_PLANILLA.includes(tipo as TipoPlanillaPeriodo) && !errorDePeriodo({ desde, hasta }) ? { tipo: tipo as TipoPlanillaPeriodo, desde, hasta } : null;

/**
 * Para qué período se descargó un archivo de una sola hoja: lo dice la hoja oculta; en los de
 * antes del 2026-12-21, su nombre o el título («Deducciones de la 1.ª quincena de…, del
 * 01/12/2026 al 15/12/2026 (planilla quincenal)»).
 */
export function periodoDelArchivo(nombre: string, texto: string, libro?: ExcelJS.Workbook): PeriodoPlanilla | null {
  const oculta = libro?.getWorksheet(HOJA_EXPORTADO);
  if (oculta) {
    const [tipo, desde, hasta] = [6, 7, 8].map((c) => textoDeCelda(oculta.getRow(1).getCell(c).value).trim());
    const p = leerPeriodo(tipo, desde, hasta);
    if (p) return p;
  }
  const delNombre = periodoDeNombreArchivo(nombre);
  if (delNombre) return delNombre;
  const m = /del (\d{2})\/(\d{2})\/(\d{4}) al (\d{2})\/(\d{2})\/(\d{4}) \(planilla (semanal|quincenal|mensual)\)/i.exec(texto.split(/\r?\n/, 6).join("\n"));
  return m ? leerPeriodo(m[7].toUpperCase(), `${m[3]}-${m[2]}-${m[1]}`, `${m[6]}-${m[5]}-${m[4]}`) : null;
}

const LIBRO_DANADO = "La hoja de períodos del libro está dañada: vuelva a descargar el formato por grupo.";

/** El libro por grupo hoja por hoja, con su período; cualquier otro archivo, como siempre. */
export async function leerArchivoDeMontos(nombre: string, bytes: Uint8Array): Promise<LecturaMontos> {
  if (!/\.xlsx$/i.test(nombre)) {
    const texto = decodificar(bytes);
    return { ok: true, texto, exportado: null, periodo: periodoDelArchivo(nombre, texto) };
  }
  const c = await cargarLibroXlsx(bytes);
  if (!c.ok) return c;
  const exportado = leerExportado(c.libro);
  const control = c.libro.getWorksheet(HOJA_PERIODOS);
  if (!control) {
    const principal = c.libro.getWorksheet("Datos") ?? c.libro.worksheets[0];
    const lectura = hojaPrincipal(c.libro);
    if (!lectura.ok) return lectura;
    return {
      ok: true, texto: lectura.texto, exportado: exportado ? (exportado.get(principal?.name ?? "") ?? new Map()) : null,
      periodo: periodoDelArchivo(nombre, lectura.texto, c.libro),
      ...(c.libro.getWorksheet(HOJA_CONTROL_COMISIONES) ? { deComisiones: true } : {}),
    };
  }

  const hojas: HojaDePeriodo[] = [];
  let filas = 0;
  for (let r = 2; r <= control.rowCount; r++) {
    const [nombreHoja, tipo, desde, hasta] = [1, 2, 3, 4].map((col) => textoDeCelda(control.getRow(r).getCell(col).value).trim());
    if (!nombreHoja && !tipo) continue;
    const periodo = { tipo: tipo as TipoPlanillaPeriodo, desde, hasta };
    if (!TIPOS_PLANILLA.includes(periodo.tipo) || errorDePeriodo(periodo)) return { ok: false, error: LIBRO_DANADO };
    if (hojas.some((h) => h.nombre === nombreHoja)) return { ok: false, error: LIBRO_DANADO };
    const hoja = c.libro.getWorksheet(nombreHoja);
    if (!hoja) return { ok: false, error: `Falta la hoja «${nombreHoja}» del formato por grupo: no la borre ni le cambie el nombre.` };
    const lectura = hojaATexto(hoja);
    if (!lectura.ok) return lectura;
    filas += hoja.rowCount;
    hojas.push({ nombre: nombreHoja, periodo, texto: lectura.texto, exportado: exportado ? (exportado.get(nombreHoja) ?? new Map()) : null });
  }
  if (!hojas.length) return { ok: false, error: LIBRO_DANADO };
  if (filas > MAX_FILAS_ARCHIVO) {
    return { ok: false, error: `El libro trae ${filas} filas entre sus hojas y el máximo por lote es ${MAX_FILAS_ARCHIVO}. Descárguelo con menos frecuencias.` };
  }
  return { ok: true, hojas };
}

const COLUMNAS_NUMERO = new Set(["monto", "salario_base", "diurnas", "mixtas", "nocturnas", "feriado", "saldo"]);
const COLUMNAS_ENTERO = new Set(["cuotas_meses", "cuotas_pagadas"]);

/**
 * Formato de cada columna. Todo lo demás va como TEXTO, y eso incluye las fechas:
 * en un Windows en inglés, Excel convertiría 03/04/2026 en 4 de marzo sin avisar,
 * mientras que como texto llega tal cual y el validador lo lee con el día primero.
 * También conserva los ceros a la izquierda de un código o una identidad.
 */
function formatoColumna(c: ColumnaCsv): string {
  // Con separador de miles: una columna de montos por empleado se lee como planilla.
  if (c.formato === "monto") return "#,##0.00";
  if (c.formato === "entero" || COLUMNAS_ENTERO.has(c.clave)) return "0";
  if (COLUMNAS_NUMERO.has(c.clave)) return "0.00";
  return "@";
}

const esNumerica = (c: ColumnaCsv) => !!c.formato || COLUMNAS_NUMERO.has(c.clave) || COLUMNAS_ENTERO.has(c.clave);

/**
 * Plantilla vacía: hoja «Datos» sólo con cabeceras y hoja «Instrucciones» con el
 * ejemplo. Sin fila de ejemplo en los datos: su código podría ser el de un empleado
 * real y aplicarse si a alguien se le olvida borrarla.
 *
 * `filas` la llena al exportar personas reales: el mismo archivo se puede corregir
 * y volver a importar. Los montos van como número, para que Excel pueda sumarlos.
 */
export async function plantillaXlsx(
  columnas: readonly ColumnaCsv[],
  filas: readonly (readonly string[])[] = [],
  /**
   * `notas`: las primeras líneas de «Instrucciones», en lugar de la general.
   * `fijarColumnas`: las primeras quedan quietas al desplazarse.
   * `listas`: columnas que se llenan eligiendo de una lista desplegable (clave → valores).
   */
  opciones: {
    notas?: readonly string[];
    fijarColumnas?: number;
    listas?: Record<string, readonly string[]>;
    /** Lo que trae cada celda (sin la hoja: es «Datos»), para reconocer al subirlo un monto borrado. */
    exportado?: ReadonlyArray<Omit<CeldaExportada, "hoja">>;
    /** El período del archivo de montos, para reconocerlo al subirlo. */
    periodo?: PeriodoPlanilla;
    /** Celdas que van con otro fondo: `${fila}|${columna}`, desde cero (los montos traídos de un período anterior). */
    resaltadas?: { celdas: ReadonlySet<string>; color: string };
  } = {}
): Promise<Uint8Array> {
  const libro = new ExcelJS.Workbook();
  const datos = libro.addWorksheet("Datos", { views: [{ state: "frozen", ySplit: 1, xSplit: opciones.fijarColumnas ?? 0 }] });
  datos.columns = columnas.map((c) => ({
    header: c.etiqueta,
    key: c.clave,
    width: Math.min(40, Math.max(14, c.etiqueta.length + 4)),
    style: { numFmt: formatoColumna(c) },
  }));
  const cabecera = datos.getRow(1);
  cabecera.eachCell((celda, n) => {
    celda.numFmt = "@";
    celda.font = { bold: true, color: { argb: "FFFFFFFF" } };
    celda.fill = { type: "pattern", pattern: "solid", fgColor: { argb: columnas[n - 1].requerido ? "FF0B5A6E" : "FF4B5563" } };
    celda.alignment = { vertical: "middle" };
  });
  for (const fila of filas) {
    datos.addRow(fila.map((valor, i) => (esNumerica(columnas[i]) && valor !== "" ? Number(valor) : valor)));
  }
  for (const clave of opciones.resaltadas?.celdas ?? []) {
    const [i, j] = clave.split("|").map(Number);
    datos.getCell(i + 2, j + 1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: opciones.resaltadas!.color } };
  }
  // Lista desplegable: elegir es más rápido que escribir y no deja errores de tecleo.
  // Excel limita la lista escrita a 255 caracteres; los valores no pueden llevar comas.
  const hasta = Math.max(filas.length + 200, 300);
  for (const [clave, valores] of Object.entries(opciones.listas ?? {})) {
    const col = columnas.findIndex((c) => c.clave === clave) + 1;
    if (!col) continue;
    const formula = `"${valores.join(",")}"`;
    for (let r = 2; r <= hasta; r++) {
      datos.getCell(r, col).dataValidation = {
        type: "list", allowBlank: true, formulae: [formula],
        showErrorMessage: true, errorTitle: "Valor no válido", error: `Elija de la lista: ${valores.join(", ")}.`,
      };
    }
  }

  const ayuda = libro.addWorksheet("Instrucciones");
  for (const nota of opciones.notas ?? ["Llene la hoja Datos, una fila por registro. No cambie los nombres de las columnas. Las de color azul son obligatorias."]) {
    ayuda.addRow([nota]);
  }
  ayuda.addRow([]);
  const titulos = ayuda.addRow(["Columna", "¿Obligatoria?", "Qué poner", "Ejemplo"]);
  titulos.font = { bold: true };
  for (const c of columnas) {
    ayuda.addRow([c.etiqueta, c.requerido ? "Sí" : "No", c.descripcion, c.ejemplo ?? ""]);
  }
  ayuda.getColumn(1).width = 24;
  ayuda.getColumn(2).width = 14;
  ayuda.getColumn(3).width = 90;
  ayuda.getColumn(4).width = 20;
  ayuda.getColumn(3).alignment = { wrapText: true, vertical: "top" };
  if (opciones.exportado) escribirExportado(libro, opciones.exportado.map((c) => ({ hoja: datos.name, ...c })), opciones.periodo);

  return new Uint8Array(await libro.xlsx.writeBuffer());
}

/** Cabeceras HTTP de una plantilla en Excel. */
export function cabecerasXlsx(nombreArchivo: string): HeadersInit {
  return {
    "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "Content-Disposition": `attachment; filename="${nombreArchivo.replace(/[^a-zA-Z0-9_.-]/g, "")}"`,
    "Cache-Control": "private, no-store, max-age=0",
    "X-Content-Type-Options": "nosniff",
  };
}
