export function nextPageCursor(
  current: string | undefined,
  next: string | undefined,
  itemCount: number,
  seen: Set<string>,
): string | undefined {
  if (!next || itemCount === 0 || next === current || seen.has(next)) return undefined;
  seen.add(next);
  return next;
}
