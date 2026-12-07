import { describe, expect, test } from 'bun:test';
import { render } from 'ink-testing-library';
import { App } from '../src/ui/interactive.tsx';

const DOWN = '\u001B[B';
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('interactive menu', () => {
  test('lists every view and describes the selected one', () => {
    const { lastFrame, unmount } = render(<App />);
    const frame = lastFrame()!;
    for (const label of ['Saldos', 'Tarjetas', 'Gasto del mes', 'MSI y cargos fijos', 'Últimos movimientos', 'Registrar gasto']) {
      expect(frame).toContain(label);
    }
    expect(frame).toContain('❯ Saldos');
    unmount();
  });

  test('moves the selection with the arrow keys', async () => {
    const { lastFrame, stdin, unmount } = render(<App />);
    stdin.write(DOWN);
    await tick();
    expect(lastFrame()).toContain('❯ Tarjetas');
    expect(lastFrame()).toContain('Ciclos de cada tarjeta');
    unmount();
  });
});
