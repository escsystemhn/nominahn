"use client";

/**
 * Con qué montos sale el archivo de deducciones (2026-12-21, pedido de Edbin: «algunos
 * valores no cambian»): los que ya hay en el período, los de uno anterior para cambiar sólo
 * lo que varía, o en blanco. Lo comparten el formato por sucursal, el formato por grupo
 * (que elige uno por hoja) y la lista de empleados.
 *
 * Los períodos que se ofrecen son los que de verdad tienen montos importados: así no se
 * descarga un archivo «con lo de la quincena anterior» que sale vacío. Y si la planilla del
 * período ya no está en borrador se dice aquí, antes de llenar un archivo que no entraría.
 */

import { useEffect, useState } from "react";
import { frasePeriodo, etiquetaPeriodo, type PeriodoPlanilla, type TipoPlanillaPeriodo } from "@/lib/payroll/periodos-planilla";
import type { OrigenMontos, PeriodoConMontos, PeriodosParaTraer } from "@/lib/importacion/montos-anteriores";

type Disponibles = PeriodosParaTraer;
const NADA: Disponibles = { enEste: 0, anteriores: [], cerradas: { personas: 0, de: 0, estados: [] } };

export interface MontosElegidos {
  origen: OrigenMontos;
  onOrigen: (o: OrigenMontos) => void;
  /** Un renglón por hoja (o uno solo): qué períodos hay y cuál se eligió. */
  objetivos: Array<{ periodo: PeriodoPlanilla; disponibles: Disponibles | null; elegido: PeriodoConMontos | null; /** Nadie admite cambios ya. */ cerrado: boolean }>;
  onElegir: (tipo: TipoPlanillaPeriodo, clave: string) => void;
  /** Ninguno de los períodos tiene de dónde traer. */
  sinAnteriores: boolean;
  /** De qué período se llena la hoja de ese tipo, para el POST. */
  anteriorDe: (tipo: TipoPlanillaPeriodo) => { desde: string; hasta: string } | null;
}

const claveDe = (p: { desde: string; hasta: string }) => `${p.desde}|${p.hasta}`;
/** Aparte del efecto: así la lista que llega de otro período no pisa a la que se está viendo. */
const consultaDe = (p: PeriodoPlanilla, filtro: string) => `${new URLSearchParams({ tipoPlanilla: p.tipo, desde: p.desde, hasta: p.hasta })}${filtro ? `&${filtro}` : ""}`;

/**
 * El estado de la elección. `filtro`: los parámetros del lugar («sucursalId=…&divisionId=…»,
 * «grupoId=…»). Con `periodos` vacío (nada elegido todavía) no pregunta nada.
 */
export function useMontosDelArchivo(periodos: readonly PeriodoPlanilla[], filtro = ""): MontosElegidos {
  const [origen, setOrigen] = useState<OrigenMontos>("PERIODO");
  const [respuestas, setRespuestas] = useState<Record<string, Disponibles>>({});
  const [elegidos, setElegidos] = useState<Record<string, string>>({});
  const consultas = periodos.map((p) => consultaDe(p, filtro)).join("\n");

  useEffect(() => {
    let vivo = true;
    void (async () => {
      for (const c of consultas.split("\n").filter(Boolean)) {
        // Si falla, se ofrece lo de siempre: es una ayuda, no un requisito para descargar.
        const d = await fetch(`/api/exportar/deducciones/anteriores?${c}`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (!vivo) return;
        setRespuestas((r) => ({ ...r, [c]: (d as Disponibles | null) ?? NADA }));
      }
    })();
    return () => { vivo = false; };
  }, [consultas]);

  const objetivos = periodos.map((periodo) => {
    const disponibles = respuestas[consultaDe(periodo, filtro)] ?? null;
    const cerradas = disponibles?.cerradas;
    const cerrado = !!cerradas && cerradas.personas > 0 && cerradas.personas === cerradas.de;
    const lista = cerrado ? [] : disponibles?.anteriores ?? [];
    return { periodo, disponibles, cerrado, elegido: lista.find((p) => claveDe(p) === elegidos[periodo.tipo]) ?? lista[0] ?? null };
  });
  const sinAnteriores = objetivos.length > 0 && objetivos.every((o) => o.disponibles !== null && !o.elegido);
  return {
    // Elegido y ya sin de dónde traer (se cambió de sucursal o de período): vuelve a lo de siempre.
    origen: origen === "ANTERIOR" && sinAnteriores ? "PERIODO" : origen,
    onOrigen: setOrigen,
    objetivos,
    onElegir: (tipo, clave) => setElegidos((e) => ({ ...e, [tipo]: clave })),
    sinAnteriores,
    anteriorDe: (tipo) => {
      const e = objetivos.find((o) => o.periodo.tipo === tipo)?.elegido;
      return e ? { desde: e.desde, hasta: e.hasta } : null;
    },
  };
}

const ANTERIOR: Record<TipoPlanillaPeriodo, string> = {
  QUINCENAL: "Los de la quincena anterior",
  MENSUAL: "Los del mes anterior",
  SEMANAL: "Los de la semana anterior",
};
const montosTexto = (n: number) => (n === 1 ? "1 monto" : `${n} montos`);

/** Lo que no va a entrar al importar, dicho antes de llenar el archivo; null si entra todo. */
function avisoCerradas(periodo: PeriodoPlanilla, d: Disponibles | null, cerrado: boolean): string | null {
  if (!d || d.cerradas.personas === 0) return null;
  const { personas, de, estados } = d.cerradas;
  const estado = estados.join(" o ");
  const vuelve = estados.every((e) => e === "pagada") ? "" : " mientras no vuelva a borrador";
  return cerrado
    ? `La planilla ${frasePeriodo(periodo, "de")} ya está ${estado}: lo que cambie en este archivo no se importará${vuelve}.`
    : `${frasePeriodo(periodo, "en").replace(/^e/, "E")}, ${personas === 1 ? "1 persona ya tiene" : `${personas} de ${de} personas ya tienen`} su planilla ${estado}: lo que cambie para ${personas === 1 ? "ella" : "ellas"} no se importará${vuelve}.`;
}

export default function MontosDelArchivo({ m, nombre }: { m: MontosElegidos; /** Distingue los radios si hay más de uno en la pantalla. */ nombre: string }) {
  const varias = m.objetivos.length > 1;
  const enEste = m.objetivos.reduce((n, o) => n + (o.disponibles?.enEste ?? 0), 0);
  const cargando = m.objetivos.some((o) => o.disponibles === null);
  const primero = m.objetivos[0];
  const avisos = m.objetivos.flatMap((o) => avisoCerradas(o.periodo, o.disponibles, o.cerrado) ?? []);
  const opciones: Array<{ valor: OrigenMontos; etiqueta: string; detalle: string; apagada?: boolean }> = [
    {
      valor: "PERIODO",
      etiqueta: "Los que ya hay en este período",
      detalle: cargando
        ? "Lo ya importado, lo de cada planilla y las cuotas de préstamos."
        : enEste
          ? `${montosTexto(enEste)} ya ${enEste === 1 ? "importado" : "importados"}, más lo de cada planilla y las cuotas de préstamos.`
          : "Todavía no se ha importado ninguno: sale sólo lo de cada planilla y las cuotas de préstamos.",
    },
    {
      valor: "ANTERIOR",
      etiqueta: varias || !primero ? "Los de la quincena o el mes anterior" : ANTERIOR[primero.periodo.tipo],
      detalle: m.sinAnteriores
        ? m.objetivos.some((o) => o.cerrado)
          ? "Sólo para planillas en borrador o que todavía no se han creado."
          : "No hay montos importados en períodos anteriores."
        : "Para cambiar sólo lo que varía. Salen en amarillo y entran al importar el archivo; lo ya importado en este período se respeta.",
      apagada: m.sinAnteriores,
    },
    { valor: "BLANCO", etiqueta: "Ninguno, en blanco", detalle: "Para llenarlo completo." },
  ];

  return (
    <fieldset className="space-y-1" data-montos-archivo={m.origen}>
      <legend className="text-sm font-medium text-gray-800">Montos con que sale</legend>
      <div className="divide-y divide-gray-200 rounded-lg border border-gray-300">
        {opciones.map((o) => (
          <div key={o.valor} data-origen={o.valor}>
            <label className={`flex min-h-11 items-start gap-2.5 px-3 py-2 text-sm ${o.apagada ? "text-gray-400" : "cursor-pointer text-gray-900 hover:bg-gray-50"}`}>
              <input type="radio" name={nombre} className="mt-0.5 h-4 w-4 shrink-0" checked={m.origen === o.valor} disabled={o.apagada} onChange={() => m.onOrigen(o.valor)} />
              <span className="min-w-0 flex-1">
                {o.etiqueta}
                <span className="block text-xs text-gray-500">{o.detalle}</span>
              </span>
            </label>
            {o.valor === "ANTERIOR" && m.origen === "ANTERIOR" && (
              <div className="space-y-2 px-3 pb-3 pl-9">
                {m.objetivos.map(({ periodo, disponibles, elegido, cerrado }) => (
                  <label key={periodo.tipo} className="block text-xs text-gray-700">
                    {varias ? `Hoja de ${etiquetaPeriodo(periodo).toLowerCase()}: traer de` : "Traer de"}
                    {elegido
                      ? (
                        <select className="input mt-1" value={claveDe(elegido)} onChange={(e) => m.onElegir(periodo.tipo, e.target.value)}
                          aria-label={`De qué período se llena ${etiquetaPeriodo(periodo)}`}>
                          {(disponibles?.anteriores ?? []).map((p) => (
                            <option key={claveDe(p)} value={claveDe(p)}>{p.etiqueta} ({montosTexto(p.montos)})</option>
                          ))}
                        </select>
                      )
                      : <span className="mt-1 block text-gray-500">{!disponibles ? "Buscando…" : cerrado ? "su planilla ya no está en borrador; sale con lo que ya hay." : "sin montos en períodos anteriores; sale con lo que ya hay."}</span>}
                  </label>
                ))}
                <p className="text-xs text-gray-500">
                  Las cuotas de préstamos, los días trabajados y las horas extra salen con lo que toca {varias || !primero ? "en el período nuevo" : frasePeriodo(primero.periodo, "en")}, no con lo del anterior.
                </p>
              </div>
            )}
          </div>
        ))}
      </div>
      {avisos.map((a) => (
        <p key={a} data-aviso-cerradas className="rounded-md border border-amber-100 bg-amber-50 px-3 py-2 text-xs text-amber-700">{a}</p>
      ))}
    </fieldset>
  );
}
