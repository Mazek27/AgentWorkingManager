// The library as the tests use it: the JS names, answered by the client's probe (probe.mjs).
import { PROBE } from './client-env.mjs';
import { probe, probeAsync, rawProbeAsync } from './probe.mjs';

const constants = PROBE ? probe('constants') : {};
export const AGENT_STALE_AFTER_MS = constants.AGENT_STALE_AFTER_MS;
export const NOTES_SHORT_MAX = constants.NOTES_SHORT_MAX;
export const PROTOCOL_VERSION = constants.PROTOCOL_VERSION;
export const CLI_LINE = constants.CLI_LINE;
export const DEFAULT_BATCH = null;
export const LEVELS = Object.fromEntries(
  (constants.LEVELS ?? []).map(([level, model, maxLines]) => [level, { model, maxLines: maxLines ?? Infinity }]),
);
export const LIMITS = constants.LIMITS;
export const NESTED_MIN_MINUTES = constants.NESTED_MIN_MINUTES;
export const NESTED_MIN_SUBTASKS = constants.NESTED_MIN_SUBTASKS;
export const OPUS_WARN_LIMIT = constants.OPUS_WARN_LIMIT;
export const REPO_BRIEF_MAX_CHARS = constants.REPO_BRIEF_MAX_CHARS;
export const SUBTASK_MODELS = constants.SUBTASK_MODELS;
export const HOOK_SWITCHES = constants.HOOK_SWITCHES;
export const EMPTY_TREE = constants.EMPTY_TREE;
export const REVIEW_MODELS = constants.REVIEW_MODELS;
export const DIRTY_THRESHOLD = constants.DIRTY_THRESHOLD;
export const HARNESS_SUBAGENT_CAP = constants.HARNESS_SUBAGENT_CAP;
export const DEFAULT_MAX = constants.DEFAULT_MAX;
export const AGENT_RULES = constants.AGENT_RULES;
export const AGENT_ROLES = constants.AGENT_ROLES;
export const BOARD_REVIEW_AGENT_TYPE = constants.BOARD_REVIEW_AGENT_TYPE;
export const INBOX_DIGEST_AGENT_TYPE = constants.INBOX_DIGEST_AGENT_TYPE;
export const TOOLLESS_AGENT_TYPES = constants.TOOLLESS_AGENT_TYPES;
export const LIGHT_AGENT_TYPES = constants.LIGHT_AGENT_TYPES;
export const ANCESTOR_HEARTBEAT_MS = constants.ANCESTOR_HEARTBEAT_MS;

export const agentName = (...args) => probe('agentName', ...args);
export const authToken = (...args) => probe('authToken', ...args);
export const baseUrl = (...args) => probe('baseUrl', ...args);
export const canonicalRepoUrl = (...args) => probe('canonicalRepoUrl', ...args);
export const commitMarker = (...args) => probe('commitMarker', ...args);
export const commitShaFrom = (...args) => probe('commitShaFrom', ...args);
export const compareVersions = (...args) => probe('compareVersions', ...args);
export const dodLines = (...args) => probe('dodLines', ...args);
export const effortOf = (...args) => probe('effortOf', ...args);
export const fieldsLine = (...args) => probe('fieldsLine', ...args);
export const findProject = (...args) => probe('findProject', ...args);
export const gateCommand = (...args) => probe('gateCommand', ...args);
export const gatesLine = (...args) => probe('gatesLine', ...args);
export const ghPrMergeTarget = (...args) => probe('ghPrMergeTarget', ...args);
export const ghPrMergeTargets = (...args) => probe('ghPrMergeTargets', ...args);
export const gitOriginUrl = (...args) => probe('gitOriginUrl', ...args);
export const identityFromGit = (...args) => probe('identityFromGit', ...args);
export const inReviewLine = (...args) => probe('inReviewLine', ...args);
export const installedPluginVersion = (...args) => probe('installedPluginVersion', ...args);
export const isGhPrCreate = (...args) => probe('isGhPrCreate', ...args);
export const isGhPrMerge = (...args) => probe('isGhPrMerge', ...args);
export const isGitCommit = (...args) => probe('isGitCommit', ...args);
export const isStale = (...args) => probe('isStale', ...args);
export const labelsLine = (...args) => probe('labelsLine', ...args);
export const normalizePath = (...args) => probe('normalizePath', ...args);
export const pluginBehindLine = (...args) => probe('pluginBehindLine', ...args);
export const pluginVersion = (...args) => probe('pluginVersion', ...args);
export const prNumberFrom = (...args) => probe('prNumberFrom', ...args);
export const prUrlFrom = (...args) => probe('prUrlFrom', ...args);
export const priorityRank = (...args) => probe('priorityRank', ...args);
export const projectIdentity = (...args) => probe('projectIdentity', ...args);
export const protocolLines = (...args) => probe('protocolLines', ...args);
export const protocolMismatchLine = (...args) => probe('protocolMismatchLine', ...args);
export const reviewGateLine = (...args) => probe('reviewGateLine', ...args);
export const sameRepoUrl = (...args) => probe('sameRepoUrl', ...args);
export const sessionActor = (...args) => probe('sessionActor', ...args);
export const shortenNotes = (...args) => probe('shortenNotes', ...args);
export const templatesLine = (...args) => probe('templatesLine', ...args);
export const transcriptUsage = (...args) => probe('transcriptUsage', ...args);
export const versionChanges = (...args) => probe('versionChanges', ...args);
export const versionsLine = (...args) => probe('versionsLine', ...args);
export const heartbeat = (...args) => probeAsync('heartbeat', ...args);

export class ApiError extends Error {
  constructor(message, status, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export async function api(path, init) {
  const out = (await rawProbeAsync('api', [path, init])).value;
  if (out.error === undefined) return out.value;
  if (out.status) throw new ApiError(out.error, out.status, out.retryAfter);
  throw new Error(out.error);
}

export const lightAgentType = (...args) => probe('lightAgentType', ...args);
export const isToollessAgentType = (...args) => probe('isToollessAgentType', ...args);
export const sameAgentType = (...args) => probe('sameAgentType', ...args);
export const inboxAdvice = (...args) => probe('inboxAdvice', ...args);
export const findTaskKeys = (...args) => probe('findTaskKeys', ...args);
export const findConflict = (...args) => probe('findConflict', ...args);
export const reservationsLine = (...args) => probe('reservationsLine', ...args);
export const normalizePathPattern = (...args) => probe('normalizePathPattern', ...args);
export const pathMatchesPattern = (...args) => probe('pathMatchesPattern', ...args);
export const detectRunner = (...args) => probe('detectRunner', ...args);
export const stripAnsi = (...args) => probe('stripAnsi', ...args);
export const parseTestOutput = (...args) => probe('parseTestOutput', ...args);
export const parseCompileFailure = (...args) => probe('parseCompileFailure', ...args);
export const formatSummary = (...args) => probe('formatSummary', ...args);
export const formatNote = (...args) => probe('formatNote', ...args);
export const isGreen = (...args) => probe('isGreen', ...args);
export const summarize = (...args) => probe('summarize', ...args);
export const digest = (...args) => probe('digest', ...args);
export const fileList = (...args) => probe('fileList', ...args);
export const toastText = (...args) => probe('toastText', ...args);
export const toastCommand = (...args) => probe('toastCommand', ...args);
export const formatSegment = (...args) => probe('formatSegment', ...args);
export const readRepoSettings = (...args) => probe('readRepoSettings', ...args);
export const validProjectName = (...args) => probe('validProjectName', ...args);
export const validateSettings = (...args) => probe('validateSettings', ...args);
export const loadSettings = (...args) => probe('loadSettings', ...args);
export const settingsWarnings = (...args) => probe('settingsWarnings', ...args);
export const inboxDigestMin = (...args) => probe('inboxDigestMin', ...args);
export const hookEnabled = (...args) => probe('hookEnabled', ...args);
export const pickAutoClaimTask = (...args) => probe('pickAutoClaimTask', ...args);
export const autoClaimLine = (...args) => probe('autoClaimLine', ...args);
export const matchesAny = (...args) => probe('matchesAny', ...args);
export const openReviewSubtasks = (...args) => probe('openReviewSubtasks', ...args);
export const reviewState = (...args) => probe('reviewState', ...args);
export const gateCommands = (...args) => probe('gateCommands', ...args);
export const ranWithOtherCommand = (...args) => probe('ranWithOtherCommand', ...args);
export const gateFindingLines = (...args) => probe('gateFindingLines', ...args);
export const commandGateFindings = (...args) => probe('commandGateFindings', ...args);
export const staticGateResults = (...args) => probe('staticGateResults', ...args);
export const outputTail = (...args) => probe('outputTail', ...args);
export const runCommandGate = (...args) => probe('runCommandGate', ...args);
export const lowInitHookTimeouts = (...args) => probe('lowInitHookTimeouts', ...args);
export const initHookTimeoutLine = (...args) => probe('initHookTimeoutLine', ...args);
export const outputText = (...args) => probe('outputText', ...args);
export const loadState = (...args) => probe('loadState', ...args);
export const saveState = (...args) => probe('saveState', ...args);
export const statePath = (...args) => probe('statePath', ...args);
export const saveSubagent = (...args) => probe('saveSubagent', ...args);
export const saveSubagentCredential = (...args) => probe('saveSubagentCredential', ...args);
export const plainAgentId = (...args) => probe('plainAgentId', ...args);
export const secretPatch = (...args) => probe('secretPatch', ...args);
export const agentCredentialOf = (...args) => probe('agentCredentialOf', ...args);
export const agentHeaders = (...args) => probe('agentHeaders', ...args);
export const ancestorAgentIds = (...args) => probe('ancestorAgentIds', ...args);
export const outboxPath = (...args) => probe('outboxPath', ...args);
export const outboxFailedPath = (...args) => probe('outboxFailedPath', ...args);
export const enqueue = (...args) => probe('enqueue', ...args);

export const agentLiveness = (...args) => probeAsync('agentLiveness', ...args);
// The one piece of module state the tests set: the session whose saved credentials are looked up. Each probe is a new
// process, so the call goes through `sequence` with it set first.
let session = '';
export const setCurrentSession = (sid) => (session = sid);
export async function heartbeatAncestors(...args) {
  if (!session) return probeAsync('heartbeatAncestors', ...args);
  const calls = [
    ['setCurrentSession', [session]],
    ['heartbeatAncestors', args],
  ];
  return (await probeAsync('sequence', calls))[1].value;
}
export const registerSession = (...args) => probeAsync('registerSession', ...args);
export const ensureRegistered = (...args) => probeAsync('ensureRegistered', ...args);
export async function sendOrQueue(path, init) {
  try {
    return await probeAsync('sendOrQueue', path, init);
  } catch (e) {
    const status = Number(/-> HTTP (\d+)/.exec(e.message)?.[1]) || undefined;
    throw status ? new ApiError(e.message, status) : e;
  }
}

export class GitError extends Error {}
const gitCall =
  (name) =>
  (...args) => {
    try {
      return probe(name, ...args);
    } catch (e) {
      throw new GitError(e.message);
    }
  };
export const headSha = gitCall('headSha');
export const isDirty = gitCall('isDirty');
export const diffStats = gitCall('diffStats');
export const aheadCount = gitCall('aheadCount');
export const resolveGateBase = gitCall('resolveGateBase');
export const FULL_SHA_RE = { test: (sha) => probe('isFullSha', sha) };
export const reviewGateFindings = (gates, task, opts) => probe('reviewGateFindings', gates, task, opts);

export const normalizeControl = (...args) => probe('normalizeControl', ...args);
export const cachedControl = (...args) => probe('cachedControl', ...args);
export const controlDenyReason = (...args) => probe('controlDenyReason', ...args);
export const controlLine = (...args) => probe('controlLine', ...args);
export const isAwmTool = (...args) => probe('isAwmTool', ...args);
export const readTurn = (...args) => probe('readTurn', ...args);

export const failedWritesLine = () => probe('failedWritesLine');
export const pruneSessionState = (now = Date.now()) => probe('pruneSessionState', now);
export const acquireOnce = (input, argv) => probe('acquireOnce', input, argv);
export const showToast = (title, body) => probe('showToast', title, body);
/** `clock` is read as one reading of it: the probe cannot take a function. */
export const replayOutbox = ({ clock, ...opts } = {}) =>
  probeAsync('replayOutbox', clock ? { ...opts, clock: [clock()] } : opts).then((out) => out[1]);
/** `[held, the lock file is there]` as seen while the lock is held. */
export const withOutboxLock = (waitMs) => probe('withOutboxLock', waitMs);

export const commandVerb = (...args) => probe('commandVerb', ...args);
export const traceRecord = (...args) => probe('traceRecord', ...args);
export const startRecord = (...args) => probe('startRecord', ...args);
export const isDue = (...args) => probe('isDue', ...args);

export const normalizeRole = (...args) => probe('normalizeRole', ...args);
export const delegateMarker = (...args) => probe('delegateMarker', ...args);
export const parseDelegateMarker = (...args) => probe('parseDelegateMarker', ...args);
export const buildBrief = (...args) => probe('buildBrief', ...args);
export const pickSubtask = (...args) => probe('pickSubtask', ...args);
export const isDelegateMarkerLine = (...args) => probe('isDelegateMarkerLine', ...args);
export const buildHandoffDraft = (...args) => probe('buildHandoffDraft', ...args);
/** The probe takes the sizes of the existing files in place of `exists`. */
export function pickFilesToOpen(task, { exists, limit }) {
  const sizes = {};
  JSON.stringify(task, (_key, v) => {
    if (typeof v !== 'string') return v;
    const path = v
      .trim()
      .replaceAll('\\', '/')
      .replace(/^(\.\/)+/, '');
    const info = exists(path);
    if (info) sizes[path] = info.size ?? 0;
    return v;
  });
  return probe('pickFilesToOpen', task, sizes, limit);
}
export const nextStep = (...args) => probe('nextStep', ...args);
export const latestSessionTask = (...args) => probe('latestSessionTask', ...args);
export const renderResume = (...args) => probe('renderResume', ...args);
export const parseWorktrees = (...args) => probe('parseWorktrees', ...args);
export const buildRecovery = (...args) => probe('buildRecovery', ...args);
export const renderRecovery = (...args) => probe('renderRecovery', ...args);
export const orphanedTasks = (...args) => probe('orphanedTasks', ...args);
export const dirtyWorktrees = (...args) => probe('dirtyWorktrees', ...args);
export const levelFor = (...args) => probe('levelFor', ...args);
export const findingTitle = (...args) => probe('findingTitle', ...args);
export const parseReviewTitle = (...args) => probe('parseReviewTitle', ...args);
export const normalizeSummary = (...args) => probe('normalizeSummary', ...args);
export const isDuplicate = (...args) => probe('isDuplicate', ...args);
export const validateFindings = (...args) => probe('validateFindings', ...args);
export const scenarioNote = (...args) => probe('scenarioNote', ...args);
export const computeVerdict = (...args) => probe('computeVerdict', ...args);
export const planApply = (...args) => probe('planApply', ...args);
export const othersNote = (...args) => probe('othersNote', ...args);
export const parseTaskIds = (...args) => probe('parseTaskIds', ...args);
export const positiveInt = (...args) => probe('positiveInt', ...args);
export const findMilestone = (...args) => probe('findMilestone', ...args);
export const groupOf = (...args) => probe('groupOf', ...args);
export const kindDecision = (...args) => probe('kindDecision', ...args);
export const applyOpusGuard = (...args) => probe('applyOpusGuard', ...args);
export const planWave = (...args) => probe('planWave', ...args);
export const questionAge = (...args) => probe('questionAge', ...args);
export const scopeQuestions = (...args) => probe('scopeQuestions', ...args);
export const renderStatus = (...args) => probe('renderStatus', ...args);
export const buildPrompt = (...args) => probe('buildPrompt', ...args);
export const briefSkeleton = (...args) => probe('briefSkeleton', ...args);
export const parseState = (...args) => probe('parseState', ...args);
export const mergeState = (...args) => probe('mergeState', ...args);
export const classifyResume = (...args) => probe('classifyResume', ...args);
export const agentKindOf = (task, override) => kindDecision(task, override).kind;
export const renderWaveResume = (state, rows) => probe('renderResume.wave', state, rows);

// lock.rs answers through `lockAll` ([[name, args], ...]).
const lock = (name, ...args) => probe('lockAll', [[name, args]])?.[0]; // no probe: collected, then skipped
const lockConstants = PROBE ? lock('constants') : {};
export const DEFAULT_LOCK = lockConstants.DEFAULT_LOCK;
export const DEFAULT_TTL_SEC = lockConstants.DEFAULT_TTL_SEC;
export const DEFAULT_WAIT_SEC = lockConstants.DEFAULT_WAIT_SEC;
export const QUEUE_STALE_SEC = lockConstants.QUEUE_STALE_SEC;
export const DEFAULT_PARK_SEC = lockConstants.DEFAULT_PARK_SEC;
export const MAX_PARK_SEC = lockConstants.MAX_PARK_SEC;
export const HOLDER_SCRIPT = lockConstants.HOLDER_SCRIPT;
export const lockPaths = (...args) => lock('lockPaths', ...args);
export const ticketName = (...args) => lock('ticketName', ...args);
export const formatTicket = (...args) => lock('formatTicket', ...args);
export const parseTicket = (...args) => lock('parseTicket', ...args);
export const onlyParkedAhead = (...args) => lock('onlyParkedAhead', ...args);
export const mayTry = (...args) => lock('mayTry', ...args);
export const cleanOwner = (...args) => lock('cleanOwner', ...args);
export const holderArgs = ({ waiterPid = '', ...options }) =>
  lock('holderArgs', {
    waitSec: DEFAULT_WAIT_SEC,
    ttlSec: DEFAULT_TTL_SEC,
    owner: '',
    waiterPid: String(waiterPid),
    ...options,
  });
export const parseOwner = (...args) => lock('parseOwner', ...args);
export const describeQueue = (...args) => lock('describeQueue', ...args);
export const formatAge = (...args) => lock('formatAge', ...args);
export const clampLeaseTtl = (...args) => lock('clampLeaseTtl', ...args);
export const parseLeaseToken = (...args) => lock('parseLeaseToken', ...args);
export const formatLeaseToken = (...args) => lock('formatLeaseToken', ...args);
export const describeLeaseHolder = (...args) => lock('describeLeaseHolder', ...args);
export const describeLeaseQueue = (...args) => lock('describeLeaseQueue', ...args);
export const describeLeaseBusy = (...args) => lock('describeLeaseBusy', ...args);
export const renewRetryMs = (...args) => lock('renewRetryMs', ...args);
export const describeOwner = (o) =>
  lock(
    'describeOwner',
    o
      ? Object.entries(o)
          .map(([k, v]) => `${k}=${v}`)
          .join('\n')
      : '',
  );
export const TICKET_RE = { test: (name) => lock('isTicketName', name) };
export const ticketState = (ticket, { now, mtimeMs }) => lock('ticketState', ticket, now, mtimeMs); // the probe: pid 1 lives

export const redactor = (agent) => (text) => probe('redactAll', agent, {}, [text])[0];

export const buildCheck = (...args) => probe('buildCheck', ...args);
export const parseBiomeOutput = (...args) => probe('parseBiomeOutput', ...args);
export const parseCheckOutput = (...args) => probe('parseCheckOutput', ...args);
export const parseCli = (...args) => probe('parseCli', ...args);
export const parseTscOutput = (...args) => probe('parseTscOutput', ...args);
export const parseVitestJson = (...args) => probe('parseVitestJson', ...args);
export const withReporter = (...args) => probe('withReporter', ...args);

export const linkedCommitsOf = (...args) => probe('linkedCommitsOf', ...args);
export const parseNumstatZ = (...args) => probe('parseNumstatZ', ...args);
export const claimTime = (...args) => probe('claimTime', ...args);
export const repoRoot = (...args) => probe('repoRoot', ...args);
export const parseArgs = (...args) => probe('parseArgs', ...args);
export const git = (args, { cwd }) => gitCall('git')(args, cwd);
export const diffFiles = gitCall('diffFiles');
export const uncommittedFiles = gitCall('uncommittedFiles');
export const commitsSince = gitCall('commitsSince');
export class UsageError extends Error {}
export function resolveBase(options) {
  const out = probe('resolveBase.kind', options);
  if (out.kind) throw new (out.kind === 'usage' ? UsageError : GitError)(out.error);
  return out.value;
}
export const inboxSummary = (...args) => probe('inboxSummary', ...args);
