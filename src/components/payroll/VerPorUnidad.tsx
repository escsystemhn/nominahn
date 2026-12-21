"use client";

/**
 * Las planillas de cada período, por grupo o por sucursal, sin importar cómo se generaron
 * (`lib/payroll/planillas-por-unidad.ts`). La lista la dibuja el servidor; se recuerda en
 * este navegador.
 */

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { COOKIE_VER_POR, type VerPor } from "@/lib/payroll/vista-planilla";
import { cn } from "@/lib/utils";

const UN_ANIO = 60 * 60 * 24 * 365;

function guardar(v: VerPor) {
  const seguro = window.location.protocol === "https:" ? "; secure" : "";
  document.cookie = `${COOKIE_VER_POR}=${v}; path=/; max-age=${UN_ANIO}; samesite=lax${seguro}`;
}

export default function VerPorUnidad({ actual, grupo, sucursal }: {
  actual: VerPor;
  /** Cómo llama la empresa a cada nivel: «Grupo» y «Sucursal», o «Sucursal» y «División». */
  grupo: string;
  sucursal: string;
}) {
  const router = useRouter();
  const [elegido, setElegido] = useState(actual);
  const [aplicando, transicion] = useTransition();

  function elegir(v: VerPor) {
    if (v === elegido) return;
    setElegido(v);
    guardar(v);
    transicion(() => router.refresh());
  }

  return (
    <div className="flex items-center gap-2 text-sm" role="group" aria-label="Ver las planillas por" aria-busy={aplicando} data-ver-por={elegido}>
      <span className="text-gray-500" aria-hidden="true">Ver por</span>
      <span className="inline-flex overflow-hidden rounded-lg border border-gray-200 bg-white">
        {([["grupo", grupo], ["sucursal", sucursal]] as const).map(([v, texto], i) => (
          <button key={v} type="button" aria-pressed={elegido === v} onClick={() => elegir(v)}
            className={cn("px-3 py-1.5 font-medium focus-visible:-outline-offset-2", i > 0 && "border-l border-gray-200",
              elegido === v ? "bg-blue-50 text-gray-900" : "text-gray-500 hover:text-gray-800")}>
            {texto}
          </button>
        ))}
      </span>
    </div>
  );
}
