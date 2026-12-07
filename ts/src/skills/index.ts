/**
 * Skills runtime (doc 16 §3.2): load skill packs, bind skills to kernel phases, lint them, and
 * compile them into host skill directories.
 */

export { EVERY_PHASE, loadSkill, loadSkillPack, SHARED_HARNESS, SkillLoadError } from "./pack.ts";
export type { HarnessKitSkillMeta, LoadProblem, Skill, SkillPack } from "./pack.ts";
export { parseYaml, stringifyYaml, YamlError } from "./yaml.ts";
export type { YamlValue } from "./yaml.ts";
export { BODY_MAX_LINES, BODY_WARN_LINES, CLAUDE_CODE_FIELDS, DESCRIPTION_MAX, HK_TOOLS, LINT_RULES, lintPack, lintSkill, NAME_PREFIX, SPEC_FIELDS } from "./lint.ts";
export type { LintIssue, RuleId, Severity } from "./lint.ts";
export { COPIED_DIRS, compiledName, compileForHost, HOST_IDS, MANIFEST_DIR, SkillCompileError } from "./compile.ts";
export type { HostId } from "./compile.ts";
export { lintCommand } from "./cli.ts";
export type { LintCommandOptions, LintCommandResult } from "./cli.ts";
