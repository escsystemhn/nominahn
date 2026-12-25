/**
 * Deducciones por empleado y período: el archivo de una fila por empleado y una
 * columna por tipo de deducción, como la planilla quincenal que lleva el cliente.
 *
 * CADA CELDA ES LO QUE SE DESCUENTA DE ESE TIPO EN EL PERÍODO. Se exporta con lo que
 * hay hoy, se corrige en Excel y se vuelve a importar. Importar no toca ninguna
 * deducción existente: crea, cambia o quita un «monto del período»
 * (`esMontoDelPeriodo`), que en ese período reemplaza a la deducción de cada planilla
 * del mismo tipo (`conMontosDelPeriodo`). Así queda registrado qué se pidió en cada
 * quincena, y reimportar el archivo corrige en lugar de duplicar.
 *
 * Las cuotas de préstamos y los descuentos a plazo de ese tipo también salen en la
 * celda, pero siguen su curso: por eso el monto no puede ser menor que ellos.
 */

import type { Prisma, PrismaClient, TipoPlanilla } from "@prisma/client";
import { CERO, minimo, money, sumar, type Money } from "@/lib/payroll/money";
import {
  CODIGO_ISR_FIJO,
  CODIGO_RAP_FIJO,
  MARCA_EN_LUGAR_DE_CUOTA,
  MARCA_MONTO_PERIODO,
  corrigeLaCuota,
  cuotaDelPeriodo,
  esCadaPlanilla,
  esMontoDelPeriodo,
} from "@/lib/payroll/deducciones";
import { ESTADOS_QUE_COBRAN } from "@/lib/payroll/elegibles";
import { finesEquivalentes, frasePeriodo, rangoPeriodo, type PeriodoPlanilla } from "@/lib/payroll/periodos-planilla";
import { calcularRAP, calcularReservaLaboral, type ParametrosLegales } from "@/lib/payroll/calculos-hn";
import { mesAnterior, mesDe, nombreMes, partesMes, rangoMes, reglaDelMes } from "@/lib/payroll/rap-mes-vencido";
import { cargarBasesImportadas, cargarDevengadoDelMes, leerBaseRap } from "@/lib/payroll/rap-mes-vencido-bd";
import { formatCurrency, nombreCompleto } from "@/lib/utils";
import { errorDeNombre, partesDelNombre, type PartesNombre } from "./nombre-coincide";
import { esColumnaIsr, esColumnaRap, nombreComparable, noEsDeduccionPorEmpleado, partirCabecera, sugerirCategoria, sugerirCodigo } from "@/lib/deducciones/tipos";
import { isrEsManual } from "@/lib/payroll/isr-personalizado-bd";
import { rapEsManual } from "@/lib/payroll/rap-manual-bd";
import { CODIGO_DIAS, ETIQUETA_DIAS, decidirDias, diasDelTipo, diasPorOmision, esColumnaDias, textoDias } from "@/lib/payroll/dias-trabajados";
import {
  HORAS_MAXIMAS_PERIODO, RECARGOS, SIN_HORAS, decidirHoras, recargoDeCabecera, textoHoras, type ClaveRecargo,
} from "@/lib/payroll/horas-extra-periodo";
import { cargarDiasFijados, cargarHorasDelPeriodo, registroDelPeriodo, type HorasDelPeriodoBd } from "@/lib/payroll/horas-extra-periodo-bd";
import { MAX_ORDINARIA_MAS_EXTRA_H } from "@/lib/horarios/ley";
import { mapearColumnas, normalizarCabecera, parsearCsv, type ColumnaEsperada, type CsvParseado } from "./csv";
import * as v from "./valores";
import { claveExportada, type CeldasExportadas } from "./celdas-exportadas";
import type { ColumnaCsv, ColumnaLeida, FilaPrevisualizada, Incidencia, TipoSugerido, TotalColumna } from "./tipos";

/** Tope por celda: ataja el tecleo que multiplica por mil. */
export const MONTO_MAXIMO = 5_000_000;

/** Marca de las filas de un lote de montos del período: comparten el tipo DEDUCCIONES con la importación por filas. */
export const CLASE_MONTO_PERIODO = "MONTO_PERIODO";

const dia = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
const fecha = (s: string) => new Date(`${s}T00:00:00.000Z`);
const lempiras = (m: Money) => formatCurrency(m.toFixed(2));

// ─── COLUMNAS ────────────────────────────────────────────────────────────────

export interface TipoColumna {
  id: string;
  codigo: string;
  nombre: string;
  /** Cabecera con que se exporta, si no es «Nombre (CÓDIGO)». */
  etiqueta?: string;
  /** Otros nombres con que llega en las planillas hechas a mano. */
  alias?: string[];
  /** Categoría (`TipoDeduccion`): ordena las columnas del formato de captura. */
  categoria?: string;
}

/**
 * La columna del ISR. Sólo existe con el ISR en MANUAL (Parámetros de ley): entonces lo
 * que se retiene en el período se importa aquí y se guarda como monto del período de la
 * retención fija, que la planilla usa en vez de calcular. En automático se ignora.
 */
export const ETIQUETA_ISR = `ISR del período (${CODIGO_ISR_FIJO})`;
const ALIAS_ISR = [
  "ISR", "ISR del período", "Retención ISR", "Retención de ISR", "Ret. ISR", "Retención en la fuente",
  "Ret. en la fuente", "Retención en la fuente ISR", "Impuesto sobre la renta",
];
const MOTIVO_ISR_AUTOMATICO =
  "El ISR está en automático (Parámetros de ley): lo calcula el sistema, o lo fija la ficha del empleado. Para tomar esta columna, póngalo en manual.";

const esIsr = (t: Pick<TipoColumna, "codigo">) => t.codigo === CODIGO_ISR_FIJO;

/**
 * La columna de la retención del RAP (2026-12-02). Sólo con el RAP en MANUAL (Parámetros de
 * ley): lo que se le retiene al trabajador en el período se guarda como monto del período
 * de `RAP-FIJO`, que la planilla usa en vez de calcularlo. Lo patronal no cambia.
 */
export const ETIQUETA_RAP = `Retención RAP del período (${CODIGO_RAP_FIJO})`;
const ALIAS_RAP = [
  "RAP", "Retención RAP", "Retención de RAP", "Ret. RAP", "Aportación RAP", "Aport. RAP", "Aporte RAP", "Aporte al RAP",
  "Aportación al RAP", "RAP del período", "RAP trabajador", "RAP empleado",
];
const MOTIVO_RAP_AUTOMATICO =
  "El RAP está en automático (Parámetros de ley): lo calcula la planilla. Para tomar esta columna, póngalo en manual.";
const esRap = (t: Pick<TipoColumna, "codigo">) => t.codigo === CODIGO_RAP_FIJO;
/** Las de ley escritas a mano: no son un descuento más y van primero. */
const esDeLey = (t: Pick<TipoColumna, "codigo">) => esIsr(t) || esRap(t);

/** Cómo se nombra el tipo en los mensajes. */
const nombreTipo = (t: TipoColumna) => (esIsr(t) ? "ISR del período" : esRap(t) ? "retención RAP del período" : t.nombre);

/** Con qué está cada retención: si no se dice, se lee de Parámetros de ley. */
export interface ModosRetencion {
  isrManual?: boolean;
  rapManual?: boolean;
}

/**
 * Tipos que pueden llevar monto del período: activos y no legales. La retención fija de
 * ISR, que es impuesto, sólo con el ISR en manual, y la del RAP sólo con el RAP en manual;
 * las dos primero: no son un descuento más.
 */
export async function cargarTiposMatriz(db: PrismaClient | Prisma.TransactionClient, modos: ModosRetencion = {}): Promise<TipoColumna[]> {
  const [isrManual, rapManual] = await Promise.all([
    modos.isrManual ?? isrEsManual(db),
    modos.rapManual ?? rapEsManual(db),
  ]);
  const fuera = [...(isrManual ? [] : [CODIGO_ISR_FIJO]), ...(rapManual ? [] : [CODIGO_RAP_FIJO])];
  const tipos = (await db.tipoDeduccionConfig.findMany({
    where: { activo: true, esLegal: false, ...(fuera.length ? { codigo: { notIn: fuera } } : {}) },
    select: { id: true, codigo: true, nombre: true, tipo: true },
    orderBy: { nombre: "asc" },
  })).map(({ tipo, ...t }): TipoColumna => ({ ...t, categoria: tipo }));
  return [
    ...tipos.filter(esIsr).map((t) => ({ ...t, etiqueta: ETIQUETA_ISR, alias: ALIAS_ISR })),
    ...tipos.filter(esRap).map((t) => ({ ...t, etiqueta: ETIQUETA_RAP, alias: ALIAS_RAP })),
    ...tipos.filter((t) => !esDeLey(t)),
  ];
}

/** Cómo llaman al código del empleado las planillas hechas a mano. */
export const ALIAS_CODIGO = [
  "codigo", "código", "Código Empl.", "Cod. Empl.", "Cód. Empl.", "Código Emp.", "Cod. Emp.", "Código Empleado",
  "Código del empleado", "Código de empleado", "Cod. Empleado", "Cod", "Cód.", "No. Empleado", "Núm. Empleado",
  "Número de empleado", "Empleado No.",
];
export const ALIAS_NOMBRE = ["nombre", "Nombre del Empleado", "Nombre Empleado", "Nombre completo", "Nombre y apellidos", "Nombres"];

export const COLUMNA_CODIGO: ColumnaCsv = {
  clave: "empleado_codigo",
  etiqueta: "Codigo Empleado",
  descripcion: "Código del empleado. Es lo único que se lee para saber de quién es la fila.",
  requerido: true,
  ejemplo: "010001",
};
const COLUMNA_NOMBRE: ColumnaCsv = { clave: "empleado_nombre", etiqueta: "Empleado", descripcion: "Para reconocerlo. Si no es el del código, la fila no se importa: así no se le descuenta a otra persona.", soloLectura: true };
const COLUMNA_DEPARTAMENTO: ColumnaCsv = { clave: "departamento", etiqueta: "Departamento", descripcion: "Para ordenar o filtrar en Excel. Se ignora al importar.", soloLectura: true };

export const claveTipo = (id: string) => `tipo:${id}`;
export const etiquetaTipo = (t: TipoColumna) => t.etiqueta ?? `${t.nombre} (${t.codigo})`;

export function columnasMatriz(tipos: readonly TipoColumna[]): ColumnaCsv[] {
  return [
    COLUMNA_CODIGO,
    COLUMNA_NOMBRE,
    COLUMNA_DEPARTAMENTO,
    ...tipos.map((t): ColumnaCsv => ({
      clave: claveTipo(t.id),
      etiqueta: etiquetaTipo(t),
      descripcion: esIsr(t)
        ? "La retención de ISR del período, en Lempiras (el ISR está en manual). Vacía: no cambia; 0: no se retiene."
        : esRap(t)
          ? "Lo que se le retiene al trabajador del RAP en el período, en Lempiras (el RAP está en manual). Vacía: no cambia; 0: no se retiene."
          : `Lo que se descuenta de «${t.nombre}» en el período, en Lempiras. Vacío o 0: nada.`,
      formato: "monto",
      ejemplo: "500.00",
    })),
  ];
}

/** Las cabeceras de tipo se reconocen por «Nombre (CÓDIGO)», por el código solo o por el nombre solo. */
function esperadasTipos(tipos: readonly TipoColumna[]): ColumnaEsperada[] {
  return tipos.map((t) => ({ clave: claveTipo(t.id), etiqueta: etiquetaTipo(t), alias: [t.codigo, t.nombre, ...(t.alias ?? [])] }));
}

// ─── ESTADO DE CADA CELDA ────────────────────────────────────────────────────

/** Lo que hay hoy de un tipo para un empleado en el período. */
export interface EstadoCelda {
  /**
   * El monto del período de ESTAS fechas, si ya se importó o se corrigió. `enLugarDeCuota`:
   * no se suma a la cuota del préstamo, la reemplaza (`corrigeLaCuota`). `corregido`: lo
   * puso alguien en «Corregir a un empleado», no un archivo.
   */
  novedad: { id: string; monto: Money; enLugarDeCuota?: boolean; corregido?: boolean } | null;
  /** Deducciones de cada planilla del tipo. Un monto del período las reemplaza. */
  cadaPlanilla: Money;
  /** Lo que el archivo no cambia: cuotas de préstamos y descuentos a plazo, o el monto de otro período que también cae en este. */
  otros: Money;
  /** Lo que tocaría cobrar de cuotas en el período. Va dentro de `otros`, salvo que la cuota esté corregida. */
  cuotas?: Money;
}

const VACIO: EstadoCelda = { novedad: null, cadaPlanilla: CERO, otros: CERO };

/** Lo que dirá la celda: lo que se descuenta del tipo en el período. */
export function totalDeCelda(e: EstadoCelda): Money {
  if (!e.novedad) return e.cadaPlanilla.plus(e.otros);
  // En lugar de la cuota: si el préstamo ya se terminó de pagar, no hay qué reemplazar.
  const delPeriodo = e.novedad.enLugarDeCuota ? minimo(e.novedad.monto, e.cuotas ?? CERO) : e.novedad.monto;
  return delPeriodo.plus(e.otros);
}

export interface DeduccionParaEstado {
  id: string;
  empleadoId: string;
  tipoDeduccionId: string;
  monto: Prisma.Decimal | Money | string | number;
  saldo: Prisma.Decimal | Money | string | number | null;
  cuotasMeses: number | null;
  cuotasPagadas: number;
  fechaInicio: Date;
  fechaFin: Date | null;
  observacion: string | null;
}

/** Agrupa las deducciones vigentes en el período por empleado y tipo. Lógica pura: la consulta va aparte. */
export function estadosDelPeriodo(deducciones: readonly DeduccionParaEstado[], periodo: Pick<PeriodoPlanilla, "desde" | "hasta">): Map<string, EstadoCelda> {
  const estados = new Map<string, EstadoCelda & { reemplazadaPorOtro: boolean }>();
  // Importado hasta el 30 o hasta el 31 de un mes de 31, es el mismo período.
  const fines = finesEquivalentes(periodo.desde, periodo.hasta);
  for (const d of deducciones) {
    const clave = `${d.empleadoId}|${d.tipoDeduccionId}`;
    const e = estados.get(clave) ?? { ...VACIO, reemplazadaPorOtro: false };
    if (esMontoDelPeriodo(d)) {
      if (dia(d.fechaInicio) === periodo.desde && d.fechaFin && fines.includes(dia(d.fechaFin)) && !e.novedad) {
        e.novedad = {
          id: d.id, monto: money(d.monto),
          ...(corrigeLaCuota(d) ? { enLugarDeCuota: true } : {}),
          ...((d.observacion ?? "").includes(CORREGIDO) ? { corregido: true } : {}),
        };
      } else {
        // El de otro período que también cae aquí (uno mensual en una quincena): lo
        // cobra la planilla y reemplaza igual a la de cada planilla.
        e.otros = e.otros.plus(money(d.monto));
        e.reemplazadaPorOtro = true;
      }
    } else if (esCadaPlanilla(d)) {
      e.cadaPlanilla = e.cadaPlanilla.plus(money(d.monto));
    } else {
      e.cuotas = (e.cuotas ?? CERO).plus(cuotaDelPeriodo(d));
    }
    estados.set(clave, e);
  }
  const salida = new Map<string, EstadoCelda>();
  for (const [clave, { reemplazadaPorOtro, ...e }] of estados) {
    if (reemplazadaPorOtro && !e.novedad) e.cadaPlanilla = CERO;
    // Las cuotas siguen su curso, salvo que lo del período vaya en su lugar.
    if (e.cuotas && !e.novedad?.enLugarDeCuota) e.otros = e.otros.plus(e.cuotas);
    salida.set(clave, e);
  }
  return salida;
}

/** Deducciones activas que tocan el período, de los tipos dados. */
export function cargarDeduccionesDelPeriodo(
  db: PrismaClient | Prisma.TransactionClient,
  empleadoIds: readonly string[],
  tipoIds: readonly string[],
  periodo: Pick<PeriodoPlanilla, "desde" | "hasta">
): Promise<DeduccionParaEstado[]> {
  return db.deduccionEmpleado.findMany({
    where: {
      empleadoId: { in: [...empleadoIds] },
      tipoDeduccionId: { in: [...tipoIds] },
      activo: true,
      fechaInicio: { lte: fecha(periodo.hasta) },
      OR: [{ fechaFin: null }, { fechaFin: { gte: fecha(periodo.desde) } }],
    },
    select: {
      id: true, empleadoId: true, tipoDeduccionId: true, monto: true, saldo: true,
      cuotasMeses: true, cuotasPagadas: true, fechaInicio: true, fechaFin: true, observacion: true,
    },
    orderBy: { createdAt: "asc" },
  });
}

// ─── DECISIÓN POR CELDA ──────────────────────────────────────────────────────

export type Decision =
  | { accion: "IGUAL" }
  | { accion: "ERROR"; mensaje: string }
  | { accion: "PONER" | "QUITAR"; monto: Money; antes: Money; despues: Money; enLugarDeCuota?: boolean };

/** Dónde se cobra menos que la cuota, o nada: un archivo no lo hace. */
const PARA_CORREGIR_LA_CUOTA = "Para cobrar menos, o no cobrarla en este período, corríjala en Deducciones → Corregir a un empleado.";

/**
 * Qué hacer con el valor nuevo de una celda.
 *
 * PONER deja un monto del período igual a lo nuevo menos lo que el archivo no cambia
 * (puede ser cero: así se deja de cobrar este período una deducción de cada planilla).
 * QUITAR borra el monto del período cuando lo nuevo vuelve a ser lo de siempre.
 *
 * Con `corregirCuotas` (la pantalla de corrección, no un archivo), un valor menor que la
 * cuota del préstamo la reemplaza en el período; desde la cuota en adelante se vuelve a
 * cobrar completa, y lo que pase de ella es un monto del período como cualquier otro.
 */
export function decidirCelda(estado: EstadoCelda | undefined, nuevo: Money, { corregirCuotas = false }: { corregirCuotas?: boolean } = {}): Decision {
  const e = estado ?? VACIO;
  const antes = totalDeCelda(e);
  if (nuevo.equals(antes)) return { accion: "IGUAL" };
  const cuotas = e.cuotas ?? CERO;
  /** Lo de otro período que también cae en este: no lo cambia nadie desde aquí. */
  const deOtroPeriodo = e.novedad?.enLugarDeCuota ? e.otros : e.otros.minus(cuotas);
  const delPeriodo = nuevo.minus(deOtroPeriodo);
  if (corregirCuotas && delPeriodo.isNegative()) {
    return { accion: "ERROR", mensaje: `Este tipo ya lleva ${lempiras(deOtroPeriodo)} de un monto escrito para otras fechas que también cae en este período: no puede ser menor. Corríjalo en el período de esas fechas.` };
  }
  const objetivo = delPeriodo.minus(cuotas);
  if (objetivo.isNegative()) {
    if (corregirCuotas) return { accion: "PONER", monto: delPeriodo, antes, despues: nuevo, enLugarDeCuota: true };
    return {
      accion: "ERROR",
      mensaje: `Este tipo ya lleva ${lempiras(deOtroPeriodo.plus(cuotas))} en cuotas de préstamo o descuentos a plazo, que siguen su curso: el monto del período no puede ser menor. ${PARA_CORREGIR_LA_CUOTA}`,
    };
  }
  if (e.novedad && objetivo.equals(e.cadaPlanilla)) return { accion: "QUITAR", monto: CERO, antes, despues: nuevo };
  return { accion: "PONER", monto: objetivo, antes, despues: nuevo };
}

/**
 * El archivo de una quincena usado para otra: lo que vale ahora una celda que sigue como se
 * descargó. Lo que nadie escribió salía de una deducción de cada planilla o de una cuota, y
 * ahora se cobra lo que toque: la cuota de un préstamo ya pagado no vuelve. Lo escrito encima
 * de una cuota (`antes.novedad`) se queda, con la cuota de ahora en lugar de la de entonces.
 * `traia`: lo que decía la celda al descargarse; `antes` y `hoy`, el período del archivo y el nuevo.
 */
export function montoDeOtroPeriodo(valor: Money, traia: number | null, antes: EstadoCelda | undefined, hoy: EstadoCelda | undefined): Money {
  if (traia === null) return valor;
  const escrito = antes?.novedad;
  if (!escrito || escrito.enLugarDeCuota) return valor.equals(money(traia)) ? (hoy ? totalDeCelda(hoy) : CERO) : valor;
  const cuota = valor.minus(escrito.monto);
  if (cuota.lessThanOrEqualTo(0) || !(valor.equals(money(traia)) || cuota.equals(money(traia)))) return valor;
  return escrito.monto.plus(hoy?.otros ?? CERO);
}

// ─── BASE DEL RAP A MES VENCIDO ──────────────────────────────────────────────
//
// Con el RAP a mes vencido (Parámetros de ley, `rap-mes-vencido.ts`), la plantilla
// lleva además una columna con la base del mes: lo devengado el mes anterior. NO es
// una deducción: se guarda en `BaseRapMes` y vale para todas las planillas del mes,
// sea cual sea la quincena que se exporte.

/** Marca de las filas del lote que son bases del RAP. */
export const CLASE_BASE_RAP = "BASE_RAP";
export const CLAVE_BASE_RAP_COLUMNA = "base_rap";
export const ETIQUETA_BASE_RAP = "Base RAP (mes anterior)";
const ALIAS_BASE_RAP = ["Base RAP", "Base del RAP", "Base RAP mes anterior", "base_rap"];

export function columnaBaseRap(mes: string): ColumnaCsv {
  const anterior = nombreMes(mesAnterior(mes));
  return {
    clave: CLAVE_BASE_RAP_COLUMNA,
    etiqueta: ETIQUETA_BASE_RAP,
    descripcion: `Lo devengado en ${anterior} (salario ordinario y comisiones): sobre esto se calculan el RAP y la Reserva Laboral que se descuentan en ${nombreMes(mes)}. Vacío: la que el sistema saca de las planillas de ${anterior}.`,
    formato: "monto",
    ejemplo: "45000.00",
  };
}

/** Lo que hace falta para la columna de la base, si la opción rige en el mes del período. */
export interface ContextoBaseRap {
  mes: string;
  regla: "TRANSICION" | "ANTERIOR";
  importadas: Map<string, Money>;
  /** De las planillas confirmadas del mes anterior; vacío en el mes de transición. */
  automaticas: Map<string, Money>;
  /** La planilla más avanzada del MES por empleado: la base vale para todo el mes. */
  planillasMes: Map<string, PlanillaDelPeriodo>;
  parametros: ParametrosLegales;
}

/** Lo que dirá la celda al exportar: la importada, o la del sistema si hay. */
export function valorBaseRap(ctx: ContextoBaseRap, empleadoId: string): Money | null {
  const importada = ctx.importadas.get(empleadoId);
  if (importada) return importada;
  const auto = ctx.automaticas.get(empleadoId);
  return auto && !auto.isZero() ? auto : null;
}

export type DecisionBaseRap =
  | { accion: "IGUAL" }
  | { accion: "PONER" | "QUITAR"; antes: Money; despues: Money };

/**
 * Qué hacer con la celda de la base. Vacía = la del sistema: quita la importada si la
 * había. Igual a la del sistema sin haber importada: nada que guardar.
 */
export function decidirBaseRap(importada: Money | null, automatica: Money, nuevo: Money | null): DecisionBaseRap {
  if (nuevo === null) return importada === null ? { accion: "IGUAL" } : { accion: "QUITAR", antes: importada, despues: automatica };
  if (importada !== null) return nuevo.equals(importada) ? { accion: "IGUAL" } : { accion: "PONER", antes: importada, despues: nuevo };
  return nuevo.equals(automatica) ? { accion: "IGUAL" } : { accion: "PONER", antes: automatica, despues: nuevo };
}

/** El RAP y la Reserva que salen de una base, para la vista previa. */
export function aportesDeBase(base: Money, p: ParametrosLegales): string {
  const rap = calcularRAP(base, p);
  const reserva = calcularReservaLaboral(base, p).empleador;
  return `RAP ${lempiras(rap.empleado)} del trabajador y ${lempiras(rap.empleador)} del patrono, Reserva ${lempiras(reserva)}`;
}

/** Contexto de la columna, o `null` si en el mes del período el RAP no va a mes vencido. */
export async function cargarContextoBaseRap(
  db: PrismaClient,
  empleadoIds: readonly string[],
  periodo: Pick<PeriodoPlanilla, "desde">
): Promise<ContextoBaseRap | null> {
  const mes = mesDe(fecha(periodo.desde));
  const regla = reglaDelMes(await leerBaseRap(db), mes);
  if (regla === "EN_CURSO") return null;
  const r = rangoMes(mes);
  // Import diferido: el cargador de parámetros abre la conexión de la app.
  const { cargarParametrosLegales } = await import("@/lib/payroll/parametros-bd");
  const [importadas, devengado, planillasMes, parametros] = await Promise.all([
    cargarBasesImportadas(db, empleadoIds, mes),
    regla === "ANTERIOR" ? cargarDevengadoDelMes(db, empleadoIds, mesAnterior(mes)) : Promise.resolve({ porEmpleado: new Map<string, Money>(), borradores: 0 }),
    cargarPlanillasDelPeriodo(db, empleadoIds, { desde: dia(r.desde), hasta: dia(r.hasta) }),
    cargarParametrosLegales(),
  ]);
  return { mes, regla, importadas, automaticas: devengado.porEmpleado, planillasMes, parametros };
}

// ─── HORAS EXTRA DEL PERÍODO ─────────────────────────────────────────────────
//
// El formato de captura puede llevar, antes que las deducciones, las horas extra del
// período al 25, 50, 75 y 100 % (`lib/payroll/horas-extra-periodo.ts`). NO son montos:
// se guardan en `HorasExtraPeriodo` y la planilla de esas fechas las paga.

/** Marca de las filas del lote que son horas extra del período. */
export const CLASE_HORAS_EXTRA = "HORAS_EXTRA";
export const claveHoras = (c: ClaveRecargo) => `horas:${c}`;
/** Horas extra (sin contar feriados) que caben en un día con la jornada ordinaria de 8 (Art. 332). */
const EXTRAS_POR_DIA = MAX_ORDINARIA_MAS_EXTRA_H - 8;

/** Las horas extra de un empleado que cambian: lo que se escribe al confirmar. */
export interface OperacionHorasExtra {
  clase: typeof CLASE_HORAS_EXTRA;
  linea: number;
  /** Fija los recargos que cambian (un recargo en null vuelve a los marcajes). */
  accion: "PONER";
  empleadoId: string;
  /** Sólo los recargos que cambian: las horas («8.00»), o null para volver a las de los marcajes. */
  horas: Partial<Record<ClaveRecargo, string | null>>;
  antes: string;
  despues: string;
  referencia: string;
}

// ─── DÍAS TRABAJADOS DEL PERÍODO ─────────────────────────────────────────────
//
// Sin reloj (2026-12-02), el formato lleva los días trabajados de cada empleado en el
// período (`lib/payroll/dias-trabajados.ts`). Se guardan en `HorasExtraPeriodo.diasTrabajados`
// y la planilla de esas fechas descuenta los días con derecho a salario que faltan.

/** Marca de las filas del lote que son días trabajados del período. */
export const CLASE_DIAS_TRABAJADOS = "DIAS_TRABAJADOS";
export const CLAVE_DIAS_COLUMNA = "dias_trabajados";

/** Los días de un empleado que cambian: lo que se escribe al confirmar. */
export interface OperacionDiasTrabajados {
  clase: typeof CLASE_DIAS_TRABAJADOS;
  linea: number;
  /** PONER fija los días; QUITAR vuelve a lo de siempre (todos sus días con derecho a salario). */
  accion: "PONER" | "QUITAR";
  empleadoId: string;
  /** «13.00», o null al quitar. */
  dias: string | null;
  antes: string;
  despues: string;
  referencia: string;
}

/** Lo de hoy de los días: lo escrito para el período y los días con derecho a salario de cada quien. */
export interface DiasDelPeriodo {
  fijados: Map<string, number>;
  porOmision: Map<string, number>;
}

// ─── VALIDACIÓN DEL ARCHIVO ──────────────────────────────────────────────────

export interface EmpleadoMatriz {
  id: string;
  codigo: string;
  nombre: string;
  /** Nombres y apellidos por separado, para comparar con el nombre de la fila. */
  partes?: PartesNombre;
  sucursalId: string;
  departamentoId: string;
  tipoPlanilla: TipoPlanilla;
  cobra: boolean;
  /** La ficha deduce RAP (el interruptor del administrador). Sin el dato, sí. */
  aplicaRap?: boolean;
}

/** Planilla del período en que ya está el empleado. */
export interface PlanillaDelPeriodo {
  estado: "BORRADOR" | "CALCULADA" | "APROBADA" | "PAGADA";
}

/**
 * Los montos sólo entran en una planilla en borrador o que todavía no se ha creado (decisión
 * de Edbin, 2026-12-21). Confirmada, aprobada o pagada, no: hay que volverla a borrador.
 * Es la misma regla de «Corregir a un empleado» (`bloqueoPorEstado`).
 */
export const admiteCambios = (p: PlanillaDelPeriodo | null | undefined): boolean => !p || p.estado === "BORRADOR";

/**
 * Lo que hace falta para reconocer las columnas de un archivo de montos: los tipos, las
 * asignaciones recordadas y lo que no se importa. Lo comparte la planilla de comisiones.
 */
export interface ContextoColumnas {
  tipos: TipoColumna[];
  equivalencias?: Map<string, string>;
  noImportables: Map<string, string>;
  /** Por qué se ignora una columna del RAP de ley, si no es el motivo de siempre (el RAP en automático). */
  motivoRap?: string;
}

export interface ContextoMontos {
  periodo: PeriodoPlanilla;
  tipos: TipoColumna[];
  /** Cabecera normalizada → id del tipo: columnas que alguien ya asignó a mano (`leerEquivalencias`). */
  equivalencias?: Map<string, string>;
  /** Cabecera normalizada → por qué ese tipo no se importa aquí (legal, desactivado, ISR fijo). */
  noImportables: Map<string, string>;
  /** Código de empleado en minúsculas → empleado. */
  empleados: Map<string, EmpleadoMatriz>;
  /** `${empleadoId}|${tipoId}` → estado de hoy. */
  estados: Map<string, EstadoCelda>;
  planillas: Map<string, PlanillaDelPeriodo>;
  /** Columna de la base del RAP: sólo con el RAP a mes vencido en el mes del período. */
  baseRap?: ContextoBaseRap | null;
  /** Horas extra del período de hoy (lo fijado y lo de los marcajes), para las columnas de horas. */
  horas?: HorasDelPeriodoBd | null;
  /** Días trabajados de hoy, para la columna de días. Sin esto, se toman los del período completo. */
  dias?: DiasDelPeriodo | null;
  /**
   * Lo que traía cada celda al descargarse (la hoja oculta del formato y de la lista por
   * empleado): una celda que venía con algo y llega vacía se borró, y se quita. Sin esto
   * (CSV, archivo hecho a mano o descargado antes), una celda vacía no cambia nada.
   */
  exportado?: CeldasExportadas | null;
  /** Empleados con días u horas extra de este período escritos en «Corregir a un empleado». */
  registrosCorregidos?: ReadonlySet<string>;
  /** El archivo se descargó para OTRO período y se usa para este (la quincena pasada como base de la nueva). */
  deOtroPeriodo?: ArchivoDeOtroPeriodo | null;
}

/**
 * Usar el archivo de una quincena para otra (pedido de Edbin, 2026-12-21). Los montos que
 * alguien escribió se aplican al período nuevo; lo demás que traía el archivo era del suyo:
 *  · una celda que sigue como se descargó y salía de una deducción de cada planilla o de una
 *    cuota no se copia: en el período nuevo se cobra lo que toque ahora (la cuota de un
 *    préstamo que ya se terminó de pagar no vuelve);
 *  · los días trabajados, las horas extra y la base del RAP sólo se toman si se pide.
 */
export interface ArchivoDeOtroPeriodo {
  /** `${empleadoId}|${tipoId}` → lo que hay en el período del archivo. */
  estados: Map<string, EstadoCelda>;
  /** Tomar también sus días trabajados, sus horas extra y su base del RAP. */
  conPropios: boolean;
  /** El período del archivo es de otro mes: su base del RAP también. */
  otroMes: boolean;
}

/** Una base del RAP que cambia: lo que se escribe al confirmar. */
export interface OperacionBaseRap {
  clase: typeof CLASE_BASE_RAP;
  linea: number;
  accion: "PONER" | "QUITAR";
  empleadoId: string;
  /** Mes en que se descuenta, «AAAA-MM». */
  mes: string;
  base: string;
  antes: string;
  despues: string;
  referencia: string;
}

/** Una celda que cambia: lo que se escribe al confirmar. */
export interface OperacionMonto {
  clase: typeof CLASE_MONTO_PERIODO;
  linea: number;
  accion: "PONER" | "QUITAR";
  empleadoId: string;
  tipoDeduccionId: string;
  monto: string;
  antes: string;
  despues: string;
  referencia: string;
  /** Lo del período va en lugar de la cuota del préstamo, no encima (sólo al corregir a mano). */
  enLugarDeCuota?: boolean;
}

export interface ResultadoMontos {
  operaciones: Array<OperacionMonto | OperacionBaseRap | OperacionHorasExtra | OperacionDiasTrabajados>;
  incidencias: Incidencia[];
  previsualizacion: FilaPrevisualizada[];
  columnasDesconocidas: string[];
  /** A qué tipo se asignó cada columna. */
  columnasLeidas: ColumnaLeida[];
  /** Dónde estaban los encabezados y las filas leídas: lo usa `sugerirTiposNuevos`. */
  hoja: HojaMontos | null;
  /** Filas sin código con montos que parecen totales o subtotales: se ignoran. */
  filasTotales: number;
  totalFilas: number;
  nuevos: number;
  cambian: number;
  seQuitan: number;
  sinCambio: number;
  /** Filas sin ningún monto: no se tocan (el archivo trae a todos los empleados). */
  sinMontos: number;
  /** Celdas vacías con monto en el sistema que no se tocan (archivo que no dice qué traía). */
  vaciasConMonto: number;
  /** Lo que suma cada columna de deducción, para cuadrarlo contra la hoja original. */
  totalesColumnas: TotalColumna[];
  /** Datos que cambiaban y se saltan sin detener el archivo: planilla que ya no está en borrador, persona inactiva, cuota de préstamo. */
  noAplicados: number;
  /** Filas de personas cuya planilla del período ya está aprobada o pagada. */
  filasCerradas: number;
  /** Archivo de otro período: personas con días, horas extra o base del RAP de aquel período. */
  propios: { dias: number; horas: number; base: number };
}

export type ComprobadorAlcance = (e: { id: string; sucursalId: string; departamentoId: string }) => boolean;

export const ESTADO_PLANILLA: Record<PlanillaDelPeriodo["estado"], string> = {
  BORRADOR: "en borrador",
  CALCULADA: "confirmada",
  APROBADA: "aprobada",
  PAGADA: "pagada",
};

/** Qué hacer para que el archivo entre en una planilla que ya no está en borrador. */
const PARA_QUE_ENTRE: Record<Exclude<PlanillaDelPeriodo["estado"], "BORRADOR">, string> = {
  CALCULADA: "Para cambiarla, ábrala, pulse «Volver a borrador» y suba el archivo de nuevo.",
  APROBADA: "Para cambiarla, ábrala, pulse «Reabrir planilla», después «Volver a borrador», y suba el archivo de nuevo.",
  PAGADA: "Lo que ya se pagó no cambia: si el archivo es para otra quincena, elija ese período.",
};

// ─── ENCABEZADOS ─────────────────────────────────────────────────────────────

/** Lo leído del archivo: encabezados y filas de datos, ya sin el título de la hoja. */
export interface HojaMontos {
  cabeceras: string[];
  filas: Array<{ linea: number; celdas: string[] }>;
  /** Línea del archivo donde empiezan los encabezados. */
  lineaCabecera: number;
  /** Los encabezados vienen partidos en dos filas («Ptamo.» arriba, «BANCATLAN» abajo). */
  dosFilas: boolean;
}

/** Columnas del archivo ya asignadas. */
export interface Mapeo {
  indices: Record<string, number>;
  desconocidas: string[];
  ignoradas: Array<{ cabecera: string; motivo: string }>;
  leidas: ColumnaLeida[];
}

const FILAS_DE_TITULO = 15;

/**
 * Asigna cada encabezado a una columna fija o a un tipo, en este orden: por su nombre,
 * código o alias exactos; «Otro nombre (CÓDIGO)»; una asignación recordada; lo que no
 * se importa aquí (de ley, desactivado, el ISR en automático); el ISR por cualquiera de
 * sus nombres; y por último el nombre con las abreviaturas escritas completas, sólo si
 * corresponde a un único tipo.
 */
export function mapearMontos(cabeceras: readonly string[], ctx: ContextoColumnas, esperadas: readonly ColumnaEsperada[]): Mapeo {
  const { indices, desconocidas: sinMapear } = mapearColumnas(cabeceras, esperadas);
  const leidas: ColumnaLeida[] = [];
  for (const t of ctx.tipos) {
    const i = indices[claveTipo(t.id)];
    if (i !== undefined) leidas.push({ cabecera: cabeceras[i], tipo: etiquetaTipo(t), codigo: t.codigo, por: "NOMBRE" });
  }
  const libre = (t: TipoColumna) => indices[claveTipo(t.id)] === undefined;
  const isr = ctx.tipos.find(esIsr);
  const rap = ctx.tipos.find(esRap);
  const desconocidas: string[] = [];
  const ignoradas: Mapeo["ignoradas"] = [];

  for (const cabecera of sinMapear) {
    const i = cabeceras.indexOf(cabecera);
    const asignar = (t: TipoColumna, por: ColumnaLeida["por"]) => {
      indices[claveTipo(t.id)] = i;
      leidas.push({ cabecera, tipo: etiquetaTipo(t), codigo: t.codigo, por });
    };
    // Los días trabajados («Días trabajados», «(DIAS)»): tampoco son un tipo de deducción.
    if (esColumnaDias(cabecera)) {
      if (indices[CLAVE_DIAS_COLUMNA] === undefined) {
        indices[CLAVE_DIAS_COLUMNA] = i;
        leidas.push({ cabecera, tipo: ETIQUETA_DIAS, codigo: CODIGO_DIAS, por: "NOMBRE" });
      } else {
        ignoradas.push({ cabecera, motivo: "Ya hay otra columna de días trabajados en el archivo." });
      }
      continue;
    }
    // Las horas extra del período («Horas extra 25 %», «(HE-25)»): no son un tipo de deducción.
    const recargo = recargoDeCabecera(cabecera);
    if (recargo) {
      if (indices[claveHoras(recargo.clave)] === undefined) {
        indices[claveHoras(recargo.clave)] = i;
        leidas.push({ cabecera, tipo: recargo.etiqueta, codigo: recargo.codigo, por: "NOMBRE" });
      } else {
        ignoradas.push({ cabecera, motivo: `Ya hay otra columna de ${recargo.etiqueta.toLowerCase()} en el archivo.` });
      }
      continue;
    }
    const { codigo, nombre } = partirCabecera(cabecera);
    const porCodigo = codigo ? ctx.tipos.find((t) => t.codigo === codigo) : undefined;
    if (porCodigo && libre(porCodigo)) { asignar(porCodigo, "NOMBRE"); continue; }

    const idRecordado = ctx.equivalencias?.get(normalizarCabecera(cabecera));
    const recordado = idRecordado ? ctx.tipos.find((t) => t.id === idRecordado) : undefined;
    if (recordado && libre(recordado)) { asignar(recordado, "RECORDADA"); continue; }

    // Con el RAP en manual, su columna se toma aunque se llame como el tipo de ley («RAP - Fondo de Vivienda»).
    if (rap && libre(rap) && esColumnaRap(cabecera)) { asignar(rap, "PARECIDO"); continue; }

    const motivo = ctx.noImportables.get(normalizarCabecera(cabecera)) ?? (codigo ? ctx.noImportables.get(normalizarCabecera(codigo)) : undefined);
    if (motivo) { ignoradas.push({ cabecera, motivo }); continue; }

    if (esColumnaIsr(cabecera)) {
      if (isr && libre(isr)) asignar(isr, "PARECIDO");
      else ignoradas.push({ cabecera, motivo: isr ? "Ya hay otra columna del ISR en el archivo." : MOTIVO_ISR_AUTOMATICO });
      continue;
    }

    const forma = nombreComparable(nombre);
    if (esColumnaRap(cabecera)) {
      ignoradas.push({ cabecera, motivo: rap ? "Ya hay otra columna de la retención RAP en el archivo." : ctx.motivoRap ?? MOTIVO_RAP_AUTOMATICO });
      continue;
    }
    const parecidos = forma ? ctx.tipos.filter((t) => !esDeLey(t) && (nombreComparable(t.nombre) === forma || nombreComparable(t.codigo) === forma)) : [];
    if (parecidos.length === 1 && libre(parecidos[0])) { asignar(parecidos[0], "PARECIDO"); continue; }
    desconocidas.push(cabecera);
  }
  return { indices, desconocidas, ignoradas, leidas };
}

/** Encabezado de dos filas: la combinación que se reconozca («Ptamo.» + «RAP»), o la de abajo, o la de arriba. */
function unirDosFilas(arriba: readonly string[], abajo: readonly string[], reconoce: (c: string) => boolean): string[] {
  return Array.from({ length: Math.max(arriba.length, abajo.length) }, (_, i) => {
    const a = (arriba[i] ?? "").trim();
    const b = (abajo[i] ?? "").trim();
    const opciones = [...new Set([`${a} ${b}`.trim(), b, a].filter(Boolean))];
    return opciones.find(reconoce) ?? opciones[0] ?? "";
  });
}

/**
 * Dónde están los encabezados. La planilla hecha a mano trae arriba el nombre de la
 * empresa y el período, y a veces cada encabezado partido en dos filas («Código» /
 * «Empl.»). Se prueban las primeras filas, solas o junto con la siguiente, y se queda
 * la que más columnas reconoce, siempre que traiga el código del empleado (o alguna de las
 * `llaves`); a igualdad, la primera y de una sola fila. Si ninguna lo trae, la primera fila,
 * como siempre.
 */
export function ubicarCabecera(
  csv: Pick<CsvParseado, "cabeceras" | "filas" | "lineaCabecera">,
  ctx: ContextoColumnas,
  esperadas: readonly ColumnaEsperada[],
  llaves: readonly string[] = [COLUMNA_CODIGO.clave],
): HojaMontos {
  const registros = [{ linea: csv.lineaCabecera ?? 1, celdas: csv.cabeceras }, ...csv.filas];
  const reconoce = (c: string) => {
    const m = mapearMontos([c], ctx, esperadas);
    return Object.keys(m.indices).length > 0 || m.ignoradas.length > 0;
  };
  let mejor: { puntos: number; hoja: HojaMontos } | null = null;
  const limite = Math.min(FILAS_DE_TITULO, registros.length);
  for (let r = 0; r < limite; r++) {
    const candidatas: Array<[string[], boolean]> = [[registros[r].celdas, false]];
    if (r + 1 < registros.length) candidatas.push([unirDosFilas(registros[r].celdas, registros[r + 1].celdas, reconoce), true]);
    for (const [cabeceras, dosFilas] of candidatas) {
      const m = mapearMontos(cabeceras, ctx, esperadas);
      if (!llaves.some((k) => m.indices[k] !== undefined)) continue;
      const puntos = Object.keys(m.indices).length + m.ignoradas.length;
      if (!mejor || puntos > mejor.puntos) {
        mejor = { puntos, hoja: { cabeceras, filas: registros.slice(r + (dosFilas ? 2 : 1)), lineaCabecera: registros[r].linea, dosFilas } };
      }
    }
  }
  return mejor?.hoja ?? { cabeceras: csv.cabeceras, filas: csv.filas, lineaCabecera: csv.lineaCabecera ?? 1, dosFilas: false };
}

/** El guion de la planilla contable («-», «–») es un cero. */
const celdaMonto = (valor: string | undefined) => (valor !== undefined && /^\s*[-–—]+\s*$/.test(valor) ? "0" : valor);
/** Filas de totales o subtotales: no son de ningún empleado. */
const esFilaDeTotal = (celdas: readonly string[]) => celdas.some((c) => /total/i.test(c));

export function validarMontos(texto: string, ctx: ContextoMontos, alcanza: ComprobadorAlcance): ResultadoMontos {
  const r: ResultadoMontos = {
    operaciones: [], incidencias: [], previsualizacion: [], columnasDesconocidas: [], columnasLeidas: [], hoja: null, filasTotales: 0,
    totalFilas: 0, nuevos: 0, cambian: 0, seQuitan: 0, sinCambio: 0, sinMontos: 0, vaciasConMonto: 0, totalesColumnas: [],
    noAplicados: 0, filasCerradas: 0, propios: { dias: 0, horas: 0, base: 0 },
  };
  const csv = parsearCsv(texto);
  if (csv.cabeceras.length === 0) {
    r.incidencias.push({ linea: 1, severidad: "ERROR", mensaje: "El archivo está vacío." });
    return r;
  }

  const fijas: ColumnaEsperada[] = [
    { clave: COLUMNA_CODIGO.clave, etiqueta: COLUMNA_CODIGO.etiqueta, alias: ALIAS_CODIGO },
    { clave: COLUMNA_NOMBRE.clave, etiqueta: COLUMNA_NOMBRE.etiqueta, alias: ALIAS_NOMBRE },
    { clave: COLUMNA_DEPARTAMENTO.clave, etiqueta: COLUMNA_DEPARTAMENTO.etiqueta, alias: ["Depto.", "Depto"] },
    // Se reconoce siempre, para avisar si el RAP no va a mes vencido en vez de tomarla por un tipo nuevo.
    { clave: CLAVE_BASE_RAP_COLUMNA, etiqueta: ETIQUETA_BASE_RAP, alias: ALIAS_BASE_RAP },
  ];
  const esperadas = [...fijas, ...esperadasTipos(ctx.tipos)];
  const hoja = ubicarCabecera(csv, ctx, esperadas);
  r.hoja = hoja;
  const L = hoja.lineaCabecera;
  const { indices, desconocidas, ignoradas, leidas } = mapearMontos(hoja.cabeceras, ctx, esperadas);
  r.columnasLeidas = leidas;
  r.columnasDesconocidas = desconocidas;
  for (const { cabecera, motivo } of ignoradas) r.incidencias.push({ linea: L, columna: cabecera, severidad: "AVISO", mensaje: `${motivo} Se ignora.` });

  if (indices[COLUMNA_CODIGO.clave] === undefined) {
    r.incidencias.push({ linea: L, severidad: "ERROR", mensaje: "Falta la columna «Codigo Empleado». Descargue el archivo del período para ver el formato." });
    return r;
  }
  const br = ctx.baseRap ?? null;
  const otro = ctx.deOtroPeriodo ?? null;
  const traeBase = indices[CLAVE_BASE_RAP_COLUMNA] !== undefined;
  // La base es del mes: la de otra quincena del mismo mes vale igual.
  const conBase = traeBase && (!otro || !otro.otroMes || otro.conPropios);
  if (conBase && !br) {
    r.incidencias.push({
      linea: L, columna: ETIQUETA_BASE_RAP, severidad: "AVISO",
      mensaje: "La base del RAP sólo se usa con el RAP a mes vencido (Parámetros de ley), y en este mes no rige. Se ignora.",
    });
  }
  const columnasTipo = ctx.tipos.filter((t) => indices[claveTipo(t.id)] !== undefined);
  const traeHoras = RECARGOS.filter((rc) => indices[claveHoras(rc.clave)] !== undefined);
  const traeDias = indices[CLAVE_DIAS_COLUMNA] !== undefined;
  const columnasHoras = !otro || otro.conPropios ? traeHoras : [];
  const conDias = traeDias && (!otro || otro.conPropios);
  const diasHoy = ctx.dias ?? null;
  const diasTope = diasDelTipo(ctx.periodo.tipo);
  const horasHoy = ctx.horas ?? { fijadas: new Map(), marcajes: new Map() };
  const diasPeriodo = Math.round((fecha(ctx.periodo.hasta).getTime() - fecha(ctx.periodo.desde).getTime()) / 86_400_000) + 1;
  if (columnasTipo.length === 0 && !(traeBase && br) && traeHoras.length === 0 && !traeDias) {
    r.incidencias.push({
      linea: L, severidad: "ERROR",
      mensaje: r.columnasDesconocidas.length
        ? "Ninguna columna es todavía un tipo de deducción: créelos abajo o en Tipos de deducción, y vuelva a revisar."
        : "El archivo no trae ninguna columna de deducción, de días trabajados ni de horas extra. Las columnas se llaman como el tipo, por ejemplo «Cooperativa (COOP1)», o «Días trabajados» y «Horas extra 25 %».",
    });
    return r;
  }

  const vistas = new Map<string, number>();
  let totalesSinRotulo = 0;
  const exportado = ctx.exportado ?? null;
  /** Archivo sin la hoja oculta: celdas vacías que en el sistema tienen monto (no se tocan, pero se avisa). */
  const vaciasConMonto = { cuantas: 0, ejemplos: [] as string[] };
  /** Lo que se corrigió a mano en el sistema y este archivo cambia. */
  const corregidosAMano: string[] = [];
  /**
   * Lo que cambiaría y se salta. No es un error: el resto del archivo se importa igual
   * (Edbin, 2026-12-21). Lo que ya se pagó no cambia nunca.
   */
  const deCerradas = new Map<Exclude<PlanillaDelPeriodo["estado"], "BORRADOR">, string[]>();
  const deInactivos: string[] = [];
  const deCuotas: string[] = [];
  /** Archivo de otro período: lo de cada planilla y las cuotas que han cambiado desde entonces. */
  const recurrentes: string[] = [];
  /** Lo que el archivo de otro período trae y es propio de aquel: días, horas extra y base del RAP. */
  const contarPropios = (codigo: string, celdas: readonly string[]) => {
    const emp = ctx.empleados.get(codigo.toLowerCase());
    // Quien ya salió o ya tiene la planilla confirmada no cuenta: lo suyo no entraría.
    if (!emp || !alcanza(emp) || !emp.cobra || !admiteCambios(ctx.planillas.get(emp.id))) return;
    const con = (clave: string, cuenta: (n: number) => boolean) => {
      const bruto = celdaMonto(celdas[indices[clave]]);
      if (v.vacia(bruto)) return false;
      const leido = v.decimal(bruto);
      return !leido.ok || cuenta(Number(leido.valor.toFixed(2)));
    };
    if (traeDias && con(CLAVE_DIAS_COLUMNA, (n) => n !== (diasHoy?.porOmision.get(emp.id) ?? diasTope))) r.propios.dias++;
    if (traeHoras.some((rc) => con(claveHoras(rc.clave), (n) => n !== 0))) r.propios.horas++;
    if (traeBase && br && otro!.otroMes && con(CLAVE_BASE_RAP_COLUMNA, () => true)) r.propios.base++;
  };
  const revisarVacias = (emp: EmpleadoMatriz, celdas: readonly string[]) => {
    if (exportado) return;
    for (const t of columnasTipo) {
      if (!v.vacia(celdaMonto(celdas[indices[claveTipo(t.id)]]))) continue;
      const e = ctx.estados.get(`${emp.id}|${t.id}`);
      const hoy = e ? totalDeCelda(e) : CERO;
      if (hoy.isZero()) continue;
      vaciasConMonto.cuantas++;
      if (vaciasConMonto.ejemplos.length < 3) vaciasConMonto.ejemplos.push(`${emp.codigo}, ${nombreTipo(t)}: ${lempiras(hoy)}`);
    }
  };
  const avisadas = new Set<string>();
  // Totales de control: lo que dice cada columna en las filas de empleados, y las filas de totales del archivo.
  const sumas = new Map(columnasTipo.map((t) => [t.id, { total: CERO, personas: 0 }]));
  const filasDeTotales: string[][] = [];
  const sumarFila = (celdas: readonly string[]) => {
    for (const t of columnasTipo) {
      const bruto = celdaMonto(celdas[indices[claveTipo(t.id)]]);
      if (v.vacia(bruto)) continue;
      const leido = v.decimal(bruto);
      if (!leido.ok) continue;
      const s = sumas.get(t.id)!;
      s.total = s.total.plus(leido.valor);
      if (!leido.valor.isZero()) s.personas++;
    }
  };
  for (const { linea, celdas } of hoja.filas) {
    r.totalFilas++;
    const codigo = (celdas[indices[COLUMNA_CODIGO.clave]] ?? "").trim();
    const error = (mensaje: string, columna?: string) => r.incidencias.push({ linea, columna, severidad: "ERROR", mensaje });
    /** Lo que traía la celda al descargarse, si el archivo lo dice. */
    const traia = (columna: string): number | null => (codigo && exportado ? exportado.get(claveExportada(codigo, columna)) ?? null : null);
    /** Venía con un monto (u horas) al descargarse y llega vacía: la persona la borró. */
    const borrada = (bruto: string | undefined, columna: string) => v.vacia(bruto) && (traia(columna) ?? 0) !== 0;
    const diasBorrados = conDias && v.vacia(celdas[indices[CLAVE_DIAS_COLUMNA]]) && traia(CODIGO_DIAS) !== null;
    if (otro && codigo) contarPropios(codigo, celdas);
    // El archivo trae a todos los empleados: sólo se importan las filas con algún monto, o
    // con alguno borrado. Una fila vacía no se toca, aunque sea de alguien inactivo o de otro código.
    const conDatos = columnasTipo.some((t) => !v.vacia(celdas[indices[claveTipo(t.id)]]) || borrada(celdas[indices[claveTipo(t.id)]], t.codigo))
      || columnasHoras.some((rc) => !v.vacia(celdas[indices[claveHoras(rc.clave)]]) || borrada(celdas[indices[claveHoras(rc.clave)]], rc.codigo))
      || (conDias && (!v.vacia(celdas[indices[CLAVE_DIAS_COLUMNA]]) || diasBorrados))
      || (conBase && br !== null && !v.vacia(celdas[indices[CLAVE_BASE_RAP_COLUMNA]]));
    if (!conDatos) {
      if (codigo) {
        r.sinMontos++;
        const emp = ctx.empleados.get(codigo.toLowerCase());
        if (emp && alcanza(emp)) revisarVacias(emp, celdas);
      }
      continue;
    }
    if (!codigo || /total/i.test(codigo)) {
      // Totales y subtotales de la planilla: con «Total» en alguna celda, o sin código ni nombre de nadie.
      const iNombre = indices[COLUMNA_NOMBRE.clave];
      const sinNombre = iNombre !== undefined && !(celdas[iNombre] ?? "").trim();
      if (esFilaDeTotal(celdas) || (!codigo && sinNombre)) {
        r.filasTotales++;
        filasDeTotales.push(celdas);
        // Las que dicen «Total» son obviamente totales; sólo se avisa de las que no lo dicen.
        if (!esFilaDeTotal(celdas)) totalesSinRotulo++;
        continue;
      }
      if (!codigo) { sumarFila(celdas); error("Falta el código del empleado.", COLUMNA_CODIGO.etiqueta); continue; }
    }
    sumarFila(celdas);
    const emp = ctx.empleados.get(codigo.toLowerCase());
    if (!emp) { error(`No existe un empleado con código «${codigo}».`, COLUMNA_CODIGO.etiqueta); continue; }
    if (!alcanza(emp)) { error("Este empleado está fuera de su alcance de datos.", COLUMNA_CODIGO.etiqueta); continue; }
    // El código es la llave; el nombre de la fila confirma que es la persona que se quiso poner.
    const colNombre = indices[COLUMNA_NOMBRE.clave];
    const otroNombre = colNombre === undefined ? null : errorDeNombre(celdas[colNombre], emp, ctx.empleados.values(), alcanza);
    if (otroNombre) { error(otroNombre, COLUMNA_NOMBRE.etiqueta); continue; }
    const repetida = vistas.get(emp.id);
    if (repetida !== undefined) { error(`El empleado ya viene en la línea ${repetida}.`, COLUMNA_CODIGO.etiqueta); continue; }
    vistas.set(emp.id, linea);

    const planilla = ctx.planillas.get(emp.id);
    const cerrada = planilla && !admiteCambios(planilla);
    if (planilla?.estado === "APROBADA" || planilla?.estado === "PAGADA") r.filasCerradas++;
    let cambiaAlgo = false;
    /** Si el dato no se puede tocar (inactivo o planilla que ya no está en borrador), lo anota y dice que sí se salta. */
    const seSalta = (dato: string, estadoCerrado: PlanillaDelPeriodo["estado"] | null = cerrada ? planilla.estado : null): boolean => {
      if (!emp.cobra) deInactivos.push(`${emp.codigo} ${emp.nombre}, ${dato}`);
      else if (estadoCerrado && estadoCerrado !== "BORRADOR") deCerradas.set(estadoCerrado, [...(deCerradas.get(estadoCerrado) ?? []), `${emp.codigo} ${emp.nombre}, ${dato}`]);
      else return false;
      return true;
    };
    revisarVacias(emp, celdas);

    // Días trabajados: lo primero del archivo y de la vista previa.
    if (conDias) {
      const bruto = celdaMonto(celdas[indices[CLAVE_DIAS_COLUMNA]]);
      if (!v.vacia(bruto) || diasBorrados) {
        const porOmision = diasHoy?.porOmision.get(emp.id) ?? diasTope;
        // Borrados: vuelven a ser los días con derecho a salario.
        const leido = diasBorrados ? { ok: true as const, valor: money(porOmision) } : v.decimal(bruto, { min: 0, max: diasTope });
        if (!leido.ok) error(`${leido.error} Los días trabajados van de 0 a ${diasTope} en una planilla ${ctx.periodo.tipo.toLowerCase()}.`, ETIQUETA_DIAS);
        else {
          const nuevo = Number(leido.valor.toFixed(2));
          const fijado = diasHoy?.fijados.get(emp.id) ?? null;
          const d = decidirDias(fijado, porOmision, nuevo);
          if (nuevo > porOmision) {
            r.incidencias.push({
              linea, columna: ETIQUETA_DIAS, severidad: "AVISO",
              mensaje: `${emp.codigo} tiene ${textoDias(porOmision)} con derecho a salario en este período (por su fecha de ingreso o de salida): se le pagan ${textoDias(porOmision)}, no ${textoDias(nuevo)}.`,
            });
          }
          if (d.accion === "IGUAL") r.sinCambio++;
          else if (emp.cobra && emp.tipoPlanilla !== ctx.periodo.tipo) {
            r.incidencias.push({
              linea, columna: ETIQUETA_DIAS, severidad: "AVISO",
              mensaje: `${emp.codigo} cobra en planilla ${emp.tipoPlanilla.toLowerCase()}: sus días trabajados se escriben en el formato de esa planilla. Se ignoran.`,
            });
          } else if (!seSalta(`días trabajados: ${textoDias(d.antes)} → ${textoDias(d.despues)}`)) {
            cambiaAlgo = true;
            const referencia = `${emp.codigo} ${emp.nombre}, días trabajados`;
            const tipoCambio = d.accion === "QUITAR" ? "QUITAR" : fijado === null ? "CREAR" : "ACTUALIZAR";
            if (tipoCambio === "CREAR") r.nuevos++;
            else if (tipoCambio === "QUITAR") r.seQuitan++;
            else r.cambian++;
            const noTrabajados = porOmision - d.despues;
            const nota = `${textoDias(d.antes)} → ${textoDias(d.despues)}`;
            r.previsualizacion.push({
              linea, accion: tipoCambio, referencia,
              cambios: [nota, d.accion === "QUITAR" || noTrabajados <= 0 ? "se le paga el período completo" : `se descuentan ${textoDias(noTrabajados)} a salario diario`],
            });
            if (ctx.registrosCorregidos?.has(emp.id)) corregidosAMano.push(`${emp.codigo}, días trabajados: ${textoDias(d.antes)} → ${textoDias(d.despues)}`);
            r.operaciones.push({
              clase: CLASE_DIAS_TRABAJADOS, linea, accion: d.accion, empleadoId: emp.id,
              dias: d.accion === "PONER" ? d.valor.toFixed(2) : null, antes: String(d.antes), despues: String(d.despues), referencia,
            });
          }
        }
      }
    }

    // Horas extra del período: van primero en el archivo y en la vista previa.
    if (columnasHoras.length) {
      const fijada = horasHoy.fijadas.get(emp.id) ?? null;
      const deMarcajes = horasHoy.marcajes.get(emp.id) ?? SIN_HORAS;
      const horas: OperacionHorasExtra["horas"] = {};
      const notas: string[] = [];
      for (const rc of columnasHoras) {
        const bruto = celdaMonto(celdas[indices[claveHoras(rc.clave)]]);
        // Vacía: ese recargo no se toca. Para no pagar horas de ese recargo este período, 0 o borrarlas.
        const seBorro = borrada(bruto, rc.codigo);
        if (v.vacia(bruto) && !seBorro) continue;
        const leido = seBorro ? { ok: true as const, valor: CERO } : v.decimal(bruto, { min: 0, max: HORAS_MAXIMAS_PERIODO });
        if (!leido.ok) { error(leido.error, rc.etiqueta); continue; }
        const d = decidirHoras(fijada?.[rc.clave] ?? null, deMarcajes[rc.clave], Number(leido.valor.toFixed(2)));
        if (d.accion === "IGUAL") { r.sinCambio++; continue; }
        horas[rc.clave] = d.accion === "QUITAR" ? null : d.valor.toFixed(2);
        notas.push(`${rc.porcentaje} %: ${textoHoras(d.antes)} → ${textoHoras(d.despues)}${d.accion === "QUITAR" ? ", las de los marcajes" : ""}${seBorro ? " (las borró en el archivo)" : ""}`);
      }
      const primera = RECARGOS.find((rc) => rc.clave in horas);
      if (primera) {
        if (!seSalta(`horas extra: ${notas.join("; ")}`)) {
          cambiaAlgo = true;
          const referencia = `${emp.codigo} ${emp.nombre}, horas extra`;
          const tipoCambio = fijada ? "ACTUALIZAR" : "CREAR";
          if (tipoCambio === "CREAR") r.nuevos++;
          else r.cambian++;
          r.previsualizacion.push({ linea, accion: tipoCambio, referencia, cambios: notas });
          if (ctx.registrosCorregidos?.has(emp.id)) corregidosAMano.push(`${emp.codigo}, horas extra: ${notas.join("; ")}`);
          r.operaciones.push({ clase: CLASE_HORAS_EXTRA, linea, accion: "PONER", empleadoId: emp.id, horas, antes: notas.map((n) => n.split(" → ")[0]).join("; "), despues: notas.join("; "), referencia });
          // Lo que quedará en el período: más de 4 horas extra por día no cabe en la jornada legal.
          const queda = (c: ClaveRecargo) => (c in horas ? (horas[c] === null ? deMarcajes[c] : Number(horas[c])) : fijada?.[c] ?? deMarcajes[c]);
          const extras = queda("diurnas") + queda("mixtas") + queda("nocturnas");
          if (extras > EXTRAS_POR_DIA * diasPeriodo) {
            r.incidencias.push({
              linea, columna: primera.etiqueta, severidad: "AVISO",
              mensaje: `${emp.codigo} queda con ${textoHoras(extras)} extra en ${diasPeriodo} días: pasa de ${EXTRAS_POR_DIA} por día, el máximo con la jornada ordinaria (12 horas diarias, Art. 332). Revise que no sea un error de tecleo.`,
            });
          }
        }
      }
    }

    for (const t of columnasTipo) {
      const bruto = celdaMonto(celdas[indices[claveTipo(t.id)]]);
      // Vacía: ese tipo no se toca, salvo que el archivo traiga un monto ahí y la persona lo
      // haya borrado. Para no cobrarlo este período: borrarlo, o escribir 0 (o el «-» contable).
      const seBorro = borrada(bruto, t.codigo);
      if (v.vacia(bruto) && !seBorro) continue;
      const leido = seBorro ? { ok: true as const, valor: CERO } : v.decimal(bruto, { min: 0, max: MONTO_MAXIMO });
      if (!leido.ok) { error(leido.error, etiquetaTipo(t)); continue; }
      const estadoHoy = ctx.estados.get(`${emp.id}|${t.id}`);
      let nuevo = leido.valor;
      if (otro && !seBorro && !exportado?.traidas?.has(claveExportada(codigo, t.codigo))) {
        const ahora = montoDeOtroPeriodo(nuevo, traia(t.codigo), otro.estados.get(`${emp.id}|${t.id}`), estadoHoy);
        if (!ahora.equals(nuevo)) {
          recurrentes.push(`${emp.codigo}, ${nombreTipo(t)}: el archivo dice ${lempiras(nuevo)} y ahora toca ${lempiras(ahora)}`);
          nuevo = ahora;
        }
      }
      const decision = decidirCelda(estadoHoy, nuevo);
      if (decision.accion === "IGUAL") { r.sinCambio++; continue; }
      if (seSalta(`${nombreTipo(t)}: ${lempiras(estadoHoy ? totalDeCelda(estadoHoy) : CERO)} → ${lempiras(nuevo)}`)) continue;
      if (decision.accion === "ERROR") {
        const cuotas = estadoHoy?.otros ?? CERO;
        // En el archivo de otro período no es un error de quien lo sube: la cuota es de ahora.
        if (otro) { deCuotas.push(`${emp.codigo}, ${nombreTipo(t)}: el archivo dice ${lempiras(nuevo)} y se cobran ${lempiras(cuotas)}`); continue; }
        error(seBorro
          ? `Borró el monto, pero este tipo lleva ${lempiras(cuotas)} en cuotas de préstamo o descuentos a plazo, que siguen su curso: desde un archivo no se quitan. ${PARA_CORREGIR_LA_CUOTA} Si no, vuelva a escribir ${lempiras(cuotas)}.`
          : decision.mensaje, etiquetaTipo(t));
        continue;
      }
      // La ficha con «Deducir RAP» apagado no retiene RAP: lo escrito no se guarda.
      if (esRap(t) && emp.aplicaRap === false && !decision.despues.isZero()) {
        r.incidencias.push({
          linea, columna: etiquetaTipo(t), severidad: "AVISO",
          mensaje: `La ficha de ${emp.codigo} no deduce RAP (lo apagó el administrador porque cotiza en otra nómina): no se le retiene. Se ignora.`,
        });
        continue;
      }
      cambiaAlgo = true;

      const referencia = `${emp.codigo} ${emp.nombre}, ${nombreTipo(t)}`;
      const tipoCambio = decision.antes.isZero() ? "CREAR" : decision.despues.isZero() ? "QUITAR" : "ACTUALIZAR";
      if (tipoCambio === "CREAR") r.nuevos++;
      else if (tipoCambio === "QUITAR") r.seQuitan++;
      else r.cambian++;
      const estado = ctx.estados.get(`${emp.id}|${t.id}`);
      const notas = [`${decision.antes.isZero() ? "—" : lempiras(decision.antes)} → ${decision.despues.isZero() ? "—" : lempiras(decision.despues)}`];
      if (seBorro) notas.push("lo borró en el archivo");
      if (estado?.novedad?.corregido) {
        notas.push("se había corregido a mano en el sistema");
        corregidosAMano.push(`${emp.codigo}, ${nombreTipo(t)}: ${notas[0]}`);
      }
      if (decision.accion === "PONER" && estado && !estado.cadaPlanilla.isZero()) {
        const fijo = lempiras(estado.cadaPlanilla);
        const deLey = esIsr(t) ? "ISR" : esRap(t) ? "RAP" : null;
        notas.push(deLey
          ? decision.monto.isZero()
            ? `no se retiene ${deLey} en este período; la retención fija de ${fijo} de la ficha vuelve en el siguiente`
            : `reemplaza sólo en este período la retención fija de ${fijo} de la ficha`
          : decision.monto.isZero()
            ? `no se cobra en este período; los ${fijo} de cada planilla vuelven en el siguiente`
            : `reemplaza sólo en este período los ${fijo} de cada planilla`);
      }
      if (decision.accion === "QUITAR" && estado && !estado.cadaPlanilla.isZero()) {
        notas.push(esDeLey(t) ? "vuelve a la retención fija de la ficha" : "vuelve a lo de cada planilla");
      }
      r.previsualizacion.push({ linea, accion: tipoCambio, referencia, cambios: notas });
      r.operaciones.push({
        clase: CLASE_MONTO_PERIODO, linea, accion: decision.accion, empleadoId: emp.id, tipoDeduccionId: t.id,
        monto: decision.monto.toFixed(2), antes: decision.antes.toFixed(2), despues: decision.despues.toFixed(2), referencia,
      });
    }

    if (conBase && br) {
      const columna = ETIQUETA_BASE_RAP;
      const bruto = celdas[indices[CLAVE_BASE_RAP_COLUMNA]];
      let nuevo: Money | null = null;
      let legible = true;
      if (!v.vacia(bruto)) {
        const leido = v.decimal(bruto, { min: 0, max: MONTO_MAXIMO });
        if (leido.ok) nuevo = leido.valor;
        else { error(leido.error, columna); legible = false; }
      }
      const decision = legible ? decidirBaseRap(br.importadas.get(emp.id) ?? null, br.automaticas.get(emp.id) ?? CERO, nuevo) : null;
      const planillaMes = br.planillasMes.get(emp.id);
      const cerradaMes = planillaMes && !admiteCambios(planillaMes);
      if (decision?.accion === "IGUAL") r.sinCambio++;
      else if (decision && !seSalta(`base del RAP de ${nombreMes(br.mes)}: ${lempiras(decision.antes)} → ${lempiras(decision.despues)}`, cerradaMes ? planillaMes.estado : null)) {
        const referencia = `${emp.codigo} ${emp.nombre}, base del RAP de ${nombreMes(br.mes)}`;
        const tipoCambio = decision.accion === "QUITAR" ? "QUITAR" : br.importadas.has(emp.id) ? "ACTUALIZAR" : "CREAR";
        if (tipoCambio === "CREAR") r.nuevos++;
        else if (tipoCambio === "QUITAR") r.seQuitan++;
        else r.cambian++;
        r.previsualizacion.push({
          linea, accion: tipoCambio, referencia,
          cambios: [
            `${lempiras(decision.antes)} → ${lempiras(decision.despues)}`,
            decision.accion === "QUITAR" ? `vuelve a la de las planillas de ${nombreMes(mesAnterior(br.mes))}` : aportesDeBase(decision.despues, br.parametros),
          ],
        });
        r.operaciones.push({
          clase: CLASE_BASE_RAP, linea, accion: decision.accion, empleadoId: emp.id, mes: br.mes,
          base: decision.despues.toFixed(2), antes: decision.antes.toFixed(2), despues: decision.despues.toFixed(2), referencia,
        });
        if (planillaMes && !avisadas.has(emp.id)) {
          avisadas.add(emp.id);
          r.incidencias.push({
            linea, columna: COLUMNA_CODIGO.etiqueta, severidad: "AVISO",
            mensaje: `${emp.codigo} ya está en una planilla de ${nombreMes(br.mes)} ${ESTADO_PLANILLA[planillaMes.estado]}: vuelva a calcularla para que tome la base nueva.`,
          });
        }
      }
    }

    if (cambiaAlgo && planilla && !cerrada && !avisadas.has(emp.id)) {
      avisadas.add(emp.id);
      r.incidencias.push({
        linea, columna: COLUMNA_CODIGO.etiqueta, severidad: "AVISO",
        mensaje: `${emp.codigo} ya está en una planilla de este período ${ESTADO_PLANILLA[planilla.estado]}: vuelva a calcularla para que tome los montos nuevos.`,
      });
    }
    if (emp.tipoPlanilla !== ctx.periodo.tipo && cambiaAlgo) {
      r.incidencias.push({
        linea, columna: COLUMNA_CODIGO.etiqueta, severidad: "AVISO",
        mensaje: `${emp.codigo} cobra en planilla ${emp.tipoPlanilla.toLowerCase()}, no ${ctx.periodo.tipo.toLowerCase()}: el monto se cobrará en su planilla que caiga en estas fechas.`,
      });
    }
  }
  r.totalesColumnas = totalesDeControl(columnasTipo, sumas, filasDeTotales, (t) => indices[claveTipo(t.id)], hoja.cabeceras);
  for (const c of r.totalesColumnas) {
    if (c.cuadra !== false || c.delArchivo === null) continue;
    const diferencia = money(c.total).minus(money(c.delArchivo));
    r.incidencias.push({
      linea: L, columna: c.cabecera, severidad: "AVISO",
      mensaje: `La columna suma ${lempiras(money(c.total))} en las filas de empleados, pero la fila de totales del archivo dice ${lempiras(money(c.delArchivo))} (${diferencia.isNegative() ? "faltan" : "sobran"} ${lempiras(diferencia.abs())}). Revise que no falte ni sobre una fila, o que el total del archivo no esté desactualizado.`,
    });
  }
  r.noAplicados = [...deCerradas.values()].flat().length + deInactivos.length + deCuotas.length;
  const algunos = (lista: readonly string[]) => `${lista.slice(0, 5).join("; ")}${lista.length > 5 ? `; y ${lista.length - 5} más` : ""}`;
  const datos = (n: number) => (n === 1 ? "1 dato no se aplica" : `${n} datos no se aplican`);
  const loDemas = r.operaciones.length ? " Lo demás del archivo sí se importa." : "";
  for (const [estado, lista] of deCerradas) {
    r.incidencias.push({
      linea: L, severidad: "AVISO",
      mensaje: `${datos(lista.length)} porque ${lista.length === 1 ? "su planilla" : "la planilla de esas personas"} ya está ${ESTADO_PLANILLA[estado]}, y el archivo sólo entra en planillas en borrador o que todavía no se han creado: ${algunos(lista)}. ${PARA_QUE_ENTRE[estado]}${loDemas}`,
    });
  }
  if (deInactivos.length) {
    r.incidencias.push({
      linea: L, severidad: "AVISO",
      mensaje: `${datos(deInactivos.length)} porque la persona ya no está activa: ${algunos(deInactivos)}.${loDemas}`,
    });
  }
  if (deCuotas.length) {
    r.incidencias.push({
      linea: L, severidad: "AVISO",
      mensaje: `${datos(deCuotas.length)} porque es menos que la cuota de préstamo que toca en este período: ${algunos(deCuotas)}. ${PARA_CORREGIR_LA_CUOTA}`,
    });
  }
  if (recurrentes.length) {
    const n = recurrentes.length;
    r.incidencias.push({
      linea: L, severidad: "AVISO",
      mensaje: `${n === 1 ? "Un monto del archivo era" : `${n} montos del archivo eran`} de una deducción de cada planilla o de una cuota de préstamo que desde entonces cambió: no se ${n === 1 ? "copia" : "copian"}, se cobra lo que toca ahora (${algunos(recurrentes)}).`,
    });
  }
  if (corregidosAMano.length) {
    const n = corregidosAMano.length;
    r.incidencias.push({
      linea: L, severidad: "AVISO",
      mensaje: `${n === 1 ? "Un dato se corrigió" : `${n} datos se corrigieron`} a mano en el sistema (Corregir a un empleado) y este archivo ${n === 1 ? "lo cambia" : "los cambia"}: ${corregidosAMano.slice(0, 5).join("; ")}${n > 5 ? "; …" : ""}. Si el archivo es de antes de la corrección, descárguelo de nuevo o arréglelo antes de importarlo.`,
    });
  }
  r.vaciasConMonto = vaciasConMonto.cuantas;
  if (vaciasConMonto.cuantas) {
    const n = vaciasConMonto.cuantas;
    r.incidencias.push({
      linea: L, severidad: "AVISO",
      mensaje: `${n === 1 ? "Una celda vacía tiene" : `${n} celdas vacías tienen`} monto en el sistema y no se ${n === 1 ? "cambia" : "cambian"} (${vaciasConMonto.ejemplos.join("; ")}${n > vaciasConMonto.ejemplos.length ? "; …" : ""}). Este archivo no dice qué traía al descargarse, así que una celda vacía no quita nada: para quitar un monto escriba 0. En un formato descargado de nuevo (Deducciones → Exportar), basta con borrarlo.`,
    });
  }
  if (totalesSinRotulo) {
    r.incidencias.push({
      linea: L, severidad: "AVISO",
      mensaje: `${totalesSinRotulo === 1 ? "Una fila con montos y sin código ni nombre de empleado parece" : `${totalesSinRotulo} filas con montos y sin código ni nombre de empleado parecen`} de totales o subtotales: no se importa${totalesSinRotulo === 1 ? "" : "n"}.`,
    });
  }
  return r;
}

/**
 * Cada columna de deducción con su suma y, si el archivo trae filas de totales, si cuadra:
 * cuadra si la suma es la de alguna de ellas (el «Total general» entre subtotales por
 * departamento) o la de todas juntas (sólo subtotales).
 */
export function totalesDeControl(
  columnas: readonly TipoColumna[],
  sumas: ReadonlyMap<string, { total: Money; personas: number }>,
  filasDeTotales: ReadonlyArray<readonly string[]>,
  indice: (t: TipoColumna) => number,
  cabeceras: readonly string[],
): TotalColumna[] {
  return columnas.map((t) => {
    const s = sumas.get(t.id) ?? { total: CERO, personas: 0 };
    const i = indice(t);
    const delArchivo: Money[] = [];
    for (const celdas of filasDeTotales) {
      const bruto = celdaMonto(celdas[i]);
      if (v.vacia(bruto)) continue;
      const leido = v.decimal(bruto);
      if (leido.ok) delArchivo.push(leido.valor);
    }
    const candidatos = delArchivo.length > 1 ? [...delArchivo, sumar(...delArchivo)] : delArchivo;
    const igual = candidatos.find((m) => m.minus(s.total).abs().lessThanOrEqualTo("0.01"));
    const mostrado = igual ?? delArchivo[delArchivo.length - 1] ?? null;
    return {
      cabecera: cabeceras[i] || etiquetaTipo(t),
      tipo: etiquetaTipo(t),
      personas: s.personas,
      total: s.total.toFixed(2),
      delArchivo: mostrado ? mostrado.toFixed(2) : null,
      cuadra: candidatos.length ? !!igual : null,
    };
  });
}

// ─── COLUMNAS NUEVAS ─────────────────────────────────────────────────────────

/**
 * Las columnas que no son tipos de deducción, con lo que se propone para crearlas:
 * así quien trae el Excel de la planilla de su empresa no tiene que dar de alta cada
 * tipo antes. Se propone NO crear las vacías, los totales y lo que parece de ley.
 */
export function sugerirTiposNuevos(
  hoja: Pick<HojaMontos, "cabeceras" | "filas"> | string,
  desconocidas: readonly string[],
  codigosOcupados: Iterable<string>
): TipoSugerido[] {
  if (desconocidas.length === 0) return [];
  const csv = typeof hoja === "string" ? parsearCsv(hoja) : hoja;
  const ocupados = new Set(codigosOcupados);
  return desconocidas.map((cabecera) => {
    const i = csv.cabeceras.indexOf(cabecera);
    const conMontos = i < 0 ? 0 : csv.filas.filter(({ celdas }) => {
      const valor = celdas[i];
      if (v.vacia(valor)) return false;
      const n = v.decimal(celdaMonto(valor), { min: 0 });
      return n.ok && !n.valor.isZero();
    }).length;
    const partes = partirCabecera(cabecera);
    const codigo = partes.codigo && !ocupados.has(partes.codigo) ? partes.codigo : sugerirCodigo(partes.nombre, ocupados);
    ocupados.add(codigo);
    const motivo = noEsDeduccionPorEmpleado(partes.nombre) ?? (conMontos === 0 ? "La columna no trae montos." : null);
    return { cabecera, nombre: partes.nombre, codigo, tipo: sugerirCategoria(partes.nombre), conMontos, crear: motivo === null, motivo };
  });
}

// ─── CONTEXTO DESDE LA BASE ──────────────────────────────────────────────────

export async function cargarContexto(db: PrismaClient, periodo: PeriodoPlanilla, opciones: ModosRetencion = {}): Promise<ContextoMontos> {
  const [isrManual, rapManual] = await Promise.all([opciones.isrManual ?? isrEsManual(db), opciones.rapManual ?? rapEsManual(db)]);
  const [tipos, todosLosTipos, empleados, recordadas] = await Promise.all([
    cargarTiposMatriz(db, { isrManual, rapManual }),
    db.tipoDeduccionConfig.findMany({ select: { codigo: true, nombre: true, activo: true, esLegal: true } }),
    db.empleado.findMany({
      select: {
        id: true, codigo: true, primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true,
        sucursalId: true, departamentoId: true, tipoPlanilla: true, estado: true, aplicaRap: true, fechaIngreso: true, fechaSalida: true,
      },
    }),
    leerEquivalencias(db),
  ]);

  const noImportables = new Map<string, string>();
  for (const t of todosLosTipos) {
    const isr = t.codigo === CODIGO_ISR_FIJO;
    const rap = t.codigo === CODIGO_RAP_FIJO;
    // Con el RAP en manual, la columna del RAP de ley es la de la retención: la toma `RAP-FIJO`.
    if (rapManual && t.esLegal && esColumnaRap(t.nombre)) continue;
    const motivo = t.esLegal
      ? `«${t.nombre}» es una deducción de ley: la calcula la planilla.`
      : isr && !isrManual
        ? MOTIVO_ISR_AUTOMATICO
        : rap && !rapManual
          ? MOTIVO_RAP_AUTOMATICO
          : !t.activo ? `El tipo «${t.nombre}» está desactivado.` : null;
    if (!motivo) continue;
    const nombres = [t.codigo, t.nombre, `${t.nombre} (${t.codigo})`, ...(isr ? [ETIQUETA_ISR, ...ALIAS_ISR] : []), ...(rap ? [ETIQUETA_RAP, ...ALIAS_RAP] : [])];
    for (const nombre of nombres) noImportables.set(normalizarCabecera(nombre), motivo);
  }
  const porCodigo = new Map(tipos.map((t) => [t.codigo, t.id]));
  const equivalencias = new Map<string, string>();
  for (const e of recordadas) {
    const id = porCodigo.get(e.codigo);
    if (id) equivalencias.set(normalizarCabecera(e.cabecera), id);
  }

  const cobran = new Set<string>(ESTADOS_QUE_COBRAN);
  const mapa = new Map<string, EmpleadoMatriz>();
  for (const e of empleados) {
    mapa.set(e.codigo.trim().toLowerCase(), {
      id: e.id, codigo: e.codigo, nombre: nombreCompleto(e), partes: partesDelNombre(e), sucursalId: e.sucursalId, departamentoId: e.departamentoId,
      tipoPlanilla: e.tipoPlanilla, cobra: cobran.has(e.estado), aplicaRap: e.aplicaRap,
    });
  }

  const ids = empleados.map((e) => e.id);
  const [deducciones, planillas, baseRap, horas, diasFijados, corregidos] = await Promise.all([
    cargarDeduccionesDelPeriodo(db, ids, tipos.map((t) => t.id), periodo),
    cargarPlanillasDelPeriodo(db, ids, periodo),
    cargarContextoBaseRap(db, ids, periodo),
    cargarHorasDelPeriodo(db, ids, periodo),
    cargarDiasFijados(db, ids, periodo.desde, periodo.hasta),
    db.horasExtraPeriodo.findMany({
      where: { origen: ORIGEN_CORREGIDO, fechaInicio: fecha(periodo.desde), fechaFin: { in: finesEquivalentes(periodo.desde, periodo.hasta).map(fecha) } },
      select: { empleadoId: true },
    }),
  ]);
  const registrosCorregidos = new Set(corregidos.map((c) => c.empleadoId));
  const dias: DiasDelPeriodo = { fijados: diasFijados, porOmision: new Map(empleados.map((e) => [e.id, diasPorOmision(e, periodo)])) };
  return { periodo, tipos, equivalencias, noImportables, empleados: mapa, estados: estadosDelPeriodo(deducciones, periodo), planillas, baseRap, horas, dias, registrosCorregidos };
}

// ─── COLUMNAS RECORDADAS ─────────────────────────────────────────────────────
//
// «Ret. Plan Pensiones» no se parece a «AFP Atlántida»: quien importa la asigna una
// vez y queda recordada para las quincenas siguientes. Se guarda en
// ConfiguracionSistema, sin tablas nuevas.

export const CLAVE_EQUIVALENCIAS = "DEDUCCIONES_COLUMNAS";
const MAX_EQUIVALENCIAS = 300;

export interface Equivalencia {
  /** El encabezado tal como viene en el archivo. Se compara normalizado. */
  cabecera: string;
  /** Código del tipo de deducción. */
  codigo: string;
}

export async function leerEquivalencias(db: PrismaClient | Prisma.TransactionClient): Promise<Equivalencia[]> {
  const fila = await db.configuracionSistema.findUnique({ where: { clave: CLAVE_EQUIVALENCIAS }, select: { valor: true } });
  if (!fila) return [];
  try {
    const lista: unknown = JSON.parse(fila.valor);
    if (!Array.isArray(lista)) return [];
    return lista.filter((e): e is Equivalencia => typeof e?.cabecera === "string" && typeof e?.codigo === "string");
  } catch {
    // Un valor dañado no debe impedir importar: simplemente no hay columnas recordadas.
    return [];
  }
}

/** Agrega (o cambia) y quita columnas recordadas. Pura. */
export function combinarEquivalencias(actuales: readonly Equivalencia[], agregar: readonly Equivalencia[], quitar: readonly string[]): Equivalencia[] {
  const porClave = new Map(actuales.map((e) => [normalizarCabecera(e.cabecera), e]));
  for (const c of quitar) porClave.delete(normalizarCabecera(c));
  for (const e of agregar) {
    const clave = normalizarCabecera(e.cabecera);
    if (clave) porClave.set(clave, { cabecera: e.cabecera.trim(), codigo: e.codigo });
  }
  return [...porClave.values()].slice(-MAX_EQUIVALENCIAS);
}

export async function guardarEquivalencias(db: PrismaClient | Prisma.TransactionClient, lista: readonly Equivalencia[]): Promise<void> {
  const valor = JSON.stringify(lista);
  await db.configuracionSistema.upsert({
    where: { clave: CLAVE_EQUIVALENCIAS },
    update: { valor },
    create: { clave: CLAVE_EQUIVALENCIAS, valor, descripcion: "Columnas de planilla asignadas a un tipo de deducción al importar montos del período" },
  });
}

const PESO_ESTADO: Record<PlanillaDelPeriodo["estado"], number> = { BORRADOR: 1, CALCULADA: 2, APROBADA: 3, PAGADA: 4 };

/** Por empleado, la planilla más avanzada que cruza el período (sin contar las anuladas). */
export async function cargarPlanillasDelPeriodo(
  db: PrismaClient | Prisma.TransactionClient,
  empleadoIds: readonly string[],
  periodo: Pick<PeriodoPlanilla, "desde" | "hasta">
): Promise<Map<string, PlanillaDelPeriodo>> {
  const lineas = await db.planillaDetalle.findMany({
    where: {
      empleadoId: { in: [...empleadoIds] },
      // La de comisiones no descuenta estas deducciones: no cierra el período de nadie.
      planilla: { clase: "ORDINARIA", estado: { not: "ANULADA" }, fechaInicio: { lte: fecha(periodo.hasta) }, fechaFin: { gte: fecha(periodo.desde) } },
    },
    select: { empleadoId: true, planilla: { select: { estado: true } } },
  });
  const salida = new Map<string, PlanillaDelPeriodo>();
  for (const l of lineas) {
    const estado = l.planilla.estado as PlanillaDelPeriodo["estado"];
    const actual = salida.get(l.empleadoId);
    if (!actual || PESO_ESTADO[estado] > PESO_ESTADO[actual.estado]) salida.set(l.empleadoId, { estado });
  }
  return salida;
}

// ─── APLICACIÓN ──────────────────────────────────────────────────────────────

/** Así se distingue en la observación lo que se puso a mano de lo que trajo un archivo. */
const CORREGIDO = "(corregido)";

export function observacionMontoPeriodo(
  periodo: Pick<PeriodoPlanilla, "desde" | "hasta">,
  { corregido = false, enLugarDeCuota = false }: { corregido?: boolean; enLugarDeCuota?: boolean } = {},
): string {
  return `${MARCA_MONTO_PERIODO} ${rangoPeriodo(periodo.desde, periodo.hasta)} ${corregido ? CORREGIDO : "(importado)"}${enLugarDeCuota ? `, ${MARCA_EN_LUGAR_DE_CUOTA}` : ""}`;
}

/** De dónde vienen los cambios: un archivo (por omisión) o «Corregir a un empleado». */
export interface OpcionesAplicar {
  corregido?: boolean;
}

/** Nada se escribe si, mientras se revisaba, la planilla de alguno dejó de estar en borrador. */
async function exigirAbierta(tx: Prisma.TransactionClient, empleadoIds: readonly string[], periodo: Pick<PeriodoPlanilla, "desde" | "hasta">, o: OpcionesAplicar): Promise<void> {
  const planillas = await cargarPlanillasDelPeriodo(tx, empleadoIds, periodo);
  const cerrada = [...planillas.values()].find((p) => !admiteCambios(p));
  if (cerrada) throw new ErrorMontos(`Mientras revisaba, una planilla de este período quedó ${ESTADO_PLANILLA[cerrada.estado]}. ${o.corregido ? "No se guardó nada." : "Vuelva a subir el archivo."}`);
}

export interface ResultadoAplicacionMontos {
  creados: number;
  actualizados: number;
  quitados: number;
  ids: string[];
}

/**
 * Escribe las operaciones. No depende de los identificadores que vio la validación:
 * busca el monto del período de esas fechas al escribir, de modo que dos personas
 * importando a la vez no lo duplican. Quitar lo desactiva: queda el rastro.
 */
export async function aplicarMontos(
  tx: Prisma.TransactionClient,
  operaciones: readonly OperacionMonto[],
  periodo: Pick<PeriodoPlanilla, "desde" | "hasta">,
  opciones: OpcionesAplicar = {}
): Promise<ResultadoAplicacionMontos> {
  const empleadoIds = [...new Set(operaciones.map((o) => o.empleadoId))];
  await exigirAbierta(tx, empleadoIds, periodo, opciones);

  const existentes = await tx.deduccionEmpleado.findMany({
    where: {
      empleadoId: { in: empleadoIds },
      activo: true,
      fechaInicio: fecha(periodo.desde),
      fechaFin: { in: finesEquivalentes(periodo.desde, periodo.hasta).map(fecha) },
      observacion: { startsWith: MARCA_MONTO_PERIODO },
    },
    select: { id: true, empleadoId: true, tipoDeduccionId: true },
    // Del más nuevo al más viejo: en el mapa queda el primero que se creó, el mismo que muestra la revisión.
    orderBy: { createdAt: "desc" },
  });
  const porClave = new Map(existentes.map((d) => [`${d.empleadoId}|${d.tipoDeduccionId}`, d.id]));

  const r: ResultadoAplicacionMontos = { creados: 0, actualizados: 0, quitados: 0, ids: [] };
  for (const o of operaciones) {
    // También al actualizar: un archivo que cambia lo corregido a mano deja de decir «corregido».
    const observacion = observacionMontoPeriodo(periodo, { corregido: opciones.corregido, enLugarDeCuota: o.enLugarDeCuota });
    const id = porClave.get(`${o.empleadoId}|${o.tipoDeduccionId}`);
    if (o.accion === "QUITAR") {
      if (!id) continue;
      await tx.deduccionEmpleado.update({ where: { id }, data: { activo: false, observacion: `${observacion}, quitado` } });
      r.quitados++;
      r.ids.push(id);
    } else if (id) {
      await tx.deduccionEmpleado.update({ where: { id }, data: { monto: o.monto, observacion } });
      r.actualizados++;
      r.ids.push(id);
    } else {
      const creada = await tx.deduccionEmpleado.create({
        data: {
          empleadoId: o.empleadoId, tipoDeduccionId: o.tipoDeduccionId, monto: o.monto,
          // Sin saldo ni cuotas, con fecha final: se cobra en la planilla del período y en ninguna otra.
          saldo: null, cuotasMeses: null,
          fechaInicio: fecha(periodo.desde), fechaFin: fecha(periodo.hasta),
          activo: true, observacion,
        },
        select: { id: true },
      });
      porClave.set(`${o.empleadoId}|${o.tipoDeduccionId}`, creada.id);
      r.creados++;
      r.ids.push(creada.id);
    }
  }
  return r;
}

/** Un motivo que se le puede mostrar a quien importa. */
export class ErrorMontos extends Error {}

/**
 * Escribe las bases del RAP. Vuelve a mirar las planillas del mes al escribir: si
 * mientras se revisaba una quedó aprobada, no se toca nada.
 */
export async function aplicarBasesRap(
  tx: Prisma.TransactionClient,
  operaciones: readonly OperacionBaseRap[]
): Promise<ResultadoAplicacionMontos> {
  const r: ResultadoAplicacionMontos = { creados: 0, actualizados: 0, quitados: 0, ids: [] };
  for (const mes of new Set(operaciones.map((o) => o.mes))) {
    const delMes = operaciones.filter((o) => o.mes === mes);
    const rango = rangoMes(mes);
    const planillas = await cargarPlanillasDelPeriodo(tx, delMes.map((o) => o.empleadoId), { desde: dia(rango.desde), hasta: dia(rango.hasta) });
    const cerrada = [...planillas.values()].find((p) => !admiteCambios(p));
    if (cerrada) throw new ErrorMontos(`Mientras revisaba, una planilla de ${nombreMes(mes)} quedó ${ESTADO_PLANILLA[cerrada.estado]}. Vuelva a subir el archivo.`);

    const { anio, mes: m } = partesMes(mes);
    for (const o of delMes) {
      const clave = { empleadoId_anio_mes: { empleadoId: o.empleadoId, anio, mes: m } };
      if (o.accion === "QUITAR") {
        const borradas = await tx.baseRapMes.deleteMany({ where: { empleadoId: o.empleadoId, anio, mes: m } });
        if (borradas.count) r.quitados++;
        continue;
      }
      const existe = await tx.baseRapMes.findUnique({ where: clave, select: { id: true } });
      const fila = await tx.baseRapMes.upsert({
        where: clave,
        update: { base: o.base, origen: "IMPORTACION" },
        create: { empleadoId: o.empleadoId, anio, mes: m, base: o.base, origen: "IMPORTACION" },
        select: { id: true },
      });
      if (existe) r.actualizados++;
      else r.creados++;
      r.ids.push(fila.id);
    }
  }
  return r;
}

/**
 * El registro de horas y días de una persona en el período, aunque se haya escrito hasta el
 * otro último día (30 o 31): se corrige ése en vez de dejar dos. Con dos de antes, el último
 * escrito, que es el que lee la planilla.
 */
const buscarRegistro = (tx: Prisma.TransactionClient, empleadoId: string, periodo: Pick<PeriodoPlanilla, "desde" | "hasta">) =>
  tx.horasExtraPeriodo.findFirst({
    where: registroDelPeriodo(empleadoId, periodo.desde, periodo.hasta),
    orderBy: { updatedAt: "desc" },
    select: { id: true, diurnas: true, mixtas: true, nocturnas: true, feriado: true, diasTrabajados: true },
  });

/** El `origen` de las horas y los días escritos a mano en «Corregir a un empleado». */
const ORIGEN_CORREGIDO = "MANUAL";

/** Corrige el registro que ya hay o crea el del período. Dos importaciones a la vez no lo duplican. */
async function escribirRegistro(
  tx: Prisma.TransactionClient,
  existe: { id: string } | null,
  empleadoId: string,
  periodo: Pick<PeriodoPlanilla, "desde" | "hasta">,
  valores: Partial<Record<ClaveRecargo | "diasTrabajados", string | null>>,
  opciones: OpcionesAplicar,
): Promise<{ id: string }> {
  const datos = { ...valores, origen: opciones.corregido ? ORIGEN_CORREGIDO : "IMPORTACION" };
  if (existe) return tx.horasExtraPeriodo.update({ where: { id: existe.id }, data: datos, select: { id: true } });
  const claves = { empleadoId, fechaInicio: fecha(periodo.desde), fechaFin: fecha(periodo.hasta) };
  return tx.horasExtraPeriodo.upsert({ where: { empleadoId_fechaInicio_fechaFin: claves }, update: datos, create: { ...claves, ...datos }, select: { id: true } });
}

/**
 * Escribe las horas extra del período. Cada operación cambia sólo sus recargos; si los
 * cuatro quedan sin fijar, el registro se borra y la planilla vuelve a los marcajes.
 */
export async function aplicarHorasExtra(
  tx: Prisma.TransactionClient,
  operaciones: readonly OperacionHorasExtra[],
  periodo: Pick<PeriodoPlanilla, "desde" | "hasta">,
  opciones: OpcionesAplicar = {}
): Promise<ResultadoAplicacionMontos> {
  await exigirAbierta(tx, operaciones.map((o) => o.empleadoId), periodo, opciones);

  const r: ResultadoAplicacionMontos = { creados: 0, actualizados: 0, quitados: 0, ids: [] };
  for (const o of operaciones) {
    const existe = await buscarRegistro(tx, o.empleadoId, periodo);
    const valores: Record<ClaveRecargo, string | null> = {
      diurnas: existe?.diurnas?.toFixed(2) ?? null, mixtas: existe?.mixtas?.toFixed(2) ?? null,
      nocturnas: existe?.nocturnas?.toFixed(2) ?? null, feriado: existe?.feriado?.toFixed(2) ?? null,
    };
    for (const rc of RECARGOS) if (rc.clave in o.horas) valores[rc.clave] = o.horas[rc.clave] ?? null;
    // Sin horas ni días fijados, el registro sobra: la planilla vuelve a los marcajes.
    if (RECARGOS.every((rc) => valores[rc.clave] === null) && (existe?.diasTrabajados ?? null) === null) {
      if (existe) {
        await tx.horasExtraPeriodo.delete({ where: { id: existe.id } });
        r.quitados++;
        r.ids.push(existe.id);
      }
      continue;
    }
    const fila = await escribirRegistro(tx, existe, o.empleadoId, periodo, valores, opciones);
    if (existe) r.actualizados++;
    else r.creados++;
    r.ids.push(fila.id);
  }
  return r;
}

/**
 * Escribe los días trabajados del período. Si el registro queda sin días ni horas extra
 * fijadas, se borra: la planilla vuelve a pagar el período completo (o lo del reloj).
 */
export async function aplicarDiasTrabajados(
  tx: Prisma.TransactionClient,
  operaciones: readonly OperacionDiasTrabajados[],
  periodo: Pick<PeriodoPlanilla, "desde" | "hasta">,
  opciones: OpcionesAplicar = {}
): Promise<ResultadoAplicacionMontos> {
  await exigirAbierta(tx, operaciones.map((o) => o.empleadoId), periodo, opciones);

  const r: ResultadoAplicacionMontos = { creados: 0, actualizados: 0, quitados: 0, ids: [] };
  for (const o of operaciones) {
    const existe = await buscarRegistro(tx, o.empleadoId, periodo);
    if (o.accion === "QUITAR" || o.dias === null) {
      if (!existe || existe.diasTrabajados === null) continue;
      const sinHoras = RECARGOS.every((rc) => existe[rc.clave] === null);
      if (sinHoras) await tx.horasExtraPeriodo.delete({ where: { id: existe.id } });
      else await tx.horasExtraPeriodo.update({ where: { id: existe.id }, data: { diasTrabajados: null } });
      r.quitados++;
      r.ids.push(existe.id);
      continue;
    }
    const fila = await escribirRegistro(tx, existe, o.empleadoId, periodo, { diasTrabajados: o.dias }, opciones);
    if (existe?.diasTrabajados != null) r.actualizados++;
    else r.creados++;
    r.ids.push(fila.id);
  }
  return r;
}

// ─── EXPORTACIÓN ─────────────────────────────────────────────────────────────

export interface EmpleadoExportable {
  id: string;
  codigo: string;
  nombre: string;
  departamento: string;
}

/**
 * Filas del archivo, en el orden de las columnas. Las columnas con algún monto van
 * primero: con veinte tipos de deducción, las que se usan no quedan al final de la hoja.
 */
/** La columna de los días trabajados en el archivo de montos del período. */
export function columnaDias(tipo: PeriodoPlanilla["tipo"]): ColumnaCsv {
  return {
    clave: CLAVE_DIAS_COLUMNA,
    etiqueta: ETIQUETA_DIAS,
    descripcion: `Los días que trabajó en el período, de 0 a ${diasDelTipo(tipo)}. Viene con sus días con derecho a salario; si escribe menos, la diferencia se descuenta a salario diario. Vacía: no cambia.`,
    formato: "monto",
    ejemplo: String(diasDelTipo(tipo)),
  };
}

export function armarMatriz(
  empleados: readonly EmpleadoExportable[],
  tipos: readonly TipoColumna[],
  estados: Map<string, EstadoCelda>,
  baseRap: ContextoBaseRap | null = null,
  /** Con la columna de días trabajados: lo que dirá la celda de cada empleado. */
  dias: { tipo: PeriodoPlanilla["tipo"]; valor: (empleadoId: string) => number | null } | null = null,
  /** `${empleadoId}|${tipoId}` de los montos traídos de un período anterior (`montos-anteriores.ts`). */
  traidos: ReadonlySet<string> | null = null
): {
  columnas: ColumnaCsv[]; filas: string[][]; total: Money; exportado: Array<{ codigo: string; columna: string; valor: number; traida?: boolean }>;
  /** `${fila}|${columna}` de las celdas traídas, desde cero: van con otro fondo. */
  resaltadas: Set<string>;
} {
  const montos = empleados.map((e) => tipos.map((t) => {
    const estado = estados.get(`${e.id}|${t.id}`);
    return estado ? totalDeCelda(estado) : CERO;
  }));
  const usados = tipos.map((_, j) => montos.some((fila) => !fila[j].isZero()));
  // El ISR y el RAP (en manual) van siempre primero: no son un descuento más.
  const deLey = (t: TipoColumna) => (esIsr(t) ? 2 : esRap(t) ? 1 : 0);
  const orden = tipos.map((_, j) => j).sort((a, b) =>
    deLey(tipos[b]) - deLey(tipos[a]) || Number(usados[b]) - Number(usados[a]) || a - b);
  const [codigo, nombre, departamento, ...deTipos] = columnasMatriz(orden.map((j) => tipos[j]));
  // Los días y la base del RAP van justo después de los datos del empleado: no son deducciones.
  const columnas = [codigo, nombre, departamento, ...(dias ? [columnaDias(dias.tipo)] : []), ...(baseRap ? [columnaBaseRap(baseRap.mes)] : []), ...deTipos];
  const filas = empleados.map((e, i) => [
    e.codigo, e.nombre, e.departamento,
    ...(dias ? [dias.valor(e.id)?.toFixed(2) ?? ""] : []),
    ...(baseRap ? [valorBaseRap(baseRap, e.id)?.toFixed(2) ?? ""] : []),
    ...orden.map((j) => (montos[i][j].isZero() ? "" : montos[i][j].toFixed(2))),
  ]);
  // Lo que trae cada celda: al subirlo, un monto (o los días) que venía y llega vacío se borró a propósito.
  const exportado = empleados.flatMap((e, i) => [
    ...(dias && dias.valor(e.id) !== null ? [{ codigo: e.codigo, columna: CODIGO_DIAS, valor: dias.valor(e.id)! }] : []),
    ...orden.filter((j) => !montos[i][j].isZero()).map((j) => ({
      codigo: e.codigo, columna: tipos[j].codigo, valor: Number(montos[i][j].toFixed(2)), ...(traidos?.has(`${e.id}|${tipos[j].id}`) ? { traida: true } : {}),
    })),
  ]);
  const antes = columnas.length - deTipos.length;
  const resaltadas = new Set(!traidos ? [] : empleados.flatMap((e, i) =>
    orden.flatMap((j, k) => (traidos.has(`${e.id}|${tipos[j].id}`) && !montos[i][j].isZero() ? [`${i}|${antes + k}`] : []))));
  // El total es de deducciones: la base no suma.
  return { columnas, filas, total: sumar(...montos.flat()), exportado, resaltadas };
}

/** Lo que dicen las instrucciones de la columna de la retención RAP (también el formato de captura). */
export const NOTA_RAP_MANUAL =
  "«Retención RAP»: el RAP está en manual (Parámetros de ley), así que la planilla le retiene al trabajador lo que diga esta columna en vez de calcularlo; el aporte del patrono y la Reserva Laboral se siguen calculando. Vacía, no cambia; 0, no se retiene en el período. A quien no tenga nada no se le retiene RAP, y tampoco a quien tenga «Deducir RAP» apagado en su ficha.";

/** Lo que dicen las instrucciones de la columna de días trabajados (también el formato de captura). */
export function notasDias(tipo: PeriodoPlanilla["tipo"]): string[] {
  const tope = diasDelTipo(tipo);
  return [
    `«Días trabajados»: los días que trabajó cada empleado en el período, de 0 a ${tope} (la ${tipo === "MENSUAL" ? "planilla mensual cuenta 30 días aunque el mes tenga 31" : tipo === "QUINCENAL" ? "quincena cuenta 15 días aunque tenga 16" : "semana cuenta 7"}). Vienen con los días con derecho a salario de cada quien: ${tope}, o menos si entró o salió en el período.`,
    "Si escribe menos, los días que faltan se descuentan en la planilla a salario diario, en la columna de ausencias; mientras haya días escritos, las faltas del reloj de ese empleado no cuentan en este período. Las vacaciones, los feriados y los permisos con goce cuentan como trabajados. Los días de incapacidad registrados en el sistema se descuentan aparte: puede contarlos o no, no se descuentan dos veces. Medio día: 0.5.",
  ];
}

/** Las notas de la hoja «Instrucciones». */
export function notasMatriz(periodo: PeriodoPlanilla, baseRap: ContextoBaseRap | null = null, conIsr = false, conRap = false, conDias = false): string[] {
  const delIsr = conIsr
    ? [`«${ETIQUETA_ISR}»: el ISR está en manual (Parámetros de ley), así que la planilla retiene lo que diga esta columna en vez de calcularlo. Viene con la retención fija de la ficha, si la hay. Vacía, no cambia; 0, no se retiene en el período. A quien no tenga nada no se le retiene ISR.`]
    : [];
  const delRap = conRap ? [NOTA_RAP_MANUAL] : [];
  const deDias = conDias ? notasDias(periodo.tipo) : [];
  const deLaBase = baseRap
    ? [
        `«${ETIQUETA_BASE_RAP}» NO es una deducción: es lo devengado en ${nombreMes(mesAnterior(baseRap.mes))} (salario ordinario y comisiones), sobre lo que se calculan el RAP del trabajador, el del patrono y la Reserva Laboral que se descuentan en ${nombreMes(baseRap.mes)}. Vale para todas las planillas de ese mes.`,
        baseRap.regla === "TRANSICION"
          ? `${nombreMes(baseRap.mes)} es el primer mes a mes vencido: sólo se descuenta RAP a quien tenga base escrita aquí.`
          : `Viene con el salario de las planillas confirmadas de ${nombreMes(mesAnterior(baseRap.mes))}. Súmele las comisiones o corríjala; vacía en una fila con montos, se usa la del sistema; 0, no se descuenta RAP ese mes.`,
      ]
    : [];
  return [
    `Deducciones ${frasePeriodo(periodo, "de")} (planilla ${periodo.tipo.toLowerCase()}, ${rangoPeriodo(periodo.desde, periodo.hasta)}).`,
    "Vienen todos los empleados activos de la planilla. Cada celda es lo que se descuenta de ese tipo al empleado en el período.",
    "Para no cobrar un tipo en este período, borre su monto o escriba 0. Una celda o una fila que ya venía vacía no cambia nada. El libro recuerda lo que traía cada celda: súbalo como .xlsx (guardado como CSV, una celda vacía ya no quita nada y hay que escribir 0).",
    ...deDias,
    ...deLaBase,
    ...delIsr,
    ...delRap,
    "Para cambiar montos, edítelos aquí y vuelva a importar el archivo en Deducciones → Importar → Montos del período, eligiendo el mismo período. Lo que no cambie no se toca, y reimportar corrige en lugar de duplicar.",
    "Si el empleado tiene una deducción de cada planilla, su monto ya está en la celda: escribir otro la reemplaza sólo en este período, sin cambiar la deducción.",
    "Las cuotas de préstamos y los descuentos a plazo también están incluidos y siguen su curso: el monto no puede ser menor que ellos.",
    "No cambie los nombres de las columnas. Se puede borrar una columna entera: ese tipo no se toca.",
  ];
}
