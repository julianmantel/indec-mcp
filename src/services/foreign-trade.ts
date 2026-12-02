/**
 * Comercio exterior: balanza comercial y rankings por rubro, uso económico y
 * país.
 *
 * `computeBalanza` y `computeRanking` son puros (sin I/O) y testeables con
 * datos sintéticos. `fetchForeignTrade` consulta los agregados PostgREST de los
 * datasets `comercio_exterior_*` y delega el cálculo.
 *
 * Advertencia estructural: las exportaciones se valoran FOB y las importaciones
 * CIF, por lo que no son estrictamente comparables en valuación. Además, las
 * celdas de exportación suprimidas por secreto estadístico llegan como
 * `valor_FOB` nulo y `SUM` las ignora: los totales FOB son una cota inferior.
 */

import type { PostgrestFilter } from "../client/postgrest.js";
import type { ToolContext } from "../tools/context.js";
import {
  addMonths,
  monthsBetween,
  parsePeriodo,
  roundTo,
} from "./index-math.js";

export type ForeignTradeVista =
  | "balanza"
  | "top_rubros_exportacion"
  | "top_uso_importacion"
  | "top_paises_exportacion"
  | "top_paises_importacion";

type RankingVista = Exclude<ForeignTradeVista, "balanza">;
type TradeDimension = "rubro" | "uso_economico" | "pais";
type TradeDimensionColumn = "rubro_cod" | "uso_economico_cod" | "pais_cod";

export type ForeignTradeErrorCode =
  | "INVALID_RANGE"
  | "INVALID_FILTER"
  | "TRUNCATED"
  | "UNKNOWN_CODE"
  | "AMBIGUOUS_NAME"
  | "NO_DATA";

export class ForeignTradeError extends Error {
  constructor(
    public readonly code: ForeignTradeErrorCode,
    message: string
  ) {
    super(message);
    this.name = "ForeignTradeError";
  }
}

export interface ResolvedFilter {
  codigo: string;
  nombre: string;
  columna: "rubro_cod" | "pais_cod";
}

export interface PeriodValue {
  periodo: string;
  valor: number | null;
  filas: number;
}

export interface PeriodCount {
  periodo: string;
  count: number;
}

export interface DimensionValue {
  codigo: string;
  valor: number | null;
  filas: number;
}

export interface DimensionCount {
  codigo: string;
  count: number;
}

export interface BalanzaRow {
  periodo: string;
  exportacionesUsd: number;
  importacionesUsd: number;
  saldoUsd: number;
  exportacionesPresentes: boolean;
  importacionesPresentes: boolean;
  celdasSuprimidasExportacion: number;
}

export interface BalanzaResult {
  vista: "balanza";
  desde: string;
  hasta: string;
  meses: number;
  filas: BalanzaRow[];
  totales: {
    exportacionesUsd: number;
    importacionesUsd: number;
    saldoUsd: number;
    celdasSuprimidasExportacion: number;
  };
  mesesSinDatos: string[];
  periodosSinImportaciones: string[];
  periodosSinExportaciones: string[];
  filtros: { rubro: ResolvedFilter | null; pais: ResolvedFilter | null };
  parcial: boolean;
  motivoParcial: string | null;
  advertencias: string[];
  datasets: string[];
}

export interface RankingRow {
  posicion: number;
  codigo: string;
  denominacion: string;
  valorUsd: number;
  participacionPct: number;
  celdasSuprimidas: number;
  sinDenominacion: boolean;
}

export interface RankingResult {
  vista: RankingVista;
  dimension: TradeDimension;
  desde: string;
  hasta: string;
  top: number;
  filas: RankingRow[];
  totalRangoUsd: number;
  gruposOmitidosSinValor: number;
  mesesSinDatos: string[];
  filtros: { rubro: ResolvedFilter | null; pais: ResolvedFilter | null };
  parcial: boolean;
  motivoParcial: string | null;
  advertencias: string[];
  datasets: string[];
}

export interface ForeignTradeInput {
  desde?: string;
  hasta?: string;
  vista: ForeignTradeVista;
  top: number;
  rubro?: string;
  pais?: string;
}

export interface NomenclatureMaps {
  byColumn: Map<string, Map<string, string>>;
}

const EXP_DATASET = "comercio_exterior_exportacion_bienes";
const IMP_DATASET = "comercio_exterior_importacion_bienes";
const NOM_DATASET = "comercio_exterior_nomenclaturas";

const PAGE_LIMIT = 1000;
const MAX_RANGE_MONTHS = 60;
const DEFAULT_RANGE_MONTHS = 12;
const MAX_TOP = 50;

const DATASETS = [EXP_DATASET, IMP_DATASET, NOM_DATASET];

/** Vistas que admiten el filtro por rubro (son las de exportación). */
const RUBRO_VIEWS: ReadonlySet<ForeignTradeVista> = new Set([
  "top_rubros_exportacion",
  "top_paises_exportacion",
]);

const FOB_CIF_WARNING =
  "Las exportaciones se valoran FOB y las importaciones CIF; no son estrictamente comparables en valuación (el saldo usa la convención oficial de INDEC, exportaciones FOB − importaciones CIF).";

interface RankingConfig {
  dataset: string;
  valueColumn: string;
  dimensionColumn: TradeDimensionColumn;
  dimension: TradeDimension;
}

const RANKING_CONFIG: Record<RankingVista, RankingConfig> = {
  top_rubros_exportacion: {
    dataset: EXP_DATASET,
    valueColumn: "valor_FOB",
    dimensionColumn: "rubro_cod",
    dimension: "rubro",
  },
  top_uso_importacion: {
    dataset: IMP_DATASET,
    valueColumn: "valor_CIF",
    dimensionColumn: "uso_economico_cod",
    dimension: "uso_economico",
  },
  top_paises_exportacion: {
    dataset: EXP_DATASET,
    valueColumn: "valor_FOB",
    dimensionColumn: "pais_cod",
    dimension: "pais",
  },
  top_paises_importacion: {
    dataset: IMP_DATASET,
    valueColumn: "valor_CIF",
    dimensionColumn: "pais_cod",
    dimension: "pais",
  },
};

const DIMENSION_LABELS: Record<TradeDimension, string> = {
  rubro: "rubro",
  uso_economico: "uso económico",
  pais: "país",
};

function toFiniteNumberOrNull(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toCount(value: unknown): number {
  const parsed = toFiniteNumberOrNull(value);
  return parsed === null || parsed < 0 ? 0 : Math.trunc(parsed);
}

function formatPeriodList(periods: string[], max = 12): string {
  const shown = periods.slice(0, max).join(", ");
  return periods.length > max
    ? `${shown} y ${periods.length - max} más`
    : shown;
}

function requestColumnName(row: Record<string, unknown>): string | null {
  const column = row.nombre_columna;
  return typeof column === "string" && column.trim() !== "" ? column : null;
}

function readPeriodo(row: Record<string, unknown>, dataset: string): string {
  const periodo = row.Periodo;
  if (typeof periodo === "string" && periodo.trim() !== "") return periodo;
  throw new Error(
    `La API devolvió una fila de agregación de '${dataset}' sin el campo 'Periodo'.`
  );
}

function readDimensionCode(
  row: Record<string, unknown>,
  column: string,
  dataset: string
): string {
  const code = row[column];
  if (typeof code === "string" && code.trim() !== "") return code;
  if (typeof code === "number" && Number.isFinite(code)) return String(code);
  throw new Error(
    `La API devolvió una fila de agregación de '${dataset}' sin el campo '${column}'.`
  );
}

/** Lista todos los períodos AAAAMM entre `desde` y `hasta`, ambos inclusive. */
function enumeratePeriods(desde: string, hasta: string): string[] {
  try {
    parsePeriodo(desde);
    parsePeriodo(hasta);
  } catch (err: unknown) {
    throw new ForeignTradeError(
      "INVALID_RANGE",
      `Rango de períodos inválido: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (desde > hasta) {
    throw new ForeignTradeError(
      "INVALID_RANGE",
      `El período inicial (${desde}) no puede ser posterior al período final (${hasta}).`
    );
  }

  const periods: string[] = [];
  for (let current = desde; current <= hasta; current = addMonths(current, 1)) {
    periods.push(current);
  }
  return periods;
}

function describeCoverage(periods: string[]): string {
  if (periods.length === 0) return "sin períodos publicados";
  const first = periods[0];
  const last = periods[periods.length - 1];
  if (first === undefined || last === undefined)
    return "sin períodos publicados";
  return first === last ? first : `${first} a ${last}`;
}

function normalizeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function formatCandidate(codigo: string, nombre: string): string {
  return `${codigo}=${nombre}`;
}

/**
 * Construye el índice `nombre_columna → (codigo → descripción)` a partir de
 * las filas de `comercio_exterior_nomenclaturas`.
 */
export function buildNomenclatureMaps(
  rows: Record<string, unknown>[]
): NomenclatureMaps {
  const byColumn = new Map<string, Map<string, string>>();

  for (const row of rows) {
    const column = requestColumnName(row);
    const codigo = row.codigo;
    if (column === null || typeof codigo !== "string" || codigo === "") {
      continue;
    }

    const descripcion =
      typeof row.codigo_descripcion === "string" &&
      row.codigo_descripcion.trim() !== ""
        ? row.codigo_descripcion
        : codigo;

    let entries = byColumn.get(column);
    if (entries === undefined) {
      entries = new Map<string, string>();
      byColumn.set(column, entries);
    }
    entries.set(codigo, descripcion);
  }

  return { byColumn };
}

/**
 * Resuelve un código o una descripción contra la nomenclatura de `column`.
 * Acepta código exacto (sin distinguir mayúsculas), descripción normalizada
 * exacta y descripción que contenga el texto ingresado.
 */
export function resolveNomenclature(
  maps: NomenclatureMaps,
  column: "rubro_cod" | "pais_cod",
  input: string
): ResolvedFilter {
  const entries = maps.byColumn.get(column);
  if (entries === undefined || entries.size === 0) {
    throw new ForeignTradeError(
      "UNKNOWN_CODE",
      `No hay nomenclaturas disponibles para la columna '${column}'.`
    );
  }

  const trimmed = input.trim();
  const normalizedInput = normalizeName(trimmed);
  const upperInput = trimmed.toUpperCase();

  for (const [codigo, nombre] of entries) {
    if (codigo.toUpperCase() === upperInput) {
      return { codigo, nombre, columna: column };
    }
  }

  const exactMatches: Array<[string, string]> = [];
  for (const [codigo, nombre] of entries) {
    if (normalizeName(nombre) === normalizedInput) {
      exactMatches.push([codigo, nombre]);
    }
  }
  if (exactMatches.length === 1) {
    const match = exactMatches[0];
    if (match !== undefined) {
      const [codigo, nombre] = match;
      return { codigo, nombre, columna: column };
    }
  }
  if (exactMatches.length > 1) {
    throw new ForeignTradeError(
      "AMBIGUOUS_NAME",
      `'${input}' coincide con varios valores de '${column}': ${exactMatches
        .slice(0, 8)
        .map(([codigo, nombre]) => formatCandidate(codigo, nombre))
        .join(", ")}. Indicá el código exacto.`
    );
  }

  const partialMatches: Array<[string, string]> = [];
  for (const [codigo, nombre] of entries) {
    if (normalizeName(nombre).includes(normalizedInput)) {
      partialMatches.push([codigo, nombre]);
    }
  }

  if (partialMatches.length === 1) {
    const match = partialMatches[0];
    if (match !== undefined) {
      const [codigo, nombre] = match;
      return { codigo, nombre, columna: column };
    }
  }
  if (partialMatches.length > 1) {
    throw new ForeignTradeError(
      "AMBIGUOUS_NAME",
      `'${input}' coincide con varios valores de '${column}': ${partialMatches
        .slice(0, 8)
        .map(([codigo, nombre]) => formatCandidate(codigo, nombre))
        .join(", ")}. Indicá el código exacto o un nombre más específico.`
    );
  }

  const suggestions = [...entries.entries()]
    .slice(0, 8)
    .map(([codigo, nombre]) => formatCandidate(codigo, nombre))
    .join(", ");

  throw new ForeignTradeError(
    "UNKNOWN_CODE",
    `No se reconoce '${input}' en la nomenclatura '${column}'. Valores disponibles: ${suggestions}.`
  );
}

/**
 * Calcula la balanza comercial mes a mes. Sin I/O.
 *
 * Un lado sin fila de agregación se asume 0 para el saldo, pero se marca como
 * no presente. Un mes sin datos en ninguno de los dos lados no genera fila.
 */
export function computeBalanza(input: {
  desde: string;
  hasta: string;
  exportaciones: PeriodValue[];
  importaciones: PeriodValue[];
  supresionesExportacion: PeriodCount[];
  filtros: { rubro: ResolvedFilter | null; pais: ResolvedFilter | null };
}): BalanzaResult {
  const requested = enumeratePeriods(input.desde, input.hasta);

  const expByPeriod = new Map(
    input.exportaciones.map((point) => [point.periodo, point])
  );
  const impByPeriod = new Map(
    input.importaciones.map((point) => [point.periodo, point])
  );
  const supByPeriod = new Map(
    input.supresionesExportacion.map((point) => [point.periodo, point.count])
  );

  const filas: BalanzaRow[] = [];
  const mesesSinDatos: string[] = [];
  const periodosSinImportaciones: string[] = [];
  const periodosSinExportaciones: string[] = [];

  for (const periodo of requested) {
    const exp = expByPeriod.get(periodo);
    const imp = impByPeriod.get(periodo);

    if (exp === undefined && imp === undefined) {
      mesesSinDatos.push(periodo);
      continue;
    }

    if (exp === undefined) periodosSinExportaciones.push(periodo);
    if (imp === undefined) periodosSinImportaciones.push(periodo);

    const exportacionesUsd = roundTo(exp?.valor ?? 0, 2);
    const importacionesUsd = roundTo(imp?.valor ?? 0, 2);

    filas.push({
      periodo,
      exportacionesUsd,
      importacionesUsd,
      saldoUsd: roundTo(exportacionesUsd - importacionesUsd, 2),
      exportacionesPresentes: exp !== undefined,
      importacionesPresentes: imp !== undefined,
      celdasSuprimidasExportacion: supByPeriod.get(periodo) ?? 0,
    });
  }

  if (filas.length === 0) {
    const available = [
      ...new Set([
        ...input.exportaciones.map((point) => point.periodo),
        ...input.importaciones.map((point) => point.periodo),
      ]),
    ].sort();
    throw new ForeignTradeError(
      "NO_DATA",
      `No hay datos de comercio exterior en el rango ${input.desde}–${input.hasta}. Cobertura disponible: ${describeCoverage(available)}.`
    );
  }

  const totales = {
    exportacionesUsd: roundTo(
      filas.reduce((acc, row) => acc + row.exportacionesUsd, 0),
      2
    ),
    importacionesUsd: roundTo(
      filas.reduce((acc, row) => acc + row.importacionesUsd, 0),
      2
    ),
    saldoUsd: roundTo(
      filas.reduce((acc, row) => acc + row.saldoUsd, 0),
      2
    ),
    celdasSuprimidasExportacion: filas.reduce(
      (acc, row) => acc + row.celdasSuprimidasExportacion,
      0
    ),
  };

  const advertencias: string[] = [];

  if (periodosSinImportaciones.length > 0) {
    advertencias.push(
      `Sin datos de importaciones en ${formatPeriodList(periodosSinImportaciones)}; se asume 0 para el saldo.`
    );
  }
  if (periodosSinExportaciones.length > 0) {
    advertencias.push(
      `Sin datos de exportaciones en ${formatPeriodList(periodosSinExportaciones)}; se asume 0 para el saldo.`
    );
  }
  if (mesesSinDatos.length > 0) {
    advertencias.push(
      `No hay datos publicados para ${formatPeriodList(mesesSinDatos)}; esos meses no se incluyen en la tabla ni en los totales.`
    );
  }
  if (totales.celdasSuprimidasExportacion > 0) {
    advertencias.push(
      `Se suprimieron ${totales.celdasSuprimidasExportacion} celdas de exportación por secreto estadístico; los totales FOB son una cota inferior.`
    );
  }
  advertencias.push(FOB_CIF_WARNING);

  const motivos: string[] = [];
  if (mesesSinDatos.length > 0) {
    motivos.push(`${mesesSinDatos.length} mes(es) sin datos`);
  }
  if (periodosSinExportaciones.length > 0) {
    motivos.push(
      `${periodosSinExportaciones.length} mes(es) sin exportaciones`
    );
  }
  if (periodosSinImportaciones.length > 0) {
    motivos.push(
      `${periodosSinImportaciones.length} mes(es) sin importaciones`
    );
  }
  if (totales.celdasSuprimidasExportacion > 0) {
    motivos.push(
      `${totales.celdasSuprimidasExportacion} celda(s) suprimida(s) en exportaciones`
    );
  }

  const parcial = motivos.length > 0;

  return {
    vista: "balanza",
    desde: input.desde,
    hasta: input.hasta,
    meses: filas.length,
    filas,
    totales,
    mesesSinDatos,
    periodosSinImportaciones,
    periodosSinExportaciones,
    filtros: input.filtros,
    parcial,
    motivoParcial: parcial ? `${motivos.join("; ")}.` : null,
    advertencias,
    datasets: [...DATASETS],
  };
}

/**
 * Ranking por dimensión sobre una única serie (exportaciones o importaciones).
 * Sin I/O.
 */
export function computeRanking(input: {
  vista: RankingVista;
  dimension: TradeDimension;
  desde: string;
  hasta: string;
  top: number;
  valores: DimensionValue[];
  supresiones: DimensionCount[];
  denominaciones: Map<string, string>;
  filtros: { rubro: ResolvedFilter | null; pais: ResolvedFilter | null };
  totalPeriodosUsd: number;
  mesesSinDatos: string[];
}): RankingResult {
  // Valida el rango aunque el cálculo use datos ya agregados.
  enumeratePeriods(input.desde, input.hasta);

  const supByCode = new Map(
    input.supresiones.map((entry) => [entry.codigo, entry.count])
  );

  const validos: Array<{ codigo: string; valor: number }> = [];
  let gruposOmitidosSinValor = 0;
  for (const row of input.valores) {
    if (row.valor === null || !Number.isFinite(row.valor)) {
      gruposOmitidosSinValor++;
      continue;
    }
    validos.push({ codigo: row.codigo, valor: row.valor });
  }

  const totalRango = validos.reduce((acc, row) => acc + row.valor, 0);
  const orderados = [...validos].sort(
    (a, b) => b.valor - a.valor || a.codigo.localeCompare(b.codigo)
  );

  const limit = Math.min(
    Math.max(Number.isFinite(input.top) ? Math.trunc(input.top) : 10, 1),
    MAX_TOP
  );

  const filas: RankingRow[] = orderados.slice(0, limit).map((row, index) => ({
    posicion: index + 1,
    codigo: row.codigo,
    denominacion: input.denominaciones.get(row.codigo) ?? row.codigo,
    valorUsd: roundTo(row.valor, 2),
    participacionPct:
      totalRango > 0 ? roundTo((row.valor / totalRango) * 100, 2) : 0,
    celdasSuprimidas: supByCode.get(row.codigo) ?? 0,
    sinDenominacion: !input.denominaciones.has(row.codigo),
  }));

  if (filas.length === 0) {
    throw new ForeignTradeError(
      "NO_DATA",
      `No hay datos para la vista '${input.vista}' (${DIMENSION_LABELS[input.dimension]}) en el rango ${input.desde}–${input.hasta}.`
    );
  }

  const totalRangoUsd = roundTo(totalRango, 2);
  const totalSuprimidas = input.supresiones.reduce(
    (acc, entry) => acc + entry.count,
    0
  );

  const advertencias: string[] = [];

  if (gruposOmitidosSinValor > 0) {
    advertencias.push(
      `Se omitieron ${gruposOmitidosSinValor} grupo(s) sin valor publicado (celdas nulas o suprimidas por secreto estadístico).`
    );
  }

  const sinDenominacion = filas
    .filter((row) => row.sinDenominacion)
    .map((row) => row.codigo);
  if (sinDenominacion.length > 0) {
    const shown = sinDenominacion.slice(0, 5).join(", ");
    const rest =
      sinDenominacion.length > 5 ? ` y ${sinDenominacion.length - 5} más` : "";
    advertencias.push(
      `Sin denominación en la nomenclatura para: ${shown}${rest}; se muestran los códigos.`
    );
  }

  if (totalSuprimidas > 0) {
    advertencias.push(
      `Se suprimieron ${totalSuprimidas} celdas de exportación por secreto estadístico; los valores FOB son una cota inferior.`
    );
  }

  if (input.mesesSinDatos.length > 0) {
    advertencias.push(
      `No hay datos publicados para ${formatPeriodList(input.mesesSinDatos)}; el total y la participación se calculan solo con los meses disponibles.`
    );
  }

  const totalPeriodosUsd = roundTo(input.totalPeriodosUsd, 2);
  const mismatch = Math.abs(totalRangoUsd - totalPeriodosUsd) > 0.05;
  if (mismatch) {
    advertencias.push(
      `La suma por dimensión no coincide con el total por período (USD ${totalRangoUsd} vs. USD ${totalPeriodosUsd}); puede deberse a datos suprimidos o a la granularidad de la consulta.`
    );
  }

  advertencias.push(FOB_CIF_WARNING);

  const motivos: string[] = [];
  if (totalSuprimidas > 0) {
    motivos.push(`${totalSuprimidas} celda(s) suprimida(s) en exportaciones`);
  }
  if (gruposOmitidosSinValor > 0) {
    motivos.push(`${gruposOmitidosSinValor} grupo(s) sin valor publicado`);
  }
  if (input.mesesSinDatos.length > 0) {
    motivos.push(`${input.mesesSinDatos.length} mes(es) sin datos`);
  }
  if (mismatch) {
    motivos.push("el total por dimensión no coincide con el total por período");
  }

  const parcial = motivos.length > 0;

  return {
    vista: input.vista,
    dimension: input.dimension,
    desde: input.desde,
    hasta: input.hasta,
    top: limit,
    filas,
    totalRangoUsd,
    gruposOmitidosSinValor,
    mesesSinDatos: input.mesesSinDatos,
    filtros: input.filtros,
    parcial,
    motivoParcial: parcial ? `${motivos.join("; ")}.` : null,
    advertencias,
    datasets: [...DATASETS],
  };
}

type AggregateRow = Record<string, unknown>;

async function queryAggregate(
  ctx: ToolContext,
  dataset: string,
  select: string,
  filters: PostgrestFilter[],
  order?: string
): Promise<AggregateRow[]> {
  const result = await ctx.client.query<AggregateRow>(dataset, {
    select,
    filters,
    ...(order === undefined ? {} : { order }),
    limit: PAGE_LIMIT,
  });

  if (result.isTruncated) {
    throw new ForeignTradeError(
      "TRUNCATED",
      `La consulta '${select}' sobre '${dataset}' superó el máximo de ${PAGE_LIMIT} filas; se aborta para no devolver un resultado incompleto. Acotá el rango o los filtros.`
    );
  }

  return result.data;
}

async function fetchNomenclaturas(
  ctx: ToolContext
): Promise<Record<string, unknown>[]> {
  return queryAggregate(
    ctx,
    NOM_DATASET,
    "nombre_columna,codigo,codigo_descripcion",
    []
  );
}

async function fetchPeriodValues(
  ctx: ToolContext,
  dataset: string,
  valueColumn: string,
  filters: PostgrestFilter[]
): Promise<PeriodValue[]> {
  const rows = await queryAggregate(
    ctx,
    dataset,
    `Periodo,total:${valueColumn}.sum(),filas:count()`,
    filters,
    "Periodo.asc"
  );

  return rows.map((row) => ({
    periodo: readPeriodo(row, dataset),
    valor: toFiniteNumberOrNull(row.total),
    filas: toCount(row.filas),
  }));
}

async function fetchDimensionValues(
  ctx: ToolContext,
  dataset: string,
  dimensionColumn: TradeDimensionColumn,
  valueColumn: string,
  filters: PostgrestFilter[]
): Promise<DimensionValue[]> {
  const rows = await queryAggregate(
    ctx,
    dataset,
    `${dimensionColumn},total:${valueColumn}.sum(),filas:count()`,
    filters
  );

  return rows.map((row) => ({
    codigo: readDimensionCode(row, dimensionColumn, dataset),
    valor: toFiniteNumberOrNull(row.total),
    filas: toCount(row.filas),
  }));
}

async function fetchSuppressionByPeriod(
  ctx: ToolContext,
  filters: PostgrestFilter[]
): Promise<PeriodCount[]> {
  const rows = await queryAggregate(
    ctx,
    EXP_DATASET,
    "Periodo,suprimidas:count()",
    [...filters, { column: "valor_FOB", operator: "is", value: "null" }],
    "Periodo.asc"
  );

  return rows.map((row) => ({
    periodo: readPeriodo(row, EXP_DATASET),
    count: toCount(row.suprimidas),
  }));
}

async function fetchSuppressionByDimension(
  ctx: ToolContext,
  dimensionColumn: TradeDimensionColumn,
  filters: PostgrestFilter[]
): Promise<DimensionCount[]> {
  const rows = await queryAggregate(
    ctx,
    EXP_DATASET,
    `${dimensionColumn},suprimidas:count()`,
    [...filters, { column: "valor_FOB", operator: "is", value: "null" }]
  );

  return rows.map((row) => ({
    codigo: readDimensionCode(row, dimensionColumn, EXP_DATASET),
    count: toCount(row.suprimidas),
  }));
}

async function fetchLatestPublishedPeriod(
  ctx: ToolContext,
  dataset: string
): Promise<string | null> {
  const result = await ctx.client.query<AggregateRow>(dataset, {
    select: "Periodo",
    order: "Periodo.desc",
    limit: 1,
  });

  const row = result.data[0];
  const periodo = row?.Periodo;
  return typeof periodo === "string" && periodo !== "" ? periodo : null;
}

async function fetchLatestCommonPeriod(ctx: ToolContext): Promise<string> {
  const [exportacion, importacion] = await Promise.all([
    fetchLatestPublishedPeriod(ctx, EXP_DATASET),
    fetchLatestPublishedPeriod(ctx, IMP_DATASET),
  ]);

  if (exportacion === null || importacion === null) {
    throw new ForeignTradeError(
      "NO_DATA",
      "No se pudo determinar el último período con datos de exportaciones e importaciones."
    );
  }

  return exportacion < importacion ? exportacion : importacion;
}

async function resolveRange(
  ctx: ToolContext,
  input: ForeignTradeInput
): Promise<{ desde: string; hasta: string }> {
  let desde = input.desde;
  let hasta = input.hasta;

  if (hasta === undefined) {
    const latest = await fetchLatestCommonPeriod(ctx);
    hasta = latest;
    if (desde === undefined) {
      desde = addMonths(latest, -(DEFAULT_RANGE_MONTHS - 1));
    }
  } else if (desde === undefined) {
    desde = addMonths(hasta, -(DEFAULT_RANGE_MONTHS - 1));
  }

  if (desde === undefined || hasta === undefined) {
    throw new ForeignTradeError(
      "INVALID_RANGE",
      "No se pudo determinar el rango de períodos solicitado."
    );
  }

  try {
    parsePeriodo(desde);
    parsePeriodo(hasta);
  } catch (err: unknown) {
    throw new ForeignTradeError(
      "INVALID_RANGE",
      `Rango de períodos inválido: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (desde > hasta) {
    throw new ForeignTradeError(
      "INVALID_RANGE",
      `El período inicial (${desde}) no puede ser posterior al período final (${hasta}).`
    );
  }

  const meses = monthsBetween(desde, hasta) + 1;
  if (meses > MAX_RANGE_MONTHS) {
    const hint =
      input.hasta === undefined
        ? "Indicá 'hasta' para acotar el rango."
        : "Acortá el rango.";
    throw new ForeignTradeError(
      "INVALID_RANGE",
      `El rango ${desde}–${hasta} abarca ${meses} meses y el máximo permitido es ${MAX_RANGE_MONTHS}. ${hint}`
    );
  }

  return { desde, hasta };
}

function buildBaseFilters(
  desde: string,
  hasta: string,
  filtros: { rubro: ResolvedFilter | null; pais: ResolvedFilter | null }
): PostgrestFilter[] {
  const filters: PostgrestFilter[] = [
    { column: "Periodo", operator: "gte", value: desde },
    { column: "Periodo", operator: "lte", value: hasta },
  ];

  if (filtros.pais !== null) {
    filters.push({
      column: "pais_cod",
      operator: "eq",
      value: filtros.pais.codigo,
    });
  }
  if (filtros.rubro !== null) {
    filters.push({
      column: "rubro_cod",
      operator: "eq",
      value: filtros.rubro.codigo,
    });
  }

  return filters;
}

/**
 * Obtiene los agregados de comercio exterior para la vista pedida y calcula el
 * resultado correspondiente.
 */
export async function fetchForeignTrade(
  ctx: ToolContext,
  input: ForeignTradeInput
): Promise<BalanzaResult | RankingResult> {
  if (input.rubro !== undefined && !RUBRO_VIEWS.has(input.vista)) {
    throw new ForeignTradeError(
      "INVALID_FILTER",
      "El filtro 'rubro' solo aplica a las vistas de exportación (top_rubros_exportacion y top_paises_exportacion); en 'balanza', 'top_uso_importacion' y 'top_paises_importacion' filtrá por 'pais' o quitá 'rubro'."
    );
  }

  const { desde, hasta } = await resolveRange(ctx, input);

  const nomenclaturas = await fetchNomenclaturas(ctx);
  const maps = buildNomenclatureMaps(nomenclaturas);

  const rubro =
    input.rubro === undefined
      ? null
      : resolveNomenclature(maps, "rubro_cod", input.rubro);
  const pais =
    input.pais === undefined
      ? null
      : resolveNomenclature(maps, "pais_cod", input.pais);

  const filtros = { rubro, pais };
  const baseFilters = buildBaseFilters(desde, hasta, filtros);

  if (input.vista === "balanza") {
    const [exportaciones, importaciones, supresionesExportacion] =
      await Promise.all([
        fetchPeriodValues(ctx, EXP_DATASET, "valor_FOB", baseFilters),
        fetchPeriodValues(ctx, IMP_DATASET, "valor_CIF", baseFilters),
        fetchSuppressionByPeriod(ctx, baseFilters),
      ]);

    return computeBalanza({
      desde,
      hasta,
      exportaciones,
      importaciones,
      supresionesExportacion,
      filtros,
    });
  }

  const config = RANKING_CONFIG[input.vista];

  const [valores, supresiones, periodValues] = await Promise.all([
    fetchDimensionValues(
      ctx,
      config.dataset,
      config.dimensionColumn,
      config.valueColumn,
      baseFilters
    ),
    config.dataset === EXP_DATASET
      ? fetchSuppressionByDimension(ctx, config.dimensionColumn, baseFilters)
      : Promise.resolve<DimensionCount[]>([]),
    fetchPeriodValues(ctx, config.dataset, config.valueColumn, baseFilters),
  ]);

  const requested = enumeratePeriods(desde, hasta);
  const periodsWithData = new Set(periodValues.map((point) => point.periodo));
  const mesesSinDatos = requested.filter(
    (periodo) => !periodsWithData.has(periodo)
  );

  const totalPeriodosUsd = periodValues.reduce(
    (acc, point) => (point.valor === null ? acc : acc + point.valor),
    0
  );

  const denominaciones =
    maps.byColumn.get(config.dimensionColumn) ?? new Map<string, string>();

  return computeRanking({
    vista: input.vista,
    dimension: config.dimension,
    desde,
    hasta,
    top: input.top,
    valores,
    supresiones,
    denominaciones,
    filtros,
    totalPeriodosUsd,
    mesesSinDatos,
  });
}
