// Re-export surface for the generated legacy bundle (public/js/pure.js).
// scripts/build-legacy-pure.mjs bundles this file with esbuild; the footer
// exposes every export as a window/global function for the frozen vanilla UI
// and as module.exports for the node tests.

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
