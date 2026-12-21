import { NextRequest, NextResponse } from "next/server";
import { Prisma, TipoDecimo } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requerirPermiso } from "@/lib/auth/guard";
import { conAlcance, filtroPorEmpleado } from "@/lib/auth/alcance";
import { audit, getClientInfo } from "@/lib/audit";
import { parsearBody } from "@/lib/http/validar";
import {
  calcularDecimo,
  aplicarFiscalidadDecimo,
  ventanaDevengo,
  salarioBasePromedio,
} from "@/lib/payroll/decimos";
import { cargarParametrosLegales } from "@/lib/payroll/parametros-bd";
import { money, CERO, type Money } from "@/lib/payroll/money";
import { ADELANTO_DE, repartirAnticipos } from "@/lib/prestaciones/anticipos";
import { aplicarAnticipos, liberarAnticipos } from "@/lib/prestaciones/anticipos-bd";
import { z } from "zod";
import { validarTransicionDecimo, type EstadoDecimo } from "@/lib/payroll/estado-prestaciones";
import { hoyHN } from "@/lib/utils";
import { zFecha } from "@/lib/http/validar";

const schemaCalcular = z.object({
  tipo: z.enum(TipoDecimo),
  anio: z.number().int().min(2000).max(2100),
  sucursalId: z.string().trim().min(1).optional().nullable(),
  /** Corte del devengo; por defecto el fin de la ventana. */
  hasta: z.coerce.date().optional(),
});

// ─── GET: consulta del acumulado ───────────────────────────────────────────────

export async function GET(req: NextRequest) {
  const g = await requerirPermiso("prestaciones.ver");
  if (!g.ok) return g.response;

  const { searchParams } = new URL(req.url);
  const tipo = searchParams.get("tipo") as TipoDecimo | null;
  const anio = Number(searchParams.get("anio")) || new Date().getUTCFullYear();

  const liquidaciones = await prisma.liquidacionDecimo.findMany({
    where: { anio, ...(tipo ? { tipo } : {}), AND: [filtroPorEmpleado(g.usuario)] },
    include: {
      empleado: {
        select: {
          codigo: true, primerNombre: true, segundoNombre: true,
          primerApellido: true, segundoApellido: true,
        },
      },
    },
    orderBy: { empleado: { primerApellido: "asc" } },
  });

  return NextResponse.json(liquidaciones);
}

// ─── POST: cálculo de la liquidación ───────────────────────────────────────────

export async function POST(req: NextRequest) {
  const g = await requerirPermiso("prestaciones.generar");
  if (!g.ok) return g.response;

  const parsed = await parsearBody(req, schemaCalcular);
  if (!parsed.ok) return parsed.response;
  const { tipo, anio, sucursalId, hasta } = parsed.data;

  const ventana = ventanaDevengo(tipo, anio);

  // Empleados con relación laboral vigente en algún momento de la ventana, sólo
  // los de su alcance: todo lo que sigue (borrar, recalcular, totales) se deriva
  // de esta lista. Pedir una sucursal ajena da cero empleados.
  const empleados = await prisma.empleado.findMany({
    where: conAlcance(
      {
        ...(sucursalId ? { sucursalId } : {}),
        fechaIngreso: { lte: ventana.hasta },
        OR: [{ fechaSalida: null }, { fechaSalida: { gte: ventana.desde } }],
      },
      g.usuario
    ),
    select: {
      id: true, salarioBase: true, fechaIngreso: true, fechaSalida: true,
      historialSalarios: {
        where: { fechaCambio: { gte: ventana.desde, lte: ventana.hasta } },
        orderBy: { fechaCambio: "asc" },
        select: { salarioAnterior: true, salarioNuevo: true, fechaCambio: true },
      },
      // Un finiquito vigente con salida dentro de la ventana ya pagó este décimo.
      liquidacionesFinales: {
        where: { estado: { not: "ANULADA" }, fechaSalida: { gte: ventana.desde, lte: ventana.hasta } },
        select: { fechaSalida: true },
      },
    },
  });

  if (empleados.length === 0) {
    return NextResponse.json({ error: "No hay empleados con servicio en el período" }, { status: 400 });
  }

  // Quien salió con liquidación final dentro de la ventana ya cobró en ella el
  // proporcional de este décimo: calcularlo aquí otra vez lo pagaba dos veces. Si
  // después volvió a ingresar, sólo se excluye si el finiquito es de esta relación
  // (salida en o después del ingreso actual).
  const yaEnFiniquito = new Set(
    empleados
      .filter((e) => e.liquidacionesFinales.some((l) => l.fechaSalida >= e.fechaIngreso))
      .map((e) => e.id)
  );

  // Salario mínimo vigente: base del techo exento de ISR.
  const salMin = await prisma.salarioMinimo.findFirst({
    where: { activo: true },
    orderBy: { anio: "desc" },
    select: { monto: true },
  });
  if (!salMin) {
    return NextResponse.json(
      { error: "No hay salario mínimo configurado: es la base del techo exento de ISR" },
      { status: 409 }
    );
  }

  // Tabla ISR vigente, para gravar el excedente al tramo marginal correcto.
  // La tabla ISR vigente, del mismo cargador que la planilla y los reportes.
  const parametros = await cargarParametrosLegales();

  // El techo exento es de CADA décimo («en cada caso», Ley del ISR, Art. 10): lo
  // que eximió el otro décimo del año no se descuenta.

  const filas: Prisma.LiquidacionDecimoCreateManyInput[] = [];
  let totalDevengado = CERO;
  let totalIsr = CERO;
  let totalAdelantos = CERO;

  // Adelantos de este décimo pagados aparte: los vigentes y los que tomó la liquidación
  // CALCULADA que este cálculo reemplaza. Se restan del neto, sin dejarlo en negativo.
  const adelantos = await prisma.anticipoPrestacion.findMany({
    where: {
      tipo: ADELANTO_DE[tipo],
      anioDecimo: anio,
      empleadoId: { in: empleados.map((e) => e.id) },
      OR: [{ estado: "VIGENTE" }, { estado: "APLICADO", liquidacionDecimo: { anio, tipo, estado: "CALCULADA" } }],
    },
    select: { id: true, empleadoId: true, monto: true, fechaPago: true },
  });
  const repartos = new Map<string, ReturnType<typeof repartirAnticipos> & { considerados: { id: string }[] }>();

  for (const emp of empleados) {
    if (yaEnFiniquito.has(emp.id)) continue;
    // Salario promedio PONDERADO por los días de vigencia de cada importe, sólo en
    // los días que trabajó dentro de la ventana: un aumento en el último mes no debe
    // inflar el décimo entero, ni los meses antes del ingreso contar como salario 0.
    const salarioPromedio = promedioDelPeriodo(emp, ventana, hasta);

    const devengo = calcularDecimo({
      tipo,
      anio,
      fechaIngreso: emp.fechaIngreso,
      fechaSalida: emp.fechaSalida,
      salarioPromedio,
      hasta,
    });

    if (devengo.diasComputados <= 0) continue;

    const fiscal = aplicarFiscalidadDecimo({
      montoDevengado: devengo.montoDevengado,
      salarioMinimo: salMin.monto,
      // Renta ordinaria anual estimada: doce veces el salario promedio.
      rentaOrdinariaAnual: money(salarioPromedio).times(12),
      parametros,
    });

    const susAdelantos = adelantos.filter((a) => a.empleadoId === emp.id);
    const reparto = repartirAnticipos(susAdelantos, fiscal.montoNeto);
    if (susAdelantos.length > 0) repartos.set(emp.id, { ...reparto, considerados: susAdelantos });

    filas.push({
      empleadoId: emp.id,
      tipo,
      anio,
      periodoDesde: devengo.periodoDesde,
      periodoHasta: devengo.periodoHasta,
      diasComputados: devengo.diasComputados,
      salarioPromedio: devengo.salarioPromedio,
      montoDevengado: devengo.montoDevengado,
      montoExento: fiscal.montoExento,
      montoGravado: fiscal.montoGravado,
      isrRetenido: fiscal.isrRetenido,
      montoPagado: money(fiscal.montoNeto).minus(reparto.aplicado),
      adelantos: reparto.aplicado,
      observaciones: reparto.aplicado.greaterThan(0)
        ? `Se restan ${reparto.aplicado.toFixed(2)} de adelantos ya pagados.` +
          (reparto.exceso.greaterThan(0) ? ` El adelanto supera el neto en ${reparto.exceso.toFixed(2)}: ese exceso no se descuenta de otros conceptos.` : "")
        : null,
      estado: "CALCULADA",
      esProporcional: devengo.esProporcional,
      calculadoPor: g.usuario.id,
    });

    totalDevengado = totalDevengado.plus(devengo.montoDevengado);
    totalIsr = totalIsr.plus(fiscal.isrRetenido);
    totalAdelantos = totalAdelantos.plus(reparto.aplicado);
  }

  if (filas.length === 0) {
    return NextResponse.json(
      {
        error: yaEnFiniquito.size > 0
          ? `Ningún empleado devengó días en el período fuera de los ${yaEnFiniquito.size} que ya lo cobraron en su liquidación final`
          : "Ningún empleado devengó días en el período",
      },
      { status: 400 }
    );
  }

  // Recalcular sustituye la liquidación anterior del mismo año y tipo, salvo la
  // que ya se pagó: un pago ejecutado no se reescribe.
  const yaPagadas = await prisma.liquidacionDecimo.count({
    where: { anio, tipo, estado: "PAGADA", empleadoId: { in: filas.map((f) => f.empleadoId) } },
  });
  if (yaPagadas > 0) {
    return NextResponse.json(
      { error: `Hay ${yaPagadas} liquidación(es) de este décimo ya PAGADAS: anúlelas antes de recalcular` },
      { status: 409 }
    );
  }

  // Se reemplaza lo calculado (sin pagar) de los recalculados y de los que ya lo
  // cobraron en su finiquito: a éstos no les queda nada que pagar aquí.
  const reemplazados = [...filas.map((f) => f.empleadoId), ...yaEnFiniquito];
  await prisma.$transaction(async (tx) => {
    // Los adelantos que tenía la liquidación que se reemplaza vuelven a quedar libres…
    await liberarAnticipos(tx, { liquidacionDecimo: { anio, tipo, estado: "CALCULADA", empleadoId: { in: reemplazados } } });
    await tx.liquidacionDecimo.deleteMany({
      where: { anio, tipo, estado: "CALCULADA", empleadoId: { in: reemplazados } },
    });
    await tx.liquidacionDecimo.createMany({ data: filas });
    // …y se aplican a la nueva.
    if (repartos.size > 0) {
      const nuevas = await tx.liquidacionDecimo.findMany({
        where: { anio, tipo, empleadoId: { in: [...repartos.keys()] } },
        select: { id: true, empleadoId: true },
      });
      for (const n of nuevas) {
        const r = repartos.get(n.empleadoId);
        if (r) await aplicarAnticipos(tx, r.considerados, r.partes, { liquidacionDecimoId: n.id });
      }
    }
  }, { timeout: 30000 });

  const { ip, userAgent } = getClientInfo(req);
  await audit({
    accion: "CREATE",
    tabla: "LiquidacionDecimo",
    registroId: `${tipo}-${anio}`,
    usuarioId: g.usuario.id,
    usuarioEmail: g.usuario.email ?? undefined,
    valorNuevo: {
      tipo, anio, sucursalId: sucursalId ?? null,
      empleados: filas.length,
      yaEnFiniquito: yaEnFiniquito.size,
      totalDevengado, totalIsr, totalAdelantos,
    },
    ip,
    userAgent,
  });

  return NextResponse.json(
    {
      tipo,
      anio,
      empleados: filas.length,
      /** Personas que no entran porque su liquidación final ya pagó este décimo. */
      yaEnFiniquito: yaEnFiniquito.size,
      totalDevengado: totalDevengado.toFixed(2),
      totalIsr: totalIsr.toFixed(2),
      totalAdelantos: totalAdelantos.toFixed(2),
      periodoDesde: ventana.desde,
      periodoHasta: ventana.hasta,
    },
    { status: 201 }
  );
}

// ─── PATCH: registrar el pago o anular, en lote ────────────────────────────────

const schemaEstado = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(2000),
  estado: z.enum(["PAGADA", "ANULADA"]),
  motivo: z.string().trim().max(500).optional(),
  fechaPago: zFecha.optional(),
});

export async function PATCH(req: NextRequest) {
  const g = await requerirPermiso(["prestaciones.generar", "prestaciones.pagar", "prestaciones.anular_pagada"]);
  if (!g.ok) return g.response;

  const parsed = await parsearBody(req, schemaEstado);
  if (!parsed.ok) return parsed.response;
  const { ids, estado, motivo, fechaPago } = parsed.data;

  // Una fila fuera de su alcance cuenta como inexistente, y eso rechaza el lote entero.
  const filas = await prisma.liquidacionDecimo.findMany({
    where: { id: { in: ids }, AND: [filtroPorEmpleado(g.usuario)] },
    select: { id: true, estado: true, observaciones: true },
  });
  if (filas.length !== ids.length) {
    return NextResponse.json({ error: "Alguna de las liquidaciones no existe" }, { status: 404 });
  }

  // Todas o ninguna: un lote a medias es lo que después no cuadra con el banco.
  for (const f of filas) {
    const v = validarTransicionDecimo(f.estado as EstadoDecimo, estado, g.usuario.permisos, motivo);
    if (!v.ok) return NextResponse.json({ error: v.error, id: f.id }, { status: v.status });
  }

  const fecha = fechaPago ?? hoyHN();
  await prisma.$transaction(async (tx) => {
    if (estado === "PAGADA") {
      await tx.liquidacionDecimo.updateMany({
        where: { id: { in: ids } },
        data: { estado: "PAGADA", fechaPago: fecha, pagadoPor: g.usuario.id ?? null },
      });
    } else {
      const nota = `Anulada el ${new Date().toISOString().slice(0, 10)}${motivo ? `: ${motivo}` : ""}`;
      // Sus adelantos vuelven a quedar por rebajar.
      await liberarAnticipos(tx, { liquidacionDecimoId: { in: ids } });
      for (const f of filas) {
        await tx.liquidacionDecimo.update({
          where: { id: f.id },
          data: { estado: "ANULADA", observaciones: f.observaciones ? `${f.observaciones}\n${nota}` : nota },
        });
      }
    }
  });

  const { ip, userAgent } = getClientInfo(req);
  await audit({
    accion: "UPDATE",
    tabla: "LiquidacionDecimo",
    registroId: ids.length === 1 ? ids[0] : `lote-${ids.length}`,
    usuarioId: g.usuario.id,
    usuarioEmail: g.usuario.email ?? undefined,
    valorNuevo: { estado, ids, motivo: motivo ?? undefined, fechaPago: estado === "PAGADA" ? fecha : undefined },
    ip,
    userAgent,
  });

  return NextResponse.json({ ok: true, actualizadas: ids.length });
}

/**
 * Salario promedio del período, ponderado por los días de vigencia de cada
 * importe según el historial de cambios salariales, sólo en los días que la persona
 * trabajó dentro de la ventana (del ingreso, o del inicio de la ventana, a la salida o
 * al corte). Ver `salarioBasePromedio`.
 *
 * Sin historial en ese tramo, el salario actual estuvo vigente todo el tiempo.
 */
function promedioDelPeriodo(
  emp: {
    salarioBase: Prisma.Decimal;
    fechaIngreso: Date;
    fechaSalida: Date | null;
    historialSalarios: { salarioAnterior: Prisma.Decimal; salarioNuevo: Prisma.Decimal; fechaCambio: Date }[];
  },
  ventana: { desde: Date; hasta: Date },
  corte?: Date
): Money {
  const desde = emp.fechaIngreso > ventana.desde ? emp.fechaIngreso : ventana.desde;
  let hasta = ventana.hasta;
  if (emp.fechaSalida && emp.fechaSalida < hasta) hasta = emp.fechaSalida;
  if (corte && corte < hasta) hasta = corte;
  return salarioBasePromedio(emp.salarioBase, emp.historialSalarios, desde, hasta);
}
