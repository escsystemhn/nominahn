import { describe, it, expect } from "vitest";
import { validarComisiones, type ContextoComisiones, type EmpleadoComision } from "@/lib/importacion/comisiones";
import type { TipoColumna } from "@/lib/importacion/montos-periodo";

/**
 * La hoja de comisiones sin columna «Código» (la de E.GEO, Edbin 2026-12-24): una sección por
 * sucursal con su «Sub-Total», y cada fila con el nombre del vendedor. Nombres inventados.
 */
const TIPOS: TipoColumna[] = [
  {
    id: "isr", codigo: "ISR-FIJO", nombre: "Retención de ISR fija por período", etiqueta: "Retención ISR (ISR-FIJO)", categoria: "IMPUESTO",
    alias: ["ISR", "Retención ISR", "Retención en la fuente", "Ret. en la fuente"],
  },
  { id: "rap", codigo: "RAP-FIJO", nombre: "Retención de RAP por período", etiqueta: "Retención RAP (RAP-FIJO)", categoria: "LEGAL", alias: ["RAP", "Retención RAP"] },
  { id: "cxc", codigo: "CXC-PTMO", nombre: "CxC préstamo (empresa)", categoria: "PRESTAMO", alias: ["CxC Ptamo."] },
];

const persona = (codigo: string, nombres: string, apellidos: string, o: Partial<EmpleadoComision> = {}): [string, EmpleadoComision] => [
  codigo.toLowerCase(),
  { id: `id-${codigo}`, codigo, nombre: `${nombres} ${apellidos}`, partes: { nombres, apellidos }, enUnidad: true, ganaComisiones: true, situacion: "ACTIVO", ...o },
];

function ctx(extra: Array<[string, EmpleadoComision]> = []): ContextoComisiones {
  return {
    tipos: TIPOS,
    noImportables: new Map(),
    unidad: "E.GEO",
    empleados: new Map([
      persona("G01", "Mario Alberto", "Cruz Lara"),
      persona("G02", "Ana Lucía", "Mejía Paz"),
      persona("G03", "José", "Reyes Zelaya"),
      persona("G04", "Karla", "Funes Rivera", { ganaComisiones: false }),
      persona("X01", "Pedro", "Soto Mena", { enUnidad: false }),
      ...extra,
    ]),
    enOtraPlanilla: new Map(),
    conSaldo: new Set(),
  };
}

const CAB = "Nombre de Empleados,Cálculo Comisiones,CxC Ptamo.,Ret.Fuente,RAP,Total Deducciones,Total a Pagar";
const errores = (r: ReturnType<typeof validarComisiones>) => r.incidencias.filter((i) => i.severidad === "ERROR");

describe("comisiones sin columna «Código»: por el nombre", () => {
  it("la hoja por sucursal con subtotales: cada fila es de la única persona con ese nombre", () => {
    const r = validarComisiones([
      ",,Deducciones,,,,",
      CAB,
      "Empleados E.GEO SPS,,,,,,",
      "MARIO CRUZ,12000.00,500.00,300.00,180.00,980.00,11020.00",
      "Ana Lucia Mejia Paz,6000.00,-,-,90.00,90.00,5910.00",
      "Sub-Total,18000.00,500.00,300.00,270.00,1070.00,16930.00",
      "Empleados E.GEO Tocoa,,,,,,",
      "JOSE REYES,4000.00,,,60.00,60.00,3940.00",
      "Sub-Total,4000.00,,,60.00,60.00,3940.00",
    ].join("\n"), ctx());
    expect(errores(r)).toEqual([]);
    expect(r.lineas.map((l) => [l.codigo, l.comision, l.isr, l.rap, l.neto])).toEqual([
      ["G01", "12000.00", "300.00", "180.00", "11020.00"],
      ["G02", "6000.00", "0.00", "90.00", "5910.00"],
      ["G03", "4000.00", "0.00", "60.00", "3940.00"],
    ]);
    expect(r.filasTotales).toBe(2);
    expect(r.sinMontos).toBe(0); // los títulos de sección no se cuentan como filas sin montos
    expect(r.incidencias.some((i) => i.severidad === "AVISO" && i.mensaje.includes("no trae la columna «Código»"))).toBe(true);
  });

  it("un nombre que pueden ser dos personas es error, aunque sólo una esté marcada: no se adivina", () => {
    const r = validarComisiones([CAB, "MARIO CRUZ,1000,,,,,"].join("\n"), ctx([persona("G09", "Mario", "Cruz Osorio", { ganaComisiones: false })]));
    expect(r.lineas).toEqual([]);
    expect(errores(r)[0]).toMatchObject({ columna: "Nombre de Empleados" });
    expect(errores(r)[0].mensaje).toContain("puede ser G01 Mario Alberto Cruz Lara, G09 Mario Cruz Osorio");
    // Con el nombre completo ya no hay duda.
    const bien = validarComisiones([CAB, "MARIO ALBERTO CRUZ LARA,1000,,,,,"].join("\n"), ctx([persona("G09", "Mario", "Cruz Osorio", { ganaComisiones: false })]));
    expect(errores(bien)).toEqual([]);
    expect(bien.lineas[0].codigo).toBe("G01");
  });

  it("un nombre que no es de nadie es error", () => {
    const r = validarComisiones([CAB, "ROSA PINEDA,1000,,,,,"].join("\n"), ctx());
    expect(errores(r)[0].mensaje).toBe("«ROSA PINEDA» no coincide con nadie de E.GEO. Escríbalo como en su ficha o agregue la columna «Código».");
  });

  it("quien no está marcado «Gana comisiones» es error y se ofrece marcarlo", () => {
    const r = validarComisiones([CAB, "KARLA FUNES,1000,,,,,"].join("\n"), ctx());
    expect(errores(r)[0].mensaje).toContain("G04 Karla Funes Rivera no está marcado «Gana comisiones»");
    expect(r.sinMarca).toEqual([{ empleadoId: "id-G04", codigo: "G04", nombre: "Karla Funes Rivera" }]);
  });

  it("alguien de otra sucursal se reconoce para decir que no es de aquí", () => {
    const r = validarComisiones([CAB, "PEDRO SOTO,1000,,,,,"].join("\n"), ctx());
    expect(errores(r)[0].mensaje).toContain("X01 Pedro Soto Mena no es de E.GEO");
  });

  it("la misma persona dos veces es error", () => {
    const r = validarComisiones([CAB, "MARIO CRUZ,1000,,,,,", "Mario Alberto Cruz,500,,,,,"].join("\n"), ctx());
    expect(r.lineas).toHaveLength(1);
    expect(errores(r)[0].mensaje).toContain("G01 Mario Alberto Cruz Lara ya viene en la línea 2");
  });

  it("con columna «Código», el código sigue mandando y el nombre sólo confirma", () => {
    const r = validarComisiones(["Código," + CAB, "G02,MARIO CRUZ,1000,,,,,"].join("\n"), ctx());
    expect(errores(r)[0].mensaje).toContain("El código G02 es de Ana Lucía Mejía Paz");
  });
});
