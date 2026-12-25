/**
 * Planilla de comisiones contra la base: el contexto para leer la plantilla, la plantilla
 * en Excel y la escritura de las líneas. Las reglas puras están en
 * `lib/importacion/comisiones.ts` y `planilla-comisiones.ts`.
 *
 * NO pasa por el motor de la planilla (`calculo-planilla-bd.ts`): no hay salario, días,
 * IHSS, RAP ni ISR que calcular (el ISR y el RAP del trabajador llegan del ERP). Tampoco cobra cuotas de préstamos: lo que se descuenta
 * llega resuelto del ERP de ventas y queda en la línea tal como vino.
 */

import ExcelJS from "exceljs";
import type { Planilla, Prisma, PrismaClient } from "@prisma/client";
import { CERO, money, sumar } from "./money";
import { CODIGO_ISR_FIJO, CODIGO_RAP_FIJO } from "./deducciones";
import { ESTADOS_QUE_COBRAN } from "./elegibles";
import { ESTADOS_OCUPAN_PERIODO } from "./estado-planilla";
import { describirComisiones, mesDeFecha, nombreArchivoComisiones } from "./planilla-comisiones";
import { filtroEmpleadosOrg, describirAlcance } from "@/lib/organizacion/estructura";
import { normalizarCabecera } from "@/lib/importacion/csv";
import { HOJA_CONTROL_COMISIONES, escribirControlComisiones } from "@/lib/importacion/xlsx";
import { esColumnaRap } from "@/lib/deducciones/tipos";
import { asegurarTipoRapFijo } from "./rap-manual-bd";
import {
  ETIQUETA_COMISION,
  ETIQUETA_TOTAL_DEDUCCIONES,
  ETIQUETA_TOTAL_PAGAR,
  columnasDeLaPlantilla,
  columnasDeLinea,
  type ContextoComisiones,
  type EmpleadoComision,
  type LineaComisionImportada,
} from "@/lib/importacion/comisiones";
import { cargarTiposMatriz, etiquetaTipo, leerEquivalencias, type TipoColumna } from "@/lib/importacion/montos-periodo";
import { leerFormatoGuardado } from "@/lib/importacion/formato-captura";
import { partesDelNombre } from "@/lib/importacion/nombre-coincide";
import { formatDate, nombreCompleto } from "@/lib/utils";

type Db = PrismaClient | Prisma.TransactionClient;

/** Lo que estas funciones leen de la planilla. */
export type PlanillaComisiones = Pick<Planilla, "id" | "empresaId" | "sucursalId" | "divisionId" | "departamentoId" | "fechaInicio" | "fechaFin" | "mesVentas">;

/** La hoja oculta de la plantilla: dice de qué planilla es, para no importar la de otra sucursal o mes. */
export { HOJA_CONTROL_COMISIONES };

const MOTIVO_LEY =
  "En la planilla de comisiones no se descuentan IHSS, INFOP ni impuesto vecinal: van en la planilla ordinaria.";
/** Sólo si faltara el tipo de la retención RAP (se crea al crear la planilla o al revisar). */
const MOTIVO_RAP = "No existe el tipo de la retención RAP (RAP-FIJO) para tomar esta columna.";

/** El nombre de la unidad de la planilla para los mensajes y la plantilla. */
async function nombreDeUnidad(db: Db, p: PlanillaComisiones): Promise<string> {
  const [sucursal, division, departamento] = await Promise.all([
    p.sucursalId ? db.sucursal.findUnique({ where: { id: p.sucursalId }, select: { nombre: true } }) : null,
    p.divisionId ? db.division.findUnique({ where: { id: p.divisionId }, select: { nombre: true } }) : null,
    p.departamentoId ? db.departamento.findUnique({ where: { id: p.departamentoId }, select: { nombre: true } }) : null,
  ]);
  // La sucursal más concreta: «Pagsa SPS» dice más que «Grupo PAGSA / Pagsa SPS».
  return departamento?.nombre ?? division?.nombre ?? describirAlcance({ sucursal, division, departamento });
}

/**
 * Los tipos que la plantilla puede traer: todos los no legales y activos, con la retención
 * en la fuente (ISR-FIJO) y el aporte RAP del trabajador (RAP-FIJO) siempre, porque aquí los
 * trae el ERP sobre la comisión sea cual sea el modo del ISR y del RAP de la ordinaria
 * (Edbin, 2026-12-02: la columna «RAP» de la planilla MAYOREO es ese aporte).
 */
export async function tiposDeComisiones(db: Db): Promise<TipoColumna[]> {
  const tipos = await cargarTiposMatriz(db, { isrManual: true, rapManual: true });
  return tipos.map((t) =>
    t.codigo === CODIGO_ISR_FIJO
      ? { ...t, etiqueta: `Retención ISR (${CODIGO_ISR_FIJO})` }
      : t.codigo === CODIGO_RAP_FIJO
        ? { ...t, etiqueta: `Retención RAP (${CODIGO_RAP_FIJO})` }
        : t
  );
}

/** Qué tipos no se importan aquí y por qué, por su encabezado normalizado. */
async function noImportablesComisiones(db: Db): Promise<Map<string, string>> {
  const todos = await db.tipoDeduccionConfig.findMany({ select: { codigo: true, nombre: true, activo: true, esLegal: true } });
  const salida = new Map<string, string>();
  for (const t of todos) {
    // El RAP de ley se llama como la columna del aporte del trabajador: ésa la toma RAP-FIJO.
    if (t.codigo === CODIGO_RAP_FIJO || (t.esLegal && esColumnaRap(t.nombre))) continue;
    const motivo = t.esLegal ? MOTIVO_LEY : !t.activo ? `El tipo «${t.nombre}» está desactivado.` : null;
    if (!motivo) continue;
    for (const nombre of [t.codigo, t.nombre, `${t.nombre} (${t.codigo})`]) salida.set(normalizarCabecera(nombre), motivo);
  }
  return salida;
}

/** Empleado de la unidad de la planilla. */
export const esDeLaUnidad = (p: Pick<PlanillaComisiones, "sucursalId" | "divisionId" | "departamentoId">, e: { sucursalId: string; departamentoId: string; departamento: { divisionId: string | null } }) =>
  (!p.sucursalId || e.sucursalId === p.sucursalId)
  && (!p.divisionId || e.departamento.divisionId === p.divisionId)
  && (!p.departamentoId || e.departamentoId === p.departamentoId);

/** Desde cuándo una salida ya no da derecho a cobrar comisiones aquí: el inicio del mes de ventas. */
const inicioDeVentas = (p: PlanillaComisiones) => p.mesVentas ?? p.fechaInicio;

/** Cuántos de la unidad, que cobran o salieron en el mes de ventas, están marcados «Gana comisiones». */
export async function contarQuienesGananComisiones(db: Db, p: PlanillaComisiones): Promise<number> {
  return db.empleado.count({
    where: {
      AND: [
        filtroEmpleadosOrg({ sucursalId: p.sucursalId, divisionId: p.divisionId, departamentoId: p.departamentoId }),
        { OR: [{ estado: { in: [...ESTADOS_QUE_COBRAN] } }, { fechaSalida: { gte: inicioDeVentas(p) } }] },
        { aplicaComisiones: true },
      ],
    },
  });
}

export async function cargarContextoComisiones(db: Db, p: PlanillaComisiones): Promise<ContextoComisiones> {
  // La columna «RAP» del ERP es el aporte del trabajador: su tipo tiene que existir.
  await asegurarTipoRapFijo(db);
  const [tipos, noImportables, recordadas, empleados, otras, conSaldo, unidad] = await Promise.all([
    tiposDeComisiones(db),
    noImportablesComisiones(db),
    leerEquivalencias(db),
    db.empleado.findMany({
      select: {
        id: true, codigo: true, primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true,
        sucursalId: true, departamentoId: true, estado: true, fechaSalida: true, aplicaComisiones: true,
        departamento: { select: { divisionId: true } },
      },
    }),
    // Las de otras sucursales del mismo mes de pago: nadie cobra comisiones dos veces en el mes.
    db.planillaDetalle.findMany({
      where: {
        planilla: {
          id: { not: p.id }, clase: "COMISIONES", empresaId: p.empresaId, fechaInicio: p.fechaInicio,
          estado: { in: [...ESTADOS_OCUPAN_PERIODO] },
        },
      },
      select: { empleadoId: true, planilla: { select: { sucursal: { select: { nombre: true } }, division: { select: { nombre: true } }, departamento: { select: { nombre: true } } } } },
    }),
    db.deduccionEmpleado.findMany({ where: { activo: true, saldo: { not: null } }, select: { empleadoId: true, tipoDeduccionId: true } }),
    nombreDeUnidad(db, p),
  ]);

  const porCodigo = new Map(tipos.map((t) => [t.codigo, t.id]));
  const equivalencias = new Map<string, string>();
  for (const e of recordadas) {
    const id = porCodigo.get(e.codigo);
    if (id) equivalencias.set(normalizarCabecera(e.cabecera), id);
  }

  const cobran = new Set<string>(ESTADOS_QUE_COBRAN);
  const desde = inicioDeVentas(p);
  const mapa = new Map<string, EmpleadoComision>();
  for (const e of empleados) {
    const situacion: EmpleadoComision["situacion"] = cobran.has(e.estado) && !e.fechaSalida
      ? "ACTIVO"
      : e.fechaSalida && e.fechaSalida >= desde ? "RECIENTE" : cobran.has(e.estado) ? "ACTIVO" : "BAJA";
    mapa.set(e.codigo.trim().toLowerCase(), {
      id: e.id, codigo: e.codigo, nombre: nombreCompleto(e), partes: partesDelNombre(e), enUnidad: esDeLaUnidad(p, e),
      ganaComisiones: e.aplicaComisiones, situacion,
      salida: e.fechaSalida ? formatDate(e.fechaSalida) : null,
    });
  }

  return {
    tipos, noImportables, equivalencias, motivoRap: MOTIVO_RAP, unidad, empleados: mapa,
    enOtraPlanilla: new Map(otras.map((o) => [o.empleadoId, describirAlcance(o.planilla)])),
    conSaldo: new Set(conSaldo.map((d) => `${d.empleadoId}|${d.tipoDeduccionId}`)),
  };
}

/**
 * Reemplaza las líneas de la planilla con las importadas y pone sus totales. Sólo en
 * borrador: la ruta lo comprueba y los triggers cierran el resto.
 */
export async function escribirLineasComisiones(tx: Prisma.TransactionClient, planillaId: string, lineas: readonly LineaComisionImportada[]): Promise<{ totalBruto: string; totalDeducciones: string; totalNeto: string }> {
  const empleados = await tx.empleado.findMany({
    where: { id: { in: lineas.map((l) => l.empleadoId) } },
    select: { id: true, sucursalId: true, departamentoId: true, departamento: { select: { divisionId: true } }, puesto: { select: { nombre: true } } },
  });
  const ficha = new Map(empleados.map((e) => [e.id, e]));
  let bruto = CERO, deducciones = CERO, neto = CERO;
  const data: Prisma.PlanillaDetalleCreateManyInput[] = lineas.map((l) => {
    const e = ficha.get(l.empleadoId);
    if (!e) throw new Error(`El empleado ${l.codigo} ya no existe.`);
    const c = columnasDeLinea(l);
    bruto = bruto.plus(c.totalBruto);
    deducciones = deducciones.plus(c.totalDeducciones);
    neto = neto.plus(c.salarioNeto);
    return {
      planillaId,
      empleadoId: e.id,
      // Dónde estaba al pagarse: los reportes agrupan por aquí.
      sucursalId: e.sucursalId,
      divisionId: e.departamento.divisionId,
      departamentoId: e.departamentoId,
      puesto: e.puesto?.nombre ?? null,
      salarioBase: 0,
      diasTrabajados: 0,
      comisiones: c.comisiones,
      totalBruto: c.totalBruto,
      isr: c.isr,
      rapEmpleado: c.rapEmpleado,
      prestamos: c.prestamos,
      adelantos: c.adelantos,
      cooperativa: c.cooperativa,
      afpEmpleado: c.afpEmpleado,
      otrosDeducciones: c.otrosDeducciones,
      deducciones: c.deducciones as unknown as Prisma.InputJsonValue,
      totalDeducciones: c.totalDeducciones,
      salarioNeto: c.salarioNeto,
    };
  });
  await tx.planillaDetalle.deleteMany({ where: { planillaId } });
  if (data.length) await tx.planillaDetalle.createMany({ data });
  const totales = { totalBruto: bruto.toFixed(2), totalDeducciones: deducciones.toFixed(2), totalNeto: neto.toFixed(2) };
  await tx.planilla.update({ where: { id: planillaId }, data: { ...totales, totalEmpleador: 0 } });
  return totales;
}

// ─── PLANTILLA EN EXCEL ──────────────────────────────────────────────────────

const FORMATO_MONTO = "#,##0.00;-#,##0.00;\"-\"";
const letra = (n: number) => {
  let s = "";
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
};

/**
 * La plantilla de la planilla: el personal de la sucursal (activo, o que salió desde el
 * inicio del mes de ventas) con lo que ya tenga importado, una columna por deducción y los
 * totales con fórmula. Las columnas: las retenciones del ISR y del RAP y luego las mismas
 * deducciones del formato de captura de la ordinaria (`columnasDeLaPlantilla`). Si falta
 * alguna, se agrega una columna con el nombre del tipo.
 */
export async function plantillaComisiones(db: Db, p: PlanillaComisiones): Promise<{ bytes: Uint8Array; nombre: string }> {
  const desde = inicioDeVentas(p);
  const alcance = { sucursalId: p.sucursalId, divisionId: p.divisionId, departamentoId: p.departamentoId };
  const [unidad, tiposTodos, formato, empleados, actuales] = await Promise.all([
    nombreDeUnidad(db, p),
    tiposDeComisiones(db),
    leerFormatoGuardado(db),
    db.empleado.findMany({
      where: {
        AND: [
          filtroEmpleadosOrg(alcance),
          { OR: [{ estado: { in: [...ESTADOS_QUE_COBRAN] } }, { fechaSalida: { gte: desde } }] },
          // Sólo los que ganan comisiones, y quien ya tenga su línea aunque luego le quitaran la marca.
          { OR: [{ aplicaComisiones: true }, { planillasDetalle: { some: { planillaId: p.id } } }] },
        ],
      },
      select: {
        id: true, codigo: true, primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true,
        departamento: { select: { nombre: true, division: { select: { nombre: true } } } },
      },
    }),
    db.planillaDetalle.findMany({ where: { planillaId: p.id }, select: { empleadoId: true, comisiones: true, isr: true, rapEmpleado: true, deducciones: true } }),
  ]);

  const actualDe = new Map(actuales.map((a) => [a.empleadoId, a]));
  const codigosEnLineas = new Set(actuales.flatMap((a) => (Array.isArray(a.deducciones) ? (a.deducciones as Array<{ codigo?: string }>).map((d) => d.codigo ?? "") : [])));
  const tipos = columnasDeLaPlantilla(tiposTodos, formato, codigosEnLineas);
  // La de un grupo entero va por sucursal (como la hoja del ERP, con su sección por sucursal) y
  // dice la sucursal junto al departamento.
  const deGrupo = !p.divisionId && !p.departamentoId && empleados.some((e) => e.departamento.division);
  const sucursalDe = (e: (typeof empleados)[number]) => e.departamento.division?.nombre ?? "";
  const ordenados = [...empleados].sort((a, b) =>
    (deGrupo ? sucursalDe(a).localeCompare(sucursalDe(b), "es") : 0)
    || a.departamento.nombre.localeCompare(b.departamento.nombre, "es")
    || nombreCompleto(a).localeCompare(nombreCompleto(b), "es"));

  const libro = new ExcelJS.Workbook();
  libro.creator = "Gestión360 Nómina";
  const hoja = libro.addWorksheet("Comisiones", { views: [{ state: "frozen", xSplit: 2, ySplit: 4 }] });
  const cabeceras = ["Código", "Empleado", "Departamento", ETIQUETA_COMISION, ...tipos.map(etiquetaTipo), ETIQUETA_TOTAL_DEDUCCIONES, ETIQUETA_TOTAL_PAGAR];
  const colComision = 4;
  const colPrimeraDed = 5;
  const colUltimaDed = colPrimeraDed + tipos.length - 1;
  const colTotalDed = colPrimeraDed + tipos.length;
  const colNeto = colTotalDed + 1;

  hoja.getCell(1, 1).value = `Planilla de comisiones — ${unidad}`;
  hoja.getCell(1, 1).font = { bold: true, size: 13 };
  // Las instrucciones en celdas sueltas, SIN combinar: una celda combinada se lee repetida en
  // cada columna y el lector la tomaba como la primera de dos filas de encabezado (el ISR
  // quedaba fuera). Sin ajuste de texto, cada línea se ve completa sobre las celdas vacías.
  hoja.getCell(2, 1).value = `${describirComisiones(p)}. Escriba en lempiras la comisión y lo que se descuenta de cada tipo; deje en blanco lo que no aplica.`;
  hoja.getCell(3, 1).value = "Los totales se calculan solos y, al importar, deben cuadrar con lo escrito. El código es lo que dice de quién es cada fila.";
  for (const n of [2, 3]) hoja.getCell(n, 1).font = { color: { argb: "FF4B5563" } };

  const filaCab = hoja.getRow(4);
  cabeceras.forEach((c, i) => {
    const celda = filaCab.getCell(i + 1);
    celda.value = c;
    celda.font = { bold: true, color: { argb: "FFFFFFFF" } };
    celda.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F2937" } };
    celda.alignment = { wrapText: true, vertical: "middle", horizontal: i < 3 ? "left" : "center" };
  });
  filaCab.height = 32;

  const primera = 5;
  ordenados.forEach((e, i) => {
    const r = primera + i;
    const fila = hoja.getRow(r);
    const a = actualDe.get(e.id);
    const porCodigo = new Map((Array.isArray(a?.deducciones) ? (a!.deducciones as Array<{ codigo: string; monto: string }>) : []).map((d) => [d.codigo, Number(d.monto)]));
    fila.getCell(1).value = e.codigo;
    fila.getCell(2).value = nombreCompleto(e);
    fila.getCell(3).value = deGrupo && sucursalDe(e) ? `${sucursalDe(e)} / ${e.departamento.nombre}` : e.departamento.nombre;
    if (a && !money(a.comisiones).isZero()) fila.getCell(colComision).value = Number(a.comisiones);
    tipos.forEach((t, j) => {
      const monto = t.codigo === CODIGO_ISR_FIJO
        ? (a ? Number(a.isr) : 0)
        : t.codigo === CODIGO_RAP_FIJO ? (a ? Number(a.rapEmpleado) : 0) : porCodigo.get(t.codigo) ?? 0;
      if (monto) fila.getCell(colPrimeraDed + j).value = monto;
    });
    fila.getCell(colTotalDed).value = tipos.length
      ? { formula: `SUM(${letra(colPrimeraDed)}${r}:${letra(colUltimaDed)}${r})` }
      : 0;
    fila.getCell(colNeto).value = { formula: `${letra(colComision)}${r}-${letra(colTotalDed)}${r}` };
  });
  const ultima = primera + ordenados.length - 1;
  const filaTotal = hoja.getRow(ultima + 2);
  filaTotal.getCell(2).value = "Total";
  filaTotal.font = { bold: true };
  if (ordenados.length) {
    for (let c = colComision; c <= colNeto; c++) filaTotal.getCell(c).value = { formula: `SUM(${letra(c)}${primera}:${letra(c)}${ultima})` };
  }

  hoja.getColumn(1).width = 12;
  hoja.getColumn(2).width = 38;
  hoja.getColumn(3).width = 22;
  for (let c = colComision; c <= colNeto; c++) {
    hoja.getColumn(c).width = 15;
    hoja.getColumn(c).numFmt = FORMATO_MONTO;
  }
  hoja.getColumn(1).numFmt = "@";

  escribirControlComisiones(libro, {
    planillaId: p.id, sucursalId: p.sucursalId, divisionId: p.divisionId, unidad,
    // La de un departamento sólo vale para su planilla: sin el mes, no se compara por sucursal.
    mesPago: p.departamentoId ? null : mesDeFecha(p.fechaInicio),
  });

  const bytes = new Uint8Array(await libro.xlsx.writeBuffer() as ArrayBuffer);
  return { bytes, nombre: nombreArchivoComisiones(unidad, p.fechaInicio) };
}

/** Totales de unas líneas (para la vista previa y la auditoría). */
export function totalesDeLineas(lineas: readonly Pick<LineaComisionImportada, "comision" | "totalDeducciones" | "neto">[]) {
  return {
    comisiones: sumar(...lineas.map((l) => l.comision)).toFixed(2),
    deducciones: sumar(...lineas.map((l) => l.totalDeducciones)).toFixed(2),
    neto: sumar(...lineas.map((l) => l.neto)).toFixed(2),
  };
}
