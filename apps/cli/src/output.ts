// How a command's report reaches the person or the program that ran it. Commands
// return plain data; this module prints it as text or as JSON on stdout. Progress
// and diagnostics go to stderr, so stdout carries only the result.

/** JSON with bigint amounts as strings of atoms, the API's money format. */
export const toJson = (value: unknown) =>
  JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item), 2);

export function emit<T>(report: T, options: { json: boolean }, render: (report: T) => string): void {
  console.log(options.json ? toJson(report) : render(report));
}

/** Progress of a long task on stderr: one line redrawn in a terminal, one line per stage otherwise. */
export function progressPrinter(): { update: (stage: string, done: number, total: number) => void; end: () => void } {
  const interactive = process.stderr.isTTY;
  const state = { stage: '' };
  return {
    update(stage, done, total) {
      if (stage !== state.stage) {
        if (state.stage) process.stderr.write('\n');
        state.stage = stage;
        if (!interactive) process.stderr.write(`  ${stage}: ${total}`);
      }
      if (interactive) process.stderr.write(`\r  ${stage}: ${done}/${total}`);
    },
    end() {
      if (state.stage) process.stderr.write('\n');
    },
  };
}
