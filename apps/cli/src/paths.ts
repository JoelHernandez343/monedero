import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where the CLI reads user inputs and writes its outputs. Both default to
 * folders in the repository, ignored by git except for the examples in
 * data/, and can be moved with environment variables, for example in
 * mise.local.toml. Relative values are taken from the repository root, so the
 * CLI finds them from any directory.
 */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** User inputs, such as workbook.json: MONEDERO_DATA_DIR, default data/. */
export const dataDir = () => resolve(ROOT, process.env.MONEDERO_DATA_DIR || 'data');

/** Generated files, such as exports/: MONEDERO_OUTPUT_DIR, default out/. */
export const outputDir = () => resolve(ROOT, process.env.MONEDERO_OUTPUT_DIR || 'out');
