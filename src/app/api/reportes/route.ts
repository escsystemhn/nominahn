import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  escaparHtml,
  celdaCsv,
  nombreArchivoSeguro,
  normalizarFormato,
  BOM_UTF8,
} from "@/lib/reportes/formato";
import { requerirPermiso, puede } from "@/lib/auth/guard";
import { filtroEmpleados, filtroPorEmpleado } from "@/lib/auth/alcance";
import { etiquetasNiveles, filtroDetallesOrg, filtroEmpleadosOrg, normalizarAlcance } from "@/lib/organizacion/estructura";
import { divisionesHabilitadas, jerarquiaNominaHabilitada } from "@/lib/organizacion/estructura-bd";
import { hojasPlanillaDetallada, hojasPorDivision, tablaPlanillaDetallada, tablaResumenPlanilla, ubicacionDeLinea, type LineaPlanilla } from "@/lib/reportes/planilla-estructura";
import { rebajarAusencias } from "@/lib/payroll/ausencias-rebajadas";
import { comparadorPlanilla, direccionPorOmision, esCampoOrden, type CampoOrden, type FilaOrdenable } from "@/lib/payroll/vista-planilla";
import { nombresEnOrden } from "@/lib/deducciones/orden-columnas";
import { filtroDeSeleccion, leerSeleccion, planillasDe } from "@/lib/payroll/seleccion-planillas";
import { unirNombres } from "@/lib/payroll/lote-planillas";
import { deduccionesPorNombre, leerDeduccionesGuardadas } from "@/lib/payroll/deducciones-de-linea";
import { cargarParametrosLegales } from "@/lib/payroll/parametros-bd";
import { horasPorRecargoDeLineas } from "@/lib/payroll/horas-extra-comprobante-bd";
import { claveDeLinea } from "@/lib/payroll/deducciones-de-linea-bd";
import { nombreCompleto, formatCurrency, formatDate, calcularAniosTrabajados } from "@/lib/utils";
import {
  calcularIHSS,
  calcularRAP,
  calcularReservaLaboral,
  calcularVacacionesDevengadas,
  calcularDiasVacaciones,
} from "@/lib/payroll/calculos-hn";
import { mesDe, mesSiguiente, nombreMes, reglaDelMes } from "@/lib/payroll/rap-mes-vencido";
import { basesDeclaradas, leerBaseRap, rapDeFiniquitos } from "@/lib/payroll/rap-mes-vencido-bd";
import { filasRapHistorico, type FilaRapReporte } from "@/lib/reportes/rap-historico";
import { calcularDecimo, ventanaDevengo, type TipoDecimo } from "@/lib/payroll/decimos";
import { aNumero, minimo, sumar, sumarPor, money, redondear, CERO, type Money } from "@/lib/payroll/money";
import { aXlsx, aPdf, contarDetalles, leerPapel, metaFila, type HojaReporte, type MetaFila, type ReporteTabla } from "@/lib/reportes/salida";
import { reportePuntualidad, MAX_DIAS_REPORTE } from "@/lib/asistencia/tardanzas";
import type { DetalleIsrPersonalizado } from "@/lib/payroll/isr-personalizado";
import { PRODUCTO } from "@/lib/marca";
import { formatoIdentidad } from "@/lib/empleados/identidad";
import { leerDetalle } from "@/lib/reportes/estructura-organizacional";
import { cargarTablaEstructura } from "@/lib/reportes/estructura-organizacional-bd";
import { describirComisiones } from "@/lib/payroll/planilla-comisiones";

export async function GET(req: NextRequest) {
  const g = await requerirPermiso("reportes.ver");
  if (!g.ok) return g.response;

  const { searchParams } = new URL(req.url);
  const reporteId = searchParams.get("reporteId") ?? "";
  const desde = searchParams.get("fechaDesde");
  const hasta = searchParams.get("fechaHasta");
  const formato = normalizarFormato(searchParams.get("formato"));
  // Obligatoria en «nomina-banco»; en los reportes de planilla, acota a una sola.
  const planillaId = searchParams.get("planillaId") || undefined;
  // Las de un período, elegidas en la lista de Planillas («Imprimir» del período, 2026-11-24).
  // Cada una es una planilla o una sola sucursal de una planilla de todo el grupo (2026-12-21).
  const piezas = planillaId ? [] : leerSeleccion(searchParams.get("planillaIds")).piezas.slice(0, 300);
  const planillaIds = planillasDe(piezas);
  // Un borrador sólo sale si se eligen esas planillas: sumado a un período contaría
  // dinero que todavía no se ha confirmado. Y una anulada nunca: no se pagó.
  const planillasDelReporte: Prisma.PlanillaWhereInput = planillaId
    ? { id: planillaId, estado: { not: "ANULADA" } }
    : planillaIds.length
      ? { id: { in: planillaIds }, estado: { not: "ANULADA" } }
      : { estado: { in: ["CALCULADA", "APROBADA", "PAGADA"] } };

  // Alcance organizacional pedido (Sucursal → División → Departamento). La
  // división sólo cuenta si el administrador habilitó ese nivel.
  const conDivisiones = await divisionesHabilitadas(prisma);
  const conJerarquia = await jerarquiaNominaHabilitada(prisma);
  const niveles = etiquetasNiveles(conJerarquia);
  const alcance = normalizarAlcance({
    sucursalId: searchParams.get("sucursalId"),
    divisionId: conDivisiones ? searchParams.get("divisionId") : null,
    departamentoId: searchParams.get("departamentoId"),
  });
  const { sucursalId, divisionId, departamentoId } = alcance;

  // Cada reporte se aplana a filas de celdas ya formateadas: es lo que consumen
  // tanto la salida CSV como la HTML de más abajo. `filas` sólo existe en los
  // reportes agrupados por estructura.
  let datos: string[][] = [];
  let filas: MetaFila[] | undefined;
  let hojas: HojaReporte[] | undefined;
  let titulo = "Reporte";
  let cabeceras: string[] = [];
  /** Notas que un reporte agrega a la línea de filtros. */
  const filtrosExtra: string[] = [];

  // Un solo filtro de personas para todos los reportes: los tres niveles a la
  // vez (antes, con sucursal y departamento elegidos sólo se aplicaba la
  // sucursal) y el ALCANCE del usuario, que los reportes ignoraban: un
  // supervisor de una sucursal veía la nómina de todas.
  const filtroEmp: Prisma.EmpleadoWhereInput = { AND: [filtroEmpleadosOrg(alcance), filtroEmpleados(g.usuario)] };
  const porEmpleado = { empleado: filtroEmp };
  const whereEmp: Prisma.EmpleadoWhereInput = { AND: [{ estado: "ACTIVO" }, filtroEmp] };
  // Las líneas de planilla se filtran por dónde estaba la persona al pagarse.
  const filtroDet: Prisma.PlanillaDetalleWhereInput = {
    AND: [filtroDetallesOrg(alcance), filtroPorEmpleado(g.usuario), ...(piezas.some((x) => x.parte) ? [filtroDeSeleccion(piezas)] : [])],
  };

  if (reporteId === "estructura-organizacional") {
    // Grupo y sucursal vienen del alcance pedido; el departamento no aplica (es el nivel que se lista).
    const tabla = await cargarTablaEstructura(prisma, g.usuario, {
      detalle: leerDetalle(searchParams.get("detalle")),
      sucursalId,
      divisionId,
      departamentoId,
      incluirInactivos: searchParams.get("inactivos") === "1",
      vePII: puede(g.usuario, "empleados.pii"),
    });
    ({ titulo, cabeceras, datos, filas, hojas } = tabla);
    filtrosExtra.push(...tabla.filtros.slice(-2));
  } else if (reporteId === "empleados-activos") {
    const empleados = await prisma.empleado.findMany({
      where: whereEmp,
      include: { sucursal: true, departamento: true, puesto: true },
      orderBy: { primerApellido: "asc" },
    });
    titulo = "Listado de Empleados Activos";
    cabeceras = ["Código", "Nombre", "Identidad", niveles.sucursal, "Departamento", "Puesto", "Salario", "Ingreso", "Tipo Planilla"];
    datos = empleados.map((e) => [
      e.codigo,
      nombreCompleto(e),
      // Con guiones, como en la ficha: leída como número, Excel le quitaba el cero inicial.
      formatoIdentidad(e.identidad),
      e.sucursal.nombre,
      e.departamento.nombre,
      e.puesto?.nombre ?? "",
      formatCurrency(Number(e.salarioBase)),
      formatDate(e.fechaIngreso),
      e.tipoPlanilla,
    ]);
  } else if (reporteId === "planilla-detallada" || reporteId === "resumen-planilla") {
    const wherePl: Prisma.PlanillaWhereInput = { ...planillasDelReporte };
    if (desde) wherePl.fechaInicio = { gte: new Date(desde) };
    if (hasta) wherePl.fechaFin = { lte: new Date(hasta) };

    const unidad = { select: { id: true, nombre: true } } as const;
    const planillas = await prisma.planilla.findMany({
      where: wherePl,
      include: {
        detalles: {
          where: filtroDet,
          include: {
            sucursal: unidad, division: unidad, departamento: unidad,
            empleado: {
              select: {
                primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true, fechaIngreso: true, codigo: true,
                sucursal: unidad, departamento: { select: { id: true, nombre: true, division: unidad } },
              },
            },
          },
        },
      },
      orderBy: { fechaFin: "desc" },
    });
    // Las líneas de antes de guardar cada deducción por tipo: lo cobrado registrado, si la planilla se confirmó.
    const sinTipos = planillas.filter((pl) => pl.detalles.some((d) => leerDeduccionesGuardadas(d.deducciones) === null)).map((pl) => pl.id);
    const cobradas = sinTipos.length
      ? await prisma.amortizacionPlanilla.findMany({
        where: { planillaId: { in: sinTipos } },
        select: { planillaId: true, montoAplicado: true, deduccion: { select: { empleadoId: true, tipoDeduccion: { select: { nombre: true } } } } },
      })
      : [];
    const cobradasDe = new Map<string, { nombre: string; monto: Money }[]>();
    for (const c of cobradas) {
      const clave = `${c.planillaId}|${c.deduccion.empleadoId}`;
      cobradasDe.set(clave, [...(cobradasDe.get(clave) ?? []), { nombre: c.deduccion.tipoDeduccion.nombre, monto: money(c.montoAplicado) }]);
    }

    // Las horas extra al 25, 50, 75 y 100 %, si se pidieron separadas (la pantalla de la
    // planilla con «Horas extra por recargo», o Reportes): sólo las que reproducen lo pagado.
    const recargos = reporteId === "planilla-detallada" && searchParams.get("horas") === "recargo"
      ? await horasPorRecargoDeLineas(prisma, planillas.flatMap((pl) => pl.detalles.map((d) => ({ ...d, planilla: pl }))))
      : null;

    // Como en la pantalla de la planilla y en el comprobante: los días no trabajados ya van
    // rebajados del salario, del devengado y del total de deducciones.
    const lineas: LineaPlanilla[] = planillas.flatMap((pl) =>
      pl.detalles.map((d) => ({ d, pagado: rebajarAusencias(d) })).map(({ d, pagado }) => ({
        empleadoId: d.empleadoId,
        nombre: nombreCompleto(d.empleado),
        fechaIngreso: d.empleado.fechaIngreso,
        ubicacion: ubicacionDeLinea(d, conDivisiones),
        dias: Number(d.diasTrabajados),
        salario: pagado.salario,
        horasExtra: money(d.montoHorasExtra),
        ...(recargos && money(d.montoHorasExtra).greaterThan(0) ? { horasRecargo: recargos.get(claveDeLinea(d)) ?? null } : {}),
        otrosIngresos: sumar(d.bonificaciones, d.otrosIngresos),
        comisiones: money(d.comisiones),
        devengado: pagado.bruto,
        ihss: money(d.ihssEmpleado),
        rap: money(d.rapEmpleado),
        isr: money(d.isr),
        vecinal: money(d.impuestoVecinal),
        porTipo: deduccionesPorNombre(d, cobradasDe.get(`${pl.id}|${d.empleadoId}`)),
        ausencias: pagado.ausencias,
        incapacidad: money(d.incapacidad),
        deducciones: pagado.deducciones,
        neto: money(d.salarioNeto),
        patronal: sumar(d.ihssEmpleador, d.rapEmpleador, d.infop, d.reservaLaboral),
      }))
    );

    // Desde la pantalla de la planilla: en el orden que se estaba viendo (`orden` y `dir`).
    if (esCampoOrden(searchParams.get("orden"))) {
      const campo = searchParams.get("orden") as CampoOrden;
      const dir = searchParams.get("dir") === "desc" ? "desc" : searchParams.get("dir") === "asc" ? "asc" : direccionPorOmision(campo);
      const comparar = comparadorPlanilla(campo, dir);
      const filaDe = new Map(planillas.flatMap((pl) => pl.detalles.map((d) => ({ d, pagado: rebajarAusencias(d) })).map(({ d, pagado }): [string, FilaOrdenable] => [d.empleadoId, {
        nombre: nombreCompleto(d.empleado), fechaIngreso: d.empleado.fechaIngreso, codigo: d.empleado.codigo,
        apellido: [d.empleado.primerApellido, d.empleado.segundoApellido, d.empleado.primerNombre, d.empleado.segundoNombre].filter(Boolean).join(" "),
        salario: Number(pagado.salario), bruto: Number(pagado.bruto), deducciones: Number(pagado.deducciones), neto: Number(d.salarioNeto),
      }])));
      const orden = [...filaDe.entries()].sort((a, b) => comparar(a[1], b[1])).map(([id]) => id);
      const posicion = new Map(orden.map((id, i) => [id, i]));
      for (const l of lineas) l.posicion = posicion.get(l.empleadoId);
    }

    // Agrupadas por Sucursal → División → Departamento, con subtotales. Sin
    // divisiones habilitadas, el nivel no aparece.
    const porNiveles = conDivisiones ? `${niveles.sucursalCorta}, ${niveles.division} y Departamento` : `${niveles.sucursalCorta} y Departamento`;
    // Las deducciones en el orden que eligió la empresa: el mismo que en la pantalla de la planilla.
    const ordenTipos = await nombresEnOrden(prisma);
    const tabla = reporteId === "resumen-planilla" ? tablaResumenPlanilla(lineas, niveles) : tablaPlanillaDetallada(lineas, niveles, ordenTipos);
    titulo = reporteId === "resumen-planilla" ? `Resumen de Planilla por ${porNiveles}` : `Planilla Detallada por ${porNiveles}`;
    // Sólo de comisiones (la que se imprime desde su pantalla): que el título lo diga.
    if (planillas.length && planillas.every((pl) => pl.clase === "COMISIONES")) {
      titulo = reporteId === "resumen-planilla" ? `Resumen de Comisiones por ${porNiveles}` : `Planilla de Comisiones por ${porNiveles}`;
    }
    ({ cabeceras, datos, filas } = tabla);
    // Cada sucursal (o cada grupo, sin divisiones) en su hoja: «Imprimir» de una planilla o de un período.
    if (reporteId === "planilla-detallada" && searchParams.get("porDivision") === "1") {
      // El RTN sólo tiene sentido si cada división es una empresa del grupo.
      // El RTN de cada unidad: el suyo o, si no tiene, el de su grupo (lo comparten las unidades de un grupo).
      const unidades = conJerarquia ? await prisma.division.findMany({ select: { id: true, rtn: true, sucursal: { select: { rtn: true } } } }) : [];
      const rtns = new Map(unidades.flatMap((v) => (v.rtn ?? v.sucursal.rtn ? [[v.id, (v.rtn ?? v.sucursal.rtn)!] as const] : [])));
      hojas = hojasPorDivision(lineas, niveles, rtns, ordenTipos);
    } else if (reporteId === "planilla-detallada") {
      // Impresa: el detalle cierra en el total de cada empresa; el subtotal del grupo y
      // el total general van en el resumen de la última página.
      hojas = hojasPlanillaDetallada(lineas, niveles, ordenTipos);
    }
  } else if (reporteId === "ihss-planilla") {
    titulo = "Planilla IHSS (EM + IVM)";
    cabeceras = ["Empleado", "N° IHSS", "Salario", "Base Cotiz.", "EM Empl.", "IVM Empl.", "EM Patr.", "IVM Patr.", "Aporte Estado", "Total"];

    // Los MISMOS parámetros que la planilla (porcentaje o monto fijo), del
    // cargador compartido: el reporte al IHSS no puede decir otra cifra.
    const parametros = await cargarParametrosLegales();

    // Una ficha que no cotiza al IHSS (la persona cotiza en otra nómina) no se reporta aquí.
    const empleados = await prisma.empleado.findMany({
      where: { AND: [whereEmp, { aplicaIhss: true }] },
      orderBy: { primerApellido: "asc" },
    });
    datos = empleados.map((e) => {
      const sal = e.salarioBase;
      const baseCotiz = minimo(sal, parametros.ihssTope);
      // Con el monto fijo de la ficha, igual que la planilla: si no, el reporte
      // que se presenta al IHSS diría otra cifra que la descontada.
      const ih = calcularIHSS(sal, parametros, e.ihssMontoFijo);
      const total = sumar(ih.empleado, ih.empleador, ih.ivmEstado);
      // El cálculo va en Decimal; `aNumero` solo al formatear para presentación.
      return [
        nombreCompleto(e),
        e.ihssNro ?? "",
        formatCurrency(aNumero(sal)),
        formatCurrency(aNumero(baseCotiz)),
        formatCurrency(aNumero(ih.emEmpleado)),
        formatCurrency(aNumero(ih.ivmEmpleado)),
        formatCurrency(aNumero(ih.emEmpleador)),
        formatCurrency(aNumero(ih.ivmEmpleador)),
        formatCurrency(aNumero(ih.ivmEstado)),
        formatCurrency(aNumero(total)),
      ];
    });
  } else if (reporteId === "ihss-historico") {
    titulo = "Planilla IHSS Histórica (EM + IVM)";
    cabeceras = ["Empleado", "N° IHSS", "EM Empl.", "IVM Empl.", "EM Patr.", "IVM Patr.", "Aporte Estado", "Total"];

    // Detalles de planillas del período.
    const wherePl: Prisma.PlanillaWhereInput = { ...planillasDelReporte };
    if (desde || hasta) {
      wherePl.fechaFin = {
        ...(desde ? { gte: new Date(desde) } : {}),
        ...(hasta ? { lte: new Date(hasta) } : {}),
      };
    }

    const detalles = await prisma.planillaDetalle.findMany({
      where: {
        planilla: wherePl,
        ...filtroDet,
      },
      include: { empleado: { select: { primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true, ihssNro: true } } },
    });

    // Agregar por empleado (puede haber varias planillas en el período).
    const acc = new Map<string, { nombre: string; ihssNro: string; emEmp: number; ivmEmp: number; emPat: number; ivmPat: number; estado: number }>();
    for (const d of detalles) {
      const emEmp = Number(d.ihssEmpleado) - Number(d.ivmEmpleado);
      const emPat = Number(d.ihssEmpleador) - Number(d.ivmEmpleador);
      const cur = acc.get(d.empleadoId) ?? {
        nombre: nombreCompleto(d.empleado), ihssNro: d.empleado.ihssNro ?? "",
        emEmp: 0, ivmEmp: 0, emPat: 0, ivmPat: 0, estado: 0,
      };
      cur.emEmp += emEmp;
      cur.ivmEmp += Number(d.ivmEmpleado);
      cur.emPat += emPat;
      cur.ivmPat += Number(d.ivmEmpleador);
      cur.estado += Number(d.ivmEstado);
      acc.set(d.empleadoId, cur);
    }

    datos = [...acc.values()]
      .sort((a, b) => a.nombre.localeCompare(b.nombre))
      .map((r) => {
        const total = r.emEmp + r.ivmEmp + r.emPat + r.ivmPat + r.estado;
        return [
          r.nombre, r.ihssNro,
          formatCurrency(r.emEmp), formatCurrency(r.ivmEmp),
          formatCurrency(r.emPat), formatCurrency(r.ivmPat),
          formatCurrency(r.estado), formatCurrency(total),
        ];
      });
  } else if (reporteId === "puntualidad") {
    // ─── Puntualidad ──────────────────────────────────────────────────────────
    // Llegadas tarde contra el turno de cada día y días laborales sin marca
    // (descontados feriados, permisos aprobados e incapacidades). Informativo.
    if (!desde || !hasta) {
      return NextResponse.json({ error: "Indique el rango de fechas" }, { status: 400 });
    }
    const d0 = new Date(`${desde}T00:00:00Z`);
    const d1 = new Date(`${hasta}T00:00:00Z`);
    if ((d1.getTime() - d0.getTime()) / 86_400_000 + 1 > MAX_DIAS_REPORTE) {
      return NextResponse.json({ error: `El rango no puede pasar de ${MAX_DIAS_REPORTE} días` }, { status: 400 });
    }
    titulo = "Puntualidad";
    cabeceras = ["Empleado", niveles.sucursal, "Turno", "Días con marca", "Llegadas tarde", "Minutos tarde", "Promedio por llegada tarde", "Días laborales sin marca"];
    const puntualidad = await reportePuntualidad(d0, d1, filtroEmp);
    datos = puntualidad.map((r) => [
      r.empleado,
      r.sucursal,
      r.turno,
      String(r.diasConMarca),
      String(r.llegadasTarde),
      String(r.minutosTarde),
      r.llegadasTarde ? String(Math.round(r.minutosTarde / r.llegadasTarde)) : "0",
      String(r.diasSinMarca),
    ]);
  } else if (reporteId === "asistencia-mensual") {
    const whereMar: Prisma.MarcajeWhereInput = {};
    if (desde || hasta) {
      whereMar.fecha = {
        ...(desde ? { gte: new Date(desde) } : {}),
        ...(hasta ? { lte: new Date(hasta) } : {}),
      };
    }
    whereMar.empleado = filtroEmp;

    titulo = "Reporte de Asistencia";
    // Antes este reporte emitía el `empleadoId` crudo como nombre, la sucursal
    // en blanco y «Días Ausentes» fijo en "0".
    cabeceras = [
      "Empleado", niveles.sucursal, "Días Presentes", "Días Ausentes",
      "H. Extra 25 % (diurnas)", "H. Extra 50 % (período nocturno)", "H. Extra 75 % (prolongación nocturna)", "H. Feriado", "Total H. Extra",
    ];

    const marcajes = await prisma.marcaje.findMany({
      where: whereMar,
      select: {
        empleadoId: true,
        esAusencia: true,
        horasExtra: true,
        horasExtraDiurna: true,
        horasExtraMixta: true,
        horasExtraNocturna: true,
        horasFeriado: true,
        empleado: {
          select: {
            primerNombre: true, segundoNombre: true, primerApellido: true,
            segundoApellido: true, sucursal: { select: { nombre: true } },
          },
        },
      },
    });

    const asistencia = new Map<string, {
      nombre: string; sucursal: string; presentes: number; ausentes: number;
      diurna: number; mixta: number; nocturna: number; feriado: number; total: number;
    }>();

    for (const m of marcajes) {
      const cur = asistencia.get(m.empleadoId) ?? {
        nombre: nombreCompleto(m.empleado),
        sucursal: m.empleado.sucursal.nombre,
        presentes: 0, ausentes: 0, diurna: 0, mixta: 0, nocturna: 0, feriado: 0, total: 0,
      };
      if (m.esAusencia) cur.ausentes++;
      else cur.presentes++;
      cur.diurna += Number(m.horasExtraDiurna);
      cur.mixta += Number(m.horasExtraMixta);
      cur.nocturna += Number(m.horasExtraNocturna);
      cur.feriado += Number(m.horasFeriado);
      cur.total += Number(m.horasExtra);
      asistencia.set(m.empleadoId, cur);
    }

    datos = [...asistencia.values()]
      .sort((a, b) => a.nombre.localeCompare(b.nombre))
      .map((r) => [
        r.nombre, r.sucursal, String(r.presentes), String(r.ausentes),
        r.diurna.toFixed(2), r.mixta.toFixed(2), r.nocturna.toFixed(2),
        r.feriado.toFixed(2), r.total.toFixed(2),
      ]);
  } else if (reporteId === "historial-salarial") {
    titulo = "Historial Salarial";
    cabeceras = ["Empleado", "Salario Anterior", "Salario Nuevo", "Fecha Cambio", "Motivo", "Tipo"];
    const historial = await prisma.historialSalario.findMany({
      where: porEmpleado,
      include: { empleado: true },
      orderBy: { fechaCambio: "desc" },
      take: 200,
    });
    datos = historial.map((h) => [
      nombreCompleto(h.empleado),
      formatCurrency(Number(h.salarioAnterior)),
      formatCurrency(Number(h.salarioNuevo)),
      formatDate(h.fechaCambio),
      h.motivo ?? "",
      h.tipo,
    ]);
  } else if (reporteId === "nomina-banco") {
    // ─── Dispersión bancaria ──────────────────────────────────────────────────
    // Una línea por empleado con cuenta. Sólo planillas APROBADAS o PAGADAS: no
    // se dispersa un borrador.
    if (!planillaId) {
      return NextResponse.json(
        { error: "Seleccione la planilla a dispersar antes de generar el archivo" },
        { status: 400 }
      );
    }

    const pl = await prisma.planilla.findUnique({
      where: { id: planillaId },
      include: {
        empresa: { select: { nombre: true, rtn: true } },
        detalles: {
          where: filtroDet,
          include: {
            empleado: {
              select: {
                codigo: true, identidad: true, banco: true, cuentaBancaria: true,
                primerNombre: true, segundoNombre: true,
                primerApellido: true, segundoApellido: true,
              },
            },
          },
          orderBy: { empleado: { primerApellido: "asc" } },
        },
      },
    });

    if (!pl) return NextResponse.json({ error: "Planilla no encontrada" }, { status: 404 });
    if (!["APROBADA", "PAGADA"].includes(pl.estado)) {
      return NextResponse.json(
        { error: `La planilla está ${pl.estado}: sólo se dispersa una planilla aprobada o pagada` },
        { status: 409 }
      );
    }

    // Un empleado sin cuenta no puede recibir transferencia. Se separa en vez de
    // emitir una línea inválida: el banco rechaza el lote entero por una fila.
    const pagables = pl.detalles.filter((d) => d.empleado.cuentaBancaria?.trim());
    const sinCuenta = pl.detalles.filter((d) => !d.empleado.cuentaBancaria?.trim());

    titulo = `Dispersión bancaria — ${pl.empresa.nombre}`;
    cabeceras = ["Banco", "Cuenta", "Identidad", "Beneficiario", "Monto", "Referencia"];

    const referencia = `NOM-${pl.tipo}-${formatDate(pl.fechaFin).replace(/\//g, "")}`;

    datos = pagables.map((d) => [
      d.empleado.banco ?? "",
      d.empleado.cuentaBancaria ?? "",
      d.empleado.identidad ?? "",
      nombreCompleto(d.empleado),
      // Importe CRUDO, sin símbolo ni separador de miles: los formatos de banca
      // local esperan el número plano. `formatCurrency` rompería el archivo.
      money(d.salarioNeto).toFixed(2),
      referencia,
    ]);

    // El total y los excluidos viajan en el propio archivo, que es lo que el
    // operador abre para cuadrar contra el banco.
    const totalDispersar = sumarPor(pagables, (d) => d.salarioNeto);
    datos.push(["", "", "", `TOTAL — ${pagables.length} beneficiario(s)`, totalDispersar.toFixed(2), referencia]);

    for (const d of sinCuenta) {
      datos.push([
        "", "", d.empleado.identidad ?? "",
        `EXCLUIDO (sin cuenta bancaria): ${nombreCompleto(d.empleado)}`,
        money(d.salarioNeto).toFixed(2),
        "PAGO MANUAL",
      ]);
    }
  } else if (reporteId === "rap-planilla") {
    // ─── Planilla RAP proyectada ──────────────────────────────────────────────
    // Estimación sobre el salario de HOY: no sabe de comisiones ni del RAP a mes
    // vencido. Lo que de verdad se descontó está en «rap-historico».
    titulo = "Planilla RAP proyectada (sobre el salario actual)";
    cabeceras = ["Empleado", "N° RAP", "Salario", "Base Cotizable", "Aporte Empleado", "Aporte Patrono", "Reserva Laboral", "Total"];

    // Mismos parámetros que la planilla (piso del RAP, techo de la Reserva, montos fijos).
    const parametros = await cargarParametrosLegales();

    const empleados = await prisma.empleado.findMany({
      where: whereEmp,
      orderBy: { primerApellido: "asc" },
    });

    datos = empleados.map((e) => {
      // Sin RAP en esta ficha (cotiza en otra nómina), sólo queda la Reserva Laboral.
      const rapCalc = calcularRAP(e.salarioBase, parametros);
      const rap = e.aplicaRap ? rapCalc : { ...rapCalc, base: CERO, empleado: CERO, empleador: CERO };
      const reserva = calcularReservaLaboral(e.salarioBase, parametros).empleador;
      return [
        nombreCompleto(e),
        e.rapNro ?? "",
        formatCurrency(aNumero(e.salarioBase)),
        formatCurrency(aNumero(rap.base)),
        formatCurrency(aNumero(rap.empleado)),
        formatCurrency(aNumero(rap.empleador)),
        formatCurrency(aNumero(reserva)),
        formatCurrency(aNumero(sumar(rap.empleado, rap.empleador, reserva))),
      ];
    });
  } else if (reporteId === "rap-historico") {
    // ─── Planilla RAP histórica ───────────────────────────────────────────────
    // Lo realmente descontado en las planillas del período: es lo que se le paga al
    // RAP (Art. 43: dentro de los 15 días siguientes a la retención).
    if (!desde || !hasta) return NextResponse.json({ error: "Indique el rango de fechas" }, { status: 400 });
    titulo = "Planilla RAP histórica (lo descontado en planillas y finiquitos)";
    cabeceras = ["Empleado", "N° RAP", "Salario ordinario", "Base declarada", "RAP trabajador", "RAP patrono", "Reserva Laboral", "Total al RAP"];

    const detalles = await prisma.planillaDetalle.findMany({
      where: {
        planilla: { ...planillasDelReporte, fechaFin: { gte: new Date(desde), lte: new Date(hasta) } },
        ...filtroDet,
      },
      select: {
        empleadoId: true, salarioBase: true, comisiones: true, rapEmpleado: true, rapEmpleador: true, reservaLaboral: true,
        planilla: { select: { fechaFin: true } },
        empleado: {
          select: {
            primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true, rapNro: true,
            salarioBase: true, fechaIngreso: true, fechaSalida: true,
          },
        },
      },
    });
    const lineas = detalles.map((d) => ({
      empleadoId: d.empleadoId,
      nombre: nombreCompleto(d.empleado),
      rapNro: d.empleado.rapNro ?? "",
      mes: mesDe(d.planilla.fechaFin),
      salarioBase: d.salarioBase,
      comisiones: d.comisiones,
      rapEmpleado: d.rapEmpleado,
      rapEmpleador: d.rapEmpleador,
      reservaLaboral: d.reservaLaboral,
    }));
    // A mes vencido, la base de cada mes es la que usó el cálculo, no el salario del mes;
    // y lo que tomaron los finiquitos de quien salió en el rango va en su propia fila.
    const [bases, finiquitos] = await Promise.all([
      basesDeclaradas(prisma, [...new Set(detalles.map((d) => d.empleadoId))], lineas.map((l) => l.mes)),
      rapDeFiniquitos(prisma, porEmpleado, new Date(desde), new Date(hasta)),
    ]);
    const { filas: filasRap, totales } = filasRapHistorico(
      lineas,
      (empleadoId, mes) => bases.get(`${empleadoId}|${mes}`) ?? null,
      finiquitos.map((f) => ({
        empleadoId: f.empleadoId, nombre: nombreCompleto(f.empleado), rapNro: f.empleado.rapNro ?? "",
        base: f.rap.meses.filter((m) => m.declarar).reduce((acc, m) => acc + m.base, 0),
        rapEmpleado: f.rap.empleado, rapEmpleador: f.rap.empleador, reserva: f.rap.reserva,
      }))
    );
    // Práctica de la empresa: lo descontado en el mes se paga al RAP del 1 al 10 del siguiente.
    if (mesDe(new Date(desde)) === mesDe(new Date(hasta)) && reglaDelMes(await leerBaseRap(prisma), mesDe(new Date(desde))) !== "EN_CURSO") {
      filtrosExtra.push(`Se paga al RAP del 1 al 10 de ${nombreMes(mesSiguiente(mesDe(new Date(desde))))}`);
    }
    const celdas = (f: Omit<FilaRapReporte, "empleadoId" | "nombre" | "rapNro">) =>
      [f.salario, f.base, f.rapEmpleado, f.rapEmpleador, f.reserva, f.total].map((m) => formatCurrency(aNumero(m)));
    datos = filasRap.map((f) => [f.nombre, f.rapNro, ...celdas(f)]);
    if (filasRap.length) datos.push([`TOTAL — ${filasRap.length} empleado(s)`, "", ...celdas(totales)]);
  } else if (reporteId === "isr-anual") {
    // ─── Constancia de retención de ISR ───────────────────────────────────────
    // Lo que el trabajador necesita para su declaración anual: sueldos pagados y
    // ISR efectivamente retenido en el año.
    const anio = desde ? new Date(desde).getUTCFullYear() : new Date().getUTCFullYear();
    titulo = `Constancia de Retención ISR — ${anio}`;
    cabeceras = ["Empleado", "Identidad", "RTN", "Total Devengado", "IHSS", "RAP", "AFP", "ISR Retenido"];

    const detalles = await prisma.planillaDetalle.findMany({
      where: {
        planilla: {
          estado: { in: ["APROBADA", "PAGADA"] },
          fechaFin: {
            gte: new Date(Date.UTC(anio, 0, 1)),
            lte: new Date(Date.UTC(anio, 11, 31)),
          },
        },
        ...filtroDet,
      },
      include: {
        planilla: { select: { fechaFin: true } },
        empleado: {
          select: {
            primerNombre: true, segundoNombre: true, primerApellido: true,
            segundoApellido: true, identidad: true, rtn: true,
          },
        },
      },
    });

    // Acumular por empleado en Decimal: sumar centavos de 12 planillas en float
    // deja residuo, y esta constancia se presenta ante el SAR.
    const acc = new Map<string, {
      nombre: string; identidad: string; rtn: string;
      bruto: Money; ihss: Money; rap: Money; afp: Money; isr: Money;
    }>();

    // Meses pagados FUERA de Gestión360 Nómina e importados para el cálculo personalizado
    // del ISR: también son sueldo devengado e ISR retenido del año. Si un mes
    // está importado, sus planillas no se suman (es el mismo mes dos veces).
    const importados = await prisma.acumuladoIsr.findMany({
      where: { anio, empleado: filtroEmp },
      include: { empleado: { select: { primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true, identidad: true, rtn: true } } },
    });
    const mesImportado = new Set(importados.map((a) => `${a.empleadoId}|${a.mes}`));
    const nuevo = (e: { identidad: string | null; rtn: string | null } & Parameters<typeof nombreCompleto>[0]) => ({
      nombre: nombreCompleto(e), identidad: e.identidad ?? "", rtn: e.rtn ?? "",
      bruto: CERO, ihss: CERO, rap: CERO, afp: CERO, isr: CERO,
    });
    for (const a of importados) {
      const cur = acc.get(a.empleadoId) ?? nuevo(a.empleado);
      cur.bruto = cur.bruto.plus(a.sueldo).plus(a.variables);
      cur.isr = cur.isr.plus(a.isrRetenido);
      acc.set(a.empleadoId, cur);
    }

    for (const d of detalles) {
      if (mesImportado.has(`${d.empleadoId}|${d.planilla.fechaFin.getUTCMonth() + 1}`)) continue;
      const cur = acc.get(d.empleadoId) ?? nuevo(d.empleado);
      cur.bruto = cur.bruto.plus(d.totalBruto);
      cur.ihss = cur.ihss.plus(d.ihssEmpleado);
      cur.rap = cur.rap.plus(d.rapEmpleado);
      cur.afp = cur.afp.plus(d.afpEmpleado);
      cur.isr = cur.isr.plus(d.isr);
      acc.set(d.empleadoId, cur);
    }

    datos = [...acc.values()]
      .sort((a, b) => a.nombre.localeCompare(b.nombre))
      .map((r) => [
        r.nombre, r.identidad, r.rtn,
        formatCurrency(aNumero(r.bruto)),
        formatCurrency(aNumero(r.ihss)),
        formatCurrency(aNumero(r.rap)),
        formatCurrency(aNumero(r.afp)),
        formatCurrency(aNumero(r.isr)),
      ]);
  } else if (reporteId === "isr-dmr") {
    // ─── Retenciones del mes para la DMR ──────────────────────────────────────
    // Las mismas columnas que la hoja DMR de la retención en la fuente. Con el
    // cálculo personalizado, la proyección sale de lo que se guardó al calcular
    // cada línea; con el estándar, sólo el RTN y lo retenido.
    if (!desde || !hasta) {
      return NextResponse.json({ error: "Indique el mes con las fechas Desde y Hasta" }, { status: 400 });
    }
    titulo = "Retenciones de ISR del mes (DMR)";
    cabeceras = ["Empleado", "RTN", "Ingreso Anual Proyectado", "Deducción Mensual", "Base Mensual", "Retención ISR Mes"];
    const lineas = await prisma.planillaDetalle.findMany({
      where: {
        planilla: { ...planillasDelReporte, fechaFin: { gte: new Date(desde), lte: new Date(hasta) } },
        ...filtroDet,
      },
      select: {
        empleadoId: true, isr: true, isrDetalle: true,
        planilla: { select: { fechaFin: true } },
        empleado: { select: { primerNombre: true, segundoNombre: true, primerApellido: true, segundoApellido: true, rtn: true, identidad: true } },
      },
      orderBy: { planilla: { fechaFin: "asc" } },
    });
    const porEmpleado = new Map<string, { nombre: string; rtn: string; isr: Money; detalle: DetalleIsrPersonalizado | null }>();
    for (const l of lineas) {
      const cur = porEmpleado.get(l.empleadoId) ?? {
        nombre: nombreCompleto(l.empleado), rtn: l.empleado.rtn ?? l.empleado.identidad ?? "", isr: CERO, detalle: null,
      };
      cur.isr = cur.isr.plus(l.isr);
      // La proyección más reciente del mes (la última quincena, si es quincenal).
      const d = l.isrDetalle as unknown as DetalleIsrPersonalizado | null;
      if (d && d.metodo === "PERSONALIZADO") cur.detalle = d;
      porEmpleado.set(l.empleadoId, cur);
    }
    // Como la hoja: sólo quien tuvo retención («Aplica»).
    const conRetencion = [...porEmpleado.values()].filter((r) => r.isr.greaterThan(0)).sort((a, b) => a.nombre.localeCompare(b.nombre));
    const L = (n: number | Money) => formatCurrency(aNumero(n));
    datos = conRetencion.map((r) => [
      r.nombre, r.rtn,
      r.detalle ? L(r.detalle.ingresoAnual) : "",
      r.detalle ? L(money(r.detalle.deducciones).div(12)) : "",
      r.detalle ? L(money(r.detalle.ingresoAnual).div(12)) : "",
      L(r.isr),
    ]);
    if (conRetencion.length) {
      const con = conRetencion.filter((r) => r.detalle);
      datos.push([
        "TOTAL GENERAL", "",
        con.length ? L(sumarPor(con, (r) => r.detalle!.ingresoAnual)) : "",
        con.length ? L(sumarPor(con, (r) => money(r.detalle!.deducciones).div(12))) : "",
        con.length ? L(sumarPor(con, (r) => money(r.detalle!.ingresoAnual).div(12))) : "",
        L(sumarPor(conRetencion, (r) => r.isr)),
      ]);
    }
  } else if (reporteId === "13vo-proyeccion" || reporteId === "14vo-proyeccion") {
    // ─── Acumulado de décimo tercer / décimo cuarto mes ───────────────────────
    const esDecimoTercero = reporteId === "13vo-proyeccion";
    const tipo: TipoDecimo = esDecimoTercero ? "DECIMO_TERCERO" : "DECIMO_CUARTO";
    const anio = desde ? new Date(desde).getUTCFullYear() : new Date().getUTCFullYear();
    const ventana = ventanaDevengo(tipo, anio);

    titulo = `${esDecimoTercero ? "Décimo Tercer" : "Décimo Cuarto"} Mes ${anio} — devengado a la fecha`;
    cabeceras = ["Empleado", "Ingreso", "Desde", "Hasta", "Días", "Salario", "Devengado", "Provisionado"];

    const empleados = await prisma.empleado.findMany({
      where: whereEmp,
      orderBy: { primerApellido: "asc" },
      select: {
        id: true, primerNombre: true, segundoNombre: true, primerApellido: true,
        segundoApellido: true, fechaIngreso: true, fechaSalida: true, salarioBase: true,
      },
    });

    // Provisión ya registrada en las planillas del año: permite contrastar el
    // devengo teórico contra lo que la contabilidad tiene apartado.
    const provisiones = await prisma.planillaDetalle.groupBy({
      by: ["empleadoId"],
      where: {
        empleadoId: { in: empleados.map((e) => e.id) },
        planilla: {
          estado: { in: ["CALCULADA", "APROBADA", "PAGADA"] },
          fechaFin: { gte: ventana.desde, lte: ventana.hasta },
        },
      },
      // Se piden ambas columnas y se elige después: un `_sum` condicional hace
      // que Prisma infiera un tipo unión sin ninguna de las dos propiedades.
      _sum: { provision13vo: true, provision14vo: true },
    });
    const provPorEmp = new Map(
      provisiones.map((p) => [
        p.empleadoId,
        money((esDecimoTercero ? p._sum.provision13vo : p._sum.provision14vo) ?? 0),
      ])
    );

    datos = empleados.map((e) => {
      const liq = calcularDecimo({
        tipo,
        anio,
        fechaIngreso: e.fechaIngreso,
        fechaSalida: e.fechaSalida,
        salarioPromedio: e.salarioBase,
      });
      return [
        nombreCompleto(e),
        formatDate(e.fechaIngreso),
        formatDate(liq.periodoDesde),
        formatDate(liq.periodoHasta),
        String(liq.diasComputados),
        formatCurrency(aNumero(e.salarioBase)),
        formatCurrency(aNumero(liq.montoDevengado)),
        formatCurrency(aNumero(provPorEmp.get(e.id) ?? CERO)),
      ];
    });
  } else if (reporteId === "vacaciones-proyeccion") {
    // ─── Provisión de vacaciones ──────────────────────────────────────────────
    titulo = "Provisión de Vacaciones por Empleado";
    cabeceras = ["Empleado", "Ingreso", "Años", "Días/Año", "Días Devengados", "Días Tomados", "Saldo", "Valor Saldo"];

    const empleados = await prisma.empleado.findMany({
      where: whereEmp,
      orderBy: { primerApellido: "asc" },
      select: {
        id: true, primerNombre: true, segundoNombre: true, primerApellido: true,
        segundoApellido: true, fechaIngreso: true, salarioBase: true,
      },
    });

    const saldos = await prisma.saldoVacaciones.findMany({
      where: { empleadoId: { in: empleados.map((e) => e.id) } },
      select: { empleadoId: true, diasTomados: true },
    });
    const tomadosPorEmp = new Map(saldos.map((s) => [s.empleadoId, Number(s.diasTomados)]));

    datos = empleados.map((e) => {
      const anios = calcularAniosTrabajados(e.fechaIngreso);
      const devengados = calcularVacacionesDevengadas(e.fechaIngreso);
      const tomados = tomadosPorEmp.get(e.id) ?? 0;
      const saldo = Math.max(0, devengados - tomados);
      // Valor del saldo = días × salario diario, en Decimal.
      const valorSaldo = redondear(money(e.salarioBase).div(30).times(saldo));
      return [
        nombreCompleto(e),
        formatDate(e.fechaIngreso),
        String(anios),
        String(calcularDiasVacaciones(anios)),
        devengados.toFixed(2),
        tomados.toFixed(2),
        saldo.toFixed(2),
        formatCurrency(aNumero(valorSaldo)),
      ];
    });
  } else if (reporteId === "evaluaciones-resumen") {
    // ─── Resumen de evaluaciones ──────────────────────────────────────────────
    titulo = "Resumen de Evaluaciones de Desempeño";
    cabeceras = ["Empleado", "Período", "Tipo", "Estado", "Calificación", "Desempeño", "Potencial", "Bono %", "Bono"];

    const evaluaciones = await prisma.evaluacion.findMany({
      where: {
        ...(desde || hasta
          ? { createdAt: { ...(desde ? { gte: new Date(desde) } : {}), ...(hasta ? { lte: new Date(hasta) } : {}) } }
          : {}),
        ...porEmpleado,
      },
      include: {
        empleado: {
          select: {
            primerNombre: true, segundoNombre: true,
            primerApellido: true, segundoApellido: true,
          },
        },
      },
      orderBy: [{ periodo: "desc" }, { calificacion: "desc" }],
      take: 500,
    });

    datos = evaluaciones.map((ev) => [
      nombreCompleto(ev.empleado),
      ev.periodo,
      ev.tipo,
      ev.estado,
      Number(ev.calificacion).toFixed(2),
      ev.desempeno === null ? "" : Number(ev.desempeno).toFixed(2),
      ev.potencial === null ? "" : Number(ev.potencial).toFixed(2),
      ev.bonoPorcentaje === null ? "" : `${(Number(ev.bonoPorcentaje) * 100).toFixed(2)}%`,
      ev.bonoMonto === null ? "" : formatCurrency(Number(ev.bonoMonto)),
    ]);
  } else {
    // Un reporte que no existe se dice, no se entrega en blanco: antes caía aquí
    // y descargaba un archivo con la leyenda "Reporte en construcción".
    return NextResponse.json(
      { error: `El reporte "${reporteId || "(sin especificar)"}" no existe` },
      { status: 404 }
    );
  }

  const nombreBase = nombreArchivoSeguro(reporteId);
  const marca = new Date().toISOString().split("T")[0];

  // Filtros en palabras, para la cabecera del visor, del Excel y del PDF.
  const filtros: string[] = [];
  if (desde) filtros.push(`Desde ${formatDate(desde)}`);
  if (hasta) filtros.push(`Hasta ${formatDate(hasta)}`);
  if (sucursalId) {
    const suc = await prisma.sucursal.findUnique({ where: { id: sucursalId }, select: { nombre: true } });
    if (suc) filtros.push(`${niveles.sucursal}: ${suc.nombre}`);
  }
  if (divisionId) {
    const div = await prisma.division.findUnique({ where: { id: divisionId }, select: { nombre: true } });
    if (div) filtros.push(`${niveles.division}: ${div.nombre}`);
  }
  if (departamentoId) {
    const dep = await prisma.departamento.findUnique({ where: { id: departamentoId }, select: { nombre: true } });
    if (dep) filtros.push(`Departamento: ${dep.nombre}`);
  }
  if (planillaId && reporteId !== "nomina-banco") {
    const pl = await prisma.planilla.findUnique({ where: { id: planillaId }, select: { fechaInicio: true, fechaFin: true, estado: true, clase: true, mesVentas: true } });
    if (pl) filtros.push(pl.clase === "COMISIONES" ? describirComisiones(pl) : `Planilla del ${formatDate(pl.fechaInicio)} al ${formatDate(pl.fechaFin)}`);
    if (pl?.estado === "BORRADOR") {
      titulo = `${titulo} (BORRADOR)`;
      filtros.push("BORRADOR: planilla sin confirmar");
    }
  }
  if (planillaIds.length && reporteId !== "nomina-banco") {
    const pls = await prisma.planilla.findMany({ where: { id: { in: planillaIds }, estado: { not: "ANULADA" } }, select: { fechaInicio: true, fechaFin: true, estado: true } });
    if (pls.length) {
      const desdePl = new Date(Math.min(...pls.map((p) => p.fechaInicio.getTime())));
      const hastaPl = new Date(Math.max(...pls.map((p) => p.fechaFin.getTime())));
      filtros.push(`${pls.length === 1 ? "Planilla" : `${pls.length} planillas`} del ${formatDate(desdePl)} al ${formatDate(hastaPl)}`);
      const borradores = pls.filter((p) => p.estado === "BORRADOR").length;
      if (borradores) {
        titulo = `${titulo} (${borradores === pls.length ? "BORRADOR" : "CON BORRADORES"})`;
        filtros.push(`BORRADOR: ${borradores === 1 ? "una planilla sin confirmar" : `${borradores} planillas sin confirmar`}`);
      }
      // De una planilla de todo el grupo, sólo algunas sucursales: que el papel lo diga.
      const partes = piezas.flatMap((x) => (x.parte ? [x.parte] : []));
      if (partes.length) {
        const [divs, grupos] = await Promise.all([
          prisma.division.findMany({ where: { id: { in: partes.flatMap((x) => x.divisionId ?? []) } }, select: { nombre: true }, orderBy: { nombre: "asc" } }),
          prisma.sucursal.findMany({ where: { id: { in: partes.filter((x) => x.divisionId === undefined).map((x) => x.grupoId) } }, select: { nombre: true }, orderBy: { nombre: "asc" } }),
        ]);
        const nombres = [...grupos, ...divs].map((x) => x.nombre).concat(partes.some((x) => x.divisionId === null) ? [niveles.sinDivision] : []);
        const incompletas = planillasDe(piezas.filter((x) => x.parte)).length;
        const de = piezas.length === partes.length ? "Sólo" : `De ${incompletas === 1 ? "una" : incompletas} de ellas, sólo`;
        filtros.push(`${de} ${unirNombres(nombres)}`);
      }
    }
  }
  // Notas propias de un reporte (por ejemplo, cuándo se paga la Planilla RAP).
  filtros.push(...filtrosExtra);
  // Papel elegido para imprimir; sin elegir, carta, o legal si el reporte es muy ancho.
  const papel = leerPapel(searchParams.get("papel"));
  const reporte: ReporteTabla = { titulo, cabeceras, datos, generado: new Date(), filtros, ...(filas ? { filas } : {}), ...(hojas ? { hojas } : {}), ...(papel ? { papel } : {}) };

  // La tabla tal cual, para verla dentro de la aplicación antes de exportar.
  if (formato === "JSON") {
    return NextResponse.json({ reporteId, ...reporte, total: contarDetalles(datos, filas) });
  }

  if (formato === "XLSX") {
    const libro = await aXlsx(reporte);
    return new NextResponse(new Uint8Array(libro), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${nombreBase}_${marca}.xlsx"`,
      },
    });
  }

  if (formato === "PDF") {
    const pdf = await aPdf(reporte);
    return new NextResponse(new Uint8Array(pdf), {
      headers: {
        "Content-Type": "application/pdf",
        // `modo=ver` lo abre en el navegador, listo para imprimir, en vez de descargarlo.
        "Content-Disposition": `${searchParams.get("modo") === "ver" ? "inline" : "attachment"}; filename="${nombreBase}_${marca}.pdf"`,
      },
    });
  }

  if (formato === "CSV") {
    // En un reporte agrupado, la jerarquía se conserva con sangría en la primera columna.
    const sangrar = (row: string[], i: number) =>
      filas?.[i] ? [" ".repeat(filas[i].nivel * 2) + (row[0] ?? ""), ...row.slice(1)] : row;
    const csvRows = [cabeceras, ...datos.map(sangrar)].map((row: string[]) => row.map(celdaCsv).join(","));
    const csv = BOM_UTF8 + csvRows.join("\r\n");
    return new NextResponse(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${nombreBase}_${marca}.csv"`,
      },
    });
  }

  // Reporte HTML: pensado para verse en el navegador o imprimirse a PDF.
  const html = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<title>${PRODUCTO}: ${escaparHtml(titulo)}</title>
<style>
  body { font-family: Arial, sans-serif; font-size: 11px; margin: 20px; }
  h1 { color: #1e40af; font-size: 16px; }
  table { width: 100%; border-collapse: collapse; margin-top: 16px; }
  th { background: #1e40af; color: white; padding: 6px 8px; text-align: left; font-size: 10px; }
  td { padding: 5px 8px; border-bottom: 1px solid #eee; font-size: 10px; }
  tr:nth-child(even) { background: #f8f9fa; }
  tr.grupo td { background: #e9eff2; font-weight: bold; }
  tr.subtotal td, tr.total td { font-weight: bold; border-top: 1px solid #c3ced4; }
  .footer { margin-top: 20px; color: #666; font-size: 9px; }
</style>
</head>
<body>
<h1>${PRODUCTO}: ${escaparHtml(titulo)}</h1>
<p>Generado: ${escaparHtml(new Date().toLocaleString("es-HN"))} | Total registros: ${contarDetalles(datos, filas)}</p>
<table>
<thead><tr>${cabeceras.map((h) => `<th>${escaparHtml(h)}</th>`).join("")}</tr></thead>
<tbody>
${datos.map((row: string[], i: number) => {
    const m = metaFila(row, filas?.[i]);
    const sangria = filas ? ` style="padding-left:${8 + m.nivel * 14}px"` : "";
    return `<tr class="${m.tipo}">${row.map((c: string, j: number) => `<td${j === 0 ? sangria : ""}>${escaparHtml(c)}</td>`).join("")}</tr>`;
  }).join("\n")}
</tbody>
</table>
<div class="footer">${PRODUCTO}</div>
</body>
</html>`;

  return new NextResponse(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Disposition": `attachment; filename="${nombreBase}_${marca}.html"`,
    },
  });
}
