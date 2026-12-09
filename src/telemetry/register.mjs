// Loaded with `node --import` before the runtime, so instrumentation is in place before express,
// http and the functions' own modules load. Does nothing unless BFAST_TELEMETRY_URL is set, and a
// telemetry problem is logged but never stops the service from starting.
import 'dotenv/config';
import {register} from 'node:module';
import {telemetryConfig} from './config.mjs';

let config = {enabled: false};
try {
    config = telemetryConfig(process.env);
} catch (error) {
    console.error(`telemetry disabled: ${error.message}`);
}

if (config.enabled) {
    try {
        // ESM hooks so modules loaded with `import` can be instrumented too.
        register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
        const {startTelemetry} = await import('./sdk.mjs');
        await startTelemetry(config);
        console.log(`telemetry: sending traces, metrics and logs to ${config.url} as "${config.serviceName}"${config.key ? '' : ' (no key set)'}`);
    } catch (error) {
        console.error(`telemetry failed to start, continuing without it: ${error.message}`);
    }
}
