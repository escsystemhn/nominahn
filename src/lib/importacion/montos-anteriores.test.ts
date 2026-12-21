/** El Excel de deducciones con lo de la quincena anterior, y el de la anterior usado para la nueva. */
import { describe, it, expect } from "vitest";
import ExcelJS from "exceljs";
import { money } from "@/lib/payroll/money";
import { mismoPeriodo, periodoParaHoja, type PeriodoPlanilla } from "@/lib/payroll/periodos-planilla";
import { CELDA_TRAIDA, construirFormato, construirFormatoGrupo, type DatosFormato } from "@/lib/importacion/formato-captura";
import { errorDeAnterior, periodosParaTraer, personasCerradas, proponerDelAnterior } from "@/lib/importacion/montos-anteriores";
import {
  armarMatriz, montoDeOtroPeriodo, totalDeCelda, validarMontos,
  type ContextoMontos, type EstadoCelda, type OperacionMonto, type ResultadoMontos, type TipoColumna,
} from "@/lib/importacion/montos-periodo";
import { leerArchivoDeMontos, periodoDelArchivo, plantillaXlsx } from "@/lib/importacion/xlsx";

const Q = "QUINCENAL" as const;
const ANTES: PeriodoPlanilla = { tipo: Q, desde: "2026-12-01", hasta: "2026-12-15" };
const NUEVA: PeriodoPlanilla = { tipo: Q, desde: "2026-12-16", hasta: "2026-12-31" };
const T = (id: string, codigo: string, nombre: string): TipoColumna => ({ id, codigo, nombre, categoria: "COOPERATIVA" });
const COOP = T("coop", "COOP-1", "Cooperativa Uno");
const SEG = T("seg", "SEG-1", "Seguro Uno");
const estado = (o: Partial<EstadoCelda>): EstadoCelda => ({ novedad: null, cadaPlanilla: money(0), otros: money(0), ...o });
const nov = (monto: number, o: Partial<NonNullable<EstadoCelda["novedad"]>> = {}) => estado({ novedad: { id: "n", monto: money(monto), ...o } });
const totales = (m: ReadonlyMap<string, EstadoCelda>) => Object.fromEntries([...m].map(([k, e]) => [k, totalDeCelda(e).toFixed(2)]));

describe("qué se trae del período anterior", () => {
  it("lo que se escribió para aquellas fechas, y nada de lo que ya sale solo", () => {
    const { estados, traidos } = proponerDelAnterior(
      new Map([["a|seg", estado({ cadaPlanilla: money(300) })]]),
      new Map([["a|coop", nov(500)], ["a|seg", estado({ cadaPlanilla: money(250) })]]),
    );
    expect(totales(estados)).toEqual({ "a|coop": "500.00", "a|seg": "300.00" });
    expect([...traidos]).toEqual(["a|coop"]);
  });
  it("lo ya escrito en el período nuevo se respeta", () => {
    const { estados, traidos } = proponerDelAnterior(new Map([["a|coop", nov(120)]]), new Map([["a|coop", nov(500)]]));
    expect(totales(estados)).toEqual({ "a|coop": "120.00" });
    expect(traidos.size).toBe(0);
  });
  it("con un préstamo del tipo, la cuota es la que toca ahora, no la de entonces", () => {
    const antes = new Map([["a|coop", estado({ novedad: { id: "n", monto: money(50) }, otros: money(300), cuotas: money(300) })]]);
    // Última cuota de 120 y, después, préstamo ya pagado.
    expect(totales(proponerDelAnterior(new Map([["a|coop", estado({ otros: money(120), cuotas: money(120) })]]), antes).estados)).toEqual({ "a|coop": "170.00" });
    expect(totales(proponerDelAnterior(new Map(), antes).estados)).toEqual({ "a|coop": "50.00" });
  });
  it("una cuota corregida o un «no cobrar» eran de aquella vez: no se copian", () => {
    const hoy = new Map([["a|coop", estado({ otros: money(300), cuotas: money(300) })], ["a|seg", estado({ cadaPlanilla: money(200) })]]);
    const { estados, traidos } = proponerDelAnterior(hoy, new Map([["a|coop", nov(100, { enLugarDeCuota: true })], ["a|seg", nov(0)]]));
    expect(totales(estados)).toEqual({ "a|coop": "300.00", "a|seg": "200.00" });
    expect(traidos.size).toBe(0);
  });
  it("si es lo mismo que ya se cobraría, no se marca", () => {
    expect(proponerDelAnterior(new Map([["a|seg", estado({ cadaPlanilla: money(200) })]]), new Map([["a|seg", nov(200)]])).traidos.size).toBe(0);
  });
});

describe("de qué períodos se puede traer", () => {
  it("los anteriores del mismo largo, el más reciente primero; hasta el 30 y hasta el 31 son uno", () => {
    const r = periodosParaTraer([
      { desde: "2026-12-16", hasta: "2026-12-30", montos: 3 }, // el del archivo
      { desde: "2026-10-16", hasta: "2026-10-31", montos: 5 },
      { desde: "2026-10-16", hasta: "2026-10-30", montos: 2 },
      { desde: "2026-12-01", hasta: "2026-12-15", montos: 8 },
      { desde: "2026-11-01", hasta: "2026-11-30", montos: 9 }, // un mes no llena una quincena
      { desde: "2027-01-01", hasta: "2027-01-15", montos: 1 }, // posterior
    ], NUEVA);
    expect(r.enEste).toBe(3);
    expect(r.anteriores.map((p) => `${p.etiqueta}: ${p.montos}`)).toEqual(["1.ª quincena de diciembre de 2026: 8", "2.ª quincena de octubre de 2026: 7"]);
  });
  it("cuántas personas ya no admiten cambios: confirmada, aprobada o pagada; en borrador, sí", () => {
    const p = new Map([["a", { estado: "CALCULADA" as const }], ["b", { estado: "BORRADOR" as const }], ["c", { estado: "CALCULADA" as const }]]);
    expect(personasCerradas(p, 5)).toEqual({ personas: 2, de: 5, estados: ["confirmada"] });
    expect(personasCerradas(new Map(), 5)).toEqual({ personas: 0, de: 5, estados: [] });
  });

  it("sólo de un período anterior", () => {
    expect(errorDeAnterior(ANTES, NUEVA)).toBeNull();
    expect(errorDeAnterior(NUEVA, NUEVA)).toMatch(/período anterior/);
    expect(errorDeAnterior(null, NUEVA)).toMatch(/Elija de qué período/);
  });
});

// ─── El formato lleno con lo de la anterior ─────────────────────────────────

const EMPLEADOS = [{ id: "a", codigo: "900001", nombre: "Ana Prueba" }, { id: "b", codigo: "900002", nombre: "Beto Prueba" }];
/** La quincena anterior: importados 500 (Ana) y 700 (Beto, sobre un seguro de cada planilla de 200). */
const ANTERIORES = new Map([["a|coop", nov(500)], ["b|seg", estado({ novedad: { id: "n", monto: money(700) }, cadaPlanilla: money(200) })]]);
const HOY = new Map([["a|seg", estado({ cadaPlanilla: money(100) })], ["b|seg", estado({ cadaPlanilla: money(200) })]]);
const PROPUESTA = proponerDelAnterior(HOY, ANTERIORES);

function datos(o: Partial<DatosFormato> = {}): DatosFormato {
  return {
    grupo: "Grupo Prueba", sucursal: "Sucursal Prueba", etiquetaSucursal: "Sucursal", periodo: NUEVA, columnas: [COOP, SEG],
    departamentos: [{ nombre: "Ventas", empleados: EMPLEADOS }],
    monto: (e, t) => { const x = PROPUESTA.estados.get(`${e}|${t}`); return x ? totalDeCelda(x) : null; },
    traidos: { de: ANTES, celda: (e, t) => PROPUESTA.traidos.has(`${e}|${t}`) },
    ...o,
  };
}
function contexto(o: Partial<ContextoMontos> = {}): ContextoMontos {
  const empleados = new Map(EMPLEADOS.map((e) => [e.codigo, { ...e, sucursalId: "s", departamentoId: "d", tipoPlanilla: Q, cobra: true }]));
  return { periodo: NUEVA, tipos: [COOP, SEG], noImportables: new Map(), empleados, estados: HOY, planillas: new Map(), ...o };
}
const todos = () => true;
const montosDe = (r: ResultadoMontos) => r.operaciones.filter((o): o is OperacionMonto => o.clase === "MONTO_PERIODO").map((o) => `${o.empleadoId}|${o.tipoDeduccionId}=${o.despues}`);

async function abrir(bytes: Uint8Array) {
  const libro = new ExcelJS.Workbook();
  await libro.xlsx.load(bytes as unknown as Parameters<typeof libro.xlsx.load>[0]);
  return libro;
}
const celdaDe = (hoja: ExcelJS.Worksheet, codigo: string, col: number) => {
  for (let r = 1; r <= hoja.rowCount; r++) if (String(hoja.getCell(r, 1).value) === codigo) return hoja.getCell(r, col);
  throw new Error(`Sin fila ${codigo}`);
};
const color = (c: ExcelJS.Cell) => (c.fill as { fgColor?: { argb?: string } } | undefined)?.fgColor?.argb ?? null;
async function leerUna(bytes: Uint8Array, nombre = "x.xlsx") {
  const l = await leerArchivoDeMontos(nombre, bytes);
  if (!l.ok || l.hojas) throw new Error("no es de una hoja");
  return l;
}

describe("el formato lleno con lo de la quincena anterior", () => {
  it("lo traído va en amarillo y el título dice de dónde viene y que todavía no está cargado", async () => {
    const libro = await abrir(await construirFormato(datos()));
    const hoja = libro.getWorksheet("Deducciones")!;
    expect([celdaDe(hoja, "900001", 3).value, celdaDe(hoja, "900001", 4).value, celdaDe(hoja, "900002", 4).value]).toEqual([500, 100, 700]);
    expect([color(celdaDe(hoja, "900001", 3)), color(celdaDe(hoja, "900002", 4))]).toEqual([CELDA_TRAIDA, CELDA_TRAIDA]);
    expect(color(celdaDe(hoja, "900001", 4))).not.toBe(CELDA_TRAIDA);
    expect(hoja.getCell(5, 1).value).toMatch(/^En amarillo, 2 montos traídos de la 1\.ª quincena de diciembre de 2026: todavía no están en la 2\.ª quincena de diciembre de 2026/);
    expect(libro.getWorksheet("Instrucciones")!.getCell(3, 1).value).toMatch(/Los montos en amarillo vienen de la 1\.ª quincena/);
  });
  it("subido tal cual, entra lo traído a la quincena nueva y lo demás no cambia", async () => {
    const l = await leerUna(await construirFormato(datos()));
    expect(l.periodo).toEqual(NUEVA);
    const r = validarMontos(l.texto, contexto({ exportado: l.exportado }), todos);
    expect(r.incidencias).toEqual([]);
    expect(montosDe(r)).toEqual(["a|coop=500.00", "b|seg=700.00"]);
    expect([r.nuevos, r.cambian, r.seQuitan]).toEqual([1, 1, 0]);
  });
  it("borrar un monto traído no lo carga; si encima hay uno de cada planilla, deja de cobrarse en el período", async () => {
    const libro = await abrir(await construirFormato(datos()));
    const hoja = libro.getWorksheet("Deducciones")!;
    celdaDe(hoja, "900001", 3).value = null;
    celdaDe(hoja, "900002", 4).value = null;
    const l = await leerUna(new Uint8Array(await libro.xlsx.writeBuffer()));
    const r = validarMontos(l.texto, contexto({ exportado: l.exportado }), todos);
    expect(montosDe(r)).toEqual(["b|seg=0.00"]);
  });
  it("sin nada que traer, el título lo dice", async () => {
    const hoja = (await abrir(await construirFormato(datos({ traidos: { de: ANTES, celda: () => false } })))).getWorksheet("Deducciones")!;
    expect(hoja.getCell(5, 1).value).toMatch(/^No había montos que traer de la 1\.ª quincena/);
  });
  it("en el libro por grupo, cada hoja dice de dónde se llenó la suya", async () => {
    const mes: PeriodoPlanilla = { tipo: "MENSUAL", desde: "2026-12-01", hasta: "2026-12-31" };
    const secciones = [{ nombre: "Sucursal Prueba", departamentos: [{ nombre: "Ventas", empleados: EMPLEADOS }] }];
    const libro = await abrir(await construirFormatoGrupo({
      grupo: "Grupo Prueba", etiquetaSucursal: "Sucursal", columnas: [COOP, SEG], conHoras: false,
      hojas: [{ periodo: NUEVA, secciones, monto: datos().monto, traidos: datos().traidos }, { periodo: mes, secciones, monto: () => null }],
    }));
    expect(libro.getWorksheet("Quincenal")!.getCell(5, 1).value).toMatch(/^En amarillo, 2 montos/);
    expect(libro.getWorksheet("Mensual")!.getCell(5, 1).value).toBeNull();
  });
  it("en la lista por empleado también van resaltados", () => {
    const { resaltadas, columnas, filas, exportado } = armarMatriz(
      EMPLEADOS.map((e) => ({ ...e, departamento: "Ventas" })), [COOP, SEG], PROPUESTA.estados, null, null, PROPUESTA.traidos,
    );
    expect([...resaltadas].map((k) => { const [i, j] = k.split("|").map(Number); return `${filas[i][0]} ${columnas[j].etiqueta} ${filas[i][j]}`; }))
      .toEqual(["900001 Cooperativa Uno (COOP-1) 500.00", "900002 Seguro Uno (SEG-1) 700.00"]);
    expect(exportado.filter((c) => c.traida).map((c) => c.columna)).toEqual(["COOP-1", "SEG-1"]);
  });
});

// ─── El archivo de la anterior, para la nueva ───────────────────────────────

describe("para qué período se descargó un archivo", () => {
  it("lo dice la hoja oculta aunque le cambien el nombre", async () => {
    expect((await leerUna(await construirFormato(datos()), "mi quincena.xlsx")).periodo).toEqual(NUEVA);
    expect((await leerUna(await plantillaXlsx([{ clave: "a", etiqueta: "Codigo Empleado", descripcion: "" }], [["1"]], { exportado: [], periodo: ANTES }))).periodo).toEqual(ANTES);
  });
  it("en los de antes, el nombre o el título", () => {
    expect(periodoDelArchivo("deducciones_quincenal_2026-12-01_al_2026-12-15_X.xlsx", "")).toEqual(ANTES);
    expect(periodoDelArchivo("copia.xlsx", '"G"\r\n"Sucursal: X"\r\n"Deducciones de la 1.ª quincena de diciembre de 2026, del 01/12/2026 al 15/12/2026 (planilla quincenal)"')).toEqual(ANTES);
    expect(periodoDelArchivo("planilla de la empresa.xlsx", "Código,Vales")).toBeNull();
  });
  it("hasta el 30 o hasta el 31 es el mismo", () => {
    expect(mismoPeriodo({ desde: "2026-12-16", hasta: "2026-12-30" }, NUEVA)).toBe(true);
    expect(mismoPeriodo(ANTES, NUEVA)).toBe(false);
  });
  it("cada hoja del libro por grupo va a su lugar en el período elegido", () => {
    const mes = (m: string, ultimo: string): PeriodoPlanilla => ({ tipo: "MENSUAL", desde: `${m}-01`, hasta: `${m}-${ultimo}` });
    expect(periodoParaHoja(ANTES, NUEVA)).toEqual(NUEVA);
    expect(periodoParaHoja(mes("2026-12", "31"), NUEVA)).toEqual(mes("2026-12", "31"));
    expect(periodoParaHoja(mes("2026-12", "31"), { tipo: Q, desde: "2027-01-01", hasta: "2027-01-15" })).toEqual(mes("2027-01", "31"));
    expect(periodoParaHoja(NUEVA, mes("2027-01", "31"))).toEqual({ tipo: Q, desde: "2027-01-16", hasta: "2027-01-31" });
  });
});

describe("lo que vale ahora una celda del archivo anterior", () => {
  const vale = (...a: Parameters<typeof montoDeOtroPeriodo>) => montoDeOtroPeriodo(...a).toFixed(2);
  it("sin tocar y sin nada escrito, lo que toque ahora: el préstamo pagado no vuelve", () => {
    expect(vale(money(300), 300, estado({}), undefined)).toBe("0.00");
    expect(vale(money(300), 300, undefined, estado({ otros: money(120), cuotas: money(120) }))).toBe("120.00");
    expect(vale(money(200), 200, estado({ cadaPlanilla: money(200) }), estado({ cadaPlanilla: money(250) }))).toBe("250.00");
  });
  it("lo escrito se queda; encima de una cuota, con la cuota de ahora", () => {
    expect(vale(money(500), null, nov(500), undefined)).toBe("500.00");
    expect(vale(money(500), 500, nov(500), undefined)).toBe("500.00");
    expect(vale(money(350), 300, nov(50), undefined)).toBe("50.00");
    expect(vale(money(350), 350, nov(50), estado({ otros: money(120), cuotas: money(120) }))).toBe("170.00");
  });
  it("lo que se cambió para la nueva quincena se respeta", () => {
    expect(vale(money(640), 500, nov(500), undefined)).toBe("640.00");
    expect(vale(money(640), 300, undefined, undefined)).toBe("640.00");
  });
});

describe("importar el archivo de la quincena anterior para la nueva", () => {
  const CAB = "Codigo Empleado,Empleado,Departamento,Días trabajados,Horas extra 25 %,Cooperativa Uno (COOP-1),Seguro Uno (SEG-1)";
  const otro = (o: object = {}) => ({ estados: ANTERIORES, conPropios: false, otroMes: false, ...o });
  const exportado = new Map([["900001|COOP-1", 0], ["900001|SEG-1", 90], ["900001|DIAS", 15], ["900002|SEG-1", 200], ["900002|DIAS", 15]]);
  const archivo = [CAB, "900001,Ana Prueba,Ventas,13,4,500,90", "900002,Beto Prueba,Ventas,15,,,700"].join("\n");

  it("entran los montos escritos; los días y las horas extra de aquella quincena no, y se dice cuántos hay", () => {
    const r = validarMontos(archivo, contexto({ exportado, deOtroPeriodo: otro() }), todos);
    expect(montosDe(r)).toEqual(["a|coop=500.00", "b|seg=700.00"]);
    expect(r.operaciones.every((o) => o.clase === "MONTO_PERIODO")).toBe(true);
    expect(r.propios).toEqual({ dias: 1, horas: 1, base: 0 });
    // El seguro de Ana era de cada planilla (90) y ahora es de 100: se cobra el de ahora.
    expect(r.incidencias.map((i) => i.mensaje).join(" ")).toMatch(/Un monto del archivo era de una deducción de cada planilla.*900001, Seguro Uno: el archivo dice L.*90\.00 y ahora toca L.*100\.00/);
  });
  it("los días y las horas extra de quien ya tiene la planilla confirmada no se cuentan: no entrarían", () => {
    const planillas = new Map([["a", { estado: "CALCULADA" as const }]]);
    const r = validarMontos(archivo, contexto({ exportado, planillas, deOtroPeriodo: otro() }), todos);
    expect(r.propios).toEqual({ dias: 0, horas: 0, base: 0 });
    expect(montosDe(r)).toEqual(["b|seg=700.00"]);
  });
  it("si se pide, también los días y las horas extra", () => {
    const r = validarMontos(archivo, contexto({ exportado, deOtroPeriodo: otro({ conPropios: true }) }), todos);
    expect(r.operaciones.map((o) => o.clase).sort()).toEqual(["DIAS_TRABAJADOS", "HORAS_EXTRA", "MONTO_PERIODO", "MONTO_PERIODO"]);
  });
  it("un monto menor que la cuota de ahora no detiene el archivo", () => {
    const estados = new Map([...HOY, ["a|coop", estado({ otros: money(800), cuotas: money(800) })]]);
    const r = validarMontos(archivo, contexto({ exportado, estados, deOtroPeriodo: otro() }), todos);
    expect(r.incidencias.filter((i) => i.severidad === "ERROR")).toEqual([]);
    expect(montosDe(r)).toEqual(["b|seg=700.00"]);
    expect(r.incidencias.map((i) => i.mensaje).join(" ")).toMatch(/1 dato no se aplica porque es menos que la cuota de préstamo que toca/);
    // En el archivo de este mismo período sigue siendo un error: lo escribió quien lo sube.
    const propio = validarMontos(archivo, contexto({ exportado, estados }), todos);
    expect(propio.incidencias.some((i) => i.severidad === "ERROR")).toBe(true);
  });
});
