import { MAX_TEMPLATE_PARAMS, type TemplateParam } from '@awm/shared';

/** Editable row of the template editor's parameter list (strings only; empty description / default = none). */
export interface ParamRow {
  name: string;
  description: string;
  default: string;
  required: boolean;
}

export const PARAM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/;

export function paramRowsOf(template: { params?: TemplateParam[] } | null): ParamRow[] {
  return (template?.params ?? []).map((p) => ({
    name: p.name,
    description: p.description ?? '',
    default: p.default ?? '',
    required: p.required,
  }));
}

/** Rows with a name, as the `params` input of create / update (empty description / default omitted). */
export function paramSpecs(rows: ParamRow[]): TemplateParam[] {
  return rows
    .filter((r) => r.name.trim() !== '')
    .map((r) => ({
      name: r.name.trim(),
      ...(r.description.trim() ? { description: r.description.trim() } : {}),
      ...(r.default !== '' ? { default: r.default } : {}),
      required: r.required,
    }));
}

/** First problem of the parameter rows (invalid or duplicate name, too many), else null. */
export function paramRowsError(rows: ParamRow[]): string | null {
  const names = rows.map((r) => r.name.trim()).filter((n) => n !== '');
  if (names.length > MAX_TEMPLATE_PARAMS) return `At most ${MAX_TEMPLATE_PARAMS} parameters.`;
  const bad = names.find((n) => !PARAM_NAME_RE.test(n));
  if (bad) return `"${bad}" is not a valid name: letters, digits, _ and -, starting with a letter or _, max 40.`;
  if (new Set(names).size !== names.length) return 'Parameter names must be unique.';
  return null;
}

/** Verification lines without blanks, trimmed. */
export function verificationSpecs(items: string[]): string[] {
  return items.map((s) => s.trim()).filter((s) => s !== '');
}

/** Initial form values of a "Run playbook" section: each parameter's default, else empty. */
export function initialParamValues(params: TemplateParam[]): Record<string, string> {
  return Object.fromEntries(params.map((p) => [p.name, p.default ?? '']));
}

/** Parameters that are required, have no default and are still blank in `values`. */
export function missingParams(params: TemplateParam[], values: Record<string, string>): TemplateParam[] {
  return params.filter((p) => p.required && !p.default && (values[p.name] ?? '').trim() === '');
}

/** `templateParams` for create_task: the non-blank values of the template's parameters (undefined when none). */
export function paramPayload(
  params: TemplateParam[],
  values: Record<string, string>,
): Record<string, string> | undefined {
  const entries = params
    .filter((p) => (values[p.name] ?? '').trim() !== '')
    .map((p): [string, string] => [p.name, values[p.name] ?? '']);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
