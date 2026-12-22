/** Choices for an agent's model, effort and a ticket's complexity. '' always means "inherit". */

export interface Option {
  value: string;
  label: string;
}

/** Aliases, so the newest model of each family is used without touching this list. */
export const MODELS: Option[] = [
  { value: '', label: 'Default' },
  { value: 'opus', label: 'Opus (latest)' },
  { value: 'sonnet', label: 'Sonnet (latest)' },
  { value: 'haiku', label: 'Haiku (latest)' },
];

export const EFFORTS: Option[] = [
  { value: '', label: 'Default' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Max' },
];

/** Complexity rating → agent profile (effort and verification depth). */
export const COMPLEXITIES: Option[] = [
  { value: '', label: 'Default' },
  { value: 'simple', label: 'Simple' },
  { value: 'standard', label: 'Standard' },
  { value: 'complex', label: 'Complex' },
];

/** `options`, plus the current value when it was set elsewhere (e.g. a pinned model id). */
export function withCurrent(options: Option[], value: string): Option[] {
  return options.some((o) => o.value === value) ? options : [...options, { value, label: value }];
}
