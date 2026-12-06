import { describe, expect, it } from "vitest";
import { nombreCoincide, palabraCoincide, palabrasDeNombre } from "./nombre-coincide";

const JUAN = { nombres: "Juan Carlos", apellidos: "López Pérez" };
const MARIA = { nombres: "María José", apellidos: "Hernández Gómez" };

describe("palabrasDeNombre", () => {
  it("quita tildes, signos, partículas y números", () => {
    expect(palabrasDeNombre("LÓPEZ PÉREZ, Juan Carlos")).toEqual(["lopez", "perez", "juan", "carlos"]);
    expect(palabrasDeNombre("María López de Pérez")).toEqual(["maria", "lopez", "perez"]);
    expect(palabrasDeNombre("120035 - Ñeco Muñoz")).toEqual(["neco", "munoz"]);
    expect(palabrasDeNombre("  ")).toEqual([]);
  });
});

describe("palabraCoincide", () => {
  it("acepta la inicial, «Ma.» y un error de tecleo", () => {
    expect(palabraCoincide("j", "juan", true)).toBe(true);
    expect(palabraCoincide("ma", "maria", true)).toBe(true);
    expect(palabraCoincide("jaun", "juan", true)).toBe(true);
    expect(palabraCoincide("lopes", "lopez", false)).toBe(true);
    expect(palabraCoincide("hernandes", "hernandez", false)).toBe(true);
  });
  it("no acepta que cambie la última letra de un nombre de pila", () => {
    expect(palabraCoincide("mario", "maria", true)).toBe(false);
    expect(palabraCoincide("daniela", "daniel", true)).toBe(false);
    expect(palabraCoincide("juana", "juan", true)).toBe(false);
  });
  it("palabras cortas: sólo iguales", () => {
    expect(palabraCoincide("ana", "ani", true)).toBe(false);
    expect(palabraCoincide("ana", "anabel", true)).toBe(false);
  });
});

describe("nombreCoincide", () => {
  it("la misma persona escrita de muchas formas", () => {
    for (const fila of [
      "Juan Carlos López Pérez",
      "JUAN CARLOS LOPEZ PEREZ",
      "LOPEZ PEREZ, JUAN CARLOS",
      "Juan López",
      "López Juan",
      "J. Carlos López",
      "Jaun Carlos Lopes Perez",
      "Carlos López Pérez",
    ]) {
      expect(nombreCoincide(fila, JUAN), fila).toBe(true);
    }
    expect(nombreCoincide("Ma. José Hernández de Gómez", MARIA)).toBe(true);
    expect(nombreCoincide("HERNANDEZ GOMEZ MARIA", MARIA)).toBe(true);
  });

  it("otra persona: se avisa", () => {
    for (const fila of [
      "María José Hernández Gómez",
      "Pedro Martínez",
      "Juan Martínez",       // el mismo nombre, otro apellido
      "Ana López Pérez",     // la hermana: los mismos apellidos
      "Pedro",
    ]) {
      expect(nombreCoincide(fila, JUAN), fila).toBe(false);
    }
    expect(nombreCoincide("Mario Hernández", MARIA)).toBe(false);
  });

  it("sin nombre en la fila no hay qué comparar", () => {
    expect(nombreCoincide("", JUAN)).toBe(true);
    expect(nombreCoincide(undefined, JUAN)).toBe(true);
    expect(nombreCoincide("120035", JUAN)).toBe(true);
  });

  it("una sola palabra basta si es suya", () => {
    expect(nombreCoincide("López", JUAN)).toBe(true);
    expect(nombreCoincide("Carlos", JUAN)).toBe(true);
  });

  it("la ficha sin partir: dos palabras", () => {
    expect(nombreCoincide("Juan López", "Juan Carlos López Pérez")).toBe(true);
    expect(nombreCoincide("Juan Martínez", "Juan Carlos López Pérez")).toBe(false);
  });

  it("una palabra que choca con la ficha: otra persona", () => {
    expect(nombreCoincide("Juan Antonio López", JUAN)).toBe(false);
    expect(nombreCoincide("José Antonio López Mejía", { nombres: "José", apellidos: "López Cruz" })).toBe(false);
    expect(nombreCoincide("Juan Carlos López Mejía", JUAN)).toBe(false);
  });

  it("el apellido de casada y la misma palabra escrita de otra forma no chocan", () => {
    expect(nombreCoincide("María José Hernández de Pérez", MARIA)).toBe(true);
    expect(nombreCoincide("María Hernández Vda. de Pérez", MARIA)).toBe(true);
    expect(nombreCoincide("Jhonatan Josué Mejía", { nombres: "Jonathan Josué", apellidos: "Mejía" })).toBe(true);
  });

  it("las iniciales «Y.» y «E.» no son la «y» ni la «e»", () => {
    expect(nombreCoincide("Y. Mejía Cruz", { nombres: "Yessica", apellidos: "Mejía Cruz" })).toBe(true);
    expect(nombreCoincide("E. Mejía", { nombres: "Edwin", apellidos: "Mejía" })).toBe(true);
  });

  it("la ficha sin segundo nombre ni segundo apellido", () => {
    expect(nombreCoincide("Rosa Mejía", { nombres: "Rosa", apellidos: "Mejía" })).toBe(true);
    expect(nombreCoincide("Rosa Mejía Cruz", { nombres: "Rosa", apellidos: "Mejía" })).toBe(true);
  });
});
