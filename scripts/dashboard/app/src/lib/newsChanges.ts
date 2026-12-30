export function newsChanges(
  fields: { flag: string }[],
  values: Record<string, string>,
  original: Record<string, string> | null
) {
  const changes: Record<string, string> = {};
  if (values.imageFile?.trim()) changes.imageFile = values.imageFile.trim();
  for (const { flag } of fields) {
    if (flag === 'image-url' && changes.imageFile) continue;
    const value = values[flag]?.trim() ?? '';
    if (!original || value !== (original[flag]?.trim() ?? '')) changes[flag] = value;
  }
  return changes;
}
