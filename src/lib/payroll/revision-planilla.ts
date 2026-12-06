/**
 * Revisar una planilla antes de confirmarla: la conciliación que un contador hace a
 * mano contra el período anterior.
 *
 * El puente va del neto anterior al neto actual y CUADRA AL CENTAVO: lo que no se
 * explica por gente que entra, gente que sale, ingresos o deducciones queda a la vista
 * como «otros ajustes», en vez de esconderse en un redondeo.
 *
 * Es informativa a propósito: que el neto cambie no es un error (hay horas extra, un
 * aumento, una quincena con más días). Sólo señala dónde conviene mirar.
 */

import { CERO, money, sumarPor, type Money, type MoneyInput } from "./money";
import { formatCurrency } from "@/lib/utils";
import { MAX_DIAS_CON_EXTRA_SEMANA, MAX_ORDINARIA_MAS_EXTRA_H } from "@/lib/horarios/ley";

/** A partir de este cambio en el neto de una persona, vale la pena mirarla de cerca. */
export const CAMBIO_GRANDE = 0.25;

/**
 * Un descuento que se multiplica (o se divide) por esto frente a la planilla anterior, y
 * cambia al menos `DIFERENCIA_MINIMA_DEDUCCION`, parece un error de dedo: 5,000 por 500.
 */
export const VECES_DEDUCCION = 3;
export const DIFERENCIA_MINIMA_DEDUCCION = 500;

/** Lo que se le descontó de un tipo en la línea. */
export interface DeduccionRevision {
  nombre: string;
  monto: MoneyInput;
}

export interface LineaRevision {
  empleadoId: string;
  nombre: string;
  salarioBase: MoneyInput;
  diasTrabajados: MoneyInput;
  horasExtra: MoneyInput;
  totalBruto: MoneyInput;
  totalDeducciones: MoneyInput;
  salarioNeto: MoneyInput;
  tieneCuenta: boolean;
  tieneCorreo: boolean;
  /**
   * Lo descontado por tipo, por código. Sin el dato (una línea calculada antes de que se
   * guardara), no se compara tipo por tipo.
   */
  porTipo?: Record<string, DeduccionRevision> | null;
}

export interface PartidaPuente {
  clave: "entran" | "salen" | "ingresos" | "deducciones" | "otros";
  /** Cuántas personas explica la partida, si aplica. */
  personas?: number;
  monto: Money;
}

export interface CambioPersona {
  empleadoId: string;
  nombre: string;
  antes: Money;
  ahora: Money;
  diferencia: Money;
  /** Por qué cambió, en palabras. */
  motivos: string[];
  /** Cambió más que `CAMBIO_GRANDE`, o pasó de cero a algo. */
  grande: boolean;
}

export interface PuntoRevision {
  clave:
    | "neto-cero" | "deducciones-altas" | "cambio-grande" | "jornada-maxima" | "sin-cuenta" | "sin-correo"
    // Por tipo de deducción, frente a la anterior: «deduccion-nueva» es sólo informativo.
    | "deduccion-multiplicada" | "deduccion-cambia-de-persona" | "deduccion-nueva"
    // RAP a mes vencido (`rap-mes-vencido-bd.ts`): «rap-nuevos» y «rap-liquidacion» son sólo informativos.
    | "rap-sin-base" | "rap-borrador" | "rap-nuevos" | "rap-liquidacion";
  titulo: string;
  /** `detalle`: qué mirar de esa persona («Cooperativa: L 5,000.00, antes L 500.00»). */
  personas: Array<{ empleadoId: string; nombre: string; detalle?: string }>;
}

/** Los puntos que sólo informan: no cuentan como «por revisar». */
export const PUNTOS_INFORMATIVOS: ReadonlySet<PuntoRevision["clave"]> = new Set(["sin-correo", "deduccion-nueva", "rap-nuevos", "rap-liquidacion"]);

export interface RevisionPlanilla {
  hayAnterior: boolean;
  netoAnterior: Money;
  netoActual: Money;
  diferencia: Money;
  /** Diferencia sobre el neto anterior, de 0 a 1. `null` si no hay contra qué medir. */
  proporcion: number | null;
  puente: PartidaPuente[];
  entran: Array<{ empleadoId: string; nombre: string; neto: Money }>;
  salen: Array<{ empleadoId: string; nombre: string; neto: Money }>;
  /** Quienes siguen y cobran distinto, de mayor a menor cambio. */
  cambios: CambioPersona[];
  /** Quienes siguen y cobran exactamente lo mismo. */
  sinCambio: number;
  puntos: PuntoRevision[];
}

function motivosDe(ahora: LineaRevision, antes: LineaRevision): string[] {
  const motivos: string[] = [];
  const salario = [money(antes.salarioBase), money(ahora.salarioBase)];
  if (!salario[0].equals(salario[1])) motivos.push(`Salario de ${formatCurrency(salario[0])} a ${formatCurrency(salario[1])}`);

  const dias = [money(antes.diasTrabajados), money(ahora.diasTrabajados)];
  if (!dias[0].equals(dias[1])) motivos.push(`${dias[1].toFixed(0)} días, antes ${dias[0].toFixed(0)}`);

  const extra = [money(antes.horasExtra), money(ahora.horasExtra)];
  if (!extra[0].equals(extra[1])) motivos.push(`${extra[1].toFixed(1)} h extra, antes ${extra[0].toFixed(1)}`);

  const deducciones = money(ahora.totalDeducciones).minus(antes.totalDeducciones);
  if (!deducciones.isZero()) {
    motivos.push(`Deducciones ${deducciones.isPositive() ? "suben" : "bajan"} ${formatCurrency(deducciones.abs())}`);
  }

  // Cambió el bruto y nada de lo anterior lo explica: bonos u otros ingresos.
  const bruto = money(ahora.totalBruto).minus(antes.totalBruto);
  if (!bruto.isZero() && motivos.length === 0) {
    motivos.push(`Ingresos ${bruto.isPositive() ? "suben" : "bajan"} ${formatCurrency(bruto.abs())}`);
  }
  return motivos;
}

/** Un día de asistencia, con lo que se necesita para revisar la jornada máxima. */
export interface DiaJornada {
  empleadoId: string;
  fecha: Date;
  horasNormales: MoneyInput;
  horasExtra: MoneyInput;
  horasFeriado: MoneyInput;
}

/**
 * Personas que pasaron de 12 horas en un día contando la extra (Art. 332) o que
 * hicieron horas extra más de 4 días en una misma semana (Art. 333). Se paga lo
 * trabajado; esto sólo señala a quién mirar antes de confirmar.
 */
export function excesosDeJornada(dias: DiaJornada[]): Set<string> {
  const exceden = new Set<string>();
  const diasConExtra = new Map<string, number>();
  for (const d of dias) {
    const extra = money(d.horasExtra);
    const total = money(d.horasNormales).plus(extra.isZero() ? d.horasFeriado : extra);
    if (total.greaterThan(MAX_ORDINARIA_MAS_EXTRA_H)) exceden.add(d.empleadoId);
    if (extra.isPositive()) {
      const f = d.fecha;
      const lunes = Date.UTC(f.getUTCFullYear(), f.getUTCMonth(), f.getUTCDate()) - ((f.getUTCDay() + 6) % 7) * 86_400_000;
      const clave = `${d.empleadoId}|${lunes}`;
      const n = (diasConExtra.get(clave) ?? 0) + 1;
      diasConExtra.set(clave, n);
      if (n > MAX_DIAS_CON_EXTRA_SEMANA) exceden.add(d.empleadoId);
    }
  }
  return exceden;
}

type Persona = PuntoRevision["personas"][number];

/** Junta los detalles de una misma persona en una sola entrada. */
function porPersona(entradas: ReadonlyArray<{ l: LineaRevision; detalle: string }>): Persona[] {
  const juntas = new Map<string, Persona>();
  for (const { l, detalle } of entradas) {
    const p = juntas.get(l.empleadoId);
    if (p) p.detalle = `${p.detalle}; ${detalle}`;
    else juntas.set(l.empleadoId, { empleadoId: l.empleadoId, nombre: l.nombre, detalle });
  }
  return [...juntas.values()];
}

/**
 * Cada descuento, tipo por tipo, frente a la planilla anterior, de quienes estaban en las
 * dos con el detalle guardado. Es lo que se equivoca al llenar la plantilla a mano:
 *   - multiplicados: un monto `VECES_DEDUCCION` veces mayor o menor (5,000 por 500);
 *   - que cambian de persona: el mismo tipo y el mismo monto que deja de tener alguien que
 *     sigue en la planilla aparece en otra persona que no lo tenía (la fila de al lado);
 *   - nuevos: sólo para saberlo.
 */
export function revisarPorTipo(actual: readonly LineaRevision[], previas: ReadonlyMap<string, LineaRevision>): {
  multiplicadas: Persona[];
  cambianDePersona: Persona[];
  nuevas: Persona[];
} {
  // En decimal.js el 0 es «positivo» (`isPositive`): aquí se compara contra 0.
  type Cobro = { l: LineaRevision; codigo: string; nombre: string; monto: Money };
  const multiplicadas: Array<{ l: LineaRevision; detalle: string }> = [];
  const nuevos: Cobro[] = [];
  const quitados: Cobro[] = [];
  for (const l of actual) {
    const p = previas.get(l.empleadoId);
    if (!p || !l.porTipo || !p.porTipo) continue;
    for (const [codigo, d] of Object.entries(l.porTipo)) {
      const ahora = money(d.monto);
      if (!ahora.greaterThan(0)) continue;
      const antes = p.porTipo[codigo] ? money(p.porTipo[codigo].monto) : CERO;
      if (!antes.greaterThan(0)) { nuevos.push({ l, codigo, nombre: d.nombre, monto: ahora }); continue; }
      const [menor, mayor] = antes.lessThan(ahora) ? [antes, ahora] : [ahora, antes];
      if (mayor.greaterThanOrEqualTo(menor.times(VECES_DEDUCCION)) && mayor.minus(menor).greaterThanOrEqualTo(DIFERENCIA_MINIMA_DEDUCCION)) {
        multiplicadas.push({ l, detalle: `${d.nombre}: ${formatCurrency(ahora)}, antes ${formatCurrency(antes)}` });
      }
    }
    for (const [codigo, d] of Object.entries(p.porTipo)) {
      const antes = money(d.monto);
      if (!antes.greaterThan(0) || money(l.porTipo[codigo]?.monto ?? 0).greaterThan(0)) continue;
      quitados.push({ l, codigo, nombre: d.nombre, monto: antes });
    }
  }

  // El mismo tipo y el mismo monto, de una persona que lo deja a otra que no lo tenía.
  const usados = new Set<number>();
  const cambian: Array<{ l: LineaRevision; detalle: string }> = [];
  const soloNuevos: Array<{ l: LineaRevision; detalle: string }> = [];
  for (const n of nuevos) {
    const j = quitados.findIndex((q, i) => !usados.has(i) && q.codigo === n.codigo && q.l.empleadoId !== n.l.empleadoId && q.monto.equals(n.monto));
    if (j >= 0) {
      usados.add(j);
      cambian.push({ l: n.l, detalle: `${n.nombre} de ${formatCurrency(n.monto)}: no lo tenía, y es el mismo que dejó de tener ${quitados[j].l.nombre}` });
    } else {
      soloNuevos.push({ l: n.l, detalle: `${n.nombre}, ${formatCurrency(n.monto)}` });
    }
  }
  return { multiplicadas: porPersona(multiplicadas), cambianDePersona: porPersona(cambian), nuevas: porPersona(soloNuevos) };
}

export function revisarPlanilla(
  actual: LineaRevision[],
  anterior: LineaRevision[] | null,
  excedenJornada: Set<string> = new Set()
): RevisionPlanilla {
  const previas = new Map((anterior ?? []).map((l) => [l.empleadoId, l]));
  const vigentes = new Set(actual.map((l) => l.empleadoId));
  const hayAnterior = anterior !== null;

  const netoActual = sumarPor(actual, (l) => l.salarioNeto);
  const netoAnterior = sumarPor(anterior ?? [], (l) => l.salarioNeto);

  const nombrado = (l: LineaRevision) => ({ empleadoId: l.empleadoId, nombre: l.nombre, neto: money(l.salarioNeto) });
  const porNombre = (a: { nombre: string }, b: { nombre: string }) => a.nombre.localeCompare(b.nombre, "es");
  const entran = hayAnterior ? actual.filter((l) => !previas.has(l.empleadoId)).map(nombrado).sort(porNombre) : [];
  const salen = (anterior ?? []).filter((l) => !vigentes.has(l.empleadoId)).map(nombrado).sort(porNombre);

  const cambios: CambioPersona[] = [];
  let sinCambio = 0;
  let cambioIngresos: Money = CERO;
  let cambioDeducciones: Money = CERO;
  let cambioNeto: Money = CERO;
  for (const l of hayAnterior ? actual : []) {
    const previa = previas.get(l.empleadoId);
    if (!previa) continue;
    cambioIngresos = cambioIngresos.plus(money(l.totalBruto).minus(previa.totalBruto));
    cambioDeducciones = cambioDeducciones.plus(money(l.totalDeducciones).minus(previa.totalDeducciones));
    const antes = money(previa.salarioNeto);
    const ahora = money(l.salarioNeto);
    const diferencia = ahora.minus(antes);
    cambioNeto = cambioNeto.plus(diferencia);
    if (diferencia.isZero()) {
      sinCambio++;
      continue;
    }
    cambios.push({
      empleadoId: l.empleadoId,
      nombre: l.nombre,
      antes,
      ahora,
      diferencia,
      motivos: motivosDe(l, previa),
      grande: antes.isZero() || diferencia.abs().div(antes.abs()).greaterThan(CAMBIO_GRANDE),
    });
  }
  cambios.sort((a, b) => b.diferencia.abs().comparedTo(a.diferencia.abs()) || porNombre(a, b));

  const puente: PartidaPuente[] = [];
  if (hayAnterior) {
    if (entran.length) puente.push({ clave: "entran", personas: entran.length, monto: sumarPor(entran, (e) => e.neto) });
    if (salen.length) puente.push({ clave: "salen", personas: salen.length, monto: sumarPor(salen, (e) => e.neto).negated() });
    if (!cambioIngresos.isZero()) puente.push({ clave: "ingresos", monto: cambioIngresos });
    if (!cambioDeducciones.isZero()) puente.push({ clave: "deducciones", monto: cambioDeducciones.negated() });
    // Neto ≠ bruto − deducciones en alguna línea: se muestra, no se reparte en silencio.
    const otros = cambioNeto.minus(cambioIngresos.minus(cambioDeducciones));
    if (!otros.isZero()) puente.push({ clave: "otros", monto: otros });
  }

  const quien = (l: LineaRevision) => ({ empleadoId: l.empleadoId, nombre: l.nombre });
  const porTipo = hayAnterior ? revisarPorTipo(actual, previas) : { multiplicadas: [], cambianDePersona: [], nuevas: [] };
  const candidatos: Array<[PuntoRevision["clave"], string, Persona[]]> = [
    ["neto-cero", "Neto en cero o negativo", actual.filter((l) => !money(l.salarioNeto).isPositive() || money(l.salarioNeto).isZero()).map(quien)],
    [
      "deducciones-altas",
      "Deducciones mayores a la mitad del bruto",
      actual.filter((l) => money(l.totalBruto).isPositive() && money(l.totalDeducciones).greaterThan(money(l.totalBruto).div(2))).map(quien),
    ],
    ["cambio-grande", `Neto cambia más de ${CAMBIO_GRANDE * 100} % frente a la anterior`, cambios.filter((c) => c.grande).map((c) => ({ empleadoId: c.empleadoId, nombre: c.nombre }))],
    ["deduccion-multiplicada", `Con un descuento ${VECES_DEDUCCION} o más veces mayor o menor que en la anterior: ¿un error de dedo?`, porTipo.multiplicadas],
    ["deduccion-cambia-de-persona", "Con el mismo descuento que dejó de tener otra persona: ¿se le cargó a quien no era?", porTipo.cambianDePersona],
    [
      "jornada-maxima",
      `Más de ${MAX_ORDINARIA_MAS_EXTRA_H} h en un día con horas extra (Art. 332) u horas extra más de ${MAX_DIAS_CON_EXTRA_SEMANA} días en una semana (Art. 333)`,
      actual.filter((l) => excedenJornada.has(l.empleadoId)).map(quien),
    ],
    ["sin-cuenta", "Sin cuenta bancaria: se pagan a mano, no salen en el archivo del banco", actual.filter((l) => !l.tieneCuenta).map(quien)],
    ["sin-correo", "Sin correo: no recibirán su comprobante", actual.filter((l) => !l.tieneCorreo).map(quien)],
    ["deduccion-nueva", "Con un descuento que no tenían en la anterior (para saberlo)", porTipo.nuevas],
  ];
  const puntos = candidatos
    .filter(([, , personas]) => personas.length > 0)
    .map(([clave, titulo, personas]) => ({ clave, titulo, personas: [...personas].sort(porNombre) }));

  const diferencia = netoActual.minus(netoAnterior);
  return {
    hayAnterior,
    netoAnterior,
    netoActual,
    diferencia,
    proporcion: hayAnterior && !netoAnterior.isZero() ? diferencia.abs().div(netoAnterior.abs()).toNumber() : null,
    puente,
    entran,
    salen,
    cambios,
    sinCambio,
    puntos,
  };
}

/** La revisión en una o dos frases, para la ventana de confirmar. */
export function resumenDeRevision(r: RevisionPlanilla): string {
  const partes: string[] = [];
  if (r.hayAnterior) {
    partes.push(
      r.diferencia.isZero()
        ? "Frente a la planilla anterior, el neto no cambia."
        : `Frente a la planilla anterior, el neto ${r.diferencia.isPositive() ? "sube" : "baja"} ${formatCurrency(r.diferencia.abs())}.`
    );
  }
  const revisar = r.puntos.filter((p) => !PUNTOS_INFORMATIVOS.has(p.clave)).length;
  if (revisar > 0) partes.push(revisar === 1 ? "Hay 1 punto por revisar." : `Hay ${revisar} puntos por revisar.`);
  return partes.join(" ");
}
