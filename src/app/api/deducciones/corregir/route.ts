/**
 * «Corregir a un empleado»: ver y cambiar lo que se le descuenta a UNA persona en un
 * período, o dejarlo en cero, sin volver a subir la plantilla (pedido de Edbin, 2026-12-19:
 * «con acceso administrador»). Las reglas están en `lib/payroll/correccion-empleado-bd.ts`.
 *
 *   GET  ?empleadoId=…[&planillaId=…|&tipo=…&desde=…&hasta=…]  → la ficha de esa persona
 *   POST                                                        → guarda y, si su planilla
 *        está en borrador, la recalcula y dice cómo quedó su neto
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requerirPermiso, puede } from "@/lib/auth/guard";
import { empleadoAlAlcance } from "@/lib/auth/alcance-bd";
import { audit, getClientInfo } from "@/lib/audit";
import { parsearBody, zId } from "@/lib/http/validar";
import { ErrorMontos } from "@/lib/importacion/montos-periodo";
import { accesoAPlanilla } from "@/lib/payroll/alcance-planilla";
import { recalcularBorrador } from "@/lib/payroll/calculo-planilla-bd";
import { ErrorCorreccion, cargarFichaCorreccion, guardarCorreccion, type PedidoCorreccion } from "@/lib/payroll/correccion-empleado-bd";
import { money } from "@/lib/payroll/money";
import { TIPOS_PLANILLA, esFechaIso, rangoPeriodo, type PeriodoPlanilla, type TipoPlanillaPeriodo } from "@/lib/payroll/periodos-planilla";

/** Un período de nómina no pasa de un mes. */
const DIAS_MAXIMOS = 31;
const MS_DIA = 86_400_000;

const zPeriodo = z.object({ tipo: z.enum(TIPOS_PLANILLA as [TipoPlanillaPeriodo, ...TipoPlanillaPeriodo[]]), desde: z.string(), hasta: z.string() })
  .refine((p) => esFechaIso(p.desde) && esFechaIso(p.hasta) && p.desde <= p.hasta && (Date.parse(p.hasta) - Date.parse(p.desde)) / MS_DIA < DIAS_MAXIMOS, "período inválido");
const zValor = z.object({ antes: z.number().finite(), nuevo: z.number().finite() });

const schema = z.object({
  empleadoId: zId,
  planillaId: zId.nullish(),
  periodo: zPeriodo.nullish(),
  montos: z.array(z.object({ tipoId: zId, antes: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/), nuevo: z.string().max(40) })).max(200),
  dias: zValor.nullish(),
  horas: z.object({ diurnas: zValor.optional(), mixtas: zValor.optional(), nocturnas: zValor.optional(), feriado: zValor.optional() }).nullish(),
  motivo: z.string().trim().max(300).optional(),
});

type Recalculo = { ok: true; otros: number } | { ok: false; motivo: string };

/**
 * Recalcula el borrador y cuenta a cuántas OTRAS personas les cambió el neto: recalcular toma
 * los datos de hoy de todos, y quien corrigió a uno debe saber si se movió alguien más.
 */
async function recalcularPor(planillaId: string, empleadoId: string) {
  const netos = await prisma.planillaDetalle.findMany({ where: { planillaId }, select: { empleadoId: true, salarioNeto: true } });
  // La corrección ya quedó guardada: un fallo aquí no puede responder como si no se hubiera guardado.
  const r = await recalcularBorrador(planillaId).catch((e: unknown) => {
    console.error("[deducciones/corregir] no se pudo recalcular", e);
    return null;
  });
  if (!r) return { ok: false as const, motivo: "No se pudo recalcular: ábrala y use Recalcular." };
  if (!r.ok) return { ok: false as const, motivo: r.cuerpo.error };
  const antes = new Map(netos.map((n) => [n.empleadoId, money(n.salarioNeto)]));
  const ahora = new Map(r.calculo.detalles.map((d) => [d.empleadoId, d.salarioNeto]));
  const otros = [...new Set([...antes.keys(), ...ahora.keys()])].filter((e) => {
    const a = antes.get(e), b = ahora.get(e);
    return e !== empleadoId && (!a || !b || !a.equals(b));
  }).length;
  return { ok: true as const, otros, anterior: r.anterior, totales: r.calculo.totales };
}

const rechazar = (e: unknown) => {
  if (e instanceof ErrorCorreccion) return NextResponse.json({ error: e.message, ...(e.campos ? { campos: e.campos } : {}) }, { status: e.status });
  if (e instanceof ErrorMontos) return NextResponse.json({ error: e.message }, { status: 409 });
  throw e;
};
const noEncontrado = () => NextResponse.json({ error: "Empleado no encontrado." }, { status: 404 });

export async function GET(req: NextRequest) {
  const g = await requerirPermiso("deducciones.corregir");
  if (!g.ok) return g.response;
  const p = new URL(req.url).searchParams;
  const empleadoId = p.get("empleadoId") ?? "";
  if (!empleadoId || !(await empleadoAlAlcance(g.usuario, empleadoId))) return noEncontrado();

  let periodo: PeriodoPlanilla | null = null;
  if (p.get("desde")) {
    const leido = zPeriodo.safeParse({ tipo: p.get("tipo"), desde: p.get("desde"), hasta: p.get("hasta") });
    if (!leido.success) return NextResponse.json({ error: "Elija un período válido." }, { status: 400 });
    periodo = leido.data;
  }
  try {
    return NextResponse.json(await cargarFichaCorreccion(prisma, { empleadoId, planillaId: p.get("planillaId"), periodo }));
  } catch (e) {
    return rechazar(e);
  }
}

export async function POST(req: NextRequest) {
  const g = await requerirPermiso("deducciones.corregir");
  if (!g.ok) return g.response;
  const parsed = await parsearBody(req, schema);
  if (!parsed.ok) return parsed.response;
  const { empleadoId, planillaId, periodo, montos, dias, horas, motivo } = parsed.data;
  if (!(await empleadoAlAlcance(g.usuario, empleadoId))) return noEncontrado();

  const pedido: PedidoCorreccion = { empleadoId, planillaId, periodo };
  let guardado;
  try {
    guardado = await guardarCorreccion(prisma, pedido, { montos, dias, horas });
  } catch (e) {
    return rechazar(e);
  }
  const { ficha, operaciones, ids } = guardado;
  const planilla = ficha.periodo.planilla;
  const { ip, userAgent } = getClientInfo(req);
  await audit({
    accion: "UPDATE",
    tabla: "DeduccionEmpleado",
    registroId: `correccion:${ficha.empleado.codigo}:${ficha.periodo.desde}`,
    usuarioId: g.usuario.id,
    usuarioEmail: g.usuario.email ?? undefined,
    valorAnterior: Object.fromEntries(operaciones.cambios.map((c) => [c.referencia, c.antes])),
    valorNuevo: {
      correccion: true, empleadoId, codigo: ficha.empleado.codigo, periodo: rangoPeriodo(ficha.periodo.desde, ficha.periodo.hasta),
      planillaId: planilla?.id ?? null, ...(motivo ? { motivo } : {}),
      cambios: Object.fromEntries(operaciones.cambios.map((c) => [c.referencia, c.despues])), ids,
    },
    ip,
    userAgent,
  });

  // Lo guardado ya está: si el recálculo no se pudiera hacer, se dice y se hace con «Recalcular».
  let recalculo: Recalculo | null = null;
  if (planilla) {
    if (!puede(g.usuario, "planillas.calcular") || (await accesoAPlanilla(prisma, g.usuario, planilla.id)) !== "total") {
      recalculo = { ok: false, motivo: "Su cuenta no puede recalcular esta planilla: pídale a quien la calcula que use Recalcular." };
    } else {
      const r = await recalcularPor(planilla.id, empleadoId);
      recalculo = r.ok ? { ok: true, otros: r.otros } : r;
      if (r.ok) {
        await audit({
          accion: "UPDATE", tabla: "Planilla", registroId: planilla.id, usuarioId: g.usuario.id, usuarioEmail: g.usuario.email ?? undefined,
          valorAnterior: r.anterior, valorNuevo: { ...r.totales, recalculada: true, porCorreccion: ficha.empleado.codigo }, ip, userAgent,
        });
      }
    }
  }
  const despues = await cargarFichaCorreccion(prisma, pedido);

  return NextResponse.json({ cambios: operaciones.cambios, antes: ficha.linea, ficha: despues, recalculo });
}
