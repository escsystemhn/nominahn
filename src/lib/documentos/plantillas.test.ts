import { describe, it, expect } from "vitest";
import {
  construirContexto,
  nacionalidadConcordada,
  resolverPlantilla,
  variablesDesconocidas,
  fechaLarga,
  fechaEnLetras,
  aniosCumplidos,
  textoAntiguedad,
  PLANTILLAS_POR_OMISION,
  LINEA_VACIA,
  MODELOS_ANTERIORES,
  actualizacionDeModelo,
  usaIngresos,
  type DatosContexto,
} from "./plantillas";
import { tablaComoTexto } from "./bloques";

const f = (s: string) => new Date(`${s}T00:00:00Z`);

const base: DatosContexto = {
  empleado: {
    primerNombre: "Wendy", segundoNombre: "Paola", primerApellido: "Andino", segundoApellido: "Cruz",
    identidad: "0501-1990-01234", rtn: null, codigo: "SPS-002", genero: "F", estadoCivil: "Soltera",
    nacionalidad: "Hondureña", direccion: "Col. Trejo, San Pedro Sula", fechaNacimiento: f("1990-03-20"),
    fechaIngreso: f("2023-08-01"), tipoContrato: "INDEFINIDO", tipoPlanilla: "QUINCENAL", salarioBase: 13250,
    cuentaBancaria: "123456789", puesto: "Analista de RRHH", departamento: "Recursos Humanos",
    sucursal: "Sucursal San Pedro Sula", sucursalDireccion: "Barrio Guamilito",
  },
  contrato: { fechaInicio: f("2023-08-01"), jornada: null, horario: null },
  turno: { jornada: "diurna", horario: "de lunes a viernes de 08:00 a 17:00" },
  empresa: { nombre: "Comercial del Valle, S. de R.L.", rtn: "05019000123456", direccion: "SPS", telefono: null },
  firmante: { nombre: "Ana Mejía", cargo: "Gerente de RRHH", identidad: "0501-1980-00001", ciudad: "San Pedro Sula" },
  destinatario: "",
  ingresos: {
    tabla: tablaComoTexto({ columnas: ["Detalle", "Mensual"], filas: [{ tipo: "neto", concepto: "Ingresos netos", monto: "13,250.00" }] }),
    mes: "septiembre de 2026",
  },
  hoy: f("2026-10-15"),
  moneda: (n) => `L ${n.toLocaleString("en-US", { minimumFractionDigits: 2 })}`,
};

describe("fechas y tiempos", () => {
  it("fecha larga y en letras", () => {
    expect(fechaLarga(f("2026-10-15"))).toBe("15 de octubre de 2026");
    expect(fechaEnLetras(f("2026-10-15"))).toBe("a los quince días del mes de octubre del año dos mil veintiséis");
    expect(fechaEnLetras(f("2026-01-01"))).toBe("al primer día del mes de enero del año dos mil veintiséis");
    expect(fechaEnLetras(f("2026-03-21"))).toBe("a los veintiún días del mes de marzo del año dos mil veintiséis");
  });
  it("edad y antigüedad por calendario", () => {
    expect(aniosCumplidos(f("1990-03-20"), f("2026-03-19"))).toBe(35);
    expect(aniosCumplidos(f("1990-03-20"), f("2026-03-20"))).toBe(36);
    expect(textoAntiguedad(f("2023-08-01"), f("2026-10-15"))).toBe("3 años y 2 meses");
    expect(textoAntiguedad(f("2026-09-20"), f("2026-10-15"))).toBe("menos de un mes");
    expect(textoAntiguedad(f("2025-10-15"), f("2026-10-15"))).toBe("1 año");
  });
});

describe("contexto y resolución", () => {
  it("trato y concordancia según el género", () => {
    const c = construirContexto(base);
    expect(c["empleado.tratamiento"]).toBe("la señora");
    expect(c["empleado.identificadoA"]).toBe("identificada");
    expect(construirContexto({ ...base, empleado: { ...base.empleado, genero: "Masculino" } })["empleado.tratamiento"]).toBe("el señor");
  });

  it("la fecha de fin del contrato sale en letras, o vacía si no tiene", () => {
    expect(construirContexto({ ...base, contrato: { fechaFin: f("2026-12-31") } })["contrato.fechaFin"]).toBe("31 de diciembre de 2026");
    expect(construirContexto({ ...base, contrato: null })["contrato.fechaFin"]).toBe("");
  });

  it("salario en número y en letras, turno sobre contrato, destinatario por omisión", () => {
    const c = construirContexto(base);
    expect(c["empleado.salarioMensual"]).toBe("L 13,250.00");
    expect(c["empleado.salarioMensualLetras"]).toBe("TRECE MIL DOSCIENTOS CINCUENTA LEMPIRAS CON 00/100");
    expect(c["contrato.horario"]).toBe("de lunes a viernes de 08:00 a 17:00");
    expect(c["contrato.formaPago"]).toBe("quincenal");
    expect(c["contrato.medioPago"]).toMatch(/depósito/);
    expect(c.destinatario).toBe("A quien interese");
    expect(c["empleado.edad"]).toBe("36");
  });

  it("un dato vacío queda como línea para llenar y se informa", () => {
    const c = construirContexto({ ...base, empleado: { ...base.empleado, identidad: null } });
    const r = resolverPlantilla("Identidad {{empleado.identidad}} de {{ empleado.nombreCompleto }}.", c);
    expect(r.texto).toBe(`Identidad ${LINEA_VACIA} de Wendy Paola Andino Cruz.`);
    expect(r.faltantes).toEqual(["empleado.identidad"]);
  });

  it("una variable mal escrita se conserva y se informa", () => {
    const r = resolverPlantilla("Hola {{empleado.nombre}}", construirContexto(base));
    expect(r.texto).toBe("Hola {{empleado.nombre}}");
    expect(r.desconocidas).toEqual(["empleado.nombre"]);
    expect(variablesDesconocidas("{{empleado.puesto}} {{x.y}}")).toEqual(["x.y"]);
  });

  it("las plantillas por omisión sólo usan variables del catálogo y resuelven completas con un expediente lleno", () => {
    for (const p of PLANTILLAS_POR_OMISION) {
      expect(variablesDesconocidas(p.contenido), p.codigo).toEqual([]);
      const r = resolverPlantilla(p.contenido, construirContexto(base));
      expect(r.desconocidas, p.codigo).toEqual([]);
      expect(r.faltantes, p.codigo).toEqual([]);
    }
    const constancia = resolverPlantilla(PLANTILLAS_POR_OMISION[1].contenido, construirContexto(base)).texto;
    expect(constancia).toContain(
      "Por este medio se **HACE CONSTAR** que la señora **Wendy Paola Andino Cruz** es empleada permanente de la empresa **Comercial del Valle, S. de R.L.** desde el 1 de agosto de 2023, desempeñándose como Analista de RRHH – Sucursal San Pedro Sula."
    );
    expect(constancia).toContain("A continuación se detalla la información correspondiente a los ingresos de la empleada:\n\n[[tabla:");
    expect(constancia).toContain("Para los fines que al interesado convengan, se le extiende la presente en la ciudad de San Pedro Sula, a los quince días del mes de octubre del año dos mil veintiséis.");
    // La de trabajo dice lo mismo, sin la tabla.
    const sinIngresos = resolverPlantilla(PLANTILLAS_POR_OMISION[0].contenido, construirContexto(base)).texto;
    expect(sinIngresos).toContain("es empleada permanente de la empresa");
    expect(sinIngresos).not.toContain("[[tabla:");
  });

  it("la condición sale del contrato y concuerda con el género", () => {
    const con = (tipoContrato: string, genero: string) => construirContexto({ ...base, empleado: { ...base.empleado, tipoContrato, genero } });
    expect(con("INDEFINIDO", "M")["empleado.condicion"]).toBe("empleado permanente");
    expect(con("INDEFINIDO", "F")["empleado.condicion"]).toBe("empleada permanente");
    expect(con("TEMPORAL", "F")["empleado.condicion"]).toBe("empleada temporal");
    expect(con("PRUEBA", "M")["empleado.condicion"]).toBe("empleado en período de prueba");
    expect(con("SERVICIO", "F")["empleado.condicion"]).toBe("prestadora de servicios profesionales");
    expect(con("OTRO", "M")["empleado.condicion"]).toBe("empleado");
    expect(con("INDEFINIDO", "M")["empleado.delEmpleado"]).toBe("del empleado");
    expect(con("INDEFINIDO", "F")["empleado.delEmpleado"]).toBe("de la empleada");
  });

  it("a quien ya salió: «laboró como … para la empresa … desde el … hasta el …»", () => {
    const fuera = (fechaSalida: Date | null, genero = "M") =>
      construirContexto({ ...base, empleado: { ...base.empleado, genero, fechaSalida } });
    const c = fuera(f("2026-09-30"));
    expect(c["empleado.relacionLaboral"]).toBe("laboró como empleado permanente para la empresa");
    expect(c["empleado.periodoLaboral"]).toBe("desde el 1 de agosto de 2023 hasta el 30 de septiembre de 2026");
    expect(c["empleado.fechaSalida"]).toBe("30 de septiembre de 2026");
    const texto = resolverPlantilla(PLANTILLAS_POR_OMISION[0].contenido, fuera(f("2026-09-30"), "F")).texto;
    expect(texto).toContain(
      "la señora **Wendy Paola Andino Cruz** laboró como empleada permanente para la empresa **Comercial del Valle, S. de R.L.** desde el 1 de agosto de 2023 hasta el 30 de septiembre de 2026, desempeñándose como Analista de RRHH – Sucursal San Pedro Sula."
    );
    // El mismo día de la salida ya habla en pasado; una salida anunciada para después, todavía no.
    expect(fuera(f("2026-10-15"))["empleado.relacionLaboral"]).toMatch(/^laboró/);
    expect(fuera(f("2026-10-31"))["empleado.relacionLaboral"]).toBe("es empleado permanente de la empresa");
    expect(fuera(f("2026-10-31"))["empleado.periodoLaboral"]).toBe("desde el 1 de agosto de 2023");
    // Sigue trabajando: en presente y sin fecha de salida.
    expect(construirContexto(base)["empleado.relacionLaboral"]).toBe("es empleada permanente de la empresa");
    expect(construirContexto(base)["empleado.fechaSalida"]).toBe("");
  });

  it("sin mes pagado, la tabla queda como faltante", () => {
    const r = resolverPlantilla(PLANTILLAS_POR_OMISION[1].contenido, construirContexto({ ...base, ingresos: null }));
    expect(r.faltantes).toEqual(["ingresos.tabla"]);
    expect(usaIngresos(PLANTILLAS_POR_OMISION[1].contenido)).toBe(true);
    expect(usaIngresos(PLANTILLAS_POR_OMISION[0].contenido)).toBe(false);
    expect(usaIngresos("Neto de {{ ingresos.mes }}")).toBe(true);
  });
});

describe("paso de las plantillas del sistema al modelo nuevo", () => {
  it("la que nadie editó pasa al modelo nuevo, con su nombre y título nuevos", () => {
    for (const codigo of ["CONSTANCIA_TRABAJO", "CONSTANCIA_SALARIO"]) {
      // Cada modelo anterior: el de octubre y el primero del 2026-12-03 (sin «hasta el…»).
      expect(MODELOS_ANTERIORES[codigo].length, codigo).toBe(2);
      for (const antes of MODELOS_ANTERIORES[codigo]) {
        const vigente = PLANTILLAS_POR_OMISION.find((p) => p.codigo === codigo)!;
        expect(actualizacionDeModelo(codigo, antes)).toEqual({ contenido: vigente.contenido, nombre: vigente.nombre, titulo: vigente.titulo });
        // Con saltos de Windows también es la misma.
        expect(actualizacionDeModelo(codigo, { ...antes, contenido: antes.contenido.replace(/\n/g, "\r\n") })?.contenido).toBe(vigente.contenido);
      }
    }
  });

  it("el primer modelo del 2026-12-03 decía lo mismo a quien sigue trabajando", () => {
    for (const codigo of ["CONSTANCIA_TRABAJO", "CONSTANCIA_SALARIO"]) {
      const vigente = resolverPlantilla(PLANTILLAS_POR_OMISION.find((p) => p.codigo === codigo)!.contenido, construirContexto(base)).texto;
      expect(resolverPlantilla(MODELOS_ANTERIORES[codigo][0].contenido, construirContexto(base)).texto, codigo).toBe(vigente);
    }
  });

  it("la editada no se toca; el nombre cambiado se respeta", () => {
    const antes = MODELOS_ANTERIORES.CONSTANCIA_SALARIO[0];
    expect(actualizacionDeModelo("CONSTANCIA_SALARIO", { ...antes, contenido: antes.contenido + " Atentamente." })).toBeNull();
    expect(actualizacionDeModelo("CONSTANCIA_SALARIO", { ...antes, nombre: "Constancia para bancos" })).toEqual({
      contenido: PLANTILLAS_POR_OMISION[1].contenido,
      titulo: PLANTILLAS_POR_OMISION[1].titulo,
    });
    // La que ya está al día, y una sin modelos anteriores, tampoco.
    expect(actualizacionDeModelo("CONSTANCIA_SALARIO", PLANTILLAS_POR_OMISION[1])).toBeNull();
    expect(actualizacionDeModelo("CONTRATO_INDEFINIDO", PLANTILLAS_POR_OMISION[2])).toBeNull();
  });
});

describe("nacionalidad en el contrato", () => {
  it("concuerda con el sexo del trabajador", () => {
    expect(nacionalidadConcordada("Hondureño", "F")).toBe("hondureña");
    expect(nacionalidadConcordada("Hondureño", "M")).toBe("hondureño");
    expect(nacionalidadConcordada("Hondureña", "M")).toBe("hondureño");
    expect(nacionalidadConcordada("Guatemalteco", "Femenino")).toBe("guatemalteca");
    expect(nacionalidadConcordada("Nicaragüense", "F")).toBe("nicaragüense");
    expect(nacionalidadConcordada(null, "F")).toBe("");
  });
});
