/**
 * The `routes-of` queries whose answers are pinned from a reference commit. `pin.mjs` writes
 * the pins with a reference CLI, and the selftest runs the same queries with the branch CLI,
 * so the two cannot drift apart. Each query runs once with `--json` and once as text.
 *
 * `complete` queries finish within every budget, so their answers must stay byte-identical.
 * `stopped` queries hit a node budget or a provenance gap; the selftest holds the parts of
 * their answers that must not move.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SELFTEST = join(HERE, '..', '..');
const WORKTREE = join(SELFTEST, '..');

/** Where each corpus comes from. The eShopOnWeb clone is optional and lives outside git. */
export const ESHOP_ENV = 'FLOWTRACE_ESHOP_CORPUS';
export function eshopSource(env = process.env) {
  const path = env[ESHOP_ENV] || join(WORKTREE, 'bench', 'corpora', 'eshoponweb');
  return existsSync(join(path, 'src')) ? resolve(path) : null;
}

const SOURCES = {
  'demo-shop': join(WORKTREE, 'examples', 'demo-shop'),
  'gizmo-shop': join(SELFTEST, 'corpus', 'gizmo-shop'),
  'harbor-signals': join(SELFTEST, 'corpus', 'harbor-signals'),
  'loom-gates': join(SELFTEST, 'corpus', 'loom-gates'),
};

/**
 * Changes made to a copy before or after its extract. `loom-knot` adds a route that reaches
 * the ledger directly and is exempt from the global filter, so a stopped gate walk sits beside
 * a proven route. `demo-ctor-line` and `demo-catalog-line` drop the line of one constructor
 * field, so a matching path has a hop without repository-relative provenance. The catalog
 * route walks within every node budget here, so its gap sits beside the stopped checkout walk.
 */
const EDITS = {
  'loom-knot': {
    before(dir) {
      const file = join(dir, 'backend', 'src', 'WeaveController.cs');
      let text = readFileSync(file, 'utf8');
      text = text.replace(
        'private readonly IBobbinStore _bobbins;\n',
        'private readonly IBobbinStore _bobbins;\n        private readonly IThreadLedger _ledger;\n',
      );
      text = text.replace(
        'public WeaveController(IBobbinStore bobbins)\n        {\n            _bobbins = bobbins;\n',
        'public WeaveController(IBobbinStore bobbins, IThreadLedger ledger)\n        {\n            _bobbins = bobbins;\n            _ledger = ledger;\n',
      );
      text = text.replace(
        '        [HttpPost("spin")]',
        '        [OpenLoom]\n        [HttpPost("knot")]\n        public async Task<IActionResult> Knot()\n        {\n            await _ledger.Append("knot");\n            return Ok();\n        }\n\n        [HttpPost("spin")]',
      );
      writeFileSync(file, text);
    },
  },
  'demo-ctor-line': { after: (dir) => dropCtorLine(dir, 'OrdersController', 'IOrderService') },
  'demo-catalog-line': { after: (dir) => dropCtorLine(dir, 'CatalogController', 'ICatalogService') },
};

function dropCtorLine(dir, owner, paramType) {
  const file = join(dir, 'out', 'facts', 'api.json');
  const set = JSON.parse(readFileSync(file, 'utf8'));
  for (const fact of set.facts) {
    if (fact.type === 'ctor_field' && fact.class === owner && fact.paramType === paramType) delete fact.line;
  }
  writeFileSync(file, `${JSON.stringify(set)}\n`);
}

const DEMO = { corpus: 'demo-shop', config: 'flowtrace.config.json' };
const LOOM = { corpus: 'loom-gates', config: 'loom.config.json' };
const HARBOR = { corpus: 'harbor-signals', config: 'harbor.config.json' };

export const COMPLETE = [
  { name: 'truth-repository-symbol', ...DEMO, args: ['OrderRepository.SaveOrder', '--symbol'] },
  { name: 'truth-publish-key', ...DEMO, args: ['OrderPlacedMessage', '--literal', '--repo', 'api'] },
  { name: 'demo-ambiguous', ...DEMO, args: ['OrderPlacedEvent', '--literal', '--repo', 'api'] },
  { name: 'truth-route-template', ...DEMO, args: ['/orders/v1/checkout', '--literal'] },
  { name: 'truth-body-line', corpus: 'eshoponweb', config: 'eshop.config.json', args: ['Web/Controllers/OrderController.cs:37'] },
  { name: 'demo-three-routes', ...DEMO, args: ['ProductRepository.GetById', '--symbol'] },
  { name: 'demo-unresolved', ...DEMO, args: ['not-a-real-literal-anywhere', '--literal'] },
  { name: 'gizmo-activate', corpus: 'gizmo-shop', config: 'gizmo.config.json', args: ['GizmoController.Activate', '--symbol'] },
  { name: 'loom-gated', ...LOOM, args: ['ThreadLedger.Append', '--symbol'] },
  { name: 'loom-filter', ...LOOM, args: ['LoomGuardFilter.OnAuthorizationAsync', '--symbol'] },
  { name: 'harbor-routes-and-entries', ...HARBOR, args: ['Lamp.Flash', '--symbol'] },
  { name: 'harbor-entries-only', ...HARBOR, args: ['BerthLedger.Greet', '--symbol'] },
  { name: 'harbor-empty', ...HARBOR, args: ['BerthLedger.Sweep', '--symbol'] },
  { name: 'harbor-moor', ...HARBOR, args: ['BerthLedger.Moor', '--symbol'] },
];

/** The complete query whose routes each stopped query must keep, by the stopped query's name. */
export const COMPLETE_OF = {
  'route-stop': 'demo-three-routes',
  'route-stops': 'demo-three-routes',
  'gate-stop': 'gate-complete',
  'entry-stop': 'harbor-moor',
};

export const STOPPED = [
  { name: 'route-stop', ...DEMO, args: ['ProductRepository.GetById', '--symbol', '--max-nodes', '30'] },
  { name: 'route-stops', ...DEMO, args: ['ProductRepository.GetById', '--symbol', '--max-nodes', '10'] },
  { name: 'gate-stop', ...LOOM, edit: 'loom-knot', args: ['ThreadLedger.Append', '--symbol', '--max-nodes', '6'] },
  { name: 'gate-complete', ...LOOM, edit: 'loom-knot', args: ['ThreadLedger.Append', '--symbol'] },
  { name: 'entry-stop', ...HARBOR, args: ['BerthLedger.Moor', '--symbol', '--max-nodes', '2'] },
  { name: 'provenance', ...DEMO, edit: 'demo-ctor-line', args: ['OrderRepository.SaveOrder', '--symbol'] },
  { name: 'provenance-catalog', ...DEMO, edit: 'demo-catalog-line', args: ['ProductRepository.GetById', '--symbol'] },
  { name: 'provenance-with-stop', ...DEMO, edit: 'demo-catalog-line', args: ['ProductRepository.GetById', '--symbol', '--max-nodes', '30'] },
];

/** Every query, once as JSON and once as text. */
export function variants(cases) {
  return cases.flatMap((item) => [
    { ...item, id: `${item.name}.json`, args: [...item.args, '--json'] },
    { ...item, id: `${item.name}.text`, args: item.args },
  ]);
}

function run(cli, args, cwd) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/**
 * Copies the corpus of `item` into `dir`, applies its edit and extracts it with `cli`. Gives
 * `false` when the corpus is the optional eShopOnWeb clone and no clone is present.
 */
export function prepare(item, cli, dir) {
  if (item.corpus === 'eshoponweb') {
    const source = eshopSource();
    if (!source) return false;
    writeFileSync(join(dir, item.config), `${JSON.stringify({
      out: 'out',
      repos: [{ id: 'eshop', kind: 'backend', root: join(source, 'src'), role: ['api'] }],
    }, null, 2)}\n`);
  } else {
    cpSync(SOURCES[item.corpus], dir, { recursive: true, filter: (source) => !/[\\/]out$/.test(source) });
  }
  const edit = item.edit ? EDITS[item.edit] : {};
  if (edit.before) edit.before(dir);
  const extracted = run(cli, ['extract', '--config', item.config], dir);
  if (extracted.status !== 0) throw new Error(`extract ${item.name}: ${extracted.stderr}`);
  if (edit.after) edit.after(dir);
  return true;
}

/** One query of a prepared copy. */
export function query(item, cli, dir) {
  return run(cli, ['routes-of', ...item.args, '--config', item.config], dir);
}
