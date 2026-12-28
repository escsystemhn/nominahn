/**
 * Planillas de comisiones. Sólo con el módulo encendido en Configuración (`PLANILLA_COMISIONES`).
 *
 *   GET  → las que están en borrador y esta cuenta puede llenar: las que ofrece Deducciones →
 *          Importar al elegir «Comisiones» (pedido de Edbin, 2026-12-28).
 *   POST → crear una: una sucursal (o un grupo entero) y un mes de pago, en borrador y sin
 *          líneas. Las líneas llegan después con la plantilla (`/api/planillas/[id]/comisiones`).
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { puede, requerirPermiso } from "@/lib/auth/guard";
import { alcanceEsTotal, filtroSucursales } from "@/lib/auth/alcance";
import { audit, getClientInfo } from "@/lib/audit";
import { parsearBody, zId, zIdOpcional } from "@/lib/http/validar";
import { accesoAPlanilla, alcanceCubreUnidad } from "@/lib/payroll/alcance-planilla";
import { contarQuienesGananComisiones } from "@/lib/payroll/planilla-comisiones-bd";
import { asegurarTipoRapFijo } from "@/lib/payroll/rap-manual-bd";
import { ESTADOS_OCUPAN_PERIODO, textoEstadoPlanilla, type EstadoPlanilla } from "@/lib/payroll/estado-planilla";
import { divisionesHabilitadas, validarAlcanceOrg } from "@/lib/organizacion/estructura-bd";
import { comisionesHabilitadas } from "@/lib/payroll/comisiones-config";
import { errorDeMeses, mesDeFecha, nombreMes, rangoDelMes } from "@/lib/payroll/planilla-comisiones";
import { describirAlcance } from "@/lib/organizacion/estructura";

const schema = z.object({
  empresaId: zId,
  sucursalId: zIdOpcional,
  divisionId: zIdOpcional,
  /** «AAAA-MM» del mes en que se pagan. */
  mesPago: z.string().trim(),
  /** «AAAA-MM» del mes de las ventas. */
  mesVentas: z.string().trim(),
});

const APAGADO = "La planilla de comisiones no está habilitada. Se habilita en Configuración → Módulos opcionales.";

export async function GET() {
  // Llenarla es de quien calcula planillas, igual que en la planilla misma.
  const g = await requerirPermiso("planillas.calcular");
  if (!g.ok) return g.response;
  if (!(await comisionesHabilitadas(prisma))) return NextResponse.json({ error: APAGADO }, { status: 403 });

  const planillas = await prisma.planilla.findMany({
    where: {
      clase: "COMISIONES", estado: "BORRADOR",
      ...(alcanceEsTotal(g.usuario) ? {} : { sucursal: filtroSucursales(g.usuario) }),
    },
    select: {
      id: true, empresaId: true, sucursalId: true, divisionId: true, departamentoId: true, fechaInicio: true, fechaFin: true, mesVentas: true,
      sucursal: { select: { nombre: true } }, division: { select: { nombre: true } }, departamento: { select: { nombre: true } },
      _count: { select: { detalles: true } },
    },
    orderBy: [{ fechaInicio: "desc" }, { sucursal: { nombre: "asc" } }],
    take: 100,
  });
  // Con alcance limitado, sólo las que el POST del archivo dejaría llenar.
  const llenables = alcanceEsTotal(g.usuario)
    ? planillas
    : (await Promise.all(planillas.map(async (p) =>
        alcanceCubreUnidad(g.usuario, p) && (await accesoAPlanilla(prisma, g.usuario, p.id)) === "total" ? p : null))).filter((p) => p !== null);

  return NextResponse.json({
    planillas: await Promise.all(llenables.map(async (p) => ({
      id: p.id,
      // La unidad como la nombra la planilla: la más concreta («Pagsa SPS») o el grupo.
      unidad: p.departamento?.nombre ?? p.division?.nombre ?? describirAlcance(p),
      mesPago: nombreMes(mesDeFecha(p.fechaInicio)),
      mesVentas: p.mesVentas ? nombreMes(mesDeFecha(p.mesVentas)) : null,
      lineas: p._count.detalles,
      marcados: await contarQuienesGananComisiones(prisma, p),
    }))),
    puedeAsignar: puede(g.usuario, "deducciones.configurar"),
  });
}

export async function POST(req: NextRequest) {
  const g = await requerirPermiso("planillas.calcular");
  if (!g.ok) return g.response;
  if (!(await comisionesHabilitadas(prisma))) {
    return NextResponse.json({ error: APAGADO }, { status: 403 });
  }

  const parsed = await parsearBody(req, schema);
  if (!parsed.ok) return parsed.response;
  const { empresaId, mesPago, mesVentas } = parsed.data;
  const errorMeses = errorDeMeses(mesPago, mesVentas);
  if (errorMeses) return NextResponse.json({ error: errorMeses }, { status: 400 });

  // Una planilla de comisiones es de UNA sucursal: con divisiones, la división (la «Sucursal»
  // de la jerarquía); sin ellas, la sucursal. Con divisiones también puede ser de un grupo
  // entero (Edbin, 2026-12-24: la hoja de E.GEO trae SPS, Tegucigalpa y Tocoa juntas). Nunca de
  // toda la empresa.
  const conDivisiones = await divisionesHabilitadas(prisma);
  const verificado = await validarAlcanceOrg(
    prisma,
    { sucursalId: parsed.data.sucursalId, divisionId: parsed.data.divisionId, departamentoId: null },
    { empresaId, divisiones: conDivisiones }
  );
  if (!verificado.ok) return NextResponse.json({ error: verificado.error }, { status: 400 });
  const alcance = verificado.alcance;
  if (!alcance.sucursalId) {
    return NextResponse.json({ error: "Elija el grupo o la sucursal de la planilla de comisiones." }, { status: 400 });
  }
  if (!alcanceCubreUnidad(g.usuario, alcance)) {
    return NextResponse.json({ error: "Esa unidad está fuera del alcance de su cuenta." }, { status: 403 });
  }

  const { desde, hasta } = rangoDelMes(mesPago);
  const yaExiste = await prisma.planilla.findFirst({
    where: {
      empresaId, clase: "COMISIONES", sucursalId: alcance.sucursalId, divisionId: alcance.divisionId, departamentoId: null,
      fechaInicio: desde, fechaFin: hasta, estado: { in: [...ESTADOS_OCUPAN_PERIODO] as EstadoPlanilla[] },
    },
    select: { id: true, estado: true },
  });
  if (yaExiste) {
    return NextResponse.json({
      error: yaExiste.estado === "BORRADOR"
        ? "Ya hay una planilla de comisiones en borrador para esta sucursal y este mes: ábrala para importar o corregir."
        : `Ya existe una planilla de comisiones ${textoEstadoPlanilla(yaExiste.estado)} para esta sucursal y este mes. Anúlela antes de hacer otra.`,
      planillaId: yaExiste.id,
    }, { status: 409 });
  }
  // La del grupo entero y la de una de sus sucursales no conviven en el mismo mes: cubrirían a
  // las mismas personas y nadie sabría en cuál subir el archivo.
  if (conDivisiones) {
    const encimada = await prisma.planilla.findFirst({
      where: {
        empresaId, clase: "COMISIONES", sucursalId: alcance.sucursalId, departamentoId: null,
        divisionId: alcance.divisionId ? null : { not: null },
        fechaInicio: desde, fechaFin: hasta, estado: { in: [...ESTADOS_OCUPAN_PERIODO] as EstadoPlanilla[] },
      },
      select: { id: true, division: { select: { nombre: true } }, sucursal: { select: { nombre: true } } },
    });
    if (encimada) {
      return NextResponse.json({
        error: alcance.divisionId
          ? `Ya hay una planilla de comisiones de todo ${encimada.sucursal?.nombre ?? "el grupo"} para este mes: esta sucursal va en esa.`
          : `Ya hay una planilla de comisiones de ${encimada.division?.nombre ?? "una de sus sucursales"} para este mes: anúlela para hacer la del grupo entero, o haga una por sucursal.`,
        planillaId: encimada.id,
      }, { status: 409 });
    }
  }

  // La plantilla trae la columna del aporte RAP del trabajador: su tipo tiene que existir.
  await asegurarTipoRapFijo(prisma);
  let id: string;
  try {
    const p = await prisma.planilla.create({
      data: {
        empresaId, sucursalId: alcance.sucursalId, divisionId: alcance.divisionId, departamentoId: null,
        // `tipo` no se usa en una de comisiones; MENSUAL porque abarca el mes de pago.
        tipo: "MENSUAL", clase: "COMISIONES", estado: "BORRADOR",
        fechaInicio: desde, fechaFin: hasta, mesVentas: rangoDelMes(mesVentas).desde,
      },
      select: { id: true },
    });
    id = p.id;
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      return NextResponse.json({ error: "Otra planilla de comisiones para esta sucursal y este mes acaba de crearse. Recargue la lista." }, { status: 409 });
    }
    throw e;
  }

  const { ip, userAgent } = getClientInfo(req);
  await audit({
    accion: "CREATE",
    tabla: "Planilla",
    registroId: id,
    usuarioId: g.usuario.id,
    usuarioEmail: g.usuario.email ?? undefined,
    valorNuevo: { clase: "COMISIONES", empresaId, ...alcance, mesPago, mesVentas },
    ip,
    userAgent,
  });

  return NextResponse.json({ id }, { status: 201 });
}
