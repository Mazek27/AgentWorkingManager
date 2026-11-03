import type { Project } from '@awm/shared';
import { useUpdateProject } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Label } from '@/components/ui/Label';
import { Switch } from '@/components/ui/Switch';

/**
 * "Agent trace" section of the Settings tab (CONTRACT "Tool-call trace"): one switch that PATCHes `toolTrace`. On, the
 * AWM plugin sends the agents' finished tool calls (tool name, a short hint such as the file name, duration, ok /
 * failed; never arguments or results), shown live on the Agents page and in the task page's "Now" section. Off
 * (default): the plugin sends nothing. Sessions pick a change up when they register again (new session or
 * register_agent).
 */
export function ToolTraceSection({ project }: { project: Project }) {
  const update = useUpdateProject();
  const on = project.toolTrace === true;
  return (
    <SectionCard
      id="tool-trace"
      title="Agent trace"
      intro="A live list of the tool calls each agent makes, sent by the AWM plugin in small batches every few seconds."
    >
      <Label htmlFor="tool-trace-switch" variant="inline" className="items-start text-fg-body">
        <Switch
          id="tool-trace-switch"
          checked={on}
          disabled={update.isPending}
          onCheckedChange={(v) => update.mutate({ id: project.id, patch: { toolTrace: v === true } })}
        />
        <span className="flex flex-col gap-0.5">
          <span className="font-semibold">Show the agents' tool calls live</span>
          <span className="text-[13px] text-muted">
            {on
              ? 'On: tool name, a short hint (file name, command verb), duration and ok / failed for the last 50 calls per agent, kept in memory only. Arguments and results are never sent.'
              : 'Off: the plugin sends no tool calls.'}
          </span>
        </span>
      </Label>
      <MutationError error={update.error} />
    </SectionCard>
  );
}
