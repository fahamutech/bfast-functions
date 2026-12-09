import assert from "assert";
import {spawn} from "child_process";
import {createServer} from "http";
import {mkdtempSync, writeFileSync} from "fs";
import {tmpdir} from "os";
import {dirname, join} from "path";
import {fileURLToPath} from "url";
import {EventEmitter} from "events";
import {context, logs, metrics, SpanKind, SpanStatusCode, trace} from "@opentelemetry/api";
import {InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, SamplingDecision} from "@opentelemetry/sdk-trace";
import {InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader, AggregationTemporality} from "@opentelemetry/sdk-metrics";
import {InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor} from "@opentelemetry/sdk-logs";
import {AsyncLocalStorageContextManager} from "@opentelemetry/context-async-hooks";
import {telemetryConfig} from "../src/telemetry/config.mjs";
import {descriptorSettings, httpRule, installConsoleBridge, pathPattern, telemetryState, wrapEventHandler, wrapGuardHandler,
    wrapHttpHandler, wrapJobHandler, SERVER_SPAN} from "../src/telemetry/runtime.mjs";
import {functionCatalogue, startCatalogueSync} from "../src/telemetry/catalogue.mjs";
import {createSampler} from "../src/telemetry/sdk.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

describe('telemetry: configuration', () => {
    it('is off without BFAST_TELEMETRY_URL', () => {
        assert.deepStrictEqual(telemetryConfig({}), {enabled: false});
        assert.deepStrictEqual(telemetryConfig({BFAST_TELEMETRY_URL: '  '}), {enabled: false});
    });
    it('reads the URL, key, service name and rate', () => {
        const c = telemetryConfig({BFAST_TELEMETRY_URL: 'http://telemetry:3000/', BFAST_TELEMETRY_KEY: 'bft_x', PROJECT_ID: 'shop', BFAST_TELEMETRY_SAMPLE_RATE: '7'});
        assert.strictEqual(c.url, 'http://telemetry:3000');
        assert.strictEqual(c.key, 'bft_x');
        assert.strictEqual(c.serviceName, 'shop');
        assert.strictEqual(c.sampleRate, 1, 'the rate is clamped to 0..1');
        assert.strictEqual(c.logs, true);
        assert.match(c.instrumentations, /http,express/);
        assert.deepStrictEqual(c.captureHeaders, ['x-user-id', 'x-device-id', 'x-device-type', 'x-device-model', 'x-app-version']);
        assert.deepStrictEqual(telemetryConfig({BFAST_TELEMETRY_URL: 'http://t', BFAST_TELEMETRY_CAPTURE_HEADERS: 'X-Tenant, authorization,cookie,bad header,x-tenant'}).captureHeaders, ['x-tenant'],
            'names are normalised, de-duplicated and secrets are never captured');
        assert.deepStrictEqual(telemetryConfig({BFAST_TELEMETRY_URL: 'http://t', BFAST_TELEMETRY_CAPTURE_HEADERS: 'none'}).captureHeaders, []);
    });
    it('reads the key from a Docker secret or *_FILE path', () => {
        const dir = mkdtempSync(join(tmpdir(), 'bfast-telemetry-'));
        writeFileSync(join(dir, 'key'), 'bft_from_file\n');
        assert.strictEqual(telemetryConfig({BFAST_TELEMETRY_URL: 'http://t', BFAST_TELEMETRY_KEY_FILE: join(dir, 'key')}).key, 'bft_from_file');
        assert.throws(() => telemetryConfig({BFAST_TELEMETRY_URL: 'http://t', BFAST_TELEMETRY_KEY: '/run/secrets/missing'}), /cannot read/);
    });
    it('rejects a URL that is not http(s)', () => {
        assert.throws(() => telemetryConfig({BFAST_TELEMETRY_URL: 'ftp://x'}), /http\(s\)/);
        assert.throws(() => telemetryConfig({BFAST_TELEMETRY_URL: 'not a url'}), /http\(s\)/);
        assert.strictEqual(telemetryConfig({BFAST_TELEMETRY_URL: 'http://t', BFAST_TELEMETRY_LOGS: 'off'}).logs, false);
    });
});

describe('telemetry: descriptor settings and routes', () => {
    it('reads telemetry: false and partial settings', () => {
        assert.deepStrictEqual(descriptorSettings({}), {traces: true, metrics: true, logs: true, sampleRate: null});
        assert.deepStrictEqual(descriptorSettings({telemetry: false}), {traces: false, metrics: false, logs: false, sampleRate: null});
        assert.deepStrictEqual(descriptorSettings({telemetry: {logs: false, sampleRate: 2}}), {traces: true, metrics: true, logs: false, sampleRate: 1});
    });
    it('turns express paths into patterns', () => {
        assert.ok(pathPattern('/users/:id').test('/users/42'));
        assert.ok(!pathPattern('/users/:id').test('/users/42/orders'));
        assert.ok(pathPattern('/files/*rest').test('/files/a/b.txt'));
        assert.ok(pathPattern('/files/{*rest}').test('/files/a/b.txt'));
        assert.ok(pathPattern('/a.b').test('/a.b') && !pathPattern('/a.b').test('/axb'), 'dots are literal');
        assert.strictEqual(pathPattern('/opt{/:x}'), null, 'unsupported syntax gets no rule');
        assert.strictEqual(pathPattern('relative'), null);
    });
    it('samples requests by their route settings and skips the health check', () => {
        telemetryState.rules = [];
        telemetryState.enabled = true;
        try {
            wrapHttpHandler('quiet', {telemetry: {traces: false}}, 'get', '/quiet/:id', () => {});
            wrapHttpHandler('rare', {telemetry: {sampleRate: 0}}, 'all', '/rare', () => {});
            assert.deepStrictEqual(httpRule('GET', '/quiet/1').traces, false);
            assert.strictEqual(httpRule('POST', '/quiet/1'), undefined, 'the method must match');
            const sampler = createSampler(1);
            const decide = (path, kind = SpanKind.SERVER) => sampler.shouldSample(context.active(), 'a'.repeat(32), 'GET', kind, {'url.path': path, 'http.request.method': 'GET'}, []).decision;
            assert.strictEqual(decide('/functions-health'), SamplingDecision.NOT_RECORD);
            assert.strictEqual(decide('/quiet/7'), SamplingDecision.NOT_RECORD);
            assert.strictEqual(decide('/rare'), SamplingDecision.NOT_RECORD);
            assert.strictEqual(decide('/other'), SamplingDecision.RECORD_AND_SAMPLED);
            assert.strictEqual(decide('/quiet/7', SpanKind.CLIENT), SamplingDecision.RECORD_AND_SAMPLED, 'only incoming requests use route rules');
        } finally {
            telemetryState.rules = [];
            telemetryState.enabled = false;
        }
    });
});

describe('telemetry: function catalogue', () => {
    const functions = {
        hello: {method: 'GET', path: '/hello', description: 'Says hello', onRequest: () => {}},
        nopath: {onRequest: () => {}},
        auth: {path: '/', onGuard: () => {}},
        chat: {name: '/chat', onEvent: () => {}, telemetry: {logs: false}},
        nightly: {rule: '0 2 * * *', onJob: () => {}},
        weekly: {rule: {dayOfWeek: 0}, onJob: () => {}},
        notADescriptor: 'x',
        _health: {method: 'get', path: '/functions-health', onRequest: () => {}}
    };
    it('lists every descriptor with its trigger and settings', () => {
        const list = functionCatalogue(functions);
        assert.deepStrictEqual(list.map(f => [f.name, f.type]), [['hello', 'http'], ['nopath', 'http'], ['auth', 'guard'], ['chat', 'event'], ['nightly', 'job'], ['weekly', 'job']]);
        assert.deepStrictEqual({method: list[0].method, path: list[0].path, description: list[0].description}, {method: 'get', path: '/hello', description: 'Says hello'});
        assert.strictEqual(list[1].path, '/functions/nopath');
        assert.strictEqual(list[3].telemetry.logs, false);
        assert.strictEqual(list[5].rule, '{"dayOfWeek":0}');
    });
    it('posts the catalogue with the key, and retries with backoff', async () => {
        telemetryState.enabled = true;
        const calls = [], timers = [];
        let failures = 1;
        const fetchImpl = async (url, options) => {
            calls.push({url, options});
            if (failures-- > 0) throw new Error('connection refused');
            return {ok: true, status: 200};
        };
        const setTimer = (fn, ms) => { timers.push(ms); if (timers.length < 3) setImmediate(fn); return {unref() {}}; };
        const warnings = [];
        const stop = startCatalogueSync(functions, {settings: {url: 'http://collector', serviceName: 'shop', catalogueIntervalMs: 600000}, key: 'bft_k',
            version: '9.9.9', fetchImpl, setTimer, clearTimer: () => {}, log: m => warnings.push(m)});
        await wait(20);
        stop();
        telemetryState.enabled = false;
        assert.deepStrictEqual(timers, [0, 5000, 600000], 'first now, then a 5 s retry, then the regular interval');
        assert.strictEqual(calls[0].url, 'http://collector/v1/bfast/functions');
        assert.strictEqual(calls[0].options.headers.Authorization, 'Bearer bft_k');
        const body = JSON.parse(calls[1].options.body);
        assert.strictEqual(body.service, 'shop');
        assert.strictEqual(body.runtime.version, '9.9.9');
        assert.strictEqual(body.functions.length, 6);
        assert.strictEqual(warnings.length, 1);
    });
    it('does nothing while telemetry is off', () => {
        let called = false;
        startCatalogueSync(functions, {settings: {url: 'http://x'}, fetchImpl: () => { called = true; }})();
        assert.strictEqual(called, false);
    });
});

describe('telemetry: function wrappers', () => {
    const spans = new InMemorySpanExporter();
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({exporter: metricExporter, exportIntervalMillis: 3600000});
    const logExporter = new InMemoryLogRecordExporter();
    before(() => {
        // NodeSDK registers a context manager in production; these tests use the providers directly.
        context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
        trace.setGlobalTracerProvider(new TracerProvider({spanProcessors: [new SimpleSpanProcessor({exporter: spans})]}));
        metrics.setGlobalMeterProvider(new MeterProvider({readers: [reader]}));
        logs.setGlobalLoggerProvider(new LoggerProvider({processors: [new SimpleLogRecordProcessor({exporter: logExporter})]}));
        telemetryState.enabled = true;
    });
    after(() => { telemetryState.enabled = false; telemetryState.rules = []; });
    beforeEach(() => { spans.reset(); logExporter.reset(); });
    const calls = async () => {
        await reader.forceFlush();
        const points = {};
        for (const rm of metricExporter.getMetrics()) for (const sm of rm.scopeMetrics) for (const m of sm.metrics) {
            if (m.descriptor.name !== 'bfast.function.calls') continue;
            for (const p of m.dataPoints) points[`${p.attributes['bfast.function.name']}:${p.attributes['bfast.function.outcome']}`] = p.value;
        }
        metricExporter.reset();
        return points;
    };

    it('returns the original handler when telemetry is off', () => {
        telemetryState.enabled = false;
        const handler = () => {};
        assert.strictEqual(wrapHttpHandler('a', {}, 'get', '/a', handler), handler);
        assert.strictEqual(wrapJobHandler('a', {rule: '* * * * *'}, handler), handler);
        assert.strictEqual(wrapEventHandler('a', {name: '/a'}, handler), handler);
        assert.strictEqual(wrapGuardHandler('a', {}, handler), handler);
        telemetryState.enabled = true;
    });

    it('jobs get a span, metrics and attributed logs', async () => {
        const quietConsole = {log: () => {}, error: () => {}};
        const restoreConsole = installConsoleBridge(quietConsole);
        const job = wrapJobHandler('nightly', {rule: '0 2 * * *'}, async () => { quietConsole.log('syncing %d items', 3); return 'done'; });
        assert.strictEqual(await job(), 'done');
        const failing = wrapJobHandler('broken', {rule: '* * * * *'}, () => { throw new Error('boom'); });
        assert.throws(() => failing(), /boom/);
        restoreConsole();
        const [ok, bad] = spans.getFinishedSpans();
        assert.strictEqual(ok.name, 'job nightly');
        assert.strictEqual(ok.attributes['bfast.function.name'], 'nightly');
        assert.strictEqual(ok.attributes['bfast.job.rule'], '0 2 * * *');
        assert.strictEqual(bad.status.code, SpanStatusCode.ERROR);
        assert.strictEqual(bad.events[0].name, 'exception');
        const [log] = logExporter.getFinishedLogRecords();
        assert.strictEqual(log.body, 'syncing 3 items');
        assert.strictEqual(log.attributes['bfast.function.name'], 'nightly');
        assert.strictEqual(log.spanContext?.traceId, ok.spanContext().traceId, 'the log links to the span it ran in');
        const c = await calls();
        assert.strictEqual(c['nightly:ok'], 1);
        assert.strictEqual(c['broken:error'], 1);
    });

    it('socket events get a server span; settings turn parts off', async () => {
        const quietConsole = {log: () => {}};
        const restore = installConsoleBridge(quietConsole);
        const event = wrapEventHandler('chat', {name: '/chat', telemetry: {logs: false}}, () => quietConsole.log('secret message'));
        event({body: {}}, {});
        const silent = wrapEventHandler('silent', {name: '/silent', telemetry: false}, () => 1);
        assert.strictEqual(silent(), 1);
        restore();
        const finished = spans.getFinishedSpans();
        assert.deepStrictEqual(finished.map(s => [s.name, s.kind]), [['event /chat', SpanKind.SERVER]], 'telemetry: false makes no span');
        assert.strictEqual(logExporter.getFinishedLogRecords().length, 0, 'logs: false keeps the function\'s console output out');
        const c = await calls();
        assert.strictEqual(c['chat:ok'], 1);
        assert.strictEqual(c['silent:ok'], undefined);
    });

    it('HTTP routes name the server span and record the outcome', async () => {
        const tracer = trace.getTracer('test');
        const serverSpan = tracer.startSpan('GET', {kind: SpanKind.SERVER});
        const req = {method: 'GET', [SERVER_SPAN]: serverSpan};
        const res = new EventEmitter();
        res.statusCode = 503;
        const handler = wrapHttpHandler('items', {}, 'get', '/items/:id', async () => { throw new Error('db down'); });
        await assert.rejects(handler(req, res, () => {}), /db down/);
        res.emit('finish');
        res.emit('close');
        serverSpan.end();
        const [span] = spans.getFinishedSpans();
        assert.strictEqual(span.name, 'GET /items/:id');
        assert.strictEqual(span.attributes['bfast.function.name'], 'items');
        assert.strictEqual(span.status.code, SpanStatusCode.ERROR);
        const c = await calls();
        assert.strictEqual(c['items:error'], 1, 'a 5xx response counts as an error, once');
        assert.strictEqual(c['items:aborted'], undefined);
    });
});

describe('telemetry: runtime end to end', function () {
    this.timeout(60000);
    it('exports spans, metrics, logs and the catalogue to the collector', async () => {
        const received = [];
        const collector = createServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                received.push({path: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body: Buffer.concat(chunks)});
                res.writeHead(200, {'content-type': req.headers['content-type'] || 'application/json'});
                res.end(req.headers['content-type'] === 'application/json' ? '{}' : '');
            });
        });
        await new Promise(resolve => collector.listen(0, '127.0.0.1', resolve));
        const port = await new Promise(resolve => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
        const child = spawn(process.execPath, ['--import', './src/telemetry/register.mjs', 'src/start.mjs'], {
            cwd: join(__dirname, '..'),
            env: {...process.env, MODE: 'local', PORT: String(port), BFAST_ACCESS_LOG: 'off', PROJECT_ID: 'e2e-service',
                FUNCTIONS_DIR_PATH: join(__dirname, 'sample_functions'), BFAST_JSON_PATH: join(__dirname, 'sample_functions', 'bfast.json'),
                BFAST_TELEMETRY_URL: `http://127.0.0.1:${collector.address().port}`, BFAST_TELEMETRY_KEY: 'bft_e2e',
                OTEL_BSP_SCHEDULE_DELAY: '200', OTEL_BLRP_SCHEDULE_DELAY: '200'},
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let output = '';
        child.stdout.on('data', d => { output += d; });
        child.stderr.on('data', d => { output += d; });
        try {
            for (let i = 0; i < 100 && !output.includes('Listening on'); i++) await wait(100);
            assert.match(output, /telemetry: sending traces, metrics and logs/);
            const hi = await fetch(`http://127.0.0.1:${port}/hi`, {headers: {'x-device-id': 'device-123', authorization: 'Bearer secret-token'}});
            assert.strictEqual(hi.status, 200);
            await fetch(`http://127.0.0.1:${port}/functions-health`);
            await wait(800);
            child.kill('SIGTERM');
            await new Promise(resolve => child.once('exit', resolve));
        } finally {
            if (child.exitCode === null) child.kill('SIGKILL');
            collector.close();
        }
        const by = path => received.filter(r => r.path === path);
        assert.ok(received.every(r => r.auth === 'Bearer bft_e2e'), 'every request carries the key');
        const catalogue = JSON.parse(by('/v1/bfast/functions')[0].body);
        assert.strictEqual(catalogue.service, 'e2e-service');
        assert.ok(catalogue.functions.some(f => f.name === 'normalhttpPublic' && f.path === '/hi' && f.method === 'get'));
        const traces = Buffer.concat(by('/v1/traces').map(r => r.body)).toString('latin1');
        assert.ok(traces.includes('normalhttpPublic') && traces.includes('GET /hi'), 'the request span carries the function name');
        assert.ok(!traces.includes('/functions-health'), 'the health check is not traced');
        assert.ok(!traces.includes('/v1/bfast/functions'), 'the catalogue request is not traced');
        assert.ok(traces.includes('http.request.header.x-device-id') && traces.includes('device-123'), 'identity headers are recorded');
        assert.ok(!traces.includes('secret-token'), 'the Authorization header is not');
        assert.ok(!traces.includes('middleware - '), 'express middleware spans are off');
        assert.ok(traces.includes('request handler - /hi'), 'route handler spans stay');
        assert.ok(by('/v1/traces').every(r => r.type === 'application/x-protobuf'));
        const metricsBody = Buffer.concat(by('/v1/metrics').map(r => r.body)).toString('latin1');
        assert.ok(metricsBody.includes('bfast.function.calls'), 'call counts are flushed on shutdown');
        const logsBody = Buffer.concat(by('/v1/logs').map(r => r.body)).toString('latin1');
        assert.ok(logsBody.includes('Listening on'), 'console output is sent as logs');
    });
});
