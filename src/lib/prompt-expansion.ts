import { fillPromptBody } from "./prompt-template";
import type { Agent, Skill } from "./types";

interface SkillRef {
  raw: string;
  skillName: string;
  args: string[];
}

interface InlineCodeSpan {
  start: number;
  end: number;
  ticks: number;
  content: string;
}

interface ParserState {
  fence: { char: "`" | "~"; len: number } | null;
  listBlock: {
    headerIndent: number;
    headerIsListItem: boolean;
    firstItemIndent: number | null;
    sawBlankLine: boolean;
  } | null;
}

interface ParsedLineRefs {
  kind: "standalone-single" | "standalone-plural" | "inline" | "none";
  refs: SkillRef[];
}

interface QueueEntry {
  skill: Skill;
  label: string;
  args: string[];
  ancestors: ReadonlySet<string>;
}

const CLOSING_FENCE_RE = /^\s*(`{3,}|~{3,})\s*$/;
const OPENING_BACKTICK_FENCE_RE = /^\s*(`{3,})[^`]*$/;
const OPENING_TILDE_FENCE_RE = /^\s*(~{3,}).*$/;
const BULLET_LINE_RE = /^[ \t]*(?:[-*]|\d+\.)\s+(.*)$/;
const STANDALONE_SINGLE_HEAD_RE = /^\*{0,2}use skill:?\*{0,2}:?\s+$/i;
const STANDALONE_PLURAL_HEAD_RE = /^\*{0,2}use skills:?\*{0,2}:?\s+/i;
const PLURAL_REMAINDER_RE = /^(?:[\s,;]|(?:\b(?:and|then)\b))*$/i;
const LIST_BLOCK_HEADER_RE =
  /(?<!-)\buse skills?\*{0,2}(?::\*{0,2}|(?:\s*,\s*in order|\s*\([^)\uE000]*\))\*{0,2}:\*{0,2})(?:\s*\([^)\uE000]*\))?\s*$/i;
const FORM1_INLINE_USE_SKILL_RE = /(?<![\w-])\*{0,2}(?<!-)\buse skill:?\*{0,2}:?\s*(?=\uE000)/gi;
const FORM2_INLINE_USE_SKILLS_RE = /(?<![\w-])\*{0,2}(?<!-)\buse skills(?::\*{0,2}|\*{0,2}:|\*{0,2}\s+(?=\uE000))/gi;
const FORM4_SINGULAR_RE = /(?<!-)\bskill\b[:\s*]*(?=\uE000)/gi;
const FORM4_PLURAL_RE = /(?<!-)\bskills\b[:\s*]*(?=\uE000)/gi;
const FORM5_AFTER_SPAN_RE = /^\s*\*{0,2}skills?\b(?!-)/i;
const SENTENCE_END_TRAIL_RE = /^[*"'_]*(?:$|\s)/;
const PLURAL_SEP_STICKY_RE = /(?:[\s,;]+|\b(?:and|then)\b)+/iy;
const COMMENTARY_DASH_RE = /\s[—–]\s/;

// ─────────────────────────────────────────────────────────────────────────────
// Argument tokenization & skill resolution

export function tokenizeDirectiveArgs(rest: string): string[] {
  const trimmed = rest.trim();
  if (!trimmed) return [];

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];

    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    const prevRawChar = i > 0 ? trimmed[i - 1] : "";
    if ((ch === '"' || ch === "'") && (!inToken || prevRawChar === ":" || prevRawChar === "=")) {
      quote = ch;
      inToken = true;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return trimmed.split(/\s+/);
  }

  if (inToken) {
    tokens.push(current);
  }

  return tokens;
}

function parseSkillRef(rawSpan: string): SkillRef | null {
  const raw = rawSpan.trim();
  if (!raw) return null;
  const match = raw.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const skillName = match[1];
  const rest = match[2] ?? "";
  return {
    raw,
    skillName,
    args: rest ? tokenizeDirectiveArgs(rest) : [],
  };
}

function parentSkillDir(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash <= 0) return "";
  const parentSlash = normalized.lastIndexOf("/", lastSlash - 1);
  if (parentSlash < 0) return "";
  return parentSlash === 0 ? "/" : normalized.slice(0, parentSlash);
}

export function resolveSkill(
  name: string,
  currentSkill: Skill,
  targetAgent: Agent,
  byName: ReadonlyMap<string, readonly Skill[]>,
): Skill | undefined {
  const candidates = byName.get(name);
  if (!candidates || candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];

  const currentDir = parentSkillDir(currentSkill.filePath);
  if (currentDir !== "") {
    const sibling = candidates.find((candidate) => parentSkillDir(candidate.filePath) === currentDir);
    if (sibling) return sibling;
  }

  const agentMatch = candidates.find((candidate) => (candidate.agents ?? [candidate.agent]).includes(targetAgent));
  if (agentMatch) return agentMatch;

  return candidates[0];
}

// ─────────────────────────────────────────────────────────────────────────────
// Line & block reference parser

function createParserState(): ParserState {
  return { fence: null, listBlock: null };
}

function measureIndent(line: string): number {
  let indent = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") {
      indent += 1;
    } else if (line[i] === "\t") {
      indent += 4;
    } else {
      break;
    }
  }
  return indent;
}

function endsWithUsePrefix(text: string, index: number): boolean {
  let i = index;
  let stars = 0;
  while (i > 0 && stars < 2 && text[i - 1] === "*") {
    i -= 1;
    stars += 1;
  }
  while (i > 0 && /\s/.test(text[i - 1])) {
    i -= 1;
  }
  return i >= 3 && text.slice(i - 3, i).toLowerCase() === "use";
}

function scanInlineCodeSpans(line: string): { spans: InlineCodeSpan[]; masked: string } {
  const safeLine = line.includes("\uE000") ? line.replace(/\uE000/g, "\uFFFD") : line;
  if (!line.includes("`")) {
    return { spans: [], masked: safeLine };
  }

  const spans: InlineCodeSpan[] = [];
  const unclosedTicks = new Set<number>();
  let i = 0;

  while (i < line.length) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }

    const openStart = i;
    while (i < line.length && line[i] === "`") {
      i += 1;
    }
    const ticks = i - openStart;
    if (unclosedTicks.has(ticks)) continue;

    let found = false;
    let j = i;
    while (j < line.length) {
      if (line[j] !== "`") {
        j += 1;
        continue;
      }
      const closeStart = j;
      while (j < line.length && line[j] === "`") {
        j += 1;
      }
      if (j - closeStart === ticks) {
        spans.push({
          start: openStart,
          end: j,
          ticks,
          content: line.slice(openStart + ticks, closeStart),
        });
        i = j;
        found = true;
        break;
      }
    }

    if (!found) {
      unclosedTicks.add(ticks);
    }
  }

  if (spans.length === 0) {
    return { spans, masked: safeLine };
  }

  let masked = "";
  let cursor = 0;
  for (const span of spans) {
    masked += safeLine.slice(cursor, span.start);
    masked += "\uE000".repeat(span.end - span.start);
    cursor = span.end;
  }
  masked += safeLine.slice(cursor);

  return { spans, masked };
}

function parseLineRefs(rawLine: string, parserState: ParserState, knownNames: ReadonlySet<string>): ParsedLineRefs {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

  if (parserState.fence !== null) {
    const closingMatch = line.match(CLOSING_FENCE_RE);
    if (
      closingMatch &&
      closingMatch[1][0] === parserState.fence.char &&
      closingMatch[1].length >= parserState.fence.len
    ) {
      parserState.fence = null;
    }
    return { kind: "none", refs: [] };
  }

  const backtickFence = line.match(OPENING_BACKTICK_FENCE_RE);
  if (backtickFence) {
    parserState.fence = { char: "`", len: backtickFence[1].length };
    parserState.listBlock = null;
    return { kind: "none", refs: [] };
  }

  const tildeFence = line.match(OPENING_TILDE_FENCE_RE);
  if (tildeFence) {
    parserState.fence = { char: "~", len: tildeFence[1].length };
    parserState.listBlock = null;
    return { kind: "none", refs: [] };
  }

  const trimmed = line.trim();
  const indent = measureIndent(line);
  const bulletMatch = line.match(BULLET_LINE_RE);

  if (parserState.listBlock !== null) {
    if (trimmed === "") {
      if (parserState.listBlock.firstItemIndent === null && !parserState.listBlock.sawBlankLine) {
        parserState.listBlock.sawBlankLine = true;
      } else {
        parserState.listBlock = null;
      }
      return { kind: "none", refs: [] };
    }

    const { headerIndent, headerIsListItem, firstItemIndent } = parserState.listBlock;
    if (!bulletMatch) {
      if (firstItemIndent !== null && indent > firstItemIndent && !trimmed.startsWith("#")) {
        return { kind: "none", refs: [] };
      }
      parserState.listBlock = null;
    } else {
      const dedented =
        (headerIsListItem && indent <= headerIndent) || (firstItemIndent !== null && indent < firstItemIndent);
      if (dedented) {
        parserState.listBlock = null;
      } else {
        if (parserState.listBlock.firstItemIndent === null) {
          parserState.listBlock.firstItemIndent = indent;
        }
        if (indent > parserState.listBlock.firstItemIndent) {
          return { kind: "none", refs: [] };
        }

        const { spans, masked } = scanInlineCodeSpans(line);
        const bodyStart = line.length - bulletMatch[1].length;
        const dashOffset = masked.slice(bodyStart).search(COMMENTARY_DASH_RE);
        const limit = dashOffset >= 0 ? bodyStart + dashOffset : line.length;
        const refs: SkillRef[] = [];
        for (const span of spans) {
          if (span.ticks !== 1 || span.start < bodyStart || span.end > limit) continue;
          const ref = parseSkillRef(span.content);
          if (ref && knownNames.has(ref.skillName)) {
            refs.push(ref);
          }
        }
        return refs.length > 0 ? { kind: "inline", refs } : { kind: "none", refs: [] };
      }
    }
  }

  if (indent >= 4 && !bulletMatch) {
    return { kind: "none", refs: [] };
  }

  if (!/skill/i.test(line)) {
    return { kind: "none", refs: [] };
  }

  const { spans, masked } = scanInlineCodeSpans(line);

  if (indent === 0 && spans.length > 0) {
    if (
      spans.length === 1 &&
      spans[0].ticks === 1 &&
      STANDALONE_SINGLE_HEAD_RE.test(line.slice(0, spans[0].start)) &&
      line.slice(spans[0].end).trim() === ""
    ) {
      const ref = parseSkillRef(spans[0].content);
      if (ref && knownNames.has(ref.skillName)) {
        return { kind: "standalone-single", refs: [ref] };
      }
      return { kind: "none", refs: [] };
    }

    if (spans.every((span) => span.ticks === 1)) {
      const pluralHead = masked.match(STANDALONE_PLURAL_HEAD_RE);
      if (pluralHead) {
        const remainder = masked.slice(pluralHead[0].length).replace(/\uE000+/g, " ");
        if (PLURAL_REMAINDER_RE.test(remainder)) {
          const refs = spans.map((span) => parseSkillRef(span.content)).filter((ref): ref is SkillRef => ref !== null);
          if (refs.some((ref) => knownNames.has(ref.skillName))) {
            return { kind: "standalone-plural", refs };
          }
          return { kind: "none", refs: [] };
        }
      }
    }
  }

  const headerMatch = masked.match(LIST_BLOCK_HEADER_RE);
  if (headerMatch) {
    parserState.listBlock = {
      headerIndent: indent,
      headerIsListItem: bulletMatch !== null,
      firstItemIndent: null,
      sawBlankLine: false,
    };
  }

  if (spans.length === 0) {
    return { kind: "none", refs: [] };
  }

  const inlineLimit = headerMatch?.index ?? masked.length;
  const maskedPrefix = inlineLimit === masked.length ? masked : masked.slice(0, inlineLimit);
  const allSpansByStart = new Map<number, InlineCodeSpan>();
  const singleSpans: InlineCodeSpan[] = [];
  const singleSpansByStart = new Map<number, InlineCodeSpan>();

  for (const span of spans) {
    if (span.end > inlineLimit) break;
    allSpansByStart.set(span.start, span);
    if (span.ticks === 1) {
      singleSpans.push(span);
      singleSpansByStart.set(span.start, span);
    }
  }

  if (singleSpans.length === 0) {
    return { kind: "none", refs: [] };
  }

  const seenStartIndices = new Set<number>();
  const hits: Array<{ startIndex: number; ref: SkillRef }> = [];

  function addSpan(span: InlineCodeSpan | undefined) {
    if (!span || span.ticks !== 1 || seenStartIndices.has(span.start)) return;
    const ref = parseSkillRef(span.content);
    if (!ref || !knownNames.has(ref.skillName)) return;
    seenStartIndices.add(span.start);
    hits.push({ startIndex: span.start, ref });
  }

  for (const match of maskedPrefix.matchAll(FORM1_INLINE_USE_SKILL_RE)) {
    addSpan(singleSpansByStart.get((match.index ?? 0) + match[0].length));
  }

  let scannedUntil = 0;
  for (const match of maskedPrefix.matchAll(FORM2_INLINE_USE_SKILLS_RE)) {
    let pos = (match.index ?? 0) + match[0].length;
    if (pos < scannedUntil) continue;
    let parenDepth = 0;

    while (pos < maskedPrefix.length) {
      const ch = maskedPrefix[pos];
      if (ch === "\uE000") {
        const span = allSpansByStart.get(pos);
        if (span) {
          addSpan(span);
          pos = span.end;
          continue;
        }
      } else if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth -= 1;
      } else if (ch === "|") {
        break;
      } else if (
        parenDepth === 0 &&
        (ch === "." || ch === "!" || ch === "?") &&
        SENTENCE_END_TRAIL_RE.test(maskedPrefix.slice(pos + 1, pos + 5))
      ) {
        break;
      }
      pos += 1;
    }
    if (pos > scannedUntil) {
      scannedUntil = pos;
    }
  }

  for (const match of maskedPrefix.matchAll(FORM4_SINGULAR_RE)) {
    const start = match.index ?? 0;
    if (endsWithUsePrefix(maskedPrefix, start)) continue;
    addSpan(singleSpansByStart.get(start + match[0].length));
  }

  for (const match of maskedPrefix.matchAll(FORM4_PLURAL_RE)) {
    const start = match.index ?? 0;
    if (endsWithUsePrefix(maskedPrefix, start)) continue;

    let pos = start + match[0].length;
    while (pos < maskedPrefix.length) {
      const span = singleSpansByStart.get(pos);
      if (!span) break;
      addSpan(span);
      pos = span.end;

      PLURAL_SEP_STICKY_RE.lastIndex = pos;
      const sepMatch = PLURAL_SEP_STICKY_RE.exec(maskedPrefix);
      if (!sepMatch) break;
      pos = PLURAL_SEP_STICKY_RE.lastIndex;
    }
  }

  for (const span of singleSpans) {
    if (FORM5_AFTER_SPAN_RE.test(maskedPrefix.slice(span.end))) {
      addSpan(span);
    }
  }

  if (hits.length === 0) {
    return { kind: "none", refs: [] };
  }

  hits.sort((a, b) => a.startIndex - b.startIndex);
  return { kind: "inline", refs: hits.map((hit) => hit.ref) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Inline & BFS prompt expansion

function invocationKey(filePath: string, args: readonly string[]): string {
  return args.length === 0 ? filePath : `${filePath}\0${args.length}\0${args.join("\0")}`;
}

export function expandSkillPrompt(
  skill: Skill,
  allSkills: readonly Skill[],
  targetAgent: Agent,
  outerArgs?: string[],
): string {
  if (!skill.body) return "";

  const rootBody = outerArgs ? fillPromptBody(skill.body, outerArgs) : skill.body;
  if (!rootBody) return "";

  const byName = new Map<string, Skill[]>();
  for (const candidate of allSkills) {
    const bucket = byName.get(candidate.name);
    if (bucket) {
      bucket.push(candidate);
    } else {
      byName.set(candidate.name, [candidate]);
    }
  }
  const knownNames = new Set<string>(byName.keys());

  const emittedKeys = new Set<string>([invocationKey(skill.filePath, outerArgs ?? [])]);
  const queue: QueueEntry[] = [];
  const appendedSections: Array<{ label: string; body: string }> = [];

  function claimTarget(
    currentSkill: Skill,
    ref: SkillRef,
    ancestors: ReadonlySet<string>,
  ): { target: Skill; nextAncestors: ReadonlySet<string> } | undefined {
    const target = resolveSkill(ref.skillName, currentSkill, targetAgent, byName);
    if (!target?.body) return undefined;
    if (ancestors.has(target.filePath)) return undefined;

    const key = invocationKey(target.filePath, ref.args);
    if (emittedKeys.has(key)) return undefined;

    emittedKeys.add(key);
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(target.filePath);
    return { target, nextAncestors };
  }

  function expandStandaloneRef(currentSkill: Skill, ref: SkillRef, ancestors: ReadonlySet<string>): string | undefined {
    const claimed = claimTarget(currentSkill, ref, ancestors);
    if (!claimed) return undefined;
    const childBody = ref.args.length > 0 ? fillPromptBody(claimed.target.body!, ref.args) : claimed.target.body!;
    return expandBodyLines(claimed.target, childBody, claimed.nextAncestors);
  }

  function expandBodyLines(currentSkill: Skill, rawBody: string, ancestors: ReadonlySet<string>): string {
    const parserState = createParserState();
    const bodyHasCrlf = rawBody.includes("\r\n");
    const lines = rawBody.split("\n");
    const outputLines: string[] = [];

    for (const line of lines) {
      const parsed = parseLineRefs(line, parserState, knownNames);

      if (parsed.kind === "none") {
        outputLines.push(line);
        continue;
      }

      if (parsed.kind === "inline") {
        outputLines.push(line);
        for (const ref of parsed.refs) {
          const claimed = claimTarget(currentSkill, ref, ancestors);
          if (!claimed) continue;
          queue.push({ skill: claimed.target, label: ref.raw, args: ref.args, ancestors: claimed.nextAncestors });
        }
        continue;
      }

      const trailingCr = line.endsWith("\r");

      if (parsed.kind === "standalone-single") {
        const expanded = expandStandaloneRef(currentSkill, parsed.refs[0], ancestors);
        if (expanded === undefined) {
          outputLines.push(line);
        } else {
          const normalized = bodyHasCrlf ? expanded.replace(/\r?\n/g, "\r\n") : expanded;
          outputLines.push(trailingCr ? `${normalized}\r` : normalized);
        }
        continue;
      }

      let expandedCount = 0;
      const parts: string[] = [];
      for (const ref of parsed.refs) {
        const expanded = expandStandaloneRef(currentSkill, ref, ancestors);
        if (expanded !== undefined) {
          expandedCount += 1;
          parts.push(expanded);
        } else {
          parts.push(`**Use skill:** \`${ref.raw}\``);
        }
      }
      if (expandedCount === 0) {
        outputLines.push(line);
      } else {
        const joined = parts.join("\n\n");
        const normalized = bodyHasCrlf ? joined.replace(/\r?\n/g, "\r\n") : joined;
        outputLines.push(trailingCr ? `${normalized}\r` : normalized);
      }
    }

    return outputLines.join("\n");
  }

  const expandedRoot = expandBodyLines(skill, rootBody, new Set([skill.filePath]));

  for (let head = 0; head < queue.length; head++) {
    const entry = queue[head];
    const rawChildBody = entry.args.length > 0 ? fillPromptBody(entry.skill.body!, entry.args) : entry.skill.body!;
    const expandedChildBody = expandBodyLines(entry.skill, rawChildBody, entry.ancestors);
    appendedSections.push({ label: entry.label, body: expandedChildBody });
  }

  if (appendedSections.length === 0) {
    return expandedRoot;
  }

  const eol = rootBody.includes("\r\n") ? "\r\n" : "\n";
  return [
    expandedRoot,
    ...appendedSections.map(
      (section) => `---${eol}${eol}# Referenced skill: \`${section.label}\`${eol}${eol}${section.body}`,
    ),
  ].join(`${eol}${eol}`);
}
