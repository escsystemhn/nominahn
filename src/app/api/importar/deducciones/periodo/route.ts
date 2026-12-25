/**
 * Montos del período, fase 1: VALIDAR. No escribe nada.
 *
 * Recibe el archivo por empleado (una columna por tipo de deducción) y el período al
 * que se aplica, y devuelve qué celdas cambian contra lo que hay hoy: nuevos, que
 * cambian, que se quitan y sin cambio. Ver `lib/importacion/montos-periodo.ts`.
 *
 * El formato por grupo (2026-11-27) trae una hoja por tipo de planilla, cada una de su
 * período (`leerArchivoDeMontos`): cada hoja se valida contra el suyo y el período
 * elegido no se usa. Todo queda en un solo lote, que se aplica todo o nada.
 *
 * USAR EL ARCHIVO DE OTRA QUINCENA (2026-12-21): lo que no cambia de una quincena a otra ya
 * está escrito en el Excel de la pasada. Si el archivo es de un período y se eligió otro, la
 * revisión lo dice (`otroPeriodo`) y:
 *  · `destino` = ELEGIDO aplica el libro por grupo al período elegido (la hoja mensual, al mes
 *    de esa quincena); SUYO, a sus propios períodos. Sin decirlo, a los suyos, salvo que su
 *    planilla ya esté cerrada: ahí no puede entrar nada y se propone el elegido;
 *  · `propios` = 1 toma también los días trabajados, las horas extra y la base del RAP que
 *    traía: son de aquella quincena, y sin pedirlo no se copian.
 */

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requerirPermiso } from "@/lib/auth/guard";
import { alcanzaEmpleado } from "@/lib/auth/alcance";
import { crearLote, leerArchivo } from "@/lib/importacion/lote";
import { ACEPTA_PLANTILLA, leerArchivoDeMontos } from "@/lib/importacion/xlsx";
import {
  cargarContexto, cargarDeduccionesDelPeriodo, estadosDelPeriodo, etiquetaTipo, sugerirTiposNuevos, validarMontos,
  type HojaMontos, type ResultadoMontos,
} from "@/lib/importacion/montos-periodo";
import type { CeldasExportadas } from "@/lib/importacion/celdas-exportadas";
import {
  TIPOS_PLANILLA,
  errorDePeriodo,
  frasePeriodo,
  mismoPeriodo,
  periodoParaHoja,
  type PeriodoPlanilla,
  type TipoPlanillaPeriodo,
} from "@/lib/payroll/periodos-planilla";
import type { ArchivoOtroPeriodo, DestinoArchivo, InformeValidacion } from "@/lib/importacion/tipos";

/** Una hoja por validar: la única del archivo de siempre, o una del libro por grupo. */
interface PorValidar {
  /** El nombre de la hoja en el libro por grupo; null en un archivo de una sola hoja. */
  hoja: string | null;
  /** A qué período se aplica. */
  periodo: PeriodoPlanilla;
  /** Para qué período se descargó, si es otro. */
  delArchivo: PeriodoPlanilla | null;
  texto: string;
  exportado: CeldasExportadas | null;
}
interface Parte extends PorValidar {
  r: ResultadoMontos;
}

/**
 * Las columnas desconocidas de todas las hojas como si fueran una sola: así una columna
 * vacía en una hoja y con montos en otra se propone crear igual.
 */
function hojaUnida(partes: readonly Parte[], desconocidas: readonly string[]): Pick<HojaMontos, "cabeceras" | "filas"> {
  const filas = partes.flatMap(({ r }) => {
    const cab = r.hoja?.cabeceras ?? [];
    const indices = desconocidas.map((d) => cab.indexOf(d));
    return (r.hoja?.filas ?? []).map((f) => ({ linea: f.linea, celdas: indices.map((i) => (i < 0 ? "" : f.celdas[i] ?? "")) }));
  });
  return { cabeceras: [...desconocidas], filas };
}

export async function POST(req: NextRequest) {
  const g = await requerirPermiso("deducciones.importar");
  if (!g.ok) return g.response;

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "La petición no trae un archivo válido." }, { status: 400 });
  }

  const tipo = String(form.get("tipoPlanilla") ?? "") as TipoPlanillaPeriodo;
  const desde = String(form.get("desde") ?? "");
  const hasta = String(form.get("hasta") ?? "");
  if (!TIPOS_PLANILLA.includes(tipo)) return NextResponse.json({ error: "Elija el tipo de planilla." }, { status: 400 });
  const errorPeriodo = errorDePeriodo({ desde, hasta });
  if (errorPeriodo) return NextResponse.json({ error: errorPeriodo }, { status: 400 });
  const periodo = { tipo, desde, hasta };
  const pedido = form.get("destino");
  const destinoPedido: DestinoArchivo | null = pedido === "SUYO" || pedido === "ELEGIDO" ? pedido : null;
  const conPropios = form.get("propios") === "1";

  const archivo = await leerArchivo(form, "archivo", ACEPTA_PLANTILLA);
  if (!archivo.ok) return NextResponse.json({ error: archivo.error }, { status: 400 });
  const lectura = await leerArchivoDeMontos(archivo.nombre, archivo.bytes);
  if (!lectura.ok) return NextResponse.json({ error: lectura.error }, { status: 400 });
  if (lectura.deComisiones) {
    return NextResponse.json({
      error: "Ese es un archivo de la planilla de comisiones: no va en Montos del período. Súbalo en la planilla de comisiones de su sucursal y mes (Planillas → la planilla → «Llenar con la plantilla»).",
    }, { status: 400 });
  }

  // Un archivo de siempre: una parte, del período elegido. El libro por grupo: una por hoja, cada una del suyo
  // o, si es de otra quincena y se pide, del período elegido.
  const porGrupo = !!lectura.hojas;
  const distinto = (suyo: PeriodoPlanilla | null, destino: PeriodoPlanilla) => (suyo && !mismoPeriodo(suyo, destino) ? suyo : null);
  const paraElegido: PorValidar[] = lectura.hojas
    ? lectura.hojas.map((h) => {
        const destino = periodoParaHoja(h.periodo, periodo);
        return { hoja: h.nombre, periodo: destino, delArchivo: distinto(h.periodo, destino), texto: h.texto, exportado: h.exportado };
      })
    : [{ hoja: null, periodo, delArchivo: distinto(lectura.periodo, periodo), texto: lectura.texto, exportado: lectura.exportado }];
  const esDeOtro = paraElegido.some((p) => p.delArchivo);
  const alcanza = (e: Parameters<typeof alcanzaEmpleado>[1]) => alcanzaEmpleado(g.usuario, e);
  let tiposExistentes: InformeValidacion["tiposExistentes"] = [];
  const validarPartes = async (lista: readonly PorValidar[]): Promise<Parte[]> => {
    const salida: Parte[] = [];
    for (const p of lista) {
      const ctx = await cargarContexto(prisma, p.periodo);
      tiposExistentes = ctx.tipos.map((t) => ({ codigo: t.codigo, etiqueta: etiquetaTipo(t) }));
      const deOtroPeriodo = p.delArchivo
        ? {
            estados: estadosDelPeriodo(
              await cargarDeduccionesDelPeriodo(prisma, [...ctx.empleados.values()].map((e) => e.id), ctx.tipos.map((t) => t.id), p.delArchivo),
              p.delArchivo,
            ),
            conPropios,
            otroMes: p.delArchivo.desde.slice(0, 7) !== p.periodo.desde.slice(0, 7),
          }
        : null;
      // Lo que traía cada celda al descargarse: así se sabe qué borró la persona.
      salida.push({ ...p, r: validarMontos(p.texto, { ...ctx, exportado: p.exportado, deOtroPeriodo }, alcanza) });
    }
    return salida;
  };
  let destino: DestinoArchivo = !porGrupo ? "ELEGIDO" : destinoPedido ?? "SUYO";
  const paraSuyo: PorValidar[] = lectura.hojas
    ? lectura.hojas.map((h) => ({ hoja: h.nombre, periodo: h.periodo, delArchivo: null, texto: h.texto, exportado: h.exportado }))
    : paraElegido;
  let partes = await validarPartes(destino === "ELEGIDO" ? paraElegido : paraSuyo);
  if (
    porGrupo && esDeOtro && !destinoPedido && partes.some(({ r }) => r.filasCerradas > 0)
    && partes.every(({ r }) => r.operaciones.length === 0 && !r.incidencias.some((i) => i.severidad === "ERROR"))
  ) {
    destino = "ELEGIDO";
    partes = await validarPartes(paraElegido);
  }
  const codigos = await prisma.tipoDeduccionConfig.findMany({ select: { codigo: true } });

  // Con varias hojas, cada incidencia y cada fila dice de qué hoja es: las líneas se repiten.
  const deHoja = <T extends object>(x: T, hoja: string | null): T => (hoja ? { ...x, hoja } : x);
  const incidencias = partes.flatMap(({ hoja, r }) => r.incidencias.map((i) => deHoja(i, hoja)));
  const filasVistas = partes.flatMap(({ hoja, r }) => r.previsualizacion.map((f) => deHoja(f, hoja)));
  const operaciones = partes.flatMap(({ periodo: p, r }) => r.operaciones.map((o) => ({ ...o, ...p })));
  const suma = (k: "nuevos" | "cambian" | "seQuitan" | "sinCambio" | "sinMontos" | "vaciasConMonto" | "totalFilas" | "noAplicados") => partes.reduce((n, { r }) => n + r[k], 0);
  const desconocidas = [...new Set(partes.flatMap(({ r }) => r.columnasDesconocidas))];
  const columnasLeidas = [...new Map(partes.flatMap(({ r }) => r.columnasLeidas).map((c) => [c.cabecera, c])).values()];
  // Totales de control, por hoja en el libro por grupo: cada hoja es otra planilla.
  const totalesColumnas = partes.flatMap(({ hoja, r }) => r.totalesColumnas.map((c) => deHoja(c, hoja)));
  const tiposNuevos = sugerirTiposNuevos(
    porGrupo ? hojaUnida(partes, desconocidas) : partes[0].r.hoja ?? partes[0].texto,
    desconocidas,
    codigos.map((c) => c.codigo),
  );

  // La planilla hecha a mano: dónde estaban los encabezados, para que se vea qué se leyó.
  const h = porGrupo ? null : partes[0].r.hoja;
  const dondeCabecera = h && (h.lineaCabecera > 1 || h.dosFilas)
    ? `Los encabezados se leyeron en ${h.dosFilas ? `las filas ${h.lineaCabecera} y ${h.lineaCabecera + 1}` : `la fila ${h.lineaCabecera}`}; lo de arriba se ignora.`
    : "";

  // El archivo es de otro período que el elegido: la revisión lo dice y deja decidir qué hacer con él.
  const suyos = lectura.hojas ? lectura.hojas.map((h) => h.periodo) : lectura.periodo ? [lectura.periodo] : [];
  const principal = suyos.find((p) => p.tipo === periodo.tipo) ?? suyos[0];
  const otroPeriodo: ArchivoOtroPeriodo | undefined = esDeOtro && principal
    ? {
        delArchivo: frasePeriodo(principal, "de"),
        elegido: frasePeriodo(periodo, "a"),
        porGrupo,
        destino,
        hojas: (lectura.hojas ?? []).map((h) => ({ hoja: h.nombre, suyo: frasePeriodo(h.periodo, "a"), destino: frasePeriodo(periodoParaHoja(h.periodo, periodo), "a") })),
        conPropios,
        propios: {
          dias: partes.reduce((n, { r }) => n + r.propios.dias, 0),
          horas: partes.reduce((n, { r }) => n + r.propios.horas, 0),
          base: partes.reduce((n, { r }) => n + r.propios.base, 0),
        },
      }
    : undefined;

  const nuevos = suma("nuevos");
  const cambian = suma("cambian");
  const seQuitan = suma("seQuitan");
  const sinCambio = suma("sinCambio");
  const sinMontos = suma("sinMontos");
  const vaciasConMonto = suma("vaciasConMonto");
  const noAplicados = suma("noAplicados");
  const totalErrores = incidencias.filter((i) => i.severidad === "ERROR").length;
  const aplicable = totalErrores === 0 && operaciones.length > 0;
  const lote = await crearLote(prisma, {
    tipo: "DEDUCCIONES",
    nombreArchivo: archivo.nombre,
    filas: operaciones,
    incidencias,
    previsualizacion: filasVistas,
    totalCrear: nuevos,
    totalActualizar: cambian + seQuitan,
    totalErrores,
    usuario: g.usuario,
  });

  const hojasDelLibro = porGrupo
    ? `El libro trae ${partes.length === 1 ? "una hoja" : `${partes.length} hojas`}: ${partes.map((p) => `«${p.hoja}», ${frasePeriodo(p.periodo, "de").replace(/^(del|de la) /, "")}`).join("; ")}. ${
        esDeOtro && destino === "ELEGIDO" ? "Se usa para el período que eligió." : "Cada hoja se aplica a su período: el elegido arriba no se usa."}`
    : "";
  const informe: InformeValidacion = {
    loteId: aplicable ? lote.id : null,
    tipo: "DEDUCCIONES",
    nombreArchivo: archivo.nombre,
    totalFilas: suma("totalFilas"),
    totalCrear: nuevos,
    totalActualizar: cambian + seQuitan,
    totalOmitir: sinCambio + noAplicados,
    totalErrores,
    incidencias,
    filas: filasVistas,
    columnasDesconocidas: desconocidas,
    expiraEn: lote.expiraEn.toISOString(),
    aplicable,
    cifras: [
      { label: "Nuevos", valor: nuevos },
      { label: "Cambian", valor: cambian },
      { label: "Se quitan", valor: seQuitan },
      { label: "Sin cambio", valor: sinCambio },
      ...(noAplicados ? [{ label: "No se aplican", valor: noAplicados }] : []),
      { label: "Con errores", valor: totalErrores },
    ],
    resumen: [
      hojasDelLibro,
      operaciones.length
        ? porGrupo
          ? "Las deducciones de cada planilla no cambian: en cada período, el monto nuevo las reemplaza."
          : `Se aplicarán sólo ${frasePeriodo(periodo, "a")}. Las deducciones de cada planilla no cambian: en este período, el monto nuevo las reemplaza.`
        : totalErrores > 0 ? ""
        : noAplicados ? "No hay nada que se pueda aplicar: vea abajo por qué."
        : vaciasConMonto ? "No hay nada que cambiar: en este archivo una celda vacía no quita el monto que ya tiene el sistema (vea la advertencia de abajo)."
        : "El archivo coincide con lo que ya hay en el período: no hay nada que cambiar.",
      sinMontos ? `${sinMontos} ${sinMontos === 1 ? "fila sin montos no se toca" : "filas sin montos no se tocan"}.` : "",
      dondeCabecera,
    ].filter(Boolean).join(" ") || undefined,
    tiposNuevos,
    columnasLeidas,
    tiposExistentes,
    totalesColumnas: totalesColumnas.length ? totalesColumnas : undefined,
    otroPeriodo,
  };
  return NextResponse.json(informe);
}
