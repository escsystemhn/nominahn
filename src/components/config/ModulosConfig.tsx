"use client";

/**
 * Configuración → Sistema → Módulos opcionales: lo que no todos los clientes usan y el
 * administrador enciende para cada instalación. Hoy, la planilla de comisiones.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useAvisos } from "@/components/ui/Avisos";

export default function ModulosConfig({ comisiones, puedeEditar }: { comisiones: boolean; puedeEditar: boolean }) {
  const router = useRouter();
  const { avisar } = useAvisos();
  const [activo, setActivo] = useState(comisiones);
  const [guardando, setGuardando] = useState(false);

  async function cambiar(nuevo: boolean) {
    setGuardando(true);
    try {
      const r = await fetch("/api/configuracion/modulos", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ comisiones: nuevo }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "No se pudo guardar.");
      setActivo(nuevo);
      avisar.exito(nuevo
        ? "Planilla de comisiones habilitada. Se crea en Planillas → Nueva planilla."
        : "Planilla de comisiones deshabilitada. Las que ya existen se siguen viendo y pagando.");
      router.refresh();
    } catch (e) {
      avisar.error(e instanceof Error ? e.message : "No se pudo guardar.");
    } finally {
      setGuardando(false);
    }
  }

  return (
    <section className="panel max-w-2xl space-y-4 p-5" aria-labelledby="modulos-titulo" data-modulos>
      <div>
        <h2 id="modulos-titulo" className="text-base font-semibold text-gray-900">Módulos opcionales</h2>
        <p className="mt-1 text-sm text-gray-600">
          Funciones que no todas las empresas usan. Apagadas, no aparecen en ninguna pantalla.
        </p>
      </div>

      <div className="flex items-start justify-between gap-4 border-t border-gray-100 pt-4">
        <div className="min-w-0">
          <p className="font-medium text-gray-900" id="modulo-comisiones">Planilla de comisiones</p>
          <p className="mt-1 text-sm text-gray-600" id="modulo-comisiones-ayuda">
            Una planilla aparte, por sucursal y por mes, para pagar comisiones sobre ventas que se calculan fuera del sistema
            (en el ERP de ventas). La comisión, el ISR y el RAP retenidos y cada deducción se importan con una plantilla,
            tal como vienen: el sistema no calcula nada sobre ellas; el IHSS va en la planilla ordinaria. Se aprueba, se paga y se imprime como las demás planillas.
          </p>
          {!activo && (
            <p className="mt-2 text-xs text-gray-500">Apagarla no borra las planillas de comisiones que ya existen.</p>
          )}
        </div>
        <label className="flex shrink-0 cursor-pointer items-center gap-2 text-sm font-medium text-gray-800">
          <input
            type="checkbox"
            role="switch"
            className="h-5 w-5 rounded border-gray-300 text-blue-600"
            checked={activo}
            disabled={!puedeEditar || guardando}
            aria-labelledby="modulo-comisiones"
            aria-describedby="modulo-comisiones-ayuda"
            onChange={(e) => void cambiar(e.target.checked)}
            data-modulo-comisiones
          />
          {activo ? "Habilitada" : "Deshabilitada"}
        </label>
      </div>
      {!puedeEditar && <p className="text-xs text-gray-500">Sólo quien puede editar la configuración la enciende o la apaga.</p>}
    </section>
  );
}
