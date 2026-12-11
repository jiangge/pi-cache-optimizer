import { type BuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { basename, dirname } from "node:path";
import { NO_SKILL_COMPRESSION_ENV, featureEnabled } from "./config.ts";


// Minimum count of skills before compression is worth applying.
// Below this, pi's verbose XML block is small enough that the overhead of
// an additional one-line index isn't worth the loss of per-skill
// description hints. The 31-skill snapshot in this repo was 13.3 KB; one
// or two skills is well under 1 KB and not worth touching.
export const SKILL_COMPRESSION_MIN_COUNT = 4;

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * The tool Pi tells the model to load skill files with: the first declared of `read`/`bash`;
 * `indirect` when they are selected but hidden (reachable only through another tool); undefined when neither.
 */
export type SkillFileReadTool = "read" | "bash" | "indirect";

export function skillFileReadTool(opts: Pick<BuildSystemPromptOptions, "selectedTools" | "hiddenTools">): SkillFileReadTool | undefined {
  const selected = opts.selectedTools ?? ["read", "bash", "edit", "write"];
  const hidden = opts.hiddenTools ?? [];
  const readers = ["read", "bash"] as const;
  return readers.find((tool) => selected.includes(tool) && !hidden.includes(tool)) ??
    (readers.some((tool) => selected.includes(tool)) ? "indirect" : undefined);
}

/**
 * The path-resolution sentence of Pi's skill-list preamble, newest first. Pi 1.5.0 tightened it; older Pi
 * (still supported by the peer range) emits the legacy wording. Compression matches the verbose list under
 * each wording and keeps the matched wording in its own preamble, so the model reads what that Pi wrote.
 */
export const SKILL_PATH_RULE_WORDINGS = [
  "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
  "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
] as const;

export type SkillPathRuleWording = (typeof SKILL_PATH_RULE_WORDINGS)[number];

/**
 * Byte-for-byte copy of Pi's formatter (contract-tested against the installed Pi for every tool wording, and
 * against a Pi 1.4.0 fixture for the legacy wording). `pathRule` defaults to the newest Pi wording for tests;
 * production callers always pass the wording they matched (see skillListVariants).
 */
export function formatSkillsForPrompt(
  skills: NonNullable<BuildSystemPromptOptions["skills"]>,
  fileReadTool: SkillFileReadTool = "read",
  pathRule: SkillPathRuleWording = SKILL_PATH_RULE_WORDINGS[0],
): string {
  const visibleSkills = skills.filter((skill) => !skill.disableModelInvocation);
  if (visibleSkills.length === 0) return "";

  const lines = [
    "\n\nThe following skills provide specialized instructions for specific tasks.",
    fileReadTool === "read"
      ? "Use the read tool to load a skill's file when the task matches its description."
      : fileReadTool === "bash"
        ? "Use bash to load a skill's file when the task matches its description."
        : "Load a skill's file when the task matches its description.",
    pathRule,
    "",
    "<available_skills>",
  ];

  for (const skill of visibleSkills) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
    lines.push("  </skill>");
  }

  lines.push("</available_skills>");
  return lines.join("\n");
}

/**
 * Compressed alternative to `formatSkillsForPrompt`.
 *
 * Pi emits one four-line XML element per skill (`<skill>`, `<name>`,
 * `<description>`, `<location>`). In a 54-skill setup that block was
 * ~24.6 KB, of which the descriptions are 54 % and the rest is XML tags
 * plus a repeated absolute path per skill.
 *
 * This form keeps everything the model needs to choose and load a skill —
 * every skill's name and its full description — and removes the repetition:
 *   - Skills are grouped by skills root directory; the root and the
 *     `<name>/SKILL.md` convention are stated once per group instead of one
 *     `<location>` per skill. agentskills.io requires `location` so file-read
 *     activation can find SKILL.md; the rule gives the model the same path.
 *   - Skills that do not follow `<root>/<name>/SKILL.md` (different file or
 *     directory name, Windows-style paths) are listed with their explicit
 *     file path, so no path is ever guessed.
 *   - The XML envelope is replaced by Markdown headings and bullets.
 *
 * Descriptions are kept verbatim except that whitespace runs (including
 * newlines from folded YAML) collapse to one space so each skill is one
 * bullet. Groups and skills are sorted for determinism (cache stability).
 */
export function formatSkillsForPromptCompressed(
  skills: NonNullable<BuildSystemPromptOptions["skills"]>,
  fileReadTool: SkillFileReadTool = "read",
  pathRule: SkillPathRuleWording = SKILL_PATH_RULE_WORDINGS[0],
): string {
  const visibleSkills = skills.filter((skill) => !skill.disableModelInvocation);
  if (visibleSkills.length === 0) return "";

  const byRoot = new Map<string, Array<{ name: string; description: string }>>();
  const explicit: Array<{ name: string; description: string; filePath: string }> = [];
  for (const skill of visibleSkills) {
    const description = skill.description.replace(/\s+/g, " ").trim();
    const skillDir = dirname(skill.filePath);
    const conventional =
      !skill.filePath.includes("\\") &&
      basename(skill.filePath) === "SKILL.md" &&
      basename(skillDir) === skill.name;
    if (!conventional) {
      explicit.push({ name: skill.name, description, filePath: skill.filePath });
      continue;
    }
    const root = dirname(skillDir);
    const list = byRoot.get(root) ?? [];
    list.push({ name: skill.name, description });
    byRoot.set(root, list);
  }

  const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const header = formatSkillsForPrompt(skills, fileReadTool, pathRule);
  const preamble = header.slice(0, header.indexOf("<available_skills>")).trim();

  const lines: string[] = [preamble];
  for (const [root, entries] of [...byRoot.entries()].sort(([a], [b]) => compare(a, b))) {
    lines.push("", `## Skills in ${root}/`, `Each skill file is at ${root}/<name>/SKILL.md`, "");
    for (const entry of entries.sort((a, b) => compare(a.name, b.name))) {
      lines.push(`- ${entry.name}: ${entry.description}`);
    }
  }
  if (explicit.length > 0) {
    lines.push("", "## Skills with explicit file paths", "");
    for (const entry of explicit.sort((a, b) => compare(a.filePath, b.filePath))) {
      lines.push(`- ${entry.name} (file: ${entry.filePath}): ${entry.description}`);
    }
  }

  return lines.join("\n");
}

/** Pi's verbose skill list and our compressed form of it, both trimmed, under one known Pi wording. */
export type SkillListVariant = { pathRule: SkillPathRuleWording; verbose: string; compressed: string };

/**
 * The verbose/compressed pair for every known Pi wording, newest first, keeping only pairs where compression
 * actually shortens the list. A prompt can hold copies in more than one wording (an inherited customPrompt
 * rendered by another Pi version), so callers handle every variant rather than the first match.
 */
export function skillListVariants(
  skills: NonNullable<BuildSystemPromptOptions["skills"]>,
  fileReadTool: SkillFileReadTool,
): SkillListVariant[] {
  return SKILL_PATH_RULE_WORDINGS
    .map((pathRule) => ({
      pathRule,
      verbose: formatSkillsForPrompt(skills, fileReadTool, pathRule).trim(),
      compressed: formatSkillsForPromptCompressed(skills, fileReadTool, pathRule).trim(),
    }))
    .filter((variant) => variant.verbose.length > 0 && variant.compressed.length > 0);
}

function containsAnyVerbose(text: string, variants: readonly SkillListVariant[]): boolean {
  return variants.some((variant) => text.includes(variant.verbose));
}

function replaceEveryVerbose(text: string, variants: readonly SkillListVariant[]): string {
  let out = text;
  for (const variant of variants) {
    if (variant.compressed.length < variant.verbose.length) out = out.split(variant.verbose).join(variant.compressed);
  }
  return out;
}

/**
 * Replace pi's verbose `<available_skills>` block in `prompt` with the
 * compressed grouped form. Idempotent: if the verbose form is not
 * present (compression already applied, or skill count below threshold),
 * the prompt is returned unchanged.
 *
 * Opt-out: set `PI_CACHE_OPTIMIZER_NO_SKILL_COMPRESSION=1`.
 *
 * Pre-conditions for compression to fire:
 *   - opts.skills present and visible-skill count >= SKILL_COMPRESSION_MIN_COUNT
 *   - Verbose block (built from the same `opts.skills`, under one of the
 *     known Pi wordings) is found in `prompt` (substring match, no regex). This anchors the substitution
 *     to pi's own emitter; if pi changes the format, we no-op rather
 *     than mangle.
 *
 * Both sides are compared trimmed: since Pi 0.86 the skills block is trimmed
 * and wrapped in a `<skills>` section, older Pi appended it with leading
 * newlines. Matching the untrimmed text silently disabled compression on
 * every Pi >= 0.86.
 */
export function compressSkillsInSystemPrompt(
  prompt: string,
  opts: BuildSystemPromptOptions,
): string {
  if (!featureEnabled("skillCompression", NO_SKILL_COMPRESSION_ENV, true)) return prompt;
  if (!opts.skills || opts.skills.length === 0) return prompt;

  const visible = opts.skills.filter((skill) => !skill.disableModelInvocation);
  if (visible.length < SKILL_COMPRESSION_MIN_COUNT) return prompt;

  const variants = skillListVariants(opts.skills, skillFileReadTool(opts) ?? "read");
  // Every copy under every known wording; split/join is literal, so `$` in a description is safe.
  return replaceEveryVerbose(prompt, variants);
}

/** A structured-host skill compression that was kept: `partial` when copies remain in inputs the extension does not edit. */
export type SectionSkillCompression = { partial: boolean; residual: number };

function countVerbose(text: string, variants: readonly SkillListVariant[]): number {
  let count = 0;
  for (const variant of variants) count += text.split(variant.verbose).length - 1;
  return count;
}

/**
 * Preferred way to apply skill compression on Pi >= 0.86: edit the structured
 * prompt inputs instead of returning a whole replacement prompt.
 *
 * Returning `systemPrompt` makes Pi treat it as a forced prompt that replaces the
 * entire leading system message, which silently discards section edits made by
 * handlers that run later (Pi 1.9's `codemode` tool catalog, `mcp_servers`) and
 * stops Pi from recording/sending only the changed sections. So every verbose
 * copy is compressed where it lives:
 *
 * - `customPrompt` (pi-subagents passes the parent's rendered prompt there, and an
 *   idle parent renders its unedited base options), `appendSystemPrompt`, every
 *   context file (as new shallow-copied entries; the caller's entries are never
 *   mutated) and every custom string section other than `skills`;
 * - then Pi's own skills list, through a custom section named `skills`, which
 *   overrides Pi's and keeps its position and `<skills>` wrapper. It is set only
 *   when that removes a verbose copy, so no `<skills>` section is added where Pi
 *   renders none (e.g. no read/bash tool).
 *
 * The edit is kept when Pi's re-rendered prompt contains the compressed list and
 * got shorter. A copy left in an input the extension does not edit (prompt
 * guidelines, tool snippets, a skill description) makes it a partial success.
 * Otherwise every input is restored and `undefined` is returned.
 */
export function compressSkillsViaSectionDetailed(event: {
  readonly systemPrompt: string;
  systemPromptOptions: BuildSystemPromptOptions;
}): SectionSkillCompression | undefined {
  if (!featureEnabled("skillCompression", NO_SKILL_COMPRESSION_ENV, true)) return undefined;
  const options = event.systemPromptOptions;
  const sections = options?.sections;
  // Pi < 0.86 has no sections; a forced prompt (set by an earlier handler) ignores them.
  if (!sections || typeof sections !== "object" || options.forceSystemPrompt !== undefined) return undefined;
  if (!options.skills || options.skills.filter((skill) => !skill.disableModelInvocation).length < SKILL_COMPRESSION_MIN_COUNT) return undefined;

  const variants = skillListVariants(options.skills, skillFileReadTool(options) ?? "read");
  const shrinking = variants.filter((variant) => variant.compressed.length < variant.verbose.length);
  if (shrinking.length === 0) return undefined;
  const initial = event.systemPrompt;
  if (!containsAnyVerbose(initial, shrinking)) return undefined;

  // Snapshot every input this function may edit, so one rollback restores all of them.
  const snapshot = {
    customPrompt: options.customPrompt,
    appendSystemPrompt: options.appendSystemPrompt,
    contextFiles: options.contextFiles,
    sections: { ...sections } as Record<string, unknown>,
  };
  const rollback = (): void => {
    if (options.customPrompt !== snapshot.customPrompt) options.customPrompt = snapshot.customPrompt;
    if (options.appendSystemPrompt !== snapshot.appendSystemPrompt) options.appendSystemPrompt = snapshot.appendSystemPrompt;
    if (options.contextFiles !== snapshot.contextFiles) options.contextFiles = snapshot.contextFiles;
    const current = sections as Record<string, unknown>;
    for (const name of Object.keys(current)) if (!Object.prototype.hasOwnProperty.call(snapshot.sections, name)) delete current[name];
    for (const [name, body] of Object.entries(snapshot.sections)) if (current[name] !== body) current[name] = body;
  };

  let edited = false;
  if (typeof options.customPrompt === "string") {
    const next = replaceEveryVerbose(options.customPrompt, shrinking);
    if (next !== options.customPrompt) { options.customPrompt = next; edited = true; }
  }
  if (typeof options.appendSystemPrompt === "string") {
    const next = replaceEveryVerbose(options.appendSystemPrompt, shrinking);
    if (next !== options.appendSystemPrompt) { options.appendSystemPrompt = next; edited = true; }
  }
  if (Array.isArray(options.contextFiles)) {
    let filesChanged = false;
    const files = options.contextFiles.map((file) => {
      if (typeof file?.content !== "string") return file;
      const content = replaceEveryVerbose(file.content, shrinking);
      if (content === file.content) return file;
      filesChanged = true;
      return { ...file, content };
    });
    if (filesChanged) { options.contextFiles = files; edited = true; }
  }
  for (const [name, body] of Object.entries(sections)) {
    if (name === "skills" || typeof body !== "string") continue;
    const next = replaceEveryVerbose(body, shrinking);
    if (next !== body) { sections[name] = next; edited = true; }
  }

  // What remains may be Pi's own section; compress it under the wording it was rendered with.
  const afterInputs = event.systemPrompt;
  const remaining = shrinking.find((variant) => afterInputs.includes(variant.verbose));
  if (remaining) {
    const before = countVerbose(afterInputs, shrinking);
    const hadSkills = Object.prototype.hasOwnProperty.call(sections, "skills");
    const previous = sections.skills;
    sections.skills = remaining.compressed;
    if (countVerbose(event.systemPrompt, shrinking) < before) {
      edited = true;
    } else if (hadSkills) {
      sections.skills = previous;
    } else {
      delete sections.skills;
    }
  }

  const final = event.systemPrompt;
  if (edited && final.length < initial.length && shrinking.some((variant) => final.includes(variant.compressed))) {
    const residual = countVerbose(final, shrinking);
    return { partial: residual > 0, residual };
  }
  rollback();
  return undefined;
}

/** Boolean form of compressSkillsViaSectionDetailed (true for full and partial success). */
export function compressSkillsViaSection(event: {
  readonly systemPrompt: string;
  systemPromptOptions: BuildSystemPromptOptions;
}): boolean {
  return compressSkillsViaSectionDetailed(event) !== undefined;
}

/**
 * Where a verbose skill list sits in an input the extension does not edit (prompt guidelines, tool snippets or
 * guidelines, a skill description), or undefined.
 */
export function locateUneditableSkillList(opts: BuildSystemPromptOptions, variants?: readonly SkillListVariant[]): string | undefined {
  const lists = variants ?? skillListVariants(opts.skills ?? [], skillFileReadTool(opts) ?? "read");
  if (lists.length === 0) return undefined;
  const holds = (text: unknown): boolean => typeof text === "string" && containsAnyVerbose(text, lists);
  if ((opts.promptGuidelines ?? []).some(holds)) return "promptGuidelines";
  for (const [name, snippet] of Object.entries(opts.toolSnippets ?? {})) if (holds(snippet)) return `toolSnippets.${name}`;
  for (const [name, guidelines] of Object.entries(opts.toolGuidelines ?? {})) {
    if (Array.isArray(guidelines) && guidelines.some(holds)) return `toolGuidelines.${name}`;
  }
  const skill = (opts.skills ?? []).find((entry) => holds(entry.description));
  if (skill) return `the description of skill ${JSON.stringify(skill.name)}`;
  return undefined;
}

/**
 * Strip per-turn churn from trellis `<session-overview>` block.
 *
 * Trellis injects a session-overview that includes `RECENT COMMITS`
 * (shifts on every git commit), `Working directory: Clean/N uncommitted`
 * (shifts on every edit/commit), and `Line count: N / 2000` (shifts on
 * every journal append). These fields are at the tail of the
 * session-overview and poison the prompt-prefix cache for everything
 * that follows.
 *
 * This function surgically removes those three churn fields from the
 * `<session-overview>...</session-overview>` block. The remaining
 * fields (DEVELOPER, GIT STATUS branch-only, CURRENT TASK, ACTIVE
 * TASKS, MY TASKS, JOURNAL FILE active-file-only, PACKAGES, PATHS)
 * are stable within a session and become cache-friendlier.
 *
 * No-op when the `<session-overview>` tag is not present (e.g.
 * trellis hook chose not to inject it, or a different extension
 * owns the prompt).
 */
export function stripSessionOverviewChurn(prompt: string): string {
  const startTag = "<session-overview>";
  const endTag = "</session-overview>";

  const startIdx = prompt.indexOf(startTag);
  if (startIdx === -1) return prompt;

  const endIdx = prompt.indexOf(endTag, startIdx + startTag.length);
  if (endIdx === -1) return prompt;

  const before = prompt.slice(0, startIdx + startTag.length);
  const inner = prompt.slice(startIdx + startTag.length, endIdx);
  const after = prompt.slice(endIdx);

  return before + stripOverviewBody(inner) + after;
}

function stripOverviewBody(inner: string): string {
  return inner
    .replace(/(?:^|\r?\n)## RECENT COMMITS(?=\r?\n|$)(?:\r?\n(?!## )[^\r\n]*)*/, "")
    .replace(/(?:^|\r?\n)Working directory:[^\r\n]*/g, "")
    .replace(/(?:^|\r?\n)Line count:[^\r\n]*/g, "");
}

export function stripSessionOverviewFromOptions(options: BuildSystemPromptOptions): void {
  if (options.customPrompt) options.customPrompt = stripSessionOverviewChurn(options.customPrompt);
  if (options.appendSystemPrompt) options.appendSystemPrompt = stripSessionOverviewChurn(options.appendSystemPrompt);
  if (options.contextFiles) options.contextFiles = options.contextFiles.map((file) => {
    const content = stripSessionOverviewChurn(file.content);
    return content === file.content ? file : { ...file, content };
  });
  const sections = options.sections;
  if (!sections) return;
  for (const [name, body] of Object.entries(sections)) {
    if (typeof body !== "string") continue;
    sections[name] = name === "session-overview" ? stripOverviewBody(body) : stripSessionOverviewChurn(body);
  }
}

/**
 * How many `<session-overview>` blocks in `prompt` still carry churn that stripOverviewBody would remove. Counts
 * every block (stripSessionOverviewChurn handles only the first), so a clean block before an unstripped one does
 * not hide it.
 */
export function countUnstrippedOverviews(prompt: string): number {
  const startTag = "<session-overview>";
  const endTag = "</session-overview>";
  let count = 0;
  let from = 0;
  for (;;) {
    const startIdx = prompt.indexOf(startTag, from);
    if (startIdx === -1) return count;
    const bodyStart = startIdx + startTag.length;
    const endIdx = prompt.indexOf(endTag, bodyStart);
    if (endIdx === -1) return count;
    const inner = prompt.slice(bodyStart, endIdx);
    if (stripOverviewBody(inner) !== inner) count++;
    from = endIdx + endTag.length;
  }
}

/**
 * Session-overview blocks left with churn after the structured strip (they sit in an input the extension does not
 * edit, e.g. promptGuidelines). Process-local, for `/cache-optimizer doctor`; nothing is persisted.
 */
export type OverviewStripOutcome = { residual: number; at: number };

let lastOverviewStripOutcome: OverviewStripOutcome | undefined;

export function recordOverviewStripOutcome(outcome: OverviewStripOutcome | undefined): void {
  lastOverviewStripOutcome = outcome;
}

export function getLastOverviewStripOutcome(): OverviewStripOutcome | undefined {
  return lastOverviewStripOutcome;
}

/** One doctor line when the latest prompt build left session-overview churn behind; otherwise undefined. */
export function describeOverviewStripOutcome(outcome: OverviewStripOutcome | undefined = lastOverviewStripOutcome): string | undefined {
  if (!outcome || outcome.residual <= 0) return undefined;
  return `Session overview: ${outcome.residual} block(s) still carry churn; they come from an input the extension does not edit (e.g. promptGuidelines)`;
}

/**
 * What happened to the skill list on the most recent prompt build. Compression no-ops silently by design when
 * Pi's text is not recognised, which once hid a regression for two weeks (Pi 0.86 changed how the block is
 * assembled); `/cache-optimizer doctor` shows this so that state is visible.
 */
export type SkillCompressionOutcome = {
  applied: "section" | "string" | false;
  /** Why compression did not apply, when it did not. */
  reason?: string;
  /** Section edit kept while verbose copies remain in inputs the extension does not edit. */
  partial?: boolean;
  /** How many verbose copies remain (with `partial`). */
  residual?: number;
  /** Where a remaining copy sits, when known (with `partial`). */
  residualIn?: string;
  visibleSkills: number;
  at: number;
};

let lastSkillCompressionOutcome: SkillCompressionOutcome | undefined;

export function recordSkillCompressionOutcome(outcome: SkillCompressionOutcome): void {
  lastSkillCompressionOutcome = outcome;
}

export function getLastSkillCompressionOutcome(): SkillCompressionOutcome | undefined {
  return lastSkillCompressionOutcome;
}

/** The reason the skill list in `prompt` is left unchanged; call only when neither compression path applied. */
export function explainSkillCompressionSkip(prompt: string, opts: BuildSystemPromptOptions): string {
  if (!featureEnabled("skillCompression", NO_SKILL_COMPRESSION_ENV, true)) return "skill compression is turned off";
  const visible = (opts.skills ?? []).filter((skill) => !skill.disableModelInvocation);
  if (visible.length < SKILL_COMPRESSION_MIN_COUNT) {
    return `only ${visible.length} visible skill(s); compression starts at ${SKILL_COMPRESSION_MIN_COUNT}`;
  }
  if (!prompt.includes("<available_skills>")) {
    return "the prompt has no skill list (no read tool selected, or another extension replaced it)";
  }
  const variants = skillListVariants(opts.skills ?? [], skillFileReadTool(opts) ?? "read");
  if (!containsAnyVerbose(prompt, variants)) {
    return "Pi's skill list format was not recognised; Pi may have changed it (please report this)";
  }
  const uneditable = locateUneditableSkillList(opts, variants);
  if (uneditable) return `a verbose skill list sits in ${uneditable}, which the extension does not edit`;
  return "the compressed list would not be shorter";
}

export function describeSkillCompressionOutcome(outcome: SkillCompressionOutcome | undefined = lastSkillCompressionOutcome): string {
  if (!outcome) return "Skill compression: no prompt built yet in this process";
  const skills = `${outcome.visibleSkills} visible skill(s)`;
  if (outcome.applied === "section") {
    const partial = outcome.partial
      ? `, partial: ${outcome.residual ?? 1} copy(ies) left in inputs the extension does not edit${outcome.residualIn ? ` (${outcome.residualIn})` : ""}`
      : "";
    return `Skill compression: applied (structured skills section, ${skills})${partial}`;
  }
  if (outcome.applied === "string") return `Skill compression: applied (prompt text substitution, ${skills})`;
  return `Skill compression: not applied — ${outcome.reason ?? "unknown reason"}`;
}
