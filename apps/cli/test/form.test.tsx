import { describe, expect, test } from 'bun:test';
import { useState } from 'react';
import { render } from 'ink-testing-library';
import { type Field, Form, type Values } from '../src/ui/form.tsx';
import { pageOf } from '../src/ui/hooks.ts';

const RIGHT = '\u001B[C';
const ENTER = '\r';
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

const fields: Field[] = [
  { name: 'amount', label: 'Amount', kind: 'amount' },
  { name: 'card', label: 'Card', kind: 'select', options: [{ id: 'a', label: 'Card A' }, { id: 'b', label: 'Card B' }] },
];

function Harness({ onSubmit }: { onSubmit: (values: Values) => Promise<string> }) {
  const [values, setValues] = useState<Values>({});
  return <Form title="TEST" fields={fields} values={values} onChange={setValues} onSubmit={() => onSubmit(values)} onDone={() => {}} />;
}

describe('Form', () => {
  test('types into text fields, cycles selects, and submits on the last field', async () => {
    const submitted: Values[] = [];
    const { lastFrame, stdin, unmount } = render(<Harness onSubmit={async (values) => { submitted.push(values); return 'ok'; }} />);
    stdin.write('100+50');
    await tick();
    expect(lastFrame()).toContain('= $150.00');
    stdin.write(ENTER);
    await tick();
    stdin.write(RIGHT);
    await tick();
    expect(lastFrame()).toContain('Card B');
    stdin.write(ENTER);
    await tick();
    expect(submitted).toEqual([{ amount: '100+50', card: 'b' }]);
    unmount();
  });

  test('shows the error a submit throws', async () => {
    const { lastFrame, stdin, unmount } = render(<Harness onSubmit={async () => { throw new Error('Give a positive amount'); }} />);
    stdin.write(ENTER);
    await tick();
    stdin.write(ENTER);
    await tick();
    expect(lastFrame()).toContain('Give a positive amount');
    unmount();
  });
});

describe('pageOf', () => {
  const rows = Array.from({ length: 30 }, (_, i) => i);

  test('slices pages and keeps the page in range', () => {
    expect(pageOf(rows, 0, 12)).toEqual({ rows: rows.slice(0, 12), page: 0, pages: 3 });
    expect(pageOf(rows, 2, 12).rows).toEqual(rows.slice(24));
    expect(pageOf(rows, 9, 12).page).toBe(2);
    expect(pageOf([], 0, 12)).toEqual({ rows: [], page: 0, pages: 1 });
  });
});
