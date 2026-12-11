#!/bin/bash
# Records golden/task_cmd.json: API answers of a throwaway Node server (project + open tasks) and what the Node CLI
# prints for them (`task list`, `status`, `status --json`). Usage: record-task.sh <base url> <project name>
# (the server is started by hand on a free port with a temp database, never the live board; the Node CLI is
# packages/server/dist/cli.js). Never edit task_cmd.json by hand, never re-record it to make the Rust side pass.
set -e
B=$1 P=$2
HERE=$(cd "$(dirname "$0")" && pwd)
CLI="node ${AWM_NODE_CLI:-$HERE/../../../packages/server/dist/cli.js}"  # needs a built packages/server (dist)
export COLUMNS=100 AWM_HOME=$(mktemp -d)
PROJECTS=$(curl -s "$B/api/projects")
PID=$(echo "$PROJECTS" | node -pe "JSON.parse(require('fs').readFileSync(0)).find(p=>p.name==='$P').id")
TASKS=$(curl -s "$B/api/projects/$PID/tasks?status=todo%2Cin_progress%2Cblocked")
node -e '
const [projects, tasks, list, status, statusJson, name] = process.argv.slice(1);
const p = JSON.parse(projects).find((x) => x.name === name);
console.log(JSON.stringify({ project: p, tasks: JSON.parse(tasks), list, status, statusJson }, null, 2));
' "$PROJECTS" "$TASKS" "$($CLI task list --url "$B" --project "$P")
" "$($CLI status --url "$B" --project "$P")
" "$($CLI status --json --url "$B" --project "$P")
" "$P" >"$HERE/task_cmd.json"
