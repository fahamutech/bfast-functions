// The function catalogue: every exported descriptor (HTTP routes, guards, socket events, jobs) with its
// trigger and telemetry settings. Sent to the telemetry collector at startup and every
// BFAST_TELEMETRY_CATALOGUE_INTERVAL_MS (default 10 minutes), so its dashboard lists every function,
// including ones that were never called.
import {context} from '@opentelemetry/api';
import {suppressTracing} from '@opentelemetry/core';
import {descriptorSettings, telemetryState} from './runtime.mjs';

const text = (value, max) => typeof value === 'string' ? value.slice(0, max) : undefined;
const ruleText = rule => typeof rule === 'string' ? rule.slice(0, 200) : rule == null ? undefined : JSON.stringify(rule).slice(0, 200);

// The runtime's own routes (/functions-all, /functions-health) are not part of a service's functions.
const builtIn = (name, d) => name.startsWith('_') && ['/functions-all', '/functions-health'].includes(d.path);

export function functionCatalogue(functions) {
    const catalogue = [];
    for (const [name, d] of Object.entries(functions || {})) {
        if (!d || typeof d !== 'object' || builtIn(name, d)) continue;
        const base = {name: name.slice(0, 200), description: text(d.description ?? d.doc, 500), telemetry: descriptorSettings(d)};
        if (d.onRequest != null) {
            catalogue.push({...base, type: 'http', method: typeof d.method === 'string' ? d.method.toLowerCase() : 'all',
                path: text(d.path, 300) || `/functions/${name}`});
        } else if (d.onGuard != null) {
            catalogue.push({...base, type: 'guard', path: typeof d.path === 'string' && d.path.startsWith('/') ? d.path.slice(0, 300) : '/'});
        } else if (d.onEvent != null && typeof d.name === 'string') {
            catalogue.push({...base, type: 'event', event: d.name.slice(0, 300)});
        } else if (d.onJob != null && d.rule != null) {
            catalogue.push({...base, type: 'job', rule: ruleText(d.rule)});
        }
    }
    return catalogue.slice(0, 1000);
}

/**
 * Posts the catalogue to {url}/v1/bfast/functions, retrying with backoff on failure, then repeats.
 * @returns {Function} Stops the sync.
 */
export function startCatalogueSync(functions, {settings = telemetryState.config, key = telemetryState.syncKey, version = telemetryState.version,
    fetchImpl = globalThis.fetch, setTimer = setTimeout, clearTimer = clearTimeout, log = console.warn} = {}) {
    if (!telemetryState.enabled || !settings?.url) return () => {};
    const body = JSON.stringify({service: settings.serviceName, runtime: {name: 'bfast-function', version}, functions: functionCatalogue(functions)});
    const backoff = [5000, 30000, 120000, 300000];
    let attempt = 0, timer = null, stopped = false, warned = false;
    const schedule = ms => { if (!stopped) { timer = setTimer(send, ms); timer?.unref?.(); } };
    async function send() {
        try {
            // Not traced itself, like the SDK's own exports: it is telemetry plumbing, not the service's work.
            const response = await context.with(suppressTracing(context.active()), () => fetchImpl(`${settings.url}/v1/bfast/functions`, {method: 'POST', body,
                headers: {'Content-Type': 'application/json', ...(key ? {Authorization: `Bearer ${key}`} : {})}}));
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            attempt = 0;
            warned = false;
            schedule(settings.catalogueIntervalMs);
        } catch (error) {
            // Warn once per outage, not on every retry.
            if (!warned) { warned = true; log(`telemetry: could not send the function catalogue (${error.message}); retrying`); }
            schedule(backoff[Math.min(attempt++, backoff.length - 1)]);
        }
    }
    schedule(0);
    return () => { stopped = true; if (timer) clearTimer(timer); };
}
