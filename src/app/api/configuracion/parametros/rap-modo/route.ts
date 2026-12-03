/**
 * Retención del RAP del trabajador: AUTOMÁTICA (la calcula la planilla) o MANUAL (la de
 * cada período se importa; ver `lib/payroll/rap-manual-bd.ts`). Lo patronal y la Reserva
 * Laboral se calculan igual en los dos. Sólo quien tiene `configuracion.parametros`:
 * cambia lo que se le retiene a todos.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requerirPermiso } from "@/lib/auth/guard";
import { audit, getClientInfo } from "@/lib/audit";
import { parsearBody } from "@/lib/http/validar";
import { CLAVE_MODO_RAP, guardarModoRap, leerModoRap } from "@/lib/payroll/rap-manual-bd";

const schema = z.object({ modo: z.enum(["AUTOMATICO", "MANUAL"]) });

export async function GET() {
  const g = await requerirPermiso("configuracion.parametros");
  if (!g.ok) return g.response;
  return NextResponse.json({ modo: await leerModoRap(prisma) });
}

export async function PUT(req: NextRequest) {
  const g = await requerirPermiso("configuracion.parametros");
  if (!g.ok) return g.response;
  const parsed = await parsearBody(req, schema);
  if (!parsed.ok) return parsed.response;

  const antes = await leerModoRap(prisma);
  // En manual, la retención de cada período se guarda en el tipo «Retención de RAP por período».
  await guardarModoRap(prisma, parsed.data.modo);

  const { ip, userAgent } = getClientInfo(req);
  await audit({
    accion: "UPDATE", tabla: "ConfiguracionSistema", registroId: CLAVE_MODO_RAP,
    usuarioId: g.usuario.id, usuarioEmail: g.usuario.email ?? undefined,
    valorAnterior: { modo: antes }, valorNuevo: parsed.data, ip, userAgent,
  });
  return NextResponse.json(parsed.data);
}
