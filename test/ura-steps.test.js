const { test } = require("node:test");
const assert = require("node:assert/strict");
const uraAvailability = require("../src/pipeline/steps/ura/availability");
const uraOriginate = require("../src/pipeline/steps/ura/originate");
const noopLog = { info() {}, warn() {}, error() {} };

test("ura-availability: toDial = maxParallel - ativas (sem gate)", async () => {
  const tick = { deps: { log: noopLog, callTracker: { countActive: () => 3 } } };
  const campaign = { config: { id: 7, settings: { maxParallelCalls: 10 }, typeConfig: {} } };
  await uraAvailability(tick, campaign);
  assert.equal(campaign.pacing.toDial, 7);
  assert.equal(campaign.availability.active, 3);
  assert.equal(campaign.availability.source, "ura");
});

test("ura-availability: require_agents legado é IGNORADO (sem gate) — paceia por maxParallel", async () => {
  // Opção A (2026-06-13): a URA não gateia por agentes. Mesmo com require_agents=true (config legada)
  // e roster vazio, NÃO bloqueia — paceia só por simultâneas. (Antes: toDial=0 / gateClosed=true.)
  const tick = { deps: { log: noopLog, callTracker: { countActive: () => 0 } } };
  const campaign = { config: { id: 7, settings: { maxParallelCalls: 10, minAvailableAgents: 1 }, typeConfig: { require_agents: true } } };
  await uraAvailability(tick, campaign);
  assert.equal(campaign.pacing.toDial, 10);
  assert.equal(campaign.availability.source, "ura");
  assert.equal(campaign.availability.gateClosed, undefined);
});

test("ura-availability: sem maxParallel → toDial 0", async () => {
  const tick = { deps: { log: noopLog, callTracker: { countActive: () => 0 } } };
  const campaign = { config: { id: 7, settings: {}, typeConfig: {} } };
  await uraAvailability(tick, campaign);
  assert.equal(campaign.pacing.toDial, 0);
});

test("ura-originate: callIvr por lead — ivr do type_config, trunk_prefix/did da config global + write-ahead", async () => {
  const ivrCalls = [], attempts = [];
  const tick = { deps: { log: noopLog, dryRun: false, amiClient: { newActionId: () => "dialer-u" },
    // trunk_prefix/did agora vêm da config GLOBAL (Configurações → Discador), não do type_config.
    dialerConfig: { trunkPrefix: "55360120", did: "32187099" },
    callAttemptRepository: { createAttempt: async (a) => { attempts.push(a); return { id: 9 }; } },
    callTracker: { register() {} }, callOriginator: { callIvr: (p) => ivrCalls.push(p) } } };
  const campaign = {
    config: { id: 7, typeConfig: { ivr_id: 1 } },
    numbers: [{ leadId: 1, number: "34999", phoneId: 5, dialQueueId: 2 }],
  };
  await uraOriginate(tick, campaign);
  assert.equal(ivrCalls[0].number, "34999");
  assert.equal(ivrCalls[0].ivrContext, "ivr-1");
  assert.equal(ivrCalls[0].trunkPrefix, "55360120");
  assert.equal(ivrCalls[0].did, "32187099");
  assert.equal(ivrCalls[0].fireAndForget, true);
  assert.equal(ivrCalls[0].actionId, "dialer-u");
  assert.equal(campaign.originateResults[0].status, "ORIGINATED");
});
