import { describe, expect, it, vi } from "vitest";
import { makeToolContext } from "./helpers/context.js";
import {
  handleIndecGetSalarioReal as executeSalarioReal,
  getSalarioRealInputSchema,
} from "../src/tools/curated/salario-real.js";
import { IndecHttpClient } from "../src/client/indec-client.js";

const handleIndecGetSalarioReal = (
  input: Parameters<typeof getSalarioRealInputSchema.parse>[0],
  ctx: Parameters<typeof executeSalarioReal>[1]
) => executeSalarioReal(getSalarioRealInputSchema.parse(input), ctx);

function jsonResponse(rows: unknown[]) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({
      "Content-Range":
        rows.length > 0 ? `0-${rows.length - 1}/${rows.length}` : "*/0",
    }),
    json: async () => rows,
  };
}

const mockToken = "valid-jwt-token";

describe("Curated Tool: indec_get_salario_real", () => {
  it("calcula el salario real con dos consultas y devuelve tabla, resumen y fuente", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse([
          { periodo: "202401", valor: 100 },
          { periodo: "202402", valor: 125 },
          { periodo: "202403", valor: 150 },
        ])
      )
      .mockResolvedValueOnce(
        jsonResponse([
          { periodo: "202401", valor: 100 },
          { periodo: "202402", valor: 110 },
          { periodo: "202403", valor: 120 },
        ])
      );

    const client = new IndecHttpClient({
      token: mockToken,
      fetchFn: fetchMock as unknown as typeof fetch,
      cacheTtlSeconds: 0,
    });

    const res = await handleIndecGetSalarioReal(
      {
        desde: "202401",
        hasta: "202403",
        sector: "Nivel general",
        region_ipc: "Nacional",
        periodo_base: "202401",
      },
      makeToolContext(client)
    );

    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const salariosUrl = new URL(fetchMock.mock.calls[0][0] as string);
    expect(salariosUrl.pathname).toContain("indice_salarios");
    expect(salariosUrl.searchParams.get("select")).toBe("periodo,valor");
    expect(salariosUrl.searchParams.get("descripcion")).toBe(
      "eq.Nivel general"
    );
    expect(salariosUrl.searchParams.get("tipo_de_indicador")).toBe("eq.Indice");
    expect(salariosUrl.searchParams.getAll("periodo")).toEqual([
      "gte.202401",
      "lte.202403",
    ]);
    expect(salariosUrl.searchParams.get("order")).toBe("periodo.asc");

    const ipcUrl = new URL(fetchMock.mock.calls[1][0] as string);
    expect(ipcUrl.pathname).toContain("ipc_nacional");
    expect(ipcUrl.searchParams.get("region")).toBe("eq.Nacional");
    expect(ipcUrl.searchParams.get("nivel")).toBe("eq.Nivel General");
    expect(ipcUrl.searchParams.get("codigo")).toBe("eq.0");
    expect(ipcUrl.searchParams.get("tipo_de_indicador")).toBe("eq.Indice");
    expect(ipcUrl.searchParams.getAll("periodo")).toEqual([
      "gte.202401",
      "lte.202403",
    ]);

    const text = res.content[0]?.text ?? "";
    expect(text).toContain("## Salario real — Nivel general (IPC Nacional)");
    expect(text).toContain(
      "| Período | Salario nominal (índice) | IPC (índice) | Salario real (base 202401=100) | Var. real mensual |"
    );
    expect(text).toContain("+25,00%");
    expect(text).toContain(
      "Fuente: INDEC - Catálogo API-INDEC, datasets indice_salarios e ipc_nacional"
    );
    expect(text).toContain('"sector": "Nivel general"');
    expect(text).toContain('"periodoBase": "202401"');
    expect(text).not.toContain('"serie":');
  });

  it("advierte el rezago cuando el IPC publica un período que salarios todavía no", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse([
          { periodo: "202607", valor: 100 },
          { periodo: "202608", valor: 110 },
          { periodo: "202609", valor: 120 },
        ])
      )
      .mockResolvedValueOnce(
        jsonResponse([
          { periodo: "202607", valor: 100 },
          { periodo: "202608", valor: 105 },
          { periodo: "202609", valor: 110 },
          { periodo: "202610", valor: 115 },
        ])
      );

    const client = new IndecHttpClient({
      token: mockToken,
      fetchFn: fetchMock as unknown as typeof fetch,
      cacheTtlSeconds: 0,
    });

    const res = await handleIndecGetSalarioReal(
      { desde: "202607", hasta: "202610" },
      makeToolContext(client)
    );

    expect(res.isError).toBeUndefined();
    const text = res.content[0]?.text ?? "";
    expect(text).toContain("rezago");
    expect(text).toContain("202610");
    expect(text).toContain('"hasta": "202609"');
    expect(text).toContain('"truncado": true');
  });

  it("rechaza un rango invertido con un mensaje claro y sin llamar a la API", async () => {
    const fetchMock = vi.fn();
    const client = new IndecHttpClient({
      token: mockToken,
      fetchFn: fetchMock as unknown as typeof fetch,
      cacheTtlSeconds: 0,
    });

    const res = await handleIndecGetSalarioReal(
      { desde: "202501", hasta: "202401" },
      makeToolContext(client)
    );

    expect(res.isError).toBe(true);
    const text = res.content[0]?.text ?? "";
    expect(text).toContain("no puede ser posterior");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rechaza un sector inexistente y sugiere los sectores válidos", async () => {
    const fetchMock = vi.fn();
    const client = new IndecHttpClient({
      token: mockToken,
      fetchFn: fetchMock as unknown as typeof fetch,
      cacheTtlSeconds: 0,
    });

    const res = await executeSalarioReal(
      {
        sector: "sector inexistente",
        region_ipc: "Nacional",
        mostrar_serie: false,
      } as never,
      makeToolContext(client)
    );

    expect(res.isError).toBe(true);
    const text = res.content[0]?.text ?? "";
    expect(text).toContain("Sector privado registrado");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("devuelve el mensaje de autenticación si falta el token, sin llamar a la API", async () => {
    const fetchMock = vi.fn();
    const client = new IndecHttpClient({
      token: undefined,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const res = await handleIndecGetSalarioReal({}, makeToolContext(client));

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("Error de autenticación");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("devuelve un error claro cuando no hay períodos en común", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse([
          { periodo: "202401", valor: 100 },
          { periodo: "202402", valor: 110 },
        ])
      )
      .mockResolvedValueOnce(
        jsonResponse([
          { periodo: "202501", valor: 100 },
          { periodo: "202502", valor: 105 },
        ])
      );

    const client = new IndecHttpClient({
      token: mockToken,
      fetchFn: fetchMock as unknown as typeof fetch,
      cacheTtlSeconds: 0,
    });

    const res = await handleIndecGetSalarioReal({}, makeToolContext(client));

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain(
      "No hay períodos con ambas series publicadas"
    );
  });
});
