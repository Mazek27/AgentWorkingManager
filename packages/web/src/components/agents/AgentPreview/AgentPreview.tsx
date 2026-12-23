import type { Question, RunningToolCall, ToolCall } from '@awm/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { STATE_UI } from '@/components/agents/AgentTreeCard';
import { CheckIcon, CrossIcon, QuestionIcon } from '@/components/common/BadgeIcons';
import { LiveDot } from '@/components/common/LiveDot';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { agentRowStateTitle, sessionDuration } from '@/lib/agents/agents';
import { agentsLabel, flowNodeName, formatCost } from '@/lib/agents/agentTree';
import { toolDisplayName } from '@/lib/agents/toolCalls';
import { formatDuration } from '@/lib/format';
import { projectTabHref } from '@/lib/nav/nav';
import { cn } from '@/lib/utils';

export interface AgentPreviewTask {
  /** `AWM-633`; absent for a task without a key. */
  key?: string | null;
  title: string;
  /** Step (subtask) titles in order. */
  steps: readonly string[];
  /** Index of the current step (the first not done); null = all steps done or no plan. */
  current: number | null;
  /** The task is orphaned (its agent stopped responding). */
  orphaned?: boolean;
  /** The task is neither done nor in review: a removed agent left it behind. */
  unfinished?: boolean;
}

export interface AgentPreviewChild {
  id: string;
  /** Short name (`sub-ac956dfa`). */
  name: string;
  state: 'live' | 'waiting' | 'idle' | 'stale';
  finished?: boolean;
  costUsd: number;
}

export interface AgentPreviewProps {
  row: AgentRowData;
  now: number;
  task?: AgentPreviewTask | null;
  /** The agent's open question: shown with its options as one-click answers. */
  question?: Question | null;
  /** Called with the picked option; the caller wires `useQuestionActions().send`. */
  onAnswer?: (answer: string) => void;
  answerBusy?: boolean;
  /** Where free-text answers go (Inbox link under the options). */
  answerHref?: string;
  /** The project records tool calls. Off shows the Settings hint instead of the calls. */
  traceOn: boolean;
  /** Newest first. */
  toolCalls?: readonly ToolCall[];
  /** Calls in progress, oldest first (`ToolCallsResult.running`); listed above the finished ones. */
  running?: readonly RunningToolCall[];
  /** Total calls the agent made (header text `Used N tools`); defaults to finished plus running. */
  toolCount?: number;
  /** Direct children of an orchestrator (the Branch section), costliest first. */
  branch?: readonly AgentPreviewChild[];
  /** Own cost, for the finished agent's Cost line. */
  ownCostUsd?: number;
  /** Cost of the whole branch (orchestrator header / finished Cost line). */
  branchCostUsd?: number;
  /** Handoff text of a finished agent. */
  handoff?: string | null;
  onOpenTask?: () => void;
  onUnassign?: () => void;
  onOpenChild?: (id: string) => void;
  /** Close button in the header (the side panel); absent = none. */
  onClose?: () => void;
  /** Pause / Stop (step 3 passes `AgentControls`). */
  controls?: ReactNode;
  /** Touch layout (the phone sheet): answer options and links are at least 44px tall. */
  touch?: boolean;
  /** Leave out the name / state / role line (the flow-map node's own header already shows it). */
  hideHeader?: boolean;
  className?: string;
}

const SECTION = 'flex min-w-0 flex-col gap-1.5 border-b border-divider px-3 py-2.5 last:border-b-0';
const LABEL = 'm-0 text-[11px] font-semibold uppercase tracking-wider text-muted';
const LINK = 'text-accent-text underline-offset-2 hover:underline';

function Section({ label, aside, children }: { label?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <div className={SECTION}>
      {(label || aside) && (
        <div className="flex min-w-0 items-baseline justify-between gap-2">
          {label && <p className={LABEL}>{label}</p>}
          {aside}
        </div>
      )}
      {children}
    </div>
  );
}

function segmentClass(i: number, current: number | null, stopped: boolean): string {
  if (current === null || i < current) return 'bg-green-deep';
  if (i === current) return stopped ? 'bg-red-text' : 'bg-accent';
  return 'bg-line';
}

/** One bar segment per step: done green, current accent (red when stopped), the rest neutral. */
function StepBar({ steps, current, stopped }: { steps: number; current: number | null; stopped: boolean }) {
  const label =
    current === null ? `All ${steps} steps done` : `${stopped ? 'Stopped at step' : 'Step'} ${current + 1} of ${steps}`;
  return (
    <div role="img" aria-label={label} className="flex gap-[3px]">
      {Array.from({ length: steps }, (_, i) => (
        <span key={i} className={cn('h-[5px] flex-1 rounded-sm', segmentClass(i, current, stopped))} />
      ))}
    </div>
  );
}

function TaskBlock({
  task,
  stopped,
  finished,
  onOpenTask,
}: {
  task: AgentPreviewTask;
  stopped: boolean;
  finished: boolean;
  onOpenTask?: () => void;
}) {
  const current = finished ? null : task.current;
  const step = current === null ? undefined : task.steps[current];
  return (
    <>
      <div className="min-w-0 break-words text-[13px] leading-[18px]">
        {task.key &&
          (onOpenTask ? (
            <button type="button" onClick={onOpenTask} className={cn('mr-1.5 font-mono text-[11px] font-medium', LINK)}>
              {task.key}
            </button>
          ) : (
            <b className="mr-1.5 font-mono text-[11px] font-medium text-fg-body">{task.key}</b>
          ))}
        {task.title}
      </div>
      {task.steps.length > 0 && <StepBar steps={task.steps.length} current={current} stopped={stopped} />}
      {current !== null && step !== undefined && (
        <div className="truncate text-xs text-fg-body">
          {stopped ? 'Stopped at step' : 'step'} {current + 1}/{task.steps.length}: {step}
        </div>
      )}
    </>
  );
}

function QuestionBlock({
  question,
  onAnswer,
  busy,
  answerHref,
  touch,
}: {
  question: Question;
  onAnswer?: (answer: string) => void;
  busy?: boolean;
  answerHref?: string;
  touch?: boolean;
}) {
  return (
    <Section
      label={
        <span className="flex items-center gap-1.5 text-amber-text">
          <QuestionIcon />
          Asked
        </span>
      }
    >
      <p className="m-0 text-[13px] leading-[18px] text-fg">{question.question}</p>
      {question.options && question.options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {question.options.map((o, i) => (
            <Button
              key={o}
              variant={i === 0 ? 'primary' : 'secondary'}
              size="xs"
              disabled={busy || !onAnswer}
              onClick={() => onAnswer?.(o)}
              className={cn('min-w-0 justify-start', touch && 'min-h-11 px-3 text-[13px]')}
            >
              <span className="truncate">{o}</span>
            </Button>
          ))}
        </div>
      )}
      {answerHref && (
        <Link
          to={answerHref}
          className={cn('inline-flex items-center gap-1.5 self-start text-xs', LINK, touch && 'min-h-11')}
        >
          <OpenIcon />
          Answer in Inbox
        </Link>
      )}
    </Section>
  );
}

function OpenIcon() {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
    >
      <path d="M5 2.5H2.5v7h7V7M7 2h3v3M10 2L5.5 6.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** One trace line: result icon (ok green, failed red, running grey), tool, summary, age. */
function TraceRow({ call, now }: { call: ToolCall | (RunningToolCall & { status: 'running' }); now: number }) {
  const { status } = call;
  const failed = status === 'error';
  return (
    <li data-status={status} className="flex min-w-0 items-center gap-2 text-xs">
      <span
        role="img"
        aria-label={failed ? 'failed' : status === 'running' ? 'running' : 'ok'}
        className={cn(
          'flex w-3 shrink-0 justify-center',
          failed ? 'text-red-text' : status === 'running' ? 'text-muted' : 'text-green-deep',
        )}
      >
        {failed ? <CrossIcon /> : status === 'running' ? <DotIcon /> : <CheckIcon />}
      </span>
      <span className="shrink-0 font-mono text-[11px] font-semibold">{toolDisplayName(call.tool)}</span>
      <span className="min-w-0 flex-1 truncate text-muted">{call.summary}</span>
      <span className="shrink-0 text-muted">
        <RelativeTime iso={call.at} now={now} format="short" />
      </span>
    </li>
  );
}

function DotIcon() {
  return <span className="size-2 rounded-full bg-current" />;
}

function ChildRow({ child, max, onOpen }: { child: AgentPreviewChild; max: number; onOpen?: (id: string) => void }) {
  const pct = max > 0 ? Math.round((child.costUsd / max) * 100) : 0;
  const suffix = child.finished ? ', finished' : child.state === 'waiting' ? ', waiting on you' : '';
  return (
    <button
      type="button"
      onClick={() => onOpen?.(child.id)}
      aria-label={`Preview ${child.name}${suffix}`}
      className="col-span-4 grid grid-cols-subgrid items-center py-1 text-left text-xs text-fg-body"
    >
      <LiveDot state={child.finished ? 'idle' : child.state} label={child.name} />
      <span className="truncate font-mono text-[11px]">{child.name}</span>
      <span className="block h-1 overflow-hidden rounded-sm bg-line">
        {pct > 0 && <span className="block h-full rounded-sm bg-accent" style={{ width: `${pct}%` }} />}
      </span>
      <span className="text-right font-mono text-[11px]">{formatCost(child.costUsd)}</span>
    </button>
  );
}

/**
 * The content of an opened flow-map node (Peek, design `Peek.dc.html`): header (state, name, role, Open task,
 * controls, up / seen), the task with its step bar, an open question with one-click options, the branch cost list of
 * an orchestrator, the tool-call trace (or the Settings hint while the project has it off) and a finished agent's
 * handoff. Pure props: no data hooks, so the phone sheet reuses it; the caller wires data and callbacks. Built for
 * the 240px node: text-xs, truncation, tight spacing.
 */
export function AgentPreview({
  row,
  now,
  task,
  question,
  onAnswer,
  answerBusy,
  answerHref,
  traceOn,
  toolCalls = [],
  running = [],
  toolCount,
  branch = [],
  ownCostUsd,
  branchCostUsd,
  handoff,
  onOpenTask,
  onUnassign,
  onOpenChild,
  onClose,
  controls,
  touch = false,
  hideHeader = false,
  className,
}: AgentPreviewProps) {
  const { agent, state } = row;
  const removed = agent.removedAt !== null;
  const finished = removed && !task?.unfinished;
  const stale = !finished && (removed || state === 'stale');
  const name = flowNodeName(agent.name, agent.parentAgentId !== null);
  const calls = [...running.map((r) => ({ ...r, status: 'running' as const })).reverse(), ...toolCalls].slice(0, 5);
  const used = toolCount ?? toolCalls.length + running.length;
  const maxChildCost = Math.max(0, ...branch.map((k) => k.costUsd));
  let seen: ReactNode;
  if (agent.removedAt !== null) {
    seen = `ran ${formatDuration(Date.parse(agent.removedAt) - Date.parse(agent.registeredAt))}`;
  } else if (state !== 'live') {
    // Idle or stale: no session length (`up ended`), only when it was last seen.
    seen = (
      <>
        seen <RelativeTime iso={agent.lastSeenAt} now={now} format="short" />
      </>
    );
  } else {
    seen = (
      <>
        up {sessionDuration(agent, now)} · seen <RelativeTime iso={agent.lastSeenAt} now={now} format="compact" />
      </>
    );
  }
  return (
    <div
      data-state={finished ? 'finished' : stale ? 'stale' : state}
      className={cn('flex min-w-0 flex-col rounded-board border border-line bg-surface text-xs', className)}
    >
      <Section>
        {!hideHeader && (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <LiveDot state={removed ? 'idle' : state} label={agentRowStateTitle(agent, state, now)} />
            <span className="min-w-0 truncate text-[13px] font-semibold">{name}</span>
            {removed ? (
              <Badge tone="neutral">removed</Badge>
            ) : stale ? (
              <span className={`font-semibold ${STATE_UI.stale.className}`}>Stale</span>
            ) : (
              agent.role && <Badge tone="neutral">{agent.role}</Badge>
            )}
            {onClose && (
              <Button
                variant="icon"
                aria-label="Close preview"
                onClick={onClose}
                className={cn('ml-auto', touch && 'size-11')}
              >
                <CrossIcon />
              </Button>
            )}
          </div>
        )}
        {agent.description && <p className="m-0 text-[13px] leading-[19px] text-fg-body">{agent.description}</p>}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {task && onOpenTask && (
            <Button variant="secondary" size="xs" onClick={onOpenTask}>
              <OpenIcon />
              Open task
            </Button>
          )}
          {!removed && controls}
          <span className="ml-auto whitespace-nowrap text-xs text-muted">{seen}</span>
        </div>
      </Section>

      {task && (
        <Section label={finished ? (handoff ? 'Handoff' : 'Task') : stale ? undefined : 'Now'}>
          {stale && task.orphaned && (
            <Badge tone="red" className="self-start">
              orphaned
            </Badge>
          )}
          <TaskBlock task={task} stopped={stale} finished={finished} onOpenTask={onOpenTask} />
          {finished && handoff && <p className="m-0 text-[13px] leading-[19px] text-fg-body">{handoff}</p>}
          {stale && onUnassign && (
            <Button variant="primary" size="xs" onClick={onUnassign} className="self-start">
              Unassign the task
            </Button>
          )}
        </Section>
      )}

      {question && !finished && (
        <QuestionBlock
          question={question}
          onAnswer={onAnswer}
          busy={answerBusy}
          answerHref={answerHref}
          touch={touch}
        />
      )}

      {branch.length > 0 && (
        <Section
          label={finished ? 'Cost' : 'Branch'}
          aside={
            <span className="font-mono text-[11px] text-fg-body">
              {finished
                ? `${formatCost(ownCostUsd ?? 0)} own · ${formatCost(branchCostUsd ?? 0)} branch`
                : `${agentsLabel(branch.length + 1)} · ${formatCost(branchCostUsd ?? 0)}${
                    ownCostUsd === undefined
                      ? ''
                      : ` (${formatCost(ownCostUsd)} own · ${formatCost(Math.max(0, (branchCostUsd ?? 0) - ownCostUsd))} branch)`
                  }`}
            </span>
          }
        >
          {/* One grid for all rows, so every bar track has the same width. */}
          <div className="grid grid-cols-[8px_minmax(0,auto)_minmax(24px,1fr)_auto] gap-x-2">
            {branch.map((c) => (
              <ChildRow key={c.id} child={c} max={maxChildCost} onOpen={onOpenChild} />
            ))}
          </div>
        </Section>
      )}

      {!traceOn ? (
        <Section label="Trace">
          <p className="m-0 text-[13px] leading-[19px] text-fg-body">
            This project does not record tool calls. Turn on Agent trace in{' '}
            <Link to={projectTabHref(agent.projectId, 'settings')} className={LINK}>
              Settings
            </Link>{' '}
            to see them here. Running sessions pick it up when they register again.
          </p>
        </Section>
      ) : (
        calls.length > 0 && (
          <Section
            label={stale ? 'Last calls' : 'Trace'}
            aside={<span className="text-xs text-muted">Used {used} tools</span>}
          >
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {calls.map((c) => (
                <TraceRow key={'id' in c ? c.id : c.toolUseId} call={c} now={now} />
              ))}
            </ul>
          </Section>
        )
      )}
    </div>
  );
}
