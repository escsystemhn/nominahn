"use client";

/**
 * «Corregir a un empleado» (pedido de Edbin, 2026-12-19): se elige a la persona y, dentro
 * del sistema, se le cambia una deducción o se le deja en cero, sin volver a subir la
 * plantilla. También sus días trabajados y sus horas extra del período.
 *
 * Se abre desde Deducciones (con cualquier período) o desde una planilla en borrador (con
 * esa planilla; al guardar, se recalcula). Qué se puede y qué no lo decide el servidor:
 * `lib/payroll/correccion-empleado-bd.ts`.
 */

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useRouter } from "next/navigation";
import CampoEmpleado, { useEmpleadoElegido } from "@/components/employees/CampoEmpleado";
import { useAvisos } from "@/components/ui/Avisos";
import { leerMonto } from "@/lib/formato/monto-texto";
import type { FichaCorreccion, LineaCorreccion, PeriodoElegible, RenglonCorreccion } from "@/lib/payroll/correccion-empleado-bd";
import type { ClaveRecargo } from "@/lib/payroll/horas-extra-periodo";
import { cn, formatCurrency } from "@/lib/utils";

interface Resultado {
  cambios: Array<{ referencia: string; antes: string; despues: string }>;
  antes: LineaCorreccion | null;
  ficha: FichaCorreccion;
  recalculo: { ok: true; otros: number } | { ok: false; motivo: string } | null;
}

const numero = (n: number) => String(Number(n.toFixed(2)));
const clavePeriodo = (p: PeriodoElegible) => `${p.tipo}|${p.desde}|${p.hasta}`;
const ESTADO: Record<string, string> = { BORRADOR: "en borrador", CALCULADA: "confirmada", APROBADA: "aprobada", PAGADA: "pagada" };

/** Lo escrito, como número; vacío es cero. `null`: no se entiende. */
function valorDe(texto: string): number | null {
  const r = leerMonto(texto);
  return r.ok ? r.valor ?? 0 : null;
}

export default function CorregirEmpleado({ planillaId, empleadoId, onCerrar }: {
  /** Desde una planilla en borrador: sólo su gente y su período. */
  planillaId?: string;
  /** La persona ya elegida (el botón de su línea). */
  empleadoId?: string;
  onCerrar: () => void;
}) {
  const router = useRouter();
  const { avisar } = useAvisos();
  const [emp, setEmp] = useEmpleadoElegido("correccion", empleadoId);
  const [periodo, setPeriodo] = useState<PeriodoElegible | null>(null);
  const [ficha, setFicha] = useState<FichaCorreccion | null>(null);
  /** Sube para volver a pedir la ficha de la misma persona. */
  const [vuelta, setVuelta] = useState(0);

  const [montos, setMontos] = useState<Record<string, string>>({});
  const [agregados, setAgregados] = useState<string[]>([]);
  const [dias, setDias] = useState("");
  const [horas, setHoras] = useState<Partial<Record<ClaveRecargo, string>>>({});
  const [motivo, setMotivo] = useState("");

  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [campos, setCampos] = useState<Record<string, string>>({});
  const [resultado, setResultado] = useState<Resultado | null>(null);

  const id = emp?.id;
  useEffect(() => {
    if (!id) return;
    let vivo = true;
    void (async () => {
      const q = new URLSearchParams({ empleadoId: id });
      if (planillaId) q.set("planillaId", planillaId);
      else if (periodo) { q.set("tipo", periodo.tipo); q.set("desde", periodo.desde); q.set("hasta", periodo.hasta); }
      try {
        const r = await fetch(`/api/deducciones/corregir?${q}`, { cache: "no-store" });
        const d = await r.json().catch(() => ({}));
        if (!vivo) return;
        if (!r.ok) throw new Error(d.error ?? "No se pudieron cargar los datos de esta persona.");
        const f = d as FichaCorreccion;
        setFicha(f);
        setMontos({});
        setAgregados([]);
        setDias(numero(f.dias.hoy));
        setHoras({});
      } catch (e) {
        if (vivo) { setFicha(null); setError(e instanceof Error ? e.message : "No se pudieron cargar los datos de esta persona."); }
      }
    })();
    return () => { vivo = false; };
  }, [id, planillaId, periodo, vuelta]);

  function limpiar() {
    setFicha(null);
    setError(null);
    setCampos({});
    setResultado(null);
    setMotivo("");
  }

  const cerrado = !ficha || !!ficha.bloqueo;
  const renglones: RenglonCorreccion[] = ficha
    ? [...ficha.renglones, ...agregados.flatMap((t) => {
      const tipo = ficha.otrosTipos.find((x) => x.tipoId === t);
      return tipo ? [{ ...tipo, hoy: "0.00", origen: null, cadaPlanilla: null, cuota: null, saldo: null }] : [];
    })]
    : [];
  const texto = (r: RenglonCorreccion) => montos[r.tipoId] ?? (agregados.includes(r.tipoId) ? "" : r.hoy);
  const cambio = (r: RenglonCorreccion) => valorDe(texto(r)) !== Number(r.hoy);
  const cambiados = renglones.filter(cambio);
  const diasCambian = !!ficha && valorDe(dias) !== ficha.dias.hoy;
  const horasCambian = (ficha?.horas ?? []).filter((h) => horas[h.clave] !== undefined && valorDe(horas[h.clave]!) !== h.hoy);
  const n = cambiados.length + (diasCambian ? 1 : 0) + horasCambian.length;
  const malEscrito = cambiados.some((r) => valorDe(texto(r)) === null) || (diasCambian && valorDe(dias) === null) || horasCambian.some((h) => valorDe(horas[h.clave]!) === null);
  const diferencia = cambiados.reduce((s, r) => s + (valorDe(texto(r)) ?? 0) - Number(r.hoy), 0);
  const libres = ficha?.otrosTipos.filter((t) => !agregados.includes(t.tipoId)) ?? [];

  const escribir = (tipoId: string, v: string) => {
    setMontos((m) => ({ ...m, [tipoId]: v }));
    setCampos((c) => ({ ...c, [tipoId]: "" }));
  };

  async function guardar() {
    if (!ficha || !id) return;
    setEnviando(true);
    setError(null);
    setCampos({});
    try {
      const r = await fetch("/api/deducciones/corregir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          empleadoId: id,
          ...(planillaId ? { planillaId } : { periodo: { tipo: ficha.periodo.tipo, desde: ficha.periodo.desde, hasta: ficha.periodo.hasta } }),
          montos: cambiados.map((x) => ({ tipoId: x.tipoId, antes: x.hoy, nuevo: texto(x) })),
          ...(diasCambian ? { dias: { antes: ficha.dias.hoy, nuevo: valorDe(dias) } } : {}),
          ...(horasCambian.length ? { horas: Object.fromEntries(horasCambian.map((h) => [h.clave, { antes: h.hoy, nuevo: valorDe(horas[h.clave]!) }])) } : {}),
          motivo: motivo.trim() || undefined,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (d.campos) setCampos(d.campos);
        // Algo cambió mientras se revisaba: se vuelve a cargar lo de hoy.
        if (r.status === 409) setVuelta((v) => v + 1);
        throw new Error(d.error ?? "No se pudo guardar la corrección.");
      }
      setResultado(d as Resultado);
      avisar.exito(`Se corrigió a ${ficha.empleado.nombre}.`);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo guardar la corrección.");
    } finally {
      setEnviando(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Corregir a un empleado" data-corregir-empleado>
      <div className="panel flex max-h-[92vh] w-full max-w-3xl flex-col whitespace-normal text-left shadow-xl">
        <div className="flex items-start justify-between gap-4 border-b border-gray-100 px-5 py-4">
          <div>
            <h3 className="text-base font-semibold text-gray-900">Corregir a un empleado</h3>
            <p className="mt-0.5 text-sm font-normal text-gray-600">Cambia lo de una sola persona y sólo en el período elegido. No hace falta volver a subir la plantilla.</p>
          </div>
          <button type="button" onClick={onCerrar} className="px-2 text-2xl leading-none text-gray-500 hover:text-gray-700" aria-label="Cerrar">×</button>
        </div>

        {resultado ? (
          <Guardado r={resultado} />
        ) : (
          <div className="space-y-5 overflow-y-auto px-5 py-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <CampoEmpleado etiqueta="Empleado" para="correccion" parametros={{ planillaId }} valor={emp}
                onCambio={(e) => { limpiar(); setPeriodo(null); setEmp(e); }}
                vacio={planillaId ? "Nadie de esta planilla coincide." : undefined} />
              {ficha && (planillaId ? (
                <div className="text-sm">
                  <span className="font-medium text-gray-800">Período</span>
                  <p className="mt-2 text-gray-900" data-periodo-correccion>{ficha.periodo.etiqueta}</p>
                </div>
              ) : (
                <label className="block text-sm" htmlFor="correccion-periodo">
                  <span className="font-medium text-gray-800">Período</span>
                  <select id="correccion-periodo" className="input mt-1" value={clavePeriodo(ficha.periodo)} disabled={enviando}
                    onChange={(e) => { const p = ficha.periodos.find((x) => clavePeriodo(x) === e.target.value); limpiar(); if (p) setPeriodo(p); }}>
                    {ficha.periodos.map((p) => (
                      <option key={clavePeriodo(p)} value={clavePeriodo(p)}>{p.etiqueta}{p.planilla ? ` (${ESTADO[p.planilla.estado] ?? "con planilla"})` : ""}</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>

            {id && !ficha && !error && <p className="text-sm text-gray-500">Cargando lo que se le descuenta…</p>}
            {!id && <p className="text-sm text-gray-600">Elija a la persona para ver lo que se le descuenta en el período.</p>}

            {ficha?.bloqueo && (
              <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" data-bloqueo>
                <p>{ficha.bloqueo}</p>
                {ficha.periodo.planilla && !planillaId && (
                  <Link href={`/planillas/${ficha.periodo.planilla.id}`} className="mt-1 inline-block font-medium underline underline-offset-2">Abrir la planilla</Link>
                )}
              </div>
            )}

            {ficha && (
              <>
                <section aria-label="Deducciones del período">
                  <div className="hidden gap-3 border-b border-gray-200 pb-1.5 text-xs font-semibold text-gray-600 sm:grid sm:grid-cols-[minmax(0,1fr)_6.5rem_8rem_7rem]" aria-hidden="true">
                    <span>Deducción</span><span className="text-right">Hoy</span><span className="text-right">Debe decir</span><span />
                  </div>
                  {renglones.length === 0 && <p className="py-3 text-sm text-gray-500">No se le descuenta nada en este período, aparte de lo de ley.</p>}
                  <ul className="divide-y divide-gray-100">
                    {renglones.map((r) => (
                      <Renglon key={r.tipoId} r={r} texto={texto(r)} cambia={cambio(r)} error={campos[r.tipoId]} bloqueado={cerrado || enviando} agregado={agregados.includes(r.tipoId)}
                        onTexto={(v) => escribir(r.tipoId, v)}
                        onDeshacer={() => {
                          setAgregados((a) => a.filter((x) => x !== r.tipoId));
                          setMontos((m) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== r.tipoId)));
                          setCampos((c) => ({ ...c, [r.tipoId]: "" }));
                        }} />
                    ))}
                  </ul>
                  {!cerrado && libres.length > 0 && (
                    <label className="mt-2 block text-sm sm:max-w-xs" htmlFor="correccion-agregar">
                      <span className="sr-only">Agregar otra deducción</span>
                      <select id="correccion-agregar" className="input" value="" disabled={enviando} onChange={(e) => { const t = e.target.value; if (t) setAgregados((a) => [...a, t]); }}>
                        <option value="">Agregar otra deducción…</option>
                        {libres.map((t) => <option key={t.tipoId} value={t.tipoId}>{t.nombre}</option>)}
                      </select>
                    </label>
                  )}
                </section>

                <section aria-label="Días trabajados y horas extra">
                  <h4 className="text-sm font-semibold text-gray-900">Días trabajados y horas extra</h4>
                  <div className="mt-2 grid grid-cols-[repeat(2,minmax(0,1fr))] gap-3 sm:grid-cols-5">
                    <Cantidad etiqueta="Días" nota={`de ${numero(ficha.dias.maximo)}`} valor={dias} cambia={diasCambian} error={campos.dias} bloqueado={cerrado || enviando}
                      onValor={(v) => { setDias(v); setCampos((c) => ({ ...c, dias: "" })); }} clave="dias" />
                    {ficha.horas.map((h) => (
                      <Cantidad key={h.clave} clave={`horas-${h.clave}`} etiqueta={`Horas ${h.porcentaje} %`} nota={h.reloj !== h.hoy ? `reloj: ${numero(h.reloj)}` : undefined}
                        valor={horas[h.clave] ?? numero(h.hoy)} cambia={horasCambian.includes(h)} error={campos[`horas-${h.clave}`]} bloqueado={cerrado || enviando}
                        onValor={(v) => { setHoras((x) => ({ ...x, [h.clave]: v })); setCampos((c) => ({ ...c, [`horas-${h.clave}`]: "" })); }} />
                    ))}
                  </div>
                </section>

                <DeLey linea={ficha.linea} />

                {!cerrado && (
                  <label className="block text-sm" htmlFor="correccion-motivo">
                    <span className="font-medium text-gray-800">Motivo <span className="font-normal text-gray-500">(opcional, queda en la auditoría)</span></span>
                    <input id="correccion-motivo" className="input mt-1" value={motivo} maxLength={300} onChange={(e) => setMotivo(e.target.value)} placeholder="Ej: la plantilla traía el monto de otra persona" />
                  </label>
                )}
              </>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-gray-100 px-5 py-3">
          {error && <p className="mr-auto max-w-md text-sm text-red-700" role="alert">{error}</p>}
          {!error && !resultado && n > 0 && (
            <p className="mr-auto text-sm text-gray-700" data-resumen-correccion>
              {malEscrito ? "Hay un valor que no se entiende: escriba sólo el número." : (
                <>
                  {n === 1 ? "1 cambio" : `${n} cambios`}
                  {cambiados.length > 0 && diferencia !== 0 && <>: se le descuenta <span className="font-semibold">{formatCurrency(Math.abs(diferencia))}</span> {diferencia < 0 ? "menos" : "más"}</>}
                </>
              )}
            </p>
          )}
          {resultado ? (
            <>
              <button type="button" className="btn btn-ghost" onClick={() => { limpiar(); setPeriodo(null); setEmp(null); }}>Corregir a otra persona</button>
              <button type="button" className="btn btn-primary" onClick={onCerrar}>Listo</button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn-ghost" onClick={onCerrar}>{cerrado ? "Cerrar" : "Cancelar"}</button>
              {!cerrado && (
                <button type="button" className="btn btn-primary" disabled={enviando || n === 0 || malEscrito} onClick={() => void guardar()}>
                  {enviando ? "Guardando…" : ficha?.periodo.planilla ? "Guardar y recalcular" : "Guardar"}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** De dónde sale lo de hoy, para reconocer el error. */
function deDonde(r: RenglonCorreccion): string {
  const cuota = r.cuota && `${formatCurrency(r.cuota)} es la cuota${r.saldo ? `, debe ${formatCurrency(r.saldo)}` : ""}`;
  const partes = [
    r.origen === "ARCHIVO" && "De la plantilla, sólo este período",
    r.origen === "CORREGIDO" && "Corregido a mano, sólo este período",
    r.origen === "FIJA" && "Se cobra en cada planilla",
    cuota,
  ].filter(Boolean);
  return partes.join(". ");
}

/** Qué pasa después con lo que se está cambiando: un monto del período no es para siempre. */
function efecto(r: RenglonCorreccion, nuevo: number | null): string | null {
  if (nuevo === null) return null;
  if (r.cuota && nuevo < Number(r.cuota)) {
    return nuevo === 0
      ? `La cuota no se cobra en este período${r.saldo ? " y queda pendiente en el saldo" : ""}.`
      : `Se cobran ${formatCurrency(nuevo)} en lugar de la cuota${r.saldo ? "; el resto queda pendiente en el saldo" : ""}.`;
  }
  if (r.cadaPlanilla) return `En el siguiente período vuelve a ${formatCurrency(r.cadaPlanilla)}.`;
  return nuevo === 0 ? "No se le descuenta en este período." : null;
}

function Renglon({ r, texto, cambia, error, bloqueado, agregado, onTexto, onDeshacer }: {
  r: RenglonCorreccion; texto: string; cambia: boolean; error?: string; bloqueado: boolean; agregado: boolean;
  onTexto: (v: string) => void; onDeshacer: () => void;
}) {
  const nuevo = valorDe(texto);
  const nota = cambia ? efecto(r, nuevo) : null;
  const origen = deDonde(r);
  return (
    <li className={cn("grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2 sm:grid-cols-[minmax(0,1fr)_6.5rem_8rem_7rem]", cambia && "-mx-2 rounded-md bg-blue-50 px-2")} data-renglon={r.codigo}>
      <div className="min-w-0">
        <p className="text-sm font-medium text-gray-900">{r.nombre}</p>
        {origen && <p className="text-xs text-gray-500">{origen}</p>}
      </div>
      <p className="text-right text-sm tabular-nums text-gray-700"><span className="mr-1 text-xs text-gray-500 sm:hidden">Hoy</span>{formatCurrency(r.hoy)}</p>
      <input className={cn("input text-right tabular-nums", (error || nuevo === null) && "border-red-500")} inputMode="decimal" aria-label={`${r.nombre}: debe decir`} aria-invalid={!!error || nuevo === null}
        value={texto} placeholder="0.00" disabled={bloqueado} autoFocus={agregado}
        onChange={(e) => onTexto(e.target.value)}
        onBlur={() => { if (texto.trim() === "" && !agregado) onTexto("0.00"); }} />
      {bloqueado ? <span /> : cambia || agregado ? (
        <button type="button" className="btn btn-ghost btn-sm" onClick={onDeshacer} aria-label={`${agregado ? "Quitar" : "Deshacer"} ${r.nombre}`}>{agregado ? "Quitar" : "Deshacer"}</button>
      ) : Number(r.hoy) === 0 ? <span /> : (
        <button type="button" className="btn btn-secondary btn-sm whitespace-nowrap" onClick={() => onTexto("0.00")} aria-label={`Dejar en cero ${r.nombre}`}>Dejar en cero</button>
      )}
      {(error || nota) && <p className={cn("col-span-full text-xs", error ? "text-red-700" : "text-blue-900")} role={error ? "alert" : undefined}>{error || nota}</p>}
    </li>
  );
}

function Cantidad({ clave, etiqueta, nota, valor, cambia, error, bloqueado, onValor }: {
  clave: string; etiqueta: string; nota?: string; valor: string; cambia: boolean; error?: string; bloqueado: boolean; onValor: (v: string) => void;
}) {
  return (
    <label className="block text-sm" htmlFor={`correccion-${clave}`} data-cantidad={clave}>
      <span className="font-medium text-gray-800">{etiqueta}</span>{nota && <span className="ml-1 text-xs text-gray-500">{nota}</span>}
      <input id={`correccion-${clave}`} className={cn("input mt-1 text-right tabular-nums", cambia && "border-blue-500 bg-blue-50", error && "border-red-500")} inputMode="decimal"
        value={valor} disabled={bloqueado} aria-invalid={!!error} onChange={(e) => onValor(e.target.value)} onBlur={() => { if (valor.trim() === "") onValor("0"); }} />
      {error && <span className="mt-1 block text-xs text-red-700" role="alert">{error}</span>}
    </label>
  );
}

/** Lo que calcula el sistema: se ve, pero no se escribe aquí. */
function DeLey({ linea }: { linea: LineaCorreccion | null }) {
  return (
    <section className="rounded-lg bg-gray-50 px-3 py-2.5 text-sm text-gray-700" aria-label="Lo que calcula el sistema" data-de-ley>
      {linea && (
        <p className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
          <span>Bruto {formatCurrency(linea.bruto)}</span>
          {linea.deLey.map((x) => <span key={x.nombre}>{x.nombre} {formatCurrency(x.monto)}</span>)}
          <span className="font-semibold text-gray-900">Neto {formatCurrency(linea.neto)}</span>
        </p>
      )}
      <p className={cn("text-xs text-gray-600", linea && "mt-1")}>
        Lo de ley lo calcula la planilla y no se escribe aquí. Si a esta persona no se le debe cobrar IHSS o RAP, se apaga en su ficha.
      </p>
    </section>
  );
}

function Guardado({ r }: { r: Resultado }) {
  const { ficha, antes, recalculo } = r;
  const despues = ficha.linea;
  return (
    <div className="space-y-4 overflow-y-auto px-5 py-5 text-sm text-gray-800" data-correccion-guardada>
      <p>Así quedó <span className="font-semibold text-gray-900">{ficha.empleado.nombre}</span>, {ficha.periodo.etiqueta}:</p>
      <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200">
        {r.cambios.map((c) => (
          <li key={c.referencia} className="flex flex-wrap items-baseline justify-between gap-x-4 px-3 py-2">
            <span className="font-medium text-gray-900">{c.referencia}</span>
            <span className="tabular-nums text-gray-600">de {c.antes} a <span className="font-semibold text-gray-900">{c.despues}</span></span>
          </li>
        ))}
        {recalculo?.ok && antes && despues && (
          <li className="flex flex-wrap items-baseline justify-between gap-x-4 bg-gray-50 px-3 py-2" data-neto>
            <span className="font-semibold text-gray-900">Neto a pagar</span>
            <span className="tabular-nums text-gray-600">de {formatCurrency(antes.neto)} a <span className="font-semibold text-gray-900">{formatCurrency(despues.neto)}</span></span>
          </li>
        )}
      </ul>
      {recalculo?.ok && (
        <p>
          La planilla ya se recalculó.
          {recalculo.otros > 0 && (
            <> Al recalcular también cambió el neto de {recalculo.otros === 1 ? "otra persona" : `otras ${recalculo.otros} personas`}, porque sus datos eran distintos desde el último cálculo. Revíselas antes de confirmar.</>
          )}
        </p>
      )}
      {recalculo && !recalculo.ok && (
        <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-900">La corrección quedó guardada, pero la planilla todavía no la muestra. {recalculo.motivo}</p>
      )}
      {!recalculo && <p>La próxima planilla de este período la toma.</p>}
      <p className="text-gray-600">
        Si después sube un Excel de este período, que sea uno descargado desde ahora: en el de antes sigue el dato sin corregir.
      </p>
    </div>
  );
}

/** El botón que la abre: general («Corregir a un empleado») o el de la línea de una persona. */
export function BotonCorregir({ planillaId, empleado, className = "btn btn-secondary" }: {
  planillaId?: string;
  empleado?: { id: string; nombre: string };
  className?: string;
}) {
  const [abierto, setAbierto] = useState(false);
  return (
    <>
      <button type="button" className={className} onClick={() => setAbierto(true)} data-corregir={empleado ? "linea" : "general"}
        aria-label={empleado ? `Corregir a ${empleado.nombre}` : undefined}>
        {empleado ? "Corregir" : "Corregir a un empleado"}
      </button>
      {/* Fuera de la tabla: dentro de la columna fija del nombre, la ventana quedaría debajo de las demás celdas. */}
      {abierto && createPortal(<CorregirEmpleado planillaId={planillaId} empleadoId={empleado?.id} onCerrar={() => setAbierto(false)} />, document.body)}
    </>
  );
}
