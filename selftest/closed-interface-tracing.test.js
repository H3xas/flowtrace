/**
 * A constructor dependency whose type is a closed generic interface, and a call on a local
 * variable that a field supplies, both reach their implementations: the first through an
 * explicit registration or the declaring classes, the second through the field's own type.
 *
 * Most cases build a small backend in a temporary directory and run the CLI over it. The
 * `lighthouse-lookup` corpus holds the two gaps together on one route path.
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { closedTypeKey } from '../lib/type-key.js';
import { copyFixture, extractRepoFacts, runCli, writeRepo } from './helpers.js';

const CONFIG = 'evidence.config.json';
const API = { repos: [{ id: 'api', kind: 'backend', root: 'backend', role: ['api'] }] };
const CLOSED = 'IRequestHandler<ChartQuery, ChartResult>';
const ROUTE = 'GET api/v1/search';

const MODELS = `namespace Lighthouse.Api.Models
{
    public class ChartQuery { }
    public class BuoyQuery { }
    public class ChartResult { }
}
`;

function controller(type, { route = 'api/v1/search', name = 'ChartsController', call = 'HandleAsync' } = {}) {
  return `using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc;

namespace Lighthouse.Api.Controllers
{
    [ApiController]
    [Route("${route}")]
    public class ${name} : ControllerBase
    {
        private readonly ${type} _handler;

        public ${name}(${type} handler)
        {
            _handler = handler;
        }

        [HttpGet]
        public async Task<IActionResult> Find([FromQuery] ChartQuery query)
        {
            var result = await _handler.${call}(query);
            return Ok(result);
        }
    }
}
`;
}

function handler(name, iface = CLOSED, body = 'return new ChartResult();') {
  return `using System.Threading.Tasks;

namespace Lighthouse.Api.Handlers
{
    public class ${name} : ${iface}
    {
        public async Task<ChartResult> HandleAsync(ChartQuery request)
        {
            ${body}
        }
    }
}
`;
}

function startup(...lines) {
  return `using Microsoft.Extensions.DependencyInjection;

namespace Lighthouse.Api
{
    public static class Startup
    {
        public static void ConfigureServices(IServiceCollection services)
        {
${lines.map((line) => `            ${line}`).join('\n')}
        }
    }
}
`;
}

function repo(t, files) {
  const entries = Object.entries(files).map(([name, text]) => [`backend/src/${name}`, text]);
  return writeRepo(t, Object.fromEntries(entries), API);
}

function run(dir, ...args) {
  const result = runCli([...args, '--config', CONFIG], { cwd: dir });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function build(t, files) {
  const dir = repo(t, files);
  run(dir, 'extract');
  run(dir, 'join');
  return dir;
}

function readFacts(dir) {
  return JSON.parse(readFileSync(join(dir, 'out', 'facts', 'api.json'), 'utf8')).facts;
}

function writeFacts(dir, facts) {
  const path = join(dir, 'out', 'facts', 'api.json');
  const set = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...set, facts }));
}

function traceOf(dir, start = ROUTE, ...flags) {
  const result = runCli(['trace', start, '--config', CONFIG, '--json', ...flags], { cwd: dir });
  assert.ok(result.stdout, result.stderr);
  return JSON.parse(result.stdout);
}

function routesOf(dir, symbol) {
  const result = runCli(['routes-of', symbol, '--symbol', '--config', CONFIG, '--json'], { cwd: dir });
  return (JSON.parse(result.stdout).routes || []).map((route) => route.key).sort();
}

function edgesVia(body, via) {
  const nodes = new Map(body.nodes.map((node) => [node.id, node]));
  return body.edges.filter((edge) => edge.via === via).map((edge) => nodes.get(edge.to));
}

function refsVia(body, via) {
  return edgesVia(body, via).map((node) => node.ref);
}

function capStops(body) {
  return body.status.frontier.filter((entry) => entry.reason === 'fan-out-cap');
}

function unresolvedRefs(body) {
  return body.nodes.filter((node) => node.unresolved).map((node) => node.ref);
}

function callSites(facts, className) {
  return facts
    .filter((fact) => fact.type === 'method_call' && fact.class === className)
    .map((fact) => `${fact.method}: ${fact.field}.${fact.calledMethod} @${fact.line}`)
    .sort();
}

function lineOf(text, needle, from = 0) {
  const lines = text.split('\n');
  const index = lines.findIndex((line, at) => at >= from && line.includes(needle));
  assert.notEqual(index, -1, `no line holds ${needle}`);
  return index + 1;
}

test('Closed interface tracing AC-1: an explicit registration of a closed interface wins over the declaring classes', (t) => {
  const registrations = [
    'services.AddTransient<IRequestHandler<ChartQuery, ChartResult>, ChartHandler>();',
    'services.AddScoped<IValidationService<Item,   IGroup>,ItemValidation>();',
    'services.AddSingleton< IReader<int , string> , IntReader >();',
    'container.Register<IMapper<List<int>, Dictionary<string, ChartResult>>, ListMapper>();',
    'services.AddScoped<Ports.IRequestHandler<Queries.ChartQuery, ChartResult>, PortHandler>();',
    'services.AddScoped<IChartService, ChartService>();',
  ];
  const dir = repo(t, { 'Startup.cs': startup(...registrations) });
  const bindings = extractRepoFacts(dir, 'api')
    .filter((fact) => fact.type === 'di_binding')
    .map((fact) => [fact.iface, fact.impl]);
  assert.deepEqual(bindings, [
    ['IRequestHandler<ChartQuery, ChartResult>', 'ChartHandler'],
    ['IValidationService<Item, IGroup>', 'ItemValidation'],
    ['IReader<int, string>', 'IntReader'],
    ['IMapper<List<int>, Dictionary<string, ChartResult>>', 'ListMapper'],
    ['Ports.IRequestHandler<Queries.ChartQuery, ChartResult>', 'PortHandler'],
    ['IChartService', 'ChartService'],
  ]);

  const single = build(t, {
    'Models.cs': MODELS,
    'Controllers/ChartsController.cs': controller('IRequestHandler<ChartQuery,ChartResult>'),
    'Handlers/Registered.cs': handler('RegisteredHandler'),
    'Handlers/Other.cs': handler('OtherHandler'),
    'Startup.cs': startup('services.AddScoped<IRequestHandler<ChartQuery, ChartResult>, RegisteredHandler>();'),
  });
  const walked = traceOf(single);
  assert.deepEqual(refsVia(walked, 'di'), ['RegisteredHandler']);
  assert.deepEqual(refsVia(walked, 'interface_fanout'), []);
  assert.ok(!walked.nodes.some((node) => node.ref === 'OtherHandler'), 'the unregistered class is not a target');
  assert.deepEqual(routesOf(single, 'RegisteredHandler.HandleAsync'), [ROUTE]);
  assert.deepEqual(routesOf(single, 'OtherHandler.HandleAsync'), []);

  const several = build(t, {
    'Models.cs': MODELS,
    'Controllers/ChartsController.cs': controller(CLOSED),
    'Handlers/Alpha.cs': handler('AlphaHandler'),
    'Handlers/Zeta.cs': handler('ZetaHandler'),
    'Startup.cs': startup(
      'services.AddScoped<IRequestHandler<ChartQuery, ChartResult>, ZetaHandler>();',
      'services.AddScoped<IRequestHandler<ChartQuery,ChartResult>, AlphaHandler>();',
    ),
  });
  const chosen = edgesVia(traceOf(several), 'di');
  assert.deepEqual(chosen.map((node) => node.ref), ['AlphaHandler']);
  assert.deepEqual(chosen[0].bindings, ['AlphaHandler', 'ZetaHandler']);
});

test('Closed interface tracing AC-1: the type key ignores spacing and keeps order, case and qualifiers', () => {
  const key = 'IHandler<A, List<B>>';
  for (const spelling of ['IHandler<A,List<B>>', 'IHandler < A , List < B > >', ' IHandler<A,\n  List<B> >\n']) {
    assert.equal(closedTypeKey(spelling), key, JSON.stringify(spelling));
  }
  assert.equal(closedTypeKey('Ports.IHandler<A?, B[,]>'), 'Ports.IHandler<A?, B[,]>');
  for (const other of ['IHandler<List<B>, A>', 'ihandler<A, List<B>>', 'Ports.IHandler<A, List<B>>', 'IHandler<A, B>']) {
    assert.notEqual(closedTypeKey(other), key, other);
  }
  const unreadable = ['', 'IHandler', 'IHandler<>', 'IHandler<A,>', 'IHandler<,A>', 'IHandler<A', 'IHandler<A>>', 'IHandler<A> B', '<A>', 'IHandler<(A, B)>', 'IHandler<A>?', 'IHandler<A>[]', 'IHandler<1>', undefined, null];
  for (const text of unreadable) assert.equal(closedTypeKey(text), null, String(text));
});

test('Closed interface tracing AC-2: two declaring classes are two inferred targets of one receiver', (t) => {
  const dir = build(t, {
    'Models.cs': MODELS,
    'Controllers/ChartsController.cs': controller('IRequestHandler<ChartQuery,  ChartResult>'),
    'Handlers/Zeta.cs': handler('ZetaHandler'),
    'Handlers/Alpha.cs': handler('AlphaHandler', 'IRequestHandler<ChartQuery,ChartResult>'),
    'Handlers/Buoy.cs': handler('BuoyHandler', 'IRequestHandler<BuoyQuery, ChartResult>'),
    'Handlers/Swapped.cs': handler('SwappedHandler', 'IRequestHandler<ChartResult, ChartQuery>'),
  });
  const facts = readFacts(dir);
  const declared = facts.filter((fact) => fact.type === 'iface_impl' && fact.iface.includes('<'));
  assert.deepEqual(
    declared.map((fact) => [fact.class, fact.iface]).sort(),
    [
      ['AlphaHandler', CLOSED],
      ['BuoyHandler', 'IRequestHandler<BuoyQuery, ChartResult>'],
      ['SwappedHandler', 'IRequestHandler<ChartResult, ChartQuery>'],
      ['ZetaHandler', CLOSED],
    ],
  );
  assert.deepEqual(facts.filter((fact) => fact.type === 'di_binding' && fact.iface.includes('<')), []);

  const walked = traceOf(dir);
  assert.deepEqual(refsVia(walked, 'interface_fanout'), ['AlphaHandler', 'ZetaHandler']);
  assert.equal(walked.status.evidence.inferred, 2);
  assert.deepEqual(unresolvedRefs(walked), []);
  for (const name of ['AlphaHandler', 'ZetaHandler']) {
    assert.deepEqual(routesOf(dir, `${name}.HandleAsync`), [ROUTE], name);
  }
  for (const name of ['BuoyHandler', 'SwappedHandler']) {
    assert.deepEqual(routesOf(dir, `${name}.HandleAsync`), [], name);
    assert.ok(!walked.nodes.some((node) => node.ref === name), `${name} has no edge from this call`);
  }

  const qualified = build(t, {
    'Models.cs': MODELS,
    'Controllers/ChartsController.cs': controller('Ports.IRequestHandler<ChartQuery, ChartResult>'),
    'Handlers/Port.cs': handler('PortHandler', 'Ports.IRequestHandler<ChartQuery,  ChartResult>'),
    'Handlers/Plain.cs': handler('PlainHandler'),
  });
  assert.deepEqual(refsVia(traceOf(qualified), 'interface_fanout'), ['PortHandler'], 'a namespace qualifier is part of the type');
});

function wideRepo(t, count) {
  const files = { 'Models.cs': MODELS, 'Controllers/ChartsController.cs': controller(CLOSED) };
  for (let at = count; at >= 1; at -= 1) {
    const name = `Handler${String(at).padStart(2, '0')}`;
    files[`Handlers/${name}.cs`] = handler(name);
  }
  return build(t, files);
}

function repeatDeclaration(dir, className) {
  const facts = readFacts(dir);
  const original = facts.find((fact) => fact.type === 'iface_impl' && fact.class === className && fact.iface === CLOSED);
  assert.ok(original, `${className} states the closed interface`);
  writeFacts(dir, [...facts, { ...original, file: `src/Handlers/Again${className}.cs`, line: 3 }, { ...original, line: 90 }]);
}

test('Closed interface tracing AC-3: the fan-out limit keeps the first sixteen classes and says what it dropped', (t) => {
  const sixteen = wideRepo(t, 16);
  repeatDeclaration(sixteen, 'Handler03');
  const full = traceOf(sixteen);
  assert.equal(refsVia(full, 'interface_fanout').length, 16);
  assert.deepEqual(capStops(full), []);
  assert.equal(full.status.evidence.inferred, 16);

  const seventeen = wideRepo(t, 17);
  repeatDeclaration(seventeen, 'Handler03');
  repeatDeclaration(seventeen, 'Handler17');
  const capped = traceOf(seventeen);
  const names = Array.from({ length: 16 }, (_, at) => `Handler${String(at + 1).padStart(2, '0')}`);
  assert.deepEqual(refsVia(capped, 'interface_fanout'), names);
  const stops = capStops(capped);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].detail, 'interface');
  assert.equal(stops[0].remaining, 1);
  assert.equal(capped.status.traversal, 'partial');
  for (const name of ['Handler01', 'Handler17']) {
    assert.deepEqual(routesOf(seventeen, `${name}.HandleAsync`), [ROUTE], `${name}: a route lookup is exhaustive`);
  }
});

const SHAPERS = `namespace Lighthouse.Api.Pipelines
{
    public class Router
    {
        private readonly ShaperA _a;
        private readonly ShaperB _b;

        public Router(ShaperA a, ShaperB b)
        {
            _a = a;
            _b = b;
        }

        public void Direct()
        {
            var shaper = _a;
            shaper.Run();
        }

        public void Cast()
        {
            var shaper = (IShaper)_a;
            shaper.Run();
        }

        public void Choose(bool flag)
        {
            var shaper = flag ? (IShaper)_a : _b;
            shaper.Run();
        }

        public void ChooseTyped(bool flag)
        {
            IShaper shaper = flag ? _a : (IShaper)_b;
            shaper.Run();
        }

        public void SameField(bool flag)
        {
            var shaper = flag ? _a : _a;
            shaper.Run();
        }

        public void Prefixed()
        {
            var shaper = this._a;
            shaper.Run();
        }

        public void Reassigned()
        {
            var shaper = _a;
            shaper.Before();
            shaper = _b;
            shaper.After();
        }

        public void ReassignedInBlock(bool flag)
        {
            var shaper = _a;
            shaper.Early();
            if (flag)
            {
                shaper = _b;
            }
            shaper.Late();
        }

        public void LoopWrite()
        {
            var shaper = _a;
            for (var at = 0; at < 3; at += 1)
            {
                shaper.Spin();
                shaper = _b;
            }
        }

        public void Unrelated()
        {
            var shaper = Create();
            shaper.Run();
        }

        public void Siblings(bool flag)
        {
            if (flag)
            {
                var shaper = _a;
                shaper.One();
            }
            else
            {
                var shaper = _b;
                shaper.Two();
            }
        }

        public void ScopeExit(bool flag)
        {
            if (flag)
            {
                var shaper = _a;
                shaper.One();
            }
            foreach (var shaper in Shapers())
            {
                shaper.Two();
            }
        }
    }
}
`;

test('Closed interface tracing AC-4: a call through a local reaches the fields that supplied it', (t) => {
  const dir = repo(t, { 'Pipelines/Router.cs': SHAPERS });
  const facts = extractRepoFacts(dir, 'api');
  const at = (needle, from) => lineOf(SHAPERS, needle, from);
  const method = (name) => at(`public void ${name}(`);
  const within = (name, needle) => at(needle, method(name));
  assert.deepEqual(callSites(facts, 'Router'), [
    `Cast: _a.Run @${within('Cast', 'shaper.Run()')}`,
    `Choose: _a.Run @${within('Choose', 'shaper.Run()')}`,
    `Choose: _b.Run @${within('Choose', 'shaper.Run()')}`,
    `ChooseTyped: _a.Run @${within('ChooseTyped', 'shaper.Run()')}`,
    `ChooseTyped: _b.Run @${within('ChooseTyped', 'shaper.Run()')}`,
    `Direct: _a.Run @${within('Direct', 'shaper.Run()')}`,
    `Prefixed: _a.Run @${within('Prefixed', 'shaper.Run()')}`,
    `ReassignedInBlock: _a.Early @${within('ReassignedInBlock', 'shaper.Early()')}`,
    `Reassigned: _a.Before @${within('Reassigned', 'shaper.Before()')}`,
    `SameField: _a.Run @${within('SameField', 'shaper.Run()')}`,
    `ScopeExit: _a.One @${within('ScopeExit', 'shaper.One()')}`,
    `Siblings: _a.One @${within('Siblings', 'shaper.One()')}`,
    `Siblings: _b.Two @${within('Siblings', 'shaper.Two()')}`,
  ].sort());

  const crlf = repo(t, { 'Pipelines/Router.cs': SHAPERS.replace(/\n/g, '\r\n') });
  assert.deepEqual(callSites(extractRepoFacts(crlf, 'api'), 'Router'), callSites(facts, 'Router'), 'line endings change no fact');
});

const SHAPER_FORMS = `namespace Lighthouse.Api.Pipelines
{
    public class Router
    {
        private readonly ShaperA _a;
        private readonly ShaperB _b;

        public Router(ShaperA a, ShaperB b)
        {
            _a = a;
            _b = b;
        }

        public void ConditionalAccess(bool flag)
        {
            var shaper = flag ? (IShaper)_a : _b;
            shaper?.Run();
        }

        public void NullForgiving()
        {
            var shaper = _a;
            shaper!.Run();
        }

        public void LineBreak()
        {
            var shaper = _a;
            shaper
                ?.Run();
        }

        public void GenericCall()
        {
            var shaper = _a;
            shaper.Run<List<string>>();
            shaper?.Map<Dictionary<string, List<int[]>>, int?>();
        }

        public void DeclaredFirst(bool flag)
        {
            IShaper shaper;
            shaper = flag ? (IShaper)_a : _b;
            shaper.Run();
        }

        public void DeclaredFirstCast()
        {
            IShaper shaper;
            shaper = (IShaper)_a;
            shaper?.Run();
        }

        public void DeclaredThenRewritten()
        {
            IShaper shaper;
            shaper = _a;
            shaper.Before();
            shaper = _b;
            shaper.After();
        }

        public void DeclaredThenBranches(bool flag)
        {
            IShaper shaper;
            if (flag)
            {
                shaper = _a;
            }
            else
            {
                shaper = _b;
            }
            shaper.Run();
        }

        public void DeclaredThenUnknown()
        {
            IShaper shaper;
            shaper = Create();
            shaper.Run();
        }

        public void DeclaredThenCompound()
        {
            IShaper shaper;
            shaper ??= _a;
            shaper.Run();
        }

        public void DeclaredThenByReference()
        {
            IShaper shaper;
            Fill(out shaper);
            shaper.Run();
        }

        public void DeclaredNever()
        {
            IShaper shaper;
            shaper.Run();
        }
    }
}
`;

test('Closed interface tracing AC-4: conditional access, a generic call and a first assignment keep the fields', (t) => {
  const dir = repo(t, { 'Pipelines/Router.cs': SHAPER_FORMS });
  const facts = extractRepoFacts(dir, 'api');
  const method = (name) => lineOf(SHAPER_FORMS, `public void ${name}(`);
  const within = (name, needle) => lineOf(SHAPER_FORMS, needle, method(name));
  assert.deepEqual(callSites(facts, 'Router'), [
    `ConditionalAccess: _a.Run @${within('ConditionalAccess', 'shaper?.Run()')}`,
    `ConditionalAccess: _b.Run @${within('ConditionalAccess', 'shaper?.Run()')}`,
    `DeclaredFirst: _a.Run @${within('DeclaredFirst', 'shaper.Run()')}`,
    `DeclaredFirst: _b.Run @${within('DeclaredFirst', 'shaper.Run()')}`,
    `DeclaredFirstCast: _a.Run @${within('DeclaredFirstCast', 'shaper?.Run()')}`,
    `DeclaredThenRewritten: _a.Before @${within('DeclaredThenRewritten', 'shaper.Before()')}`,
    `GenericCall: _a.Map @${within('GenericCall', 'shaper?.Map<')}`,
    `GenericCall: _a.Run @${within('GenericCall', 'shaper.Run<')}`,
    `LineBreak: _a.Run @${within('LineBreak', '?.Run()') - 1}`,
    `NullForgiving: _a.Run @${within('NullForgiving', 'shaper!.Run()')}`,
  ].sort());
});

test('Closed interface tracing AC-4: a route reaches both shapers through conditional access and a first assignment', (t) => {
  const both = ['GET api/v1/search', 'GET api/v2/search'];
  const declaration = 'var shaper = context.Enhanced ? (IQueryShaper)_enhancedShaper : _legacyShaper;';
  const call = 'return shaper.Apply(context.Terms, query);';
  const split = `IQueryShaper shaper;
            shaper = context.Enhanced ? (IQueryShaper)_enhancedShaper : _legacyShaper;`;
  const variants = {
    'conditional access': [declaration, call.replace('shaper.', 'shaper?.')],
    'null-forgiving access': [declaration, call.replace('shaper.', 'shaper!.')],
    'a first assignment': [split, call],
    'a first assignment and conditional access': [split, call.replace('shaper.', 'shaper?.')],
  };
  for (const [name, [initial, invoked]] of Object.entries(variants)) {
    const dir = copyFixture(t, 'lighthouse-lookup');
    const path = join(dir, 'backend', 'src', 'Pipelines', 'RelevancePipeline.cs');
    const source = readFileSync(path, 'utf8');
    assert.ok(source.includes(`${declaration}\n            ${call}`), 'the corpus pipeline keeps the lines this test replaces');
    writeFileSync(path, source.replace(`${declaration}\n            ${call}`, `${initial}\n            ${invoked}`));
    for (const verb of ['extract', 'join']) {
      const result = runCli([verb, '--config', 'lighthouse.config.json'], { cwd: dir });
      assert.equal(result.status, 0, result.stderr);
    }
    for (const symbol of ['EnhancedQueryShaper.Apply', 'LegacyQueryShaper.Apply', 'RelevancePipeline.ApplyChartTerms']) {
      const result = runCli(['routes-of', symbol, '--symbol', '--config', 'lighthouse.config.json', '--json'], { cwd: dir });
      assert.deepEqual((JSON.parse(result.stdout).routes || []).map((route) => route.key).sort(), both, `${name}: ${symbol}`);
    }
  }
});

const SHAPER_TUPLES = `namespace Lighthouse.Api.Pipelines
{
    public class Router
    {
        private readonly ShaperA _a;
        private readonly ShaperB _b;

        public Router(ShaperA a, ShaperB b)
        {
            _a = a;
            _b = b;
        }

        public void AfterValue(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            (shaper, terms) = (_b, terms);
            shaper.After();
        }

        public void AfterFirstAssignment(string terms)
        {
            IShaper shaper;
            shaper = _a;
            shaper.Before();
            (shaper, terms) = (_b, terms);
            shaper.After();
        }

        public void LastElement(string terms)
        {
            IShaper shaper = _a;
            (terms, shaper) = (terms, _b);
            shaper.After();
        }

        public void NestedTuple(string terms, bool flag)
        {
            IShaper shaper = _a;
            ((shaper, terms), flag) = ((_b, terms), true);
            shaper.After();
        }

        public void MixedDeclaration(string terms)
        {
            IShaper shaper = _a;
            (shaper, var other) = (_b, terms);
            shaper.After();
        }

        public void Discard(string terms)
        {
            IShaper shaper = _a;
            (shaper, _) = (_b, terms);
            shaper.After();
        }

        public void LineBreak(string terms)
        {
            IShaper shaper = _a;
            (shaper, terms)
                = (_b, terms);
            shaper.After();
        }

        public void CallValue()
        {
            IShaper shaper = _a;
            (shaper, var terms) = Pick();
            shaper.After();
        }

        public void Parenthesised()
        {
            IShaper shaper = _a;
            (shaper) = _b;
            shaper.After();
        }

        public void BracelessIf(bool flag, string terms)
        {
            IShaper shaper = _a;
            shaper.Early();
            if (flag) (shaper, terms) = (_b, terms);
            shaper.Late();
        }

        public void BracelessElse(bool flag, string terms)
        {
            IShaper shaper = _a;
            shaper.Early();
            if (flag) return; else (shaper, terms) = (_b, terms);
            shaper.Late();
        }

        public void NestedBlock(bool flag, string terms)
        {
            IShaper shaper = _a;
            shaper.Early();
            if (flag)
            {
                (shaper, terms) = (_b, terms);
            }
            shaper.Late();
        }

        public void LoopBody(string terms)
        {
            IShaper shaper = _a;
            for (var at = 0; at < 3; at += 1)
            {
                shaper.Spin();
                (shaper, terms) = (_b, terms);
            }
        }

        public void FirstWriteIsTuple(string terms)
        {
            IShaper shaper;
            (shaper, terms) = (_a, terms);
            shaper.First();
            shaper = _b;
            shaper.Second();
        }

        public void ReferenceAlias()
        {
            IShaper shaper = _a;
            ref IShaper alias = ref shaper;
            alias = _b;
            shaper.After();
        }

        public void ReferenceAliasVar()
        {
            IShaper shaper = _a;
            ref var alias = ref shaper;
            shaper.After();
        }

        public void ReadsOnly(string terms)
        {
            IShaper shaper = _a;
            (terms, var count) = (terms, 1);
            var pair = (shaper, terms);
            if ((terms, count) == (terms, 1))
            {
                count += 1;
            }
            shaper.Kept();
        }

        public void OtherNamesOnly(string terms)
        {
            IShaper shaper = _a;
            (IShaper other, string text) = (_b, terms);
            shaper.Kept();
        }
    }
}
`;

test('Closed interface tracing AC-4: a deconstruction or a reference alias that writes the local ends its link to the field', (t) => {
  const dir = repo(t, { 'Pipelines/Router.cs': SHAPER_TUPLES });
  const facts = extractRepoFacts(dir, 'api');
  const method = (name) => lineOf(SHAPER_TUPLES, `public void ${name}(`);
  const within = (name, needle) => lineOf(SHAPER_TUPLES, needle, method(name));
  assert.deepEqual(callSites(facts, 'Router'), [
    `AfterFirstAssignment: _a.Before @${within('AfterFirstAssignment', 'shaper.Before()')}`,
    `AfterValue: _a.Before @${within('AfterValue', 'shaper.Before()')}`,
    `BracelessElse: _a.Early @${within('BracelessElse', 'shaper.Early()')}`,
    `BracelessIf: _a.Early @${within('BracelessIf', 'shaper.Early()')}`,
    `NestedBlock: _a.Early @${within('NestedBlock', 'shaper.Early()')}`,
    `OtherNamesOnly: _a.Kept @${within('OtherNamesOnly', 'shaper.Kept()')}`,
    `ReadsOnly: _a.Kept @${within('ReadsOnly', 'shaper.Kept()')}`,
  ].sort());
});

const SHAPER_STEPS = `namespace Lighthouse.Api.Pipelines
{
    public class Stepper
    {
        private readonly ShaperA _a;
        private readonly ShaperB _b;

        public Stepper(ShaperA a, ShaperB b)
        {
            _a = a;
            _b = b;
        }

        public void VerbatimWrite()
        {
            IShaper shaper = _a;
            shaper.Before();
            @shaper = _b;
            shaper.After();
        }

        public void PostIncrement()
        {
            IShaper shaper = _a;
            shaper.Before();
            shaper++;
            shaper.After();
        }

        public void PreIncrement()
        {
            IShaper shaper = _a;
            shaper.Before();
            ++shaper;
            shaper.After();
        }

        public void PostDecrement()
        {
            IShaper shaper = _a;
            shaper.Before();
            shaper--;
            shaper.After();
        }

        public void ConditionalAlias(bool flag)
        {
            IShaper shaper = _a;
            IShaper other = _b;
            shaper.Before();
            ref var alias = ref (flag ? ref shaper : ref other);
            alias = _b;
            shaper.After();
        }

        public void MemberStepsOnly()
        {
            IShaper shaper = _a;
            shaper.Before();
            shaper.Count++;
            --shaper.Count;
            shaper.After();
        }

        public void ArithmeticOnly()
        {
            IShaper shaper = _a;
            int total = 1;
            shaper.Before();
            total = total + +1;
            total = total - -1;
            shaper.After();
        }
    }
}
`;

test('Closed interface tracing AC-4: an increment, a verbatim name or a conditional reference alias that writes the local ends its link to the field', (t) => {
  const dir = repo(t, { 'Pipelines/Stepper.cs': SHAPER_STEPS });
  const facts = extractRepoFacts(dir, 'api');
  const method = (name) => lineOf(SHAPER_STEPS, `public void ${name}(`);
  const within = (name, needle) => lineOf(SHAPER_STEPS, needle, method(name));
  const kept = (name, call) => `${name}: _a.${call} @${within(name, `shaper.${call}()`)}`;
  assert.deepEqual(callSites(facts, 'Stepper'), [
    kept('VerbatimWrite', 'Before'),
    kept('PostIncrement', 'Before'),
    kept('PreIncrement', 'Before'),
    kept('PostDecrement', 'Before'),
    kept('ConditionalAlias', 'Before'),
    kept('MemberStepsOnly', 'Before'),
    kept('MemberStepsOnly', 'After'),
    kept('ArithmeticOnly', 'Before'),
    kept('ArithmeticOnly', 'After'),
  ].sort());
});

test('Closed interface tracing AC-4: a route does not reach a shaper that a deconstruction replaced', (t) => {
  const original = `var shaper = context.Enhanced ? (IQueryShaper)_enhancedShaper : _legacyShaper;
            return shaper.Apply(context.Terms, query);`;
  const variants = {
    'a first assignment, then a deconstruction': `IQueryShaper shaper;
            shaper = _enhancedShaper;
            string terms;
            (shaper, terms) = (_legacyShaper, context.Terms);
            return shaper.Apply(terms, query);`,
    'a declaration with a value, then a deconstruction': `IQueryShaper shaper = _enhancedShaper;
            string terms = context.Terms;
            (shaper, terms) = (_legacyShaper, terms);
            return shaper.Apply(terms, query);`,
    'a parenthesised target': `IQueryShaper shaper = _enhancedShaper;
            (shaper) = _legacyShaper;
            return shaper.Apply(context.Terms, query);`,
  };
  const both = ['GET api/v1/search', 'GET api/v2/search'];
  for (const [name, replacement] of Object.entries(variants)) {
    const dir = copyFixture(t, 'lighthouse-lookup');
    const path = join(dir, 'backend', 'src', 'Pipelines', 'RelevancePipeline.cs');
    const source = readFileSync(path, 'utf8');
    assert.ok(source.includes(original), 'the corpus pipeline keeps the lines this test replaces');
    writeFileSync(path, source.replace(original, replacement));
    for (const verb of ['extract', 'join']) {
      const result = runCli([verb, '--config', 'lighthouse.config.json'], { cwd: dir });
      assert.equal(result.status, 0, result.stderr);
    }
    const facts = JSON.parse(readFileSync(join(dir, 'out', 'facts', 'api.json'), 'utf8')).facts;
    assert.deepEqual(
      facts.filter((fact) => fact.type === 'method_call' && fact.class === 'RelevancePipeline' && fact.field === '_enhancedShaper'),
      [],
      `${name}: no call fact keeps the replaced field`,
    );
    const routesOfSymbol = (symbol) => {
      const result = runCli(['routes-of', symbol, '--symbol', '--config', 'lighthouse.config.json', '--json'], { cwd: dir });
      return (JSON.parse(result.stdout).routes || []).map((route) => route.key).sort();
    };
    assert.deepEqual(routesOfSymbol('EnhancedQueryShaper.Apply'), [], `${name}: the replaced shaper has no route`);
    assert.deepEqual(routesOfSymbol('RelevancePipeline.ApplyChartTerms'), both, `${name}: the pipeline keeps both routes`);
  }
});

const SHAPER_ORDER = `namespace Lighthouse.Api.Pipelines
{
    public class Ordering
    {
        private readonly ShaperA _a;
        private readonly ShaperB _b;

        public Ordering(ShaperA a, ShaperB b)
        {
            _a = a;
            _b = b;
        }

        public void TupleValueCalls(string terms)
        {
            IShaper shaper = _a;
            string result;
            shaper.Before();
            (shaper, result) = (_b, shaper.Apply(terms));
            shaper.After();
        }

        public void PlainValueCalls(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            shaper = Wrap(shaper.Apply(terms));
            shaper.After();
        }

        public void VerbatimValueCalls(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            @shaper = Wrap(shaper.Apply(terms));
            shaper.After();
        }

        public void CompoundValueCalls(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            shaper ??= Wrap(shaper.Apply(terms));
            shaper.After();
        }

        public void LambdaValue(string terms)
        {
            IShaper shaper = _a;
            Func<string> run;
            shaper.Before();
            (shaper, run) = (_b, () => shaper.Apply(terms));
            shaper.After();
        }

        public void DelegateValue(string terms)
        {
            IShaper shaper = _a;
            Func<string> run;
            shaper.Before();
            (shaper, run) = (_b, delegate { return shaper.Apply(terms); });
            shaper.After();
        }

        public void KeyRead(string terms)
        {
            var cache = new Dictionary<IShaper, string>();
            IShaper shaper = _a;
            int count;
            (cache[shaper], count) = (terms, 1);
            shaper.After();
        }

        public void NestedKeyRead(string terms, bool flag)
        {
            var cache = new Dictionary<IShaper, string>();
            IShaper shaper = _a;
            int count;
            ((cache[shaper], flag), count) = ((terms, true), 1);
            shaper.After();
        }

        public void ArgumentRead(string terms)
        {
            IShaper shaper = _a;
            int count;
            (Slot(shaper), count) = (terms, 1);
            shaper.After();
        }

        public void GenericArgumentRead(string terms)
        {
            IShaper shaper = _a;
            int count;
            (Slot<IShaper>(shaper), count) = (terms, 1);
            shaper.After();
        }

        public void MemberTarget(Holder holder)
        {
            IShaper shaper = _a;
            int count;
            (holder.Shaper, count) = (_b, 1);
            shaper.After();
        }

        public void VerbatimTarget(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            (@shaper, terms) = (_b, terms);
            shaper.After();
        }

        public void NestedVerbatimTarget(string terms, bool flag)
        {
            IShaper shaper = _a;
            shaper.Before();
            ((flag, @shaper), terms) = ((true, _b), terms);
            shaper.After();
        }

        public void NullForgivingTarget(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            (shaper!, terms) = (_b, terms);
            shaper.After();
        }

        public void ParenthesisedNullForgivingTarget(string terms, bool flag)
        {
            IShaper shaper = _a;
            shaper.Before();
            ((shaper!), flag) = (_b, true);
            shaper.After();
        }

        public void NullForgivingMemberTarget(Holder holder)
        {
            IShaper shaper = _a;
            int count;
            (shaper!.Name, count) = ("x", 1);
            shaper.After();
        }

        public void WriteInsideIndex(string terms)
        {
            var cache = new Dictionary<IShaper, string>();
            IShaper shaper = _a;
            int count;
            shaper.Before();
            (cache[(shaper) = _b], count) = (terms, 1);
            shaper.After();
        }

        public void CallInsideIndexOfValue(string terms)
        {
            IShaper shaper = _a;
            var cache = new Dictionary<string, string>();
            (cache[terms], shaper) = (shaper.Apply(terms), _b);
            shaper.After();
        }

        public void ByReferenceArgument(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            Update(ref shaper, shaper.Apply(terms));
            shaper.After();
        }

        public void OutArgument(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            Update(out shaper, shaper.Apply(terms));
            shaper.After();
        }

        public void InitializerMember(string terms)
        {
            IShaper shaper = _a;
            var options = new Options { shaper = _b, Name = terms };
            shaper.After();
        }

        public void AnonymousMember(string terms)
        {
            IShaper shaper = _a;
            var pair = new { shaper = _b };
            shaper.After();
        }

        public void InitializerBeforeFirstAssignment(string terms)
        {
            IShaper shaper;
            var options = new Options { shaper = _b };
            shaper = _a;
            shaper.After();
        }

        public void BlockWrite(bool flag)
        {
            IShaper shaper = _a;
            shaper.Before();
            if (flag) { shaper = _b; }
            shaper.After();
        }

        public void ArgumentWrite(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            Use(shaper = _b, 3);
            shaper.After();
        }

        public void ArrayInitializerWrite(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            var steps = new IShaper[] { shaper = _b };
            shaper.After();
        }

        public void ShorthandArrayWrite(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            IShaper[] steps = { shaper = _b };
            shaper.After();
        }

        public void ImplicitArrayWrite(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            var steps = new[] { shaper = _b };
            shaper.After();
        }

        public void ByReferenceDeferred(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            Update(ref shaper, () => shaper.Apply(terms));
            shaper.After();
        }

        public void ReferenceDeclarationList(string terms)
        {
            IShaper shaper = _a;
            IShaper other = _b;
            shaper.Before();
            ref IShaper first = ref shaper, second = ref other;
            first = _b;
            shaper.After();
        }

        public void QueryValue(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            (shaper, query) = (_b, from term in terms select shaper.Apply(term));
            shaper.After();
        }

        public void PlainQueryValue(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            shaper = Wrap(from term in terms select shaper.Apply(term));
            shaper.After();
        }

        public void LambdaInArrayWrite(string terms)
        {
            IShaper shaper = _a;
            shaper.Before();
            var steps = new Action[] { () => shaper = _b };
            steps[0]();
            shaper.After();
        }
    }
}
`;

test('Closed interface tracing AC-4: a write takes effect after the value it assigns, and a name that only a target reads is no write', (t) => {
  const dir = repo(t, { 'Pipelines/Ordering.cs': SHAPER_ORDER });
  const facts = extractRepoFacts(dir, 'api');
  const method = (name) => lineOf(SHAPER_ORDER, `public void ${name}(`);
  const within = (name, call) => lineOf(SHAPER_ORDER, `shaper.${call}(`, method(name));
  const site = (name, call) => `${name}: _a.${call} @${within(name, call)}`;
  assert.deepEqual(callSites(facts, 'Ordering'), [
    site('TupleValueCalls', 'Before'),
    site('TupleValueCalls', 'Apply'),
    site('PlainValueCalls', 'Before'),
    site('PlainValueCalls', 'Apply'),
    site('VerbatimValueCalls', 'Before'),
    site('VerbatimValueCalls', 'Apply'),
    site('CompoundValueCalls', 'Before'),
    site('CompoundValueCalls', 'Apply'),
    site('LambdaValue', 'Before'),
    site('DelegateValue', 'Before'),
    site('KeyRead', 'After'),
    site('NestedKeyRead', 'After'),
    site('ArgumentRead', 'After'),
    site('GenericArgumentRead', 'After'),
    site('MemberTarget', 'After'),
    site('VerbatimTarget', 'Before'),
    site('NestedVerbatimTarget', 'Before'),
    site('NullForgivingTarget', 'Before'),
    site('ParenthesisedNullForgivingTarget', 'Before'),
    site('NullForgivingMemberTarget', 'After'),
    site('WriteInsideIndex', 'Before'),
    site('CallInsideIndexOfValue', 'Apply'),
    site('ByReferenceArgument', 'Before'),
    site('ByReferenceArgument', 'Apply'),
    site('OutArgument', 'Before'),
    site('OutArgument', 'Apply'),
    site('InitializerMember', 'After'),
    site('AnonymousMember', 'After'),
    site('InitializerBeforeFirstAssignment', 'After'),
    site('BlockWrite', 'Before'),
    site('ArgumentWrite', 'Before'),
    site('LambdaInArrayWrite', 'Before'),
    site('ArrayInitializerWrite', 'Before'),
    site('ShorthandArrayWrite', 'Before'),
    site('ImplicitArrayWrite', 'Before'),
    site('ByReferenceDeferred', 'Before'),
    site('ReferenceDeclarationList', 'Before'),
    site('QueryValue', 'Before'),
    site('PlainQueryValue', 'Before'),
  ].sort());
});

test('Closed interface tracing AC-4: a route follows the shaper that a replacing statement still calls and not one that a later call replaced', (t) => {
  const original = `var shaper = context.Enhanced ? (IQueryShaper)_enhancedShaper : _legacyShaper;
            return shaper.Apply(context.Terms, query);`;
  const first = `IQueryShaper shaper;
            shaper = _enhancedShaper;
            `;
  const both = ['GET api/v1/search', 'GET api/v2/search'];
  const rows = [
    { name: 'no replacement', body: 'return shaper.Apply(context.Terms, query);', enhanced: both },
    {
      name: 'a tuple that replaces the shaper',
      body: `string terms;
            (shaper, terms) = (_legacyShaper, context.Terms);
            return shaper.Apply(terms, query);`,
      enhanced: [],
    },
    {
      name: 'a verbatim name in the tuple target',
      body: `string terms;
            (@shaper, terms) = (_legacyShaper, context.Terms);
            return shaper.Apply(terms, query);`,
      enhanced: [],
    },
    {
      name: 'a call on the old shaper in the tuple value',
      body: `ChartResult result;
            (shaper, result) = (_legacyShaper, shaper.Apply(context.Terms, query));
            return result;`,
      enhanced: both,
    },
    {
      name: 'the shaper as a dictionary key in the tuple target',
      body: `var termsByShaper = new System.Collections.Generic.Dictionary<IQueryShaper, string>();
            (termsByShaper[shaper], context.Enhanced) = (context.Terms, false);
            return shaper.Apply(termsByShaper[shaper], query);`,
      enhanced: both,
    },
    {
      name: 'a call inside a lambda that the tuple value holds',
      body: `System.Func<ChartResult> run;
            (shaper, run) = (_legacyShaper, () => shaper.Apply(context.Terms, query));
            return run();`,
      enhanced: [],
    },
    {
      name: 'a plain write whose value calls the old shaper',
      body: `shaper = shaper.Apply(context.Terms, query) != null ? _legacyShaper : _legacyShaper;
            return shaper.Apply(context.Terms, query);`,
      enhanced: both,
    },
  ];
  for (const { name, body, enhanced } of rows) {
    const dir = copyFixture(t, 'lighthouse-lookup');
    const path = join(dir, 'backend', 'src', 'Pipelines', 'RelevancePipeline.cs');
    const source = readFileSync(path, 'utf8');
    assert.ok(source.includes(original), 'the corpus pipeline keeps the lines this test replaces');
    writeFileSync(path, source.replace(original, first + body));
    for (const verb of ['extract', 'join']) {
      const result = runCli([verb, '--config', 'lighthouse.config.json'], { cwd: dir });
      assert.equal(result.status, 0, result.stderr);
    }
    const routesOfSymbol = (symbol) => {
      const result = runCli(['routes-of', symbol, '--symbol', '--config', 'lighthouse.config.json', '--json'], { cwd: dir });
      return (JSON.parse(result.stdout).routes || []).map((route) => route.key).sort();
    };
    assert.deepEqual(routesOfSymbol('EnhancedQueryShaper.Apply'), enhanced, `${name}: routes of the enhanced shaper`);
    assert.deepEqual(routesOfSymbol('RelevancePipeline.ApplyChartTerms'), both, `${name}: the pipeline keeps both routes`);
  }
});

test('Closed interface tracing AC-5: both routes reach the handler, the service, the pipeline and both shapers', (t) => {
  const dir = copyFixture(t, 'lighthouse-lookup');
  for (const verb of ['extract', 'join']) {
    const result = runCli([verb, '--config', 'lighthouse.config.json'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
  }
  const both = ['GET api/v1/search', 'GET api/v2/search'];
  const symbols = [
    'ChartHandler.HandleAsync',
    'ChartService.Search',
    'RelevancePipeline.ApplyChartTerms',
    'EnhancedQueryShaper.Apply',
    'LegacyQueryShaper.Apply',
  ];
  const lighthouse = (symbol) => {
    const result = runCli(['routes-of', symbol, '--symbol', '--config', 'lighthouse.config.json', '--json'], { cwd: dir });
    const body = JSON.parse(result.stdout);
    for (const route of body.routes || []) assert.ok(route.witness.hops.length >= 2, `${symbol}: ${route.key} has a witness`);
    return (body.routes || []).map((route) => route.key).sort();
  };
  for (const symbol of symbols) assert.deepEqual(lighthouse(symbol), both, symbol);
  assert.deepEqual(lighthouse('BuoyHandler.HandleAsync'), [], 'a handler of another request type is not on the path');
});

test('Closed interface tracing AC-6: no match, a guess or an old fact adds no target, and the older paths hold', (t) => {
  const unknown = build(t, {
    'Models.cs': MODELS,
    'Controllers/ChartsController.cs': controller(CLOSED),
    'Handlers/Buoy.cs': handler('BuoyHandler', 'IRequestHandler<BuoyQuery, ChartResult>'),
    'Handlers/Swapped.cs': handler('SwappedHandler', 'IRequestHandler<ChartResult, ChartQuery>'),
    'Handlers/Open.cs': handler('OpenHandler<TResult>', 'IRequestHandler<ChartQuery, TResult>'),
    'Startup.cs': startup(
      'services.AddScoped<IRequestHandler<BuoyQuery, ChartResult>, BuoyHandler>();',
      'services.AddScoped<IRequestHandler<ChartQuery, ChartResult>, >();',
      'services.AddScoped<IRequestHandler<ChartQuery, ChartResult, Extra>, BuoyHandler>();',
      'services.AddScoped<IRequestHandler<ChartQuery, ChartResult, BuoyHandler>();',
      '// services.AddScoped<IRequestHandler<ChartQuery, ChartResult>, CommentHandler>();',
      'var text = "services.AddScoped<IRequestHandler<ChartQuery, ChartResult>, TextHandler>()";',
    ),
  });
  const walked = traceOf(unknown);
  assert.deepEqual(unresolvedRefs(walked), [CLOSED]);
  assert.deepEqual(refsVia(walked, 'interface_fanout'), []);
  assert.deepEqual(refsVia(walked, 'di'), []);
  assert.ok(walked.status.frontier.some((entry) => entry.reason === 'unresolved-target' && entry.target === CLOSED));
  assert.deepEqual(routesOf(unknown, 'BuoyHandler.HandleAsync'), []);
  assert.deepEqual(
    readFacts(unknown)
      .filter((fact) => fact.type === 'iface_impl' && fact.class === 'OpenHandler')
      .map((fact) => fact.iface),
    ['IRequestHandler'],
    'an open declaration keeps its plain fact and states no closed one',
  );

  const guess = `namespace Lighthouse.Api.Pipelines
{
    public class Router
    {
        private readonly ShaperA _a;
        private readonly ShaperB _b;

        public void Unknown(bool flag)
        {
            var shaper = flag ? _a : Make();
            shaper.Run();
        }

        public void Coalesce()
        {
            var shaper = _a ?? _b;
            shaper.Run();
        }

        public void Nested(bool first, bool second)
        {
            var shaper = first ? _a : second ? _b : _a;
            shaper.Run();
        }

        public void Quoted()
        {
            // var shaper = _a; shaper.Run();
            var text = "var shaper = _b; shaper.Run();";
            text.Run();
        }
    }
}
`;
  const guessed = extractRepoFacts(repo(t, { 'Pipelines/Router.cs': guess }), 'api');
  assert.deepEqual(callSites(guessed, 'Router'), [], 'a local that the reader cannot parse adds no call');

  const legacy = build(t, {
    'Models.cs': MODELS,
    'Controllers/ChartsController.cs': controller(CLOSED),
    'Handlers/Fresh.cs': handler('FreshHandler'),
    'Handlers/Old.cs': handler('OldHandler', 'IRequestHandler<BuoyQuery, ChartResult>'),
  });
  const facts = readFacts(legacy);
  const staged = facts.filter((fact) => !(fact.type === 'iface_impl' && fact.class === 'OldHandler' && fact.iface.includes('<')));
  writeFacts(legacy, [...staged, { type: 'iface_impl', file: 'src/Handlers/Old.cs', line: 5, class: 'OldHandler', iface: 'IRequestHandler' }]);
  assert.deepEqual(refsVia(traceOf(legacy), 'interface_fanout'), ['FreshHandler'], 'a bare fact is no evidence of a closed construction');
  writeFacts(legacy, facts.map((fact) => (fact.type === 'iface_impl' && fact.iface.includes('<') ? { ...fact, iface: 'IRequestHandler' } : fact)));
  assert.deepEqual(unresolvedRefs(traceOf(legacy)), [CLOSED], 'a fact set of bare declarations resolves nothing');

  const plain = build(t, {
    'Models.cs': MODELS,
    'Controllers/ChartsController.cs': controller('IChartHandler', { call: 'Run' }),
    'Handlers/Plain.cs': handler('PlainHandler', 'IChartHandler'),
    'Startup.cs': startup('services.AddScoped<IChartHandler, PlainHandler>();'),
  });
  assert.deepEqual(refsVia(traceOf(plain), 'di'), ['PlainHandler']);

  const collection = build(t, {
    'Models.cs': MODELS,
    'Controllers/ChartsController.cs': controller('IEnumerable<IChartStep>', { call: 'Run' }).replace(
      'var result = await _handler.Run(query);',
      'foreach (var step in _handler) { step.Run(query); } var result = 1;',
    ),
    'Steps/Steps.cs': `namespace Lighthouse.Api.Steps
{
    public interface IChartStep { void Run(ChartQuery query); }
    public class FirstStep : IChartStep { public void Run(ChartQuery query) { } }
    public class SecondStep : IChartStep { public void Run(ChartQuery query) { } }
}
`,
  });
  assert.deepEqual(refsVia(traceOf(collection), 'interface_fanout'), ['FirstStep', 'SecondStep']);

  const mediated = build(t, {
    'Models.cs': MODELS,
    'Controllers/ChartsController.cs': controller('IMediator', { call: 'Send' }).replace('_handler.Send(query)', '_handler.Send(new ChartQuery())'),
    'Handlers/Chart.cs': handler('ChartHandler'),
  });
  const sent = traceOf(mediated);
  assert.deepEqual(refsVia(sent, 'di'), ['ChartHandler']);
  assert.deepEqual(refsVia(sent, 'interface_fanout'), []);
  assert.deepEqual(routesOf(mediated, 'ChartHandler.HandleAsync'), [ROUTE]);
});

function frontierReasons(body) {
  return body.status.frontier.map((entry) => entry.reason).sort();
}

test('Closed interface tracing AC-6: a qualified closed interface with no match is unresolved, as its plain spelling is', (t) => {
  const QUALIFIED = 'Lighthouse.Api.Handlers.IRequestHandler<ChartQuery, object>';
  const PLAIN = 'IRequestHandler<ChartQuery, object>';
  const files = (type) => ({
    'Models.cs': MODELS,
    'Controllers/ChartsController.cs': controller(type),
    'Handlers/Chart.cs': handler('ChartHandler'),
    'Handlers/Buoy.cs': handler('BuoyHandler', 'IRequestHandler<BuoyQuery, object>'),
  });
  const plain = traceOf(build(t, files(PLAIN)));
  const qualified = traceOf(build(t, files(QUALIFIED)));
  assert.deepEqual(unresolvedRefs(plain), [PLAIN]);
  assert.deepEqual(unresolvedRefs(qualified), [QUALIFIED]);
  for (const [body, type] of [[plain, PLAIN], [qualified, QUALIFIED]]) {
    assert.ok(body.status.frontier.some((entry) => entry.reason === 'unresolved-target' && entry.target === type), type);
    assert.ok(!body.status.frontier.some((entry) => entry.reason === 'provider-unavailable'), `${type} reports no method target`);
    assert.ok(!body.nodes.some((node) => node.kind === 'method' && node.ref === `${type}.HandleAsync`), `${type} makes no method node`);
    assert.deepEqual(refsVia(body, 'interface_fanout'), []);
  }
  assert.deepEqual(frontierReasons(qualified), frontierReasons(plain), 'the qualifier changes no stop');

  const none = build(t, { 'Models.cs': MODELS, 'Controllers/ChartsController.cs': controller(QUALIFIED) });
  assert.deepEqual(unresolvedRefs(traceOf(none)), [QUALIFIED], 'no declaration at all');

  const exact = build(t, {
    ...files(QUALIFIED),
    'Handlers/Object.cs': handler('ObjectHandler', 'Lighthouse.Api.Handlers.IRequestHandler<ChartQuery, object>'),
  });
  const matched = traceOf(exact);
  assert.deepEqual(refsVia(matched, 'interface_fanout'), ['ObjectHandler'], 'an exact qualified declaration still matches');
  assert.deepEqual(unresolvedRefs(matched), []);

  for (const [name, type] of [['plain', 'Repository<ChartQuery>'], ['qualified', 'Lighthouse.Data.Repository<ChartQuery>']]) {
    const dir = build(t, {
      'Models.cs': MODELS,
      'Controllers/ChartsController.cs': controller(type),
      'Data/Repository.cs': 'namespace Lighthouse.Data { public class Repository<T> { public T HandleAsync(T query) { return query; } } }\n',
    });
    const walked = traceOf(dir);
    assert.deepEqual(unresolvedRefs(walked), [], `${name} generic class is no unresolved interface`);
    assert.ok(!walked.status.frontier.some((entry) => entry.reason === 'unresolved-target'), `${name} generic class keeps its path`);
  }
});
