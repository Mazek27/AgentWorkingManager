import type { Reporter, TestModule } from 'vitest/node';

/** Prints the failed scenarios per checklist line (the `[a | b]` suffix of the scenario title). */
export default class ChecklistReporter implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>): void {
    const byLine = new Map<string, string[]>();
    const covered = new Set<string>();
    let failed = 0;
    for (const m of modules) {
      for (const e of m.errors()) {
        failed++;
        byLine.set('(setup: target did not start)', [`${m.moduleId.split('/').pop()}: ${e.message}`]);
      }
      for (const t of m.children.allTests()) {
        const name = t.fullName;
        const lines = /\[([^\]]*)\]$/.exec(name)?.[1]?.split(' | ') ?? ['(no checklist line)'];
        for (const l of lines) covered.add(l);
        if (t.result().state !== 'failed') continue;
        failed++;
        for (const l of lines) byLine.set(l, [...(byLine.get(l) ?? []), name.replace(/ \[[^\]]*\]$/, '')]);
      }
    }
    const out = [
      `\nparity: ${failed === 0 ? 'all scenarios passed' : `${failed} scenario(s) failed`}, ${covered.size} checklist line(s) covered`,
    ];
    for (const [line, names] of [...byLine].sort(([a], [b]) => a.localeCompare(b))) {
      out.push(`  FAIL ${line}`);
      for (const n of names) out.push(`       - ${n}`);
    }
    console.log(out.join('\n'));
  }
}
