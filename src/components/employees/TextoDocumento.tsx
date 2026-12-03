/**
 * Vista en pantalla del texto de un documento: párrafos y `**negrita**`, igual
 * que el PDF, y la tabla de la constancia con ingresos (`bloques.ts`). Las líneas
 * para llenar a mano se resaltan para que se vean.
 */

import { Fragment } from "react";
import { LINEA_VACIA } from "@/lib/documentos/plantillas";
import { bloques, type TablaDoc } from "@/lib/documentos/bloques";

function linea(texto: string, k: string) {
  const partes = texto.split(/(\*\*[^*]+\*\*|_{10})/g).filter((p) => p !== "");
  return partes.map((p, i) => {
    if (p.startsWith("**") && p.endsWith("**")) return <strong key={`${k}-${i}`}>{p.slice(2, -2)}</strong>;
    if (p === LINEA_VACIA) return <mark key={`${k}-${i}`} className="rounded bg-amber-100 px-1 text-amber-900">{p}</mark>;
    return <Fragment key={`${k}-${i}`}>{p}</Fragment>;
  });
}

/** La misma tabla que el PDF: angosta y centrada, conceptos sangrados, totales con raya, neto resaltado. */
function Tabla({ tabla }: { tabla: TablaDoc }) {
  return (
    <figure className="mx-auto mb-3 w-full max-w-sm" data-tabla-documento>
      <table className="w-full border border-gray-300 text-[12.5px] tabular-nums">
        <thead>
          <tr className="bg-[#0D2B38] text-white">
            <th scope="col" className="px-2 py-1 text-left font-semibold">{tabla.columnas[0]}</th>
            <th scope="col" className="px-2 py-1 text-right font-semibold">{tabla.columnas[1]}</th>
          </tr>
        </thead>
        <tbody>
          {tabla.filas.map((f, i) =>
            f.tipo === "seccion" ? (
              <tr key={i}>
                <th scope="rowgroup" colSpan={2} className="px-2 pb-0.5 pt-2 text-left font-semibold text-[#0D2B38]">{f.concepto}</th>
              </tr>
            ) : f.tipo === "concepto" ? (
              <tr key={i}>
                <td className="py-0.5 pl-5 pr-2">{f.concepto}</td>
                <td className="px-2 py-0.5 text-right">{f.monto}</td>
              </tr>
            ) : (
              <tr key={i} className={`border-t border-gray-300 font-semibold ${f.tipo === "neto" ? "bg-[#EBF0F2] text-[13.5px]" : ""}`}>
                <td className="px-2 py-1">{f.concepto}</td>
                <td className="px-2 py-1 text-right">{f.monto}</td>
              </tr>
            )
          )}
        </tbody>
      </table>
      {tabla.nota && <figcaption className="mt-1 text-[11px] text-gray-500">{tabla.nota}</figcaption>}
    </figure>
  );
}

export default function TextoDocumento({ titulo, texto }: { titulo?: string; texto: string }) {
  return (
    <article className="rounded-md border border-gray-200 bg-white px-6 py-5 text-[13px] leading-relaxed text-gray-800">
      {titulo && <h3 className="mb-4 text-center text-sm font-semibold uppercase tracking-wide text-gray-900">{titulo}</h3>}
      {bloques(texto).map((b, i) =>
        b.tipo === "tabla" ? (
          <Tabla key={i} tabla={b.tabla} />
        ) : (
          <p key={i} className="mb-3 text-justify">
            {b.texto.split("\n").map((l, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                {linea(l, `${i}-${j}`)}
              </Fragment>
            ))}
          </p>
        )
      )}
    </article>
  );
}
