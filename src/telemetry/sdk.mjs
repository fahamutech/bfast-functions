// Starts the OpenTelemetry SDK: auto-instrumentation, OTLP/HTTP (protobuf) export of traces, metrics
// and logs to the BFast telemetry collector, and the console bridge.
import {createRequire} from 'node:module';
import {SpanKind} from '@opentelemetry/api';
import {NodeSDK} from '@opentelemetry/sdk-node';
import {getNodeAutoInstrumentations} from '@opentelemetry/auto-instrumentations-node';
import {resourceFromAttributes} from '@opentelemetry/resources';
import {BatchSpanProcessor, ParentBasedSampler, SamplingDecision, TraceIdRatioBasedSampler} from '@opentelemetry/sdk-trace';
import {PeriodicExportingMetricReader} from '@opentelemetry/sdk-metrics';
import {BatchLogRecordProcessor} from '@opentelemetry/sdk-logs';
import {OTLPTraceExporter} from '@opentelemetry/exporter-trace-otlp-proto';
import {OTLPMetricExporter} from '@opentelemetry/exporter-metrics-otlp-proto';
import {OTLPLogExporter} from '@opentelemetry/exporter-logs-otlp-proto';
import {httpRule, installConsoleBridge, SERVER_SPAN, telemetryState} from './runtime.mjs';

const require = createRequire(import.meta.url);
export const runtimeVersion = require('../../package.json').version;

// Paths never traced: the image health check calls this every 30 seconds.
const quietPaths = new Set(['/functions-health']);

/**
 * Root sampler. Incoming HTTP requests follow their route's descriptor settings (traces: false, or
 * its own sampleRate); everything else uses the service-wide rate. Child spans follow their parent.
 */
export function createSampler(rate) {
    const fallback = new TraceIdRatioBasedSampler(rate);
    const ratios = new Map();
    const ratio = value => { if (!ratios.has(value)) ratios.set(value, new TraceIdRatioBasedSampler(value)); return ratios.get(value); };
    const root = {
        shouldSample(ctx, traceId, name, kind, attributes = {}) {
            if (kind === SpanKind.SERVER) {
                const path = `${attributes['url.path'] ?? attributes['http.target'] ?? ''}`.split('?')[0];
                if (path) {
                    if (quietPaths.has(path)) return {decision: SamplingDecision.NOT_RECORD};
                    const rule = httpRule(attributes['http.request.method'] ?? attributes['http.method'], path);
                    if (rule && !rule.traces) return {decision: SamplingDecision.NOT_RECORD};
                    if (rule && rule.sampleRate !== null) return ratio(rule.sampleRate).shouldSample(ctx, traceId);
                }
            }
            return fallback.shouldSample(ctx, traceId);
        },
        toString: () => `BFastSampler{${rate}}`
    };
    return new ParentBasedSampler({root});
}

export async function startTelemetry(config) {
    // getNodeAutoInstrumentations reads this list; an empty value would mean "none".
    if (config.instrumentations === 'all') delete process.env.OTEL_NODE_ENABLED_INSTRUMENTATIONS;
    else process.env.OTEL_NODE_ENABLED_INSTRUMENTATIONS = config.instrumentations;
    const headers = config.key ? {Authorization: `Bearer ${config.key}`} : {};
    const endpoint = signal => ({url: `${config.url}/v1/${signal}`, headers});
    const sdk = new NodeSDK({
        resource: resourceFromAttributes({'service.name': config.serviceName, 'bfast.runtime.version': runtimeVersion}),
        sampler: createSampler(config.sampleRate),
        spanProcessors: [new BatchSpanProcessor({exporter: new OTLPTraceExporter(endpoint('traces'))})],
        metricReaders: [new PeriodicExportingMetricReader({exporter: new OTLPMetricExporter(endpoint('metrics')), exportIntervalMillis: config.exportIntervalMs})],
        logRecordProcessors: config.logs ? [new BatchLogRecordProcessor({exporter: new OTLPLogExporter(endpoint('logs'))})] : [],
        instrumentations: [getNodeAutoInstrumentations({
            // Spans for each middleware (body parsers, cors…) add many tiny spans to every request; keep route handlers.
            '@opentelemetry/instrumentation-express': {ignoreLayersType: ['middleware']},
            '@opentelemetry/instrumentation-http': {
                headersToSpanAttributes: {server: {requestHeaders: config.captureHeaders || []}},
                // Keep the incoming request's span so the route wrapper can name it after the function.
                requestHook: (span, request) => { if (request && typeof request.setHeader !== 'function') request[SERVER_SPAN] = span; }
            }
        })]
    });
    sdk.start();
    const restoreConsole = config.logs ? installConsoleBridge() : () => {};
    Object.assign(telemetryState, {
        enabled: true,
        // The key is kept apart so the settings can be logged or inspected without it.
        config: {...config, key: config.key ? '(set)' : undefined},
        syncKey: config.key,
        version: runtimeVersion,
        // Flushes what is buffered. Bounded, so a down collector cannot hold up a shutdown.
        shutdown: async (timeoutMs = 3000) => {
            restoreConsole();
            await Promise.race([sdk.shutdown().catch(() => {}), new Promise(resolve => setTimeout(resolve, timeoutMs).unref())]);
        }
    });
    return sdk;
}
