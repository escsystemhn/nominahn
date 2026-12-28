/**
 * Formato de captura de la PLANILLA DE COMISIONES (2026-12-24, pedido de Edbin: «generar la
 * plantilla de deducciones para las comisiones de la misma forma que las ordinarias»). El mismo
 * Excel que el formato por sucursal o por grupo, con los marcados «Gana comisiones»: la comisión,
 * la retención del ISR y la del RAP, las deducciones del formato de la empresa y los totales. Ver
 * `construirFormatoComisiones` en `lib/importacion/formato-captura.ts`.
 *
 *   GET  → los grupos del alcance con sus sucursales y cuántos marcados tiene cada una, las
 *          planillas de comisiones que ya existen y las columnas.
 *   POST { sucursalId, divisionId, mesPago, mesVentas, columnas, recordar } → el .xlsx.
 *
 * Sale lleno con lo que ya tiene la planilla de comisiones del mes, si existe. Se sube en
 * Deducciones → Importar con «Comisiones» en «Planilla», o en la planilla misma («Llenar con la
 * plantilla»); su hoja oculta dice de qué grupo,
 * sucursal y mes es, para que valga aunque la planilla se cree después de descargarlo.
 *
 * Con la estructura de grupos, el grupo es la `Sucursal` y cada sucursal, una `Division`
 * (`divisionId` null: todas). Sin divisiones, la unidad es la `Sucursal`, como en la planilla.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requerirPermiso, puede } from "@/lib/auth/guard";
import { conAlcance, filtroSucursales } from "@/lib/auth/alcance";
import { audit, getClientInfo } from "@/lib/audit";
import { parsearBody, zId } from "@/lib/http/validar";
import { cabecerasXlsx } from "@/lib/importacion/xlsx";
import { etiquetaTipo, type TipoColumna } from "@/lib/importacion/montos-periodo";
import {
  MAX_EMPLEADOS_FORMATO,
  SIN_PII_FORMATO,
  columnasDelFormato,
  construirFormatoComisiones,
  formatoConColumnasDeComisiones,
  guardarFormato,
  leerFormatoGuardado,
  nombreArchivoFormatoComisiones,
  unidadesDe,
  type SeccionFormato,
} from "@/lib/importacion/formato-captura";
import { divisionesHabilitadas, jerarquiaNominaHabilitada } from "@/lib/organizacion/estructura-bd";
import { etiquetasNiveles } from "@/lib/organizacion/estructura";
import { ESTADOS_QUE_COBRAN } from "@/lib/payroll/elegibles";
import { ESTADOS_OCUPAN_PERIODO } from "@/lib/payroll/estado-planilla";
import { CODIGO_ISR_FIJO, CODIGO_RAP_FIJO } from "@/lib/payroll/deducciones";
import { CERO, money, type Money } from "@/lib/payroll/money";
import { comisionesHabilitadas } from "@/lib/payroll/comisiones-config";
import { asegurarTipoRapFijo } from "@/lib/payroll/rap-manual-bd";
import { tiposDeComisiones } from "@/lib/payroll/planilla-comisiones-bd";
import { PATRON_MES, errorDeMeses, mesDeFecha, nombreMes, rangoDelMes } from "@/lib/payroll/planilla-comisiones";
import { nombreCompleto } from "@/lib/utils";

const APAGADO = "La planilla de comisiones no está habilitada: se enciende en Configuración → Sistema → Módulos opcionales.";

const schema = z.object({
  sucursalId: zId,
  /** La sucursal del grupo; null, todas. */
  divisionId: zId.nullable().default(null),
  mesPago: z.string().regex(PATRON_MES, "Elija el mes de pago."),
  mesVentas: z.string().regex(PATRON_MES, "Elija el mes de las ventas."),
  /** Las deducciones de la empresa, en su orden; la retención del ISR y la del RAP van siempre. */
  columnas: z.array(z.string().trim().min(1).max(30)).max(100),
  recordar: z.boolean().default(false),
});

const esDeLey = (codigo: string) => codigo === CODIGO_ISR_FIJO || codigo === CODIGO_RAP_FIJO;

/** Hace dos años: las planillas de comisiones que el formulario necesita conocer. */
const desdeHaceDosAnios = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear() - 2, d.getUTCMonth(), 1));
};

export async function GET() {
  const g = await requerirPermiso("deducciones.exportar");
  if (!g.ok) return g.response;
  if (!puede(g.usuario, "empleados.pii")) return NextResponse.json({ error: SIN_PII_FORMATO }, { status: 403 });
  if (!(await comisionesHabilitadas(prisma))) return NextResponse.json({ error: APAGADO }, { status: 404 });

  const [conDivisiones, jerarquia, sucursales, conteo, tipos, guardado] = await Promise.all([
    divisionesHabilitadas(prisma),
    jerarquiaNominaHabilitada(prisma),
    prisma.sucursal.findMany({
      where: { ...filtroSucursales(g.usuario), activa: true },
      select: {
        id: true, nombre: true,
        divisiones: { select: { id: true, nombre: true }, orderBy: { nombre: "asc" } },
        departamentos: { select: { id: true, divisionId: true } },
      },
      orderBy: { nombre: "asc" },
    }),
    prisma.empleado.groupBy({
      by: ["departamentoId"],
      where: conAlcance({ aplicaComisiones: true, estado: { in: [...ESTADOS_QUE_COBRAN] } }, g.usuario),
      _count: { _all: true },
    }),
    tiposDeComisiones(prisma),
    leerFormatoGuardado(prisma),
  ]);
  const planillas = await prisma.planilla.findMany({
    where: {
      clase: "COMISIONES", estado: { in: [...ESTADOS_OCUPAN_PERIODO] }, fechaInicio: { gte: desdeHaceDosAnios() },
      sucursalId: { in: sucursales.map((s) => s.id) },
    },
    select: { id: true, sucursalId: true, divisionId: true, departamentoId: true, fechaInicio: true, mesVentas: true, estado: true, _count: { select: { detalles: true } } },
  });
  const et = etiquetasNiveles(jerarquia);
  const marcados = new Map(conteo.map((c) => [c.departamentoId, c._count._all]));
  const suma = (deptos: ReadonlyArray<{ id: string }>) => deptos.reduce((n, d) => n + (marcados.get(d.id) ?? 0), 0);

  return NextResponse.json({
    etiquetas: { grupo: et.sucursal, sucursal: et.division, sucursales: et.divisiones, todas: et.todasDivisiones },
    conDivisiones,
    grupos: sucursales.map((s) => ({
      id: s.id,
      nombre: s.nombre,
      marcados: suma(s.departamentos),
      sucursales: conDivisiones
        ? s.divisiones.map((v) => ({ id: v.id, nombre: v.nombre, marcados: suma(s.departamentos.filter((d) => d.divisionId === v.id)) }))
        : [],
    })),
    planillas: planillas.map((p) => ({
      id: p.id, sucursalId: p.sucursalId, divisionId: p.divisionId, departamentoId: p.departamentoId,
      mesPago: mesDeFecha(p.fechaInicio), mesVentas: p.mesVentas ? mesDeFecha(p.mesVentas) : null, estado: p.estado, lineas: p._count.detalles,
    })),
    // La retención del ISR y la del RAP van siempre: aquí sólo las que se eligen y ordenan.
    columnas: columnasDelFormato(tipos.filter((t) => !esDeLey(t.codigo)), guardado).map(({ tipo: t, incluida }) => ({ codigo: t.codigo, etiqueta: etiquetaTipo(t), incluida })),
    puedeRecordar: puede(g.usuario, "deducciones.configurar"),
  });
}

export async function POST(req: NextRequest) {
  const g = await requerirPermiso("deducciones.exportar");
  if (!g.ok) return g.response;
  if (!puede(g.usuario, "empleados.pii")) return NextResponse.json({ error: SIN_PII_FORMATO }, { status: 403 });
  if (!(await comisionesHabilitadas(prisma))) return NextResponse.json({ error: APAGADO }, { status: 404 });

  const parsed = await parsearBody(req, schema);
  if (!parsed.ok) return parsed.response;
  const b = parsed.data;
  const errorMeses = errorDeMeses(b.mesPago, b.mesVentas);
  if (errorMeses) return NextResponse.json({ error: errorMeses }, { status: 400 });

  const [conDivisiones, jerarquia] = await Promise.all([divisionesHabilitadas(prisma), jerarquiaNominaHabilitada(prisma)]);
  if (b.divisionId && !conDivisiones) return NextResponse.json({ error: "La estructura no tiene sucursales dentro de los grupos." }, { status: 400 });
  // El grupo tiene que estar en el alcance de quien descarga.
  const sucursal = await prisma.sucursal.findFirst({
    where: { ...filtroSucursales(g.usuario), id: b.sucursalId, activa: true },
    select: {
      id: true, nombre: true, empresa: { select: { nombre: true } },
      divisiones: { select: { id: true, nombre: true } },
      departamentos: { select: { id: true, nombre: true, codigo: true, divisionId: true } },
    },
  });
  if (!sucursal) return NextResponse.json({ error: "El grupo no existe o está fuera de su alcance." }, { status: 404 });
  const division = b.divisionId ? sucursal.divisiones.find((v) => v.id === b.divisionId) ?? null : null;
  if (b.divisionId && !division) return NextResponse.json({ error: "Esa sucursal no es de ese grupo." }, { status: 404 });
  const et = etiquetasNiveles(jerarquia);
  // Como la nombra la planilla de comisiones: la sucursal más concreta («Pagsa SPS») o el grupo.
  const unidad = division?.nombre ?? sucursal.nombre;
  const pago = nombreMes(b.mesPago);
  const inicioPago = rangoDelMes(b.mesPago).desde;

  // La planilla de comisiones de esa unidad y mes, si ya existe; y las que harían imposible subirlo.
  const delMes = await prisma.planilla.findMany({
    where: { clase: "COMISIONES", sucursalId: sucursal.id, fechaInicio: inicioPago, estado: { in: [...ESTADOS_OCUPAN_PERIODO] } },
    select: { id: true, divisionId: true, departamentoId: true, mesVentas: true, division: { select: { nombre: true } } },
  });
  const existente = delMes.find((p) => (p.divisionId ?? null) === b.divisionId && !p.departamentoId) ?? null;
  if (!existente) {
    const porSucursal = delMes.filter((p) => p.divisionId);
    if (!b.divisionId && porSucursal.length) {
      const cuales = [...new Set(porSucursal.map((p) => p.division?.nombre ?? ""))].filter(Boolean).join(", ");
      return NextResponse.json({
        error: `En ${pago} ya hay planilla de comisiones por ${et.division.toLowerCase()} (${cuales}): el formato de todo ${sucursal.nombre} no se podría subir en ninguna. Elija la ${et.division.toLowerCase()}.`,
      }, { status: 409 });
    }
    if (b.divisionId && delMes.some((p) => !p.divisionId && !p.departamentoId)) {
      return NextResponse.json({
        error: `En ${pago} ya hay una planilla de comisiones de todo ${sucursal.nombre}: descargue el formato de «${et.todasDivisiones}».`,
      }, { status: 409 });
    }
  }
  // Las ventas son las de la planilla, si ya existe.
  const mesVentas = existente?.mesVentas ? mesDeFecha(existente.mesVentas) : b.mesVentas;

  // Las columnas: la retención del ISR y la del RAP primero, luego las elegidas, en su orden.
  await asegurarTipoRapFijo(prisma);
  const tipos = await tiposDeComisiones(prisma);
  const porCodigo = new Map(tipos.map((t) => [t.codigo, t]));
  const desconocida = b.columnas.find((c) => !porCodigo.has(c) || esDeLey(c));
  if (desconocida) return NextResponse.json({ error: `«${desconocida}» no es un tipo de deducción que se pueda elegir aquí.` }, { status: 400 });
  const elegidas = [...new Set(b.columnas)].map((c) => porCodigo.get(c)!);
  const deLey = [CODIGO_ISR_FIJO, CODIGO_RAP_FIJO].map((c) => porCodigo.get(c)).filter((t): t is TipoColumna => !!t);

  const unidades = unidadesDe([sucursal], conDivisiones, et.sinDivision).filter((u) => !b.divisionId || u.divisionId === b.divisionId);
  const inicioVentas = rangoDelMes(mesVentas).desde;
  const lineaDelMes = { planilla: { clase: "COMISIONES" as const, fechaInicio: inicioPago, estado: { in: [...ESTADOS_OCUPAN_PERIODO] } } };
  const empleados = await prisma.empleado.findMany({
    where: conAlcance({
      departamentoId: { in: unidades.flatMap((u) => u.departamentos.map((d) => d.id)) },
      OR: [
        // Los que ganan comisiones y cobran, o salieron desde el inicio del mes de ventas…
        { aplicaComisiones: true, OR: [{ estado: { in: [...ESTADOS_QUE_COBRAN] } }, { fechaSalida: { gte: inicioVentas } }] },
        // …y quien ya tenga su línea en la planilla de comisiones del mes, aunque le quitaran la marca.
        { planillasDetalle: { some: lineaDelMes } },
      ],
    }, g.usuario),
    select: { id: true, codigo: true, primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true, departamentoId: true },
    orderBy: { codigo: "asc" },
    take: MAX_EMPLEADOS_FORMATO + 1,
  });
  if (empleados.length > MAX_EMPLEADOS_FORMATO) {
    return NextResponse.json({ error: `${unidad} tiene más de ${MAX_EMPLEADOS_FORMATO} vendedores: elija una ${et.division.toLowerCase()}.` }, { status: 413 });
  }
  if (!empleados.length) {
    return NextResponse.json({
      error: `Nadie de ${unidad} está marcado «Gana comisiones». Márquelo en la ficha de cada vendedor (Empleados → Editar) y vuelva a descargar el formato.`,
    }, { status: 400 });
  }

  // Lo que ya tiene la planilla de comisiones del mes (la de esta unidad u otra: cada quien está en una sola).
  const lineas = await prisma.planillaDetalle.findMany({
    where: { empleadoId: { in: empleados.map((e) => e.id) }, ...lineaDelMes },
    select: { empleadoId: true, comisiones: true, isr: true, rapEmpleado: true, deducciones: true },
  });
  const comisionDe = new Map<string, Money>();
  const montoDe = new Map<string, Money>();
  const sumarA = (mapa: Map<string, Money>, clave: string, m: Money) => { if (!m.isZero()) mapa.set(clave, (mapa.get(clave) ?? CERO).plus(m)); };
  const conMonto = new Set<string>();
  for (const l of lineas) {
    sumarA(comisionDe, l.empleadoId, money(l.comisiones));
    const isr = porCodigo.get(CODIGO_ISR_FIJO), rap = porCodigo.get(CODIGO_RAP_FIJO);
    if (isr) sumarA(montoDe, `${l.empleadoId}|${isr.id}`, money(l.isr));
    if (rap) sumarA(montoDe, `${l.empleadoId}|${rap.id}`, money(l.rapEmpleado));
    for (const d of Array.isArray(l.deducciones) ? (l.deducciones as Array<{ codigo?: string; monto?: string }>) : []) {
      const t = d.codigo ? porCodigo.get(d.codigo) : undefined;
      if (!t || !d.monto) continue;
      sumarA(montoDe, `${l.empleadoId}|${t.id}`, money(d.monto));
      if (!money(d.monto).isZero()) conMonto.add(t.codigo);
    }
  }
  // Lo ya importado de un tipo que no se eligió va igual, al final: si no, al volver a subirlo se perdería.
  const van = new Set(elegidas.map((t) => t.codigo));
  const yaImportadas = tipos.filter((t) => !esDeLey(t.codigo) && !van.has(t.codigo) && conMonto.has(t.codigo));
  const columnas = [...deLey, ...elegidas, ...yaImportadas];

  const secciones: SeccionFormato[] = unidades
    .map((u) => ({
      nombre: u.nombre,
      departamentos: u.departamentos.map((d) => ({
        nombre: d.nombre,
        empleados: empleados.filter((e) => e.departamentoId === d.id).map((e) => ({ id: e.id, codigo: e.codigo, nombre: nombreCompleto(e) })),
      })),
    }))
    .filter((s) => s.departamentos.some((d) => d.empleados.length));

  const archivo = await construirFormatoComisiones({
    grupo: conDivisiones ? sucursal.nombre : sucursal.empresa.nombre,
    etiquetaSucursal: conDivisiones ? et.division : et.sucursal,
    etiquetaSucursales: conDivisiones ? et.divisiones : et.sucursales,
    secciones,
    columnas,
    mesPago: b.mesPago,
    mesVentas,
    comision: (empleadoId) => comisionDe.get(empleadoId) ?? null,
    monto: (empleadoId, tipoId) => montoDe.get(`${empleadoId}|${tipoId}`) ?? null,
    control: { planillaId: existente?.id ?? null, sucursalId: sucursal.id, divisionId: b.divisionId, mesPago: b.mesPago, unidad },
    planillaExiste: !!existente,
  });

  // Las deducciones son las mismas que en las ordinarias: lo elegido queda como el formato de la empresa.
  if (b.recordar && puede(g.usuario, "deducciones.configurar")) {
    const guardado = await leerFormatoGuardado(prisma);
    await guardarFormato(prisma, formatoConColumnasDeComisiones(guardado, tipos.map((t) => t.codigo), elegidas.map((t) => t.codigo)));
  }

  const { ip, userAgent } = getClientInfo(req);
  await audit({
    accion: "EXPORT", tabla: "Planilla", registroId: existente?.id ?? `formato-comisiones:${empleados.length}`,
    usuarioId: g.usuario.id, usuarioEmail: g.usuario.email ?? undefined,
    valorNuevo: {
      formato: "captura de comisiones", unidad, mesPago: b.mesPago, mesVentas, planillaExiste: !!existente,
      filas: empleados.length, conMontos: comisionDe.size, columnas: columnas.map((t) => t.codigo), incluyePII: true, alcance: g.usuario.alcance ?? "TODO",
    },
    ip, userAgent,
  });

  return new NextResponse(new Uint8Array(archivo), { headers: cabecerasXlsx(nombreArchivoFormatoComisiones(unidad, b.mesPago)) });
}
