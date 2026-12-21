/**
 * Lo que traía cada celda de un archivo de montos al descargarse (pedido de Edbin,
 * 2026-12-09). El formato de captura y la lista por empleado lo guardan en una hoja muy
 * oculta (`HOJA_EXPORTADO` en `xlsx.ts`); al subirlo, una celda que venía con algo y
 * llega vacía se borró a propósito. Puro: lo usan el lector del libro y el validador.
 */

/**
 * `${código del empleado en minúsculas}|${columna}` → lo que traía la celda. `traidas`: las que
 * se llenaron con el monto de un período anterior (`montos-anteriores.ts`): al descargarse
 * todavía no estaban en el sistema.
 */
export type CeldasExportadas = Map<string, number> & { traidas?: ReadonlySet<string> };

/** La columna es el código del tipo de deducción, el del recargo («HE-25») o el de los días («DIAS»). */
export const claveExportada = (codigoEmpleado: string, columna: string) => `${codigoEmpleado.trim().toLowerCase()}|${columna}`;
