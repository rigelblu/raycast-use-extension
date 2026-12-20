import { fillPromptBody } from "./prompt-template";
import type { Agent, Skill } from "./types";

export interface SkillRef {
  raw: string;
  skillName: string;
  args: string[];
}

export interface ParserState {
  fence: { char: "`" | "~"; len: number } | null;
  listBlock: { headerIndent: number; headerIsListItem: boolean; firstItemIndent: number | null } | null;
}

export interface ParsedLineRefs {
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
const STANDALONE_SINGLE_RE = /^\*{0,2}use skill:?\*{0,2}:?\s+`([^`]+)`\s*$/i;
const STANDALONE_PLURAL_RE = /^\*{0,2}use skills:?\*{0,2}:?\s+(.+)$/i;
const PLURAL_REMAINDER_RE = /^(?:[\s,;]|(?:\b(?:and|then)\b))*$/i;
const LIST_BLOCK_HEADER_RE = /\buse skills?\b[^`:]*:(?:\*{0,2})(?:\s*\([^)`]*\))?\s*$/i;
const FORM1_INLINE_USE_SKILL_RE = /(?<![\w`])\*{0,2}\buse skill:?\*{0,2}:?\s*(`([^`]+)`)/gi;
const FORM2_INLINE_USE_SKILLS_RE = /(?<![\w`])\*{0,2}\buse skills:?\*{0,2}:?/gi;
const FORM4_SINGULAR_RE = /(?<!use\s)\bskill\b[:\s*]*(`([^`]+)`)/gi;
const FORM4_PLURAL_RE = /(?<!use\s)\bskills\b[:\s*]*(?=`)/gi;
const FORM5_AFTER_BACKTICK_RE = /(`([^`]+)`)\s*\*{0,2}skills?\b/gi;
const BACKTICK_SPAN_RE = /`([^`]+)`/g;
const BACKTICK_SPAN_STICKY_RE = /`([^`]+)`/y;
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

export function createParserState(): ParserState {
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

function extractKnownBacktickRefs(segment: string, knownNames: ReadonlySet<string>): SkillRef[] {
  const refs: SkillRef[] = [];
  for (const match of segment.matchAll(BACKTICK_SPAN_RE)) {
    const ref = parseSkillRef(match[1]);
    if (ref && knownNames.has(ref.skillName)) {
      refs.push(ref);
    }
  }
  return refs;
}

export function parseLineRefs(
  rawLine: string,
  parserState: ParserState,
  knownNames: ReadonlySet<string>,
): ParsedLineRefs {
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
  if (parserState.listBlock !== null) {
    if (trimmed === "") {
      parserState.listBlock = null;
      return { kind: "none", refs: [] };
    }

    const indent = measureIndent(line);
    const bulletMatch = line.match(BULLET_LINE_RE);
    const { headerIndent, headerIsListItem, firstItemIndent } = parserState.listBlock;
    const dedented =
      (headerIsListItem && indent <= headerIndent) || (firstItemIndent !== null && indent < firstItemIndent);

    if (trimmed.startsWith("#") || !bulletMatch || dedented) {
      parserState.listBlock = null;
    } else {
      if (parserState.listBlock.firstItemIndent === null) {
        parserState.listBlock.firstItemIndent = indent;
      }
      if (indent > parserState.listBlock.firstItemIndent) {
        return { kind: "none", refs: [] };
      }

      const content = bulletMatch[1];
      const dashIndex = content.search(COMMENTARY_DASH_RE);
      const targetSegment = dashIndex >= 0 ? content.slice(0, dashIndex) : content;
      const refs = extractKnownBacktickRefs(targetSegment, knownNames);
      return refs.length > 0 ? { kind: "inline", refs } : { kind: "none", refs: [] };
    }
  }

  const singleMatch = trimmed.match(STANDALONE_SINGLE_RE);
  if (singleMatch) {
    const ref = parseSkillRef(singleMatch[1]);
    if (ref && knownNames.has(ref.skillName)) {
      return { kind: "standalone-single", refs: [ref] };
    }
    return { kind: "none", refs: [] };
  }

  const pluralMatch = trimmed.match(STANDALONE_PLURAL_RE);
  if (pluralMatch) {
    const rest = pluralMatch[1];
    const rawSpans = [...rest.matchAll(BACKTICK_SPAN_RE)].map((m) => m[1]);
    if (rawSpans.length > 0) {
      const remainder = rest.replace(BACKTICK_SPAN_RE, " ");
      if (PLURAL_REMAINDER_RE.test(remainder)) {
        const refs = rawSpans.map(parseSkillRef).filter((ref): ref is SkillRef => ref !== null);
        if (refs.some((ref) => knownNames.has(ref.skillName))) {
          return { kind: "standalone-plural", refs };
        }
        return { kind: "none", refs: [] };
      }
    }
  }

  if (LIST_BLOCK_HEADER_RE.test(line)) {
    parserState.listBlock = {
      headerIndent: measureIndent(line),
      headerIsListItem: BULLET_LINE_RE.test(line),
      firstItemIndent: null,
    };
    return { kind: "none", refs: [] };
  }

  if (!line.includes("`")) {
    return { kind: "none", refs: [] };
  }

  const seenStartIndices = new Set<number>();
  const hits: Array<{ startIndex: number; ref: SkillRef }> = [];

  function addSpan(startIndex: number, rawSpan: string) {
    if (seenStartIndices.has(startIndex)) return;
    const ref = parseSkillRef(rawSpan);
    if (!ref || !knownNames.has(ref.skillName)) return;
    seenStartIndices.add(startIndex);
    hits.push({ startIndex, ref });
  }

  for (const match of line.matchAll(FORM1_INLINE_USE_SKILL_RE)) {
    const backtickIndex = (match.index ?? 0) + match[0].length - match[1].length;
    addSpan(backtickIndex, match[2]);
  }

  for (const match of line.matchAll(FORM2_INLINE_USE_SKILLS_RE)) {
    const tailStart = (match.index ?? 0) + match[0].length;
    for (const spanMatch of line.slice(tailStart).matchAll(BACKTICK_SPAN_RE)) {
      addSpan(tailStart + (spanMatch.index ?? 0), spanMatch[1]);
    }
    break;
  }

  for (const match of line.matchAll(FORM4_SINGULAR_RE)) {
    const backtickIndex = (match.index ?? 0) + match[0].length - match[1].length;
    addSpan(backtickIndex, match[2]);
  }

  for (const match of line.matchAll(FORM4_PLURAL_RE)) {
    let pos = (match.index ?? 0) + match[0].length;
    while (pos < line.length) {
      BACKTICK_SPAN_STICKY_RE.lastIndex = pos;
      const spanMatch = BACKTICK_SPAN_STICKY_RE.exec(line);
      if (!spanMatch) break;
      addSpan(pos, spanMatch[1]);
      pos = BACKTICK_SPAN_STICKY_RE.lastIndex;

      PLURAL_SEP_STICKY_RE.lastIndex = pos;
      const sepMatch = PLURAL_SEP_STICKY_RE.exec(line);
      if (!sepMatch) break;
      pos = PLURAL_SEP_STICKY_RE.lastIndex;
    }
  }

  for (const match of line.matchAll(FORM5_AFTER_BACKTICK_RE)) {
    addSpan(match.index ?? 0, match[2]);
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
  return `${filePath}\0${args.join("\0")}`;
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

  function expandStandaloneRef(currentSkill: Skill, ref: SkillRef, ancestors: ReadonlySet<string>): string | undefined {
    const target = resolveSkill(ref.skillName, currentSkill, targetAgent, byName);
    if (!target?.body) return undefined;
    if (ancestors.has(target.filePath)) return undefined;

    const key = invocationKey(target.filePath, ref.args);
    if (emittedKeys.has(key)) return undefined;

    emittedKeys.add(key);
    const childBody = ref.args.length > 0 ? fillPromptBody(target.body, ref.args) : target.body;
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(target.filePath);
    return expandBodyLines(target, childBody, nextAncestors);
  }

  function expandBodyLines(currentSkill: Skill, rawBody: string, ancestors: ReadonlySet<string>): string {
    const parserState = createParserState();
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
          const target = resolveSkill(ref.skillName, currentSkill, targetAgent, byName);
          if (!target?.body) continue;
          if (ancestors.has(target.filePath)) continue;

          const key = invocationKey(target.filePath, ref.args);
          if (emittedKeys.has(key)) continue;

          emittedKeys.add(key);
          const nextAncestors = new Set(ancestors);
          nextAncestors.add(target.filePath);
          queue.push({ skill: target, label: ref.raw, args: ref.args, ancestors: nextAncestors });
        }
        continue;
      }

      if (parsed.kind === "standalone-single") {
        const expanded = expandStandaloneRef(currentSkill, parsed.refs[0], ancestors);
        outputLines.push(expanded ?? line);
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
      outputLines.push(expandedCount > 0 ? parts.join("\n\n") : line);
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

  return [
    expandedRoot,
    ...appendedSections.map((section) => `---\n\n# Referenced skill: \`${section.label}\`\n\n${section.body}`),
  ].join("\n\n");
}
