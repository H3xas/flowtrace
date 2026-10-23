/**
 * A constructor dependency whose type is a closed generic interface reaches its implementations
 * through an explicit registration or through the classes that declare the interface.
 *
 * Most cases build a small backend in a temporary directory and run the CLI over it. The
 * `lighthouse-lookup` corpus holds the route path end to end. Its call through a local that a
 * conditional picks from two fields stays in it as a control: the extractor reads no call
 * through a field-backed local, so that call must add no fact.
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

test('Closed interface tracing AC-5: both routes reach the handler, the service and the pipeline, and a call through a field-backed local adds nothing', (t) => {
  const dir = copyFixture(t, 'lighthouse-lookup');
  for (const verb of ['extract', 'join']) {
    const result = runCli([verb, '--config', 'lighthouse.config.json'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
  }
  const both = ['GET api/v1/search', 'GET api/v2/search'];
  const lighthouse = (symbol) => {
    const result = runCli(['routes-of', symbol, '--symbol', '--config', 'lighthouse.config.json', '--json'], { cwd: dir });
    assert.equal(result.status, 0, `${symbol}: ${result.stderr}`);
    const body = JSON.parse(result.stdout);
    assert.ok(Array.isArray(body.routes), `${symbol}: the answer lists its routes`);
    for (const route of body.routes) assert.ok(route.witness.hops.length >= 2, `${symbol}: ${route.key} has a witness`);
    return body.routes.map((route) => route.key).sort();
  };
  for (const symbol of ['ChartHandler.HandleAsync', 'ChartService.Search', 'RelevancePipeline.ApplyChartTerms']) {
    assert.deepEqual(lighthouse(symbol), both, symbol);
  }
  assert.deepEqual(lighthouse('BuoyHandler.HandleAsync'), [], 'a handler of another request type is not on the path');

  const source = readFileSync(join(dir, 'backend/src/Pipelines/RelevancePipeline.cs'), 'utf8');
  assert.match(source, /var shaper = context\.Enhanced \? \(IQueryShaper\)_enhancedShaper : _legacyShaper;/, 'the fixture keeps its field-backed ternary');
  const site = lineOf(source, 'shaper.Apply(');
  const calls = readFacts(dir).filter((fact) => fact.type === 'method_call' && fact.class === 'RelevancePipeline');
  assert.deepEqual(
    calls.filter((fact) => fact.line === site || fact.calledMethod === 'Apply'),
    [],
    'the call through the ternary local gives no call fact',
  );
  assert.deepEqual(lighthouse('EnhancedQueryShaper.Apply'), [], 'the enhanced shaper is not reached through the local');
  assert.deepEqual(lighthouse('LegacyQueryShaper.Apply'), [], 'the legacy shaper is not reached through the local');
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
