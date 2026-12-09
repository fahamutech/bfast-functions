# Telemetry

The runtime can send traces, metrics and logs for every exported function to an OpenTelemetry
collector, such as [bfast-telemetry](https://github.com/fahamutech/bfast-telemetry). It is off
until you set `BFAST_TELEMETRY_URL`; with it unset nothing changes and no telemetry code runs
in the request path.

```bash
BFAST_TELEMETRY_URL=http://telemetry:3000          # the collector (inside the swarm)
BFAST_TELEMETRY_KEY=/run/secrets/telemetry-key     # ingest key: the value, or a Docker secret path
```

## What is sent

| | |
|---|---|
| **Traces** | A span for every HTTP request (named `METHOD /route`), socket event (`event /name`) and job (`job name`), tagged `bfast.function.name` and `bfast.function.type`. Auto-instrumentation adds spans for outgoing HTTP (`fetch`, `http`), MongoDB, Mongoose, PostgreSQL, MySQL, Redis and socket.io. Requests arriving through Traefik continue Traefik's trace. `/functions-health` is never traced. |
| **Metrics** | `bfast.function.calls` (counter) and `bfast.function.duration` (histogram, seconds) per function and outcome (`ok`, `error`, `aborted`), plus the standard HTTP server and client duration metrics. Sent every minute. |
| **Logs** | Everything written with `console.log/info/warn/error/debug/trace`, still printed as before, linked to the span and function it ran in. |
| **Function catalogue** | At startup and every 10 minutes, the list of exported functions with their triggers and telemetry settings, so the collector lists functions that were never called too. Built-in routes are left out. |

Everything goes over OTLP/HTTP (protobuf) to `{BFAST_TELEMETRY_URL}/v1/traces`, `/v1/metrics`
and `/v1/logs`; the catalogue goes as JSON to `/v1/bfast/functions`. Each request carries
`Authorization: Bearer <key>`. If the collector is unreachable, telemetry is dropped and the
service keeps running; buffered data is sent on shutdown (at most 3 seconds).

## Tracing one user or device

Incoming requests record these headers as span attributes when a request has them:
`x-user-id`, `x-device-id`, `x-device-type`, `x-device-model` and `x-app-version` (as
`http.request.header.x-device-id` and so on). Send them from your apps, and on the collector's Traces
page filter by, or group by, `http.request.header.x-device-id` to follow one device. Change the list with
`BFAST_TELEMETRY_CAPTURE_HEADERS` (comma-separated, or `none`). `Authorization`, cookies and
`x-api-key` are never recorded.

## Per-function settings

A descriptor can turn parts off or trace only a share of its calls with `telemetry`:

```js
export const health = {
  method: 'get', path: '/health',
  telemetry: false,                       // no span, metrics or logs for this function
  onRequest: (req, res) => res.send('ok')
};

export const syncStock = {
  rule: '*/5 * * * *',
  telemetry: {logs: false},               // spans and metrics, but keep its console output local
  onJob: async () => { /* … */ }
};

export const ping = {
  name: '/ping',
  telemetry: {sampleRate: 0.1},           // trace 10% of calls; metrics still count all of them
  onEvent: (request, response) => response.emit('pong')
};
```

`traces`, `metrics` and `logs` default to `true`. `sampleRate` (0 to 1) replaces
`BFAST_TELEMETRY_SAMPLE_RATE` for that function. For HTTP routes, per-route settings match
paths with `:param` and `*rest` segments; other Express path syntax falls back to the
service-wide settings.

## Settings

| Variable | Default | |
|---|---|---|
| `BFAST_TELEMETRY_URL` | (off) | Collector base URL |
| `BFAST_TELEMETRY_KEY` | | Ingest key, or a `/run/secrets/…` path |
| `BFAST_TELEMETRY_KEY_FILE` | | Path to a file with the key |
| `BFAST_TELEMETRY_SERVICE_NAME` | `OTEL_SERVICE_NAME`, then `PROJECT_ID`, then the hostname | Name the collector shows |
| `BFAST_TELEMETRY_SAMPLE_RATE` | `1` | Share of requests to trace (0–1). Traces started upstream (Traefik) keep their decision |
| `BFAST_TELEMETRY_LOGS` | on | `off` stops sending console output |
| `BFAST_TELEMETRY_CAPTURE_HEADERS` | `x-user-id,x-device-id,x-device-type,x-device-model,x-app-version` | Request headers recorded on request spans, or `none` |
| `BFAST_TELEMETRY_INSTRUMENTATIONS` | `http,express,undici,socket.io,mongodb,mongoose,pg,mysql2,redis,ioredis` | Comma-separated auto-instrumentations, or `all` |
| `BFAST_TELEMETRY_METRICS_INTERVAL_MS` | `60000` | How often metrics are sent (minimum 5000) |
| `BFAST_TELEMETRY_CATALOGUE_INTERVAL_MS` | `600000` | How often the catalogue is re-sent (minimum 60000) |

Standard `OTEL_*` variables for batching (`OTEL_BSP_*`, `OTEL_BLRP_*`) and resource attributes
(`OTEL_RESOURCE_ATTRIBUTES`) apply as usual.

## How it is loaded

`npm start` runs `node --import ./src/telemetry/register.mjs src/start.mjs`, so instrumentation is
in place before Express and your functions load (ESM and CommonJS). When you embed the engine with
`import {start} from 'bfast-function'`, start Node the same way to get telemetry:
`node --import bfast-function/src/telemetry/register.mjs index.mjs`. A `START_SCRIPT` server runs
in its own process and is not instrumented.
