import { describe, expect, it } from "vitest";
import { claveDeParte, contarSeleccion, filtroDeSeleccion, leerPieza, leerSeleccion, piezaDeLinea, planillasDe } from "./seleccion-planillas";

const NIVELES = { division: "sucursal", divisiones: "sucursales", sucursal: "grupo", sucursales: "grupos" };

describe("lo marcado en la lista de Planillas (2026-12-21)", () => {
  it("la clave de cada parte vuelve a leerse igual", () => {
    expect(leerPieza("p1")).toEqual({ clave: "p1", planillaId: "p1", parte: null });
    expect(leerPieza(claveDeParte("p1", "g1", "dN"))).toEqual({ clave: "p1~g1~dN", planillaId: "p1", parte: { grupoId: "g1", divisionId: "dN" } });
    expect(leerPieza(claveDeParte("p1", "g1", null))).toEqual({ clave: "p1~g1~", planillaId: "p1", parte: { grupoId: "g1", divisionId: null } });
    expect(leerPieza(claveDeParte("p1", "g1"))).toEqual({ clave: "p1~g1", planillaId: "p1", parte: { grupoId: "g1" } });
  });

  it("lo que no se entiende se descarta: nunca se toma por la planilla entera", () => {
    for (const mala of ["", "~g1", "p1~", "p1~~dN", "p1~g1~dN~x", "p1 or 1=1", "p1~g1~d N", "x".repeat(65)]) expect(leerPieza(mala)).toBeNull();
    expect(leerSeleccion("p1~~dN, p2")).toEqual({ piezas: [{ clave: "p2", planillaId: "p2", parte: null }], invalidas: 1 });
    expect(leerSeleccion(null)).toEqual({ piezas: [], invalidas: 0 });
  });

  it("nadie entra dos veces: con la planilla entera sobran sus partes, y con el grupo, sus sucursales", () => {
    const claves = (t: string) => leerSeleccion(t).piezas.map((x) => x.clave);
    expect(claves("p1~g1~dN,p1,p1,p2~g1~dN")).toEqual(["p1", "p2~g1~dN"]);
    expect(claves("p1~g1~dN,p1~g1~,p1~g1,p1~g2~dX")).toEqual(["p1~g1", "p1~g2~dX"]);
    expect(planillasDe(leerSeleccion("p1~g1~dN,p1~g1~dS,p2").piezas)).toEqual(["p1", "p2"]);
  });

  it("el filtro mira dónde estaba al pagarse y, en las líneas antiguas, dónde está hoy", () => {
    expect(filtroDeSeleccion(leerSeleccion("p1,p2~g1~dN").piezas)).toEqual({ OR: [
      { planillaId: { in: ["p1"] } },
      { planillaId: "p2", departamentoId: { not: null }, sucursalId: "g1", divisionId: "dN" },
      { planillaId: "p2", OR: [{ departamentoId: null }, { sucursalId: null }], empleado: { sucursalId: "g1", departamento: { divisionId: "dN" } } },
    ] });
    // Sin sucursal asignada: null de verdad, no «cualquiera».
    expect(filtroDeSeleccion(leerSeleccion("p2~g1~").piezas).OR![1]).toEqual({ planillaId: "p2", departamentoId: { not: null }, sucursalId: "g1", divisionId: null });
    expect(filtroDeSeleccion(leerSeleccion("p2~g1").piezas).OR![1]).toEqual({ planillaId: "p2", departamentoId: { not: null }, sucursalId: "g1" });
    // Nada marcado no es «todo».
    expect(filtroDeSeleccion([])).toEqual({ OR: [{ planillaId: { in: [] } }] });
  });

  it("cada línea cuenta en lo que se marcó", () => {
    const { piezas } = leerSeleccion("p1,p2~g1~dN,p2~g1~,p3~g1");
    const de = (planillaId: string, grupoId: string, divisionId: string | null) => piezaDeLinea(piezas, { planillaId, grupoId, divisionId })?.clave ?? null;
    expect([de("p1", "g9", "dX"), de("p2", "g1", "dN"), de("p2", "g1", null), de("p2", "g1", "dS"), de("p3", "g1", "dS"), de("p3", "g2", null)])
      .toEqual(["p1", "p2~g1~dN", "p2~g1~", null, "p3~g1", null]);
  });

  it("dice cuántas planillas y cuántas sucursales", () => {
    expect(contarSeleccion(["p1"], NIVELES, ["marcada", "marcadas"])).toBe("1 planilla marcada");
    expect(contarSeleccion(["p1", "p2"], NIVELES, ["marcada", "marcadas"])).toBe("2 planillas marcadas");
    expect(contarSeleccion(["p1~g1~dN"], NIVELES, ["marcada", "marcadas"])).toBe("1 sucursal marcada");
    expect(contarSeleccion(["p1", "p2~g1~dN", "p2~g1~"], NIVELES, ["marcada", "marcadas"])).toBe("1 planilla y 2 sucursales marcadas");
    expect(contarSeleccion(["p1", "p2~g1", "p2~g2~dN"], NIVELES)).toBe("1 planilla, 1 grupo y 1 sucursal");
  });
});
