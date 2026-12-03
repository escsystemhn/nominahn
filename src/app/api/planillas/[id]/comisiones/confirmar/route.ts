/**
 * Aplicar la plantilla revisada a la planilla de comisiones: reemplaza sus líneas con las
 * del lote. Sólo en borrador; la planilla se confirma después, como cualquier otra.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requerirPermiso } from "@/lib/auth/guard";
import { audit, getClientInfo } from "@/lib/audit";
import { parsearBody, zId } from "@/lib/http/validar";
import { accesoAPlanilla, rechazoDeAcceso } from "@/lib/payroll/alcance-planilla";
import { marcarAplicado, tomarLote } from "@/lib/importacion/lote";
import type { LineaComisionImportada } from "@/lib/importacion/comisiones";
import { cargarContextoComisiones, escribirLineasComisiones } from "@/lib/payroll/planilla-comisiones-bd";

const schema = z.object({ loteId: zId });

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const g = await requerirPermiso("planillas.calcular");
  if (!g.ok) return g.response;
  const { id } = await params;
  const parsed = await parsearBody(req, schema);
  if (!parsed.ok) return parsed.response;

  const planilla = await prisma.planilla.findUnique({
    where: { id },
    select: { id: true, empresaId: true, sucursalId: true, divisionId: true, departamentoId: true, fechaInicio: true, fechaFin: true, mesVentas: true, clase: true, estado: true, totalNeto: true },
  });
  if (!planilla || planilla.clase !== "COMISIONES") return NextResponse.json({ error: "No encontrado" }, { status: 404 });
  const rechazo = rechazoDeAcceso(await accesoAPlanilla(prisma, g.usuario, id));
  if (rechazo) return rechazo;
  if (planilla.estado !== "BORRADOR") {
    return NextResponse.json({ error: "La planilla ya no está en borrador: no se le pueden cambiar las líneas." }, { status: 409 });
  }

  const t = await tomarLote(prisma, parsed.data.loteId, "COMISIONES", g.usuario.id);
  if (!t.ok) return NextResponse.json({ error: t.motivo }, { status: t.codigo });
  const [contenido] = t.lote.filas as unknown as Array<{ planillaId: string; lineas: LineaComisionImportada[] }>;
  if (!contenido || contenido.planillaId !== id) {
    return NextResponse.json({ error: "Ese archivo se revisó para otra planilla." }, { status: 409 });
  }

  // En los minutos entre revisar y aplicar, alguien pudo meter a la misma persona en la
  // planilla de comisiones de otra sucursal del mes.
  const ctx = await cargarContextoComisiones(prisma, planilla);
  const choque = contenido.lineas.find((l) => ctx.enOtraPlanilla.has(l.empleadoId));
  if (choque) {
    return NextResponse.json({
      error: `${choque.codigo} ${choque.nombre} ya está en la planilla de comisiones de ${ctx.enOtraPlanilla.get(choque.empleadoId)} de este mes. Vuelva a revisar el archivo.`,
    }, { status: 409 });
  }

  const totales = await prisma.$transaction(async (tx) => {
    // Se relee dentro de la transacción: otra pestaña pudo confirmarla mientras tanto.
    const actual = await tx.planilla.findUnique({ where: { id }, select: { estado: true } });
    if (actual?.estado !== "BORRADOR") throw new Error("NO_BORRADOR");
    return escribirLineasComisiones(tx, id, contenido.lineas);
  }, { timeout: 30000 }).catch((e: unknown) => {
    if (e instanceof Error && e.message === "NO_BORRADOR") return null;
    throw e;
  });
  if (!totales) return NextResponse.json({ error: "La planilla ya no está en borrador: no se le pueden cambiar las líneas." }, { status: 409 });
  await marcarAplicado(prisma, t.lote.id, { creados: contenido.lineas.length, actualizados: 0 });

  const { ip, userAgent } = getClientInfo(req);
  await audit({
    accion: "IMPORT",
    tabla: "Planilla",
    registroId: id,
    usuarioId: g.usuario.id,
    usuarioEmail: g.usuario.email ?? undefined,
    valorAnterior: { totalNeto: planilla.totalNeto },
    valorNuevo: { importacionComisiones: t.lote.nombreArchivo, loteId: t.lote.id, empleados: contenido.lineas.length, ...totales },
    ip,
    userAgent,
  });

  return NextResponse.json({ empleados: contenido.lineas.length, ...totales });
}
