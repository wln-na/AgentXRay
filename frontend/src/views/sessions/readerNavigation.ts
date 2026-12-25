/** Exact aliases only: a jump to q1 must never stop paging at q11. */
export function findReaderAnchor(root: Pick<Document, 'getElementById'>, messageId: string): HTMLElement | null {
  if (!messageId) return null;
  return (
    root.getElementById(`message-${messageId}`) ||
    root.getElementById(`tool-result-${messageId}`) ||
    root.getElementById(`row-${messageId}`)
  );
}
