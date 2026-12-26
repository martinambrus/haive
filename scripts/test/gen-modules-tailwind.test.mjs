import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { makeTree, names } from './tree.mjs';

const sources = 'packages/web/src/generated/module-sources.css';
const web = createRequire(new URL('../../packages/web/package.json', import.meta.url));

function select(tree, ...ids) {
  const selection = Object.fromEntries(ids.map((id) => [id, { name: `@haive/module-${id}` }]));
  writeFileSync(join(tree.root, 'external-modules/.selection.json'), JSON.stringify(selection));
}

test('Tailwind emits a utility used only by the selected external page', async (t) => {
  const tree = makeTree(t, { modules: { probe: { exports: ['./manifest', './web'] } } });
  const base = join(tree.root, 'packages/web');
  const src = join(tree.root, 'external-modules/probe/src');
  renameSync(join(tree.root, 'modules/probe'), dirname(src));
  mkdirSync(src);
  writeFileSync(join(src, 'web.tsx'), '<div className="w-[93751px]" />');
  writeFileSync(
    join(tree.root, '.gitignore'),
    '/external-modules/*\n!/external-modules/.gitkeep\n',
  );

  // Resolve the host's Tailwind import while keeping automatic discovery inside the fixture.
  mkdirSync(join(base, 'node_modules'));
  symlinkSync(
    dirname(web.resolve('tailwindcss/package.json')),
    join(base, 'node_modules/tailwindcss'),
  );
  const postcss = web('postcss');
  const tailwind = web('@tailwindcss/postcss');
  const css = readFileSync(
    new URL('../../packages/web/src/app/globals.css', import.meta.url),
    'utf8',
  );
  const build = async (file) => {
    const out = tree.run('gen-modules.mjs');
    assert.equal(out.status, 0, out.stderr);
    // Separate input names keep the two builds out of Tailwind's incremental cache.
    const from = join(base, 'src/app', file);
    mkdirSync(dirname(from), { recursive: true });
    writeFileSync(from, css);
    return (await postcss([tailwind({ base, optimize: false })]).process(css, { from })).css;
  };

  assert.equal((await build('unselected.css')).includes('width: 93751px;'), false);
  select(tree, 'probe');
  assert.equal((await build('selected.css')).includes('width: 93751px;'), true);
});

test('gen-modules emits one source per selected external module with either web part', (t) => {
  const tree = makeTree(t, {
    modules: {
      both: { exports: ['./manifest', './web', './dashboard'] },
      page: { exports: ['./manifest', './web'] },
      widget: { exports: ['./manifest', './dashboard'] },
      server: {},
      unused: { exports: ['./manifest', './web'] },
    },
  });
  for (const id of ['both', 'page', 'widget', 'server', 'unused']) {
    renameSync(join(tree.root, 'modules', id), join(tree.root, 'external-modules', id));
  }
  select(tree, 'widget', 'server', 'page', 'both');
  const out = tree.run('gen-modules.mjs');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(
    tree.read(sources),
    `@source "../../../../external-modules/both/src";
@source "../../../../external-modules/page/src";
@source "../../../../external-modules/widget/src";
`,
  );
});

test('gen-modules writes an empty stylesheet in public mode even with a public web part', (t) => {
  const tree = makeTree(t, {
    modules: { example: { exports: ['./manifest', './web'] } },
    api: names('example'),
    worker: names('example'),
    web: names('example'),
  });
  const out = tree.run('gen-modules.mjs');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(tree.read(sources), '');
});
