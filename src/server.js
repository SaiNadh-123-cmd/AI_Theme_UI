require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const { StorageManager, verifyPassword, DEMO_SPECIALIST_WORKERS, getDefaultDemoMachines, createInitialFactoryState } = require('./store');
const { CSV_TEMPLATE, MACHINE_FLEET_TEMPLATE, WORKER_ROSTER_TEMPLATE, isMachineOperationalStatus, inferSpecialtyFromMachine, parseCsvDataset, serializeValidatedCsv, parseMachineFleetFile, parseWorkerRosterFile } = require('./engines/csvParser');
const { DEFAULT_THRESHOLDS, evaluateRisks, buildRecoveryPlan } = require('./engines/riskEngine');
const { generateExplanation, fetchAiLiveDemandRate, normalizeRoleKey } = require('./engines/aiEngine');
const {
  executeAutonomousIncidentDecision,
  checkExpiredIncidentSlas,
  rebalanceLiveDemand,
  processTechnicianQueryUpdate,
  computeCsvFuturePredictions,
  findSpecialistWorkerForDispatch,
  assignWorkerBySkillToFleet,
  reconcileWorkersWithMachines,
  computeWorkerMismatchInfo,
  computeFleetStatusSummary,
  dispatchFleetFaultsBySkill,
  generateCompany20DayForecast,
} = require('./engines/autonomousEngine');
const { SCENARIOS } = require('./engines/scenarios');

const ROOT_DIR = path.join(__dirname, '..');
const AUTH_HTML_PATH = path.join(__dirname, '..', 'auth.html');
const DASHBOARD_HTML_PATH = path.join(__dirname, '..', 'factoryguard.html');
const SHELL_HTML_PATH = path.join(__dirname, '..', 'synthesis_matured_ai_application_shell.html');
const EDGE_CSV_PATH = path.join(__dirname, '..', 'data', 'factoryguard_edge_cases.csv');
const FG_FX_JS_PATH = path.join(__dirname, '..', 'public', 'fg-i18n-fx.js');

let HTML_FALLBACK_BUNDLE = null;
try {
  HTML_FALLBACK_BUNDLE = require('./htmlFallback.json');
} catch (_) {}

function readBundledFile(literalPath, relFallback) {
  for (const p of [literalPath, path.join(ROOT_DIR, relFallback), path.join(process.cwd(), relFallback)]) {
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
    } catch (_) {}
  }
  if (HTML_FALLBACK_BUNDLE && typeof HTML_FALLBACK_BUNDLE[relFallback] === 'string') {
    return HTML_FALLBACK_BUNDLE[relFallback];
  }
  return null;
}

const app = express();
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT || 8765);
const SESSION_COOKIE = 'fg_sid';
const MANAGER_AUTH_CODE = String(process.env.MANAGER_AUTH_CODE || '98857368').trim();
const store = new StorageManager();

// =========================================================================
// REAL-TIME STATE BROADCAST ENGINE (SSE per factory across all user roles)
// =========================================================================
const sseClientsByFactory = new Map();

function broadcastFactoryUpdate(factoryCode, eventType = 'state_updated', state = null) {
  const clients = sseClientsByFactory.get(factoryCode);
  if (!clients || clients.size === 0) return;
  const payload = JSON.stringify({
    eventType,
    factoryCode,
    updatedAt: new Date().toISOString(),
    machinesTotal: state ? (state.machines || []).length : undefined,
    offlineCount: state ? (state.machines || []).filter((m) => !isMachineOperationalStatus(m.operationalStatus)).length : undefined,
    openEscalationsCount: state ? (state.escalations || []).filter((e) => e.status !== 'Resolved').length : undefined,
  });
  for (const res of clients) {
    try {
      res.write(`event: state_updated\ndata: ${payload}\n\n`);
    } catch (_) {
      clients.delete(res);
    }
  }
}

store.onFactoryStateSaved = (factoryCode, stateJson) => {
  broadcastFactoryUpdate(factoryCode, 'state_updated', stateJson);
};

let initPromise = null;
async function ensureInitialized() {
  if (store.pool || store.memDb) return;
  if (!initPromise) {
    initPromise = store.init().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
}

app.use(express.json({ limit: '4mb' }));
app.use(async (_req, _res, next) => {
  try {
    await ensureInitialized();
    next();
  } catch (err) {
    next(err);
  }
});

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  cookieHeader.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

function cookieSecuritySuffix() {
  return process.env.VERCEL || process.env.VERCEL_ENV ? '; Secure' : '';
}

function setSessionCookie(res, token) {
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}${cookieSecuritySuffix()}`
  );
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecuritySuffix()}`);
}

function sanitizeUser(u) {
  return {
    id: u.id,
    role: u.role,
    factoryCode: u.factory_code,
    employeeId: u.employee_id || null,
    email: u.email || null,
    fullName: u.full_name,
    sector: u.sector || null,
    skills: u.skills || [],
    shift: u.shift || 'Day',
  };
}

async function requireAuth(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (!token) return res.status(401).json({ error: 'Authentication required.' });
  const user = await store.getUserBySession(token);
  if (!user) {
    clearSessionCookie(res);
    return res.status(401).json({ error: 'Session expired or invalid.' });
  }
  req.user = user;
  req.sessionToken = token;
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: `Forbidden: requires role ${roles.join(' or ')}.` });
    }
    next();
  };
}

function computeSectorSummary(state, evaluation) {
  return (state.sectors || []).map((sec) => {
    const secOrders = evaluation.orderAssessments.filter((o) => o.sector === sec.name);
    const secWorkers = (state.workers || []).filter((w) => w.sector === sec.name && w.attendance === 'Present');
    const availableBySkill = {};
    secWorkers.forEach((w) => {
      if (w.availability === 'Available') {
        availableBySkill[w.skill] = (availableBySkill[w.skill] || 0) + 1;
      }
    });

    const missingSkills = [];
    let requiredTotal = 0;
    let availableMatching = 0;
    Object.entries(sec.requiredSkills || {}).forEach(([skill, reqCount]) => {
      requiredTotal += reqCount;
      const have = availableBySkill[skill] || 0;
      availableMatching += Math.min(reqCount, have);
      if (have < reqCount) {
        missingSkills.push({ skill, required: reqCount, available: have, missing: reqCount - have });
      }
    });

    const planned = secOrders.reduce((s, o) => s + (o.plannedQty || 0), 0) || sec.productionTarget || 0;
    const completed = secOrders.reduce((s, o) => s + (o.actualQty || 0), 0) || sec.completedQty || 0;
    const completionPct = planned > 0 ? Math.min(100, Math.round((completed / planned) * 1000) / 10) : 0;
    const secRisks = evaluation.risks.filter((r) => r.sector === sec.name && r.status !== 'Nominal');

    return {
      ...sec,
      assignedWorkersCount: secWorkers.length,
      requiredWorkersCount: requiredTotal,
      availableQualifiedCount: availableMatching,
      missingSkills,
      plannedQty: planned,
      completedQty: completed,
      completionPct,
      activeIssuesCount: (state.sectorIssues || []).filter((i) => i.sector === sec.name && i.status !== 'Resolved').length + secRisks.length,
      riskStatus: secRisks.some((r) => r.status === 'Critical')
        ? 'Critical'
        : secRisks.some((r) => r.status === 'High')
          ? 'High'
          : secRisks.length > 0
            ? 'Medium'
            : 'Nominal',
    };
  });
}

function computeBusinessImpact(state, evaluation) {
  const alerts = evaluation.risks.filter((r) => r.status !== 'Nominal');
  const criticalCount = alerts.filter((r) => r.status === 'Critical').length;
  const actions = state.actions || [];
  const ackedCount = actions.filter((a) => a.status !== 'Pending').length;
  const completedActions = actions.filter((a) => a.status === 'Completed').length;

  const qtyAtRisk = evaluation.orderAssessments
    .filter((o) => o.maxRiskScore >= state.thresholds.highCutoff)
    .reduce((sum, o) => sum + (o.remainingQty || 0), 0);

  const estimatedValueAtRiskUsd = evaluation.orderAssessments
    .filter((o) => o.maxRiskScore >= state.thresholds.highCutoff)
    .reduce((sum, o) => sum + (o.estimatedValueAtRiskUsd || 0), 0);

  const totalDefects = evaluation.orderAssessments.reduce((s, o) => s + (o.defects || 0), 0);
  const totalOutput = evaluation.orderAssessments.reduce((s, o) => s + (o.actualQty || 0), 0);
  const overallDefectRatePct = totalOutput > 0 ? Math.round((totalDefects / totalOutput) * 10000) / 100 : null;

  const resolvedEscalations = (state.escalations || []).filter((e) => e.status === 'Resolved');
  const responseDurations = actions
    .map((a) => {
      const ack = (a.history || []).find((h) => h.status === 'Acknowledged');
      if (!ack) return null;
      return Math.max(0, Math.round((Date.parse(ack.at) - Date.parse(a.createdAt)) / 60000));
    })
    .filter((v) => v !== null);
  const observedAvgAckMins = responseDurations.length
    ? Math.round((responseDurations.reduce((a, b) => a + b, 0) / responseDurations.length) * 10) / 10
    : null;

  const baselineMins = state.outcomes?.baselineAvgResponseMins || 42;
  const responseReductionPct =
    observedAvgAckMins !== null && baselineMins > 0
      ? Math.round(((baselineMins - observedAvgAckMins) / baselineMins) * 1000) / 10
      : null;

  return {
    isSimulatedScenario: Boolean(state.activeScenario),
    scenarioName: state.activeScenario || null,
    observed: {
      disruptionsDetected: alerts.length,
      criticalRisksUnresolved: criticalCount,
      alertsAcknowledged: ackedCount,
      actionsCompleted: completedActions,
      totalActions: actions.length,
      defectQuantity: totalDefects,
      defectRatePct: overallDefectRatePct,
      materialShortfallUnits: evaluation.orderAssessments.reduce((s, o) => s + (o.matShortfall || 0), 0),
      workforceShortfallCount: evaluation.orderAssessments.reduce((s, o) => s + (o.workersShortfall || 0), 0),
    },
    estimated: {
      productionQuantityAtRisk: qtyAtRisk,
      estimatedOrderValueAtRiskUsd: estimatedValueAtRiskUsd,
      note: 'Estimated potential exposure from remaining open units; NOT realized financial savings or loss.',
    },
    realized: {
      resolvedEscalationsCount: resolvedEscalations.length,
      observedAvgAckMinutes: observedAvgAckMins,
      baselineAvgResponseMinutes: baselineMins,
      responseTimeImprovementPct: responseReductionPct,
      calculationStatus:
        observedAvgAckMins === null
          ? 'Unavailable — Acknowledge at least one action to measure actual response latency vs baseline.'
          : 'Measured from persisted action acknowledgement timestamps.',
    },
  };
}

// =========================================================================
// HEALTH & PUBLIC PAGES
// =========================================================================
app.get('/api/health', async (_req, res) => {
  res.json({
    ok: true,
    storage: store.getStatus(),
    aiConfigured: Boolean(String(process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY || '').trim()),
  });
});

app.get('/favicon.ico', (_req, res) => res.status(204).end());

app.get('/fg-i18n-fx.js', (_req, res) => {
  const js = readBundledFile(FG_FX_JS_PATH, 'public/fg-i18n-fx.js');
  if (!js) return res.status(404).send('// fg-i18n-fx.js not found');
  return res.type('application/javascript').send(js);
});

app.get(['/signin', '/signup'], (_req, res) => {
  const html = readBundledFile(AUTH_HTML_PATH, 'auth.html');
  if (!html) return res.status(500).json({ error: 'auth.html not found in deployment bundle.' });
  return res.type('html').send(html);
});

app.get('/shell', (_req, res) => {
  const html = readBundledFile(SHELL_HTML_PATH, 'synthesis_matured_ai_application_shell.html');
  if (!html) return res.status(500).json({ error: 'synthesis_matured_ai_application_shell.html not found.' });
  return res.type('html').send(html);
});

const SUBROUTE_ALIASES = {
  overview: 'overview',
  mission: 'overview',
  missions: 'overview',
  prediction: 'impact',
  predictions: 'impact',
  impact: 'impact',
  workflow: 'actions',
  workflows: 'actions',
  actions: 'actions',
  machines: 'telemetry',
  telemetry: 'telemetry',
  risks: 'risks',
  orders: 'orders',
  recovery: 'recovery',
  workforce: 'workforce',
  worker: 'worker',
  escalations: 'escalations',
  records: 'records',
  settings: 'settings',
};

const DASHBOARD_SUBROUTES = [
  '/worker',
  '/worker/*',
  '/dashboard/*',
  '/overview',
  '/mission',
  '/missions',
  '/prediction',
  '/predictions',
  '/workflow',
  '/workflows',
  '/machines',
  '/telemetry',
  '/impact',
  '/risks',
  '/orders',
  '/recovery',
  '/workforce',
  '/actions',
  '/escalations',
  '/records',
  '/settings',
];

app.get(DASHBOARD_SUBROUTES, async (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (!token) return res.redirect('/signin');
  const user = await store.getUserBySession(token);
  if (!user) {
    clearSessionCookie(res);
    return res.redirect('/signin');
  }
  if (user.role === 'worker') {
    return res.redirect('/');
  }
  const segs = req.path.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  const key = (segs[segs[0] === 'dashboard' ? 1 : 0] || '').toLowerCase();
  const mapped = SUBROUTE_ALIASES[key];
  return res.redirect(mapped ? `/?module=${encodeURIComponent(mapped)}` : '/');
});

app.get(['/', '/dashboard'], async (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (!token) return res.redirect('/signin');
  const user = await store.getUserBySession(token);
  if (!user) {
    clearSessionCookie(res);
    return res.redirect('/signin');
  }
  const html = readBundledFile(DASHBOARD_HTML_PATH, 'factoryguard.html');
  if (!html) return res.status(500).json({ error: 'factoryguard.html not found in deployment bundle.' });
  return res.type('html').send(html);
});

// =========================================================================
// AUTHENTICATION & REGISTRATION (Worker / Supervisor / Manager)
// =========================================================================
function setUserPresenceInState(state, user, { isOnline, availability = null } = {}) {
  if (!state || !user) return;
  if (!state.presenceByUser || typeof state.presenceByUser !== 'object') state.presenceByUser = {};
  const now = new Date().toISOString();
  const keys = [
    user.employee_id ? String(user.employee_id).trim().toLowerCase() : null,
    user.email ? String(user.email).trim().toLowerCase() : null,
    `usr-${user.id}`,
  ].filter(Boolean);
  const availVal = availability || (isOnline ? 'Available' : 'Offline');
  const statusStr = isOnline ? (availVal === 'Unavailable' ? 'Unavailable' : 'Online') : 'Offline';
  const entry = {
    isOnline: Boolean(isOnline),
    status: statusStr,
    availability: availVal,
    lastActiveAt: now,
    role: user.role,
    employeeId: user.employee_id || null,
    fullName: user.full_name,
  };
  for (const k of keys) state.presenceByUser[k] = entry;

  if (user.role === 'worker' && user.employee_id && Array.isArray(state.workers)) {
    const w = state.workers.find((x) => x.employeeId.toLowerCase() === user.employee_id.toLowerCase());
    if (w) {
      w.isOnline = Boolean(isOnline);
      w.presenceStatus = statusStr;
      if (availability) w.availability = availability;
      else if (isOnline && w.availability === 'Offline') w.availability = 'Available';
    }
  }
}

app.post('/api/auth/signup', async (req, res) => {
  const role = ['worker', 'supervisor', 'manager'].includes(req.body.role) ? req.body.role : null;
  if (!role) return res.status(400).json({ error: 'Invalid role selected.' });

  const factoryCode = String(req.body.factoryCode || '').trim();
  const password = String(req.body.password || '');

  if (!factoryCode) return res.status(400).json({ error: 'Factory Code is required.' });
  const factory = await store.getFactory(factoryCode);
  if (!factory) {
    return res.status(403).json({ error: 'Unauthorized Factory Code. Not found in authorized factory registry.' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  }

  let employeeId = null;
  let email = null;
  let fullName = String(req.body.fullName || '').trim();
  let sector = String(req.body.sector || '').trim() || null;
  let skills = [];

  if (role === 'worker') {
    employeeId = String(req.body.employeeId || '').trim().toUpperCase();
    if (!employeeId || employeeId.length < 2) {
      return res.status(400).json({ error: 'Employee ID is required for worker registration.' });
    }
    fullName = fullName || `Worker ${employeeId}`;
    const skillInput = String(req.body.skill || 'Fabricator').trim();
    skills = [skillInput];
    sector = sector || 'Sector A — Fabrication';
  } else if (role === 'manager') {
    email = String(req.body.email || '').trim().toLowerCase();
    const managerCode = String(req.body.managerCode || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Valid manager email address is required.' });
    }
    if (!/^\d{8}$/.test(managerCode) || managerCode !== MANAGER_AUTH_CODE) {
      return res.status(403).json({ error: 'Invalid 8-digit Manager Authorization Code.' });
    }
    fullName = fullName || email.split('@')[0];
  } else if (role === 'supervisor') {
    employeeId = String(req.body.employeeId || '').trim().toUpperCase() || null;
    email = String(req.body.email || '').trim().toLowerCase() || null;
    if (!employeeId && !email) {
      return res.status(400).json({ error: 'Supervisor ID or Email is required.' });
    }
    if (!sector) sector = 'Sector A — Fabrication';
    fullName = fullName || employeeId || email.split('@')[0];
  }

  try {
    const user = await store.createUser({
      role,
      factoryCode,
      employeeId,
      email,
      fullName,
      sector,
      skills,
      shift: String(req.body.shift || 'Day'),
      password,
    });

    if (user.role === 'worker' && user.employee_id) {
      const st = await store.getFactoryState(user.factory_code);
      const wRec = (st.workers || []).find((w) => w.employeeId.toLowerCase() === user.employee_id.toLowerCase());
      if (wRec) {
        wRec.hasLoggedIn = true;
        wRec.lastLoginAt = new Date().toISOString();
        const machInFleet = (st.machines || []).some((m) => m.id === wRec.assignedMachineId);
        if (!machInFleet) wRec.assignedMachineId = null;
        assignWorkerBySkillToFleet(st, wRec);
      }
      setUserPresenceInState(st, user, { isOnline: true, availability: 'Available' });
      await store.saveFactoryState(user.factory_code, st);
    } else if (user.role === 'supervisor') {
      const st = await store.getFactoryState(user.factory_code);
      setUserPresenceInState(st, user, { isOnline: true, availability: 'Available' });
      await store.saveFactoryState(user.factory_code, st);
    }
    const token = await store.createSession(user.id);
    setSessionCookie(res, token);
    await store.appendAuditLog({
      factoryCode,
      actorId: user.id,
      actorRole: user.role,
      actorLabel: user.employee_id || user.email,
      eventType: 'USER_SIGNUP',
      details: { role: user.role, factoryCode },
    });
    return res.status(201).json({ user: sanitizeUser(user) });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'An account with this Employee ID or Email already exists.' });
    }
    console.error('Signup error:', err);
    return res.status(500).json({ error: 'Unable to create account.' });
  }
});

app.post('/api/auth/signin', async (req, res) => {
  const role = ['worker', 'supervisor', 'manager'].includes(req.body.role) ? req.body.role : 'worker';
  const password = String(req.body.password || '');
  const factoryCode = String(req.body.factoryCode || '').trim();
  const identifier = role === 'worker' ? req.body.employeeId : req.body.email || req.body.identifier;

  if (!identifier || !password) {
    return res.status(400).json({
      error: role === 'worker' ? 'Employee ID and Password are required.' : 'Credentials and Password are required.',
    });
  }
  if (role !== 'worker' && !factoryCode) {
    return res.status(400).json({ error: 'Factory Code is required.' });
  }

  const user = await store.findUserByLogin({ role, identifier, factoryCode });
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid credentials or factory authorization.' });
  }

  const loginTime = await store.markUserLogin(user.id);
  if (user.role === 'worker' && user.employee_id) {
    const st = await store.getFactoryState(user.factory_code);
    if (!Array.isArray(st.workers)) st.workers = [];
    if (!Array.isArray(st.teamRoster)) st.teamRoster = [];
    if (!Array.isArray(st.managerNotifications)) st.managerNotifications = [];

    let wRec = st.workers.find((w) => w.employeeId.toLowerCase() === user.employee_id.toLowerCase());
    const skillName = (Array.isArray(user.skills) && user.skills[0]) || 'Fabricator';
    if (!wRec) {
      wRec = {
        employeeId: user.employee_id,
        fullName: user.full_name,
        email: user.email || null,
        skill: skillName,
        qualification: `${skillName} Certified`,
        experienceYears: 4,
        sector: user.sector || 'Sector A — Fabrication',
        site: 'Site A',
        shift: user.shift || 'Day',
        availability: 'Available',
        attendance: 'Present',
        assignedMachineId: null,
        assignedTaskId: null,
        joinedAt: user.created_at || loginTime,
      };
      st.workers.push(wRec);
    }
    wRec.hasLoggedIn = true;
    wRec.lastLoginAt = loginTime;
    wRec.availability = 'Available';
    wRec.attendance = 'Present';

    const hasExistingValidMachine = Boolean(
      wRec.assignedMachineId && (st.machines || []).some((m) => m.id === wRec.assignedMachineId)
    );
    if (!hasExistingValidMachine) {
      wRec.assignedMachineId = null;
    }
    const prevMachine = wRec.assignedMachineId;
    const assignedMach = assignWorkerBySkillToFleet(st, wRec, prevMachine);

    const rIdx = st.teamRoster.findIndex(
      (r) => String(r.employeeId || r.identifier || '').toLowerCase() === user.employee_id.toLowerCase()
    );
    const rosterObj = {
      id: user.id,
      fullName: user.full_name,
      role: 'worker',
      identifier: user.employee_id,
      employeeId: user.employee_id,
      email: user.email || null,
      factoryCode: user.factory_code,
      zone: user.sector || wRec.sector,
      skill: skillName,
      shift: user.shift || wRec.shift || 'Day',
      joinedAt: user.created_at || loginTime,
      lastLoginAt: loginTime,
      hasLoggedIn: true,
      isNew: Boolean(user.created_at && Date.now() - Date.parse(user.created_at) <= 86400000),
      source: 'Registered Database User',
    };
    if (rIdx >= 0) st.teamRoster[rIdx] = { ...st.teamRoster[rIdx], ...rosterObj };
    else st.teamRoster.unshift(rosterObj);

    if (assignedMach && !prevMachine) {
      st.managerNotifications.unshift({
        id: `MNF-WLOGIN-${Date.now().toString().slice(-5)}-${user.employee_id}`,
        type: 'WORKER_PORTAL_AUTO_ASSIGNED',
        severity: 'Nominal',
        machineId: assignedMach.id,
        title: `Worker Portal Login & Auto-Assigned: ${user.full_name} (${user.employee_id}) -> ${assignedMach.id}`,
        message: `${user.full_name} (${skillName}) logged into the Worker Portal and was automatically skill-matched & assigned to #${assignedMach.machineNumber} (${assignedMach.name}).`,
        verified: true,
        createdAt: loginTime,
      });
    }
    setUserPresenceInState(st, user, { isOnline: true, availability: 'Available' });
    await store.saveFactoryState(user.factory_code, st);
  } else if (user.role === 'supervisor') {
    const st = await store.getFactoryState(user.factory_code);
    if (!Array.isArray(st.teamRoster)) st.teamRoster = [];
    const supIdent = (user.email || user.employee_id || `SUP-${user.id}`).toLowerCase();
    const rIdx = st.teamRoster.findIndex(
      (r) => String(r.identifier || r.email || r.employeeId || '').toLowerCase() === supIdent
    );
    const supObj = {
      id: user.id,
      fullName: user.full_name,
      role: 'supervisor',
      identifier: user.email || user.employee_id || `SUP-${user.id}`,
      employeeId: user.employee_id || null,
      email: user.email || null,
      factoryCode: user.factory_code,
      zone: user.sector || 'Sector A — Fabrication',
      skill: (Array.isArray(user.skills) && user.skills[0]) || 'Sector Supervisor',
      shift: user.shift || 'Day',
      joinedAt: user.created_at || loginTime,
      lastLoginAt: loginTime,
      hasLoggedIn: true,
      portalStatus: 'Active / Logged In',
      isOnline: true,
      presenceStatus: 'Online',
      isNew: Boolean(user.created_at && Date.now() - Date.parse(user.created_at) <= 86400000),
      source: 'Registered Database User',
    };
    if (rIdx >= 0) st.teamRoster[rIdx] = { ...st.teamRoster[rIdx], ...supObj };
    else st.teamRoster.unshift(supObj);
    setUserPresenceInState(st, user, { isOnline: true, availability: 'Available' });
    await store.saveFactoryState(user.factory_code, st);
  }

  const token = await store.createSession(user.id);
  setSessionCookie(res, token);
  await store.appendAuditLog({
    factoryCode: user.factory_code,
    actorId: user.id,
    actorRole: user.role,
    actorLabel: user.employee_id || user.email,
    eventType: 'USER_SIGNIN',
    details: { role: user.role },
  });
  return res.json({ user: sanitizeUser(user) });
});

app.get('/api/auth/me', async (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (!token) return res.json({ authenticated: false, user: null });
  const user = await store.getUserBySession(token);
  if (!user) {
    clearSessionCookie(res);
    return res.json({ authenticated: false, user: null });
  }
  return res.json({ authenticated: true, user: sanitizeUser(user) });
});

app.post('/api/auth/signout', async (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (token) {
    const signingOutUser = await store.getUserBySession(token);
    await store.deleteSession(token);
    if (signingOutUser && signingOutUser.factory_code) {
      const stillActive = await store.hasActiveSessionForUser(signingOutUser.id);
      if (!stillActive) {
        const st = await store.getFactoryState(signingOutUser.factory_code);
        setUserPresenceInState(st, signingOutUser, { isOnline: false, availability: 'Offline' });
        await store.saveFactoryState(signingOutUser.factory_code, st);
      }
    }
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

// =========================================================================
// REAL-TIME SSE STREAM (Instant cross-role updates)
// =========================================================================
app.get('/api/events', requireAuth, (req, res) => {
  const factoryCode = req.user.factory_code;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  if (!sseClientsByFactory.has(factoryCode)) {
    sseClientsByFactory.set(factoryCode, new Set());
  }
  const set = sseClientsByFactory.get(factoryCode);
  set.add(res);

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, factoryCode, role: req.user.role })}\n\n`);

  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch (_) {
      clearInterval(keepAlive);
      set.delete(res);
    }
  }, 20000);
  if (typeof keepAlive.unref === 'function') keepAlive.unref();

  req.on('close', () => {
    clearInterval(keepAlive);
    set.delete(res);
  });
});

// =========================================================================
// UNIFIED OPERATIONAL STATE (Role & Factory Isolated)
// =========================================================================
app.get('/api/state', requireAuth, async (req, res) => {
  const factoryCode = req.user.factory_code;
  const state = await store.getFactoryState(factoryCode);

  // Automatically check if any Manager SLA response timers expired -> AI takes autonomous action
  const autoDecisions = await checkExpiredIncidentSlas(state);
  if (autoDecisions.length > 0) {
    await store.saveFactoryState(factoryCode, state);
    for (const dec of autoDecisions) {
      await store.appendAuditLog({
        factoryCode,
        actorRole: 'ai-coordinator',
        actorLabel: dec.aiNote.provider,
        eventType: 'AI_AUTONOMOUS_DECISION',
        details: { decisionId: dec.decisionId, incidentId: dec.incidentId, backupMachine: dec.backupMachineId },
      });
    }
  }

  const evaluation = evaluateRisks({
    records: state.records,
    machines: state.machines,
    orders: state.orders,
    customers: state.customers,
    workers: state.workers,
    thresholds: state.thresholds,
    referenceTimeIso: state.referenceTimeIso,
    scenarioTag: state.activeScenario,
  });

  const fullRoster = await store.listPersonnelRoster(factoryCode, state);
  const workerMismatch = computeWorkerMismatchInfo(state, fullRoster);
  const statusSummary = computeFleetStatusSummary(state.machines || []);

  // Worker RBAC view: hides factory-wide financial analytics & management reports
  if (req.user.role === 'worker') {
    const empId = req.user.employee_id;
    const foundWorker = (state.workers || []).find(
      (w) => w.employeeId.toLowerCase() === String(empId || '').toLowerCase()
    );
    const rawWorkerProfile = {
      ...(foundWorker || {}),
      employeeId: empId,
      fullName: req.user.full_name || foundWorker?.fullName || empId,
      skill: (req.user.skills && req.user.skills[0]) || foundWorker?.skill || 'Mechanical Technician',
      qualification: foundWorker?.qualification || 'Certified Operator',
      sector: req.user.sector || foundWorker?.sector || 'Sector A — Fabrication',
      site: foundWorker?.site || 'Site A',
      shift: req.user.shift || foundWorker?.shift || 'Day',
      availability: (foundWorker?.availability && foundWorker.availability !== 'Offline') ? foundWorker.availability : 'Available',
      attendance: foundWorker?.attendance || 'Present',
      assignedMachineId: foundWorker?.assignedMachineId || null,
      assignedTaskId: foundWorker?.assignedTaskId || null,
      isOnline: true,
      presenceStatus: foundWorker?.availability === 'Unavailable' ? 'Unavailable' : 'Online',
    };
    const workerRoleKey = normalizeRoleKey(rawWorkerProfile.skill);
    const matchingDispatches = (state.workerDispatches || []).filter(
      (d) =>
        String(d.assignedWorkerId || '').toLowerCase() === String(rawWorkerProfile.employeeId || '').toLowerCase() ||
        (d.broadcastToRole &&
          d.status === 'Pending' &&
          d.targetRole === workerRoleKey &&
          !(d.declinedByIds || []).some((id) => String(id).toLowerCase() === String(rawWorkerProfile.employeeId || '').toLowerCase()))
    );
    const matchedDispatchMachineIds = new Set(matchingDispatches.map((d) => String(d.machineId || '').toLowerCase()));

    const mapWorkerMachine = (m, idx) => ({
      machineNumber: m.machineNumber || idx + 1,
      id: m.id,
      name: m.name,
      sector: m.sector,
      processType: m.processType,
      capabilities: m.capabilities || null,
      operationalStatus: m.operationalStatus,
      isOperational: isMachineOperationalStatus(m.operationalStatus),
      requiredSpecialty: m.requiredSpecialty || (!isMachineOperationalStatus(m.operationalStatus) ? inferSpecialtyFromMachine(m) : null),
      lastIssue: m.lastIssue || null,
      workloadUnits: m.workloadUnits,
      capacityUnits: m.capacityUnits,
      assignedMembers: m.assignedMembers,
    });

    const mappedAllMachines = (state.machines || []).map(mapWorkerMachine);
    const matchedMachines = mappedAllMachines.filter((m) => {
      const assignedToMe = (m.assignedMembers || []).some(
        (id) => String(id || '').toLowerCase() === String(empId || '').toLowerCase()
      );
      if (assignedToMe || matchedDispatchMachineIds.has(String(m.id || '').toLowerCase())) return true;
      if (!m.isOperational && m.requiredSpecialty && normalizeRoleKey(m.requiredSpecialty) === workerRoleKey) return true;
      return false;
    });

    const workerProfile = {
      ...rawWorkerProfile,
      assignedMachineId:
        (rawWorkerProfile.assignedMachineId &&
          matchedMachines.some((m) => m.id === rawWorkerProfile.assignedMachineId))
          ? rawWorkerProfile.assignedMachineId
          : (matchedMachines[0]?.id || rawWorkerProfile.assignedMachineId || 'Standby (Skill Pool)'),
    };

    const assignedMachine = (state.machines || []).find((m) => m.id === workerProfile.assignedMachineId) || matchedMachines[0] || null;
    const matchesWorkerRole = (item) => {
      if (item.targetEmployeeIds && item.targetEmployeeIds.some((id) => String(id).toLowerCase() === String(workerProfile.employeeId || '').toLowerCase())) {
        return true;
      }
      if (item.targetRole && item.targetRole === workerRoleKey) return true;
      const skillKey = item.broadcastSkill || item.targetSkill;
      if (skillKey && normalizeRoleKey(skillKey) === workerRoleKey) return true;
      return false;
    };

    const roleNotifs = (state.roleNotifications || []).filter((n) => n.factoryCode === factoryCode && matchesWorkerRole(n));
    const directAndRoleNotifs = (state.notifications || []).filter((n) => n.factoryCode === factoryCode && matchesWorkerRole(n));
    const seenNotifIds = new Set();
    const workerNotifications = [...roleNotifs, ...directAndRoleNotifs].filter((n) => {
      if (seenNotifIds.has(n.notificationId)) return false;
      seenNotifIds.add(n.notificationId);
      return true;
    });

    const assignedActions = (state.actions || []).filter(
      (a) =>
        a.owner === workerProfile.employeeId ||
        a.owner === workerProfile.fullName ||
        a.actionId === workerProfile.assignedTaskId
    );

    return res.json({
      user: sanitizeUser(req.user),
      storage: store.getStatus(),
      factory: { factoryCode: state.factoryCode, factoryName: state.factoryName, location: state.location },
      workerView: {
        profile: workerProfile,
        roleKey: workerRoleKey,
        assignedMachine,
        activeShift: state.activeShift || 'Day',
        fleetMeta: state.fleetMeta || { isCustom: false, modeLabel: 'Default Demo Data — Sample Fleet', machineCount: (state.machines || []).length },
        statusSummary,
        workerMeta: state.workerMeta || { isCustom: false, modeLabel: 'Current Registered Database Workers' },
        workerMismatch,
        registeredWorkersCount: fullRoster.filter((p) => p.role === 'worker').length,
        nextMachineNumber: (state.machines || []).length + 1,
        matchedMachines,
        machines: mappedAllMachines,
        reportedIncidents: (state.machineIncidents || []).filter(
          (inc) => inc.reportedBy === workerProfile.employeeId || inc.machineId === workerProfile.assignedMachineId
        ),
        technicianQueries: state.technicianQueries || [],
        schedule: [
          { day: 'Today', shift: workerProfile.shift, hours: workerProfile.shift === 'Day' ? '06:00 – 14:00' : '14:00 – 22:00', site: workerProfile.site, sector: workerProfile.sector, machineId: workerProfile.assignedMachineId || 'Unassigned' },
          { day: 'Tomorrow', shift: workerProfile.shift, hours: workerProfile.shift === 'Day' ? '06:00 – 14:00' : '14:00 – 22:00', site: workerProfile.site, sector: workerProfile.sector, machineId: workerProfile.assignedMachineId || 'Unassigned' },
        ],
        assignedTasks: assignedActions,
        notifications: workerNotifications,
        roleNotifications: roleNotifs,
        dispatches: matchingDispatches,
        activeRequests: (state.workforceRequests || []).filter((wr) =>
          wr.eligibleEmployeeIds.includes(workerProfile.employeeId)
        ),
      },
    });
  }

  // Supervisor isolation: restrict operational orders/issues to assigned sector if assigned
  const isSupervisor = req.user.role === 'supervisor';
  const assignedSector = isSupervisor ? req.user.sector : null;
  const sectors = computeSectorSummary(state, evaluation).filter((s) => !assignedSector || s.name === assignedSector);

  const activeShift = state.activeShift || 'Day';
  const allWorkers = state.workers || [];
  const workerMap = new Map(allWorkers.map((w) => [w.employeeId, w]));
  const workersAvailableCount = allWorkers.filter((w) => w.availability !== 'Unavailable').length;
  const workersWorkingCount = allWorkers.filter(
    (w) => w.shift === activeShift && w.attendance === 'Present' && (w.assignedMachineId || w.assignedTaskId || w.availability === 'Assigned')
  ).length;
  const offShiftExtraCount = allWorkers.filter((w) => w.shift !== activeShift && w.availability !== 'Unavailable').length;
  const machineWorkerMap = [...(state.machines || [])]
    .map((m, idx) => ({
      machineNumber: m.machineNumber || idx + 1,
      id: m.id,
      name: m.name,
      sector: m.sector,
      processType: m.processType,
      capabilities: m.capabilities || null,
      operationalStatus: m.operationalStatus,
      isOperational: isMachineOperationalStatus(m.operationalStatus),
      requiredSpecialty: m.requiredSpecialty || (!isMachineOperationalStatus(m.operationalStatus) ? inferSpecialtyFromMachine(m) : null),
      assignedWorkerCount: (m.assignedMembers || []).length,
      assignedMembers: m.assignedMembers || [],
      assignedMemberNames: (m.assignedMembers || []).map((id) => workerMap.get(id)?.fullName || id),
      workloadUnits: m.workloadUnits,
      capacityUnits: m.capacityUnits,
      assignedOrderId: m.assignedOrderId,
    }))
    .sort((a, b) => a.machineNumber - b.machineNumber);

  return res.json({
    user: sanitizeUser(req.user),
    storage: store.getStatus(),
    factory: {
      factoryCode: state.factoryCode,
      factoryName: state.factoryName,
      location: state.location,
    },
    activeShift,
    activeScenario: state.activeScenario,
    referenceTimeIso: state.referenceTimeIso,
    thresholds: state.thresholds,
    uploadedDatasetMeta: state.uploadedDatasetMeta,
    fleetMeta: state.fleetMeta || { isCustom: false, modeLabel: 'Default Demo Data — Sample Fleet', machineCount: (state.machines || []).length },
    statusSummary,
    workerMeta: state.workerMeta || { isCustom: false, modeLabel: 'Current Registered Database Workers' },
    workerMismatch,
    registeredWorkers: fullRoster.filter((p) => p.role === 'worker'),
    companyIntegrations: state.companyIntegrations || [],
    sectors,
    machines: state.machines,
    records: state.records,
    evaluation,
    workers: state.workers,
    workforceOverview: {
      activeShift,
      totalWorkers: allWorkers.length,
      registeredWorkersCount: fullRoster.filter((p) => p.role === 'worker').length,
      onlineWorkersCount: fullRoster.filter((p) => p.role === 'worker' && p.isOnline).length,
      onlineWorkersList: fullRoster
        .filter((p) => p.role === 'worker' && p.isOnline)
        .map((p) => ({
          id: p.employeeId || p.identifier,
          employeeId: p.employeeId || p.identifier,
          name: p.fullName,
          fullName: p.fullName,
          skill: p.skill,
          shift: p.shift,
          assignedMachineId: p.assignedMachineId || null,
          availability: p.availability || 'Available',
          presenceStatus: p.presenceStatus || 'Online',
          isOnline: true,
        })),
      workersAvailableCount,
      workersWorkingCount,
      offShiftExtraCount,
      machineWorkerMap,
    },
    liveDemandRate: state.liveDemandRate || null,
    technicianQueries: state.technicianQueries || [],
    teamRoster: fullRoster,
    latestPredictionReport: state.latestPredictionReport || null,
    companyForecast: state.companyForecast || null,
    defaultCompanyForecast: generateCompany20DayForecast({
      companyConfig: {
        symbol: 'DEFAULT',
        companyName: 'Default Demo Dataset (Smart Plant A)',
        currency: 'USD',
        basePrice: 100.0,
        changePct: 1.4,
        demandBias: 54,
        supplyBias: 52,
      },
      marketQuote: {
        symbol: 'DEFAULT',
        companyName: 'Default Demo Dataset (Smart Plant A)',
        currency: 'USD',
        price: 100.0,
        changePct: 1.4,
        feedMode: 'Default Demo Data',
        isSimulated: true,
      },
      state,
      registeredPersonnel: fullRoster,
    }),
    top10Companies: TOP_10_STOCKS.map((s) => ({ symbol: s.symbol, companyName: s.companyName })),
    machineIncidents: state.machineIncidents || [],
    managerNotifications: state.managerNotifications || [],
    roleNotifications: state.roleNotifications || [],
    liveDemand: state.liveDemand || [],
    workforceRequests: state.workforceRequests,
    notifications: state.notifications,
    sectorIssues: (state.sectorIssues || []).filter((i) => !assignedSector || i.sector === assignedSector),
    actions: state.actions,
    escalations: state.escalations,
    workerDispatches: state.workerDispatches || [],
    businessImpact: computeBusinessImpact(state, evaluation),
    auditLogs: await store.getAuditLogs(factoryCode, 25),
  });
});

// =========================================================================
// CSV UPLOAD, VALIDATION, PREVIEW, TEMPLATE & EXPORT
// =========================================================================
app.get('/api/csv/template', requireAuth, (_req, res) => {
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="factoryguard_template.csv"');
  res.send(CSV_TEMPLATE);
});

app.get('/api/csv/export', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const csv = serializeValidatedCsv(state.records);
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="factoryguard_validated_dataset.csv"');
  res.send(csv);
});

app.post('/api/csv/preview', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const known = new Set((state.machines || []).map((m) => m.id));
  const parsed = parseCsvDataset(req.body.csvText, {
    knownMachines: known,
    referenceTimeMs: Date.parse(state.referenceTimeIso || '2026-12-15T12:00:00+05:30'),
  });
  res.json(parsed);
});

app.post('/api/csv/load-edge-sample', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const csvText = readBundledFile(EDGE_CSV_PATH, 'data/factoryguard_edge_cases.csv');
  if (!csvText) {
    return res.status(404).json({ error: 'Sample edge-case CSV dataset not found in deployment bundle.' });
  }
  const state = await store.getFactoryState(req.user.factory_code);
  const known = new Set((state.machines || []).map((m) => m.id));
  const parsed = parseCsvDataset(csvText, { knownMachines: known });
  res.json({ ...parsed, csvText });
});

app.post('/api/csv/commit', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const known = new Set((state.machines || []).map((m) => m.id));
  const parsed = parseCsvDataset(req.body.csvText, { knownMachines: known });
  if (!parsed.valid) {
    return res.status(400).json({ error: parsed.fatalError || 'CSV validation failed.', parsed });
  }
  state.records = parsed.accepted;
  state.activeScenario = null;
  state.referenceTimeIso = '2026-12-15T12:00:00+05:30';
  state.uploadedDatasetMeta = {
    filename: String(req.body.filename || 'uploaded_dataset.csv'),
    uploadedAt: new Date().toISOString(),
    uploadedBy: req.user.employee_id || req.user.email,
    summary: parsed.summary,
  };
  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.employee_id || req.user.email,
    eventType: 'CSV_DATASET_COMMIT',
    details: state.uploadedDatasetMeta.summary,
  });
  res.json({ ok: true, summary: parsed.summary });
});

app.post('/api/csv/reset', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const baseline = createInitialFactoryState(req.user.factory_code);
  const now = new Date().toISOString();
  const actor = req.user.full_name || req.user.email || req.user.employee_id || req.user.role;

  state.records = baseline.records;
  state.uploadedDatasetMeta = null;
  state.latestPredictionReport = null;
  state.activeScenario = null;
  state.referenceTimeIso = baseline.referenceTimeIso;

  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
  state.managerNotifications.unshift({
    id: `MNF-CSVRST-${Date.now().toString().slice(-5)}`,
    type: 'CSV_DATASET_REMOVED',
    severity: 'Nominal',
    title: 'Removed Uploaded CSV & Restored Default Baseline Dataset',
    message: `${actor} removed custom CSV analytics data and restored the default demo records across all roles.`,
    verified: true,
    createdAt: now,
  });

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email || req.user.employee_id,
    eventType: 'CSV_DATASET_RESET',
    details: { recordsCount: state.records.length },
  });

  return res.json({
    ok: true,
    uploadedDatasetMeta: null,
    latestPredictionReport: null,
    recordsCount: state.records.length,
  });
});

// =========================================================================
// DEMONSTRATION SCENARIOS (A, B, C & SAFE RESET)
// =========================================================================
app.post('/api/scenarios/:id', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const id = String(req.params.id || '').toUpperCase();
  const state = await store.getFactoryState(req.user.factory_code);

  if (id === 'RESET') {
    const baseline = require('./store').createInitialFactoryState(req.user.factory_code);
    // Preserve persistent operational actions, escalations, thresholds, and workers
    state.records = baseline.records;
    state.activeScenario = null;
    state.referenceTimeIso = baseline.referenceTimeIso;
    await store.saveFactoryState(req.user.factory_code, state);
    return res.json({ ok: true, activeScenario: null });
  }

  const sc = SCENARIOS[id];
  if (!sc) return res.status(404).json({ error: 'Unknown scenario ID.' });

  state.records = JSON.parse(JSON.stringify(sc.records));
  state.activeScenario = sc.name;
  state.referenceTimeIso = sc.referenceTimeIso;

  // For Scenario C, ensure ORD-4082 & M-201 are cleanly linked
  if (id === 'C') {
    const hasAction = state.actions.some((a) => a.orderId === 'ORD-4082' && a.status !== 'Completed');
    if (!hasAction) {
      state.actions.unshift({
        actionId: `ACT-${Date.now().toString().slice(-4)}`,
        riskId: 'RSK-MCH-M-201',
        orderId: 'ORD-4082',
        description: '[SIMULATED] Inspect M-201 thermal/vibration breach & check spare bearings',
        priority: 'Critical',
        owner: 'Maintenance Team',
        createdAt: sc.referenceTimeIso,
        dueAt: '2026-12-15T12:00:00+05:30',
        status: 'Pending',
        notes: [],
        history: [{ status: 'Pending', actor: 'Scenario C Engine', at: sc.referenceTimeIso, note: 'Simulated M-201 + ORD-4082 combined disruption initialized' }],
      });
    }
  }

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.employee_id || req.user.email,
    eventType: 'SCENARIO_ACTIVATED',
    details: { scenario: sc.name },
  });
  res.json({ ok: true, scenario: sc });
});

// =========================================================================
// THRESHOLD CONFIGURATION (Manager only)
// =========================================================================
app.put('/api/thresholds', requireAuth, requireRole('manager'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const prevEval = evaluateRisks({
    records: state.records,
    machines: state.machines,
    orders: state.orders,
    customers: state.customers,
    workers: state.workers,
    thresholds: state.thresholds,
    referenceTimeIso: state.referenceTimeIso,
    scenarioTag: state.activeScenario,
  });

  const next = { ...state.thresholds };
  const numericFields = ['tempWarningC', 'tempCriticalC', 'vibWarningMmS', 'vibCriticalMmS', 'defectWarnPct', 'defectCriticalPct', 'deliveryTightHours', 'criticalCutoff', 'highCutoff', 'mediumCutoff', 'lowCutoff'];
  for (const field of numericFields) {
    if (req.body[field] !== undefined) {
      const val = Number(req.body[field]);
      if (!Number.isFinite(val) || val < 0) {
        return res.status(400).json({ error: `Invalid threshold value for ${field}` });
      }
      next[field] = val;
    }
  }
  if (next.tempWarningC >= next.tempCriticalC) {
    return res.status(400).json({ error: 'Temp Warning must be strictly lower than Temp Critical.' });
  }
  if (next.vibWarningMmS >= next.vibCriticalMmS) {
    return res.status(400).json({ error: 'Vibration Warning must be strictly lower than Vibration Critical.' });
  }

  state.thresholds = next;
  await store.saveFactoryState(req.user.factory_code, state);

  const nextEval = evaluateRisks({
    records: state.records,
    machines: state.machines,
    orders: state.orders,
    customers: state.customers,
    workers: state.workers,
    thresholds: next,
    referenceTimeIso: state.referenceTimeIso,
    scenarioTag: state.activeScenario,
  });

  const prevIds = new Set(prevEval.risks.map((r) => `${r.riskId}:${r.status}`));
  const nextIds = new Set(nextEval.risks.map((r) => `${r.riskId}:${r.status}`));
  const changes = [
    ...nextEval.risks.filter((r) => !prevIds.has(`${r.riskId}:${r.status}`)).map((r) => `Added/Updated: ${r.riskId} is now ${r.status} (${r.score ?? 'Unavailable'})`),
    ...prevEval.risks.filter((r) => !nextIds.has(`${r.riskId}:${r.status}`)).map((r) => `Cleared/Changed: ${r.riskId} (was ${r.status})`),
  ];

  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email,
    eventType: 'THRESHOLDS_UPDATED',
    details: { changes },
  });

  res.json({ ok: true, thresholds: next, changes });
});

app.post('/api/thresholds/reset', requireAuth, requireRole('manager'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  state.thresholds = { ...DEFAULT_THRESHOLDS };
  await store.saveFactoryState(req.user.factory_code, state);
  res.json({ ok: true, thresholds: state.thresholds });
});

// =========================================================================
// INTELLIGENT WORKFORCE COORDINATION & NOTIFICATIONS
// =========================================================================
app.post('/api/workforce/requests', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const sector = String(req.body.sector || 'Sector A — Fabrication');
  const site = String(req.body.site || 'Site A');
  const skill = String(req.body.skill || 'Fabricator');
  const count = Math.max(1, Number(req.body.count || 1));
  const shift = String(req.body.shift || 'Day');
  const urgency = String(req.body.urgency || 'Urgent');
  const reason = String(req.body.reason || 'Production staffing shortfall');
  const mode = req.body.mode === 'targeted' ? 'targeted' : 'broadcast';
  const selectedIds = Array.isArray(req.body.targetEmployeeIds) ? req.body.targetEmployeeIds : [];

  // Identify eligible qualified workers (matching skill, shift, available, not already assigned)
  const eligible = (state.workers || []).filter((w) => {
    const matchesSkill = w.skill === skill;
    const matchesShift = w.shift === shift;
    const isFree = w.availability === 'Available' && !w.assignedTaskId && w.attendance === 'Present';
    const matchesTarget = mode === 'broadcast' || selectedIds.includes(w.employeeId);
    return matchesSkill && matchesShift && isFree && matchesTarget;
  });

  const requestId = `WREQ-${Date.now().toString().slice(-5)}`;
  const reqObj = {
    requestId,
    factoryCode: req.user.factory_code,
    sector,
    site,
    skill,
    count,
    shift,
    urgency,
    durationHours: Number(req.body.durationHours || 4),
    reason,
    mode,
    requestedBy: req.user.employee_id || req.user.email,
    createdAt: new Date().toISOString(),
    eligibleEmployeeIds: eligible.map((w) => w.employeeId),
    responses: {},
    status: eligible.length === 0 ? 'No Eligible Workers Found' : 'Open',
  };

  state.workforceRequests.unshift(reqObj);
  if (eligible.length > 0) {
    state.notifications.unshift({
      notificationId: `NTF-${Date.now().toString().slice(-5)}`,
      factoryCode: req.user.factory_code,
      requestId,
      targetEmployeeIds: eligible.map((w) => w.employeeId),
      broadcastSkill: mode === 'broadcast' ? skill : null,
      title: `${urgency} workforce requirement: ${site} (${sector}) needs ${count} ${skill}(s)`,
      message: `${urgency}: ${site} needs ${count} ${skill}(s) for ${shift} shift. Reason: ${reason}. Please acknowledge availability.`,
      createdAt: new Date().toISOString(),
    });
  }

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.employee_id || req.user.email,
    eventType: 'WORKFORCE_REQUEST_CREATED',
    details: { requestId, skill, count, eligibleCount: eligible.length },
  });

  res.status(201).json({ request: reqObj, eligibleWorkers: eligible });
});

app.post('/api/workforce/respond', requireAuth, async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const requestId = String(req.body.requestId || '');
  const decision = String(req.body.decision || ''); // Accept | Reject | Unavailable
  const employeeId = req.user.role === 'worker' ? req.user.employee_id : String(req.body.employeeId || '');

  if (!['Accept', 'Reject', 'Unavailable'].includes(decision)) {
    return res.status(400).json({ error: 'Decision must be Accept, Reject, or Unavailable.' });
  }

  const wr = (state.workforceRequests || []).find((r) => r.requestId === requestId);
  if (!wr) return res.status(404).json({ error: 'Workforce request not found.' });
  if (!wr.eligibleEmployeeIds.includes(employeeId)) {
    return res.status(403).json({ error: 'Worker is not in the eligible recipient list for this request.' });
  }

  const worker = (state.workers || []).find((w) => w.employeeId === employeeId);
  if (!worker) return res.status(404).json({ error: 'Worker profile not found.' });

  if (decision === 'Accept') {
    // Prevent double allocation!
    if (worker.assignedTaskId && worker.assignedTaskId !== requestId) {
      return res.status(409).json({
        error: `Double-allocation prevented: ${employeeId} is already allocated to ${worker.assignedTaskId}.`,
      });
    }
    const acceptedCount = Object.values(wr.responses).filter((r) => r === 'Accept').length;
    if (acceptedCount >= wr.count && wr.responses[employeeId] !== 'Accept') {
      return res.status(409).json({ error: 'Workforce request staffing count is already filled.' });
    }
    worker.assignedTaskId = requestId;
    worker.availability = 'Assigned';
    worker.sector = wr.sector;
    worker.site = wr.site;
  } else if (decision === 'Unavailable') {
    worker.availability = 'Unavailable';
  }

  wr.responses[employeeId] = decision;
  const totalAccepted = Object.values(wr.responses).filter((r) => r === 'Accept').length;
  wr.status = totalAccepted >= wr.count ? 'Fulfilled' : 'Open';

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: employeeId,
    eventType: 'WORKFORCE_RESPONSE',
    details: { requestId, employeeId, decision },
  });
  res.json({ ok: true, request: wr, worker });
});

app.post('/api/workforce/attendance', requireAuth, async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const employeeId = req.user.role === 'worker' ? req.user.employee_id : String(req.body.employeeId || '').trim();
  if (!employeeId) return res.status(400).json({ error: 'Employee ID is required.' });
  if (!Array.isArray(state.workers)) state.workers = [];
  let worker = state.workers.find((w) => w.employeeId.toLowerCase() === employeeId.toLowerCase());
  if (!worker) {
    if (req.user.role === 'worker') {
      worker = {
        employeeId: req.user.employee_id,
        fullName: req.user.full_name,
        email: req.user.email || null,
        skill: (req.user.skills && req.user.skills[0]) || 'Mechanical Technician',
        qualification: 'Certified Operator',
        experienceYears: 4,
        sector: req.user.sector || 'Sector A — Fabrication',
        site: 'Site A',
        shift: req.user.shift || 'Day',
        availability: 'Available',
        attendance: 'Present',
        assignedMachineId: null,
        assignedTaskId: null,
      };
      state.workers.push(worker);
    } else {
      return res.status(404).json({ error: 'Worker not found.' });
    }
  }
  if (req.body.attendance) worker.attendance = String(req.body.attendance);
  if (req.body.availability) {
    if (req.body.availability === 'Available') worker.assignedTaskId = null;
    worker.availability = String(req.body.availability);
  }
  worker.isOnline = true;
  worker.presenceStatus = worker.availability === 'Unavailable' ? 'Unavailable' : 'Online';

  setUserPresenceInState(
    state,
    { id: req.user.id, role: 'worker', employee_id: worker.employeeId, email: worker.email || null, full_name: worker.fullName },
    { isOnline: true, availability: worker.availability }
  );
  await store.updateUserAvailabilityInDb(req.user.factory_code, worker.employeeId, worker.availability);

  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
  state.managerNotifications.unshift({
    id: `MNF-ATT-${Date.now().toString().slice(-5)}`,
    type: 'WORKER_PRESENCE_UPDATED',
    severity: 'Nominal',
    title: `Worker Presence Updated: ${worker.fullName} (${worker.employeeId}) -> ${worker.availability}`,
    message: `${worker.fullName} (${worker.skill}) marked status as ${worker.attendance} / ${worker.availability}.`,
    verified: true,
    createdAt: new Date().toISOString(),
  });

  await store.saveFactoryState(req.user.factory_code, state);
  res.json({ ok: true, worker });
});

// =========================================================================
// SECTOR ISSUES, RECOVERY PLANS, ACTION CENTER & ESCALATIONS
// =========================================================================
app.post('/api/sector-issues', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const issue = {
    issueId: `ISS-${Date.now().toString().slice(-5)}`,
    site: String(req.body.site || 'Site A'),
    sector: String(req.body.sector || req.user.sector || 'Sector A — Fabrication'),
    reporter: req.user.employee_id || req.user.email,
    timestamp: new Date().toISOString(),
    category: String(req.body.category || 'Machine'),
    description: String(req.body.description || '').trim(),
    severity: String(req.body.severity || 'High'),
    evidence: String(req.body.evidence || 'Supervisor floor inspection'),
    owner: String(req.body.owner || 'Maintenance Team'),
    status: 'Open',
  };
  if (!issue.description) return res.status(400).json({ error: 'Issue description is required.' });
  state.sectorIssues.unshift(issue);
  await store.saveFactoryState(req.user.factory_code, state);
  res.status(201).json({ issue });
});

app.get('/api/recovery/:orderId', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const evaluation = evaluateRisks({
    records: state.records,
    machines: state.machines,
    orders: state.orders,
    customers: state.customers,
    workers: state.workers,
    thresholds: state.thresholds,
    referenceTimeIso: state.referenceTimeIso,
    scenarioTag: state.activeScenario,
  });
  const plan = buildRecoveryPlan({
    orderId: req.params.orderId,
    evaluation,
    machines: state.machines,
    workers: state.workers,
  });
  if (!plan) return res.status(404).json({ error: 'Order not found for recovery plan.' });
  res.json(plan);
});

app.post('/api/recovery/approve', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const orderId = String(req.body.orderId || '');
  const actionTitle = String(req.body.title || '').trim();
  const ownerRole = String(req.body.ownerRole || 'Maintenance Team');
  if (!orderId || !actionTitle) return res.status(400).json({ error: 'orderId and action title are required.' });

  const action = {
    actionId: `ACT-${Date.now().toString().slice(-5)}`,
    riskId: `RSK-REC-${orderId}`,
    orderId,
    description: actionTitle,
    priority: 'High',
    owner: ownerRole,
    createdAt: new Date().toISOString(),
    dueAt: new Date(Date.now() + 2 * 3600000).toISOString(),
    status: 'Acknowledged',
    notes: [`Approved via Production Recovery Plan by ${req.user.employee_id || req.user.email}`],
    history: [
      { status: 'Acknowledged', actor: `${req.user.full_name} (${req.user.role})`, at: new Date().toISOString(), note: 'Recovery plan approved' },
    ],
  };
  state.actions.unshift(action);
  await store.saveFactoryState(req.user.factory_code, state);
  res.status(201).json({ action });
});

app.post('/api/actions', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const description = String(req.body.description || '').trim();
  if (!description) return res.status(400).json({ error: 'Action description is required.' });
  const now = new Date().toISOString();
  const action = {
    actionId: `ACT-${Date.now().toString().slice(-5)}`,
    riskId: String(req.body.riskId || 'RSK-MANUAL'),
    orderId: String(req.body.orderId || 'ORD-4082'),
    description,
    priority: String(req.body.priority || 'High'),
    owner: String(req.body.owner || 'Maintenance Team'),
    createdAt: now,
    dueAt: new Date(Date.now() + 3 * 3600000).toISOString(),
    status: 'Pending',
    notes: [],
    history: [{ status: 'Pending', actor: `${req.user.full_name} (${req.user.role})`, at: now, note: 'Action created' }],
  };
  state.actions.unshift(action);
  await store.saveFactoryState(req.user.factory_code, state);
  res.status(201).json({ action });
});

app.patch('/api/actions/:id', requireAuth, async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const action = (state.actions || []).find((a) => a.actionId === req.params.id);
  if (!action) return res.status(404).json({ error: 'Action not found.' });

  const allowed = ['Pending', 'Acknowledged', 'In Progress', 'Blocked', 'Completed', 'Cancelled'];
  const nextStatus = req.body.status ? String(req.body.status) : action.status;
  if (!allowed.includes(nextStatus)) {
    return res.status(400).json({ error: `Unsupported action status: ${nextStatus}` });
  }

  const actor = `${req.user.full_name} (${req.user.role})`;
  const now = new Date().toISOString();
  const note = String(req.body.note || '').trim();
  if (req.body.owner && ['manager', 'supervisor'].includes(req.user.role)) {
    action.owner = String(req.body.owner);
  }
  action.status = nextStatus;
  if (note) action.notes.push(`${now} [${actor}]: ${note}`);
  action.history.push({ status: nextStatus, actor, at: now, note: note || `Updated to ${nextStatus}` });

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: actor,
    eventType: 'ACTION_UPDATED',
    details: { actionId: action.actionId, status: nextStatus },
  });
  res.json({ action });
});

app.post('/api/escalations', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const description = String(req.body.description || '').trim();
  const reason = String(req.body.reason || '').trim();
  if (!description || !reason) return res.status(400).json({ error: 'Description and escalation reason are required.' });

  const now = new Date().toISOString();
  const actor = `${req.user.full_name} (${req.user.role})`;
  let linkedMachine = req.body.machineId
    ? (state.machines || []).find((m) => m.id.toUpperCase() === String(req.body.machineId).trim().toUpperCase())
    : null;
  if (!linkedMachine) {
    const numMatch = `${description} ${reason}`.match(/\b(?:machine|mach|unit|M-)\s*#?\s*(\d{1,3})\b/i);
    if (numMatch) {
      const n = Number(numMatch[1]);
      linkedMachine = (state.machines || []).find(
        (m) => Number(m.machineNumber) === n || m.id.toUpperCase() === `M-${n}`
      );
    }
  }
  if (linkedMachine) {
    linkedMachine.operationalStatus = 'Offline / Maintenance Required';
    linkedMachine.lastIssue = description;
    linkedMachine.updatedAt = now;
  }

  const esc = {
    escalationId: `ESC-${Date.now().toString().slice(-5)}`,
    riskId: String(req.body.riskId || (linkedMachine ? `RSK-MCH-${linkedMachine.id}` : 'RSK-MCH-M-201')),
    machineId: linkedMachine ? linkedMachine.id : null,
    orderId: String(req.body.orderId || linkedMachine?.assignedOrderId || 'ORD-4082'),
    site: String(req.body.site || linkedMachine?.sector || 'Site A'),
    severity: String(req.body.severity || 'Critical'),
    description,
    reason,
    assignedTo: String(req.body.assignedTo || 'Plant Manager'),
    createdAt: now,
    status: 'Open',
    notes: [],
    resolutionDetails: null,
    history: [{ status: 'Open', actor, at: now, note: reason }],
  };
  state.escalations.unshift(esc);
  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
  state.managerNotifications.unshift({
    id: `MNF-ESC-${Date.now().toString().slice(-5)}`,
    type: 'ESCALATION_CREATED',
    severity: esc.severity,
    escalationId: esc.escalationId,
    machineId: esc.machineId,
    title: `Escalation ${esc.escalationId}${linkedMachine ? ` (${linkedMachine.id} Offline)` : ''}`,
    message: `${actor} escalated: "${description}" — ${reason}.`,
    verified: false,
    createdAt: now,
  });

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: actor,
    eventType: 'ESCALATION_CREATED',
    details: { escalationId: esc.escalationId, severity: esc.severity, machineId: esc.machineId },
  });
  res.status(201).json({ escalation: esc });
});

app.patch('/api/escalations/:id', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const esc = (state.escalations || []).find((e) => e.escalationId === req.params.id);
  if (!esc) return res.status(404).json({ error: 'Escalation not found.' });

  const nextStatus = req.body.status ? String(req.body.status) : esc.status;
  if (nextStatus === 'Resolved' && req.user.role !== 'manager' && !req.body.resolutionDetails) {
    return res.status(400).json({ error: 'Resolution details are required to resolve an escalation.' });
  }
  if (nextStatus === 'Resolved' && esc.severity === 'Critical' && !String(req.body.resolutionDetails || '').trim()) {
    return res.status(400).json({ error: 'Unresolved critical issues cannot be closed without documented resolution details.' });
  }

  const actor = `${req.user.full_name} (${req.user.role})`;
  const now = new Date().toISOString();
  if (req.body.assignedTo) esc.assignedTo = String(req.body.assignedTo);
  if (req.body.severity) esc.severity = String(req.body.severity);
  const note = String(req.body.note || '').trim();
  if (note) esc.notes.push(`${now} [${actor}]: ${note}`);
  if (req.body.resolutionDetails) esc.resolutionDetails = String(req.body.resolutionDetails).trim();
  esc.status = nextStatus;
  esc.history.push({ status: nextStatus, actor, at: now, note: note || esc.resolutionDetails || `Updated to ${nextStatus}` });

  if (nextStatus === 'Resolved' && esc.machineId) {
    const linked = (state.machines || []).find((m) => m.id === esc.machineId);
    if (linked && linked.operationalStatus === 'Offline / Maintenance Required') {
      linked.operationalStatus = 'Online';
      linked.lastIssue = null;
      linked.updatedAt = now;
    }
  }

  await store.saveFactoryState(req.user.factory_code, state);
  res.json({ escalation: esc });
});

// =========================================================================
// AI EXPLANATION ENGINE (Server-Side API Key + Deterministic Fallback)
// =========================================================================
app.post('/api/ai/explain', requireAuth, async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const evaluation = evaluateRisks({
    records: state.records,
    machines: state.machines,
    orders: state.orders,
    customers: state.customers,
    workers: state.workers,
    thresholds: state.thresholds,
    referenceTimeIso: state.referenceTimeIso,
    scenarioTag: state.activeScenario,
  });

  const focusOrderId = req.body.orderId || (evaluation.orderAssessments[0] && evaluation.orderAssessments[0].orderId);
  const plan = focusOrderId
    ? buildRecoveryPlan({ orderId: focusOrderId, evaluation, machines: state.machines, workers: state.workers })
    : null;

  const targetRole = req.user.role === 'worker' ? 'worker' : String(req.body.perspective || req.user.role);
  const explanation = await generateExplanation({
    role: targetRole,
    forceRetry: Boolean(req.body.retry),
    findings: {
      risks: evaluation.risks.slice(0, 6),
      focusOrder: plan ? plan.order : null,
      recommendedActions: plan ? plan.recommendedActions : [],
      missingSummary: evaluation.risks.filter((r) => r.status === 'Unavailable').map((r) => r.title),
    },
  });

  res.json(explanation);
});

// =========================================================================
// WORKER MACHINE PROBLEM REPORTING -> MANAGER SLA -> AI AUTO-DECISION
// =========================================================================
app.post('/api/incidents/report', requireAuth, async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const machineId = String(req.body.machineId || '').trim();
  const problemType = String(req.body.problemType || 'Thermal / Vibration Anomaly').trim();
  const severity = ['Critical', 'High', 'Medium'].includes(req.body.severity) ? req.body.severity : 'High';
  const description = String(req.body.description || '').trim();
  const slaSeconds = Math.max(5, Math.min(3600, Number(req.body.responseWindowSeconds || 45)));

  const machine = (state.machines || []).find((m) => m.id === machineId);
  if (!machine) return res.status(404).json({ error: `Machine "${machineId}" not found in 20-machine fleet.` });
  if (!description) return res.status(400).json({ error: 'Problem description is required.' });

  const nowMs = Date.now();
  const reportedAt = new Date(nowMs).toISOString();
  const slaDeadlineAt = new Date(nowMs + slaSeconds * 1000).toISOString();
  const reporterId = req.user.employee_id || req.user.email || req.user.full_name;

  const isOfflineFailure =
    severity === 'Critical' ||
    /(?:not\s+work|down\b|fail|broken|offline|stopped|fault|jam|halt|electrical|maintenance)/i.test(`${problemType} ${description}`);
  machine.operationalStatus = isOfflineFailure ? 'Offline / Maintenance Required' : 'Warning';
  machine.lastIssue = description;
  machine.updatedAt = reportedAt;

  const incident = {
    incidentId: `INC-${nowMs.toString().slice(-5)}`,
    factoryCode: req.user.factory_code,
    machineId: machine.id,
    machineNumber: machine.machineNumber,
    sector: machine.sector,
    orderId: machine.assignedOrderId || null,
    reportedBy: reporterId,
    reporterName: req.user.full_name,
    reporterRole: req.user.role,
    problemType,
    severity,
    description,
    reportedAt,
    slaDeadlineAt,
    responseWindowSeconds: slaSeconds,
    status: 'Awaiting Manager',
    aiDecision: null,
    managerResponse: null,
  };

  if (!Array.isArray(state.machineIncidents)) state.machineIncidents = [];
  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
  if (!Array.isArray(state.escalations)) state.escalations = [];

  state.machineIncidents.unshift(incident);
  if (isOfflineFailure) {
    state.escalations.unshift({
      escalationId: `ESC-${nowMs.toString().slice(-5)}`,
      riskId: `RSK-MCH-${machine.id}`,
      machineId: machine.id,
      orderId: machine.assignedOrderId || 'ORD-4082',
      site: machine.sector || 'Site A',
      severity,
      description: `${machine.id} (#${machine.machineNumber} ${machine.name}): ${problemType} — ${description}`,
      reason: `Incident ${incident.incidentId} reported by ${req.user.full_name} (${req.user.role})`,
      assignedTo: 'Plant Manager',
      createdAt: reportedAt,
      status: 'Open',
      notes: [],
      resolutionDetails: null,
      history: [{ status: 'Open', actor: `${req.user.full_name} (${req.user.role})`, at: reportedAt, note: description }],
    });
  }
  state.managerNotifications.unshift({
    id: `MNF-${nowMs.toString().slice(-5)}`,
    type: 'WORKER_MACHINE_REPORT',
    severity,
    incidentId: incident.incidentId,
    machineId: machine.id,
    title: `${machine.id} (${machine.operationalStatus}): ${problemType} (${severity})`,
    message: `${req.user.full_name} (${reporterId}) reported: "${description}". Respond before SLA expires (${slaSeconds}s) or FactoryGuard AI will auto-manage workload & assignments.`,
    verified: false,
    createdAt: reportedAt,
  });

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: reporterId,
    eventType: 'MACHINE_PROBLEM_REPORTED',
    details: { incidentId: incident.incidentId, machineId: machine.id, severity, slaSeconds },
  });

  res.status(201).json({ incident });
});

app.post('/api/incidents/:id/evaluate-sla', requireAuth, async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const inc = (state.machineIncidents || []).find((i) => i.incidentId === req.params.id);
  if (!inc) return res.status(404).json({ error: 'Incident not found.' });

  if (req.body.forceTimeout && inc.status === 'Awaiting Manager') {
    inc.slaDeadlineAt = new Date(Date.now() - 1000).toISOString();
  }

  let decision = inc.aiDecision;
  if (inc.status === 'Awaiting Manager' && Date.parse(inc.slaDeadlineAt) <= Date.now()) {
    decision = await executeAutonomousIncidentDecision(state, inc);
    await store.saveFactoryState(req.user.factory_code, state);
    await store.appendAuditLog({
      factoryCode: req.user.factory_code,
      actorRole: 'ai-coordinator',
      actorLabel: decision.aiNote.provider,
      eventType: 'AI_AUTONOMOUS_DECISION',
      details: { incidentId: inc.incidentId, decisionId: decision.decisionId, backupMachine: decision.backupMachineId },
    });
  }
  res.json({ incident: inc, decision });
});

app.post('/api/incidents/:id/manager-respond', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const inc = (state.machineIncidents || []).find((i) => i.incidentId === req.params.id);
  if (!inc) return res.status(404).json({ error: 'Incident not found.' });

  const backupMachineId = String(req.body.backupMachineId || '').trim();
  const note = String(req.body.note || 'Manager responded directly to machine alert.').trim();
  const faulted = (state.machines || []).find((m) => m.id === inc.machineId);
  const backup = backupMachineId ? (state.machines || []).find((m) => m.id === backupMachineId) : null;

  if (faulted && backup && backup.id !== faulted.id) {
    const moveUnits = Math.min(faulted.workloadUnits || 0, backup.freeCapacityUnits || 0);
    faulted.operationalStatus = 'Maintenance Hold';
    faulted.workloadUnits -= moveUnits;
    faulted.freeCapacityUnits += moveUnits;
    backup.workloadUnits += moveUnits;
    backup.freeCapacityUnits -= moveUnits;

    (faulted.assignedMembers || []).forEach((empId) => {
      const w = (state.workers || []).find((x) => x.employeeId === empId);
      if (w) {
        w.assignedMachineId = backup.id;
        w.sector = backup.sector;
        if (!backup.assignedMembers.includes(empId)) backup.assignedMembers.push(empId);
      }
      state.notifications.unshift({
        notificationId: `NTF-${Date.now().toString().slice(-5)}-${empId}`,
        factoryCode: req.user.factory_code,
        targetEmployeeIds: [empId],
        title: `Manager Reassigned You to ${backup.id}`,
        message: `${req.user.full_name} moved ${moveUnits} workload units from ${faulted.id} to ${backup.id}. Note: ${note}`,
        source: 'MANAGER_RESPONSE',
        createdAt: new Date().toISOString(),
      });
    });
  }

  inc.status = 'Manager Responded';
  inc.managerResponse = {
    by: req.user.email || req.user.full_name,
    backupMachineId: backup ? backup.id : null,
    note,
    respondedAt: new Date().toISOString(),
  };

  await store.saveFactoryState(req.user.factory_code, state);
  res.json({ incident: inc });
});

app.post('/api/incidents/:id/manager-verify', requireAuth, requireRole('manager'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const inc = (state.machineIncidents || []).find((i) => i.incidentId === req.params.id);
  if (!inc || !inc.aiDecision) return res.status(404).json({ error: 'AI decision for this incident not found.' });

  const action = req.body.action === 'override' ? 'override' : 'verify';
  const now = new Date().toISOString();

  if (action === 'override') {
    const newMachineId = String(req.body.backupMachineId || '').trim();
    const newWorkload = Number(req.body.workloadUnits);
    const prevBackup = (state.machines || []).find((m) => m.id === inc.aiDecision.backupMachineId);
    const nextBackup = (state.machines || []).find((m) => m.id === newMachineId);
    if (!nextBackup) return res.status(404).json({ error: 'Selected override machine not found.' });

    const units = Number.isFinite(newWorkload) && newWorkload > 0 ? newWorkload : inc.aiDecision.movedWorkloadUnits || 30;
    if (prevBackup && prevBackup.id !== nextBackup.id) {
      prevBackup.workloadUnits = Math.max(0, (prevBackup.workloadUnits || 0) - inc.aiDecision.movedWorkloadUnits);
      prevBackup.freeCapacityUnits = Math.min(prevBackup.capacityUnits || 100, (prevBackup.freeCapacityUnits || 0) + inc.aiDecision.movedWorkloadUnits);
    }
    if (prevBackup?.id !== nextBackup.id) {
      nextBackup.workloadUnits = (nextBackup.workloadUnits || 0) + units;
      nextBackup.freeCapacityUnits = Math.max(0, (nextBackup.freeCapacityUnits || 0) - units);
    }

    (inc.aiDecision.reassignedWorkers || []).forEach((rw) => {
      if (rw.role === 'Production Continuity') {
        const w = (state.workers || []).find((x) => x.employeeId === rw.employeeId);
        if (w) {
          w.assignedMachineId = nextBackup.id;
          w.sector = nextBackup.sector;
        }
        if (!nextBackup.assignedMembers.includes(rw.employeeId)) nextBackup.assignedMembers.push(rw.employeeId);
        state.notifications.unshift({
          notificationId: `NTF-${Date.now().toString().slice(-5)}-${rw.employeeId}`,
          factoryCode: req.user.factory_code,
          targetEmployeeIds: [rw.employeeId],
          title: `Manager Override: Updated to ${nextBackup.id}`,
          message: `Plant Manager ${req.user.full_name} adjusted AI decision: report to ${nextBackup.id} (${units} units).`,
          source: 'MANAGER_OVERRIDE',
          createdAt: now,
        });
      }
    });

    inc.aiDecision.managerOverride = {
      by: req.user.email || req.user.full_name,
      backupMachineId: nextBackup.id,
      workloadUnits: units,
      note: String(req.body.note || 'Manager override applied'),
      at: now,
    };
    inc.status = 'Manager Overridden & Verified';
  } else {
    inc.status = 'Verified by Manager';
  }

  inc.aiDecision.managerVerified = true;
  inc.aiDecision.verifiedAt = now;
  (state.managerNotifications || []).forEach((n) => {
    if (n.incidentId === inc.incidentId) n.verified = true;
  });

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email,
    eventType: action === 'override' ? 'AI_DECISION_OVERRIDDEN' : 'AI_DECISION_VERIFIED',
    details: { incidentId: inc.incidentId, decisionId: inc.aiDecision.decisionId },
  });

  res.json({ incident: inc });
});

// =========================================================================
// LIVE DEMAND TRACKING & AUTO WORKLOAD / SUPPLY ADJUSTMENT
// =========================================================================
app.post('/api/demand/update', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const orderId = String(req.body.orderId || '').trim();
  const newDemandUnits = Number(req.body.newDemandUnits);
  if (!orderId || !Number.isFinite(newDemandUnits) || newDemandUnits <= 0) {
    return res.status(400).json({ error: 'Valid orderId and positive newDemandUnits are required.' });
  }

  const result = await rebalanceLiveDemand(state, {
    orderId,
    newDemandUnits,
    reason: String(req.body.reason || 'Live customer demand update'),
  });
  if (!result) return res.status(404).json({ error: `Order "${orderId}" not found in live demand tracker.` });

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email || req.user.employee_id,
    eventType: 'LIVE_DEMAND_REBALANCED',
    details: { orderId, newDemandUnits, adjustedMachines: result.adjustedMachines },
  });

  res.json(result);
});

// =========================================================================
// AI LIVE DEMAND API FEED (.ENV AI KEY + TELEMETRY)
// =========================================================================
app.get('/api/demand/live', requireAuth, async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const refreshed = await fetchAiLiveDemandRate(state);
  state.liveDemandRate = refreshed;
  await store.saveFactoryState(req.user.factory_code, state);
  res.json(refreshed);
});

app.post('/api/demand/live/refresh', requireAuth, async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const refreshed = await fetchAiLiveDemandRate(state);
  state.liveDemandRate = refreshed;
  await store.saveFactoryState(req.user.factory_code, state);
  res.json(refreshed);
});

// =========================================================================
// TECHNICIAN AI QUERY ENGINE (NEW MACHINES #21+, DEMAND SURGE, OFF-SHIFT CALLOUT)
// =========================================================================
app.post('/api/technician/query', requireAuth, async (req, res) => {
  const query = String(req.body.query || '').trim();
  if (!query) {
    return res.status(400).json({ error: 'Technician query text is required.' });
  }
  const state = await store.getFactoryState(req.user.factory_code);
  const submittedBy = req.user.full_name || req.user.employee_id || req.user.email || 'Technician';
  const employeeId = req.user.employee_id || null;

  const queryRecord = await processTechnicianQueryUpdate(state, { query, submittedBy, employeeId });
  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: employeeId || req.user.email || submittedBy,
    eventType: 'TECHNICIAN_AI_QUERY',
    details: {
      queryId: queryRecord.queryId,
      addedMachines: queryRecord.addedMachines.map((m) => `${m.machineNumber}:${m.id}`),
      demandDeltaUnits: queryRecord.demandDeltaUnits,
      offShiftNotifiedCount: queryRecord.offShiftWorkersNotified.length,
      provider: queryRecord.analysis.provider,
    },
  });

  res.status(201).json({
    ok: true,
    queryRecord,
    totalMachines: state.machines.length,
    liveDemandRate: state.liveDemandRate,
  });
});

// =========================================================================
// SUPERVISOR CHATBOT PANEL (AI AUTO-UPDATES MACHINES, DEMAND & WORK ASSIGNMENTS IN MANAGER DASHBOARD)
// =========================================================================
app.post('/api/supervisor/chat', requireAuth, requireRole('supervisor', 'manager'), async (req, res) => {
  const message = String(req.body.message || req.body.query || '').trim();
  if (!message) {
    return res.status(400).json({ error: 'Chat message is required.' });
  }
  const state = await store.getFactoryState(req.user.factory_code);
  const submittedBy = req.user.full_name || req.user.email || req.user.employee_id || 'Supervisor';
  const employeeId = req.user.employee_id || null;

  const queryRecord = await processTechnicianQueryUpdate(state, {
    query: message,
    submittedBy,
    employeeId,
    senderRole: 'supervisor',
    senderSector: req.user.sector || 'Sector A — Fabrication',
  });
  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email || employeeId || submittedBy,
    eventType: 'SUPERVISOR_CHATBOT_UPDATE',
    details: {
      queryId: queryRecord.queryId,
      addedMachines: queryRecord.addedMachines.map((m) => `${m.machineNumber}:${m.id}`),
      demandDeltaUnits: queryRecord.demandDeltaUnits,
      demandDeltaPct: queryRecord.demandDeltaPct,
      updatedAssignments: queryRecord.updatedAssignments,
      offShiftNotifiedCount: queryRecord.offShiftWorkersNotified.length,
      provider: queryRecord.analysis.provider,
    },
  });

  res.status(201).json({
    ok: true,
    queryRecord,
    totalMachines: state.machines.length,
    liveDemandRate: state.liveDemandRate,
  });
});

// =========================================================================
// SECURE AMBIENT TEMPERATURE TELEMETRY (TEMP_API -> GEOLOCATION / GUNTUR DEFAULT)
// =========================================================================
const DEFAULT_GUNTUR_COORDS = {
  lat: 16.3067,
  lon: 80.4365,
  city: 'Guntur',
  region: 'Andhra Pradesh',
  country: 'India',
};
const ambientWeatherCache = new Map();

app.get('/api/weather/ambient', requireAuth, async (req, res) => {
  const rawLat = req.query.lat !== undefined ? Number(req.query.lat) : NaN;
  const rawLon = req.query.lon !== undefined ? Number(req.query.lon) : NaN;
  const hasUserGeo =
    Number.isFinite(rawLat) && Number.isFinite(rawLon) && Math.abs(rawLat) <= 90 && Math.abs(rawLon) <= 180;

  const lat = hasUserGeo ? Math.round(rawLat * 10000) / 10000 : DEFAULT_GUNTUR_COORDS.lat;
  const lon = hasUserGeo ? Math.round(rawLon * 10000) / 10000 : DEFAULT_GUNTUR_COORDS.lon;
  const cacheKey = `${lat.toFixed(2)},${lon.toFixed(2)}`;

  const cached = ambientWeatherCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedMs < 60000) {
    return res.json({
      ...cached.payload,
      sourceMode: hasUserGeo ? 'geolocation' : 'default_guntur',
      cached: true,
    });
  }

  const tempApiKey = String(process.env.TEMP_API || '').trim();
  if (tempApiKey) {
    try {
      const url = `https://api.weatherapi.com/v1/current.json?key=${encodeURIComponent(tempApiKey)}&q=${lat},${lon}&aqi=no`;
      const resp = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.current && Number.isFinite(Number(data.current.temp_c))) {
          const payload = {
            tempC: Math.round(Number(data.current.temp_c) * 10) / 10,
            feelsLikeC: Number.isFinite(Number(data.current.feelslike_c)) ? Math.round(Number(data.current.feelslike_c) * 10) / 10 : null,
            humidity: Number(data.current.humidity || 55),
            condition: data.current.condition?.text || 'Clear',
            locationName: data.location?.name || (hasUserGeo ? 'Current Location' : DEFAULT_GUNTUR_COORDS.city),
            region: data.location?.region || (hasUserGeo ? '' : DEFAULT_GUNTUR_COORDS.region),
            country: data.location?.country || (hasUserGeo ? '' : DEFAULT_GUNTUR_COORDS.country),
            lat,
            lon,
            sourceMode: hasUserGeo ? 'geolocation' : 'default_guntur',
            provider: 'TEMP_API Live Ambient Feed',
            isFallback: false,
            updatedAt: new Date().toISOString(),
          };
          ambientWeatherCache.set(cacheKey, { fetchedMs: Date.now(), payload });
          return res.json(payload);
        }
      }
    } catch (_) {}
  }

  // Graceful simulated baseline fallback if TEMP_API is missing, rate-limited, or unreachable
  const hourWave = Math.sin((Date.now() / 3600000) * 0.5) * 1.4;
  const fallbackPayload = {
    tempC: Math.round((29.2 + hourWave) * 10) / 10,
    feelsLikeC: Math.round((30.8 + hourWave) * 10) / 10,
    humidity: 58,
    condition: 'Ambient Baseline (Simulated Fallback)',
    locationName: hasUserGeo ? `GPS (${lat.toFixed(2)}, ${lon.toFixed(2)})` : DEFAULT_GUNTUR_COORDS.city,
    region: hasUserGeo ? 'Detected Location' : DEFAULT_GUNTUR_COORDS.region,
    country: hasUserGeo ? '' : DEFAULT_GUNTUR_COORDS.country,
    lat,
    lon,
    sourceMode: hasUserGeo ? 'geolocation' : 'default_guntur',
    provider: 'Simulated Ambient Fallback',
    isFallback: true,
    updatedAt: new Date().toISOString(),
  };
  return res.json(fallbackPayload);
});

// =========================================================================
// REAL-TIME TOP 10 GLOBAL COMPANIES + SEARCHABLE MARKET & SUPPLY/DEMAND API
// =========================================================================
const TOP_10_STOCKS = [
  { symbol: 'AAPL',  shortTicker: 'AAPL',  companyName: 'Apple Inc.',                 currency: 'USD', basePrice: 228.50, changePct:  1.24, demandBias: 62, supplyBias: 58 },
  { symbol: 'MSFT',  shortTicker: 'MSFT',  companyName: 'Microsoft Corp.',            currency: 'USD', basePrice: 436.80, changePct:  0.92, demandBias: 58, supplyBias: 55 },
  { symbol: 'NVDA',  shortTicker: 'NVDA',  companyName: 'NVIDIA Corp.',               currency: 'USD', basePrice: 138.60, changePct:  2.85, demandBias: 74, supplyBias: 61 },
  { symbol: 'AMZN',  shortTicker: 'AMZN',  companyName: 'Amazon.com, Inc.',           currency: 'USD', basePrice: 218.40, changePct:  1.15, demandBias: 65, supplyBias: 62 },
  { symbol: 'GOOGL', shortTicker: 'GOOGL', companyName: 'Alphabet Inc.',              currency: 'USD', basePrice: 189.25, changePct:  0.68, demandBias: 51, supplyBias: 50 },
  { symbol: 'META',  shortTicker: 'META',  companyName: 'Meta Platforms, Inc.',       currency: 'USD', basePrice: 598.10, changePct: -0.42, demandBias: 49, supplyBias: 52 },
  { symbol: 'TSLA',  shortTicker: 'TSLA',  companyName: 'Tesla, Inc.',                currency: 'USD', basePrice: 364.20, changePct:  2.15, demandBias: 68, supplyBias: 59 },
  { symbol: 'AVGO',  shortTicker: 'AVGO',  companyName: 'Broadcom Inc.',              currency: 'USD', basePrice: 232.90, changePct:  1.74, demandBias: 60, supplyBias: 56 },
  { symbol: 'TSM',   shortTicker: 'TSM',   companyName: 'Taiwan Semiconductor',       currency: 'USD', basePrice: 196.40, changePct:  1.38, demandBias: 70, supplyBias: 63 },
  { symbol: 'LLY',   shortTicker: 'LLY',   companyName: 'Eli Lilly and Co.',          currency: 'USD', basePrice: 792.30, changePct: -0.35, demandBias: 47, supplyBias: 49 },
];

function deterministicHashPrice(queryStr) {
  let h = 0;
  for (let i = 0; i < queryStr.length; i++) h = (h * 31 + queryStr.charCodeAt(i)) % 997;
  const basePrice = 85 + (h % 420) + ((h % 97) / 100);
  const changePct = Math.round((((h % 40) - 14) / 10) * 100) / 100;
  return { basePrice: Math.round(basePrice * 100) / 100, changePct, demandBias: 42 + (h % 32), supplyBias: 40 + ((h * 3) % 30) };
}

function resolveCompanyEntry(queryOrSym) {
  const raw = String(queryOrSym || 'AAPL').trim();
  if (!raw) return TOP_10_STOCKS[0];
  const upper = raw.toUpperCase();
  const exact = TOP_10_STOCKS.find(
    (s) => s.symbol === upper || s.shortTicker === upper || s.companyName.toUpperCase() === upper
  );
  if (exact) return exact;
  const partial = TOP_10_STOCKS.find(
    (s) => s.symbol.includes(upper) || s.companyName.toUpperCase().includes(upper)
  );
  if (partial) return partial;
  const ticker = upper.replace(/[^A-Z0-9.-]/g, '').slice(0, 12) || 'AAPL';
  const gen = deterministicHashPrice(raw);
  return {
    symbol: ticker,
    shortTicker: ticker.split('.')[0],
    companyName: /^[A-Z0-9.-]{1,6}$/.test(raw) ? `${ticker} Corp.` : raw.slice(0, 32),
    currency: 'USD',
    ...gen,
  };
}

app.get('/api/market/companies', requireAuth, async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const matches = q
    ? TOP_10_STOCKS.filter(
        (c) => c.symbol.toLowerCase().includes(q) || c.companyName.toLowerCase().includes(q)
      )
    : TOP_10_STOCKS;
  res.json({ companies: matches, top10: TOP_10_STOCKS });
});

async function fetchLiveOrSimulatedMarketQuote(rawQuery, state) {
  let cfg = resolveCompanyEntry(rawQuery);
  const plantDemandRate = state.liveDemandRate?.currentDemandRateUnitsPerHr || 54;
  const plantDemandSurgePct = state.liveDemandRate?.surgePct ?? 17.4;

  // Compute live plant Supply vs Demand rates blended with company telemetry
  const onlineMachines = (state.machines || []).filter((m) => isMachineOperationalStatus(m.operationalStatus)).length;
  const totalCapUnits = (state.machines || []).filter((m) => isMachineOperationalStatus(m.operationalStatus)).reduce((s, m) => s + Number(m.capacityUnits || 100), 0);
  const baseSupplyRate = Math.max(24, Math.round(totalCapUnits / 36));
  const demandRate = Math.round(((plantDemandRate * 0.55) + (cfg.demandBias * 0.45)) * 10) / 10;
  const supplyRate = Math.round(((baseSupplyRate * 0.55) + (cfg.supplyBias * 0.45)) * 10) / 10;
  const supplyTrendPct = Math.round(((onlineMachines - 18) * 1.4 + (cfg.changePct * 0.45)) * 10) / 10;

  try {
    const inTop10 = TOP_10_STOCKS.some((s) => s.symbol === cfg.symbol);
    if (!inTop10 && String(rawQuery || '').length >= 2) {
      const searchUrl = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(rawQuery)}&quotesCount=3&newsCount=0`;
      const sr = await fetch(searchUrl, { headers: { 'User-Agent': 'FactoryGuard-AI/1.0' }, signal: AbortSignal.timeout(1800) });
      if (sr.ok) {
        const sJson = await sr.json();
        const firstQuote = (sJson?.quotes || []).find((qt) => qt.symbol && qt.quoteType !== 'OPTION');
        if (firstQuote?.symbol) {
          cfg = {
            ...cfg,
            symbol: String(firstQuote.symbol).toUpperCase(),
            shortTicker: String(firstQuote.symbol).toUpperCase().split('.')[0],
            companyName: String(firstQuote.shortname || firstQuote.longname || firstQuote.symbol),
          };
        }
      }
    }

    const yahooUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(cfg.symbol)}?range=1d&interval=5m`;
    const r = await fetch(yahooUrl, {
      headers: { 'User-Agent': 'FactoryGuard-AI/1.0' },
      signal: AbortSignal.timeout(2200),
    });
    if (r.ok) {
      const json = await r.json();
      const meta = json?.chart?.result?.[0]?.meta;
      const price = Number(meta?.regularMarketPrice);
      const prevClose = Number(meta?.chartPreviousClose || meta?.previousClose);
      if (Number.isFinite(price) && price > 0) {
        const pct = Number.isFinite(prevClose) && prevClose > 0 ? Math.round(((price - prevClose) / prevClose) * 10000) / 100 : cfg.changePct;
        const closes = (json?.chart?.result?.[0]?.indicators?.quote?.[0]?.close || []).filter((n) => Number.isFinite(n)).slice(-12);
        return {
          cfg,
          quote: {
            symbol: cfg.symbol,
            shortTicker: cfg.shortTicker,
            companyName: meta.longName || meta.shortName || cfg.companyName,
            currency: meta.currency || cfg.currency,
            price: Math.round(price * 100) / 100,
            changePct: pct,
            trendPoints: closes.length >= 4 ? closes : [price * 0.992, price * 0.995, price * 0.998, price],
            demandRateUnitsPerHr: demandRate,
            demandSurgePct: plantDemandSurgePct,
            supplyRateUnitsPerHr: supplyRate,
            supplyTrendPct,
            top10: TOP_10_STOCKS.map((s) => ({ symbol: s.symbol, companyName: s.companyName })),
            feedMode: 'Live Market Feed',
            isSimulated: false,
            updatedAt: new Date().toISOString(),
          },
        };
      }
    }
  } catch (_) {}

  const t = Date.now() / 6000;
  const wave = Math.sin(t) * 0.0045 + Math.cos(t * 0.43) * 0.0025;
  const price = Math.round(cfg.basePrice * (1 + wave) * 100) / 100;
  const changePct = Math.round((cfg.changePct + wave * 100) * 100) / 100;
  const trendPoints = Array.from({ length: 12 }, (_, idx) => {
    const w = Math.sin(t - (11 - idx) * 0.45) * 0.004;
    return Math.round(cfg.basePrice * (1 + w) * 100) / 100;
  });

  return {
    cfg,
    quote: {
      symbol: cfg.symbol,
      shortTicker: cfg.shortTicker,
      companyName: cfg.companyName,
      currency: cfg.currency,
      price,
      changePct,
      trendPoints,
      demandRateUnitsPerHr: demandRate,
      demandSurgePct: plantDemandSurgePct,
      supplyRateUnitsPerHr: supplyRate,
      supplyTrendPct,
      top10: TOP_10_STOCKS.map((s) => ({ symbol: s.symbol, companyName: s.companyName })),
      feedMode: 'Simulated Live Feed',
      isSimulated: true,
      updatedAt: new Date().toISOString(),
    },
  };
}

app.get('/api/market/stock', requireAuth, async (req, res) => {
  const rawQuery = String(req.query.q || req.query.symbol || 'AAPL').trim();
  const state = await store.getFactoryState(req.user.factory_code);
  const { quote } = await fetchLiveOrSimulatedMarketQuote(rawQuery, state);
  return res.json(quote);
});

async function handleCompanyForecastRequest(req, res) {
  const companyQuery = String(req.body?.companyQuery || req.body?.symbol || req.query?.q || req.query?.symbol || 'NVDA').trim();
  const state = await store.getFactoryState(req.user.factory_code);
  const fullRoster = await store.listPersonnelRoster(req.user.factory_code, state);
  const { cfg, quote } = await fetchLiveOrSimulatedMarketQuote(companyQuery, state);
  const forecast = generateCompany20DayForecast({
    companyConfig: cfg,
    marketQuote: quote,
    state,
    registeredPersonnel: fullRoster,
  });
  state.companyForecast = forecast;
  await store.saveFactoryState(req.user.factory_code, state);
  return res.json({ ok: true, forecast, marketQuote: quote });
}

app.post('/api/predictions/company-forecast', requireAuth, requireRole('manager', 'supervisor'), handleCompanyForecastRequest);
app.get('/api/predictions/company-forecast', requireAuth, requireRole('manager', 'supervisor'), handleCompanyForecastRequest);

app.post('/api/predictions/company-forecast/reset', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const baseline = createInitialFactoryState(req.user.factory_code);
  const fullRoster = await store.listPersonnelRoster(req.user.factory_code, state);
  const now = new Date().toISOString();
  const actor = req.user.full_name || req.user.email || req.user.employee_id || req.user.role;

  state.companyForecast = null;
  state.customers = baseline.customers;
  state.orders = baseline.orders;
  state.liveDemand = baseline.liveDemand;
  state.liveDemandRate = baseline.liveDemandRate;

  const defaultForecast = generateCompany20DayForecast({
    companyConfig: {
      symbol: 'DEFAULT',
      companyName: 'Default Demo Dataset (Smart Plant A)',
      currency: 'USD',
      basePrice: 100.0,
      changePct: 1.4,
      demandBias: 54,
      supplyBias: 52,
    },
    marketQuote: {
      symbol: 'DEFAULT',
      companyName: 'Default Demo Dataset (Smart Plant A)',
      currency: 'USD',
      price: 100.0,
      changePct: 1.4,
      feedMode: 'Default Demo Data',
      isSimulated: true,
    },
    state,
    registeredPersonnel: fullRoster,
  });

  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
  state.managerNotifications.unshift({
    id: `MNF-CFRST-${Date.now().toString().slice(-5)}`,
    type: 'COMPANY_FORECAST_RESET',
    severity: 'Nominal',
    title: 'Reset Company Intelligence & Customer Analytics to Default Demo Data',
    message: `${actor} cleared custom company forecast search and restored the default 5-customer demo dataset.`,
    verified: true,
    createdAt: now,
  });

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email || req.user.employee_id,
    eventType: 'COMPANY_FORECAST_RESET',
    details: { customersCount: (state.customers || []).length },
  });

  return res.json({
    ok: true,
    companyForecast: null,
    defaultForecast,
  });
});

// =========================================================================
// TEAM ROSTER / NEW JOINERS (Manager & Supervisor Only)
// =========================================================================
app.get('/api/roster', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const roster = await store.listPersonnelRoster(req.user.factory_code);
  res.json({ roster });
});

// =========================================================================
// MANAGER CSV FUTURE PREDICTION DASHBOARD (.ENV AI KEY + DETERMINISTIC FORECAST)
// =========================================================================
app.post('/api/predictions/analyze-csv', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const csvText = typeof req.body.csvText === 'string' && req.body.csvText.trim() ? req.body.csvText : null;
  const filename = String(req.body.filename || state.uploadedDatasetMeta?.filename || 'current_factory_data.csv');
  const commitDataset = Boolean(req.body.commitDataset);

  let parsed = null;
  let recordsToAnalyze = state.records;
  let isCustomCsvSchema = false;

  if (csvText) {
    const known = new Set((state.machines || []).map((m) => m.id));
    parsed = parseCsvDataset(csvText, {
      knownMachines: known,
      referenceTimeMs: Date.parse(state.referenceTimeIso || '2026-12-15T12:00:00+05:30'),
    });
    if (parsed.valid && parsed.accepted.length > 0) {
      recordsToAnalyze = parsed.accepted;
      if (commitDataset) {
        state.records = parsed.accepted;
        state.activeScenario = null;
        state.uploadedDatasetMeta = {
          filename,
          uploadedAt: new Date().toISOString(),
          uploadedBy: req.user.employee_id || req.user.email,
          summary: parsed.summary,
        };
      }
    } else if (!parsed.fatalError || !/empty|no data rows/i.test(parsed.fatalError)) {
      // Allow arbitrary business/inventory CSV schemas on the Predictions & Impact dashboard
      isCustomCsvSchema = true;
    } else {
      return res.status(400).json({ error: parsed.fatalError || 'No valid CSV rows to predict from.', parsed });
    }
  }

  const evaluation = evaluateRisks({
    records: recordsToAnalyze,
    machines: state.machines,
    orders: state.orders,
    customers: state.customers,
    workers: state.workers,
    thresholds: state.thresholds,
    referenceTimeIso: state.referenceTimeIso,
    scenarioTag: state.activeScenario,
  });

  const report = await computeCsvFuturePredictions(state, {
    records: recordsToAnalyze,
    evaluation,
    csvFilename: filename,
  });

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email || req.user.employee_id,
    eventType: 'CSV_FUTURE_PREDICTION_RUN',
    details: {
      filename,
      futureDemandUnits: report.futureDemandUnits,
      totalSupplyIncreaseNeeded: report.totalSupplyIncreaseNeeded,
      totalExtraWorkersNeeded: report.totalExtraWorkersNeeded,
      atRiskMachinesCount: report.atRiskMachines.length,
    },
  });

  res.json({ ok: true, parsed, report, isCustomCsvSchema });
});

// =========================================================================
// WORKER SPECIALIST DISPATCH & DEMO DIRECTORY ENDPOINTS
// =========================================================================
app.get('/api/auth/demo-workers', (_req, res) => {
  res.json({
    workers: DEMO_SPECIALIST_WORKERS.map((w) => ({
      roleLabel: w.skill,
      employeeId: w.employeeId,
      fullName: w.fullName,
      password: w.password,
      sector: w.sector,
      shift: w.shift,
    })),
  });
});

app.post('/api/dispatches/:id/respond', requireAuth, async (req, res) => {
  const dispatchId = req.params.id;
  const decisionRaw = String(req.body?.decision || '').trim().toLowerCase();
  const reason = String(req.body?.reason || '').trim();
  if (!['accept', 'reject'].includes(decisionRaw)) {
    return res.status(400).json({ error: 'decision must be "accept" or "reject".' });
  }

  const state = await store.getFactoryState(req.user.factory_code);
  if (!Array.isArray(state.workerDispatches)) state.workerDispatches = [];
  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
  if (!Array.isArray(state.notifications)) state.notifications = [];

  const dispatch = state.workerDispatches.find((d) => d.dispatchId === dispatchId);
  if (!dispatch) return res.status(404).json({ error: `Dispatch ${dispatchId} not found.` });

  const requesterEmpId = req.user.employee_id || null;
  const requesterWorkerRec = requesterEmpId
    ? (state.workers || []).find((w) => w.employeeId.toLowerCase() === String(requesterEmpId).toLowerCase())
    : null;
  const requesterRoleKey = normalizeRoleKey(requesterWorkerRec?.skill || (req.user.skills && req.user.skills[0]) || '');
  const isAssignedDirectly = requesterEmpId && String(dispatch.assignedWorkerId || '').toLowerCase() === String(requesterEmpId).toLowerCase();
  const isMatchingRoleBroadcast = Boolean(dispatch.broadcastToRole && dispatch.status === 'Pending' && dispatch.targetRole === requesterRoleKey);

  if (req.user.role === 'worker' && !isAssignedDirectly && !isMatchingRoleBroadcast) {
    return res.status(403).json({ error: 'Workers may only respond to dispatches matching their Employee ID or specialist role.' });
  }

  const now = new Date().toISOString();
  const actorLabel = `${req.user.full_name} (${req.user.employee_id || req.user.email || req.user.role})`;
  const activeWorkerId = req.user.role === 'worker' ? requesterEmpId : dispatch.assignedWorkerId;
  const activeWorkerName = req.user.role === 'worker' ? req.user.full_name : dispatch.assignedWorkerName;
  const workerRec = (state.workers || []).find(
    (w) => w.employeeId.toLowerCase() === String(activeWorkerId || '').toLowerCase()
  );

  if (decisionRaw === 'accept') {
    dispatch.assignedWorkerId = activeWorkerId || dispatch.assignedWorkerId;
    dispatch.assignedWorkerName = activeWorkerName || dispatch.assignedWorkerName;
    dispatch.status = 'Accepted / In Progress';
    dispatch.acceptedAt = now;
    dispatch.updatedAt = now;
    dispatch.declineReason = null;
    if (workerRec) {
      workerRec.availability = 'Assigned';
      workerRec.assignedMachineId = dispatch.machineId;
      workerRec.assignedTaskId = dispatch.dispatchId;
    }
    const machine = (state.machines || []).find((m) => m.id === dispatch.machineId);
    if (machine) {
      if (!Array.isArray(machine.assignedMembers)) machine.assignedMembers = [];
      if (dispatch.assignedWorkerId && !machine.assignedMembers.includes(dispatch.assignedWorkerId)) {
        machine.assignedMembers.push(dispatch.assignedWorkerId);
      }
      machine.updatedAt = now;
    }
    (state.roleNotifications || []).forEach((rn) => {
      if (rn.machineId === dispatch.machineId && rn.targetRole === dispatch.targetRole && rn.status === 'Pending') {
        rn.status = 'Accepted';
        rn.acceptedBy = actorLabel;
      }
    });
    dispatch.history = Array.isArray(dispatch.history) ? dispatch.history : [];
    dispatch.history.push({
      status: 'Accepted / In Progress',
      actor: actorLabel,
      at: now,
      note: `Accepted urgent dispatch and proceeding to ${dispatch.machineId}.`,
    });
    const esc = (state.escalations || []).find((e) => e.escalationId === dispatch.escalationId);
    if (esc) {
      esc.notes = Array.isArray(esc.notes) ? esc.notes : [];
      esc.notes.push({ actor: actorLabel, at: now, note: `Dispatch ${dispatch.dispatchId} accepted (${dispatch.requiredSpecialty} en route to ${dispatch.machineId}).` });
    }
    state.managerNotifications.unshift({
      id: `MNF-ACC-${Date.now().toString().slice(-5)}`,
      type: 'WORKER_DISPATCH_ACCEPTED',
      severity: 'Nominal',
      dispatchId: dispatch.dispatchId,
      machineId: dispatch.machineId,
      title: `Worker Accepted Dispatch: ${dispatch.assignedWorkerName} -> ${dispatch.machineId}`,
      message: `${actorLabel} accepted ${dispatch.dispatchId} (${dispatch.requiredSpecialty}) and is In Progress on ${dispatch.machineId}.`,
      verified: true,
      createdAt: now,
    });
  } else {
    const cleanReason = reason || 'Currently occupied / unable to attend';
    dispatch.status = 'Declined';
    dispatch.declineReason = cleanReason;
    dispatch.updatedAt = now;
    dispatch.declinedByIds = [...new Set([...(dispatch.declinedByIds || []), activeWorkerId || dispatch.assignedWorkerId].filter(Boolean))];
    dispatch.history = Array.isArray(dispatch.history) ? dispatch.history : [];
    dispatch.history.push({
      status: 'Declined',
      actor: actorLabel,
      at: now,
      note: `Declined dispatch. Reason: ${cleanReason}`,
    });
    state.managerNotifications.unshift({
      id: `MNF-REJ-${Date.now().toString().slice(-5)}`,
      type: 'WORKER_DISPATCH_REJECTED',
      severity: 'High',
      dispatchId: dispatch.dispatchId,
      machineId: dispatch.machineId,
      title: `Worker Declined Dispatch: ${dispatch.assignedWorkerName} (${dispatch.requiredSpecialty})`,
      message: `${actorLabel} rejected dispatch ${dispatch.dispatchId} for ${dispatch.machineId}. Reason: "${cleanReason}". Reassignment required.`,
      verified: false,
      createdAt: now,
    });
  }

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.employee_id || req.user.email,
    eventType: decisionRaw === 'accept' ? 'WORKER_DISPATCH_ACCEPTED' : 'WORKER_DISPATCH_REJECTED',
    details: { dispatchId: dispatch.dispatchId, machineId: dispatch.machineId, status: dispatch.status, reason: dispatch.declineReason },
  });

  res.json({ ok: true, dispatch });
});

app.post('/api/dispatches/:id/reassign', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const dispatchId = req.params.id;
  const targetEmployeeId = String(req.body?.targetEmployeeId || '').trim();
  const state = await store.getFactoryState(req.user.factory_code);
  if (!Array.isArray(state.workerDispatches)) state.workerDispatches = [];
  if (!Array.isArray(state.notifications)) state.notifications = [];
  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];

  const dispatch = state.workerDispatches.find((d) => d.dispatchId === dispatchId);
  if (!dispatch) return res.status(404).json({ error: `Dispatch ${dispatchId} not found.` });

  const excluded = [...new Set([...(dispatch.declinedByIds || []), dispatch.assignedWorkerId])];
  const candidate = targetEmployeeId
    ? (state.workers || []).find((w) => w.employeeId.toLowerCase() === targetEmployeeId.toLowerCase())
    : findSpecialistWorkerForDispatch(state, dispatch.requiredSpecialty, excluded);

  if (!candidate) {
    return res.status(409).json({ error: `No replacement specialist available for ${dispatch.requiredSpecialty}.` });
  }

  const now = new Date().toISOString();
  const actorLabel = `${req.user.full_name} (${req.user.role})`;
  dispatch.assignedWorkerId = candidate.employeeId;
  dispatch.assignedWorkerName = candidate.fullName;
  dispatch.assignedWorkerSkill = candidate.skill;
  dispatch.status = 'Pending';
  dispatch.declineReason = null;
  dispatch.updatedAt = now;
  dispatch.promptMessage = `Urgent dispatch (Reassigned): You are requested to report to ${dispatch.machineId} (${dispatch.machineName}) to resolve this ${dispatch.requiredSpecialty.toLowerCase()} issue.`;
  dispatch.history = Array.isArray(dispatch.history) ? dispatch.history : [];
  dispatch.history.push({
    status: 'Pending',
    actor: actorLabel,
    at: now,
    note: `Reassigned to ${candidate.fullName} (${candidate.employeeId} - ${candidate.skill}).`,
  });

  state.notifications.unshift({
    notificationId: `NTF-REDSP-${Date.now().toString().slice(-4)}-${candidate.employeeId}`,
    factoryCode: state.factoryCode,
    targetEmployeeIds: [candidate.employeeId],
    dispatchId: dispatch.dispatchId,
    machineId: dispatch.machineId,
    title: `URGENT REASSIGNED DISPATCH: ${dispatch.machineId} (${dispatch.requiredSpecialty})`,
    message: dispatch.promptMessage,
    source: 'SPECIALIST_WORKER_DISPATCH',
    createdAt: now,
  });

  state.managerNotifications.unshift({
    id: `MNF-REDSP-${Date.now().toString().slice(-5)}`,
    type: 'WORKER_DISPATCH_REASSIGNED',
    severity: 'Medium',
    dispatchId: dispatch.dispatchId,
    machineId: dispatch.machineId,
    title: `Dispatch Reassigned: ${candidate.fullName} -> ${dispatch.machineId}`,
    message: `${actorLabel} reassigned ${dispatch.dispatchId} to ${candidate.fullName} (${candidate.employeeId}, ${candidate.skill}).`,
    verified: true,
    createdAt: now,
  });

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email || req.user.employee_id,
    eventType: 'WORKER_DISPATCH_REASSIGNED',
    details: { dispatchId: dispatch.dispatchId, machineId: dispatch.machineId, assignedWorkerId: candidate.employeeId },
  });

  res.json({ ok: true, dispatch });
});

// =========================================================================
// CUSTOM MACHINE FLEET UPLOAD, DEMO RESET & LIVE PLANT INTEGRATION ONBOARDING
// =========================================================================
app.get('/api/fleet/template', requireAuth, (req, res) => {
  const fmt = String(req.query.format || 'csv').toLowerCase();
  if (fmt === 'json') {
    const sample = parseMachineFleetFile(MACHINE_FLEET_TEMPLATE, 'custom_machine_fleet_template.csv');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="custom_machine_fleet_template.json"');
    return res.send(JSON.stringify(sample.machines.map((m) => ({
      'Machine ID': m.id,
      'Machine Name': m.name,
      'Type/Category': m.processType,
      Sector: m.sector,
      'Capacity/Load': `${m.capacityUnits}/${m.workloadUnits}`,
      Status: m.operationalStatus,
      'Assigned Workers': (m.assignedMembers || []).join(', '),
      Capabilities: m.capabilities,
    })), null, 2));
  }
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="custom_machine_fleet_template.csv"');
  return res.send(MACHINE_FLEET_TEMPLATE);
});

app.post('/api/fleet/upload', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const rawText = String(req.body?.rawText || req.body?.csvText || '');
  const filename = String(req.body?.filename || 'custom_company_machines.csv').trim();
  const parsed = parseMachineFleetFile(rawText, filename);
  if (!parsed.ok) {
    return res.status(400).json({ error: parsed.error });
  }

  const state = await store.getFactoryState(req.user.factory_code);
  const now = new Date().toISOString();
  const actor = req.user.full_name || req.user.email || req.user.employee_id || req.user.role;
  state.machines = parsed.machines;
  state.fleetMeta = {
    isCustom: true,
    modeLabel: 'Custom Company Fleet Active',
    filename,
    format: parsed.format,
    machineCount: parsed.machines.length,
    uploadedAt: now,
    uploadedBy: actor,
  };
  const fullRoster = await store.listPersonnelRoster(req.user.factory_code, state);
  const dispatchSummary = dispatchFleetFaultsBySkill(state, {
    uploadedBy: actor,
    filename,
    registeredPersonnel: fullRoster,
  });
  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
  state.managerNotifications.unshift({
    id: `MNF-FLT-${Date.now().toString().slice(-5)}`,
    type: 'CUSTOM_FLEET_ACTIVATED',
    severity: 'Nominal',
    title: `Custom Company Fleet Active: ${parsed.machines.length} Machines (${filename})`,
    message: `${actor} replaced the sample fleet with ${parsed.machines.length} custom company machine(s) from "${filename}". Routed ${dispatchSummary.dispatchedCount} non-operational unit(s) strictly by specialty.`,
    verified: true,
    createdAt: now,
  });

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email || req.user.employee_id,
    eventType: 'CUSTOM_FLEET_UPLOADED',
    details: { filename, machineCount: parsed.machines.length, format: parsed.format, dispatchedCount: dispatchSummary.dispatchedCount },
  });

  return res.json({
    ok: true,
    fleetMeta: state.fleetMeta,
    machinesCount: state.machines.length,
    statusSummary: dispatchSummary.statusSummary,
    dispatchSummary,
    machines: state.machines,
  });
});

app.post('/api/fleet/reset', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const state = await store.getFactoryState(req.user.factory_code);
  const now = new Date().toISOString();
  const defaults = getDefaultDemoMachines(req.user.factory_code);
  state.machines = defaults;
  state.workerDispatches = (state.workerDispatches || []).filter((d) => d.source !== 'CSV_FLEET_AUTO_DISPATCH');
  state.roleNotifications = (state.roleNotifications || []).filter((n) => n.source !== 'CSV_FLEET_AUTO_DISPATCH');
  state.notifications = (state.notifications || []).filter((n) => n.source !== 'CSV_FLEET_AUTO_DISPATCH');
  state.fleetMeta = {
    isCustom: false,
    modeLabel: 'Default Demo Data — Sample Fleet',
    filename: null,
    machineCount: defaults.length,
    uploadedAt: null,
    uploadedBy: null,
  };
  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
  state.managerNotifications.unshift({
    id: `MNF-RST-${Date.now().toString().slice(-5)}`,
    type: 'DEMO_FLEET_RESTORED',
    severity: 'Nominal',
    title: `Restored Default Demo Data — Sample Fleet (${defaults.length} Machines)`,
    message: `${req.user.full_name} restored the default sample machine fleet (#1–#${defaults.length}).`,
    verified: true,
    createdAt: now,
  });

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email || req.user.employee_id,
    eventType: 'DEMO_FLEET_RESTORED',
    details: { machineCount: defaults.length },
  });

  return res.json({ ok: true, fleetMeta: state.fleetMeta, machinesCount: defaults.length });
});

app.post('/api/integrations/submit', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const companyName = String(req.body?.companyName || '').trim();
  const industryType = String(req.body?.industryType || '').trim();
  const numberOfMachines = Number(req.body?.numberOfMachines || 0);
  const capabilitiesSummary = String(req.body?.capabilitiesSummary || '').trim();
  const telemetryApiLink = String(req.body?.telemetryApiLink || '').trim();
  const contactEmail = String(req.body?.contactEmail || '').trim();

  if (!companyName || !industryType || !Number.isFinite(numberOfMachines) || numberOfMachines < 1 || !capabilitiesSummary || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
    return res.status(400).json({
      error: 'Company Name, Industry/Facility Type, Number of Machines (>=1), Machine Capabilities Summary, and a valid Contact Email are required.',
    });
  }

  const state = await store.getFactoryState(req.user.factory_code);
  if (!Array.isArray(state.companyIntegrations)) state.companyIntegrations = [];
  const now = new Date().toISOString();
  const submission = {
    integrationId: `INT-${Date.now().toString().slice(-5)}`,
    factoryCode: req.user.factory_code,
    companyName,
    industryType,
    numberOfMachines: Math.round(numberOfMachines),
    capabilitiesSummary,
    telemetryApiLink: telemetryApiLink || 'Pending API/Sheet Connection',
    contactEmail,
    submittedBy: req.user.full_name || req.user.email || req.user.role,
    status: 'Submitted & Active for Continuous AI Sync',
    submittedAt: now,
  };
  state.companyIntegrations.unshift(submission);

  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
  state.managerNotifications.unshift({
    id: `MNF-INT-${Date.now().toString().slice(-5)}`,
    type: 'COMPANY_INTEGRATION_SUBMITTED',
    severity: 'Nominal',
    title: `Real-Time Plant Integration Submitted: ${companyName}`,
    message: `${submission.submittedBy} submitted ${submission.numberOfMachines} machines (${industryType}) for continuous FactoryGuard AI inventory & telemetry management.`,
    verified: true,
    createdAt: now,
  });

  await store.saveFactoryState(req.user.factory_code, state);
  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email || req.user.employee_id,
    eventType: 'COMPANY_INTEGRATION_SUBMITTED',
    details: { integrationId: submission.integrationId, companyName, numberOfMachines: submission.numberOfMachines },
  });

  return res.status(201).json({ ok: true, integration: submission, totalSubmissions: state.companyIntegrations.length });
});

// =========================================================================
// WORKER ROSTER DATA UPLOAD (CSV / JSON), TEMPLATE & SKILL AUTO-ASSIGNMENT
// =========================================================================
app.get('/api/workers/template', requireAuth, (req, res) => {
  const fmt = String(req.query.format || 'csv').toLowerCase();
  if (fmt === 'json') {
    const sample = parseWorkerRosterFile(WORKER_ROSTER_TEMPLATE, 'sample_worker_roster_template.csv');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="sample_worker_roster_template.json"');
    return res.send(JSON.stringify(sample.workers.map((w) => ({
      'Full Name': w.fullName,
      'Employee ID': w.employeeId,
      Email: w.email,
      'Skill / Specialty': w.skill,
      Shift: w.shift,
      'Assigned Machine/Zone': w.assignedZoneRaw,
    })), null, 2));
  }
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="sample_worker_roster_template.csv"');
  return res.send(WORKER_ROSTER_TEMPLATE);
});

app.post('/api/workers/upload', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const rawText = String(req.body?.rawText || req.body?.csvText || '');
  const filename = String(req.body?.filename || 'custom_workers_roster.csv').trim();
  const parsed = parseWorkerRosterFile(rawText, filename);
  if (!parsed.ok) {
    return res.status(400).json({ error: parsed.error });
  }

  const actor = req.user.full_name || req.user.email || req.user.employee_id || req.user.role;
  const state = await store.upsertUploadedWorkers(req.user.factory_code, parsed.workers, filename, actor);
  const uploadedIds = new Set(parsed.workers.map((w) => w.employeeId.toLowerCase()));
  const targetWorkers = (state.workers || []).filter((w) => uploadedIds.has(w.employeeId.toLowerCase()));
  const assignments = reconcileWorkersWithMachines(state, targetWorkers);
  const preRoster = await store.listPersonnelRoster(req.user.factory_code, state);
  if ((state.machines || []).some((m) => !isMachineOperationalStatus(m.operationalStatus))) {
    dispatchFleetFaultsBySkill(state, {
      uploadedBy: actor,
      filename,
      registeredPersonnel: preRoster,
      preserveAccepted: true,
    });
  }

  const now = new Date().toISOString();
  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
  state.managerNotifications.unshift({
    id: `MNF-WUP-${Date.now().toString().slice(-5)}`,
    type: 'WORKERS_ROSTER_UPLOADED',
    severity: 'Nominal',
    title: `Uploaded ${parsed.workers.length} Workers (${filename}) & Reconciled Machines`,
    message: `${actor} uploaded ${parsed.workers.length} company workers; FactoryGuard AI assigned them across active machines (${assignments.length} machine links updated).`,
    verified: true,
    createdAt: now,
  });

  await store.saveFactoryState(req.user.factory_code, state);
  const fullRoster = await store.listPersonnelRoster(req.user.factory_code, state);
  const workerMismatch = computeWorkerMismatchInfo(state, fullRoster);

  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email || req.user.employee_id,
    eventType: 'CUSTOM_WORKERS_UPLOADED',
    details: { filename, uploadedCount: parsed.workers.length, assignmentsCount: assignments.length },
  });

  return res.json({
    ok: true,
    workerMeta: state.workerMeta,
    uploadedCount: parsed.workers.length,
    registeredWorkersCount: fullRoster.filter((p) => p.role === 'worker').length,
    assignments,
    workerMismatch,
  });
});

app.post('/api/workers/reset', requireAuth, requireRole('manager', 'supervisor'), async (req, res) => {
  const actor = req.user.full_name || req.user.email || req.user.employee_id || req.user.role;
  const state = await store.resetUploadedWorkers(req.user.factory_code, actor, req.user.employee_id);
  const fullRoster = await store.listPersonnelRoster(req.user.factory_code, state);
  if ((state.machines || []).some((m) => !isMachineOperationalStatus(m.operationalStatus))) {
    dispatchFleetFaultsBySkill(state, {
      uploadedBy: actor,
      filename: 'Default Demo Roster',
      registeredPersonnel: fullRoster,
      preserveAccepted: true,
    });
    await store.saveFactoryState(req.user.factory_code, state);
  }
  const workerMismatch = computeWorkerMismatchInfo(state, fullRoster);

  await store.appendAuditLog({
    factoryCode: req.user.factory_code,
    actorId: req.user.id,
    actorRole: req.user.role,
    actorLabel: req.user.email || req.user.employee_id,
    eventType: 'CUSTOM_WORKERS_RESET',
    details: { registeredWorkersCount: fullRoster.filter((p) => p.role === 'worker').length },
  });

  return res.json({
    ok: true,
    workerMeta: state.workerMeta,
    registeredWorkersCount: fullRoster.filter((p) => p.role === 'worker').length,
    workerMismatch,
  });
});

app.use(express.static(path.join(ROOT_DIR, 'public')));

app.use((err, _req, res, _next) => {
  console.error('Serverless/Express error:', err);
  if (res.headersSent) return;
  res.status(500).json({ error: err?.message || 'Internal server error' });
});

async function startServer() {
  await ensureInitialized();
  const primaryFactory = process.env.FACTORY_CODE || '988573';
  const timer = setInterval(async () => {
    try {
      const s = await store.getFactoryState(primaryFactory);
      const decs = await checkExpiredIncidentSlas(s);
      if (decs.length > 0) await store.saveFactoryState(primaryFactory, s);
    } catch (_) {}
  }, 4000);
  timer.unref();

  return app.listen(PORT, () => {
    console.log(`FactoryGuard AI (AI Inventory Management) running at http://localhost:${PORT}`);
  });
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

app.app = app;
app.store = store;
app.startServer = startServer;
app.ensureInitialized = ensureInitialized;

module.exports = app;
