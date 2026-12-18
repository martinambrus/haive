import { main } from './cli.js';
import { productionBenchDeps } from './bench-runtime.js';
import { DERIVATIONS } from './derive/registry.js';

process.exitCode = await main(process.argv.slice(2), {
  derivations: DERIVATIONS,
  bench: productionBenchDeps(),
});
