/**
 * hosts (doc 16 §1, doc 14 §4–5): which agent hosts are installed, and the
 * `init --agent` writers that connect a repository to them.
 *
 *   detectHosts(opts)            binaries on PATH, home and project dirs, app bundles
 *   planInit(opts) → changes     MCP entry, pre-tool hook, AGENTS.md / CLAUDE.md block, skills
 *   applyChanges(root, changes)  write them (--dry-run shows them instead)
 *   SkillInstaller               swap point for the skills compiler
 */
export { detectHosts, which, type DetectedHost, type DetectOptions } from "./detect.ts";
export { BLOCK_BEGIN, BLOCK_END, InitError } from "./edit.ts";
export { agentsBlock, applyChanges, defaultLauncher, hookCommand, installedHosts, planInit, type FileChange, type InitOptions, type InitPlan } from "./init.ts";
export { CompiledSkillInstaller, CopySkillInstaller, DEFAULT_SKILLS_ROOT, renameSkill, type SkillInstaller } from "./skills.ts";
export { HOST_IDS, hostId, HOSTS, SKILL_ROOTS, type HostId, type HostSpec, type Launcher, type SkillTarget } from "./specs.ts";
export { antigravityTier, claudeModel, configuredDelegates, DEFAULT_DELEGATES, DELEGATE_HOSTS, DELEGATE_ROLES, delegateFile, hostModel, delegateName, delegatePath, type DelegateHost, type DelegateModels, type DelegateRole } from "./delegates.ts";
