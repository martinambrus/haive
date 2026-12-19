import { runRetrieval } from './retrieval-run.js';

process.exit(await runRetrieval(process.env, process.argv.slice(2)));
