"use client";

/**
 * Configuración → Sistema → Período de adaptación (pedido de Edbin, 2026-12-07): las
 * planillas pagadas del primer mes se pueden reabrir para corregir sus deducciones en lugar
 * de anularlas. Ver `lib/payroll/adaptacion.ts`.
 */

import { useEffect, useId, useState } from "react";
import { useRouter } from "next/navigation";
import { useAvisos } from "@/components/ui/Avisos";
import { diaLegible, nombreDelMes, type Adaptacion } from "@/lib/payroll/adaptacion";

export default function AdaptacionConfig({ inicial, mesSugerido, puedeEditar }: {
  inicial: Adaptacion | null;
  /** Sin nada guardado: el mes anterior al de hoy. */
  mesSugerido: string;
  /** Hace falta editar la configuración y poder anular una planilla pagada. */
  puedeEditar: boolean;
}) {
  const id = useId();
  const router = useRouter();
  const { avisar } = useAvisos();
  const [activa, setActiva] = useState(inicial?.activa ?? false);
  const [mes, setMes] = useState(inicial?.mes ?? mesSugerido);
  const [hasta, setHasta] = useState(inicial?.hasta ?? "");
  const [pagadas, setPagadas] = useState<number | null>(null);
  const [guardando, setGuardando] = useState(false);
  const cambiado = activa !== (inicial?.activa ?? false) || mes !== (inicial?.mes ?? mesSugerido) || (hasta || null) !== (inicial?.hasta ?? null);

  // Cuántas planillas pagadas tiene el mes elegido: lo que se podría reabrir.
  useEffect(() => {
    if (!/^\d{4}-\d{2}$/.test(mes)) return;
    let vigente = true;
    fetch(`/api/configuracion/adaptacion?mes=${mes}`).then((r) => r.json()).then((d) => { if (vigente) setPagadas(d.pagadas ?? null); }).catch(() => {});
    return () => { vigente = false; };
  }, [mes]);

  async function guardar() {
    setGuardando(true);
    try {
      const r = await fetch("/api/configuracion/adaptacion", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activa, mes, hasta: hasta || null }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "No se pudo guardar.");
      setPagadas(d.pagadas ?? null);
      avisar.exito(activa
        ? `Período de adaptación encendido: las planillas pagadas de ${nombreDelMes(mes)} se pueden reabrir para corregirlas${hasta ? ` hasta el ${diaLegible(hasta)}` : ""}.`
        : "Período de adaptación apagado: una planilla pagada sólo se puede anular.");
      router.refresh();
    } catch (e) {
      avisar.error(e instanceof Error ? e.message : "No se pudo guardar.");
    } finally {
      setGuardando(false);
    }
  }

  return (
    <section className="panel max-w-2xl space-y-4 p-5" aria-labelledby={`${id}-titulo`} data-adaptacion>
      <div>
        <h2 id={`${id}-titulo`} className="text-base font-semibold text-gray-900">Período de adaptación</h2>
        <p className="mt-1 text-sm text-gray-600">
          Mientras la empresa se ajusta al sistema, una planilla ya pagada del mes que elija se puede reabrir para corregir sus
          deducciones, en lugar de anularla. Vuelve a borrador, se devuelven las cuotas de préstamos que cobró, se corrige, se
          recalcula y se confirma, aprueba y paga de nuevo. Queda en la bitácora con el motivo y cómo estaba cada línea.
          Fuera de ese mes, o con el período apagado, una planilla pagada sólo se puede anular.
        </p>
      </div>

      <div className="flex items-start justify-between gap-4 border-t border-gray-100 pt-4">
        <p className="font-medium text-gray-900" id={`${id}-activa`}>Reabrir planillas pagadas para corregirlas</p>
        <label className="flex shrink-0 cursor-pointer items-center gap-2 text-sm font-medium text-gray-800">
          <input type="checkbox" role="switch" className="h-5 w-5 rounded border-gray-300 text-blue-600" checked={activa}
            disabled={!puedeEditar || guardando} aria-labelledby={`${id}-activa`} onChange={(e) => setActiva(e.target.checked)} data-adaptacion-activa />
          {activa ? "Encendido" : "Apagado"}
        </label>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor={`${id}-mes`} className="block text-sm font-medium text-gray-800">Planillas del mes</label>
          <input id={`${id}-mes`} type="month" className="input mt-1" value={mes} disabled={!puedeEditar || guardando}
            onChange={(e) => setMes(e.target.value)} data-adaptacion-mes aria-describedby={`${id}-mes-ayuda`} />
          <p id={`${id}-mes-ayuda`} className="mt-1 text-xs text-gray-500">
            Las planillas cuyo período termina en ese mes.
            {pagadas !== null && ` Pagadas: ${pagadas}.`}
          </p>
        </div>
        <div>
          <label htmlFor={`${id}-hasta`} className="block text-sm font-medium text-gray-800">Se pueden reabrir hasta el (opcional)</label>
          <input id={`${id}-hasta`} type="date" className="input mt-1" value={hasta} disabled={!puedeEditar || guardando}
            onChange={(e) => setHasta(e.target.value)} data-adaptacion-hasta aria-describedby={`${id}-hasta-ayuda`} />
          <p id={`${id}-hasta-ayuda`} className="mt-1 text-xs text-gray-500">Sin fecha, hasta que lo apague.</p>
        </div>
      </div>

      {puedeEditar ? (
        <div className="flex justify-end">
          <button type="button" className="btn btn-primary" disabled={!cambiado || guardando || !/^\d{4}-\d{2}$/.test(mes)} onClick={() => void guardar()} data-adaptacion-guardar>
            {guardando ? "Guardando…" : "Guardar"}
          </button>
        </div>
      ) : (
        <p className="text-xs text-gray-500">Lo cambia quien edita la configuración y puede anular una planilla pagada.</p>
      )}
    </section>
  );
}
