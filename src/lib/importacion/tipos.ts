/**
 * Tipos compartidos entre el servidor (validación y aplicación de lotes) y el
 * cliente (asistente de importación).
 *
 * Viven aparte porque el componente de React que dibuja la vista previa no puede
 * arrastrar el módulo de columnas —que importa Prisma— hasta el navegador.
 */

export interface ColumnaCsv {
  /** Nombre estable con el que se busca la columna en el archivo. */
  readonly clave: string;
  /** Cabecera que se escribe al exportar. */
  readonly etiqueta: string;
  /** Ayuda que se muestra en la plantilla y en el asistente. */
  readonly descripcion: string;
  /** Requiere el permiso de datos personales para exportarse. */
  readonly sensible?: boolean;
  /** Obligatoria al dar de alta un registro nuevo. */
  readonly requerido?: boolean;
  /** Se exporta para dar contexto, pero al importar se ignora. */
  readonly soloLectura?: boolean;
  readonly ejemplo?: string;
  /** Celda numérica en Excel, para columnas que no están en la lista fija de `xlsx.ts` (los tipos de deducción). */
  readonly formato?: "monto" | "entero";
}

/** Lo que completa las rutas /api/importar y /api/exportar. */
export type RecursoImportacion = "empleados" | "deducciones" | "horas-extra" | "tipos-deduccion" | "horarios";

/** Qué se permite hacer con las filas del archivo. */
export type ModoImportacion = "CREAR" | "ACTUALIZAR" | "CREAR_O_ACTUALIZAR";

export type Severidad = "ERROR" | "AVISO";

/**
 * Una incidencia detectada al validar.
 *
 * ERROR bloquea la fila; AVISO la deja pasar informando. La distinción importa:
 * un archivo de 300 filas con 2 errores debe poder aplicarse tras corregir esas
 * 2, no obligar a repasar las 300.
 */
export interface Incidencia {
  /** Línea REAL del archivo, la que ve el usuario al abrirlo. */
  linea: number;
  /** Cabecera afectada, si la incidencia es de una columna concreta. */
  columna?: string;
  severidad: Severidad;
  mensaje: string;
  /** La hoja, en un libro con varias (el formato por grupo): las líneas se repiten entre hojas. */
  hoja?: string;
}

/**
 * Filas de datos leídas del archivo: las de la vista previa (altas, cambios y omitidas) y
 * las que tienen errores. Antes se contaban sólo las primeras y «N filas leídas» salía corto
 * justo cuando había errores.
 */
export function filasLeidas(r: { previsualizacion: { linea: number }[]; incidencias: Incidencia[] }): number {
  const lineas = new Set(r.previsualizacion.map((f) => f.linea));
  for (const i of r.incidencias) if (i.severidad === "ERROR" && i.linea > 1) lineas.add(i.linea);
  return lineas.size;
}

/** Qué se hará con una fila si se confirma el lote. */
export type AccionFila = "CREAR" | "ACTUALIZAR" | "OMITIR";

/** Resumen de una fila para la vista previa, sin exponer el registro completo. */
export interface FilaPrevisualizada {
  linea: number;
  /** QUITAR: un monto del período que deja de cobrarse. */
  accion: AccionFila | "QUITAR";
  /** Identificador legible: código de empleado, o empleado + deducción. */
  referencia: string;
  /** Descripción corta de lo que cambia, para las filas de actualización. */
  cambios?: string[];
  /** La hoja, en un libro con varias (el formato por grupo). */
  hoja?: string;
}

/** Lo que devuelve la fase de validación. */
export interface InformeValidacion {
  loteId: string | null;
  tipo: "EMPLEADOS" | "DEDUCCIONES" | "HORAS_EXTRA" | "HORARIOS";
  nombreArchivo: string;
  totalFilas: number;
  totalCrear: number;
  totalActualizar: number;
  totalOmitir: number;
  totalErrores: number;
  incidencias: Incidencia[];
  filas: FilaPrevisualizada[];
  /** Cabeceras del archivo que no corresponden a ninguna columna conocida. */
  columnasDesconocidas: string[];
  /** Momento en que el lote deja de poder confirmarse. */
  expiraEn: string | null;
  /** `false` cuando hay errores: no hay nada que confirmar. */
  aplicable: boolean;
  /** Cifras propias de la vista previa, en lugar de altas, actualizaciones y omitidas. */
  cifras?: Array<{ label: string; valor: number }>;
  /** Una línea que dice qué se va a aplicar, sobre la tabla de detalle. */
  resumen?: string;
  /** Montos del período: columnas que todavía no son tipos de deducción, con lo que se propone para crearlas. */
  tiposNuevos?: TipoSugerido[];
  /** Montos del período: a qué tipo se asignó cada columna del archivo, y por qué. */
  columnasLeidas?: ColumnaLeida[];
  /** Montos del período: los tipos a los que se puede asignar una columna que no se reconoce. */
  tiposExistentes?: Array<{ codigo: string; etiqueta: string }>;
  /** Montos del período: lo que suma cada columna, para cuadrarlo contra la hoja original. */
  totalesColumnas?: TotalColumna[];
  /** Montos del período: el archivo se descargó para otro período que el elegido. */
  otroPeriodo?: ArchivoOtroPeriodo;
}

/**
 * El archivo de una quincena que se sube eligiendo otra (2026-12-21): de cuál es, a cuál se
 * está aplicando y si se toman los días trabajados y las horas extra que traía.
 */
export interface ArchivoOtroPeriodo {
  /** «de la 1.ª quincena de diciembre de 2026». */
  delArchivo: string;
  /** «a la 2.ª quincena de diciembre de 2026»: el elegido al subirlo. */
  elegido: string;
  /** El formato por grupo se puede aplicar a sus propios períodos o al elegido; los demás, siempre al elegido. */
  porGrupo: boolean;
  destino: DestinoArchivo;
  /** El libro por grupo: a qué período iría cada hoja si se usa para el elegido. */
  hojas: Array<{ hoja: string; suyo: string; destino: string }>;
  /** Se toman también sus días, sus horas extra y su base del RAP. */
  conPropios: boolean;
  /** Personas con días, horas extra o base del RAP de aquel período. */
  propios: { dias: number; horas: number; base: number };
}

/** SUYO: cada hoja, a su período. ELEGIDO: el libro se usa para el período elegido. */
export type DestinoArchivo = "SUYO" | "ELEGIDO";

/**
 * Totales de control: lo que suma una columna de deducción en las filas de empleados del
 * archivo (tal como viene, se aplique o no cada celda), para cuadrarlo contra la hoja de
 * donde salió antes de confirmar.
 */
export interface TotalColumna {
  /** La hoja, en un libro con varias (el formato por grupo). */
  hoja?: string;
  /** El encabezado tal como viene en el archivo. */
  cabecera: string;
  /** «Nombre (CÓDIGO)» del tipo al que se asignó. */
  tipo: string;
  /** Filas de empleados con un monto distinto de cero en la columna. */
  personas: number;
  /** La suma, con dos decimales («1234.50»). */
  total: string;
  /** Lo que dice la fila de totales del archivo, si trae una; null si no trae. */
  delArchivo: string | null;
  /** Si la suma es la de la fila de totales; null si el archivo no trae una. */
  cuadra: boolean | null;
}

/** Una columna del archivo de montos que se tomó como un tipo de deducción. */
export interface ColumnaLeida {
  cabecera: string;
  /** «Nombre (CÓDIGO)» del tipo. */
  tipo: string;
  codigo: string;
  /** NOMBRE: por su nombre o código; PARECIDO: con abreviaturas («Ptamo.» = préstamo); RECORDADA: alguien la asignó antes. */
  por: "NOMBRE" | "PARECIDO" | "RECORDADA";
}

/** Una columna del archivo de montos que no es un tipo de deducción, y cómo se propone crearlo. */
export interface TipoSugerido {
  cabecera: string;
  nombre: string;
  codigo: string;
  /** Categoría propuesta (`CategoriaDeduccion`); la persona la confirma. */
  tipo: string;
  /** Celdas con monto en esa columna. */
  conMontos: number;
  /** Se propone crearla (marcada). */
  crear: boolean;
  /** Por qué se propone no crearla. */
  motivo: string | null;
}

/** Lo que devuelve la fase de aplicación. */
export interface ResultadoImportacion {
  loteId: string;
  creados: number;
  actualizados: number;
  omitidos: number;
  /** Frase del resultado, si el recurso la escribe a su manera. */
  mensaje?: string;
}
