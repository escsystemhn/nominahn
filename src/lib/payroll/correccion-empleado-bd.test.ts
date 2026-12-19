import { describe, expect, it } from "vitest";
import { aplicarDeducciones, conMontosDelPeriodo, corrigeLaCuota, registrosDeAmortizacion, revertirAmortizacion } from "./deducciones";
import {
  decidirCelda, estadosDelPeriodo, observacionMontoPeriodo, totalDeCelda, validarMontos,
  type ContextoMontos, type DeduccionParaEstado, type EstadoCelda,
} from "@/lib/importacion/montos-periodo";
import { ErrorCorreccion, bloqueoPorEstado, decidirCorreccion, type CambiosCorreccion } from "./correccion-empleado-bd";
import { SIN_HORAS } from "./horas-extra-periodo";
import { money } from "./money";

const PERIODO = { tipo: "QUINCENAL" as const, desde: "2026-11-01", hasta: "2026-11-15" };
const d = (s: string) => new Date(`${s}T00:00:00Z`);
let n = 0;
type Ded = DeduccionParaEstado & { tipo: string };
const ded = (o: Partial<Ded>): Ded => ({
  id: `d${++n}`, empleadoId: "e1", tipoDeduccionId: "ptmo", monto: 500, saldo: null, cuotasMeses: null, cuotasPagadas: 0,
  fechaInicio: d("2026-01-01"), fechaFin: null, observacion: null, tipo: "PRESTAMO", ...o,
});
/** Un préstamo de 6,000 en 12 cuotas de 500, con 3 pagadas. */
const prestamo = (o: Partial<Ded> = {}) => ded({ monto: 500, saldo: 4500, cuotasMeses: 12, cuotasPagadas: 3, ...o });
const corregido = (monto: number, o: Partial<Ded> = {}) => ded({
  monto, fechaInicio: d(PERIODO.desde), fechaFin: d(PERIODO.hasta), observacion: observacionMontoPeriodo(PERIODO, { corregido: true, enLugarDeCuota: true }), ...o,
});
const cobrado = (ds: Ded[]) => aplicarDeducciones(conMontosDelPeriodo(ds).map((x) => ({ ...x })));

describe("corregir la cuota de un préstamo", () => {
  it("menos que la cuota: se cobra eso y el saldo baja sólo eso", () => {
    const p = prestamo();
    const r = cobrado([p, corregido(120)]);
    expect(r.total.toFixed(2)).toBe("120.00");
    expect(r.amortizaciones).toHaveLength(1);
    expect(r.amortizaciones[0]).toMatchObject({ id: p.id, cuotasPagadas: 4, desactivar: false });
    expect(r.amortizaciones[0].saldo?.toFixed(2)).toBe("4380.00");
    // Al anular la planilla se devuelve lo cobrado, no la cuota.
    const vuelta = revertirAmortizacion({ saldo: r.amortizaciones[0].saldo, cuotasPagadas: 4, activo: true }, registrosDeAmortizacion(r.amortizaciones)[0]);
    expect(vuelta.saldo?.toFixed(2)).toBe("4500.00");
  });
  it("en cero: no se cobra, no cuenta como cuota pagada y el saldo no se toca", () => {
    const r = cobrado([prestamo(), corregido(0)]);
    expect(r.total.toFixed(2)).toBe("0.00");
    expect(r.amortizaciones).toHaveLength(0);
  });
  it("un total en cuotas que aún no empieza a cobrarse (6,000 en 12) también se corrige", () => {
    const r = cobrado([prestamo({ monto: 6000, saldo: 6000, cuotasPagadas: 0 }), corregido(200)]);
    expect(r.total.toFixed(2)).toBe("200.00");
    expect(r.amortizaciones[0].saldo?.toFixed(2)).toBe("5800.00");
  });
  it("con dos préstamos del mismo tipo: se cobra del primero y lo que quede del segundo", () => {
    const a = prestamo(), b = prestamo({ monto: 300, saldo: 900 });
    const r = cobrado([a, b, corregido(600)]);
    expect(r.amortizaciones.map((x) => [x.id, x.montoAplicado.toFixed(2)])).toEqual([[a.id, "500.00"], [b.id, "100.00"]]);
  });
  it("no toca los otros tipos, y la marca sola no se cobra como un monto aparte", () => {
    const otro = prestamo({ tipoDeduccionId: "otro" });
    expect(cobrado([prestamo(), otro, corregido(0)]).total.toFixed(2)).toBe("500.00");
    // El préstamo ya se terminó de pagar: no hay cuota que reemplazar.
    expect(cobrado([corregido(120)]).total.toFixed(2)).toBe("0.00");
  });
  it("lo del período importado se sigue sumando a la cuota, como siempre", () => {
    const importado = corregido(200, { observacion: observacionMontoPeriodo(PERIODO) });
    expect(corrigeLaCuota(importado)).toBe(false);
    expect(cobrado([prestamo(), importado]).total.toFixed(2)).toBe("700.00");
  });
  it("con la cuota corregida, la deducción de cada planilla del mismo tipo tampoco se cobra", () => {
    expect(cobrado([ded({ monto: 80 }), prestamo(), corregido(100)]).total.toFixed(2)).toBe("100.00");
  });
});

describe("la celda con una cuota", () => {
  const celda = (ds: Ded[]) => estadosDelPeriodo(ds, PERIODO).get("e1|ptmo")!;

  it("muestra lo mismo que cobra el motor", () => {
    for (const monto of [0, 120, 499.99]) {
      const ds = [prestamo(), corregido(monto)];
      expect(totalDeCelda(celda(ds)).toFixed(2)).toBe(cobrado(ds).total.toFixed(2));
      expect(celda(ds).novedad).toMatchObject({ enLugarDeCuota: true, corregido: true });
    }
  });
  it("sólo quien corrige a mano baja de la cuota: un archivo dice dónde hacerlo", () => {
    const e = celda([prestamo()]);
    const archivo = decidirCelda(e, money(100));
    expect(archivo.accion).toBe("ERROR");
    if (archivo.accion === "ERROR") expect(archivo.mensaje).toMatch(/Corregir a un empleado/);
    const mano = decidirCelda(e, money(100), { corregirCuotas: true });
    expect(mano).toMatchObject({ accion: "PONER", enLugarDeCuota: true });
    if (mano.accion === "PONER") expect(mano.monto.toFixed(2)).toBe("100.00");
  });
  it("volver a escribir la cuota completa quita la corrección; más que la cuota, es un monto encima", () => {
    const e = celda([prestamo(), corregido(100)]);
    expect(decidirCelda(e, money(100), { corregirCuotas: true }).accion).toBe("IGUAL");
    expect(decidirCelda(e, money(500), { corregirCuotas: true }).accion).toBe("QUITAR");
    const mas = decidirCelda(e, money(650), { corregirCuotas: true });
    if (mas.accion !== "PONER") throw new Error(mas.accion);
    expect(mas.enLugarDeCuota).toBeUndefined();
    expect(mas.monto.toFixed(2)).toBe("150.00");
  });
  it("lo escrito para otras fechas que también cae aquí no se cambia desde este período", () => {
    const mensual = ded({ monto: 1800, fechaInicio: d("2026-11-01"), fechaFin: d("2026-11-30"), observacion: observacionMontoPeriodo({ desde: "2026-11-01", hasta: "2026-11-30" }) });
    const r = decidirCelda(celda([mensual, prestamo()]), money(1000), { corregirCuotas: true });
    expect(r.accion).toBe("ERROR");
    if (r.accion === "ERROR") expect(r.mensaje).toMatch(/otras fechas/);
  });
});

describe("lo escrito en la pantalla", () => {
  const TIPOS = new Map([["coop", { id: "coop", codigo: "COOP", nombre: "Cooperativa" }], ["ptmo", { id: "ptmo", codigo: "PTMO", nombre: "Préstamo" }]]);
  const base = {
    empleado: { id: "e1", codigo: "0001", nombre: "Ana Prueba" },
    tipos: TIPOS,
    estados: estadosDelPeriodo([ded({ tipoDeduccionId: "coop", monto: 800 }), prestamo()], PERIODO),
    dias: { fijado: null as number | null, porOmision: 15 },
    horas: { fijadas: null, reloj: { ...SIN_HORAS, diurnas: 3 } },
  };
  const decidir = (c: Partial<CambiosCorreccion>) => decidirCorreccion(base, { montos: [], ...c });
  const falla = (c: Partial<CambiosCorreccion>): ErrorCorreccion => {
    try { decidir(c); } catch (e) { if (e instanceof ErrorCorreccion) return e; throw e; }
    throw new Error("debía fallar");
  };

  it("cambiar una y dejar otra en cero (vacío también es cero)", () => {
    const r = decidir({ montos: [{ tipoId: "coop", antes: "800.00", nuevo: "1,250.50" }, { tipoId: "ptmo", antes: "500.00", nuevo: "" }] });
    expect(r.montos.map((m) => [m.tipoDeduccionId, m.accion, m.monto, m.enLugarDeCuota ?? false])).toEqual([["coop", "PONER", "1250.50", false], ["ptmo", "PONER", "0.00", true]]);
    expect(r.cambios.map((c) => c.referencia)).toEqual(["Cooperativa", "Préstamo"]);
  });
  it("días y horas extra", () => {
    const r = decidir({ dias: { antes: 15, nuevo: 12 }, horas: { diurnas: { antes: 3, nuevo: 0 }, feriado: { antes: 0, nuevo: 4 } } });
    expect(r.dias[0]).toMatchObject({ accion: "PONER", dias: "12.00" });
    expect(r.horas[0].horas).toEqual({ diurnas: "0.00", feriado: "4.00" });
    expect(r.cambios).toHaveLength(3);
  });
  it("volver a los días completos quita lo fijado", () => {
    const r = decidirCorreccion({ ...base, dias: { fijado: 12, porOmision: 15 } }, { montos: [], dias: { antes: 12, nuevo: 15 } });
    expect(r.dias[0]).toMatchObject({ accion: "QUITAR", dias: null });
  });
  it("si lo de hoy ya no es lo que veía, no guarda a ciegas", () => {
    expect(falla({ montos: [{ tipoId: "coop", antes: "700.00", nuevo: "0" }] }).status).toBe(409);
    expect(falla({ dias: { antes: 14, nuevo: 12 } }).status).toBe(409);
    expect(falla({ horas: { diurnas: { antes: 5, nuevo: 1 } } }).status).toBe(409);
    expect(falla({ montos: [{ tipoId: "no-existe", antes: "0.00", nuevo: "5" }] }).status).toBe(409);
  });
  it("señala cada dato mal escrito en su campo y no guarda ninguno", () => {
    const e = falla({
      montos: [{ tipoId: "coop", antes: "800.00", nuevo: "ocho" }, { tipoId: "ptmo", antes: "500.00", nuevo: "99999999" }],
      dias: { antes: 15, nuevo: 16 }, horas: { mixtas: { antes: 0, nuevo: -1 } },
    });
    expect(e.status).toBe(400);
    expect(Object.keys(e.campos!).sort()).toEqual(["coop", "dias", "horas-mixtas", "ptmo"]);
  });
  it("sin ningún cambio, lo dice", () => {
    expect(falla({ montos: [{ tipoId: "coop", antes: "800.00", nuevo: "800" }] }).message).toMatch(/ningún cambio/);
  });
});

describe("cuándo se puede corregir", () => {
  it("sólo en borrador; en lo demás dice qué botón usar", () => {
    expect(bloqueoPorEstado("BORRADOR", null)).toBeNull();
    expect(bloqueoPorEstado("CALCULADA", null)).toMatch(/Volver a borrador/);
    expect(bloqueoPorEstado("APROBADA", null)).toMatch(/Reabrir planilla/);
    expect(bloqueoPorEstado("PAGADA", null)).toMatch(/no se cambian/);
    expect(bloqueoPorEstado("PAGADA", "noviembre de 2026")).toMatch(/Reabrir para corregir/);
  });
});

describe("volver a subir el Excel de antes", () => {
  it("avisa que cambia lo que se corrigió a mano", () => {
    const estados = new Map<string, EstadoCelda>([["id1|coop", { novedad: { id: "n1", monto: money(300), corregido: true }, cadaPlanilla: money(800), otros: money(0) }]]);
    const ctx: ContextoMontos = {
      periodo: PERIODO, tipos: [{ id: "coop", codigo: "COOP", nombre: "Cooperativa" }], noImportables: new Map(), estados, planillas: new Map(),
      empleados: new Map([["0001", { id: "id1", codigo: "0001", nombre: "Ana Prueba", partes: { nombres: "Ana", apellidos: "Prueba" }, sucursalId: "s", departamentoId: "d", tipoPlanilla: "QUINCENAL", cobra: true }]]),
    };
    const importar = (monto: string) => validarMontos(["Codigo Empleado,Empleado,Departamento,Cooperativa (COOP)", `0001,Ana Prueba,Adm,${monto}`].join("\n"), ctx, () => true);
    const avisos = (monto: string) => importar(monto).incidencias.filter((i) => /a mano en el sistema/.test(i.mensaje));
    expect(avisos("800.00")).toHaveLength(1);
    expect(avisos("800.00")[0].mensaje).toMatch(/0001, Cooperativa/);
    expect(avisos("300.00")).toHaveLength(0);
  });
});
