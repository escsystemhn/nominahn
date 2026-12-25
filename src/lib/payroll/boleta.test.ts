import { describe, it, expect } from "vitest";
import { construirBoleta, entidadLegal, nombreArchivoComprobante, reglaQueReproduce, sucursalDeBoleta, sueldoMensualAlPeriodo, type ContextoBoleta, type DetalleBoleta } from "./boleta";
import { calcularMontoHorasExtra } from "./calculos-hn";
import { money } from "./money";
import { formatCurrency } from "@/lib/utils";
import { remitenteFormateado } from "@/lib/email/send";

const detalle = (over: Partial<DetalleBoleta> = {}): DetalleBoleta => ({
  salarioBase: 10000, montoHorasExtra: 0, bonificaciones: 0, otrosIngresos: 0,
  ihssEmpleado: 297.58, ivmEmpleado: 148.79, rapEmpleado: 0, afpEmpleado: 0, isr: 0,
  impuestoVecinal: 0, cooperativa: 0, prestamos: 0, adelantos: 0, ausencias: 0,
  otrosDeducciones: 0, totalBruto: 10000, totalDeducciones: 297.58, salarioNeto: 9702.42,
  diasTrabajados: 15, horasExtra: 0, ...over,
});
const ctx = {
  empresa: { nombre: "Comercial del Valle, S. de R.L.", rtn: "05019025147852" },
  empleado: { codigo: "EMP-0001", identidad: null, primerNombre: "Ana", primerApellido: "Mejía" },
  planilla: { tipo: "QUINCENAL", fechaInicio: new Date("2026-08-16T00:00:00Z"), fechaFin: new Date("2026-08-31T00:00:00Z") },
};
const conceptos = (d: DetalleBoleta) => construirBoleta(d, ctx).deducciones.map(([c]) => c);

/** Los importes de unas líneas, sumados (para ver que el comprobante cuadra). */
const suma = (pares: Array<[string, string]>) => Math.round(pares.reduce((s, [, v]) => s + Number(v.replace(/[^0-9.-]/g, "")), 0) * 100) / 100;
const cifra = (v: string) => Number(v.replace(/[^0-9.-]/g, ""));

describe("boleta — IHSS en una sola línea (2026-12-07)", () => {
  it("por porcentaje: EM más IVM, con el total", () => {
    const b = construirBoleta(detalle({ ihssEmpleado: 297.58, ivmEmpleado: 148.79 }), ctx);
    expect(b.deducciones).toEqual([["IHSS", formatCurrency(297.58)]]);
  });

  it("con monto fijo, igual: «IHSS» con lo descontado", () => {
    expect(construirBoleta(detalle({ ihssFijo: true, ihssEmpleado: 200, ivmEmpleado: 100 }), ctx).deducciones).toEqual([["IHSS", formatCurrency(200)]]);
  });

  it("quien no cotiza no lleva la línea", () => {
    expect(conceptos(detalle({ ihssEmpleado: 0, ivmEmpleado: 0, totalDeducciones: 0, salarioNeto: 10000 }))).toEqual([]);
  });
});

describe("boleta — los días que no trabajó rebajan el salario, no son una deducción (2026-12-07)", () => {
  // Quincena de un sueldo de 12,000: 6,000; faltó un día (400) y trabajó 14.
  const falto = detalle({
    salarioBase: 6000, ausencias: 400, diasTrabajados: 14, ihssEmpleado: 297.58, ivmEmpleado: 148.79,
    totalBruto: 6000, totalDeducciones: 697.58, salarioNeto: 5302.42,
  });

  it("el salario ya viene rebajado y los días trabajados dicen 14", () => {
    const b = construirBoleta(falto, ctx);
    expect(b.ingresos).toEqual([["Salario base", formatCurrency(5600)]]);
    expect(b.diasTrabajados).toBe("14");
    expect(b.deducciones.map(([n]) => n)).not.toContain("Ausencias");
  });

  it("los totales bajan lo mismo y el neto no cambia", () => {
    const b = construirBoleta(falto, ctx);
    expect(b.totalBruto).toBe(formatCurrency(5600));
    expect(b.totalDeducciones).toBe(formatCurrency(297.58));
    expect(b.salarioNeto).toBe(formatCurrency(5302.42));
    expect(suma(b.ingresos)).toBe(cifra(b.totalBruto));
    expect(suma(b.deducciones)).toBe(cifra(b.totalDeducciones));
    expect(Math.round((cifra(b.totalBruto) - cifra(b.totalDeducciones)) * 100) / 100).toBe(cifra(b.salarioNeto));
  });

  it("sin faltas no cambia nada", () => {
    const b = construirBoleta(detalle(), ctx);
    expect(b.ingresos).toEqual([["Salario base", formatCurrency(10000)]]);
    expect(b.totalBruto).toBe(formatCurrency(10000));
    expect(b.totalDeducciones).toBe(formatCurrency(297.58));
  });

  it("si faltó todo el período, el salario no se imprime y el total devengado queda en cero", () => {
    const b = construirBoleta(detalle({ salarioBase: 6000, ausencias: 6000, diasTrabajados: 0, ihssEmpleado: 0, ivmEmpleado: 0, totalBruto: 6000, totalDeducciones: 6000, salarioNeto: 0 }), ctx);
    expect(b.ingresos).toEqual([]);
    expect(b.deducciones).toEqual([]);
    expect(b.totalBruto).toBe(formatCurrency(0));
    expect(b.diasTrabajados).toBe("0");
  });

  it("la incapacidad del IHSS sigue en su línea, con sus días", () => {
    const b = construirBoleta(detalle({ salarioBase: 6000, ausencias: 400, incapacidad: 800, diasIncapacidadIhss: 2, diasTrabajados: 12, totalBruto: 6000, totalDeducciones: 1497.58, salarioNeto: 4502.42 }), ctx);
    expect(b.ingresos).toEqual([["Salario base", formatCurrency(5600)]]);
    expect(b.deducciones.map(([n]) => n)).toEqual(["IHSS", "Incapacidad IHSS (2 días)"]);
    expect(suma(b.deducciones)).toBe(cifra(b.totalDeducciones));
  });
});

describe("boleta — horas extra por recargo, con sus horas (2026-12-07)", () => {
  // Sueldo de 18,000: la hora diurna vale 75 y la nocturna 100.
  const empleado: ContextoBoleta["empleado"] = { ...ctx.empleado, salarioBase: 18000 };
  const horas = { diurnas: 6, mixtas: 4, nocturnas: 2, feriado: 3 };
  // 6 × 75 × 1.25 + 4 × 75 × 1.5 + 2 × 100 × 1.75 + 3 × 75 × 2
  const conExtra = detalle({ salarioBase: 9000, montoHorasExtra: 1812.5, horasExtra: 15, totalBruto: 10812.5, totalDeducciones: 297.58, salarioNeto: 10514.92 });
  const con = (h: typeof horas | Partial<typeof horas>, d = conExtra, emp: typeof empleado = empleado) =>
    construirBoleta(d, { ...ctx, empleado: emp, horasExtra: { horas: h, jornadaHoras: 8 } });

  it("una línea por recargo, con las horas y su importe, en el orden del formato", () => {
    expect(con(horas).ingresos).toEqual([
      ["Salario base", formatCurrency(9000)],
      ["Horas extra 25 % (6 h)", formatCurrency(562.5)],
      ["Horas extra 50 % (4 h)", formatCurrency(450)],
      ["Horas extra 75 % (2 h)", formatCurrency(350)],
      ["Horas extra 100 % (3 h)", formatCurrency(450)],
    ]);
  });

  it("sólo los recargos con horas", () => {
    const d = detalle({ salarioBase: 9000, montoHorasExtra: 1012.5, horasExtra: 9, totalBruto: 10012.5 });
    expect(con({ diurnas: 6, feriado: 3 }, d).ingresos.map(([n]) => n)).toEqual(["Salario base", "Horas extra 25 % (6 h)", "Horas extra 100 % (3 h)"]);
  });

  it("las horas con decimales se escriben como se pagaron", () => {
    const d = detalle({ salarioBase: 9000, montoHorasExtra: 234.38, horasExtra: 2.5 });
    expect(con({ diurnas: 2.5 }, d).ingresos[1]).toEqual(["Horas extra 25 % (2.5 h)", formatCurrency(234.38)]);
  });

  it("los importes suman siempre lo pagado, aunque cada uno se redondee aparte", () => {
    for (const sueldo of [13456.78, 17000, 21333.33, 22950.5, 31999.99]) {
      for (const h of [{ diurnas: 7, mixtas: 5, feriado: 1 }, { diurnas: 1, mixtas: 1, nocturnas: 1, feriado: 1 }, { diurnas: 13.5, nocturnas: 2.25 }]) {
        const pagado = calcularMontoHorasExtra(sueldo, h, 8);
        const total = Object.values(h).reduce((s, x) => s + x, 0);
        const b = con(h, detalle({ montoHorasExtra: pagado.toFixed(2), horasExtra: total }), { ...empleado, salarioBase: sueldo });
        const extra = b.ingresos.filter(([n]) => n.startsWith("Horas extra"));
        expect(extra.length).toBe(Object.keys(h).length);
        expect(suma(extra)).toBe(Number(pagado.toFixed(2)));
      }
    }
  });

  it("el centavo del redondeo va a la línea que quedó más cerca de subir; una exacta no se mueve", () => {
    // Sueldo de 17,000: 3 h al 25 % = 265.625, 2 h al 50 % = 212.50, 1 h al 100 % = 141.666…; el motor paga 619.79.
    const d = detalle({ montoHorasExtra: 619.79, horasExtra: 6 });
    expect(con({ diurnas: 3, mixtas: 2, feriado: 1 }, d, { ...empleado, salarioBase: 17000 }).ingresos.slice(1)).toEqual([
      ["Horas extra 25 % (3 h)", formatCurrency(265.62)],
      ["Horas extra 50 % (2 h)", formatCurrency(212.5)],
      ["Horas extra 100 % (1 h)", formatCurrency(141.67)],
    ]);
  });

  it("con el sueldo que regía en el período, no el de hoy", () => {
    const historialSalarios = [{ fechaCambio: new Date("2026-10-01T00:00:00Z"), salarioAnterior: 18000 }];
    expect(con(horas, conExtra, { ...empleado, salarioBase: 25000, historialSalarios }).ingresos[1][0]).toBe("Horas extra 25 % (6 h)");
  });

  it("si las horas de hoy ya no dan lo pagado, una sola línea con el total", () => {
    // Otra cantidad de horas (se corrigió un marcaje después).
    expect(con({ ...horas, diurnas: 7 }).ingresos[1]).toEqual(["Horas extraordinarias", formatCurrency(1812.5)]);
    // Las mismas 15 horas, pero repartidas de otra forma: el importe no cuadra.
    expect(con({ diurnas: 10, mixtas: 2, nocturnas: 0, feriado: 3 }).ingresos[1]).toEqual(["Horas extraordinarias", formatCurrency(1812.5)]);
    // Sin el sueldo del empleado no hay con qué comprobarlo.
    expect(con(horas, conExtra, { ...ctx.empleado }).ingresos[1][0]).toBe("Horas extraordinarias");
  });

  it("sin las horas por recargo, como antes", () => {
    expect(construirBoleta(conExtra, { ...ctx, empleado }).ingresos[1]).toEqual(["Horas extraordinarias", formatCurrency(1812.5)]);
  });

  it("pagadas antes del 2026-11-11, con el 75 % sobre la hora diurna: también se separan, con lo que se pagó", () => {
    // Regla de antes: 2 h × 75 × 1.75 = 262.50 (hoy serían 2 × 100 × 1.75 = 350).
    const d = detalle({ salarioBase: 9000, montoHorasExtra: 262.5, horasExtra: 2 });
    expect(con({ nocturnas: 2 }, d).ingresos[1]).toEqual(["Horas extra 75 % (2 h)", formatCurrency(262.5)]);
    // Con los cuatro recargos: 562.50 + 450 + 262.50 + 450 = 1,725.
    const mezcla = detalle({ salarioBase: 9000, montoHorasExtra: 1725, horasExtra: 15 });
    expect(con(horas, mezcla).ingresos.slice(1)).toEqual([
      ["Horas extra 25 % (6 h)", formatCurrency(562.5)],
      ["Horas extra 50 % (4 h)", formatCurrency(450)],
      ["Horas extra 75 % (2 h)", formatCurrency(262.5)],
      ["Horas extra 100 % (3 h)", formatCurrency(450)],
    ]);
    // Lo que no da con ninguna de las dos reglas sigue en una sola línea.
    expect(con({ nocturnas: 2 }, detalle({ montoHorasExtra: 300, horasExtra: 2 })).ingresos[1]).toEqual(["Horas extraordinarias", formatCurrency(300)]);
  });

  it("qué regla reproduce lo pagado: la de hoy primero; la de antes sólo con horas nocturnas", () => {
    const h = (hs: Partial<typeof horas>) => ({ horas: hs, jornadaHoras: 8 });
    const s = money(18000);
    expect(reglaQueReproduce({ montoHorasExtra: 350, horasExtra: 2 }, h({ nocturnas: 2 }), s)).toBe("nocturna");
    expect(reglaQueReproduce({ montoHorasExtra: 262.5, horasExtra: 2 }, h({ nocturnas: 2 }), s)).toBe("diurna");
    expect(reglaQueReproduce({ montoHorasExtra: 562.5, horasExtra: 6 }, h({ diurnas: 6 }), s)).toBe("nocturna");
    expect(reglaQueReproduce({ montoHorasExtra: 300, horasExtra: 2 }, h({ nocturnas: 2 }), s)).toBeNull();
    expect(reglaQueReproduce({ montoHorasExtra: 350, horasExtra: 2 }, h({ nocturnas: 2 }), null)).toBeNull();
  });

  it("el motor sigue calculando con la regla de hoy", () => {
    expect(calcularMontoHorasExtra(18000, { nocturnas: 2 }, 8).toFixed(2)).toBe("350.00");
    expect(calcularMontoHorasExtra(18000, { nocturnas: 2 }, 8, "diurna").toFixed(2)).toBe("262.50");
  });
});

describe("boleta — lo que identifica el documento", () => {
  it("dice el tipo de planilla en palabras, no el nombre interno", () => {
    expect(construirBoleta(detalle(), ctx).tipoPlanilla).toBe("Planilla quincenal");
  });

  it("no redondea los días de una media jornada", () => {
    expect(construirBoleta(detalle({ diasTrabajados: 14.5 }), ctx).diasTrabajados).toBe("14.5");
    expect(construirBoleta(detalle({ diasTrabajados: 15 }), ctx).diasTrabajados).toBe("15");
  });

  it("escribe el neto en letras", () => {
    expect(construirBoleta(detalle(), ctx).netoEnLetras).toBe("NUEVE MIL SETECIENTOS DOS LEMPIRAS CON 42/100");
  });

  it("un neto negativo no impide emitir: se queda sin letras", () => {
    const b = construirBoleta(detalle({ salarioNeto: -50 }), ctx);
    expect(b.netoEnLetras).toBeNull();
    expect(b.salarioNeto).toContain("50.00");
  });

  it("lleva la fecha de pago sólo si la planilla la tiene", () => {
    expect(construirBoleta(detalle(), ctx).fechaPago).toBeNull();
    const conFecha = { ...ctx, planilla: { ...ctx.planilla, fechaPago: new Date("2026-08-31T00:00:00Z") } };
    expect(construirBoleta(detalle(), conFecha).fechaPago).toBe("31/08/2026");
  });
});

describe("boleta — cada deducción como en la planilla (2026-11-24)", () => {
  // Como la fila de Juan Carlos Boquin en la captura de Edbin: ISR, Cooperativa Audi, AFP Atlántida, Préstamo RAP, Retención seguro.
  const guardadas = [
    { codigo: "PRE-RAP", nombre: "Préstamo RAP", monto: "1548.56" },
    { codigo: "COOP-AUDI", nombre: "Cooperativa Audi", monto: "5868.00" },
    { codigo: "SEG-MED", nombre: "Retencion Seguro Medico", monto: "1100.00" },
    { codigo: "AFP-ATL", nombre: "AFP Atlántida", monto: "380.00" },
  ];
  const linea = detalle({ isr: 1650, cooperativa: 5868, prestamos: 1548.56, afpEmpleado: 380, otrosDeducciones: 1100, ihssEmpleado: 0, ivmEmpleado: 0, deducciones: guardadas });
  const orden = ["Cooperativa Audi", "Cooperativa ELGA", "CXC Préstamo", "Préstamo Atlantida", "AFP Atlántida", "Préstamo RAP", "Retencion Seguro Medico"];

  it("cada tipo con su nombre, en el orden de la empresa, sin agrupar", () => {
    const b = construirBoleta(linea, { ...ctx, ordenDeducciones: orden });
    expect(b.deducciones).toEqual([
      ["ISR retenido", formatCurrency(1650)],
      ["Cooperativa Audi", formatCurrency(5868)],
      ["AFP Atlántida", formatCurrency(380)],
      ["Préstamo RAP", formatCurrency(1548.56)],
      ["Retencion Seguro Medico", formatCurrency(1100)],
    ]);
  });

  it("sin orden guardado, por nombre; y nunca las categorías de antes junto a los tipos", () => {
    const nombres = construirBoleta(linea, ctx).deducciones.map(([n]) => n);
    expect(nombres).toEqual(["ISR retenido", "AFP Atlántida", "Cooperativa Audi", "Préstamo RAP", "Retencion Seguro Medico"]);
    expect(nombres).not.toContain("Cooperativa");
    expect(nombres).not.toContain("Otras deducciones");
  });

  it("una línea de antes sin detalle: lo cobrado registrado, si cuadra", () => {
    const vieja = detalle({ cooperativa: 300, prestamos: 200, ihssEmpleado: 0, ivmEmpleado: 0 });
    const cobradas = [{ nombre: "Cooperativa ELGA", monto: 300 }, { nombre: "CXC Préstamo", monto: 200 }];
    expect(construirBoleta(vieja, { ...ctx, cobradas, ordenDeducciones: orden }).deducciones.map(([n]) => n)).toEqual(["Cooperativa ELGA", "CXC Préstamo"]);
  });

  it("y si no hay cómo saber el tipo, las categorías de siempre, en el orden de la pantalla", () => {
    const vieja = detalle({ cooperativa: 300, prestamos: 200, afpEmpleado: 50, ihssEmpleado: 0, ivmEmpleado: 0 });
    expect(construirBoleta(vieja, ctx).deducciones.map(([n]) => n)).toEqual(["AFP", "Cooperativa", "Préstamos"]);
  });
});

describe("boleta — sueldo mensual (2026-11-24)", () => {
  const d = (s: Date) => s;
  const con = (empleado: Record<string, unknown>) => construirBoleta(detalle(), { ...ctx, empleado: { ...ctx.empleado, ...empleado } }).salarioMensual;

  it("el de la ficha, mensual, no el salario base del período", () => {
    expect(con({ salarioBase: 20000 })).toBe(formatCurrency(20000));
  });

  it("si cambió después del período, el que regía entonces", () => {
    const historialSalarios = [
      { fechaCambio: d(new Date("2026-03-01T00:00:00Z")), salarioAnterior: 15000 },
      { fechaCambio: d(new Date("2026-09-01T00:00:00Z")), salarioAnterior: 18000 },
      { fechaCambio: d(new Date("2026-10-01T00:00:00Z")), salarioAnterior: 19000 },
    ];
    expect(con({ salarioBase: 20000, historialSalarios })).toBe(formatCurrency(18000));
    expect(sueldoMensualAlPeriodo({ ...ctx.empleado, salarioBase: 20000, historialSalarios }, new Date("2026-09-15T00:00:00Z"))?.toFixed(2)).toBe("19000.00");
    expect(sueldoMensualAlPeriodo({ ...ctx.empleado, salarioBase: 20000, historialSalarios }, new Date("2026-10-15T00:00:00Z"))?.toFixed(2)).toBe("20000.00");
  });

  it("sin el sueldo del empleado no se imprime", () => {
    expect(con({})).toBeNull();
  });
});

describe("boleta — dónde estaba la persona al pagarle", () => {
  const actual = { sucursal: { id: "hoy", nombre: "Oriente", direccion: "Calle actual", telefono: "1111" }, departamento: { nombre: "Ventas" } };
  const conEmpleado = { ...ctx, empleado: { ...ctx.empleado, ...actual } };

  it("usa la ubicación de la línea, aunque después se haya trasladado", () => {
    const b = construirBoleta(detalle(), {
      ...conEmpleado,
      ubicacion: { sucursal: { id: "antes", nombre: "Norte", direccion: "Calle vieja", telefono: "2222" }, division: { nombre: "Mayoreo" }, departamento: { nombre: "Finanzas" } },
    });
    expect(b).toMatchObject({ sucursal: "Norte", direccion: "Calle vieja", telefono: "2222", division: "Mayoreo", departamento: "Finanzas" });
  });

  it("las líneas que no la guardaron usan la actual del empleado", () => {
    const b = construirBoleta(detalle(), { ...conEmpleado, ubicacion: { sucursal: null, division: null, departamento: null } });
    expect(b).toMatchObject({ sucursal: "Oriente", departamento: "Ventas", division: null });
  });

  it("el puesto de la línea manda; si no lo guardó (antes del 2026-11-14), el actual", () => {
    const empleado = { ...conEmpleado.empleado, puesto: { nombre: "Gerente" } };
    expect(construirBoleta(detalle(), { ...conEmpleado, empleado, ubicacion: { puesto: "Cajera" } }).puesto).toBe("Cajera");
    expect(construirBoleta(detalle(), { ...conEmpleado, empleado, ubicacion: { puesto: null } }).puesto).toBe("Gerente");
    expect(construirBoleta(detalle(), conEmpleado).puesto).toBeNull();
  });

  it("con la jerarquía de nómina: sólo la sucursal de donde se paga; el grupo de planilla no sale (2026-12-25)", () => {
    const ubicacion = { sucursal: { id: "g", nombre: "Grupo PAGSA" }, division: { nombre: "San Pedro Sula" } };
    expect(construirBoleta(detalle(), { ...conEmpleado, ubicacion, jerarquia: true }).ubicacion).toEqual(["Sucursal San Pedro Sula"]);
    // Un grupo interno («Confidencial») tampoco se asoma en el comprobante.
    expect(construirBoleta(detalle(), { ...conEmpleado, ubicacion: { ...ubicacion, sucursal: { id: "c", nombre: "Confidencial" } }, jerarquia: true }).ubicacion)
      .toEqual(["Sucursal San Pedro Sula"]);
    // Sin jerarquía: sucursal y división, como se llaman en el resto del sistema.
    expect(construirBoleta(detalle(), { ...conEmpleado, ubicacion }).ubicacion).toEqual(["Sucursal Grupo PAGSA", "División San Pedro Sula"]);
    // Sin división (la persona está en el grupo mismo), el grupo es lo único que la ubica.
    expect(construirBoleta(detalle(), { ...conEmpleado, ubicacion: { sucursal: ubicacion.sucursal }, jerarquia: true }).ubicacion).toEqual(["Grupo PAGSA"]);
  });

  it("sucursalDeBoleta da la misma que el documento, de ahí sale el logo", () => {
    expect(sucursalDeBoleta({ sucursal: { id: "antes", nombre: "Norte" } }, conEmpleado.empleado)?.id).toBe("antes");
    expect(sucursalDeBoleta({ sucursal: null }, conEmpleado.empleado)?.id).toBe("hoy");
    expect(sucursalDeBoleta(undefined, ctx.empleado)).toBeNull();
  });

  it("no repite el nombre cuando la sucursal se llama como la empresa", () => {
    const b = construirBoleta(detalle(), { ...ctx, ubicacion: { sucursal: { nombre: " comercial DEL VALLE, s. de r.l. " } } });
    expect(b.sucursal).toBeNull();
  });

  it("sin dirección de la sucursal usa la de la empresa", () => {
    const b = construirBoleta(detalle(), { ...ctx, empresa: { ...ctx.empresa, direccion: "Sede", telefono: "9999" }, ubicacion: { sucursal: { nombre: "Norte" } } });
    expect(b).toMatchObject({ direccion: "Sede", telefono: "9999" });
  });
});

describe("boleta — quién paga (RTN del grupo heredado por sus unidades)", () => {
  const empresa = { nombre: "Empresa principal", rtn: "08011999000001" };
  const grupo = { nombre: "Grupo PAGSA", rtn: "05019000000017" };

  it("la unidad sin RTN propio usa el del grupo; con uno propio, el suyo; sin ninguno, la empresa principal", () => {
    expect(entidadLegal(empresa, grupo, { nombre: "Pagsa SPS", rtn: null })).toEqual({ nombre: "Grupo PAGSA", rtn: "05019000000017" });
    expect(entidadLegal(empresa, grupo, { nombre: "Audi Tegus", rtn: "08019000000022" })).toEqual({ nombre: "Audi Tegus", rtn: "08019000000022" });
    expect(entidadLegal(empresa, { nombre: "PRASA", rtn: null }, { nombre: "PRASA" })).toEqual(empresa);
    expect(entidadLegal(empresa, null, null)).toEqual(empresa);
  });

  it("el comprobante de Pagsa SPS sale a nombre del grupo, sin repetirlo debajo, y nombra la unidad", () => {
    const b = construirBoleta(detalle(), { ...ctx, ubicacion: { sucursal: { id: "g", ...grupo }, division: { nombre: "Pagsa SPS" } }, jerarquia: true });
    expect(b).toMatchObject({ empresa: "Grupo PAGSA", empresaRtn: "05019000000017", sucursal: null, division: "Pagsa SPS" });
  });
});

describe("nombreArchivoComprobante", () => {
  const fin = new Date("2026-08-31T00:00:00Z");

  it("dice de quién y de qué fecha es", () => {
    expect(nombreArchivoComprobante("EMP-0001", fin)).toBe("comprobante-EMP-0001-2026-08-31.pdf");
  });

  it("no deja que un código raro rompa el encabezado de la descarga", () => {
    expect(nombreArchivoComprobante('A"B\r\nX: y/../z', fin)).toBe("comprobante-A-B-X-y-z-2026-08-31.pdf");
    expect(nombreArchivoComprobante("///", fin)).toBe("comprobante-empleado-2026-08-31.pdf");
  });
});

describe("remitenteFormateado — encabezado From", () => {
  it("arma el formato estándar", () => {
    expect(remitenteFormateado("Recursos Humanos", "rrhh@x.hn")).toBe('"Recursos Humanos" <rrhh@x.hn>');
  });

  it("no permite que el nombre inyecte encabezados ni rompa las comillas", () => {
    // Un salto de línea en el nombre abriría la puerta a añadir un Bcc oculto.
    const r = remitenteFormateado('RRHH"\r\nBcc: espia@x.com', "rrhh@x.hn");
    expect(r).not.toMatch(/[\r\n]/);
    expect(r).toBe('"RRHHBcc: espia@x.com" <rrhh@x.hn>');
  });
});
