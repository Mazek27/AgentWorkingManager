import type { Question } from '@awm/shared';
import { useNavigate } from 'react-router';
import { useAgentToolCalls, useTask, useUpdateTask } from '@/api/queries';
import { AgentControls } from '@/components/agents/AgentControls';
import { AgentPreview, type AgentPreviewChild } from '@/components/agents/AgentPreview';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { useQuestionActions } from '@/components/questions/useQuestionActions';
import { type AgentTreeNode, flowNodeName } from '@/lib/agents/agentTree';

type RowAgent = AgentRowData['agent'];

/** The direct children of a node as the Branch section lists them, costliest branch first. */
export function previewBranch(
  node: AgentTreeNode<RowAgent>,
  stateOf: (agent: RowAgent) => AgentRowData['state'],
): AgentPreviewChild[] {
  return [...node.children]
    .sort((a, b) => b.rollup.costUsd - a.rollup.costUsd)
    .map((c) => ({
      id: c.agent.id,
      name: flowNodeName(c.agent.name, c.agent.parentAgentId !== null),
      state: stateOf(c.agent),
      finished: c.agent.removedAt !== null,
      costUsd: c.rollup.costUsd,
    }));
}

import { inboxQuestionHref, taskPath } from '@/lib/nav/hrefs';
/** First not-done step, null when every step is done (or there are none). */
export function currentStep(statuses: readonly string[]): number | null {
  const i = statuses.findIndex((s) => s !== 'done');
  return i < 0 ? null : i;
}

interface PreviewProps {
  node: AgentTreeNode<RowAgent>;
  row: AgentRowData;
  now: number;
  traceOn: boolean;
  stateOf: (agent: RowAgent) => AgentRowData['state'];
  onOpenChild?: (id: string) => void;
  /** The phone sheet: 44px targets for the answer options. */
  touch?: boolean;
  onClose?: () => void;
}

/** The preview with the answer wiring of one open question (its own component: the hook needs a question). */
function Body({
  question,
  answer,
  ...props
}: PreviewProps & { question: Question | null; answer?: { send: (v: string) => boolean; busy: boolean } }) {
  const { node, row, now, traceOn, stateOf, onOpenChild, touch, onClose } = props;
  const { agent } = row;
  const navigate = useNavigate();
  const update = useUpdateTask();
  // Detail only for an agent that has a task; this component exists for the open node only.
  const taskId = row.task?.id ?? '';
  const detail = useTask(taskId, taskId !== '').data;
  const trace = useAgentToolCalls(agent.id, traceOn);
  const recorded = traceOn && trace.data?.enabled ? trace.data : null;
  const steps = detail?.subtasks ?? [];
  const status = detail?.status ?? row.task?.status;
  const task = row.task
    ? {
        key: detail?.key ?? row.task.key,
        title: detail?.title ?? row.task.title,
        steps: steps.map((s) => s.title),
        current: currentStep(steps.map((s) => s.status)),
        orphaned: detail?.orphaned ?? row.task.orphaned,
        unfinished: status !== 'done' && status !== 'in_review',
      }
    : null;
  return (
    <AgentPreview
      row={row}
      now={now}
      task={task}
      question={question}
      onAnswer={answer ? (v) => answer.send(v) : undefined}
      answerBusy={answer?.busy}
      answerHref={question ? inboxQuestionHref(question.id) : undefined}
      traceOn={traceOn}
      toolCalls={recorded?.calls}
      running={recorded?.running}
      handoff={detail?.summary?.changed ?? null}
      branch={previewBranch(node, stateOf)}
      ownCostUsd={node.ownCostUsd}
      branchCostUsd={node.rollup.costUsd}
      onOpenChild={onOpenChild}
      onOpenTask={row.task ? () => navigate(taskPath(row.task!.projectId, row.task!.id)) : undefined}
      onUnassign={
        row.task
          ? () => update.mutate({ id: row.task!.id, projectId: row.task!.projectId, patch: { assignedAgentId: null } })
          : undefined
      }
      controls={<AgentControls agent={agent} compact />}
      touch={touch}
      onClose={onClose}
      className="rounded-none border-0"
    />
  );
}

function Answering({ question, ...props }: PreviewProps & { question: Question }) {
  const { send, busy } = useQuestionActions(question);
  return <Body {...props} question={question} answer={{ send: (v) => send(v), busy }} />;
}

/**
 * The content of the docked preview of the flow map. The map mounts this for the open node only, so the data the preview needs
 * beyond the rows (task detail, tool calls, the question's actions, controls) is loaded here, with hooks, and never for
 * a closed node. The open question comes from the task detail (refreshed by `question.changed`, which the answer
 * mutation also invalidates), falling back to the row's question: once answered it drops out and the node is live again.
 */
export function AgentFlowNodePreview(props: PreviewProps) {
  const taskId = props.row.task?.id ?? '';
  const detail = useTask(taskId, taskId !== '').data;
  const agentId = props.row.agent.id;
  const question = detail
    ? (detail.questions.find((q) => q.status === 'open' && q.askedByAgentId === agentId) ??
      detail.questions.find((q) => q.status === 'open') ??
      null)
    : props.row.question;
  return question ? <Answering {...props} question={question} /> : <Body {...props} question={null} />;
}
