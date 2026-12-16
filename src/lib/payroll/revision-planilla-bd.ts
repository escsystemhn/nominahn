import type { Prisma, PrismaClient } from "@prisma/client";
import { correoDeComprobantes } from "@/lib/email/destinatario";
import { nombreCompleto } from "@/lib/utils";
import { excesosDeJornada, revisarPlanilla, type DeduccionRevision, type LineaRevision, type RevisionPlanilla } from "./revision-planilla";
import { puntosRapMesVencido } from "./rap-mes-vencido-bd";
import { rebajarAusencias } from "./ausencias-rebajadas";
import { leerDeduccionesGuardadas } from "./deducciones-de-linea";
import { isrEsManual } from "./isr-personalizado-bd";
import { rapEsManual } from "./rap-manual-bd";

const CAMPOS_LINEA = {
  empleadoId: true,
  salarioBase: true,
  ausencias: true,
  diasTrabajados: true,
  horasExtra: true,
  totalBruto: true,
  totalDeducciones: true,
  salarioNeto: true,
  deducciones: true,
  isr: true,
  rapEmpleado: true,
  empleado: {
    select: {
      primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true,
      cuentaBancaria: true, emailPersonal: true, emailCorporativo: true,
      user: { select: { email: true } },
    },
  },
} satisfies Prisma.PlanillaDetalleSelect;

type Fila = Prisma.PlanillaDetalleGetPayload<{ select: typeof CAMPOS_LINEA }>;

/** Con la retención escrita a mano (Parámetros de ley), el ISR y el RAP se revisan como un descuento más. */
interface Manuales {
  isr: boolean;
  rap: boolean;
}

/** Lo descontado por tipo, por código; null si la línea es de antes de guardarlo. */
function porTipoDe(f: Fila, manuales: Manuales): Record<string, DeduccionRevision> | null {
  const guardadas = leerDeduccionesGuardadas(f.deducciones);
  if (!guardadas) return null;
  const r: Record<string, DeduccionRevision> = {};
  for (const d of guardadas) r[d.codigo] = { nombre: d.nombre, monto: d.monto };
  if (manuales.isr) r["ISR-MANUAL"] = { nombre: "Retención ISR", monto: f.isr };
  if (manuales.rap) r["RAP-MANUAL"] = { nombre: "Retención RAP", monto: f.rapEmpleado };
  return r;
}

function aLinea(f: Fila, manuales: Manuales): LineaRevision {
  // Los días no trabajados bajan los ingresos, como en la tabla: no son una deducción que «sube».
  const pagado = rebajarAusencias(f);
  return {
    empleadoId: f.empleadoId,
    nombre: nombreCompleto(f.empleado),
    salarioBase: f.salarioBase,
    diasTrabajados: f.diasTrabajados,
    horasExtra: f.horasExtra,
    totalBruto: pagado.bruto,
    totalDeducciones: pagado.deducciones,
    salarioNeto: f.salarioNeto,
    tieneCuenta: !!f.empleado.cuentaBancaria?.trim(),
    tieneCorreo: !!correoDeComprobantes(f.empleado),
    porTipo: porTipoDe(f, manuales),
  };
}

export interface PlanillaAnterior {
  id: string;
  fechaInicio: Date;
  fechaFin: Date;
}

/**
 * Revisión de una planilla contra la anterior comparable: mismo tipo y mismo alcance,
 * ya confirmada, y terminada antes de que empiece esta. Un borrador no cuenta (todavía
 * puede cambiar) y una anulada tampoco (no se pagó).
 *
 * Trabaja sobre TODAS las líneas, sin importar el filtro que se esté viendo en pantalla.
 */
export async function cargarRevision(
  db: PrismaClient,
  planilla: { id: string; tipo: Prisma.PlanillaWhereInput["tipo"]; fechaInicio: Date; fechaFin: Date; sucursalId: string | null; divisionId: string | null; departamentoId: string | null }
): Promise<{ revision: RevisionPlanilla; anterior: PlanillaAnterior | null }> {
  // Días del período de quienes están en la planilla: jornada máxima (Arts. 332 y 333).
  const dias = await db.marcaje.findMany({
    where: {
      fecha: { gte: planilla.fechaInicio, lte: planilla.fechaFin },
      empleado: { planillasDetalle: { some: { planillaId: planilla.id } } },
    },
    select: { empleadoId: true, fecha: true, horasNormales: true, horasExtra: true, horasFeriado: true },
  });
  const [actual, anterior, isrManual, rapManual] = await Promise.all([
    db.planillaDetalle.findMany({ where: { planillaId: planilla.id }, select: CAMPOS_LINEA }),
    db.planilla.findFirst({
      where: {
        id: { not: planilla.id },
        tipo: planilla.tipo,
        // Se compara contra otra ordinaria: una de comisiones paga otra cosa.
        clase: "ORDINARIA",
        sucursalId: planilla.sucursalId,
        divisionId: planilla.divisionId,
        departamentoId: planilla.departamentoId,
        estado: { in: ["CALCULADA", "APROBADA", "PAGADA"] },
        fechaFin: { lt: planilla.fechaInicio },
      },
      orderBy: { fechaFin: "desc" },
      select: { id: true, fechaInicio: true, fechaFin: true },
    }),
    isrEsManual(db),
    rapEsManual(db),
  ]);
  const manuales: Manuales = { isr: isrManual, rap: rapManual };
  const previas = anterior ? await db.planillaDetalle.findMany({ where: { planillaId: anterior.id }, select: CAMPOS_LINEA }) : null;
  const lineas = actual.map((f) => aLinea(f, manuales));
  const revision = revisarPlanilla(lineas, previas ? previas.map((f) => aLinea(f, manuales)) : null, excesosDeJornada(dias));
  // RAP a mes vencido: quién quedó sin base y por qué. Sin la opción no consulta nada más.
  // Lo que cambia dinero va antes de «sin cuenta» y «sin correo»; quién entró, al final.
  const rap = await puntosRapMesVencido(db, planilla, lineas);
  const informativos = revision.puntos.findIndex((p) => p.clave === "sin-cuenta" || p.clave === "sin-correo");
  const soloInforma = (p: { clave: string }) => p.clave === "rap-nuevos" || p.clave === "rap-liquidacion";
  revision.puntos.splice(informativos < 0 ? revision.puntos.length : informativos, 0, ...rap.filter((p) => !soloInforma(p)));
  revision.puntos.push(...rap.filter(soloInforma));
  return { revision, anterior };
}
