// GENERATED FILE — do not edit.
// Source of truth: frontend/src/lib/pure.ts + frontend/src/lib/markdown.ts.
// Regenerate with `node scripts/build-legacy-pure.mjs` (also runs in build:ui).
// Node: require('public/js/pure.js') returns the same functions (the test suite).
// Browser: functions also land on window.*, but no bundled UI loads this file
// anymore — the React app imports the TS sources and the legacy UI is retired.
var __axrPure = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __typeError = (msg) => {
    throw TypeError(msg);
  };
  var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
  var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);
  var __accessCheck = (obj, member, msg) => member.has(obj) || __typeError("Cannot " + msg);
  var __privateGet = (obj, member, getter) => (__accessCheck(obj, member, "read from private field"), getter ? getter.call(obj) : member.get(obj));
  var __privateAdd = (obj, member, value) => member.has(obj) ? __typeError("Cannot add the same private member more than once") : member instanceof WeakSet ? member.add(obj) : member.set(obj, value);
  var __privateSet = (obj, member, value, setter) => (__accessCheck(obj, member, "write to private field"), setter ? setter.call(obj, value) : member.set(obj, value), value);
  var __privateMethod = (obj, member, method) => (__accessCheck(obj, member, "access private method"), method);
  var __privateWrapper = (obj, member, setter, getter) => ({
    set _(value) {
      __privateSet(obj, member, value, setter);
    },
    get _() {
      return __privateGet(obj, member, getter);
    }
  });

  // frontend/src/lib/legacy-pure.ts
  var legacy_pure_exports = {};
  __export(legacy_pure_exports, {
    BLOCKED: () => BLOCKED,
    PREFERRED_EN: () => PREFERRED_EN,
    PREFERRED_ZH: () => PREFERRED_ZH,
    buildTraceTurns: () => buildTraceTurns,
    clusterPrefillContent: () => clusterPrefillContent,
    commonVersionLines: () => commonVersionLines,
    condenseContextDiff: () => condenseContextDiff,
    contextTextSignature: () => contextTextSignature,
    detectPatch: () => detectPatch,
    diffContextLines: () => diffContextLines,
    diffLineSegments: () => diffLineSegments,
    escapeHtml: () => escapeHtml,
    extractEmbeddedPatch: () => extractEmbeddedPatch,
    firstInformativeLine: () => firstInformativeLine,
    flattenSpans: () => flattenSpans,
    foldContextVersions: () => foldContextVersions,
    formatBytes: () => formatBytes,
    formatCost: () => formatCost,
    formatDurationCompact: () => formatDurationCompact,
    getTextContent: () => getTextContent,
    isChineseText: () => isChineseText,
    mergeSessionDetailPages: () => mergeSessionDetailPages,
    messageMergeKey: () => messageMergeKey,
    normalizeContextText: () => normalizeContextText,
    pageUntilAnchor: () => pageUntilAnchor,
    parseTimestampMs: () => parseTimestampMs,
    parseToolArguments: () => parseToolArguments,
    pickAutoPlatform: () => pickAutoPlatform,
    pickBrowserVoice: () => pickBrowserVoice,
    pitchToMultiplier: () => pitchToMultiplier,
    rateToMultiplier: () => rateToMultiplier,
    renderMarkdown: () => renderMarkdown,
    renderMarkdownHtml: () => renderMarkdownHtml
  });

  // frontend/src/lib/browserVoice.ts
  var PREFERRED_ZH = ["sandy", "flo", "shelley", "eddy"];
  var BLOCKED = ["tingting", "meijia"];
  var PREFERRED_EN = ["samantha", "ava", "allison", "karen", "daniel", "moira", "alex"];
  var CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
  function isChineseText(text) {
    return CJK_RE.test(text);
  }
  function normalizeLang(lang) {
    return (lang || "").replace(/_/g, "-").toLowerCase();
  }
  function nameKey(name) {
    return (name || "").split("(")[0].trim().toLowerCase();
  }
  function isBlocked(voice) {
    const key = nameKey(voice.name);
    return BLOCKED.some((blocked) => key === blocked || key.startsWith(`${blocked} `));
  }
  function pickBrowserVoice(voices, text) {
    if (!voices || voices.length === 0) return null;
    const chinese = isChineseText(text);
    const wanted = chinese ? "zh" : "en";
    const usable = voices.filter((voice) => !isBlocked(voice));
    const sameFamily = usable.filter((voice) => normalizeLang(voice.lang).startsWith(wanted));
    if (sameFamily.length === 0) return null;
    const preferred = chinese ? PREFERRED_ZH : PREFERRED_EN;
    for (const want of preferred) {
      const hit = sameFamily.find((voice) => nameKey(voice.name) === want);
      if (hit) return hit;
      const partial = sameFamily.find((voice) => nameKey(voice.name).startsWith(want));
      if (partial) return partial;
    }
    const local = sameFamily.find((voice) => voice.localService);
    return local ?? sameFamily[0] ?? null;
  }
  function rateToMultiplier(rate) {
    const match = /^([+-]?\d{1,3})%$/.exec((rate || "").trim());
    if (!match) return 1;
    const pct = Number(match[1]);
    if (!Number.isFinite(pct)) return 1;
    return Math.min(2, Math.max(0.5, 1 + pct / 100));
  }
  function pitchToMultiplier(pitch) {
    const match = /^([+-]?\d{1,3})Hz$/.exec((pitch || "").trim());
    if (!match) return 1;
    const hz = Number(match[1]);
    if (!Number.isFinite(hz)) return 1;
    return Math.min(2, Math.max(0.5, 1 + hz / 200));
  }

  // frontend/src/lib/contextVersions.ts
  var MAX_DIFF_LINES = 400;
  var MAX_DIFF_CELLS = 25e4;
  function normalizeContextText(text) {
    return String(text ?? "").replace(/\r\n?/g, "\n").split("\n").map((line) => line.replace(/[ \t]+$/, "")).join("\n").trim();
  }
  function splitLines(text) {
    if (!text) return [];
    return text.split("\n");
  }
  function hashText(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return hash.toString(16);
  }
  function contextTextSignature(text) {
    return `${text.length}:${hashText(text)}`;
  }
  function coarseDiff(prevLines, nextLines) {
    const out = [];
    for (const text of prevLines) out.push({ type: "del", text });
    for (const text of nextLines) out.push({ type: "add", text });
    return out;
  }
  function diffContextLines(prevText, nextText) {
    const prev = splitLines(prevText);
    const next = splitLines(nextText);
    if (prev.length > MAX_DIFF_LINES || next.length > MAX_DIFF_LINES) return coarseDiff(prev, next);
    let start = 0;
    while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
    let endPrev = prev.length - 1;
    let endNext = next.length - 1;
    while (endPrev >= start && endNext >= start && prev[endPrev] === next[endNext]) {
      endPrev--;
      endNext--;
    }
    const midPrev = prev.slice(start, endPrev + 1);
    const midNext = next.slice(start, endNext + 1);
    const out = prev.slice(0, start).map((text) => ({ type: "same", text }));
    if (midPrev.length === 0 || midNext.length === 0 || midPrev.length * midNext.length > MAX_DIFF_CELLS) {
      out.push(...coarseDiff(midPrev, midNext));
    } else {
      const rows = midPrev.length + 1;
      const cols = midNext.length + 1;
      const lcs = [];
      for (let i2 = 0; i2 < rows; i2++) lcs.push(new Uint16Array(cols));
      for (let i2 = midPrev.length - 1; i2 >= 0; i2--) {
        for (let j3 = midNext.length - 1; j3 >= 0; j3--) {
          lcs[i2][j3] = midPrev[i2] === midNext[j3] ? lcs[i2 + 1][j3 + 1] + 1 : Math.max(lcs[i2 + 1][j3], lcs[i2][j3 + 1]);
        }
      }
      let i = 0;
      let j2 = 0;
      while (i < midPrev.length && j2 < midNext.length) {
        if (midPrev[i] === midNext[j2]) {
          out.push({ type: "same", text: midPrev[i] });
          i++;
          j2++;
        } else if (lcs[i + 1][j2] >= lcs[i][j2 + 1]) {
          out.push({ type: "del", text: midPrev[i] });
          i++;
        } else {
          out.push({ type: "add", text: midNext[j2] });
          j2++;
        }
      }
      while (i < midPrev.length) out.push({ type: "del", text: midPrev[i++] });
      while (j2 < midNext.length) out.push({ type: "add", text: midNext[j2++] });
    }
    out.push(...prev.slice(endPrev + 1).map((text) => ({ type: "same", text })));
    return out;
  }
  function condenseContextDiff(diff, context = 2) {
    const keep = /* @__PURE__ */ new Set();
    diff.forEach((line, i2) => {
      if (line.type === "same") return;
      for (let offset = -context; offset <= context; offset++) {
        const target = i2 + offset;
        if (target >= 0 && target < diff.length) keep.add(target);
      }
    });
    const rows = [];
    let i = 0;
    while (i < diff.length) {
      if (keep.has(i)) {
        rows.push(diff[i]);
        i++;
        continue;
      }
      let j2 = i;
      while (j2 < diff.length && !keep.has(j2)) j2++;
      rows.push({ type: "gap", text: "", skipped: j2 - i });
      i = j2;
    }
    return rows;
  }
  function commonVersionLines(texts) {
    if (texts.length === 0) return [];
    const perText = texts.map((text) => {
      const counts = /* @__PURE__ */ new Map();
      for (const line of splitLines(text)) counts.set(line, (counts.get(line) ?? 0) + 1);
      return counts;
    });
    const out = [];
    const used = /* @__PURE__ */ new Map();
    for (const line of splitLines(texts[0])) {
      const seen = (used.get(line) ?? 0) + 1;
      used.set(line, seen);
      let min = Number.POSITIVE_INFINITY;
      for (const counts of perText) min = Math.min(min, counts.get(line) ?? 0);
      if (seen <= min && line.trim()) out.push(line);
    }
    return out;
  }
  function finalizeVersion(version) {
    const added = version.diff?.filter((line) => line.type === "add").length ?? 0;
    const removed = version.diff?.filter((line) => line.type === "del").length ?? 0;
    return { ...version, addedLines: added, removedLines: removed };
  }
  function foldContextVersions(records) {
    const order = [];
    const byKind = /* @__PURE__ */ new Map();
    for (const record of records) {
      const kind = record.kind || "unknown";
      const list = byKind.get(kind);
      if (list) {
        list.push(record);
      } else {
        byKind.set(kind, [record]);
        order.push(kind);
      }
    }
    const groups = order.map((kind) => {
      const list = byKind.get(kind) ?? [];
      const versions = [];
      for (const record of list) {
        const text = normalizeContextText(record.text);
        const last = versions[versions.length - 1];
        if (last && last.text === text) {
          last.occurrences += 1;
          if (record.timestampMs !== null) last.lastTs = record.timestampMs;
          continue;
        }
        const earlier = versions.find((candidate) => candidate.text === text);
        versions.push(
          finalizeVersion({
            index: versions.length + 1,
            text,
            occurrences: 1,
            firstTs: record.timestampMs,
            lastTs: record.timestampMs,
            addedLines: 0,
            removedLines: 0,
            diff: last ? diffContextLines(last.text, text) : null,
            repeatOf: earlier ? earlier.index : null
          })
        );
      }
      const commonLines = versions.length > 1 ? commonVersionLines(versions.map((v) => v.text)) : [];
      return {
        kind,
        records: list.length,
        versions,
        commonLines,
        changedVersions: versions.filter((v) => v.addedLines + v.removedLines > 0).length
      };
    });
    return {
      groups,
      totalRecords: records.length,
      totalVersions: groups.reduce((sum, group) => sum + group.versions.length, 0)
    };
  }

  // frontend/src/lib/jumpPaging.ts
  var DEFAULT_MAX_STEPS = 80;
  var DEFAULT_PAGE_SIZE = 200;
  var defaultWaitFor = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
  async function pageUntilAnchor(deps) {
    const { msgId, isStale, hasAnchor, readCache, loadOlder } = deps;
    const maxSteps = deps.maxSteps ?? DEFAULT_MAX_STEPS;
    const pageSize = deps.pageSize ?? DEFAULT_PAGE_SIZE;
    const waitFor = deps.waitFor ?? defaultWaitFor;
    for (let step = 0; step < maxSteps; step += 1) {
      if (hasAnchor()) return "anchored";
      if (isStale()) return "stale";
      const cache = readCache();
      if (!cache) {
        await waitFor(64);
        continue;
      }
      if (cache.hasMessage(msgId)) return "anchored";
      if (!cache.hasMoreBefore()) return "exhausted";
      const appended = await loadOlder(pageSize);
      if (appended === 0) return "exhausted";
      await waitFor(0);
    }
    return hasAnchor() ? "anchored" : "exhausted";
  }

  // frontend/node_modules/marked/lib/marked.esm.js
  function ne() {
    return { async: false, breaks: false, extensions: null, gfm: true, hooks: null, pedantic: false, renderer: null, silent: false, tokenizer: null, walkTokens: null };
  }
  var E = ne();
  function Se(a2) {
    E = a2;
  }
  var J = { exec: () => null };
  function V(a2) {
    let e = [];
    return (t) => {
      let n = Math.max(0, Math.min(3, t - 1)), r = e[n];
      return r || (r = a2(n), e[n] = r), r;
    };
  }
  function g(a2, e = "") {
    let t = typeof a2 == "string" ? a2 : a2.source, n = { replace: (r, s) => {
      let i = typeof s == "string" ? s : s.source;
      return i = i.replace(O.caret, "$1"), t = t.replace(r, i), n;
    }, getRegex: () => new RegExp(t, e) };
    return n;
  }
  var _e = ((a2 = "") => {
    try {
      return !!new RegExp("(?<=1)(?<!1)" + a2);
    } catch {
      return false;
    }
  })();
  var Ve = "^ *([^\\n ].*)\\n {0,3}((?:\\| *)?:?-+:? *(?:\\| *:?-+:? *)*(?:\\| *)?)";
  var O = { codeRemoveIndent: /^(?: {0,3}\t| {1,4})/gm, listInterruptsParagraph: /^ {0,3}(?:[*+-]|0{0,8}1[.)])[ \t]+[^ \t\n]/, indentCodeCompensation: /^( {1,3})(?:`{3}|~{3})/, beginningSpace: /^[ \t]{1,3}/, endingHash: /#$/, startingSpaceChar: /^ /, endingSpaceChar: / $/, endingSpaceTabChar: /[ \t]$/, nonSpaceChar: /[^ ]/, newLineCharGlobal: /\n/g, tabCharGlobal: /\t/g, leadingSpaceTab: /^[ \t]+/, leadingSpaceTabGlobal: /^[ \t]+/gm, multipleSpaceGlobal: /\s+/g, multipleSpaceTabGlobal: /[ \t\r\n]+/g, blankLine: /^[ \t]*$/, doubleBlankLine: /\n[ \t]*\n[ \t]*$/, textIndentedContinuation: /^(?:\n(?: {4}| {0,3}\t)[ \t]*[^ \t\n][^\n]*)+/, blockquoteStart: /^ {0,3}>/, blockquoteSetextReplace: /\n {0,3}((?:=+|-+)[ \t]*)(?=\n|$)/g, blockquoteSetextReplace2: /^ {0,3}>[ \t]?/gm, blockquoteMarkerWhitespace: /^( {0,3}>)(\t[ \t]*)/gm, blockquoteFenceOpen: /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/, blockquoteFenceClose: /^ {0,3}(`{3,}|~{3,})[ \t]*$/, blockquoteListItemStart: /^ {0,3}(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)/, nestedBlockMarker: /^ {0,3}(?:(?:[*+-]|\d{1,9}[.)])(?: |$)|> ?)/, listSetextUnderline: /^ {0,3}(?:=+|-+)[ \t]*$/, setextContinuationIndent: /\n[ \t]+/g, listReplaceNesting: /^ {1,4}(?=( {4})*[^ ])/g, listIsTask: /^\[[ xX]\][ \t]+\S/, listReplaceTask: /^\[[ xX]\][ \t]+/, listTaskCheckbox: /\[[ xX]\]/, anyLine: /\n.*\n/, hrefBrackets: /^<(.*)>$/, tableHeader: new RegExp(Ve + "(?:\\n|$)"), tableDelimiter: /[:|]/, tableContent: /[^ \t\r\n]/, tableAlignChars: /^\||\| *$/g, tableRowBlankLine: /\n[ \t]*$/, tableAlignRight: /^ *-+: *$/, tableAlignCenter: /^ *:-+: *$/, tableAlignLeft: /^ *:-+ *$/, startATag: /^<a /i, endATag: /^<\/a>/i, startPreScriptTag: /^<(pre|code|kbd|script)(\s|>)/i, endPreScriptTag: /^<\/(pre|code|kbd|script)(\s|>)/i, startAngleBracket: /^</, endAngleBracket: />$/, pedanticHrefTitle: /^([^'"]*[^\s])\s+(['"])(.*)\2/, unicodeAlphaNumeric: /[\p{L}\p{N}]/u, numericCharacterReference: /&#(?:(\d{1,7})|[Xx]([A-Fa-f0-9]{1,6}));/, numericCharacterReferenceOrAmpersand: /&#(?:(\d{1,7})|[Xx]([A-Fa-f0-9]{1,6}));|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/g, escapeTest: /[&<>"']/, escapeReplace: /[&<>"']/g, escapeTestNoEncode: /[<>"']|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/, escapeReplaceNoEncode: /[<>"']|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/g, caret: /(^|[^\[])\^/g, percentDecode: /%25/g, findPipe: /\|/g, splitPipe: / \|/, slashPipe: /\\\|/g, carriageReturn: /\r\n|\r/g, spaceLine: /^ +$/gm, notSpaceStart: /^\S*/, endingNewline: /\n$/, listItemRegex: (a2) => new RegExp(`^( {0,3}${a2})((?:[	 ][^\\n]*)?(?:\\n|$))`), nextBulletRegex: V((a2) => new RegExp(`^ {0,${a2}}(?:[*+-]|\\d{1,9}[.)])((?:[ 	][^\\n]*)?(?:\\n|$))`)), hrRegex: V((a2) => new RegExp(`^ {0,${a2}}((?:-[ 	]*){3,}|(?:_[ 	]*){3,}|(?:\\*[ 	]*){3,})(?:\\n+|$)`)), fencesBeginRegex: V((a2) => new RegExp(`^ {0,${a2}}(?:\`{3,}(?=[^\`\\n]*(?:\\n|$))|~~~)`)), headingBeginRegex: V((a2) => new RegExp(`^ {0,${a2}}#{1,6}(?:[ \\t\\n]|$)`)), pedanticHeadingBeginRegex: V((a2) => new RegExp(`^ {0,${a2}}#`)), htmlBeginRegex: V((a2) => new RegExp(`^ {0,${a2}}(?:</?(?:${$e})(?:[ \\t]+|\\n|$|/?>)|<(?:(?:script|pre|style|textarea)(?:[\\s>]|$)|!--)|<\\?|<![A-Za-z]|<!\\[CDATA\\[)`, "i")), blockquoteBeginRegex: V((a2) => new RegExp(`^ {0,${a2}}>`)), nestedContainerMarkers: /^(?: {0,3}(?:(?:[*+-]|\d{1,9}[.)])[ \t]+|>[ \t]?))+/, listTextInterrupt: /^(?:[><]|#{1,6}(?:[ \t]|$)|```|~~~|(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)|(?:=+|-+)[ \t]*$|(?:[-*_][ \t]*){3,}$)|\|/ };
  var Tt = /^(?:[ \t]*(?:\n|$))+/;
  var wt = /^((?: {4}| {0,3}\t)[^\n]+(?:\n(?:[ \t]*(?:\n|$))*)?)+/;
  var Pt = /^ {0,3}(`{3,}(?=[^`\n]*(?:\n|$))|~{3,})([^\n]*)(?:\n|$)(?:|([\s\S]*?)(?:\n|$))(?: {0,3}(?:(?=`)\1`*|(?=~)\1~*)[ \t]*(?=\n|$)|$)/;
  var ce = /^ {0,3}((?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)/;
  var yt = /^ {0,3}(#{1,6})(?=[ \t\n]|$)(.*)(?:\n+|$)/;
  var he = / {0,3}#{1,6}(?:[ \t\n]|$)/;
  var Ce = / {0,3}(?:[*+-]|\d{1,9}[.)])/;
  var $e = "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
  var de = g(" {0,3}(?:</?(?:tag)(?:[ \\t]+|\\n|/?>)|<(?:(?:script|pre|style|textarea)(?:[\\s>]|$)|!--)|<\\?|<![A-Za-z]|<!\\[CDATA\\[)").replace("tag", $e).getRegex();
  var Je = /^(?!bull |blockCode|fences|blockquote|heading|html|table)((?:.|\n(?![ \t]*\n|listInterrupt|fences|blockquote|heading|hr|html|table))+?)\n {0,3}(=+|-+)[ \t]*(?:\n+|$)/;
  var Ye = (a2, e = O.listInterruptsParagraph) => g(Je).replace("listInterrupt", e).replace(/bull/g, Ce).replace(/blockCode/g, /(?: {4}| {0,3}\t)/).replace(/fences/g, / {0,3}(?:`{3,}(?=[^`\n]*(?:\n|$))|~{3,})/).replace(/blockquote/g, / {0,3}>/).replace(/heading/g, a2).replace(/hr/g, / {0,3}(?:(?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)/).replace(/\|table/g, "").replace(/html/g, de).getRegex();
  var Qe = Ye(he);
  var Ue = g(Je).replace("listInterrupt", O.listInterruptsParagraph).replace(/bull/g, Ce).replace(/blockCode/g, /(?: {4}| {0,3}\t)/).replace(/fences/g, / {0,3}(?:`{3,}(?=[^`\n]*(?:\n|$))|~{3,})/).replace(/blockquote/g, / {0,3}>/).replace(/heading/g, he).replace(/hr/g, / {0,3}(?:(?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)/).replace(/table/g, / {0,3}\|?(?:[:\- ]*\|)+[\:\- ]*\n/).replace(/html/g, de).getRegex();
  var Le = /^([^\n]+(?:\n(?!hr|heading|lheading|blockquote|fences|list|html|table|[ \t]+\n)[^\n]+)*)/;
  var St = /^[^\n]+/;
  var Ae = /(?!\s*\])(?:\\[\s\S]|[^\[\]\\\n]|\n(?![ \t]*\n))+/;
  var _t = g(/^ {0,3}\[(label)\]: *(?:\n[ \t]*)?([^<\s][^\s]*|<(?:\\.|[^\n<>\\])*>)(?:(?: +(?:\n[ \t]*)?| *\n[ \t]*)(title))? *(?:\n+|$)/).replace("label", Ae).replace("title", /(?:"(?:\\[^\n]|\\(?=\n)|[^"\\\n]|\n(?![ \t]*\n))*"|'(?:\\[^\n]|\\(?=\n)|[^'\\\n]|\n(?![ \t]*\n))*'|\((?:\\[^\n]|\\(?=\n)|[^()\\\n]|\n(?![ \t]*\n))*\))/).getRegex();
  var It = g(/^(bull)([ \t][^\n]*?)?(?:\n|$)/).replace(/bull/g, Ce).getRegex();
  var Ee = /<!--(?:-?>|[\s\S]*?(?:-->|$))/;
  var Ct = g("^ {0,3}(?:<(script|pre|style|textarea)(?:[\\s>]|$)[\\s\\S]*?(?:</(?:script|pre|style|textarea)>[^\\n]*\\n*|$)|comment[^\\n]*(\\n+|$)|<(?=\\?)[\\s\\S]*?(?:\\?>[^\\n]*\\n*|$)|<![A-Z][\\s\\S]*?(?:>[^\\n]*\\n*|$)|<!\\[CDATA\\[[\\s\\S]*?(?:\\]\\]>[^\\n]*\\n*|$)|</?(tag)(?:[ \\t]+|\\n|/?>|$)[\\s\\S]*?(?:(?:\\n[ 	]*)+\\n|$)|<(?!(?:script|pre|style|textarea)(?![a-z0-9-]))([a-z][a-z0-9-]*)(?:attribute)*?[ \\t]*/?>(?=[ \\t]*(?:\\n|$))[\\s\\S]*?(?:(?:\\n[ 	]*)+\\n|$)|</[a-z][a-z0-9-]*[ \\t]*>(?=[ \\t]*(?:\\n|$))[\\s\\S]*?(?:(?:\\n[ 	]*)+\\n|$))", "i").replace("comment", Ee).replace("tag", $e).replace("attribute", /[ \t]+[a-zA-Z:_][\w.:-]*(?:[ \t]*=[ \t]*"[^"\n]*"|[ \t]*=[ \t]*'[^'\n]*'|[ \t]*=[ \t]*[^\s"'=<>`]+)?/).getRegex();
  var ze = (a2, e = he) => g(Le).replace("hr", ce).replace("heading", e).replace("|lheading", "").replace("|table", "").replace("blockquote", " {0,3}>").replace("fences", " {0,3}(?:`{3,}(?=[^`\\n]*(?:\\n|$))|~~~)[^\\n]*(?:\\n|$)").replace("list", a2).replace("html", de).getRegex();
  var $t = ze(O.listInterruptsParagraph);
  var Me = / {0,3}(?:[*+-]|\d{1,9}[.)])(?:[ \t]|\n|$)/;
  var Lt = ze(Me);
  var Ke = / {0,3}> ?(?:(?!blank)(paragraph)|[^\n]*)(?:\n|$)/;
  var et = (a2) => g(/^(first)(?:next)*/).replace("first", g(Ke).replace("blank", /[ \t]*(?:\n|$)| {4}/).getRegex()).replace("next", g(Ke).replace("blank", /[ \t]*(?:\n|$)/).getRegex()).replace(/paragraph/g, a2).getRegex();
  var At = et(Lt);
  var Be = { blockquote: At, code: wt, def: _t, fences: Pt, heading: yt, hr: ce, html: Ct, lheading: Qe, lheadingAfterDef: g(Qe).replace("(?: {4}| {0,3}\\t)|", "").getRegex(), list: It, newline: Tt, paragraph: $t, table: J, text: St };
  var Et = g(Ve + "(?:\\n((?:(?! *\\n|hr|heading|blockquote|code|fences|list|html).*(?:\\n|$))*)\\n*|$)").replace("hr", ce).replace("heading", he).replace("blockquote", " {0,3}>").replace("code", "(?: {4}| {0,3}	)[^\\n]").replace("fences", " {0,3}(?:`{3,}(?=[^`\\n]*(?:\\n|$))|~~~)[^\\n]*(?:\\n|$)").replace("list", Me).replace("html", de).getRegex();
  var zt = { ...Be, lheading: Ue, lheadingAfterDef: g(Ue).replace("(?: {4}| {0,3}\\t)|", "").getRegex(), table: Et, paragraph: g(Le).replace("hr", ce).replace("heading", he).replace("|lheading", "").replace("table", O.tableHeader).replace("blockquote", " {0,3}>").replace("fences", " {0,3}(?:`{3,}(?=[^`\\n]*(?:\\n|$))|~~~)[^\\n]*(?:\\n|$)").replace("list", O.listInterruptsParagraph).replace("html", de).getRegex() };
  var tt = / {0,3}#{1,6}(?:\s|$)/;
  var Mt = Ye(tt, /bull /);
  var Bt = { ...Be, blockquote: et(ze(Me, tt)), html: g(`^ *(?:comment(?: *\\n|\\s*$)|<(tag)[\\s\\S]+?</\\1>(?: *\\n{2,}|\\s*$)|<tag(?:"[^"]*"|'[^']*'|\\s[^'"/>\\s]*)*?/?>(?: *\\n{2,}|\\s*$))`).replace("comment", Ee).replace(/tag/g, "(?!(?:a|em|strong|small|s|cite|q|dfn|abbr|data|time|code|var|samp|kbd|sub|sup|i|b|u|mark|ruby|rt|rp|bdi|bdo|span|br|wbr|ins|del|img)\\b)\\w+(?!:|[^\\w\\s@]*@)\\b").getRegex(), def: /^ *\[([^\]]+)\]: *<?([^\s>]+)>?(?: +(["(][^\n]+[")]))? *(?:\n+|$)/, heading: /^(#{1,6})(.*)(?:\n+|$)/, fences: J, lheading: /^(.+?)\n {0,3}(=+|-+) *(?:\n+|$)/, paragraph: g(Le).replace("hr", ce).replace("heading", ` *#{1,6} *[^
]`).replace("|table", "").replace("blockquote", " {0,3}>").replace("|fences", "").replace("|list", "").replace("|html", "").replace("lheading", Mt).getRegex() };
  var Dt = /^\\([!"#$%&'()*+,\-./:;<=>?@\[\]\\^_`{|}~])/;
  var qt = /^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/;
  var nt = /^( {2,}|\\)\n(?!\s*$)[ \t]*/;
  var Ht = /^(`+|[^`])(?:(?= {2,}\n)|[\s\S]*?(?:(?=[\\<!\[`*_]|\b_|$)|[^ ](?= {2,}\n)))/;
  var W = /[\p{P}\p{S}]/u;
  var re = /[\s\p{P}\p{S}]/u;
  var se = /[^\s\p{P}\p{S}]/u;
  var jt = g(/^((?![*_])punctSpace)/, "u").replace(/punctSpace/g, re).getRegex();
  var Nt = /[\p{Pi}\p{Ps}"']/u;
  var rt = /(?!~)[\p{P}\p{S}]/u;
  var Zt = /(?!~)[\s\p{P}\p{S}]/u;
  var vt = /(?:[^\s\p{P}\p{S}]|~)/u;
  var Wt = g(/link|precode-code|html/, "g").replace("link", /\[(?:[^\[\]`]|(?<a>`+)[^`]+\k<a>(?!`))*?\]\((?:\\[\s\S]|[^\\\(\)]|\((?:\\[\s\S]|[^\\\(\)])*\))*\)/).replace("precode-", _e ? "(?<!`)()" : "(^^|[^`])").replace("code", /(?<b>`+)[^`]+\k<b>(?!`)/).replace("html", /<(?! )(?:[^<>]*?>|(?=[^<>]*<))/).getRegex();
  var st = /^(?:\*+(?:((?!\*)punct)|([^\s*]))?)|^_+(?:((?!_)punct)|([^\s_]))?/;
  var Ft = g(st, "u").replace(/punct/g, W).getRegex();
  var Gt = g(st, "u").replace(/punct/g, rt).getRegex();
  var Qt = /^(?:\*+(?:((?!\*)(?!openQuote)punct)|([^\s*]))?)|^_+(?:((?!_)(?!openQuote)punct)|([^\s_]))?/;
  var Ut = g(Qt, "u").replace(/openQuote/g, Nt).replace(/punct/g, W).getRegex();
  var it = "^[^_*]*?__[^_*]*?\\*[^_*]*?(?=__)|[^*]+(?=[^*])|(?!\\*)punct(\\*+)(?=[\\s]|$)|notPunctSpace(\\*+)(?!\\*)(?=punctSpace|$)|(?!\\*)punctSpace(\\*+)(?=notPunctSpace)|[\\s](\\*+)(?!\\*)(?=punct)|(?!\\*)punct(\\*+)(?!\\*)(?=punct)|notPunctSpace(\\*+)(?=notPunctSpace)";
  var Kt = g(it, "gu").replace(/notPunctSpace/g, se).replace(/punctSpace/g, re).replace(/punct/g, W).getRegex();
  var Xt = g(it, "gu").replace(/\(\?=\[\\s\]\|\$\)/g, "(?=~*(?:[\\s]|$))").replace(/\(\?=punctSpace\|\$\)/g, "(?=~*(?:punctSpace|$))").replace(/\(\?=notPunctSpace\)/g, `(?=~*${se.source})`).replace(/\(\?=punct\)/g, "(?=~*punct)").replace(/notPunctSpace/g, vt).replace(/punctSpace/g, Zt).replace(/punct/g, rt).getRegex();
  var Vt = "^[^_*]*?__[^_*]*?\\*[^_*]*?(?=__)|[^*]+(?=[^*])|(?!\\*)punct(\\*+)(?=[\\s]|$)|notPunctSpace(\\*+)(?!\\*)(?=punctSpace|$)|(?!\\*)[\\s](\\*+)(?=notPunctSpace)|[\\s](\\*+)(?!\\*)(?=punct)|(?!\\*)punct(\\*+)(?!\\*)(?=punct)|(?:(?!\\*)punct|notPunctSpace)(\\*+)(?!\\*)(?=notPunctSpace)";
  var Jt = g(Vt, "gu").replace(/notPunctSpace/g, se).replace(/punctSpace/g, re).replace(/punct/g, W).getRegex();
  var Yt = g("^[^_*]*?\\*\\*[^_*]*?_[^_*]*?(?=\\*\\*)|[^_]+(?=[^_])|(?!_)punct(_+)(?=[\\s]|$)|notPunctSpace(_+)(?!_)(?=punctSpace|$)|(?!_)punctSpace(_+)(?=notPunctSpace)|[\\s](_+)(?!_)(?=punct)|(?!_)punct(_+)(?!_)(?=punct)", "gu").replace(/notPunctSpace/g, se).replace(/punctSpace/g, re).replace(/punct/g, W).getRegex();
  var en = "^[^_*]*?\\*\\*[^_*]*?_[^_*]*?(?=\\*\\*)|[^_]+(?=[^_])|(?!_)punct(_+)(?=[\\s]|$)|notPunctSpace(_+)(?!_)(?=punctSpace|$)|(?!_)[\\s](_+)(?=notPunctSpace)|[\\s](_+)(?!_)(?=punct)|(?!_)punct(_+)(?!_)(?=punct)|(?:(?!_)punct|notPunctSpace)(_+)(?!_)(?=notPunctSpace)";
  var tn = g(en, "gu").replace(/notPunctSpace/g, se).replace(/punctSpace/g, re).replace(/punct/g, W).getRegex();
  var nn = g(/^~~?(?:((?!~)punct)|[^\s~])/, "u").replace(/punct/g, W).getRegex();
  var rn = "^[^~]+(?=[^~])|(?!~)punct(~~?)(?=[\\s]|$)|notPunctSpace(~~?)(?!~)(?=punctSpace|$)|(?!~)punctSpace(~~?)(?=notPunctSpace)|[\\s](~~?)(?!~)(?=punct)|(?!~)punct(~~?)(?!~)(?=punct)|notPunctSpace(~~?)(?=notPunctSpace)";
  var sn = g(rn, "gu").replace(/notPunctSpace/g, se).replace(/punctSpace/g, re).replace(/punct/g, W).getRegex();
  var on = /\\([!"#$%&'()*+,\-./:;<=>?@\[\]\\^_`{|}~])/g;
  var an = g(/(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)|`+|\\(punct)/, "gu").replace(/punct/g, W).getRegex();
  var ln = g(/^<(scheme:[^ \x00-\x1f<>]*|email)>/).replace("scheme", /[a-zA-Z][a-zA-Z0-9+.-]{1,31}/).replace("email", /[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+(@)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+(?![-_])/).getRegex();
  var un = g(Ee).replace("(?:-->|$)", "-->").getRegex();
  var pn = g("^comment|^</[a-zA-Z][a-zA-Z0-9-]*\\s*>|^<[a-zA-Z][a-zA-Z0-9-]*(?:attribute)*?\\s*/?>|^<\\?[\\s\\S]*?\\?>|^<![a-zA-Z]+\\s[\\s\\S]*?>|^<!\\[CDATA\\[[\\s\\S]*?\\]\\]>").replace("comment", un).replace("attribute", /\s+[a-zA-Z:_][\w.:-]*(?:\s*=\s*"[^"]*"|\s*=\s*'[^']*'|\s*=\s*[^\s"'=<>`]+)?/).getRegex();
  var ot = /\[(?:\\[\s\S]|[^\[\]\\])*\]/;
  var ke = g(/(?:\[(?:brackets|\\[\s\S]|[^\[\]\\])*\]|\\[\s\S]|`+(?!`)[^`]*?`+(?!`)|``+(?=\])|[^\[\]\\`])*?/).replace("brackets", ot).getRegex();
  var xe = /\\[^ \t\n\x00-\x1f]|\\(?=[ \t\n])|[^ \t\n\x00-\x1f\\()]/;
  var cn = g(/\((?:char)*\)/).replace("char", xe).getRegex();
  var hn = g(/\((?:char|p1)*\)/).replace("char", xe).replace("p1", cn).getRegex();
  var dn = g(/\((?:char|p2)*\)/).replace("char", xe).replace("p2", hn).getRegex();
  var gn = g(/(?!<)(?:char|p3)+/).replace("char", xe).replace("p3", dn).getRegex();
  var fn = g(/^!?\[(label)\]\([ \t\n]*(href)(?:(?:[ \t]+(?:\n[ \t]*)?|\n[ \t]*)(title))?[ \t\n]*\)/).replace("label", ke).replace("href", g(/<(?:\\.|[^\n<>\\])*>|bareHref|(?=\))/).replace("bareHref", gn).getRegex()).replace("title", /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\((?:\\[\s\S]|[^()\\])*\)/).getRegex();
  var kn = g(/^!?\[(label)\]\[(ref)\]/).replace("label", ke).replace("ref", Ae).getRegex();
  var xn = g(/^!?\[(ref)\](?:\[\])?/).replace("ref", Ae).getRegex();
  var Xe = /(?!\s*\])(?:\\[\s\S]|[^\[\]\\]){1,999}/;
  var mn = g(/(?:[^\[\]\\`]*(?:\[(?:brackets|\\[\s\S]|[^\[\]\\])*\]|\\[\s\S]|`+(?!`)[^`]*?`+(?!`)|``+(?=\]))){0,999}?[^\[\]\\`]*?/).replace("brackets", ot).getRegex();
  var bn = g("reflink|nolink(?!\\()", "g").replace("reflink", g(/^!?\[(label)\]\[(ref)\]/).replace("label", mn).replace("ref", Xe).getRegex()).replace("nolink", g(/^!?\[(ref)\](?:\[\])?/).replace("ref", Xe).getRegex()).getRegex();
  var De = /[hH][tT][tT][pP][sS]?|[fF][tT][pP]/;
  var at = /[a-zA-Z0-9-_]+(?:\.[a-zA-Z0-9-_]*[a-zA-Z0-9])+(?![\w-])/;
  var lt = g(/[A-Za-z0-9._+-]+@domain/).replace("domain", at).getRegex();
  var Rn = g(/(?:mailto:email|xmpp:email(?:\/[A-Za-z0-9@.]+)?)/).replace(/email/g, lt).getRegex();
  var qe = { _backpedal: J, anyPunctuation: on, anyPunctuationOutsideCode: an, autolink: ln, blockSkip: Wt, br: nt, code: qt, del: J, delLDelim: J, delRDelim: J, emStrongLDelim: Ft, emStrongRDelimAst: Kt, emStrongRDelimUnd: Yt, escape: Dt, link: fn, nolink: xn, punctuation: jt, reflink: kn, reflinkSearch: bn, tag: pn, text: Ht, url: J };
  var On = { ...qe, emStrongLDelim: Ut, emStrongRDelimAst: Jt, emStrongRDelimUnd: tn, link: g(/^!?\[(label)\]\((.*?)\)/).replace("label", ke).getRegex(), reflink: g(/^!?\[(label)\]\s*\[([^\]]*)\]/).replace("label", ke).getRegex() };
  function ut(a2) {
    return g(/^(?:emailHead[^a-zA-Z0-9](?=emailProtocol)|(`+|~+|[^`~])(?:(?=[`~])|(?= {2,}\n)|emailAhead[\s\S]*?(?:(?=[\\<!\[`*~_]|\b_|protocolStart(?:protocol):\/\/|wwwStart|$)|[^ ](?= {2,}\n)|[^a-zA-Z0-9](?=emailProtocol)emailTail)))/).replace("emailHead", a2 ? /[A-Za-z0-9.+-]+(?=@)|/ : "").replace("emailAhead", a2 ? /(?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@)|/ : "").replace("emailTail", a2 ? /|[^a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-](?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@)/ : "").replace("protocolStart", _e ? "(?<![a-zA-Z])" : "").replace("protocol", De).replace(/emailProtocol/g, /(?:mailto|xmpp):/).replace("wwwStart", _e ? "(?<![^\\s*_~(])www\\." : "www\\.").getRegex();
  }
  function pt(a2) {
    return g(a2).replace("\\b_", "\\b_| {2,}\\n").replace(/\{2,\}/g, "*").getRegex();
  }
  var pe = { ...qe, emStrongRDelimAst: Xt, emStrongLDelim: Gt, delLDelim: nn, delRDelim: sn, url: g(/^emailProtocol|^((?:protocol):\/\/|www\.)(?:[a-zA-Z0-9\-]+\.?)+[^\s<]*|^email/).replace("emailProtocol", Rn).replace("protocol", De).replace("email", g(lt).replace("@", "(@)").getRegex()).getRegex(), _backpedal: /(?:[^?!.,:;*_'"~()&]+|\([^)]*\)|&(?![a-zA-Z0-9]+;$)|[?!.,:;*_'"~)]+(?!$))+/, del: /^(~~?)(?=[^\s~])((?:\\[\s\S]|[^\\])*?(?:\\[\s\S]|[^\s~\\]))\1(?=[^~]|$)/, text: ut(true) };
  var ct = { ...pe, br: g(nt).replace("{2,}", "*").getRegex(), text: pt(pe.text) };
  var Ie = { bare: g(/(^|[^A-Za-z0-9._+-])[A-Za-z0-9._+-]+(?=@domain)/, "g").replace("domain", at).getRegex(), urlStart: g(/^(?:(?:protocol):\/\/|www\.[a-zA-Z0-9-]|(?:mailto|xmpp):)/).replace("protocol", De).getRegex(), text: ut(false) };
  var Tn = { ...Ie, text: pt(Ie.text) };
  function ht(a2) {
    if (a2.url === pe.url) {
      if (a2.text === pe.text) return Ie;
      if (a2.text === ct.text) return Tn;
    }
  }
  var ge = { normal: Be, gfm: zt, pedantic: Bt };
  var ie = { normal: qe, gfm: pe, breaks: ct, pedantic: On };
  var wn = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  var dt = (a2) => wn[a2];
  function S(a2, e) {
    if (e) {
      if (O.escapeTest.test(a2)) return a2.replace(O.escapeReplace, dt);
    } else if (O.escapeTestNoEncode.test(a2)) return a2.replace(O.escapeReplaceNoEncode, dt);
    return a2;
  }
  function ft(a2) {
    return O.numericCharacterReference.test(a2) ? a2.replace(O.numericCharacterReferenceOrAmpersand, (e, t, n) => {
      if (t === void 0 && n === void 0) return "&amp;";
      let r = t === void 0 ? Number.parseInt(n, 16) : Number.parseInt(t, 10);
      return r === 0 || r > 1114111 || r >= 55296 && r <= 57343 ? "�" : r === 38 ? "&amp;" : String.fromCodePoint(r);
    }) : a2;
  }
  function He(a2) {
    try {
      a2 = encodeURI(a2).replace(O.percentDecode, "%");
    } catch {
      return null;
    }
    return a2;
  }
  function me(a2, e) {
    let n = a2.replace(O.findPipe, (r, s, i) => {
      let o = false, l = s;
      for (; --l >= 0 && i[l] === "\\"; ) o = !o;
      return o ? "|" : " |";
    }).split(O.splitPipe);
    if (O.tableContent.test(n[0]) || n.shift(), n.length > 0 && !O.tableContent.test(n[n.length - 1]) && n.pop(), e) if (n.length > e) n.splice(e);
    else for (; n.length < e; ) n.push("");
    for (let r = 0; r < n.length; r++) {
      let s = n[r], i = s.search(O.tableContent);
      if (i === -1) {
        n[r] = "";
        continue;
      }
      let o = s.length;
      for (; !O.tableContent.test(s[o - 1]); ) o--;
      n[r] = s.slice(i, o).replace(O.slashPipe, "|");
    }
    return n;
  }
  function H(a2, e, t) {
    let n = a2.length;
    if (n === 0) return "";
    let r = 0;
    for (; r < n; ) {
      let s = a2.charAt(n - r - 1);
      if (s === e && !t) r++;
      else if (s !== e && t) r++;
      else break;
    }
    return a2.slice(0, n - r);
  }
  function be(a2) {
    let e = a2.length;
    for (; e > 0; ) {
      let t = a2.charCodeAt(e - 1);
      if (t !== 32 && t !== 9 && t !== 10) break;
      e--;
    }
    return a2.slice(0, e);
  }
  function je(a2) {
    let e = a2.split(`
`), t = e.length - 1;
    for (; t >= 0 && O.blankLine.test(e[t]); ) t--;
    return e.length - t <= 2 ? a2 : e.slice(0, t + 1).join(`
`);
  }
  function ae(a2, e = false) {
    let t = e ? O.multipleSpaceGlobal : O.multipleSpaceTabGlobal;
    return a2.trim().replace(t, " ").toLowerCase().toUpperCase().toLowerCase();
  }
  function Ne(a2, e) {
    if (a2.indexOf(e[0]) === -1 && a2.indexOf(e[1]) === -1) return -1;
    let t = 0;
    for (let n = 0; n < a2.length; n++) if (a2[n] === "\\") n++;
    else if (a2[n] === e[0]) t++;
    else if (a2[n] === e[1] && (t--, t < 0)) return n;
    return t > 0 ? -2 : -1;
  }
  var oe = /* @__PURE__ */ new WeakMap();
  function Ze(a2) {
    let e = { "*": -1, _: -1 }, t = -1, n = a2.length;
    for (let r = 0; r < n; r++) {
      let s = a2[r];
      if (s !== "*" && s !== "_" && s !== "~") continue;
      let i = r === 0 ? `
` : a2[r - 1], o = r + 1;
      for (; o < n && a2[o] === s; ) o++;
      i !== " " && i !== "	" && i !== `
` && i !== "\r" && i !== "\f" && (s === "~" ? t = r : e[s] = r), r = o - 1;
    }
    return { maskedSrc: a2, lastPossibleEmStrongCloserIndex: e, lastPossibleDelCloserIndex: t };
  }
  function kt(a2, e) {
    let t = Ze(e), n = oe.get(a2);
    n ? n.push(t) : oe.set(a2, [t]);
  }
  function xt(a2) {
    let e = oe.get(a2);
    e && (e.pop(), e.length === 0 && oe.delete(a2));
  }
  function Re(a2, e, t) {
    let n = oe.get(a2)?.at(-1);
    return n && n.maskedSrc === e ? n.lastPossibleEmStrongCloserIndex[t] : Ze(e).lastPossibleEmStrongCloserIndex[t];
  }
  function Oe(a2, e) {
    let t = oe.get(a2)?.at(-1);
    return t && t.maskedSrc === e ? t.lastPossibleDelCloserIndex : Ze(e).lastPossibleDelCloserIndex;
  }
  function Y(a2, e = 0) {
    let t = e, n = "";
    for (let r of a2) if (r === "	") {
      let s = 4 - t % 4;
      n += " ".repeat(s), t += s;
    } else n += r, t++;
    return n;
  }
  function mt(a2) {
    let e, t = false;
    return a2.map((n) => {
      if (t) return n;
      let { depth: r, expanded: s, keptIndent: i, content: o } = Pn(n, e?.depth ?? 1 / 0);
      if (e?.depth !== r && (e = void 0), e) {
        let c = O.blockquoteFenceClose.exec(o)?.[1];
        return !c || c[0] !== e.marker[0] || c.length < e.marker.length ? i : (e = void 0, s);
      }
      if (t = O.blockquoteListItemStart.test(o), t) return n;
      let l = O.blockquoteFenceOpen.exec(o)?.[1];
      return l && (e = { marker: l, depth: r }), s;
    }).join(`
`);
  }
  function Pn(a2, e) {
    let t = 0, n = 0, r = 0, s = 0, i = "";
    for (; r < e; ) {
      let p = t, u = n;
      for (; a2[p] === " " || a2[p] === "	"; ) u += gt(a2[p], u), p++;
      if (a2[p] !== ">" || u - s > 3) break;
      i += " ".repeat(u - n) + ">", r++, t = p + 1, n = u + 1, s = a2[t] === " " || a2[t] === "	" ? n + 1 : n;
    }
    if (r === 0) return { depth: r, expanded: a2, keptIndent: a2, content: a2 };
    let o = "", l = "";
    for (; (a2[t] === " " || a2[t] === "	") && n < s + 4; ) {
      let p = gt(a2[t], n);
      o += " ".repeat(p), l += n < s && p > 1 ? " ".repeat(p) : a2[t], n += p, t++;
    }
    let c = a2.slice(t);
    return { depth: r, expanded: i + o + c, keptIndent: i + l + c, content: " ".repeat(Math.max(0, n - s)) + c };
  }
  function gt(a2, e) {
    return a2 === "	" ? 4 - e % 4 : 1;
  }
  function yn(a2, e) {
    let t = "";
    for (let n = 0; n < a2.length; n++) {
      if (a2[n] === "`") {
        let r = e.inline.code.exec(a2.slice(n));
        if (r) {
          t += r[0], n += r[0].length - 1;
          continue;
        }
      }
      if (a2[n] === "\\" && (a2[n + 1] === "[" || a2[n + 1] === "]")) {
        t += a2[n + 1], n++;
        continue;
      }
      t += a2[n];
    }
    return t;
  }
  function bt(a2, e, t, n, r) {
    let s = e.href, i = e.title || null, o = yn(a2[1], r), l = a2[0].charAt(0) === "!", c = n.state.inLink, p = n.state.linkEmitted, u = n.state.inRawBlock;
    n.state.inLink = true, n.state.linkEmitted = false;
    let x = n.inlineTokens(a2[1]), b = n.state.linkEmitted;
    if (n.state.linkEmitted = p, n.state.inLink = c, !l) {
      if (b) {
        n.state.inRawBlock = u;
        return;
      }
      n.state.linkEmitted = true;
    }
    return { type: l ? "image" : "link", raw: t, href: s, title: i, text: o, tokens: x };
  }
  function Sn(a2, e, t, n) {
    let r = t.other.indentCodeCompensation.exec(a2);
    if (r === null) return e;
    let s = r[1].length;
    return e.split(`
`).map((i) => {
      let o = t.other.beginningSpace.exec(i);
      if (o === null) return i;
      let [l] = o, c = l.indexOf("	");
      if (c !== -1 && c < s) {
        if (n) return " ".repeat(4 - s) + i.slice(c + 1);
        if (a2[s] === "~") return i;
      }
      return i.slice(Math.min(l.length, s));
    }).join(`
`);
  }
  function _n(a2, e, t) {
    if (a2 === "?") return a2;
    if (a2) {
      let r = t.other.blockquoteFenceClose.exec(e);
      return r && r[1][0] === a2[0] && r[1].length >= a2.length ? "" : a2;
    }
    let n = 0;
    for (; n < 3 && e[n] === " "; ) n++;
    return e[n] === "<" || t.other.blockquoteStart.test(e) || t.other.blockquoteListItemStart.test(e) ? "?" : e[n] !== "`" && e[n] !== "~" ? "" : t.other.blockquoteFenceOpen.exec(e)?.[1] ?? "";
  }
  function Rt(a2, e, t) {
    let n = a2, r;
    for (; !e.test(n) && (r = t.other.nestedBlockMarker.exec(n)); ) n = n.slice(r[0].length);
    return n;
  }
  function Ot(a2, e, t, n) {
    if (!e.includes("<")) return false;
    for (let r = 0; r < e.length; r++) {
      if (e[r] === "\\") {
        r++;
        continue;
      }
      if (e[r] === "`") {
        let o = n.inline.code.exec(e.slice(r));
        if (o) {
          r += o[0].length - 1;
          continue;
        }
      }
      if (e[r] !== "<") continue;
      let s = a2.slice(t + r), i = n.inline.tag.exec(s) || n.inline.autolink.exec(s);
      if (i) {
        if (i[0].length > e.length - r) return true;
        r += i[0].length - 1;
      }
    }
    return false;
  }
  var L = class {
    constructor(e) {
      __publicField(this, "options");
      __publicField(this, "rules");
      __publicField(this, "lexer");
      this.options = e || E;
    }
    space(e) {
      let t = this.rules.block.newline.exec(e);
      if (t && t[0].length > 0) return { type: "space", raw: t[0] };
    }
    code(e) {
      if (!this.options.pedantic && this.lexer?.state.lastToken?.type === "def") return;
      let t = this.rules.block.code.exec(e);
      if (t) {
        let n = this.options.pedantic ? t[0] : je(t[0]), r = n.replace(this.rules.other.codeRemoveIndent, "");
        return { type: "code", raw: n, codeBlockStyle: "indented", text: r };
      }
    }
    fences(e) {
      let t = this.rules.block.fences.exec(e);
      if (t) {
        let n = t[0], r = Sn(n, t[3] || "", this.rules, this.lexer.state.top && !this.lexer.state.inBlockquote);
        t[3] !== void 0 && (r === "" || r.endsWith(`
`)) && (r += `
`);
        let s = t[2];
        if (s) {
          let i = 0, o = s.length;
          for (; i < o && (s[i] === " " || s[i] === "	"); ) i++;
          for (; o > i && (s[o - 1] === " " || s[o - 1] === "	"); ) o--;
          s = s.slice(i, o).replace(this.rules.inline.anyPunctuation, "$1");
        }
        return { type: "code", raw: n, lang: s, text: r };
      }
    }
    heading(e) {
      let t = this.rules.block.heading.exec(e);
      if (t) {
        let n = t[2].trim();
        if (this.rules.other.endingHash.test(n)) {
          let r = H(n, "#");
          (this.options.pedantic || !r || this.rules.other.endingSpaceTabChar.test(r)) && (n = r.trim());
        }
        return { type: "heading", raw: H(t[0], `
`), depth: t[1].length, text: n, tokens: this.lexer.inline(n) };
      }
    }
    hr(e) {
      let t = this.rules.block.hr.exec(e);
      if (t) return { type: "hr", raw: H(t[0], `
`) };
    }
    blockquote(e) {
      let t = this.rules.block.blockquote.exec(e);
      if (t) {
        let n = H(t[0], `
`).split(`
`), r = "", s = "", i = [];
        for (; n.length > 0; ) {
          let o = false, l = [], c;
          for (c = 0; c < n.length; c++) if (this.rules.other.blockquoteStart.test(n[c])) l.push(n[c]), o = true;
          else if (!o) l.push(n[c]);
          else break;
          n = n.slice(c);
          let p = l.join(`
`), x = (this.lexer.state.top && !this.lexer.state.inBlockquote && p.includes("	") ? mt(l) : p).replace(this.rules.other.blockquoteMarkerWhitespace, (m, w, T) => T.startsWith(" ") ? w + " " + T.slice(1) : w + Y(T, w.length)).replace(this.rules.other.blockquoteSetextReplace, `
    $1`).replace(this.rules.other.blockquoteSetextReplace2, "");
          r = r ? `${r}
${p}` : p, s = s ? `${s}
${x}` : x;
          let b = this.lexer.state.top, f = this.lexer.state.inBlockquote, k = this.lexer.state.lastToken;
          if (this.lexer.state.top = true, this.lexer.state.inBlockquote = true, this.lexer.blockTokens(x, i, true), this.lexer.state.top = b, this.lexer.state.inBlockquote = f, n.length === 0) break;
          let h = i.length - 1;
          for (; !this.options.pedantic && h >= 0 && i[h].type === "space"; ) h--;
          let R = i[h], d = i.slice(h + 1).map((m) => m.raw).join("");
          if (R?.type === "code" || R?.type === "heading" || R?.type === "hr" || R?.type === "html" || R?.type === "table") break;
          if (R?.type === "blockquote") {
            let m = R, w = n.join(`
`), T = m.raw + d + `
` + w.replace(this.rules.other.blockquoteSetextReplace2, "");
            this.lexer.state.inBlockquote = true, this.lexer.state.lastToken = i[h - 1];
            let z = this.blockquote(T);
            this.lexer.state.inBlockquote = f, this.lexer.state.lastToken = k, i.splice(h, i.length - h, z);
            let M = T.slice(z.raw.length), A = M.startsWith(`
`) ? M.slice(1) : M, $ = A ? A.split(`
`).length : 0, q = $ ? n.slice(0, -$) : n;
            if (q.length > 0 && (r = `${r}
${q.join(`
`)}`), s = s.substring(0, s.length - d.length - m.text.length) + z.text, n = n.slice(q.length), n.length > 0 && this.rules.other.blockquoteStart.test(n[0])) continue;
            break;
          } else if (R?.type === "list") {
            let m = R, w = ($) => ($.includes("	") ? $.replace(this.rules.other.blockquoteMarkerWhitespace, (le, G, C) => C.startsWith(" ") ? G + " " + C.slice(1) : G + Y(C, G.length)) : $).replace(this.rules.other.blockquoteSetextReplace2, ""), T = m.raw + d + `
` + w(n.join(`
`));
            this.lexer.state.inBlockquote = true, this.lexer.state.lastToken = i[h - 1];
            let z = this.list(T);
            this.lexer.state.top = b, this.lexer.state.inBlockquote = f, this.lexer.state.lastToken = k, i.splice(h, i.length - h, z);
            let M = m.raw.length + d.length, A = z.raw.length > M ? T.slice(M + 1, z.raw.length).split(`
`).length : 0;
            if (A > 0) {
              let $ = n.slice(0, A).join(`
`);
              r = `${r}
${$}`, s = `${s}
${w($)}`;
            }
            if (n = n.slice(A), n.length > 0 && !this.rules.other.blockquoteStart.test(n[0])) break;
            continue;
          }
        }
        return { type: "blockquote", raw: r, tokens: i, text: s };
      }
    }
    list(e) {
      let t = this.rules.block.list.exec(e);
      if (t) {
        if (!this.options.pedantic && this.lexer.state.lastToken?.type === "text" && !this.rules.other.listInterruptsParagraph.test(e)) return;
        let n = e, r = () => n.length - e.length, s = t[1].trim(), i = s.length > 1, o = { type: "list", raw: "", ordered: i, start: i ? +s.slice(0, -1) : "", loose: false, items: [] };
        s = i ? `\\d{1,9}\\${s.slice(-1)}` : `\\${s}`, this.options.pedantic && (s = i ? s : "[*+-]");
        let l = this.rules.other.listItemRegex(s), c = false;
        for (; e; ) {
          let b = false, f = "";
          if (!(t = l.exec(e)) || this.rules.block.hr.test(e)) break;
          let k = r();
          e = e.substring(t[0].length);
          let h = t[2].split(`
`, 1)[0], R = t[1].length, d = this.options.pedantic ? Y(h, R) : h.replace(this.rules.other.leadingSpaceTab, (M) => Y(M, R)), m = e.split(`
`, 1)[0], w = this.rules.other.blankLine.test(d), T = 0;
          if (this.options.pedantic ? (T = 2, f = d.replace(this.rules.other.leadingSpaceTab, "")) : w ? T = R + 1 : (T = d.search(this.rules.other.nonSpaceChar), T = T > 4 ? 1 : T, f = d.slice(T), d = f, T += R), w && this.rules.other.blankLine.test(m)) {
            do
              e = e.substring(m.length + 1), m = e.split(`
`, 1)[0];
            while (e && this.rules.other.blankLine.test(m));
            b = true;
          }
          if (!b) {
            let M = this.rules.other.nextBulletRegex(T), A = this.rules.other.hrRegex(T), $ = this.rules.other.fencesBeginRegex(T), q = this.options.pedantic ? this.rules.other.pedanticHeadingBeginRegex(T) : this.rules.other.headingBeginRegex(T), le = this.rules.other.htmlBeginRegex(T), G = this.rules.other.blockquoteBeginRegex(T), C = false, D = this.options.pedantic ? -2 : -1, Q = 0, U = 0, K = "", Te = 0;
            for (; e; ) {
              let Fe = e.split(`
`, 1)[0], N;
              if (m = Fe, this.options.pedantic ? (m = m.replace(this.rules.other.listReplaceNesting, "  "), N = m) : N = m.replace(this.rules.other.leadingSpaceTab, (Z) => Y(Z)), $.test(m) || q.test(m) || le.test(m) || G.test(m) || M.test(m) || A.test(m)) break;
              if (N.search(this.rules.other.nonSpaceChar) >= T || this.rules.other.blankLine.test(m)) f += `
` + N.slice(T), C = false;
              else {
                if (w) break;
                if (!this.options.pedantic && !C && K !== "?") {
                  for (let y of f.slice(Te).split(`
`)) K = _n(K, y, this.rules);
                  if (Te = f.length + 1, K && K !== "?") break;
                }
                if (D > -2 && U <= f.length) {
                  for (let y of f.slice(U).split(`
`)) {
                    let te = y.search(this.rules.other.nonSpaceChar);
                    if (D >= 0 && te >= 0 && (te >= D + 4 || !this.rules.other.listTextInterrupt.test(y.slice(te)))) continue;
                    D = -1;
                    let v = y.includes("	") ? y : Rt(y, A, this.rules), ue = v.search(this.rules.other.nonSpaceChar);
                    if (ue < 0 || ue > 3) continue;
                    let ye = v.slice(ue);
                    if (!this.rules.other.listTextInterrupt.test(ye)) D = y.length - ye.length, Q = v === y ? D + 4 : 0;
                    else if ("`~<".includes(ye[0])) {
                      D = -2;
                      break;
                    }
                  }
                  U = f.length + 1;
                }
                let Z = d;
                if (!this.options.pedantic && !f.includes(`
`) && !d.includes("	") && (Z = Rt(d, A, this.rules), this.rules.other.blankLine.test(Z))) break;
                let we = !C && Z.replace(this.rules.other.tabCharGlobal, "    ").search(this.rules.other.nonSpaceChar) >= 4;
                if (!C) {
                  if (we && D < 0 || $.test(Z) || q.test(Z) || le.test(Z) || A.test(Z)) break;
                  if (!this.options.pedantic) {
                    let y = d.replace(this.rules.other.nestedContainerMarkers, "");
                    if (this.rules.block.fences.test(y) || this.rules.block.heading.test(y) || this.rules.block.hr.test(y)) break;
                  }
                }
                let Ge = !this.options.pedantic && this.rules.other.listSetextUnderline.test(m) && (we || C || !m.includes("	") && this.rules.block.lheading.test(`${d}
${m}`)) ? " ".repeat(we ? Q : D >= 0 && !Q ? 0 : 4) + m.trimStart() : m, Pe = !this.options.pedantic && !C && N.startsWith("    ") ? this.rules.block.list.exec(d) : null;
                if (Pe?.[2]) {
                  let y = Pe[1].length, te = Pe[2].replace(this.rules.other.leadingSpaceTab, (ue) => Y(ue, y)), v = te.search(this.rules.other.nonSpaceChar);
                  v > 0 && v <= 4 && !this.rules.other.nestedBlockMarker.test(te.slice(v)) && N.search(this.rules.other.nonSpaceChar) >= y + v && this.rules.other.listInterruptsParagraph.test(N.slice(y + v)) && (Ge = `    ${N}`);
                }
                f += `
` + Ge, U = f.length + 1, Te = U, C = true;
              }
              w = this.rules.other.blankLine.test(m), e = e.substring(Fe.length + 1), d = N.slice(T);
            }
          }
          let z = n.slice(k, r());
          o.loose || (c ? o.loose = true : this.rules.other.doubleBlankLine.test(z) && (c = true)), o.items.push({ type: "list_item", raw: z, task: !!this.options.gfm && this.rules.other.listIsTask.test(f), loose: false, text: f, tokens: [] });
        }
        let p = o.items.at(-1);
        if (p) p.raw = be(p.raw), p.text = be(p.text);
        else return;
        o.raw = be(n.slice(0, r()));
        let u = [], x = this.lexer.state.top;
        for (let b of o.items) if (this.lexer.state.top = false, u.push(this.lexer.inlineQueue.length), b.tokens = this.lexer.blockTokens(b.text, []), !o.loose) {
          let f = b.tokens.filter((h) => h.type === "space"), k = f.length > 0 && f.some((h) => this.rules.other.anyLine.test(h.raw));
          o.loose = k;
        }
        this.lexer.state.top = x;
        for (let b = 0; b < o.items.length; b++) {
          let f = o.items[b], k = f.tokens[0];
          if (f.task && (k?.type === "text" || k?.type === "paragraph")) {
            f.text = f.text.replace(this.rules.other.listReplaceTask, ""), k.raw = k.raw.replace(this.rules.other.listReplaceTask, ""), k.text = k.text.replace(this.rules.other.listReplaceTask, "");
            let h = this.lexer.inlineQueue;
            for (let d = u[b]; d < h.length; d++) if (h[d].tokens === k.tokens) {
              h[d].src = h[d].src.replace(this.rules.other.listReplaceTask, "");
              break;
            }
            let R = this.rules.other.listTaskCheckbox.exec(f.raw);
            if (R) {
              let d = { type: "checkbox", raw: R[0] + " ", checked: R[0] !== "[ ]" };
              f.checked = d.checked, o.loose ? k.tokens ? (k.raw = d.raw + k.raw, k.text = d.raw + k.text, k.tokens.unshift(d)) : f.tokens.unshift({ type: "paragraph", raw: d.raw, text: d.raw, tokens: [d] }) : f.tokens.unshift(d);
            }
          } else f.task && (f.task = false);
        }
        if (o.loose) for (let b of o.items) {
          b.loose = true;
          for (let f of b.tokens) f.type === "text" && (f.type = "paragraph");
        }
        return o;
      }
    }
    html(e) {
      let t = this.rules.block.html.exec(e);
      if (t) {
        let n = this.lexer.state.lastToken?.type;
        if (!this.options.pedantic && (n === "paragraph" || n === "text") && !this.rules.other.htmlBeginRegex(4).test(e)) return;
        let r = je(t[0]);
        return { type: "html", block: true, raw: r, pre: t[1] === "pre" || t[1] === "script" || t[1] === "style", text: r };
      }
    }
    def(e) {
      let t = this.rules.block.def.exec(e);
      if (t) {
        if (!this.rules.other.startAngleBracket.test(t[2]) && Ne(t[2], "()") !== -1) return;
        let n = ae(t[1], this.options.pedantic), r = t[2] ? t[2].replace(this.rules.other.hrefBrackets, "$1").replace(this.rules.inline.anyPunctuation, "$1") : "", s = t[3] ? t[3].substring(1, t[3].length - 1).replace(this.rules.inline.anyPunctuation, "$1") : t[3];
        return { type: "def", tag: n, raw: H(t[0], `
`), href: r, title: s };
      }
    }
    table(e) {
      let t, n;
      if (this.options.gfm && !this.options.pedantic) {
        let o = this.rules.other.tableHeader.exec(e);
        if (!o || !this.rules.other.tableDelimiter.test(o[2]) || (t = me(o[1]), n = o[2].replace(this.rules.other.tableAlignChars, "").split("|"), t.length !== n.length)) return;
      }
      let r = this.rules.block.table.exec(e);
      if (!r || !this.rules.other.tableDelimiter.test(r[2])) return;
      t ??= me(r[1]), n ??= r[2].replace(this.rules.other.tableAlignChars, "").split("|");
      let s = this.rules.other.tableContent.test(r[3] ?? "") ? r[3].replace(this.rules.other.tableRowBlankLine, "").split(`
`) : [], i = { type: "table", raw: H(r[0], `
`), header: [], align: [], rows: [] };
      if (t.length === n.length) {
        for (let o of n) this.rules.other.tableAlignRight.test(o) ? i.align.push("right") : this.rules.other.tableAlignCenter.test(o) ? i.align.push("center") : this.rules.other.tableAlignLeft.test(o) ? i.align.push("left") : i.align.push(null);
        for (let o = 0; o < t.length; o++) i.header.push({ text: t[o], tokens: this.lexer.inline(t[o]), header: true, align: i.align[o] });
        for (let o of s) i.rows.push(me(o, i.header.length).map((l, c) => ({ text: l, tokens: this.lexer.inline(l), header: false, align: i.align[c] })));
        return i;
      }
    }
    lheading(e) {
      let n = (!this.options.pedantic && this.lexer?.state.lastToken?.type === "def" ? this.rules.block.lheadingAfterDef : this.rules.block.lheading).exec(e);
      if (n) {
        let r = n[1].trim();
        return !this.options.pedantic && r.includes(`
`) && (r = r.replace(this.rules.other.setextContinuationIndent, `
`)), { type: "heading", raw: H(n[0], `
`), depth: n[2].charAt(0) === "=" ? 1 : 2, text: r, tokens: this.lexer.inline(r) };
      }
    }
    paragraph(e) {
      let t = this.rules.block.paragraph.exec(e);
      if (t) {
        let n = t[1].charAt(t[1].length - 1) === `
` ? t[1].slice(0, -1) : t[1], r = n.indexOf(`
`) === -1 && n.charCodeAt(0) > 32 ? n : n.replace(this.rules.other.leadingSpaceTabGlobal, "");
        return { type: "paragraph", raw: t[0], text: r, tokens: this.lexer.inline(r) };
      }
    }
    text(e) {
      let t = this.rules.block.text.exec(e);
      if (t) {
        let n = t[0], r = t[0], s = this.rules.other.textIndentedContinuation.exec(e.slice(n.length));
        return s && (n += s[0], r += s[0].replace(this.rules.other.codeRemoveIndent, "")), { type: "text", raw: n, text: r, tokens: this.lexer.inline(r) };
      }
    }
    escape(e) {
      if (e.charCodeAt(0) !== 92) return;
      let t = this.rules.inline.escape.exec(e);
      if (t) return { type: "escape", raw: t[0], text: t[1] };
    }
    tag(e) {
      if (e.charCodeAt(0) !== 60) return;
      let t = this.rules.inline.tag.exec(e);
      if (t) return !this.lexer.state.inLink && this.rules.other.startATag.test(t[0]) ? this.lexer.state.inLink = true : this.lexer.state.inLink && this.rules.other.endATag.test(t[0]) && (this.lexer.state.inLink = false), !this.lexer.state.inRawBlock && this.rules.other.startPreScriptTag.test(t[0]) ? this.lexer.state.inRawBlock = true : this.lexer.state.inRawBlock && this.rules.other.endPreScriptTag.test(t[0]) && (this.lexer.state.inRawBlock = false), { type: "html", raw: t[0], inLink: this.lexer.state.inLink, inRawBlock: this.lexer.state.inRawBlock, block: false, text: t[0] };
    }
    link(e) {
      if (this.lexer.state.linkParenPossible === false) return;
      let t = e.charCodeAt(0);
      if (t !== 91 && t !== 33) return;
      let n = this.rules.inline.link.exec(e);
      if (n) {
        let r = n[0].charAt(0) === "!" ? 2 : 1;
        if (!this.options.pedantic && Ot(e, n[1], r, this.rules)) return;
        let s = n[2].trim();
        if (!this.options.pedantic && this.rules.other.startAngleBracket.test(s)) {
          if (!this.rules.other.endAngleBracket.test(s)) return;
          let c = H(s.slice(0, -1), "\\");
          if ((s.length - c.length) % 2 === 0) return;
        } else {
          let c = Ne(n[2], "()");
          if (c === -2) return;
          if (c > -1) {
            let u = (n[0].charAt(0) === "!" ? 5 : 4) + n[1].length + c;
            n[2] = n[2].substring(0, c), n[0] = n[0].substring(0, u).trim(), n[3] = "";
          }
        }
        let i = H(n[0].slice(0, -1), "\\");
        if ((n[0].length - i.length) % 2 === 0) return;
        let o = n[2], l = "";
        if (this.options.pedantic) {
          let c = this.rules.other.pedanticHrefTitle.exec(o);
          c && (o = c[1], l = c[3]);
        } else l = n[3] ? n[3].slice(1, -1) : "";
        return this.options.pedantic && (o = o.trim()), this.rules.other.startAngleBracket.test(o) && (this.options.pedantic && !this.rules.other.endAngleBracket.test(s) ? o = o.slice(1) : o = o.slice(1, -1)), bt(n, { href: o && o.replace(this.rules.inline.anyPunctuation, "$1"), title: l && l.replace(this.rules.inline.anyPunctuation, "$1") }, n[0], this.lexer, this.rules);
      }
    }
    reflink(e, t) {
      let n = e.charCodeAt(0);
      if (n !== 91 && n !== 33) return;
      let r;
      if ((r = this.rules.inline.reflink.exec(e)) || (r = this.rules.inline.nolink.exec(e))) {
        let s = r[0].charAt(0) === "!" ? 2 : 1;
        if (!this.options.pedantic && Ot(e, r[1], s, this.rules)) return;
        let i = t[ae(r[2] || r[1], this.options.pedantic)];
        if (!i) {
          let o = r[0].charAt(0);
          return { type: "text", raw: o, text: o };
        }
        return bt(r, i, r[0], this.lexer, this.rules);
      }
    }
    emStrong(e, t, n = "") {
      let r = this.rules.inline.emStrongLDelim.exec(e);
      if (!r || !r[1] && !r[2] && !r[3] && !r[4]) return;
      let s = r[0][0], i = n === s, o = t.length - e.length, l = o;
      for (; !this.options.pedantic && l > 0 && t[l - 1] === s; ) l--;
      let c = [...t.slice(Math.max(0, l - 2), l)].at(-1) ?? "", p = c === "*" || c === "_" || this.rules.inline.punctuation.test(c);
      l < o && (n = c);
      let u = l < o ? p : n === "*" || n === "_" || this.rules.inline.punctuation.test(n);
      if (r[4] && this.rules.other.unicodeAlphaNumeric.test(n)) return;
      let x = r[1] || r[3] || "";
      if (!x || !n || u) {
        let b = [...r[0]].length - 1, f, k, h = b, R = 0, d = 0, m = 0, w = 0, T = s === "*" ? "_" : "*", z = o - l + b, M = !this.options.pedantic && !!c.trim() && (!!x || s === "*" && !p);
        if (s !== "*" && s !== "_") return;
        let A = s === "*" ? this.rules.inline.emStrongRDelimAst : this.rules.inline.emStrongRDelimUnd, $ = Re(this, t, s), q = t.length - e.length + b;
        if ($ < q) return;
        t = t.slice(-1 * e.length + b);
        let le = $ - q;
        for (A.lastIndex = 0; (r = A.exec(t)) !== null && !(r.index > le); ) {
          if (f = r[1] || r[2] || r[3] || r[4] || r[5] || r[6], !f) continue;
          k = [...f].length;
          let G = k > h - b, C = k <= d && !!((m + k) % 3 || !(m % 3 || k % 3));
          if (C) {
            for (; w < r.index && t[w] !== T; ) w++;
            C = w >= r.index;
          }
          if (r[3] || r[4]) {
            h += k;
            continue;
          } else if ((r[5] || r[6] || M && G) && z % 3 && !((z + k) % 3)) {
            if (i && (r[5] || r[6])) break;
            C ? (R -= k, d -= k) : (R += k, !this.options.pedantic && (r[5] || r[6]) && (d += k, m = k));
            continue;
          }
          if (C && h <= k) break;
          if (h -= k, G && (d = 0), h > 0) continue;
          k = Math.min(k, k + h + R);
          let D = [...r[0]][0].length, Q = e.slice(0, b + r.index + D + k);
          if (Math.min(b, k) % 2) {
            let K = Q.slice(1, -1);
            return { type: "em", raw: Q, text: K, tokens: this.lexer.inlineTokens(K) };
          }
          let U = Q.slice(2, -2);
          return { type: "strong", raw: Q, text: U, tokens: this.lexer.inlineTokens(U) };
        }
      }
    }
    codespan(e) {
      if (e.charCodeAt(0) !== 96) return;
      let t = this.rules.inline.code.exec(e);
      if (t) {
        let n = t[2].replace(this.rules.other.newLineCharGlobal, " "), r = this.rules.other.nonSpaceChar.test(n), s = this.rules.other.startingSpaceChar.test(n) && this.rules.other.endingSpaceChar.test(n);
        return r && s && (n = n.substring(1, n.length - 1)), { type: "codespan", raw: t[0], text: n };
      }
    }
    br(e) {
      let t = e.charCodeAt(0);
      if (t !== 32 && t !== 92 && t !== 10) return;
      let n = this.rules.inline.br.exec(e);
      if (n) return { type: "br", raw: n[0] };
    }
    del(e, t, n = "") {
      if (e.charCodeAt(0) !== 126) return;
      let r = this.rules.inline.delLDelim.exec(e);
      if (!r) return;
      if (!(r[1] || "") || !n || this.rules.inline.punctuation.test(n)) {
        let i = [...r[0]].length - 1, o, l, c = i, p = this.rules.inline.delRDelim, u = Oe(this, t), x = t.length - e.length + i;
        if (u < x) return;
        t = t.slice(-1 * e.length + i);
        let b = u - x;
        for (p.lastIndex = 0; (r = p.exec(t)) !== null && !(r.index > b); ) {
          if (o = r[1] || r[2] || r[3] || r[4] || r[5] || r[6], !o || (l = [...o].length, l !== i)) continue;
          if (r[3] || r[4]) {
            c += l;
            continue;
          }
          if (c -= l, c > 0) continue;
          l = Math.min(l, l + c);
          let f = [...r[0]][0].length, k = e.slice(0, i + r.index + f + l), h = k.slice(i, -i);
          return { type: "del", raw: k, text: h, tokens: this.lexer.inlineTokens(h) };
        }
      }
    }
    autolink(e) {
      if (e.charCodeAt(0) !== 60) return;
      let t = this.rules.inline.autolink.exec(e);
      if (t) {
        let n, r;
        return t[2] === "@" ? (n = t[1], r = "mailto:" + n) : (n = t[1], r = n), { type: "link", raw: t[0], text: n, href: r, autolink: true, tokens: [{ type: "text", raw: n, text: n }] };
      }
    }
    url(e) {
      let t;
      if (t = this.rules.inline.url.exec(e)) {
        let n, r;
        if (t[2] === "@") n = t[0], r = "mailto:" + n;
        else {
          let s;
          do
            s = t[0], t[0] = this.rules.inline._backpedal.exec(t[0])?.[0] ?? "";
          while (s !== t[0]);
          n = t[0], t[1] === "www." ? r = "http://" + t[0] : r = t[0];
        }
        return { type: "link", raw: t[0], text: n, href: r, autolink: true, tokens: [{ type: "text", raw: n, text: n }] };
      }
    }
    inlineText(e) {
      return ve(e, this.rules.inline.text, this.lexer.state.inRawBlock);
    }
  };
  function ve(a2, e, t) {
    let n = e.exec(a2);
    if (n) return { type: "text", raw: n[0], text: t ? n[0] : ft(n[0]), escaped: t };
  }
  var _a_instances, e_fn, t_fn, n_fn, s_fn, i_fn, r_fn, _a;
  var _ = (_a = class {
    constructor(e) {
      __privateAdd(this, _a_instances);
      __publicField(this, "tokens");
      __publicField(this, "options");
      __publicField(this, "state");
      __publicField(this, "inlineQueue");
      __publicField(this, "tokenizer");
      this.tokens = [], this.tokens.links = /* @__PURE__ */ Object.create(null), this.options = e || E, this.options.tokenizer = this.options.tokenizer || new L(), this.tokenizer = this.options.tokenizer, this.tokenizer.options = this.options, this.tokenizer.lexer = this, this.inlineQueue = [], this.state = { inLink: false, inRawBlock: false, linkEmitted: false, linkParenPossible: true, top: true, inBlockquote: false };
      let t = { other: O, block: ge.normal, inline: ie.normal };
      this.options.pedantic ? (t.block = ge.pedantic, t.inline = ie.pedantic) : this.options.gfm && (t.block = ge.gfm, this.options.breaks ? t.inline = ie.breaks : t.inline = ie.gfm), this.tokenizer.rules = t;
    }
    static get rules() {
      return { block: ge, inline: ie };
    }
    static lex(e, t) {
      return new _a(t).lex(e);
    }
    static lexInline(e, t) {
      let n = new _a(t);
      return e.includes("\r") && (e = e.replace(O.carriageReturn, `
`)), n.inlineTokens(e);
    }
    lex(e) {
      e = e.replace(O.carriageReturn, `
`), this.blockTokens(e, this.tokens);
      for (let t = 0; t < this.inlineQueue.length; t++) {
        let n = this.inlineQueue[t];
        this.state.inRawBlock = false, this.inlineTokens(n.src, n.tokens);
      }
      return this.inlineQueue = [], this.tokens;
    }
    blockTokens(e, t = [], n = false) {
      this.tokenizer.lexer = this;
      let r = this.state.lastToken;
      this.options.pedantic && (e = e.replace(O.tabCharGlobal, "    ").replace(O.spaceLine, ""));
      let s = 1 / 0, i, o = this.options.gfm && !this.options.pedantic && this.tokenizer.paragraph === L.prototype.paragraph;
      for (; e; ) {
        if (e.length < s) s = e.length;
        else {
          __privateMethod(this, _a_instances, r_fn).call(this, e.charCodeAt(0));
          break;
        }
        this.state.lastToken = t.at(-1);
        let l;
        if (this.options.extensions?.block?.some((p) => (l = p.call({ lexer: this }, e, t)) ? (e = e.substring(l.raw.length), t.push(l), true) : false)) continue;
        if (l = this.tokenizer.space(e)) {
          e = e.substring(l.raw.length);
          let p = t.at(-1);
          l.raw.length === 1 && p !== void 0 ? p.raw += `
` : t.push(l);
          continue;
        }
        if (l = this.tokenizer.code(e)) {
          e = e.substring(l.raw.length);
          let p = t.at(-1);
          p?.type === "paragraph" || p?.type === "text" ? (p.raw += (p.raw.endsWith(`
`) ? "" : `
`) + l.raw, p.text += `
` + l.text, this.inlineQueue.at(-1).src = p.text) : t.push(l);
          continue;
        }
        if (l = this.tokenizer.fences(e)) {
          e = e.substring(l.raw.length), t.push(l);
          continue;
        }
        if (l = this.tokenizer.heading(e)) {
          e = e.substring(l.raw.length), t.push(l);
          continue;
        }
        if (l = this.tokenizer.hr(e)) {
          e = e.substring(l.raw.length), t.push(l);
          continue;
        }
        if (l = this.tokenizer.blockquote(e)) {
          e = e.substring(l.raw.length), t.push(l);
          continue;
        }
        if (l = this.tokenizer.list(e)) {
          e = e.substring(l.raw.length), t.push(l);
          continue;
        }
        if (l = this.tokenizer.html(e)) {
          e = e.substring(l.raw.length), t.push(l);
          continue;
        }
        if (l = this.tokenizer.def(e)) {
          e = e.substring(l.raw.length);
          let p = t.at(-1);
          p?.type === "paragraph" || p?.type === "text" ? (p.raw += (p.raw.endsWith(`
`) ? "" : `
`) + l.raw, p.text += `
` + l.raw, this.inlineQueue.at(-1).src = p.text) : (this.tokens.links[l.tag] || (this.tokens.links[l.tag] = { href: l.href, title: l.title }), t.push(l));
          continue;
        }
        if (l = this.tokenizer.table(e)) {
          e = e.substring(l.raw.length), t.push(l);
          continue;
        }
        if (l = this.tokenizer.lheading(e)) {
          e = e.substring(l.raw.length), t.push(l);
          continue;
        }
        let c = e;
        if (this.options.extensions?.startBlock) {
          let p = 1 / 0, u = e.slice(1), x;
          this.options.extensions.startBlock.forEach((b) => {
            x = b.call({ lexer: this }, u), typeof x == "number" && x >= 0 && (p = Math.min(p, x));
          }), p < 1 / 0 && p >= 0 && (c = e.substring(0, p + 1));
        }
        if (this.state.top && (l = this.tokenizer.paragraph(c))) {
          let p = t.at(-1);
          (n || p === i && o) && p?.type === "paragraph" ? (p.raw += (p.raw.endsWith(`
`) ? "" : `
`) + l.raw, p.text += `
` + l.text, this.inlineQueue.pop(), this.inlineQueue.at(-1).src = p.text, i = p) : (t.push(l), i = l), n = c.length !== e.length, e = e.substring(l.raw.length);
          continue;
        }
        if (l = this.tokenizer.text(e)) {
          e = e.substring(l.raw.length);
          let p = t.at(-1);
          p?.type === "text" ? (p.raw += (p.raw.endsWith(`
`) ? "" : `
`) + l.raw, p.text += `
` + l.text, this.inlineQueue.pop(), this.inlineQueue.at(-1).src = p.text) : t.push(l);
          continue;
        }
        if (e) {
          __privateMethod(this, _a_instances, r_fn).call(this, e.charCodeAt(0));
          break;
        }
      }
      return this.state.top = true, this.state.lastToken = r, t;
    }
    inline(e, t = []) {
      return this.inlineQueue.push({ src: e, tokens: t }), t;
    }
    inlineTokens(e, t = []) {
      this.tokenizer.lexer = this;
      let n = this.state.linkParenPossible;
      this.state.linkParenPossible = e.includes(")");
      try {
        return __privateMethod(this, _a_instances, t_fn).call(this, e, t);
      } finally {
        this.state.linkParenPossible = n;
      }
    }
  }, _a_instances = new WeakSet(), e_fn = function(e) {
    if (!e.includes("[")) return false;
    let t = this.tokenizer.rules.inline.link;
    for (let n of e.matchAll(this.tokenizer.rules.inline.blockSkip)) if (t.test(n[0]) && e.charAt(n.index - 1) !== "!") return true;
    for (let n of e.matchAll(this.tokenizer.rules.inline.reflinkSearch)) {
      let r = n[0], s = r.lastIndexOf("[");
      if (!(r.charAt(0) === "!" || !Object.hasOwn(this.tokens.links, ae(r.slice(s + 1, -1), this.options.pedantic))) && !(s > 1 && __privateMethod(this, _a_instances, e_fn).call(this, r.slice(1, s - 1)))) return true;
    }
    return false;
  }, t_fn = function(e, t) {
    let n = e.includes("*") || e.includes("_") || e.includes("~"), r = n || this.options.hooks?.emStrongMask || this.tokenizer.emStrong !== L.prototype.emStrong || this.tokenizer.del !== L.prototype.del ? __privateMethod(this, _a_instances, i_fn).call(this, e) : e;
    if (!n) return __privateMethod(this, _a_instances, n_fn).call(this, e, r, t);
    kt(this.tokenizer, r);
    try {
      return __privateMethod(this, _a_instances, n_fn).call(this, e, r, t);
    } finally {
      xt(this.tokenizer);
    }
  }, n_fn = function(e, t, n) {
    let r = this.tokenizer.url === L.prototype.url && this.tokenizer.inlineText === L.prototype.inlineText && ht(this.tokenizer.rules.inline), s = e.length, i = r && e.includes("@") ? e.matchAll(r.bare) : void 0, o = i?.next().value, l = false, c = "", p = 1 / 0;
    for (; e; ) {
      if (e.length < p) p = e.length;
      else {
        __privateMethod(this, _a_instances, r_fn).call(this, e.charCodeAt(0));
        break;
      }
      l || (c = ""), l = false;
      let u;
      if (this.options.extensions?.inline?.some((h) => (u = h.call({ lexer: this }, e, n)) ? (e = e.substring(u.raw.length), n.push(u), true) : false)) continue;
      if (u = this.tokenizer.escape(e)) {
        e = e.substring(u.raw.length), n.push(u);
        continue;
      }
      if (u = this.tokenizer.tag(e)) {
        e = e.substring(u.raw.length), n.push(u);
        continue;
      }
      if (u = this.tokenizer.link(e)) {
        e = e.substring(u.raw.length), n.push(u);
        continue;
      }
      if (u = this.tokenizer.reflink(e, this.tokens.links)) {
        e = e.substring(u.raw.length);
        let h = n.at(-1);
        u.type === "text" && h?.type === "text" ? (h.raw += u.raw, h.text += u.text) : n.push(u);
        continue;
      }
      let x = e[0];
      if (x === "*" || x === "_") {
        let h = t.length - e.length;
        if (Re(this.tokenizer, t, x) <= h) {
          let d = 1;
          for (; d < e.length && e.charCodeAt(d) === x.charCodeAt(0); ) d++;
          let m = e.substring(0, d), w = n.at(-1);
          w?.type === "text" && !!w.escaped === this.state.inRawBlock ? (w.raw += m, w.text += m) : n.push({ type: "text", raw: m, text: m, escaped: this.state.inRawBlock }), e = e.substring(d), c = x, l = true;
          continue;
        }
      } else if (x === "~") {
        let h = t.length - e.length;
        if (Oe(this.tokenizer, t) <= h) {
          let d = 1;
          for (; d < e.length && e.charCodeAt(d) === 126; ) d++;
          let m = e.substring(0, d), w = n.at(-1);
          w?.type === "text" && !!w.escaped === this.state.inRawBlock ? (w.raw += m, w.text += m) : n.push({ type: "text", raw: m, text: m, escaped: this.state.inRawBlock }), e = e.substring(d), c = x, l = true;
          continue;
        }
      }
      if (u = this.tokenizer.emStrong(e, t, c)) {
        e = e.substring(u.raw.length), n.push(u);
        continue;
      }
      if (u = this.tokenizer.codespan(e)) {
        e = e.substring(u.raw.length), n.push(u);
        continue;
      }
      if (u = this.tokenizer.br(e)) {
        e = e.substring(u.raw.length), n.push(u);
        continue;
      }
      if (u = this.tokenizer.del(e, t, c)) {
        e = e.substring(u.raw.length), n.push(u);
        continue;
      }
      if (u = this.tokenizer.autolink(e)) {
        e = e.substring(u.raw.length), n.push(u);
        continue;
      }
      let b = 1 / 0, f = 1 / 0;
      if (i && !this.state.inLink) {
        let h = s - e.length;
        for (; o && o.index + o[0].length <= h; ) o = i.next().value;
        o && (b = o.index + o[1].length - h, f = o.index + o[0].length - h);
      }
      if (!this.state.inLink && (!r || b <= 0 || r.urlStart.test(e)) && (u = this.tokenizer.url(e))) {
        e = e.substring(u.raw.length), n.push(u);
        continue;
      }
      let k = e;
      if (this.options.extensions?.startInline) {
        let h = 1 / 0, R = e.slice(1), d;
        this.options.extensions.startInline.forEach((m) => {
          d = m.call({ lexer: this }, R), typeof d == "number" && d >= 0 && (h = Math.min(h, d));
        }), h < 1 / 0 && h >= 0 && (k = e.substring(0, h + 1));
      }
      if (b > 0 && f < k.length && (k = k.slice(0, b)), u = r ? ve(k, r.text, this.state.inRawBlock) : this.tokenizer.inlineText(k), u) {
        if (e = e.substring(u.raw.length), u.raw.slice(-1) !== "_") {
          let R = u.raw, d = R.charCodeAt(R.length - 1);
          c = d >= 56320 && d <= 57343 && R.length >= 2 && R.charCodeAt(R.length - 2) >= 55296 && R.charCodeAt(R.length - 2) <= 56319 ? R.slice(-2) : R.slice(-1);
        }
        l = true;
        let h = n.at(-1);
        h?.type === "text" ? (h.raw += u.raw, h.text += u.text) : n.push(u);
        continue;
      }
      if (e) {
        __privateMethod(this, _a_instances, r_fn).call(this, e.charCodeAt(0));
        break;
      }
    }
    return n;
  }, s_fn = function(e, t) {
    let { blockSkip: n, tag: r, autolink: s } = this.tokenizer.rules.inline, i = "", o = 0, l, c = t.lastIndexOf(">"), p;
    for (n.lastIndex = 0; l = n.exec(e); ) {
      let u = l.index + (l[2] ? l[2].length : 0), x = l.index + l[0].length;
      if (e.charAt(u) === "<") {
        if (l[0] === "<" && (p ??= [t.lastIndexOf("-->"), t.lastIndexOf("?>"), t.lastIndexOf("]]>")]), u > c || p && l[0] === "<" && (t.startsWith("<!--", u) && p[0] < u || t.startsWith("<?", u) && p[1] < u || t.startsWith("<![CDATA[", u) && p[2] < u)) {
          n.lastIndex = u + 1;
          continue;
        }
        let b = t.slice(u), f = r.exec(b) || s.exec(b);
        if (!f) {
          n.lastIndex = u + 1;
          continue;
        }
        x = u + f[0].length, n.lastIndex = x;
      }
      i += e.slice(o, u) + "[" + "a".repeat(x - u - 2) + "]", o = x;
    }
    return i + e.slice(o);
  }, i_fn = function(e) {
    let t = e;
    if (this.tokens.links && e.includes("[")) {
      let n = this.tokenizer.rules.inline.reflinkSearch, r = (s) => {
        let i = s.lastIndexOf("[");
        if (!Object.hasOwn(this.tokens.links, ae(s.slice(i + 1, -1), this.options.pedantic))) return s;
        if (i > 1 && s.charAt(0) !== "!") {
          let o = s.slice(1, i - 1);
          if (__privateMethod(this, _a_instances, e_fn).call(this, o)) return "[" + o.replace(n, r) + "][" + "a".repeat(s.length - i - 2) + "]";
        }
        return "[" + "a".repeat(s.length - 2) + "]";
      };
      t = t.replace(n, r);
    }
    return t = t.replace(this.tokenizer.rules.inline.anyPunctuationOutsideCode, (n, r, s) => s ? "+".repeat(n.length) : r ? r + n.slice(r.length, -r.length).replaceAll("`", "+") + r : n), t = __privateMethod(this, _a_instances, s_fn).call(this, t, e), t = this.options.hooks?.emStrongMask?.call({ lexer: this }, t) ?? t, t;
  }, r_fn = function(e) {
    let t = "Infinite loop on byte: " + e;
    if (this.options.silent) console.error(t);
    else throw new Error(t);
  }, _a);
  function We(a2, e = false) {
    let t;
    for (let n = 0; n < a2.length; n++) {
      let r = a2[n], s = r;
      if (r.type === "codespan" || r.type === "escape" || e && r.type === "text") {
        let i = S(r.text, true);
        i !== r.text && (s = { ...r, text: i });
      } else if (r.type === "link" && r.autolink) {
        let i = S(r.text, true), o = r.tokens, l = o && (o.length === 1 && o[0].type === "text" && o[0].text === r.text ? i !== r.text ? [{ ...o[0], text: i }] : o : We(o, true));
        (i !== r.text || l !== o) && (s = l !== o ? { ...r, text: i, tokens: l } : { ...r, text: i });
      } else if ("tokens" in r && r.tokens) {
        let i = We(r.tokens, e);
        i !== r.tokens && (s = { ...r, tokens: i });
      }
      s !== r ? (t || (t = a2.slice(0, n)), t.push(s)) : t && t.push(r);
    }
    return t || a2;
  }
  var j = class {
    constructor(e) {
      __publicField(this, "options");
      __publicField(this, "parser");
      this.options = e || E;
    }
    space(e) {
      return "";
    }
    code({ text: e, lang: t, escaped: n }) {
      let r = (t || "").trim().match(O.notSpaceStart)?.[0], s = e ? e.replace(O.endingNewline, "") + `
` : "";
      return r ? '<pre><code class="language-' + S(r) + '">' + (n ? s : S(s, true)) + `</code></pre>
` : "<pre><code>" + (n ? s : S(s, true)) + `</code></pre>
`;
    }
    blockquote({ tokens: e }) {
      return `<blockquote>
${this.parser.parse(e)}</blockquote>
`;
    }
    html({ text: e }) {
      return e;
    }
    def(e) {
      return "";
    }
    heading({ tokens: e, depth: t }) {
      return `<h${t}>${this.parser.parseInline(e)}</h${t}>
`;
    }
    hr(e) {
      return `<hr>
`;
    }
    list(e) {
      let t = e.ordered, n = e.start, r = "";
      for (let o = 0; o < e.items.length; o++) {
        let l = e.items[o];
        r += this.listitem(l);
      }
      let s = t ? "ol" : "ul", i = t && n !== 1 ? ' start="' + n + '"' : "";
      return "<" + s + i + `>
` + r + "</" + s + `>
`;
    }
    listitem(e) {
      return `<li>${this.parser.parse(e.tokens)}</li>
`;
    }
    checkbox({ checked: e }) {
      return "<input " + (e ? 'checked="" ' : "") + 'disabled="" type="checkbox"> ';
    }
    paragraph({ tokens: e }) {
      return `<p>${this.parser.parseInline(e)}</p>
`;
    }
    table(e) {
      let t = "", n = "";
      for (let s = 0; s < e.header.length; s++) n += this.tablecell(e.header[s]);
      t += this.tablerow({ text: n });
      let r = "";
      for (let s = 0; s < e.rows.length; s++) {
        let i = e.rows[s];
        n = "";
        for (let o = 0; o < i.length; o++) n += this.tablecell(i[o]);
        r += this.tablerow({ text: n });
      }
      return r && (r = `<tbody>${r}</tbody>`), `<table>
<thead>
` + t + `</thead>
` + r + `</table>
`;
    }
    tablerow({ text: e }) {
      return `<tr>
${e}</tr>
`;
    }
    tablecell(e) {
      let t = this.parser.parseInline(e.tokens), n = e.header ? "th" : "td";
      return (e.align ? `<${n} align="${e.align}">` : `<${n}>`) + t + `</${n}>
`;
    }
    strong({ tokens: e }) {
      return `<strong>${this.parser.parseInline(e)}</strong>`;
    }
    em({ tokens: e }) {
      return `<em>${this.parser.parseInline(e)}</em>`;
    }
    codespan({ text: e }) {
      return `<code>${S(e, true)}</code>`;
    }
    br(e) {
      return "<br>";
    }
    del({ tokens: e }) {
      return `<del>${this.parser.parseInline(e)}</del>`;
    }
    link({ href: e, title: t, text: n, tokens: r, autolink: s }) {
      let i = s ? S(n, true) : this.parser.parseInline(r), o = He(e);
      if (o === null) return i;
      e = S(o, s);
      let l = '<a href="' + e + '"';
      return t && (l += ' title="' + S(t) + '"'), l += ">" + i + "</a>", l;
    }
    image({ href: e, title: t, text: n, tokens: r }) {
      r && (n = this.parser.parseInline(We(r), this.parser.textRenderer));
      let s = He(e);
      if (s === null) return S(n);
      e = s;
      let i = `<img src="${S(e)}" alt="${S(n)}"`;
      return t && (i += ` title="${S(t)}"`), i += ">", i;
    }
    text(e) {
      return "tokens" in e && e.tokens ? this.parser.parseInline(e.tokens) : "escaped" in e && e.escaped ? e.text : S(e.text);
    }
  };
  var F = class {
    constructor() {
      __publicField(this, "parser");
    }
    strong({ text: e, tokens: t }) {
      return t ? this.parser.parseInline(t, this) : e;
    }
    em({ text: e, tokens: t }) {
      return t ? this.parser.parseInline(t, this) : e;
    }
    codespan({ text: e }) {
      return e;
    }
    del({ text: e, tokens: t }) {
      return t ? this.parser.parseInline(t, this) : e;
    }
    html({ text: e }) {
      return e;
    }
    text({ text: e }) {
      return e;
    }
    link({ text: e, tokens: t }) {
      return t ? this.parser.parseInline(t, this) : e;
    }
    image({ text: e, tokens: t }) {
      return t ? this.parser.parseInline(t, this) : e;
    }
    br() {
      return `
`;
    }
    checkbox({ raw: e }) {
      return e;
    }
  };
  var I = class a {
    constructor(e) {
      __publicField(this, "options");
      __publicField(this, "renderer");
      __publicField(this, "textRenderer");
      this.options = e || E, this.options.renderer = this.options.renderer || new j(), this.renderer = this.options.renderer, this.renderer.options = this.options, this.renderer.parser = this, this.textRenderer = new F(), this.textRenderer.parser = this;
    }
    static parse(e, t) {
      return new a(t).parse(e);
    }
    static parseInline(e, t) {
      return new a(t).parseInline(e);
    }
    parse(e) {
      this.renderer.parser = this;
      let t = "";
      for (let n = 0; n < e.length; n++) {
        let r = e[n], s = this.options.extensions?.renderers;
        if (s && Object.hasOwn(s, r.type) && s[r.type]) {
          let o = r, l = s[o.type].call({ parser: this }, o);
          if (l !== false || !["space", "hr", "heading", "code", "table", "blockquote", "list", "checkbox", "html", "def", "paragraph", "text"].includes(o.type)) {
            t += l === false ? "" : l ?? "";
            continue;
          }
        }
        let i = r;
        switch (i.type) {
          case "space": {
            t += this.renderer.space(i);
            break;
          }
          case "hr": {
            t += this.renderer.hr(i);
            break;
          }
          case "heading": {
            t += this.renderer.heading(i);
            break;
          }
          case "code": {
            t += this.renderer.code(i);
            break;
          }
          case "table": {
            t += this.renderer.table(i);
            break;
          }
          case "blockquote": {
            t += this.renderer.blockquote(i);
            break;
          }
          case "list": {
            t += this.renderer.list(i);
            break;
          }
          case "checkbox": {
            t += this.renderer.checkbox(i);
            break;
          }
          case "html": {
            t += this.renderer.html(i);
            break;
          }
          case "def": {
            t += this.renderer.def(i);
            break;
          }
          case "paragraph": {
            t += this.renderer.paragraph(i);
            break;
          }
          case "text": {
            t += this.renderer.text(i);
            break;
          }
          default: {
            let o = 'Token with "' + i.type + '" type was not found.';
            if (this.options.silent) return console.error(o), "";
            throw new Error(o);
          }
        }
      }
      return t;
    }
    parseInline(e, t = this.renderer) {
      t.parser = this;
      let n = "";
      for (let r = 0; r < e.length; r++) {
        let s = e[r], i = this.options.extensions?.renderers;
        if (i && Object.hasOwn(i, s.type) && i[s.type]) {
          let l = i[s.type].call({ parser: this }, s);
          if (l !== false || !["escape", "html", "link", "image", "checkbox", "strong", "em", "codespan", "br", "del", "text"].includes(s.type)) {
            n += l === false ? "" : l ?? "";
            continue;
          }
        }
        let o = s;
        switch (o.type) {
          case "escape": {
            n += t.text(o);
            break;
          }
          case "html": {
            n += t.html(o);
            break;
          }
          case "link": {
            n += t.link(o);
            break;
          }
          case "image": {
            n += t.image(o);
            break;
          }
          case "checkbox": {
            n += t.checkbox(o);
            break;
          }
          case "strong": {
            n += t.strong(o);
            break;
          }
          case "em": {
            n += t.em(o);
            break;
          }
          case "codespan": {
            n += t.codespan(o);
            break;
          }
          case "br": {
            n += t.br(o);
            break;
          }
          case "del": {
            n += t.del(o);
            break;
          }
          case "text": {
            n += t.text(o);
            break;
          }
          default: {
            let l = 'Token with "' + o.type + '" type was not found.';
            if (this.options.silent) return console.error(l), "";
            throw new Error(l);
          }
        }
      }
      return n;
    }
  };
  var _a2;
  var B = (_a2 = class {
    constructor(e) {
      __publicField(this, "options");
      __publicField(this, "block");
      this.options = e || E;
    }
    preprocess(e) {
      return e;
    }
    postprocess(e) {
      return e;
    }
    processAllTokens(e) {
      return e;
    }
    emStrongMask(e) {
      return e;
    }
    provideLexer(e = this.block) {
      return e ? _.lex : _.lexInline;
    }
    provideParser(e = this.block) {
      return e ? I.parse : I.parseInline;
    }
  }, __publicField(_a2, "passThroughHooks", /* @__PURE__ */ new Set(["preprocess", "postprocess", "processAllTokens", "emStrongMask"])), __publicField(_a2, "passThroughHooksRespectAsync", /* @__PURE__ */ new Set(["preprocess", "postprocess", "processAllTokens"])), _a2);
  var In = /* @__PURE__ */ new Set(["options", "parser"]);
  var Cn = /* @__PURE__ */ new Set(["options", "rules", "lexer"]);
  var $n = /* @__PURE__ */ new Set(["options", "block"]);
  function X(a2, e) {
    if (Array.isArray(e)) for (let t = 0; t < e.length; t++) a2.push(e[t]);
    else a2.push(e);
  }
  var _e2, _fe_instances, t_fn2, n_fn2, _a3;
  var fe = (_a3 = class {
    constructor(...e) {
      __privateAdd(this, _fe_instances);
      __privateAdd(this, _e2, 0);
      __publicField(this, "defaults", ne());
      __publicField(this, "options", this.setOptions);
      __publicField(this, "parse", __privateMethod(this, _fe_instances, t_fn2).call(this, true));
      __publicField(this, "parseInline", __privateMethod(this, _fe_instances, t_fn2).call(this, false));
      __publicField(this, "Parser", I);
      __publicField(this, "Renderer", j);
      __publicField(this, "TextRenderer", F);
      __publicField(this, "Lexer", _);
      __publicField(this, "Tokenizer", L);
      __publicField(this, "Hooks", B);
      this.use(...e);
    }
    walkTokens(e, t) {
      return this.walkTokensWithExtensions(e, t, this.defaults.extensions);
    }
    walkTokensWithExtensions(e, t, n) {
      let r = [];
      for (let s of e) switch (X(r, t.call(this, s)), s.type) {
        case "table": {
          let i = s;
          for (let o of i.header) X(r, this.walkTokensWithExtensions(o.tokens, t, n));
          for (let o of i.rows) for (let l of o) X(r, this.walkTokensWithExtensions(l.tokens, t, n));
          break;
        }
        case "list": {
          let i = s;
          X(r, this.walkTokensWithExtensions(i.items, t, n));
          break;
        }
        default: {
          let i = s, o = n?.childTokens && Object.hasOwn(n.childTokens, i.type) ? n.childTokens[i.type] : void 0;
          o ? o.forEach((l) => {
            if (i[l]) {
              let c = i[l].flat(1 / 0);
              X(r, this.walkTokensWithExtensions(c, t, n));
            }
          }) : i.tokens && X(r, this.walkTokensWithExtensions(i.tokens, t, n));
        }
      }
      return r;
    }
    use(...e) {
      let t = this.defaults.extensions || { renderers: /* @__PURE__ */ Object.create(null), childTokens: /* @__PURE__ */ Object.create(null) };
      return e.forEach((n) => {
        let r = { ...n };
        if (r.async = this.defaults.async || r.async || false, n.extensions && (n.extensions.forEach((s) => {
          if (!s.name) throw new Error("extension name required");
          if ("renderer" in s && s.renderer) {
            let i = s.renderer, o = t.renderers[s.name];
            o ? t.renderers[s.name] = function(...l) {
              let c = i.apply(this, l);
              return c === false && (c = o.apply(this, l)), c;
            } : t.renderers[s.name] = i;
          }
          if ("tokenizer" in s && s.tokenizer) {
            if (!s.level || s.level !== "block" && s.level !== "inline") throw new Error("extension level must be 'block' or 'inline'");
            let i = t[s.level];
            i ? i.unshift(s.tokenizer) : t[s.level] = [s.tokenizer], s.start && (s.level === "block" ? t.startBlock ? t.startBlock.push(s.start) : t.startBlock = [s.start] : s.level === "inline" && (t.startInline ? t.startInline.push(s.start) : t.startInline = [s.start]));
          }
          "childTokens" in s && s.childTokens && (t.childTokens[s.name] = s.childTokens);
        }), r.extensions = t), n.renderer) {
          let s = this.defaults.renderer || new j(this.defaults);
          for (let i in n.renderer) {
            if (!(i in s) || i in Object.prototype) throw new Error(`renderer '${i}' does not exist`);
            if (In.has(i)) continue;
            let o = i, l = n.renderer[o];
            if (l === void 0) continue;
            let c = s[o];
            s[o] = (...p) => {
              let u = l.apply(s, p);
              return u === false && (u = c.apply(s, p)), u === false ? "" : u ?? "";
            };
          }
          r.renderer = s;
        }
        if (n.tokenizer) {
          let s = this.defaults.tokenizer || new L(this.defaults);
          for (let i in n.tokenizer) {
            if (!(i in s) || i in Object.prototype) throw new Error(`tokenizer '${i}' does not exist`);
            if (Cn.has(i)) continue;
            let o = i, l = n.tokenizer[o];
            if (l === void 0) continue;
            let c = s[o];
            s[o] = (...p) => {
              let u = l.apply(s, p);
              return u === false && (u = c.apply(s, p)), u;
            };
          }
          r.tokenizer = s;
        }
        if (n.hooks) {
          let s = this.defaults.hooks || new B();
          for (let i in n.hooks) {
            if (!(i in s) || i in Object.prototype) throw new Error(`hook '${i}' does not exist`);
            if ($n.has(i)) continue;
            let o = i, l = n.hooks[o];
            if (l === void 0) continue;
            let c = s[o];
            if (B.passThroughHooks.has(i)) {
              let p = B.passThroughHooksRespectAsync.has(i);
              s[o] = function(u) {
                let x = (this && typeof this == "object" ? "options" in this && this.options ? this : "lexer" in this ? this.lexer?.options?.hooks : void 0 : void 0) ?? s;
                if (p && x.options.async) return (async () => {
                  let f = await l.call(x, u);
                  return c.call(x, f);
                })();
                let b = l.call(x, u);
                return c.call(x, b);
              };
            } else s[o] = function(...p) {
              let u = this && typeof this == "object" && this.options ? this : s;
              if (u.options.async) return (async () => {
                let b = await l.apply(u, p);
                return b === false && (b = await c.apply(u, p)), b;
              })();
              let x = l.apply(u, p);
              return x === false && (x = c.apply(u, p)), x;
            };
          }
          r.hooks = s;
        }
        if (n.walkTokens) {
          let s = this.defaults.walkTokens, i = n.walkTokens;
          r.walkTokens = function(o) {
            let l = [];
            return X(l, i.call(this, o)), s && X(l, s.call(this, o)), l;
          };
        }
        this.defaults = { ...this.defaults, ...r };
      }), this;
    }
    setOptions(e) {
      return this.defaults = { ...this.defaults, ...e }, this;
    }
    lexer(e, t) {
      return _.lex(e, t ?? this.defaults);
    }
    parser(e, t) {
      return I.parse(e, t ?? this.defaults);
    }
  }, _e2 = new WeakMap(), _fe_instances = new WeakSet(), t_fn2 = function(e) {
    return (n, r) => {
      let s = { ...r }, i = { ...this.defaults, ...s }, o = __privateMethod(this, _fe_instances, n_fn2).call(this, !!i.silent, !!i.async);
      if (this.defaults.async === true && s.async === false) return o(new Error("marked(): The async option was set to true by an extension. Remove async: false from the parse options object to return a Promise."));
      if (typeof n > "u" || n === null) return o(new Error("marked(): input parameter is undefined or null"));
      if (typeof n != "string") return o(new Error("marked(): input parameter is of type " + Object.prototype.toString.call(n) + ", string expected"));
      if (i.hooks && ((i.async || __privateGet(this, _e2) || i.hooks !== this.defaults.hooks) && Object.getPrototypeOf(i.hooks) === B.prototype && (i.hooks = Object.assign(Object.create(B.prototype), i.hooks)), i.hooks.options = i, i.hooks.block = e), i.async) return (async () => {
        let c = i.hooks ? await i.hooks.preprocess(n) : n, u = await (i.hooks ? await i.hooks.provideLexer(e) : e ? _.lex : _.lexInline)(c, i), x = i.hooks ? await i.hooks.processAllTokens(u) : u;
        i.walkTokens && await Promise.all(this.walkTokensWithExtensions(x, i.walkTokens, i.extensions));
        let f = await (i.hooks ? await i.hooks.provideParser(e) : e ? I.parse : I.parseInline)(x, i);
        return i.hooks ? await i.hooks.postprocess(f) : f;
      })().catch(o);
      let l = i.hooks;
      try {
        l && (__privateWrapper(this, _e2)._++, n = l.preprocess(n));
        let p = (i.hooks ? i.hooks.provideLexer(e) : e ? _.lex : _.lexInline)(n, i);
        i.hooks && (p = i.hooks.processAllTokens(p)), i.walkTokens && this.walkTokensWithExtensions(p, i.walkTokens, i.extensions);
        let x = (i.hooks ? i.hooks.provideParser(e) : e ? I.parse : I.parseInline)(p, i);
        return i.hooks && (x = i.hooks.postprocess(x)), x;
      } catch (c) {
        return o(c);
      } finally {
        l && __privateWrapper(this, _e2)._--;
      }
    };
  }, n_fn2 = function(e, t) {
    return (n) => {
      let r = n instanceof Error ? n : new Error(String(n)), s = r.message + `
Please report this to https://github.com/markedjs/marked.`;
      if (e) {
        let i = "<p>An error occurred:</p><pre>" + S(s, true) + "</pre>";
        return t ? Promise.resolve(i) : i;
      }
      try {
        r.message = s;
      } catch {
      }
      if (t) return Promise.reject(r);
      throw r;
    };
  }, _a3);
  var ee = new fe();
  function P(a2, e) {
    return ee.parse(a2, e);
  }
  function Ln(a2, e) {
    return ee.parseInline(a2, e);
  }
  P.options = P.setOptions = function(a2) {
    return ee.setOptions(a2), P.defaults = ee.defaults, Se(P.defaults), P;
  };
  P.getDefaults = ne;
  P.defaults = E;
  function An(...a2) {
    return ee.use(...a2), P.defaults = ee.defaults, Se(P.defaults), P;
  }
  P.use = An;
  P.walkTokens = function(a2, e) {
    return ee.walkTokens(a2, e);
  };
  P.parseInline = Ln;
  P.Parser = I;
  P.parser = I.parse;
  P.Renderer = j;
  P.TextRenderer = F;
  P.Lexer = _;
  P.lexer = _.lex;
  P.Tokenizer = L;
  P.Hooks = B;
  P.parse = P;
  var Tr = P.options;
  var wr = P.setOptions;
  var Pr = P.walkTokens;
  var yr = P.parseInline;
  var _r = I.parse;
  var Ir = _.lex;

  // frontend/src/lib/markdown.ts
  function escapeHtml(value) {
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  var SAFE_URL = /^(?:https?:|mailto:|\/|#)/i;
  function sanitizeHtml(html) {
    return html.replace(/\b(?:href|src)\s*=\s*"([^"]*)"/g, (match, url) => {
      const decoded = url.replace(/&amp;/g, "&");
      return SAFE_URL.test(decoded) ? match : match.replace(url, "#");
    });
  }
  function splitFences(text) {
    const parts = text.split("```");
    return parts.map((segment, index) => ({ code: index % 2 === 1 ? segment : null, segment }));
  }
  function renderFence(block) {
    const lines = block.split("\n");
    const maybeLang = lines[0].trim();
    const info = /^(?:[\w+#.-]*)$/.test(maybeLang) ? maybeLang : "";
    const code = info ? lines.slice(1).join("\n") : block;
    const lang = info ? ` class="language-${escapeHtml(info)}"` : "";
    return `<pre><code${lang}>${escapeHtml(code)}</code></pre>`;
  }
  function restoreQuoteMarkers(escaped) {
    return escaped.replace(/^(\s*)&gt;/gm, "$1>");
  }
  function renderMarkdownHtml(text) {
    const segments = splitFences(String(text));
    const html = segments.map(({ code, segment }) => {
      if (code !== null) return renderFence(code);
      const escaped = restoreQuoteMarkers(escapeHtml(segment));
      return P.parse(escaped, { async: false });
    }).join("");
    return sanitizeHtml(html);
  }
  function renderMarkdown(text) {
    return `<div class="markdown">${renderMarkdownHtml(text)}</div>`;
  }

  // frontend/src/lib/pure.ts
  function num(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  }
  function formatBytes(bytes) {
    if (!bytes) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let n = bytes;
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i++;
    }
    return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
  }
  function parseTimestampMs(value) {
    if (!value) return null;
    const ms = new Date(value).getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  function formatDurationCompact(durationMs) {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return "0s";
    const totalSeconds = durationMs / 1e3;
    if (totalSeconds < 10) {
      return `${Math.round(totalSeconds * 10) / 10}s`;
    }
    const roundedSeconds = Math.round(totalSeconds);
    const hours = Math.floor(roundedSeconds / 3600);
    const minutes = Math.floor(roundedSeconds % 3600 / 60);
    const seconds = roundedSeconds % 60;
    if (hours > 0) {
      return `${hours}h${minutes ? `${minutes}m` : ""}${!minutes && seconds ? `${seconds}s` : ""}`;
    }
    if (minutes > 0) {
      return `${minutes}m${seconds ? `${seconds}s` : ""}`;
    }
    return `${seconds}s`;
  }
  function formatCost(dollars) {
    return `$${dollars >= 0.01 ? dollars.toFixed(2) : dollars.toFixed(4)}`;
  }
  function pickAutoPlatform(counts, order) {
    if (!counts) return null;
    for (const p of order) {
      if ((counts[p] ?? 0) > 0) return p;
    }
    return null;
  }
  function firstInformativeLine(text) {
    const joined = String(text || "");
    for (const rawLine of joined.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^[{}[\]()`"',;:.\-=|\\/*+\s]+$/.test(line)) continue;
      return line.slice(0, 200);
    }
    return joined.trim().replace(/\s+/g, " ").slice(0, 200);
  }
  function getTextContent(content) {
    return (content || []).filter((item) => item.type === "text").map((item) => item.text || "").join("\n\n");
  }
  function clusterPrefillContent(c) {
    const examples = (c.samples || c.examples || []).map((s) => String(s || "")).filter(Boolean);
    if (!examples.length) return c.pattern || "";
    let prefix = examples[0];
    for (const ex of examples.slice(1)) {
      let i = 0;
      while (i < prefix.length && i < ex.length && prefix[i] === ex[i]) i++;
      prefix = prefix.slice(0, i);
    }
    if (examples.length > 1 && prefix.trim().length >= 30 && prefix.length < examples[0].length) {
      return `${prefix.replace(/\s+$/, "")} $ARGUMENTS`;
    }
    return examples[0];
  }
  var TOOL_SUBJECT_FIELDS = [
    // Shell / command
    "command",
    "cmd",
    "code",
    "script",
    "shell",
    "bash",
    // File paths
    "file_path",
    "path",
    "file",
    "filename",
    "file_name",
    "source",
    "target",
    "destination",
    // Search / query
    "pattern",
    "query",
    "search",
    "keyword",
    "keywords",
    "regex",
    // URL / web
    "url",
    "uri",
    "endpoint",
    "link",
    // Generic
    "skill",
    "subject",
    "description",
    "prompt",
    "name",
    "title",
    "input",
    "content",
    "text",
    // Database
    "sql",
    "database",
    "db",
    "table",
    // Git
    "branch",
    "commit",
    "message"
  ];
  var TOOL_SUBJECT_MAX_CHARS = 80;
  function extractToolSubject(args) {
    if (args == null) return "";
    let raw = "";
    if (typeof args === "string") {
      raw = args;
    } else if (typeof args === "object") {
      const o = args;
      const pick = TOOL_SUBJECT_FIELDS.map((k) => o[k]).find(
        (v) => typeof v === "string" && v.trim().length > 0 || Array.isArray(v)
      );
      if (pick === void 0) return "";
      raw = Array.isArray(pick) ? String(pick[pick.length - 1] ?? "").trim() : String(pick).trim();
    }
    if (!raw) return "";
    if (raw.startsWith("{") && raw.length > 200) {
      for (const key of TOOL_SUBJECT_FIELDS) {
        const m = raw.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
        if (m) {
          try {
            const v = JSON.parse(`"${m[1]}"`);
            if (typeof v === "string" && v.trim()) raw = v.trim();
            break;
          } catch {
          }
        }
      }
    }
    const collapsed = raw.replace(/\s+/g, " ").trim();
    if (!collapsed) return "";
    return collapsed.length > TOOL_SUBJECT_MAX_CHARS ? `${collapsed.slice(0, TOOL_SUBJECT_MAX_CHARS)}…` : collapsed;
  }
  function buildTraceTurns(msgs, agentSpans = []) {
    const ts = (m) => parseTimestampMs(m.timestamp);
    const calls = /* @__PURE__ */ new Map();
    const results = /* @__PURE__ */ new Map();
    for (const m of msgs) {
      const t = ts(m);
      if (m.role === "toolCall" && m.toolCallId)
        calls.set(m.toolCallId, {
          name: m.toolName || "?",
          ts: t,
          msgId: m.id,
          estimatedDurationMs: typeof m.details === "object" && typeof m.details?.estimatedDurationMs === "number" && m.details.estimatedDurationMs > 0 ? m.details.estimatedDurationMs : null,
          args: m.details ?? null
        });
      if (m.role === "toolResult" && m.toolCallId) results.set(m.toolCallId, { ts: t, isError: !!m.isError });
      for (const c of m.content || []) {
        if ((c.type === "toolCall" || c.type === "tool_use") && c.id)
          calls.set(c.id, {
            name: c.name || "?",
            ts: t,
            msgId: m.id,
            estimatedDurationMs: typeof c.estimatedDurationMs === "number" && c.estimatedDurationMs > 0 ? c.estimatedDurationMs : null,
            args: c.arguments ?? c.input ?? null
          });
        if (c.type === "tool_result" && c.tool_use_id) results.set(c.tool_use_id, { ts: t, isError: !!c.is_error });
      }
    }
    const turns = [];
    let turn = null;
    let prevTs = null;
    for (const m of msgs) {
      const t = ts(m);
      if (!t) continue;
      if (m.role === "user") {
        const text = getTextContent(m.content || []).replace(/\s+/g, " ").trim();
        turn = { start: t, end: t, text: text.slice(0, 140) || "(user)", spans: [] };
        turns.push(turn);
        prevTs = t;
        continue;
      }
      if (!turn) {
        turn = { start: t, end: t, text: "(session start)", spans: [] };
        turns.push(turn);
        prevTs = t;
      }
      if (m.role === "assistant" && prevTs && t > prevTs) {
        const chatText = getTextContent(m.content || []);
        const u = m.usage || {};
        const inputTokens = num(u.input) || num(u.input_tokens);
        const outputTokens = num(u.output) || num(u.output_tokens);
        const cacheReadTokens = num(u.cacheRead) || num(u.cache_read);
        const cacheWriteTokens = num(u.cacheWrite) || num(u.cache_write);
        const reasoningTokens = num(u.reasoning) || num(u.reasoning_tokens);
        const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens;
        const span = {
          kind: "chat",
          label: (m.model || "model").split("/").pop(),
          start: prevTs,
          end: t,
          msgId: m.id,
          hasText: chatText.trim().length > 0
        };
        if (totalTokens > 0) {
          span.inputTokens = inputTokens || void 0;
          span.outputTokens = outputTokens || void 0;
          span.cacheReadTokens = cacheReadTokens || void 0;
          span.cacheWriteTokens = cacheWriteTokens || void 0;
          span.reasoningTokens = reasoningTokens || void 0;
          span.totalTokens = totalTokens;
        }
        turn.spans.push(span);
      }
      if (m.role !== "reasoning") prevTs = t;
      turn.end = Math.max(turn.end, t);
    }
    turns.sort((a2, b) => a2.start - b.start);
    for (const [cid, c] of calls) {
      if (!c.ts) continue;
      const r = results.get(cid);
      const measured = Boolean(r?.ts && r.ts > c.ts);
      const estimated = !measured && c.estimatedDurationMs != null;
      const end = measured ? r?.ts : c.ts + (c.estimatedDurationMs || 50);
      let owner = null;
      for (const tn2 of turns) {
        if (tn2.start <= c.ts) owner = tn2;
        else break;
      }
      if (!owner) continue;
      owner.spans.push({
        kind: r?.isError ? "tool-error" : "tool",
        label: c.name,
        start: c.ts,
        end,
        durationSource: measured ? "measured" : estimated ? "estimated" : "unknown",
        msgId: c.msgId,
        toolCallId: cid,
        subject: extractToolSubject(c.args)
      });
      owner.end = Math.max(owner.end, end);
    }
    for (const a2 of agentSpans) {
      if (!a2.start) continue;
      const end = a2.end && a2.end > a2.start ? a2.end : a2.start + 50;
      let owner = null;
      for (const tn2 of turns) {
        if (tn2.start <= a2.start) owner = tn2;
        else break;
      }
      if (!owner) continue;
      owner.spans.push({ kind: "agent", label: a2.label || a2.name, start: a2.start, end, agentName: a2.name });
      owner.end = Math.max(owner.end, end);
    }
    const SPAN_KIND_ORDER = {
      chat: 0,
      agent: 1,
      tool: 2,
      "tool-error": 3
    };
    for (const tn2 of turns) {
      tn2.spans.sort((a2, b) => {
        if (a2.start !== b.start) return a2.start - b.start;
        const ko = SPAN_KIND_ORDER[a2.kind] - SPAN_KIND_ORDER[b.kind];
        if (ko !== 0) return ko;
        return a2.label.localeCompare(b.label);
      });
      let lastTextChat = null;
      for (const s of tn2.spans) {
        if (s.kind === "chat" && s.hasText) lastTextChat = s;
      }
      if (lastTextChat) lastTextChat.isFinalReply = true;
      tn2.spans = treeifySpans(tn2.spans);
    }
    return turns.filter((tn2) => tn2.spans.length > 0);
  }
  function treeifySpans(spans) {
    const chatByMsgId = /* @__PURE__ */ new Map();
    const roots = [];
    let lastChat = null;
    for (const s of spans) {
      if (s.kind === "chat") {
        s.children = [];
        s.depth = 0;
        if (s.msgId) chatByMsgId.set(s.msgId, s);
        lastChat = s;
        roots.push(s);
      }
    }
    for (const s of spans) {
      if (s.kind === "chat") continue;
      const parent = s.msgId && chatByMsgId.get(s.msgId) || lastChat;
      if (parent) {
        s.depth = 1;
        parent.children?.push(s);
      } else {
        s.depth = 0;
        roots.push(s);
      }
    }
    for (const r of roots) {
      if (r.children) r.children.sort((a2, b) => a2.start - b.start);
    }
    return roots;
  }
  function flattenSpans(spans) {
    const out = [];
    for (const s of spans) {
      out.push(s);
      if (s.children && s.children.length > 0) out.push(...flattenSpans(s.children));
    }
    return out;
  }
  function parseToolArguments(args) {
    if (args == null) return { object: null, text: "", wasJsonString: false };
    if (typeof args === "string") {
      const trimmed = args.trim();
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed !== null && typeof parsed === "object") {
            return {
              object: parsed,
              text: JSON.stringify(parsed, null, 2),
              wasJsonString: true
            };
          }
          return { object: null, text: String(parsed), wasJsonString: true };
        } catch {
          return { object: null, text: args, wasJsonString: false };
        }
      }
      return { object: null, text: "", wasJsonString: false };
    }
    if (typeof args === "object") {
      return { object: args, text: JSON.stringify(args, null, 2), wasJsonString: false };
    }
    return { object: null, text: String(args), wasJsonString: false };
  }
  var PATCH_FILE_MARKERS = ["*** Begin Patch", "*** Update File:", "*** Add File:", "*** Delete File:", "diff --git "];
  function detectPatch(text) {
    if (!text) return false;
    const lines = text.split("\n");
    const hasFileHeader = lines.some((l) => PATCH_FILE_MARKERS.some((m) => l.includes(m)));
    const hasHunk = lines.some((l) => l.startsWith("@@"));
    const hasChange = lines.some((l) => l.startsWith("+") || l.startsWith("-"));
    return hasFileHeader && (hasHunk || hasChange);
  }
  function extractEmbeddedPatch(text) {
    if (!text) return null;
    if (!text.includes("*** ") && !text.includes("diff --git") && !text.includes("@@")) return null;
    const re2 = /"((?:[^"\\]|\\.)*)"/g;
    let m;
    while (m = re2.exec(text)) {
      const body = m[1];
      if (!body.includes("*** ") && !body.includes("diff --git") && !body.includes("@@")) continue;
      try {
        const decoded = JSON.parse(`"${body}"`);
        if (typeof decoded === "string" && decoded.length > 10 && detectPatch(decoded)) return decoded;
      } catch {
      }
    }
    return null;
  }
  function diffLineSegments(text) {
    const lines = text.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    return lines.map((line) => {
      if (line.startsWith("*** ") || line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("index "))
        return { type: "file", text: line };
      if (line.startsWith("@@")) return { type: "hunk", text: line };
      if (line.startsWith("+")) return { type: "add", text: line };
      if (line.startsWith("-")) return { type: "del", text: line };
      return { type: "context", text: line };
    });
  }

  // frontend/src/lib/mergeDetail.ts
  function messageMergeKey(message, platform) {
    const scope = platform ? `${platform}|` : "";
    if (message.id) {
      const kind = ["toolCall", "toolResult"].includes(message.role) ? `|${message.role}` : "";
      return `${scope}id:${message.id}${kind}`;
    }
    const text = getTextContent(message.content) || "";
    return [
      `${scope}noid`,
      message.timestamp || "",
      message.role || "",
      message.toolCallId || "",
      message.toolName || "",
      text.length,
      text.slice(0, 64)
    ].join("|");
  }
  function mergeSessionDetailPages(current, next, platform) {
    if (!current?.messagePage || !next.messagePage) return next;
    const nextIsEarlier = next.messagePage.start < current.messagePage.start;
    const earliest = nextIsEarlier ? next.messagePage : current.messagePage;
    const ordered = nextIsEarlier ? [...next.messages, ...current.messages] : [...current.messages, ...next.messages];
    const seen = /* @__PURE__ */ new Set();
    const messages = ordered.filter((message) => {
      const key = messageMergeKey(message, platform);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return {
      ...next,
      messages,
      messagePage: {
        ...next.messagePage,
        start: Math.min(current.messagePage.start, next.messagePage.start),
        end: Math.max(current.messagePage.end, next.messagePage.end),
        loadedCount: messages.length,
        hasMoreBefore: earliest.start > 0 && earliest.hasMoreBefore,
        nextBefore: earliest.start > 0 ? earliest.nextBefore : null
      }
    };
  }
  return __toCommonJS(legacy_pure_exports);
})();

(function (root, api) {
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    for (var key in api) root[key] = api[key];
  }
})(typeof window !== 'undefined' ? window : globalThis, __axrPure);
