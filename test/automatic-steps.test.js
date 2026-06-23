const { test } = require("node:test");
const assert = require("node:assert/strict");
const agentAvailability = require("../src/pipeline/steps/automatic/agent-availability");
const originateExtension = require("../src/pipeline/steps/automatic/originate-extension");

const noopLog = { info() {}, warn() {}, error() {} };

test("agent-availability: available = ramais IDLE; pacing chamado com waiting=0 e aggressiveness=1", async () => {
  let pacingArgs = null;
  const tick = { deps: {
    log: noopLog,
    campaignRepository: { getActiveAgentExtensions: async () => ["200", "201", "202"] },
    agentStateService: { isAvailable: (e) => e !== "202" },
    pendingDials: { count: () => 1 },
    pacingService: { compute: (a) => { pacingArgs = a; return { toDial: 1, formula: "f" }; } },
  } };
  const campaign = { config: { id: 7 } };
  await agentAvailability(tick, campaign);

  assert.equal(campaign.availability.available, 2);
  assert.deepEqual(campaign.availability.availableExtensions, ["200", "201"]);
  assert.equal(campaign.availability.source, "campaign-agents");
  assert.equal(pacingArgs.waiting, 0);
  assert.equal(pacingArgs.aggressiveness, 1.0);
  assert.equal(pacingArgs.available, 2);
  assert.equal(pacingArgs.pendingDials, 1);
  assert.equal(campaign.pacing.toDial, 1);
});

test("originate-extension: 1 callExtension por par (ramal livre × lead), com write-ahead e fireAndForget", async () => {
  const extCalls = [], attempts = [], tracked = [];
  const tick = { deps: {
    log: noopLog, dryRun: false,
    amiClient: { newActionId: () => "dialer-a" },
    callAttemptRepository: { createAttempt: async (a) => { attempts.push(a); return { id: 55 }; } },
    callTracker: { register: (r) => tracked.push(r) },
    callOriginator: { callExtension: (p) => extCalls.push(p) },
  } };
  const campaign = {
    config: { id: 7, dialContext: "from-internal" },
    numbers: [{ leadId: 1, number: "555", phoneId: 9, dialQueueId: 3 }],
    availability: { availableExtensions: ["200"] },
  };
  await originateExtension(tick, campaign);

  assert.equal(extCalls.length, 1);
  assert.equal(extCalls[0].extension, "200");
  assert.equal(extCalls[0].number, "555");
  assert.equal(extCalls[0].context, "from-internal");
  assert.equal(extCalls[0].fireAndForget, true);
  assert.equal(attempts[0].extension, "200");
  assert.equal(attempts[0].actionId, "dialer-a");
  assert.equal(tracked[0].attemptId, 55);
  assert.equal(campaign.originateResults[0].status, "ORIGINATED");
});

test("originate-extension: guard quando faltam ramais (mais leads que livres) → SKIPPED_NO_AGENT", async () => {
  const tick = { deps: { log: noopLog, dryRun: false, amiClient: { newActionId: () => "x" },
    callAttemptRepository: { createAttempt: async () => ({ id: 1 }) }, callTracker: { register() {} },
    callOriginator: { callExtension() {} } } };
  const campaign = {
    config: { id: 7 },
    numbers: [{ leadId: 1, number: "555", phoneId: 9, dialQueueId: 3 }, { leadId: 2, number: "556", phoneId: 10, dialQueueId: 4 }],
    availability: { availableExtensions: ["200"] },
  };
  await originateExtension(tick, campaign);
  assert.equal(campaign.originateResults[0].status, "ORIGINATED");
  assert.equal(campaign.originateResults[1].status, "SKIPPED_NO_AGENT");
});
