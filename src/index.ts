// Library entry for the published package (package.json "exports").
//
// The CLI (src/cli/ach.ts) re-exports this barrel so importing EITHER the
// library entry (dist/index.js) or the CLI bundle (dist/cli/ach.js) as a
// module yields the programmatic API with no CLI side effects — the CLI main
// only runs when the bundle is the process entry point (bin execution).
//
// Consumer contract (agentic-coding-harness#5): createDriver, defaultAdapters
// and the adapter classes must be importable from the npm package directly.

export { createDriver, defaultAdapters, type DriverOptions, type Driver } from './core/driver.ts';
export {
  AGENTS,
  HarnessError,
  RunResultSchema,
  RunSpecSchema,
  isKnownAgent,
  type AdapterCapabilities,
  type AdapterExit,
  type AdapterProfileCheck,
  type AdapterProfileIssue,
  type AgentAdapter,
  type AgentEvent,
  type AgentHandle,
  type AgentName,
  CanonicalTokenRecordSchema,
  type CanonicalTokenRecord,
  type ExitStatus,
  type KiroConfig,
  type CopilotConfig,
  type KiroEffective,
  type NormalizedUsageTokens,
  type ReportedUsageCost,
  type RunBudget,
  type RunExit,
  type RunHandle,
  type RunOptions,
  type RunResult,
  type RunSpec,
  type SandboxPolicy,
} from './core/types.ts';
export {
  composePrompt,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  type AttachmentFile,
  type AttachmentManifest,
  type ComposePromptOptions,
  type ComposePromptResult,
} from './core/attachments.ts';
export { runToDirectory, type RunToDirectoryOptions, type RunToDirectoryOutcome } from './core/run-to-directory.ts';
export type { RunDirStatus, RunInvocation, RunStatusFile } from './core/run-artifacts.ts';
// Tamper-evident metering (#59): chained event lines, seal, verification.
export {
  parseFramedLine,
  stripChain,
  unchainedLines,
  verifyChainText,
  type ChainStatus,
  type ChainVerification,
  type RunSeal,
  type SealTotals,
} from './core/hash-chain.ts';
export { parseRunSpec, type RunSpecValidationOptions } from './core/validate.ts';
export {
  WorkspaceEscapeError,
  assertInsideWorkspace,
  canonicalPath,
  isInsideWorkspace,
} from './core/workspace.ts';
export { ClaudeCodeAdapter } from './adapters/claude.ts';
export { KiroAdapter } from './adapters/kiro.ts';
export { CodexAdapter } from './adapters/codex.ts';
export { GeminiAdapter } from './adapters/gemini.ts';
export { AgyAdapter } from './adapters/agy.ts';
export { PrimeAdapter } from './adapters/prime.ts';
export { KiroIdeAdapter } from './adapters/kiro-ide.ts';
export { CopilotAdapter } from './adapters/copilot.ts';
export { CursorAdapter } from './adapters/cursor.ts';
export { OpenCodeAdapter } from './adapters/opencode.ts';
// --- custom agents (#37 command templates, #38 agents.d descriptors) ---
export {
  CUSTOM_AGENT,
  createCustomAdapter,
  splitTemplate,
  type CustomAgentConfig,
  type CustomOutputSpec,
  type UsageFieldPaths,
} from './adapters/custom.ts';
export {
  AgentDescriptorSchema,
  descriptorDirs,
  loadAgentDescriptors,
  type AgentDescriptor,
  type DescriptorIssue,
  type LoadedDescriptor,
} from './core/agent-descriptors.ts';
export { withPricingHints, type PricingHint } from './core/pricing-hints.ts';
export { NullAdapter, NULL_EXIT_ENV, NULL_TURNS_ENV, NULL_CAPABILITIES } from './adapters/null.ts';
export { VERSION } from './version.ts';

// --- public run-record contract (0.9.0 spec §3): registry + external feed ---

export { RunRecordSchema, writeRunRecord, readRunRecord, listRunIds, listRunRecords, registryDir } from './core/registry.ts';
export type { RunRecord } from './core/registry.ts';
export { ExternalRunFeedSchema } from './core/external-source.ts';
export type { ExternalRunFeed } from './core/external-source.ts';
export type { RunSource } from './web/run-source.ts';
