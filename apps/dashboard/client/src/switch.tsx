/** On/off control. The accessible name is the setting, not its state. */
export function Switch(props: {
  on: boolean;
  label: string;
  onChange: (on: boolean) => void;
  disabled?: boolean;
  title?: string;
  test?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      class={`switch${props.on ? ' on' : ''}`}
      aria-checked={props.on}
      aria-label={props.label}
      title={props.title ?? `${props.label}: ${props.on ? 'on' : 'off'}`}
      disabled={props.disabled}
      {...(props.test ? { 'data-test': props.test } : {})}
      onClick={(e) => {
        e.stopPropagation();
        props.onChange(!props.on);
      }}
    >
      <i />
    </button>
  );
}
