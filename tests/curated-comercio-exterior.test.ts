import { describe, expect, it, vi } from "vitest";
import { IndecHttpClient } from "../src/client/indec-client.js";
import { makeToolContext } from "./helpers/context.js";
import {
  getComercioExteriorInputSchema,
  handleIndecGetComercioExterior as executeComercioExterior,
} from "../src/tools/curated/comercio-exterior.js";

const handleIndecGetComercioExterior = (
  input: Parameters<typeof getComercioExteriorInputSchema.parse>[0],
  ctx: Parameters<typeof executeComercioExterior>[1]
) => executeComercioExterior(getComercioExteriorInputSchema.parse(input), ctx);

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
    nombre_columna: "pais_cod",
    codigo: "BR",
    codigo_descripcion: "Brasil",
  },
];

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

describe("Curated Tool: indec_get_comercio_exterior", () => {
  it("renderiza la balanza con tabla, totales, JSON, fuente y advertencia FOB/CIF", async () => {
    const fetchMock = createFetch((url) => {
      if (url.pathname.includes("comercio_exterior_nomenclaturas")) {
        return { rows: NOMENCLATURAS, aggregate: false };
      }
      if (url.pathname.includes("comercio_exterior_exportacion_bienes")) {
        if (url.searchParams.get("valor_FOB") === "is.null") {
          return { rows: [], aggregate: true };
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
    const res = await handleIndecGetComercioExterior(
      { vista: "balanza", desde: "202401", hasta: "202402" },
      makeToolContext(client)
    );

    expect(res.isError).toBeUndefined();
    const text = res.content[0]?.text ?? "";
    expect(text).toContain(
      "## Balanza comercial — 202401 a 202402 (USD corrientes)"
    );
    expect(text).toContain(
      "| Período | Exportaciones FOB (USD) | Importaciones CIF (USD) | Saldo (USD) | Celdas suprimidas (exp.) |"
    );
    expect(text).toContain("| 202401 | 1.000,00 | 1.200,00 | -200,00 | 0 |");
    expect(text).toContain("**Totales del rango (2 mes(es) con datos):**");
    expect(text).toContain(
      "exportaciones FOB USD 2.500,00 · importaciones CIF USD 2.200,00 · saldo USD 300,00"
    );
    expect(text).toContain('"saldoUsd": 300');
    expect(text).toContain('"unidad": "USD corrientes"');
    expect(text).toContain(
      "Fuente: INDEC - Catálogo API-INDEC, datasets comercio_exterior_exportacion_bienes, comercio_exterior_importacion_bienes y comercio_exterior_nomenclaturas"
    );
    expect(text).toContain("Las exportaciones se valoran FOB");
    expect(text).not.toContain("RESULTADO PARCIAL");
  });

  it("renderiza un ranking con denominaciones, participación y códigos sin denominación", async () => {
    const fetchMock = createFetch((url) => {
      if (url.pathname.includes("comercio_exterior_nomenclaturas")) {
        return { rows: NOMENCLATURAS, aggregate: false };
      }
      if (url.pathname.includes("comercio_exterior_exportacion_bienes")) {
        const select = url.searchParams.get("select") ?? "";
        if (url.searchParams.get("valor_FOB") === "is.null") {
          return { rows: [], aggregate: true };
        }
        if (select.includes("Periodo")) {
          return {
            rows: [{ Periodo: "202401", total: 1000, filas: 5 }],
            aggregate: true,
          };
        }
        return {
          rows: [
            { rubro_cod: "1", total: 600, filas: 2 },
            { rubro_cod: "2", total: 300, filas: 2 },
            { rubro_cod: "9", total: 100, filas: 1 },
          ],
          aggregate: true,
        };
      }
      return null;
    });

    const client = makeClient(fetchMock, "token");
    const res = await handleIndecGetComercioExterior(
      {
        vista: "top_rubros_exportacion",
        desde: "202401",
        hasta: "202401",
      },
      makeToolContext(client)
    );

    expect(res.isError).toBeUndefined();
    const text = res.content[0]?.text ?? "";
    expect(text).toContain(
      "## Comercio exterior — Exportaciones por rubro (202401 a 202401, USD corrientes)"
    );
    expect(text).toContain(
      "| # | Código | Denominación | Valor (USD) | Participación | Celdas suprimidas (exp.) |"
    );
    expect(text).toContain(
      "| 1 | 1 | Productos primarios | 600,00 | 60,00% | 0 |"
    );
    expect(text).toContain(
      "| 2 | 2 | Manufacturas de origen agropecuario (MOA) | 300,00 | 30,00% | 0 |"
    );
    expect(text).toContain("| 3 | 9 | 9 | 100,00 | 10,00% | 0 |");
    expect(text).toContain('"denominacion": "9"');
    expect(text).toContain('"sinDenominacion": true');
    expect(text).toContain("**Total del rango (USD corrientes):** 1.000,00");
    expect(text).toContain("Sin denominación");
  });

  it("antepone el aviso de RESULTADO PARCIAL cuando hay celdas suprimidas", async () => {
    const fetchMock = createFetch((url) => {
      if (url.pathname.includes("comercio_exterior_nomenclaturas")) {
        return { rows: NOMENCLATURAS, aggregate: false };
      }
      if (url.pathname.includes("comercio_exterior_exportacion_bienes")) {
        if (url.searchParams.get("valor_FOB") === "is.null") {
          return {
            rows: [{ Periodo: "202401", suprimidas: 5 }],
            aggregate: true,
          };
        }
        return {
          rows: [{ Periodo: "202401", total: 1000, filas: 10 }],
          aggregate: true,
        };
      }
      if (url.pathname.includes("comercio_exterior_importacion_bienes")) {
        return {
          rows: [{ Periodo: "202401", total: 900, filas: 10 }],
          aggregate: true,
        };
      }
      return null;
    });

    const client = makeClient(fetchMock, "token");
    const res = await handleIndecGetComercioExterior(
      { desde: "202401", hasta: "202401" },
      makeToolContext(client)
    );

    expect(res.isError).toBeUndefined();
    const text = res.content[0]?.text ?? "";
    expect(text.startsWith("> ⚠️ **RESULTADO PARCIAL**")).toBe(true);
    expect(text.indexOf("RESULTADO PARCIAL")).toBeLessThan(
      text.indexOf("## Balanza comercial")
    );
    expect(text).toContain("5 celda(s) suprimida(s) en exportaciones");
    expect(text).toContain('"parcial": true');
  });

  it("devuelve el mensaje de autenticación si falta el token, sin llamar a la API", async () => {
    const fetchMock = createFetch(() => null);
    const client = makeClient(fetchMock, undefined);

    const res = await handleIndecGetComercioExterior(
      {},
      makeToolContext(client)
    );

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("Error de autenticación");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rechaza un rango invertido con un mensaje claro y sin llamar a la API", async () => {
    const fetchMock = createFetch(() => null);
    const client = makeClient(fetchMock, "token");

    const res = await handleIndecGetComercioExterior(
      { desde: "202501", hasta: "202401" },
      makeToolContext(client)
    );

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("no puede ser posterior");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
