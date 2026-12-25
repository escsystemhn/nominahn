"use client";

/**
 * Lo que comparten el formato por sucursal y el formato por grupo: con qué montos sale
 * (`MontosDelArchivo`), si lleva los días trabajados y las horas extra, y qué columnas de
 * deducción, en qué orden y si se recuerdan. Ver `FormatoCaptura` y `FormatoGrupo`.
 */

import MontosDelArchivo, { type MontosElegidos } from "@/components/payroll/MontosDelArchivo";

export interface ColumnaFormato { codigo: string; etiqueta: string; incluida: boolean }

export default function OpcionesFormato({
  montos, diasTrabajados, onDiasTrabajados, horasExtra, onHorasExtra, columnas, onColumnas, puedeRecordar, recordar, onRecordar,
}: {
  montos: MontosElegidos;
  diasTrabajados: boolean;
  onDiasTrabajados: (v: boolean) => void;
  horasExtra: boolean;
  onHorasExtra: (v: boolean) => void;
  columnas: ColumnaFormato[];
  onColumnas: (c: ColumnaFormato[]) => void;
  puedeRecordar: boolean;
  recordar: boolean;
  onRecordar: (v: boolean) => void;
}) {
  return (
    <>
      <MontosDelArchivo m={montos} nombre="formato-montos" />

      <label className="flex items-start gap-2 text-sm text-gray-800" data-opcion-dias>
        <input type="checkbox" className="mt-0.5 h-4 w-4" checked={diasTrabajados} onChange={(e) => onDiasTrabajados(e.target.checked)} />
        <span>
          Incluir los días trabajados
          <span className="block text-xs text-gray-500">
            Una columna antes de todo, con los días con derecho a salario de cada quien. Si escribe menos, la planilla descuenta los que faltan a salario diario.
          </span>
        </span>
      </label>

      <label className="flex items-start gap-2 text-sm text-gray-800" data-opcion-horas-extra>
        <input type="checkbox" className="mt-0.5 h-4 w-4" checked={horasExtra} onChange={(e) => onHorasExtra(e.target.checked)} />
        <span>
          Incluir las horas extra del 25, 50, 75 y 100 %
          <span className="block text-xs text-gray-500">
            Cuatro columnas antes de las deducciones, en horas (no en Lempiras). En la planilla de este período reemplazan a las horas extra de los marcajes.
          </span>
        </span>
      </label>

      <ListaColumnas columnas={columnas} onColumnas={onColumnas} puedeRecordar={puedeRecordar} recordar={recordar} onRecordar={onRecordar}
        nota="Marque las que lleva su planilla y póngalas en su orden. Las de ley no van: las calcula la planilla, salvo el ISR o el RAP si están en manual."
        textoRecordar="Recordar estas columnas, su orden y si lleva días trabajados y horas extra para los próximos formatos" />
    </>
  );
}

/**
 * Las columnas de deducción del formato: cuáles van, en qué orden y si se recuerdan. También la usa
 * el formato de comisiones (`FormatoComisiones`), con su propia nota.
 */
export function ListaColumnas({ columnas, onColumnas, puedeRecordar, recordar, onRecordar, nota, textoRecordar }: {
  columnas: ColumnaFormato[];
  onColumnas: (c: ColumnaFormato[]) => void;
  puedeRecordar: boolean;
  recordar: boolean;
  onRecordar: (v: boolean) => void;
  nota: string;
  textoRecordar: string;
}) {
  const incluidas = columnas.filter((c) => c.incluida);

  function mover(i: number, paso: -1 | 1) {
    const j = i + paso;
    if (j < 0 || j >= columnas.length) return;
    const lista = [...columnas];
    [lista[i], lista[j]] = [lista[j], lista[i]];
    onColumnas(lista);
  }

  return (
    <details className="rounded-lg border border-gray-200 px-3 py-2 text-sm" data-columnas-formato>
      <summary className="cursor-pointer font-medium text-gray-800">Columnas: {incluidas.length} de {columnas.length}</summary>
      <p className="mt-1 text-xs text-gray-500">{nota}</p>
      <ul className="mt-2 divide-y divide-gray-100">
        {columnas.map((c, i) => (
          <li key={c.codigo} className="flex items-center gap-2 py-1">
            <input type="checkbox" className="h-4 w-4 shrink-0" aria-label={`Incluir ${c.etiqueta}`} checked={c.incluida}
              onChange={(e) => onColumnas(columnas.map((x, j) => (j === i ? { ...x, incluida: e.target.checked } : x)))} />
            <span className={`min-w-0 flex-1 truncate ${c.incluida ? "text-gray-900" : "text-gray-400"}`}>{c.etiqueta}</span>
            <button type="button" data-toque className="btn btn-ghost btn-sm px-2" aria-label={`Subir ${c.etiqueta}`} disabled={i === 0} onClick={() => mover(i, -1)}>↑</button>
            <button type="button" data-toque className="btn btn-ghost btn-sm px-2" aria-label={`Bajar ${c.etiqueta}`} disabled={i === columnas.length - 1} onClick={() => mover(i, 1)}>↓</button>
          </li>
        ))}
      </ul>
      {puedeRecordar && (
        <label className="mt-2 flex items-center gap-2 text-xs text-gray-700">
          <input type="checkbox" className="h-4 w-4" checked={recordar} onChange={(e) => onRecordar(e.target.checked)} />
          {textoRecordar}
        </label>
      )}
    </details>
  );
}
