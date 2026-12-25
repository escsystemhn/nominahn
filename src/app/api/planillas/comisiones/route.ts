/**
 * Crear una planilla de comisiones: una sucursal (o un grupo entero) y un mes de pago, en
 * borrador y sin líneas. Las líneas llegan después con la plantilla (`/api/planillas/[id]/comisiones`).
 * Sólo con el módulo encendido en Configuración (`PLANILLA_COMISIONES`).
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requerirPermiso } from "@/lib/auth/guard";
import { audit, getClientInfo } from "@/lib/audit";
import { parsearBody, zId, zIdOpcional } from "@/lib/http/validar";
import { alcanceCubreUnidad } from "@/lib/payroll/alcance-planilla";
import { asegurarTipoRapFijo } from "@/lib/payroll/rap-manual-bd";
import { ESTADOS_OCUPAN_PERIODO, textoEstadoPlanilla, type EstadoPlanilla } from "@/lib/payroll/estado-planilla";
import { divisionesHabilitadas, validarAlcanceOrg } from "@/lib/organizacion/estructura-bd";
import { comisionesHabilitadas } from "@/lib/payroll/comisiones-config";
import { errorDeMeses, rangoDelMes } from "@/lib/payroll/planilla-comisiones";

const schema = z.object({
  empresaId: zId,
  sucursalId: zIdOpcional,
  divisionId: zIdOpcional,
  /** «AAAA-MM» del mes en que se pagan. */
  mesPago: z.string().trim(),
  /** «AAAA-MM» del mes de las ventas. */
  mesVentas: z.string().trim(),
});

export async function POST(req: NextRequest) {
  const g = await requerirPermiso("planillas.calcular");
  if (!g.ok) return g.response;
  if (!(await comisionesHabilitadas(prisma))) {
    return NextResponse.json({ error: "La planilla de comisiones no está habilitada. Se habilita en Configuración → Módulos opcionales." }, { status: 403 });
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
