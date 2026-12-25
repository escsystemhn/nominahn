/**
 * Armado del comprobante de pago a partir de una línea de planilla.
 *
 * Vive aquí y no en cada ruta porque la boleta se emite desde TRES salidas —la
 * vista en pantalla y el PDF (`/api/mis-boletas/[id]`) y el envío por correo
 * (`/api/planillas/[id]/email`)— y todas deben decir exactamente lo mismo. Antes
 * cada una construía su propio objeto con tres cifras.
 *
 * Los conceptos en cero no se imprimen: una boleta con diez líneas a L 0.00 es
 * más difícil de leer que una con las tres que aplican.
 */

import { money, aNumero, sumar, type Money, type MoneyInput } from "./money";
import { rebajarAusencias } from "./ausencias-rebajadas";
import type { DatosBoleta } from "./comprobante";
import { columnasDeDeducciones, deduccionesPorNombre } from "./deducciones-de-linea";
import { calcularMontoHorasExtra, importesHorasExtra, type BaseHoraNocturna, type HorasExtraPorJornada } from "./calculos-hn";
import { RECARGOS, textoHoras } from "./horas-extra-periodo";
import { montoALetras } from "@/lib/documentos/numero-letras";
import { formatCurrency, formatDate, formatDateTime, nombreCompleto } from "@/lib/utils";
import { describirComisiones } from "./planilla-comisiones";

/** Campos de PlanillaDetalle que necesita la boleta. */
export interface DetalleBoleta {
  salarioBase: MoneyInput;
  montoHorasExtra: MoneyInput;
  bonificaciones: MoneyInput;
  otrosIngresos: MoneyInput;
  /** Lo de la planilla de comisiones. Opcional: las líneas de antes no lo traen. */
  comisiones?: MoneyInput | null;
  ihssEmpleado: MoneyInput;
  ivmEmpleado: MoneyInput;
  rapEmpleado: MoneyInput;
  afpEmpleado: MoneyInput;
  isr: MoneyInput;
  impuestoVecinal: MoneyInput;
  cooperativa: MoneyInput;
  prestamos: MoneyInput;
  adelantos: MoneyInput;
  ausencias: MoneyInput;
  /** Opcionales: las planillas anteriores a las incapacidades no los traen. */
  incapacidad?: MoneyInput | null;
  diasIncapacidadIhss?: number | null;
  otrosDeducciones: MoneyInput;
  totalBruto: MoneyInput;
  totalDeducciones: MoneyInput;
  salarioNeto: MoneyInput;
  diasTrabajados: MoneyInput;
  horasExtra: MoneyInput;
  /** El IHSS del empleado es su monto fijo pactado. Opcional: planillas viejas no lo traen. */
  ihssFijo?: boolean;
  /** Lo cobrado de cada tipo de deducción (`PlanillaDetalle.deducciones`, JSON). */
  deducciones?: unknown;
}

interface SucursalBoleta {
  id?: string;
  nombre: string;
  direccion?: string | null;
  telefono?: string | null;
  /** RTN del grupo (jerarquía de nómina), que heredan sus unidades. */
  rtn?: string | null;
}

/** Dónde estaba la persona al pagarle. Las líneas muy antiguas no lo guardaron. */
export interface UbicacionBoleta {
  sucursal?: SucursalBoleta | null;
  division?: { nombre: string; rtn?: string | null } | null;
  departamento?: { nombre: string } | null;
  /** Texto guardado en la línea desde el 2026-11-14; antes, null. */
  puesto?: string | null;
}

export interface ContextoBoleta {
  empresa: { nombre: string; rtn: string; direccion?: string | null; telefono?: string | null };
  empleado: {
    codigo: string;
    identidad: string | null;
    primerNombre: string;
    segundoNombre?: string | null;
    primerApellido: string;
    segundoApellido?: string | null;
    sucursal?: SucursalBoleta | null;
    departamento?: { nombre: string } | null;
    puesto?: { nombre: string } | null;
    /** Mensual, el de hoy. Con `historialSalarios` se sabe el que regía en el período. */
    salarioBase?: MoneyInput | null;
    historialSalarios?: Array<{ fechaCambio: Date; salarioAnterior: MoneyInput }>;
  };
  planilla: {
    tipo: string; fechaInicio: Date; fechaFin: Date; fechaPago?: Date | null; estado?: string;
    /** «COMISIONES»: comprobante de la planilla de comisiones, con el mes de las ventas. */
    clase?: string; mesVentas?: Date | null;
  };
  /** La de la línea de planilla: un período cerrado no cambia si la persona se traslada. */
  ubicacion?: UbicacionBoleta;
  /**
   * Jerarquía de nómina encendida: la sucursal del modelo es el «Grupo» y la división,
   * la «Sucursal» (así lo usa el cliente: Grupo PAGSA → San Pedro Sula). Apagada: «Sucursal» y «División».
   */
  jerarquia?: boolean;
  /** Sólo para probar: por omisión, ahora. */
  emitido?: Date;
  /**
   * Los tipos de deducción en el orden de la empresa (`nombresEnOrden`): el comprobante los
   * lista igual que las columnas de la planilla. Sin él, por nombre.
   */
  ordenDeducciones?: readonly string[];
  /** Para una línea que no guardó su detalle por tipo: lo cobrado (`cobradasSinDetalle`). */
  cobradas?: ReadonlyArray<{ nombre: string; monto: MoneyInput }>;
  /**
   * Las horas extra de la línea por recargo, como las toma el cálculo (lo fijado en el
   * formato y, en cada recargo sin fijar, los marcajes), con la jornada diurna de los
   * parámetros (`horasExtraDeLineas`). Sin ellas, una sola línea con el total.
   */
  horasExtra?: HorasExtraBoleta | null;
}

export interface HorasExtraBoleta {
  horas: HorasExtraPorJornada;
  jornadaHoras: number;
}

/** Lo que la boleta consulta de la sucursal. */
const SUCURSAL_BOLETA = { select: { id: true, nombre: true, direccion: true, telefono: true, rtn: true } } as const;

/** Lo que la boleta consulta de la línea de planilla, además de sus montos. */
export const UBICACION_BOLETA = {
  sucursal: SUCURSAL_BOLETA,
  division: { select: { nombre: true, rtn: true } },
  departamento: { select: { nombre: true } },
} as const;

/** Lo que la boleta consulta del empleado. */
export const EMPLEADO_BOLETA = {
  id: true, codigo: true, identidad: true,
  primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true,
  sucursal: SUCURSAL_BOLETA,
  departamento: { select: { nombre: true } },
  // Sólo para líneas que no guardaron el puesto (anteriores al 2026-11-14).
  puesto: { select: { nombre: true } },
  // El sueldo mensual del comprobante: el de hoy y los cambios, para saber el de aquel período.
  salarioBase: true,
  historialSalarios: { select: { fechaCambio: true, salarioAnterior: true }, orderBy: { fechaCambio: "asc" } },
} as const;

/**
 * El sueldo mensual que regía al cierre del período: si después cambió, el anterior al
 * primer cambio posterior; si no, el de hoy. Así un comprobante viejo no muestra el
 * sueldo de ahora. Sin el sueldo del empleado, `null` (el comprobante no lo imprime).
 */
export function sueldoMensualAlPeriodo(empleado: Pick<ContextoBoleta["empleado"], "salarioBase" | "historialSalarios">, fechaFin: Date) {
  if (empleado.salarioBase === undefined || empleado.salarioBase === null) return null;
  const posterior = (empleado.historialSalarios ?? [])
    .filter((h) => h.fechaCambio.getTime() > fechaFin.getTime())
    .sort((a, b) => a.fechaCambio.getTime() - b.fechaCambio.getTime())[0];
  return money(posterior ? posterior.salarioAnterior : empleado.salarioBase);
}

export const EMPRESA_BOLETA = { select: { nombre: true, rtn: true, direccion: true, telefono: true } } as const;

const TIPO_PLANILLA: Record<string, string> = { SEMANAL: "Planilla semanal", QUINCENAL: "Planilla quincenal", MENSUAL: "Planilla mensual" };

/** Una línea de la boleta, omitida cuando el importe es cero. */
function linea(nombre: string, valor: MoneyInput): Array<[string, string]> {
  return money(valor).isZero() ? [] : [[nombre, formatCurrency(aNumero(valor))]];
}

/** «14.5», no «15»: redondear los días de una media jornada cambia lo que se pagó. */
function cantidad(valor: MoneyInput): string {
  return money(valor).toDecimalPlaces(2).toString();
}

/** «Grupo PAGSA» y no «Grupo Grupo PAGSA»: el nombre ya puede traer la palabra. */
function rotular(etiqueta: string, nombre: string): string {
  return nombre.trim().toLowerCase().startsWith(`${etiqueta.toLowerCase()} `) ? nombre.trim() : `${etiqueta} ${nombre.trim()}`;
}

/**
 * Las líneas de ubicación bajo el nombre de la empresa, de lo general a lo particular.
 * Con la jerarquía de nómina, sólo la sucursal donde se paga: «Sucursal San Pedro Sula».
 * El grupo es una agrupación interna de planilla («Confidencial») y no va (pedido de Edbin,
 * 2026-12-25, como en las constancias desde el 12-05); se nombra sólo si la línea no tiene
 * sucursal. Sin la jerarquía: «Sucursal …», «División …». La sucursal que se llama igual que
 * la empresa se omite.
 */
export function ubicacionDeMembrete(sucursal: string | null, division: string | null, jerarquia: boolean): string[] {
  if (jerarquia && division) return [rotular("Sucursal", division)];
  const [primero, segundo] = jerarquia ? ["Grupo", "Sucursal"] : ["Sucursal", "División"];
  return [sucursal ? rotular(primero, sucursal) : null, division ? rotular(segundo, division) : null].filter((l): l is string => !!l);
}

/**
 * Quién paga, para el encabezado: la unidad si tiene RTN propio, si no su grupo si lo
 * tiene, y si no la empresa principal. Las unidades de Grupo PAGSA comparten el RTN del
 * grupo; las de «Confidencial» tienen cada una el suyo (pedido de Edbin, 2026-11-16).
 */
export function entidadLegal(
  empresa: { nombre: string; rtn: string },
  grupo: { nombre: string; rtn?: string | null } | null,
  unidad: { nombre: string; rtn?: string | null } | null
): { nombre: string; rtn: string } {
  if (unidad?.rtn) return { nombre: unidad.nombre, rtn: unidad.rtn };
  if (grupo?.rtn) return { nombre: grupo.nombre, rtn: grupo.rtn };
  return { nombre: empresa.nombre, rtn: empresa.rtn };
}

/** Quién paga y dónde trabaja la persona, como lo imprime el membrete. */
export interface EncabezadoLegal {
  /** Razón social y RTN de quien paga (`entidadLegal`). */
  nombre: string;
  rtn: string;
  /** La sucursal del modelo, si no se llama igual que la empresa ni que quien paga. */
  sucursal: string | null;
  /** La división, si no se llama igual que quien paga. */
  division: string | null;
  /** «Sucursal San Pedro Sula» con la jerarquía; «Sucursal …», «División …» sin ella (ver `ubicacionDeMembrete`). */
  ubicacion: string[];
  direccion: string | null;
  telefono: string | null;
}

/**
 * El encabezado de un documento de la persona: el comprobante y, desde el 2026-12-03, las
 * constancias (pedido de Edbin: «en la información de la empresa debe salir la sucursal
 * donde trabaja»). Una sola regla para los dos.
 */
export function encabezadoLegal(
  empresa: { nombre: string; rtn: string; direccion?: string | null; telefono?: string | null },
  sucursal: SucursalBoleta | null,
  divisionDeLinea: { nombre: string; rtn?: string | null } | null,
  jerarquia: boolean,
): EncabezadoLegal {
  const entidad = entidadLegal(empresa, sucursal, divisionDeLinea);
  const igual = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  // Una instalación con una sola sucursal suele llamarla igual que la empresa; y el grupo
  // que ya encabeza el documento (por su RTN) no se repite debajo.
  const sucursalVisible = sucursal && !igual(sucursal.nombre, empresa.nombre) && !igual(sucursal.nombre, entidad.nombre) ? sucursal.nombre : null;
  const divisionNombre = divisionDeLinea?.nombre ?? null;
  const division = divisionNombre && !igual(divisionNombre, entidad.nombre) ? divisionNombre : null;
  return {
    nombre: entidad.nombre,
    rtn: entidad.rtn,
    sucursal: sucursalVisible,
    division,
    ubicacion: ubicacionDeMembrete(sucursalVisible, division, jerarquia),
    direccion: sucursal?.direccion || empresa.direccion || null,
    telefono: sucursal?.telefono || empresa.telefono || null,
  };
}

/** Mismo trato que el reporte: lo de la línea primero; si no lo guardó, lo actual del empleado. */
export function sucursalDeBoleta(ubicacion: UbicacionBoleta | undefined, empleado: ContextoBoleta["empleado"]): SucursalBoleta | null {
  return ubicacion?.sucursal ?? empleado.sucursal ?? null;
}

/**
 * Las deducciones del empleado por tipo, con la misma regla que las columnas de la planilla
 * (`deduccionesPorNombre`): lo guardado en la línea; si es de antes, lo cobrado registrado
 * que cuadre; y si tampoco, las categorías de siempre. La AFP va aquí, como un tipo más.
 */
function deduccionesDelEmpleado(detalle: DetalleBoleta, ctx: ContextoBoleta): Array<[string, string]> {
  const porTipo = deduccionesPorNombre(detalle, ctx.cobradas?.map((c) => ({ nombre: c.nombre, monto: c.monto })));
  return columnasDeDeducciones([porTipo], ctx.ordenDeducciones ?? []).flatMap((nombre) => linea(nombre, porTipo.get(nombre)!));
}

/**
 * Si las horas por recargo de hoy reproducen al centavo lo que pagó la línea: las mismas
 * horas en total y el mismo importe con el sueldo de aquel período. Si después se corrigió
 * un marcaje o se volvió a importar el formato de ese período, no: mostrarlas separadas
 * inventaría un reparto. Lo usan el comprobante y la planilla en pantalla e impresa.
 *
 * Devuelve con qué regla se pagó el 75 %: la de hoy o, si la línea tiene horas nocturnas y
 * se calculó antes del 2026-11-11, la de antes, sobre la hora diurna (pedido de Edbin,
 * 2026-12-07). `null`: con ninguna.
 */
export function reglaQueReproduce(
  linea: { montoHorasExtra: MoneyInput; horasExtra?: MoneyInput | null },
  h: HorasExtraBoleta | null | undefined,
  sueldo: Money | null,
): BaseHoraNocturna | null {
  const pagado = money(linea.montoHorasExtra);
  if (!h || !sueldo || !pagado.greaterThan(0)) return null;
  const centesimas = (v: MoneyInput) => Math.round(Number(v) * 100);
  const horas = RECARGOS.reduce((s, r) => s + (h.horas[r.clave] ?? 0), 0);
  if (horas <= 0 || centesimas(horas) !== centesimas(linea.horasExtra ?? 0)) return null;
  // Sin horas nocturnas las dos reglas dan lo mismo: basta la de hoy.
  const reglas: BaseHoraNocturna[] = (h.horas.nocturnas ?? 0) > 0 ? ["nocturna", "diurna"] : ["nocturna"];
  return reglas.find((r) => calcularMontoHorasExtra(sueldo, h.horas, h.jornadaHoras, r).equals(pagado)) ?? null;
}

/**
 * Las horas extra por recargo, cada una con sus horas y su importe (pedido de Edbin,
 * 2026-12-07): «Horas extra 25 % (13 h)». Sólo si las horas de hoy reproducen al centavo
 * lo pagado —las mismas horas en total y el mismo importe con el sueldo de aquel período—:
 * si después se corrigió un marcaje o se volvió a importar el formato de ese período, el
 * comprobante no inventa un reparto y queda una sola línea con el total (`null`).
 *
 * El motor redondea la SUMA, no cada recargo; para que las líneas sumen exactamente lo
 * pagado, cada una lleva su valor exacto truncado al centavo y los centavos que faltan van a
 * las de mayor fracción (método del resto mayor). Así una línea exacta nunca se mueve.
 */
export function horasExtraPorRecargo(detalle: Pick<DetalleBoleta, "montoHorasExtra" | "horasExtra">, ctx: Pick<ContextoBoleta, "empleado" | "planilla" | "horasExtra">): Array<[string, string]> | null {
  const pagado = money(detalle.montoHorasExtra);
  const h = ctx.horasExtra;
  const sueldo = sueldoMensualAlPeriodo(ctx.empleado, ctx.planilla.fechaFin);
  const regla = reglaQueReproduce(detalle, h, sueldo);
  if (!h || !sueldo || !regla) return null;
  const tramos = RECARGOS.map((r) => ({ r, horas: h.horas[r.clave] ?? 0 })).filter((t) => t.horas > 0);

  // Con la regla con que se pagó: cada línea con lo que de verdad se pagó por ella.
  const exactos = importesHorasExtra(sueldo, h.horas, h.jornadaHoras, regla);
  const enCentavos = tramos.map((t) => exactos[t.r.clave].times(100));
  const centavos: Money[] = enCentavos.map((c) => c.floor());
  const faltan = pagado.times(100).minus(sumar(...centavos)).toNumber();
  if (!Number.isInteger(faltan) || faltan < 0 || faltan > tramos.length) return null;
  const porFraccion = tramos.map((_, i) => i).sort((a, b) => enCentavos[b].minus(centavos[b]).comparedTo(enCentavos[a].minus(centavos[a])) || a - b);
  for (const i of porFraccion.slice(0, faltan)) centavos[i] = centavos[i].plus(1);
  return tramos.map((t, i) => [`Horas extra ${t.r.porcentaje} % (${textoHoras(t.horas)})`, formatCurrency(aNumero(centavos[i].div(100)))]);
}

export function construirBoleta(detalle: DetalleBoleta, ctx: ContextoBoleta): DatosBoleta {
  // El IHSS en una sola línea con el total del trabajador, Enfermedad y Maternidad más
  // Invalidez, Vejez y Muerte (pedido de Edbin, 2026-12-07). Antes iba en dos líneas, y
  // con monto fijo como «IHSS — monto fijo». El desglose sigue en los reportes al IHSS.
  const lineasIHSS = linea("IHSS", detalle.ihssEmpleado);

  // Los días que no trabajó no van como deducción: el salario ya viene rebajado y los días
  // trabajados dicen cuántos fueron («si faltó 1 día, que diga 14»; pedido de Edbin,
  // 2026-12-07). Por eso el total devengado y el de deducciones bajan lo mismo y el neto
  // no cambia. La planilla hace lo mismo (2026-12-16).
  const pagado = rebajarAusencias(detalle);

  const sucursal = sucursalDeBoleta(ctx.ubicacion, ctx.empleado);
  const departamento = ctx.ubicacion?.departamento ?? ctx.empleado.departamento;
  const neto = money(detalle.salarioNeto);
  const enc = encabezadoLegal(ctx.empresa, sucursal, ctx.ubicacion?.division ?? null, !!ctx.jerarquia);
  // La de comisiones no paga días ni sueldo: el período es el mes de las ventas.
  const deComisiones = ctx.planilla.clase === "COMISIONES";

  return {
    estado: ctx.planilla.estado,
    empresa: enc.nombre,
    empresaRtn: enc.rtn,
    sucursal: enc.sucursal,
    ubicacion: enc.ubicacion,
    direccion: enc.direccion,
    telefono: enc.telefono,
    division: enc.division,
    departamento: departamento?.nombre ?? null,
    // El de la línea; una línea anterior al 2026-11-14 no lo guardó y muestra el actual.
    puesto: ctx.ubicacion?.puesto ?? ctx.empleado.puesto?.nombre ?? null,
    nombreEmpleado: nombreCompleto(ctx.empleado),
    codigoEmpleado: ctx.empleado.codigo,
    identidad: ctx.empleado.identidad ?? "—",
    periodo: deComisiones
      ? describirComisiones({ fechaInicio: ctx.planilla.fechaInicio, mesVentas: ctx.planilla.mesVentas ?? null })
      : `${formatDate(ctx.planilla.fechaInicio)} al ${formatDate(ctx.planilla.fechaFin)}`,
    tipoPlanilla: deComisiones ? "Planilla de comisiones" : TIPO_PLANILLA[ctx.planilla.tipo] ?? ctx.planilla.tipo,
    comisiones: deComisiones,
    fechaPago: ctx.planilla.fechaPago ? formatDate(ctx.planilla.fechaPago) : null,
    // Vacío no se imprime (ver `filasDelTrabajador`).
    diasTrabajados: deComisiones ? "" : cantidad(detalle.diasTrabajados),
    horasExtra: cantidad(detalle.horasExtra),
    salarioMensual: deComisiones ? null : ((s) => (s ? formatCurrency(s) : null))(sueldoMensualAlPeriodo(ctx.empleado, ctx.planilla.fechaFin)),

    ingresos: [
      ...linea("Salario base", pagado.salario),
      ...(horasExtraPorRecargo(detalle, ctx) ?? linea("Horas extraordinarias", detalle.montoHorasExtra)),
      ...linea("Bonificaciones", detalle.bonificaciones),
      ...linea("Otros ingresos", detalle.otrosIngresos),
      ...linea("Comisiones", detalle.comisiones ?? 0),
    ],

    // Como las columnas de la planilla (pedido de Edbin, 2026-11-24): las de ley, luego cada
    // deducción del empleado con su nombre («Cooperativa Audi», «Préstamo RAP», «AFP
    // Atlántida») en el orden de la empresa, y al final la incapacidad. Antes se agrupaban
    // en «Cooperativa», «Préstamos», «Adelantos» y «Otras deducciones».
    deducciones: [
      ...lineasIHSS,
      ...linea("RAP", detalle.rapEmpleado),
      ...linea("ISR retenido", detalle.isr),
      ...linea("Impuesto vecinal", detalle.impuestoVecinal),
      ...deduccionesDelEmpleado(detalle, ctx),
      // Sólo lo que pasara del salario del período (el cálculo no lo permite): lo demás ya
      // está rebajado del salario.
      ...linea("Ausencias", pagado.ausencias),
      ...linea(detalle.diasIncapacidadIhss ? `Incapacidad IHSS (${detalle.diasIncapacidadIhss} ${detalle.diasIncapacidadIhss === 1 ? "día" : "días"})` : "Incapacidad IHSS", detalle.incapacidad ?? 0),
    ],

    totalBruto: formatCurrency(aNumero(pagado.bruto)),
    totalDeducciones: formatCurrency(aNumero(pagado.deducciones)),
    salarioNeto: formatCurrency(aNumero(detalle.salarioNeto)),
    // Un neto negativo se imprime en cifras, pero no tiene forma de leerse en letras.
    netoEnLetras: neto.isNegative() ? null : montoALetras(aNumero(detalle.salarioNeto)),
    emitido: formatDateTime(ctx.emitido ?? new Date()),
  };
}

/** «comprobante-EMP-0001-2026-08-31.pdf». El código lo escriben los usuarios y va en un encabezado. */
export function nombreArchivoComprobante(codigo: string, fechaFin: Date): string {
  const limpio = codigo.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "empleado";
  return `comprobante-${limpio}-${fechaFin.toISOString().slice(0, 10)}.pdf`;
}
