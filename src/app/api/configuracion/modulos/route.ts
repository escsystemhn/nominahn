/**
 * Módulos opcionales: los que no todos los clientes usan y el administrador enciende para
 * cada instalación. Hoy, la planilla de comisiones (`lib/payroll/comisiones-config.ts`).
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requerirPermiso } from "@/lib/auth/guard";
import { audit, getClientInfo } from "@/lib/audit";
import { parsearBody } from "@/lib/http/validar";
import { CLAVE_PLANILLA_COMISIONES, comisionesHabilitadas, guardarComisionesHabilitadas } from "@/lib/payroll/comisiones-config";

const schema = z.object({ comisiones: z.boolean() });

export async function GET() {
  const g = await requerirPermiso(["configuracion.ver", "configuracion.editar"]);
  if (!g.ok) return g.response;
  return NextResponse.json({ comisiones: await comisionesHabilitadas(prisma) });
}

export async function PUT(req: NextRequest) {
  const g = await requerirPermiso("configuracion.editar");
  if (!g.ok) return g.response;

  const parsed = await parsearBody(req, schema);
  if (!parsed.ok) return parsed.response;

  const antes = await comisionesHabilitadas(prisma);
  await guardarComisionesHabilitadas(prisma, parsed.data.comisiones);

  const { ip, userAgent } = getClientInfo(req);
  await audit({
    accion: "UPDATE",
    tabla: "ConfiguracionSistema",
    registroId: CLAVE_PLANILLA_COMISIONES,
    usuarioId: g.usuario.id,
    usuarioEmail: g.usuario.email ?? undefined,
    valorAnterior: { comisiones: antes },
    valorNuevo: { comisiones: parsed.data.comisiones },
    ip,
    userAgent,
  });

  return NextResponse.json({ comisiones: parsed.data.comisiones });
}
