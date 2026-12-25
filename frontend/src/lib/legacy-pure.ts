// Node test exports for scripts/build-legacy-pure.mjs. The app imports the source modules directly.

export {
  BLOCKED,
  isChineseText,
  PREFERRED_EN,
  PREFERRED_ZH,
  pickBrowserVoice,
  pitchToMultiplier,
  rateToMultiplier,
} from './browserVoice';
export {
  commonVersionLines,
  condenseContextDiff,
  contextTextSignature,
  diffContextLines,
  foldContextVersions,
  normalizeContextText,
} from './contextVersions';
export { pageUntilAnchor } from './jumpPaging';
export { escapeHtml, renderMarkdown, renderMarkdownHtml } from './markdown';
export { mergeSessionDetailPages, messageMergeKey } from './mergeDetail';
export {
  buildTraceTurns,
  clusterPrefillContent,
  detectPatch,
  diffLineSegments,
  extractEmbeddedPatch,
  firstInformativeLine,
  flattenSpans,
  formatBytes,
  formatCost,
  formatDurationCompact,
  getTextContent,
  parseTimestampMs,
  parseToolArguments,
  pickAutoPlatform,
} from './pure';
