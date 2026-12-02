import { z } from "zod";
import type { ToolContext } from "../context.js";
import { IndecAuthError } from "../../client/errors.js";
import {
  API_SOURCE,
  AUTH_ERROR_MESSAGE,
  errorResult,
  jsonBlock,
  sourceLine,
  textResult,
} from "../presentation.js";
import {
  ForeignTradeError,
  fetchForeignTrade,
  type BalanzaResult,
  type ForeignTradeVista,
  type RankingResult,
} from "../../services/foreign-trade.js";

const periodoSchema = z
  .string()
  .regex(/^\d{6}$/, "El formato debe ser AAAAMM (ej: '202401')")
  .refine((value) => {
    const month = Number(value.slice(4, 6));
    return month >= 1 && month <= 12;
  }, "El mes debe estar entre 01 y 12");

export const getComercioExteriorInputSchema = z.object({
  desde: periodoSchema
    .optional()
    .describe(
      "Período inicial en formato AAAAMM (ej: '202401'). Si se omite, se usan los 12 meses previos a 'hasta' o al último período con datos."
    ),
  hasta: periodoSchema
    .optional()
    .describe(
      "Período final en formato AAAAMM (ej: '202512'). Si se omite, se usa el último período con datos de exportaciones e importaciones."
    ),
  vista: z
    .enum([
      "balanza",
      "top_rubros_exportacion",
      "top_uso_importacion",
      "top_paises_exportacion",
      "top_paises_importacion",
    ])
    .default("balanza")
    .describe(
      "Tipo de resultado: 'balanza' (serie mensual de exportaciones FOB, importaciones CIF y saldo), 'top_rubros_exportacion' (ranking de rubros exportados), 'top_uso_importacion' (ranking de usos económicos importados), 'top_paises_exportacion' (ranking de destinos) o 'top_paises_importacion' (ranking de orígenes). Default: 'balanza'."
    ),
  top: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe(
      "Cantidad de filas de los rankings (1 a 50). No aplica a la vista 'balanza'. Default: 10."
    ),
  rubro: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe(
      "Código o nombre del rubro de exportación (ej: '2' o 'MOA'). Solo aplica a las vistas de exportación (top_rubros_exportacion y top_paises_exportacion)."
    ),
  pais: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe(
      "Código o nombre del país (ej: 'BR' o 'Brasil'). Aplica a cualquier vista y restringe la consulta a ese país."
    ),
});

export type GetComercioExteriorInput = z.infer<
  typeof getComercioExteriorInputSchema
>;

const FOB_CIF_WARNING =
  "Las exportaciones se valoran FOB y las importaciones CIF; no son estrictamente comparables en valuación (el saldo usa la convención oficial de INDEC, exportaciones FOB − importaciones CIF).";

const RANKING_TITLES: Record<Exclude<ForeignTradeVista, "balanza">, string> = {
  top_rubros_exportacion: "Exportaciones por rubro",
  top_uso_importacion: "Importaciones por uso económico",
  top_paises_exportacion: "Exportaciones por país de destino",
  top_paises_importacion: "Importaciones por país de origen",
};

const TRADE_SOURCE = `Fuente: ${API_SOURCE}, datasets comercio_exterior_exportacion_bienes, comercio_exterior_importacion_bienes y comercio_exterior_nomenclaturas`;

function formatNumber(value: number): string {
  return value.toLocaleString("es-AR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatPct(value: number): string {
  return `${formatNumber(value)}%`;
}

function describeFilters(
  filtros: BalanzaResult["filtros"] | RankingResult["filtros"]
): string | null {
  const parts: string[] = [];
  if (filtros.rubro !== null) {
    parts.push(`rubro = ${filtros.rubro.nombre} (${filtros.rubro.codigo})`);
  }
  if (filtros.pais !== null) {
    parts.push(`país = ${filtros.pais.nombre} (${filtros.pais.codigo})`);
  }
  return parts.length > 0
    ? `**Filtros aplicados:** ${parts.join(" · ")}.`
    : null;
}

function renderBalanza(result: BalanzaResult): string[] {
  const lines: string[] = [
    `## Balanza comercial — ${result.desde} a ${result.hasta} (USD corrientes)`,
    "",
  ];

  const filterLine = describeFilters(result.filtros);
  if (filterLine !== null) {
    lines.push(filterLine, "");
  }

  lines.push(
    "| Período | Exportaciones FOB (USD) | Importaciones CIF (USD) | Saldo (USD) | Celdas suprimidas (exp.) |",
    "| --- | ---: | ---: | ---: | ---: |"
  );

  for (const row of result.filas) {
    lines.push(
      `| ${row.periodo} | ${formatNumber(row.exportacionesUsd)} | ${formatNumber(row.importacionesUsd)} | ${formatNumber(row.saldoUsd)} | ${row.celdasSuprimidasExportacion} |`
    );
  }

  lines.push(
    "",
    `**Totales del rango (${result.meses} mes(es) con datos):** exportaciones FOB USD ${formatNumber(result.totales.exportacionesUsd)} · importaciones CIF USD ${formatNumber(result.totales.importacionesUsd)} · saldo USD ${formatNumber(result.totales.saldoUsd)} · celdas suprimidas (exp.) ${result.totales.celdasSuprimidasExportacion}`
  );

  return lines;
}

function renderRanking(result: RankingResult): string[] {
  const esExportacion =
    result.vista === "top_rubros_exportacion" ||
    result.vista === "top_paises_exportacion";

  const lines: string[] = [
    `## Comercio exterior — ${RANKING_TITLES[result.vista]} (${result.desde} a ${result.hasta}, USD corrientes)`,
    "",
  ];

  const filterLine = describeFilters(result.filtros);
  if (filterLine !== null) {
    lines.push(filterLine, "");
  }

  if (esExportacion) {
    lines.push(
      "| # | Código | Denominación | Valor (USD) | Participación | Celdas suprimidas (exp.) |",
      "| ---: | --- | --- | ---: | ---: | ---: |"
    );
  } else {
    lines.push(
      "| # | Código | Denominación | Valor (USD) | Participación |",
      "| ---: | --- | --- | ---: | ---: |"
    );
  }

  for (const row of result.filas) {
    const base = `| ${row.posicion} | ${row.codigo} | ${row.denominacion} | ${formatNumber(row.valorUsd)} | ${formatPct(row.participacionPct)} |`;
    lines.push(esExportacion ? `${base} ${row.celdasSuprimidas} |` : base);
  }

  lines.push(
    "",
    `**Total del rango (USD corrientes):** ${formatNumber(result.totalRangoUsd)}${result.gruposOmitidosSinValor > 0 ? ` · grupos omitidos sin valor: ${result.gruposOmitidosSinValor}` : ""}`
  );

  return lines;
}

function renderForeignTrade(result: BalanzaResult | RankingResult): string {
  const lines: string[] = [];

  if (result.parcial && result.motivoParcial !== null) {
    lines.push(`> ⚠️ **RESULTADO PARCIAL**: ${result.motivoParcial}`, "");
  }

  if (result.vista === "balanza") {
    lines.push(...renderBalanza(result));
  } else {
    lines.push(...renderRanking(result));
  }

  const warnings = result.advertencias.filter(
    (advertencia) => advertencia !== FOB_CIF_WARNING
  );
  if (warnings.length > 0) {
    lines.push("");
    for (const advertencia of warnings) {
      lines.push(`> ⚠️ ${advertencia}`);
    }
  }

  const jsonPayload = {
    ...result,
    unidad: "USD corrientes",
  };

  lines.push(
    "",
    jsonBlock(jsonPayload),
    "",
    TRADE_SOURCE,
    "",
    `> ⚠️ ${FOB_CIF_WARNING}`
  );

  return lines.join("\n");
}

export async function handleIndecGetComercioExterior(
  args: GetComercioExteriorInput,
  ctx: ToolContext
) {
  if (!ctx.client.hasToken()) {
    return errorResult(AUTH_ERROR_MESSAGE);
  }

  try {
    const result = await fetchForeignTrade(ctx, args);
    return textResult(renderForeignTrade(result));
  } catch (err: unknown) {
    if (err instanceof IndecAuthError) {
      return errorResult(AUTH_ERROR_MESSAGE);
    }
    if (err instanceof ForeignTradeError) {
      return errorResult(`Error: ${err.message}\n\n${sourceLine()}`);
    }
    const message = err instanceof Error ? err.message : String(err);
    return errorResult(
      `Error al consultar la API del INDEC (comercio exterior): ${message}\n\n${sourceLine()}`
    );
  }
}
