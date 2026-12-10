import type { MemoryEntry } from "./entities.js";

/**
 * Keyword scoring for long-term memory.
 *
 * The previous implementation split the query on whitespace, which turns any
 * Chinese sentence into a single "word" and made recall effectively zero for
 * CJK users. This tokenizer emits overlapping bigrams for CJK runs and words
 * for latin runs, so a short Chinese phrase matches inside longer prose.
 */

const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const WORD_RUN = /[a-z0-9][a-z0-9_+.#/-]*/g;

const FIELD_WEIGHTS = { name: 12, tags: 8, description: 6, content: 3 } as const;

export interface MemoryToken {
  text: string;
  weight: number;
}

export interface MemoryScore {
  score: number;
  coverage: number;
  matched: string[];
}

export function normalizeMemoryText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/** CJK becomes overlapping bigrams (plus weak unigrams for very short queries). */
export function tokenizeMemoryQuery(query: string): MemoryToken[] {
  const normalized = normalizeMemoryText(query);
  const weights = new Map<string, number>();
  const bump = (text: string, weight: number): void => {
    const previous = weights.get(text) ?? 0;
    if (weight > previous) weights.set(text, weight);
  };

  for (const run of normalized.match(CJK_RUN) ?? []) {
    if (run.length === 1) {
      bump(run, 0.6);
      continue;
    }
    for (let index = 0; index + 1 < run.length; index += 1) {
      bump(run.slice(index, index + 2), 1);
    }
    // Single characters are noisy; only keep them when the query is short
    // enough that bigrams alone would miss an obvious hit.
    if (run.length <= 3) {
      for (const character of run) bump(character, 0.15);
    }
  }

  for (const word of normalized.match(WORD_RUN) ?? []) {
    if (word.length < 2) continue;
    bump(word, 1);
  }

  return [...weights].map(([text, weight]) => ({ text, weight }));
}

/**
 * Score one entry. `coverage` keeps a long document that merely repeats a
 * common token from outranking a short entry that matches the whole query.
 */
export function scoreMemoryEntry(
  entry: MemoryEntry,
  tokens: readonly MemoryToken[],
  normalizedQuery: string,
): MemoryScore {
  if (tokens.length === 0) return { score: 0, coverage: 0, matched: [] };

  const name = normalizeMemoryText(entry.name);
  const tags = normalizeMemoryText(entry.tags.join(" "));
  const description = normalizeMemoryText(entry.description);
  const content = normalizeMemoryText(entry.content);

  let total = 0;
  let matchedWeight = 0;
  let totalWeight = 0;
  const matched: string[] = [];

  for (const token of tokens) {
    totalWeight += token.weight;
    let weight = 0;
    if (name.includes(token.text)) weight = Math.max(weight, FIELD_WEIGHTS.name);
    if (tags.includes(token.text)) weight = Math.max(weight, FIELD_WEIGHTS.tags);
    if (description.includes(token.text)) weight = Math.max(weight, FIELD_WEIGHTS.description);
    if (content.includes(token.text)) weight = Math.max(weight, FIELD_WEIGHTS.content);
    if (weight === 0) continue;
    matchedWeight += token.weight;
    matched.push(token.text);
    total += weight * token.weight;
  }

  if (total === 0) return { score: 0, coverage: 0, matched };

  const coverage = totalWeight > 0 ? matchedWeight / totalWeight : 0;
  let score = total * (0.35 + 0.65 * coverage);

  // A verbatim query is a much stronger signal than scattered token hits.
  if (normalizedQuery.length >= 2) {
    if (name.includes(normalizedQuery)) score += 30;
    else if (description.includes(normalizedQuery)) score += 14;
    else if (content.includes(normalizedQuery)) score += 8;
  }

  return { score: Math.round(score * 100) / 100, coverage, matched };
}

/** Centre the excerpt on the earliest matched token instead of the document head. */
export function buildMemorySnippet(
  content: string,
  matched: readonly string[],
  maxLength = 160,
): string {
  const text = content.replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (text.length <= maxLength) return text;

  const haystack = normalizeMemoryText(text);
  let index = -1;
  for (const token of matched) {
    const found = haystack.indexOf(token);
    if (found !== -1 && (index === -1 || found < index)) index = found;
  }
  if (index === -1) return `${text.slice(0, maxLength)}…`;

  const start = Math.max(0, index - Math.floor(maxLength / 3));
  const end = Math.min(text.length, start + maxLength);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
