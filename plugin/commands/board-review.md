---
description: Start the awm:board-review agent on this project's board
---

Review this project's AWM board: spawn ONE subagent with the Agent tool, `subagent_type: "awm:board-review"`. Its prompt names only the projectId (from the "You are registered on the AWM board" session line); no agentId or credential, the SubagentStart hook gives it your identity. Relay its summary (the findings per kind, the tasks it commented on, the proposals) in your answer. No projectId in your context: tell the user to run `/awm:awm-start` first.
