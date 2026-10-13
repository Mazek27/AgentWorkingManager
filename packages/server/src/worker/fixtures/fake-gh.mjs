// Stand-in for the GitHub CLI in worker.it.test.ts: `gh pr create ...` prints a PR URL; anything else succeeds silently.
const args = process.argv.slice(2);
if (args[0] === 'pr' && args[1] === 'create') {
  const n = 100 + Math.floor(Math.random() * 900);
  process.stdout.write(`https://github.com/awm-test/repo/pull/${n}\n`);
}
process.exit(0);
