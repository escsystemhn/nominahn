/**
 * De qué períodos anteriores se pueden traer montos al descargar el archivo de deducciones
 * de uno nuevo (`lib/importacion/montos-anteriores.ts`): los que tienen montos escritos o
 * importados, con cuántos, y cuántos hay ya en el período del archivo. También a cuántas
 * personas ya no les entra nada, porque su planilla del período ya no está en borrador.
 *
 *   GET ?tipoPlanilla=&desde=&hasta=  [&sucursalId=&divisionId=] [&grupoId=]
 *        → { enEste, anteriores: [{ desde, hasta, etiqueta, montos }], cerradas: { personas, de, estados } }
 *
 * `sucursalId` y `divisionId`, los del formato por sucursal; `grupoId`, el del formato por
 * grupo. Sin ninguno, todo el alcance (la lista de empleados).
 */

import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requerirPermiso, puede } from "@/lib/auth/guard";
import { conAlcance } from "@/lib/auth/alcance";
import { SIN_PII_FORMATO } from "@/lib/importacion/formato-captura";
import { cargarPeriodosParaTraer } from "@/lib/importacion/montos-anteriores";
import { divisionesHabilitadas } from "@/lib/organizacion/estructura-bd";
import { ESTADOS_QUE_COBRAN } from "@/lib/payroll/elegibles";
import { TIPOS_PLANILLA, errorDePeriodo, type TipoPlanillaPeriodo } from "@/lib/payroll/periodos-planilla";

export async function GET(req: NextRequest) {
  const g = await requerirPermiso("deducciones.exportar");
  if (!g.ok) return g.response;
  if (!puede(g.usuario, "empleados.pii")) return NextResponse.json({ error: SIN_PII_FORMATO }, { status: 403 });

  const q = new URL(req.url).searchParams;
  const tipo = q.get("tipoPlanilla") as TipoPlanillaPeriodo;
  const desde = q.get("desde") ?? "";
  const hasta = q.get("hasta") ?? "";
  if (!TIPOS_PLANILLA.includes(tipo)) return NextResponse.json({ error: "Elija el tipo de planilla." }, { status: 400 });
  const error = errorDePeriodo({ desde, hasta });
  if (error) return NextResponse.json({ error }, { status: 400 });

  const sucursalId = q.get("sucursalId");
  /** Vacío: los departamentos sin sucursal del grupo. */
  const divisionId = q.get("divisionId") || null;
  const grupoId = q.get("grupoId");
  const conDivisiones = grupoId || sucursalId ? await divisionesHabilitadas(prisma) : false;
  let lugar: Prisma.EmpleadoWhereInput = {};
  if (grupoId) lugar = conDivisiones ? { sucursalId: grupoId } : { sucursal: { empresaId: grupoId } };
  else if (sucursalId) lugar = { sucursalId, ...(conDivisiones ? { departamento: { divisionId } } : {}) };

  return NextResponse.json(await cargarPeriodosParaTraer(
    prisma,
    conAlcance({ estado: { in: [...ESTADOS_QUE_COBRAN] }, tipoPlanilla: tipo, ...lugar }, g.usuario),
    { tipo, desde, hasta },
  ));
}
