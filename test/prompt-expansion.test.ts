import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { expandSkillPrompt, resolveSkill, tokenizeDirectiveArgs } from "../src/lib/prompt-expansion";
import { loadAllSkills } from "../src/lib/skill-discovery";
import type { Agent, Skill } from "../src/lib/types";

function makeSkill(
  name: string,
  body?: string,
  overrides: Partial<Pick<Skill, "agent" | "agents" | "filePath" | "argumentHint">> = {},
): Skill {
  const agent: Agent = overrides.agent ?? "claude-code";
  return {
    name,
    description: `${name} description`,
    agent,
    agents: overrides.agents ?? [agent],
    filePath: overrides.filePath ?? `/skills/${name}/SKILL.md`,
    ...(body !== undefined ? { body } : {}),
    ...(overrides.argumentHint !== undefined ? { argumentHint: overrides.argumentHint } : {}),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Inline replacement & appended sections

test("returns reference-free bodies byte-for-byte unchanged, including CRLF", () => {
  const skill = makeSkill("plain", "Line one\r\nLine two\r\nUse `cmux notify` and `wrangler pipelines`.");
  const cmux = makeSkill("cmux", "CMUX BODY");
  const wrangler = makeSkill("wrangler", "WRANGLER BODY");

  assert.equal(expandSkillPrompt(skill, [skill, cmux, wrangler], "claude-code"), skill.body);
  assert.equal(expandSkillPrompt(makeSkill("empty"), [cmux], "claude-code"), "");
});

test("replaces standalone single Use skill directives inline without wrapper headers and preserves CRLF", () => {
  const child = makeSkill("convo-very-best", "Give me your very best!");
  const parent = makeSkill("convo-is-very-best", "**Use skill:** `convo-very-best`\n\nIs this your very best answer?");

  const result = expandSkillPrompt(parent, [parent, child], "claude-code");
  assert.equal(result, "Give me your very best!\n\nIs this your very best answer?");
  assert.ok(!result.includes("# Referenced skill:"));

  const multiLineChild = makeSkill("multi", "Line A\nLine B");
  const crlfParent = makeSkill("crlf-parent", "Intro\r\n**Use skill:** `multi`\r\nOutro");
  assert.equal(
    expandSkillPrompt(crlfParent, [crlfParent, multiLineChild], "claude-code"),
    "Intro\r\nLine A\r\nLine B\r\nOutro",
  );

  const trimmedCrlfParent = makeSkill("crlf-eof", "Intro\r\n**Use skill:** `multi`");
  assert.equal(
    expandSkillPrompt(trimmedCrlfParent, [trimmedCrlfParent, multiLineChild], "claude-code"),
    "Intro\r\nLine A\r\nLine B",
  );
});

test("handles standalone plural directives with comma, and, then, partial expansion, and 0-expanded verbatim fallback", () => {
  const a = makeSkill("skill-a", "BODY A");
  const b = makeSkill("skill-b", "BODY B ($0)");
  const c = makeSkill("skill-c", "BODY C");

  const commaThen = makeSkill("outer", "**Use skills:** `skill-a`, then `skill-b hello` and `skill-c`\n\nDone.");
  assert.equal(
    expandSkillPrompt(commaThen, [commaThen, a, b, c], "claude-code"),
    "BODY A\n\nBODY B (hello)\n\nBODY C\n\nDone.",
  );

  const partial = makeSkill("partial", "**Use skills:** `skill-a`, `missing-skill`, `skill-c`");
  assert.equal(
    expandSkillPrompt(partial, [partial, a, c], "claude-code"),
    "BODY A\n\n**Use skill:** `missing-skill`\n\nBODY C",
  );

  const allAlreadyEmitted = makeSkill(
    "repeat-plural",
    "**Use skill:** `skill-a`\n\n**Use skill:** `skill-c`\n\n**Use skills:** `skill-a`, then `skill-c`",
  );
  assert.equal(
    expandSkillPrompt(allAlreadyEmitted, [allAlreadyEmitted, a, c], "claude-code"),
    "BODY A\n\nBODY C\n\n**Use skills:** `skill-a`, then `skill-c`",
  );
});

test("keeps bullet, numbered, inline, and table directives intact and appends BFS sections separated by ---", () => {
  const x = makeSkill("skill-x", "BODY X");
  const y = makeSkill("skill-y", "BODY Y");
  const a = makeSkill("skill-a", "A calls: **Use skill:** `skill-x`");
  const b = makeSkill("skill-b", "B calls: **Use skill:** `skill-y`");
  const root = makeSkill("root", ["1. **Use skill:** `skill-a`", "| check | use skill: `skill-b` |"].join("\n"));

  const result = expandSkillPrompt(root, [root, a, b, x, y], "claude-code");
  assert.equal(
    result,
    [
      root.body,
      "---\n\n# Referenced skill: `skill-a`\n\nA calls: **Use skill:** `skill-x`",
      "---\n\n# Referenced skill: `skill-b`\n\nB calls: **Use skill:** `skill-y`",
      "---\n\n# Referenced skill: `skill-x`\n\nBODY X",
      "---\n\n# Referenced skill: `skill-y`\n\nBODY Y",
    ].join("\n\n"),
  );
});

test("collects non-standalone refs inside a standalone-expanded child into the top-level appendix", () => {
  const leaf = makeSkill("leaf", "LEAF BODY");
  const mid = makeSkill("mid", "Mid intro.\n- **Use skill:** `leaf`");
  const root = makeSkill("root", "**Use skill:** `mid`\n\nRoot outro.");

  const result = expandSkillPrompt(root, [root, mid, leaf], "claude-code");
  assert.equal(
    result,
    ["Mid intro.\n- **Use skill:** `leaf`\n\nRoot outro.", "---\n\n# Referenced skill: `leaf`\n\nLEAF BODY"].join(
      "\n\n",
    ),
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// Reference forms & parser guards

test("recognizes Use skills list blocks, earlier backticks on header, inline refs before header, blank lines, wrapped continuations, em-dashes in args, commentary dashes, sub-bullets, dedent fall-through, and rejects prose", () => {
  const s1 = makeSkill("design-q-execution", "EXEC BODY");
  const s2 = makeSkill("conduct-product-dimensions", "CONDUCT BODY");
  const s3 = makeSkill("session-block-start", "START BODY");
  const s4 = makeSkill("session-block-pick-up", "PICKUP BODY");
  const s5 = makeSkill("verify-changes-yourself", "VERIFY BODY");
  const s6 = makeSkill("sub-bullet-skill", "SUB BODY");
  const s7 = makeSkill("prose-skill", "PROSE BODY");
  const s8 = makeSkill("header-inline-skill", "HEADER INLINE BODY");
  const s9 = makeSkill("arg-dash-skill", "DASH($0)");
  const s10 = makeSkill("after-wrap-skill", "AFTER WRAP BODY");

  const root = makeSkill(
    "root",
    [
      "Gate includes `design-q-execution` before start. Then **Use skills**, in order:",
      "1. `design-q-execution` — pick topology",
      "   - Do not expand deeper `sub-bullet-skill` here",
      "",
      "First **Use skill:** `header-inline-skill`, then **Use skills**, in order:",
      "",
      '- `arg-dash-skill "a — b"` — ignore `prose-skill`',
      "  wrapped continuation text that must not close the list block",
      "- `after-wrap-skill`",
      "",
      "- **Use skills:** (load as working context)",
      "  - `conduct-product-dimensions` — skip only its `session-block-start` / `session-block-pick-up` line",
      "- **Use skill:** `verify-changes-yourself`, then check",
      "",
      "- Every **Use skill** it makes names a skill that exists:",
      "  - `prose-skill`",
      "",
      "When you use skills in this repo, remember:",
      "- `prose-skill`",
    ].join("\n"),
  );

  const result = expandSkillPrompt(root, [root, s1, s2, s3, s4, s5, s6, s7, s8, s9, s10], "claude-code");
  const headings = [...result.matchAll(/^# Referenced skill: `([^`]+)`$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, [
    "design-q-execution",
    "header-inline-skill",
    'arg-dash-skill "a — b"',
    "after-wrap-skill",
    "conduct-product-dimensions",
    "verify-changes-yourself",
  ]);
  assert.ok(result.includes("DASH(a — b)"));
  assert.ok(!result.includes("# Referenced skill: `sub-bullet-skill`"));
  assert.ok(!result.includes("# Referenced skill: `session-block-start`"));
  assert.ok(!result.includes("# Referenced skill: `session-block-pick-up`"));
  assert.ok(!result.includes("# Referenced skill: `prose-skill`"));

  const pathological = makeSkill("long-line", "use skill ".repeat(5_000));
  const started = performance.now();
  assert.equal(expandSkillPrompt(pathological, [pathological, s1], "claude-code"), pathological.body);
  assert.ok(performance.now() - started < 100, "list-block header matcher must stay linear on long lines");
});

test("bounds Form 2 scans, ignores paired backtick misalignment and double-backtick code, and respects indented code blocks", () => {
  const a = makeSkill("review-adversarial", "ADV BODY");
  const b = makeSkill("how-you-know-eng", "ENG BODY");
  const c = makeSkill("eng-simplify", "SIMP BODY");
  const d = makeSkill("reduce-entropy-code", "ENT BODY");
  const e = makeSkill("wrangler", "WRANGLER BODY");
  const f = makeSkill("ignored-skill", "IGNORED");
  const g = makeSkill("design-q-reflect", "REFLECT BODY");
  const h = makeSkill("what-would", "WHAT-WOULD BODY");
  const learn = makeSkill("learn", "LEARN BODY");
  const mind = makeSkill("mindset-as-user-needs", "MIND BODY");
  const vcs = makeSkill("vcs-change-summary", "VCS BODY");
  const expected = makeSkill("design-feat-expected-results", "EXPECTED BODY");
  const prj = makeSkill("prj-use", "PRJ BODY");
  const dotSkill = makeSkill("dot-skill", "DOT BODY");
  const bangSkill = makeSkill("bang-skill", "BANG BODY");

  const root = makeSkill(
    "root",
    [
      "Run via skill `review-adversarial` and the `wrangler` skill.",
      "Inline plural — **Use skills:** `design-q-reflect` (e.g. for context) and `what-would`, ignoring `unknown-name`.",
      "- Keep each row concise (**Use skills:** `mindset-as-user-needs`, `vcs-change-summary`). Other sections live elsewhere (`design-feat-expected-results`).",
      "| **Use skills:** `prj-use` | unrelated `ignored-skill` | **Use skills:** `how-you-know-eng` |",
      "**Use skills: `dot-skill`.** Then mention `ignored-skill`! Also **Use skills:** `bang-skill`! Never run `ignored-skill`?",
      "Code lenses — skills `eng-simplify`, `reduce-entropy-code`.",
      "Agents that use skills can run `ignored-skill` or `learn`.",
      "Do not match non-skill `ignored-skill`, per-skill `ignored-skill`, sub-skills `ignored-skill`, or re-use skill `ignored-skill`.",
      "Do not match because skill `ignored-skill`, because **skill** `ignored-skill`, reuse **skill** `ignored-skill`, or `(see `ignored-skill`)`.",
      "Check `review-design-skill` learn `something`, `~/.agents/skills` learn `more`, `foo` learn `skill-a`, and `foo use skills:` learn `bar`.",
      "Example: ``**Use skill:** `ignored-skill` `` stays literal.",
      "    **Use skill:** `ignored-skill`",
      "Deduplicate same span: **Use skill:** `review-adversarial` skill.",
    ].join("\n"),
  );

  const result = expandSkillPrompt(
    root,
    [root, a, b, c, d, e, f, g, h, learn, mind, vcs, expected, prj, dotSkill, bangSkill],
    "claude-code",
  );
  const headings = [...result.matchAll(/^# Referenced skill: `([^`]+)`$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, [
    "review-adversarial",
    "wrangler",
    "design-q-reflect",
    "what-would",
    "mindset-as-user-needs",
    "vcs-change-summary",
    "prj-use",
    "how-you-know-eng",
    "dot-skill",
    "bang-skill",
    "eng-simplify",
    "reduce-entropy-code",
  ]);
  assert.ok(!result.includes("LEARN BODY"));
  assert.ok(!result.includes("EXPECTED BODY"));
  assert.ok(!result.includes("IGNORED"));
});

test("keeps literal U+E000 glyphs uncorrupted and stays linear on repeated inline matches", () => {
  const a = makeSkill("skill-a", "BODY A");
  const b = makeSkill("skill-b", "BODY B");

  const puaStandalone = makeSkill("pua-1", "Use skills \uE000 and `skill-a`");
  assert.equal(expandSkillPrompt(puaStandalone, [puaStandalone, a], "claude-code"), puaStandalone.body);

  const puaMiddle = makeSkill("pua-2", "**Use skills:** `skill-a` \uE000 `skill-b`");
  const puaMiddleResult = expandSkillPrompt(puaMiddle, [puaMiddle, a, b], "claude-code");
  assert.ok(puaMiddleResult.startsWith("**Use skills:** `skill-a` \uE000 `skill-b`"));
  assert.ok(puaMiddleResult.includes("# Referenced skill: `skill-a`"));
  assert.ok(puaMiddleResult.includes("# Referenced skill: `skill-b`"));

  const puaHeader = makeSkill("pua-3", "**Use skills:** (\uE000 note)\n- `skill-a`");
  assert.ok(expandSkillPrompt(puaHeader, [puaHeader, a], "claude-code").includes("# Referenced skill: `skill-a`"));

  const puaForm2 = makeSkill("pua-4", "Note: Use skills \uE000 and `skill-a`");
  assert.equal(expandSkillPrompt(puaForm2, [puaForm2, a], "claude-code"), puaForm2.body);

  for (const body of [
    "skills `skill-a` ".repeat(5_000),
    "skill `skill-a` ".repeat(5_000),
    `${"use skills: ".repeat(5_000)}\`skill-a\``,
  ]) {
    const perfSkill = makeSkill("perf", body);
    const started = performance.now();
    expandSkillPrompt(perfSkill, [perfSkill, a], "claude-code");
    assert.ok(performance.now() - started < 100, "inline scan must remain linear on repeated matches");
  }
});

test("ignores directives inside 3-backtick, 4-backtick, and tilde fences without falsely opening fences on inline triple backticks", () => {
  const hidden = makeSkill("hidden-skill", "HIDDEN");
  const visible = makeSkill("visible-skill", "VISIBLE");

  const root = makeSkill(
    "root",
    [
      "Inline ```code``` stays single-line.",
      "**Use skill:** `visible-skill`",
      "```markdown",
      "**Use skill:** `hidden-skill`",
      "```",
      "````md",
      "```",
      "**Use skill:** `hidden-skill`",
      "````",
      "~~~bash",
      "**Use skill:** `hidden-skill`",
      "~~~",
    ].join("\n"),
  );

  const result = expandSkillPrompt(root, [root, hidden, visible], "claude-code");
  assert.ok(result.includes("VISIBLE"));
  assert.ok(!result.includes("HIDDEN"));
  assert.ok(result.includes("Inline ```code``` stays single-line."));
});

// ─────────────────────────────────────────────────────────────────────────────
// Tokenizer & argument forwarding

test("tokenizes quoted args, key:value quotes with inner apostrophes, unquoted apostrophes, and unmatched quotes", () => {
  assert.deepEqual(tokenizeDirectiveArgs('"thesaurus writer" "$WORD"'), ["thesaurus writer", "$WORD"]);
  assert.deepEqual(tokenizeDirectiveArgs('pd on:"this screen\'s visual design"'), [
    "pd",
    "on:this screen's visual design",
  ]);
  assert.deepEqual(tokenizeDirectiveArgs("role='staff engineer' piece's you're it's Tom's"), [
    "role=staff engineer",
    "piece's",
    "you're",
    "it's",
    "Tom's",
  ]);
  assert.deepEqual(tokenizeDirectiveArgs("don't \"unclosed quote"), ["don't", '"unclosed', "quote"]);
});

test("applies outer args first without overwriting child positional placeholders, and omits outer substitution when outerArgs is undefined", () => {
  const child = makeSkill("child", "Child args: $0 / $1 / all=$ARGUMENTS");
  const bareChild = makeSkill("bare-child", "Bare child: $0 and $ARGUMENTS");
  const outer = makeSkill(
    "outer",
    ["Outer: $0 ($ARGUMENTS)", "- **Use skill:** `child literal $0`", "- **Use skill:** `bare-child`"].join("\n"),
  );

  const filled = expandSkillPrompt(outer, [outer, child, bareChild], "claude-code", ["v0.x"]);
  assert.equal(
    filled,
    [
      "Outer: v0.x (v0.x)\n- **Use skill:** `child literal v0.x`\n- **Use skill:** `bare-child`",
      "---\n\n# Referenced skill: `child literal v0.x`\n\nChild args: literal / v0.x / all=literal v0.x",
      "---\n\n# Referenced skill: `bare-child`\n\nBare child: $0 and $ARGUMENTS",
    ].join("\n\n"),
  );

  const rawOuter = expandSkillPrompt(outer, [outer, child, bareChild], "claude-code");
  assert.equal(
    rawOuter,
    [
      "Outer: $0 ($ARGUMENTS)\n- **Use skill:** `child literal $0`\n- **Use skill:** `bare-child`",
      "---\n\n# Referenced skill: `child literal $0`\n\nChild args: literal / $0 / all=literal $0",
      "---\n\n# Referenced skill: `bare-child`\n\nBare child: $0 and $ARGUMENTS",
    ].join("\n\n"),
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// Cycles, deduplication, resolution & immutability

test("breaks self-references, mutual cycles, and varying-arg cycles cleanly", () => {
  const selfRef = makeSkill("self-ref", "Self body\n- **Use skill:** `self-ref next`");
  assert.equal(expandSkillPrompt(selfRef, [selfRef], "claude-code"), selfRef.body);

  const a = makeSkill("cycle-a", "A($0)\n- **Use skill:** `cycle-b from-$0`");
  const b = makeSkill("cycle-b", "B($0)\n- **Use skill:** `cycle-a back-$0`");
  const mutual = expandSkillPrompt(a, [a, b], "claude-code", ["start"]);
  assert.equal(
    mutual,
    [
      "A(start)\n- **Use skill:** `cycle-b from-start`",
      "---\n\n# Referenced skill: `cycle-b from-start`\n\nB(from-start)\n- **Use skill:** `cycle-a back-from-start`",
    ].join("\n\n"),
  );
});

test("deduplicates across standalone and appendix using unified emittedKeys while keeping distinct arg instantiations separate", () => {
  const shared = makeSkill("shared", "SHARED($0)");
  const standaloneFirst = makeSkill(
    "s-first",
    "**Use skill:** `shared one`\n\n- **Use skill:** `shared one`\n- **Use skill:** `shared two`",
  );
  assert.equal(
    expandSkillPrompt(standaloneFirst, [standaloneFirst, shared], "claude-code"),
    [
      "SHARED(one)\n\n- **Use skill:** `shared one`\n- **Use skill:** `shared two`",
      "---\n\n# Referenced skill: `shared two`\n\nSHARED(two)",
    ].join("\n\n"),
  );

  const inlineFirst = makeSkill("i-first", "- **Use skill:** `shared one`\n\n**Use skill:** `shared one`");
  assert.equal(
    expandSkillPrompt(inlineFirst, [inlineFirst, shared], "claude-code"),
    [
      "- **Use skill:** `shared one`\n\n**Use skill:** `shared one`",
      "---\n\n# Referenced skill: `shared one`\n\nSHARED(one)",
    ].join("\n\n"),
  );

  const bareVsEmptyArg = makeSkill("empty-arg", '**Use skill:** `shared`\n\n**Use skill:** `shared ""`');
  assert.equal(expandSkillPrompt(bareVsEmptyArg, [bareVsEmptyArg, shared], "claude-code"), "SHARED($0)\n\nSHARED()");
});

test("resolves duplicate skill names locality-first, then targetAgent in loadAllSkills order, then fallback", () => {
  const projectCaller = makeSkill("caller", "**Use skill:** `helper`", {
    agent: "customProject1",
    filePath: "/proj/skills/caller/SKILL.md",
  });
  const sharedHelper = makeSkill("helper", "SHARED HELPER", {
    agent: "amp",
    agents: ["amp", "claude-code", "codex", "gemini"],
    filePath: "/Users/me/.agents/skills/helper/SKILL.md",
  });
  const geminiCaller = makeSkill("gem-caller", "**Use skill:** `helper`", {
    agent: "gemini",
    agents: ["gemini"],
    filePath: "/Users/me/.gemini/skills/gem-caller/SKILL.md",
  });
  const geminiHelper = makeSkill("helper", "GEMINI HELPER", {
    agent: "gemini",
    agents: ["gemini"],
    filePath: "/Users/me/.gemini/skills/helper/SKILL.md",
  });
  const projectHelper = makeSkill("helper", "PROJECT HELPER", {
    agent: "customProject1",
    filePath: "/proj/skills/helper/SKILL.md",
  });
  const codexCuratedHelper = makeSkill("helper", "CODEX CURATED HELPER", {
    agent: "codex",
    agents: ["codex"],
    filePath: "/Users/me/.codex/vendor_imports/skills/skills/.curated/helper/SKILL.md",
  });

  assert.equal(
    expandSkillPrompt(projectCaller, [projectCaller, sharedHelper, projectHelper], "claude-code"),
    "PROJECT HELPER",
  );
  assert.equal(
    expandSkillPrompt(geminiCaller, [geminiCaller, sharedHelper, geminiHelper], "gemini"),
    "GEMINI HELPER",
  );

  const externalCaller = makeSkill("ext", "**Use skill:** `helper`", {
    agent: "codex",
    filePath: "/other/skills/ext/SKILL.md",
  });
  assert.equal(
    expandSkillPrompt(externalCaller, [externalCaller, sharedHelper, codexCuratedHelper], "codex"),
    "SHARED HELPER",
  );

  const byName = new Map<string, Skill[]>([
    [
      "dup",
      [
        makeSkill("dup", "FIRST", { agent: "amp", filePath: "dup/SKILL.md" }),
        makeSkill("dup", "SECOND", { agent: "claude-code", filePath: "dup2/SKILL.md" }),
      ],
    ],
  ]);
  const rootlessCaller = makeSkill("rootless", "", { agent: "claude-code", filePath: "rootless/SKILL.md" });
  assert.equal(resolveSkill("dup", rootlessCaller, "claude-code", byName)?.body, "SECOND");
  assert.equal(resolveSkill("dup", rootlessCaller, "warp", byName)?.body, "FIRST");
});

test("leaves input Skill objects unmutated and passes missing or empty-body targets through untouched", () => {
  const emptyTarget = makeSkill("empty-target");
  const root = makeSkill("root", "**Use skill:** `missing`\n\n**Use skill:** `empty-target`");
  Object.freeze(root.agents);
  Object.freeze(root);
  Object.freeze(emptyTarget.agents);
  Object.freeze(emptyTarget);

  assert.equal(expandSkillPrompt(root, [root, emptyTarget], "claude-code"), root.body);
});

// ─────────────────────────────────────────────────────────────────────────────
// Checked-in real corpus fixtures & optional live corpus sweep

test("matches real corpus skills (convo-is-very-best, convo-raise-what-we-need, work-through-together, session-block-resume, session-block-start, conduct-product-dimensions)", () => {
  const convoVeryBest = makeSkill(
    "convo-very-best",
    [
      "What would you do so you can do your best work?",
      "I want you to promise me you're going to give me your very best. Your very best!",
      "",
      "Don't you give up on me! Keep moving! Your very best! Your very best! You don't quit on me! Don't quit! Keep going! Your promised me your very best! Your very best!",
    ].join("\n"),
  );
  const convoIsVeryBest = makeSkill(
    "convo-is-very-best",
    [
      "**Use skill:** `convo-very-best`",
      "",
      "Is this your very best answer?",
      "",
      "Find where it falls short and give me the better answer:",
      "- What does it assert that you could check?",
      "- Where does it hedge or list options when you could commit to a call?",
      "- What known problem does it work around or leave in place?",
      "",
      "If it still holds, say so and show what you checked — don't invent a change to have something to say",
    ].join("\n"),
  );
  const convoWhatWeNeed = makeSkill("convo-what-we-need", "Set `$NEED` = `$0`, `$HOW_DEEP` = `$1`");
  const understandRestate = makeSkill("understand-restate", "Restate what you heard.\n$ARGUMENTS");
  const convoRaiseWhatWeNeed = makeSkill(
    "convo-raise-what-we-need",
    [
      "1. Open what the answer rests on",
      "2. **Use skill:** `convo-what-we-need ambition deep`",
      "3. **Use skill:** `convo-what-we-need bravery deep`",
      "4. **Use skill:** `convo-is-very-best`",
      "",
      "Restate my correction before you build on it: **Use skill:** `understand-restate`",
    ].join("\n"),
  );
  const convoOneAtATime = makeSkill("convo-one-at-a-time", "Let's discuss each item one at a time from top to bottom");
  const foundingRole = makeSkill("founding-role", "Set `$ROLE` = `$0`");
  const mindsetValue = makeSkill("mindset-create-value-for-others", "Only do what creates value.");
  const workThroughTogether = makeSkill(
    "work-through-together",
    [
      "**Use skills:** `convo-one-at-a-time`, `founding-role generalist`, `mindset-create-value-for-others`, `convo-very-best`",
      "Let's work through `$0` together.",
    ].join("\n"),
  );
  const sessionBlockPickUp = makeSkill("session-block-pick-up", "Sort args `$0` `$1` `$2`");
  const sessionBlockResume = makeSkill(
    "session-block-resume",
    [
      "**Use skill:** `session-block-pick-up minimal generalist $ARGUMENTS`",
      "- No name given → pick up the most recent session block",
    ].join("\n"),
  );
  const verifyYourself = makeSkill("verify-changes-yourself", "Run verification checks.");
  const doNextDraft = makeSkill("do-next-draft", "Draft as `$0`.");
  const conductDimensions = makeSkill(
    "conduct-product-dimensions",
    [
      "The gate sits ahead of the whole dimension, `design-q-execution` included. Then **Use skills**, in order:",
      "1. `design-q-execution` — pick how the build runs",
      "   - Never expand nested `convo-very-best` sub-bullet",
    ].join("\n"),
  );
  const designQExecution = makeSkill("design-q-execution", "Pick execution topology.");
  const sessionBlockStart = makeSkill(
    "session-block-start",
    [
      "- **Use skills:** (load as working context)",
      "  - `conduct-product-dimensions` — skip only its `session-block-start` / `session-block-pick-up` line",
      "  - `do-next-draft $ROLE`",
      "- Refresh the project files",
      "- **Use skill:** `verify-changes-yourself`, then check",
    ].join("\n"),
  );

  const corpus = [
    convoVeryBest,
    convoIsVeryBest,
    convoWhatWeNeed,
    understandRestate,
    convoRaiseWhatWeNeed,
    convoOneAtATime,
    foundingRole,
    mindsetValue,
    workThroughTogether,
    sessionBlockPickUp,
    sessionBlockResume,
    verifyYourself,
    doNextDraft,
    conductDimensions,
    designQExecution,
    sessionBlockStart,
  ];

  const isBest = expandSkillPrompt(convoIsVeryBest, corpus, "claude-code");
  assert.ok(isBest.startsWith("What would you do so you can do your best work?"));
  assert.ok(isBest.includes("Is this your very best answer?"));
  assert.ok(!isBest.includes("**Use skill:**"));

  const raise = expandSkillPrompt(convoRaiseWhatWeNeed, corpus, "claude-code");
  const raiseHeadings = [...raise.matchAll(/^# Referenced skill: `([^`]+)`$/gm)].map((m) => m[1]);
  assert.deepEqual(raiseHeadings, [
    "convo-what-we-need ambition deep",
    "convo-what-we-need bravery deep",
    "convo-is-very-best",
    "understand-restate",
  ]);
  assert.ok(raise.includes("Set `$NEED` = `ambition`, `$HOW_DEEP` = `deep`"));
  assert.ok(raise.includes("Set `$NEED` = `bravery`, `$HOW_DEEP` = `deep`"));
  assert.ok(raise.includes("What would you do so you can do your best work?"));
  assert.ok(raise.includes("Restate what you heard.\n$ARGUMENTS"));

  const wttFilled = expandSkillPrompt(workThroughTogether, corpus, "claude-code", ["notes.md"]);
  assert.ok(wttFilled.includes("Set `$ROLE` = `generalist`"));
  assert.ok(wttFilled.endsWith("Let's work through `notes.md` together."));
  const wttRaw = expandSkillPrompt(workThroughTogether, corpus, "claude-code");
  assert.ok(wttRaw.includes("Set `$ROLE` = `generalist`"));
  assert.ok(wttRaw.endsWith("Let's work through `$0` together."));

  const resumeFilled = expandSkillPrompt(sessionBlockResume, corpus, "claude-code", ["v0.x"]);
  assert.equal(
    resumeFilled,
    "Sort args `minimal` `generalist` `v0.x`\n- No name given → pick up the most recent session block",
  );
  const resumeBlank = expandSkillPrompt(sessionBlockResume, corpus, "claude-code", ["<workblock_name>"]);
  assert.equal(
    resumeBlank,
    "Sort args `minimal` `generalist` `<workblock_name>`\n- No name given → pick up the most recent session block",
  );

  const startExpanded = expandSkillPrompt(sessionBlockStart, corpus, "claude-code");
  const startHeadings = [...startExpanded.matchAll(/^# Referenced skill: `([^`]+)`$/gm)].map((m) => m[1]);
  assert.deepEqual(startHeadings, [
    "conduct-product-dimensions",
    "do-next-draft $ROLE",
    "verify-changes-yourself",
    "design-q-execution",
  ]);
  assert.ok(startExpanded.includes("Draft as `$ROLE`."));
});

test("expands every locally installed skill cleanly without throwing or timing out", async (t) => {
  const originalWarn = console.warn;
  let skills: Skill[];
  console.warn = () => {};
  try {
    ({ skills } = await loadAllSkills());
  } finally {
    console.warn = originalWarn;
  }
  if (skills.length === 0) {
    t.skip("No local skills installed or accessible in this environment");
    return;
  }

  const totalStart = performance.now();
  let worstMs = 0;
  let worstName = "";

  for (const skill of skills) {
    const started = performance.now();
    const result = expandSkillPrompt(skill, skills, skill.agent);
    const elapsed = performance.now() - started;
    if (elapsed > worstMs) {
      worstMs = elapsed;
      worstName = skill.name;
    }
    assert.equal(typeof result, "string", skill.name);
  }

  const totalMs = performance.now() - totalStart;
  assert.ok(totalMs < 5_000, `Expanding ${skills.length} skills took ${totalMs.toFixed(1)}ms`);
  assert.ok(worstMs < 500, `Worst skill ${worstName} took ${worstMs.toFixed(1)}ms`);
});
