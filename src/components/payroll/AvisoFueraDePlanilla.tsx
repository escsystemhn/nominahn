/**
 * Quién cobra en el período y no está en la planilla de su sucursal, que ya se generó: quién
 * es, por qué y qué botones pulsar para incluirlo, según cómo esté esa planilla (2026-12-21;
 * antes sólo decía cuántos). En la lista por período y en la ventana de generar.
 */

import Link from "next/link";
import { comoIncluir, unirNombres, type PersonaFuera } from "@/lib/payroll/lote-planillas";
import type { EstadoLista } from "@/lib/payroll/planillas-por-periodo";

export interface FueraDePlanilla {
  /** La sucursal (o el grupo) de la planilla. */
  nombre: string;
  empleados: number;
  personas: PersonaFuera[];
  planillaId: string;
  estado: EstadoLista;
  /** Pagada, de un mes en período de adaptación. */
  reabrible: boolean;
}

/** Más nombres no ayudan a leer el aviso: los demás se ven en la planilla al recalcularla. */
const MAXIMO = 5;

function Personas({ personas, verFichas }: { personas: PersonaFuera[]; verFichas: boolean }) {
  const resto = personas.length - MAXIMO;
  return (
    <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
      {personas.slice(0, MAXIMO).map((p) => (
        <li key={p.id} className="font-medium">
          {verFichas ? <Link href={`/empleados/${p.id}`} className="underline decoration-amber-400 underline-offset-2 hover:decoration-amber-900">{p.nombre}</Link> : p.nombre}{" "}
          <span className="font-normal">({p.codigo})</span>
        </li>
      ))}
      {resto > 0 && <li>y {resto} más</li>}
    </ul>
  );
}

/** Gente sin sucursal en un grupo que sí las usa: mientras no tenga una, ninguna planilla por sucursal la paga. */
export interface GenteSinDivision {
  /** El grupo. */
  nombre: string;
  empleados: number;
  personas: PersonaFuera[];
}

export function AvisoSinDivision({ u, frecuencia, nivel, verFichas }: {
  u: GenteSinDivision;
  frecuencia: string;
  /** «sucursal» o «división». */
  nivel: string;
  verFichas: boolean;
}) {
  const una = u.empleados === 1;
  return (
    <>
      <p>
        <span className="font-semibold">{u.nombre}:</span>{" "}
        {una ? "1 empleado" : `${u.empleados} empleados`} de planilla {frecuencia} no {una ? "tiene" : "tienen"} {nivel} asignada, y no {una ? "entra" : "entran"} en ninguna planilla de este período.
      </p>
      <Personas personas={u.personas} verFichas={verFichas} />
      <p className="mt-1.5">
        En su ficha, {una ? "páselo" : "páselos"} a un departamento de la {nivel} que {una ? "le" : "les"} toca. Si todo el departamento es de una {nivel}, asígnesela al departamento en Configuración, Organización. Después genere la planilla de esa {nivel} o, si ya existe, recalcúlela.
      </p>
    </>
  );
}

export default function AvisoFueraDePlanilla({ u, frecuencia, verFichas }: { u: FueraDePlanilla; frecuencia: string; verFichas: boolean }) {
  const entran = u.personas.filter((p) => !p.sinDias);
  const sinDias = u.personas.filter((p) => p.sinDias);
  return (
    <>
      <p>
        <span className="font-semibold">{u.nombre}:</span>{" "}
        {u.empleados === 1 ? "1 empleado" : `${u.empleados} empleados`} de planilla {frecuencia} no {u.empleados === 1 ? "está" : "están"} en su planilla de este período.
      </p>
      <Personas personas={[...entran, ...sinDias]} verFichas={verFichas} />
      {entran.length > 0 && (
        <p className="mt-1.5" data-como-incluir>
          {entran.length === 1 ? "Entró, se reactivó o cambió" : "Entraron, se reactivaron o cambiaron"} de sucursal o de tipo de planilla después de generarla. {comoIncluir(u.estado, entran.length, u.reabrible)}{" "}
          Si no {entran.length === 1 ? "le" : "les"} corresponde esta planilla, corrija su ficha y el aviso se quita solo.
        </p>
      )}
      {sinDias.length > 0 && (
        <p className="mt-1.5" data-sin-dias>
          {entran.length > 0 ? `${unirNombres(sinDias.slice(0, MAXIMO).map((p) => p.nombre))}: su` : "Su"} ficha no da ningún día que pagar en este período, por eso recalcular no {sinDias.length === 1 ? "lo" : "los"} incluye. Revise la fecha de ingreso, la de salida y el estado.
        </p>
      )}
      <Link href={`/planillas/${u.planillaId}`} className="btn btn-sm mt-2 border border-amber-300 bg-white text-amber-900 hover:bg-amber-100">Abrir la planilla</Link>
    </>
  );
}
