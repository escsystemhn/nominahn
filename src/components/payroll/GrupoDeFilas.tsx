"use client";

/**
 * Un grupo de la tabla de un período: su fila, con la suma, y debajo las de sus sucursales,
 * que se abren y se cierran. Van en su propio `<tbody>` y siguen en la página aunque estén
 * cerradas, para que marcar el grupo marque sus planillas (`SeleccionPlanillas`).
 */

import { useId, useState } from "react";
import { cn } from "@/lib/utils";

export default function GrupoDeFilas({ nombre, detalle, abierto: deEntrada, casilla, celdas, children }: {
  nombre: string;
  detalle: string | null;
  abierto: boolean;
  casilla: React.ReactNode;
  /** Las demás celdas de la fila del grupo, después del nombre. */
  celdas: React.ReactNode;
  children: React.ReactNode;
}) {
  const [abierto, setAbierto] = useState(deEntrada);
  const id = useId();

  function alPulsar(e: React.MouseEvent<HTMLTableRowElement>) {
    // Lo que ya es interactivo dentro de la fila hace lo suyo; y quien arrastra para copiar no quiere cerrarla.
    if ((e.target as HTMLElement).closest("a, button, input, label")) return;
    if (window.getSelection()?.toString()) return;
    setAbierto(!abierto);
  }

  return (
    <>
      <tbody>
        <tr onClick={alPulsar} className="cursor-pointer" data-grupo-unidad={nombre}>
          <td data-accion>{casilla}</td>
          <td data-titulo className="text-gray-900">
            <span className="flex flex-wrap items-center gap-x-1.5">
              <button type="button" aria-expanded={abierto} aria-controls={id} onClick={() => setAbierto(!abierto)}
                className="-my-1 -ml-1 inline-flex items-center gap-1.5 rounded-md px-1 py-1 text-left font-semibold hover:text-blue-700 pointer-coarse:min-h-11">
                <svg aria-hidden="true" viewBox="0 0 20 20" className={cn("h-4 w-4 shrink-0 text-gray-500 transition-transform motion-reduce:transition-none", abierto && "rotate-90")}>
                  <path d="M7.5 4.5 13 10l-5.5 5.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                {nombre}
              </button>
              {detalle && <span className="text-xs text-gray-500">{detalle}</span>}
            </span>
          </td>
          {celdas}
        </tr>
      </tbody>
      <tbody id={id} hidden={!abierto} data-filas-de={nombre}>{children}</tbody>
    </>
  );
}
