/** Los iconos de las acciones de una planilla. Decorativos: el texto del botón dice qué hace. */

const TRAZO = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" } as const;

export const IconoImprimir = () => (
  <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4 shrink-0" {...TRAZO}>
    <path d="M6 7V3h8v4M6 14H4.5A1.5 1.5 0 0 1 3 12.5v-4A1.5 1.5 0 0 1 4.5 7h11A1.5 1.5 0 0 1 17 8.5v4a1.5 1.5 0 0 1-1.5 1.5H14" />
    <path d="M6 11.5h8V17H6zM14 9.5h.01" />
  </svg>
);

/** Un comprobante: la hoja con sus líneas y el neto al pie. */
export const IconoComprobante = () => (
  <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4 shrink-0" {...TRAZO}>
    <path d="M4.5 3h11v14l-1.85-1.3L11.8 17 10 15.7 8.2 17l-1.85-1.3L4.5 17z" />
    <path d="M7.5 6.75h5M7.5 9.5h5M10.5 12.25h2" />
  </svg>
);
