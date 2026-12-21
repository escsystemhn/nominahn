/**
 * Cuánto pagó cada planilla en cada sucursal, para verla repartida (`planillas-por-unidad.ts`):
 * por dónde estaba cada persona AL PAGARSE. Las líneas anteriores a esas columnas no lo
 * tienen guardado y van por su ubicación actual, igual que en los reportes.
 *
 * Con los días no trabajados ya rebajados, como `totalesDeLista`, y sólo con las personas
 * que alcanza la cuenta: las partes suman lo mismo que la fila de su planilla.
 */

import type { PrismaClient } from "@prisma/client";
import { filtroPorEmpleado, type UsuarioConAlcance } from "@/lib/auth/alcance";
import { CERO, money, type MoneyInput } from "./money";
import type { ParteDePlanilla } from "./planillas-por-unidad";

interface Cruda {
  planillaId: string;
  sucursalId: string;
  divisionId: string | null;
  empleados: number;
  bruto: MoneyInput;
  deducciones: MoneyInput;
  neto: MoneyInput;
  ausencias: MoneyInput;
}

export async function partesDePlanillas(
  db: Pick<PrismaClient, "planillaDetalle" | "sucursal" | "division">,
  usuario: UsuarioConAlcance,
  planillaIds: string[],
): Promise<Map<string, ParteDePlanilla[]>> {
  if (planillaIds.length === 0) return new Map();
  const suyas = { planillaId: { in: planillaIds }, ...filtroPorEmpleado(usuario) };
  const [guardadas, antiguas] = await Promise.all([
    db.planillaDetalle.groupBy({
      by: ["planillaId", "sucursalId", "divisionId"],
      where: { ...suyas, departamentoId: { not: null }, sucursalId: { not: null } },
      _count: { _all: true },
      _sum: { totalBruto: true, totalDeducciones: true, salarioNeto: true, ausencias: true },
    }),
    db.planillaDetalle.findMany({
      where: { ...suyas, OR: [{ departamentoId: null }, { sucursalId: null }] },
      select: {
        planillaId: true, totalBruto: true, totalDeducciones: true, salarioNeto: true, ausencias: true,
        empleado: { select: { sucursalId: true, departamento: { select: { divisionId: true } } } },
      },
    }),
  ]);

  const crudas: Cruda[] = [
    ...guardadas.map((g) => ({
      planillaId: g.planillaId, sucursalId: g.sucursalId!, divisionId: g.divisionId, empleados: g._count._all,
      bruto: g._sum.totalBruto ?? CERO, deducciones: g._sum.totalDeducciones ?? CERO, neto: g._sum.salarioNeto ?? CERO, ausencias: g._sum.ausencias ?? CERO,
    })),
    ...antiguas.map((d) => ({
      planillaId: d.planillaId, sucursalId: d.empleado.sucursalId, divisionId: d.empleado.departamento.divisionId, empleados: 1,
      bruto: d.totalBruto, deducciones: d.totalDeducciones, neto: d.salarioNeto, ausencias: d.ausencias,
    })),
  ];

  const distintos = (xs: Array<string | null>) => [...new Set(xs.filter((x): x is string => !!x))];
  const [grupos, divisiones] = await Promise.all([
    db.sucursal.findMany({ where: { id: { in: distintos(crudas.map((c) => c.sucursalId)) } }, select: { id: true, nombre: true } }),
    db.division.findMany({ where: { id: { in: distintos(crudas.map((c) => c.divisionId)) } }, select: { id: true, nombre: true } }),
  ]);
  const grupo = new Map(grupos.map((g) => [g.id, g.nombre]));
  const division = new Map(divisiones.map((d) => [d.id, d.nombre]));

  const salida = new Map<string, Map<string, ParteDePlanilla>>();
  for (const c of crudas) {
    const partes = salida.get(c.planillaId) ?? new Map<string, ParteDePlanilla>();
    const k = `${c.sucursalId}|${c.divisionId ?? ""}`;
    const x = partes.get(k) ?? {
      grupoId: c.sucursalId, grupo: grupo.get(c.sucursalId) ?? "",
      divisionId: c.divisionId, division: c.divisionId ? division.get(c.divisionId) ?? null : null,
      empleados: 0, bruto: CERO, deducciones: CERO, neto: CERO,
    };
    partes.set(k, {
      ...x, empleados: x.empleados + c.empleados,
      bruto: x.bruto.plus(money(c.bruto)).minus(money(c.ausencias)),
      deducciones: x.deducciones.plus(money(c.deducciones)).minus(money(c.ausencias)),
      neto: x.neto.plus(money(c.neto)),
    });
    salida.set(c.planillaId, partes);
  }
  return new Map([...salida].map(([id, m]) => [id, [...m.values()]]));
}
