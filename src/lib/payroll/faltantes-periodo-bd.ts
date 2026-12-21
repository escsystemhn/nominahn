/**
 * Qué sucursales no tienen todavía su planilla en un período (fase 2 de Planillas por
 * período, 2026-11-24). Se mira a la PERSONA, igual que el cálculo: quien cobra en el
 * período (`filtroCobraEnPeriodo`, ingresó a más tardar al cierre, con ese tipo de
 * planilla) y no está en ninguna planilla vigente que toque esas fechas. Así no importa
 * si la empresa genera por sucursal, por grupo o de toda la empresa.
 */

import type { EstadoPlanilla as EstadoPlanillaBd, Prisma, PrismaClient, TipoPlanilla } from "@prisma/client";
import { filtroEmpleados, type UsuarioConAlcance } from "@/lib/auth/alcance";
import { hoyHN, nombreCompleto } from "@/lib/utils";
import { puedeReabrirPagada } from "./adaptacion";
import { cargarAdaptacion } from "./adaptacion-bd";
import { filtroPlanillas } from "./alcance-planilla";
import { diasConDerechoASalario } from "./calculos-hn";
import { diasDelTipo } from "./dias-trabajados";
import { filtroCobraEnPeriodo } from "./elegibles";
import { ESTADOS_OCUPAN_PERIODO } from "./estado-planilla";
import { unidadesSinPlanilla, type UnidadSinPlanilla } from "./lote-planillas";
import type { EstadoLista } from "./planillas-por-periodo";

export interface FaltantesDelPeriodo {
  /** Sin planilla propia: hay que generarla. */
  faltan: UnidadSinPlanilla[];
  /** Gente sin sucursal en un grupo que sí las usa: no se genera hasta asignarles una. */
  sinDivision: UnidadSinPlanilla[];
  /** Con planilla, pero con personas que no están en ella. `reabrible`: pagada, y su mes está en período de adaptación. */
  fuera: Array<UnidadSinPlanilla & { reabrible: boolean }>;
  /** Las planillas vigentes del período (dentro del alcance de la cuenta). */
  planillas: Array<{ id: string; estado: EstadoLista; empresaId: string; sucursalId: string | null; divisionId: string | null; departamentoId: string | null; sucursal: string | null; division: string | null; departamento: string | null }>;
}

export async function faltantesDelPeriodo(
  db: PrismaClient,
  periodo: { tipo: TipoPlanilla; desde: Date; hasta: Date },
  usuario: UsuarioConAlcance,
  opciones: {
    conDivisiones: boolean;
    /** El filtro de la lista, sobre las personas… */
    filtroOrg?: Prisma.EmpleadoWhereInput;
    /** …y sobre las planillas: con un grupo elegido, las de los demás no cuentan. */
    filtroPlanillasOrg?: Prisma.PlanillaWhereInput;
  },
): Promise<FaltantesDelPeriodo> {
  const { tipo, desde, hasta } = periodo;
  const ocupan = [...ESTADOS_OCUPAN_PERIODO] as EstadoPlanillaBd[];
  const cobran: Prisma.EmpleadoWhereInput = { tipoPlanilla: tipo, fechaIngreso: { lte: hasta }, ...filtroCobraEnPeriodo(desde) };
  const [empleados, planillas] = await Promise.all([
    db.empleado.findMany({
      where: { AND: [cobran, filtroEmpleados(usuario), opciones.filtroOrg ?? {}] },
      select: {
        id: true, sucursalId: true, codigo: true, fechaIngreso: true, fechaSalida: true,
        primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true,
        sucursal: { select: { nombre: true, empresaId: true } },
        departamento: { select: { divisionId: true, division: { select: { nombre: true } } } },
      },
    }),
    db.planilla.findMany({
      where: { AND: [{ tipo, clase: "ORDINARIA", fechaInicio: desde, fechaFin: hasta, estado: { in: ocupan } }, filtroPlanillas(usuario), opciones.filtroPlanillasOrg ?? {}] },
      select: {
        id: true, estado: true, empresaId: true, sucursalId: true, divisionId: true, departamentoId: true,
        sucursal: { select: { nombre: true } }, division: { select: { nombre: true } }, departamento: { select: { nombre: true } },
      },
    }),
  ]);

  // Quién ya está en una planilla vigente que toca estas fechas, de cualquier alcance o tipo.
  const enPlanilla = new Set(
    empleados.length === 0 ? [] : (await db.planillaDetalle.findMany({
      where: {
        empleadoId: { in: empleados.map((e) => e.id) },
        planilla: { clase: "ORDINARIA", estado: { in: ocupan }, fechaInicio: { lte: hasta }, fechaFin: { gte: desde } },
      },
      select: { empleadoId: true },
      distinct: ["empleadoId"],
    })).map((d) => d.empleadoId),
  );

  // Gente sin sucursal: ¿su grupo las usa? Se mira a todo el grupo, no sólo a lo filtrado.
  const gruposSinSucursal = opciones.conDivisiones
    ? [...new Set(empleados.filter((e) => !enPlanilla.has(e.id) && !e.departamento.divisionId).map((e) => e.sucursalId))]
    : [];
  const conDivision = gruposSinSucursal.length === 0 ? [] : await db.empleado.findMany({
    where: { AND: [cobran, { sucursalId: { in: gruposSinSucursal }, departamento: { divisionId: { not: null } } }] },
    select: { sucursalId: true },
    distinct: ["sucursalId"],
  });

  const lista = planillas.map((p) => ({
    id: p.id, estado: p.estado as EstadoLista, empresaId: p.empresaId,
    sucursalId: p.sucursalId, divisionId: p.divisionId, departamentoId: p.departamentoId,
    sucursal: p.sucursal?.nombre ?? null, division: p.division?.nombre ?? null, departamento: p.departamento?.nombre ?? null,
  }));
  // De qué sucursales hay gente en las planillas de todo un grupo o de toda la empresa.
  const amplias = empleados.every((e) => enPlanilla.has(e.id)) ? [] : lista.filter((p) => !p.divisionId && !p.departamentoId);
  const conGenteDe = new Map(await Promise.all(amplias.map(async (p) => [p.id, await db.departamento.findMany({
    where: { empleados: { some: { planillasDetalle: { some: { planillaId: p.id } } } } },
    select: { sucursalId: true, divisionId: true },
    distinct: ["sucursalId", "divisionId"],
  })] as const)));
  const unidades = unidadesSinPlanilla(
    empleados.map((e) => ({
      id: e.id, codigo: e.codigo, nombre: nombreCompleto(e),
      // La misma cuenta que hace el cálculo, que no deja entrar a nadie con cero días.
      sinDias: diasConDerechoASalario({ fechaIngreso: e.fechaIngreso, fechaSalida: e.fechaSalida, desde, hasta, diasMes: diasDelTipo(tipo) }) <= 0,
      empresaId: e.sucursal.empresaId, sucursalId: e.sucursalId, sucursal: e.sucursal.nombre,
      divisionId: e.departamento.divisionId, division: e.departamento.division?.nombre ?? null,
    })),
    enPlanilla,
    lista.map((p) => ({ ...p, conGenteDe: conGenteDe.get(p.id) })),
    opciones.conDivisiones,
    conDivision.map((e) => e.sucursalId),
  );
  const conPlanilla = unidades.filter((u) => u.planilla);
  const reabrible = conPlanilla.some((u) => u.planilla?.estado === "PAGADA")
    && puedeReabrirPagada({ estado: "PAGADA", fechaFin: hasta }, await cargarAdaptacion(db), hoyHN()).ok;
  return {
    faltan: unidades.filter((u) => !u.planilla && !u.sinDivision),
    sinDivision: unidades.filter((u) => u.sinDivision),
    fuera: conPlanilla.map((u) => ({ ...u, reabrible: reabrible && u.planilla?.estado === "PAGADA" })),
    planillas: lista,
  };
}
