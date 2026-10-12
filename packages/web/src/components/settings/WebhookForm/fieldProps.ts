import type { WebhookFormState } from '@/lib/projects/webhooks';
import { labelVariants } from '@/components/ui/Label';

/** Props of the WebhookForm field groups: the form state and a partial setter. */
export interface WebhookFieldProps {
  s: WebhookFormState;
  set: (patch: Partial<WebhookFormState>) => void;
}

/** A fieldset legend with the form label look. */
export const legendClass = labelVariants();
