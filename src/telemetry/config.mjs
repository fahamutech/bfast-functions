// Telemetry settings from the environment. Telemetry is off unless BFAST_TELEMETRY_URL is set.
import {readFileSync} from 'node:fs';
import {hostname} from 'node:os';

// Instrumentations turned on when BFAST_TELEMETRY_INSTRUMENTATIONS is not set: incoming and outgoing
// HTTP, Express, socket.io and the common database and cache clients. "all" turns on every one.
export const defaultInstrumentations = ['http', 'express', 'undici', 'socket.io', 'mongodb', 'mongoose', 'pg', 'mysql2', 'redis', 'ioredis'];

const text = value => {
    if (value === undefined || value === null) return undefined;
    const normalized = `${value}`.trim();
    return normalized === '' || normalized === 'undefined' || normalized === 'null' ? undefined : normalized;
};
const off = value => ['0', 'false', 'off', 'no', 'none'].includes(`${value ?? ''}`.trim().toLowerCase());

// The key may be the value itself, a /run/secrets/ path (as for other BFast settings) or a *_FILE path.
function readKey(env) {
    const file = text(env.BFAST_TELEMETRY_KEY_FILE);
    const value = text(env.BFAST_TELEMETRY_KEY);
    const path = file || (value && value.startsWith('/run/secrets/') ? value : undefined);
    if (path) {
        try {
            return readFileSync(path, 'utf8').trim();
        } catch (error) {
            throw new Error(`BFAST_TELEMETRY_KEY: cannot read ${path} (${error.code || error.message})`);
        }
    }
    return value;
}

/**
 * @param {object} env - process.env
 * @returns {{enabled: boolean, url?: string, key?: string, serviceName?: string, sampleRate?: number,
 *   logs?: boolean, instrumentations?: string, exportIntervalMs?: number, catalogueIntervalMs?: number}}
 */
export function telemetryConfig(env = process.env) {
    const url = text(env.BFAST_TELEMETRY_URL);
    if (!url) return {enabled: false};
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error(`BFAST_TELEMETRY_URL must be an http(s) URL, got "${url}"`);
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('BFAST_TELEMETRY_URL must be an http(s) URL');
    const rate = Number(text(env.BFAST_TELEMETRY_SAMPLE_RATE) ?? 1);
    return {
        enabled: true,
        url: url.replace(/\/+$/, ''),
        key: readKey(env),
        serviceName: text(env.BFAST_TELEMETRY_SERVICE_NAME) || text(env.OTEL_SERVICE_NAME) || text(env.PROJECT_ID) || hostname(),
        sampleRate: Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 1,
        logs: !off(env.BFAST_TELEMETRY_LOGS),
        instrumentations: text(env.BFAST_TELEMETRY_INSTRUMENTATIONS) || defaultInstrumentations.join(','),
        exportIntervalMs: Math.max(5000, Number(text(env.BFAST_TELEMETRY_METRICS_INTERVAL_MS)) || 60000),
        catalogueIntervalMs: Math.max(60000, Number(text(env.BFAST_TELEMETRY_CATALOGUE_INTERVAL_MS)) || 600000)
    };
}
