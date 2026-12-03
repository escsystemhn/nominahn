/**
 * El texto de un documento por bloques: párrafos y tablas. PURO, sin pdfmake ni React:
 * lo usan el PDF (`pdf.ts`) y la vista en pantalla (`TextoDocumento.tsx`), que tienen que
 * decir lo mismo.
 *
 * Una tabla viaja dentro del texto como un párrafo propio, `[[tabla:{…}]]`, para que el
 * documento emitido la guarde congelada junto con lo demás (`DocumentoEmitido.contenido`)
 * sin columnas nuevas: si mañana cambia una planilla, la constancia de hoy se vuelve a
 * descargar idéntica. La escribe el sistema (`{{ingresos.tabla}}`); si alguien la escribe
 * a mano y no se entiende, se muestra como texto.
 */

/**
 * Cómo se pinta cada fila: «concepto» va sangrado, «seccion» es un rótulo sin monto,
 * «total» va en negrita con una raya encima y «neto» es el resultado, resaltado.
 */
export type TipoFilaTabla = "concepto" | "seccion" | "total" | "neto";

export interface FilaTabla {
  tipo: TipoFilaTabla;
  concepto: string;
  /** Ya formateado («11,080.00»); vacío en una sección. */
  monto: string;
}

export interface TablaDoc {
  columnas: [string, string];
  filas: FilaTabla[];
  /** Línea pequeña bajo la tabla: de dónde salen los montos. */
  nota?: string;
}

export type BloqueDoc = { tipo: "parrafo"; texto: string } | { tipo: "tabla"; tabla: TablaDoc };

const TIPOS: ReadonlySet<string> = new Set<TipoFilaTabla>(["concepto", "seccion", "total", "neto"]);
const RE_TABLA = /^\[\[tabla:(\{[\s\S]*\})\]\]$/;

/** Párrafos separados por una o más líneas en blanco; los saltos simples se respetan. */
export function parrafos(texto: string): string[] {
  return texto
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/** La tabla como párrafo del texto del documento. Una sola línea: no parte párrafos. */
export function tablaComoTexto(t: TablaDoc): string {
  return `[[tabla:${JSON.stringify(t)}]]`;
}

/** Un párrafo que es una tabla bien formada, o null. */
export function leerTabla(parrafo: string): TablaDoc | null {
  const m = RE_TABLA.exec(parrafo.trim());
  if (!m) return null;
  let v: unknown;
  try {
    v = JSON.parse(m[1]);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const columnas = o.columnas;
  if (!Array.isArray(columnas) || columnas.length !== 2 || !columnas.every((c) => typeof c === "string")) return null;
  if (!Array.isArray(o.filas) || o.filas.length === 0) return null;
  const filas: FilaTabla[] = [];
  for (const f of o.filas as unknown[]) {
    if (!f || typeof f !== "object") return null;
    const r = f as Record<string, unknown>;
    if (typeof r.tipo !== "string" || !TIPOS.has(r.tipo) || typeof r.concepto !== "string" || typeof r.monto !== "string") return null;
    filas.push({ tipo: r.tipo as TipoFilaTabla, concepto: r.concepto, monto: r.monto });
  }
  return {
    columnas: [columnas[0], columnas[1]],
    filas,
    ...(typeof o.nota === "string" && o.nota.trim() ? { nota: o.nota } : {}),
  };
}

/** El texto en bloques, en orden. */
export function bloques(texto: string): BloqueDoc[] {
  return parrafos(texto).map((p) => {
    const tabla = leerTabla(p);
    return tabla ? { tipo: "tabla", tabla } : { tipo: "parrafo", texto: p };
  });
}
