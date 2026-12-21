/**
 * Las planillas de un período vistas por grupo o por sucursal (pedido de Edbin, 2026-12-21).
 * Una planilla se guarda con el alcance con que se generó: una por sucursal o una de todo
 * el grupo. Antes la lista las mostraba tal cual, y dos quincenas generadas distinto no se
 * podían comparar. Aquí, con el mismo dato, las dos se leen igual: por grupo se suman las
 * de sus sucursales; por sucursal, la de todo el grupo se reparte entre las suyas según
 * dónde estaba cada persona al pagarse. PURO.
 *
 * Es sólo la forma de verlas: confirmar, aprobar, pagar o anular sigue siendo por planilla.
 * Una parte se marca para imprimirla, sus comprobantes o el banco (`seleccion-planillas.ts`).
 */

import { CERO, type Money } from "./money";
import { claveDeParte } from "./seleccion-planillas";
import { resumirPlanillas, type PlanillaResumen, type Resumen } from "./planillas-por-periodo";
import type { VerPor } from "./vista-planilla";

/** Dónde aplica una planilla. «Grupo» es el modelo `Sucursal` y «sucursal», el modelo `División`. */
export interface UnidadDePlanilla {
  /** `null`: planilla de toda la empresa. */
  grupoId: string | null;
  grupo: string | null;
  divisionId: string | null;
  division: string | null;
  departamento: string | null;
}

/** Lo que una planilla paga en una sucursal. */
export interface ParteDePlanilla {
  grupoId: string;
  grupo: string;
  /** `null`: gente sin sucursal asignada. */
  divisionId: string | null;
  division: string | null;
  empleados: number;
  bruto: Money;
  deducciones: Money;
  neto: Money;
}

export type FilaDeUnidad =
  | { tipo: "planilla"; clave: string; nombre: string; nivel: 1; planilla: PlanillaResumen }
  | { tipo: "parte"; clave: string; nombre: string; nivel: 1 | 2; planilla: PlanillaResumen; parte: ParteDePlanilla; seleccion: string };

export interface BloqueDeUnidad {
  clave: string;
  nombre: string;
  /** Lo que acompaña al nombre: la única sucursal del grupo, o cómo se generó. */
  detalle: string | null;
  planillas: PlanillaResumen[];
  resumen: Resumen;
  /** Vacío: es una fila sola, la de su única planilla. */
  hijos: FilaDeUnidad[];
  /** Si sus filas se ven de entrada. */
  abierto: boolean;
}

export interface TextosDeUnidad {
  todaLaEmpresa: string;
  sinDivision: string;
  /** «sucursales» o «divisiones». */
  divisiones: string;
}

const porNombre = (a: string, b: string) => a.localeCompare(b, "es", { numeric: true, sensitivity: "base" });

/** Las partes de una planilla que abarca varias sucursales; vacío si es de una sola. */
function partesDe(p: PlanillaResumen, verPor: VerPor, t: TextosDeUnidad): Array<{ nombre: string; parte: ParteDePlanilla }> {
  const u = p.unidad;
  if (!u || u.divisionId || u.departamento || !p.partes) return [];
  const deLaEmpresa = u.grupoId === null;
  let partes = p.partes;
  if (deLaEmpresa && verPor === "grupo") {
    const porGrupo = new Map<string, ParteDePlanilla>();
    for (const x of partes) {
      const g = porGrupo.get(x.grupoId) ?? { ...x, divisionId: null, division: null, empleados: 0, bruto: CERO, deducciones: CERO, neto: CERO };
      porGrupo.set(x.grupoId, {
        ...g, empleados: g.empleados + x.empleados, bruto: g.bruto.plus(x.bruto), deducciones: g.deducciones.plus(x.deducciones), neto: g.neto.plus(x.neto),
      });
    }
    partes = [...porGrupo.values()];
  }
  if (partes.length < 2) return [];
  const conSucursales = new Set(partes.filter((x) => x.divisionId).map((x) => x.grupoId));
  return [...partes]
    // Quien no tiene sucursal, al final de su grupo.
    .sort((a, b) => porNombre(a.grupo, b.grupo) || Number(!a.divisionId) - Number(!b.divisionId) || porNombre(a.division ?? "", b.division ?? ""))
    .map((parte) => {
      const sucursal = parte.division ?? (conSucursales.has(parte.grupoId) ? t.sinDivision : null);
      return { parte, nombre: deLaEmpresa ? [parte.grupo, sucursal].filter(Boolean).join(" / ") : sucursal ?? parte.grupo };
    });
}

/**
 * Las filas de un período. `verPor` null: la empresa no usa sucursales dentro de los grupos,
 * y cada planilla es una fila, como siempre. `rotulo`: todas son sucursales del mismo grupo;
 * su nombre va una vez arriba y no en cada fila.
 */
export function filasPorUnidad(planillas: readonly PlanillaResumen[], verPor: VerPor | null, t: TextosDeUnidad): { rotulo: string | null; bloques: BloqueDeUnidad[] } {
  const sola = (p: PlanillaResumen, nombre: string, detalle: string | null = null): BloqueDeUnidad =>
    ({ clave: p.id, nombre, detalle, planillas: [p], resumen: resumirPlanillas([p]), hijos: [], abierto: true });
  const restoDe = (p: PlanillaResumen) => [p.unidad?.division, p.unidad?.departamento].filter(Boolean).join(" / ");
  const filaDeParte = (p: PlanillaResumen, nivel: 1 | 2) => (x: { nombre: string; parte: ParteDePlanilla }): FilaDeUnidad =>
    ({ tipo: "parte", clave: `${p.id}|${x.parte.grupoId}|${x.parte.divisionId ?? ""}`, nombre: x.nombre, nivel, planilla: p, parte: x.parte,
      // La de toda la empresa vista por grupo: cada parte es el grupo entero, no su gente sin sucursal.
      seleccion: claveDeParte(p.id, x.parte.grupoId, verPor === "grupo" && !p.unidad?.grupoId ? undefined : x.parte.divisionId) });

  const grupos = new Map<string, PlanillaResumen[]>();
  for (const p of planillas) {
    const k = p.unidad?.grupoId ?? "";
    grupos.set(k, [...(grupos.get(k) ?? []), p]);
  }

  // Un solo grupo con una planilla por sucursal: la lista corta de siempre, sin repetir el grupo.
  if (verPor !== "grupo" && planillas.length > 1 && grupos.size === 1 && planillas.every((p) => p.unidad?.grupo && restoDe(p))) {
    return { rotulo: planillas[0].unidad!.grupo, bloques: planillas.map((p) => sola(p, restoDe(p))) };
  }
  if (!verPor) return { rotulo: null, bloques: planillas.map((p) => sola(p, p.alcance)) };

  const bloques = [...grupos.entries()].map(([clave, ps]): BloqueDeUnidad => {
    const grupo = ps[0].unidad?.grupo ?? t.todaLaEmpresa;
    // La de toda la empresa, vista por grupo, son sus grupos: siempre abierta.
    const abierto = verPor === "sucursal" || !clave;
    if (ps.length === 1) {
      const [p] = ps;
      const suyas = partesDe(p, verPor, t);
      if (!suyas.length) return verPor === "grupo" ? sola(p, grupo, restoDe(p) || null) : sola(p, p.alcance);
      const sucursales = clave ? suyas.filter((x) => x.parte.divisionId).length : 0;
      return {
        clave: clave || p.id, nombre: grupo, planillas: ps, resumen: resumirPlanillas(ps), abierto,
        detalle: sucursales > 1 ? `Una planilla para ${sucursales} ${t.divisiones}` : "Una sola planilla",
        hijos: suyas.map(filaDeParte(p, 1)),
      };
    }
    return {
      clave: clave || "empresa", nombre: grupo, detalle: `${ps.length} planillas`, planillas: ps, resumen: resumirPlanillas(ps), abierto,
      hijos: ps.flatMap((p): FilaDeUnidad[] => [
        { tipo: "planilla", clave: p.id, nombre: restoDe(p) || (clave ? "Todo el grupo" : t.todaLaEmpresa), nivel: 1, planilla: p },
        ...partesDe(p, verPor, t).map(filaDeParte(p, 2)),
      ]),
    };
  });
  return { rotulo: null, bloques: bloques.sort((a, b) => porNombre(a.nombre, b.nombre)) };
}
