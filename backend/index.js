// Lambda handlers. One zip, four functions (handler name picks the step).
const S = require('./solver.js');

// Step 1 (Step Functions): validate and fan out seeds for the Map state.
exports.validate = async (event) => {
  const input = event.input || event;
  const validation = S.validate(input);
  return { input, validation, seeds: [1, 2, 3, 4] };
};

// Step 2 (Map iteration): one annealing run per seed, in parallel.
exports.solveSeed = async (event) => {
  const r = S.solve(event.input, { seed: event.seed, iterations: 60000 });
  return { seed: r.seed, cost: r.cost, assignment: r.assignment };
};

// Step 3: keep the cheapest plan and explain it.
exports.pickBest = async (event) => {
  const best = event.candidates.reduce((a, b) => (b.cost < a.cost ? b : a));
  return {
    best,
    report: S.report(event.input, best.assignment),
    candidates: event.candidates.map(({ seed, cost }) => ({ seed, cost })),
  };
};

// HTTP entry (Lambda Function URL): runs the Express state machine synchronously.
let sfn;
exports.api = async (event) => {
  if (event.requestContext?.http?.method === 'OPTIONS') return { statusCode: 204 };
  try {
    const { SFNClient, StartSyncExecutionCommand } = require('@aws-sdk/client-sfn');
    sfn ||= new SFNClient({});
    const body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString() : event.body || '{}');
    const out = await sfn.send(new StartSyncExecutionCommand({
      stateMachineArn: process.env.STATE_MACHINE_ARN,
      input: JSON.stringify({ input: body }),
    }));
    if (out.status !== 'SUCCEEDED') {
      return json(422, { error: out.error || out.status, cause: tryParse(out.cause) });
    }
    return json(200, { ...JSON.parse(out.output), executionArn: out.executionArn });
  } catch (e) {
    return json(500, { error: e.message });
  }
};

const json = (statusCode, body) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const tryParse = (s) => { try { return JSON.parse(s); } catch { return s; } };
