/**
 * Marcar «Gana comisiones» desde la planilla de comisiones, a quienes la revisión del archivo
 * encontró sin la marca (pedido de Edbin, 2026-12-24: identificar a los vendedores con una
 * casilla). Es lo mismo que marcarlos uno por uno en su ficha: pide `empleados.editar` y queda
 * en la bitácora de cada empleado. Sólo a personas de la unidad de la planilla y del alcance
 * de la cuenta.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requerirPermiso } from "@/lib/auth/guard";
import { alcanzaEmpleado } from "@/lib/auth/alcance";
import { audit, getClientInfo } from "@/lib/audit";
import { parsearBody, zId } from "@/lib/http/validar";
import { accesoAPlanilla, rechazoDeAcceso } from "@/lib/payroll/alcance-planilla";
import { esDeLaUnidad } from "@/lib/payroll/planilla-comisiones-bd";
import { nombreCompleto } from "@/lib/utils";

const schema = z.object({ empleadoIds: z.array(zId).min(1).max(500) });

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const g = await requerirPermiso("empleados.editar");
  if (!g.ok) return g.response;
  const { id } = await params;
  const parsed = await parsearBody(req, schema);
  if (!parsed.ok) return parsed.response;

  const planilla = await prisma.planilla.findUnique({
    where: { id },
    select: { id: true, clase: true, estado: true, sucursalId: true, divisionId: true, departamentoId: true },
  });
  if (!planilla || planilla.clase !== "COMISIONES") return NextResponse.json({ error: "No encontrado" }, { status: 404 });
  const rechazo = rechazoDeAcceso(await accesoAPlanilla(prisma, g.usuario, id));
  if (rechazo) return rechazo;
  if (planilla.estado !== "BORRADOR") {
    return NextResponse.json({ error: "La planilla ya no está en borrador: márquelos en su ficha (Empleados → Editar)." }, { status: 409 });
  }

  const ids = [...new Set(parsed.data.empleadoIds)];
  const empleados = await prisma.empleado.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, codigo: true, primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true,
      sucursalId: true, departamentoId: true, aplicaComisiones: true, departamento: { select: { divisionId: true } },
    },
  });
  // Quien no existe o está fuera de su alcance responde igual: no se revela quién existe.
  if (empleados.length !== ids.length || empleados.some((e) => !alcanzaEmpleado(g.usuario, e))) {
    return NextResponse.json({ error: "Alguno de esos empleados no existe o está fuera del alcance de su cuenta." }, { status: 404 });
  }
  const ajeno = empleados.find((e) => !esDeLaUnidad(planilla, e));
  if (ajeno) {
    return NextResponse.json({ error: `${ajeno.codigo} ${nombreCompleto(ajeno)} no es de la unidad de esta planilla: no se marca desde aquí.` }, { status: 400 });
  }

  const porMarcar = empleados.filter((e) => !e.aplicaComisiones);
  if (porMarcar.length > 0) {
    await prisma.empleado.updateMany({ where: { id: { in: porMarcar.map((e) => e.id) } }, data: { aplicaComisiones: true } });
    const { ip, userAgent } = getClientInfo(req);
    for (const e of porMarcar) {
      await audit({
        accion: "UPDATE",
        tabla: "Empleado",
        registroId: e.id,
        usuarioId: g.usuario.id,
        usuarioEmail: g.usuario.email ?? undefined,
        valorAnterior: { aplicaComisiones: false },
        valorNuevo: { aplicaComisiones: true, desdePlanillaComisiones: id },
        ip,
        userAgent,
      });
    }
  }

  return NextResponse.json({ marcados: porMarcar.length });
}
