// Vitest reporter used by awm-test.mjs (`--reporter=<this file>`): writes the test results incl. retries to the file
// named by AWM_TEST_REPORT_FILE. Vitest's built-in `json` reporter has no retry information; `diagnostic().retryCount`
// is what tells a test that passed only on a retry. The output has the shape of the json reporter plus `retryCount`.
// Dependency-free; no-op without AWM_TEST_REPORT_FILE. Needs the vitest >= 3 reporter API.
import { writeFileSync } from 'node:fs';

export default class AwmReporter {
  onTestRunEnd(testModules) {
    const out = process.env.AWM_TEST_REPORT_FILE;
    if (!out) return;
    const testResults = [];
    for (const mod of testModules ?? []) {
      const assertionResults = [];
      for (const test of mod.children.allTests()) {
        const result = test.result();
        const diag = test.diagnostic?.() ?? {};
        assertionResults.push({
          fullName: test.fullName,
          title: test.name,
          status: result.state === 'failed' ? 'failed' : result.state === 'passed' ? 'passed' : 'skipped',
          failureMessages: (result.errors ?? []).map((e) => e.stack || e.message || String(e)),
          retryCount: diag.retryCount ?? 0,
        });
      }
      testResults.push({ name: mod.moduleId, assertionResults });
    }
    writeFileSync(out, JSON.stringify({ testResults }));
  }
}
