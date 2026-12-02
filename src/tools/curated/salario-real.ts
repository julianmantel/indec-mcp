import { z } from "zod";
import type { ToolContext } from "../context.js";
import { formatQueryError } from "../errors.js";
import {
  API_SOURCE,
  AUTH_ERROR_MESSAGE,
  errorResult,
  jsonBlock,
  sourceLine,
  suggestionsSuffix,
  textResult,
} from "../presentation.js";
import {
  RealWageError,
  fetchRealWage,
  type RealWageResult,
} from "../../services/real-wage.js";
import { SALARIO_SECTOR_LABELS, resolveSalarioSector } from "./values.js";

const periodoSchema = z
  .string()
  .regex(/^\d{6}$/, "El formato debe ser AAAAMM (ej: '202401')")
  .refine((value) => {
    const month = Number(value.slice(4, 6));
    return month >= 1 && month <= 12;
  }, "El mes debe estar entre 01 y 12");

/** Regiones estadísticas del IPC (literales de la columna `region`). */
export const IPC_REGION_LABELS = [
  "Nacional",
  "GBA",
  "Pampeana",
  "Cuyo",
  "Noreste",
  "Noroeste",
  "Patagonia",
] as const;

export const getSalarioRealInputSchema = z.object({
  desde: periodoSchema
    .optional()
    .describe(
      "Período inicial en formato AAAAMM (ej: '202401'). Si se omite, se usan los últimos 13 meses."
    ),
  hasta: periodoSchema
    .optional()
    .describe(
      "Período final en formato AAAAMM (ej: '202609'). Si se omite, se usa el último período con ambas series publicadas."
    ),
  sector: z
    .enum([...SALARIO_SECTOR_LABELS])
    .default("Nivel general")
    .describe(
      "Serie del Índice de Salarios: 'Nivel general', 'Sector privado registrado', 'Sector público', 'Total registrado' o 'Total no registrado'. Default: 'Nivel general'."
    ),
  region_ipc: z
    .enum([...IPC_REGION_LABELS])
    .default("Nacional")
    .describe(
      "Región del IPC usado para deflactar el salario. Default: 'Nacional'."
    ),
  periodo_base: periodoSchema
    .optional()
    .describe(
      "Período base (=100) del salario real en formato AAAAMM (ej: '202401'). Default: primer período del rango calculado."
    ),
  mostrar_serie: z
    .boolean()
    .default(false)
    .describe(
      "Si es true, incluye la serie mensual completa en el bloque JSON. La tabla mensual se muestra siempre. Default: false."
    ),
});

export type GetSalarioRealInput = z.infer<typeof getSalarioRealInputSchema>;

function formatNumber(value: number, decimals = 2): string {
  return value.toLocaleString("es-AR", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function formatPct(value: number | null): string {
  if (value === null) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${formatNumber(value, 2)}%`;
}

function renderRealWage(result: RealWageResult, mostrarSerie: boolean): string {
  const lines: string[] = [
    `## Salario real — ${result.sector} (IPC ${result.regionIpc})`,
    "",
    `| Período | Salario nominal (índice) | IPC (índice) | Salario real (base ${result.periodoBase}=100) | Var. real mensual |`,
    "| --- | ---: | ---: | ---: | ---: |",
  ];

  for (const point of result.serie) {
    lines.push(
      `| ${point.periodo} | ${formatNumber(point.salarioNominal)} | ${formatNumber(point.ipc)} | ${formatNumber(point.salarioReal)} | ${formatPct(point.variacionRealMensual)} |`
    );
  }

  lines.push(
    "",
    `## Resumen (${result.periodoBase} → ${result.hasta}, ${result.meses} mes(es))`,
    "",
    `- **Variación real acumulada:** **${formatPct(result.resumen.variacionRealAcumulada)}**`,
    `- **Variación nominal acumulada:** ${formatPct(result.resumen.variacionNominalAcumulada)}`,
    `- **Inflación acumulada (IPC):** ${formatPct(result.resumen.inflacionAcumulada)}`,
    `- **Variación real anualizada:** ${formatPct(result.resumen.variacionRealAnualizada)}`,
    `- **Promedio mensual real:** ${formatPct(result.resumen.variacionRealPromedioMensual)}`,
    "",
    "Aproximación basada en el Índice de Salarios por puesto de trabajo; no mide ingreso de hogares ni de personas."
  );

  if (result.advertencias.length > 0) {
    lines.push("");
    for (const advertencia of result.advertencias) {
      lines.push(`> ⚠️ ${advertencia}`);
    }
  }

  const jsonPayload = {
    sector: result.sector,
    regionIpc: result.regionIpc,
    periodoBase: result.periodoBase,
    desde: result.desde,
    hasta: result.hasta,
    meses: result.meses,
    resumen: result.resumen,
    truncado: result.truncado,
    advertencias: result.advertencias,
    ...(mostrarSerie ? { serie: result.serie } : {}),
  };

  lines.push(
    "",
    jsonBlock(jsonPayload),
    "",
    `Fuente: ${API_SOURCE}, datasets indice_salarios e ipc_nacional`
  );

  return lines.join("\n");
}

export async function handleIndecGetSalarioReal(
  args: GetSalarioRealInput,
  ctx: ToolContext
) {
  if (!ctx.client.hasToken()) {
    return errorResult(AUTH_ERROR_MESSAGE);
  }

  if (
    args.desde !== undefined &&
    args.hasta !== undefined &&
    args.desde > args.hasta
  ) {
    return errorResult(
      `Error: el período inicial (${args.desde}) no puede ser posterior al período final (${args.hasta}).`
    );
  }

  const sector = resolveSalarioSector(args.sector);
  if (!sector) {
    return errorResult(
      `Error: sector '${args.sector}' no válido.${suggestionsSuffix([
        ...SALARIO_SECTOR_LABELS,
      ])}`
    );
  }

  try {
    const result = await fetchRealWage(ctx, {
      sector,
      regionIpc: args.region_ipc,
      desde: args.desde,
      hasta: args.hasta,
      periodoBase: args.periodo_base,
    });

    return textResult(renderRealWage(result, args.mostrar_serie));
  } catch (err: unknown) {
    if (err instanceof RealWageError) {
      return errorResult(`Error: ${err.message}\n\n${sourceLine()}`);
    }
    return formatQueryError(err, "indice_salarios");
  }
}
