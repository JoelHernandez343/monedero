import { type Command, dateOption, parse, required, UsageError } from '../../cli.ts';
import { today } from '../../dates.ts';
import { emit, progressPrinter } from '../../output.ts';
import { compareWithWorkbook, renderComparison } from './compare.tsx';
import { exportWorkbook, renderExport } from './export.ts';
import { importWorkbook, renderImport } from './import.ts';

// The spreadsheet migration: temporary, and removed once the workbooks retire.

const usage = `Usage:
  monedero migrate import <folder> [--statements <dir>] [--dry-run] [--until YYYY-MM-DD] [--json]
      Imports the balance workbook of a folder into the API. When --statements
      (or statementsDir in workbook.json) is set, card cycles with a statement JSON
      use the bank's real dates, merchants, amounts, and external references while
      inheriting category and receivable hints from the workbook. Rows after --until
      (default: today) are plans.
  monedero migrate compare <folder> [--until YYYY-MM-DD] [--all] [--json]
      Compares every card cycle and fortnight of the workbook with the API; shows
      only what differs unless --all.
  monedero migrate export [file.xlsx] [--json]
      Writes the debt and balance sheets from the API (default: <output>/exports/).

The folder's file names, cards, and accounts come from workbook.json in the data folder.`;

export const migrate: Command = {
  usage,
  async run([subcommand, ...args], output) {
    switch (subcommand) {
      case 'import': {
        const { values, positionals } = parse(args, {
          'dry-run': { type: 'boolean' },
          until: { type: 'string' },
          statements: { type: 'string' },
        }, usage);
        const folder = required(positionals[0], 'the workbook folder', usage);
        // Progress is for people watching a terminal; JSON callers only want the result.
        const progress = output.json ? undefined : progressPrinter();
        const report = await importWorkbook(folder, {
          dryRun: values['dry-run'] ?? false,
          until: dateOption(values.until, '--until') ?? today(),
          ...(values.statements ? { statementsDir: values.statements } : {}),
        }, progress ? ({ stage, done, total }) => progress.update(stage, done, total) : undefined);
        progress?.end();
        emit(report, output, renderImport);
        if ((report.result?.failures.length ?? 0) > 0) process.exitCode = 1;
        return;
      }
      case 'compare': {
        const { values, positionals } = parse(args, { until: { type: 'string' }, all: { type: 'boolean' } }, usage);
        const folder = required(positionals[0], 'the workbook folder', usage);
        const report = await compareWithWorkbook(folder, { until: dateOption(values.until, '--until') ?? today(), all: values.all ?? false });
        return emit(report, output, renderComparison);
      }
      case 'export': {
        const { positionals } = parse(args, {}, usage);
        return emit(await exportWorkbook(positionals[0]), output, renderExport);
      }
      default:
        throw new UsageError(usage);
    }
  },
};
