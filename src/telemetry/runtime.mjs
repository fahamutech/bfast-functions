// Built-in telemetry for exported functions: a span, call and duration metrics, and logs for every
// HTTP route, socket event and scheduled job, attributed to the function by name.
// When telemetry is off (no BFAST_TELEMETRY_URL) every wrapper returns the original handler.
import {AsyncLocalStorage} from 'node:async_hooks';
import {format} from 'node:util';
import {context, logs, metrics, SeverityNumber, SpanKind, SpanStatusCode, trace} from '@opentelemetry/api';

// Shared through globalThis: --import loads this before the runtime, possibly as a separate instance.
export const telemetryState = globalThis.__bfastTelemetry ||= {enabled: false, config: null, rules: [], shutdown: async () => {}};
export const SERVER_SPAN = Symbol.for('bfast.telemetry.serverSpan');
const current = new AsyncLocalStorage();
export const currentFunction = () => current.getStore();
export const isTelemetryEnabled = () => telemetryState.enabled;

const clamp = value => Math.min(1, Math.max(0, value));

/**
 * Telemetry settings of one descriptor.
 * `telemetry: false` turns everything off for it; `telemetry: {traces, metrics, logs, sampleRate}`
 * turns parts off or traces only a share of calls (0..1, on top of BFAST_TELEMETRY_SAMPLE_RATE's default).
 */
export function descriptorSettings(descriptor) {
    const value = descriptor?.telemetry;
    if (value === false) return {traces: false, metrics: false, logs: false, sampleRate: null};
    const options = value && typeof value === 'object' ? value : {};
    const rate = Number(options.sampleRate);
    return {traces: options.traces !== false, metrics: options.metrics !== false, logs: options.logs !== false,
        sampleRate: options.sampleRate !== undefined && Number.isFinite(rate) ? clamp(rate) : null};
}

// Express paths as regular expressions for the sampler: ":param" matches one segment, "*name" or
// "{*name}" the rest. Paths with other syntax get no rule (they are traced as usual).
export function pathPattern(path) {
    if (typeof path !== 'string' || !path.startsWith('/')) return null;
    const parts = [];
    for (const segment of path.split('/')) {
        if (/^:\w+$/.test(segment)) parts.push('[^/]+');
        else if (/^(\*\w*|\{\*\w*\})$/.test(segment)) parts.push('.*');
        else if (/[(){}?+*:]/.test(segment)) return null;
        else parts.push(segment.replace(/[.\\^$|[\]]/g, '\\$&'));
    }
    return new RegExp(`^${parts.join('/')}/?$`, 'i');
}

export function registerHttpRule(method, path, settings) {
    const pattern = pathPattern(path);
    if (!pattern || (settings.traces && settings.sampleRate === null)) return;
    telemetryState.rules.push({method: method === 'all' ? null : method.toUpperCase(), pattern, settings});
}

// The rule for an incoming request, used by the sampler before the route runs.
export function httpRule(method, path) {
    const verb = `${method || ''}`.toUpperCase();
    return telemetryState.rules.find(rule => (!rule.method || rule.method === verb) && rule.pattern.test(path))?.settings;
}

let instruments = null;
function record(name, type, outcome, seconds) {
    instruments ||= (() => {
        const meter = metrics.getMeter('bfast-function');
        return {
            calls: meter.createCounter('bfast.function.calls', {description: 'Calls of exported functions'}),
            duration: meter.createHistogram('bfast.function.duration', {unit: 's', description: 'Duration of exported functions'})
        };
    })();
    const attributes = {'bfast.function.name': name, 'bfast.function.type': type, 'bfast.function.outcome': outcome};
    instruments.calls.add(1, attributes);
    instruments.duration.record(seconds, attributes);
}

const failSpan = (span, error) => {
    if (!span) return;
    span.recordException(error instanceof Error ? error : new Error(String(error)));
    span.setStatus({code: SpanStatusCode.ERROR, message: error?.message ? String(error.message).slice(0, 500) : undefined});
};

/** Wraps an HTTP descriptor's onRequest. The HTTP server span gets the function's name. */
export function wrapHttpHandler(name, descriptor, method, path, handler) {
    if (!telemetryState.enabled) return handler;
    const settings = descriptorSettings(descriptor);
    registerHttpRule(method, path, settings);
    return function bfastHttpFunction(req, res, next) {
        const started = performance.now();
        const span = req?.[SERVER_SPAN] || trace.getActiveSpan();
        if (span?.isRecording() && settings.traces) {
            span.setAttribute('bfast.function.name', name);
            span.setAttribute('bfast.function.type', 'http');
            span.updateName(`${req.method} ${path}`);
        }
        if (settings.metrics) {
            let done = false;
            const finish = outcome => { if (!done) { done = true; record(name, 'http', outcome, (performance.now() - started) / 1000); } };
            res.once('finish', () => finish(res.statusCode >= 500 ? 'error' : 'ok'));
            res.once('close', () => finish('aborted'));
        }
        return current.run({name, type: 'http', logs: settings.logs}, () => {
            try {
                const result = handler(req, res, next);
                return result && typeof result.then === 'function'
                    ? result.catch(error => { if (settings.traces) failSpan(span, error); throw error; })
                    : result;
            } catch (error) {
                if (settings.traces) failSpan(span, error);
                throw error;
            }
        });
    };
}

// Socket events and jobs have no incoming span, so each call starts one.
function wrapInvocation(name, descriptor, type, spanName, kind, attributes, handler) {
    if (!telemetryState.enabled) return handler;
    const settings = descriptorSettings(descriptor);
    const tracer = trace.getTracer('bfast-function');
    return function bfastFunction(...args) {
        const started = performance.now();
        const traced = settings.traces && (settings.sampleRate === null || Math.random() < settings.sampleRate);
        const span = traced ? tracer.startSpan(spanName, {kind, attributes: {'bfast.function.name': name, 'bfast.function.type': type, ...attributes}}) : null;
        const end = (outcome, error) => {
            if (span) { if (error !== undefined) failSpan(span, error); span.end(); }
            if (settings.metrics) record(name, type, outcome, (performance.now() - started) / 1000);
        };
        const run = () => current.run({name, type, logs: settings.logs}, () => {
            try {
                const result = handler(...args);
                if (result && typeof result.then === 'function') {
                    return result.then(value => { end('ok'); return value; }, error => { end('error', error); throw error; });
                }
                end('ok');
                return result;
            } catch (error) {
                end('error', error);
                throw error;
            }
        });
        return span ? context.with(trace.setSpan(context.active(), span), run) : run();
    };
}

export const wrapEventHandler = (name, descriptor, handler) =>
    wrapInvocation(name, descriptor, 'event', `event ${descriptor.name}`, SpanKind.SERVER, {'bfast.event.name': descriptor.name}, handler);

export const wrapJobHandler = (name, descriptor, handler) =>
    wrapInvocation(name, descriptor, 'job', `job ${name}`, SpanKind.INTERNAL, {'bfast.job.rule': typeof descriptor.rule === 'string' ? descriptor.rule : JSON.stringify(descriptor.rule ?? null).slice(0, 200)}, handler);

/** Guards get no span of their own; their logs are attributed to them. */
export function wrapGuardHandler(name, descriptor, handler) {
    if (!telemetryState.enabled) return handler;
    const settings = descriptorSettings(descriptor);
    return function bfastGuard(req, res, next) {
        return current.run({name, type: 'guard', logs: settings.logs}, () => handler(req, res, next));
    };
}

const consoleLevels = {
    trace: [SeverityNumber.TRACE, 'TRACE'], debug: [SeverityNumber.DEBUG, 'DEBUG'], log: [SeverityNumber.INFO, 'INFO'],
    info: [SeverityNumber.INFO, 'INFO'], warn: [SeverityNumber.WARN, 'WARN'], error: [SeverityNumber.ERROR, 'ERROR']
};

/**
 * Sends console output as OpenTelemetry logs, linked to the running span and function. Output still
 * goes to stdout/stderr as before. Functions with `telemetry: {logs: false}` are left out.
 * @returns {Function} Restores the original console methods.
 */
export function installConsoleBridge(target = console) {
    const logger = logs.getLogger('bfast-function');
    const originals = {};
    let emitting = false;
    for (const [method, [severityNumber, severityText]] of Object.entries(consoleLevels)) {
        const original = target[method];
        if (typeof original !== 'function') continue;
        originals[method] = original;
        target[method] = function (...args) {
            original.apply(target, args);
            const fn = current.getStore();
            if (emitting || fn?.logs === false) return;
            emitting = true;
            try {
                logger.emit({severityNumber, severityText, body: format(...args).slice(0, 16384), context: context.active(),
                    attributes: fn ? {'bfast.function.name': fn.name, 'bfast.function.type': fn.type} : {}});
            } catch {
                // Telemetry must never break logging.
            } finally {
                emitting = false;
            }
        };
    }
    return () => Object.assign(target, originals);
}
