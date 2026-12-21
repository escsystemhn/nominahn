/**
 * Lo que se puede marcar en la lista de Planillas: una planilla entera o lo que una planilla
 * de todo el grupo paga en UNA sucursal (pedido de Edbin, 2026-12-21: con la quincena
 * generada por grupo no se podía marcar una sucursal). PURO: lo usan la lista, que arma las
 * claves, y las rutas que imprimen, envían comprobantes y arman el archivo del banco.
 *
 *   `ID`              la planilla entera
 *   `ID~GRUPO~SUC`    lo de esa sucursal
 *   `ID~GRUPO~`       la gente del grupo sin sucursal asignada
 *   `ID~GRUPO`        lo de todo un grupo, en una planilla de toda la empresa
 *
 * Una parte sirve para leer (imprimir, comprobantes, banco). Confirmar, aprobar, pagar o
 * anular es de la planilla entera: es ella la que tiene estado.
 */

import type { Prisma } from "@prisma/client";
import type { NivelesEstructura } from "@/lib/organizacion/estructura";

export interface Pieza {
  clave: string;
  planillaId: string;
  /** `null`: la planilla entera. `divisionId` null: sin sucursal; sin él, todo el grupo. */
  parte: { grupoId: string; divisionId?: string | null } | null;
}

const ID = "[A-Za-z0-9_-]{1,64}";
const PIEZA = new RegExp(`^(${ID})(?:~(${ID})(?:~(${ID})?)?)?$`);

export function claveDeParte(planillaId: string, grupoId: string, divisionId?: string | null): string {
  return `${planillaId}~${grupoId}${divisionId === undefined ? "" : `~${divisionId ?? ""}`}`;
}

/** Una clave, o `null` si no lo es: lo que no se entiende nunca se toma por la planilla entera. */
export function leerPieza(clave: string): Pieza | null {
  const m = PIEZA.exec(clave);
  if (!m) return null;
  const [, planillaId, grupoId, divisionId] = m;
  if (!grupoId) return { clave, planillaId, parte: null };
  const conSucursal = clave.split("~").length === 3;
  return { clave, planillaId, parte: { grupoId, ...(conSucursal ? { divisionId: divisionId ?? null } : {}) } };
}

/**
 * Las claves de `?ids=a,b,c`, sin repetir a nadie: con la planilla entera sobran sus partes,
 * y con todo un grupo, sus sucursales. `invalidas`: cuántas no se entendieron.
 */
export function leerSeleccion(texto: string | null | undefined): { piezas: Pieza[]; invalidas: number } {
  const claves = [...new Set((texto ?? "").split(",").map((x) => x.trim()).filter(Boolean))];
  const todas = claves.map(leerPieza);
  const leidas = todas.filter((x): x is Pieza => !!x);
  const enteras = new Set(leidas.filter((x) => !x.parte).map((x) => x.planillaId));
  const grupos = new Set(leidas.filter((x) => x.parte && x.parte.divisionId === undefined).map((x) => x.clave));
  return {
    piezas: leidas.filter((x) => !x.parte || (!enteras.has(x.planillaId)
      && (x.parte.divisionId === undefined || !grupos.has(claveDeParte(x.planillaId, x.parte.grupoId))))),
    invalidas: todas.length - leidas.length,
  };
}

export const planillasDe = (piezas: readonly Pieza[]): string[] => [...new Set(piezas.map((x) => x.planillaId))];

/**
 * Las líneas de lo marcado, por dónde estaba cada persona AL PAGARSE; las líneas anteriores a
 * esas columnas, por su ubicación actual. La misma regla con que la lista reparte la planilla
 * (`partes-planilla-bd.ts`): lo que se marca es lo que sale.
 */
export function filtroDeSeleccion(piezas: readonly Pieza[]): Prisma.PlanillaDetalleWhereInput {
  const enteras = piezas.filter((x) => !x.parte).map((x) => x.planillaId);
  return {
    OR: [
      { planillaId: { in: enteras } },
      ...piezas.flatMap((x): Prisma.PlanillaDetalleWhereInput[] => {
        if (!x.parte) return [];
        const { grupoId, divisionId } = x.parte;
        const conSucursal = divisionId !== undefined;
        return [
          { planillaId: x.planillaId, departamentoId: { not: null }, sucursalId: grupoId, ...(conSucursal ? { divisionId } : {}) },
          {
            planillaId: x.planillaId, OR: [{ departamentoId: null }, { sucursalId: null }],
            empleado: { sucursalId: grupoId, ...(conSucursal ? { departamento: { divisionId } } : {}) },
          },
        ];
      }),
    ],
  };
}

/** De cuál de las marcadas es una línea; `null`, de ninguna. */
export function piezaDeLinea(piezas: readonly Pieza[], l: { planillaId: string; grupoId: string; divisionId: string | null }): Pieza | null {
  return piezas.find((x) => x.planillaId === l.planillaId
    && (!x.parte || (x.parte.grupoId === l.grupoId && (x.parte.divisionId === undefined || x.parte.divisionId === l.divisionId)))) ?? null;
}

/** Cómo se llaman los niveles, en minúscula: «sucursal» y «sucursales», «grupo» y «grupos». */
export interface NombresDeNivel {
  division: string;
  divisiones: string;
  sucursal: string;
  sucursales: string;
}

export const nombresDeNivel = (n: NivelesEstructura): NombresDeNivel => ({
  division: n.division.toLowerCase(), divisiones: n.divisiones.toLowerCase(), sucursal: n.sucursal.toLowerCase(), sucursales: n.sucursales.toLowerCase(),
});

/** «3 planillas», «1 sucursal», «1 planilla y 2 sucursales»; `cola` concuerda: «marcada», «marcadas». */
export function contarSeleccion(claves: readonly string[], n: NombresDeNivel, cola?: [una: string, varias: string]): string {
  const piezas = claves.map(leerPieza);
  const enteras = piezas.filter((x) => !x?.parte).length;
  const grupos = piezas.filter((x) => x?.parte && x.parte.divisionId === undefined).length;
  const sucursales = piezas.length - enteras - grupos;
  const cuantas = (k: number, una: string, varias: string) => (k ? [`${k} ${k === 1 ? una : varias}`] : []);
  const partes = [...cuantas(enteras, "planilla", "planillas"), ...cuantas(grupos, n.sucursal, n.sucursales), ...cuantas(sucursales, n.division, n.divisiones)];
  const texto = partes.length <= 1 ? partes[0] ?? "0 planillas" : `${partes.slice(0, -1).join(", ")} y ${partes[partes.length - 1]}`;
  return cola ? `${texto} ${piezas.length === 1 ? cola[0] : cola[1]}` : texto;
}
