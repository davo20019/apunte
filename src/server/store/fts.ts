export function toFtsQuery(q: string): string | null {
  const terms = q.trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return null;
  return terms
    .map((term, i) => {
      const escaped = `"${term.replace(/"/g, '""')}"`;
      return i === terms.length - 1 ? `${escaped}*` : escaped;
    })
    .join(" ");
}
