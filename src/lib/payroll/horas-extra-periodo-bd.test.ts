import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { cargarDiasFijados, cargarHorasFijadas, registroDelPeriodo } from "@/lib/payroll/horas-extra-periodo-bd";

const f = (s: string) => new Date(`${s}T00:00:00.000Z`);
/** Una base que devuelve esas filas y deja ver con qué se le preguntó. */
function base(filas: unknown[]) {
  const findMany = vi.fn<(q: { where: Record<string, unknown>; orderBy: unknown }) => Promise<unknown[]>>().mockResolvedValue(filas);
  return { db: { horasExtraPeriodo: { findMany } } as unknown as PrismaClient, findMany };
}

describe("días y horas escritos para el período (reporte de Edbin, 2026-12-16)", () => {
  it("el formato del 16 al 31 vale para la planilla del 16 al 30, y al revés", async () => {
    const { db, findMany } = base([{ empleadoId: "a", diasTrabajados: "10" }]);
    expect(await cargarDiasFijados(db, ["a"], f("2026-12-16"), f("2026-12-30"))).toEqual(new Map([["a", 10]]));
    expect(findMany.mock.calls[0][0].where).toMatchObject({ fechaInicio: f("2026-12-16"), fechaFin: { in: [f("2026-12-30"), f("2026-12-31")] } });
    expect(registroDelPeriodo("a", "2026-12-16", "2026-12-31").fechaFin).toEqual({ in: [f("2026-12-31"), f("2026-12-30")] });
    // Los de una quincena siguen sin valer para otra.
    expect(registroDelPeriodo("a", "2026-12-01", "2026-12-15").fechaFin).toEqual({ in: [f("2026-12-15")] });
  });

  it("escritos con las dos fechas, vale el último; y si el último los quitó, no hay", async () => {
    const dos = base([{ empleadoId: "a", diasTrabajados: "10" }, { empleadoId: "b", diasTrabajados: "8" }, { empleadoId: "a", diasTrabajados: "11" }, { empleadoId: "b", diasTrabajados: null }]);
    expect(await cargarDiasFijados(dos.db, ["a", "b"], "2026-12-16", "2026-12-31")).toEqual(new Map([["a", 11]]));
    expect(dos.findMany.mock.calls[0][0].orderBy).toEqual({ updatedAt: "asc" });
  });

  it("las horas extra: las del 16 al 31 entran en la del 16 al 30 y no se suman dos veces", async () => {
    const horas = { mixtas: null, nocturnas: null, feriado: null };
    const { db, findMany } = base([
      { empleadoId: "a", fechaInicio: f("2026-12-16"), fechaFin: f("2026-12-31"), diurnas: "6", ...horas },
      { empleadoId: "a", fechaInicio: f("2026-12-16"), fechaFin: f("2026-12-30"), diurnas: "4", ...horas },
      { empleadoId: "b", fechaInicio: f("2026-12-01"), fechaFin: f("2026-12-15"), diurnas: "1", ...horas },
      { empleadoId: "b", fechaInicio: f("2026-12-16"), fechaFin: f("2026-12-31"), diurnas: "2", ...horas },
    ]);
    const r = await cargarHorasFijadas(db, ["a", "b"], "2026-12-01", "2026-12-30");
    expect(findMany.mock.calls[0][0].where).toMatchObject({ fechaFin: { lte: f("2026-12-31") } });
    expect(r.get("a")?.diurnas).toBe(6);
    expect(r.get("b")?.diurnas).toBe(3);
  });
});
