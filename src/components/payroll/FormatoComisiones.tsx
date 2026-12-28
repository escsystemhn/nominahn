"use client";

/**
 * Descargar el formato de captura de la PLANILLA DE COMISIONES (2026-12-24, pedido de Edbin:
 * «generar la plantilla de deducciones para las comisiones de la misma forma que las
 * ordinarias»). Se elige el grupo (o una de sus sucursales) y el mes de pago; sale el Excel con
 * los marcados «Gana comisiones» por departamento, la comisión, sus deducciones y los totales.
 * Se sube en la planilla de comisiones de esa unidad y mes, aunque se cree después.
 *
 * Es una opción más de Deducciones → Exportar, sólo con el módulo encendido. Las columnas de
 * deducción son las del formato de la empresa (las mismas que en las ordinarias).
 */

import { useEffect, useState } from "react";
import { Campo, Modal } from "@/components/ui/ModalForm";
import { ListaColumnas, type ColumnaFormato } from "@/components/payroll/OpcionesFormato";
import { errorDeMeses, mesAnteriorA, nombreMes } from "@/lib/payroll/planilla-comisiones";

interface Unidad { id: string; nombre: string; marcados: number }
interface Grupo extends Unidad { sucursales: Unidad[] }
interface PlanillaComisiones {
  id: string; sucursalId: string | null; divisionId: string | null; departamentoId: string | null;
  mesPago: string; mesVentas: string | null; estado: string; lineas: number;
}
interface Opciones {
  etiquetas: { grupo: string; sucursal: string; sucursales: string; todas: string };
  conDivisiones: boolean;
  grupos: Grupo[];
  planillas: PlanillaComisiones[];
  columnas: ColumnaFormato[];
  puedeRecordar: boolean;
}

const ESTADO: Record<string, string> = { BORRADOR: "en borrador", CALCULADA: "calculada", APROBADA: "aprobada", PAGADA: "pagada" };
const vendedores = (n: number) => (n === 1 ? "1 vendedor" : `${n} vendedores`);

export default function FormatoComisiones({ fechaInicial, encabezado, onCerrar }: {
  /** AAAA-MM-DD: su mes es el mes de pago con que arranca. */
  fechaInicial: string;
  /** Lo que va arriba: la elección entre los formatos y la lista de empleados. */
  encabezado: React.ReactNode;
  onCerrar: () => void;
}) {
  const [opciones, setOpciones] = useState<Opciones | null>(null);
  const [meses, setMeses] = useState(() => {
    const pago = fechaInicial.slice(0, 7);
    return { pago, ventas: mesAnteriorA(pago) };
  });
  const [grupoId, setGrupoId] = useState("");
  const [divisionId, setDivisionId] = useState("");
  const [columnas, setColumnas] = useState<ColumnaFormato[]>([]);
  const [recordar, setRecordar] = useState(false);
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let vivo = true;
    void (async () => {
      try {
        const r = await fetch("/api/exportar/deducciones/formato-comisiones", { cache: "no-store" });
        const d = await r.json().catch(() => ({}));
        if (!vivo) return;
        if (!r.ok) throw new Error(d.error ?? "No se pudieron cargar los grupos.");
        const o = d as Opciones;
        setOpciones(o);
        setColumnas(o.columnas);
        // Arranca en el primer grupo con vendedores marcados.
        setGrupoId((o.grupos.find((g) => g.marcados > 0) ?? o.grupos[0])?.id ?? "");
      } catch (e) {
        if (vivo) setError(e instanceof Error ? e.message : "No se pudieron cargar los grupos.");
      }
    })();
    return () => { vivo = false; };
  }, []);

  const et = opciones?.etiquetas ?? { grupo: "Grupo", sucursal: "Sucursal", sucursales: "Sucursales", todas: "Todas las sucursales" };
  const grupo = opciones?.grupos.find((g) => g.id === grupoId) ?? null;
  const division = grupo?.sucursales.find((v) => v.id === divisionId) ?? null;
  const unidad = division?.nombre ?? grupo?.nombre ?? "";

  // La planilla de comisiones de esa unidad y mes, si existe, y las que impedirían subir el archivo.
  const delMes = (opciones?.planillas ?? []).filter((p) => p.sucursalId === grupoId && p.mesPago === meses.pago);
  const existente = delMes.find((p) => (p.divisionId ?? "") === divisionId && !p.departamentoId) ?? null;
  const porSucursal = delMes.filter((p) => p.divisionId);
  const conflicto = existente
    ? null
    : !divisionId && porSucursal.length
      ? `En ${nombreMes(meses.pago)} ya hay planilla de comisiones por ${et.sucursal.toLowerCase()} (${porSucursal.map((p) => grupo?.sucursales.find((v) => v.id === p.divisionId)?.nombre ?? "").filter(Boolean).join(", ")}): elija la ${et.sucursal.toLowerCase()}.`
      : divisionId && delMes.some((p) => !p.divisionId && !p.departamentoId)
        ? `En ${nombreMes(meses.pago)} ya hay una planilla de comisiones de todo ${grupo?.nombre}: elija «${et.todas}».`
        : null;
  const mesVentas = existente?.mesVentas ?? meses.ventas;
  const errorMeses = errorDeMeses(meses.pago, mesVentas);
  const marcados = division ? division.marcados : grupo?.marcados ?? 0;
  const filas = Math.max(marcados, existente?.lineas ?? 0);
  const puede = !!grupo && filas > 0 && !conflicto && !errorMeses;

  async function descargar() {
    if (!grupo) return;
    setCargando(true);
    setError(null);
    try {
      const r = await fetch("/api/exportar/deducciones/formato-comisiones", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sucursalId: grupo.id, divisionId: divisionId || null, mesPago: meses.pago, mesVentas,
          columnas: columnas.filter((c) => c.incluida).map((c) => c.codigo),
          recordar: !!opciones?.puedeRecordar && recordar,
        }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error ?? "No se pudo generar el formato. Intente de nuevo.");
      }
      const nombre = /filename="?([^";]+)/i.exec(r.headers.get("Content-Disposition") ?? "")?.[1] ?? "comisiones.xlsx";
      const enlace = URL.createObjectURL(await r.blob());
      const a = document.createElement("a");
      a.href = enlace;
      a.download = nombre;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(enlace);
      onCerrar();
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo generar el formato. Intente de nuevo.");
      setCargando(false);
    }
  }

  return (
    <Modal titulo="Exportar deducciones" error={error ?? (grupo ? errorMeses : null)} cargando={cargando} puedeGuardar={puede} onCerrar={onCerrar} onGuardar={() => void descargar()}
      textoGuardar={`Descargar formato (${vendedores(filas)})`}>
      {encabezado}

      <div className="grid grid-cols-2 gap-3" data-formato-comisiones={`${meses.pago}|${mesVentas}`}>
        <Campo etiqueta="Mes de pago">
          <input type="month" className="input" value={meses.pago} aria-label="Mes de pago"
            onChange={(e) => {
              const pago = e.target.value;
              // Las ventas siguen al mes de pago mientras sean las del mes anterior.
              setMeses((m) => ({ pago, ventas: m.ventas === mesAnteriorA(m.pago) && pago ? mesAnteriorA(pago) : m.ventas }));
            }} />
        </Campo>
        <Campo etiqueta="Mes de las ventas">
          <input type="month" className="input" value={mesVentas} max={meses.pago || undefined} aria-label="Mes de las ventas" disabled={!!existente?.mesVentas}
            onChange={(e) => setMeses((m) => ({ ...m, ventas: e.target.value }))} />
        </Campo>
      </div>

      {opciones === null && !error && <p className="text-sm text-gray-500">Cargando grupos…</p>}
      {opciones && opciones.grupos.length === 0 && <p className="text-sm text-gray-600">En su alcance no hay grupos activos.</p>}

      {opciones && opciones.grupos.length > 0 && (
        <>
          <Campo etiqueta={et.grupo}>
            <select className="input" value={grupoId} aria-label={et.grupo} onChange={(e) => { setGrupoId(e.target.value); setDivisionId(""); }}>
              {opciones.grupos.map((g) => <option key={g.id} value={g.id}>{g.nombre} · {vendedores(g.marcados)}</option>)}
            </select>
          </Campo>
          {opciones.conDivisiones && grupo && grupo.sucursales.length > 0 && (
            <Campo etiqueta={et.sucursal}>
              <select className="input" value={divisionId} aria-label={et.sucursal} onChange={(e) => setDivisionId(e.target.value)}>
                <option value="">{et.todas} · {vendedores(grupo.marcados)}</option>
                {grupo.sucursales.map((v) => <option key={v.id} value={v.id}>{v.nombre} · {vendedores(v.marcados)}</option>)}
              </select>
            </Campo>
          )}

          {grupo && filas === 0 && (
            <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800" data-comisiones-sin-marcados>
              Nadie de {unidad} está marcado «Gana comisiones». Márquelo en la ficha de cada vendedor (Empleados → Editar) y vuelva aquí.
            </p>
          )}
          {grupo && conflicto && (
            <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800" data-comisiones-conflicto>{conflicto}</p>
          )}
          {grupo && !conflicto && (
            <p className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700" data-comisiones-planilla={existente ? existente.id : "nueva"}>
              {existente
                ? <>Ya existe la planilla de comisiones de {unidad} de {nombreMes(meses.pago)} ({ESTADO[existente.estado] ?? existente.estado.toLowerCase()}{existente.lineas ? `, ${existente.lineas === 1 ? "1 línea" : `${existente.lineas} líneas`}` : ""}): el archivo sale con lo que ya tiene y se sube en ella.{existente.estado !== "BORRADOR" && " Para subirlo, primero vuélvala a borrador."}</>
                : <>Todavía no hay planilla de comisiones de {unidad} de {nombreMes(meses.pago)}. Puede descargar el formato ya: se sube en ella cuando la cree (Planillas → Nueva planilla → Comisiones).</>}
            </p>
          )}

          <ListaColumnas columnas={columnas} onColumnas={setColumnas} puedeRecordar={opciones.puedeRecordar} recordar={recordar} onRecordar={setRecordar}
            nota="La comisión, la retención en la fuente (ISR) y la retención RAP van siempre. Las demás son las del formato de las planillas ordinarias: marque las que lleva y póngalas en su orden. El IHSS no va: se cobra en la ordinaria."
            textoRecordar="Recordar estas columnas y su orden, también para el formato de las planillas ordinarias (las deducciones son las mismas)" />

          <p className="rounded-md border border-amber-100 bg-amber-50 px-3 py-2 text-xs text-amber-700">
            Los vendedores marcados «Gana comisiones», por departamento{!divisionId && opciones.conDivisiones ? `, con las ${et.sucursales.toLowerCase()} una debajo de otra` : ""}: escriba
            la comisión y lo que se descuenta de cada tipo; los totales se calculan solos. Súbalo en Importar, eligiendo «Comisiones» en
            «Planilla» y la planilla de esa{opciones.conDivisiones && divisionId ? ` ${et.sucursal.toLowerCase()}` : ` ${et.grupo.toLowerCase()}`} y mes: verá cada línea antes de aplicar. La descarga queda registrada en la auditoría.
          </p>
        </>
      )}
    </Modal>
  );
}
