"use client";

/**
 * Configuración → Parámetros de ley → Retención del RAP: AUTOMÁTICA (la calcula la planilla)
 * o MANUAL (la del período se importa en Montos del período o va en el formato de captura).
 * Pedido de Edbin, 2026-12-02: «por el momento no lo calcularemos de forma automática,
 * solamente el IHSS». Lo patronal y la Reserva Laboral se calculan igual en los dos.
 */

import { useEffect, useState } from "react";

type Modo = "AUTOMATICO" | "MANUAL";

async function error(r: Response) {
  const d = await r.json().catch(() => ({}));
  return d.error ?? "No se pudo completar la operación.";
}

export default function ModoRapConfig() {
  const [guardado, setGuardado] = useState<Modo | null>(null);
  const [modo, setModo] = useState<Modo>("AUTOMATICO");
  const [aviso, setAviso] = useState<{ ok: boolean; texto: string } | null>(null);
  const [guardando, setGuardando] = useState(false);

  useEffect(() => {
    let vivo = true;
    (async () => {
      const r = await fetch("/api/configuracion/parametros/rap-modo", { cache: "no-store" });
      if (!vivo) return;
      if (!r.ok) { setAviso({ ok: false, texto: await error(r) }); return; }
      const d: { modo: Modo } = await r.json();
      setGuardado(d.modo);
      setModo(d.modo);
    })();
    return () => { vivo = false; };
  }, []);

  if (guardado === null) {
    return <section className="panel p-5 text-sm text-gray-500">{aviso ? aviso.texto : "Cargando la retención del RAP…"}</section>;
  }

  async function guardar() {
    setGuardando(true);
    setAviso(null);
    const r = await fetch("/api/configuracion/parametros/rap-modo", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ modo }),
    });
    setGuardando(false);
    if (!r.ok) { setAviso({ ok: false, texto: await error(r) }); return; }
    setGuardado(modo);
    setAviso({
      ok: true,
      texto: modo === "MANUAL"
        ? "RAP en manual. Desde la próxima planilla que se calcule se le retiene a cada quien lo importado para el período; a quien no tenga nada, nada."
        : "RAP en automático. Desde la próxima planilla que se calcule, la retención la calcula el sistema.",
    });
  }

  return (
    <section className="panel space-y-4 p-5" data-seccion="modo-rap">
      <div>
        <h2 className="font-semibold text-gray-800">Retención del RAP</h2>
        <p className="mt-1 text-sm text-gray-600">Quién pone lo que se le retiene al trabajador para el RAP (Fondo de Vivienda) en cada planilla.</p>
      </div>

      <div className="grid gap-3 md:grid-cols-2" role="radiogroup" aria-label="Quién pone la retención del RAP">
        {([
          ["AUTOMATICO", "Automático", "La planilla calcula la retención con la tasa y la base de arriba, como el IHSS."],
          ["MANUAL", "Manual", "La planilla no calcula la retención del trabajador: retiene lo que se escriba en la columna «Retención RAP» del formato de captura o del archivo de Montos del período. A quien no tenga nada, no se le retiene."],
        ] as const).map(([valor, titulo, texto]) => (
          <label key={valor} className={`cursor-pointer rounded-lg border-2 p-4 ${modo === valor ? "border-blue-600 bg-blue-50" : "border-gray-200 hover:border-gray-300"}`}>
            <span className="flex items-center gap-2 text-sm font-semibold text-gray-900">
              <input type="radio" name="modo-rap" value={valor} checked={modo === valor} onChange={() => setModo(valor)} />
              {titulo}
            </span>
            <span className="mt-1 block text-xs text-gray-600">{texto}</span>
          </label>
        ))}
      </div>

      {modo === "MANUAL" && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950" data-rap-manual>
          El aporte del patrono y el Fondo de Reserva Laboral del 4 % se siguen calculando. A quien tenga «Deducir RAP» apagado en su
          ficha no se le retiene nada. Quien revisa la planilla debe cuidar que cada período traiga la retención: si no se importa, queda en cero.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn btn-primary" disabled={guardando || modo === guardado} onClick={() => void guardar()}>
          {guardando ? "Guardando…" : "Guardar"}
        </button>
        {aviso && <p role="status" className={`text-sm ${aviso.ok ? "text-emerald-700" : "text-red-700"}`}>{aviso.texto}</p>}
      </div>
    </section>
  );
}
