import { describe, expect, it, vi } from "vitest";
import { IndecAuthError } from "../src/client/errors.js";
import { IndecHttpClient } from "../src/client/indec-client.js";
import {
  ForeignTradeError,
  buildNomenclatureMaps,
  computeBalanza,
  computeRanking,
  fetchForeignTrade,
  resolveNomenclature,
  type ForeignTradeInput,
  type PeriodValue,
} from "../src/services/foreign-trade.js";
import { makeToolContext } from "./helpers/context.js";

const NOMENCLATURAS = [
  {
    nombre_columna: "rubro_cod",
    codigo: "1",
    codigo_descripcion: "Productos primarios",
  },
  {
    nombre_columna: "rubro_cod",
    codigo: "2",
    codigo_descripcion: "Manufacturas de origen agropecuario (MOA)",
  },
  {
    nombre_columna: "rubro_cod",
    codigo: "3",
    codigo_descripcion: "Manufacturas de origen industrial (MOI)",
  },
  {
    nombre_columna: "uso_economico_cod",
    codigo: "1",
    codigo_descripcion: "Bienes de capital",
  },
  {
    nombre_columna: "uso_economico_cod",
    codigo: "9",
    codigo_descripcion: "Resto",
  },
  {
    nombre_columna: "pais_cod",
    codigo: "BR",
    codigo_descripcion: "Brasil",
  },
  {
    nombre_columna: "pais_cod",
    codigo: "CN",
    codigo_descripcion: "China",
  },
];

const FOB_CIF_ADVERTENCIA = "Las exportaciones se valoran FOB";

function periods(entries: Array<[string, number | null]>): PeriodValue[] {
  return entries.map(([periodo, valor]) => ({ periodo, valor, filas: 1 }));
}

function captureError(fn: () => unknown): ForeignTradeError {
  try {
    fn();
  } catch (err: unknown) {
    if (err instanceof ForeignTradeError) return err;
    throw err;
  }
  throw new Error("Se esperaba un ForeignTradeError.");
}

async function captureAsyncError(
  promise: Promise<unknown>
): Promise<ForeignTradeError> {
  try {
    await promise;
  } catch (err: unknown) {
    if (err instanceof ForeignTradeError) return err;
    throw err;
  }
  throw new Error("Se esperaba un ForeignTradeError.");
}

interface MockRoute {
  rows: unknown[];
  aggregate: boolean;
}

function jsonResponse(rows: unknown[], aggregate: boolean) {
  const contentRange =
    rows.length === 0
      ? "*/0"
      : aggregate
        ? `0-${rows.length - 1}/*`
        : `0-${rows.length - 1}/${rows.length}`;
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "Content-Range": contentRange }),
    json: async () => rows,
  };
}

/** Router por URL: los tests no dependen del orden de las llamadas. */
function createFetch(router: (url: URL) => MockRoute | null) {
  return vi.fn(async (input: unknown) => {
    const url = new URL(String(input));
    const route = router(url);
    if (route === null) {
      throw new Error(`URL inesperada en el test: ${url.toString()}`);
    }
    return jsonResponse(route.rows, route.aggregate);
  });
}

function makeClient(fetchMock: ReturnType<typeof createFetch>, token?: string) {
  return new IndecHttpClient({
    token,
    fetchFn: fetchMock as unknown as typeof fetch,
    cacheTtlSeconds: 0,
  });
}

describe("computeBalanza (puro)", () => {
  it("suma exportaciones e importaciones y calcula saldos positivos y negativos", () => {
    const result = computeBalanza({
      desde: "202401",
      hasta: "202402",
      exportaciones: periods([
        ["202401", 1000],
        ["202402", 1500],
      ]),
      importaciones: periods([
        ["202401", 1200],
        ["202402", 1000],
      ]),
      supresionesExportacion: [],
      filtros: { rubro: null, pais: null },
    });

    expect(result.filas.map((row) => row.saldoUsd)).toEqual([-200, 500]);
    expect(result.totales).toEqual({
      exportacionesUsd: 2500,
      importacionesUsd: 2200,
      saldoUsd: 300,
      celdasSuprimidasExportacion: 0,
    });
    expect(result.meses).toBe(2);
    expect(result.parcial).toBe(false);
    expect(result.motivoParcial).toBeNull();
    expect(result.datasets).toHaveLength(3);
    expect(
      result.advertencias.some((text) => text.includes(FOB_CIF_ADVERTENCIA))
    ).toBe(true);
  });

  it("asume 0 para el lado sin datos y lo advierte", () => {
    const result = computeBalanza({
      desde: "202401",
      hasta: "202402",
      exportaciones: periods([
        ["202401", 1000],
        ["202402", 1200],
      ]),
      importaciones: periods([["202401", 500]]),
      supresionesExportacion: [],
      filtros: { rubro: null, pais: null },
    });

    const second = result.filas[1];
    expect(second?.periodo).toBe("202402");
    expect(second?.importacionesUsd).toBe(0);
    expect(second?.importacionesPresentes).toBe(false);
    expect(second?.exportacionesPresentes).toBe(true);
    expect(result.periodosSinImportaciones).toEqual(["202402"]);
    expect(result.parcial).toBe(true);
    expect(
      result.advertencias.some(
        (text) =>
          text.includes("Sin datos de importaciones en 202402") &&
          text.includes("se asume 0")
      )
    ).toBe(true);
  });

  it("no crea fila para un mes sin datos en ningún lado", () => {
    const result = computeBalanza({
      desde: "202401",
      hasta: "202403",
      exportaciones: periods([
        ["202401", 1000],
        ["202403", 1200],
      ]),
      importaciones: periods([
        ["202401", 500],
        ["202403", 800],
      ]),
      supresionesExportacion: [],
      filtros: { rubro: null, pais: null },
    });

    expect(result.filas.map((row) => row.periodo)).toEqual([
      "202401",
      "202403",
    ]);
    expect(result.mesesSinDatos).toEqual(["202402"]);
    expect(result.meses).toBe(2);
    expect(result.parcial).toBe(true);
    expect(result.motivoParcial).toContain("1 mes(es) sin datos");
  });

  it("marca el resultado como parcial cuando hay celdas suprimidas", () => {
    const result = computeBalanza({
      desde: "202401",
      hasta: "202401",
      exportaciones: periods([["202401", 900]]),
      importaciones: periods([["202401", 500]]),
      supresionesExportacion: [{ periodo: "202401", count: 4 }],
      filtros: { rubro: null, pais: null },
    });

    expect(result.filas[0]?.celdasSuprimidasExportacion).toBe(4);
    expect(result.totales.celdasSuprimidasExportacion).toBe(4);
    expect(result.parcial).toBe(true);
    expect(
      result.advertencias.some((text) =>
        text.includes("4 celdas de exportación")
      )
    ).toBe(true);
  });

  it("falla con NO_DATA si no hay ningún período con datos", () => {
    const error = captureError(() =>
      computeBalanza({
        desde: "202401",
        hasta: "202402",
        exportaciones: [],
        importaciones: [],
        supresionesExportacion: [],
        filtros: { rubro: null, pais: null },
      })
    );

    expect(error.code).toBe("NO_DATA");
    expect(error.message).toContain("202401–202402");
    expect(error.message).toContain("Cobertura disponible");
  });
});

describe("computeRanking (puro)", () => {
  const baseInput = (
    overrides: Partial<Parameters<typeof computeRanking>[0]> = {}
  ): Parameters<typeof computeRanking>[0] => ({
    vista: "top_rubros_exportacion",
    dimension: "rubro",
    desde: "202401",
    hasta: "202402",
    top: 10,
    valores: [
      { codigo: "1", valor: 100, filas: 2 },
      { codigo: "2", valor: 50, filas: 2 },
    ],
    supresiones: [],
    denominaciones: new Map([
      ["1", "Productos primarios"],
      ["2", "Manufacturas de origen agropecuario (MOA)"],
    ]),
    filtros: { rubro: null, pais: null },
    totalPeriodosUsd: 150,
    mesesSinDatos: [],
    ...overrides,
  });

  it("ordena de mayor a menor y calcula participaciones", () => {
    const result = computeRanking(baseInput());

    expect(result.filas).toHaveLength(2);
    expect(result.filas[0]?.posicion).toBe(1);
    expect(result.filas[0]?.codigo).toBe("1");
    expect(result.filas[0]?.valorUsd).toBe(100);
    expect(result.filas[0]?.participacionPct).toBe(66.67);
    expect(result.filas[1]?.participacionPct).toBe(33.33);
    expect(result.totalRangoUsd).toBe(150);
    expect(result.parcial).toBe(false);
    expect(result.motivoParcial).toBeNull();
  });

  it("corta el ranking en top", () => {
    const result = computeRanking(baseInput({ top: 1 }));

    expect(result.filas).toHaveLength(1);
    expect(result.filas[0]?.codigo).toBe("1");
    expect(result.top).toBe(1);
  });

  it("marca los códigos sin denominación y usa el código como etiqueta", () => {
    const result = computeRanking(
      baseInput({
        vista: "top_paises_exportacion",
        dimension: "pais",
        valores: [{ codigo: "ZZZ", valor: 10, filas: 1 }],
        denominaciones: new Map([["BR", "Brasil"]]),
        totalPeriodosUsd: 10,
      })
    );

    expect(result.filas[0]?.sinDenominacion).toBe(true);
    expect(result.filas[0]?.denominacion).toBe("ZZZ");
    expect(
      result.advertencias.some((text) =>
        text.includes("Sin denominación en la nomenclatura para: ZZZ")
      )
    ).toBe(true);
  });

  it("omite los grupos con valor nulo y los cuenta", () => {
    const result = computeRanking(
      baseInput({
        valores: [
          { codigo: "1", valor: 100, filas: 2 },
          { codigo: "2", valor: null, filas: 2 },
        ],
        totalPeriodosUsd: 100,
      })
    );

    expect(result.filas).toHaveLength(1);
    expect(result.gruposOmitidosSinValor).toBe(1);
    expect(result.parcial).toBe(true);
    expect(
      result.advertencias.some((text) =>
        text.includes("1 grupo(s) sin valor publicado")
      )
    ).toBe(true);
  });

  it("informa celdas suprimidas por código y marca el resultado como parcial", () => {
    const result = computeRanking(
      baseInput({ supresiones: [{ codigo: "1", count: 7 }] })
    );

    expect(result.filas[0]?.celdasSuprimidas).toBe(7);
    expect(result.parcial).toBe(true);
    expect(
      result.advertencias.some((text) =>
        text.includes("7 celdas de exportación")
      )
    ).toBe(true);
  });

  it("advierte si la suma por dimensión no coincide con el total por período", () => {
    const result = computeRanking(baseInput({ totalPeriodosUsd: 200 }));

    expect(result.parcial).toBe(true);
    expect(
      result.advertencias.some((text) =>
        text.includes(
          "La suma por dimensión no coincide con el total por período"
        )
      )
    ).toBe(true);
  });

  it("falla con NO_DATA si no hay grupos con valor", () => {
    const error = captureError(() =>
      computeRanking(
        baseInput({
          valores: [{ codigo: "1", valor: null, filas: 3 }],
          totalPeriodosUsd: 0,
        })
      )
    );

    expect(error.code).toBe("NO_DATA");
    expect(error.message).toContain("top_rubros_exportacion");
  });
});

describe("resolveNomenclature", () => {
  const maps = buildNomenclatureMaps(NOMENCLATURAS);

  it("resuelve por código exacto", () => {
    expect(resolveNomenclature(maps, "rubro_cod", "2")).toEqual({
      codigo: "2",
      nombre: "Manufacturas de origen agropecuario (MOA)",
      columna: "rubro_cod",
    });
  });

  it("resuelve por nombre exacto sin distinguir mayúsculas ni diacríticos", () => {
    const resolved = resolveNomenclature(
      maps,
      "rubro_cod",
      "productos PRIMARIOS"
    );
    expect(resolved.codigo).toBe("1");
  });

  it("resuelve por coincidencia parcial única", () => {
    const resolved = resolveNomenclature(maps, "rubro_cod", "MOA");
    expect(resolved.codigo).toBe("2");
  });

  it("resuelve un país por nombre y por código", () => {
    expect(resolveNomenclature(maps, "pais_cod", "Brasil").codigo).toBe("BR");
    expect(resolveNomenclature(maps, "pais_cod", "br").codigo).toBe("BR");
  });

  it("falla con UNKNOWN_CODE y sugiere valores de la columna", () => {
    const error = captureError(() =>
      resolveNomenclature(maps, "pais_cod", "Atlántida")
    );

    expect(error.code).toBe("UNKNOWN_CODE");
    expect(error.message).toContain("BR=Brasil");
  });

  it("falla con AMBIGUOUS_NAME y lista los candidatos", () => {
    const error = captureError(() =>
      resolveNomenclature(maps, "rubro_cod", "manufacturas de origen")
    );

    expect(error.code).toBe("AMBIGUOUS_NAME");
    expect(error.message).toContain("2=Manufacturas de origen agropecuario");
    expect(error.message).toContain("3=Manufacturas de origen industrial");
  });
});

describe("fetchForeignTrade (con fetch simulado)", () => {
  it("consulta la balanza con agregados por período y supresiones", async () => {
    const fetchMock = createFetch((url) => {
      if (url.pathname.includes("comercio_exterior_nomenclaturas")) {
        return { rows: NOMENCLATURAS, aggregate: false };
      }
      if (url.pathname.includes("comercio_exterior_exportacion_bienes")) {
        if (url.searchParams.get("valor_FOB") === "is.null") {
          return {
            rows: [{ Periodo: "202402", suprimidas: 2 }],
            aggregate: true,
          };
        }
        return {
          rows: [
            { Periodo: "202401", total: 1000, filas: 10 },
            { Periodo: "202402", total: 1500, filas: 11 },
          ],
          aggregate: true,
        };
      }
      if (url.pathname.includes("comercio_exterior_importacion_bienes")) {
        return {
          rows: [
            { Periodo: "202401", total: 1200, filas: 12 },
            { Periodo: "202402", total: 1000, filas: 13 },
          ],
          aggregate: true,
        };
      }
      return null;
    });

    const client = makeClient(fetchMock, "token");
    const result = await fetchForeignTrade(makeToolContext(client), {
      vista: "balanza",
      top: 10,
      desde: "202401",
      hasta: "202402",
    });

    expect(result.vista).toBe("balanza");
    if (result.vista !== "balanza") throw new Error("vista inesperada");
    expect(result.totales).toEqual({
      exportacionesUsd: 2500,
      importacionesUsd: 2200,
      saldoUsd: 300,
      celdasSuprimidasExportacion: 2,
    });
    expect(result.parcial).toBe(true);

    const exportPeriodUrl = fetchMock.mock.calls
      .map((call) => new URL(String(call[0])))
      .find(
        (url) =>
          url.pathname.includes("comercio_exterior_exportacion_bienes") &&
          url.searchParams.get("valor_FOB") === null &&
          (url.searchParams.get("select") ?? "").includes("Periodo")
      );
    expect(exportPeriodUrl?.searchParams.get("select")).toBe(
      "Periodo,total:valor_FOB.sum(),filas:count()"
    );
    expect(exportPeriodUrl?.searchParams.get("order")).toBe("Periodo.asc");
    expect(exportPeriodUrl?.searchParams.getAll("Periodo")).toEqual([
      "gte.202401",
      "lte.202402",
    ]);

    const importUrl = fetchMock.mock.calls
      .map((call) => new URL(String(call[0])))
      .find((url) =>
        url.pathname.includes("comercio_exterior_importacion_bienes")
      );
    expect(importUrl?.searchParams.get("select")).toBe(
      "Periodo,total:valor_CIF.sum(),filas:count()"
    );

    const suppressionUrl = fetchMock.mock.calls
      .map((call) => new URL(String(call[0])))
      .find(
        (url) =>
          url.pathname.includes("comercio_exterior_exportacion_bienes") &&
          url.searchParams.get("valor_FOB") === "is.null"
      );
    expect(suppressionUrl?.searchParams.get("select")).toBe(
      "Periodo,suprimidas:count()"
    );
  });

  it("consulta un ranking con valores por dimensión, totales por período y supresiones", async () => {
    const fetchMock = createFetch((url) => {
      if (url.pathname.includes("comercio_exterior_nomenclaturas")) {
        return { rows: NOMENCLATURAS, aggregate: false };
      }
      if (url.pathname.includes("comercio_exterior_exportacion_bienes")) {
        const select = url.searchParams.get("select") ?? "";
        if (url.searchParams.get("valor_FOB") === "is.null") {
          return {
            rows: [{ rubro_cod: "1", suprimidas: 3 }],
            aggregate: true,
          };
        }
        if (select.includes("Periodo")) {
          return {
            rows: [
              { Periodo: "202401", total: 600, filas: 5 },
              { Periodo: "202402", total: 400, filas: 6 },
            ],
            aggregate: true,
          };
        }
        return {
          rows: [
            { rubro_cod: "1", total: 600, filas: 3 },
            { rubro_cod: "2", total: 400, filas: 4 },
          ],
          aggregate: true,
        };
      }
      return null;
    });

    const client = makeClient(fetchMock, "token");
    const result = await fetchForeignTrade(makeToolContext(client), {
      vista: "top_rubros_exportacion",
      top: 10,
      desde: "202401",
      hasta: "202402",
    });

    expect(result.vista).toBe("top_rubros_exportacion");
    if (result.vista === "balanza") throw new Error("vista inesperada");
    expect(result.filas.map((row) => row.codigo)).toEqual(["1", "2"]);
    expect(result.filas[0]?.denominacion).toBe("Productos primarios");
    expect(result.filas[0]?.participacionPct).toBe(60);
    expect(result.filas[1]?.participacionPct).toBe(40);
    expect(result.filas[0]?.celdasSuprimidas).toBe(3);
    expect(result.totalRangoUsd).toBe(1000);
    expect(result.parcial).toBe(true);
  });

  it("marca sinDenominacion cuando el código no está en la nomenclatura", async () => {
    const fetchMock = createFetch((url) => {
      if (url.pathname.includes("comercio_exterior_nomenclaturas")) {
        return {
          rows: [
            {
              nombre_columna: "pais_cod",
              codigo: "BR",
              codigo_descripcion: "Brasil",
            },
          ],
          aggregate: false,
        };
      }
      if (url.pathname.includes("comercio_exterior_exportacion_bienes")) {
        const select = url.searchParams.get("select") ?? "";
        if (url.searchParams.get("valor_FOB") === "is.null") {
          return { rows: [], aggregate: true };
        }
        if (select.includes("Periodo")) {
          return {
            rows: [{ Periodo: "202401", total: 100, filas: 2 }],
            aggregate: true,
          };
        }
        return {
          rows: [{ pais_cod: "ZZZ", total: 100, filas: 2 }],
          aggregate: true,
        };
      }
      return null;
    });

    const client = makeClient(fetchMock, "token");
    const result = await fetchForeignTrade(makeToolContext(client), {
      vista: "top_paises_exportacion",
      top: 10,
      desde: "202401",
      hasta: "202401",
    });

    if (result.vista === "balanza") throw new Error("vista inesperada");
    expect(result.filas[0]?.sinDenominacion).toBe(true);
    expect(result.filas[0]?.denominacion).toBe("ZZZ");
    expect(
      result.advertencias.some((text) => text.includes("Sin denominación"))
    ).toBe(true);
  });

  it("usa el último período común y 12 meses cuando no se indican fechas", async () => {
    const fetchMock = createFetch((url) => {
      const select = url.searchParams.get("select") ?? "";
      if (url.pathname.includes("comercio_exterior_nomenclaturas")) {
        return { rows: NOMENCLATURAS, aggregate: false };
      }
      if (url.pathname.includes("comercio_exterior_exportacion_bienes")) {
        if (select === "Periodo") {
          return { rows: [{ Periodo: "202512" }], aggregate: true };
        }
        if (url.searchParams.get("valor_FOB") === "is.null") {
          return { rows: [], aggregate: true };
        }
        return {
          rows: [{ Periodo: "202512", total: 100, filas: 1 }],
          aggregate: true,
        };
      }
      if (url.pathname.includes("comercio_exterior_importacion_bienes")) {
        if (select === "Periodo") {
          return { rows: [{ Periodo: "202511" }], aggregate: true };
        }
        return {
          rows: [{ Periodo: "202511", total: 80, filas: 1 }],
          aggregate: true,
        };
      }
      return null;
    });

    const client = makeClient(fetchMock, "token");
    const result = await fetchForeignTrade(makeToolContext(client), {
      vista: "balanza",
      top: 10,
    });

    expect(result.vista).toBe("balanza");
    expect(result.hasta).toBe("202511");
    expect(result.desde).toBe("202412");

    const exportPeriodUrl = fetchMock.mock.calls
      .map((call) => new URL(String(call[0])))
      .find(
        (url) =>
          url.pathname.includes("comercio_exterior_exportacion_bienes") &&
          (url.searchParams.get("select") ?? "").includes("valor_FOB.sum")
      );
    expect(exportPeriodUrl?.searchParams.getAll("Periodo")).toEqual([
      "gte.202412",
      "lte.202511",
    ]);
  });

  it("falla con TRUNCATED si la nomenclatura supera el límite de página", async () => {
    const rows = Array.from({ length: 1000 }, (_, index) => ({
      nombre_columna: "pais_cod",
      codigo: `P${index}`,
      codigo_descripcion: `País ${index}`,
    }));
    const fetchMock = createFetch((url) => {
      if (url.pathname.includes("comercio_exterior_nomenclaturas")) {
        return { rows, aggregate: true };
      }
      return null;
    });

    const client = makeClient(fetchMock, "token");
    const error = await captureAsyncError(
      fetchForeignTrade(makeToolContext(client), {
        vista: "balanza",
        top: 10,
        desde: "202401",
        hasta: "202401",
      })
    );

    expect(error.code).toBe("TRUNCATED");
    expect(error.message).toContain("comercio_exterior_nomenclaturas");
  });

  it("rechaza un rango de más de 60 meses sin llamar a la API", async () => {
    const fetchMock = createFetch(() => null);
    const client = makeClient(fetchMock, "token");

    const error = await captureAsyncError(
      fetchForeignTrade(makeToolContext(client), {
        vista: "balanza",
        top: 10,
        desde: "202001",
        hasta: "202512",
      })
    );

    expect(error.code).toBe("INVALID_RANGE");
    expect(error.message).toContain("72 meses");
    expect(error.message).toContain("máximo permitido es 60");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rechaza el filtro rubro en una vista de importación sin llamar a la API", async () => {
    const fetchMock = createFetch(() => null);
    const client = makeClient(fetchMock, "token");

    const error = await captureAsyncError(
      fetchForeignTrade(makeToolContext(client), {
        vista: "top_uso_importacion",
        top: 10,
        desde: "202401",
        hasta: "202401",
        rubro: "1",
      })
    );

    expect(error.code).toBe("INVALID_FILTER");
    expect(error.message).toContain("solo aplica a las vistas de exportación");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("propaga IndecAuthError si no hay token configurado", async () => {
    const fetchMock = createFetch(() => null);
    const client = makeClient(fetchMock, undefined);
    const input: ForeignTradeInput = {
      vista: "balanza",
      top: 10,
      desde: "202401",
      hasta: "202401",
    };

    await expect(
      fetchForeignTrade(makeToolContext(client), input)
    ).rejects.toBeInstanceOf(IndecAuthError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
