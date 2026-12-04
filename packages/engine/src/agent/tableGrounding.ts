/**
 * Lightweight Table-Cell Grounding & Sibling-Row Ambiguity Detector.
 *
 * Parses structured numeric table rows, column headers, and unit preambles
 * (e.g. `(in millions, except per share amounts)`) directly from PDF page text
 * so `calculate_expression` can:
 * 1. Trace every bound input variable back to an exact `[p.N · row · col · unit]` cell.
 * 2. Perform deterministic unit scaling (`thousands` / `millions` / `billions`).
 * 3. Detect & surface **sibling-row ambiguity warnings** (e.g., `NET INCOME (LOSS)`
 *    vs `NET INCOME (LOSS) ATTRIBUTABLE TO ...`, or `Domestic` vs `Total`) at zero
 *    extra LLM cost.
 * 4. Fall back gracefully to caller-supplied values if a scanned or exotic PDF layout
 *    cannot be cleanly grid-parsed (soft-binding — never blocks valid calculations).
 */

import { healPdfKerning } from '../index/SearchIndex';

export type NumericUnit = 'ones' | 'thousands' | 'millions' | 'billions' | 'percent';

export interface ParsedTableCell {
  raw: string;
  numeric: number | null;
  isPercent: boolean;
  colHeader?: string;
}

export interface ParsedTableRow {
  lineIndex: number;
  label: string;
  rawLine: string;
  cells: ParsedTableCell[];
  unit: NumericUnit;
  unitMultiplier: number;
  attributionScope?: 'attributable' | 'noncontrolling' | 'domestic' | 'international' | 'consolidated';
}

export interface ParsedPageTable {
  page: number; // 1-based
  detectedUnit: NumericUnit;
  unitHeaderLine?: string;
  columnHeaders: string[];
  rows: ParsedTableRow[];
}

export interface TableCellBindingInput {
  /** 1-based PDF page number. */
  page: number;
  /** Row label to locate on the page (e.g. "NET INCOME (LOSS)", "Total assets"). */
  row: string;
  /** Optional column / fiscal period header (e.g. "2022", "2021", "July 29, 2023"). */
  column?: string;
  /** Optional fallback / cross-check numeric value observed by the model. */
  value?: number;
  /** Optional unit override when table header lacks an explicit unit scale. */
  unit?: NumericUnit;
  /** Optional target unit to convert the bound value into (e.g. "billions" from an "in millions" table). */
  targetUnit?: NumericUnit;
}

export interface SiblingRowCandidate {
  row: string;
  column?: string;
  value: number;
  raw: string;
  unit: NumericUnit;
  attributionScope?: ParsedTableRow['attributionScope'];
}

export interface ResolvedTableCellBinding {
  varName: string;
  page: number;
  requestedRow: string;
  requestedColumn?: string;
  status: 'grounded' | 'verified_with_warning' | 'unverified_fallback';
  matchedRow?: string;
  matchedColumn?: string;
  rawCell?: string;
  sourceUnit: NumericUnit;
  outputUnit: NumericUnit;
  /** Final numeric value fed into `evaluateMathExpression` (after unit conversion if requested). */
  numericValue: number;
  /** Raw parsed number in table's native unit (before `targetUnit` conversion). */
  rawNumericValue?: number;
  warnings: string[];
  siblingRows: SiblingRowCandidate[];
}

const UNIT_MULTIPLIER: Record<NumericUnit, number> = {
  ones: 1,
  thousands: 1e3,
  millions: 1e6,
  billions: 1e9,
  percent: 1,
};

export function normalizeNumericUnit(raw: unknown): NumericUnit | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase();
  if (!s) return undefined;
  if (s === 'ones' || s === 'usd' || s === 'dollars' || s === 'count' || s === 'exact') return 'ones';
  if (s === 'thousands' || s === 'thousand' || s === 'k') return 'thousands';
  if (s === 'millions' || s === 'million' || s === 'm' || s === 'mm') return 'millions';
  if (s === 'billions' || s === 'billion' || s === 'b' || s === 'bn') return 'billions';
  if (s === 'percent' || s === 'percentage' || s === '%') return 'percent';
  return undefined;
}

export function convertUnitValue(value: number, fromUnit: NumericUnit, toUnit: NumericUnit): number {
  if (fromUnit === toUnit || fromUnit === 'percent' || toUnit === 'percent') return value;
  const fromMul = UNIT_MULTIPLIER[fromUnit];
  const toMul = UNIT_MULTIPLIER[toUnit];
  return (value * fromMul) / toMul;
}

function detectUnitFromLine(line: string): NumericUnit | null {
  const low = line.toLowerCase();
  if (/\b(?:in|amounts\s+in|\$\s+in)\s+billions?\b/i.test(low)) return 'billions';
  if (/\b(?:in|amounts\s+in|\$\s+in)\s+millions?\b/i.test(low)) return 'millions';
  if (/\b(?:in|amounts\s+in|\$\s+in)\s+thousands?\b/i.test(low)) return 'thousands';
  return null;
}

function detectAttributionScope(label: string): ParsedTableRow['attributionScope'] {
  const low = label.toLowerCase();
  if (/\bnon[- ]?controlling\b|\bminority\s+interest\b/.test(low)) return 'noncontrolling';
  if (/\battributable\s+to\b|\bcommon\s+stockholders?\b|\bshareholders?\s+of\b/.test(low)) return 'attributable';
  if (/\bdomestic\b|\bu\.?s\.?\s+segment\b/.test(low)) return 'domestic';
  if (/\binternational\b|\bforeign\b/.test(low)) return 'international';
  if (/\bconsolidated\b|\btotal\b/.test(low)) return 'consolidated';
  return undefined;
}

function detectColumnHeaders(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 140) return null;

  // Pattern 1: pure fiscal-year row like `2022 2021 2020` or `FY2022 FY2021` or `2023  2022`
  const years = [...trimmed.matchAll(/\b(?:FY\s*)?((?:19|20)\d{2})\b/gi)].map((m) => m[1]!);
  const nonYearAlpha = trimmed
    .replace(/\b(?:FY\s*)?(?:19|20)\d{2}\b/gi, '')
    .replace(/\b(?:fiscal|december|january|february|march|april|may|june|july|august|september|october|november|ended|as|of|at|q[1-4]|and|,|\d{1,2})\b/gi, '')
    .replace(/[^a-z]+/gi, '');
  if (years.length >= 2 && years.length <= 6 && nonYearAlpha.length <= 4) {
    // Also detect full date columns like `July 29, 2023 July 30, 2022`
    const fullDates = [...trimmed.matchAll(/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2},?\s+(?:19|20)\d{2}\b/gi)].map(
      (m) => m[0]!.replace(/\s+/g, ' ').trim(),
    );
    return fullDates.length >= 2 ? fullDates : years;
  }

  return null;
}

const CELL_TOKEN_RE = /(?:\$\s*)?\(\s*\d[\d,]*(?:\.\d+)?\s*\)\s*%?|(?:\$\s*)?-?\d[\d,]*(?:\.\d+)?\s*%?|[—–]/g;

function parseNumericToken(raw: string): { numeric: number | null; isPercent: boolean } {
  const s = raw.trim();
  if (!s || s === '—' || s === '–') return { numeric: null, isPercent: false };
  const isPercent = s.endsWith('%');
  const isParenNeg = /^\$?\s*\(/.test(s) && /\)\s*%?$/.test(s);
  const cleaned = s.replace(/[$,()%\s]/g, '');
  const val = Number(cleaned);
  if (!Number.isFinite(val)) return { numeric: null, isPercent };
  return { numeric: isParenNeg ? -Math.abs(val) : val, isPercent };
}

/**
 * Extracts structured numeric table rows, detected scale headers (`in millions`),
 * and column period headers from a single PDF page's text.
 */
export function parsePageTables(page: number, rawPageText: string): ParsedPageTable {
  const lines = healPdfKerning(rawPageText || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  let currentUnit: NumericUnit = 'ones';
  let unitHeaderLine: string | undefined;
  let currentCols: string[] = [];
  const rows: ParsedTableRow[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    const detectedUnit = detectUnitFromLine(line);
    if (detectedUnit) {
      currentUnit = detectedUnit;
      unitHeaderLine = line;
    }

    const cols = detectColumnHeaders(line);
    if (cols) {
      currentCols = cols;
      continue;
    }

    // Extract trailing numeric/dash tokens that look like tabular columns
    const matches = [...line.matchAll(CELL_TOKEN_RE)];
    if (matches.length === 0) continue;

    // Locate the start of the contiguous numeric tail (skip inline numbers embedded inside label prose like "ASC 842" or "Note 3")
    let tailStartIdx = matches.length;
    for (let mIdx = matches.length - 1; mIdx >= 0; mIdx--) {
      const curr = matches[mIdx]!;
      const currEnd = (curr.index ?? 0) + curr[0]!.length;
      if (mIdx === matches.length - 1) {
        const trailing = line.slice(currEnd).trim();
        if (trailing.length > 6) break; // Not a tabular row ending in numbers
        tailStartIdx = mIdx;
      } else {
        const next = matches[mIdx + 1]!;
        const gap = line.slice(currEnd, next.index ?? currEnd).replace(/[\s$%()]+/g, '');
        if (gap.length <= 1) {
          tailStartIdx = mIdx;
        } else {
          break;
        }
      }
    }

    if (tailStartIdx >= matches.length) continue;
    const tailMatches = matches.slice(tailStartIdx);
    const labelEnd = tailMatches[0]!.index ?? 0;
    const label = line.slice(0, labelEnd).replace(/[:$\s.]+$/g, '').trim();
    if (label.length < 2 || !/[A-Za-z\u4e00-\u9fff]/.test(label)) continue;

    const cells: ParsedTableCell[] = tailMatches.map((m, idx) => {
      const parsed = parseNumericToken(m[0]!);
      // Right-align against currentCols when row has fewer or equal columns
      let colHeader: string | undefined;
      if (currentCols.length > 0) {
        if (tailMatches.length === currentCols.length) {
          colHeader = currentCols[idx];
        } else if (tailMatches.length < currentCols.length) {
          colHeader = currentCols[idx];
        } else {
          // Sometimes footnote markers like `(1)` appear before numeric columns
          const offset = tailMatches.length - currentCols.length;
          colHeader = idx >= offset ? currentCols[idx - offset] : undefined;
        }
      }
      return {
        raw: m[0]!.trim(),
        numeric: parsed.numeric,
        isPercent: parsed.isPercent,
        ...(colHeader ? { colHeader } : {}),
      };
    });

    if (!cells.some((c) => c.numeric !== null)) continue;

    rows.push({
      lineIndex: i,
      label,
      rawLine: line,
      cells,
      unit: cells.every((c) => c.isPercent || c.numeric === null) ? 'percent' : currentUnit,
      unitMultiplier: UNIT_MULTIPLIER[currentUnit],
      attributionScope: detectAttributionScope(label),
    });
  }

  return {
    page,
    detectedUnit: currentUnit,
    ...(unitHeaderLine ? { unitHeaderLine } : {}),
    columnHeaders: currentCols,
    rows,
  };
}

const LABEL_STOPWORDS = new Set([
  'the', 'of', 'and', 'to', 'in', 'for', 'from', 'on', 'at', 'by', 'or', 'as', 'net', 'total', 'other',
  'less', 'before', 'after', 'inc', 'corp', 'corporation', 'company',
]);

function tokenizeRowLabel(label: string): string[] {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function scoreLabelSimilarity(requested: string, candidate: string): number {
  const aNorm = requested.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
  const bNorm = candidate.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
  if (!aNorm || !bNorm) return 0;
  if (aNorm === bNorm) return 1.0;

  const aToks = tokenizeRowLabel(requested);
  const bToks = tokenizeRowLabel(candidate);
  if (aToks.length === 0 || bToks.length === 0) return 0;
  const bSet = new Set(bToks);
  let matched = 0;
  for (const t of aToks) {
    if (bSet.has(t)) matched++;
  }
  const recall = matched / aToks.length;
  const precision = matched / bToks.length;
  let score = recall * 0.72 + precision * 0.28;
  if (bNorm.includes(aNorm)) score = Math.max(score, 0.85 - Math.min(0.15, (bNorm.length - aNorm.length) * 0.002));
  return score;
}

function selectCellFromRow(
  row: ParsedTableRow,
  requestedColumn?: string,
  expectedValue?: number,
): ParsedTableCell | null {
  const numericCells = row.cells.filter((c) => c.numeric !== null);
  if (numericCells.length === 0) return null;

  if (requestedColumn) {
    const colNorm = requestedColumn.toLowerCase().replace(/\bfy\s*/gi, '').trim();
    const matchedByCol = numericCells.filter(
      (c) => c.colHeader && (c.colHeader.toLowerCase().includes(colNorm) || colNorm.includes(c.colHeader.toLowerCase())),
    );
    if (matchedByCol.length === 1) return matchedByCol[0]!;
    if (matchedByCol.length > 1 && expectedValue !== undefined) {
      return matchedByCol.slice().sort((a, b) => Math.abs((a.numeric ?? 0) - expectedValue) - Math.abs((b.numeric ?? 0) - expectedValue))[0]!;
    }
    if (matchedByCol.length > 0) return matchedByCol[0]!;
  }

  if (expectedValue !== undefined) {
    const closest = numericCells
      .slice()
      .sort((a, b) => Math.abs((a.numeric ?? 0) - expectedValue) - Math.abs((b.numeric ?? 0) - expectedValue))[0]!;
    const relErr = Math.abs((closest.numeric ?? 0) - expectedValue) / Math.max(1e-9, Math.abs(expectedValue));
    if (relErr <= 0.05) return closest;
  }

  return numericCells[0]!;
}

const SIBLING_FAMILIES: Array<{ name: string; re: RegExp }> = [
  { name: 'net_income', re: /\bnet\s+(?:income|loss|earnings)\b/i },
  { name: 'operating_income', re: /\boperating\s+(?:income|loss|profit|earnings)\b/i },
  { name: 'revenue', re: /\b(?:total\s+)?(?:net\s+)?(?:revenue|revenues|sales)\b/i },
  { name: 'cost_of_sales', re: /\bcost\s+of\s+(?:sales|revenue|goods|products)\b/i },
  { name: 'cash', re: /\bcash\s+and\s+cash\s+equivalents\b|\bmarketable\s+securities\b/i },
  { name: 'working_capital', re: /\bcurrent\s+(?:assets|liabilities)\b|\bworking\s+capital\b/i },
  { name: 'inventory', re: /\binventor(?:y|ies)\b/i },
  { name: 'stores', re: /\bstores?\b/i },
  { name: 'ebitda', re: /\bebitda\w*\b|\bebit\b/i },
];

/**
 * Resolves a single variable's table-cell binding against a PDF page, converting
 * units deterministically and flagging any competing sibling rows on the same page
 * (e.g., consolidated vs attributable net income) with different values.
 */
export function resolveTableCellBinding(
  varName: string,
  binding: TableCellBindingInput,
  rawPageText: string | null,
): ResolvedTableCellBinding {
  const warnings: string[] = [];
  const siblingRows: SiblingRowCandidate[] = [];
  const fallbackUnit = normalizeNumericUnit(binding.unit) ?? 'ones';
  const targetUnit = normalizeNumericUnit(binding.targetUnit);

  if (!rawPageText) {
    if (typeof binding.value === 'number' && Number.isFinite(binding.value)) {
      const outUnit = targetUnit ?? fallbackUnit;
      return {
        varName,
        page: binding.page,
        requestedRow: binding.row,
        requestedColumn: binding.column,
        status: 'unverified_fallback',
        sourceUnit: fallbackUnit,
        outputUnit: outUnit,
        numericValue: convertUnitValue(binding.value, fallbackUnit, outUnit),
        warnings: [`未能读取第 ${binding.page} 页文本，降级使用传入数值 ${binding.value}。`],
        siblingRows: [],
      };
    }
    throw new Error(`绑定变量 "${varName}" 失败：第 ${binding.page} 页文本不可用且未提供兜底数值`);
  }

  const parsed = parsePageTables(binding.page, rawPageText);
  const scoredRows = parsed.rows
    .map((r) => ({ row: r, sim: scoreLabelSimilarity(binding.row, r.label) }))
    .filter((x) => x.sim >= 0.45)
    .sort((a, b) => b.sim - a.sim || a.row.lineIndex - b.row.lineIndex);

  if (scoredRows.length === 0) {
    if (typeof binding.value === 'number' && Number.isFinite(binding.value)) {
      const srcUnit = normalizeNumericUnit(binding.unit) ?? parsed.detectedUnit;
      const outUnit = targetUnit ?? srcUnit;
      return {
        varName,
        page: binding.page,
        requestedRow: binding.row,
        requestedColumn: binding.column,
        status: 'unverified_fallback',
        sourceUnit: srcUnit,
        outputUnit: outUnit,
        numericValue: convertUnitValue(binding.value, srcUnit, outUnit),
        warnings: [
          `第 ${binding.page} 页未匹配到标准表格行 "${binding.row}"，降级使用传入数值 ${binding.value}（请用 inspect_page_image 核对）。`,
        ],
        siblingRows: [],
      };
    }
    throw new Error(`绑定变量 "${varName}" 失败：第 ${binding.page} 页未找到行 "${binding.row}"`);
  }

  // Prefer the highest-similarity row; if multiple rows tie closely (>=0.72), prefer one whose cell matches `binding.value`
  let chosen = scoredRows[0]!.row;
  if (typeof binding.value === 'number' && scoredRows.length > 1) {
    const closeMatches = scoredRows.filter((x) => x.sim >= scoredRows[0]!.sim - 0.15);
    for (const cm of closeMatches) {
      const cell = selectCellFromRow(cm.row, binding.column, binding.value);
      if (cell && cell.numeric !== null) {
        const relErr = Math.abs(cell.numeric - binding.value) / Math.max(1e-9, Math.abs(binding.value));
        if (relErr <= 0.01) {
          chosen = cm.row;
          break;
        }
      }
    }
  }

  const cell = selectCellFromRow(chosen, binding.column, binding.value);
  if (!cell || cell.numeric === null) {
    if (typeof binding.value === 'number' && Number.isFinite(binding.value)) {
      const srcUnit = normalizeNumericUnit(binding.unit) ?? chosen.unit;
      const outUnit = targetUnit ?? srcUnit;
      return {
        varName,
        page: binding.page,
        requestedRow: binding.row,
        requestedColumn: binding.column,
        status: 'unverified_fallback',
        matchedRow: chosen.label,
        sourceUnit: srcUnit,
        outputUnit: outUnit,
        numericValue: convertUnitValue(binding.value, srcUnit, outUnit),
        warnings: [`已定位行 "${chosen.label}" 但未能解析列 "${binding.column ?? 'default'}" 数值，降级使用传入值 ${binding.value}。`],
        siblingRows: [],
      };
    }
    throw new Error(`绑定变量 "${varName}" 失败：行 "${chosen.label}" 未找到有效数值列`);
  }

  const sourceUnit = normalizeNumericUnit(binding.unit) ?? chosen.unit;
  const outputUnit = targetUnit ?? sourceUnit;
  const rawNumericValue = cell.numeric;
  const numericValue = convertUnitValue(rawNumericValue, sourceUnit, outputUnit);

  // Cross-check caller-supplied value against grounded cell
  if (typeof binding.value === 'number' && Number.isFinite(binding.value)) {
    const expectedInSrc = binding.value;
    const relErrRaw = Math.abs(rawNumericValue - expectedInSrc) / Math.max(1e-9, Math.abs(expectedInSrc));
    const relErrScaled = Math.abs(numericValue - expectedInSrc) / Math.max(1e-9, Math.abs(expectedInSrc));
    if (relErrRaw > 0.005 && relErrScaled > 0.005) {
      warnings.push(
        `原表核验差异：[p.${binding.page}] "${chosen.label}"（列 ${cell.colHeader ?? 'N/A'}）原值为 ${cell.raw}（${sourceUnit}），与传入值 ${binding.value} 不一致；已自动采用原表数值。`,
      );
    }
  }

  // Deterministic Sibling-Row Ambiguity Detection:
  // Flag nearby rows on the same page sharing the same accounting family or core label tokens
  // with a DIFFERENT value in the same column (e.g., consolidated Net loss -505 vs attributable -546).
  const chosenCoreTokens = new Set(
    tokenizeRowLabel(chosen.label).filter((t) => !LABEL_STOPWORDS.has(t)),
  );
  const chosenFamilies = SIBLING_FAMILIES.filter((f) => f.re.test(chosen.label)).map((f) => f.name);
  const seenSiblingValues = new Set<string>([`${chosen.label.toLowerCase()}|${rawNumericValue}`]);

  for (const other of parsed.rows) {
    if (other.lineIndex === chosen.lineIndex) continue;
    if (Math.abs(other.lineIndex - chosen.lineIndex) > 25) continue;

    const sameFamily = chosenFamilies.some((fam) =>
      SIBLING_FAMILIES.find((f) => f.name === fam)?.re.test(other.label),
    );
    const otherCore = tokenizeRowLabel(other.label).filter((t) => !LABEL_STOPWORDS.has(t));
    const sharedCore = otherCore.filter((t) => chosenCoreTokens.has(t)).length;
    const labelSim = scoreLabelSimilarity(chosen.label, other.label);
    const hasScopeConflict =
      Boolean(other.attributionScope && other.attributionScope !== chosen.attributionScope) ||
      Boolean(chosen.attributionScope && other.attributionScope && chosen.attributionScope !== other.attributionScope);
    const isHighRiskFamily = chosenFamilies.some((f) =>
      f === 'net_income' || f === 'working_capital' || f === 'stores' || f === 'ebitda',
    );

    if (!hasScopeConflict && !isHighRiskFamily) continue;
    if (!sameFamily && sharedCore < 2 && labelSim < 0.55) continue;

    const otherCell = selectCellFromRow(other, binding.column ?? cell.colHeader);
    if (!otherCell || otherCell.numeric === null) continue;
    if (Math.abs(otherCell.numeric - rawNumericValue) <= 1e-6) continue;

    const sig = `${other.label.toLowerCase()}|${otherCell.numeric}`;
    if (seenSiblingValues.has(sig)) continue;
    seenSiblingValues.add(sig);

    siblingRows.push({
      row: other.label,
      ...(otherCell.colHeader ? { column: otherCell.colHeader } : {}),
      value: otherCell.numeric,
      raw: otherCell.raw,
      unit: other.unit,
      ...(other.attributionScope ? { attributionScope: other.attributionScope } : {}),
    });
    if (siblingRows.length >= 4) break;
  }

  if (siblingRows.length > 0) {
    const altDesc = siblingRows
      .slice(0, 2)
      .map((s) => `"${s.row}" = ${s.raw}${s.column ? ` (${s.column})` : ''}${s.attributionScope ? ` [${s.attributionScope}]` : ''}`)
      .join('；');
    warnings.push(
      `同行族口径歧义告警：[p.${binding.page}] 已绑定 "${chosen.label}" = ${cell.raw} (${sourceUnit})，但同页还存在相近口径行：${altDesc}。请确认题目要求归属/合并/分部口径，必要时调用 verify_answer 或并列报告两种口径。`,
    );
  }

  return {
    varName,
    page: binding.page,
    requestedRow: binding.row,
    requestedColumn: binding.column,
    status: warnings.length > 0 ? 'verified_with_warning' : 'grounded',
    matchedRow: chosen.label,
    ...(cell.colHeader ? { matchedColumn: cell.colHeader } : {}),
    rawCell: cell.raw,
    sourceUnit,
    outputUnit,
    numericValue,
    rawNumericValue,
    warnings,
    siblingRows,
  };
}
