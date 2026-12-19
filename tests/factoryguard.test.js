const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { parseCsvDataset } = require('../src/engines/csvParser');
const { DEFAULT_THRESHOLDS, computePriorityScore, evaluateRisks, buildRecoveryPlan } = require('../src/engines/riskEngine');
const { generateExplanation } = require('../src/engines/aiEngine');
const { SCENARIOS } = require('../src/engines/scenarios');
const { app, store } = require('../src/server');

let baseUrl = '';
let serverHandle = null;

test.before(async () => {
  const dataFile = path.join(__dirname, '..', 'data', 'factoryguard_db.json');
  if (fs.existsSync(dataFile)) fs.unlinkSync(dataFile);
  await store.init();
  await new Promise((resolve) => {
    serverHandle = app.listen(0, '127.0.0.1', () => {
      const addr = serverHandle.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (serverHandle) await new Promise((r) => serverHandle.close(r));
});

async function httpJson(route, opts = {}) {
  const res = await fetch(`${baseUrl}${route}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, body };
}

test('1. CSV Edge-Case Parser: handles missing values, zero denominators, duplicates, extreme sensors, invalid dates, and defects > output', () => {
  const csvPath = path.join(__dirname, '..', 'data', 'factoryguard_edge_cases.csv');
  const csvText = fs.readFileSync(csvPath, 'utf8');
  const res = parseCsvDataset(csvText);

  assert.equal(res.valid, true);
  assert.ok(res.summary.acceptedCount > 80);
  assert.ok(res.summary.rejectedCount >= 2, 'Expected NOT_A_DATE and exact duplicate row rejected');
  assert.ok(res.rejected.some((r) => r.errors.some((e) => e.includes('NOT_A_DATE'))));
  assert.ok(res.warnings.some((w) => w.flags.includes('ZERO_PLANNED_OUTPUT')));
  assert.ok(res.warnings.some((w) => w.flags.includes('MISSING_VIBRATION')));
  assert.ok(res.warnings.some((w) => w.flags.includes('UNKNOWN_MACHINE')));
  assert.ok(res.warnings.some((w) => w.flags.includes('EXTREME_TEMPERATURE')));

  const empty = parseCsvDataset('');
  assert.equal(empty.valid, false);
  const badHeaders = parseCsvDataset('A,B,C\n1,2,3');
  assert.equal(badHeaders.valid, false);
});

test('2. Deterministic Risk Prioritization (35/25/25/15) & Unavailable handling for missing data', () => {
  const calc = computePriorityScore({ severity: 80, evidence: 100, impact: 60, urgency: 40 });
  assert.equal(calc.score, 80 * 0.35 + 100 * 0.25 + 60 * 0.25 + 40 * 0.15); // 74
  assert.equal(computePriorityScore({ severity: null, evidence: 80, impact: 60, urgency: 40 }), null);

  const evalRes = evaluateRisks({
    records: [
      { timestamp: '2026-12-15T10:00:00+05:30', timestampMs: 1000, machine: 'M-01', orderId: 'ORD-MISS', tempC: 72, vibMmS: null, outputActual: 0, outputPlan: 0, defects: 0, matAvail: null, matReq: null, workersAvail: 4, workersReq: 4, deadline: '', deadlineMs: null },
    ],
    machines: [{ id: 'M-01', sector: 'Sector A', processType: 'CNC-5Axis', tooling: ['TOOL-A1'], operationalStatus: 'Online' }],
    orders: [{ orderId: 'ORD-MISS', sector: 'Sector A', machineId: 'M-01' }],
    customers: [],
    workers: [],
    thresholds: DEFAULT_THRESHOLDS,
    referenceTimeIso: '2026-12-15T12:00:00+05:30',
  });

  const machineRisk = evalRes.risks.find((r) => r.riskId === 'RSK-MCH-M-01');
  assert.equal(machineRisk.status, 'Unavailable');
  assert.equal(machineRisk.score, null);
  const deliveryRisk = evalRes.risks.find((r) => r.riskId === 'RSK-DLV-ORD-MISS');
  assert.equal(deliveryRisk.status, 'Unavailable');
});

test('3. Scenarios A, B, and C: Normal has zero false criticals; C links M-201 and ORD-4082 with simulated clock', () => {
  const evalA = evaluateRisks({
    records: SCENARIOS.A.records,
    machines: [{ id: 'M-01' }, { id: 'M-02' }, { id: 'M-201' }],
    orders: [{ orderId: 'ORD-1001' }, { orderId: 'ORD-1002' }, { orderId: 'ORD-1003' }],
    customers: [],
    workers: [],
    thresholds: DEFAULT_THRESHOLDS,
    referenceTimeIso: SCENARIOS.A.referenceTimeIso,
    scenarioTag: SCENARIOS.A.name,
  });
  assert.equal(evalA.risks.filter((r) => r.status === 'Critical').length, 0);

  const evalC = evaluateRisks({
    records: SCENARIOS.C.records,
    machines: [
      { id: 'M-201', sector: 'Sector A — Fabrication', processType: 'CNC-5Axis', tooling: ['TOOL-A1'], freeCapacityUnits: 0, operationalStatus: 'Online' },
      { id: 'M-03', sector: 'Sector B — Precision CNC', processType: 'CNC-5Axis', tooling: ['TOOL-A1'], freeCapacityUnits: 60, operationalStatus: 'Online' },
    ],
    orders: [{ orderId: 'ORD-4082', sector: 'Sector A — Fabrication', machineId: 'M-201', customerId: 'CUST-01' }],
    customers: [{ customerId: 'CUST-01', companyName: 'Apex Mobility EV', slaPriority: 'Tier-1', historicalOnTimePct: 96.2 }],
    workers: [],
    thresholds: DEFAULT_THRESHOLDS,
    referenceTimeIso: SCENARIOS.C.referenceTimeIso,
    scenarioTag: SCENARIOS.C.name,
  });

  assert.ok(evalC.risks.some((r) => r.category === 'Machine' && r.targetId === 'M-201' && r.status === 'Critical'));
  assert.ok(evalC.risks.some((r) => r.category === 'Material' && r.orderId === 'ORD-4082'));
  assert.ok(evalC.risks.some((r) => r.category === 'Workforce' && r.orderId === 'ORD-4082'));
  const plan = buildRecoveryPlan({
    orderId: 'ORD-4082',
    evaluation: evalC,
    machines: [
      { id: 'M-201', sector: 'Sector A — Fabrication', processType: 'CNC-5Axis', tooling: ['TOOL-A1'], freeCapacityUnits: 0, operationalStatus: 'Online' },
      { id: 'M-03', sector: 'Sector B — Precision CNC', processType: 'CNC-5Axis', tooling: ['TOOL-A1'], freeCapacityUnits: 60, operationalStatus: 'Online' },
    ],
    workers: [],
  });
  assert.ok(plan.alternativeMachineChecks.some((m) => m.machineId === 'M-03' && m.feasible === true));
});

test('4. Auth & RBAC Rules: Worker ID+988573, Manager 988573+Email+8-digit 98857368, Factory Isolation, and Unauthorized Blocks', async () => {
  // Unauthenticated access blocked
  const unauth = await httpJson('/api/state');
  assert.equal(unauth.status, 401);

  // Reject invalid factory code
  const badFac = await httpJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-999', factoryCode: '000000', password: 'password123' }),
  });
  assert.equal(badFac.status, 403);

  // Reject invalid 8-digit manager code
  const badMgr = await httpJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'bad@ai-plant.io', managerCode: '11112222', password: 'password123' }),
  });
  assert.equal(badMgr.status, 403);

  // Valid Worker signup (Employee ID + Factory Code 988573 + Password) & signin (Employee ID + Password only)
  const wUp = await httpJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-501', factoryCode: '988573', skill: 'Fabricator', shift: 'Day', password: 'workerpass' }),
  });
  assert.equal(wUp.status, 201);

  const wIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-501', password: 'workerpass' }),
  });
  assert.equal(wIn.status, 200);
  const workerCookie = wIn.headers.get('set-cookie').split(';')[0];

  // Worker cannot view financial reports/thresholds or update thresholds
  const wState = await httpJson('/api/state', { headers: { Cookie: workerCookie } });
  assert.equal(wState.status, 200);
  assert.ok(wState.body.workerView);
  assert.equal(wState.body.businessImpact, undefined);

  const wThresh = await httpJson('/api/thresholds', {
    method: 'PUT',
    headers: { Cookie: workerCookie },
    body: JSON.stringify({ tempWarningC: 99 }),
  });
  assert.equal(wThresh.status, 403);

  // Valid Manager signup (Factory Code 988573 + Email + Password + 8-digit 98857368)
  const mUp = await httpJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', managerCode: '98857368', password: 'mgrpassword' }),
  });
  assert.equal(mUp.status, 201);
  const mgrCookie = mUp.headers.get('set-cookie').split(';')[0];

  // Manager in factory 774411 is isolated from factory 988573
  const mOther = await httpJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '774411', email: 'other.mgr@ai-plant.io', managerCode: '98857368', password: 'mgrpassword' }),
  });
  assert.equal(mOther.status, 201);
  const otherCookie = mOther.headers.get('set-cookie').split(';')[0];
  const otherState = await httpJson('/api/state', { headers: { Cookie: otherCookie } });
  assert.equal(otherState.body.factory.factoryCode, '774411');
  assert.equal(otherState.body.evaluation.orderAssessments.some((o) => o.orderId === 'ORD-4082'), false);

  // Manager in 988573 runs Workforce Request -> Worker Accept -> Double Allocation Prevention
  const wReq = await httpJson('/api/workforce/requests', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ sector: 'Sector A — Fabrication', skill: 'Fabricator', count: 1, shift: 'Day', mode: 'broadcast', reason: 'Shortage test' }),
  });
  assert.equal(wReq.status, 201);
  assert.ok(wReq.body.request.eligibleEmployeeIds.includes('EMP-501'));

  const accept1 = await httpJson('/api/workforce/respond', {
    method: 'POST',
    headers: { Cookie: workerCookie },
    body: JSON.stringify({ requestId: wReq.body.request.requestId, decision: 'Accept' }),
  });
  assert.equal(accept1.status, 200);

  // Second request should NOT match EMP-501 because EMP-501 is now Assigned (prevents double-allocation)
  const wReq2 = await httpJson('/api/workforce/requests', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ sector: 'Sector C — Assembly & QA', skill: 'Fabricator', count: 1, shift: 'Day', mode: 'broadcast', reason: 'Second request' }),
  });
  assert.equal(wReq2.body.request.eligibleEmployeeIds.includes('EMP-501'), false);

  // Escalation workflow: Critical escalation cannot resolve without resolutionDetails
  const esc = await httpJson('/api/escalations', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ description: 'M-201 critical temp', reason: 'Unresolved after inspection', severity: 'Critical' }),
  });
  assert.equal(esc.status, 201);

  const badResolve = await httpJson(`/api/escalations/${esc.body.escalation.escalationId}`, {
    method: 'PATCH',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ status: 'Resolved', resolutionDetails: '' }),
  });
  assert.equal(badResolve.status, 400);

  const goodResolve = await httpJson(`/api/escalations/${esc.body.escalation.escalationId}`, {
    method: 'PATCH',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ status: 'Resolved', resolutionDetails: 'Cooling valve replaced and verified under load' }),
  });
  assert.equal(goodResolve.status, 200);
  assert.equal(goodResolve.body.escalation.status, 'Resolved');

  // AI fallback or live API returns valid structured explanation
  const aiRes = await httpJson('/api/ai/explain', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ perspective: 'manager' }),
  });
  assert.equal(aiRes.status, 200);
  assert.ok(aiRes.body.whatDetected.length > 0);
});

test('5. 20-Machine Fleet, Worker Problem Reporting, Manager SLA Timeout -> AI Auto-Decision, Manager Verify/Override, and Live Demand Rebalancing', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  assert.equal(mIn.status, 200);
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  const wIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-501', password: 'workerpass' }),
  });
  assert.equal(wIn.status, 200);
  const workerCookie = wIn.headers.get('set-cookie').split(';')[0];

  // Confirm 20 machines configured, each with assignedMembers
  const st0 = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(st0.body.machines.length, 20);
  assert.ok(st0.body.machines.every((m) => Array.isArray(m.assignedMembers) && m.assignedMembers.length > 0));

  // Worker reports a machine problem on M-201 with short SLA
  const report = await httpJson('/api/incidents/report', {
    method: 'POST',
    headers: { Cookie: workerCookie },
    body: JSON.stringify({
      machineId: 'M-201',
      severity: 'Critical',
      problemType: 'Thermal Spike',
      description: 'Spindle temp 92C and heavy bearing chatter',
      responseWindowSeconds: 5,
    }),
  });
  assert.equal(report.status, 201);
  const incId = report.body.incident.incidentId;

  // Trigger SLA timeout -> AI automatically manages workload & worker reassignments
  const slaRes = await httpJson(`/api/incidents/${incId}/evaluate-sla`, {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ forceTimeout: true }),
  });
  assert.equal(slaRes.status, 200);
  assert.equal(slaRes.body.incident.status, 'AI Auto-Managed (Pending Manager Verify)');
  assert.ok(slaRes.body.decision.backupMachineId);
  assert.ok(slaRes.body.decision.reassignedWorkers.length >= 1);

  // Worker dashboard receives change notification
  const wStateAfter = await httpJson('/api/state', { headers: { Cookie: workerCookie } });
  assert.ok(wStateAfter.body.workerView.notifications.some((n) => n.source === 'AI_AUTO_DECISION'));

  // Manager verifies or overrides the AI decision
  const verRes = await httpJson(`/api/incidents/${incId}/manager-verify`, {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ action: 'verify' }),
  });
  assert.equal(verRes.status, 200);
  assert.equal(verRes.body.incident.status, 'Verified by Manager');

  // Live Demand surge automatically adjusts machine workload & supply + notifies Manager
  const demRes = await httpJson('/api/demand/update', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ orderId: 'ORD-1001', newDemandUnits: 150, reason: 'EV customer surge' }),
  });
  assert.equal(demRes.status, 200);
  assert.equal(demRes.body.demandItem.currentDemandUnits, 150);
  assert.ok(demRes.body.adjustedMachines.length >= 1);
});

test('6. Workforce Overview (1-20), Tata Live Demand API, Technician Query AI -> Machine #21 + Off-Shift Callout, and Manager CSV Prediction Dashboard', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  assert.equal(mIn.status, 200);
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  const wIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-501', password: 'workerpass' }),
  });
  assert.equal(wIn.status, 200);
  const workerCookie = wIn.headers.get('set-cookie').split(';')[0];

  // Verify Manager overview includes workers available, working, off-shift reserve, and 1-20 machine-worker map
  const st0 = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.ok(st0.body.workforceOverview.workersAvailableCount > 0);
  assert.ok(st0.body.workforceOverview.workersWorkingCount > 0);
  assert.ok(st0.body.workforceOverview.offShiftExtraCount >= 5);
  assert.equal(st0.body.workforceOverview.machineWorkerMap[0].machineNumber, 1);
  assert.equal(st0.body.workforceOverview.machineWorkerMap[19].machineNumber, 20);

  // Verify AI Live Demand API refresh
  const liveDemRes = await httpJson('/api/demand/live/refresh', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
  });
  assert.equal(liveDemRes.status, 200);
  assert.ok(liveDemRes.body.currentDemandRateUnitsPerHr > 0);

  // Technician submits query: add 1 new CNC machine (#21) + increase demand + notify off-shift extra workers
  const tqRes = await httpJson('/api/technician/query', {
    method: 'POST',
    headers: { Cookie: workerCookie },
    body: JSON.stringify({
      query: 'Commissioned 1 new CNC Press machine in Sector C and enterprise demand increased by +85 units on ORD-4082. Need extra off-shift crew.',
    }),
  });
  assert.equal(tqRes.status, 201);
  assert.equal(tqRes.body.totalMachines, 21);
  assert.equal(tqRes.body.queryRecord.addedMachines[0].machineNumber, 21);
  assert.equal(tqRes.body.queryRecord.addedMachines[0].id, 'M-21');
  assert.ok(tqRes.body.queryRecord.offShiftWorkersNotified.length > 0);

  // Manager dashboard automatically reflects #21 machine & notification
  const st1 = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(st1.body.machines.length, 21);
  assert.ok(st1.body.machines.some((m) => m.machineNumber === 21 && m.id === 'M-21'));
  assert.ok(st1.body.managerNotifications.some((n) => n.type === 'TECHNICIAN_AI_UPDATE'));

  // Manager CSV upload + AI Future Prediction Dashboard
  const sampleCsv = [
    'Timestamp,Machine,Order,Temp (°C),Vib (mm/s),Output / Plan,Defects,Mat (Avail/Req),Workers,Deadline',
    '2026-12-15T06:00:00+05:30,M-201,ORD-4082,89.5,4.9,70/100,6,80/140,3/5,2026-12-15T18:00:00+05:30',
    '2026-12-15T09:00:00+05:30,M-21,ORD-1001,71.0,2.0,90/120,1,110/130,2/3,2026-12-16T08:00:00+05:30',
  ].join('\n');

  const predRes = await httpJson('/api/predictions/analyze-csv', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ csvText: sampleCsv, filename: 'mgr_forecast_test.csv', commitDataset: true }),
  });
  assert.equal(predRes.status, 200);
  assert.ok(predRes.body.report.futureDemandUnits > predRes.body.report.currentTotalDemand);
  assert.ok(predRes.body.report.totalSupplyIncreaseNeeded > 0);
  assert.ok(predRes.body.report.totalExtraWorkersNeeded > 0);
  assert.ok(predRes.body.report.atRiskMachines.some((m) => m.machineId === 'M-201'));

  // Supervisor signs up & uses Chatbot ("1 new machine added" and "demand increased in 10% tomorrow") -> auto-updates #22 + Manager assignments
  const supUp = await httpJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ role: 'supervisor', factoryCode: '988573', email: 'sup.floor@ai-plant.io', sector: 'Sector B — Precision CNC', password: 'suppassword' }),
  });
  assert.equal(supUp.status, 201);
  const supCookie = supUp.headers.get('set-cookie').split(';')[0];

  const supChat1 = await httpJson('/api/supervisor/chat', {
    method: 'POST',
    headers: { Cookie: supCookie },
    body: JSON.stringify({ message: '1 new machine added' }),
  });
  assert.equal(supChat1.status, 201);
  assert.equal(supChat1.body.totalMachines, 22);
  assert.equal(supChat1.body.queryRecord.addedMachines[0].machineNumber, 22);
  assert.equal(supChat1.body.queryRecord.addedMachines[0].id, 'M-22');

  const supChat2 = await httpJson('/api/supervisor/chat', {
    method: 'POST',
    headers: { Cookie: supCookie },
    body: JSON.stringify({ message: 'demand increased in 10% tomorrow' }),
  });
  assert.equal(supChat2.status, 201);
  assert.ok(supChat2.body.queryRecord.demandDeltaUnits > 0 || supChat2.body.queryRecord.demandDeltaPct > 0);

  const st2 = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.ok(st2.body.machines.some((m) => m.machineNumber === 22 && m.id === 'M-22'));
  assert.ok(st2.body.managerNotifications.some((n) => n.type === 'SUPERVISOR_CHATBOT_AI_UPDATE'));
});

test('7. Vercel Serverless Entrypoint (api/index.js) & vercel.json Configuration', async () => {
  const http = require('node:http');
  const vercelCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.ok(Array.isArray(vercelCfg.rewrites) && vercelCfg.rewrites.some((r) => r.destination === '/api/index.js'));
  assert.ok(vercelCfg.functions && vercelCfg.functions['api/index.js']);

  const srvMod = require('../src/server');
  assert.equal(typeof srvMod, 'function');
  const handler = require('../api/index.js');
  assert.equal(typeof handler, 'function');
  const srv = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    const rootRes = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' });
    assert.equal(rootRes.status, 302);
    const signinRes = await fetch(`http://127.0.0.1:${port}/signin`);
    assert.equal(signinRes.status, 200);
    const html = await signinRes.text();
    assert.ok(html.includes('Theme_logo.png'));
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('8. Worker Portal Single-View Navigation Config & Sub-Route Redirects', async () => {
  const wIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-501', password: 'workerpass' }),
  });
  assert.equal(wIn.status, 200);
  const workerCookie = wIn.headers.get('set-cookie').split(';')[0];

  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  assert.equal(mIn.status, 200);
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  for (const subRoute of ['/mission', '/prediction', '/predictions', '/workflow', '/machines', '/dashboard/mission', '/worker/overview']) {
    const rWorker = await fetch(`${baseUrl}${subRoute}`, { headers: { Cookie: workerCookie }, redirect: 'manual' });
    assert.equal(rWorker.status, 302, `Expected worker sub-route ${subRoute} to redirect`);
    assert.equal(rWorker.headers.get('location'), '/');
  }

  const rMgrPred = await fetch(`${baseUrl}/prediction`, { headers: { Cookie: mgrCookie }, redirect: 'manual' });
  assert.equal(rMgrPred.status, 302);
  assert.equal(rMgrPred.headers.get('location'), '/?module=impact');

  const dashHtml = await fetch(`${baseUrl}/`, { headers: { Cookie: workerCookie } }).then((r) => r.text());
  assert.ok(dashHtml.includes('id="worker-static-header"'));
  assert.ok(dashHtml.includes('Worker Operations Overview'));
  assert.ok(dashHtml.includes('ROLE_NAV_CONFIG'));
});

test('9. Team Roster New Joiners, Secure TEMP_API Weather (Guntur Fallback + Geo), Stock Widget API & Flexible CSV Analytics', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  assert.equal(mIn.status, 200);
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  const wIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-501', password: 'workerpass' }),
  });
  assert.equal(wIn.status, 200);
  const workerCookie = wIn.headers.get('set-cookie').split(';')[0];

  // Roster endpoint blocked for workers, accessible to managers with newly joined worker + supervisor
  const wRoster = await httpJson('/api/roster', { headers: { Cookie: workerCookie } });
  assert.equal(wRoster.status, 403);

  const mRoster = await httpJson('/api/roster', { headers: { Cookie: mgrCookie } });
  assert.equal(mRoster.status, 200);
  assert.ok(mRoster.body.roster.some((p) => p.employeeId === 'EMP-501' && p.role === 'worker' && p.isNew === true));
  assert.ok(mRoster.body.roster.some((p) => p.email === 'sup.floor@ai-plant.io' && p.role === 'supervisor' && p.isNew === true));

  // Ambient weather defaults to Guntur, Andhra Pradesh, India (16.3067, 80.4365) without leaking TEMP_API
  const gunturWeather = await httpJson('/api/weather/ambient', { headers: { Cookie: mgrCookie } });
  assert.equal(gunturWeather.status, 200);
  assert.equal(gunturWeather.body.sourceMode, 'default_guntur');
  assert.equal(Math.round(gunturWeather.body.lat * 100) / 100, 16.31);
  assert.ok(Number.isFinite(gunturWeather.body.tempC));
  assert.equal(JSON.stringify(gunturWeather.body).includes(process.env.TEMP_API || '__NO_KEY__'), false);

  // Geo weather endpoint accepts valid coordinates
  const geoWeather = await httpJson('/api/weather/ambient?lat=17.385&lon=78.4867', { headers: { Cookie: mgrCookie } });
  assert.equal(geoWeather.status, 200);
  assert.equal(geoWeather.body.sourceMode, 'geolocation');
  assert.ok(Number.isFinite(geoWeather.body.tempC));

  // Stock & Demand/Supply widget API supports Top 10 Global Companies (AAPL, MSFT, NVDA, etc.) & live search
  const stockAapl = await httpJson('/api/market/stock?symbol=AAPL', { headers: { Cookie: mgrCookie } });
  assert.equal(stockAapl.status, 200);
  assert.equal(stockAapl.body.symbol, 'AAPL');
  assert.ok(stockAapl.body.price > 0);
  assert.ok(stockAapl.body.demandRateUnitsPerHr > 0);
  assert.ok(stockAapl.body.supplyRateUnitsPerHr > 0);
  assert.equal(stockAapl.body.top10.length, 10);

  const stockSearch = await httpJson('/api/market/stock?q=NVIDIA', { headers: { Cookie: mgrCookie } });
  assert.equal(stockSearch.status, 200);
  assert.equal(stockSearch.body.symbol, 'NVDA');
  assert.ok(stockSearch.body.demandRateUnitsPerHr > 0);
  assert.ok(stockSearch.body.supplyRateUnitsPerHr > 0);

  // Arbitrary general CSV schema works cleanly on /api/predictions/analyze-csv
  const customCsv = 'Category,Product,Demand,Status\nEV Motors,Stator Core,120,Active\nPowertrain,Rotor Shaft,165,Urgent\nBattery,Cooling Plate,95,Normal\nEV Motors,Busbar,190,Active';
  const genPred = await httpJson('/api/predictions/analyze-csv', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ csvText: customCsv, filename: 'general_demand.csv', commitDataset: false }),
  });
  assert.equal(genPred.status, 200);
  assert.equal(genPred.body.isCustomCsvSchema, true);
});

test('10. Global Real-Time Sync (SSE /api/events), Chatbot "Machine 16 is not working" -> Offline Status & Escalation Persistence', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  assert.equal(mIn.status, 200);
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  const supIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'supervisor', factoryCode: '988573', identifier: 'sup.floor@ai-plant.io', password: 'suppassword' }),
  });
  assert.equal(supIn.status, 200);
  const supCookie = supIn.headers.get('set-cookie').split(';')[0];

  const wIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-501', password: 'workerpass' }),
  });
  assert.equal(wIn.status, 200);
  const workerCookie = wIn.headers.get('set-cookie').split(';')[0];

  // Open SSE connection as Manager before Supervisor sends breakdown message
  const sseAbort = new AbortController();
  const sseResp = await fetch(`${baseUrl}/api/events`, {
    headers: { Cookie: mgrCookie },
    signal: sseAbort.signal,
  });
  assert.equal(sseResp.status, 200);
  const reader = sseResp.body.getReader();
  const dec = new TextDecoder();

  let sseBuffer = '';
  const readUntilMatch = async (needle) => {
    const start = Date.now();
    while (!sseBuffer.includes(needle) && Date.now() - start < 4000) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += dec.decode(value, { stream: true });
    }
    return sseBuffer.includes(needle);
  };

  assert.ok(await readUntilMatch('event: connected'), 'Expected SSE connected handshake');

  // Supervisor reports "Machine 16 is not working" via Chatbot
  const chatFail = await httpJson('/api/supervisor/chat', {
    method: 'POST',
    headers: { Cookie: supCookie },
    body: JSON.stringify({ message: 'Machine 16 is not working' }),
  });
  assert.equal(chatFail.status, 201);
  assert.ok(chatFail.body.queryRecord.failedMachines.some((m) => m.id === 'M-16'));
  assert.ok(chatFail.body.queryRecord.createdEscalations.length >= 1);

  // Verify Manager SSE stream received instant state_updated broadcast
  assert.ok(await readUntilMatch('event: state_updated'), 'Expected instant SSE state_updated push');
  sseAbort.abort();

  // Verify synchronized state across Manager AND Worker views without logout/login
  const mgrState = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  const m16Mgr = mgrState.body.machines.find((m) => m.id === 'M-16');
  assert.equal(m16Mgr.operationalStatus, 'Offline / Maintenance Required');
  assert.ok(mgrState.body.escalations.some((e) => e.machineId === 'M-16' && e.status === 'Open'));
  assert.ok(mgrState.body.machineIncidents.some((i) => i.machineId === 'M-16' && i.status === 'Awaiting Manager'));

  const workerState = await httpJson('/api/state', { headers: { Cookie: workerCookie } });
  const m16Worker = workerState.body.workerView.machines.find((m) => m.id === 'M-16');
  assert.equal(m16Worker.operationalStatus, 'Offline / Maintenance Required');

  // Manager resolves escalation -> M-16 restores back Online
  const escId = mgrState.body.escalations.find((e) => e.machineId === 'M-16' && e.status === 'Open').escalationId;
  const resolved = await httpJson(`/api/escalations/${escId}`, {
    method: 'PATCH',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ status: 'Resolved', resolutionDetails: 'Replaced sensor relay and verified rotor balance' }),
  });
  assert.equal(resolved.status, 200);
  const afterResolve = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(afterResolve.body.machines.find((m) => m.id === 'M-16').operationalStatus, 'Online');
});

test('11. 10-Language Localization Bundle (/fg-i18n-fx.js), Post-Login Switcher & Parallax UI Hooks', async () => {
  const fxRes = await fetch(`${baseUrl}/fg-i18n-fx.js`);
  assert.equal(fxRes.status, 200);
  const fxJs = await fxRes.text();
  for (const langCode of ['en', 'hi', 'te', 'ta', 'kn', 'ml', 'or', 'mr', 'bn', 'gu']) {
    assert.ok(fxJs.includes(`${langCode}:`), `Missing language entry for ${langCode}`);
  }
  assert.ok(fxJs.includes('initParallaxAndGlowFX'));
  assert.ok(fxJs.includes('translateElementTree'));

  const authHtml = await fetch(`${baseUrl}/signin`).then((r) => r.text());
  assert.ok(authHtml.includes('id="languageSelector"'));
  assert.ok(authHtml.includes('/fg-i18n-fx.js'));
  assert.ok(authHtml.includes('value="gu"'));

  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];
  const dashHtml = await fetch(`${baseUrl}/`, { headers: { Cookie: mgrCookie } }).then((r) => r.text());
  assert.ok(dashHtml.includes('id="hud-lang-select"'));
  assert.ok(dashHtml.includes('applyDashboardLanguage'));
  assert.ok(dashHtml.includes('/fg-i18n-fx.js'));
  assert.ok(dashHtml.includes('value="or"'));
});

test('12. 6-Role Demo Directory, Supervisor Issue->Specialist Auto-Dispatch, Worker Accept & Go / Reject & Reassign', async () => {
  const demoDir = await httpJson('/api/auth/demo-workers');
  assert.equal(demoDir.status, 200);
  assert.equal(demoDir.body.workers.length, 6);
  const expectedRoles = ['Fabricator', 'Electrician', 'Mechanical Technician', 'Hydraulics Specialist', 'Welder', 'Quality Inspector'];
  for (const r of expectedRoles) {
    assert.ok(demoDir.body.workers.some((w) => w.roleLabel === r), `Missing demo role ${r}`);
  }

  const authHtml = await fetch(`${baseUrl}/signin`).then((r) => r.text());
  assert.ok(authHtml.includes('id="demo-worker-credentials"'));
  for (const r of expectedRoles) {
    assert.ok(authHtml.includes(r), `Expected ${r} in top-left demo worker table`);
  }

  // Verify all 6 specialist demo credentials can sign in immediately
  const cookiesById = {};
  for (const w of demoDir.body.workers) {
    const login = await httpJson('/api/auth/signin', {
      method: 'POST',
      body: JSON.stringify({ role: 'worker', employeeId: w.employeeId, password: w.password }),
    });
    assert.equal(login.status, 200, `Expected 200 login for ${w.employeeId}`);
    cookiesById[w.employeeId] = login.headers.get('set-cookie').split(';')[0];
  }

  const supIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'supervisor', factoryCode: '988573', identifier: 'sup.floor@ai-plant.io', password: 'suppassword' }),
  });
  const supCookie = supIn.headers.get('set-cookie').split(';')[0];

  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  // Supervisor logs welding issue on Machine 16 -> routes specifically to Welder EMP-120
  const chatWeld = await httpJson('/api/supervisor/chat', {
    method: 'POST',
    headers: { Cookie: supCookie },
    body: JSON.stringify({ message: 'Machine 16 has a welding seam issue' }),
  });
  assert.equal(chatWeld.status, 201);
  assert.equal(chatWeld.body.queryRecord.analysis.requiredSpecialty, 'Welder');
  assert.ok(chatWeld.body.queryRecord.createdDispatches.length >= 1);
  const dsp = chatWeld.body.queryRecord.createdDispatches[0];
  assert.equal(dsp.assignedWorkerId, 'EMP-120');
  assert.equal(dsp.machineId, 'M-16');

  // EMP-120 sees actionable dispatch on Worker view
  const emp120State = await httpJson('/api/state', { headers: { Cookie: cookiesById['EMP-120'] } });
  const visibleDsp = emp120State.body.workerView.dispatches.find((d) => d.dispatchId === dsp.dispatchId);
  assert.ok(visibleDsp, 'Expected dispatch visible to Welder EMP-120');
  assert.equal(visibleDsp.status, 'Pending');

  // EMP-120 rejects dispatch with reason -> Manager notified -> Supervisor reassigns -> replacement Accepts & Goes
  const rejRes = await httpJson(`/api/dispatches/${dsp.dispatchId}/respond`, {
    method: 'POST',
    headers: { Cookie: cookiesById['EMP-120'] },
    body: JSON.stringify({ decision: 'reject', reason: 'Busy on plasma weld cell' }),
  });
  assert.equal(rejRes.status, 200);
  assert.equal(rejRes.body.dispatch.status, 'Declined');
  assert.equal(rejRes.body.dispatch.declineReason, 'Busy on plasma weld cell');

  const mgrAfterRej = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.ok(mgrAfterRej.body.managerNotifications.some((n) => n.type === 'WORKER_DISPATCH_REJECTED' && n.dispatchId === dsp.dispatchId));

  // Supervisor reassigns declined dispatch
  const reass = await httpJson(`/api/dispatches/${dsp.dispatchId}/reassign`, {
    method: 'POST',
    headers: { Cookie: supCookie },
    body: JSON.stringify({}),
  });
  assert.equal(reass.status, 200);
  const nextWorkerId = reass.body.dispatch.assignedWorkerId;
  assert.notEqual(nextWorkerId, 'EMP-120');
  assert.equal(reass.body.dispatch.status, 'Pending');

  // Replacement worker clicks Accept & Go
  const accRes = await httpJson(`/api/dispatches/${dsp.dispatchId}/respond`, {
    method: 'POST',
    headers: { Cookie: cookiesById[nextWorkerId] || supCookie },
    body: JSON.stringify({ decision: 'accept' }),
  });
  assert.equal(accRes.status, 200);
  assert.equal(accRes.body.dispatch.status, 'Accepted / In Progress');

  const mgrFinal = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.ok(mgrFinal.body.managerNotifications.some((n) => n.type === 'WORKER_DISPATCH_ACCEPTED' && n.dispatchId === dsp.dispatchId));

  // Verify Hydraulics Specialist routing as well
  const chatHyd = await httpJson('/api/supervisor/chat', {
    method: 'POST',
    headers: { Cookie: supCookie },
    body: JSON.stringify({ message: 'Machine 12 has a hydraulic oil leak' }),
  });
  assert.equal(chatHyd.status, 201);
  assert.equal(chatHyd.body.queryRecord.createdDispatches[0].assignedWorkerId, 'EMP-129');
});

test('13. Zero TCS/Tata Branding, Static Layer Isolation, and Role Broadcast to Newly Signed-Up Electrician Engineer', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  const supIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'supervisor', factoryCode: '988573', identifier: 'sup.floor@ai-plant.io', password: 'suppassword' }),
  });
  const supCookie = supIn.headers.get('set-cookie').split(';')[0];

  // Confirm auth.html & factoryguard.html strip TCS/Tata branding and keep layered bg/fg containers
  const authHtml = await fetch(`${baseUrl}/signup`).then((r) => r.text());
  assert.equal(/\btcs\b/i.test(authHtml), false, 'auth.html should not contain TCS branding');
  assert.equal(/\btata\b/i.test(authHtml), false, 'auth.html should not contain Tata branding');
  assert.ok(authHtml.includes('id="auth-bg-layer"'));
  assert.ok(authHtml.includes('id="auth-foreground-shell"'));
  assert.ok(authHtml.includes('showDemoWorkers = false'));

  const dashHtml = await fetch(`${baseUrl}/`, { headers: { Cookie: mgrCookie } }).then((r) => r.text());
  assert.equal(/\btcs\b/i.test(dashHtml), false, 'factoryguard.html should not contain TCS branding');
  assert.equal(/\btata\b/i.test(dashHtml), false, 'factoryguard.html should not contain Tata branding');
  assert.ok(dashHtml.includes('AI INVENTORY // SMART PLANT A'));
  assert.ok(dashHtml.includes('id="fg-bg-layer"'));
  assert.ok(dashHtml.includes('id="fg-foreground-shell"'));
  assert.ok(dashHtml.includes('id="stock-search-input"'));
  assert.ok(dashHtml.includes('NVDA'));

  // Supervisor requests "I need an electrician at M-16" via AI Ops Chatbot
  const chatElec = await httpJson('/api/supervisor/chat', {
    method: 'POST',
    headers: { Cookie: supCookie },
    body: JSON.stringify({ message: 'I need an electrician at M-16' }),
  });
  assert.equal(chatElec.status, 201);
  assert.equal(chatElec.body.queryRecord.analysis.targetRoleKey, 'electrician_engineer');
  assert.ok(chatElec.body.queryRecord.createdRoleNotifications.length >= 1);
  const roleNotif = chatElec.body.queryRecord.createdRoleNotifications[0];
  assert.equal(roleNotif.targetRole, 'electrician_engineer');
  assert.equal(roleNotif.machineId, 'M-16');
  assert.ok(roleNotif.actionText.includes('M-16'));

  // Brand-new Electrician Engineer creates account AFTER the chatbot message was sent
  const newElecUp = await httpJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({
      role: 'worker',
      employeeId: 'EMP-916',
      factoryCode: '988573',
      skill: 'Electrician',
      shift: 'Day',
      password: 'elecpass123',
      fullName: 'Kiran Electrician',
    }),
  });
  assert.equal(newElecUp.status, 201);
  const newElecCookie = newElecUp.headers.get('set-cookie').split(';')[0];

  // Newly created Electrician Engineer immediately sees the pending M-16 alert AND dispatch
  const newElecState = await httpJson('/api/state', { headers: { Cookie: newElecCookie } });
  assert.equal(newElecState.body.workerView.roleKey, 'electrician_engineer');
  assert.ok(
    newElecState.body.workerView.notifications.some(
      (n) => n.targetRole === 'electrician_engineer' && n.machineId === 'M-16'
    ),
    'Newly registered Electrician account must immediately see pending electrician_engineer notifications'
  );
  const elecDispatch = newElecState.body.workerView.dispatches.find(
    (d) => d.targetRole === 'electrician_engineer' && d.machineId === 'M-16'
  );
  assert.ok(elecDispatch, 'Newly registered Electrician should receive actionable role dispatch');

  // New Electrician accepts the dispatch in real time
  const accElec = await httpJson(`/api/dispatches/${elecDispatch.dispatchId}/respond`, {
    method: 'POST',
    headers: { Cookie: newElecCookie },
    body: JSON.stringify({ decision: 'accept' }),
  });
  assert.equal(accElec.status, 200);
  assert.equal(accElec.body.dispatch.status, 'Accepted / In Progress');
  assert.equal(accElec.body.dispatch.assignedWorkerId, 'EMP-916');
});

test('14. Custom Machine Fleet Upload (CSV & JSON), Real-Time Replacement, Company Onboarding Submission & Demo Reset', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  const supIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'supervisor', factoryCode: '988573', identifier: 'sup.floor@ai-plant.io', password: 'suppassword' }),
  });
  const supCookie = supIn.headers.get('set-cookie').split(';')[0];

  const wIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-101', password: 'worker101' }),
  });
  const workerCookie = wIn.headers.get('set-cookie').split(';')[0];

  // 1. Default Demo Data indicator initially active & UI hooks present
  const stDefault = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(stDefault.body.fleetMeta.isCustom, false);
  assert.equal(stDefault.body.fleetMeta.modeLabel, 'Default Demo Data — Sample Fleet');

  const dashHtml = await fetch(`${baseUrl}/`, { headers: { Cookie: mgrCookie } }).then((r) => r.text());
  assert.ok(dashHtml.includes('Default Demo Data — Sample Fleet'));
  assert.ok(dashHtml.includes("Upload Your Company's Machines Data"));
  assert.ok(dashHtml.includes('Submit Company &amp; Machine Capabilities'));
  assert.ok(dashHtml.includes('id="company-onboarding-modal"'));

  // 2. Sample Template download works
  const tplRes = await fetch(`${baseUrl}/api/fleet/template`, { headers: { Cookie: mgrCookie } });
  assert.equal(tplRes.status, 200);
  const tplCsv = await tplRes.text();
  assert.ok(tplCsv.includes('Machine ID,Machine Name,Type/Category'));

  // 3. Invalid/empty upload rejected without breaking active fleet
  const badUpload = await httpJson('/api/fleet/upload', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ rawText: '   ', filename: 'empty.csv' }),
  });
  assert.equal(badUpload.status, 400);

  // 4. Upload custom 4-machine CSV -> replaces fleet immediately across Manager & Worker & AI Chatbot
  const customCsv = [
    'Machine ID,Machine Name,Type/Category,Sector,Capacity/Load,Status,Assigned Workers,Capabilities',
    'CU-01,Aero 5-Axis Mill,CNC-5Axis,Line 1,140/60,Online,"EMP-106, EMP-109","Titanium Profiling"',
    'CU-02,Hydraulic Press 600T,Press-Form,Line 2,120/80,Online,"EMP-101","Deep Draw Forming"',
    'CU-03,Laser Seam Cell,Weld-Frame,Line 2,100/45,Online,"EMP-120","Fiber Laser Weld"',
    'CU-04,CMM Quality Bench,Assembly-QA,Line 3,90/30,Online,"EMP-107","ISO Scan"',
  ].join('\n');

  const csvUp = await httpJson('/api/fleet/upload', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ rawText: customCsv, filename: 'apex_machines.csv' }),
  });
  assert.equal(csvUp.status, 200);
  assert.equal(csvUp.body.machinesCount, 4);
  assert.equal(csvUp.body.fleetMeta.isCustom, true);
  assert.equal(csvUp.body.fleetMeta.modeLabel, 'Custom Company Fleet Active');

  const stCustomMgr = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(stCustomMgr.body.machines.length, 4);
  assert.equal(stCustomMgr.body.workforceOverview.machineWorkerMap.length, 4);
  assert.equal(stCustomMgr.body.workforceOverview.machineWorkerMap[1].id, 'CU-02');
  assert.equal(stCustomMgr.body.workforceOverview.machineWorkerMap[1].capabilities, 'Deep Draw Forming');

  const stCustomWorker = await httpJson('/api/state', { headers: { Cookie: workerCookie } });
  assert.equal(stCustomWorker.body.workerView.machines.length, 4);
  assert.equal(stCustomWorker.body.workerView.fleetMeta.modeLabel, 'Custom Company Fleet Active');

  // Chatbot acts against the newly uploaded custom machines (#2 -> CU-02)
  const chatCustom = await httpJson('/api/supervisor/chat', {
    method: 'POST',
    headers: { Cookie: supCookie },
    body: JSON.stringify({ message: 'Machine 2 has a fabrication frame issue' }),
  });
  assert.equal(chatCustom.status, 201);
  assert.equal(chatCustom.body.queryRecord.failedMachines[0].id, 'CU-02');

  // 5. Upload custom 2-machine JSON
  const jsonUp = await httpJson('/api/fleet/upload', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({
      filename: 'compact_plant.json',
      rawText: JSON.stringify([
        { 'Machine ID': 'JN-10', 'Machine Name': 'JSON Lathe Alpha', 'Type/Category': 'CNC-5Axis', 'Capacity/Load': '100/40', Status: 'Online', 'Assigned Workers': 'EMP-106', Capabilities: 'Precision Turning' },
        { 'Machine ID': 'JN-20', 'Machine Name': 'JSON Tester Beta', 'Type/Category': 'Assembly-QA', 'Capacity/Load': '80/20', Status: 'Online', 'Assigned Workers': 'EMP-107', Capabilities: 'Calibration' },
      ]),
    }),
  });
  assert.equal(jsonUp.status, 200);
  assert.equal(jsonUp.body.machinesCount, 2);

  // 6. Submit Real-Time Company & Machine Capabilities Onboarding Integration
  const onbRes = await httpJson('/api/integrations/submit', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({
      companyName: 'Meridian Aero Components',
      industryType: 'Aerospace Precision Manufacturing',
      numberOfMachines: 24,
      capabilitiesSummary: '5-Axis CNC, EDM Wire Cut, Vacuum Heat Treat',
      telemetryApiLink: 'https://erp.meridian.example/api/machines',
      contactEmail: 'ops@meridian.example',
    }),
  });
  assert.equal(onbRes.status, 201);
  assert.equal(onbRes.body.integration.companyName, 'Meridian Aero Components');

  const stAfterOnb = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.ok(stAfterOnb.body.companyIntegrations.some((i) => i.companyName === 'Meridian Aero Components'));
  const stWorkerOnb = await httpJson('/api/state', { headers: { Cookie: workerCookie } });
  assert.equal(stWorkerOnb.body.companyIntegrations, undefined);

  // 7. Reset to Default Demo Fleet restores all 20 default machines & badge
  const rstRes = await httpJson('/api/fleet/reset', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
  });
  assert.equal(rstRes.status, 200);
  assert.equal(rstRes.body.machinesCount, 20);
  assert.equal(rstRes.body.fleetMeta.isCustom, false);
  assert.equal(rstRes.body.fleetMeta.modeLabel, 'Default Demo Data — Sample Fleet');
});

test('15. Worker Roster Upload (CSV & JSON), Current DB Workers Fallback, Mismatch Banner & Auto-Assign on Login', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  assert.equal(mIn.status, 200);
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  // 1. Initially custom worker roster is false and Current Registered Database Workers contains EMP-101
  const initState = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(initState.status, 200);
  assert.equal(initState.body.workerMeta.isCustom, false);
  const regWorkers = initState.body.registeredWorkers || [];
  assert.ok(regWorkers.some((w) => w.employeeId === 'EMP-101' && w.fullName.includes('Arjun Verma')));
  assert.ok(regWorkers.every((w) => w.portalStatus === 'Active / Logged In' || w.portalStatus === 'Pending Portal Login'));

  const dashHtml = await fetch(`${baseUrl}/`, { headers: { Cookie: mgrCookie } }).then((r) => r.text());
  assert.ok(dashHtml.includes('Upload Workers Data (CSV / JSON)'));
  assert.ok(dashHtml.includes('Download Sample Worker Template'));
  assert.ok(dashHtml.includes('Current Registered Database Workers'));
  assert.ok(dashHtml.includes('Your uploaded machine data references more workers than are currently in the database.'));

  // 2. Worker CSV & JSON template endpoints return HTTP 200 with required columns
  const tplCsv = await fetch(`${baseUrl}/api/workers/template`, { headers: { Cookie: mgrCookie } });
  assert.equal(tplCsv.status, 200);
  const tplCsvText = await tplCsv.text();
  assert.ok(tplCsvText.includes('Full Name,Employee ID,Email,Skill / Specialty,Shift,Assigned Machine/Zone'));

  const tplJson = await fetch(`${baseUrl}/api/workers/template?format=json`, { headers: { Cookie: mgrCookie } });
  assert.equal(tplJson.status, 200);

  // 3. Upload a 2-machine custom fleet CSV referencing 0 workers -> workerMismatch.hasMismatch === true across Manager & Worker
  const zeroWorkerFleetCsv = [
    'Machine ID,Machine Name,Type/Category,Sector,Capacity/Load,Status,Assigned Workers,Capabilities',
    'CM-01,Hydraulic Cell One,Hydraulics,Sector A,120/90,Online,,High-pressure hydraulic forming',
    'CM-02,CNC Precision Two,CNC-5Axis,Sector B,100/75,Online,,5-axis aerospace milling',
  ].join('\n');
  const fltUp = await httpJson('/api/fleet/upload', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ filename: 'zero_worker_fleet.csv', rawText: zeroWorkerFleetCsv }),
  });
  assert.equal(fltUp.status, 200);
  assert.equal(fltUp.body.machinesCount, 2);

  const mgrMismatchState = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(mgrMismatchState.body.workerMismatch.hasMismatch, true);

  // 4. Specialist EMP-102 signs into Worker Portal -> Active / Logged In & auto-assigned to CM-01 or CM-02
  const w102In = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-102', password: 'worker102' }),
  });
  assert.equal(w102In.status, 200);
  const w102Cookie = w102In.headers.get('set-cookie').split(';')[0];

  const w102State = await httpJson('/api/state', { headers: { Cookie: w102Cookie } });
  assert.equal(w102State.status, 200);
  assert.equal(w102State.body.workerView.workerMismatch.hasMismatch, true);

  const mgrAfterW102 = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  const emp102Rec = mgrAfterW102.body.registeredWorkers.find((w) => w.employeeId === 'EMP-102');
  assert.ok(emp102Rec);
  assert.equal(emp102Rec.hasLoggedIn, true);
  assert.equal(emp102Rec.portalStatus, 'Active / Logged In');
  assert.ok(['CM-01', 'CM-02'].includes(emp102Rec.assignedMachineId), `Expected EMP-102 auto-assigned to CM-01 or CM-02, got ${emp102Rec.assignedMachineId}`);

  // 5. Validation rejects empty worker upload with 400
  const emptyUp = await httpJson('/api/workers/upload', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ filename: 'empty.csv', rawText: '   \n  ' }),
  });
  assert.equal(emptyUp.status, 400);

  // 6. Upload 2-worker CSV mapping EMP-201 -> CM-01 and EMP-202 -> CM-02
  const workersCsv = [
    'Full Name,Employee ID,Email,Skill / Specialty,Shift,Assigned Machine/Zone',
    'Rohan Kulkarni,EMP-201,rohan.k@company.io,Hydraulics Specialist,Day,CM-01',
    'Meera Iyer,EMP-202,meera.i@company.io,CNC Machinist,Night,CM-02',
  ].join('\n');
  const wCsvRes = await httpJson('/api/workers/upload', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ filename: 'plant_workers.csv', rawText: workersCsv }),
  });
  assert.equal(wCsvRes.status, 200);
  assert.equal(wCsvRes.body.workerMeta.isCustom, true);
  assert.equal(wCsvRes.body.uploadedCount, 2);
  assert.equal(wCsvRes.body.workerMismatch.hasMismatch, false);

  const mgrAfterCsv = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  const cm01 = mgrAfterCsv.body.machines.find((m) => m.id === 'CM-01');
  const cm02 = mgrAfterCsv.body.machines.find((m) => m.id === 'CM-02');
  assert.ok(cm01.assignedMembers.includes('EMP-201'));
  assert.ok(cm02.assignedMembers.includes('EMP-202'));
  assert.ok(cm01.assignedMembers.length >= 1);
  assert.ok(cm02.assignedMembers.length >= 1);
  const emp201BeforeSignin = mgrAfterCsv.body.registeredWorkers.find((w) => w.employeeId === 'EMP-201');
  assert.equal(emp201BeforeSignin.portalStatus, 'Pending Portal Login');

  // 7. JSON worker upload also succeeds and registers EMP-203
  const wJsonRes = await httpJson('/api/workers/upload', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({
      filename: 'extra_workers.json',
      rawText: JSON.stringify([
        {
          'Full Name': 'Karthik Nair',
          'Employee ID': 'EMP-203',
          Email: 'karthik.n@company.io',
          'Skill / Specialty': 'Quality Inspector',
          Shift: 'Day',
          'Assigned Machine/Zone': 'CM-02',
        },
      ]),
    }),
  });
  assert.equal(wJsonRes.status, 200);
  assert.equal(wJsonRes.body.workerMeta.isCustom, true);
  assert.equal(wJsonRes.body.uploadedCount, 1);

  // 8. Reset fleet restores default 20 machines cleanly
  const rstRes = await httpJson('/api/fleet/reset', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
  });
  assert.equal(rstRes.status, 200);
  assert.equal(rstRes.body.machinesCount, 20);
});

test('16. Dynamic CSV Status Recognition (40 Machines) & Strict Skill-Matched Dispatch (Zero Fabricator Fallback)', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  assert.equal(mIn.status, 200);
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  // Build 40-machine realistic plant CSV with Operational, Under Maintenance, Electrical Fault, Hydraulic Failure, Required_Specialty, and custom status
  const rows = [
    'Machine_ID,Machine_Name,Type/Category,Zone,Capacity/Load,Operational_Status,Required_Specialty,Capabilities',
    'M-401,High-Voltage Busbar Line,Induction-Cell,Zone A,120/80,Electrical Fault,,HV Induction & PLC Wiring',
    'M-402,Twin Cylinder Forge Press,Hydraulic-Press,Zone B,150/90,Hydraulic Failure,,High-Pressure Hydraulic Forming',
    'M-403,5-Axis Impeller Spindle,CNC-5Axis,Zone B,120/70,Under Maintenance,,Precision 5-Axis Milling',
    'M-404,Automated Seam Weld Cell,Weld-Frame,Zone A,100/60,Under Maintenance,Welder,Plasma Structural Seam Weld',
    'M-405,Optical CMM Metrology Rig,Assembly-QA,Zone C,100/50,Under Maintenance,Quality Inspector,ISO Dimensional Laser Calibration',
    'M-406,Chassis Stamp Press,Press-Form,Zone A,140/85,Under Maintenance,Fabricator,Heavy Sheet Stamping',
    'M-407,Cryo Thermal Enclosure,Thermal-Chamber,Zone C,100/40,Thermal Hold,,Thermal Cycle Diagnostics',
  ];
  for (let i = 8; i <= 40; i++) {
    rows.push(`M-${400 + i},Production Unit ${i},CNC-5Axis,Zone ${i % 2 === 0 ? 'B' : 'A'},100/55,Operational,,Standard Production Cell ${i}`);
  }

  const up40 = await httpJson('/api/fleet/upload', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ filename: 'plant_40_fleet.csv', rawText: rows.join('\n') }),
  });
  assert.equal(up40.status, 200);
  assert.equal(up40.body.machinesCount, 40);
  assert.equal(up40.body.statusSummary.totalCount, 40);
  assert.equal(up40.body.statusSummary.operationalCount, 33);
  assert.equal(up40.body.statusSummary.nonOperationalCount, 7);
  assert.equal(up40.body.dispatchSummary.dispatchedCount, 7);

  // Verify Manager state shows exact 40 count + strict skill-matched assignments (NO Arjun Verma EMP-101 on M-401..M-405/M-407)
  const mgrSt = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(mgrSt.body.machines.length, 40);
  assert.equal(mgrSt.body.statusSummary.operationalCount, 33);

  const byId = new Map(mgrSt.body.machines.map((m) => [m.id, m]));
  assert.equal(byId.get('M-401').operationalStatus, 'Electrical Fault');
  assert.equal(byId.get('M-401').requiredSpecialty, 'Electrician');
  assert.ok(byId.get('M-401').assignedMembers.includes('EMP-102'), 'Electrical Fault must route to Priya Nair EMP-102');
  assert.equal(byId.get('M-401').assignedMembers.includes('EMP-101'), false, 'Electrical Fault must NOT default to Fabricator EMP-101');

  assert.equal(byId.get('M-402').operationalStatus, 'Hydraulic Failure');
  assert.equal(byId.get('M-402').requiredSpecialty, 'Hydraulics Specialist');
  assert.ok(byId.get('M-402').assignedMembers.includes('EMP-129'), 'Hydraulic Failure must route to Sandeep Yadav EMP-129');
  assert.equal(byId.get('M-402').assignedMembers.includes('EMP-101'), false);

  assert.equal(byId.get('M-403').operationalStatus, 'Under Maintenance');
  assert.equal(byId.get('M-403').requiredSpecialty, 'Mechanical Technician');
  assert.ok(byId.get('M-403').assignedMembers.includes('EMP-112'), 'Under Maintenance must route to Rahul Sharma EMP-112');
  assert.equal(byId.get('M-403').assignedMembers.includes('EMP-101'), false);

  assert.equal(byId.get('M-404').requiredSpecialty, 'Welder');
  assert.ok(byId.get('M-404').assignedMembers.includes('EMP-120'), 'Welder must route to Manoj Kumar EMP-120');

  assert.equal(byId.get('M-405').requiredSpecialty, 'Quality Inspector');
  assert.ok(byId.get('M-405').assignedMembers.includes('EMP-107'), 'Quality Inspector must route to Meera Krishnan EMP-107');

  assert.equal(byId.get('M-406').requiredSpecialty, 'Fabricator');
  assert.ok(byId.get('M-406').assignedMembers.length >= 1, 'Fabricator row routes strictly to an active Fabricator specialist');
  const m406Assignee = (mgrSt.body.registeredWorkers || []).find((w) => byId.get('M-406').assignedMembers.includes(w.employeeId));
  assert.ok(m406Assignee && /fabricat/i.test(m406Assignee.skill), `Expected Fabricator specialist for M-406, got ${m406Assignee?.skill}`);

  // Also verify strict 1-to-1 routing across clean 6-specialist roster with all 6 specialists Available
  const { dispatchFleetFaultsBySkill } = require('../src/engines/autonomousEngine');
  const cleanPool = [
    { employeeId: 'EMP-101', fullName: 'Arjun Verma', role: 'worker', skill: 'Fabricator', shift: 'Day', hasLoggedIn: true },
    { employeeId: 'EMP-102', fullName: 'Priya Nair', role: 'worker', skill: 'Electrician', shift: 'Day', hasLoggedIn: true },
    { employeeId: 'EMP-112', fullName: 'Rahul Sharma', role: 'worker', skill: 'Mechanical Technician', shift: 'Day', hasLoggedIn: true },
    { employeeId: 'EMP-129', fullName: 'Sandeep Yadav', role: 'worker', skill: 'Hydraulics Specialist', shift: 'Day', hasLoggedIn: true },
    { employeeId: 'EMP-120', fullName: 'Manoj Kumar', role: 'worker', skill: 'Welder', shift: 'Day', hasLoggedIn: true },
    { employeeId: 'EMP-107', fullName: 'Meera Krishnan', role: 'worker', skill: 'Quality Inspector', shift: 'Day', hasLoggedIn: true },
  ];
  const cleanState = {
    factoryCode: '988573',
    activeShift: 'Day',
    workers: cleanPool.map((w) => ({ ...w, availability: 'Available' })),
    machines: mgrSt.body.machines.slice(0, 6).map((m) => ({ ...m, assignedMembers: [] })),
  };
  dispatchFleetFaultsBySkill(cleanState, { uploadedBy: 'QA', filename: 'clean.csv', registeredPersonnel: cleanPool });
  assert.deepEqual(cleanState.machines[0].assignedMembers, ['EMP-102']);
  assert.deepEqual(cleanState.machines[1].assignedMembers, ['EMP-129']);
  assert.deepEqual(cleanState.machines[2].assignedMembers, ['EMP-112']);
  assert.deepEqual(cleanState.machines[3].assignedMembers, ['EMP-120']);
  assert.deepEqual(cleanState.machines[4].assignedMembers, ['EMP-107']);
  assert.deepEqual(cleanState.machines[5].assignedMembers, ['EMP-101']);

  assert.equal(byId.get('M-407').operationalStatus, 'Thermal Hold', 'Custom status string must be preserved');
  assert.equal(byId.get('M-407').requiredSpecialty, 'Mechanical Technician', 'Custom status must not fall back to Fabricator');

  // Verify individual Worker Portals show ONLY their skill-matched machines and actionable dispatches
  const priyaIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-102', password: 'worker102' }),
  });
  const priyaCookie = priyaIn.headers.get('set-cookie').split(';')[0];
  const priyaSt = await httpJson('/api/state', { headers: { Cookie: priyaCookie } });
  assert.ok(priyaSt.body.workerView.matchedMachines.some((m) => m.id === 'M-401'));
  assert.equal(priyaSt.body.workerView.matchedMachines.some((m) => m.id === 'M-402' || m.id === 'M-403'), false);
  const priyaDsp = priyaSt.body.workerView.dispatches.find((d) => d.machineId === 'M-401');
  assert.ok(priyaDsp, 'Priya Nair EMP-102 must see actionable dispatch for Electrical Fault M-401');
  assert.equal(priyaSt.body.workerView.dispatches.some((d) => d.machineId === 'M-402' || d.machineId === 'M-403'), false);

  // Priya clicks Accept & Go -> synced to Manager in real time
  const accPriya = await httpJson(`/api/dispatches/${priyaDsp.dispatchId}/respond`, {
    method: 'POST',
    headers: { Cookie: priyaCookie },
    body: JSON.stringify({ decision: 'accept' }),
  });
  assert.equal(accPriya.status, 200);
  assert.equal(accPriya.body.dispatch.status, 'Accepted / In Progress');

  // Arjun Verma (Fabricator EMP-101) ONLY sees Fabricator dispatches/machines, NOT Electrical Fault M-401, Hydraulic Failure M-402, or Under Maintenance M-403
  const arjunIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-101', password: 'worker101' }),
  });
  const arjunCookie = arjunIn.headers.get('set-cookie').split(';')[0];
  const arjunSt = await httpJson('/api/state', { headers: { Cookie: arjunCookie } });
  assert.equal(arjunSt.body.workerView.matchedMachines.some((m) => ['M-401', 'M-402', 'M-403', 'M-404', 'M-405', 'M-407'].includes(m.id)), false);
  assert.equal(arjunSt.body.workerView.dispatches.some((d) => ['M-401', 'M-402', 'M-403', 'M-407'].includes(d.machineId)), false);

  // Verify dashboard HTML contains dynamic status colors and MY SKILL-MATCHED MACHINES panel
  const dashHtml = await fetch(`${baseUrl}/`, { headers: { Cookie: mgrCookie } }).then((r) => r.text());
  assert.ok(dashHtml.includes('getMachineStatusStyle'));
  assert.ok(dashHtml.includes('MY SKILL-MATCHED MACHINES'));
  assert.ok(dashHtml.includes('05 MACHINES (${machCount})'));

  // Cleanly reset back to default 20-machine fleet
  const rstRes = await httpJson('/api/fleet/reset', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
  });
  assert.equal(rstRes.status, 200);
  assert.equal(rstRes.body.machinesCount, 20);
});

test('17. Company Intelligence & 20-Day Predictive Growth Engine (KPIs, Actions, 3 Charts & Live Ticker Sync)', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  assert.equal(mIn.status, 200);
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  const wIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-102', password: 'worker102' }),
  });
  assert.equal(wIn.status, 200);
  const workerCookie = wIn.headers.get('set-cookie').split(';')[0];

  // Worker blocked from manager predictive forecast API
  const wDenied = await httpJson('/api/predictions/company-forecast', {
    method: 'POST',
    headers: { Cookie: workerCookie },
    body: JSON.stringify({ companyQuery: 'NVDA' }),
  });
  assert.equal(wDenied.status, 403);

  // Manager runs 20-day forecast for Top-10 ticker NVDA
  const nvdaRes = await httpJson('/api/predictions/company-forecast', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ companyQuery: 'NVDA' }),
  });
  assert.equal(nvdaRes.status, 200);
  const fc = nvdaRes.body.forecast;
  assert.equal(fc.company.symbol, 'NVDA');
  assert.equal(fc.days.length, 20);
  assert.ok(fc.kpis.projected20DayDemandTotal > 0);
  assert.ok(Number.isFinite(fc.kpis.growthRatePct));
  assert.ok(fc.kpis.requiredWorkersCount >= 4);
  assert.ok(fc.kpis.currentRosterCount >= 6);
  assert.equal(fc.kpis.staffingDelta, fc.kpis.requiredWorkersCount - fc.kpis.currentRosterCount);
  assert.ok(fc.kpis.activeCustomerRunRatePerHr > 0);
  assert.ok(fc.kpis.standardCostPerUnitUsd > 0);
  assert.equal(fc.recommendedActions.length, 4);
  assert.equal(fc.resourceAllocation.length, 6);
  for (const sk of ['Fabricator', 'Electrician', 'Mechanical Technician', 'Hydraulics Specialist', 'Welder', 'Quality Inspector']) {
    assert.ok(fc.resourceAllocation.some((r) => r.skill === sk), `Missing ${sk} in Donut allocation`);
  }

  // Manager searches custom company name (Rivian Motors) and gets valid 20-day forecast + persistence in /api/state
  const custRes = await httpJson('/api/predictions/company-forecast', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ companyQuery: 'Rivian Motors' }),
  });
  assert.equal(custRes.status, 200);
  assert.equal(custRes.body.forecast.days.length, 20);
  assert.equal(custRes.body.forecast.recommendedActions.length, 4);

  const mgrSt = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(mgrSt.body.companyForecast.company.symbol, custRes.body.forecast.company.symbol);
  assert.equal(mgrSt.body.top10Companies.length, 10);

  // Verify dashboard HTML contains Company Selector, 20-day charts, Recommended Actions & Ticker link
  const dashHtml = await fetch(`${baseUrl}/`, { headers: { Cookie: mgrCookie } }).then((r) => r.text());
  assert.ok(dashHtml.includes('Select or Search Company'));
  assert.ok(dashHtml.includes('Generate 20-Day Forecast'));
  assert.ok(dashHtml.includes('AI RECOMMENDED ACTIONS'));
  assert.ok(dashHtml.includes('company-20d-bar-chart'));
  assert.ok(dashHtml.includes('company-20d-density-chart'));
  assert.ok(dashHtml.includes('company-20d-donut-chart'));
  assert.ok(dashHtml.includes('btn-stock-open-forecast'));
  assert.ok(dashHtml.includes('CSV Upload &amp; Data Analytics'));
});

test('18. Dedicated Remove CSV & Restore Default + Company Forecast Reset to Default (Preserves Auth Session & Syncs Across Roles)', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  assert.equal(mIn.status, 200);
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  const wIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-102', password: 'worker102' }),
  });
  assert.equal(wIn.status, 200);
  const workerCookie = wIn.headers.get('set-cookie').split(';')[0];

  // 1. Workers CSV Upload -> Remove CSV & Restore Default keeps session intact and removes custom uploaded workers
  const wCsv = [
    'Full Name,Employee ID,Email,Skill / Specialty,Shift,Assigned Machine/Zone',
    'Temp Worker One,EMP-881,tmp881@co.io,Electrician,Day,M-01',
    'Temp Worker Two,EMP-882,tmp882@co.io,Welder,Night,M-13',
  ].join('\n');
  const wUp = await httpJson('/api/workers/upload', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ filename: 'temp_workers.csv', rawText: wCsv }),
  });
  assert.equal(wUp.status, 200);
  assert.equal(wUp.body.workerMeta.isCustom, true);

  const wReset = await httpJson('/api/workers/reset', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
  });
  assert.equal(wReset.status, 200);
  assert.equal(wReset.body.workerMeta.isCustom, false);
  const stAfterWReset = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(stAfterWReset.status, 200);
  assert.equal(stAfterWReset.body.registeredWorkers.some((w) => w.employeeId === 'EMP-881' || w.employeeId === 'EMP-882'), false);
  assert.ok(stAfterWReset.body.registeredWorkers.some((w) => w.employeeId === 'EMP-102'));

  // 2. Fleet CSV Upload -> Remove CSV & Restore Default syncs to Worker Portal without logout
  const fCsv = [
    'Machine ID,Machine Name,Type/Category,Sector,Capacity/Load,Operational_Status,Required_Specialty,Capabilities',
    'RM-01,Custom Temp Mill,CNC-5Axis,Sector B,100/50,Operational,,5-Axis',
  ].join('\n');
  const fUp = await httpJson('/api/fleet/upload', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ filename: 'temp_fleet.csv', rawText: fCsv }),
  });
  assert.equal(fUp.status, 200);
  assert.equal(fUp.body.machinesCount, 1);

  const fReset = await httpJson('/api/fleet/reset', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
  });
  assert.equal(fReset.status, 200);
  assert.equal(fReset.body.machinesCount, 20);
  assert.equal(fReset.body.fleetMeta.isCustom, false);
  const workerSyncSt = await httpJson('/api/state', { headers: { Cookie: workerCookie } });
  assert.equal(workerSyncSt.status, 200);
  assert.equal(workerSyncSt.body.workerView.machines.length, 20);

  // 3. Operations / Predictions CSV Upload -> POST /api/csv/reset restores baseline records
  const opsCsv = [
    'Timestamp,Machine,Order,Temp (°C),Vib (mm/s),Output / Plan,Defects,Mat (Avail/Req),Workers,Deadline',
    '2026-12-15T10:00:00+05:30,M-01,ORD-4082,76,2.1,90/100,1,120/100,4/4,2026-12-16T18:00:00+05:30',
  ].join('\n');
  const predUp = await httpJson('/api/predictions/analyze-csv', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ filename: 'ops_custom.csv', csvText: opsCsv, commitDataset: true }),
  });
  assert.equal(predUp.status, 200);

  const csvReset = await httpJson('/api/csv/reset', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
  });
  assert.equal(csvReset.status, 200);
  assert.equal(csvReset.body.uploadedDatasetMeta, null);
  assert.equal(csvReset.body.latestPredictionReport, null);
  assert.equal(csvReset.body.recordsCount, 6);

  // 4. Custom Company Forecast (TCS.NS) -> Reset to Default restores default demo dataset & 5 baseline customers
  const tcsRes = await httpJson('/api/predictions/company-forecast', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ companyQuery: 'TCS.NS' }),
  });
  assert.equal(tcsRes.status, 200);

  const cfReset = await httpJson('/api/predictions/company-forecast/reset', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
  });
  assert.equal(cfReset.status, 200);
  assert.equal(cfReset.body.companyForecast, null);
  assert.equal(cfReset.body.defaultForecast.company.symbol, 'DEFAULT');
  assert.equal(cfReset.body.defaultForecast.days.length, 20);

  const mgrFinal = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(mgrFinal.status, 200);
  assert.equal(mgrFinal.body.companyForecast, null);
  assert.equal(mgrFinal.body.defaultCompanyForecast.days.length, 20);
  const custNames = mgrFinal.body.evaluation.customerAnalytics.map((c) => c.companyName);
  for (const name of ['Apex Mobility Powertrain', 'Bharat Heavy Electricals', 'Mahindra Aero Structures', 'Larsen Precision Systems', 'Reliance Energy Storage']) {
    assert.ok(custNames.includes(name), `Expected default customer ${name}`);
  }

  // Verify dashboard HTML contains all dedicated Remove CSV & Reset to Default controls
  const dashHtml = await fetch(`${baseUrl}/`, { headers: { Cookie: mgrCookie } }).then((r) => r.text());
  assert.ok(dashHtml.includes('Remove CSV &amp; Restore Default'));
  assert.ok(dashHtml.includes('Reset to Default'));
  assert.ok(dashHtml.includes('btn-reset-company-forecast'));
  assert.ok(dashHtml.includes('btn-reset-customer-forecast'));
  assert.ok(dashHtml.includes('btn-remove-ops-csv'));
  assert.ok(dashHtml.includes('btn-remove-pred-csv'));
  assert.ok(dashHtml.includes('resetUploadedWorkersRoster'));
});

test('19. Zero False Worker Mismatch on Default Demo Data, Full Live DB Roster, Real Active Status & Preserved Accounts on Reset', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  assert.equal(mIn.status, 200);
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  // 1. Default Demo Data NEVER triggers false workerMismatch (even with EMP-106..EMP-122 in baseline machines)
  const stDefault = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(stDefault.body.fleetMeta.isCustom, false);
  assert.equal(stDefault.body.workerMismatch.hasMismatch, false);
  assert.deepEqual(stDefault.body.workerMismatch.unmatchedEmployeeIds, []);

  // 2. Custom Machine CSV referencing missing DB worker EMP-999-MISSING DOES trigger mismatch, whereas valid DB IDs do not
  const missingCsv = [
    'Machine ID,Machine Name,Type/Category,Sector,Capacity/Load,Operational_Status,Assigned Workers,Capabilities',
    'MS-01,Test Unit,CNC-5Axis,Sector A,100/40,Operational,EMP-999-MISSING,Milling',
  ].join('\n');
  await httpJson('/api/fleet/upload', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({ filename: 'missing_worker_ref.csv', rawText: missingCsv }),
  });
  const stMissing = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(stMissing.body.workerMismatch.hasMismatch, true);
  assert.ok(stMissing.body.workerMismatch.unmatchedEmployeeIds.includes('EMP-999-MISSING'));

  // Reset fleet back to Default Demo Data -> mismatch clears immediately
  await httpJson('/api/fleet/reset', { method: 'POST', headers: { Cookie: mgrCookie } });
  const stCleared = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal(stCleared.body.workerMismatch.hasMismatch, false);

  // 3. Create new Worker (EMP-771) and Supervisor (sup.shift771@plant.io) accounts -> immediately appear in Team Roster as Active / Logged In
  const wSignup = await httpJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({
      role: 'worker',
      factoryCode: '988573',
      employeeId: 'EMP-771',
      fullName: 'Devika Rao',
      skill: 'Electrician',
      shift: 'Day',
      password: 'pass771',
    }),
  });
  assert.equal(wSignup.status, 201);

  const supSignup = await httpJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({
      role: 'supervisor',
      factoryCode: '988573',
      email: 'sup.shift771@plant.io',
      fullName: 'Vikram Menon Sup',
      sector: 'Sector B — Precision CNC',
      password: 'pass771sup',
    }),
  });
  assert.equal(supSignup.status, 201);

  const rosterRes = await httpJson('/api/roster', { headers: { Cookie: mgrCookie } });
  assert.equal(rosterRes.status, 200);
  const roster = rosterRes.body.roster;
  const w771 = roster.find((p) => p.employeeId === 'EMP-771');
  const s771 = roster.find((p) => p.email === 'sup.shift771@plant.io');
  assert.ok(w771, 'Newly created Worker EMP-771 must appear in Team Roster');
  assert.ok(s771, 'Newly created Supervisor sup.shift771@plant.io must appear in Team Roster');
  assert.equal(w771.hasLoggedIn, true);
  assert.equal(w771.portalStatus, 'Active / Logged In');
  assert.equal(s771.hasLoggedIn, true);
  assert.equal(s771.portalStatus, 'Active / Logged In');

  // Seeded specialist accounts also show real active DB status (not hardcoded Pending Portal Login)
  for (const seedId of ['EMP-101', 'EMP-102', 'EMP-112', 'EMP-129', 'EMP-120', 'EMP-107']) {
    const rec = roster.find((p) => p.employeeId === seedId);
    assert.ok(rec, `Missing seed worker ${seedId}`);
    assert.equal(rec.hasLoggedIn, true);
    assert.equal(rec.portalStatus, 'Active / Logged In');
  }

  // 4. Upload temporary Workers CSV then Remove CSV & Restore Default -> user-created EMP-771 and sup.shift771 MUST be preserved
  await httpJson('/api/workers/upload', {
    method: 'POST',
    headers: { Cookie: mgrCookie },
    body: JSON.stringify({
      filename: 'tmp_csv_only.csv',
      rawText: 'Full Name,Employee ID,Email,Skill / Specialty,Shift,Assigned Machine/Zone\nTemp CSV Only,EMP-995,t995@co.io,Welder,Day,M-13',
    }),
  });
  await httpJson('/api/workers/reset', { method: 'POST', headers: { Cookie: mgrCookie } });

  const finalRoster = (await httpJson('/api/roster', { headers: { Cookie: mgrCookie } })).body.roster;
  assert.equal(finalRoster.some((p) => p.employeeId === 'EMP-995'), false, 'Temp CSV-only worker should be removed');
  assert.ok(finalRoster.some((p) => p.employeeId === 'EMP-771'), 'User-created Worker EMP-771 must be preserved on Reset');
  assert.ok(finalRoster.some((p) => p.email === 'sup.shift771@plant.io'), 'User-created Supervisor must be preserved on Reset');
});

test('20. Consolidated Single Navigation Bar (No Duplicate Top Bar Overlap, Core 5 Feature Glow & Horizontal Scroll)', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  assert.equal(mIn.status, 200);
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  const dashHtml = await fetch(`${baseUrl}/`, { headers: { Cookie: mgrCookie } }).then((r) => r.text());
  assert.equal(dashHtml.includes('id="primary-nav-bar"'), false, 'Duplicate top navigation bar should be completely removed');
  assert.ok(dashHtml.includes('id="module-strip-wrap"'));
  assert.ok(dashHtml.includes('overflow-x-auto'));
  assert.ok(dashHtml.includes('flex-nowrap'));
  assert.ok(dashHtml.includes('CORE_NAV_MODULES'));
  for (const mod of ['overview', 'telemetry', 'roster', 'worker', 'impact']) {
    assert.ok(dashHtml.includes(`'${mod}'`), `Expected core module ${mod} in CORE_NAV_MODULES`);
  }
  assert.ok(dashHtml.includes('mod-pill-core'));
  assert.ok(dashHtml.includes('mod-pill-secondary'));
  assert.ok(dashHtml.includes('coreTabPulse'));
  assert.ok(dashHtml.includes('core-nav-dot'));
});

test('21. Dynamic Worker Identity (No EMP-101 Hardcode) & Per-Account Real-Time Online/Offline Presence', async () => {
  const mIn = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'manager', factoryCode: '988573', email: 'lead.mgr@ai-plant.io', password: 'mgrpassword' }),
  });
  assert.equal(mIn.status, 200);
  const mgrCookie = mIn.headers.get('set-cookie').split(';')[0];

  // 1. Registered worker created without active session (e.g. EMP-901 seeded offline) must report Offline
  await store.createUser({
    role: 'worker',
    factoryCode: '988573',
    employeeId: 'EMP-901',
    fullName: 'Vikram Offline',
    sector: 'Sector A — Fabrication',
    skills: ['Fabricator'],
    shift: 'Day',
    password: 'worker901pass',
  });
  const initRoster = (await httpJson('/api/roster', { headers: { Cookie: mgrCookie } })).body.roster;
  const emp901Init = initRoster.find((p) => p.employeeId === 'EMP-901');
  assert.ok(emp901Init, 'EMP-901 should exist in roster');
  assert.equal(emp901Init.isOnline, false, 'Worker with no active session must report Offline');
  assert.equal(emp901Init.presenceStatus, 'Offline');

  const initMgrState = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal((initMgrState.body.workforceOverview.onlineWorkersList || []).some((w) => w.id === 'EMP-901'), false);

  // 2. Fresh worker EMP-902 signs up -> immediately marked Online while EMP-901 remains Offline
  const w902Up = await httpJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({
      role: 'worker',
      fullName: 'Neha Electrician',
      employeeId: 'EMP-902',
      email: 'neha.e902@plant.io',
      factoryCode: '988573',
      skill: 'Electrician',
      shift: 'Day',
      password: 'worker902pass',
    }),
  });
  assert.equal(w902Up.status, 201);
  const w902Cookie = w902Up.headers.get('set-cookie').split(';')[0];

  const afterSignupState = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  const onlineIds = (afterSignupState.body.workforceOverview.onlineWorkersList || []).map((w) => w.id);
  assert.ok(onlineIds.includes('EMP-902'), 'Signed-in EMP-902 must appear in onlineWorkersList');
  assert.equal(onlineIds.includes('EMP-901'), false, 'Unsigned EMP-901 must stay out of onlineWorkersList');

  const w902State = await httpJson('/api/state', { headers: { Cookie: w902Cookie } });
  assert.equal(w902State.status, 200);
  assert.equal(w902State.body.workerView.profile.employeeId, 'EMP-902');
  assert.equal(w902State.body.workerView.profile.fullName, 'Neha Electrician');
  assert.equal(w902State.body.workerView.profile.skill, 'Electrician');
  assert.equal(w902State.body.workerView.profile.isOnline, true);
  assert.equal(w902State.body.workerView.profile.presenceStatus, 'Online');

  // 3. Priya Nair (EMP-102) signs in -> Worker Portal binds strictly to Priya Nair (never Arjun Verma / EMP-101)
  const w102In = await httpJson('/api/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ role: 'worker', employeeId: 'EMP-102', password: 'worker102' }),
  });
  assert.equal(w102In.status, 200);
  const w102Cookie = w102In.headers.get('set-cookie').split(';')[0];
  const w102State = await httpJson('/api/state', { headers: { Cookie: w102Cookie } });
  assert.equal(w102State.status, 200);
  assert.equal(w102State.body.workerView.profile.employeeId, 'EMP-102');
  assert.equal(w102State.body.workerView.profile.fullName, 'Priya Nair');
  assert.equal(w102State.body.workerView.profile.skill, 'Electrician');
  assert.equal(w102State.body.workerView.profile.isOnline, true);

  // 4. Attendance toggles as EMP-902 update ONLY EMP-902 (server ignores spoofed employeeId: EMP-101)
  const unavailRes = await httpJson('/api/workforce/attendance', {
    method: 'POST',
    headers: { Cookie: w902Cookie },
    body: JSON.stringify({ employeeId: 'EMP-101', availability: 'Unavailable' }),
  });
  assert.equal(unavailRes.status, 200);
  assert.equal(unavailRes.body.worker.employeeId, 'EMP-902');
  assert.equal(unavailRes.body.worker.presenceStatus, 'Unavailable');

  const rosterDuringUnavail = (await httpJson('/api/roster', { headers: { Cookie: mgrCookie } })).body.roster;
  assert.equal(rosterDuringUnavail.find((p) => p.employeeId === 'EMP-902').presenceStatus, 'Unavailable');
  assert.equal(rosterDuringUnavail.find((p) => p.employeeId === 'EMP-901').presenceStatus, 'Offline');

  const checkinRes = await httpJson('/api/workforce/attendance', {
    method: 'POST',
    headers: { Cookie: w902Cookie },
    body: JSON.stringify({ availability: 'Available' }),
  });
  assert.equal(checkinRes.status, 200);
  assert.equal(checkinRes.body.worker.employeeId, 'EMP-902');
  assert.equal(checkinRes.body.worker.presenceStatus, 'Online');

  // 5. Signout sets EMP-902 back to Offline immediately across /api/roster and Manager /api/state
  const outRes = await httpJson('/api/auth/signout', {
    method: 'POST',
    headers: { Cookie: w902Cookie },
  });
  assert.equal(outRes.status, 200);

  const afterOutRoster = (await httpJson('/api/roster', { headers: { Cookie: mgrCookie } })).body.roster;
  const emp902AfterOut = afterOutRoster.find((p) => p.employeeId === 'EMP-902');
  assert.equal(emp902AfterOut.isOnline, false);
  assert.equal(emp902AfterOut.presenceStatus, 'Offline');

  const afterOutState = await httpJson('/api/state', { headers: { Cookie: mgrCookie } });
  assert.equal((afterOutState.body.workforceOverview.onlineWorkersList || []).some((w) => w.id === 'EMP-902'), false);

  // 6. Verify UI presence elements and removal of hardcoded EMP-101 / M-201 fallback in renderWorkerDashboard
  const dashHtml = await fetch(`${baseUrl}/`, { headers: { Cookie: mgrCookie } }).then((r) => r.text());
  for (const idToken of [
    'id="live-worker-presence-strip"',
    'id="worker-live-presence-pill"',
    'id="worker-portal-identity"',
    'id="preview-worker-select"',
    'id="btn-worker-checkin"',
    'id="btn-worker-unavailable"',
  ]) {
    assert.ok(dashHtml.includes(idToken), `Expected ${idToken} in dashboard HTML`);
  }
  const fnMatch = dashHtml.match(/function renderWorkerDashboard\(\)[\s\S]*?\n    function /);
  assert.ok(fnMatch, 'Expected renderWorkerDashboard function');
  assert.equal(fnMatch[0].includes("'EMP-101'"), false, 'renderWorkerDashboard must not hardcode EMP-101 fallback');
  assert.equal(fnMatch[0].includes("'M-201'"), false, 'renderWorkerDashboard must not hardcode M-201 fallback');
});






