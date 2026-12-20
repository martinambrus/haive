// No execution module is loaded before the installation epoch for an enforcing command.
const argv = process.argv.slice(2);
let ready = true;
if (argv[0] === 'run' || argv[0] === 'dry-plan') {
  const { precheckStartup } = await import('./startup-precheck.js');
  const preliminary = await precheckStartup(argv);
  if (preliminary !== 0) {
    process.exitCode = preliminary;
    ready = false;
  }
  if (ready)
    try {
      const { primeInstallation } = await import('./installation-measurement.js');
      await primeInstallation();
    } catch (error) {
      const { CohortMeasurementRefusal } = await import('./cohort-inventory.js');
      process.stdout.write(
        `${JSON.stringify({ result: 'refused', code: error instanceof CohortMeasurementRefusal ? error.code : 'cohort_measurement_unavailable' })}\n`,
      );
      process.exitCode = 3;
      ready = false;
    }
}
if (ready) {
  const { main } = await import('./cli.js');
  const { productionBenchDeps } = await import('./bench-runtime.js');
  const { DERIVATIONS } = await import('./derive/registry.js');
  process.exitCode = await main(argv, { derivations: DERIVATIONS, bench: productionBenchDeps() });
}
export {};
