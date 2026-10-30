// Search tuning (spec §5.4), pure: builds a Postgres tsquery from what the shopper typed,
// dropping stop words and expanding each word with its synonyms. The last word matches as a
// prefix so "leath" finds "leather" while typing.

const tokenize = (s: string) =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

// tsquery operand: words joined with <-> so multi-word synonyms ("t shirt") match as a phrase
const operand = (phrase: string, prefix: boolean) => {
  const words = tokenize(phrase);
  if (!words.length) return null;
  return words.map((w, i) => (prefix && i === words.length - 1 ? `${w}:*` : w)).join(" <-> ");
};

export function buildTsQuery(query: string, synonymGroups: string[][], stopWords: string[]): string | null {
  const stop = new Set(stopWords.map((w) => w.toLowerCase()));
  const words = tokenize(query)
    .filter((w) => !stop.has(w))
    .slice(0, 10);
  if (!words.length) return null;
  const groups = synonymGroups.map((g) => g.map((t) => t.toLowerCase().trim()).filter(Boolean));
  return words
    .map((word, i) => {
      const last = i === words.length - 1;
      const alternatives = new Set<string>([operand(word, last)!]);
      for (const g of groups) {
        if (g.includes(word)) for (const term of g) if (term !== word) alternatives.add(operand(term, false) ?? word);
      }
      return alternatives.size > 1 ? `(${[...alternatives].join(" | ")})` : [...alternatives][0]!;
    })
    .join(" & ");
}
