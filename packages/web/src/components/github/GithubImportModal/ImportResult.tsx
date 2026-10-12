import type { ImportGithubIssuesResult } from '@awm/shared';
import { importResultText } from '@/lib/links/github';

export function ImportResult({ result }: { result: ImportGithubIssuesResult }) {
  return (
    <div className="text-sm" role="status">
      <p>{importResultText(result)}</p>
      {result.errors.length > 0 && (
        <ul className="mt-1 list-disc pl-5 text-xs text-red-text">
          {result.errors.map((e) => (
            <li key={e.number}>
              #{e.number}: {e.error}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
