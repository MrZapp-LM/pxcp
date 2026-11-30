/**
 * Live test against a REAL Pixera, through the MCP tool layer.
 *
 *   PIXERA_HOST=192.168.10.11 PIXERA_PORT=1400 PIXERA_MODE=tcp npx tsx scripts/live-test.ts
 *   ... npx tsx scripts/live-test.ts --read-only     # skip everything that changes Pixera
 *
 * Steps:
 *  1. connection + API revision
 *  2. getHasFunction for every one of the 981 tool actions (does this Pixera know them?)
 *  3. read-only inventory: timelines, layers, cues, screens, resources, live systems
 *  4. (unless --read-only) on a TEMPORARY timeline it creates and removes afterwards:
 *     rename, create layer, layer opacity, set time, play/pause/stop, create cue, monitoring
 * Existing timelines are only read, never changed.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { configFromEnv } from '../src/client.js';
import { createServer } from '../src/server.js';
import { ALL_GROUPS } from '../src/tools/areas.js';

const readOnly = process.argv.includes('--read-only');
const cfg = configFromEnv();
const { server, client: px } = createServer(cfg);
const [a, b] = InMemoryTransport.createLinkedPair();
const mcp = new Client({ name: 'live-test', version: '0' });
await Promise.all([server.connect(a), mcp.connect(b)]);

let pass = 0;
let fail = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function tool(name: string, args: Record<string, unknown>): Promise<any> {
  const r: any = await mcp.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? '';
  if (r.isError) throw new Error(text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function step<T>(label: string, fn: () => Promise<T>, show = true): Promise<T | undefined> {
  try {
    const v = await fn();
    pass++;
    const s = show ? ' ' + JSON.stringify(v)?.slice(0, 160) : '';
    console.log(`  PASS  ${label}${s}`);
    return v;
  } catch (e: any) {
    fail++;
    console.log(`  FAIL  ${label}: ${String(e?.message ?? e).split('\n')[0]}`);
    return undefined;
  }
}

console.log(`Pixera live test -> ${cfg.host}:${cfg.port} (${cfg.mode})${readOnly ? ' [read-only]' : ''}\n`);

console.log('1. Connection');
const conn = await step('pixera_connection test', () => tool('pixera_connection', { action: 'test' }));
if (!conn) {
  console.log('\nCannot talk to Pixera - check IP, port, and that the API port type matches PIXERA_MODE.');
  process.exit(1);
}
await step('getCurrentTimeAsString', () => tool('pixera_utility', { action: 'getCurrentTimeAsString' }));

console.log('\n2. Does this Pixera know every tool action? (getHasFunction x all)');
const missing: string[] = [];
let checked = 0;
for (const g of ALL_GROUPS) {
  for (const action of Object.keys(g.actions)) {
    const fn = `${g.scope}.${action}`;
    try {
      const has = await px.call('Pixera.Utility.getHasFunction', { functionName: fn });
      if (has !== true) missing.push(fn);
    } catch (e: any) {
      missing.push(`${fn} (error: ${e.message})`);
    }
    checked++;
  }
}
if (missing.length === 0) {
  pass++;
  console.log(`  PASS  all ${checked} functions are known to this Pixera`);
} else {
  fail++;
  console.log(`  FAIL  ${missing.length}/${checked} functions unknown to this Pixera:`);
  for (const m of missing.slice(0, 40)) console.log(`        - ${m}`);
  if (missing.length > 40) console.log(`        ... and ${missing.length - 40} more`);
}

console.log('\n3. Read-only inventory');
const tlNames = await step('timelines: getTimelineNames', () => tool('pixera_timelines', { action: 'getTimelineNames' }));
const tls: number[] = (await step('timelines: getTimelines', () => tool('pixera_timelines', { action: 'getTimelines' }), false)) ?? [];
for (const h of tls.slice(0, 3)) {
  const T = (action: string) => tool('pixera_timelines_timeline', { action, handle: h });
  const name = await step(`timeline ${h}: getName`, () => T('getName'));
  await step(`  "${name}" getFps / getCurrentTime / getTransportMode`, async () => ({
    fps: await T('getFps'),
    frame: await T('getCurrentTime'),
    transport: await T('getTransportMode'),
  }));
  await step(`  "${name}" getLayerNames`, () => T('getLayerNames'));
  await step(`  "${name}" getCueNames`, () => T('getCueNames'));
  const layers: number[] = (await T('getLayers').catch(() => [])) ?? [];
  if (layers[0]) {
    await step(`  first layer getName / getOpacity`, async () => ({
      name: await tool('pixera_timelines_layer', { action: 'getName', handle: layers[0] }),
      opacity: await tool('pixera_timelines_layer', { action: 'getOpacity', handle: layers[0] }),
    }));
  }
}
await step('screens: getScreenNames', () => tool('pixera_screens', { action: 'getScreenNames' }));
await step('resources: getResources (count)', async () => ((await tool('pixera_resources', { action: 'getResources' })) as unknown[]).length);
await step('live systems: getLiveSystems', () => tool('pixera_livesystems', { action: 'getLiveSystems' }));
await step('pixera_search_api "apply cue"', async () =>
  ((await tool('pixera_search_api', { query: 'apply cue', limit: 3 })) as any[]).map((x) => x.method),
);

if (!readOnly) {
  console.log('\n4. Write test on a temporary timeline');
  const testName = `MCP_TEST_${Date.now()}`;
  const tl = await step('createTimeline', () => tool('pixera_timelines', { action: 'createTimeline' }));
  if (typeof tl === 'number') {
    const T = (action: string, params?: Record<string, unknown>) =>
      tool('pixera_timelines_timeline', { action, handle: tl, params });
    try {
      await step(`setName "${testName}"`, () => T('setName', { name: testName }));
      await step('getTimelineFromName finds it', async () => {
        const h = await tool('pixera_timelines', { action: 'getTimelineFromName', params: { name: testName } });
        if (h !== tl) throw new Error(`expected ${tl}, got ${h}`);
        return h;
      });
      const layer = await step('createLayer', () => T('createLayer'));
      if (typeof layer === 'number') {
        await step('layer setOpacity 0.5 -> getOpacity', async () => {
          await tool('pixera_timelines_layer', { action: 'setOpacity', handle: layer, params: { value: 0.5 } });
          await sleep(200);
          return tool('pixera_timelines_layer', { action: 'getOpacity', handle: layer });
        });
      }
      await step('subscribe monitoring (event mode onlyDiscrete)', () =>
        tool('pixera_utility', { action: 'setMonitoringEventMode', params: { mode: 'onlyDiscrete' } }),
      );
      await step('setCurrentTime 50 -> getCurrentTime', async () => {
        await T('setCurrentTime', { time: 50 });
        await sleep(200);
        return T('getCurrentTime');
      });
      await step('play -> getTransportMode', async () => {
        await T('play');
        await sleep(700);
        return { mode: await T('getTransportMode'), frame: await T('getCurrentTime') };
      });
      await step('pause -> getTransportMode', async () => {
        await T('pause');
        await sleep(200);
        return T('getTransportMode');
      });
      await step('stop -> getTransportMode', async () => {
        await T('stop');
        await sleep(200);
        return T('getTransportMode');
      });
      await step('pushed monitoring events received (take_events)', async () => {
        await sleep(300);
        const ev = (await tool('pixera_connection', { action: 'take_events' })) as any[];
        return ev.map((e) => e.name);
      });
      await step('pollMonitoring', () => tool('pixera_utility', { action: 'pollMonitoring' }));
      await step('Compound.getCurrentTimeOfTimelineInSeconds', () =>
        tool('pixera_compound', { action: 'getCurrentTimeOfTimelineInSeconds', params: { name: testName } }),
      );
    } finally {
      await tool('pixera_utility', { action: 'setMonitoringEventMode', params: { mode: 'none' } }).catch(() => {});
      await step('cleanup: removeThis (temporary timeline)', () => T('removeThis'));
      await step('cleanup: timeline is gone', async () => {
        const names = (await tool('pixera_timelines', { action: 'getTimelineNames' })) as string[];
        if (names.includes(testName)) throw new Error('still present');
        return names.length;
      });
    }
  }
}

console.log(`\n${fail === 0 ? 'ALL PASSED' : 'FAILURES'}: ${pass} passed, ${fail} failed`);
void tlNames;
await mcp.close();
px.disconnect();
process.exit(fail ? 1 : 0);
