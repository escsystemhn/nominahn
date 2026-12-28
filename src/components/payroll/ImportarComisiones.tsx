"use client";

/**
 * Llenar una planilla de comisiones con la plantilla: descargarla, subirla llena, revisar
 * lo que se leyó y aplicarlo. Sólo en borrador; aplicar reemplaza todas las líneas.
 *
 * Vive en la planilla y, `embebido`, en Deducciones → Importar al elegir «Comisiones» (pedido de
 * Edbin, 2026-12-28: importarla donde se importan las deducciones ordinarias).
 */

import Link from "next/link";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAvisos } from "@/components/ui/Avisos";
import { formatCurrency } from "@/lib/utils";

interface Incidencia { linea: number; columna?: string; severidad: "ERROR" | "AVISO"; mensaje: string }
interface ColumnaLeida { cabecera: string; tipo: string; codigo: string; por: "NOMBRE" | "PARECIDO" | "RECORDADA" }
interface Linea {
  linea: number; codigo: string; nombre: string; comision: string; isr: string; rap?: string;
  deducciones: Array<{ nombre: string; monto: string }>; totalDeducciones: string; neto: string;
}
interface Revision {
  loteId: string | null;
  archivo: string;
  lineas: Linea[];
  incidencias: Incidencia[];
  columnasLeidas: ColumnaLeida[];
  columnasDesconocidas: string[];
  tipos: Array<{ codigo: string; nombre: string }>;
  filasTotales: number;
  sinMontos: number;
  /** Vienen con montos pero sin la marca «Gana comisiones» en su ficha. */
  sinMarca?: Array<{ empleadoId: string; codigo: string; nombre: string }>;
  /** `empleados.editar`: puede marcarlos desde aquí. */
  puedeMarcar?: boolean;
  totales: { comisiones: string; deducciones: string; neto: string };
  errores: number;
}

const POR: Record<ColumnaLeida["por"], string> = { NOMBRE: "por su nombre", PARECIDO: "por parecido", RECORDADA: "recordada" };

export default function ImportarComisiones({ planillaId, conLineas, puedeAsignar = false, marcados, unidad, embebido = false }: {
  planillaId: string;
  conLineas: boolean;
  /** `deducciones.configurar`: puede decir a qué tipo va una columna que no se reconoce (queda recordada). */
  puedeAsignar?: boolean;
  /** Cuántos de la unidad están marcados «Gana comisiones»: con cero, la plantilla sale vacía. */
  marcados?: number;
  /** El nombre de la unidad de la planilla, para el aviso. */
  unidad?: string;
  /** Dentro de otra ventana (Deducciones → Importar): sin marco ni título, y al aplicar ofrece abrir la planilla. */
  embebido?: boolean;
}) {
  const router = useRouter();
  const { avisar } = useAvisos();
  const input = useRef<HTMLInputElement>(null);
  const [archivo, setArchivo] = useState<File | null>(null);
  const [revision, setRevision] = useState<Revision | null>(null);
  const [ocupado, setOcupado] = useState<"revisar" | "aplicar" | "asignar" | "marcar" | null>(null);
  /** Columna desconocida → código del tipo elegido. */
  const [asignadas, setAsignadas] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  /** Embebido: lo que quedó al aplicar, con el enlace a la planilla. */
  const [aplicado, setAplicado] = useState<{ empleados: number; totalNeto: string } | null>(null);

  function otroArchivo() {
    setRevision(null);
    setArchivo(null);
    setAsignadas({});
    setError(null);
    if (input.current) input.current.value = "";
  }

  async function revisar() {
    if (!archivo) return;
    setOcupado("revisar");
    setError(null);
    setAplicado(null);
    try {
      const form = new FormData();
      form.append("archivo", archivo);
      const r = await fetch(`/api/planillas/${planillaId}/comisiones`, { method: "POST", body: form });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "No se pudo leer el archivo.");
      setRevision(d as Revision);
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo leer el archivo.");
    } finally {
      setOcupado(null);
    }
  }

  // Recuerda a qué tipo va cada columna (la misma lista que usa la importación de montos del
  // período) y vuelve a revisar el mismo archivo.
  async function asignarYRevisar() {
    const agregar = Object.entries(asignadas).filter(([, codigo]) => codigo).map(([cabecera, codigo]) => ({ cabecera, codigo }));
    if (agregar.length === 0) return;
    setOcupado("asignar");
    setError(null);
    try {
      const r = await fetch("/api/deducciones/columnas", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agregar }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "No se pudieron recordar las columnas.");
      setAsignadas({});
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudieron recordar las columnas.");
      setOcupado(null);
      return;
    }
    await revisar();
  }

  // Marca «Gana comisiones» a los que la revisión encontró sin la marca y vuelve a revisar el mismo archivo.
  async function marcarYRevisar() {
    const ids = revision?.sinMarca?.map((e) => e.empleadoId) ?? [];
    if (ids.length === 0) return;
    setOcupado("marcar");
    setError(null);
    try {
      const r = await fetch(`/api/planillas/${planillaId}/comisiones/marcar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ empleadoIds: ids }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "No se pudieron marcar.");
      avisar.exito(ids.length === 1 ? "Quedó marcado «Gana comisiones»." : `${ids.length} empleados quedaron marcados «Gana comisiones».`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudieron marcar.");
      setOcupado(null);
      return;
    }
    await revisar();
    router.refresh();
  }

  async function aplicar() {
    if (!revision?.loteId) return;
    setOcupado("aplicar");
    setError(null);
    try {
      const r = await fetch(`/api/planillas/${planillaId}/comisiones/confirmar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ loteId: revision.loteId }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "No se pudo aplicar.");
      avisar.exito(`Planilla llena: ${d.empleados} ${d.empleados === 1 ? "empleado" : "empleados"}, neto ${formatCurrency(d.totalNeto)}.`);
      otroArchivo();
      if (embebido) setAplicado({ empleados: d.empleados, totalNeto: d.totalNeto });
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo aplicar.");
    } finally {
      setOcupado(null);
    }
  }

  const errores = revision?.incidencias.filter((i) => i.severidad === "ERROR") ?? [];
  const avisos = revision?.incidencias.filter((i) => i.severidad === "AVISO") ?? [];
  const conRap = revision?.lineas.some((l) => Number(l.rap)) ?? false;
  const donde = (i: Incidencia) => [i.linea > 0 ? `Fila ${i.linea}` : null, i.columna ? `«${i.columna}»` : null].filter(Boolean).join(", ");

  return (
    <section
      className={embebido ? "space-y-4" : "panel space-y-4 p-5"}
      aria-labelledby={embebido ? undefined : "importar-comisiones"}
      aria-label={embebido ? "Archivo de la planilla de comisiones" : undefined}
      data-importar-comisiones
    >
      {embebido ? (
        <div className="space-y-2 text-sm text-gray-600">
          <p>
            Suba el formato de comisiones (Deducciones → Exportar → «Formato de comisiones»), la plantilla de esta planilla o la hoja del
            ERP de ventas: se reconocen los encabezados de siempre y, si no trae código, cada fila se busca por el nombre. Antes de aplicar
            verá cada línea y los totales.
            {conLineas && <span className="font-medium text-gray-800"> Esta planilla ya tiene líneas: aplicar las reemplaza todas.</span>}
          </p>
          <a href={`/api/planillas/${planillaId}/comisiones`} className="inline-flex font-medium text-blue-700 hover:text-blue-900" data-descargar-plantilla>
            Descargar la plantilla de esta planilla, con sus vendedores y montos
          </a>
        </div>
      ) : (
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-2xl">
          <h2 id="importar-comisiones" className="text-base font-semibold text-gray-900">Llenar con la plantilla</h2>
          <p className="mt-1 text-sm text-gray-600">
            La plantilla trae a los de la sucursal marcados «Gana comisiones» en su ficha, con una columna para la comisión, el ISR y el RAP
            retenidos y cada deducción. Llénela
            con lo que calculó el ERP de ventas (o pegue su planilla: se reconocen los encabezados de siempre y, si no trae código, cada fila
            se busca por el nombre) y súbala.
            {conLineas && " Aplicar reemplaza todas las líneas de esta planilla."}
          </p>
        </div>
        <a href={`/api/planillas/${planillaId}/comisiones`} className="btn btn-secondary" data-descargar-plantilla>Descargar plantilla</a>
      </div>
      )}

      {aplicado && !revision && (
        <div role="status" className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-900" data-comisiones-aplicadas>
          Planilla de comisiones de {unidad ?? "la sucursal"} llena: {aplicado.empleados} {aplicado.empleados === 1 ? "empleado" : "empleados"}, neto{" "}
          {formatCurrency(aplicado.totalNeto)}.{" "}
          <Link href={`/planillas/${planillaId}`} className="font-medium underline">Abrir la planilla</Link> para revisarla y confirmarla.
        </div>
      )}

      {marcados === 0 && !conLineas && (
        <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" data-sin-marcados>
          Nadie de {unidad ?? "esta sucursal"} está marcado «Gana comisiones»: la plantilla saldrá sin empleados. Márquelos en su ficha
          (Empleados → Editar → Datos laborales) o suba el archivo del ERP: si trae a alguien sin la marca, aquí mismo podrá marcarlo.
        </div>
      )}

      {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}

      {!revision && (
        <div className="flex flex-wrap items-center gap-3">
          <label className="sr-only" htmlFor="archivo-comisiones">Archivo de comisiones</label>
          <input
            id="archivo-comisiones"
            ref={input}
            type="file"
            accept=".xlsx,.csv"
            onChange={(e) => setArchivo(e.target.files?.[0] ?? null)}
            className="block text-sm text-gray-700 file:mr-3 file:rounded-md file:border-0 file:bg-blue-50 file:px-3 file:py-2 file:text-sm file:font-medium file:text-blue-700 hover:file:bg-blue-100"
          />
          <button type="button" onClick={revisar} disabled={!archivo || ocupado !== null} className="btn btn-primary">
            {ocupado === "revisar" ? "Revisando…" : "Revisar archivo"}
          </button>
        </div>
      )}

      {revision && (
        <div className="space-y-4" data-revision-comisiones>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {([
              ["Empleados", String(revision.lineas.length)],
              ["Comisiones", formatCurrency(revision.totales.comisiones)],
              ["Deducciones", formatCurrency(revision.totales.deducciones)],
              ["Neto a pagar", formatCurrency(revision.totales.neto)],
            ] as const).map(([k, v]) => (
              <div key={k} className="rounded-lg border border-gray-200 px-3 py-2">
                <dt className="text-xs text-gray-500">{k}</dt>
                <dd className="text-sm font-semibold text-gray-900">{v}</dd>
              </div>
            ))}
          </dl>
          <p className="text-xs text-gray-500">
            De {revision.archivo}.
            {revision.sinMontos > 0 && ` ${revision.sinMontos} ${revision.sinMontos === 1 ? "fila sin montos no entra" : "filas sin montos no entran"}.`}
            {revision.filasTotales > 0 && ` ${revision.filasTotales === 1 ? "Una fila de totales se omitió" : `${revision.filasTotales} filas de totales se omitieron`}.`}
          </p>

          {errores.length > 0 && (
            <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800" data-errores-comisiones>
              <p className="font-semibold">
                {errores.length === 1 ? "Un error" : `${errores.length} errores`}: corrija el archivo y vuelva a subirlo. No se aplicó nada.
              </p>
              <ul className="mt-1 max-h-48 list-disc space-y-0.5 overflow-y-auto pl-5">
                {errores.map((i, k) => <li key={k}>{donde(i) && <span className="font-medium">{donde(i)}: </span>}{i.mensaje}</li>)}
              </ul>
            </div>
          )}

          {(revision.sinMarca?.length ?? 0) > 0 && revision.puedeMarcar && (
            <div className="space-y-2 rounded-lg border border-gray-200 p-3 text-sm" data-marcar-comisiones>
              <p className="font-medium text-gray-900">
                {revision.sinMarca!.length === 1 ? "Una persona no está marcada" : `${revision.sinMarca!.length} personas no están marcadas`} «Gana comisiones»
              </p>
              <ul className="list-disc pl-5 text-gray-700">
                {revision.sinMarca!.map((e) => <li key={e.empleadoId}>{e.codigo} {e.nombre}</li>)}
              </ul>
              <p className="text-xs text-gray-500">
                Si venden, márquelas: queda en su ficha para los próximos meses. Si alguna no debe cobrar comisiones, quite su fila del archivo.
              </p>
              <button type="button" onClick={marcarYRevisar} className="btn btn-secondary" disabled={ocupado !== null || !archivo}>
                {ocupado === "marcar" ? "Marcando…" : "Marcar «Gana comisiones» y revisar otra vez"}
              </button>
            </div>
          )}

          {revision.columnasDesconocidas.length > 0 && puedeAsignar && (
            <div className="space-y-2 rounded-lg border border-gray-200 p-3 text-sm" data-asignar-columnas>
              <p className="font-medium text-gray-900">¿A qué tipo de deducción va cada columna?</p>
              <p className="text-xs text-gray-500">
                Se recuerda para los próximos archivos, también los de montos del período. Si es un tipo que no existe, créelo en
                Deducciones → Tipos de deducción.
              </p>
              <ul className="space-y-1.5">
                {revision.columnasDesconocidas.map((c) => (
                  <li key={c} className="flex flex-wrap items-center gap-2">
                    <span className="min-w-[9rem] font-medium text-gray-800">«{c}»</span>
                    <span aria-hidden="true" className="text-gray-400">→</span>
                    <select aria-label={`Tipo de la columna ${c}`} value={asignadas[c] ?? ""} className="input w-auto"
                      onChange={(e) => setAsignadas((a) => ({ ...a, [c]: e.target.value }))}>
                      <option value="">Elegir tipo…</option>
                      {revision.tipos.map((t) => <option key={t.codigo} value={t.codigo}>{t.nombre}</option>)}
                    </select>
                  </li>
                ))}
              </ul>
              <button type="button" onClick={asignarYRevisar} className="btn btn-secondary"
                disabled={ocupado !== null || !archivo || !revision.columnasDesconocidas.every((c) => asignadas[c])}>
                {ocupado === "asignar" ? "Revisando…" : "Recordar y revisar otra vez"}
              </button>
            </div>
          )}

          {avisos.length > 0 && (
            <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" data-avisos-comisiones>
              <p className="font-semibold">Para revisar</p>
              <ul className="mt-1 max-h-48 list-disc space-y-0.5 overflow-y-auto pl-5">
                {avisos.map((i, k) => <li key={k}>{donde(i) && <span className="font-medium">{donde(i)}: </span>}{i.mensaje}</li>)}
              </ul>
            </div>
          )}

          {revision.columnasLeidas.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer font-medium text-gray-700">Cómo se leyó cada columna ({revision.columnasLeidas.length})</summary>
              <ul className="mt-2 grid gap-1 sm:grid-cols-2">
                {revision.columnasLeidas.map((c) => (
                  <li key={c.cabecera} className="text-gray-700">
                    «{c.cabecera}» → {c.tipo} <span className="text-xs text-gray-500">({POR[c.por]})</span>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {revision.lineas.length > 0 && (
            <div className="max-h-96 overflow-auto rounded-lg border border-gray-200">
              <table className="table-base text-xs">
                <thead>
                  <tr>
                    <th>Fila</th>
                    <th>Empleado</th>
                    <th className="num">Comisión</th>
                    <th className="num">ISR</th>
                    {conRap && <th className="num">RAP</th>}
                    <th>Deducciones</th>
                    <th className="num">Total ded.</th>
                    <th className="num">Neto</th>
                  </tr>
                </thead>
                <tbody>
                  {revision.lineas.map((l) => (
                    <tr key={l.linea} data-linea-comision>
                      <td className="text-gray-500">{l.linea}</td>
                      <td><span className="font-mono text-gray-500">{l.codigo}</span> {l.nombre}</td>
                      <td className="num whitespace-nowrap">{formatCurrency(l.comision)}</td>
                      <td className="num whitespace-nowrap">{Number(l.isr) ? formatCurrency(l.isr) : "–"}</td>
                      {conRap && <td className="num whitespace-nowrap">{Number(l.rap) ? formatCurrency(l.rap!) : "–"}</td>}
                      <td className="text-gray-600">{l.deducciones.map((d) => `${d.nombre} ${formatCurrency(d.monto)}`).join(" · ") || "–"}</td>
                      <td className="num whitespace-nowrap">{formatCurrency(l.totalDeducciones)}</td>
                      <td className="num whitespace-nowrap font-medium text-gray-900">{formatCurrency(l.neto)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="flex flex-wrap gap-3">
            <button type="button" onClick={otroArchivo} disabled={ocupado !== null} className="btn btn-secondary">Elegir otro archivo</button>
            {revision.loteId && (
              <button type="button" onClick={aplicar} disabled={ocupado !== null} className="btn btn-primary" data-aplicar-comisiones>
                {ocupado === "aplicar" ? "Aplicando…" : conLineas ? "Reemplazar las líneas" : "Aplicar a la planilla"}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
