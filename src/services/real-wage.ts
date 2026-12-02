/**
 * Salario real: deflacta el Índice de Salarios con el IPC.
 *
 * `computeRealWage` es puro (sin I/O) y testeable con series sintéticas.
 * `fetchRealWage` obtiene ambas series del registry y delega el cálculo.
 */

import { isAuthOrRateLimitError } from "../client/errors.js";
import type { ToolContext } from "../tools/context.js";
import {
  DatasetQueryExecutionError,
  type FilterInput,
} from "./dataset-query.js";
import {
  addMonths,
  annualize,
  averageMonthly,
  monthsBetween,
  parsePeriodo,
  rebase,
  roundTo,
  variationBetween,
  type IndexPoint,
} from "./index-math.js";

export type RealWageErrorCode =
  "NO_COMMON_PERIODS" | "BASE_OUT_OF_RANGE" | "INVALID_VALUE" | "TRUNCATED";

export class RealWageError extends Error {
  constructor(
    public readonly code: RealWageErrorCode,
    message: string
  ) {
    super(message);
    this.name = "RealWageError";
  }
}

export interface RealWageInput {
  /** Literal exacto de `descripcion` en `indice_salarios`. */
  sector: string;
  /** Literal exacto de `region` en `ipc_nacional`. */
  regionIpc: string;
  /** Serie de salarios ya obtenida; puede traer `valor` nulo. */
  salarios: IndexPoint[];
  /** Serie de IPC ya obtenida; puede traer `valor` nulo. */
  ipc: IndexPoint[];
  /** Período inicial solicitado (AAAAMM). */
  desde?: string;
  /** Período final solicitado (AAAAMM). */
  hasta?: string;
  /** Período base del salario real (AAAAMM). Default: primer período del tramo. */
  periodoBase?: string;
}

export interface RealWagePoint {
  periodo: string;
  salarioNominal: number;
  ipc: number;
  salarioNominalRebasado: number;
  ipcRebasado: number;
  salarioReal: number;
  variacionRealMensual: number | null;
}

export interface RealWageSummary {
  salarioRealBase: number;
  salarioRealFinal: number;
  variacionNominalAcumulada: number;
  inflacionAcumulada: number;
  variacionRealAcumulada: number;
  variacionRealAnualizada: number | null;
  variacionRealPromedioMensual: number | null;
}

export interface RealWageResult {
  sector: string;
  regionIpc: string;
  periodoBase: string;
  /** Período inicial efectivo del tramo calculado. */
  desde: string;
  /** Período final efectivo del tramo calculado. */
  hasta: string;
  /** Meses entre el período base y el último período. */
  meses: number;
  serie: RealWagePoint[];
  resumen: RealWageSummary;
  advertencias: string[];
  truncado: boolean;
}

export interface RealWageFetchOptions {
  sector: string;
  regionIpc: string;
  desde?: string;
  hasta?: string;
  periodoBase?: string;
}

const MAX_PAGES = 10;
const PAGE_SIZE = 1000;
/** Ventana por defecto: 13 puntos = 12 variaciones mensuales. */
const DEFAULT_WINDOW = 13;

const SALARY_INDEX_LITERAL = "Indice";
const IPC_INDEX_LITERAL = "Indice";
const IPC_LEVEL_LITERAL = "Nivel General";
const IPC_CODE_LITERAL = "0";

interface NormalizedPoint {
  periodo: string;
  valor: number;
}

interface NormalizedSeries {
  points: NormalizedPoint[];
  first: string | null;
  last: string | null;
}

interface CommonPoint {
  periodo: string;
  salario: number;
  ipc: number;
}

function toNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return Number.NaN;
}

function describeRange(first: string | null, last: string | null): string {
  if (!first || !last) return "sin datos publicados";
  return first === last ? first : `${first} a ${last}`;
}

/**
 * Valida períodos, detecta duplicados y descarta valores nulos o no positivos.
 * Un `valor` nulo de la API significa "no publicado", no un error.
 */
function normalizeSeries(
  points: IndexPoint[],
  label: string
): NormalizedSeries {
  const seen = new Set<string>();
  const normalized: NormalizedPoint[] = [];

  for (const point of points) {
    try {
      parsePeriodo(point.periodo);
    } catch (err: unknown) {
      throw new RealWageError(
        "INVALID_VALUE",
        `${label}: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    if (seen.has(point.periodo)) {
      throw new RealWageError(
        "INVALID_VALUE",
        `${label}: el período ${point.periodo} está duplicado en la serie.`
      );
    }
    seen.add(point.periodo);

    const valor = toNumber(point.valor);
    if (!Number.isFinite(valor) || valor <= 0) continue;

    normalized.push({ periodo: point.periodo, valor });
  }

  normalized.sort((a, b) => a.periodo.localeCompare(b.periodo));

  return {
    points: normalized,
    first: normalized[0]?.periodo ?? null,
    last: normalized[normalized.length - 1]?.periodo ?? null,
  };
}

function rebaseOrThrow(
  points: NormalizedPoint[],
  basePeriod: string,
  label: string
): IndexPoint[] {
  try {
    return rebase(
      points.map((point) => ({ periodo: point.periodo, valor: point.valor })),
      basePeriod
    );
  } catch (err: unknown) {
    throw new RealWageError(
      "INVALID_VALUE",
      `${label}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Calcula el salario real (base 100 en `periodoBase`) intersectando ambas
 * series por período. Sin I/O.
 */
export function computeRealWage(input: RealWageInput): RealWageResult {
  const salarios = normalizeSeries(input.salarios, "Índice de salarios");
  const ipc = normalizeSeries(input.ipc, "IPC");

  const ipcByPeriod = new Map(
    ipc.points.map((point) => [point.periodo, point.valor])
  );
  const common: CommonPoint[] = [];
  for (const point of salarios.points) {
    const ipcValue = ipcByPeriod.get(point.periodo);
    if (ipcValue === undefined) continue;
    common.push({
      periodo: point.periodo,
      salario: point.valor,
      ipc: ipcValue,
    });
  }

  if (common.length === 0) {
    throw new RealWageError(
      "NO_COMMON_PERIODS",
      `No hay períodos con ambas series publicadas. Índice de salarios (${input.sector}): ${describeRange(salarios.first, salarios.last)}; IPC (${input.regionIpc}): ${describeRange(ipc.first, ipc.last)}.`
    );
  }

  const desde = input.desde;
  const hasta = input.hasta;

  let selected: CommonPoint[];
  if (desde !== undefined && hasta !== undefined) {
    selected = common.filter(
      (point) => point.periodo >= desde && point.periodo <= hasta
    );
  } else if (desde !== undefined) {
    selected = common.filter((point) => point.periodo >= desde);
  } else if (hasta !== undefined) {
    selected = common
      .filter((point) => point.periodo <= hasta)
      .slice(-DEFAULT_WINDOW);
  } else {
    selected = common.slice(-DEFAULT_WINDOW);
  }

  if (selected.length === 0) {
    const rangeText =
      desde !== undefined && hasta !== undefined
        ? ` (${desde}–${hasta})`
        : desde !== undefined
          ? ` desde ${desde}`
          : hasta !== undefined
            ? ` hasta ${hasta}`
            : "";
    throw new RealWageError(
      "NO_COMMON_PERIODS",
      `No hay períodos con ambas series publicadas en el rango solicitado${rangeText}. Períodos disponibles con ambas series: ${describeRange(common[0]?.periodo ?? null, common[common.length - 1]?.periodo ?? null)}.`
    );
  }

  // Huecos internos: se corta antes del primer hueco, sin interpolar.
  const missingPeriods: string[] = [];
  let cutIndex = selected.length;
  for (let i = 1; i < selected.length; i++) {
    const previous = selected[i - 1];
    const current = selected[i];
    if (!previous || !current) continue;

    if (monthsBetween(previous.periodo, current.periodo) > 1) {
      for (
        let periodo = addMonths(previous.periodo, 1);
        periodo !== current.periodo;
        periodo = addMonths(periodo, 1)
      ) {
        missingPeriods.push(periodo);
      }
      cutIndex = i;
      break;
    }
  }

  const tramo = selected.slice(0, cutIndex);
  const firstEffective = tramo[0]?.periodo;
  const lastEffective = tramo[tramo.length - 1]?.periodo;

  if (firstEffective === undefined || lastEffective === undefined) {
    throw new RealWageError(
      "NO_COMMON_PERIODS",
      "No quedaron períodos con ambas series publicadas luego de aplicar el rango."
    );
  }

  const advertencias: string[] = [];
  const recortadoPorDesde = desde !== undefined && desde < firstEffective;
  const recortadoPorHasta = hasta !== undefined && hasta > lastEffective;

  if (recortadoPorDesde) {
    advertencias.push(
      `No hay datos para ${desde}; el primer período con ambas series es ${firstEffective}.`
    );
  }

  if (recortadoPorHasta) {
    const ipcHasRequested = ipc.last !== null && ipc.last >= hasta;
    const salariosLacksRequested =
      salarios.last === null || salarios.last < hasta;

    if (ipcHasRequested && salariosLacksRequested) {
      advertencias.push(
        `El índice de salarios se publica con rezago: el último período con ambas series es ${lastEffective} (IPC disponible hasta ${ipc.last}).`
      );
    } else {
      advertencias.push(
        `No hay datos para ${hasta}; el último período con ambas series es ${lastEffective}.`
      );
    }
  }

  if (missingPeriods.length > 0) {
    const shown = missingPeriods.slice(0, 12).join(", ");
    const rest =
      missingPeriods.length > 12 ? ` y ${missingPeriods.length - 12} más` : "";
    advertencias.push(
      `Faltan períodos con ambas series (${shown}${rest}); la serie se corta en ${lastEffective} para no interpolar.`
    );
  }

  if (tramo.length === 1) {
    advertencias.push(
      "Se requiere al menos dos períodos para calcular variaciones."
    );
  }

  const periodoBase = input.periodoBase ?? firstEffective;
  const baseIndex = tramo.findIndex((point) => point.periodo === periodoBase);
  if (baseIndex === -1) {
    throw new RealWageError(
      "BASE_OUT_OF_RANGE",
      `El período base ${periodoBase} no está dentro del rango calculado ${firstEffective}–${lastEffective}.`
    );
  }

  const salarioRebased = rebaseOrThrow(
    tramo.map((point) => ({ periodo: point.periodo, valor: point.salario })),
    periodoBase,
    "Índice de salarios"
  );
  const ipcRebased = rebaseOrThrow(
    tramo.map((point) => ({ periodo: point.periodo, valor: point.ipc })),
    periodoBase,
    "IPC"
  );

  const serie: RealWagePoint[] = tramo.map((point, index) => {
    const salarioPoint = salarioRebased[index];
    const ipcPoint = ipcRebased[index];
    if (!salarioPoint || !ipcPoint) {
      throw new RealWageError(
        "INVALID_VALUE",
        `No se pudo rebasar la serie en el período ${point.periodo}.`
      );
    }

    const salarioValor = salarioPoint.valor;
    const ipcValor = ipcPoint.valor;
    if (typeof salarioValor !== "number" || typeof ipcValor !== "number") {
      throw new RealWageError(
        "INVALID_VALUE",
        `No se pudo rebasar la serie en el período ${point.periodo}.`
      );
    }

    return {
      periodo: point.periodo,
      salarioNominal: point.salario,
      ipc: point.ipc,
      salarioNominalRebasado: salarioValor,
      ipcRebasado: ipcValor,
      salarioReal: roundTo((salarioValor / ipcValor) * 100, 6),
      variacionRealMensual: null,
    };
  });

  for (let i = 1; i < serie.length; i++) {
    const previous = serie[i - 1];
    const current = serie[i];
    if (!previous || !current) continue;

    if (monthsBetween(previous.periodo, current.periodo) === 1) {
      current.variacionRealMensual = variationBetween(
        previous.salarioReal,
        current.salarioReal
      );
    }
  }

  const basePoint = serie[baseIndex];
  const lastPoint = serie[serie.length - 1];
  if (!basePoint || !lastPoint) {
    throw new RealWageError(
      "INVALID_VALUE",
      "La serie final quedó vacía luego de rebasar."
    );
  }

  const meses = monthsBetween(periodoBase, lastPoint.periodo);
  const variacionNominalAcumulada = variationBetween(
    basePoint.salarioNominal,
    lastPoint.salarioNominal
  );
  const inflacionAcumulada = variationBetween(basePoint.ipc, lastPoint.ipc);
  const variacionRealAcumulada = roundTo(lastPoint.salarioReal - 100, 6);

  const resumen: RealWageSummary = {
    salarioRealBase: 100,
    salarioRealFinal: lastPoint.salarioReal,
    variacionNominalAcumulada,
    inflacionAcumulada,
    variacionRealAcumulada,
    variacionRealAnualizada:
      meses > 0 ? annualize(variacionRealAcumulada, meses) : null,
    variacionRealPromedioMensual:
      meses > 0 ? averageMonthly(variacionRealAcumulada, meses) : null,
  };

  return {
    sector: input.sector,
    regionIpc: input.regionIpc,
    periodoBase,
    desde: firstEffective,
    hasta: lastEffective,
    meses,
    serie,
    resumen,
    advertencias,
    truncado:
      missingPeriods.length > 0 || recortadoPorDesde || recortadoPorHasta,
  };
}

function toIndexPoints(
  rows: Record<string, unknown>[],
  dataset: string
): IndexPoint[] {
  const points: IndexPoint[] = [];
  for (const row of rows) {
    const periodo = row.periodo;
    if (typeof periodo !== "string") {
      throw new RealWageError(
        "INVALID_VALUE",
        `La API devolvió una fila sin período válido en '${dataset}'.`
      );
    }
    const valor = toNumber(row.valor);
    points.push({
      periodo,
      valor: Number.isFinite(valor) ? valor : null,
    });
  }
  return points;
}

async function fetchSeries(
  ctx: ToolContext,
  dataset: string,
  filters: FilterInput[],
  desde: string | undefined,
  hasta: string | undefined
): Promise<IndexPoint[]> {
  const queryFilters: FilterInput[] = [...filters];
  if (desde !== undefined) {
    queryFilters.push({ columna: "periodo", operador: "gte", valor: desde });
  }
  if (hasta !== undefined) {
    queryFilters.push({ columna: "periodo", operador: "lte", valor: hasta });
  }

  const rows: Record<string, unknown>[] = [];
  let offset = 0;

  for (let page = 0; page < MAX_PAGES; page++) {
    let result;
    try {
      result = await ctx.datasetQuery.query({
        dataset,
        select: ["periodo", "valor"],
        filters: queryFilters,
        order: "periodo.asc",
        limit: PAGE_SIZE,
        offset,
      });
    } catch (err: unknown) {
      if (isAuthOrRateLimitError(err)) throw err;
      if (
        err instanceof DatasetQueryExecutionError &&
        isAuthOrRateLimitError(err.originalError)
      ) {
        throw err.originalError;
      }
      throw err;
    }

    const pageRows = result.queryResult.data as Record<string, unknown>[];
    rows.push(...pageRows);

    if (!result.queryResult.isTruncated) {
      return toIndexPoints(rows, dataset);
    }
    if (pageRows.length === 0) {
      break;
    }
    offset += pageRows.length;
  }

  throw new RealWageError(
    "TRUNCATED",
    `La consulta de '${dataset}' superó el límite de paginación; se aborta para no calcular un salario real incompleto.`
  );
}

/**
 * Obtiene el Índice de Salarios y el IPC del registry y calcula el salario real.
 */
export async function fetchRealWage(
  ctx: ToolContext,
  options: RealWageFetchOptions
): Promise<RealWageResult> {
  const salarios = await fetchSeries(
    ctx,
    "indice_salarios",
    [
      { columna: "descripcion", operador: "eq", valor: options.sector },
      {
        columna: "tipo_de_indicador",
        operador: "eq",
        valor: SALARY_INDEX_LITERAL,
      },
    ],
    options.desde,
    options.hasta
  );

  const ipc = await fetchSeries(
    ctx,
    "ipc_nacional",
    [
      { columna: "region", operador: "eq", valor: options.regionIpc },
      { columna: "nivel", operador: "eq", valor: IPC_LEVEL_LITERAL },
      { columna: "codigo", operador: "eq", valor: IPC_CODE_LITERAL },
      {
        columna: "tipo_de_indicador",
        operador: "eq",
        valor: IPC_INDEX_LITERAL,
      },
    ],
    options.desde,
    options.hasta
  );

  return computeRealWage({
    sector: options.sector,
    regionIpc: options.regionIpc,
    salarios,
    ipc,
    desde: options.desde,
    hasta: options.hasta,
    periodoBase: options.periodoBase,
  });
}
