
ALTER TABLE projects ADD COLUMN gates TEXT NOT NULL DEFAULT '{"enabled":false,"mode":"warn","steps":["push","pr-create","pr-merge"],"baseBranch":null,"maxLines":null,"maxFiles":null,"ignorePaths":["**/pnpm-lock.yaml","**/package-lock.json","**/yarn.lock"],"protectedPaths":[],"requireTestChange":false,"testPathPatterns":["**/*.test.*","**/*.spec.*","**/test/**","**/tests/**","**/__tests__/**"],"buildCommand":null,"testCommand":null,"commandTimeoutSec":600}';
ALTER TABLE tasks ADD COLUMN gate_check TEXT;
