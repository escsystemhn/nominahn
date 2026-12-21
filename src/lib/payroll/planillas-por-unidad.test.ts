import { describe, it, expect } from "vitest";
import { money } from "@/lib/payroll/money";
import type { EstadoLista, PlanillaResumen } from "@/lib/payroll/planillas-por-periodo";
import { filasPorUnidad, type ParteDePlanilla } from "@/lib/payroll/planillas-por-unidad";
import { leerVerPor } from "@/lib/payroll/vista-planilla";

const T = { todaLaEmpresa: "Todos los grupos", sinDivision: "Sin sucursal asignada", divisiones: "sucursales" };

let n = 0;
function pl(grupo: string | null, division: string | null, neto: number, opc: { partes?: ParteDePlanilla[]; estado?: EstadoLista; empleados?: number; departamento?: string } = {}): PlanillaResumen {
  return {
    id: `p${++n}`, tipo: "QUINCENAL", desde: "2026-11-01", hasta: "2026-11-15", estado: opc.estado ?? "PAGADA",
    bruto: neto + 100, deducciones: 100, neto, empleados: opc.empleados ?? 1,
    alcance: [grupo ?? T.todaLaEmpresa, division, opc.departamento].filter(Boolean).join(" / "),
    unidad: { grupoId: grupo, grupo, divisionId: division, division, departamento: opc.departamento ?? null },
    partes: opc.partes,
  };
}
const parte = (grupo: string, division: string | null, empleados: number, neto: number): ParteDePlanilla =>
  ({ grupoId: grupo, grupo, divisionId: division, division, empleados, bruto: money(neto + 100), deducciones: money(100), neto: money(neto) });

const ver = (ps: PlanillaResumen[], por: "grupo" | "sucursal" | null) => {
  const { rotulo, bloques } = filasPorUnidad(ps, por, T);
  return {
    rotulo,
    filas: bloques.map((b) => [b.nombre, b.detalle, b.resumen.empleados, b.resumen.neto.toNumber(), b.abierto,
      b.hijos.map((h) => (h.tipo === "parte" ? [h.nombre, h.parte.empleados, h.parte.neto.toNumber()] : [h.nombre, h.planilla.empleados, Number(h.planilla.neto)]))]),
  };
};

describe("planillas por grupo o por sucursal (2026-12-21)", () => {
  // Dos quincenas con lo mismo: una planilla por sucursal, y una de todo el grupo.
  const porSucursal = [
    pl("Alfa", "Norte", 1000, { empleados: 17 }), pl("Alfa", "Oeste", 200, { empleados: 3 }), pl("Alfa", "Sur", 50, { empleados: 1 }),
    pl("Beta", "Única", 300, { empleados: 4 }),
  ];
  const porGrupo = [
    pl("Alfa", null, 1250, { empleados: 21, partes: [parte("Alfa", "Sur", 1, 50), parte("Alfa", "Norte", 17, 1000), parte("Alfa", "Oeste", 3, 200)] }),
    pl("Beta", "Única", 300, { empleados: 4 }),
  ];

  it("por sucursal, las dos quincenas dicen lo mismo, se hayan generado como se hayan generado", () => {
    const filas = [["Norte", 17, 1000], ["Oeste", 3, 200], ["Sur", 1, 50]];
    expect(ver(porSucursal, "sucursal").filas).toEqual([["Alfa", "3 planillas", 21, 1250, true, filas], ["Beta / Única", null, 4, 300, true, []]]);
    expect(ver(porGrupo, "sucursal").filas).toEqual([["Alfa", "Una planilla para 3 sucursales", 21, 1250, true, filas], ["Beta / Única", null, 4, 300, true, []]]);
  });

  it("por grupo, una fila por grupo con su suma y sus sucursales cerradas", () => {
    for (const ps of [porSucursal, porGrupo]) {
      const { filas } = ver(ps, "grupo");
      expect(filas.map((f) => [f[0], f[2], f[3], f[4]])).toEqual([["Alfa", 21, 1250, false], ["Beta", 4, 300, true]]);
      expect(filas[1][1]).toBe("Única");
    }
  });

  it("quien se pagó sin sucursal va al final, con su nombre", () => {
    const ps = [pl("Alfa", null, 1100, { partes: [parte("Alfa", null, 1, 100), parte("Alfa", "Sur", 2, 1000)] }), pl("Beta", "Única", 1)];
    expect(ver(ps, "sucursal").filas[0]).toEqual(["Alfa", "Una sola planilla", 1, 1100, true, [["Sur", 2, 1000], ["Sin sucursal asignada", 1, 100]]]);
  });

  it("cada sucursal de una planilla de varias se marca con su clave, también vista por grupo", () => {
    const claves = (p: PlanillaResumen, por: "grupo" | "sucursal") =>
      filasPorUnidad([p, pl("Beta", "Única", 1)], por, T).bloques.flatMap((b) => b.hijos).map((h) => (h.tipo === "parte" ? h.seleccion.replace(p.id, "P") : "?"));
    const deGrupo = pl("Alfa", null, 1100, { partes: [parte("Alfa", null, 1, 100), parte("Alfa", "Sur", 2, 1000)] });
    for (const por of ["grupo", "sucursal"] as const) expect(claves(deGrupo, por)).toEqual(["P~Alfa~Sur", "P~Alfa~"]);
    // La de toda la empresa vista por grupo: cada fila es el grupo entero.
    const deTodos = pl(null, null, 600, { partes: [parte("Beta", null, 3, 300), parte("Alfa", "Sur", 1, 100), parte("Alfa", "Norte", 2, 200)] });
    expect(claves(deTodos, "grupo")).toEqual(["P~Alfa", "P~Beta"]);
    expect(claves(deTodos, "sucursal")).toEqual(["P~Alfa~Norte", "P~Alfa~Sur", "P~Beta~"]);
  });

  it("un grupo sin sucursales, o con toda su gente en una, es una fila sola", () => {
    const ps = [pl("Alfa", null, 10, { partes: [parte("Alfa", null, 5, 10)] }), pl("Beta", null, 20, { partes: [parte("Beta", "Única", 5, 20)] })];
    expect(ver(ps, "sucursal").filas).toEqual([["Alfa", null, 1, 10, true, []], ["Beta", null, 1, 20, true, []]]);
  });

  it("la de toda la empresa se reparte por grupo o por sucursal, siempre abierta", () => {
    const ps = [pl(null, null, 600, { partes: [parte("Beta", null, 3, 300), parte("Alfa", "Sur", 1, 100), parte("Alfa", "Norte", 2, 200)] })];
    expect(ver(ps, "grupo").filas).toEqual([["Todos los grupos", "Una sola planilla", 1, 600, true, [["Alfa", 3, 300], ["Beta", 3, 300]]]]);
    expect(ver(ps, "sucursal").filas[0][5]).toEqual([["Alfa / Norte", 2, 200], ["Alfa / Sur", 1, 100], ["Beta", 3, 300]]);
  });

  it("anulada y reemitida de otra forma: se ven las dos, y sólo suma la vigente", () => {
    const partes = [parte("Alfa", "Norte", 1, 100), parte("Alfa", "Sur", 1, 100)];
    const { bloques } = filasPorUnidad([pl("Alfa", null, 200, { estado: "ANULADA", partes }), pl("Alfa", "Norte", 100), pl("Alfa", "Sur", 100)], "sucursal", T);
    expect(bloques).toHaveLength(1);
    expect(bloques[0].resumen.neto.toNumber()).toBe(200);
    expect(bloques[0].hijos.map((h) => [h.tipo, h.nombre, h.nivel])).toEqual([
      ["planilla", "Todo el grupo", 1], ["parte", "Norte", 2], ["parte", "Sur", 2], ["planilla", "Norte", 1], ["planilla", "Sur", 1],
    ]);
  });

  it("las sucursales de un solo grupo: la lista corta, con el grupo arriba; por grupo, se juntan", () => {
    const ps = [pl("Alfa", "Norte", 1), pl("Alfa", "Sur", 2, { departamento: "Ventas" })];
    expect(ver(ps, "sucursal")).toEqual({ rotulo: "Alfa", filas: [["Norte", null, 1, 1, true, []], ["Sur / Ventas", null, 1, 2, true, []]] });
    expect(ver(ps, null).rotulo).toBe("Alfa");
    expect(ver(ps, "grupo").filas.map((f) => f[0])).toEqual(["Alfa"]);
  });

  it("sin el nivel de sucursales, cada planilla en su fila, como antes", () => {
    const ps = [pl("Alfa", null, 1), pl("Beta", null, 2)];
    expect(ver(ps, null)).toEqual({ rotulo: null, filas: [["Alfa", null, 1, 1, true, []], ["Beta", null, 1, 2, true, []]] });
  });

  it("la preferencia guardada, y por sucursal si no hay o no se entiende", () => {
    expect([leerVerPor("grupo"), leerVerPor("sucursal"), leerVerPor(undefined), leerVerPor("x")]).toEqual(["grupo", "sucursal", "sucursal", "sucursal"]);
  });
});
