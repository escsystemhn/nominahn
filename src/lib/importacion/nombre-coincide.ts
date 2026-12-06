/**
 * ¿El nombre escrito en una fila es el del empleado de ese código?
 *
 * Al importar montos, la llave es el código; el nombre viene sólo para que quien llena
 * la hoja se oriente. Si el código está mal (se copió la fila de al lado, se tecleó un
 * dígito de más), el descuento cae en otra persona y nadie lo nota hasta que se paga.
 * Comparar el nombre de la fila con el de la ficha lo detecta antes de aplicar.
 *
 * La comparación es tolerante con la forma de escribirlo, porque cada empresa lo escribe
 * a su manera: mayúsculas, sin tildes, apellidos primero («LOPEZ PEREZ, JUAN»), sólo un
 * nombre y un apellido, «de» de casada, iniciales («J. López») y un error de tecleo por
 * palabra («Lopes», «Jaun»). Lo que NO acepta:
 *   - que no coincida ningún nombre de pila o ningún apellido («Ana López Pérez» por
 *     «Juan López Pérez»: los hermanos comparten apellidos);
 *   - el cambio de la última letra en un nombre de pila («Mario» por «María», «Daniel»
 *     por «Daniela»): así cambia el nombre de una persona a otra en español.
 */

import { sinAcentos } from "@/lib/texto-busqueda";

/** El nombre de la ficha, partido: los de pila por un lado y los apellidos por otro. */
export interface PartesNombre {
  nombres: string;
  apellidos: string;
}

/** Las partes del nombre de la ficha. */
export function partesDelNombre(e: { primerNombre: string; segundoNombre?: string | null; primerApellido: string; segundoApellido?: string | null }): PartesNombre {
  return {
    nombres: [e.primerNombre, e.segundoNombre].filter(Boolean).join(" "),
    apellidos: [e.primerApellido, e.segundoApellido].filter(Boolean).join(" "),
  };
}

/** Palabras que no distinguen a nadie: «María López de Pérez», «Juan de la Cruz». No «y» ni «e»: son iniciales («Y. Mejía»). */
const PARTICULAS = new Set(["de", "del", "la", "las", "los", "vda", "viuda"]);

interface Palabra {
  p: string;
  /** Va después de «de»: el apellido de casada («López de Pérez») puede no estar en la ficha. */
  opcional: boolean;
}

function palabrasMarcadas(texto: string): Palabra[] {
  const r: Palabra[] = [];
  let trasDe = false;
  for (const p of sinAcentos(texto).replace(/[^a-z0-9]+/g, " ").split(" ")) {
    if (!p) continue;
    if (PARTICULAS.has(p)) { trasDe = trasDe || p === "de" || p === "del" || p === "vda" || p === "viuda"; continue; }
    if (!/\d/.test(p)) r.push({ p, opcional: trasDe });
    trasDe = false;
  }
  return r;
}

/** Las palabras de un nombre, sin tildes ni signos, en minúscula y sin partículas ni números. */
export function palabrasDeNombre(texto: string): string[] {
  return palabrasMarcadas(texto).map((x) => x.p);
}

/** Distancia de Damerau (con transposición de letras vecinas). Con más de 2 letras de diferencia en el largo, 3: no importa cuánto. */
function distancia(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const costo = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + costo);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/**
 * Una palabra de la fila contra una de la ficha. `dePila`: en un nombre de pila la última
 * letra no puede cambiar ni sobrar (Mario/María, Daniel/Daniela, Juan/Juana).
 */
export function palabraCoincide(delArchivo: string, deFicha: string, dePila: boolean): boolean {
  if (delArchivo === deFicha) return true;
  const [corta, larga] = delArchivo.length <= deFicha.length ? [delArchivo, deFicha] : [deFicha, delArchivo];
  // Inicial («J.») o abreviatura de dos letras («Ma.»), escritas en la fila: el comienzo de la palabra.
  if (delArchivo === corta && corta.length <= 2 && larga.startsWith(corta)) return true;
  // Un error de tecleo en palabras de 4 letras o más.
  if (corta.length < 4) return false;
  if (dePila && delArchivo[delArchivo.length - 1] !== deFicha[deFicha.length - 1]) return false;
  return distancia(delArchivo, deFicha) <= 1;
}

/** Cuántas palabras de la fila encuentran pareja en la lista, cada palabra de la ficha usada una sola vez. */
function emparejar(fila: readonly Palabra[], deFicha: string[], usadas: Set<number>, coincide: (a: string, b: string) => boolean): number {
  let n = 0;
  for (const [i, { p }] of fila.entries()) {
    if (usadas.has(i)) continue;
    const j = deFicha.findIndex((q) => q !== "" && coincide(p, q));
    if (j < 0) continue;
    deFicha[j] = "";
    usadas.add(i);
    n++;
  }
  return n;
}

/** La misma palabra escrita de otra forma («Jhonatan» y «Jonathan»): ni coincide ni choca. */
const variante = (a: string, b: string) => a.length >= 6 && b.length >= 6 && a[0] === b[0] && distancia(a, b) <= 2;

/**
 * ¿El nombre de la fila es el del empleado? Si la fila no trae nombre, no hay qué comparar:
 * sí. Con una sola palabra («Juan»), basta que sea uno de sus nombres o apellidos. Con dos o
 * más, tiene que coincidir al menos un nombre de pila y al menos un apellido, y ninguna
 * palabra de la fila puede chocar con una de la ficha que quedó sin pareja: «Juan Antonio
 * López» no es «Juan Carlos López Pérez». Una palabra de más no choca si la ficha no tiene
 * dónde ponerla (la ficha sin segundo nombre) o si es el apellido de casada («de Pérez»).
 *
 * Sin la ficha partida (sólo el nombre completo), basta que coincidan dos palabras, sin choques.
 */
export function nombreCoincide(delArchivo: string | null | undefined, ficha: PartesNombre | string): boolean {
  const fila = palabrasMarcadas(delArchivo ?? "");
  if (fila.length === 0) return true;
  const usadas = new Set<number>();
  const pila = typeof ficha === "string" ? [] : palabrasDeNombre(ficha.nombres);
  const apellidos = typeof ficha === "string" ? palabrasDeNombre(ficha) : palabrasDeNombre(ficha.apellidos);
  const libresPila = [...pila];
  const libresApellidos = [...apellidos];
  // Primero las palabras exactas, para que «Pérez» no se lleve por parecido un nombre que sí está.
  const igual = (a: string, b: string) => a === b;
  let dePila = emparejar(fila, libresPila, usadas, igual);
  let deApellido = emparejar(fila, libresApellidos, usadas, igual);
  dePila += emparejar(fila, libresPila, usadas, (a, b) => palabraCoincide(a, b, true));
  deApellido += emparejar(fila, libresApellidos, usadas, (a, b) => palabraCoincide(a, b, false));

  // Lo que sobra de cada lado: si a los dos les sobra algo, chocan (salvo que sea la misma palabra mal escrita).
  const sobraFicha = [...libresPila, ...libresApellidos].filter(Boolean);
  const sobraFila = fila.filter((x, i) => !usadas.has(i) && !x.opcional).map((x) => x.p);
  for (const p of [...sobraFila]) {
    const j = sobraFicha.findIndex((q) => q !== "" && variante(p, q));
    if (j >= 0) { sobraFicha[j] = ""; sobraFila.splice(sobraFila.indexOf(p), 1); }
  }
  const choques = Math.min(sobraFila.length, sobraFicha.filter(Boolean).length);

  if (fila.length === 1) return dePila + deApellido === 1;
  if (choques > 0) return false;
  if (typeof ficha === "string") return deApellido >= Math.min(2, apellidos.length);
  // Una ficha sin apellidos (o sin nombres) sólo puede exigir lo que tiene.
  return (dePila >= 1 || pila.length === 0) && (deApellido >= 1 || apellidos.length === 0);
}

/** Lo que hace falta del empleado para comparar su nombre. */
export interface EmpleadoConNombre {
  codigo: string;
  nombre: string;
  /** El nombre partido; sin él, se compara contra el nombre completo. */
  partes?: PartesNombre;
}

const limpio = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * El error de una fila cuyo nombre no es el del empleado del código, o null si coincide.
 * Si el nombre de la fila es el de UNA persona que `puedeVer`, se dice su código: casi
 * siempre el error es ése (la fila de al lado, un dígito de más, el código repetido).
 */
export function errorDeNombre<E extends EmpleadoConNombre>(
  delArchivo: string | null | undefined,
  emp: E,
  todos: Iterable<E>,
  puedeVer: (e: E) => boolean,
): string | null {
  if (nombreCoincide(delArchivo, emp.partes ?? emp.nombre)) return null;
  const fila = limpio(delArchivo ?? "");
  const otros: E[] = [];
  for (const e of todos) {
    if (e === emp || !puedeVer(e) || !nombreCoincide(fila, e.partes ?? e.nombre)) continue;
    otros.push(e);
    if (otros.length > 1) break;
  }
  return otros.length === 1
    ? `El código ${emp.codigo} es de ${emp.nombre}, no de «${fila}». En el sistema, «${fila}» es el código ${otros[0].codigo}: corrija el código en el archivo.`
    : `El código ${emp.codigo} es de ${emp.nombre}, no de «${fila}». Revise que no se haya equivocado de fila o de código; si es la misma persona con el nombre escrito de otra forma, escríbalo como en su ficha.`;
}
