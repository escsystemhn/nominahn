"use client";

/**
 * «Comisiones» en Deducciones → Importar (pedido de Edbin, 2026-12-28: «al momento de importar
 * no me permite seleccionar que no es ordinaria, sino de comisión»). En lugar del período se
 * elige la planilla de comisiones en borrador, y el archivo se revisa y aplica con lo mismo que
 * usa la planilla («Llenar con la plantilla»).
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import ImportarComisiones from "@/components/payroll/ImportarComisiones";

export interface PlanillaComisionesAbierta {
  id: string;
  unidad: string;
  mesPago: string;
  mesVentas: string | null;
  lineas: number;
  marcados: number;
}

interface Estado {
  cargando: boolean;
  error: string | null;
  planillas: PlanillaComisionesAbierta[];
  puedeAsignar: boolean;
}

const VACIO: Estado = { cargando: false, error: null, planillas: [], puedeAsignar: false };

/** Las planillas de comisiones en borrador que esta cuenta puede llenar; se piden cada vez que se elige «Comisiones». */
export function usePlanillasDeComisiones(activo: boolean): Estado {
  // Sólo se escribe al llegar la respuesta; mientras tanto, «cargando».
  const [resultado, setResultado] = useState<Estado | null>(null);
  useEffect(() => {
    if (!activo) return;
    let vigente = true;
    const fallo = (error: string) => vigente && setResultado({ ...VACIO, error });
    fetch("/api/planillas/comisiones")
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!vigente) return;
        if (r.status === 403 && !String(d.error ?? "").includes("habilitada")) fallo("Llenar una planilla de comisiones requiere el permiso «Calcular planillas».");
        else if (!r.ok) fallo(d.error ?? "No se pudieron cargar las planillas de comisiones.");
        else setResultado({ cargando: false, error: null, planillas: d.planillas ?? [], puedeAsignar: !!d.puedeAsignar });
      })
      .catch(() => fallo("No se pudieron cargar las planillas de comisiones."));
    return () => { vigente = false; };
  }, [activo]);
  return resultado ?? { ...VACIO, cargando: activo };
}

const etiqueta = (p: PlanillaComisionesAbierta) =>
  `${p.unidad}: pago de ${p.mesPago}${p.mesVentas ? ` (ventas de ${p.mesVentas})` : ""}`;

/** El campo que va en lugar del período. */
export function CampoPlanillaComisiones({ id, estado, valor, onCambio }: {
  id: string;
  estado: Estado;
  valor: string;
  onCambio: (id: string) => void;
}) {
  return (
    <label className="block text-sm" htmlFor={`${id}-comisiones`}>
      <span className="font-medium text-gray-800">Planilla de comisiones</span>
      <select id={`${id}-comisiones`} className="input mt-1" value={valor} onChange={(e) => onCambio(e.target.value)}
        disabled={estado.cargando || estado.planillas.length === 0} data-elegir-planilla-comisiones>
        {estado.cargando && <option value="">Cargando…</option>}
        {!estado.cargando && estado.planillas.length === 0 && <option value="">No hay ninguna en borrador</option>}
        {estado.planillas.map((p) => <option key={p.id} value={p.id}>{etiqueta(p)}</option>)}
      </select>
    </label>
  );
}

/** Debajo del selector: la planilla elegida con su archivo, o qué hacer si no hay ninguna. */
export function ArchivoDeComisiones({ estado, planilla }: { estado: Estado; planilla: PlanillaComisionesAbierta | undefined }) {
  if (estado.cargando) return <p className="text-sm text-gray-500">Buscando las planillas de comisiones…</p>;
  if (estado.error) return <p role="alert" className="text-sm text-red-700">{estado.error}</p>;
  if (!planilla) {
    return (
      <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" data-sin-planillas-comisiones>
        No hay planillas de comisiones en borrador. Créela con su grupo o sucursal y el mes de pago, y vuelva aquí a subir el archivo:{" "}
        <Link href="/planillas/nueva?clase=comisiones" className="font-medium underline">Nueva planilla de comisiones</Link>.
        <span className="mt-1 block text-xs">Una confirmada o pagada no aparece: para corregirla, vuélvala a borrador desde la planilla.</span>
      </div>
    );
  }
  return (
    <ImportarComisiones
      key={planilla.id}
      embebido
      planillaId={planilla.id}
      conLineas={planilla.lineas > 0}
      puedeAsignar={estado.puedeAsignar}
      marcados={planilla.marcados}
      unidad={planilla.unidad}
    />
  );
}
