#!/usr/bin/env bun
import { parseArgs } from 'node:util';
import { today } from './dates.ts';

const HELP = `
Monedero CLI

Uso:
  monedero                          Modo interactivo
  monedero import <carpeta>         Importa balance.xlsx de la carpeta a la API
      --dry-run                     Solo muestra el plan, no envía nada
      --until <YYYY-MM-DD>          Fecha de corte (por defecto hoy): lo posterior es planeación
  monedero summary                  Resumen de la API por ciclo y por quincena
      --workbooks <carpeta>         Compara contra balance.xlsx y marca las diferencias
      --all                         Muestra todas las filas, no solo las diferencias
  monedero export [archivo.xlsx]    Genera balance.xlsx (hojas debt y balance) desde la API
                                    Por defecto: <salidas>/exports/balance-<fecha>.xlsx
  monedero --help                   Esta ayuda

La API debe estar corriendo (mise run dev). URL: MONEDERO_API_URL (por defecto http://localhost:3000).
Entradas (workbook.json): MONEDERO_DATA_DIR, por defecto data/.
Salidas (exports/): MONEDERO_OUTPUT_DIR, por defecto out/.
`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      'dry-run': { type: 'boolean' },
      until: { type: 'string' },
      workbooks: { type: 'string', short: 'w' },
      all: { type: 'boolean' },
    },
  });
  const [command, target] = positionals;

  if (values.help) return void console.log(HELP);

  switch (command) {
    case undefined: {
      const { runInteractive } = await import('./ui/interactive.tsx');
      return runInteractive();
    }
    case 'import': {
      if (!target) throw new Error('Falta la carpeta: monedero import <carpeta>');
      const { runImport } = await import('./commands/import.ts');
      return runImport(target, { dryRun: values['dry-run'] ?? false, until: values.until ?? today() });
    }
    case 'summary': {
      const { runSummary } = await import('./commands/summary.tsx');
      return runSummary({ workbooks: values.workbooks, all: values.all ?? false, until: values.until ?? today() });
    }
    case 'export': {
      const { runExport } = await import('./commands/export.ts');
      return runExport(target);
    }
    default:
      throw new Error(`Comando desconocido "${command}". Usa monedero --help`);
  }
}

// exitCode, not process.exit: exiting at once can cut output still being
// written to a pipe.
main().catch((error: unknown) => {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
