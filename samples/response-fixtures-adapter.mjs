import { FIXTURE_RESPONSE_VERSIONS, FIXTURE_SCENARIOS, responseFixture } from '../dist/testing.js';

const sample = 'response-fixtures-adapter';

const V1 = 'https://schemas.handschuh.dev/llm/response/v1';
const V2 = 'https://schemas.handschuh.dev/llm/response/v2';
const V3 = 'https://schemas.handschuh.dev/llm/response/v3';
const V1_MEMBERS = ['schema', 'status', 'output', 'failedAttempts', 'iterations', 'errors'];

// An adapter written against the closed six-member response/v1 shape of commit 15f0aad: it checks the member
// set, not only `schema`, so a valid answer of a later version looks malformed to it.
function strictV1Adapter(response) {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) return { accepted: false };
  const members = Object.keys(response).sort();
  const closed = members.length === V1_MEMBERS.length && [...V1_MEMBERS].sort().every((member, index) => members[index] === member);
  if (!closed || response.schema !== V1) return { accepted: false };
  return { accepted: true, status: response.status };
}

// An adapter that reads every response version by its `schema` and returns one normalized view. The members that
// v1 does not have (usage and cost) are null in its view, not invented.
function versionAwareAdapter(response) {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) return { accepted: false };
  if (response.schema === V1) {
    const view = strictV1Adapter(response);
    return view.accepted ? { accepted: true, version: 'v1', status: response.status, output: response.output, usage: null, cost: null } : view;
  }
  if (response.schema === V2 || response.schema === V3) {
    if (!('usage' in response) || !('cost' in response) || !Array.isArray(response.toolResults)) return { accepted: false };
    return { accepted: true, version: response.schema === V2 ? 'v2' : 'v3', status: response.status, output: response.output, usage: response.usage, cost: response.cost };
  }
  return { accepted: false };
}

try {
  const fixtures = [];
  for (const scenario of FIXTURE_SCENARIOS) {
    for (const version of FIXTURE_RESPONSE_VERSIONS) {
      let document;
      try {
        document = responseFixture(scenario, version);
      } catch {
        continue; // v1 cannot show every scenario
      }
      fixtures.push({ scenario, version, document });
    }
  }
  const v1Fixtures = fixtures.filter((fixture) => fixture.version === 'v1');
  const laterFixtures = fixtures.filter((fixture) => fixture.version !== 'v1');
  const strictAcceptedV1 = v1Fixtures.filter((fixture) => strictV1Adapter(fixture.document).accepted).length;
  const strictAcceptedLater = laterFixtures.filter((fixture) => strictV1Adapter(fixture.document).accepted).length;
  const extended = { ...responseFixture('structured-success', 'v1'), toolRounds: 0 };
  const strictRejectsExtended = strictV1Adapter(extended).accepted === false;

  const views = fixtures.map((fixture) => ({ ...fixture, view: versionAwareAdapter(fixture.document) }));
  const awareAccepted = views.filter((entry) => entry.view.accepted).length;
  const statuses = {};
  for (const entry of views) {
    if (!entry.view.accepted) continue;
    (statuses[entry.scenario] ??= {})[entry.version] = entry.view.status;
  }
  const sameStatus = FIXTURE_SCENARIOS.every((scenario) => new Set(Object.values(statuses[scenario] ?? {})).size === 1);
  const versionsRead = views.every((entry) => entry.view.accepted && entry.view.version === entry.version);

  const ok = v1Fixtures.length === 3
    && laterFixtures.length === 10
    && strictAcceptedV1 === 3
    && strictAcceptedLater === 0
    && strictRejectsExtended
    && awareAccepted === 13
    && versionsRead
    && sameStatus;
  process.stdout.write(`${JSON.stringify({
    sample,
    ok,
    feature: 'response-fixtures',
    assertions: {
      fixtures: { v1: v1Fixtures.length, laterVersions: laterFixtures.length },
      strictV1Adapter: { acceptedV1: strictAcceptedV1, acceptedLaterVersions: strictAcceptedLater, rejectsV1WithToolRounds: strictRejectsExtended },
      versionAwareAdapter: { accepted: awareAccepted, of: fixtures.length, sameStatusPerScenario: sameStatus, statuses },
    },
  })}\n`);
  if (!ok) process.exitCode = 1;
} catch (error) {
  process.stdout.write(`${JSON.stringify({ sample, ok: false, feature: 'response-fixtures', assertions: { error: String(error) } })}\n`);
  process.exitCode = 1;
}
