import { describe, it, expect } from "vitest";
import { columnasDeLaPlantilla, columnasDeLinea, validarComisiones, type ContextoComisiones, type EmpleadoComision } from "@/lib/importacion/comisiones";
import type { TipoColumna } from "@/lib/importacion/montos-periodo";

/** Como `tiposDeComisiones`: las retenciones de ISR y RAP con su etiqueta y sus alias, y los tipos de la empresa. */
const TIPOS: TipoColumna[] = [
  {
    id: "isr", codigo: "ISR-FIJO", nombre: "Retención de ISR fija por período", etiqueta: "Retención ISR (ISR-FIJO)", categoria: "IMPUESTO",
    alias: ["ISR", "Retención ISR", "Retención en la fuente", "Ret. en la fuente"],
  },
  {
    id: "rap", codigo: "RAP-FIJO", nombre: "Retención de RAP por período", etiqueta: "Retención RAP (RAP-FIJO)", categoria: "LEGAL",
    alias: ["RAP", "Retención RAP", "Aporte RAP"],
  },
  { id: "cxc", codigo: "PREST-CXC", nombre: "Préstamo CxC", categoria: "PRESTAMO" },
  { id: "seg", codigo: "SEG-MED", nombre: "Seguro médico", categoria: "OTRO" },
  { id: "afp", codigo: "AFP-FICO", nombre: "AFP Ficohsa", categoria: "AFP" },
  { id: "elga", codigo: "COOP-ELGA", nombre: "Cooperativa ELGA", categoria: "COOPERATIVA" },
];

const emp = (codigo: string, o: Partial<EmpleadoComision> = {}): [string, EmpleadoComision] =>
  [codigo.toLowerCase(), { id: `id-${codigo}`, codigo, nombre: `Vendedor ${codigo}`, enUnidad: true, ganaComisiones: true, situacion: "ACTIVO", ...o }];

function ctx(o: Partial<ContextoComisiones> = {}): ContextoComisiones {
  return {
    tipos: TIPOS,
    noImportables: new Map([["ihss", "En la planilla de comisiones no se descuentan IHSS, RAP de ley, INFOP ni impuesto vecinal: van en la planilla ordinaria."]]),
    unidad: "Pagsa SPS",
    empleados: new Map([
      emp("V001"), emp("V002"), emp("V003"),
      emp("OTRA", { enUnidad: false }),
      emp("BAJA", { situacion: "BAJA", salida: "15/08/2026" }),
      emp("RECI", { situacion: "RECIENTE", salida: "20/10/2026" }),
    ]),
    enOtraPlanilla: new Map(),
    conSaldo: new Set(),
    ...o,
  };
}

/** La plantilla tal como sale de `plantillaComisiones`, en CSV. */
const CABECERA = "Código,Empleado,Departamento,Comisión,Retención ISR (ISR-FIJO),Préstamo CxC (PREST-CXC),Cooperativa ELGA (COOP-ELGA),Total deducciones,Total a pagar";
const csv = (...filas: string[]) => [CABECERA, ...filas].join("\n");
const errores = (r: ReturnType<typeof validarComisiones>) => r.incidencias.filter((i) => i.severidad === "ERROR");
const avisos = (r: ReturnType<typeof validarComisiones>) => r.incidencias.filter((i) => i.severidad === "AVISO");

describe("la plantilla de comisiones", () => {
  it("lee comisión, ISR y cada deducción, y calcula el neto", () => {
    const r = validarComisiones(csv(
      "V001,Vendedor V001,Ventas,15000.00,820.50,1000,250,2070.50,12929.50",
      "V002,Vendedor V002,Ventas,8000,,,,,8000",
    ), ctx());
    expect(errores(r)).toEqual([]);
    expect(r.lineas).toHaveLength(2);
    const [a, b] = r.lineas;
    expect(a).toMatchObject({ codigo: "V001", comision: "15000.00", isr: "820.50", totalDeducciones: "2070.50", neto: "12929.50" });
    expect(a.deducciones.map((d) => [d.codigo, d.monto])).toEqual([["PREST-CXC", "1000.00"], ["COOP-ELGA", "250.00"]]);
    expect(b).toMatchObject({ comision: "8000.00", isr: "0.00", totalDeducciones: "0.00", neto: "8000.00" });
    expect(r.totales).toEqual({ comisiones: "23000.00", deducciones: "2070.50", neto: "20929.50" });
  });

  it("las filas sin montos (la plantilla trae a toda la sucursal) y la de totales no entran", () => {
    const r = validarComisiones(csv(
      "V001,Vendedor V001,Ventas,1000,,,,,",
      "V002,Vendedor V002,Ventas,,,,,,",
      "V003,Vendedor V003,Ventas,0,,,,,",
      ",Total,,1000,0,0,0,0,1000",
    ), ctx());
    expect(errores(r)).toEqual([]);
    expect(r.lineas.map((l) => l.codigo)).toEqual(["V001"]);
    expect(r.sinMontos).toBe(2);
    expect(r.filasTotales).toBe(1);
  });

  it("el guion de la planilla contable es cero", () => {
    const r = validarComisiones(csv("V001,Vendedor V001,Ventas,5000,-,–,100,,"), ctx());
    expect(errores(r)).toEqual([]);
    expect(r.lineas[0]).toMatchObject({ isr: "0.00", totalDeducciones: "100.00", neto: "4900.00" });
  });

  it("un total de control que no cuadra es error: falta o sobra un descuento", () => {
    const r = validarComisiones(csv("V001,Vendedor V001,Ventas,15000,820.50,1000,250,2000,13000"), ctx());
    expect(errores(r).map((i) => i.columna)).toEqual(["Total deducciones"]);
    expect(r.lineas).toEqual([]);
  });

  it("un neto negativo no entra", () => {
    const r = validarComisiones(csv("V001,Vendedor V001,Ventas,1000,,1500,,,"), ctx());
    expect(errores(r)[0].mensaje).toMatch(/pasan de la comisión/);
    expect(r.lineas).toEqual([]);
  });

  it("monto negativo o no numérico es error", () => {
    const r = validarComisiones(csv("V001,Vendedor V001,Ventas,-500,,,,,", "V002,Vendedor V002,Ventas,abc,,,,,"), ctx());
    expect(errores(r)).toHaveLength(2);
  });
});

describe("quién puede venir en la planilla de comisiones", () => {
  it("el nombre de la fila tiene que ser el del código", () => {
    const empleados = new Map([
      emp("V001", { nombre: "Ana Lucía López Cruz", partes: { nombres: "Ana Lucía", apellidos: "López Cruz" } }),
      emp("V002", { nombre: "Luis Mejía", partes: { nombres: "Luis", apellidos: "Mejía" } }),
    ]);
    const r = validarComisiones(csv("V001,LUIS MEJIA,Ventas,5000,,,,,", "V002,Mejía Luis,Ventas,3000,,,,,"), ctx({ empleados }));
    expect(errores(r).map((e) => e.mensaje)).toEqual([
      "El código V001 es de Ana Lucía López Cruz, no de «LUIS MEJIA». En el sistema, «LUIS MEJIA» es el código V002: corrija el código en el archivo.",
    ]);
    expect(r.lineas.map((l) => l.codigo)).toEqual(["V002"]);
  });

  it("código inexistente, repetido o de otra sucursal: error", () => {
    const r = validarComisiones(csv(
      "X999,Nadie,Ventas,100,,,,,",
      "V001,Vendedor V001,Ventas,100,,,,,",
      "V001,Vendedor V001,Ventas,200,,,,,",
      "OTRA,Vendedor OTRA,Ventas,100,,,,,",
    ), ctx());
    const m = errores(r).map((i) => i.mensaje);
    expect(m[0]).toMatch(/No existe un empleado con código «X999»/);
    expect(m[1]).toMatch(/ya viene en la línea 3/);
    expect(m[2]).toMatch(/no es de Pagsa SPS/);
    expect(r.lineas.map((l) => l.codigo)).toEqual(["V001"]);
  });

  it("quien salió antes del mes de ventas no cobra; quien salió durante él sí, con aviso", () => {
    const r = validarComisiones(csv("BAJA,Vendedor BAJA,Ventas,100,,,,,", "RECI,Vendedor RECI,Ventas,300,,,,,"), ctx());
    expect(errores(r).map((i) => i.mensaje)).toEqual([expect.stringMatching(/dejó la empresa el 15\/08\/2026, antes del mes de ventas/)]);
    expect(avisos(r).map((i) => i.mensaje)).toEqual([expect.stringMatching(/se le pagan sus comisiones/)]);
    expect(r.lineas.map((l) => l.codigo)).toEqual(["RECI"]);
  });

  it("quien no está marcado «Gana comisiones» no entra: error con su nombre y queda en la lista para marcarlo", () => {
    const r = validarComisiones(csv(
      "V001,Vendedor V001,Ventas,1000,,,,,",
      "V002,Vendedor V002,Bodega,500,,,,,",
      "V003,Vendedor V003,Bodega,,,,,,",
    ), ctx({ empleados: new Map([emp("V001"), emp("V002", { ganaComisiones: false }), emp("V003", { ganaComisiones: false })]) }));
    expect(r.lineas.map((l) => l.codigo)).toEqual(["V001"]);
    expect(errores(r)).toHaveLength(1);
    expect(errores(r)[0]).toMatchObject({ linea: 3, columna: "Código" });
    expect(errores(r)[0].mensaje).toContain("V002 Vendedor V002 no está marcado «Gana comisiones»");
    // La fila sin montos no es error aunque no esté marcado: la plantilla vieja traía a toda la sucursal.
    expect(r.sinMarca).toEqual([{ empleadoId: "id-V002", codigo: "V002", nombre: "Vendedor V002" }]);
    expect(r.sinMontos).toBe(1);
  });

  it("de otra sucursal sin la marca: el error es el de la sucursal, y no se ofrece marcarlo", () => {
    const r = validarComisiones(csv("OTRA,Vendedor OTRA,Ventas,1000,,,,,"), ctx({ empleados: new Map([emp("OTRA", { enUnidad: false, ganaComisiones: false })]) }));
    expect(errores(r)[0].mensaje).toContain("no es de Pagsa SPS");
    expect(r.sinMarca).toEqual([]);
  });

  it("nadie cobra comisiones en dos sucursales el mismo mes", () => {
    const r = validarComisiones(csv("V001,Vendedor V001,Ventas,100,,,,,"), ctx({ enOtraPlanilla: new Map([["id-V001", "Pagsa TGU"]]) }));
    expect(errores(r)[0].mensaje).toMatch(/ya está en la planilla de comisiones de Pagsa TGU/);
  });

  it("un préstamo con saldo en el sistema se avisa: lo de la plantilla no rebaja ese saldo", () => {
    const r = validarComisiones(csv("V001,Vendedor V001,Ventas,5000,,1000,,,"), ctx({ conSaldo: new Set(["id-V001|cxc"]) }));
    expect(errores(r)).toEqual([]);
    expect(avisos(r)[0].mensaje).toMatch(/préstamo con saldo de «Préstamo CxC»/);
  });
});

describe("las columnas del archivo", () => {
  it("sin código ni nombre, o sin comisión, no se puede leer", () => {
    expect(errores(validarComisiones("Comisión\n100", ctx()))[0].mensaje).toMatch(/Falta la columna «Código» del empleado, o la de su nombre/);
    expect(errores(validarComisiones("Código,Empleado\nV001,x", ctx()))[0].mensaje).toMatch(/Falta la columna «Comisión»/);
  });

  it("una columna que no es ningún tipo es error, para no perder un descuento", () => {
    const r = validarComisiones("Código,Comisión,Coop. Desconocida\nV001,100,5", ctx());
    expect(r.columnasDesconocidas).toEqual(["Coop. Desconocida"]);
    expect(r.lineas).toEqual([]);
  });

  it("los datos de la venta (ventas, %, meta) se ignoran con aviso", () => {
    const r = validarComisiones("Código,Ventas del mes,% Comisión,Comisión\nV001,500000,3,15000", ctx());
    expect(errores(r)).toEqual([]);
    expect(avisos(r)).toHaveLength(2);
    expect(r.lineas[0].comision).toBe("15000.00");
  });

  it("un título combinado encima («Ventas de noviembre…» repetido en cada columna) no tumba el ISR", () => {
    // Así lee el lector de Excel una celda combinada: el mismo texto en todas las columnas.
    const titulo = Array(9).fill("\"Ventas de noviembre de 2026, pagadas en diciembre de 2026. Escriba la comisión.\"").join(",");
    const r = validarComisiones([titulo, "", CABECERA, "V001,Vendedor V001,Ventas,15000,820.50,,,,"].join("\n"), ctx());
    expect(errores(r)).toEqual([]);
    expect(r.lineas[0]).toMatchObject({ comision: "15000.00", isr: "820.50", neto: "14179.50" });
  });

  it("«Comisión sobre ventas» es la comisión, aunque diga «ventas»", () => {
    const r = validarComisiones("Código,Comisión sobre ventas,Ventas del mes\nV001,12000,400000", ctx());
    expect(errores(r)).toEqual([]);
    expect(r.lineas[0].comision).toBe("12000.00");
    expect(avisos(r).map((i) => i.columna)).toEqual(["Ventas del mes"]);
  });

  it("las deducciones de ley no se importan aquí", () => {
    const r = validarComisiones("Código,Comisión,IHSS\nV001,1000,50", ctx());
    expect(avisos(r).map((i) => i.mensaje)).toEqual([expect.stringMatching(/no se descuentan IHSS/)]);
    expect(r.lineas[0].totalDeducciones).toBe("0.00");
  });

  it("la retención en la fuente con su nombre de siempre va al ISR", () => {
    const r = validarComisiones("Código,Cálculo Comisiones,Retención en la fuente,Total a Pagar\nV001,10000,500,9500", ctx());
    expect(errores(r)).toEqual([]);
    expect(r.lineas[0]).toMatchObject({ comision: "10000.00", isr: "500.00", neto: "9500.00" });
  });

  it("la columna «RAP» del ERP es el aporte del trabajador: va al RAP de la línea, no como un descuento más", () => {
    const r = validarComisiones(
      "Código,Cálculo Comisiones,Préstamo CxC,Ret.Fuente,RAP,Total Deducciones,Total a Pagar\nV001,15000,1000,820.50,225,2045.50,12954.50",
      ctx()
    );
    expect(errores(r)).toEqual([]);
    expect(r.lineas[0]).toMatchObject({ isr: "820.50", rap: "225.00", totalDeducciones: "2045.50", neto: "12954.50" });
    expect(r.lineas[0].deducciones.map((d) => d.codigo)).toEqual(["PREST-CXC"]);
  });

  it("el RAP con otro nombre («Aporte RAP vendedor») también; el préstamo RAP no", () => {
    const r = validarComisiones("Código,Comisión,Aporte RAP vendedor,Préstamo RAP\nV001,10000,150,300", ctx());
    expect(r.columnasLeidas.find((c) => c.codigo === "RAP-FIJO")?.cabecera).toBe("Aporte RAP vendedor");
    expect(r.columnasDesconocidas).toEqual(["Préstamo RAP"]);
  });

  it("sin ninguna comisión: error", () => {
    const r = validarComisiones(csv("V001,Vendedor V001,Ventas,,,,,,"), ctx());
    expect(errores(r)[0].mensaje).toMatch(/no trae ninguna comisión/);
  });
});

describe("de la línea importada a las columnas de la planilla", () => {
  it("reparte por categoría como la ordinaria, con el ISR aparte y la AFP en su columna", () => {
    const c = columnasDeLinea({
      comision: "15000.00", isr: "820.50", totalDeducciones: "2370.50", neto: "12629.50",
      deducciones: [
        { tipoId: "cxc", codigo: "PREST-CXC", nombre: "Préstamo CxC", categoria: "PRESTAMO", monto: "1000.00" },
        { tipoId: "elga", codigo: "COOP-ELGA", nombre: "Cooperativa ELGA", categoria: "COOPERATIVA", monto: "250.00" },
        { tipoId: "afp", codigo: "AFP-FICO", nombre: "AFP Ficohsa", categoria: "AFP", monto: "200.00" },
        { tipoId: "seg", codigo: "SEG-MED", nombre: "Seguro médico", categoria: "OTRO", monto: "100.00" },
      ],
    });
    expect(c.comisiones.toFixed(2)).toBe("15000.00");
    expect(c.totalBruto.toFixed(2)).toBe("15000.00");
    expect(c.isr.toFixed(2)).toBe("820.50");
    expect(c.prestamos.toFixed(2)).toBe("1000.00");
    expect(c.cooperativa.toFixed(2)).toBe("250.00");
    expect(c.afpEmpleado.toFixed(2)).toBe("200.00");
    expect(c.otrosDeducciones.toFixed(2)).toBe("100.00");
    expect(c.deducciones.map((d) => d.codigo)).toEqual(["PREST-CXC", "COOP-ELGA", "AFP-FICO", "SEG-MED"]);
    expect(c.salarioNeto.toFixed(2)).toBe("12629.50");
    expect(c.rapEmpleado.toFixed(2)).toBe("0.00");
  });

  it("el RAP del trabajador va en su columna, como el ISR", () => {
    const c = columnasDeLinea({ comision: "10000.00", isr: "0.00", rap: "150.00", deducciones: [], totalDeducciones: "150.00", neto: "9850.00" });
    expect(c.rapEmpleado.toFixed(2)).toBe("150.00");
    expect(c.otrosDeducciones.toFixed(2)).toBe("0.00");
    expect(c.deducciones).toEqual([]);
  });
});

describe("las columnas de la plantilla: las mismas deducciones que la ordinaria, sin IHSS", () => {
  const codigos = (t: TipoColumna[]) => t.map((x) => x.codigo);
  const alReves = [...TIPOS].reverse();

  it("sin formato guardado: ISR y RAP primero y todas las demás, como el formato de captura por omisión", () => {
    expect(codigos(columnasDeLaPlantilla(alReves, null))).toEqual(["ISR-FIJO", "RAP-FIJO", "COOP-ELGA", "PREST-CXC", "AFP-FICO", "SEG-MED"]);
  });

  it("con el formato de la ordinaria guardado: su orden, sin las ocultas; un tipo nuevo va al final", () => {
    const formato = { columnas: ["SEG-MED", "PREST-CXC"], ocultas: ["AFP-FICO"] };
    expect(codigos(columnasDeLaPlantilla(TIPOS, formato))).toEqual(["ISR-FIJO", "RAP-FIJO", "SEG-MED", "PREST-CXC", "COOP-ELGA"]);
  });

  it("una oculta que ya trae la planilla sigue saliendo, para no perder lo importado", () => {
    const formato = { columnas: ["SEG-MED"], ocultas: ["AFP-FICO", "PREST-CXC", "COOP-ELGA"] };
    expect(codigos(columnasDeLaPlantilla(TIPOS, formato, new Set(["AFP-FICO"])))).toEqual(["ISR-FIJO", "RAP-FIJO", "SEG-MED", "AFP-FICO"]);
  });
});
