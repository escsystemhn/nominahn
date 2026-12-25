import { describe, it, expect } from "vitest";
import { validarComisiones, type ContextoComisiones, type EmpleadoComision } from "@/lib/importacion/comisiones";
import type { TipoColumna } from "@/lib/importacion/montos-periodo";

/**
 * La cabecera de deducciones de la planilla de la empresa (imagen de Edbin, 2026-12-02), en dos
 * filas y con sus abreviaturas, contra los tipos con los nombres de su base. Sin columnas recordadas.
 */
const TIPOS: TipoColumna[] = [
  { id: "isr", codigo: "ISR-FIJO", nombre: "Retención de ISR fija por período", etiqueta: "Retención ISR (ISR-FIJO)", categoria: "IMPUESTO",
    alias: ["ISR", "Retención ISR", "Retención en la fuente", "Ret. en la fuente"] },
  { id: "rap", codigo: "RAP-FIJO", nombre: "Retención de RAP por período", etiqueta: "Retención RAP (RAP-FIJO)", categoria: "LEGAL", alias: ["RAP", "Retención RAP"] },
  { id: "adel", codigo: "ADELANTO", nombre: "Adelanto de Salario", categoria: "ADELANTO" },
  { id: "afpa", codigo: "AFP-ATL", nombre: "AFP Atlántida", categoria: "AFP" },
  { id: "afpf", codigo: "AFP-FICOHSA", nombre: "AFP FICOHSA", categoria: "AFP" },
  { id: "audi", codigo: "COOP-AUDI", nombre: "Cooperativa AUDI", categoria: "COOPERATIVA" },
  { id: "elga", codigo: "COOP-ELGA", nombre: "Cooperativa ELGA", categoria: "COOPERATIVA" },
  { id: "coop1", codigo: "COOP1", nombre: "Cooperativa Empleados", categoria: "COOPERATIVA" },
  { id: "fye", codigo: "COOP-FYE", nombre: "Cooperativa Fe y Esperanza", categoria: "COOPERATIVA" },
  { id: "cxc", codigo: "CXC-PTMO", nombre: "CxC préstamo (empresa)", categoria: "PRESTAMO" },
  { id: "cxco", codigo: "CXC-OTRA", nombre: "Otra cuenta por cobrar (empresa)", categoria: "PRESTAMO" },
  { id: "banc", codigo: "PTMO-BANCATLAN", nombre: "Préstamo BANCATLAN", categoria: "VOLUNTARIA" },
  { id: "prest", codigo: "PREST", nombre: "Préstamo Empresa", categoria: "PRESTAMO" },
  { id: "prap", codigo: "PTMO-RAP", nombre: "Préstamo RAP", categoria: "VOLUNTARIA" },
  { id: "seg", codigo: "RET-SEGMED", nombre: "Retención seguro médico", categoria: "VOLUNTARIA" },
];

const ctx = (o: Partial<ContextoComisiones> = {}): ContextoComisiones => ({
  tipos: TIPOS,
  noImportables: new Map(),
  unidad: "Pagsa SPS",
  empleados: new Map<string, EmpleadoComision>([["v001", { id: "id-V001", codigo: "V001", nombre: "Vendedor", enUnidad: true, ganaComisiones: true, situacion: "ACTIVO" }]]),
  enOtraPlanilla: new Map(),
  conSaldo: new Set(),
  ...o,
});

const ARRIBA = "Código,Nombre,Comisión,RAP,Retención,Coop.,Ptamo.,Ptamo.,Coop.,Ret.,CxC,Ret.,AFP,AFP";
const ABAJO = ",,,,en la Fuente,AUDI,BANCATLAN,RAP,ELGA,Vales,Ptmo.,Seg.Med.,Atlántida,FICOHSA";

describe("la cabecera de la planilla de la empresa, en la de comisiones", () => {
  it("cada columna va a su tipo: RAP es la retención, «Ptamo. RAP» el préstamo; «Ret. Vales» no tiene tipo", () => {
    const r = validarComisiones([ARRIBA, ABAJO, "V001,Vendedor,20000,300,900,100,200,400,150,50,500,350,250,260"].join("\n"), ctx());
    const leidas = Object.fromEntries(r.columnasLeidas.map((c) => [c.cabecera, c.codigo]));
    expect(leidas).toEqual({
      "RAP": "RAP-FIJO",
      "Retención en la Fuente": "ISR-FIJO",
      "Coop. AUDI": "COOP-AUDI",
      "Ptamo. BANCATLAN": "PTMO-BANCATLAN",
      "Ptamo. RAP": "PTMO-RAP",
      "Coop. ELGA": "COOP-ELGA",
      "CxC Ptmo.": "CXC-PTMO",
      "Ret. Seg.Med.": "RET-SEGMED",
      "AFP Atlántida": "AFP-ATL",
      "AFP FICOHSA": "AFP-FICOHSA",
    });
    expect(r.columnasDesconocidas).toEqual(["Ret. Vales"]);
  });

  it("con «Ret. Vales» asignada a un tipo, la fila entra: RAP e ISR en sus columnas", () => {
    const vales: TipoColumna = { id: "vales", codigo: "RET-VALES", nombre: "Retención vales", categoria: "OTRO" };
    const r = validarComisiones(
      [ARRIBA, ABAJO, "V001,Vendedor,20000,300,900,100,200,400,150,50,500,350,250,260"].join("\n"),
      ctx({ tipos: [...TIPOS, vales] })
    );
    expect(r.incidencias.filter((i) => i.severidad === "ERROR")).toEqual([]);
    expect(r.lineas[0]).toMatchObject({ comision: "20000.00", rap: "300.00", isr: "900.00", totalDeducciones: "3460.00", neto: "16540.00" });
    expect(Object.fromEntries(r.lineas[0].deducciones.map((d) => [d.codigo, d.monto]))).toEqual({
      "COOP-AUDI": "100.00", "PTMO-BANCATLAN": "200.00", "PTMO-RAP": "400.00", "COOP-ELGA": "150.00", "RET-VALES": "50.00",
      "CXC-PTMO": "500.00", "RET-SEGMED": "350.00", "AFP-ATL": "250.00", "AFP-FICOHSA": "260.00",
    });
  });
});
