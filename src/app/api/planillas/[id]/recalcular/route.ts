/**
 * Recalcular un borrador con los datos actuales: horas, deducciones, salarios y
 * personal. Reemplaza sus líneas sin cobrar nada y sin dejar una planilla anulada
 * por el camino. Es lo que hace útil revisar antes de confirmar.
 */

import { NextRequest, NextResponse } from "next/server";
import { accesoAPlanilla, rechazoDeAcceso } from "@/lib/payroll/alcance-planilla";
import { prisma } from "@/lib/prisma";
import { requerirPermiso } from "@/lib/auth/guard";
import { audit, getClientInfo } from "@/lib/audit";
import { recalcularBorrador } from "@/lib/payroll/calculo-planilla-bd";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const g = await requerirPermiso("planillas.calcular");
  if (!g.ok) return g.response;

  const { id } = await params;
  const existe = await prisma.planilla.count({ where: { id } });
  if (!existe) return NextResponse.json({ error: "No encontrado" }, { status: 404 });
  const rechazo = rechazoDeAcceso(await accesoAPlanilla(prisma, g.usuario, id));
  if (rechazo) return rechazo;

  const r = await recalcularBorrador(id);
  if (!r.ok) return NextResponse.json(r.cuerpo, { status: r.status });
  const { anterior, calculo } = r;

  const { ip, userAgent } = getClientInfo(req);
  await audit({
    accion: "UPDATE",
    tabla: "Planilla",
    registroId: id,
    usuarioId: g.usuario.id,
    usuarioEmail: g.usuario.email ?? undefined,
    valorAnterior: anterior,
    valorNuevo: { ...calculo.totales, empleados: calculo.detalles.length, recalculada: true },
    ip,
    userAgent,
  });

  return NextResponse.json({ netoAnterior: anterior.totalNeto, netoNuevo: calculo.totales.totalNeto, empleados: calculo.detalles.length });
}
