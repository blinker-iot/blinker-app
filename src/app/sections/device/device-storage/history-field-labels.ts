// Both history pages can show several device fields with the same alias.
// Keep values untouched: only annotate labels, and only for keys in this view.
export function historyFieldLabeler(options: readonly { key: string; label: string }[]) {
  const first = new Map<string, string>();
  const duplicate = new Set<string>();
  for (const { key, label } of options) {
    if (!first.has(label)) first.set(label, key);
    else if (first.get(label) !== key) duplicate.add(label);
  }
  return (key: string, label: string) => duplicate.has(label) ? `${label}（${key}）` : label;
}

// Empty results have no row heading to show a long or disambiguated select label.
export function selectedHistoryField<T extends { key: string }>(options: readonly T[], key: string): T | undefined {
  return key ? options.find(field => field.key === key) : undefined;
}
