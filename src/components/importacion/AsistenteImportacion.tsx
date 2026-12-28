"use client";

/**
 * Asistente de importación en tres pasos: subir → revisar → confirmar.
 *
 * POR QUÉ TRES PASOS Y NO UN BOTÓN: entre subir y escribir hay una pantalla que
 * dice exactamente qué va a pasar —cuántas altas, cuántas actualizaciones, qué
 * cambia en cada fila y qué está mal, con el número de línea del archivo—. En
 * una carga masiva de nómina, esa pantalla es la diferencia entre corregir un
 * archivo y reconstruir media plantilla.
 *
 * El paso de revisión NO ha escrito nada todavía: el servidor guardó un lote a
 * la espera. Cerrar el asistente ahí no deja rastro en los datos.
 */

import { useState, useRef } from "react";
import { useRouter } from "next/navigation";
import EstadoBadge from "@/components/ui/EstadoBadge";
import FranjaCifras from "@/components/ui/FranjaCifras";
import SelectorPeriodo, { periodoInicial } from "@/components/payroll/SelectorPeriodo";
import { ArchivoDeComisiones, CampoPlanillaComisiones, usePlanillasDeComisiones } from "./ComisionesEnImportacion";
import { errorDePeriodo, frasePeriodo, type TipoPlanillaPeriodo } from "@/lib/payroll/periodos-planilla";
import { CATEGORIAS } from "@/lib/deducciones/tipos";
import type { ArchivoOtroPeriodo, DestinoArchivo, InformeValidacion, ModoImportacion, RecursoImportacion, ResultadoImportacion, TipoSugerido, TotalColumna } from "@/lib/importacion/tipos";
import { formatMonto } from "@/lib/utils";

/** Una columna nueva y lo que se decidió con ella: crear el tipo, asignarla a uno que existe (`equivalente`) o ignorarla. */
type ColumnaNueva = TipoSugerido & { equivalente?: string };

const POR_QUE_LEIDA = { PARECIDO: "por parecido", RECORDADA: "asignada antes" } as const;

interface Props {
  /** Completa las rutas de la API. */
  recurso: RecursoImportacion;
  titulo: string;
  /** Se muestra en el primer paso, antes de elegir archivo. */
  ayuda: string;
  /**
   * Ofrece además importar los montos de un período (deducciones por empleado), que
   * pasa a ser la opción inicial. `puedeDescargar`: puede bajar el archivo del período.
   * `comisiones`: el módulo está encendido y «Planilla» ofrece también «Comisiones».
   */
  montosDelPeriodo?: { tipoPlanilla: TipoPlanillaPeriodo; puedeDescargar: boolean; puedeCrearTipos: boolean; comisiones?: boolean };
  /** Campos que se mandan con el archivo (el plan de horarios al que se importa). */
  extras?: Record<string, string>;
  /** Plantillas propias, en lugar de las genéricas del recurso (la del plan ya trae su gente). */
  plantillas?: { xlsx: string; csv: string; texto?: string };
  /** Tras aplicar: para pantallas que leen sus datos por su cuenta y no con router.refresh(). */
  onHecho?: () => void;
  onCerrar: () => void;
}

type Variante = "montos" | "filas";

type Paso = "subir" | "revisar" | "hecho";

const MODOS: Array<{ valor: ModoImportacion; etiqueta: string; detalle: string }> = [
  {
    valor: "CREAR_O_ACTUALIZAR",
    etiqueta: "Crear y actualizar",
    detalle: "Da de alta lo que no existe y actualiza lo que sí.",
  },
  {
    valor: "CREAR",
    etiqueta: "Sólo altas",
    detalle: "Omite los registros que ya existen. Es lo más seguro para una carga inicial.",
  },
  {
    valor: "ACTUALIZAR",
    etiqueta: "Sólo actualizaciones",
    detalle: "Omite lo que no existe. No da de alta nada.",
  },
];

export default function AsistenteImportacion({ recurso, titulo, ayuda, montosDelPeriodo, extras, plantillas, onHecho, onCerrar }: Props) {
  const router = useRouter();
  const inputArchivo = useRef<HTMLInputElement>(null);

  const [paso, setPaso] = useState<Paso>("subir");
  const [modo, setModo] = useState<ModoImportacion>("CREAR_O_ACTUALIZAR");
  const [variante, setVariante] = useState<Variante>(montosDelPeriodo ? "montos" : "filas");
  const [periodo, setPeriodo] = useState(() => periodoInicial(montosDelPeriodo?.tipoPlanilla));
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [informe, setInforme] = useState<InformeValidacion | null>(null);
  const [resultado, setResultado] = useState<ResultadoImportacion | null>(null);
  // El archivo de la última revisión: al crear los tipos que faltan se vuelve a revisar sin pedirlo otra vez.
  const [archivoActual, setArchivoActual] = useState<File | null>(null);
  const [nuevos, setNuevos] = useState<ColumnaNueva[]>([]);
  // «Comisiones» en «Planilla»: el archivo va a una planilla de comisiones en borrador.
  const [deComisiones, setDeComisiones] = useState(false);
  const [planillaComisiones, setPlanillaComisiones] = useState("");
  const comisiones = usePlanillasDeComisiones(deComisiones);
  const elegidaComisiones = comisiones.planillas.find((p) => p.id === planillaComisiones) ?? comisiones.planillas[0];

  const porPeriodo = variante === "montos";
  const enComisiones = porPeriodo && deComisiones;
  const ruta = porPeriodo ? `/api/importar/${recurso}/periodo` : `/api/importar/${recurso}`;
  const errorPeriodo = porPeriodo ? errorDePeriodo(periodo) : null;
  const archivoDelPeriodo = `/api/exportar/${recurso}?${new URLSearchParams({ tipoPlanilla: periodo.tipo, desde: periodo.desde, hasta: periodo.hasta })}`;

  /** `otro`: qué hacer con un archivo de otra quincena; sin decirlo, lo propone el servidor. */
  async function validar(archivo: File, otro: { destino: DestinoArchivo; conPropios: boolean } | null = null) {
    setCargando(true);
    setError(null);
    try {
      const cuerpo = new FormData();
      cuerpo.append("archivo", archivo);
      if (porPeriodo) {
        cuerpo.append("tipoPlanilla", periodo.tipo);
        cuerpo.append("desde", periodo.desde);
        cuerpo.append("hasta", periodo.hasta);
        if (otro) {
          cuerpo.append("destino", otro.destino);
          if (otro.conPropios) cuerpo.append("propios", "1");
        }
      } else {
        cuerpo.append("modo", modo);
      }
      for (const [clave, valor] of Object.entries(extras ?? {})) cuerpo.append(clave, valor);

      const res = await fetch(ruta, { method: "POST", body: cuerpo });
      const datos = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(datos.error ?? "No se pudo leer el archivo.");

      setArchivoActual(archivo);
      setInforme(datos as InformeValidacion);
      // Lo que ya se decidió no importar sigue así al volver a revisar el mismo archivo.
      setNuevos((antes) => ((datos as InformeValidacion).tiposNuevos ?? []).map((t) =>
        antes.some((x) => x.cabecera === t.cabecera && !x.crear && !x.equivalente) ? { ...t, crear: false } : t));
      setPaso("revisar");
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo leer el archivo.");
    } finally {
      setCargando(false);
    }
  }

  async function confirmar() {
    if (!informe?.loteId) return;
    setCargando(true);
    setError(null);
    try {
      const res = await fetch(`${ruta}/confirmar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ loteId: informe.loteId }),
      });
      const datos = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(datos.error ?? "No se pudo aplicar la importación.");

      setResultado(datos as ResultadoImportacion);
      setPaso("hecho");
      router.refresh();
      onHecho?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo aplicar la importación.");
    } finally {
      setCargando(false);
    }
  }

  /** Crea los tipos elegidos, recuerda las columnas asignadas a un tipo que ya existe y vuelve a revisar. */
  async function resolverColumnasYRevisar() {
    if (!archivoActual) return;
    const aCrear = nuevos.filter((t) => t.crear);
    const aAsignar = nuevos.filter((t) => !t.crear && t.equivalente);
    setCargando(true);
    setError(null);
    try {
      if (aCrear.length) {
        const res = await fetch("/api/deducciones/tipos", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tipos: aCrear.map(({ nombre, codigo, tipo }) => ({ nombre, codigo, tipo })) }),
        });
        const datos = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(datos.error ?? "No se pudieron crear los tipos de deducción.");
      }
      // Se crean primero: así la columna recordada puede apuntar a un tipo que acaba de crearse.
      if (aAsignar.length) await cambiarColumnas({ agregar: aAsignar.map((t) => ({ cabecera: t.cabecera, codigo: t.equivalente! })) });
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudieron guardar las columnas.");
      setCargando(false);
      return;
    }
    await validar(archivoActual, comoEstaba());
  }

  /** Al volver a revisar el mismo archivo se conserva lo que se decidió con él. */
  const comoEstaba = () => (informe?.otroPeriodo ? { destino: informe.otroPeriodo.destino, conPropios: informe.otroPeriodo.conPropios } : null);

  async function cambiarColumnas(cambio: { agregar?: Array<{ cabecera: string; codigo: string }>; quitar?: string[] }) {
    const res = await fetch("/api/deducciones/columnas", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cambio),
    });
    const datos = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(datos.error ?? "No se pudieron guardar las columnas.");
  }

  async function olvidarColumna(cabecera: string) {
    if (!archivoActual) return;
    setCargando(true);
    setError(null);
    try {
      await cambiarColumnas({ quitar: [cabecera] });
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo olvidar la columna.");
      setCargando(false);
      return;
    }
    await validar(archivoActual, comoEstaba());
  }

  const cambiarNuevo = (i: number, cambio: Partial<ColumnaNueva>) =>
    setNuevos((lista) => lista.map((t, j) => (j === i ? { ...t, ...cambio } : t)));

  function reiniciar() {
    setPaso("subir");
    setInforme(null);
    setResultado(null);
    setError(null);
    if (inputArchivo.current) inputArchivo.current.value = "";
  }

  // Columnas nuevas marcadas para crear o asignar: aplicar antes perdería sus montos sin que nadie lo note.
  const tiposPendientes = porPeriodo && !!montosDelPeriodo?.puedeCrearTipos && nuevos.some((t) => t.crear || t.equivalente);
  const porCrear = nuevos.filter((t) => t.crear).length;
  const porAsignar = nuevos.filter((t) => !t.crear && t.equivalente).length;
  // Las que hay que decidir; sueldos, días y totales van aparte.
  const porDecidir = montosDelPeriodo?.puedeCrearTipos ? nuevos.filter((t) => !t.motivo || t.crear || t.equivalente).length : nuevos.length;
  const leidas = informe?.columnasLeidas ?? [];
  const adivinadas = leidas.filter((c) => c.por !== "NOMBRE").length;
  const errores = informe?.incidencias.filter((i) => i.severidad === "ERROR") ?? [];
  const avisos = informe?.incidencias.filter((i) => i.severidad === "AVISO") ?? [];

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
      <div className="panel flex max-h-[90vh] w-full max-w-4xl flex-col shadow-xl">
        {/* Cabecera */}
        <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between shrink-0">
          <div>
            <h2 className="text-lg font-bold text-gray-900">{titulo}</h2>
            <p className="text-xs text-gray-500 mt-0.5">
              {paso === "subir" && (enComisiones ? "Planilla de comisiones: elegir archivo, revisar y aplicar" : "Paso 1 de 3: elegir archivo")}
              {paso === "revisar" && "Paso 2 de 3: revisar antes de aplicar"}
              {paso === "hecho" && "Paso 3 de 3: listo"}
            </p>
          </div>
          <button
            onClick={onCerrar}
            className="text-gray-500 hover:text-gray-600 text-2xl leading-none px-2"
            aria-label="Cerrar"
          >
            ×
          </button>
        </div>

        <div className="px-6 py-5 overflow-y-auto flex-1">
          {error && (
            <div className="mb-4 px-4 py-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-800">
              {error}
            </div>
          )}

          {/* ─── PASO 1 ─────────────────────────────────────────────────── */}
          {paso === "subir" && (
            <div className="space-y-5">
              {montosDelPeriodo && (
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium text-gray-700 mb-2">¿Qué trae el archivo?</legend>
                  {([
                    {
                      valor: "montos" as const,
                      etiqueta: "Montos del período",
                      detalle: "Una fila por empleado y una columna por tipo de deducción, como el archivo que se exporta. Pone o corrige lo que se descuenta en una quincena o mes, sin tocar las deducciones de cada planilla. Un monto que borre del archivo, o un 0, deja de cobrar ese tipo en el período; una celda que ya venía vacía no cambia nada.",
                    },
                    {
                      valor: "filas" as const,
                      etiqueta: "Deducciones a asignar",
                      detalle: "Una fila por deducción, con su forma de cobro: préstamos en cuotas, adelantos o descuentos de cada planilla.",
                    },
                  ]).map((v) => (
                    <label key={v.valor} className={`flex gap-3 p-3 border rounded-lg cursor-pointer transition-colors ${variante === v.valor ? "border-blue-500 bg-blue-50" : "border-gray-200 hover:bg-gray-50"}`}>
                      <input type="radio" name="variante" className="mt-1" checked={variante === v.valor} onChange={() => setVariante(v.valor)} />
                      <span>
                        <span className="block text-sm font-medium text-gray-900">{v.etiqueta}</span>
                        <span className="block text-xs text-gray-500">{v.detalle}</span>
                      </span>
                    </label>
                  ))}
                </fieldset>
              )}

              {porPeriodo ? (
                <div className="space-y-3">
                  <SelectorPeriodo
                    id="importar-periodo"
                    valor={periodo}
                    onCambio={setPeriodo}
                    comisiones={montosDelPeriodo?.comisiones ? {
                      activo: deComisiones,
                      onCambio: (a) => { setDeComisiones(a); setError(null); },
                      campo: <CampoPlanillaComisiones id="importar-periodo" estado={comisiones} valor={elegidaComisiones?.id ?? ""} onCambio={setPlanillaComisiones} />,
                    } : undefined}
                  />
                  {enComisiones
                    ? <ArchivoDeComisiones estado={comisiones} planilla={elegidaComisiones} />
                    : errorPeriodo
                    ? <p className="text-sm text-red-700" role="alert">{errorPeriodo}</p>
                    : (
                      <p className="text-sm text-gray-600">
                        Los montos se aplican sólo <span className="font-medium">{frasePeriodo(periodo, "a")}</span>. Cada celda es lo que se
                        descuenta de ese tipo en el período: escribir otro monto lo reemplaza sólo en ese período, una celda vacía no descuenta
                        nada y lo que no cambie no se toca. Antes de aplicar verá qué cambia.
                        <span className="mt-1 block text-xs text-gray-500" data-nota-formato-grupo>
                          ¿Sube el formato por grupo? Cada hoja (Quincenal, Mensual) se aplica a su propio período. Si el Excel es de otra
                          quincena y quiere usarlo de base para esta, elija aquí la nueva: al revisarlo podrá aplicarlo a ella.
                        </span>
                      </p>
                    )}
                  {montosDelPeriodo?.puedeDescargar && !errorPeriodo && !enComisiones && (
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                      <a href={`${archivoDelPeriodo}&formato=xlsx`} className="inline-flex items-center gap-2 text-blue-700 hover:text-blue-900 font-medium">
                        Descargar el archivo de este período, con sus empleados y montos
                      </a>
                      <a href={archivoDelPeriodo} className="text-gray-500 hover:text-gray-800">o en CSV</a>
                    </div>
                  )}
                </div>
              ) : (
              <>
              <p className="text-sm text-gray-600">{ayuda}</p>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                <a
                  href={plantillas?.xlsx ?? `/api/exportar/${recurso}?plantilla=1&formato=xlsx`}
                  className="inline-flex items-center gap-2 text-blue-700 hover:text-blue-900 font-medium"
                >
                  {plantillas?.texto ?? "Descargar plantilla de Excel, con instrucciones"}
                </a>
                <a href={plantillas?.csv ?? `/api/exportar/${recurso}?plantilla=1`} className="text-gray-500 hover:text-gray-800">
                  o en CSV
                </a>
              </div>

              <fieldset className="space-y-2">
                <legend className="text-sm font-medium text-gray-700 mb-2">
                  ¿Qué debe hacer con las filas?
                </legend>
                {MODOS.map((m) => (
                  <label
                    key={m.valor}
                    className={`flex gap-3 p-3 border rounded-lg cursor-pointer transition-colors ${
                      modo === m.valor ? "border-blue-500 bg-blue-50" : "border-gray-200 hover:bg-gray-50"
                    }`}
                  >
                    <input
                      type="radio"
                      name="modo"
                      className="mt-1"
                      checked={modo === m.valor}
                      onChange={() => setModo(m.valor)}
                    />
                    <span>
                      <span className="block text-sm font-medium text-gray-900">{m.etiqueta}</span>
                      <span className="block text-xs text-gray-500">{m.detalle}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
              </>
              )}

              {!enComisiones && (
              <div className="border-2 border-dashed border-gray-300 rounded-lg p-6 text-center">
                <input
                  ref={inputArchivo}
                  type="file"
                  aria-label="Archivo a importar"
                  accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  disabled={cargando || !!errorPeriodo}
                  onChange={(e) => {
                    const archivo = e.target.files?.[0];
                    if (archivo) validar(archivo);
                  }}
                  className="block w-full text-sm text-gray-600 file:mr-3 file:py-2 file:px-4 file:rounded-lg file:border-0 file:bg-blue-700 file:text-white file:text-sm file:font-medium hover:file:bg-blue-800 file:cursor-pointer"
                />
                <p className="text-xs text-gray-500 mt-3">
                  Archivo de Excel (.xlsx) o .csv, hasta 5 MB. El CSV puede venir separado por comas
                  o por punto y coma, y guardado en cualquier codificación.
                </p>
              </div>
              )}

              {cargando && <p className="text-sm text-gray-500">Leyendo y validando…</p>}
            </div>
          )}

          {/* ─── PASO 2 ─────────────────────────────────────────────────── */}
          {paso === "revisar" && informe && (
            <div className="space-y-5">
              <FranjaCifras
                etiqueta="Resultado de la revisión"
                cifras={informe.cifras ?? [
                  { label: "Se crearán", valor: informe.totalCrear },
                  { label: "Se actualizarán", valor: informe.totalActualizar },
                  { label: "Se omitirán", valor: informe.totalOmitir },
                  { label: "Con errores", valor: informe.totalErrores },
                ]}
              />

              {/* Nada se ha escrito todavía: el mensaje lo dice explícitamente
                  para que cerrar aquí no dé miedo. */}
              <p className="text-xs text-gray-500">
                Archivo <span className="font-medium">{informe.nombreArchivo}</span>:{" "}
                {informe.totalFilas} fila(s) leídas. Todavía no se ha guardado ningún cambio.
              </p>
              {informe.otroPeriodo && (
                <DeOtroPeriodo otro={informe.otroPeriodo} cargando={cargando}
                  onCambio={(c) => { if (archivoActual) void validar(archivoActual, { destino: informe.otroPeriodo!.destino, conPropios: informe.otroPeriodo!.conPropios, ...c }); }} />
              )}
              {informe.resumen && <p className="text-sm text-gray-700" data-resumen>{informe.resumen}</p>}

              {porPeriodo && leidas.length > 0 && (
                <details className="rounded-lg border border-gray-200 px-4 py-2 text-sm" open={adivinadas > 0} data-columnas-leidas>
                  <summary className="cursor-pointer font-medium text-gray-800">
                    Cómo se leyó cada columna ({leidas.length}){adivinadas > 0 && <span className="font-normal text-gray-500">: revise las {adivinadas} que no se llaman igual que el tipo</span>}
                  </summary>
                  <ul className="mt-2 space-y-1 pb-1">
                    {leidas.map((c) => (
                      <li key={c.cabecera} className="flex flex-wrap items-center gap-x-2 gap-y-0.5" data-columna-leida={c.cabecera}>
                        <span className="font-medium text-gray-900">«{c.cabecera}»</span>
                        <span aria-hidden="true" className="text-gray-400">→</span>
                        <span className="text-gray-700">{c.tipo}</span>
                        {c.por !== "NOMBRE" && <span className="rounded bg-amber-100 px-1.5 text-xs text-amber-900">{POR_QUE_LEIDA[c.por]}</span>}
                        {c.por === "RECORDADA" && montosDelPeriodo?.puedeCrearTipos && (
                          <button type="button" className="btn btn-ghost btn-sm" disabled={cargando} onClick={() => void olvidarColumna(c.cabecera)}>Olvidar</button>
                        )}
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              {porPeriodo && nuevos.length > 0 && (
                <div className="space-y-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-950" data-tipos-nuevos>
                  <div>
                    <p className="font-medium">
                      {porDecidir === 0
                        ? "Columnas del archivo que no son descuentos"
                        : `${porDecidir === 1 ? "1 columna del archivo todavía no es" : `${porDecidir} columnas del archivo todavía no son`} un tipo de deducción`}
                    </p>
                    <p className="mt-0.5 text-xs text-blue-900">
                      {montosDelPeriodo?.puedeCrearTipos
                        ? "Diga qué es cada una: un tipo nuevo, un tipo que ya existe con otro nombre en su planilla (se recordará para los próximos archivos) o nada. Revise la categoría de los nuevos: decide en qué orden se cobra. Después se vuelve a revisar el archivo; nada se aplica todavía."
                        : `Mientras no existan, se ignoran: ${nuevos.map((t) => t.cabecera).join(", ")}. Pida a quien configura las deducciones que las cree (Tipos de deducción → Nuevo tipo o Importar tipos) y vuelva a subir el archivo.`}
                    </p>
                  </div>
                  {montosDelPeriodo?.puedeCrearTipos && (() => {
                    const fila = (t: ColumnaNueva, i: number) => {
                      const ayuda = CATEGORIAS.find((c) => c.valor === t.tipo)?.ayuda;
                      const eleccion = t.crear ? "crear" : t.equivalente ? `tipo:${t.equivalente}` : "nada";
                      return (
                        <li key={t.cabecera} className="space-y-1.5 px-3 py-2" data-columna={t.cabecera}>
                          <div className="grid items-center gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
                            <span className="font-medium text-gray-900">«{t.cabecera}»</span>
                            <select className="input h-8" aria-label={`Qué es «${t.cabecera}»`} value={eleccion}
                              onChange={(e) => {
                                const v = e.target.value;
                                cambiarNuevo(i, v === "crear" ? { crear: true, equivalente: undefined } : v === "nada" ? { crear: false, equivalente: undefined } : { crear: false, equivalente: v.slice(5) });
                              }}>
                              <option value="crear">Crear un tipo nuevo</option>
                              <option value="nada">No importar esta columna</option>
                              {(informe.tiposExistentes ?? []).length > 0 && (
                                <optgroup label="Es un tipo que ya existe">
                                  {(informe.tiposExistentes ?? []).map((x) => <option key={x.codigo} value={`tipo:${x.codigo}`}>{x.etiqueta}</option>)}
                                </optgroup>
                              )}
                            </select>
                          </div>
                          {t.crear && (
                            <div className="grid items-center gap-2 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1.3fr)]">
                              <input className="input h-8" aria-label={`Nombre de «${t.cabecera}»`} value={t.nombre} onChange={(e) => cambiarNuevo(i, { nombre: e.target.value })} />
                              <input className="input h-8 font-mono text-xs uppercase" aria-label={`Código de «${t.cabecera}»`} value={t.codigo} onChange={(e) => cambiarNuevo(i, { codigo: e.target.value.toUpperCase() })} />
                              <select className="input h-8" aria-label={`Categoría de «${t.cabecera}»`} value={t.tipo} onChange={(e) => cambiarNuevo(i, { tipo: e.target.value })}>
                                {CATEGORIAS.map((c) => <option key={c.valor} value={c.valor}>{c.etiqueta}</option>)}
                              </select>
                            </div>
                          )}
                          <p className="text-xs text-gray-500">
                            {t.conMontos} monto(s) en el archivo.{t.motivo && <span className="text-amber-800"> {t.motivo}</span>}
                            {t.crear && ayuda && <> {ayuda}</>}
                            {!t.crear && t.equivalente && <> Sus montos se importarán en ese tipo, ahora y en los próximos archivos.</>}
                          </p>
                        </li>
                      );
                    };
                    // Sueldos, días, totales y lo de ley: aparte, para que no estorben.
                    const conIndice = nuevos.map((t, i) => [t, i] as const);
                    const principales = conIndice.filter(([t]) => !t.motivo || t.crear || t.equivalente);
                    const apartadas = conIndice.filter(([t]) => t.motivo && !t.crear && !t.equivalente);
                    return (
                      <>
                        {principales.length > 0 && (
                          <ul className="divide-y divide-blue-100 rounded-md border border-blue-100 bg-white">
                            {principales.map(([t, i]) => fila(t, i))}
                          </ul>
                        )}
                        {apartadas.length > 0 && (
                          <details className="rounded-md border border-blue-100 bg-white" data-columnas-apartadas>
                            <summary className="cursor-pointer px-3 py-2 text-xs text-gray-700">
                              {apartadas.length === 1 ? "1 columna más no parece un descuento y se ignora" : `${apartadas.length} columnas más no parecen descuentos y se ignoran`}: {apartadas.map(([t]) => t.cabecera).join(", ")}
                            </summary>
                            <ul className="divide-y divide-blue-100 border-t border-blue-100">{apartadas.map(([t, i]) => fila(t, i))}</ul>
                          </details>
                        )}
                        {(porCrear > 0 || porAsignar > 0) && (
                          <div className="flex justify-end">
                            <button type="button" className="btn btn-primary" disabled={cargando} onClick={() => void resolverColumnasYRevisar()}>
                              {cargando
                                ? "Guardando…"
                                : `${[porCrear ? `Crear ${porCrear} tipo(s)` : "", porAsignar ? `asignar ${porAsignar} columna(s)` : ""].filter(Boolean).join(" y ").replace(/^a/, "A")} y volver a revisar`}
                            </button>
                          </div>
                        )}
                      </>
                    );
                  })()}
                </div>
              )}

              {informe.columnasDesconocidas.length > 0 && !(porPeriodo && nuevos.length > 0) && (
                <div className="px-4 py-3 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-900">
                  <p className="font-medium">Columnas que no se reconocen y se ignorarán:</p>
                  <p className="mt-1">{informe.columnasDesconocidas.join(", ")}</p>
                  <p className="mt-1 text-xs">
                    Si esperaba que alguna se aplicara, revise que su nombre coincida con el de la plantilla.
                  </p>
                </div>
              )}

              {errores.length > 0 && (
                <ListaIncidencias
                  titulo={`${errores.length} error(es) que impiden aplicar el archivo`}
                  incidencias={errores}
                  tono="rojo"
                />
              )}

              {avisos.length > 0 && (
                <ListaIncidencias
                  titulo={`${avisos.length} advertencia(s), no bloquean la importación`}
                  incidencias={avisos}
                  tono="ambar"
                />
              )}

              {porPeriodo && (informe.totalesColumnas?.length ?? 0) > 0 && <TotalesDeControl totales={informe.totalesColumnas!} />}

              {informe.filas.length > 0 && (
                <div>
                  <h3 className="text-sm font-medium text-gray-700 mb-2">Detalle por fila</h3>
                  <div className="panel max-h-72 overflow-auto" data-detalle-filas>
                    <table className="table-base">
                      <thead className="sticky top-0">
                        <tr>
                          <th className="w-16">Línea</th>
                          <th className="w-28">Acción</th>
                          <th>Registro</th>
                          <th>Cambios</th>
                        </tr>
                      </thead>
                      <tbody>
                        {informe.filas.map((fila, i) => (
                          <tr key={`${fila.hoja ?? ""}-${fila.linea}-${i}`}>
                            <td className="font-mono text-xs text-gray-500">
                              {/* En el libro por grupo las líneas se repiten entre hojas: la hoja va encima. */}
                              {fila.hoja && <span className="block font-sans text-[11px] text-gray-500">{fila.hoja}</span>}
                              {fila.linea}
                            </td>
                            <td>
                              <EtiquetaAccion accion={fila.accion} porPeriodo={porPeriodo} />
                            </td>
                            <td className="text-gray-800">{fila.referencia}</td>
                            <td className="text-xs text-gray-500">
                              {fila.cambios?.join("; ") || "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ─── PASO 3 ─────────────────────────────────────────────────── */}
          {paso === "hecho" && resultado && (
            <div className="py-6 text-center space-y-3">
              <h3 className="text-lg font-semibold text-gray-900">Importación aplicada</h3>
              <p className="text-sm text-gray-600">
                {resultado.mensaje ?? `${resultado.creados} registro(s) creado(s) y ${resultado.actualizados} actualizado(s).`}
              </p>
              <p className="text-xs text-gray-500">
                La operación quedó registrada en la auditoría del sistema.
              </p>
            </div>
          )}
        </div>

        {/* Pie */}
        <div className="px-6 py-4 border-t border-gray-100 flex flex-wrap justify-end gap-3 shrink-0">
          {paso === "revisar" && (
            <>
              <button
                onClick={reiniciar}
                disabled={cargando}
                className="btn btn-ghost"
              >
                Elegir otro archivo
              </button>
              <button
                onClick={confirmar}
                disabled={cargando || !informe?.aplicable || tiposPendientes}
                className="btn btn-primary"
              >
                {cargando
                  ? "Aplicando…"
                  : tiposPendientes
                    ? "Primero resuelva las columnas nuevas"
                  : informe?.aplicable
                    ? `Aplicar ${(informe.totalCrear + informe.totalActualizar).toLocaleString("es-HN")} cambio(s)`
                    : informe && informe.totalErrores === 0 ? "No hay cambios que aplicar" : "Corrija los errores para continuar"}
              </button>
            </>
          )}
          {paso === "hecho" && (
            <>
              <button
                onClick={reiniciar}
                className="btn btn-ghost"
              >
                Importar otro archivo
              </button>
              <button
                onClick={onCerrar}
                className="btn btn-primary"
              >
                Cerrar
              </button>
            </>
          )}
          {paso === "subir" && (
            <button onClick={onCerrar} className="btn btn-ghost">
              {/* Con comisiones, aplicar ocurre dentro de la ventana: cerrar no deshace nada. */}
              {enComisiones ? "Cerrar" : "Cancelar"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

const TONOS = {
  verde: "bg-green-50 border-green-200 text-green-900",
  azul: "bg-blue-50 border-blue-200 text-blue-900",
  gris: "bg-gray-50 border-gray-200 text-gray-700",
  rojo: "bg-red-50 border-red-200 text-red-900",
  ambar: "bg-amber-50 border-amber-200 text-amber-900",
} as const;

function EtiquetaAccion({ accion, porPeriodo }: { accion: string; porPeriodo?: boolean }) {
  const texto: Record<string, { etiqueta: string; tono: "ok" | "marca" | "neutro" }> = {
    CREAR: { etiqueta: porPeriodo ? "Nuevo" : "Alta", tono: "ok" },
    ACTUALIZAR: { etiqueta: porPeriodo ? "Cambia" : "Actualizar", tono: "marca" },
    OMITIR: { etiqueta: "Omitir", tono: "neutro" },
    QUITAR: { etiqueta: "Se quita", tono: "neutro" },
  };
  const t = texto[accion];
  return <EstadoBadge valor={accion} etiqueta={t?.etiqueta ?? accion} tono={t?.tono ?? "neutro"} />;
}

function ListaIncidencias({
  titulo,
  incidencias,
  tono,
}: {
  titulo: string;
  incidencias: Array<{ linea: number; columna?: string; mensaje: string; hoja?: string }>;
  tono: "rojo" | "ambar";
}) {
  // Se muestran las primeras y se resume el resto: una lista de 400 errores no
  // se lee, y lo que hace falta es identificar el patrón para corregir el archivo.
  const VISIBLES = 30;
  return (
    <div className={`px-4 py-3 rounded-lg border text-sm ${TONOS[tono]}`}>
      <p className="font-medium mb-2">{titulo}</p>
      <ul className="space-y-1 max-h-52 overflow-y-auto">
        {incidencias.slice(0, VISIBLES).map((inc, i) => (
          <li key={`${inc.hoja ?? ""}-${inc.linea}-${i}`} className="text-xs">
            <span className="font-mono opacity-70">{inc.hoja ? `${inc.hoja}, línea ${inc.linea}` : `Línea ${inc.linea}`}</span>
            {inc.columna && <span className="font-medium">, {inc.columna}</span>}
            <span>: {inc.mensaje}</span>
          </li>
        ))}
      </ul>
      {incidencias.length > VISIBLES && (
        <p className="text-xs mt-2 opacity-70">
          … y {incidencias.length - VISIBLES} más. Corrija estas primero: suelen repetir el mismo patrón.
        </p>
      )}
    </div>
  );
}

const personas = (n: number) => (n === 1 ? "1 persona" : `${n} personas`);

/**
 * El archivo se descargó para otra quincena que la elegida: de cuál es, a cuál se aplica y si
 * se toman sus días trabajados y sus horas extra. Cambiar algo vuelve a revisar el archivo.
 */
function DeOtroPeriodo({ otro, cargando, onCambio }: {
  otro: ArchivoOtroPeriodo;
  cargando: boolean;
  onCambio: (c: Partial<{ destino: DestinoArchivo; conPropios: boolean }>) => void;
}) {
  const { dias, horas, base } = otro.propios;
  const trae = [dias && `días trabajados distintos de ${personas(dias)}`, horas && `horas extra de ${personas(horas)}`, base && `base del RAP de ${personas(base)}`].filter(Boolean);
  const paraElegido = otro.destino === "ELEGIDO";
  return (
    <div className="space-y-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-950" data-otro-periodo={otro.destino} aria-busy={cargando}>
      <div>
        <p className="font-medium">Este Excel es {otro.delArchivo}{otro.porGrupo ? "" : `, y se va a aplicar ${otro.elegido}`}</p>
        <p className="mt-0.5 text-xs text-blue-900">
          {paraElegido
            ? "Sirve de base: entran los montos que se escribieron en el archivo. Lo de cada planilla y las cuotas de préstamos se cobran con lo que toca ahora, y lo de la quincena del archivo no cambia."
            : "Se está aplicando a su propia quincena. Si lo quiere usar de base para la que eligió, cámbielo aquí."}
        </p>
      </div>
      {otro.porGrupo && (
        <fieldset className="divide-y divide-blue-100 rounded-md border border-blue-100 bg-white">
          <legend className="sr-only">A qué período se aplica</legend>
          {([
            ["ELEGIDO", `Usarlo para ${otro.elegido.replace(/^al /, "el ").replace(/^a /, "")}`, "destino"],
            ["SUYO", "Aplicarlo a su propio período", "suyo"],
          ] as const).map(([valor, etiqueta, campo]) => (
            <label key={valor} className="flex min-h-11 cursor-pointer items-start gap-2.5 px-3 py-2 text-gray-900 hover:bg-gray-50">
              <input type="radio" name="otro-periodo-destino" className="mt-0.5 h-4 w-4 shrink-0" checked={otro.destino === valor} disabled={cargando}
                onChange={() => onCambio({ destino: valor })} />
              <span className="min-w-0 flex-1">
                {etiqueta}
                <span className="block text-xs text-gray-500">{otro.hojas.map((h) => `Hoja ${h.hoja}, ${h[campo]}`).join("; ")}.</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {paraElegido && trae.length > 0 && (
        <label className="flex cursor-pointer items-start gap-2.5 text-gray-900" data-propios>
          <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0" checked={otro.conPropios} disabled={cargando} onChange={(e) => onCambio({ conPropios: e.target.checked })} />
          <span className="min-w-0 flex-1">
            Tomar también {trae.join(" y ")}
            <span className="block text-xs text-gray-600">
              Márquelo sólo si ya los corrigió en el Excel para el período nuevo. Sin marcar, no se copian: suelen ser de la quincena del archivo.
            </span>
          </span>
        </label>
      )}
    </div>
  );
}

/**
 * Lo que suma cada columna del archivo, para cuadrarlo contra la hoja de donde salió antes
 * de aplicar: un monto de más o una fila que no se leyó se ven en el total.
 */
function TotalesDeControl({ totales }: { totales: TotalColumna[] }) {
  const conHoja = totales.some((t) => t.hoja);
  const conArchivo = totales.some((t) => t.delArchivo !== null);
  return (
    <div data-totales-control>
      <h3 className="text-sm font-medium text-gray-700">Totales de control</h3>
      <p className="mb-2 text-xs text-gray-500">
        Lo que suma cada columna en las filas de empleados, tal como viene en el archivo. Compárelo con la hoja original antes de aplicar.
        {conArchivo && " Si el archivo trae una fila de totales, se compara sola."}
      </p>
      <div className="panel overflow-auto">
        <table className="table-base">
          <thead>
            <tr>
              {conHoja && <th>Hoja</th>}
              <th>Columna</th>
              <th className="text-right">Personas</th>
              <th className="text-right">Total (L)</th>
              {conArchivo && <th className="text-right">Fila de totales del archivo</th>}
            </tr>
          </thead>
          <tbody>
            {totales.map((t) => (
              <tr key={`${t.hoja ?? ""}|${t.cabecera}`} data-total-columna={t.cabecera}>
                {conHoja && <td className="text-gray-600">{t.hoja}</td>}
                <td>
                  <span className="text-gray-900">{t.cabecera}</span>
                  {t.tipo !== t.cabecera && <span className="block text-xs text-gray-500">{t.tipo}</span>}
                </td>
                <td className="text-right tabular-nums">{t.personas}</td>
                <td className="text-right font-medium tabular-nums">{formatMonto(t.total)}</td>
                {conArchivo && (
                  <td className="text-right tabular-nums" data-cuadra={t.cuadra === null ? "sin-fila" : t.cuadra ? "si" : "no"}>
                    {t.delArchivo === null
                      ? <span className="text-gray-400">–</span>
                      : t.cuadra
                        ? <span className="text-emerald-800">{formatMonto(t.delArchivo)} <span className="text-xs">cuadra</span></span>
                        : <span className="font-medium text-amber-800">{formatMonto(t.delArchivo)} <span className="text-xs">no cuadra</span></span>}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
