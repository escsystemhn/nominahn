/**
 * Período de adaptación (`lib/payroll/adaptacion.ts`): encender o apagar la corrección de
 * planillas pagadas del primer mes, con su mes y una fecha límite opcional.
 *
 * Lo cambia quien edita la configuración Y puede anular una planilla pagada: encenderlo deja
 * reabrir planillas pagadas, que es deshacer lo mismo que anularlas.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { puede, requerirPermiso } from "@/lib/auth/guard";
import { audit, getClientInfo } from "@/lib/audit";
import { parsearBody } from "@/lib/http/validar";
import { CLAVE_ADAPTACION, esDia, esMes } from "@/lib/payroll/adaptacion";
import { cargarAdaptacion, guardarAdaptacion } from "@/lib/payroll/adaptacion-bd";

const schema = z.object({
  activa: z.boolean(),
  mes: z.string().refine(esMes, "Elija el mes (AAAA-MM)."),
  hasta: z.string().refine(esDia, "La fecha no es válida (AAAA-MM-DD).").nullable(),
});

/** Cuántas planillas pagadas tiene el mes: lo que se podría reabrir. */
async function pagadasDelMes(mes: string) {
  const [a, m] = mes.split("-").map(Number);
  return prisma.planilla.count({
    where: { estado: "PAGADA", fechaFin: { gte: new Date(Date.UTC(a, m - 1, 1)), lt: new Date(Date.UTC(a, m, 1)) } },
  });
}

export async function GET(req: NextRequest) {
  const g = await requerirPermiso(["configuracion.ver", "configuracion.editar"]);
  if (!g.ok) return g.response;
  const adaptacion = await cargarAdaptacion(prisma);
  const mes = req.nextUrl.searchParams.get("mes") ?? adaptacion?.mes;
  return NextResponse.json({ adaptacion, pagadas: esMes(mes) ? await pagadasDelMes(mes) : null });
}

export async function PUT(req: NextRequest) {
  const g = await requerirPermiso("configuracion.editar");
  if (!g.ok) return g.response;
  if (!puede(g.usuario, "planillas.anular_pagada")) {
    return NextResponse.json({ error: "Sólo quien puede anular una planilla pagada enciende el período de adaptación." }, { status: 403 });
  }

  const parsed = await parsearBody(req, schema);
  if (!parsed.ok) return parsed.response;

  const antes = await cargarAdaptacion(prisma);
  await guardarAdaptacion(prisma, parsed.data);

  const { ip, userAgent } = getClientInfo(req);
  await audit({
    accion: "UPDATE",
    tabla: "ConfiguracionSistema",
    registroId: CLAVE_ADAPTACION,
    usuarioId: g.usuario.id,
    usuarioEmail: g.usuario.email ?? undefined,
    valorAnterior: antes ? { ...antes } : undefined,
    valorNuevo: { ...parsed.data },
    ip,
    userAgent,
  });

  return NextResponse.json({ adaptacion: parsed.data, pagadas: await pagadasDelMes(parsed.data.mes) });
}
