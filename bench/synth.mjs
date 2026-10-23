#!/usr/bin/env node
/**
 * Synthetic timing corpus: writes a workspace of a size the arguments set, for
 * `bench/timing.mjs` and for the `routes-of` stress case.
 *
 *   node bench/synth.mjs --out <dir> [--routes N] [--width N] [--depth N] [--fanout N]
 *                        [--callers N] [--scout <bin>]
 *
 * The workspace holds a monorepo `mono/` with two configured roots, `mono/api` (C#
 * controllers, services and their `AddScoped` bindings) and `mono/web` (TypeScript callers
 * of the routes), and a Cypress folder `mono/e2e` that the `web` root names from outside
 * itself as `cypressSubpath: "../e2e"`. A second, independent repository `ledger/` is a small
 * backend. Each route handler of `mono/api` except every eighth reaches `PermitGate.Allows`
 * through `--depth` layers of `--width` services, each service calling `--fanout` services of
 * the next layer, so the paths from one route to the gate share their subtrees.
 *
 * Each repository gets one commit with a fixed author, committer and date, and the same
 * arguments give a byte-identical tree outside `.git`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROUTES_PER_CONTROLLER = 10;
const UNGATED_EVERY = 8;
const COMMIT_DATE = '2026-01-01T00:00:00Z';

const USAGE = `usage: node bench/synth.mjs --out <dir> [--routes N] [--width N] [--depth N] [--fanout N]
                           [--callers N] [--scout <bin>]`;

function fail(message) {
  process.stderr.write(`synth: ${message}\n${USAGE}\n`);
  process.exit(2);
}

export function parseArgs(argv) {
  const options = { out: null, routes: 60, width: 6, depth: 4, fanout: 2, callers: null, scout: null };
  const counts = { '--routes': 'routes', '--width': 'width', '--depth': 'depth', '--fanout': 'fanout', '--callers': 'callers' };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = argv[index + 1];
    if (flag === '-h' || flag === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    }
    if (next === undefined) fail(`${flag} needs a value`);
    index += 1;
    if (flag === '--out') options.out = resolve(next);
    else if (flag === '--scout') options.scout = next;
    else if (counts[flag]) {
      if (!/^[0-9]+$/.test(next) || Number(next) < 1 || !Number.isSafeInteger(Number(next))) {
        fail(`${flag} needs a whole number of at least 1`);
      }
      options[counts[flag]] = Number(next);
    } else fail(`unknown argument ${flag}`);
  }
  if (!options.out) fail('--out is required');
  if (options.fanout > options.width) fail('--fanout cannot be larger than --width');
  if (options.callers === null) options.callers = Math.ceil(options.routes / 2);
  if (options.callers > options.routes) fail('--callers cannot be larger than --routes');
  return options;
}

const serviceName = (layer, index) => `Layer${layer}Service${index}`;
const verbOf = (route) => (route % 2 === 0 ? 'GET' : 'POST');
const controllerOf = (route) => Math.floor(route / ROUTES_PER_CONTROLLER);
const gated = (route) => route % UNGATED_EVERY !== UNGATED_EVERY - 1;
const entryService = (route, width) => (gated(route) ? serviceName(0, route % width) : 'PlainService');
const routeTemplate = (route) => `items${route}/{id}`;
const routePrefix = (controller) => `synth/v1/area${controller}`;

/** The route key as `flowtrace` writes it, with each parameter as `*`. */
export function routeKey(route) {
  return `${verbOf(route)} ${routePrefix(controllerOf(route))}/items${route}/*`;
}

function nextServices(layer, index, { width, fanout }) {
  const targets = [];
  for (let step = 0; step < fanout; step += 1) targets.push(serviceName(layer + 1, (index + step) % width));
  return targets;
}

function csharpService({ name, deps, body, namespace = 'Synth.Api.Services', usings = [] }) {
  const fields = deps.map((dep, at) => `        private readonly I${dep} _next${at};`).join('\n');
  const params = deps.map((dep, at) => `I${dep} next${at}`).join(', ');
  const assigns = deps.map((_, at) => `            _next${at} = next${at};`).join('\n');
  const head = [...usings, 'System.Threading.Tasks'].sort().map((using) => `using ${using};`).join('\n');
  return `${head}

namespace ${namespace}
{
    public interface I${name}
    {
        Task<bool> Run(string id);
    }

    public class ${name} : I${name}
    {
${fields}${deps.length > 0 ? '\n\n' : ''}        public ${name}(${params})
        {
${assigns}${deps.length > 0 ? '\n' : ''}        }

        public async Task<bool> Run(string id)
        {
${body}
        }
    }
}
`;
}

function layerService(layer, index, options) {
  const last = layer === options.depth - 1;
  const deps = last ? ['PermitGate'] : nextServices(layer, index, options);
  const body = last
    ? '            return await _next0.Allows(id);'
    : `${deps.map((_, at) => `            var step${at} = await _next${at}.Run(id);`).join('\n')}
            return ${deps.map((_, at) => `step${at}`).join(' && ')};`;
  return csharpService({ name: serviceName(layer, index), deps, body, usings: last ? ['Synth.Api.Security'] : [] });
}

function permitGate() {
  return `using System.Threading.Tasks;

namespace Synth.Api.Security
{
    public interface IPermitGate
    {
        Task<bool> Allows(string id);
    }

    public class PermitGate : IPermitGate
    {
        public Task<bool> Allows(string id) => Task.FromResult(!string.IsNullOrEmpty(id));
    }
}
`;
}

function plainService() {
  return csharpService({ name: 'PlainService', deps: [], body: '            return await Task.FromResult(true);' });
}

function controller(index, routes, options) {
  const deps = [...new Set(routes.map((route) => entryService(route, options.width)))].sort();
  const field = (dep) => `_${dep.charAt(0).toLowerCase()}${dep.slice(1)}`;
  const fields = deps.map((dep) => `        private readonly I${dep} ${field(dep)};`).join('\n');
  const params = deps.map((dep) => `I${dep} ${dep.charAt(0).toLowerCase()}${dep.slice(1)}`).join(', ');
  const assigns = deps.map((dep) => `            ${field(dep)} = ${dep.charAt(0).toLowerCase()}${dep.slice(1)};`).join('\n');
  const actions = routes.map((route) => {
    const attribute = verbOf(route) === 'GET' ? 'HttpGet' : 'HttpPost';
    return `        [${attribute}("${routeTemplate(route)}")]
        public async Task<IActionResult> Items${route}(string id)
        {
            var allowed = await ${field(entryService(route, options.width))}.Run(id);
            if (!allowed)
            {
                return Forbid();
            }

            return Ok(id);
        }`;
  }).join('\n\n');
  return `using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc;
using Synth.Api.Services;

namespace Synth.Api.Controllers
{
    [ApiController]
    [Route("${routePrefix(index)}")]
    public class Area${index}Controller : ControllerBase
    {
${fields}

        public Area${index}Controller(${params})
        {
${assigns}
        }

${actions}
    }
}
`;
}

function startup(options) {
  const lines = [];
  for (let layer = 0; layer < options.depth; layer += 1) {
    for (let index = 0; index < options.width; index += 1) {
      const name = serviceName(layer, index);
      lines.push(`            services.AddScoped<I${name}, ${name}>();`);
    }
  }
  lines.push('            services.AddScoped<IPlainService, PlainService>();');
  lines.push('            services.AddScoped<IPermitGate, PermitGate>();');
  return `using Microsoft.Extensions.DependencyInjection;
using Synth.Api.Security;
using Synth.Api.Services;

namespace Synth.Api
{
    public static class Startup
    {
        public static void AddSynth(this IServiceCollection services)
        {
${lines.join('\n')}
        }
    }
}
`;
}

const HTTP_CLIENT = `const request = (method: string, url: string, body?: unknown) =>
  fetch(url, { method, body: body === undefined ? undefined : JSON.stringify(body) }).then((response) => response.json());

const gateway = {
  get: (url: string) => request('GET', url),
  post: (url: string, body: unknown) => request('POST', url, body),
};

export const httpClient = {
  getGatewayClient: () => gateway,
};
`;

function webCallers(controllerIndex, routes) {
  const calls = routes.map((route) => {
    const path = `/${routePrefix(controllerIndex)}/items${route}/\${id}`;
    const call = verbOf(route) === 'GET'
      ? `httpClient.getGatewayClient().get(\`${path}\`)`
      : `httpClient.getGatewayClient().post(\`${path}\`, { id })`;
    return `export const items${route} = (id: string) =>\n  ${call};`;
  });
  return `import { httpClient } from '../http/httpClient';\n\n${calls.join('\n\n')}\n`;
}

function cypressSpec(controllerIndex, routes) {
  const cases = routes.map((route) => `  it('reaches items ${route}', () => {
    cy.intercept('${verbOf(route)}', '**/${routePrefix(controllerIndex)}/items${route}/*', { statusCode: 200 }).as('items${route}');
    cy.visit('/area${controllerIndex}/items${route}');
    cy.wait('@items${route}');
  });`);
  return `describe('area ${controllerIndex}', () => {\n${cases.join('\n\n')}\n});\n`;
}

function ledgerFiles() {
  return {
    'src/Startup.cs': `using Microsoft.Extensions.DependencyInjection;
using Synth.Ledger.Services;

namespace Synth.Ledger
{
    public static class Startup
    {
        public static void AddLedger(this IServiceCollection services)
        {
            services.AddScoped<IEntryService, EntryService>();
        }
    }
}
`,
    'src/Services/EntryService.cs': csharpService({
      name: 'EntryService',
      deps: [],
      body: '            return await Task.FromResult(id.Length > 0);',
      namespace: 'Synth.Ledger.Services',
    }),
    'src/Controllers/EntriesController.cs': `using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc;
using Synth.Ledger.Services;

namespace Synth.Ledger.Controllers
{
    [ApiController]
    [Route("ledger/v1")]
    public class EntriesController : ControllerBase
    {
        private readonly IEntryService _entries;

        public EntriesController(IEntryService entries)
        {
            _entries = entries;
        }

        [HttpGet("entries/{id}")]
        public async Task<IActionResult> GetEntry(string id)
        {
            var found = await _entries.Run(id);
            return found ? Ok(id) : NotFound();
        }
    }
}
`,
  };
}

/** Every file of the corpus as `relative path -> text`, in a fixed order. */
export function corpusFiles(options) {
  const files = new Map();
  const routes = Array.from({ length: options.routes }, (_, route) => route);
  const byController = new Map();
  for (const route of routes) {
    const index = controllerOf(route);
    if (!byController.has(index)) byController.set(index, []);
    byController.get(index).push(route);
  }
  files.set('mono/.gitignore', 'node_modules/\n');
  files.set('mono/api/src/Startup.cs', startup(options));
  files.set('mono/api/src/Security/PermitGate.cs', permitGate());
  files.set('mono/api/src/Services/PlainService.cs', plainService());
  for (let layer = 0; layer < options.depth; layer += 1) {
    for (let index = 0; index < options.width; index += 1) {
      files.set(`mono/api/src/Services/${serviceName(layer, index)}.cs`, layerService(layer, index, options));
    }
  }
  for (const [index, members] of byController) {
    files.set(`mono/api/src/Controllers/Area${index}Controller.cs`, controller(index, members, options));
  }
  const called = routes.slice(0, options.callers);
  const calledBy = new Map();
  for (const route of called) {
    const index = controllerOf(route);
    if (!calledBy.has(index)) calledBy.set(index, []);
    calledBy.get(index).push(route);
  }
  files.set('mono/web/src/http/httpClient.ts', HTTP_CLIENT);
  for (const [index, members] of calledBy) {
    files.set(`mono/web/src/services/area${index}.ts`, webCallers(index, members));
    files.set(`mono/e2e/e2e/area${index}.cy.ts`, cypressSpec(index, members));
  }
  for (const [path, text] of Object.entries(ledgerFiles())) files.set(`ledger/${path}`, text);

  const scoutRepo = options.scout ? { scout: true } : {};
  const config = {
    out: 'out',
    ...(options.scout ? { scout: { bin: options.scout } } : {}),
    repos: [
      { id: 'api', kind: 'backend', root: 'mono/api', role: ['api'], ...scoutRepo },
      { id: 'web', kind: 'web', root: 'mono/web', cypressSubpath: '../e2e' },
      { id: 'ledger', kind: 'backend', root: 'ledger', role: ['api'], ...scoutRepo },
    ],
  };
  files.set('flowtrace.config.json', `${JSON.stringify(config, null, 2)}\n`);
  files.set('synth.area.txt', `${called.slice(0, ROUTES_PER_CONTROLLER).map(routeKey).join('\n')}\n`);
  files.set('synth.json', `${JSON.stringify({
    generator: 'bench/synth.mjs',
    arguments: { routes: options.routes, width: options.width, depth: options.depth, fanout: options.fanout, callers: options.callers, scout: options.scout },
    gatedRoutes: routes.filter(gated).length,
    member: 'PermitGate.Allows',
    pathsPerGatedRoute: options.fanout ** (options.depth - 1),
  }, null, 2)}\n`);
  return files;
}

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'synth',
      GIT_AUTHOR_EMAIL: 'synth@example.invalid',
      GIT_COMMITTER_NAME: 'synth',
      GIT_COMMITTER_EMAIL: 'synth@example.invalid',
      GIT_AUTHOR_DATE: COMMIT_DATE,
      GIT_COMMITTER_DATE: COMMIT_DATE,
    },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`);
  return result.stdout;
}

export function writeCorpus(options) {
  if (existsSync(options.out) && readdirSync(options.out).length > 0) {
    throw new Error(`${options.out} is not empty`);
  }
  for (const [path, text] of corpusFiles(options)) {
    const target = join(options.out, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  for (const repo of ['mono', 'ledger']) {
    const dir = join(options.out, repo);
    git(dir, 'init', '-q');
    git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'synthetic corpus');
  }
}

if (process.argv[1] && basename(process.argv[1]) === basename(fileURLToPath(import.meta.url))) {
  const options = parseArgs(process.argv.slice(2));
  try {
    writeCorpus(options);
  } catch (error) {
    process.stderr.write(`synth: ${error.message}\n`);
    process.exit(1);
  }
}
