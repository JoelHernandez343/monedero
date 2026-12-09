import { api, type Scenario } from '../api.ts';
import { type Command, parse, pick, required, UsageError } from '../cli.ts';
import { formatAtoms } from '../money.ts';
import { emit } from '../output.ts';

const usage = `Usage:
  monedero scenario [--json]
      Simulations and their plans. An active scenario's plans are added to the
      projection (monedero projection) and never charged.
  monedero scenario add <name> [--json]
      A new scenario; add plans to it with msi add --scenario NAME or fixed add
      --scenario NAME (which also create it).
  monedero scenario accept <name> [--json]
      It happened: its plans become real and are charged from now on.
  monedero scenario archive <name> | activate <name> [--json]
      Stop or resume adding it to the projection; its plans stay simulated.`;

/** The id of a scenario by name, created if it does not exist yet. */
export async function scenarioId(name: string): Promise<string> {
  return (await api.createScenario({ name })).scenarioId;
}

const byName = async (name: string) => pick(await api.scenarios(), name, (s) => [s.name, s.id], 'scenario');

export const renderScenarios = (scenarios: Scenario[]) => scenarios.length === 0
  ? '\n  No scenarios: monedero scenario add NAME\n'
  : ['', ...scenarios.flatMap((s) => [
    `  ${s.name} (${s.status.toLowerCase()})`,
    ...(s.plans.length === 0 ? ['    No plans'] : s.plans.map((p) => {
      const amount = p.installment_count ? `${formatAtoms(p.amount_atoms)} in ${p.installment_count}` : `${formatAtoms(p.amount_atoms)} a month`;
      return `    ${p.starts_on}  ${p.concept.padEnd(28)} ${amount.padStart(22)}  ${p.account}`;
    })),
    '',
  ])].join('\n');

const actions = {
  accept: { run: (id: string) => api.acceptScenario(id), done: 'its plans are real now' },
  archive: { run: (id: string) => api.archiveScenario(id), done: 'left out of the projection' },
  activate: { run: (id: string) => api.activateScenario(id), done: 'added to the projection again' },
} as const;

const isAction = (value: string | undefined): value is keyof typeof actions => value !== undefined && Object.hasOwn(actions, value);

export const scenario: Command = {
  usage,
  async run(args, output) {
    const [action, ...rest] = args;
    if (action === undefined || action.startsWith('-')) {
      parse(args, {}, usage);
      return emit(await api.scenarios(), output, renderScenarios);
    }
    const { positionals } = parse(rest, {}, usage);
    const name = required(positionals[0], 'the name of the scenario', usage);
    if (action === 'add') {
      const result = await api.createScenario({ name });
      return emit(result, output, (r) => `\n  ${r.created ? 'Created' : 'Already there'}: scenario ${name}\n`);
    }
    if (!isAction(action)) throw new UsageError(usage);
    const chosen = await byName(name);
    const result = await actions[action].run(chosen.id);
    emit(result, output, (r) => `\n  ${chosen.name}: ${actions[action].done} (${r.plans} plans)\n`);
  },
};
