/**
 * Planillas por período, fase 2 (2026-11-24, ver la maqueta aprobada): lo que hace cada
 * acción por lote, qué planillas marcadas entran y cuáles se omiten (y por qué), y qué
 * sucursales no tienen todavía su planilla en un período. PURO: lo usan el servidor y el
 * navegador.
 *
 * Las acciones no tienen ruta propia: el navegador llama, una planilla tras otra, a las
 * mismas rutas que usa cada planilla (PATCH de estado y POST de recalcular). Así cada una
 * pasa por las mismas validaciones, cobros, auditoría y envío a SAP que si se hiciera a
 * mano, y una que falla no detiene a las demás.
 */

import type { EstadoLista } from "./planillas-por-periodo";

export type AccionLote = "recalcular" | "confirmar" | "aprobar" | "pagar";

export interface DefinicionAccion {
  /** Estado en que debe estar una planilla para entrar en el lote. */
  desde: EstadoLista;
  /** Al que pasa. Recalcular no cambia de estado. */
  hacia: EstadoLista | null;
  permiso: "planillas.calcular" | "planillas.aprobar" | "planillas.pagar";
  boton: string;
  /** «Se confirmarán 3 planillas». */
  verbo: string;
  /** «3 planillas confirmadas». */
  hecho: [singular: string, plural: string];
  /** Lo que conviene saber antes de pulsar. */
  explicacion: string;
  /** Lo que ya no tiene vuelta atrás, en ámbar. */
  aviso?: string;
}

export const ACCIONES_LOTE: Record<AccionLote, DefinicionAccion> = {
  recalcular: {
    desde: "BORRADOR", hacia: null, permiso: "planillas.calcular", boton: "Recalcular",
    verbo: "Se recalcularán", hecho: ["recalculada", "recalculadas"],
    explicacion: "Cada borrador se vuelve a calcular con los datos de ahora: horas, deducciones, salarios y personal. No se cobra nada.",
  },
  confirmar: {
    desde: "BORRADOR", hacia: "CALCULADA", permiso: "planillas.calcular", boton: "Confirmar",
    verbo: "Se confirmarán", hecho: ["confirmada", "confirmadas"],
    explicacion: "Antes de confirmar cada una se recalcula por última vez. Si algo cambió, esa no se confirma: se actualiza y queda marcada para revisarla. Al confirmar se cobran las cuotas de préstamos y se marcan los bonos.",
  },
  aprobar: {
    desde: "CALCULADA", hacia: "APROBADA", permiso: "planillas.aprobar", boton: "Aprobar",
    verbo: "Se aprobarán", hecho: ["aprobada", "aprobadas"],
    explicacion: "Cada empleado podrá ver su comprobante. Si SAP está configurado para enviar al aprobar, el asiento de cada una saldrá en ese momento.",
    aviso: "Aprobadas quedan cerradas, con sus importes sellados: ya no se pueden recalcular ni editar. Un error después se corrige con una partida de ajuste.",
  },
  pagar: {
    desde: "APROBADA", hacia: "PAGADA", permiso: "planillas.pagar", boton: "Marcar pagadas",
    verbo: "Se marcarán pagadas", hecho: ["marcada pagada", "marcadas pagadas"],
    explicacion: "Registra que ya se pagó el neto de cada una. Si SAP está configurado para enviar al pagar, el asiento saldrá en ese momento.",
    aviso: "Una planilla pagada ya no vuelve a edición.",
  },
};

export const ORDEN_ACCIONES: readonly AccionLote[] = ["recalcular", "confirmar", "aprobar", "pagar"];

const CICLO: readonly EstadoLista[] = ["BORRADOR", "CALCULADA", "APROBADA", "PAGADA"];
const YA: Partial<Record<EstadoLista, string>> = { CALCULADA: "ya está confirmada", APROBADA: "ya está aprobada", PAGADA: "ya está pagada" };

/** Por qué una planilla marcada no entra en esa acción. */
export function motivoOmitida(accion: AccionLote, estado: EstadoLista): string {
  if (estado === "ANULADA") return "está anulada";
  const requerido = ACCIONES_LOTE[accion].desde;
  if (CICLO.indexOf(estado) > CICLO.indexOf(requerido)) return YA[estado] ?? "ya pasó ese paso";
  return estado === "BORRADOR" ? "todavía está en borrador" : "todavía no está aprobada";
}

export interface PlanillaMarcada {
  id: string;
  estado: EstadoLista;
  neto: number;
}

export function repartirLote<T extends PlanillaMarcada>(accion: AccionLote, marcadas: readonly T[]) {
  const { desde } = ACCIONES_LOTE[accion];
  const van = marcadas.filter((m) => m.estado === desde);
  const omitidas = marcadas.filter((m) => m.estado !== desde).map((m) => ({ ...m, motivo: motivoOmitida(accion, m.estado) }));
  // En centavos: sumar netos en coma flotante deja colas de 0.0000001.
  const neto = van.reduce((s, m) => s + Math.round(m.neto * 100), 0) / 100;
  return { van, omitidas, neto };
}

/** Las acciones que tienen algo que hacer con lo marcado y que esta cuenta puede hacer, con cuántas entran. */
export function accionesDisponibles(marcadas: readonly PlanillaMarcada[], permisos: readonly string[]): Array<{ accion: AccionLote; cuantas: number }> {
  return ORDEN_ACCIONES
    .filter((a) => permisos.includes(ACCIONES_LOTE[a].permiso))
    .map((a) => ({ accion: a, cuantas: marcadas.filter((m) => m.estado === ACCIONES_LOTE[a].desde).length }))
    .filter((x) => x.cuantas > 0);
}

/** «Norte», «Norte y Sur», «Centro, Norte y Sur». */
export function unirNombres(nombres: readonly string[]): string {
  if (nombres.length <= 1) return nombres[0] ?? "";
  return `${nombres.slice(0, -1).join(", ")} y ${nombres[nombres.length - 1]}`;
}

// ─── Sucursales sin planilla en un período ─────────────────────────────────────

/** Quien quedó fuera de la planilla de su sucursal: para nombrarlo en el aviso. */
export interface PersonaFuera {
  id: string;
  codigo: string;
  nombre: string;
  /** Sus fechas de ingreso y salida no le dan ningún día del período: recalcular no lo incluye. */
  sinDias: boolean;
}

/** Quien cobra en el período, con dónde está hoy. */
export interface EmpleadoDelPeriodo extends PersonaFuera {
  empresaId: string;
  sucursalId: string;
  sucursal: string;
  divisionId: string | null;
  division: string | null;
}

/** Una planilla vigente con exactamente las fechas del período. */
export interface PlanillaDelPeriodo {
  id: string;
  estado: EstadoLista;
  empresaId: string;
  sucursalId: string | null;
  divisionId: string | null;
  departamentoId: string | null;
  /** En una de todo el grupo o de toda la empresa: las sucursales que ya tienen gente en ella. */
  conGenteDe?: ReadonlyArray<{ sucursalId: string; divisionId: string | null }>;
}

export interface UnidadSinPlanilla {
  clave: string;
  empresaId: string;
  sucursalId: string;
  divisionId: string | null;
  /** El grupo (modelo `Sucursal`). */
  grupo: string;
  /** La sucursal (modelo `División`) o, sin ella, el grupo. */
  nombre: string;
  /** Cuántas personas de aquí cobran en el período y no están en ninguna planilla de esas fechas. */
  empleados: number;
  personas: PersonaFuera[];
  /**
   * La planilla de esta misma unidad, si ya existe: entonces son personas que entraron o
   * se movieron después de generarla, y lo que corresponde es recalcularla, no otra.
   */
  planilla: { id: string; estado: EstadoLista } | null;
  /**
   * Gente sin sucursal en un grupo que sí las usa. No se genera: su planilla sería la de
   * TODO el grupo, y las de sus sucursales chocarían con ella. Hay que asignarles una.
   */
  sinDivision: boolean;
}

/** La clave de una unidad sin planilla: la misma en la lista, el tablero y la ventana de generar. */
export const claveDeUnidadSinPlanilla = (u: { empresaId: string; sucursalId: string; divisionId: string | null }) =>
  `${u.empresaId}|${u.sucursalId}|${u.divisionId ?? ""}`;

/**
 * Agrupa a quienes no están en ninguna planilla del período por la unidad en que se
 * genera la planilla: la sucursal (división) si el nivel está habilitado y la persona
 * tiene una; si no, el grupo. Es la forma en que se trabaja: una planilla por sucursal.
 *
 * Si gente de su sucursal ya está en una planilla de todo el grupo (o de toda la empresa),
 * a quien falta le toca ésa: otra de su sucursal chocaría con ellos. Si no hay nadie de su
 * sucursal en ella, la de su sucursal se genera aparte, como siempre.
 */
export function unidadesSinPlanilla(
  empleados: readonly EmpleadoDelPeriodo[],
  enPlanilla: ReadonlySet<string>,
  planillas: readonly PlanillaDelPeriodo[],
  conDivisiones: boolean,
  /** Grupos en que otra gente sí tiene sucursal, aunque un filtro la deje fuera de `empleados`. */
  gruposConDivisiones: readonly string[] = [],
): UnidadSinPlanilla[] {
  const unidades = new Map<string, UnidadSinPlanilla>();
  const vigentes = planillas.filter((p) => p.estado !== "ANULADA" && !p.departamentoId);
  const usanDivisiones = new Set(conDivisiones ? [
    ...gruposConDivisiones,
    ...empleados.filter((e) => e.divisionId).map((e) => e.sucursalId),
    ...vigentes.flatMap((p) => (p.sucursalId && p.divisionId ? [p.sucursalId] : [])),
  ] : []);
  for (const e of empleados) {
    if (enPlanilla.has(e.id)) continue;
    const suya = conDivisiones ? e.divisionId : null;
    const deLaEmpresa = vigentes.filter((p) => p.empresaId === e.empresaId);
    const conLosSuyos = (p: PlanillaDelPeriodo) => (p.conGenteDe ?? []).some((x) => x.sucursalId === e.sucursalId && (!conDivisiones || x.divisionId === suya));
    const propia = deLaEmpresa.find((p) => p.sucursalId === e.sucursalId && (p.divisionId ?? null) === suya)
      ?? deLaEmpresa.find((p) => p.sucursalId === e.sucursalId && !p.divisionId && conLosSuyos(p))
      ?? deLaEmpresa.find((p) => !p.sucursalId && conLosSuyos(p));
    // Con una planilla más amplia que su sucursal, la unidad es la de esa planilla.
    const divisionId = propia ? propia.divisionId ?? null : suya;
    const deToda = !!propia && !propia.sucursalId;
    const clave = deToda ? `${e.empresaId}||` : claveDeUnidadSinPlanilla({ empresaId: e.empresaId, sucursalId: e.sucursalId, divisionId });
    const persona: PersonaFuera = { id: e.id, codigo: e.codigo, nombre: e.nombre, sinDias: e.sinDias };
    const u = unidades.get(clave);
    if (u) { u.empleados++; u.personas.push(persona); continue; }
    unidades.set(clave, {
      clave, empresaId: e.empresaId, sucursalId: e.sucursalId, divisionId,
      grupo: deToda ? "Toda la empresa" : e.sucursal,
      nombre: deToda ? "Toda la empresa" : divisionId ? e.division ?? e.sucursal : e.sucursal,
      sinDivision: !propia && !divisionId && usanDivisiones.has(e.sucursalId),
      empleados: 1, personas: [persona], planilla: propia ? { id: propia.id, estado: propia.estado } : null,
    });
  }
  for (const u of unidades.values()) u.personas.sort((a, b) => a.nombre.localeCompare(b.nombre, "es") || a.codigo.localeCompare(b.codigo));
  return [...unidades.values()].sort((a, b) => a.grupo.localeCompare(b.grupo, "es") || a.nombre.localeCompare(b.nombre, "es"));
}

/**
 * Cómo incluir a quien quedó fuera de la planilla de su sucursal, con el nombre de los
 * botones que va a encontrar en ella (`PlanillaActions`). Sólo un borrador se recalcula, y
 * recalcularlo vuelve a tomar a todo el personal: lo que cambia es cuánto hay que
 * devolverla antes. `reabrible`: pagada, de un mes en período de adaptación.
 */
export function comoIncluir(estado: EstadoLista, cuantos: number, reabrible = false): string {
  const incluir = cuantos === 1 ? "incluirlo" : "incluirlos";
  switch (estado) {
    case "BORRADOR":
      return `Para ${incluir}, abra la planilla y pulse «Recalcular».`;
    case "CALCULADA":
      return `Para ${incluir}, abra la planilla, pulse «Volver a borrador» y luego «Recalcular». Después confírmela otra vez.`;
    case "APROBADA":
      return `Para ${incluir}, abra la planilla y pulse, en este orden, «Reabrir planilla», «Volver a borrador» y «Recalcular». Después confírmela y apruébela otra vez.`;
    case "PAGADA":
      return reabrible
        ? `La planilla ya está pagada, pero su mes está en período de adaptación. Para ${incluir}, abra la planilla con una cuenta de administrador, pulse «Reabrir para corregir» y luego «Recalcular». Después confírmela, apruébela y márquela como pagada otra vez.`
        : `La planilla ya está pagada y no admite más personas. Para ${incluir} hay que anularla y generarla de nuevo.`;
    default:
      return "";
  }
}

/** El nombre de cada unidad para una lista: sólo la sucursal si todas son del mismo grupo. */
export function nombresDeUnidades(unidades: readonly Pick<UnidadSinPlanilla, "grupo" | "nombre" | "divisionId">[]): string[] {
  const unGrupo = new Set(unidades.map((u) => u.grupo)).size <= 1;
  return unidades.map((u) => (unGrupo || !u.divisionId ? u.nombre : `${u.grupo} / ${u.nombre}`));
}
