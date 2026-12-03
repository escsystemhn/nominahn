/**
 * La plantilla de una planilla de comisiones.
 *
 *   GET  → la plantilla en Excel: el personal de la sucursal con lo que ya tenga importado.
 *   POST → revisa el archivo lleno (multipart, campo `archivo`) y deja un lote para
 *          confirmar en `./confirmar`. No escribe nada en la planilla.
 */

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requerirPermiso } from "@/lib/auth/guard";
import { audit, getClientInfo } from "@/lib/audit";
import { accesoAPlanilla, rechazoDeAcceso } from "@/lib/payroll/alcance-planilla";
import { ACEPTA_PLANTILLA, cabecerasXlsx, leerArchivoDeMontos } from "@/lib/importacion/xlsx";
import { crearLote, leerArchivo } from "@/lib/importacion/lote";
import { validarComisiones } from "@/lib/importacion/comisiones";
import { cargarContextoComisiones, planillaDeLaPlantilla, plantillaComisiones } from "@/lib/payroll/planilla-comisiones-bd";

const PLANILLA = {
  id: true, empresaId: true, sucursalId: true, divisionId: true, departamentoId: true, fechaInicio: true, fechaFin: true,
  mesVentas: true, clase: true, estado: true,
} as const;

async function cargar(id: string) {
  return prisma.planilla.findUnique({ where: { id }, select: PLANILLA });
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // La plantilla lleva los nombres del personal y sus montos: quien calcula planillas.
  const g = await requerirPermiso("planillas.calcular");
  if (!g.ok) return g.response;
  const { id } = await params;
  const planilla = await cargar(id);
  if (!planilla || planilla.clase !== "COMISIONES") return NextResponse.json({ error: "No encontrado" }, { status: 404 });
  const rechazo = rechazoDeAcceso(await accesoAPlanilla(prisma, g.usuario, id));
  if (rechazo) return rechazo;

  const { bytes, nombre } = await plantillaComisiones(prisma, planilla);
  const { ip, userAgent } = getClientInfo(req);
  await audit({
    accion: "EXPORT",
    tabla: "Planilla",
    registroId: id,
    usuarioId: g.usuario.id,
    usuarioEmail: g.usuario.email ?? undefined,
    valorNuevo: { plantillaComisiones: nombre },
    ip,
    userAgent,
  });
  return new NextResponse(Buffer.from(bytes), { headers: cabecerasXlsx(nombre) });
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const g = await requerirPermiso("planillas.calcular");
  if (!g.ok) return g.response;
  const { id } = await params;
  const planilla = await cargar(id);
  if (!planilla || planilla.clase !== "COMISIONES") return NextResponse.json({ error: "No encontrado" }, { status: 404 });
  const rechazo = rechazoDeAcceso(await accesoAPlanilla(prisma, g.usuario, id));
  if (rechazo) return rechazo;
  if (planilla.estado !== "BORRADOR") {
    return NextResponse.json({ error: "Sólo se importa en una planilla en borrador. Vuélvala a borrador para corregirla." }, { status: 409 });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "No se recibió el archivo." }, { status: 400 });
  }
  const archivo = await leerArchivo(form, "archivo", ACEPTA_PLANTILLA);
  if (!archivo.ok) return NextResponse.json({ error: archivo.error }, { status: 400 });
  // Primero la lectura con sus topes (tamaño descomprimido incluido); después, la hoja de control.
  const lectura = await leerArchivoDeMontos(archivo.nombre, archivo.bytes);
  if (!lectura.ok) return NextResponse.json({ error: lectura.error }, { status: 400 });
  if (lectura.hojas) {
    return NextResponse.json({ error: "Ese es el formato de deducciones por grupo. Use la plantilla de esta planilla de comisiones." }, { status: 400 });
  }
  if (/\.xlsx$/i.test(archivo.nombre)) {
    const deOtra = await planillaDeLaPlantilla(archivo.bytes);
    if (deOtra && deOtra !== id) {
      return NextResponse.json({ error: "Esa plantilla es de otra planilla de comisiones (otra sucursal u otro mes). Descargue la de esta planilla." }, { status: 400 });
    }
  }

  const ctx = await cargarContextoComisiones(prisma, planilla);
  const r = validarComisiones(lectura.texto, ctx);
  const errores = r.incidencias.filter((i) => i.severidad === "ERROR").length;

  const lote = await crearLote(prisma, {
    tipo: "COMISIONES",
    nombreArchivo: archivo.nombre,
    filas: [{ planillaId: id, lineas: r.lineas }],
    incidencias: r.incidencias,
    previsualizacion: [],
    totalCrear: r.lineas.length,
    totalActualizar: 0,
    totalErrores: errores,
    usuario: { id: g.usuario.id, email: g.usuario.email },
  });

  return NextResponse.json({
    loteId: errores ? null : lote.id,
    archivo: archivo.nombre,
    lineas: r.lineas,
    incidencias: r.incidencias,
    columnasLeidas: r.columnasLeidas,
    // Las que no son ningún tipo: quien configura deducciones las asigna (y quedan recordadas).
    columnasDesconocidas: r.columnasDesconocidas,
    tipos: ctx.tipos.map((t) => ({ codigo: t.codigo, nombre: t.etiqueta ?? `${t.nombre} (${t.codigo})` })),
    filasTotales: r.filasTotales,
    sinMontos: r.sinMontos,
    totales: r.totales,
    errores,
  });
}
