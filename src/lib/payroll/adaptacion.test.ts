import { describe, it, expect } from "vitest";
import { leerAdaptacion, nombreDelMes, plazoAdaptacion, puedeReabrirPagada, textoAdaptacion, type Adaptacion } from "./adaptacion";
import { validarTransicion } from "./estado-planilla";

const dia = (s: string) => new Date(`${s}T00:00:00.000Z`);
const NOV: Adaptacion = { activa: true, mes: "2026-11", hasta: null };
const pagada = (fin: string) => ({ estado: "PAGADA", fechaFin: dia(fin) });

describe("período de adaptación: reabrir planillas pagadas del primer mes (pedido del 2026-12-07)", () => {
  it("lo guardado se lee; dañado o sin mes, apagado", () => {
    expect(leerAdaptacion(textoAdaptacion(NOV))).toEqual(NOV);
    expect(leerAdaptacion(textoAdaptacion({ activa: false, mes: "2026-11", hasta: "2026-12-20" }))).toEqual({ activa: false, mes: "2026-11", hasta: "2026-12-20" });
    expect(leerAdaptacion(null)).toBeNull();
    expect(leerAdaptacion("{no es json")).toBeNull();
    expect(leerAdaptacion(JSON.stringify({ activa: true, mes: "noviembre" }))).toBeNull();
    // Una fecha dañada no cierra nada: queda sin fecha.
    expect(leerAdaptacion(JSON.stringify({ activa: true, mes: "2026-11", hasta: "2026-13-40" }))).toEqual(NOV);
  });

  it("las pagadas de noviembre, sin fecha límite: mientras esté encendido", () => {
    for (const fin of ["2026-11-15", "2026-11-30", "2026-11-01"]) expect(puedeReabrirPagada(pagada(fin), NOV, dia("2027-03-01"))).toEqual({ ok: true });
  });

  it("las de otro mes, no: «tendrá que anularse»", () => {
    const r = puedeReabrirPagada(pagada("2026-12-15"), NOV, dia("2026-12-16"));
    expect(r).toEqual({ ok: false, motivo: "Una planilla pagada sólo se puede anular: el período de adaptación es para las planillas de noviembre de 2026." });
    expect(puedeReabrirPagada(pagada("2026-10-31"), NOV, dia("2026-12-01")).ok).toBe(false);
  });

  it("apagado o sin configurar, ninguna", () => {
    expect(puedeReabrirPagada(pagada("2026-11-30"), { ...NOV, activa: false }, dia("2026-12-07")).ok).toBe(false);
    expect(puedeReabrirPagada(pagada("2026-11-30"), null, dia("2026-12-07")).ok).toBe(false);
  });

  it("con fecha límite: hasta ese día inclusive", () => {
    const hasta = { ...NOV, hasta: "2026-12-20" };
    expect(puedeReabrirPagada(pagada("2026-11-30"), hasta, dia("2026-12-20")).ok).toBe(true);
    expect(puedeReabrirPagada(pagada("2026-11-30"), hasta, dia("2026-12-21"))).toEqual({ ok: false, motivo: "Una planilla pagada sólo se puede anular: el período de adaptación terminó el 20/12/2026." });
  });

  it("sólo las pagadas: una aprobada ya se reabre como siempre", () => {
    expect(puedeReabrirPagada({ estado: "APROBADA", fechaFin: dia("2026-11-30") }, NOV, dia("2026-12-07")).ok).toBe(false);
  });

  it("cómo se dice", () => {
    expect(nombreDelMes("2026-11")).toBe("noviembre de 2026");
    expect(plazoAdaptacion(NOV)).toBe("mientras el período de adaptación esté encendido");
    expect(plazoAdaptacion({ ...NOV, hasta: "2026-12-20" })).toBe("hasta el 20/12/2026");
  });
});

describe("la transición pagada → borrador", () => {
  const ADMIN = ["planillas.anular_pagada"];
  it("sin el período de adaptación, una pagada sólo se anula", () => {
    expect(validarTransicion("PAGADA", "BORRADOR", ADMIN, { motivo: "x" }).ok).toBe(false);
    expect(validarTransicion("PAGADA", "ANULADA", ADMIN, { motivo: "x" }).ok).toBe(true);
  });
  it("en el período: con el permiso de anular pagadas y con motivo", () => {
    expect(validarTransicion("PAGADA", "BORRADOR", ADMIN, { motivo: "Cooperativa a otra persona", adaptacion: true })).toEqual({ ok: true, requiereMotivo: true });
    expect(validarTransicion("PAGADA", "BORRADOR", ADMIN, { motivo: " ", adaptacion: true })).toMatchObject({ ok: false, status: 422 });
    expect(validarTransicion("PAGADA", "BORRADOR", ["planillas.reabrir", "planillas.calcular"], { motivo: "x", adaptacion: true })).toMatchObject({ ok: false, status: 403 });
  });
  it("el período no abre otros pasos: pagada → confirmada o aprobada sigue cerrado", () => {
    expect(validarTransicion("PAGADA", "CALCULADA", ADMIN, { motivo: "x", adaptacion: true }).ok).toBe(false);
    expect(validarTransicion("PAGADA", "APROBADA", ADMIN, { motivo: "x", adaptacion: true }).ok).toBe(false);
  });
});
