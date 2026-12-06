import { describe, expect, it } from "vitest";
import { resumenDeRevision, revisarPlanilla, type LineaRevision } from "./revision-planilla";
import { sumar } from "./money";

function linea(empleadoId: string, neto: number, cambios: Partial<LineaRevision> = {}): LineaRevision {
  return {
    empleadoId,
    nombre: empleadoId,
    salarioBase: 10000,
    diasTrabajados: 15,
    horasExtra: 0,
    totalBruto: neto + 1000,
    totalDeducciones: 1000,
    salarioNeto: neto,
    tieneCuenta: true,
    tieneCorreo: true,
    ...cambios,
  };
}

/** El puente debe llevar del neto anterior al actual, al centavo. */
function cuadra(r: ReturnType<typeof revisarPlanilla>) {
  const suma = sumar(r.netoAnterior, ...r.puente.map((p) => p.monto));
  expect(suma.toFixed(2)).toBe(r.netoActual.toFixed(2));
}

describe("revisarPlanilla: el puente", () => {
  it("sin anterior no compara, pero sigue revisando la planilla", () => {
    const r = revisarPlanilla([linea("a", 1000, { tieneCuenta: false })], null);
    expect(r.hayAnterior).toBe(false);
    expect(r.puente).toEqual([]);
    expect(r.proporcion).toBeNull();
    expect(r.entran).toEqual([]);
    expect(r.puntos.map((p) => p.clave)).toEqual(["sin-cuenta"]);
  });

  it("una planilla idéntica no tiene partidas", () => {
    const r = revisarPlanilla([linea("a", 1000)], [linea("a", 1000)]);
    expect(r.puente).toEqual([]);
    expect(r.diferencia.isZero()).toBe(true);
    expect(r.sinCambio).toBe(1);
    expect(r.cambios).toEqual([]);
  });

  it("explica quién entra, quién sale y qué cambió en quienes siguen", () => {
    const r = revisarPlanilla(
      [linea("sigue", 1200, { totalBruto: 2400, totalDeducciones: 1200 }), linea("entra", 500)],
      [linea("sigue", 1000, { totalBruto: 2000, totalDeducciones: 1000 }), linea("sale", 700)]
    );
    expect(r.puente.map((p) => [p.clave, p.personas, p.monto.toFixed(2)])).toEqual([
      ["entran", 1, "500.00"],
      ["salen", 1, "-700.00"],
      ["ingresos", undefined, "400.00"],
      ["deducciones", undefined, "-200.00"],
    ]);
    expect(r.netoAnterior.toFixed(2)).toBe("1700.00");
    expect(r.netoActual.toFixed(2)).toBe("1700.00");
    cuadra(r);
  });

  it("cuadra al centavo con montos que en coma flotante se descuadran", () => {
    const actual = [0.1, 0.2, 1234.57, 9999.99].map((n, i) => linea(`e${i}`, n + 0.03, { totalBruto: n + 500.03, totalDeducciones: 500 }));
    const anterior = [0.3, 0.1, 1200.01, 10000.1].map((n, i) => linea(`e${i}`, n, { totalBruto: n + 450, totalDeducciones: 450 }));
    cuadra(revisarPlanilla(actual, anterior));
  });

  it("lo que neto, bruto y deducciones no explican queda como otros ajustes", () => {
    const r = revisarPlanilla(
      [linea("a", 1100, { totalBruto: 2000, totalDeducciones: 1000 })],
      [linea("a", 1000, { totalBruto: 2000, totalDeducciones: 1000 })]
    );
    expect(r.puente.map((p) => [p.clave, p.monto.toFixed(2)])).toEqual([["otros", "100.00"]]);
    cuadra(r);
  });
});

describe("revisarPlanilla: quién cambió", () => {
  it("ordena de mayor a menor cambio, sin importar el signo", () => {
    const r = revisarPlanilla([linea("a", 1100), linea("b", 500), linea("c", 1010)], [linea("a", 1000), linea("b", 1000), linea("c", 1000)]);
    expect(r.cambios.map((c) => c.empleadoId)).toEqual(["b", "a", "c"]);
    expect(r.cambios[0].diferencia.toFixed(2)).toBe("-500.00");
  });

  it("dice por qué cambió cada persona", () => {
    const r = revisarPlanilla(
      [linea("a", 1500, { salarioBase: 12000, diasTrabajados: 12, horasExtra: 5, totalBruto: 2600, totalDeducciones: 1100 })],
      [linea("a", 1000, { salarioBase: 10000, diasTrabajados: 15, horasExtra: 0, totalBruto: 2000, totalDeducciones: 1000 })]
    );
    expect(r.cambios[0].motivos).toEqual([
      expect.stringMatching(/^Salario de L\s10,000\.00 a L\s12,000\.00$/),
      "12 días, antes 15",
      "5.0 h extra, antes 0.0",
      expect.stringMatching(/^Deducciones suben L\s100\.00$/),
    ]);
  });

  it("si sólo cambió el bruto, lo nombra como ingresos", () => {
    const r = revisarPlanilla([linea("a", 1300, { totalBruto: 2300 })], [linea("a", 1000, { totalBruto: 2000 })]);
    expect(r.cambios[0].motivos).toEqual([expect.stringMatching(/^Ingresos suben L\s300\.00$/)]);
  });

  it("marca los cambios grandes, incluso desde cero", () => {
    const r = revisarPlanilla([linea("a", 1260), linea("b", 1240), linea("c", 100)], [linea("a", 1000), linea("b", 1000), linea("c", 0)]);
    const grande = Object.fromEntries(r.cambios.map((c) => [c.empleadoId, c.grande]));
    expect(grande).toEqual({ a: true, b: false, c: true });
    expect(r.puntos.find((p) => p.clave === "cambio-grande")?.personas.map((p) => p.empleadoId)).toEqual(["a", "c"]);
  });
});

describe("revisarPlanilla: puntos por revisar", () => {
  it("señala neto en cero, deducciones altas, sin cuenta y sin correo", () => {
    const r = revisarPlanilla(
      [
        linea("cero", 0, { totalBruto: 1000, totalDeducciones: 1000 }),
        linea("negativo", -5, { totalBruto: 1000, totalDeducciones: 1005 }),
        linea("alta", 400, { totalBruto: 1000, totalDeducciones: 600 }),
        linea("mitad", 500, { totalBruto: 1000, totalDeducciones: 500 }),
        linea("nocuenta", 900, { tieneCuenta: false }),
        linea("nocorreo", 900, { tieneCorreo: false }),
      ],
      null
    );
    const de = (clave: string) => r.puntos.find((p) => p.clave === clave)?.personas.map((p) => p.empleadoId);
    expect(de("neto-cero")).toEqual(["cero", "negativo"]);
    expect(de("deducciones-altas")).toEqual(expect.arrayContaining(["alta", "cero", "negativo"]));
    expect(de("deducciones-altas")).not.toContain("mitad");
    expect(de("sin-cuenta")).toEqual(["nocuenta"]);
    expect(de("sin-correo")).toEqual(["nocorreo"]);
  });

  it("una planilla sin novedades no tiene puntos", () => {
    expect(revisarPlanilla([linea("a", 1000)], [linea("a", 1000)]).puntos).toEqual([]);
  });
});

describe("revisarPlanilla: cada descuento frente a la anterior", () => {
  const COOP = (monto: number) => ({ COOP: { nombre: "Cooperativa", monto } });
  const de = (r: ReturnType<typeof revisarPlanilla>, clave: string) => r.puntos.find((p) => p.clave === clave)?.personas;

  it("un monto 3 o más veces mayor o menor, con L 500 o más de diferencia: error de dedo", () => {
    const r = revisarPlanilla(
      [
        linea("dedo", 1000, { porTipo: COOP(5000) }),       // 500 → 5,000
        linea("baja", 1000, { porTipo: COOP(100) }),        // 1,000 → 100
        linea("poco", 1000, { porTipo: COOP(300) }),        // 100 → 300: tres veces, pero sólo L 200
        linea("doble", 1000, { porTipo: COOP(2000) }),      // 1,000 → 2,000: el doble no alcanza
      ],
      [
        linea("dedo", 1000, { porTipo: COOP(500) }),
        linea("baja", 1000, { porTipo: COOP(1000) }),
        linea("poco", 1000, { porTipo: COOP(100) }),
        linea("doble", 1000, { porTipo: COOP(1000) }),
      ],
    );
    expect(de(r, "deduccion-multiplicada")).toEqual([
      { empleadoId: "baja", nombre: "baja", detalle: expect.stringMatching(/^Cooperativa: L\s100\.00, antes L\s1,000\.00$/) },
      { empleadoId: "dedo", nombre: "dedo", detalle: expect.stringMatching(/^Cooperativa: L\s5,000\.00, antes L\s500\.00$/) },
    ]);
  });

  it("el mismo tipo y monto que deja una persona y aparece en otra: ¿se cargó a quien no era?", () => {
    const r = revisarPlanilla(
      [linea("ana", 1000, { porTipo: {} }), linea("luis", 1000, { porTipo: { ...COOP(750), SEG: { nombre: "Seguro", monto: 300 } } })],
      [linea("ana", 1000, { porTipo: COOP(750) }), linea("luis", 1000, { porTipo: {} })],
    );
    expect(de(r, "deduccion-cambia-de-persona")).toEqual([
      { empleadoId: "luis", nombre: "luis", detalle: expect.stringMatching(/^Cooperativa de L\s750\.00: no lo tenía, y es el mismo que dejó de tener ana$/) },
    ]);
    // El seguro es sólo nuevo: nadie lo dejó.
    expect(de(r, "deduccion-nueva")).toEqual([{ empleadoId: "luis", nombre: "luis", detalle: expect.stringMatching(/^Seguro, L\s300\.00$/) }]);
  });

  it("si quien lo dejó ya no está en la planilla, o el monto es otro, no se piensa en un cambio de persona", () => {
    const r = revisarPlanilla(
      [linea("luis", 1000, { porTipo: COOP(750) }), linea("rosa", 1000, { porTipo: COOP(751) }), linea("eva", 1000, { porTipo: {} })],
      [linea("ana", 1000, { porTipo: COOP(750) }), linea("luis", 1000, { porTipo: {} }), linea("rosa", 1000, { porTipo: {} }), linea("eva", 1000, { porTipo: COOP(750) })],
    );
    // «ana» salió; «eva» sigue y dejó 750: ése sí se empareja con «luis». «rosa» tiene 751: sólo nueva.
    expect(de(r, "deduccion-cambia-de-persona")?.map((p) => p.empleadoId)).toEqual(["luis"]);
    expect(de(r, "deduccion-cambia-de-persona")?.[0].detalle).toMatch(/dejó de tener eva$/);
    expect(de(r, "deduccion-nueva")?.map((p) => p.empleadoId)).toEqual(["rosa"]);
  });

  it("una línea sin el detalle guardado no se compara tipo por tipo", () => {
    const r = revisarPlanilla([linea("a", 1000, { porTipo: COOP(5000) })], [linea("a", 1000, { porTipo: null })]);
    expect(r.puntos.filter((p) => p.clave.startsWith("deduccion-"))).toEqual([]);
  });

  it("los nuevos sólo informan: no cuentan como punto por revisar", () => {
    const r = revisarPlanilla([linea("a", 1000, { porTipo: COOP(200) })], [linea("a", 1000, { porTipo: {} })]);
    expect(r.puntos.map((p) => p.clave)).toEqual(["deduccion-nueva"]);
    expect(resumenDeRevision(r)).toBe("Frente a la planilla anterior, el neto no cambia.");
    const dedo = revisarPlanilla([linea("a", 1000, { porTipo: COOP(5000) })], [linea("a", 1000, { porTipo: COOP(500) })]);
    expect(resumenDeRevision(dedo)).toMatch(/Hay 1 punto por revisar\.$/);
  });
});

describe("resumenDeRevision", () => {
  it("dice cuánto sube o baja", () => {
    expect(resumenDeRevision(revisarPlanilla([linea("a", 1100)], [linea("a", 1000)]))).toMatch(/el neto sube L\s100\.00\.$/);
    expect(resumenDeRevision(revisarPlanilla([linea("a", 9900)], [linea("a", 10000)]))).toMatch(/el neto baja L\s100\.00\.$/);
    expect(resumenDeRevision(revisarPlanilla([linea("a", 1000)], [linea("a", 1000)]))).toBe("Frente a la planilla anterior, el neto no cambia.");
  });

  it("cuenta los puntos, sin alarmar por la falta de un correo", () => {
    expect(resumenDeRevision(revisarPlanilla([linea("a", 1000, { tieneCuenta: false })], null))).toBe("Hay 1 punto por revisar.");
    expect(resumenDeRevision(revisarPlanilla([linea("a", 1000, { tieneCorreo: false })], null))).toBe("");
  });
});
