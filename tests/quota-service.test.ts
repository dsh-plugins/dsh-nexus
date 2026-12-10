import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ProviderQuotaService,
  executeAgyUsageCli,
  executeCodexAccountQuery,
  parseAgyUsagePayload,
  parseCodexAccountQuota,
} from '../src/providers/quota-service.js';

test('parseAgyUsagePayload parses grouped buckets, omits empty reset_time, sorts windows, and handles auth_required', () => {
  const payload = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'Usage summary',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Gemini family quota',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.2815,
                reset_time: '2026-12-13T02:06:31Z',
              },
              {
                id: 'gemini-5h',
                name: '5h Burst Remaining',
                window: '5h',
                remaining_fraction: 1,
                reset_time: '',
              },
            ],
          },
        ],
      },
    },
  };

  const snap = parseAgyUsagePayload(JSON.stringify(payload), '', 0, 1_700_000_000_000);
  assert.equal(snap.providerId, 'agy-cli');
  assert.equal(snap.status, 'ok');
  assert.equal(snap.groups.length, 1);
  assert.equal(snap.groups[0]!.name, 'Gemini Models');
  assert.equal(snap.groups[0]!.buckets.length, 2);

  // Shorter window (5h) comes before weekly
  const first = snap.groups[0]!.buckets[0]!;
  assert.equal(first.id, 'gemini-5h');
  assert.equal(first.remainingPercent, 100);
  assert.equal(first.usedPercent, 0);
  assert.equal(first.windowDurationMins, 300);
  assert.equal(first.resetTime, undefined);
  assert.equal(first.resetsAtMs, undefined);

  const second = snap.groups[0]!.buckets[1]!;
  assert.equal(second.id, 'gemini-weekly');
  assert.equal(second.remainingPercent, 28.15);
  assert.equal(second.usedPercent, 71.85);
  assert.equal(second.windowDurationMins, 10_080);
  assert.equal(second.resetTime, '2026-12-13T02:06:31.000Z');
  assert.equal(second.resetsAtMs, Date.parse('2026-12-13T02:06:31Z'));

  const authSnap = parseAgyUsagePayload('', 'Error: authentication required', 1, 1_700_000_000_000);
  assert.equal(authSnap.status, 'auth_required');
  assert.equal(authSnap.groups.length, 0);
});

test('ProviderQuotaService enforces 60s cache, in-flight dedup, forceRefresh bust, BROWSER=/usr/bin/false, and error non-caching', async () => {
  let fakeNow = 1_700_000_000_000;
  let calls = 0;
  let seenBrowserEnv: string | undefined;
  let seenCustomEnv: string | undefined;
  let shouldFail = false;

  let releaseInFlight!: () => void;
  let blockFirst = true;

  const service = new ProviderQuotaService({
    cacheTtlMs: 60_000,
    now: () => fakeNow,
    runners: {
      runAgyUsage: async (_cmd, env) => {
        calls += 1;
        seenBrowserEnv = env.BROWSER;
        seenCustomEnv = env.CUSTOM_FLAG;
        if (blockFirst) {
          blockFirst = false;
          await new Promise<void>((resolve) => {
            releaseInFlight = resolve;
          });
        }
        if (shouldFail) {
          throw new Error('temporary timeout');
        }
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    buckets: [
                      {
                        id: 'gemini-weekly',
                        name: 'Weekly Limit Remaining',
                        window: 'weekly',
                        remaining_fraction: calls === 1 ? 0.5 : 0.75,
                        reset_time: '2026-12-13T02:06:31Z',
                      },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: '',
          exitCode: 0,
        };
      },
    },
  });

  // Concurrent requests coalesce into 1 CLI invocation
  const target = { envJson: '{"CUSTOM_FLAG":"ok"}' };
  const p1 = service.getProviderQuota('agy', target);
  const p2 = service.getProviderQuota('agy', target);
  releaseInFlight();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1);
  assert.equal(seenBrowserEnv, '/usr/bin/false');
  assert.equal(seenCustomEnv, 'ok');
  assert.equal(r1.status, 'ok');
  assert.equal(r1.groups[0]!.buckets[0]!.remainingPercent, 50);
  assert.equal(r2.groups[0]!.buckets[0]!.remainingPercent, 50);

  // Within 60s TTL -> hits memory cache
  fakeNow += 30_000;
  const cachedRes = await service.getProviderQuota('agy', target);
  assert.equal(calls, 1);
  assert.equal(cachedRes.cached, true);
  assert.equal(cachedRes.groups[0]!.buckets[0]!.remainingPercent, 50);

  // forceRefresh busts cache immediately
  const forcedRes = await service.getProviderQuota('agy', target, { forceRefresh: true });
  assert.equal(calls, 2);
  assert.equal(forcedRes.cached, false);
  assert.equal(forcedRes.groups[0]!.buckets[0]!.remainingPercent, 75);

  // Beyond 60s TTL -> refreshes automatically
  fakeNow += 61_000;
  const expiredRes = await service.getProviderQuota('agy', target);
  assert.equal(calls, 3);
  assert.equal(expiredRes.cached, false);

  // Transient error does not poison cache for 60s
  fakeNow += 61_000;
  shouldFail = true;
  const errRes = await service.getProviderQuota('agy', target);
  assert.equal(errRes.status, 'error');
  assert.equal(calls, 4);

  shouldFail = false;
  const recovered = await service.getProviderQuota('agy', target);
  assert.equal(recovered.status, 'ok');
  assert.equal(calls, 5);
});

test('parseCodexAccountQuota handles chatgpt multi-limit buckets, apiKey unsupported downgrade, and auth_required', () => {
  // 1. chatgpt account with default + extra metered bucket + credits
  const chatgptSnap = parseCodexAccountQuota(
    {
      account: { type: 'chatgpt', planType: 'Pro' },
      requiresOpenaiAuth: false,
    },
    {
      rateLimits: {
        limitId: 'codex',
        limitName: 'Codex',
        credits: { hasCredits: true, balance: '42.50' },
        primary: {
          usedPercent: 32.5,
          windowDurationMins: 300,
          resetsAt: 1_797_120_000,
        },
        secondary: {
          usedPercent: 80,
          windowDurationMins: 10_080,
          resetsAt: 1_797_500_000,
        },
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          limitName: 'Codex',
        },
        spark: {
          limitId: 'spark',
          limitName: 'Spark Pool',
          primary: {
            usedPercent: 10,
            windowDurationMins: 1_440,
            resetsAt: 1_797_200_000,
          },
        },
      },
    },
    1_700_000_000_000,
  );

  assert.equal(chatgptSnap.providerId, 'codex-cli');
  assert.equal(chatgptSnap.status, 'ok');
  assert.equal(chatgptSnap.authType, 'chatgpt');
  assert.equal(chatgptSnap.plan, 'Pro');
  assert.deepEqual(chatgptSnap.credits, { hasCredits: true, balance: '42.50' });
  assert.equal(chatgptSnap.groups.length, 2);

  assert.equal(chatgptSnap.groups[0]!.name, 'Codex');
  assert.equal(chatgptSnap.groups[0]!.buckets.length, 2);
  assert.equal(chatgptSnap.groups[0]!.buckets[0]!.usedPercent, 32.5);
  assert.equal(chatgptSnap.groups[0]!.buckets[0]!.remainingPercent, 67.5);
  assert.equal(chatgptSnap.groups[0]!.buckets[0]!.window, '5h');
  assert.equal(chatgptSnap.groups[0]!.buckets[0]!.resetsAtMs, 1_797_120_000 * 1000);

  assert.equal(chatgptSnap.groups[0]!.buckets[1]!.usedPercent, 80);
  assert.equal(chatgptSnap.groups[0]!.buckets[1]!.remainingPercent, 20);
  assert.equal(chatgptSnap.groups[0]!.buckets[1]!.window, 'weekly');

  assert.equal(chatgptSnap.groups[1]!.name, 'Spark Pool');
  assert.equal(chatgptSnap.groups[1]!.buckets.length, 1);
  assert.equal(chatgptSnap.groups[1]!.buckets[0]!.remainingPercent, 90);

  // 2. apiKey mode degrades gracefully to unsupported
  const apiKeySnap = parseCodexAccountQuota(
    { account: { type: 'apiKey' }, requiresOpenaiAuth: false },
    null,
    1_700_000_000_000,
  );
  assert.equal(apiKeySnap.status, 'unsupported');
  assert.equal(apiKeySnap.authType, 'apiKey');
  assert.match(apiKeySnap.message ?? '', /API key/i);
  assert.equal(apiKeySnap.groups.length, 0);

  // 3. unauthenticated
  const unauthSnap = parseCodexAccountQuota(
    { account: null, requiresOpenaiAuth: true },
    null,
    1_700_000_000_000,
  );
  assert.equal(unauthSnap.status, 'auth_required');
});

test('executeCodexAccountQuery skips account/rateLimits/read for apiKey accounts and calls it for chatgpt accounts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-test-codex-quota-'));
  try {
    const fakeScript = join(dir, 'fake-codex.mjs');
    await writeFile(
      fakeScript,
      `
import { createInterface } from 'node:readline';
const mode = process.env.FAKE_CODEX_AUTH_MODE || 'apiKey';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake' } }) + '\\n');
    return;
  }
  if (msg.method === 'account/read') {
    const account = mode === 'chatgpt' ? { type: 'chatgpt', planType: 'Plus' } : { type: 'apiKey' };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { account, requiresOpenaiAuth: false } }) + '\\n');
    return;
  }
  if (msg.method === 'account/rateLimits/read') {
    if (mode !== 'chatgpt') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'chatgpt auth required' } }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1797120000 }
        }
      }
    }) + '\\n');
  }
});
`.trimStart(),
      'utf8',
    );

    const runnerWrapper = join(dir, 'fake-codex-bin.sh');
    await writeFile(
      runnerWrapper,
      `#!/usr/bin/env sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`,
      { mode: 0o755 },
    );

    const apiKeyQuery = await executeCodexAccountQuery(
      runnerWrapper,
      { ...process.env, FAKE_CODEX_AUTH_MODE: 'apiKey' },
      5_000,
    );
    assert.equal(apiKeyQuery.rateLimitsResult, null);
    const apiKeySnap = parseCodexAccountQuota(apiKeyQuery.accountResult, apiKeyQuery.rateLimitsResult);
    assert.equal(apiKeySnap.status, 'unsupported');

    const chatgptQuery = await executeCodexAccountQuery(
      runnerWrapper,
      { ...process.env, FAKE_CODEX_AUTH_MODE: 'chatgpt' },
      5_000,
    );
    assert.notEqual(chatgptQuery.rateLimitsResult, null);
    const chatgptSnap = parseCodexAccountQuota(chatgptQuery.accountResult, chatgptQuery.rateLimitsResult);
    assert.equal(chatgptSnap.status, 'ok');
    assert.equal(chatgptSnap.plan, 'Plus');
    assert.equal(chatgptSnap.groups[0]!.buckets[0]!.remainingPercent, 75);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('executeAgyUsageCli injects BROWSER=/usr/bin/false and collects JSON output cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-test-agy-quota-'));
  try {
    const fakeAgy = join(dir, 'fake-agy.sh');
    await writeFile(
      fakeAgy,
      `#!/usr/bin/env sh
if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then
  printf '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Test","buckets":[{"id":"b1","name":"Window","window":"daily","remaining_fraction":0.6}]}]}},"browser":"%s"}\\n' "$BROWSER"
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );

    const res = await executeAgyUsageCli(fakeAgy, { ...process.env, BROWSER: '/usr/bin/open' }, 5_000);
    assert.equal(res.exitCode, 0);
    const parsedJson = JSON.parse(res.stdout) as { browser: string };
    assert.equal(parsedJson.browser, '/usr/bin/false');

    const snap = parseAgyUsagePayload(res.stdout, res.stderr, res.exitCode);
    assert.equal(snap.status, 'ok');
    assert.equal(snap.groups[0]!.buckets[0]!.remainingPercent, 60);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ProviderQuotaService returns unavailable for Claude by default and stores in-stream rate limit observations', async () => {
  const service = new ProviderQuotaService({ now: () => 1_700_000_000_000 });

  const initial = await service.getProviderQuota('claude');
  assert.equal(initial.providerId, 'claude-cli');
  assert.equal(initial.status, 'unavailable');
  assert.match(initial.message ?? '', /\/usage/);
  assert.equal(initial.groups.length, 0);

  const recorded = service.recordClaudeRateLimitObservation({
    observedAt: 1_700_000_123_000,
    unifiedWindows: [
      {
        id: 'five_hour',
        window: '5h',
        utilization: 0.42,
        resetsAt: 1_797_120_000,
      },
      {
        id: 'seven_day',
        window: 'weekly',
        usedPercent: 15,
        resetsAt: '2026-12-15T00:00:00Z',
      },
    ],
  });
  assert.equal(recorded.status, 'ok');
  assert.equal(recorded.fetchedAt, 1_700_000_123_000);
  assert.equal(recorded.groups[0]!.buckets.length, 2);
  assert.equal(recorded.groups[0]!.buckets[0]!.usedPercent, 42);
  assert.equal(recorded.groups[0]!.buckets[0]!.remainingPercent, 58);
  assert.equal(recorded.groups[0]!.buckets[0]!.resetsAtMs, 1_797_120_000 * 1000);
  assert.equal(recorded.groups[0]!.buckets[1]!.remainingPercent, 85);

  const fetched = await service.getProviderQuota('claude');
  assert.equal(fetched.status, 'ok');
  assert.equal(fetched.cached, true);
  assert.equal(fetched.groups[0]!.buckets[0]!.remainingPercent, 58);
});
