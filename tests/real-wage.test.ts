import { describe, expect, it } from "vitest";
import {
  RealWageError,
  computeRealWage,
  type RealWageInput,
} from "../src/services/real-wage.js";
import { addMonths, type IndexPoint } from "../src/services/index-math.js";

function series(entries: Array<[string, number | null]>): IndexPoint[] {
  return entries.map(([periodo, valor]) => ({ periodo, valor }));
}

function baseInput(overrides: Partial<RealWageInput> = {}): RealWageInput {
  return {
    sector: "Nivel general",
    regionIpc: "Nacional",
    salarios: series([]),
    ipc: series([]),
    ...overrides,
  };
}

function captureError(fn: () => unknown): RealWageError {
  try {
    fn();
  } catch (err: unknown) {
    if (err instanceof RealWageError) return err;
    throw err;
  }
  throw new Error("Se esperaba un RealWageError.");
}

describe("computeRealWage (puro)", () => {
  it("deflacta una serie sintética: salario +50% e IPC +20% dan salario real +25%", () => {
    const result = computeRealWage(
      baseInput({
        salarios: series([
          ["202401", 100],
          ["202402", 125],
          ["202403", 150],
        ]),
        ipc: series([
          ["202401", 100],
          ["202402", 110],
          ["202403", 120],
        ]),
      })
    );

    expect(result.serie).toHaveLength(3);
    expect(result.serie[result.serie.length - 1]?.salarioReal).toBe(125);
    expect(result.resumen.salarioRealBase).toBe(100);
    expect(result.resumen.salarioRealFinal).toBe(125);
    expect(result.resumen.variacionRealAcumulada).toBe(25);
    expect(result.resumen.variacionNominalAcumulada).toBe(50);
    expect(result.resumen.inflacionAcumulada).toBe(20);
    expect(result.resumen.variacionRealAnualizada).toBeCloseTo(281.469727, 6);
    expect(result.resumen.variacionRealPromedioMensual).toBeCloseTo(
      11.803399,
      6
    );
    expect(result.periodoBase).toBe("202401");
    expect(result.desde).toBe("202401");
    expect(result.hasta).toBe("202403");
    expect(result.meses).toBe(2);
    expect(result.truncado).toBe(false);
    expect(result.advertencias).toEqual([]);
  });

  it("si salario y IPC crecen igual, el salario real queda en 100 y la variación es 0%", () => {
    const result = computeRealWage(
      baseInput({
        salarios: series([
          ["202401", 100],
          ["202402", 110],
          ["202403", 120],
        ]),
        ipc: series([
          ["202401", 100],
          ["202402", 110],
          ["202403", 120],
        ]),
      })
    );

    for (const point of result.serie) {
      expect(point.salarioReal).toBe(100);
    }
    expect(result.resumen.variacionRealAcumulada).toBe(0);
    expect(result.resumen.variacionRealAnualizada).toBe(0);
  });

  it("con un hueco de IPC trunca antes del hueco, avisa y no inventa puntos", () => {
    const result = computeRealWage(
      baseInput({
        salarios: series([
          ["202401", 100],
          ["202402", 110],
          ["202403", 120],
          ["202404", 130],
        ]),
        ipc: series([
          ["202401", 100],
          ["202402", 105],
          ["202403", null],
          ["202404", 120],
        ]),
      })
    );

    expect(result.serie).toHaveLength(2);
    expect(result.serie[result.serie.length - 1]?.periodo).toBe("202402");
    expect(result.hasta).toBe("202402");
    expect(result.serie[result.serie.length - 1]?.salarioReal).toBeCloseTo(
      104.7619,
      4
    );
    expect(result.truncado).toBe(true);
    expect(
      result.advertencias.some((advertencia) => advertencia.includes("202403"))
    ).toBe(true);
  });

  it("rechaza un período base fuera del rango calculado", () => {
    const error = captureError(() =>
      computeRealWage(
        baseInput({
          salarios: series([
            ["202401", 100],
            ["202402", 110],
          ]),
          ipc: series([
            ["202401", 100],
            ["202402", 105],
          ]),
          periodoBase: "202301",
        })
      )
    );

    expect(error.code).toBe("BASE_OUT_OF_RANGE");
    expect(error.message).toContain("202301");
  });

  it("rechaza series sin períodos en común", () => {
    const error = captureError(() =>
      computeRealWage(
        baseInput({
          salarios: series([
            ["202401", 100],
            ["202402", 110],
          ]),
          ipc: series([
            ["202501", 100],
            ["202502", 105],
          ]),
        })
      )
    );

    expect(error.code).toBe("NO_COMMON_PERIODS");
    expect(error.message).toContain("No hay períodos con ambas series");
  });

  it("sin fechas recorta a los últimos 13 puntos", () => {
    const periods = Array.from({ length: 20 }, (_, index) =>
      addMonths("202401", index)
    );
    const result = computeRealWage(
      baseInput({
        salarios: periods.map((periodo, index) => ({
          periodo,
          valor: 100 + index,
        })),
        ipc: periods.map((periodo) => ({ periodo, valor: 100 })),
      })
    );

    expect(result.serie).toHaveLength(13);
    expect(result.serie[0]?.periodo).toBe("202408");
    expect(result.hasta).toBe("202508");
    expect(result.periodoBase).toBe("202408");
  });

  it("advierte el rezago cuando se pide un período que el IPC ya publica pero salarios no", () => {
    const result = computeRealWage(
      baseInput({
        salarios: series([
          ["202607", 100],
          ["202608", 110],
          ["202609", 120],
        ]),
        ipc: series([
          ["202607", 100],
          ["202608", 105],
          ["202609", 110],
          ["202610", 115],
        ]),
        hasta: "202610",
      })
    );

    expect(result.hasta).toBe("202609");
    expect(result.truncado).toBe(true);
    expect(
      result.advertencias.some(
        (advertencia) =>
          advertencia.includes("rezago") && advertencia.includes("202610")
      )
    ).toBe(true);
  });

  it("advierte y marca truncado cuando el rango pedido empieza antes del primer dato", () => {
    const result = computeRealWage(
      baseInput({
        salarios: series([
          ["202401", 100],
          ["202402", 110],
        ]),
        ipc: series([
          ["202401", 100],
          ["202402", 105],
        ]),
        desde: "202301",
      })
    );

    expect(result.desde).toBe("202401");
    expect(result.truncado).toBe(true);
    expect(
      result.advertencias.some((advertencia) => advertencia.includes("202301"))
    ).toBe(true);
  });
});
