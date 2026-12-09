import { describe, expect, test } from 'bun:test';
import { render } from 'ink-testing-library';
import { App } from '../src/ui/interactive.tsx';

const DOWN = '\u001B[B';
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('interactive menu', () => {
  test('lists every view and describes the selected one', () => {
    const { lastFrame, unmount } = render(<App />);
    const frame = lastFrame()!;
    for (const label of [
      'Balances', 'Cards', 'Monthly spending', 'MSI and fixed charges', 'Transactions', 'Start a fortnight',
      'Record an expense', 'Record income', 'Pay a card', 'Move between envelopes', 'Someone pays you back', 'Record a refund',
    ]) {
      expect(frame).toContain(label);
    }
    expect(frame).toContain('❯ Balances');
    unmount();
  });

  test('moves the selection with the arrow keys', async () => {
    const { lastFrame, stdin, unmount } = render(<App />);
    stdin.write(DOWN);
    await tick();
    expect(lastFrame()).toContain('❯ Cards');
    expect(lastFrame()).toContain('Cycles of each card');
    unmount();
  });

  test('wraps from the first entry to the last', async () => {
    const { lastFrame, stdin, unmount } = render(<App />);
    stdin.write('\u001B[A');
    await tick();
    expect(lastFrame()).toContain('❯ Confirm a fixed charge');
    unmount();
  });
});
