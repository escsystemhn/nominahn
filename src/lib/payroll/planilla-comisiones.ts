/**
 * Planilla de comisiones: las reglas de fechas y los textos, sin base de datos.
 *
 * Una planilla de comisiones es de UNA sucursal y de UN mes de pago. Sus fechas son el
 * primer y el último día de ese mes, para que la retención caiga en la DMR y en la
 * constancia del mes en que se pagó; aparte guarda el mes de las ventas («Ventas de
 * octubre», pagadas en noviembre). Ver `ClasePlanilla` en el esquema.
 */

// Sin importar nada: el formulario de nueva planilla (cliente) usa estas funciones.
const NOMBRES_MES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/** «octubre de 2026» de «2026-10». */
export function nombreMes(mes: string): string {
  const [anio, m] = mes.split("-").map(Number);
  return `${NOMBRES_MES[m - 1]} de ${anio}`;
}

/** «AAAA-MM» válido, de 2000 a 2099. */
export const PATRON_MES = /^20\d{2}-(0[1-9]|1[0-2])$/;

/** Primer y último día del mes «AAAA-MM», en UTC. */
export function rangoDelMes(mes: string): { desde: Date; hasta: Date } {
  const [anio, m] = mes.split("-").map(Number);
  return { desde: new Date(Date.UTC(anio, m - 1, 1)), hasta: new Date(Date.UTC(anio, m, 0)) };
}

/** «AAAA-MM» de una fecha. */
export function mesDeFecha(d: Date): string {
  return d.toISOString().slice(0, 7);
}

/** El mes anterior a «AAAA-MM». */
export function mesAnteriorA(mes: string): string {
  const [anio, m] = mes.split("-").map(Number);
  return m === 1 ? `${anio - 1}-12` : `${anio}-${String(m - 1).padStart(2, "0")}`;
}

/**
 * Qué meses admite una planilla de comisiones. Las ventas no pueden ser de un mes posterior
 * al de pago, ni de más de un año antes: un tecleo así pagaría lo que no corresponde.
 */
export function errorDeMeses(mesPago: string, mesVentas: string): string | null {
  if (!PATRON_MES.test(mesPago)) return "Indique el mes de pago.";
  if (!PATRON_MES.test(mesVentas)) return "Indique el mes de las ventas.";
  if (mesVentas > mesPago) return "Las ventas no pueden ser de un mes posterior al de pago.";
  const [ap, mp] = mesPago.split("-").map(Number);
  const [av, mv] = mesVentas.split("-").map(Number);
  if ((ap * 12 + mp) - (av * 12 + mv) > 12) return "Las ventas no pueden ser de más de un año antes del mes de pago.";
  return null;
}

/** «octubre de 2026» del primer día guardado en `mesVentas`. */
export function textoMesVentas(mesVentas: Date | null | undefined): string | null {
  return mesVentas ? nombreMes(mesDeFecha(mesVentas)) : null;
}

/** «Comisiones · ventas de octubre de 2026, pagadas en noviembre de 2026». */
export function describirComisiones(p: { fechaInicio: Date; mesVentas: Date | null }): string {
  const pago = nombreMes(mesDeFecha(p.fechaInicio));
  const ventas = textoMesVentas(p.mesVentas);
  return ventas ? `Ventas de ${ventas}, pagadas en ${pago}` : `Pagadas en ${pago}`;
}

/** Nombre del archivo de la plantilla: `comisiones_<unidad>_AAAA-MM.xlsx`. */
export function nombreArchivoComisiones(unidad: string, fechaInicio: Date): string {
  const limpio = unidad.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "sucursal";
  return `comisiones_${limpio}_${mesDeFecha(fechaInicio)}.xlsx`;
}

/**
 * Si un archivo de comisiones subido es de esta planilla y, si no, por qué. Vale el de la misma
 * planilla o, si trae grupo, sucursal y mes (el formato de Deducciones → Exportar, 2026-12-24), el
 * de su mismo grupo, sucursal y mes de pago aunque se haya descargado antes de crearla. Sin hoja de
 * control (el archivo del ERP), no hay nada que comprobar.
 */
export function errorDeArchivoComisiones(
  control: { planillaId: string | null; sucursalId: string | null; divisionId: string | null; mesPago: string | null; unidad: string | null } | null,
  p: { id: string; sucursalId: string | null; divisionId: string | null; departamentoId: string | null; fechaInicio: Date },
  unidad: string,
): string | null {
  if (!control) return null;
  if (control.planillaId && control.planillaId === p.id) return null;
  const mes = mesDeFecha(p.fechaInicio);
  if (control.sucursalId && control.mesPago) {
    const misma = control.sucursalId === p.sucursalId && (control.divisionId ?? null) === (p.divisionId ?? null) && !p.departamentoId;
    if (misma && control.mesPago === mes) return null;
    const delArchivo = `${control.unidad ? `${control.unidad}, ` : ""}pago de ${nombreMes(control.mesPago)}`;
    return `Ese archivo es de las comisiones de ${delArchivo}, y esta planilla es de ${unidad}, pago de ${nombreMes(mes)}. Súbalo en la planilla de su sucursal y mes, o descargue el de esta planilla.`;
  }
  if (!control.planillaId) return null;
  return "Esa plantilla es de otra planilla de comisiones (otra sucursal u otro mes). Descargue la de esta planilla.";
}
