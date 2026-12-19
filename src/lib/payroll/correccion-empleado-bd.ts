/**
 * «Corregir a un empleado» (pedido de Edbin, 2026-12-19): cuando la plantilla trae mal la
 * deducción de alguien, se elige a la persona y se corrige dentro del sistema, o se deja en
 * cero, sin volver a subir el Excel. También sus días trabajados y sus horas extra, que
 * vienen en el mismo formato.
 *
 * NO ES OTRA FORMA DE GUARDAR: escribe lo mismo que la importación, con las mismas reglas
 * (`decidirCelda`, `decidirDias`, `decidirHoras`, `aplicar…`). Un monto corregido es un
 * «monto del período»: vale sólo entre esas fechas, la deducción de cada planilla vuelve
 * sola en la siguiente, y exportar el formato después trae ya lo corregido.
 *
 * Lo único que un archivo no hace: cobrar menos que la cuota de un préstamo, o no cobrarla
 * (`corrigeLaCuota`). El saldo no se pierde: baja sólo lo que se cobró.
 */

import type { PrismaClient } from "@prisma/client";
import {
  CLASE_DIAS_TRABAJADOS, CLASE_HORAS_EXTRA, CLASE_MONTO_PERIODO, MONTO_MAXIMO,
  aplicarDiasTrabajados, aplicarHorasExtra, aplicarMontos, cargarTiposMatriz, decidirCelda, estadosDelPeriodo, totalDeCelda,
  type EstadoCelda, type OperacionDiasTrabajados, type OperacionHorasExtra, type OperacionMonto, type TipoColumna,
} from "@/lib/importacion/montos-periodo";
import { nombresEnOrden } from "@/lib/deducciones/orden-columnas";
import { leerMonto } from "@/lib/formato/monto-texto";
import { formatCurrency, hoyHN, nombreCompleto } from "@/lib/utils";
import { nombreDelMes, puedeReabrirPagada } from "./adaptacion";
import { cargarAdaptacion } from "./adaptacion-bd";
import { rebajarAusencias } from "./ausencias-rebajadas";
import { CODIGO_ISR_FIJO, CODIGO_RAP_FIJO, esCadaPlanilla, esMontoDelPeriodo, estaLiquidada } from "./deducciones";
import { decidirDias, diasPorOmision, textoDias } from "./dias-trabajados";
import { ESTADOS_QUE_COBRAN } from "./elegibles";
import { HORAS_MAXIMAS_PERIODO, RECARGOS, SIN_HORAS, decidirHoras, textoHoras, type ClaveRecargo } from "./horas-extra-periodo";
import { cargarDiasFijados, cargarHorasDelPeriodo } from "./horas-extra-periodo-bd";
import { CERO, money, sumarPor } from "./money";
import { etiquetaPeriodo, finesEquivalentes, periodoQueContiene, periodosSugeridos, rangoPeriodo, type PeriodoPlanilla } from "./periodos-planilla";
import { isrEsManual } from "./isr-personalizado-bd";
import { rapEsManual } from "./rap-manual-bd";

const dia = (d: Date) => d.toISOString().slice(0, 10);
const fecha = (s: string) => new Date(`${s}T00:00:00.000Z`);

/** Una deducción de la persona en el período, como se ve y se corrige. Montos «1234.50». */
export interface RenglonCorreccion {
  tipoId: string;
  nombre: string;
  codigo: string;
  /** Lo que se descuenta hoy en el período. */
  hoy: string;
  /** De dónde sale lo de hoy. */
  origen: "ARCHIVO" | "CORREGIDO" | "FIJA" | "CUOTA" | null;
  /** Lo que se cobra en cada planilla si no se corrige; `null`, nada. */
  cadaPlanilla: string | null;
  /** La cuota de préstamo (o descuento a plazo) que toca en el período. */
  cuota: string | null;
  /** Lo que se debe de esos préstamos. `null`: sin saldo registrado. */
  saldo: string | null;
}

export interface PeriodoElegible extends PeriodoPlanilla {
  etiqueta: string;
  /** La planilla donde ya está la persona en ese período. */
  planilla: { id: string; estado: string } | null;
}

export interface FichaCorreccion {
  empleado: { id: string; codigo: string; nombre: string };
  periodo: PeriodoElegible;
  /** Otros períodos que se pueden elegir (sus planillas y los cercanos a hoy). */
  periodos: PeriodoElegible[];
  /** Por qué no se puede corregir aquí; `null`, sí se puede. */
  bloqueo: string | null;
  renglones: RenglonCorreccion[];
  /** Los demás tipos, para agregar una deducción que falta. */
  otrosTipos: Array<{ tipoId: string; nombre: string; codigo: string }>;
  dias: { hoy: number; maximo: number };
  /** `reloj`: lo que suman los marcajes. */
  horas: Array<{ clave: ClaveRecargo; porcentaje: number; hoy: number; reloj: number }>;
  /** Cómo está hoy su línea en la planilla, si ya tiene. */
  linea: LineaCorreccion | null;
}

export interface LineaCorreccion {
  bruto: string;
  deducciones: string;
  neto: string;
  /** Las que calcula el sistema: no se corrigen aquí. */
  deLey: Array<{ nombre: string; monto: string }>;
}

/** Con qué se pide la ficha: la planilla abierta, unas fechas, o nada (la planilla en borrador de la persona). */
export interface PedidoCorreccion {
  empleadoId: string;
  planillaId?: string | null;
  periodo?: PeriodoPlanilla | null;
}

/** Un motivo que se le puede mostrar a quien corrige. */
export class ErrorCorreccion extends Error {
  constructor(mensaje: string, readonly status = 409, readonly campos?: Record<string, string>) {
    super(mensaje);
  }
}

/** Por qué la planilla de esa persona no admite correcciones, y qué hacer. Pura. */
export function bloqueoPorEstado(estado: string, reabribleEnAdaptacion: string | null): string | null {
  if (estado === "BORRADOR") return null;
  if (estado === "CALCULADA") return "La planilla de este período ya está confirmada. Ábrala, pulse «Volver a borrador» y corrija a la persona ahí.";
  if (estado === "APROBADA") return "La planilla de este período ya está aprobada. Para corregirla hay que abrirla, pulsar «Reabrir planilla» y después «Volver a borrador».";
  if (reabribleEnAdaptacion) return `La planilla de este período ya está pagada. Es del período de adaptación (${reabribleEnAdaptacion}): ábrala, pulse «Reabrir para corregir» y corrija a la persona ahí.`;
  return "La planilla de este período ya está pagada: sus deducciones no se cambian.";
}

async function cargarInterno(db: PrismaClient, pedido: PedidoCorreccion) {
  const emp = await db.empleado.findUnique({
    where: { id: pedido.empleadoId },
    select: {
      id: true, codigo: true, primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true,
      tipoPlanilla: true, estado: true, aplicaRap: true, fechaIngreso: true, fechaSalida: true,
    },
  });
  if (!emp) throw new ErrorCorreccion("Empleado no encontrado.", 404);

  // Las planillas donde ya está la persona: con ellas se sabe qué período corregir.
  const lineas = await db.planillaDetalle.findMany({
    where: { empleadoId: emp.id, planilla: { clase: "ORDINARIA", estado: { not: "ANULADA" } } },
    include: { planilla: { select: { id: true, estado: true, tipo: true, fechaInicio: true, fechaFin: true } } },
    orderBy: { planilla: { fechaInicio: "desc" } },
    take: 12,
  });
  const hoy = dia(hoyHN());
  const dePlanilla = (l: (typeof lineas)[number]): PeriodoElegible => {
    const p: PeriodoPlanilla = { tipo: l.planilla.tipo, desde: dia(l.planilla.fechaInicio), hasta: dia(l.planilla.fechaFin) };
    return { ...p, etiqueta: etiquetaPeriodo(p), planilla: { id: l.planilla.id, estado: l.planilla.estado } };
  };
  const conPlanilla = lineas.map(dePlanilla);
  const libre = (p: PeriodoPlanilla): PeriodoElegible => ({ ...p, etiqueta: etiquetaPeriodo(p), planilla: null });
  const esElMismo = (a: PeriodoPlanilla, b: PeriodoPlanilla) => a.desde === b.desde && finesEquivalentes(a.desde, a.hasta).includes(b.hasta);
  const seCruzan = (a: PeriodoPlanilla, b: PeriodoPlanilla) => a.desde <= b.hasta && b.desde <= a.hasta;

  let periodo: PeriodoElegible;
  let bloqueo: string | null = null;
  if (pedido.planillaId) {
    const p = conPlanilla.find((x) => x.planilla!.id === pedido.planillaId);
    if (!p) throw new ErrorCorreccion("Esta persona no está en esa planilla.", 404);
    periodo = p;
  } else if (pedido.periodo) {
    const pedidoLibre = pedido.periodo;
    periodo = conPlanilla.find((p) => esElMismo(p, pedidoLibre)) ?? libre(pedidoLibre);
    const cruza = periodo.planilla ? undefined : conPlanilla.find((p) => seCruzan(p, pedidoLibre));
    // Con otras fechas el monto no sería el de esa planilla: se corrige desde su período.
    if (cruza) bloqueo = `Esta persona ya está en una planilla ${rangoPeriodo(cruza.desde, cruza.hasta)}, con otras fechas. Elija ese período para corregirla.`;
  } else {
    periodo = conPlanilla.find((p) => p.planilla!.estado === "BORRADOR") ?? (() => {
      const actual = periodoQueContiene(emp.tipoPlanilla, hoy);
      return conPlanilla.find((p) => esElMismo(p, actual)) ?? libre(actual);
    })();
  }

  const linea = lineas.find((l) => l.planilla.id === periodo.planilla?.id) ?? null;
  if (linea && !bloqueo) {
    const adaptacion = linea.planilla.estado === "PAGADA" ? await cargarAdaptacion(db) : null;
    const reabrible = adaptacion && puedeReabrirPagada(linea.planilla, adaptacion, hoyHN()).ok ? nombreDelMes(adaptacion.mes) : null;
    bloqueo = bloqueoPorEstado(linea.planilla.estado, reabrible);
  }
  if (!linea && !bloqueo && !(ESTADOS_QUE_COBRAN as readonly string[]).includes(emp.estado)) {
    bloqueo = "Esta persona no está activa y no está en ninguna planilla de este período.";
  }

  const [isrManual, rapManual] = await Promise.all([isrEsManual(db), rapEsManual(db)]);
  const [tiposMatriz, deducciones, orden, horasBd, diasFijados] = await Promise.all([
    cargarTiposMatriz(db, { isrManual, rapManual }),
    db.deduccionEmpleado.findMany({
      where: {
        empleadoId: emp.id, activo: true, fechaInicio: { lte: fecha(periodo.hasta) },
        OR: [{ fechaFin: null }, { fechaFin: { gte: fecha(periodo.desde) } }],
        tipoDeduccion: { esLegal: false },
      },
      include: { tipoDeduccion: { select: { id: true, codigo: true, nombre: true } } },
      orderBy: { createdAt: "asc" },
    }),
    nombresEnOrden(db),
    cargarHorasDelPeriodo(db, [emp.id], periodo),
    cargarDiasFijados(db, [emp.id], periodo.desde, periodo.hasta),
  ]);

  // Con el ISR (o el RAP) en automático, su retención fija no se corrige por período: es de ley.
  const deLey = new Set([...(isrManual ? [] : [CODIGO_ISR_FIJO]), ...(rapManual && emp.aplicaRap ? [] : [CODIGO_RAP_FIJO])]);
  const tipos = new Map<string, TipoColumna>(tiposMatriz.filter((t) => !deLey.has(t.codigo)).map((t) => [t.id, t]));
  // Un tipo desactivado no está en las listas, pero lo ya asignado se sigue cobrando: también se corrige.
  for (const d of deducciones) if (!deLey.has(d.tipoDeduccion.codigo) && !tipos.has(d.tipoDeduccionId)) tipos.set(d.tipoDeduccionId, d.tipoDeduccion);
  const estados = estadosDelPeriodo(deducciones, periodo);

  return {
    emp, periodo, conPlanilla, bloqueo, linea, tipos, estados, deducciones, orden, hoy,
    horas: { fijadas: horasBd.fijadas.get(emp.id) ?? null, reloj: horasBd.marcajes.get(emp.id) ?? SIN_HORAS },
    dias: { fijado: diasFijados.get(emp.id) ?? null, porOmision: diasPorOmision(emp, periodo) },
    isrManual, rapManual, libre, seCruzan,
  };
}

type Interno = Awaited<ReturnType<typeof cargarInterno>>;

export function resumenDeLinea(l: NonNullable<Interno["linea"]>, modos: { isrManual: boolean; rapManual: boolean }): LineaCorreccion {
  const r = rebajarAusencias(l);
  const ley = [
    { nombre: "IHSS", monto: l.ihssEmpleado }, ...(modos.rapManual ? [] : [{ nombre: "RAP", monto: l.rapEmpleado }]),
    ...(modos.isrManual ? [] : [{ nombre: "ISR", monto: l.isr }]), { nombre: "Impuesto vecinal", monto: l.impuestoVecinal },
    { nombre: "Incapacidad", monto: l.incapacidad },
  ];
  return {
    bruto: r.bruto.toFixed(2), deducciones: r.deducciones.toFixed(2), neto: money(l.salarioNeto).toFixed(2),
    deLey: ley.filter((x) => !money(x.monto).isZero()).map((x) => ({ nombre: x.nombre, monto: money(x.monto).toFixed(2) })),
  };
}

const nombreDe = (t: TipoColumna) => (t.codigo === CODIGO_ISR_FIJO ? "ISR del período" : t.codigo === CODIGO_RAP_FIJO ? "Retención RAP del período" : t.nombre);

function renglonDe(x: Interno, t: TipoColumna, e: EstadoCelda): RenglonCorreccion {
  const aPlazo = x.deducciones.filter((d) => d.tipoDeduccionId === t.id && !esMontoDelPeriodo(d) && !esCadaPlanilla(d) && !estaLiquidada(d));
  const conSaldo = aPlazo.filter((d) => d.saldo !== null);
  return {
    tipoId: t.id, nombre: nombreDe(t), codigo: t.codigo,
    hoy: totalDeCelda(e).toFixed(2),
    origen: e.novedad ? (e.novedad.corregido ? "CORREGIDO" : "ARCHIVO") : !e.cadaPlanilla.isZero() ? "FIJA" : aPlazo.length ? "CUOTA" : null,
    cadaPlanilla: e.cadaPlanilla.isZero() ? null : e.cadaPlanilla.toFixed(2),
    cuota: e.cuotas && !e.cuotas.isZero() ? e.cuotas.toFixed(2) : null,
    saldo: conSaldo.length ? sumarPor(conSaldo, (d) => d.saldo).toFixed(2) : null,
  };
}

/** Todo lo que la pantalla muestra de una persona en un período. */
export async function cargarFichaCorreccion(db: PrismaClient, pedido: PedidoCorreccion): Promise<FichaCorreccion> {
  return aFicha(await cargarInterno(db, pedido));
}

function aFicha(x: Interno): FichaCorreccion {
  const lugar = new Map(x.orden.map((n, i) => [n, i]));
  const deLey = (t: { codigo: string }) => (t.codigo === CODIGO_ISR_FIJO ? 0 : t.codigo === CODIGO_RAP_FIJO ? 1 : 2);
  const ordenados = [...x.tipos.values()].sort((a, b) =>
    deLey(a) - deLey(b) || (lugar.get(a.nombre) ?? 9999) - (lugar.get(b.nombre) ?? 9999) || a.nombre.localeCompare(b.nombre, "es"));
  const renglones: RenglonCorreccion[] = [];
  const otrosTipos: FichaCorreccion["otrosTipos"] = [];
  for (const t of ordenados) {
    const e = x.estados.get(`${x.emp.id}|${t.id}`);
    if (e) renglones.push(renglonDe(x, t, e));
    else otrosTipos.push({ tipoId: t.id, nombre: nombreDe(t), codigo: t.codigo });
  }
  const cercanos = periodosSugeridos(x.emp.tipoPlanilla, x.hoy, 2, 1).filter((p) => !x.conPlanilla.some((c) => x.seCruzan(c, p))).map(x.libre);
  const periodos = [...x.conPlanilla, ...cercanos];
  if (!periodos.some((p) => p.desde === x.periodo.desde && p.hasta === x.periodo.hasta)) periodos.push(x.periodo);
  return {
    empleado: { id: x.emp.id, codigo: x.emp.codigo, nombre: nombreCompleto(x.emp) },
    periodo: x.periodo,
    periodos: periodos.sort((a, b) => b.desde.localeCompare(a.desde)),
    bloqueo: x.bloqueo,
    renglones, otrosTipos,
    dias: { hoy: x.dias.fijado ?? x.dias.porOmision, maximo: x.dias.porOmision },
    horas: RECARGOS.map((r) => ({ clave: r.clave, porcentaje: r.porcentaje, hoy: x.horas.fijadas?.[r.clave] ?? x.horas.reloj[r.clave], reloj: x.horas.reloj[r.clave] })),
    linea: x.linea ? resumenDeLinea(x.linea, x) : null,
  };
}

// ─── GUARDAR ─────────────────────────────────────────────────────────────────

/** Lo que cambió la persona. `antes` es lo que veía: si ya no es eso, no se guarda a ciegas. */
export interface CambiosCorreccion {
  montos: Array<{ tipoId: string; antes: string; nuevo: string }>;
  dias?: { antes: number; nuevo: number } | null;
  horas?: Partial<Record<ClaveRecargo, { antes: number; nuevo: number }>> | null;
}

export interface OperacionesCorreccion {
  montos: OperacionMonto[];
  dias: OperacionDiasTrabajados[];
  horas: OperacionHorasExtra[];
  /** Para la bitácora y para decir qué se guardó. */
  cambios: Array<{ referencia: string; antes: string; despues: string }>;
}

const CAMBIO_MIENTRAS = "Los datos de esta persona cambiaron mientras los revisaba. Se cargaron de nuevo: revíselos y vuelva a guardar.";
const iguales = (a: number, b: number) => Math.abs(a - b) < 0.005;

/**
 * Lo escrito, convertido en las mismas operaciones de una importación. Pura: todo lo que
 * está mal se junta por campo, para señalarlo en su lugar.
 */
export function decidirCorreccion(
  x: {
    empleado: { id: string; codigo: string; nombre: string };
    tipos: ReadonlyMap<string, TipoColumna>;
    estados: ReadonlyMap<string, EstadoCelda>;
    dias: { fijado: number | null; porOmision: number };
    horas: { fijadas: Record<ClaveRecargo, number | null> | null; reloj: Record<ClaveRecargo, number> };
  },
  cambios: CambiosCorreccion,
): OperacionesCorreccion {
  const { empleado } = x;
  const de = `${empleado.codigo} ${empleado.nombre}`;
  const r: OperacionesCorreccion = { montos: [], dias: [], horas: [], cambios: [] };
  const campos: Record<string, string> = {};

  const vistos = new Set<string>();
  for (const c of cambios.montos) {
    const t = x.tipos.get(c.tipoId);
    if (!t || vistos.has(c.tipoId)) throw new ErrorCorreccion(CAMBIO_MIENTRAS);
    vistos.add(c.tipoId);
    const estado = x.estados.get(`${empleado.id}|${t.id}`);
    if (!totalDeCelda(estado ?? { novedad: null, cadaPlanilla: CERO, otros: CERO }).equals(money(c.antes))) throw new ErrorCorreccion(CAMBIO_MIENTRAS);
    const leido = leerMonto(c.nuevo);
    if (!leido.ok) { campos[t.id] = `Monto: ${leido.error}.`; continue; }
    const valor = leido.valor ?? 0;
    if (valor > MONTO_MAXIMO) { campos[t.id] = "El monto es demasiado grande: revise que no sobre un cero."; continue; }
    const d = decidirCelda(estado, money(valor), { corregirCuotas: true });
    if (d.accion === "IGUAL") continue;
    if (d.accion === "ERROR") { campos[t.id] = d.mensaje; continue; }
    const op: OperacionMonto = {
      clase: CLASE_MONTO_PERIODO, linea: 0, accion: d.accion, empleadoId: empleado.id, tipoDeduccionId: t.id,
      monto: d.monto.toFixed(2), antes: d.antes.toFixed(2), despues: d.despues.toFixed(2), referencia: `${de}, ${nombreDe(t)}`,
      ...(d.enLugarDeCuota ? { enLugarDeCuota: true } : {}),
    };
    r.montos.push(op);
    r.cambios.push({ referencia: nombreDe(t), antes: formatCurrency(op.antes), despues: formatCurrency(op.despues) });
  }

  if (cambios.dias) {
    const { fijado, porOmision } = x.dias;
    const { antes, nuevo } = cambios.dias;
    if (!iguales(antes, fijado ?? porOmision)) throw new ErrorCorreccion(CAMBIO_MIENTRAS);
    if (!Number.isFinite(nuevo) || nuevo < 0 || nuevo > porOmision) {
      campos.dias = `Los días van de 0 a ${porOmision.toLocaleString("es-HN", { maximumFractionDigits: 2 })}, los que tiene con derecho a salario en este período.`;
    } else {
      const d = decidirDias(fijado, porOmision, nuevo);
      if (d.accion !== "IGUAL") {
        r.dias.push({
          clase: CLASE_DIAS_TRABAJADOS, linea: 0, accion: d.accion, empleadoId: empleado.id,
          dias: d.accion === "PONER" ? d.valor.toFixed(2) : null, antes: String(d.antes), despues: String(d.despues), referencia: `${de}, días trabajados`,
        });
        r.cambios.push({ referencia: "Días trabajados", antes: textoDias(d.antes), despues: textoDias(d.despues) });
      }
    }
  }

  const horas: OperacionHorasExtra["horas"] = {};
  const notas: string[] = [];
  for (const rc of RECARGOS) {
    const c = cambios.horas?.[rc.clave];
    if (!c) continue;
    const fijada = x.horas.fijadas?.[rc.clave] ?? null;
    const reloj = x.horas.reloj[rc.clave];
    if (!iguales(c.antes, fijada ?? reloj)) throw new ErrorCorreccion(CAMBIO_MIENTRAS);
    if (!Number.isFinite(c.nuevo) || c.nuevo < 0 || c.nuevo > HORAS_MAXIMAS_PERIODO) {
      campos[`horas-${rc.clave}`] = `Las horas van de 0 a ${HORAS_MAXIMAS_PERIODO}.`;
      continue;
    }
    const d = decidirHoras(fijada, reloj, c.nuevo);
    if (d.accion === "IGUAL") continue;
    horas[rc.clave] = d.accion === "QUITAR" ? null : d.valor.toFixed(2);
    notas.push(`${rc.porcentaje} %: ${textoHoras(d.antes)} → ${textoHoras(d.despues)}`);
    r.cambios.push({ referencia: rc.etiqueta, antes: textoHoras(d.antes), despues: textoHoras(d.despues) });
  }
  if (notas.length) {
    r.horas.push({
      clase: CLASE_HORAS_EXTRA, linea: 0, accion: "PONER", empleadoId: empleado.id, horas,
      antes: notas.map((n) => n.split(" → ")[0]).join("; "), despues: notas.join("; "), referencia: `${de}, horas extra`,
    });
  }

  if (Object.keys(campos).length) throw new ErrorCorreccion("Revise lo marcado en rojo: no se guardó nada.", 400, campos);
  if (!r.cambios.length) throw new ErrorCorreccion("No hay ningún cambio que guardar.", 400);
  return r;
}

export interface ResultadoCorreccion {
  ficha: FichaCorreccion;
  operaciones: OperacionesCorreccion;
  /** Ids escritos: para la bitácora. */
  ids: { deducciones: string[]; registros: string[] };
}

/** Guarda la corrección: todo o nada. La planilla se recalcula aparte, si está en borrador. */
export async function guardarCorreccion(db: PrismaClient, pedido: PedidoCorreccion, cambios: CambiosCorreccion): Promise<ResultadoCorreccion> {
  const x = await cargarInterno(db, pedido);
  if (x.bloqueo) throw new ErrorCorreccion(x.bloqueo);
  const ficha = aFicha(x);
  const operaciones = decidirCorreccion({ empleado: ficha.empleado, tipos: x.tipos, estados: x.estados, dias: x.dias, horas: x.horas }, cambios);
  const { periodo } = ficha;
  const o = { corregido: true };
  const ids = await db.$transaction(async (tx) => {
    const montos = operaciones.montos.length ? await aplicarMontos(tx, operaciones.montos, periodo, o) : null;
    const dias = operaciones.dias.length ? await aplicarDiasTrabajados(tx, operaciones.dias, periodo, o) : null;
    const horas = operaciones.horas.length ? await aplicarHorasExtra(tx, operaciones.horas, periodo, o) : null;
    return { deducciones: montos?.ids ?? [], registros: [...new Set([...(dias?.ids ?? []), ...(horas?.ids ?? [])])] };
  }, { timeout: 20_000 });
  return { ficha, operaciones, ids };
}
