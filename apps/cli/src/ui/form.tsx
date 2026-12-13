import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Box, Text, useInput } from 'ink';
import { formatAtoms, parseAmountToAtoms } from '../money.ts';

// A keyboard form: text, amount, and date fields are typed; select fields cycle
// with ←→. Enter on the last field submits. The parent owns the values, so its
// fields can depend on them (e.g. a card's statements once the card is chosen).

export interface Option { id: string; label: string }

export type Field =
  | { name: string; label: string; kind: 'text' | 'amount' | 'date'; placeholder?: string }
  | { name: string; label: string; kind: 'select'; options: Option[] };

export type Values = Record<string, string>;

/** The chosen option of a select: its value, or the first option until one is chosen. */
export const selected = (options: Option[], id: string | undefined) => options.find((o) => o.id === id) ?? options[0];

export function Form({ title, fields, values, onChange, onSubmit, onDone }: {
  title: string;
  fields: Field[];
  values: Values;
  onChange: (values: Values) => void;
  /** Records the movement and says what was recorded; a thrown error is shown in the form. */
  onSubmit: () => Promise<string>;
  onDone: (message: string) => void;
}) {
  const [focusName, setFocus] = useState(fields[0]?.name ?? '');
  const [status, setStatus] = useState<{ saving?: boolean; error?: string }>({});
  const index = Math.max(0, fields.findIndex((f) => f.name === focusName));
  const focus = fields[index];
  const set = (name: string, value: string) => onChange({ ...values, [name]: value });
  // Left with esc while saving: what was saved stays saved, but the form is gone,
  // so its result must not close whatever is open by then.
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const submit = () => {
    setStatus({ saving: true });
    onSubmit().then(
      (message) => mounted.current && onDone(message),
      (error: Error) => mounted.current && setStatus({ error: error.message }),
    );
  };

  useInput((input, key) => {
    if (status.saving || !focus) return;
    const move = (step: number) => setFocus(fields[(index + step + fields.length) % fields.length]!.name);
    if (key.upArrow || (key.tab && key.shift)) return move(-1);
    if (key.downArrow || key.tab) return move(1);
    if (key.return) return index === fields.length - 1 ? submit() : move(1);
    if (focus.kind === 'select') {
      const current = focus.options.indexOf(selected(focus.options, values[focus.name])!);
      const step = key.leftArrow ? -1 : key.rightArrow ? 1 : 0;
      if (step !== 0 && focus.options.length > 0) set(focus.name, focus.options[(current + step + focus.options.length) % focus.options.length]!.id);
      return;
    }
    const value = values[focus.name] ?? '';
    if (key.backspace || key.delete) return set(focus.name, value.slice(0, -1));
    if (input && !key.ctrl && !key.meta && !key.escape) set(focus.name, value + input);
  });

  const show = (field: Field): ReactNode => {
    const active = field === focus;
    if (field.kind === 'select') {
      const option = selected(field.options, values[field.name]);
      const at = option ? field.options.indexOf(option) + 1 : 0;
      return (
        <Text>
          <Text color={active ? 'cyan' : 'gray'}>‹ </Text>
          <Text bold>{option?.label ?? '—'}</Text>
          <Text color={active ? 'cyan' : 'gray'}> ›</Text>
          <Text dimColor>{`  ${at}/${field.options.length}`}</Text>
        </Text>
      );
    }
    const value = values[field.name] ?? '';
    const atoms = field.kind === 'amount' && value ? parseAmountToAtoms(value) : undefined;
    return (
      <Text>
        {value || (!active && field.placeholder ? <Text dimColor>{field.placeholder}</Text> : '')}
        {active && <Text inverse> </Text>}
        {atoms !== undefined && /[+-]/.test(value.slice(1)) && <Text dimColor>{`  = ${formatAtoms(atoms)}`}</Text>}
        {field.kind === 'amount' && value && atoms === undefined && <Text color="red">  invalid amount</Text>}
        {active && !value && field.placeholder && <Text dimColor>{` ${field.placeholder}`}</Text>}
      </Text>
    );
  };

  return (
    <Box flexDirection="column">
      <Text bold color="cyan">{title}</Text>
      <Box flexDirection="column" marginTop={1}>
        {fields.map((field) => (
          <Box key={field.name}>
            <Text color="cyan">{field === focus ? '❯ ' : '  '}</Text>
            <Box width={16}><Text bold={field === focus} dimColor={field !== focus}>{field.label}</Text></Box>
            {show(field)}
          </Box>
        ))}
      </Box>
      {status.saving && <Text color="yellow">Saving…</Text>}
      {status.error && <Text color="red">{status.error}</Text>}
      <Box marginTop={1}><Text dimColor>↑↓/tab field · ←→ option · sums: 1200+350 · enter on the last field saves · esc cancel</Text></Box>
    </Box>
  );
}
