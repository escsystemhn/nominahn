import { NextRequest, NextResponse } from "next/server";
import { CausaTerminacion } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requerirPermiso } from "@/lib/auth/guard";
import { alcanzaEmpleado, filtroPorEmpleado } from "@/lib/auth/alcance";
import { audit, getClientInfo } from "@/lib/audit";
import { cerrarContratoVigente } from "@/lib/empleados/contratos-bd";
import { parsearBody, zId } from "@/lib/http/validar";
import {
  calcularLiquidacion,
  CONCEPTO_FONDO_RESERVA,
  CONCEPTO_PAGADO_13,
  CONCEPTO_PAGADO_14,
  CRITERIO_SALARIO_POR_OMISION,
  FACTOR_DECIMOS,
  salarioOrdinarioPromedio,
  MESES_PROMEDIO_SALARIO,
  MAX_EMPLEADOS_MICROEMPRESA,
  type CriterioSalarioLiquidacion,
} from "@/lib/payroll/liquidacion";
import { calcularDecimo, salarioBasePromedio, ventanaDevengo } from "@/lib/payroll/decimos";
import { money, aNumero, minimo, redondear, sumar, CERO, type Money, type MoneyInput } from "@/lib/payroll/money";
import { anioDecimoEnCurso, ETIQUETA_ANTICIPO, repartirAnticipos } from "@/lib/prestaciones/anticipos";
import { anticiposParaLiquidacion, aplicarAnticipos, liberarAnticipos } from "@/lib/prestaciones/anticipos-bd";
import { cargarParametrosLegales } from "@/lib/payroll/parametros-bd";
import { CLAVE_RAP_PENDIENTE, mesDe, mesSiguiente, nombreMes } from "@/lib/payroll/rap-mes-vencido";
import { rapPendienteAlSalir } from "@/lib/payroll/rap-mes-vencido-bd";
import { enumerar } from "@/lib/horarios/fechas";
import { formatCurrency } from "@/lib/utils";
import { z } from "zod";

const schemaCalcular = z.object({
  empleadoId: zId,
  causa: z.enum(CausaTerminacion),
  fechaSalida: z.coerce.date(),
  /** Días de vacaciones ya gozados; si se omite se leen del saldo registrado. */
  diasVacacionesGozados: z.number().min(0).optional(),
  /** El patrono dio el preaviso por escrito y el trabajador lo laboró. */
  preavisoOtorgado: z.boolean().optional(),
  salariosPendientes: z.number().min(0).optional(),
  otrosAdeudos: z.number().min(0).optional(),
  /** Anticipos o préstamos a descontar del finiquito. */
  deducciones: z.number().min(0).optional(),
  /**
   * Saldo del Fondo de Reserva Laboral certificado por el RAP. Si se omite se
   * estima con los aportes de las planillas confirmadas (sin rendimientos).
   */
  saldoFondoReserva: z.number().min(0).optional(),
  /** Con qué salario se calculan preaviso, cesantía y vacaciones (`CriterioSalarioLiquidacion`). */
  criterioSalario: z.enum(["ORDINARIO_14_12", "PROMEDIO_DEVENGADO"]).optional(),
  /**
   * Salario mensual escrito a mano: el ordinario (antes del × 14/12) o el promedio
   * devengado, según el criterio. Para cuando el sistema no tiene los seis meses.
   */
  salarioMensual: z.number().positive().max(10_000_000).optional(),
  /** Guardar el finiquito. Sin esto sólo se devuelve la simulación. */
  guardar: z.boolean().optional(),
  /**
   * Al guardar, dar por saldados los préstamos y anticipos vigentes del
   * empleado: su saldo se descuenta en `deducciones` (Art. 372 C.T. permite
   * liquidar la deuda al terminar el contrato).
   */
  liquidarPrestamos: z.boolean().optional(),
});

// ─── GET: finiquitos emitidos ─────────────────────────────────────────────────

export async function GET(req: NextRequest) {
  const g = await requerirPermiso("prestaciones.ver");
  if (!g.ok) return g.response;

  const { searchParams } = new URL(req.url);
  const empleadoId = searchParams.get("empleadoId") || undefined;

  const liquidaciones = await prisma.liquidacionFinal.findMany({
    where: { ...(empleadoId ? { empleadoId } : {}), AND: [filtroPorEmpleado(g.usuario)] },
    include: {
      empleado: {
        select: {
          codigo: true, identidad: true, primerNombre: true, segundoNombre: true,
          primerApellido: true, segundoApellido: true,
        },
      },
    },
    orderBy: { fechaSalida: "desc" },
    take: 100,
  });

  return NextResponse.json(liquidaciones);
}

// ─── POST: cálculo del finiquito ──────────────────────────────────────────────

export async function POST(req: NextRequest) {
  const g = await requerirPermiso("prestaciones.generar");
  if (!g.ok) return g.response;

  const parsed = await parsearBody(req, schemaCalcular);
  if (!parsed.ok) return parsed.response;
  const {
    empleadoId, causa, fechaSalida, diasVacacionesGozados,
    preavisoOtorgado, salariosPendientes, otrosAdeudos, deducciones, guardar, liquidarPrestamos,
    saldoFondoReserva, salarioMensual,
  } = parsed.data;
  const criterio: CriterioSalarioLiquidacion = parsed.data.criterioSalario ?? CRITERIO_SALARIO_POR_OMISION;

  const empleado = await prisma.empleado.findUnique({
    where: { id: empleadoId },
    select: {
      id: true, sucursalId: true, departamentoId: true, salarioBase: true, fechaIngreso: true, estado: true, aplicaRap: true,
      historialSalarios: { select: { salarioAnterior: true, fechaCambio: true }, orderBy: { fechaCambio: "asc" } },
    },
  });
  // Fuera de su alcance responde igual que si no existiera (ver alcanzaEmpleado).
  if (!empleado || !alcanzaEmpleado(g.usuario, empleado)) return NextResponse.json({ error: "Empleado no encontrado" }, { status: 404 });

  if (fechaSalida < empleado.fechaIngreso) {
    return NextResponse.json(
      { error: "La fecha de salida no puede ser anterior a la de ingreso" },
      { status: 400 }
    );
  }

  // Un finiquito ya pagado no se recalcula en silencio.
  const yaPagada = await prisma.liquidacionFinal.findFirst({
    where: { empleadoId, estado: { in: ["APROBADA", "PAGADA"] } },
    select: { id: true, estado: true },
  });
  if (yaPagada && guardar) {
    return NextResponse.json(
      {
        error: `Este empleado ya tiene una liquidación ${yaPagada.estado}. Anúlela antes de recalcular.`,
        liquidacionId: yaPagada.id,
      },
      { status: 409 }
    );
  }

  // ─── Salario de la liquidación ─────────────────────────────────────────────
  // Dos criterios (`CriterioSalarioLiquidacion`). En los dos se puede escribir el
  // salario a mano: el sistema sólo conoce las planillas desde que se empezó a usar.
  const anio13 = anioDecimoEnCurso("DECIMO_TERCERO", fechaSalida);
  const anio14 = anioDecimoEnCurso("DECIMO_CUARTO", fechaSalida);
  const desdeEnVentana = (desde: Date) => (empleado.fechaIngreso > desde ? empleado.fechaIngreso : desde);
  const salarioBaseEntre = (desde: Date) =>
    salarioBasePromedio(empleado.salarioBase, empleado.historialSalarios, desdeEnVentana(desde), fechaSalida);
  const aMano = salarioMensual !== undefined ? money(salarioMensual) : null;

  /** Base de preaviso, cesantía y vacaciones. */
  let salarioPromedio: Money;
  /** Base de cada décimo proporcional. */
  let salario13: Money;
  let salario14: Money;
  /** Salario ordinario antes del × 14/12 (sólo en ese criterio). */
  let salarioOrdinario: Money | null = null;
  let notaPromedio: string;

  if (criterio === "ORDINARIO_14_12") {
    // Salario base de los últimos seis meses (promediado si cambió) y, para los
    // décimos, el de su propia ventana: lo mismo que calcula la pestaña Décimos.
    const seisMeses = new Date(Date.UTC(fechaSalida.getUTCFullYear(), fechaSalida.getUTCMonth() - MESES_PROMEDIO_SALARIO, fechaSalida.getUTCDate() + 1));
    salarioOrdinario = aMano ?? salarioBaseEntre(seisMeses);
    salarioPromedio = redondear(salarioOrdinario.times(FACTOR_DECIMOS));
    salario13 = aMano ?? salarioBaseEntre(ventanaDevengo("DECIMO_TERCERO", anio13).desde);
    salario14 = aMano ?? salarioBaseEntre(ventanaDevengo("DECIMO_CUARTO", anio14).desde);
    const origen = aMano
      ? "escrito a mano"
      : salarioOrdinario.equals(money(empleado.salarioBase))
        ? "el salario base"
        : "el salario base, promediado en los últimos seis meses";
    notaPromedio =
      `Salario ordinario mensual: ${formatCurrency(aNumero(salarioOrdinario))} (${origen}). ` +
      `Para preaviso, cesantía y vacaciones se le suma la parte del 13.º y del 14.º mes (× 14 / 12): ${formatCurrency(aNumero(salarioPromedio))}. ` +
      "Los décimos proporcionales van sobre el salario ordinario.";
  } else {
    // Lo devengado en las planillas confirmadas (también la del mes de salida, que paga
    // sólo los días trabajados) de los seis meses anteriores al de la salida y de ese
    // mismo mes; el promedio es por mes, no por planilla (`salarioOrdinarioPromedio`).
    const inicioVentana = new Date(Date.UTC(fechaSalida.getUTCFullYear(), fechaSalida.getUTCMonth() - MESES_PROMEDIO_SALARIO, 1));
    const lineas = aMano ? [] : await prisma.planillaDetalle.findMany({
      where: {
        empleadoId,
        planilla: { estado: { in: ["CALCULADA", "APROBADA", "PAGADA"] }, fechaInicio: { lte: fechaSalida }, fechaFin: { gte: inicioVentana } },
      },
      select: { totalBruto: true, planilla: { select: { fechaInicio: true, fechaFin: true } } },
    });
    const promedio = salarioOrdinarioPromedio(
      lineas.map((l) => ({ totalBruto: l.totalBruto, fechaInicio: l.planilla.fechaInicio, fechaFin: l.planilla.fechaFin })),
      { fechaSalida, fechaIngreso: empleado.fechaIngreso },
    );
    // Sin planillas registradas —empleado reciente o migración— se cae al salario
    // base, que es el único dato disponible.
    salarioPromedio = aMano ?? (promedio.promedio.isZero() ? money(empleado.salarioBase) : promedio.promedio);
    salario13 = salarioPromedio;
    salario14 = salarioPromedio;
    const mesesTexto = (m: number) => `${m.toLocaleString("es-HN", { maximumFractionDigits: 2 })} ${m === 1 ? "mes" : "meses"}`;
    notaPromedio = aMano
      ? `Salario promedio mensual escrito a mano: ${formatCurrency(aNumero(salarioPromedio))}.`
      : promedio.promedio.isZero()
        ? "No hay planillas confirmadas en los últimos seis meses: el salario promedio es el salario base del empleado."
        : `Salario promedio: lo devengado en ${mesesTexto(promedio.meses)} de planillas confirmadas (${promedio.periodos} ${promedio.periodos === 1 ? "planilla" : "planillas"}), llevado a un mes.` +
          (promedio.meses < MESES_PROMEDIO_SALARIO ? " Son menos de seis meses: se promedió con el tiempo que cubren; si el sistema no tiene los meses anteriores, escriba el salario a mano." : "");
  }

  // ─── Décimos proporcionales ────────────────────────────────────────────────
  // Cada décimo, el de la ventana que contiene la salida. El 14.º va de julio a junio:
  // antes se usaba el año de la salida y, para una salida de julio en adelante, se
  // calculaba el 14.º ya pagado en junio y lo de julio a la salida se perdía.
  const decimo13 = calcularDecimo({
    tipo: "DECIMO_TERCERO", anio: anio13,
    fechaIngreso: empleado.fechaIngreso, fechaSalida,
    salarioPromedio: salario13, hasta: fechaSalida,
  });
  const decimo14 = calcularDecimo({
    tipo: "DECIMO_CUARTO", anio: anio14,
    fechaIngreso: empleado.fechaIngreso, fechaSalida,
    salarioPromedio: salario14, hasta: fechaSalida,
  });

  // Lo PAGADO de esos décimos no se paga dos veces y va en su línea. Lo sólo calculado
  // en la pestaña Décimos no se resta: al guardar el finiquito se quita de ese cálculo,
  // porque el finiquito lo paga. Antes se restaba también lo calculado sin pagar, en
  // silencio y con el promedio equivocado de esa pestaña.
  const yaLiquidados = await prisma.liquidacionDecimo.findMany({
    where: {
      empleadoId,
      estado: { in: ["CALCULADA", "PAGADA"] },
      OR: [{ tipo: "DECIMO_TERCERO", anio: anio13 }, { tipo: "DECIMO_CUARTO", anio: { in: [anio14, anio14 - 1] } }],
    },
    select: { id: true, tipo: true, anio: true, estado: true, montoDevengado: true },
  });
  const delEnCurso = (tipo: "DECIMO_TERCERO" | "DECIMO_CUARTO") =>
    yaLiquidados.find((l) => l.tipo === tipo && l.anio === (tipo === "DECIMO_TERCERO" ? anio13 : anio14));
  const pagado = (tipo: "DECIMO_TERCERO" | "DECIMO_CUARTO") => {
    const l = delEnCurso(tipo);
    return money(l?.estado === "PAGADA" ? l.montoDevengado : 0);
  };
  /** Décimos en curso calculados sin pagar: el finiquito los reemplaza al guardarse. */
  const decimosQueReemplaza = (["DECIMO_TERCERO", "DECIMO_CUARTO"] as const)
    .map((tipo) => delEnCurso(tipo))
    .filter((l): l is NonNullable<typeof l> => l?.estado === "CALCULADA");
  // Si sale de julio en adelante, el 14.º anterior (julio a junio) ya debió pagarse en junio.
  // Si el sistema no lo tiene, se avisa: no se suma solo porque pudo pagarse fuera.
  const catorceavoAnteriorSinRegistro =
    anio14 > fechaSalida.getUTCFullYear() &&
    empleado.fechaIngreso <= new Date(Date.UTC(anio14 - 1, 5, 30)) &&
    !yaLiquidados.some((l) => l.tipo === "DECIMO_CUARTO" && l.anio === anio14 - 1);

  // ─── Vacaciones ya gozadas ─────────────────────────────────────────────────
  let gozados = diasVacacionesGozados;
  if (gozados === undefined) {
    const saldo = await prisma.saldoVacaciones.findUnique({
      where: { empleadoId },
      select: { diasTomados: true },
    });
    gozados = saldo ? Number(saldo.diasTomados) : 0;
  }

  // ─── Tamaño de la empresa ──────────────────────────────────────────────────
  // Hasta diez trabajadores: tope de cesantía reducido y sin 35 % por renuncia
  // (Art. 120-A). Es la razón por la que el formulario de la Secretaría de
  // Trabajo pregunta «Más de 10 Empleados». Este conteo NO lleva alcance: es el
  // tamaño de la empresa entera, y acotarlo cambiaría el importe del finiquito
  // según quién lo calcule.
  const totalActivos = await prisma.empleado.count({ where: { estado: "ACTIVO" } });
  const esMicroempresa = totalActivos <= MAX_EMPLEADOS_MICROEMPRESA;

  // ─── Fondo de Reserva Laboral ──────────────────────────────────────────────
  // Su saldo se descuenta de la cesantía (Decreto 47-2024, Art. 6). Lo correcto
  // es el saldo que certifica el RAP; sin él se estima con los aportes de las
  // planillas confirmadas, que no incluyen rendimientos.
  let fondoEstimado = false;
  let saldoFondo = saldoFondoReserva !== undefined ? money(saldoFondoReserva) : CERO;
  if (saldoFondoReserva === undefined) {
    const aportes = await prisma.planillaDetalle.aggregate({
      where: {
        empleadoId,
        // Incluye la planilla del mes de la salida, que termina después de ella.
        planilla: { estado: { in: ["CALCULADA", "APROBADA", "PAGADA"] }, fechaInicio: { lte: fechaSalida } },
      },
      _sum: { reservaLaboral: true },
    });
    saldoFondo = money(aportes._sum.reservaLaboral ?? 0);
    fondoEstimado = true;
  }

  // ─── RAP a mes vencido ─────────────────────────────────────────────────────
  // Lo del mes de salida (y lo del anterior que sus planillas no alcanzaron) ya no
  // tiene planilla siguiente: lo toma el finiquito (`rap-mes-vencido.ts`).
  // Una ficha que no cotiza al RAP (cotiza en otra nómina) no deja RAP pendiente.
  const rapPendiente = empleado.aplicaRap ? await rapPendienteAlSalir(prisma, empleado, fechaSalida, await cargarParametrosLegales()) : null;
  const mesesRap = rapPendiente ? enumerar(rapPendiente.meses.map((m) => nombreMes(m.mes).replace(/ de \d{4}$/, ""))) : "";

  // ─── Anticipos pagados aparte ──────────────────────────────────────────────
  // Negociación de prestaciones (se rebaja de la cesantía) y adelantos de los décimos en
  // curso (se rebajan del proporcional). Ver AnticipoPrestacion en el esquema.
  const anticipos = await anticiposParaLiquidacion(prisma, empleadoId, { decimoTercero: anio13, decimoCuarto: anio14 });
  const suma = (lista: readonly { monto: MoneyInput }[]) => sumar(...lista.map((a) => a.monto));

  const resultado = calcularLiquidacion({
    fechaIngreso: empleado.fechaIngreso,
    fechaSalida,
    causa,
    salarioPromedio,
    esMicroempresa,
    diasVacacionesGozados: gozados,
    preavisoOtorgado,
    decimoTerceroDevengado: decimo13.montoDevengado,
    decimoCuartoDevengado: decimo14.montoDevengado,
    decimoTerceroPagado: pagado("DECIMO_TERCERO"),
    decimoCuartoPagado: pagado("DECIMO_CUARTO"),
    salariosPendientes,
    otrosAdeudos,
    deducciones,
    deduccionesLegales: rapPendiente
      ? [{ clave: CLAVE_RAP_PENDIENTE, concepto: `RAP del trabajador pendiente (${mesesRap})`, base: "Art. 43 Ley del RAP", monto: rapPendiente.empleado }]
      : [],
    saldoFondoReserva: saldoFondo,
    negociacionPrestaciones: suma(anticipos.negociacion),
    adelantoDecimoTercero: suma(anticipos.adelanto13),
    adelantoDecimoCuarto: suma(anticipos.adelanto14),
  });
  resultado.observaciones.unshift(notaPromedio);
  for (const d of decimosQueReemplaza) {
    const nombre = d.tipo === "DECIMO_TERCERO" ? "13.º" : "14.º";
    resultado.observaciones.push(
      `La pestaña Décimos tiene calculado, sin pagar, el ${nombre} de ${d.anio} de esta persona por ${formatCurrency(aNumero(d.montoDevengado))}: ` +
        "no se resta aquí, y al guardar la liquidación se quita de ese cálculo, porque lo paga el finiquito."
    );
  }
  if (catorceavoAnteriorSinRegistro) {
    resultado.observaciones.push(
      `No hay registro del décimo cuarto mes de ${anio14 - 1} (julio de ${anio14 - 2} a junio de ${anio14 - 1}): ` +
        "si no se le pagó, súmelo en «Otros adeudos»."
    );
  }
  // Cómo se reparte cada rebaja entre los anticipos, del más antiguo al más reciente.
  const repartos = {
    negociacion: repartirAnticipos(anticipos.negociacion, resultado.rebajas.negociacion),
    adelanto13: repartirAnticipos(anticipos.adelanto13, resultado.rebajas.adelanto13),
    adelanto14: repartirAnticipos(anticipos.adelanto14, resultado.rebajas.adelanto14),
  };
  const aplicadoA = new Map(
    Object.values(repartos).flatMap((r) => r.partes.map((x) => [x.id, x.monto] as const))
  );
  if (rapPendiente && rapPendiente.meses.length > 0) {
    const pagoEn = nombreMes(mesSiguiente(mesDe(fechaSalida)));
    resultado.observaciones.push(
      `RAP a mes vencido: se descuentan ${formatCurrency(aNumero(rapPendiente.empleado))} del trabajador por ${mesesRap}. ` +
        `El patrono entera además ${formatCurrency(aNumero(rapPendiente.empleador))} de RAP patronal y ${formatCurrency(aNumero(rapPendiente.reserva))} de Reserva Laboral: ` +
        `todo se paga al RAP del 1 al 10 de ${pagoEn}.`
    );
  }
  if (fondoEstimado && saldoFondo.greaterThan(0) && resultado.conceptos.some((c) => c.concepto === CONCEPTO_FONDO_RESERVA)) {
    resultado.observaciones.push(
      "El saldo del Fondo de Reserva se estimó con los aportes de las planillas, sin rendimientos: anote el saldo que certifica el RAP antes de guardar."
    );
  }

  // Préstamos y anticipos vigentes: se sugieren como deducción del finiquito.
  const deudasVigentes = await prisma.deduccionEmpleado.findMany({
    where: { empleadoId, activo: true, saldo: { gt: 0 }, tipoDeduccion: { tipo: { in: ["PRESTAMO", "ADELANTO"] } } },
    select: { id: true, saldo: true, activo: true, observacion: true, fechaInicio: true, tipoDeduccion: { select: { nombre: true } } },
    orderBy: { fechaInicio: "asc" },
  });
  const saldoDeduccionesPendientes = deudasVigentes.reduce((acc, d) => acc.plus(money(d.saldo ?? 0)), CERO);

  const importe = (prefijo: string) =>
    resultado.conceptos.find((c) => c.concepto.startsWith(prefijo))?.monto ?? CERO;

  const respuesta = {
    empleadoId,
    causa,
    fechaIngreso: empleado.fechaIngreso,
    fechaSalida,
    esMicroempresa,
    criterioSalario: criterio,
    salarioEscritoAMano: aMano !== null,
    /** Salario ordinario antes del × 14/12; null en el criterio del promedio devengado. */
    salarioOrdinario: salarioOrdinario ? aNumero(salarioOrdinario) : null,
    /** Base de preaviso, cesantía y vacaciones. */
    salarioPromedio: aNumero(salarioPromedio),
    salarioDiario: aNumero(resultado.salarioDiario),
    tiempoServicio: resultado.tiempoServicio,
    conceptos: resultado.conceptos.map((c) => ({ ...c, monto: aNumero(c.monto) })),
    totalPrestaciones: aNumero(resultado.totalPrestaciones),
    deducciones: aNumero(resultado.deducciones),
    deduccionesDetalle: resultado.deduccionesDetalle.map((d) => ({ ...d, monto: aNumero(d.monto) })),
    totalAPagar: aNumero(resultado.totalAPagar),
    observaciones: resultado.observaciones,
    saldoDeduccionesPendientes: aNumero(saldoDeduccionesPendientes),
    saldoFondoReserva: aNumero(saldoFondo),
    fondoReservaEstimado: fondoEstimado,
    deudasVigentes: deudasVigentes.map((d) => ({ id: d.id, nombre: d.tipoDeduccion.nombre, saldo: aNumero(d.saldo ?? 0) })),
    anticipos: [...anticipos.negociacion, ...anticipos.adelanto13, ...anticipos.adelanto14].map((a) => ({
      id: a.id,
      tipo: a.tipo,
      etiqueta: ETIQUETA_ANTICIPO[a.tipo],
      monto: aNumero(a.monto),
      fechaPago: a.fechaPago,
      anioDecimo: a.anioDecimo,
      seRebaja: aNumero(aplicadoA.get(a.id) ?? 0),
    })),
  };

  if (!guardar) {
    // Simulación: es lo que la interfaz muestra antes de confirmar.
    return NextResponse.json({ ...respuesta, guardada: false });
  }

  // Préstamos que se dan por saldados: se cobra lo que el finiquito descontó como
  // «Anticipos y préstamos», del más antiguo al más reciente. Antes se ponían en cero
  // aunque la deducción se hubiera acotado, y al anular el finiquito no volvían.
  const cobradoDeudas = liquidarPrestamos ? minimo(money(deducciones ?? 0), resultado.deducciones) : CERO;
  const repartoDeudas = repartirAnticipos(
    deudasVigentes.map((d) => ({ id: d.id, monto: d.saldo ?? 0, fechaPago: d.fechaInicio })),
    cobradoDeudas
  );
  const cobroDe = new Map(repartoDeudas.partes.map((x) => [x.id, x.monto]));

  const liquidacion = await prisma.$transaction(async (tx) => {
    const creada = await tx.liquidacionFinal.create({
      data: {
        empleadoId,
        causa,
        fechaIngreso: empleado.fechaIngreso,
        fechaSalida,
        esMicroempresa,
        salarioPromedio,
        salarioDiario: resultado.salarioDiario,
        diasServicio: resultado.tiempoServicio.dias,
        mesesServicio: resultado.tiempoServicio.mesesCompletos,
        aniosServicio: resultado.tiempoServicio.aniosCompletos,
        preaviso: importe("Preaviso"),
        auxilioCesantia: importe("Auxilio de cesantía"),
        vacaciones: importe("Vacaciones no gozadas"),
        // Lo que el finiquito paga de cada décimo: el proporcional menos lo ya pagado.
        decimoTercero: importe("Décimo tercer").plus(importe(CONCEPTO_PAGADO_13)),
        decimoCuarto: importe("Décimo cuarto").plus(importe(CONCEPTO_PAGADO_14)),
        salariosPendientes: importe("Salarios pendientes"),
        otrosAdeudos: importe("Otros adeudos"),
        totalPrestaciones: resultado.totalPrestaciones,
        deducciones: resultado.deducciones,
        totalAPagar: resultado.totalAPagar,
        // El desglose se congela: el finiquito debe poder reproducirse aunque
        // después cambien las tablas legales o el salario del puesto. Las deducciones
        // van marcadas; el RAP pendiente lleva su detalle por mes, que leen la Planilla
        // RAP histórica y las planillas de ese mes (para no volver a descontarlo).
        conceptos: JSON.parse(JSON.stringify([
          ...respuesta.conceptos,
          ...respuesta.deduccionesDetalle.filter((d) => d.clave !== CLAVE_RAP_PENDIENTE).map((d) => ({ ...d, dias: null, deduccion: true })),
          ...(rapPendiente ? [{
            clave: CLAVE_RAP_PENDIENTE,
            concepto: respuesta.deduccionesDetalle.find((d) => d.clave === CLAVE_RAP_PENDIENTE)?.concepto ?? "RAP pendiente (mes vencido)",
            base: "Art. 43 Ley del RAP",
            dias: null,
            monto: aNumero(rapPendiente.empleado),
            deduccion: true,
            detalle: {
              meses: rapPendiente.meses.map((m) => ({
                mes: m.mes, base: aNumero(m.base), declarar: m.declarar,
                empleado: aNumero(m.empleado), empleador: aNumero(m.empleador), reserva: aNumero(m.reserva),
              })),
              empleado: aNumero(rapPendiente.empleado),
              empleador: aNumero(rapPendiente.empleador),
              reserva: aNumero(rapPendiente.reserva),
            },
          }] : []),
        ])),
        observaciones: resultado.observaciones.join("\n") || null,
        calculadoPor: g.usuario.id,
        // Lo que tenían antes: si el finiquito se anula, se restituye tal cual.
        deudasSaldadas: liquidarPrestamos && deudasVigentes.length > 0
          ? deudasVigentes.map((d) => ({
              id: d.id,
              saldo: aNumero(d.saldo ?? 0),
              activo: d.activo,
              observacion: d.observacion,
              cobrado: aNumero(cobroDe.get(d.id) ?? 0),
            }))
          : undefined,
      },
    });

    // Préstamos y adelantos de salario: dejan de descontarse en planilla (el empleado
    // sale). Lo que el finiquito no alcanzó a cobrar queda anotado como saldo.
    if (liquidarPrestamos) {
      for (const d of deudasVigentes) {
        const cobrado = cobroDe.get(d.id) ?? CERO;
        const resta = money(d.saldo ?? 0).minus(cobrado);
        await tx.deduccionEmpleado.update({
          where: { id: d.id },
          data: {
            saldo: resta.greaterThan(0) ? resta : 0,
            activo: false,
            observacion: resta.greaterThan(0)
              ? `Liquidación final ${creada.id}: se cobraron ${cobrado.toFixed(2)}; quedan ${resta.toFixed(2)} por cobrar aparte`
              : `Saldada en la liquidación final ${creada.id}`,
          },
        });
      }
    }

    // Los décimos en curso calculados sin pagar los paga este finiquito: se quitan de
    // la pestaña Décimos para que no se paguen dos veces. Sus adelantos quedan libres
    // y este finiquito los toma (ya venían en `anticipos`).
    if (decimosQueReemplaza.length > 0) {
      const ids = decimosQueReemplaza.map((d) => d.id);
      await liberarAnticipos(tx, { liquidacionDecimoId: { in: ids } });
      await tx.liquidacionDecimo.deleteMany({ where: { id: { in: ids }, estado: "CALCULADA" } });
    }

    // Anticipos pagados aparte: los de un borrador anterior pasan a éste, y todos los
    // considerados quedan aplicados a él (con lo que se rebajó a cada uno).
    await liberarAnticipos(tx, { empleadoId, liquidacionFinal: { estado: "BORRADOR" } });
    await aplicarAnticipos(
      tx,
      [...anticipos.negociacion, ...anticipos.adelanto13, ...anticipos.adelanto14],
      [...repartos.negociacion.partes, ...repartos.adelanto13.partes, ...repartos.adelanto14.partes],
      { liquidacionFinalId: creada.id }
    );

    // La liquidación cierra la relación laboral: el empleado queda inactivo y
    // deja de entrar en las planillas siguientes.
    await tx.empleado.update({
      where: { id: empleadoId },
      data: { estado: "INACTIVO", fechaSalida },
    });
    await cerrarContratoVigente(tx, empleadoId, fechaSalida);

    return creada;
  }, { timeout: 30000 });

  const { ip, userAgent } = getClientInfo(req);
  await audit({
    accion: "CREATE",
    tabla: "LiquidacionFinal",
    registroId: liquidacion.id,
    usuarioId: g.usuario.id,
    usuarioEmail: g.usuario.email ?? undefined,
    valorNuevo: {
      empleadoId, causa, fechaSalida, esMicroempresa,
      criterioSalario: criterio,
      salarioEscritoAMano: aMano ? aNumero(aMano) : undefined,
      salarioPromedio: aNumero(salarioPromedio),
      decimosReemplazados: decimosQueReemplaza.length > 0
        ? decimosQueReemplaza.map((d) => ({ id: d.id, tipo: d.tipo, anio: d.anio, montoDevengado: aNumero(d.montoDevengado) }))
        : undefined,
      totalPrestaciones: respuesta.totalPrestaciones,
      totalAPagar: respuesta.totalAPagar,
    },
    ip,
    userAgent,
  });

  return NextResponse.json({ ...respuesta, id: liquidacion.id, guardada: true }, { status: 201 });
}
