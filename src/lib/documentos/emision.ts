/**
 * Emisión de documentos desde plantilla (lado de la base).
 *
 * El texto se resuelve y se GUARDA ya resuelto en `DocumentoEmitido`: si mañana
 * cambia el salario o la plantilla, la constancia emitida hoy se vuelve a
 * descargar idéntica, con su mismo folio.
 */

import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma as prismaGlobal } from "@/lib/prisma";
import { formatCurrency, formatMonto, hoyHN, formatDateLong, nombreCompleto } from "@/lib/utils";
import { turnoDe, textoTurno } from "@/lib/asistencia/turnos";
import { actualizacionDeModelo, construirContexto, resolverPlantilla, usaIngresos, PLANTILLAS_POR_OMISION, type Resolucion } from "./plantillas";
import { leerFirmante } from "./firmante";
import { pdfCarta, type FirmaDoc } from "./pdf";
import { logoParaDocumento } from "@/lib/organizacion/logo-bd";
import { jerarquiaNominaHabilitada } from "@/lib/organizacion/estructura-bd";
import { encabezadoLegal, ubicacionDeMembrete } from "@/lib/payroll/boleta";
import { tablaComoTexto } from "./bloques";
import { tablaDeIngresos, textoMes } from "./ingresos";
import { ingresosUltimoMesPagado } from "./ingresos-bd";

type Db = PrismaClient;

/**
 * Siembra las plantillas del sistema que falten (por código) y pasa al modelo vigente las
 * del sistema que nadie editó (`actualizacionDeModelo`). Idempotente.
 */
export async function asegurarPlantillas(db: Db = prismaGlobal): Promise<number> {
  const existentes = await db.plantillaDocumento.findMany({ select: { id: true, codigo: true, esSistema: true, nombre: true, titulo: true, contenido: true } });
  const codigos = new Set(existentes.map((p) => p.codigo));
  const faltan = PLANTILLAS_POR_OMISION.filter((p) => !codigos.has(p.codigo));
  let cambios = 0;
  if (faltan.length > 0) {
    await db.plantillaDocumento.createMany({
      data: faltan.map((p) => ({ ...p, esSistema: true })),
      skipDuplicates: true,
    });
    cambios += faltan.length;
  }
  for (const p of existentes) {
    if (!p.esSistema) continue;
    const cambio = actualizacionDeModelo(p.codigo, p);
    if (!cambio) continue;
    // Sólo si el texto sigue siendo el de antes: dos pestañas a la vez no lo pisan dos veces.
    const r = await db.plantillaDocumento.updateMany({ where: { id: p.id, contenido: p.contenido }, data: cambio });
    cambios += r.count;
  }
  return cambios;
}

export class ErrorDocumento extends Error {
  constructor(public status: number, mensaje: string) {
    super(mensaje);
  }
}

type DivisionDoc = { nombre: string; rtn: string | null };

/**
 * La sucursal donde trabaja la persona (la `Division` del modelo; «Sucursal» con la jerarquía
 * de nómina). Primero la de su departamento, igual que la ficha y la lista de empleados; si el
 * departamento no tiene, la de su última planilla en el mismo grupo; y si el grupo tiene una
 * sola sucursal, ésa. Pedido de Edbin (2026-12-03): en la base de la empresa el encabezado de
 * la constancia sólo mostraba el grupo.
 */
export async function sucursalDondeTrabaja(
  db: Db,
  empleadoId: string,
  grupoId: string,
  delDepartamento: DivisionDoc | null,
): Promise<{ division: DivisionDoc | null; grupoTieneSucursales: boolean }> {
  if (delDepartamento) return { division: delDepartamento, grupoTieneSucursales: true };
  const sel = { nombre: true, rtn: true } as const;
  const [linea, delGrupo] = await Promise.all([
    db.planillaDetalle.findFirst({
      where: {
        empleadoId,
        OR: [{ division: { sucursalId: grupoId } }, { divisionId: null, planilla: { division: { sucursalId: grupoId } } }],
      },
      orderBy: { planilla: { fechaFin: "desc" } },
      select: { division: { select: sel }, planilla: { select: { division: { select: sel } } } },
    }),
    db.division.findMany({ where: { sucursalId: grupoId, activa: true }, select: sel, take: 2 }),
  ]);
  const dePlanilla = linea?.division ?? linea?.planilla.division ?? null;
  if (dePlanilla) return { division: dePlanilla, grupoTieneSucursales: true };
  if (delGrupo.length === 1) return { division: delGrupo[0], grupoTieneSucursales: true };
  return { division: null, grupoTieneSucursales: delGrupo.length > 0 };
}

/** Por qué el encabezado sólo dirá el grupo, y cómo arreglarlo. */
export function avisoSinSucursal(departamento: string | null, grupo: string): string {
  const porque = departamento
    ? `el departamento «${departamento}» no está asignado a ninguna sucursal de «${grupo}» y la persona no tiene planillas en una`
    : `no tiene departamento y no tiene planillas en una sucursal de «${grupo}»`;
  const arreglo = departamento
    ? "Asigne el departamento a su sucursal en Configuración → Estructura organizacional"
    : "Asígnele su departamento en la ficha";
  return `No se sabe en qué sucursal trabaja esta persona: ${porque}. La constancia no dirá la sucursal (queda una línea para llenar a mano). ${arreglo} y vuelva a generar la vista previa.`;
}

/** Lo que imprime el membrete, para mostrarlo también en la vista previa. */
export interface EncabezadoDoc {
  nombre: string;
  rtn: string | null;
  ubicacion: string[];
  direccion: string | null;
  telefono: string | null;
  email: string | null;
  /** El logo del grupo como `data:image/png;base64,…`, sólo en la vista previa. */
  logo?: string | null;
}

type SucursalDoc = {
  id: string; nombre: string; rtn: string | null; direccion: string | null; telefono: string | null; email: string | null;
  empresa: { nombre: string; rtn: string; direccion: string | null; telefono: string | null; email: string | null };
};

/** Quién paga y dónde trabaja la persona: una sola regla para la vista previa, el texto y el PDF. */
async function lugarDelEmpleado(
  db: Db,
  empleadoId: string,
  sucursal: SucursalDoc,
  departamento: { nombre: string; division: DivisionDoc | null } | null,
  jerarquia: boolean,
) {
  const lugar = await sucursalDondeTrabaja(db, empleadoId, sucursal.id, departamento?.division ?? null);
  const enc = encabezadoLegal(sucursal.empresa, sucursal, lugar.division, jerarquia);
  const encabezado: EncabezadoDoc = {
    nombre: enc.nombre,
    rtn: enc.rtn || null,
    // Con la jerarquía, el documento dice quién paga y la SUCURSAL donde trabaja, no el grupo:
    // el grupo es cómo se arma la planilla («Confidencial»…) y no va en una constancia para un
    // banco o una embajada (pedido de Edbin, 2026-12-03). El comprobante sí lo sigue mostrando.
    // Un grupo sin sucursales es el lugar de trabajo: ése sí se nombra.
    ubicacion: jerarquia && lugar.grupoTieneSucursales ? ubicacionDeMembrete(null, enc.division, true) : enc.ubicacion,
    direccion: enc.direccion,
    telefono: enc.telefono,
    email: sucursal.email || sucursal.empresa.email || null,
  };
  return {
    encabezado,
    // Con la jerarquía de nómina, la «Sucursal» de la pantalla es la división (Grupo → Sucursal).
    // Si el grupo tiene sucursales y no se sabe cuál es la suya, queda la línea para llenar a mano
    // (con el aviso): el nombre del grupo no va en el texto. Un grupo sin sucursales es su lugar.
    dondeTrabaja: !jerarquia ? sucursal.nombre : lugar.division?.nombre ?? (lugar.grupoTieneSucursales ? "" : sucursal.nombre),
    aviso: jerarquia && !lugar.division && lugar.grupoTieneSucursales ? avisoSinSucursal(departamento?.nombre ?? null, sucursal.nombre) : null,
  };
}

/**
 * Datos del empleado, su contrato y su turno, ya convertidos en variables. Con `conIngresos`
 * (la plantilla usa `{{ingresos.…}}`), también la tabla del último mes pagado.
 */
export async function contextoDe(
  db: Db,
  empleadoId: string,
  destinatario?: string | null,
  o: { conIngresos?: boolean } = {},
): Promise<Record<string, string>> {
  return (await datosDelDocumento(db, empleadoId, destinatario, o)).contexto;
}

async function datosDelDocumento(
  db: Db,
  empleadoId: string,
  destinatario?: string | null,
  o: { conIngresos?: boolean } = {},
): Promise<{ contexto: Record<string, string>; encabezado: EncabezadoDoc; aviso: string | null }> {
  const emp = await db.empleado.findUnique({
    where: { id: empleadoId },
    select: {
      primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true,
      identidad: true, rtn: true, codigo: true, genero: true, estadoCivil: true, nacionalidad: true,
      direccion: true, fechaNacimiento: true, fechaIngreso: true, fechaSalida: true, tipoContrato: true, tipoPlanilla: true,
      salarioBase: true, cuentaBancaria: true,
      puesto: { select: { nombre: true } },
      departamento: { select: { nombre: true, division: { select: { nombre: true, rtn: true } } } },
      sucursal: {
        select: {
          id: true, nombre: true, direccion: true, telefono: true, email: true, rtn: true,
          logo: { select: { png: true } },
          empresa: { select: { nombre: true, rtn: true, direccion: true, telefono: true, email: true } },
        },
      },
      contratos: { where: { activo: true }, orderBy: { fechaInicio: "desc" }, take: 1, select: { fechaInicio: true, fechaFin: true, jornada: true, horario: true } },
    },
  });
  if (!emp) throw new ErrorDocumento(404, "Empleado no encontrado");

  const hoy = hoyHN();
  const [firmante, turno, jerarquia, ingresos] = await Promise.all([
    leerFirmante(db),
    turnoDe(empleadoId, hoy, db),
    jerarquiaNominaHabilitada(db),
    o.conIngresos ? ingresosUltimoMesPagado(db, empleadoId) : Promise.resolve(null),
  ]);
  // Quien paga (por su RTN) y la sucursal donde trabaja, con la misma regla que el comprobante.
  const lugar = await lugarDelEmpleado(db, empleadoId, emp.sucursal, emp.departamento, jerarquia);
  const { dondeTrabaja, aviso } = lugar;
  // La vista previa muestra el mismo logo que el PDF, sin pedir permiso de Configuración.
  const encabezado: EncabezadoDoc = {
    ...lugar.encabezado,
    logo: emp.sucursal.logo ? `data:image/png;base64,${Buffer.from(emp.sucursal.logo.png).toString("base64")}` : null,
  };

  const contexto = construirContexto({
    empleado: {
      ...emp,
      salarioBase: Number(emp.salarioBase),
      puesto: emp.puesto?.nombre,
      departamento: emp.departamento?.nombre,
      sucursal: dondeTrabaja,
      sucursalDireccion: emp.sucursal.direccion,
    },
    contrato: emp.contratos[0] ?? null,
    turno: textoTurno(turno),
    empresa: { nombre: encabezado.nombre, rtn: encabezado.rtn ?? "", direccion: encabezado.direccion, telefono: encabezado.telefono },
    firmante,
    destinatario,
    ingresos: ingresos
      ? {
          tabla: tablaComoTexto(tablaDeIngresos(ingresos.resumen, {
            formato: formatMonto,
            nota: `Montos en lempiras de ${textoMes(ingresos.mes)}, según las planillas pagadas.`,
          })),
          mes: textoMes(ingresos.mes),
        }
      : null,
    hoy,
    moneda: (n) => formatCurrency(n),
  });
  return { contexto, encabezado, aviso };
}

/** Por qué no se puede emitir: la plantilla lleva ingresos y la persona no tiene un mes pagado. */
export const SIN_MES_PAGADO =
  "Esta persona todavía no tiene un mes con su planilla de cierre aprobada o pagada, así que la constancia con ingresos no tendría montos. Emita la constancia sin ingresos, o espere a que se apruebe su planilla.";

export interface Previsualizacion extends Resolucion {
  titulo: string;
  /** Si no se puede emitir, por qué (ver `SIN_MES_PAGADO`). */
  bloqueo: string | null;
  /** El membrete tal como saldrá en el PDF: empresa, sucursal, dirección y RTN. */
  encabezado: EncabezadoDoc;
  /** Algo que conviene arreglar antes de emitir, sin impedirlo (ver `avisoSinSucursal`). */
  aviso: string | null;
}

export async function previsualizar(
  db: Db,
  o: { plantillaId?: string; contenido?: string; titulo?: string; empleadoId: string; destinatario?: string | null }
): Promise<Previsualizacion> {
  let contenido = o.contenido;
  let titulo = o.titulo ?? "";
  if (o.plantillaId) {
    const p = await db.plantillaDocumento.findUnique({ where: { id: o.plantillaId } });
    if (!p) throw new ErrorDocumento(404, "Plantilla no encontrada");
    contenido = contenido ?? p.contenido;
    titulo = o.titulo ?? p.titulo;
  }
  if (!contenido) throw new ErrorDocumento(400, "No hay texto que resolver");
  const conIngresos = usaIngresos(contenido);
  const { contexto, encabezado, aviso } = await datosDelDocumento(db, o.empleadoId, o.destinatario, { conIngresos });
  const r = resolverPlantilla(contenido, contexto);
  // Sin mes pagado, la tabla no es un dato que se llene a mano: no se emite.
  const sinMes = conIngresos && r.faltantes.some((f) => f.startsWith("ingresos."));
  return {
    titulo,
    ...r,
    // La sucursal que falta ya la explica el aviso, con cómo arreglarla: no se repite aquí.
    faltantes: r.faltantes.filter((f) => !f.startsWith("ingresos.") && !(aviso && f === "empleado.sucursal")),
    bloqueo: sinMes ? SIN_MES_PAGADO : null,
    encabezado,
    aviso,
  };
}

/** Folio correlativo por año: 2026-000001. */
async function siguienteFolio(tx: Prisma.TransactionClient, anio: number): Promise<string> {
  const ultimo = await tx.documentoEmitido.findFirst({
    where: { folio: { startsWith: `${anio}-` } },
    orderBy: { folio: "desc" },
    select: { folio: true },
  });
  const n = ultimo ? Number(ultimo.folio.split("-")[1]) + 1 : 1;
  return `${anio}-${String(n).padStart(6, "0")}`;
}

export async function emitir(
  db: Db,
  o: { plantillaId: string; empleadoId: string; destinatario?: string | null; emitidoPor: string | null; porAutoservicio: boolean }
) {
  const plantilla = await db.plantillaDocumento.findUnique({ where: { id: o.plantillaId } });
  if (!plantilla || !plantilla.activo) throw new ErrorDocumento(404, "La plantilla no existe o está desactivada");
  if (o.porAutoservicio && !plantilla.autoservicio) throw new ErrorDocumento(403, "Esta plantilla no está disponible en autoservicio");

  const r = await previsualizar(db, { plantillaId: plantilla.id, empleadoId: o.empleadoId, destinatario: o.destinatario });
  if (r.desconocidas.length) {
    throw new ErrorDocumento(422, `La plantilla usa variables que no existen: ${r.desconocidas.join(", ")}. Corríjala antes de emitir.`);
  }
  if (r.bloqueo) throw new ErrorDocumento(422, r.bloqueo);
  const firmante = await leerFirmante(db);
  const anio = hoyHN().getUTCFullYear();

  // Dos emisiones simultáneas pueden calcular el mismo folio: el índice único
  // lo impide y se reintenta con el siguiente.
  for (let intento = 0; intento < 5; intento++) {
    try {
      return await db.$transaction(async (tx) => {
        const folio = await siguienteFolio(tx, anio);
        return tx.documentoEmitido.create({
          data: {
            folio,
            plantillaId: plantilla.id,
            empleadoId: o.empleadoId,
            destinatario: o.destinatario?.trim() || null,
            titulo: r.titulo,
            contenido: r.texto,
            firmanteNombre: firmante.nombre || null,
            firmanteCargo: firmante.cargo || null,
            emitidoPor: o.emitidoPor,
            porAutoservicio: o.porAutoservicio,
          },
        });
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") continue;
      throw e;
    }
  }
  throw new ErrorDocumento(409, "No se pudo asignar un folio; intente de nuevo");
}

/** PDF de un documento emitido, con su texto congelado. */
export async function pdfDeEmitido(db: Db, id: string): Promise<{ buffer: Buffer; folio: string; empleadoId: string }> {
  const doc = await db.documentoEmitido.findUnique({
    where: { id },
    include: {
      plantilla: { select: { tipo: true } },
      empleado: {
        select: {
          primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true, identidad: true,
          departamento: { select: { nombre: true, division: { select: { nombre: true, rtn: true } } } },
          sucursal: {
            select: {
              id: true, nombre: true, direccion: true, telefono: true, email: true, rtn: true,
              logo: { select: { png: true, ancho: true, alto: true } },
              empresa: { select: { nombre: true, rtn: true, direccion: true, telefono: true, email: true } },
            },
          },
        },
      },
    },
  });
  if (!doc) throw new ErrorDocumento(404, "Documento no encontrado");
  const [firmante, jerarquia] = await Promise.all([leerFirmante(db), jerarquiaNominaHabilitada(db)]);
  // El membrete dice quién paga y la sucursal donde trabaja la persona (pedido del 2026-12-03),
  // igual que la vista previa.
  const suc = doc.empleado.sucursal;
  const { encabezado: enc } = await lugarDelEmpleado(db, doc.empleadoId, suc, doc.empleado.departamento, jerarquia);

  const patrono: FirmaDoc = { nombre: doc.firmanteNombre || "Por el patrono", cargo: doc.firmanteCargo || null };
  const firmas: FirmaDoc[] =
    doc.plantilla.tipo === "CONTRATO"
      ? [{ ...patrono, cargo: `${patrono.cargo ?? ""}${patrono.cargo ? ", " : ""}por EL PATRONO` }, { nombre: nombreCompleto(doc.empleado), cargo: "EL TRABAJADOR", identidad: doc.empleado.identidad }]
      : [patrono];

  // Las constancias llevan la fecha en el cuerpo; el contrato también. La línea
  // de lugar y fecha arriba sólo se pone en cartas y otros.
  const conLugarFecha = doc.plantilla.tipo === "CARTA" || doc.plantilla.tipo === "OTRO";
  const buffer = await pdfCarta({
    empresa: {
      nombre: enc.nombre,
      rtn: enc.rtn,
      ubicacion: enc.ubicacion,
      direccion: enc.direccion,
      telefono: enc.telefono,
      email: enc.email,
      logo: logoParaDocumento(suc.logo),
    },
    titulo: doc.titulo,
    contenido: doc.contenido,
    lugarFecha: conLugarFecha ? `${firmante.ciudad ? `${firmante.ciudad}, ` : ""}${formatDateLong(doc.createdAt)}` : null,
    folio: doc.folio,
    firmas,
    marcaAgua: doc.anulado ? "ANULADO" : null,
  });
  return { buffer, folio: doc.folio, empleadoId: doc.empleadoId };
}
