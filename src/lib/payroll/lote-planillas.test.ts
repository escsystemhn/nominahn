import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import {
  accionesDisponibles,
  motivoOmitida,
  nombresDeUnidades,
  repartirLote,
  comoIncluir,
  unidadesSinPlanilla,
  unirNombres,
  type EmpleadoDelPeriodo,
  type PlanillaDelPeriodo,
} from "@/lib/payroll/lote-planillas";

describe("acciones por lote (fase 2, 2026-11-24)", () => {
  const marcadas = [
    { id: "a", estado: "BORRADOR" as const, neto: 1000.1 },
    { id: "b", estado: "BORRADOR" as const, neto: 2000.2 },
    { id: "c", estado: "CALCULADA" as const, neto: 500 },
    { id: "d", estado: "APROBADA" as const, neto: 700 },
    { id: "e", estado: "PAGADA" as const, neto: 900 },
  ];

  it("confirmar toma los borradores, suma su neto al centavo y dice por qué omite los demás", () => {
    const r = repartirLote("confirmar", marcadas);
    expect(r.van.map((m) => m.id)).toEqual(["a", "b"]);
    expect(r.neto).toBe(3000.3);
    expect(r.omitidas.map((m) => [m.id, m.motivo])).toEqual([
      ["c", "ya está confirmada"], ["d", "ya está aprobada"], ["e", "ya está pagada"],
    ]);
  });

  it("aprobar sólo las confirmadas; pagar sólo las aprobadas", () => {
    expect(repartirLote("aprobar", marcadas).van.map((m) => m.id)).toEqual(["c"]);
    expect(motivoOmitida("aprobar", "BORRADOR")).toBe("todavía está en borrador");
    expect(repartirLote("pagar", marcadas).van.map((m) => m.id)).toEqual(["d"]);
    expect(motivoOmitida("pagar", "CALCULADA")).toBe("todavía no está aprobada");
    expect(motivoOmitida("pagar", "ANULADA")).toBe("está anulada");
  });

  it("la barra ofrece sólo lo que la cuenta puede hacer y tiene algo que hacer", () => {
    expect(accionesDisponibles(marcadas, ["planillas.calcular", "planillas.aprobar", "planillas.pagar"])).toEqual([
      { accion: "recalcular", cuantas: 2 }, { accion: "confirmar", cuantas: 2 }, { accion: "aprobar", cuantas: 1 }, { accion: "pagar", cuantas: 1 },
    ]);
    // Quien aprueba no paga: separación de funciones.
    expect(accionesDisponibles(marcadas, ["planillas.aprobar"]).map((x) => x.accion)).toEqual(["aprobar"]);
    expect(accionesDisponibles([{ id: "x", estado: "PAGADA", neto: 1 }], ["planillas.calcular", "planillas.aprobar", "planillas.pagar"])).toEqual([]);
  });

  it("une los nombres como se dicen", () => {
    expect(unirNombres([])).toBe("");
    expect(unirNombres(["Norte"])).toBe("Norte");
    expect(unirNombres(["Norte", "Sur"])).toBe("Norte y Sur");
    expect(unirNombres(["Centro", "Norte", "Sur"])).toBe("Centro, Norte y Sur");
  });
});

describe("sucursales sin planilla en un período", () => {
  const emp = (id: string, divisionId: string | null, division: string | null, sucursalId = "g1", sucursal = "Grupo Uno"): EmpleadoDelPeriodo =>
    ({ id, codigo: `E-${id}`, nombre: `Persona ${id}`, sinDias: false, empresaId: "e1", sucursalId, sucursal, divisionId, division });
  const empleados = [
    emp("1", "dN", "Norte"), emp("2", "dN", "Norte"),
    emp("3", "dS", "Sur"), emp("4", "dS", "Sur"),
    emp("5", "dC", "Centro"),
    emp("6", null, null, "g2", "Grupo Dos"),
  ];
  const planillas: PlanillaDelPeriodo[] = [
    { id: "pN", estado: "BORRADOR", empresaId: "e1", sucursalId: "g1", divisionId: "dN", departamentoId: null },
  ];

  it("agrupa a quien no está en ninguna planilla por su sucursal; si la sucursal ya tiene la suya, son personas que quedaron fuera", () => {
    // 1 está en la planilla de Norte; 2 entró después.
    const u = unidadesSinPlanilla(empleados, new Set(["1"]), planillas, true);
    expect(u.map((x) => [x.grupo, x.nombre, x.empleados, x.planilla?.id ?? null])).toEqual([
      ["Grupo Dos", "Grupo Dos", 1, null],
      ["Grupo Uno", "Centro", 1, null],
      ["Grupo Uno", "Norte", 1, "pN"],
      ["Grupo Uno", "Sur", 2, null],
    ]);
    expect(u.find((x) => x.nombre === "Sur")).toMatchObject({ empresaId: "e1", sucursalId: "g1", divisionId: "dS" });
  });

  it("dice quiénes son, por nombre, y a quién no lo incluiría un recálculo", () => {
    const u = unidadesSinPlanilla([...empleados.slice(1), { ...empleados[0], sinDias: true }], new Set(["3"]), planillas, true);
    expect(u.find((x) => x.nombre === "Norte")?.personas).toEqual([
      { id: "1", codigo: "E-1", nombre: "Persona 1", sinDias: true },
      { id: "2", codigo: "E-2", nombre: "Persona 2", sinDias: false },
    ]);
    for (const x of u) expect(x.personas).toHaveLength(x.empleados);
  });

  it("cómo incluirlo depende de la planilla, y sólo nombra botones que existen en ella", () => {
    const botones = (t: string) => [...t.matchAll(/«([^»]+)»/g)].map((m) => m[1]);
    expect(botones(comoIncluir("BORRADOR", 1))).toEqual(["Recalcular"]);
    expect(botones(comoIncluir("CALCULADA", 1))).toEqual(["Volver a borrador", "Recalcular"]);
    expect(botones(comoIncluir("APROBADA", 1))).toEqual(["Reabrir planilla", "Volver a borrador", "Recalcular"]);
    expect(botones(comoIncluir("PAGADA", 1, true))).toEqual(["Reabrir para corregir", "Recalcular"]);
    expect(botones(comoIncluir("PAGADA", 1))).toEqual([]);
    expect(comoIncluir("PAGADA", 2)).toContain("Para incluirlos hay que anularla y generarla de nuevo");
    const acciones = readFileSync(fileURLToPath(new URL("../../components/payroll/PlanillaActions.tsx", import.meta.url)), "utf8");
    for (const b of ["Recalcular", "Volver a borrador", "Reabrir planilla", "Reabrir para corregir"]) expect(acciones).toMatch(new RegExp(`^\\s*${b}\\s*$`, "m"));
  });

  it("quien no tiene sucursal en un grupo que sí las usa no arrastra a todo el grupo", () => {
    const suelto = emp("7", null, null);
    const de = (u: ReturnType<typeof unidadesSinPlanilla>) => u.map((x) => [x.nombre, x.empleados, x.sinDivision, x.planilla?.id ?? null]);
    // Antes salía como «Grupo Uno» para generar, y su planilla era la de las tres sucursales.
    expect(de(unidadesSinPlanilla([...empleados, suelto], new Set(), [], true))).toEqual([
      ["Grupo Dos", 1, false, null], ["Centro", 1, false, null], ["Grupo Uno", 1, true, null], ["Norte", 2, false, null], ["Sur", 2, false, null],
    ]);
    // Con un filtro que sólo lo deja a él, igual: lo dice el resto del grupo.
    expect(de(unidadesSinPlanilla([suelto], new Set(), [], true, ["g1"]))).toEqual([["Grupo Uno", 1, true, null]]);
    expect(de(unidadesSinPlanilla([suelto], new Set(), planillas, true))).toEqual([["Grupo Uno", 1, true, null]]);
    // Un grupo donde nadie tiene sucursal se genera entero, como siempre.
    expect(de(unidadesSinPlanilla([suelto], new Set(), [], true))).toEqual([["Grupo Uno", 1, false, null]]);
  });

  it("si la planilla es de todo el grupo o de toda la empresa, le toca ésa y no otra de su sucursal", () => {
    const grupo: PlanillaDelPeriodo = { id: "pG", estado: "PAGADA", empresaId: "e1", sucursalId: "g1", divisionId: null, departamentoId: null,
      conGenteDe: [{ sucursalId: "g1", divisionId: "dN" }, { sucursalId: "g1", divisionId: "dS" }, { sucursalId: "g1", divisionId: "dC" }] };
    const nuevos = new Set(["1", "2", "3", "5", "6"]); // falta uno de Sur
    expect(unidadesSinPlanilla(empleados, nuevos, [grupo], true).map((x) => [x.nombre, x.divisionId, x.empleados, x.planilla?.id])).toEqual([["Grupo Uno", null, 1, "pG"]]);
    const empresa: PlanillaDelPeriodo = { id: "pE", estado: "BORRADOR", empresaId: "e1", sucursalId: null, divisionId: null, departamentoId: null, conGenteDe: [...grupo.conGenteDe!, { sucursalId: "g2", divisionId: null }] };
    // Uno de cada grupo, en un solo aviso: es una sola planilla.
    expect(unidadesSinPlanilla(empleados, new Set(["1", "2", "3", "5"]), [empresa], true).map((x) => [x.nombre, x.empleados, x.planilla?.id])).toEqual([["Toda la empresa", 2, "pE"]]);
    // Anulada o de un departamento, no cuenta.
    expect(unidadesSinPlanilla(empleados, nuevos, [{ ...grupo, estado: "ANULADA" }], true)[0]).toMatchObject({ nombre: "Sur", planilla: null });
    expect(unidadesSinPlanilla(empleados, nuevos, [{ ...grupo, departamentoId: "x" }], true)[0]).toMatchObject({ nombre: "Sur", planilla: null });
  });

  it("si en la planilla del grupo o de la empresa no hay nadie de su sucursal, la suya se genera aparte", () => {
    // Sur entera sin pagar, con una planilla del grupo que sólo tiene gente de Norte y Centro: no choca con nadie.
    const conGenteDe = [{ sucursalId: "g1", divisionId: "dN" }, { sucursalId: "g1", divisionId: "dC" }];
    const enElla = new Set(["1", "2", "5", "6"]);
    const base = { estado: "APROBADA" as const, empresaId: "e1", divisionId: null, departamentoId: null, conGenteDe };
    for (const p of [{ ...base, id: "pG", sucursalId: "g1" }, { ...base, id: "pE", sucursalId: null }]) {
      expect(unidadesSinPlanilla(empleados, enElla, [p], true).map((x) => [x.nombre, x.divisionId, x.empleados, x.planilla])).toEqual([["Sur", "dS", 2, null]]);
    }
    // Sin el nivel División se mira el grupo.
    const deTodos: PlanillaDelPeriodo = { ...base, id: "pE", sucursalId: null };
    expect(unidadesSinPlanilla(empleados, new Set(["1", "2", "3", "4", "5"]), [deTodos], false).map((x) => [x.nombre, x.planilla])).toEqual([["Grupo Dos", null]]);
    expect(unidadesSinPlanilla(empleados, new Set(["1", "2", "5", "6"]), [deTodos], false).map((x) => [x.nombre, x.planilla?.id])).toEqual([["Toda la empresa", "pE"]]);
  });

  it("sin el nivel División, la unidad es el grupo", () => {
    const u = unidadesSinPlanilla(empleados, new Set(), [], false);
    expect(u.map((x) => [x.nombre, x.empleados, x.divisionId])).toEqual([["Grupo Dos", 1, null], ["Grupo Uno", 5, null]]);
  });

  it("todos en alguna planilla: no falta nada, sea cual sea el alcance de esa planilla", () => {
    expect(unidadesSinPlanilla(empleados, new Set(empleados.map((e) => e.id)), [], true)).toEqual([]);
  });

  it("los nombres llevan el grupo sólo si hay más de uno", () => {
    const u = unidadesSinPlanilla(empleados, new Set(), [], true);
    expect(nombresDeUnidades(u)).toEqual(["Grupo Dos", "Grupo Uno / Centro", "Grupo Uno / Norte", "Grupo Uno / Sur"]);
    expect(nombresDeUnidades(u.filter((x) => x.grupo === "Grupo Uno"))).toEqual(["Centro", "Norte", "Sur"]);
  });
});
