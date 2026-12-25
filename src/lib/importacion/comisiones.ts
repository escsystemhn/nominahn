/**
 * Plantilla de la planilla de comisiones (pedido de Edbin, 2026-12-02).
 *
 * LA REGLA: las comisiones se calculan en el ERP de ventas y llegan con sus deducciones ya
 * resueltas. El sistema NO calcula nada: lee la comisión y lo que se descuenta de cada tipo
 * («Préstamo RAP», «Cooperativa ELGA», el ISR de la retención en la fuente, el aporte RAP
 * del trabajador sobre la comisión) tal como viene, comprueba que cuadre y arma una línea por
 * empleado. El IHSS va en la quincenal.
 *
 * Una fila por empleado, con su CÓDIGO (el mismo de las planillas quincenales). Si la hoja no
 * trae código, sólo el nombre (la de E.GEO, 2026-12-24), cada fila se busca por el nombre entre
 * los de la unidad de la planilla, y sólo vale si coincide con UNA persona: no se adivina. Los
 * encabezados se reconocen igual que en la planilla de deducciones de la empresa
 * (`mapearMontos`): en dos filas, con abreviaturas («Ptamo.», «Coop.», «Ret.Fuente») o con
 * el nombre que alguien ya asignó antes. Las columnas «Total deducciones» y «Total a pagar»
 * son de control: si vienen llenas, deben coincidir con lo que suma el sistema.
 *
 * Puro: sin base de datos. El contexto lo carga `planilla-comisiones-bd.ts`.
 */

import { CERO, money, sumar, type Money } from "@/lib/payroll/money";
import { CODIGO_ISR_FIJO, CODIGO_RAP_FIJO } from "@/lib/payroll/deducciones";
import { formatCurrency } from "@/lib/utils";
import { parsearCsv, type ColumnaEsperada } from "./csv";
import { columnasDelFormato, type FormatoGuardado } from "./formato-captura";
import * as v from "./valores";
import { errorDeNombre, nombreCoincide, type PartesNombre } from "./nombre-coincide";
import type { ColumnaLeida, Incidencia } from "./tipos";
import {
  ALIAS_CODIGO,
  ALIAS_NOMBRE,
  COLUMNA_CODIGO,
  claveTipo,
  etiquetaTipo,
  mapearMontos,
  ubicarCabecera,
  type ContextoColumnas,
  type TipoColumna,
} from "./montos-periodo";

/** Tope por celda: ataja el tecleo que multiplica por mil. */
export const MONTO_MAXIMO_COMISION = 5_000_000;

export const CLAVE_COMISION = "comision";
export const ETIQUETA_COMISION = "Comisión";
export const CLAVE_TOTAL_DEDUCCIONES = "total_deducciones";
export const ETIQUETA_TOTAL_DEDUCCIONES = "Total deducciones";
export const CLAVE_TOTAL_PAGAR = "total_pagar";
export const ETIQUETA_TOTAL_PAGAR = "Total a pagar";
const CLAVE_NOMBRE = "empleado_nombre";
const CLAVE_DEPARTAMENTO = "departamento";

const ALIAS_COMISION = [
  "Comisión", "Comisiones", "Cálculo Comisiones", "Cálculo de comisiones", "Comisión sobre ventas", "Comisiones sobre ventas",
  "Comisión del mes", "Comisiones del mes", "Total comisión", "Total comisiones", "Monto comisión", "Monto de la comisión",
];
const ALIAS_TOTAL_DEDUCCIONES = ["Total Deducciones", "Total ded.", "Total de deducciones", "Deducciones totales", "Suma deducciones"];
const ALIAS_TOTAL_PAGAR = ["Total a Pagar", "Total a pagar", "Neto", "Neto a pagar", "Líquido a pagar", "Líquido", "A pagar", "Total neto"];

/** Columnas fijas de la plantilla, además de un tipo de deducción por columna. */
export const COLUMNAS_FIJAS_COMISION: readonly ColumnaEsperada[] = [
  { clave: COLUMNA_CODIGO.clave, etiqueta: "Código", alias: ALIAS_CODIGO },
  { clave: CLAVE_NOMBRE, etiqueta: "Empleado", alias: [...ALIAS_NOMBRE, "Empleado", "Nombre de Empleados", "Nombre de empleado", "Nombre del empleado", "Vendedor"] },
  { clave: CLAVE_DEPARTAMENTO, etiqueta: "Departamento", alias: ["Departamento", "Depto.", "Depto"] },
  { clave: CLAVE_COMISION, etiqueta: ETIQUETA_COMISION, alias: ALIAS_COMISION },
  { clave: CLAVE_TOTAL_DEDUCCIONES, etiqueta: ETIQUETA_TOTAL_DEDUCCIONES, alias: ALIAS_TOTAL_DEDUCCIONES },
  { clave: CLAVE_TOTAL_PAGAR, etiqueta: ETIQUETA_TOTAL_PAGAR, alias: ALIAS_TOTAL_PAGAR },
];

/**
 * Columnas que traen datos de la venta y no se pagan ni se descuentan («Ventas», «%», «Meta»):
 * se dejan de lado con un aviso en vez de detener la importación.
 */
export function esColumnaInformativa(cabecera: string): boolean {
  const t = cabecera.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  return /%|\bventas?\b|\bporcentaje\b|\bmeta\b|\bcumplimiento\b|\bfactor\b|\btasa\b/.test(t);
}

const esIsr = (t: Pick<TipoColumna, "codigo">) => t.codigo === CODIGO_ISR_FIJO;
const esRap = (t: Pick<TipoColumna, "codigo">) => t.codigo === CODIGO_RAP_FIJO;

/**
 * Las columnas de deducción de la plantilla (Edbin, 2026-12-02: «las deducciones de esta nómina
 * son las mismas que las ordinarias a diferencia del IHSS»): la retención del ISR y la del RAP
 * primero, porque aquí las trae el ERP siempre; después, las mismas del formato de captura de la
 * planilla ordinaria, en su orden y sin las que la empresa ocultó; y al final, las que ya trae la
 * planilla aunque no estén en el formato, para no perder lo importado al volver a descargarla.
 * El IHSS y los demás de ley no son tipos de esta lista: no hay columna para ellos.
 */
export function columnasDeLaPlantilla(
  tipos: readonly TipoColumna[],
  formato: FormatoGuardado | null,
  codigosEnLineas: ReadonlySet<string> = new Set()
): TipoColumna[] {
  const deLey = tipos.filter((t) => esIsr(t) || esRap(t)).sort((a, b) => Number(esRap(a)) - Number(esRap(b)));
  const demas = tipos.filter((t) => !esIsr(t) && !esRap(t));
  const delFormato = columnasDelFormato(demas, formato).filter((c) => c.incluida).map((c) => c.tipo);
  const van = new Set(delFormato.map((t) => t.codigo));
  const yaImportadas = demas.filter((t) => !van.has(t.codigo) && codigosEnLineas.has(t.codigo));
  return [...deLey, ...delFormato, ...yaImportadas];
}

// ─── CONTEXTO ────────────────────────────────────────────────────────────────

/** Un empleado tal como lo necesita la validación. */
export interface EmpleadoComision {
  id: string;
  codigo: string;
  nombre: string;
  /** Nombres y apellidos por separado, para comparar con el nombre de la fila. */
  partes?: PartesNombre;
  /** Es de la sucursal (o grupo) de esta planilla. */
  enUnidad: boolean;
  /**
   * Marcado «Gana comisiones» en su ficha (pedido de Edbin, 2026-12-24: «son empleados de
   * ventas, pero no todos»). Sin la marca no entra en la planilla de comisiones.
   */
  ganaComisiones: boolean;
  /** ACTIVO: cobra hoy. RECIENTE: salió desde el inicio del mes de ventas; se le pagan sus comisiones. BAJA: salió antes. */
  situacion: "ACTIVO" | "RECIENTE" | "BAJA";
  /** Fecha de salida, para el aviso. */
  salida?: string | null;
}

export interface ContextoComisiones extends ContextoColumnas {
  /** El nombre de la unidad de la planilla, para los mensajes («Pagsa SPS»). */
  unidad: string;
  /** Código de empleado en minúsculas → empleado. */
  empleados: Map<string, EmpleadoComision>;
  /** Empleado → la otra planilla de comisiones del mismo mes en que ya está («Pagsa TGU»). */
  enOtraPlanilla: Map<string, string>;
  /** `${empleadoId}|${tipoId}`: préstamos con saldo en el sistema (lo de aquí no rebaja ese saldo). */
  conSaldo: Set<string>;
}

// ─── RESULTADO ───────────────────────────────────────────────────────────────

/** Lo que se descuenta de un tipo en la línea. */
export interface DeduccionComision {
  tipoId: string;
  codigo: string;
  nombre: string;
  /** Categoría del tipo (`TipoDeduccion`): decide la columna de la línea y la cuenta del asiento. */
  categoria: string;
  /** En lempiras, con dos decimales. */
  monto: string;
}

/** Una línea lista para escribir en la planilla. */
export interface LineaComisionImportada {
  linea: number;
  empleadoId: string;
  codigo: string;
  nombre: string;
  comision: string;
  /** Lo de la retención en la fuente (ISR-FIJO), aparte de las demás. */
  isr: string;
  /**
   * El aporte RAP del trabajador sobre la comisión (RAP-FIJO), como lo calcula el ERP: va en
   * la columna del RAP de la línea, no como un descuento más (Edbin, 2026-12-02: la columna
   * «RAP» de la planilla MAYOREO es ese aporte).
   */
  rap: string;
  deducciones: DeduccionComision[];
  totalDeducciones: string;
  neto: string;
}

export interface ResultadoComisiones {
  lineas: LineaComisionImportada[];
  incidencias: Incidencia[];
  columnasLeidas: ColumnaLeida[];
  /** Encabezados que no son ningún tipo de deducción ni una columna conocida. */
  columnasDesconocidas: string[];
  /** Filas de totales o subtotales: no son de nadie. */
  filasTotales: number;
  /** Filas sin ningún monto (la plantilla trae a toda la sucursal). */
  sinMontos: number;
  /**
   * Los de la unidad que vienen con montos pero no están marcados «Gana comisiones»: cada uno
   * es un error, y el panel ofrece marcarlos y revisar otra vez.
   */
  sinMarca: Array<{ empleadoId: string; codigo: string; nombre: string }>;
  totales: { comisiones: string; deducciones: string; neto: string };
}

const lempiras = (m: Money) => formatCurrency(m.toFixed(2));

/**
 * Sin columna «Código»: la persona de la fila, por su nombre. Se busca entre los de la unidad
 * (los que siguen cobrando antes que los que ya salieron) y sólo vale si coincide con UNO: con
 * dos o más es error, aunque uno solo esté marcado «Gana comisiones», porque pagarle la comisión
 * a otro no se nota hasta que reclama. Fuera de la unidad se busca sólo para decir que es de otra
 * sucursal. Devuelve el empleado o el mensaje de error.
 */
function buscarPorNombre(nombre: string, ctx: ContextoComisiones): EmpleadoComision | string {
  const todos = [...ctx.empleados.values()];
  const coincide = (e: EmpleadoComision) => nombreCoincide(nombre, e.partes ?? e.nombre);
  const deLaUnidad = todos.filter((e) => e.enUnidad && coincide(e));
  const vigentes = deLaUnidad.filter((e) => e.situacion !== "BAJA");
  const candidatos = vigentes.length > 0 ? vigentes : deLaUnidad;
  if (candidatos.length === 1) return candidatos[0];
  if (candidatos.length > 1) {
    const lista = candidatos.slice(0, 3).map((e) => `${e.codigo} ${e.nombre}`).join(", ");
    return `«${nombre}» puede ser ${lista}${candidatos.length > 3 ? "…" : ""}. Escriba el nombre completo como en su ficha o agregue la columna «Código».`;
  }
  const deOtra = todos.filter((e) => !e.enUnidad && e.situacion !== "BAJA" && coincide(e));
  if (deOtra.length === 1) return deOtra[0];
  return `«${nombre}» no coincide con nadie de ${ctx.unidad}. Escríbalo como en su ficha o agregue la columna «Código».`;
}
/** El guion de la planilla contable («-», «–») es un cero. */
const celdaMonto = (valor: string | undefined) => (valor !== undefined && /^\s*[-–—]+\s*$/.test(valor) ? "0" : valor);
const esFilaDeTotal = (celdas: readonly string[]) => celdas.some((c) => /total/i.test(c));

/** Lee el archivo de una planilla de comisiones y arma sus líneas. No escribe nada. */
export function validarComisiones(texto: string, ctx: ContextoComisiones): ResultadoComisiones {
  const r: ResultadoComisiones = {
    lineas: [], incidencias: [], columnasLeidas: [], columnasDesconocidas: [], filasTotales: 0, sinMontos: 0, sinMarca: [],
    totales: { comisiones: "0.00", deducciones: "0.00", neto: "0.00" },
  };
  const csv = parsearCsv(texto);
  if (csv.cabeceras.length === 0) {
    r.incidencias.push({ linea: 1, severidad: "ERROR", mensaje: "El archivo está vacío." });
    return r;
  }

  const tiposPorEtiqueta = ctx.tipos.map((t) => ({ clave: claveTipo(t.id), etiqueta: etiquetaTipo(t), alias: [t.codigo, t.nombre, ...(t.alias ?? [])] }));
  const esperadas = [...COLUMNAS_FIJAS_COMISION, ...tiposPorEtiqueta];
  const hoja = ubicarCabecera(csv, ctx, esperadas, [COLUMNA_CODIGO.clave, CLAVE_NOMBRE]);
  const L = hoja.lineaCabecera;
  // Un porcentaje («% Comisión», «Comisión %») es dato de la venta y sale antes de reconocer
  // columnas: al normalizar pierde el «%» y se llevaba la comisión por parecido. Los demás
  // datos de la venta («Ventas del mes», «Meta») sólo se descartan si no son ninguna columna:
  // una palabra como «ventas» no basta para tirar una columna que sí se reconoce.
  const porcentajes = hoja.cabeceras.map((c) => c.includes("%"));
  for (const [i, c] of hoja.cabeceras.entries()) {
    if (porcentajes[i]) r.incidencias.push({ linea: L, columna: c, severidad: "AVISO", mensaje: "Es un dato de la venta, no un pago ni un descuento. Se ignora." });
  }
  const { indices, desconocidas, ignoradas, leidas } = mapearMontos(hoja.cabeceras.map((c, i) => (porcentajes[i] ? "" : c)), ctx, esperadas);
  r.columnasLeidas = leidas.filter((l) => ctx.tipos.some((t) => t.codigo === l.codigo));

  // Días trabajados y horas extra no son de esta planilla: `mapearMontos` los reconoce, aquí se dejan.
  const deOtraPlanilla = leidas.filter((l) => !ctx.tipos.some((t) => t.codigo === l.codigo));
  for (const l of deOtraPlanilla) {
    r.incidencias.push({ linea: L, columna: l.cabecera, severidad: "AVISO", mensaje: `«${l.tipo}» no se usa en la planilla de comisiones. Se ignora.` });
  }
  for (const { cabecera, motivo } of ignoradas) r.incidencias.push({ linea: L, columna: cabecera, severidad: "AVISO", mensaje: `${motivo} Se ignora.` });
  for (const cabecera of desconocidas) {
    if (!cabecera.trim()) continue;
    if (esColumnaInformativa(cabecera)) {
      r.incidencias.push({ linea: L, columna: cabecera, severidad: "AVISO", mensaje: "Es un dato de la venta, no un pago ni un descuento. Se ignora." });
      continue;
    }
    r.columnasDesconocidas.push(cabecera);
    r.incidencias.push({
      linea: L, columna: cabecera, severidad: "ERROR",
      mensaje: `«${cabecera}» no es ningún tipo de deducción. Póngale el nombre del tipo como en la plantilla, por ejemplo «Cooperativa ELGA (COOP-ELGA)», o créelo en Deducciones → Tipos de deducción. Así no se pierde un descuento.`,
    });
  }

  const iCodigo = indices[COLUMNA_CODIGO.clave];
  const colNombre = indices[CLAVE_NOMBRE];
  // Sin código, la llave es el nombre (Edbin, 2026-12-24: la hoja de E.GEO sólo trae el nombre).
  const porNombre = iCodigo === undefined;
  if (porNombre && colNombre === undefined) {
    r.incidencias.push({ linea: L, severidad: "ERROR", mensaje: "Falta la columna «Código» del empleado, o la de su nombre. Descargue la plantilla de esta planilla para ver el formato." });
    return r;
  }
  const colLlave = porNombre ? hoja.cabeceras[colNombre!] || "Empleado" : "Código";
  if (indices[CLAVE_COMISION] === undefined) {
    r.incidencias.push({ linea: L, severidad: "ERROR", mensaje: "Falta la columna «Comisión». Descargue la plantilla de esta planilla para ver el formato." });
    return r;
  }
  if (r.columnasDesconocidas.length > 0) return r;
  if (porNombre) {
    r.incidencias.push({
      linea: L, columna: colLlave, severidad: "AVISO",
      mensaje: `El archivo no trae la columna «Código»: cada fila se buscó por el nombre entre los de ${ctx.unidad}. Revise en la tabla que cada código sea el de la persona correcta.`,
    });
  }

  const columnasTipo = ctx.tipos.filter((t) => indices[claveTipo(t.id)] !== undefined);
  const vistas = new Map<string, number>();
  let comisiones = CERO, deducciones = CERO, neto = CERO;

  for (const { linea, celdas } of hoja.filas) {
    const error = (mensaje: string, columna?: string) => r.incidencias.push({ linea, columna, severidad: "ERROR", mensaje });
    const aviso = (mensaje: string, columna?: string) => r.incidencias.push({ linea, columna, severidad: "AVISO", mensaje });
    const celda = (clave: string) => celdaMonto(celdas[indices[clave]]);
    const codigo = porNombre ? "" : (celdas[iCodigo] ?? "").trim();
    const nombreFila = colNombre === undefined ? "" : (celdas[colNombre] ?? "").trim();

    const conDatos = !v.vacia(celda(CLAVE_COMISION)) || columnasTipo.some((t) => !v.vacia(celda(claveTipo(t.id))));
    if (!conDatos) {
      // Por nombre no se cuentan: los títulos de sección («Empleados de SPS») también vienen sin montos.
      // Ni las filas «Depto. 01» del formato de Deducciones → Exportar: no son de nadie.
      if (codigo && !/^depto\b/i.test(codigo)) r.sinMontos++;
      continue;
    }
    if (porNombre) {
      // Los subtotales por sucursal («Sub-Total») y el total no son de nadie.
      if (!nombreFila || esFilaDeTotal(celdas)) { r.filasTotales++; continue; }
    } else if (!codigo || /total/i.test(codigo)) {
      if (esFilaDeTotal(celdas) || !nombreFila) { r.filasTotales++; continue; }
      error("Falta el código del empleado.", "Código");
      continue;
    }

    let emp: EmpleadoComision;
    if (porNombre) {
      const hallado = buscarPorNombre(nombreFila, ctx);
      if (typeof hallado === "string") { error(hallado, colLlave); continue; }
      emp = hallado;
    } else {
      const delCodigo = ctx.empleados.get(codigo.toLowerCase());
      if (!delCodigo) { error(`No existe un empleado con código «${codigo}».`, "Código"); continue; }
      emp = delCodigo;
      // El código es la llave; el nombre de la fila confirma que es la persona que se quiso poner.
      const otroNombre = colNombre === undefined ? null : errorDeNombre(celdas[colNombre], emp, ctx.empleados.values(), (e) => e.enUnidad);
      if (otroNombre) { error(otroNombre, "Empleado"); continue; }
    }
    const repetida = vistas.get(emp.id);
    if (repetida !== undefined) { error(`${emp.codigo} ${emp.nombre} ya viene en la línea ${repetida}.`, colLlave); continue; }
    vistas.set(emp.id, linea);
    if (!emp.enUnidad) { error(`${emp.codigo} ${emp.nombre} no es de ${ctx.unidad}: sus comisiones van en la planilla de comisiones de su sucursal.`, colLlave); continue; }
    if (emp.situacion === "BAJA") { error(`${emp.codigo} ${emp.nombre} dejó la empresa${emp.salida ? ` el ${emp.salida}` : ""}, antes del mes de ventas.`, colLlave); continue; }
    const otra = ctx.enOtraPlanilla.get(emp.id);
    if (otra) { error(`${emp.codigo} ${emp.nombre} ya está en la planilla de comisiones de ${otra} de este mes.`, colLlave); continue; }
    if (!emp.ganaComisiones) {
      error(`${emp.codigo} ${emp.nombre} no está marcado «Gana comisiones» en su ficha. Márquelo (Empleados → Editar) si vende; si no, quite su fila.`, colLlave);
      r.sinMarca.push({ empleadoId: emp.id, codigo: emp.codigo, nombre: emp.nombre });
      continue;
    }
    if (emp.situacion === "RECIENTE") aviso(`${emp.codigo} ${emp.nombre} dejó la empresa${emp.salida ? ` el ${emp.salida}` : ""}: se le pagan sus comisiones del mes de ventas.`, colLlave);

    let filaValida = true;
    const leerMonto = (clave: string, columna: string, requerido: boolean): Money | null => {
      const bruto = celda(clave);
      if (v.vacia(bruto)) {
        if (requerido) { error("Falta la comisión.", columna); filaValida = false; }
        return CERO;
      }
      const leido = v.decimal(bruto, { min: 0, max: MONTO_MAXIMO_COMISION });
      if (!leido.ok) { error(`${columna}: ${leido.error}.`, columna); filaValida = false; return null; }
      return leido.valor;
    };

    const comision = leerMonto(CLAVE_COMISION, ETIQUETA_COMISION, true) ?? CERO;
    let isr = CERO, rap = CERO;
    const porTipo: DeduccionComision[] = [];
    for (const t of columnasTipo) {
      const m = leerMonto(claveTipo(t.id), etiquetaTipo(t), false);
      if (!m || m.isZero()) continue;
      if (esIsr(t)) { isr = isr.plus(m); continue; }
      if (esRap(t)) { rap = rap.plus(m); continue; }
      porTipo.push({ tipoId: t.id, codigo: t.codigo, nombre: t.nombre, categoria: t.categoria ?? "OTRO", monto: m.toFixed(2) });
      if (ctx.conSaldo.has(`${emp.id}|${t.id}`)) {
        aviso(`${emp.codigo} tiene un préstamo con saldo de «${t.nombre}» en el sistema: lo que se descuenta aquí no rebaja ese saldo.`, etiquetaTipo(t));
      }
    }
    if (!filaValida) continue;

    const totalDed = sumar(isr, rap, ...porTipo.map((d) => money(d.monto)));
    const netoLinea = comision.minus(totalDed);
    if (comision.isZero() && totalDed.isZero()) { r.sinMontos++; continue; }
    if (netoLinea.isNegative()) {
      error(`Las deducciones (${lempiras(totalDed)}) pasan de la comisión (${lempiras(comision)}): el neto quedaría en ${lempiras(netoLinea)}.`, ETIQUETA_COMISION);
      continue;
    }

    // Las columnas de control: si vienen llenas, deben cuadrar con lo que suma el sistema.
    const control = (clave: string, etiqueta: string, calculado: Money): boolean => {
      if (indices[clave] === undefined) return true;
      const bruto = celda(clave);
      if (v.vacia(bruto)) return true;
      const leido = v.decimal(bruto);
      if (!leido.ok) { error(`${etiqueta}: ${leido.error}.`, etiqueta); return false; }
      if (leido.valor.minus(calculado).abs().greaterThan("0.01")) {
        error(`${etiqueta} dice ${lempiras(leido.valor)} y la suma da ${lempiras(calculado)}. Revise las columnas de esta fila: puede faltar o sobrar un descuento.`, etiqueta);
        return false;
      }
      return true;
    };
    if (!control(CLAVE_TOTAL_DEDUCCIONES, ETIQUETA_TOTAL_DEDUCCIONES, totalDed) || !control(CLAVE_TOTAL_PAGAR, ETIQUETA_TOTAL_PAGAR, netoLinea)) continue;

    r.lineas.push({
      linea, empleadoId: emp.id, codigo: emp.codigo, nombre: emp.nombre,
      comision: comision.toFixed(2), isr: isr.toFixed(2), rap: rap.toFixed(2), deducciones: porTipo,
      totalDeducciones: totalDed.toFixed(2), neto: netoLinea.toFixed(2),
    });
    comisiones = comisiones.plus(comision);
    deducciones = deducciones.plus(totalDed);
    neto = neto.plus(netoLinea);
  }

  if (r.lineas.length === 0 && !r.incidencias.some((i) => i.severidad === "ERROR")) {
    r.incidencias.push({ linea: L, severidad: "ERROR", mensaje: "El archivo no trae ninguna comisión: escriba la de cada vendedor en la columna «Comisión»." });
  }
  r.totales = { comisiones: comisiones.toFixed(2), deducciones: deducciones.toFixed(2), neto: neto.toFixed(2) };
  return r;
}

// ─── DE LA PLANTILLA A LA LÍNEA DE PLANILLA ─────────────────────────────────

/**
 * Cómo se reparte lo de una línea en las columnas de `PlanillaDetalle`, igual que en la
 * ordinaria (`aplicarDeducciones`): préstamos, adelantos, cooperativa, AFP aparte y lo demás
 * en «otras». El ISR y el RAP del trabajador van en sus columnas. Así el asiento, el comprobante y los reportes la leen
 * sin saber que es de comisiones.
 */
export function columnasDeLinea(l: Pick<LineaComisionImportada, "comision" | "isr" | "deducciones" | "totalDeducciones" | "neto"> & { rap?: string }) {
  let prestamos = CERO, adelantos = CERO, cooperativa = CERO, afp = CERO, otros = CERO;
  for (const d of l.deducciones) {
    const m = money(d.monto);
    if (d.categoria === "PRESTAMO") prestamos = prestamos.plus(m);
    else if (d.categoria === "ADELANTO") adelantos = adelantos.plus(m);
    else if (d.categoria === "COOPERATIVA") cooperativa = cooperativa.plus(m);
    else if (d.categoria === "AFP") afp = afp.plus(m);
    else otros = otros.plus(m);
  }
  return {
    comisiones: money(l.comision),
    totalBruto: money(l.comision),
    isr: money(l.isr),
    rapEmpleado: money(l.rap ?? 0),
    prestamos, adelantos, cooperativa, afpEmpleado: afp, otrosDeducciones: otros,
    // Por tipo, como lo guarda la ordinaria (`resumirDeducciones`): AFP incluida, ISR y RAP aparte.
    deducciones: l.deducciones.map((d) => ({ codigo: d.codigo, nombre: d.nombre, monto: d.monto })),
    totalDeducciones: money(l.totalDeducciones),
    salarioNeto: money(l.neto),
  };
}
