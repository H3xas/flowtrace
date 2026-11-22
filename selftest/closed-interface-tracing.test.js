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

function member(signature, ...lines) {
  return [`        public ${signature}`, '        {', ...lines.map((line) => (line === '' ? '' : `            ${line}`)), '        }'].join('\n');
}

function pipeline(name, fields, ...members) {
  const [first, second] = fields;
  const [firstParameter, secondParameter] = fields.map((field) => field.replace(/^_/, ''));
  return `namespace Lighthouse.Api.Pipelines
{
    public class ${name}
    {
        private readonly ShaperA ${first};
        private readonly ShaperB ${second};

        public ${name}(ShaperA ${firstParameter}, ShaperB ${secondParameter})
        {
            ${first} = ${firstParameter};
            ${second} = ${secondParameter};
        }

${members.join('\n\n')}
    }
}
`;
}

/** The call facts a source should give one class, as `callSites` prints them, sorted. */
function expectedSites(source, entries) {
  return entries
    .map(([method, needle, field, called, offset = 0]) => {
      const start = lineOf(source, ` ${method}(`);
      return `${method}: ${field}.${called} @${lineOf(source, needle, start) + offset}`;
    })
    .sort();
}

function pairOf(entries) {
  return entries.flatMap(([method, needle, fields, called, offset]) => fields.map((field) => [method, needle, field, called, offset]));
}

const AB = ['_a', '_b'];
const SUPPORTED = pipeline(
  'Router',
  AB,
  member('void Direct()', 'var shaper = _a;', 'shaper.Run();'),
  member('void Cast()', 'var shaper = (IShaper)_a;', 'shaper.Run();'),
  member('void Qualified()', 'var shaper = this._a;', 'shaper.Run();'),
  member('void Typed(bool flag)', 'IShaper shaper = flag ? _a : (IShaper)_b;', 'shaper.Run();'),
  member('void Ternary(bool flag)', 'var shaper = flag ? (IShaper)_a : _b;', 'shaper.Run();'),
  member('void SameField(bool flag)', 'var shaper = flag ? _a : _a;', 'shaper.Run();'),
  member('void Conditional(bool flag)', 'var shaper = flag ? (IShaper)_a : _b;', 'shaper?.Run();'),
  member('void NullForgiving()', 'var shaper = _a;', 'shaper!.Run();'),
  member('void Generic()', 'var shaper = _a;', 'shaper.Run<List<string>>();', 'shaper?.Map<Dictionary<string, List<int[]>>, int?>();'),
  member('void LineBreak()', 'var shaper = _a;', 'shaper', '    ?.Run();'),
  member('void VerbatimDeclaration()', 'var @shaper = _a;', '@shaper.Run();'),
  member('void VerbatimUse()', 'var shaper = _a;', '@shaper.Run();'),
  member('void Repeated()', 'var shaper = _a;', 'shaper.Before();', 'shaper.After();'),
  member('string Chained(string terms)', 'var shaper = _a;', 'return shaper.Apply(terms).Trim();'),
  member('async Task Awaited()', 'var shaper = _a;', 'await shaper.RunAsync();'),
  member('void InsideLoop()', 'var shaper = _a;', 'foreach (var item in Items())', '{', '    shaper.Run();', '}'),
  member('void InsideTry()', 'var shaper = _a;', 'try', '{', '    shaper.Run();', '}', 'finally', '{', '    shaper.Stop();', '}'),
  member('void InsideLambda()', 'var shaper = _a;', 'Func<int> count = () => shaper.Count();'),
  member('void AfterBlock(bool flag)', 'var shaper = _a;', 'if (flag)', '{', '    Work();', '}', 'shaper.Run();'),
  member('void Remarks()', '// shaper = _b, and a na\u00efve note', 'var note = "shaper = _b, and a \u00e9 note";', 'var shaper = _a;', 'shaper.Run();'),
  member('void TwoLocals(bool flag)', 'var first = _a;', 'var second = flag ? _a : _b;', 'first.One();', 'second.Two();'),
);

test('Closed interface tracing AC-7: supported receivers emit field call facts', (t) => {
  const dir = repo(t, { 'Pipelines/Router.cs': SUPPORTED });
  const facts = extractRepoFacts(dir, 'api');
  const a = ['_a'];
  assert.deepEqual(
    callSites(facts, 'Router'),
    expectedSites(
      SUPPORTED,
      pairOf([
        ['Direct', 'shaper.Run()', a, 'Run'],
        ['Cast', 'shaper.Run()', a, 'Run'],
        ['Qualified', 'shaper.Run()', a, 'Run'],
        ['Typed', 'shaper.Run()', AB, 'Run'],
        ['Ternary', 'shaper.Run()', AB, 'Run'],
        ['SameField', 'shaper.Run()', a, 'Run'],
        ['Conditional', 'shaper?.Run()', AB, 'Run'],
        ['NullForgiving', 'shaper!.Run()', a, 'Run'],
        ['Generic', 'shaper.Run<', a, 'Run'],
        ['Generic', 'shaper?.Map<', a, 'Map'],
        ['LineBreak', '?.Run()', a, 'Run', -1],
        ['VerbatimDeclaration', 'shaper.Run()', a, 'Run'],
        ['VerbatimUse', 'shaper.Run()', a, 'Run'],
        ['Repeated', 'shaper.Before()', a, 'Before'],
        ['Repeated', 'shaper.After()', a, 'After'],
        ['Chained', 'shaper.Apply(', a, 'Apply'],
        ['Awaited', 'shaper.RunAsync()', a, 'RunAsync'],
        ['InsideLoop', 'shaper.Run()', a, 'Run'],
        ['InsideTry', 'shaper.Run()', a, 'Run'],
        ['InsideTry', 'shaper.Stop()', a, 'Stop'],
        ['InsideLambda', 'shaper.Count()', a, 'Count'],
        ['AfterBlock', 'shaper.Run()', a, 'Run'],
        ['Remarks', 'shaper.Run()', a, 'Run'],
        ['TwoLocals', 'first.One()', a, 'One'],
        ['TwoLocals', 'second.Two()', AB, 'Two'],
      ]),
    ),
  );

  const crlf = repo(t, { 'Pipelines/Router.cs': SUPPORTED.replace(/\n/g, '\r\n') });
  assert.deepEqual(callSites(extractRepoFacts(crlf, 'api'), 'Router'), callSites(facts, 'Router'), 'line endings change no fact');
});

const REJECTED = pipeline(
  'Router',
  AB,
  member('void SplitInitialization()', 'IShaper shaper;', 'shaper = _a;', 'shaper.Run();'),
  member('void SplitInitializationInBlock(bool flag)', 'IShaper shaper;', 'if (flag)', '{', '    shaper = _a;', '    shaper.Run();', '}'),
  member('void ValueRead()', 'var shaper = _a;', 'var copy = shaper;', 'copy.Run();'),
  member('void ValueReturned()', 'var shaper = _a;', 'Use(shaper);', 'shaper.Run();'),
  member('void NullCheck()', 'var shaper = _a;', 'if (shaper != null)', '{', '    shaper.Run();', '}'),
  member('void NullPattern()', 'var shaper = _a;', 'if (shaper is null)', '{', '    return;', '}', 'shaper.Run();'),
  member('void AsArgument()', 'var shaper = _a;', 'shaper.Run(shaper);'),
  member('void MemberRead()', 'var shaper = _a;', 'var name = shaper.Name.Trim();', 'shaper.Run();'),
  member('void MethodGroup()', 'var shaper = _a;', 'var run = shaper.Run;', 'shaper.Stop();'),
  member('void ParenthesisedReceiver()', 'var shaper = _a;', '(shaper).Run();'),
  member('void InsideBlock(bool flag)', 'var shaper = _a;', 'if (flag)', '{', '    shaper.Run();', '}'),
  member('void InsideElse(bool flag)', 'var shaper = _a;', 'if (flag)', '{', '    Work();', '}', 'else', '{', '    shaper.Run();', '}'),
  member('void DeclaredInBlock(bool flag)', 'if (flag)', '{', '    var shaper = _a;', '    shaper.Run();', '}'),
  member('void InsideCase(int mode)', 'var shaper = _a;', 'switch (mode)', '{', '    case 1:', '        shaper.Run();', '        break;', '}'),
  member('void InsideSwitchExpression(int mode)', 'var shaper = _a;', 'var size = mode switch { 1 => shaper.Count(), _ => 0 };'),
  member('void InsideTernary(bool flag)', 'var shaper = _a;', 'var size = flag ? shaper.One() : shaper.Two();'),
  member('void InsideShortCircuit(bool flag)', 'var shaper = _a;', 'var ready = flag && shaper.Ready();'),
  member('void InsideCoalesce(string text)', 'var shaper = _a;', 'var size = text ?? shaper.Name();'),
  member('void InsideConditionalAccess(Options options)', 'var shaper = _a;', 'options?.Apply(shaper.Run());'),
  '        public void NoControlEvidence() => Run(() => { var shaper = _a; shaper.Apply(); });',
  member('void GuardCondition()', 'var shaper = _a;', 'if (shaper.Ready())', '{', '    Work();', '}'),
  member('void LoopCondition()', 'var shaper = _a;', 'while (shaper.More())', '{', '    Work();', '}'),
  member('void SiblingDeclarations(bool flag)', 'if (flag)', '{', '    var shaper = _a;', '    shaper.One();', '}', 'else', '{', '    var shaper = _b;', '    shaper.Two();', '}'),
  member('void ForeachRedeclaration(bool flag)', 'if (flag)', '{', '    var shaper = _a;', '    shaper.One();', '}', 'foreach (var shaper in Shapers())', '{', '    shaper.Two();', '}'),
  member('void CallOutsideScope(bool flag)', 'if (flag)', '{', '    var shaper = _a;', '    shaper.One();', '}', 'shaper.Two();'),
  member('void CallBeforeScope(bool flag)', 'if (flag)', '{', '    shaper.One();', '}', 'else', '{', '    var shaper = _a;', '    shaper.Two();', '}'),
  member('void Reassigned()', 'var shaper = _a;', 'shaper.Before();', 'shaper = _b;', 'shaper.After();'),
  member('void ReassignedInBlock(bool flag)', 'var shaper = _a;', 'shaper.Early();', 'if (flag)', '{', '    shaper = _b;', '}', 'shaper.Late();'),
  member('void LoopWrite()', 'var shaper = _a;', 'for (var at = 0; at < 3; at += 1)', '{', '    shaper.Spin();', '    shaper = _b;', '}'),
  member('void Compound()', 'var shaper = _a;', 'shaper ??= _b;', 'shaper.Run();'),
  member('void Increment()', 'var shaper = _a;', 'shaper++;', 'shaper.Run();'),
  member('void VerbatimWrite()', 'var shaper = _a;', 'shaper.Before();', '@shaper = _b;', 'shaper.After();'),
  member('void Deconstruction(string terms)', 'var shaper = _a;', 'shaper.Before();', '(shaper, terms) = (_b, terms);', 'shaper.After();'),
  member('void DeconstructionVerbatim(string terms)', 'var shaper = _a;', '(@shaper, terms) = (_b, terms);', 'shaper.After();'),
  member('void DeconstructionNullForgiving(string terms)', 'var shaper = _a;', '(shaper!, terms) = (_b, terms);', 'shaper.After();'),
  member('void DeconstructionNested(string terms)', 'var shaper = _a;', '((shaper, terms), var count) = ((_b, terms), 1);', 'shaper.After();'),
  member('void OutArgument()', 'var shaper = _a;', 'Fill(out shaper);', 'shaper.Run();'),
  member('void OutVerbatim()', 'var shaper = _a;', 'Fill(out @shaper);', 'shaper.Run();'),
  member('void RefArgument()', 'var shaper = _a;', 'Update(ref shaper, 3);', 'shaper.Run();'),
  member('void RefAlias()', 'var shaper = _a;', 'ref var alias = ref shaper;', 'alias = _b;', 'shaper.Run();'),
  member('void ConditionalRefAlias(bool flag)', 'var shaper = _a;', 'ref var alias = ref (flag ? ref shaper : ref other);', 'alias = _b;', 'shaper.Run();'),
  member('void LocalFunctionWrite()', 'var shaper = _a;', 'void Swap()', '{', '    shaper = _b;', '}', 'Swap();', 'shaper.Run();'),
  member('void LambdaWrite()', 'var shaper = _a;', 'Action swap = () => shaper = _b;', 'swap();', 'shaper.Run();'),
  member('void LambdaParameter()', 'var shaper = _a;', 'Func<IShaper, int> size = shaper => shaper.Count();', 'shaper.Run();'),
  member('void InterpolatedWrite()', 'var shaper = _a;', 'var text = $"{(shaper = _b)}";', 'shaper.Run();'),
  member('void InterpolatedRead()', 'var shaper = _a;', 'var text = $"{shaper}";', 'shaper.Run();'),
  member('void VerbatimInterpolatedWrite()', 'var shaper = _a;', 'var text = $@"{(shaper = _b)}";', 'shaper.Run();'),
  member('void RawString()', 'var shaper = _a;', 'var text = """', '    shaper = _b;', '    """;', 'shaper.Run();'),
  member('void NonAsciiPrefix()', 'var shaper = _a;', '\u00e9shaper.Run();'),
  member('void EscapedName()', 'var shaper = _a;', 'sh\\u0061per = _b;', 'shaper.Run();'),
  member('void NestedInitializer()', 'var shaper = _a;', 'var options = new Options { Inner = { shaper = _b } };', 'shaper.Run();'),
  member('void InitializerMember()', 'var shaper = _a;', 'var options = new Options { shaper = _b };', 'shaper.Run();'),
  member('void MemberNamedAsLocal()', 'var shaper = _a;', 'other.shaper.Run();', 'shaper.Run();'),
  member('void UnknownInitializer()', 'var shaper = Create();', 'shaper.Run();'),
  member('void Coalesced()', 'var shaper = _a ?? _b;', 'shaper.Run();'),
  member('void UnknownArm(bool flag)', 'var shaper = flag ? _a : Create();', 'shaper.Run();'),
  member('void NestedConditional(bool flag)', 'var shaper = flag ? _a : flag ? _b : _a;', 'shaper.Run();'),
  member('void Mixed()', 'var rejected = _a;', 'Use(rejected);', 'rejected.Run();', 'var kept = _b;', 'kept.Keep();'),
);

const REGISTERED = pipeline(
  'Registrar',
  AB,
  member('void WriteInRoute(WebApplication app)', 'var shaper = _a;', 'app.MapGet("/x", () => { shaper = _b; });', 'shaper.Run();'),
  member('void CallInRoute(WebApplication app)', 'var shaper = _a;', 'app.MapGet("/x", () => { shaper.Run(); });', 'shaper.Stop();'),
  member('void OwnLocal(WebApplication app)', 'app.MapGet("/x", () => { var shaper = _a; shaper.Apply(); });'),
);

test('Closed interface tracing AC-7: other local uses emit no field call facts', (t) => {
  const dir = repo(t, { 'Pipelines/Router.cs': REJECTED, 'Pipelines/Registrar.cs': REGISTERED });
  const facts = extractRepoFacts(dir, 'api');
  assert.deepEqual(
    callSites(facts, 'Router'),
    expectedSites(REJECTED, [['Mixed', 'kept.Keep()', '_b', 'Keep']]),
    'a rejected local gives no fact, even for a call before the offending use, and an unrelated local keeps its fact',
  );
  assert.deepEqual(
    callSites(facts, 'Registrar'),
    [`OwnLocal(GET x): _a.Apply @${lineOf(REGISTERED, 'shaper.Apply()', lineOf(REGISTERED, ' OwnLocal('))}`],
    'a name in a route lambda rejects the local of the method around it, and the lambda keeps a local of its own',
  );
});

const SHADOWED = pipeline(
  'Router',
  AB,
  member('void ParameterHides(IShaper _a)', 'var shaper = _a;', 'shaper.Run();'),
  member('void ParameterHidesOtherName(IShaper _a)', 'var current = _a;', 'current.Run();'),
  member('void LocalHides()', 'IShaper _a = Make();', 'var shaper = _a;', 'shaper.Run();'),
  member('void HiddenArm(IShaper _b, bool flag)', 'var shaper = flag ? _a : _b;', 'shaper.Run();'),
  member('void LambdaParameterHides()', 'Func<IShaper, int> pick = _a => 1;', 'var shaper = _a;', 'shaper.Run();'),
  member('void ForeachHides()', 'foreach (var _a in Shapers())', '{', '    Use(_a);', '}', 'var shaper = _a;', 'shaper.Run();'),
  member('void PatternHides(object o)', 'if (o is IShaper _a)', '{', '    Use(_a);', '}', 'var shaper = _a;', 'shaper.Run();'),
  member('void PropertyPatternHides(object o)', 'if (o is { } _a)', '{', '    Use(_a);', '}', 'var shaper = _a;', 'shaper.Run();'),
  member('void TupleHides()', 'var (_a, count) = Split();', 'var shaper = _a;', 'shaper.Run();'),
  member('void LocalFunctionParameterHides()', 'IShaper Pick(IShaper _a) => _a;', 'var shaper = _a;', 'shaper.Run();'),
  member('void NestedLambdaHides(IShaper _a)', 'Run(() =>', '{', '    var shaper = _a;', '    shaper.Apply();', '});'),
  member('void QualifiedParameter(IShaper _a)', 'var shaper = this._a;', 'shaper.Run();'),
  member('void QualifiedLocal()', 'IShaper _a = Make();', 'var shaper = this._a;', 'shaper.Run();'),
  member('void UnrelatedParameter(IShaper other)', 'var shaper = _a;', 'shaper.Run();'),
  member('void HiddenNameIsAnotherField(IShaper other)', 'var shaper = flag ? _a : _b;', 'shaper.Run();'),
);

const REGISTERED_SHADOW = pipeline(
  'Registrar',
  AB,
  member('void ParameterOfEnclosing(WebApplication app, IShaper _a)', 'app.MapGet("/x", () => { var shaper = _a; shaper.Apply(); });'),
  member('void UntypedLambdaParameter(WebApplication app)', 'app.MapGet("/x", (_a) => { var shaper = _a; shaper.Apply(); });'),
  member('void NoShadow(WebApplication app, IShaper other)', 'app.MapGet("/x", () => { var shaper = _a; shaper.Apply(); });'),
);

test('Closed interface tracing AC-7: shadowed source fields emit no field call facts', (t) => {
  const dir = repo(t, { 'Pipelines/Router.cs': SHADOWED, 'Pipelines/Registrar.cs': REGISTERED_SHADOW });
  const facts = extractRepoFacts(dir, 'api');
  assert.deepEqual(
    callSites(facts, 'Registrar'),
    [`NoShadow(GET x): _a.Apply @${lineOf(REGISTERED_SHADOW, 'shaper.Apply()', lineOf(REGISTERED_SHADOW, ' NoShadow('))}`],
    'a parameter of the method around a route lambda, or a parameter of the lambda, hides the source field',
  );
  const a = ['_a'];
  assert.deepEqual(
    callSites(facts, 'Router'),
    expectedSites(
      SHADOWED,
      pairOf([
        ['QualifiedParameter', 'shaper.Run()', a, 'Run'],
        ['QualifiedLocal', 'shaper.Run()', a, 'Run'],
        ['UnrelatedParameter', 'shaper.Run()', a, 'Run'],
        ['HiddenNameIsAnotherField', 'shaper.Run()', AB, 'Run'],
      ]),
    ),
    'a parameter, a local, a lambda parameter, a pattern or tuple name and a foreach variable hide an unqualified source; this. does not',
  );
});

const READ = 'shaper.Apply(context.Terms, query)';
const REVIEWED = pipeline(
  'Reviewed',
  ['_enhancedShaper', '_legacyShaper'],
  member('ChartResult GenericValue(ChartContext context, ChartQuery query)', 'IQueryShaper shaper = _enhancedShaper;', `shaper = Choose<ChartQuery, ChartResult>(${READ});`, `return ${READ};`),
  member('ChartResult FallbackLambda(ChartContext context, ChartQuery query)', 'IQueryShaper shaper = _enhancedShaper;', `shaper = ChooseWithFallback(() => new ChartResult(), ${READ});`, `return ${READ};`),
  member('ChartResult OutWithLambda(ChartContext context, ChartQuery query)', 'IQueryShaper shaper = _enhancedShaper;', `ReplaceWithWitness(out shaper, () => new ChartResult(), ${READ});`, `return ${READ};`),
  member('ChartResult NestedInitializer(ChartContext context, ChartQuery query)', 'IQueryShaper shaper = _enhancedShaper;', 'var options = new Options { Inner = { shaper = _legacyShaper } };', `return ${READ};`),
  member('ChartResult VerbatimOut(ChartContext context, ChartQuery query)', 'IQueryShaper shaper = _enhancedShaper;', 'Replace(out @shaper);', `return ${READ};`),
  member('ChartResult ReadBeforeReplacement(ChartContext context, ChartQuery query)', 'IQueryShaper shaper = _enhancedShaper;', `var first = ${READ};`, 'shaper = _legacyShaper;', `return ${READ};`),
);

test('Closed interface tracing AC-7: fourth review cases emit no field call facts', (t) => {
  const dir = repo(t, { 'Pipelines/Reviewed.cs': REVIEWED });
  assert.deepEqual(callSites(extractRepoFacts(dir, 'api'), 'Reviewed'), []);
});

test('Closed interface tracing AC-7: routes follow only supported field-backed local calls', (t) => {
  const both = ['GET api/v1/search', 'GET api/v2/search'];
  const original = `var shaper = context.Enhanced ? (IQueryShaper)_enhancedShaper : _legacyShaper;
            return shaper.Apply(context.Terms, query);`;
  const read = READ;
  const customer = (invoked) => `var shaper = context.Enhanced ? (IQueryShaper)_enhancedShaper : _legacyShaper;
            return ${invoked};`;
  const supported = {
    'the customer shape': customer(read),
    'conditional access': customer(read.replace('shaper.', 'shaper?.')),
    'null-forgiving access': customer(read.replace('shaper.', 'shaper!.')),
    'a verbatim receiver': customer(`@${read}`),
    'a typed local and a cast on the second arm': `IQueryShaper shaper = context.Enhanced ? _enhancedShaper : (IQueryShaper)_legacyShaper;
            return ${read};`,
  };
  const lost = {
    'a generic value': `IQueryShaper shaper = _enhancedShaper;
            shaper = Choose<ChartQuery, ChartResult>(${read});
            return ${read};`,
    'a fallback lambda': `IQueryShaper shaper = _enhancedShaper;
            shaper = ChooseWithFallback(() => new ChartResult(), ${read});
            return ${read};`,
    'an out argument after a lambda': `IQueryShaper shaper = _enhancedShaper;
            ReplaceWithWitness(out shaper, () => new ChartResult(), ${read});
            return ${read};`,
    'a nested object initializer': `IQueryShaper shaper = _enhancedShaper;
            var options = new Options { Inner = { shaper = _legacyShaper } };
            return ${read};`,
    'a verbatim out argument': `IQueryShaper shaper = _enhancedShaper;
            Replace(out @shaper);
            return ${read};`,
    'a first assignment': `IQueryShaper shaper;
            shaper = context.Enhanced ? (IQueryShaper)_enhancedShaper : _legacyShaper;
            return ${read};`,
    'a null check': `IQueryShaper shaper = _enhancedShaper;
            if (shaper == null) { return null; }
            return ${read};`,
    'a write in an interpolated string': `IQueryShaper shaper = _enhancedShaper;
            var text = $"{(shaper = _legacyShaper)}";
            return ${read};`,
  };
  const cases = [
    ...Object.entries(supported).map(([name, replacement]) => ({ name, replacement, routes: { enhanced: both, legacy: both } })),
    ...Object.entries(lost).map(([name, replacement]) => ({ name, replacement, routes: { enhanced: [], legacy: [] } })),
  ];
  for (const { name, replacement, routes } of cases) {
    const dir = copyFixture(t, 'lighthouse-lookup');
    const path = join(dir, 'backend', 'src', 'Pipelines', 'RelevancePipeline.cs');
    const source = readFileSync(path, 'utf8');
    assert.ok(source.includes(original), 'the corpus pipeline keeps the lines this test replaces');
    writeFileSync(path, source.replace(original, replacement));
    for (const verb of ['extract', 'join']) {
      const result = runCli([verb, '--config', 'lighthouse.config.json'], { cwd: dir });
      assert.equal(result.status, 0, result.stderr);
    }
    const routesOfSymbol = (symbol) => {
      const result = runCli(['routes-of', symbol, '--symbol', '--config', 'lighthouse.config.json', '--json'], { cwd: dir });
      return (JSON.parse(result.stdout).routes || []).map((route) => route.key).sort();
    };
    assert.deepEqual(routesOfSymbol('EnhancedQueryShaper.Apply'), routes.enhanced, `${name}: the enhanced shaper`);
    assert.deepEqual(routesOfSymbol('LegacyQueryShaper.Apply'), routes.legacy, `${name}: the legacy shaper`);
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
