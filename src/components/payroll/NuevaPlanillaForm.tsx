"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { etiquetasNiveles } from "@/lib/organizacion/estructura";
import { mesAnteriorA } from "@/lib/payroll/planilla-comisiones";
import { esFechaIso, finPropuesto, type TipoPlanillaPeriodo } from "@/lib/payroll/periodos-planilla";

interface Props {
  empresas: Array<{ id: string; nombre: string }>;
  sucursales: Array<{ id: string; nombre: string; empresaId: string }>;
  /** Vacío si el administrador no habilitó el nivel División. */
  divisiones: Array<{ id: string; nombre: string; sucursalId: string }>;
  departamentos: Array<{ id: string; nombre: string; sucursalId: string; divisionId: string | null }>;
  conDivisiones: boolean;
  conJerarquia: boolean;
  /** Módulo de comisiones encendido: se puede elegir «Comisiones». */
  conComisiones?: boolean;
  claseInicial?: "ORDINARIA" | "COMISIONES";
  /** «AAAA-MM» de hoy en Honduras: el mes de pago por omisión. */
  mesActual?: string;
}

const tiposPlanilla = [
  { value: "MENSUAL", label: "Mensual", desc: "1 pago por mes, 30 días" },
  { value: "QUINCENAL", label: "Quincenal", desc: "2 pagos por mes, 15 días c/u" },
  { value: "SEMANAL", label: "Semanal", desc: "4 pagos por mes, 7 días c/u" },
];

export default function NuevaPlanillaForm({
  empresas, sucursales, divisiones, departamentos, conDivisiones, conJerarquia,
  conComisiones = false, claseInicial = "ORDINARIA", mesActual = new Date().toISOString().slice(0, 7),
}: Props) {
  const niveles = etiquetasNiveles(conJerarquia);
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  /** La que ya existe para esa sucursal y ese mes: el error ofrece abrirla. */
  const [existente, setExistente] = useState<string | null>(null);
  const [clase, setClase] = useState<"ORDINARIA" | "COMISIONES">(conComisiones ? claseInicial : "ORDINARIA");
  const deComisiones = clase === "COMISIONES";
  // Las ventas, por omisión, del mes anterior al de pago (se pagan a mes vencido).
  const [meses, setMeses] = useState({ pago: mesActual, ventas: mesAnteriorA(mesActual) });
  const [form, setForm] = useState({
    tipo: "MENSUAL",
    empresaId: empresas[0]?.id ?? "",
    sucursalId: "",
    divisionId: "",
    departamentoId: "",
    fechaInicio: "",
    fechaFin: "",
  });

  function setField(k: keyof typeof form, v: string) {
    setForm((f) => ({ ...f, [k]: v }));
  }

  // Alcance en cascada: al cambiar un nivel se limpian los de abajo, que
  // podrían ya no pertenecerle.
  const sucursalesEmpresa = sucursales.filter((s) => s.empresaId === form.empresaId);
  const divisionesSucursal = divisiones.filter((v) => v.sucursalId === form.sucursalId);
  const departamentosVisibles = departamentos.filter((d) =>
    d.sucursalId === form.sucursalId && (!form.divisionId || d.divisionId === form.divisionId)
  );

  function autoFechas(tipo: string, inicio: string) {
    if (!esFechaIso(inicio)) return;
    const fechaFin = finPropuesto(tipo as TipoPlanillaPeriodo, inicio);
    setForm((f) => ({ ...f, fechaFin }));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError("");
    setExistente(null);
    try {
      const res = deComisiones
        ? await fetch("/api/planillas/comisiones", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            empresaId: form.empresaId, sucursalId: form.sucursalId, divisionId: form.divisionId || null,
            mesPago: meses.pago, mesVentas: meses.ventas,
          }),
        })
        : await fetch("/api/planillas", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(form),
        });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (typeof data.planillaId === "string") setExistente(data.planillaId);
        throw new Error(data.error ?? "Error al crear planilla");
      }
      router.push(`/planillas/${data.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error al crear la planilla");
    } finally {
      setLoading(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="panel space-y-5 p-6">
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700" role="alert">
          {error}
          {existente && <> <Link href={`/planillas/${existente}`} className="font-medium underline">Abrirla</Link></>}
        </div>
      )}

      {conComisiones && (
        <div>
          <label className="mb-2 block text-sm font-medium text-gray-700">Clase de planilla</label>
          <div className="grid grid-cols-2 gap-3" role="radiogroup" aria-label="Clase de planilla">
            {([
              ["ORDINARIA", "Ordinaria", "Salario, horas extra, IHSS, RAP e ISR calculados"],
              ["COMISIONES", "Comisiones", "Montos calculados en el ERP de ventas, por plantilla"],
            ] as const).map(([valor, titulo, desc]) => (
              <button
                key={valor}
                type="button"
                role="radio"
                aria-checked={clase === valor}
                data-clase={valor}
                onClick={() => { setClase(valor); setError(""); setExistente(null); }}
                className={`rounded-lg border-2 p-3 text-left transition-colors ${
                  clase === valor ? "border-blue-600 bg-blue-50" : "border-gray-200 hover:border-gray-300"
                }`}
              >
                <p className="text-sm font-medium">{titulo}</p>
                <p className="mt-0.5 text-xs text-gray-500">{desc}</p>
              </button>
            ))}
          </div>
        </div>
      )}

      {!deComisiones && (
      <div>
        <label className="mb-2 block text-sm font-medium text-gray-700">Tipo de planilla</label>
        <div className="grid grid-cols-3 gap-3">
          {tiposPlanilla.map((t) => (
            <button
              key={t.value}
              type="button"
              onClick={() => { setField("tipo", t.value); autoFechas(t.value, form.fechaInicio); }}
              className={`rounded-lg border-2 p-3 text-left transition-colors ${
                form.tipo === t.value ? "border-blue-600 bg-blue-50" : "border-gray-200 hover:border-gray-300"
              }`}
            >
              <p className="text-sm font-medium">{t.label}</p>
              <p className="mt-0.5 text-xs text-gray-500">{t.desc}</p>
            </button>
          ))}
        </div>
      </div>
      )}

      <div>
        <label htmlFor="pl-empresa" className="mb-1 block text-sm font-medium text-gray-700">{niveles.empresaLegal}</label>
        <select
          id="pl-empresa"
          value={form.empresaId}
          onChange={(e) => setForm((f) => ({ ...f, empresaId: e.target.value, sucursalId: "", divisionId: "", departamentoId: "" }))}
          required
          className="input"
        >
          {empresas.map((emp) => <option key={emp.id} value={emp.id}>{emp.nombre}</option>)}
        </select>
      </div>

      <fieldset className="space-y-3">
        <legend className="text-sm font-medium text-gray-700">{deComisiones ? "Sucursal de la planilla" : "Alcance"}</legend>
        <p className="text-xs text-gray-500">
          {deComisiones
            ? conDivisiones
              ? `Una planilla de comisiones por ${niveles.division.toLowerCase()} y mes, o una para ${niveles.todasDivisiones.toLowerCase()} de un ${niveles.sucursal.toLowerCase()} si el ERP las trae en una sola hoja. Lleva a quien venga en la plantilla; nadie puede estar en dos de comisiones del mismo mes.`
              : "Una planilla de comisiones por sucursal y mes. Lleva a quien venga en la plantilla; nadie puede estar en dos de comisiones del mismo mes."
            : "Vacío en un nivel = todo el nivel de arriba. Nadie puede quedar en dos planillas vigentes que cubran las mismas fechas."}
        </p>
        <div className={`grid gap-3 ${deComisiones ? "sm:grid-cols-2" : conDivisiones ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
          <div>
            <label htmlFor="pl-sucursal" className="mb-1 block text-xs font-medium text-gray-700">{niveles.sucursal}</label>
            <select
              id="pl-sucursal"
              value={form.sucursalId}
              onChange={(e) => setForm((f) => ({ ...f, sucursalId: e.target.value, divisionId: "", departamentoId: "" }))}
              required={deComisiones}
              className="input"
            >
              <option value="">{deComisiones ? "Elija…" : niveles.todasSucursales}</option>
              {sucursalesEmpresa.map((s) => <option key={s.id} value={s.id}>{s.nombre}</option>)}
            </select>
          </div>
          {conDivisiones && (
            <div>
              <label htmlFor="pl-division" className="mb-1 block text-xs font-medium text-gray-700">{niveles.division}</label>
              <select
                id="pl-division"
                value={form.divisionId}
                disabled={!form.sucursalId || divisionesSucursal.length === 0}
                onChange={(e) => setForm((f) => ({ ...f, divisionId: e.target.value, departamentoId: "" }))}
                className="input"
              >
                <option value="">{form.sucursalId && divisionesSucursal.length === 0 ? niveles.sinDivisiones : niveles.todasDivisiones}</option>
                {divisionesSucursal.map((v) => <option key={v.id} value={v.id}>{v.nombre}</option>)}
              </select>
            </div>
          )}
          {!deComisiones && <div>
            <label htmlFor="pl-depto" className="mb-1 block text-xs font-medium text-gray-700">Departamento</label>
            <select
              id="pl-depto"
              value={form.departamentoId}
              disabled={!form.sucursalId}
              onChange={(e) => setField("departamentoId", e.target.value)}
              className="input"
            >
              <option value="">Todos los departamentos</option>
              {departamentosVisibles.map((d) => <option key={d.id} value={d.id}>{d.nombre}</option>)}
            </select>
          </div>}
        </div>
        {deComisiones && conDivisiones && form.sucursalId && !form.divisionId && divisionesSucursal.length > 1 && (
          <p className="rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900" data-aviso-comisiones-grupo>
            Será una sola planilla de comisiones para las {divisionesSucursal.length} {niveles.divisiones.toLowerCase()} de{" "}
            {sucursales.find((s) => s.id === form.sucursalId)?.nombre ?? niveles.sucursal.toLowerCase()}: se sube un solo archivo y cada línea
            sigue siendo de la {niveles.division.toLowerCase()} de su empleado. Para una por {niveles.division.toLowerCase()}, elíjala arriba.
          </p>
        )}
        {!deComisiones && conDivisiones && !form.divisionId && !form.departamentoId && (form.sucursalId ? divisionesSucursal : divisiones.filter((v) => sucursalesEmpresa.some((s) => s.id === v.sucursalId))).length > 1 && (
          <p className="rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900" data-aviso-una-sola>
            Será una sola planilla para {form.sucursalId ? `las ${divisionesSucursal.length} ${niveles.divisiones.toLowerCase()} de ${sucursales.find((s) => s.id === form.sucursalId)?.nombre ?? niveles.sucursal.toLowerCase()}` : niveles.todasSucursales.toLowerCase()}: se
            confirma, se aprueba y se paga completa. Para tener una por {niveles.division.toLowerCase()}, use{" "}
            <Link href="/planillas" className="font-medium underline underline-offset-2">Generar período</Link>, en Planillas.
          </p>
        )}
      </fieldset>

      {deComisiones ? (
        <>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="pl-mes-pago" className="mb-1 block text-sm font-medium text-gray-700">Mes de pago</label>
              <input
                id="pl-mes-pago"
                type="month"
                value={meses.pago}
                onChange={(e) => {
                  const pago = e.target.value;
                  // Si las ventas seguían en «el mes anterior», se mueven con él.
                  setMeses((m) => ({ pago, ventas: m.ventas === mesAnteriorA(m.pago) && pago ? mesAnteriorA(pago) : m.ventas }));
                }}
                required
                className="input"
              />
              <p className="mt-1 text-xs text-gray-500">La retención cae en la DMR y en la constancia de este mes.</p>
            </div>
            <div>
              <label htmlFor="pl-mes-ventas" className="mb-1 block text-sm font-medium text-gray-700">Ventas de</label>
              <input id="pl-mes-ventas" type="month" value={meses.ventas} max={meses.pago || undefined}
                onChange={(e) => setMeses((m) => ({ ...m, ventas: e.target.value }))} required className="input" />
              <p className="mt-1 text-xs text-gray-500">Sólo como referencia: «Ventas de octubre», en el título y el comprobante.</p>
            </div>
          </div>

          <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
            <p className="mb-1 font-medium">Cómo se llena</p>
            <ul className="space-y-0.5 text-xs">
              <li>• Se crea vacía, en borrador. Desde ella se descarga la plantilla con el personal de la sucursal.</li>
              <li>• La plantilla lleva la comisión, el ISR y el RAP retenidos y cada deducción, como los calcula el ERP de ventas.</li>
              <li>• No calcula nada: IHSS, INFOP e impuesto vecinal van en la planilla ordinaria. Tampoco cobra cuotas de préstamos.</li>
              <li>• Se confirma, aprueba y paga como las demás.</li>
            </ul>
          </div>
        </>
      ) : (
      <>
      <div className="grid grid-cols-2 gap-4">
        <div>
          <label htmlFor="pl-inicio" className="mb-1 block text-sm font-medium text-gray-700">Fecha inicio</label>
          <input
            id="pl-inicio"
            type="date"
            value={form.fechaInicio}
            onChange={(e) => {
              setField("fechaInicio", e.target.value);
              autoFechas(form.tipo, e.target.value);
            }}
            required
            className="input"
          />
        </div>
        <div>
          <label htmlFor="pl-fin" className="mb-1 block text-sm font-medium text-gray-700">Fecha fin</label>
          <input id="pl-fin" type="date" value={form.fechaFin} onChange={(e) => setField("fechaFin", e.target.value)} required className="input" />
        </div>
      </div>

      <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
        <p className="mb-1 font-medium">¿Qué se calculará automáticamente?</p>
        <ul className="space-y-0.5 text-xs">
          <li>• Salario base proporcional según días trabajados</li>
          <li>• Horas extra del período (del reloj, de la carga manual o de la plantilla)</li>
          <li>• IHSS, RAP, AFP e ISR progresivo, con los parámetros de ley configurados</li>
          <li>• Impuesto Vecinal, descuento por ausencias (doble)</li>
          <li>• Préstamos, cooperativa y otras deducciones activas</li>
          <li>• Provisiones: 13vo, 14vo, Vacaciones</li>
          <li>• Aportaciones patronales: IHSS, RAP, INFOP y Fondo de Reserva Laboral</li>
        </ul>
        <p className="mt-2 text-xs font-medium">
          Queda en borrador: podrá revisarla y recalcularla, y no se cobra ninguna cuota hasta confirmarla.
        </p>
      </div>
      </>
      )}

      <div className="flex gap-3 pt-2">
        <button type="button" onClick={() => router.back()} className="btn btn-secondary flex-1">Cancelar</button>
        <button type="submit" disabled={loading} className="btn btn-primary flex-1">
          {loading ? (deComisiones ? "Creando planilla…" : "Calculando planilla…") : deComisiones ? "Crear planilla de comisiones" : "Generar borrador"}
        </button>
      </div>
    </form>
  );
}
