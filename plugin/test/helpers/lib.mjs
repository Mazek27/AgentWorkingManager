// The library as the tests use it: the JS names, answered by the client's probe (probe.mjs).
import { PROBE } from './client-env.mjs';
import { probe, probeAsync, rawProbeAsync } from './probe.mjs';

const constants = PROBE ? probe('constants') : {};
export const AGENT_STALE_AFTER_MS = constants.AGENT_STALE_AFTER_MS;
export const NOTES_SHORT_MAX = constants.NOTES_SHORT_MAX;
export const PROTOCOL_VERSION = constants.PROTOCOL_VERSION;
export const DOC_SCRIPT_PATH = constants.DOC_SCRIPT_PATH;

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
