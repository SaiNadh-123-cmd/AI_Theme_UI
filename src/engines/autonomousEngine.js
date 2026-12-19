/**
 * Autonomous Decision, SLA Timeout Handler, Worker Reassignment,
 * and Live Demand / Supply Workload Rebalancing Engine.
 */
const {
  generateAutonomousDecisionNote,
  analyzeTechnicianQueryWithAi,
  fetchAiLiveDemandRate,
  generatePredictionDashboardSummary,
  normalizeRoleKey,
} = require('./aiEngine');
const {
  isMachineOperationalStatus,
  canonicalizeSpecialty,
  inferSpecialtyFromMachine,
} = require('./csvParser');

async function executeAutonomousIncidentDecision(state, incident) {
  const faultedMachine = (state.machines || []).find((m) => m.id === incident.machineId);
  if (!faultedMachine) return null;

  // 1. Place faulted machine on Maintenance Hold
  faultedMachine.operationalStatus = 'Maintenance Hold';
  const workloadToMove = faultedMachine.workloadUnits || 40;

  // 2. Find best compatible healthy backup machine among the fleet
  const candidates = (state.machines || []).filter(
    (m) =>
      m.id !== faultedMachine.id &&
      isMachineOperationalStatus(m.operationalStatus) &&
      m.processType === faultedMachine.processType &&
      (m.freeCapacityUnits || 0) >= workloadToMove
  );
  const fallbackCandidates =
    candidates.length > 0
      ? candidates
      : (state.machines || []).filter(
          (m) => m.id !== faultedMachine.id && isMachineOperationalStatus(m.operationalStatus) && (m.freeCapacityUnits || 0) >= 20
        );

  const backupMachine = fallbackCandidates.sort((a, b) => (b.freeCapacityUnits || 0) - (a.freeCapacityUnits || 0))[0] || null;

  const movedWorkload = backupMachine ? Math.min(workloadToMove, backupMachine.freeCapacityUnits || workloadToMove) : 0;
  if (backupMachine && movedWorkload > 0) {
    faultedMachine.workloadUnits = Math.max(0, (faultedMachine.workloadUnits || 0) - movedWorkload);
    faultedMachine.freeCapacityUnits = Math.min(faultedMachine.capacityUnits || 100, (faultedMachine.freeCapacityUnits || 0) + movedWorkload);
    backupMachine.workloadUnits = (backupMachine.workloadUnits || 0) + movedWorkload;
    backupMachine.freeCapacityUnits = Math.max(0, (backupMachine.freeCapacityUnits || 0) - movedWorkload);
  }

  // 3. Reassign affected machine members & pull an available technician if needed
  const reassignedWorkers = [];
  const affectedWorkerIds = [...(faultedMachine.assignedMembers || [])];

  affectedWorkerIds.forEach((empId) => {
    const w = (state.workers || []).find((x) => x.employeeId === empId);
    if (!w) return;
    if (backupMachine) {
      w.assignedMachineId = backupMachine.id;
      w.sector = backupMachine.sector;
      w.availability = 'Assigned';
      w.assignedTaskId = incident.incidentId;
      if (!backupMachine.assignedMembers.includes(empId)) {
        backupMachine.assignedMembers.push(empId);
      }
      reassignedWorkers.push({ employeeId: empId, fullName: w.fullName, targetMachine: backupMachine.id, role: 'Production Continuity' });
    }
  });

  // Assign an unallocated Maintenance / Electrician technician to inspect the faulted machine
  const tech = (state.workers || []).find(
    (w) => w.availability === 'Available' && !w.assignedTaskId && ['Maintenance Tech', 'Electrician', 'CNC Operator'].includes(w.skill)
  );
  if (tech) {
    tech.availability = 'Assigned';
    tech.assignedTaskId = incident.incidentId;
    tech.assignedMachineId = faultedMachine.id;
    reassignedWorkers.push({ employeeId: tech.employeeId, fullName: tech.fullName, targetMachine: faultedMachine.id, role: 'Diagnostic Inspection' });
  }

  // Update linked order if present
  if (backupMachine && faultedMachine.assignedOrderId) {
    const ord = (state.orders || []).find((o) => o.orderId === faultedMachine.assignedOrderId);
    if (ord) {
      ord.machineId = backupMachine.id;
      ord.sector = backupMachine.sector;
    }
  }

  const fallbackHeadline = backupMachine
    ? `AI Auto-Rerouted ${movedWorkload} units from ${faultedMachine.id} to ${backupMachine.id}`
    : `AI Placed ${faultedMachine.id} on Maintenance Hold (No Free Backup Capacity)`;
  const fallbackRationale = `Manager SLA expired without response on ${incident.incidentId} (${faultedMachine.id}: ${incident.problemType}). Reallocated ${reassignedWorkers.length} worker(s) and shifted ${movedWorkload} workload units to preserve continuity.`;
  const fallbackWorkerNote = backupMachine
    ? `Your assignment shifted to ${backupMachine.id} (${backupMachine.sector}) with ${movedWorkload} transferred workload units.`
    : `${faultedMachine.id} is on Maintenance Hold; standby for supervisor instructions.`;

  const aiNote = await generateAutonomousDecisionNote({
    incident,
    faultedMachine: { id: faultedMachine.id, sector: faultedMachine.sector, processType: faultedMachine.processType },
    backupMachine: backupMachine ? { id: backupMachine.id, sector: backupMachine.sector, freeCapacityAfter: backupMachine.freeCapacityUnits } : null,
    movedWorkload,
    reassignedWorkers,
    fallbackHeadline,
    fallbackRationale,
    fallbackWorkerNote,
  });

  const decision = {
    decisionId: `AIDEC-${Date.now().toString().slice(-5)}`,
    incidentId: incident.incidentId,
    faultedMachineId: faultedMachine.id,
    backupMachineId: backupMachine ? backupMachine.id : null,
    movedWorkloadUnits: movedWorkload,
    reassignedWorkers,
    aiNote,
    managerVerified: false,
    managerOverride: null,
    decidedAt: new Date().toISOString(),
  };

  incident.status = 'AI Auto-Managed (Pending Manager Verify)';
  incident.aiDecision = decision;

  // 4. Create Action Center record
  state.actions.unshift({
    actionId: `ACT-${Date.now().toString().slice(-5)}`,
    riskId: `INC-${incident.incidentId}`,
    orderId: faultedMachine.assignedOrderId || 'PLANT-FLEET',
    description: `[AI AUTO-DECISION] ${aiNote.headline} — Verify/Override in Manager Queue`,
    priority: incident.severity === 'Critical' ? 'Critical' : 'High',
    owner: backupMachine ? `${backupMachine.id} Crew` : 'Maintenance Team',
    createdAt: decision.decidedAt,
    dueAt: new Date(Date.now() + 2 * 3600000).toISOString(),
    status: 'Acknowledged',
    notes: [aiNote.rationale],
    history: [{ status: 'Acknowledged', actor: `FactoryGuard AI (${aiNote.provider})`, at: decision.decidedAt, note: aiNote.headline }],
  });

  // 5. Push Change Notifications to BOTH Manager Dashboard and affected Workers' Dashboards
  state.managerNotifications.unshift({
    id: `MNF-${Date.now().toString().slice(-5)}`,
    type: 'AI_AUTO_DECISION',
    severity: incident.severity,
    incidentId: incident.incidentId,
    decisionId: decision.decisionId,
    title: `SLA Timeout — ${aiNote.headline}`,
    message: `${aiNote.rationale} Click Verify or Override to confirm or adjust.`,
    verified: false,
    createdAt: decision.decidedAt,
  });

  reassignedWorkers.forEach((rw) => {
    state.notifications.unshift({
      notificationId: `NTF-${Date.now().toString().slice(-5)}-${rw.employeeId}`,
      factoryCode: state.factoryCode,
      targetEmployeeIds: [rw.employeeId],
      title: `Assignment & Workload Updated (${rw.targetMachine})`,
      message: `${aiNote.workerInstruction} Role: ${rw.role}. Decision Ref: ${decision.decisionId}.`,
      source: 'AI_AUTO_DECISION',
      createdAt: decision.decidedAt,
    });
  });

  return decision;
}

async function checkExpiredIncidentSlas(state) {
  const nowMs = Date.now();
  const expired = (state.machineIncidents || []).filter(
    (inc) => inc.status === 'Awaiting Manager' && Date.parse(inc.slaDeadlineAt) <= nowMs
  );
  const decisions = [];
  for (const inc of expired) {
    const dec = await executeAutonomousIncidentDecision(state, inc);
    if (dec) decisions.push(dec);
  }
  return decisions;
}

async function rebalanceLiveDemand(state, { orderId, newDemandUnits, reason }) {
  const demandItem = (state.liveDemand || []).find((d) => d.orderId === orderId);
  if (!demandItem) return null;

  const prevDemand = demandItem.currentDemandUnits;
  const delta = newDemandUnits - prevDemand;
  demandItem.currentDemandUnits = newDemandUnits;
  demandItem.deltaPct = demandItem.baselineDemandUnits > 0
    ? Math.round(((newDemandUnits - demandItem.baselineDemandUnits) / demandItem.baselineDemandUnits) * 1000) / 10
    : 0;
  demandItem.lastUpdatedAt = new Date().toISOString();
  demandItem.history.push({ at: demandItem.lastUpdatedAt, units: newDemandUnits, reason: reason || 'Live market demand update' });

  // Adjust workload & supply on primary + compatible healthy machines
  const ord = (state.orders || []).find((o) => o.orderId === orderId);
  const primaryMachine = ord ? (state.machines || []).find((m) => m.id === ord.machineId) : null;
  const adjustedMachines = [];

  if (primaryMachine) {
    const nextSupplyReq = Math.max(10, Math.round(newDemandUnits * 1.15));
    primaryMachine.supplyUnitsReq = nextSupplyReq;

    if (delta > 0) {
      const addable = Math.min(delta, primaryMachine.freeCapacityUnits || 0);
      primaryMachine.workloadUnits = (primaryMachine.workloadUnits || 0) + addable;
      primaryMachine.freeCapacityUnits = Math.max(0, (primaryMachine.freeCapacityUnits || 0) - addable);
      adjustedMachines.push({ machineId: primaryMachine.id, addedWorkload: addable, totalWorkload: primaryMachine.workloadUnits });

      let overflow = delta - addable;
      if (overflow > 0) {
        const helpers = (state.machines || []).filter(
          (m) => m.id !== primaryMachine.id && isMachineOperationalStatus(m.operationalStatus) && m.processType === primaryMachine.processType && (m.freeCapacityUnits || 0) > 0
        );
        for (const h of helpers) {
          if (overflow <= 0) break;
          const take = Math.min(overflow, h.freeCapacityUnits);
          h.workloadUnits = (h.workloadUnits || 0) + take;
          h.freeCapacityUnits -= take;
          overflow -= take;
          adjustedMachines.push({ machineId: h.id, addedWorkload: take, totalWorkload: h.workloadUnits });
        }
      }
    } else if (delta < 0) {
      const release = Math.min(Math.abs(delta), primaryMachine.workloadUnits || 0);
      primaryMachine.workloadUnits -= release;
      primaryMachine.freeCapacityUnits = Math.min(primaryMachine.capacityUnits || 100, (primaryMachine.freeCapacityUnits || 0) + release);
      adjustedMachines.push({ machineId: primaryMachine.id, addedWorkload: -release, totalWorkload: primaryMachine.workloadUnits });
    }
  }

  // Update matching telemetry record if present so risk & order completion reflect live demand!
  const rec = [...(state.records || [])].reverse().find((r) => r.orderId === orderId);
  if (rec) {
    rec.outputPlan = newDemandUnits;
    rec.matReq = Math.max(10, Math.round(newDemandUnits * 1.15));
  }

  const aiNote = await generateAutonomousDecisionNote({
    orderId,
    prevDemand,
    newDemandUnits,
    delta,
    adjustedMachines,
    fallbackHeadline: `Live Demand ${delta >= 0 ? 'Surge' : 'Adjustment'} on ${orderId}: ${prevDemand} → ${newDemandUnits} units`,
    fallbackRationale: `Rebalanced workload across ${adjustedMachines.length} machine(s) and updated material supply target to ${Math.round(newDemandUnits * 1.15)} units.`,
    fallbackWorkerNote: `Workload & supply targets updated for ${orderId} (${adjustedMachines.map((a) => `${a.machineId}: ${a.totalWorkload}u`).join(', ')}).`,
  });

  state.managerNotifications.unshift({
    id: `MNF-${Date.now().toString().slice(-5)}`,
    type: 'DEMAND_REBALANCE',
    severity: Math.abs(delta) >= 30 ? 'High' : 'Medium',
    orderId,
    title: aiNote.headline,
    message: aiNote.rationale,
    verified: false,
    createdAt: demandItem.lastUpdatedAt,
  });

  // Notify workers assigned to adjusted machines
  const impactedEmpIds = new Set();
  adjustedMachines.forEach((am) => {
    const m = (state.machines || []).find((x) => x.id === am.machineId);
    (m?.assignedMembers || []).forEach((id) => impactedEmpIds.add(id));
  });
  if (impactedEmpIds.size > 0) {
    state.notifications.unshift({
      notificationId: `NTF-${Date.now().toString().slice(-5)}`,
      factoryCode: state.factoryCode,
      targetEmployeeIds: [...impactedEmpIds],
      title: `Workload & Supply Adjusted (${orderId})`,
      message: aiNote.workerInstruction,
      source: 'LIVE_DEMAND',
      createdAt: demandItem.lastUpdatedAt,
    });
  }

  return { demandItem, adjustedMachines, aiNote };
}

const SPECIALTY_ALIAS_MAP = {
  Fabricator: ['Fabricator'],
  Electrician: ['Electrician'],
  'Mechanical Technician': ['Mechanical Technician', 'Maintenance Tech', 'CNC Operator'],
  'Hydraulics Specialist': ['Hydraulics Specialist'],
  Welder: ['Welder'],
  'Quality Inspector': ['Quality Inspector', 'QA Inspector'],
};

function findSpecialistWorkerForDispatch(state, requiredSpecialty, excludeEmployeeIds = [], registeredPersonnel = null) {
  const excluded = new Set((excludeEmployeeIds || []).map((x) => String(x || '').toUpperCase()));
  const canonicalSpec = canonicalizeSpecialty(requiredSpecialty) || requiredSpecialty || 'Mechanical Technician';
  const targetRoleKey = normalizeRoleKey(canonicalSpec);
  const aliases = [...(SPECIALTY_ALIAS_MAP[canonicalSpec] || [canonicalSpec])];
  // Only allow Fabricator backup on manual reassignment for Welder when all Welders are excluded
  if (canonicalSpec === 'Welder' && excluded.size > 0) aliases.push('Fabricator');

  const registeredWorkers = (registeredPersonnel || []).filter((p) => p && p.role === 'worker' && p.employeeId);
  const stateWorkers = state.workers || [];
  // Deduplicate worker pool prioritizing active/registered DB & uploaded Team Roster specialists first
  const seenIds = new Set();
  const combinedPool = [];
  for (const rw of registeredWorkers) {
    const idKey = String(rw.employeeId || '').toUpperCase();
    if (!idKey || seenIds.has(idKey)) continue;
    seenIds.add(idKey);
    const sw = stateWorkers.find((w) => String(w.employeeId || '').toUpperCase() === idKey);
    combinedPool.push({
      employeeId: rw.employeeId,
      fullName: rw.fullName || sw?.fullName || rw.employeeId,
      skill: rw.skill || (Array.isArray(rw.skills) && rw.skills[0]) || sw?.skill || 'Mechanical Technician',
      shift: rw.shift || sw?.shift || state.activeShift || 'Day',
      availability: sw?.availability || 'Available',
      hasLoggedIn: Boolean(rw.hasLoggedIn),
      isRegisteredPool: true,
    });
  }
  for (const sw of stateWorkers) {
    const idKey = String(sw.employeeId || '').toUpperCase();
    if (!idKey || seenIds.has(idKey)) continue;
    seenIds.add(idKey);
    combinedPool.push({ ...sw, hasLoggedIn: false, isRegisteredPool: false });
  }

  const activeShift = state.activeShift || 'Day';
  const matchesAliasOrRole = (w, skillName) =>
    normalizeRoleKey(w.skill) === normalizeRoleKey(skillName) ||
    (skillName === canonicalSpec && normalizeRoleKey(w.skill) === targetRoleKey);

  // 1. Registered DB / active Team Roster (prioritizing Available + Active/Logged In specialists on shift first)
  for (const skillName of aliases) {
    const regLoggedShiftAvail = combinedPool.find(
      (w) => w.isRegisteredPool && w.hasLoggedIn && !excluded.has(w.employeeId.toUpperCase()) && matchesAliasOrRole(w, skillName) && w.shift === activeShift && w.availability === 'Available'
    );
    if (regLoggedShiftAvail) return regLoggedShiftAvail;

    const regLoggedAnyAvail = combinedPool.find(
      (w) => w.isRegisteredPool && w.hasLoggedIn && !excluded.has(w.employeeId.toUpperCase()) && matchesAliasOrRole(w, skillName) && w.availability === 'Available'
    );
    if (regLoggedAnyAvail) return regLoggedAnyAvail;

    const regLoggedShift = combinedPool.find(
      (w) => w.isRegisteredPool && w.hasLoggedIn && !excluded.has(w.employeeId.toUpperCase()) && matchesAliasOrRole(w, skillName) && w.shift === activeShift && w.availability !== 'Unavailable'
    );
    if (regLoggedShift) return regLoggedShift;

    const regLoggedAny = combinedPool.find(
      (w) => w.isRegisteredPool && w.hasLoggedIn && !excluded.has(w.employeeId.toUpperCase()) && matchesAliasOrRole(w, skillName) && w.availability !== 'Unavailable'
    );
    if (regLoggedAny) return regLoggedAny;

    const regShiftAvail = combinedPool.find(
      (w) => w.isRegisteredPool && !excluded.has(w.employeeId.toUpperCase()) && matchesAliasOrRole(w, skillName) && w.shift === activeShift && w.availability !== 'Unavailable'
    );
    if (regShiftAvail) return regShiftAvail;

    const regAnyAvail = combinedPool.find(
      (w) => w.isRegisteredPool && !excluded.has(w.employeeId.toUpperCase()) && matchesAliasOrRole(w, skillName) && w.availability !== 'Unavailable'
    );
    if (regAnyAvail) return regAnyAvail;

    const regAnySkill = combinedPool.find(
      (w) => w.isRegisteredPool && !excluded.has(w.employeeId.toUpperCase()) && matchesAliasOrRole(w, skillName)
    );
    if (regAnySkill) return regAnySkill;
  }

  // 2. Active state.workers pool matching exact required specialty / alias
  for (const skillName of aliases) {
    const exactShiftAvailable = combinedPool.find(
      (w) => !excluded.has(w.employeeId.toUpperCase()) && matchesAliasOrRole(w, skillName) && w.shift === activeShift && w.availability !== 'Unavailable'
    );
    if (exactShiftAvailable) return exactShiftAvailable;

    const anyAvailable = combinedPool.find(
      (w) => !excluded.has(w.employeeId.toUpperCase()) && matchesAliasOrRole(w, skillName) && w.availability !== 'Unavailable'
    );
    if (anyAvailable) return anyAvailable;

    const anyMatchingSkill = combinedPool.find(
      (w) => !excluded.has(w.employeeId.toUpperCase()) && matchesAliasOrRole(w, skillName)
    );
    if (anyMatchingSkill) return anyMatchingSkill;
  }

  // Strict skill-matching: never fall back to Fabricator (EMP-101) or unrelated roles
  return null;
}

async function processTechnicianQueryUpdate(state, { query, submittedBy, employeeId, senderRole = 'worker', senderSector = null }) {
  const existingMax = Math.max(
    20,
    ...(state.machines || []).map((m, idx) => Number(m.machineNumber || idx + 1))
  );
  const nextMachineNumber = existingMax + 1;

  const analysis = await analyzeTechnicianQueryWithAi({ query, state, nextMachineNumber, senderRole, senderSector });
  const now = new Date().toISOString();
  const activeShift = state.activeShift || 'Day';
  const addedMachines = [];
  const updatedAssignments = [];
  const failedMachines = [];
  const restoredMachines = [];
  const createdIncidents = [];
  const createdEscalations = [];
  const createdDispatches = [];
  const createdRoleNotifications = [];

  function findMachineByRef(ref) {
    const clean = String(ref || '').trim().toUpperCase();
    const numMatch = clean.match(/(\d+)/);
    const num = numMatch ? Number(numMatch[1]) : NaN;
    return (state.machines || []).find(
      (m) =>
        m.id.toUpperCase() === clean ||
        (Number.isFinite(num) && (Number(m.machineNumber) === num || m.id.toUpperCase() === `M-${num}`))
    );
  }

  function createRoleBroadcastAndDispatch({ machineObj, sectorLabel, specialty, escalationId = null, incidentId = null }) {
    const targetRole = normalizeRoleKey(specialty);
    const machineId = machineObj ? machineObj.id : 'PLANT-FLOOR';
    const machineNum = machineObj ? machineObj.machineNumber : null;
    const machineName = machineObj ? machineObj.name : (sectorLabel || 'Plant Floor');
    const location = machineObj ? `${machineObj.sector} (${machineObj.id})` : (sectorLabel || 'Sector A — Fabrication');
    const orderId = machineObj?.assignedOrderId || 'ORD-4082';
    const suffix = machineNum || machineId;
    const actionText = `Action required: Go to ${machineId} (${location}) — ${query}`;

    const roleNotif = {
      notificationId: `RNT-${Date.now().toString().slice(-5)}-${targetRole}-${suffix}`,
      factoryCode: state.factoryCode,
      targetRole,
      targetSkill: specialty,
      broadcastSkill: specialty,
      machineId,
      location,
      faultDescription: query,
      conditionDescription: query,
      actionText,
      title: `URGENT ${specialty.toUpperCase()} ALERT (${machineId})`,
      message: actionText,
      source: 'SUPERVISOR_ROLE_BROADCAST',
      requestedBy: `${submittedBy} (${senderRole})`,
      status: 'Pending',
      createdAt: now,
    };
    state.roleNotifications.unshift(roleNotif);
    createdRoleNotifications.push(roleNotif);

    const specialist = findSpecialistWorkerForDispatch(state, specialty, []);
    const dispatchId = `DSP-${Date.now().toString().slice(-5)}-${suffix}`;
    const dispatch = {
      dispatchId,
      factoryCode: state.factoryCode,
      machineId,
      machineNumber: machineNum,
      machineName,
      sector: location,
      orderId,
      requiredSpecialty: specialty,
      targetRole,
      broadcastToRole: true,
      assignedWorkerId: specialist ? specialist.employeeId : null,
      assignedWorkerName: specialist ? specialist.fullName : `Any ${specialty}`,
      assignedWorkerSkill: specialty,
      issueSummary: query,
      promptMessage: actionText,
      status: 'Pending',
      reportedBy: `${submittedBy} (${senderRole})`,
      escalationId,
      incidentId,
      declineReason: null,
      declinedByIds: [],
      createdAt: now,
      updatedAt: now,
      history: [{
        status: 'Pending',
        actor: `${submittedBy} (${senderRole})`,
        at: now,
        note: specialist
          ? `Auto-dispatched ${specialty} (${targetRole}) -> primary ${specialist.fullName} (${specialist.employeeId}) + all matching role accounts for ${machineId}.`
          : `Role broadcast (${targetRole}) sent to all ${specialty} accounts for ${machineId}.`,
      }],
    };
    state.workerDispatches.unshift(dispatch);
    createdDispatches.push(dispatch);

    state.notifications.unshift({
      notificationId: `NTF-DSP-${Date.now().toString().slice(-4)}-${targetRole}`,
      factoryCode: state.factoryCode,
      targetRole,
      broadcastSkill: specialty,
      targetEmployeeIds: specialist ? [specialist.employeeId] : [],
      dispatchId,
      machineId,
      location,
      title: `URGENT DISPATCH: ${machineId} (${specialty})`,
      message: actionText,
      source: 'SPECIALIST_WORKER_DISPATCH',
      createdAt: now,
    });

    state.managerNotifications.unshift({
      id: `MNF-DSP-${Date.now().toString().slice(-5)}-${targetRole}`,
      type: 'WORKER_DISPATCH_SENT',
      severity: 'High',
      dispatchId,
      machineId,
      targetRole,
      title: `Role Alert Broadcast: ${specialty} (${targetRole}) -> ${machineId}`,
      message: `${submittedBy} (${senderRole}) requested ${specialty} for ${machineId} (${location}): "${query}". All ${specialty} accounts notified.`,
      verified: false,
      createdAt: now,
    });
  }

  // Handle machine breakdown / "Machine 16 is not working" & Role Broadcasts immediately across all views
  if (!Array.isArray(state.machineIncidents)) state.machineIncidents = [];
  if (!Array.isArray(state.escalations)) state.escalations = [];
  if (!Array.isArray(state.workerDispatches)) state.workerDispatches = [];
  if (!Array.isArray(state.roleNotifications)) state.roleNotifications = [];
  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
  if (!Array.isArray(state.notifications)) state.notifications = [];

  for (const ref of analysis.failedMachines || []) {
    const m = findMachineByRef(ref);
    if (!m) continue;
    m.operationalStatus = 'Offline / Maintenance Required';
    m.lastIssue = query;
    m.updatedAt = now;
    failedMachines.push({ machineNumber: m.machineNumber, id: m.id, name: m.name, status: m.operationalStatus });

    const incId = `INC-${Date.now().toString().slice(-5)}-${m.machineNumber || m.id}`;
    const inc = {
      incidentId: incId,
      factoryCode: state.factoryCode,
      machineId: m.id,
      machineNumber: m.machineNumber,
      sector: m.sector,
      orderId: m.assignedOrderId || 'ORD-4082',
      reportedBy: employeeId || submittedBy,
      reporterName: submittedBy,
      reporterRole: senderRole,
      problemType: 'Machine Offline / Breakdown',
      severity: 'Critical',
      description: query,
      reportedAt: now,
      slaDeadlineAt: new Date(Date.now() + 45000).toISOString(),
      responseWindowSeconds: 45,
      status: 'Awaiting Manager',
      aiDecision: null,
      managerResponse: null,
    };
    state.machineIncidents.unshift(inc);
    createdIncidents.push(inc);

    const escId = `ESC-${Date.now().toString().slice(-5)}-${m.machineNumber || m.id}`;
    const escTicket = {
      escalationId: escId,
      riskId: `RSK-MCH-${m.id}`,
      machineId: m.id,
      orderId: m.assignedOrderId || 'ORD-4082',
      site: m.sector || 'Plant Floor',
      severity: 'Critical',
      description: `${m.id} (#${m.machineNumber} ${m.name}): ${query}`,
      reason: `Reported offline / not working by ${submittedBy} (${senderRole})`,
      assignedTo: 'Plant Manager',
      createdAt: now,
      status: 'Open',
      notes: [`Logged via ${senderRole} operations feed at ${now}`],
      resolutionDetails: null,
      history: [{ status: 'Open', actor: `${submittedBy} (${senderRole})`, at: now, note: query }],
    };
    state.escalations.unshift(escTicket);
    createdEscalations.push(escTicket);

    state.managerNotifications.unshift({
      id: `MNF-FAIL-${Date.now().toString().slice(-5)}-${m.id}`,
      type: 'MACHINE_FAILURE_ESCALATION',
      severity: 'Critical',
      incidentId: incId,
      escalationId: escId,
      machineId: m.id,
      title: `CRITICAL: #${m.machineNumber} (${m.id}) Offline / Maintenance Required`,
      message: `${submittedBy} (${senderRole}) reported: "${query}". Status switched to Offline / Maintenance Required and Escalation ${escId} opened.`,
      verified: false,
      createdAt: now,
    });

    (m.assignedMembers || []).forEach((empId) => {
      state.notifications.unshift({
        notificationId: `NTF-FAIL-${Date.now().toString().slice(-4)}-${empId}`,
        factoryCode: state.factoryCode,
        targetEmployeeIds: [empId],
        title: `Machine ${m.id} Offline / Maintenance Required`,
        message: `${submittedBy} logged breakdown on #${m.machineNumber} (${m.id}): "${query}". Manager alerted (${escId}).`,
        source: 'MACHINE_FAILURE_ALERT',
        createdAt: now,
      });
    });

    const specialty = analysis.requiredSpecialty || 'Mechanical Technician';
    createRoleBroadcastAndDispatch({
      machineObj: m,
      sectorLabel: m.sector,
      specialty,
      escalationId: escId,
      incidentId: incId,
    });
  }

  // Handle direct role request in Supervisor/Manager AI Ops Chatbot (e.g. "I need an electrician", "send an electrician to M-16")
  if (!(analysis.failedMachines || []).length && analysis.isRoleRequest && analysis.requiredSpecialty) {
    const refs = Array.isArray(analysis.requestedMachines) && analysis.requestedMachines.length
      ? analysis.requestedMachines
      : [null];
    for (const ref of refs) {
      const m = ref ? findMachineByRef(ref) : null;
      createRoleBroadcastAndDispatch({
        machineObj: m,
        sectorLabel: senderSector || analysis.sector || 'Sector A — Fabrication',
        specialty: analysis.requiredSpecialty,
      });
    }
  }

  for (const ref of analysis.restoredMachines || []) {
    const m = findMachineByRef(ref);
    if (!m) continue;
    m.operationalStatus = 'Online';
    m.lastIssue = null;
    m.updatedAt = now;
    restoredMachines.push({ machineNumber: m.machineNumber, id: m.id, name: m.name, status: 'Online' });
  }

  for (let i = 0; i < analysis.newMachinesCount; i++) {
    const num = nextMachineNumber + i;
    const machineId = `M-${num}`;
    const newMachine = {
      machineNumber: num,
      id: machineId,
      name: i === 0 ? analysis.newMachineName : `${analysis.newMachineName} (${num})`,
      sector: analysis.sector,
      processType: analysis.processType,
      tooling: ['TOOL-A1', 'TOOL-B2'],
      capacityUnits: analysis.capacityUnits || 100,
      workloadUnits: 45,
      freeCapacityUnits: Math.max(0, (analysis.capacityUnits || 100) - 45),
      operationalStatus: 'Online',
      criticality: 'High',
      known: true,
      assignedOrderId: analysis.targetOrderId || 'ORD-4082',
      supplyUnitsAvail: 120,
      supplyUnitsReq: 110,
      assignedMembers: [],
      addedByTechnician: employeeId || submittedBy,
      addedAt: now,
    };

    // Assign any available worker on active shift, OR pull one worker from a multi-member machine, OR promote an off-shift reserve
    let assignee = (state.workers || []).find(
      (w) => w.shift === activeShift && w.availability === 'Available' && !w.assignedMachineId
    );
    if (!assignee) {
      const donorMachine = (state.machines || []).find((m) => (m.assignedMembers || []).length >= 2);
      if (donorMachine) {
        const donorEmpId = donorMachine.assignedMembers[donorMachine.assignedMembers.length - 1];
        assignee = (state.workers || []).find((w) => w.employeeId === donorEmpId);
        if (assignee) {
          donorMachine.assignedMembers = donorMachine.assignedMembers.filter((id) => id !== donorEmpId);
        }
      }
    }
    if (!assignee) {
      assignee = (state.workers || []).find(
        (w) => w.availability !== 'Unavailable' && !w.assignedMachineId
      );
    }
    if (assignee) {
      assignee.assignedMachineId = machineId;
      assignee.sector = newMachine.sector;
      assignee.availability = 'Assigned';
      newMachine.assignedMembers.push(assignee.employeeId);
      updatedAssignments.push({ employeeId: assignee.employeeId, fullName: assignee.fullName, machineId, machineNumber: num });
    }

    state.machines.push(newMachine);
    addedMachines.push(newMachine);
  }

  // Handle percentage OR fixed-unit demand increase
  let totalDemandAddedUnits = 0;
  if ((analysis.demandIncreasePct || 0) > 0) {
    const pctFactor = analysis.demandIncreasePct / 100;
    for (const d of state.liveDemand || []) {
      const addU = Math.max(5, Math.round((d.currentDemandUnits || 80) * pctFactor));
      const nextU = (d.currentDemandUnits || 80) + addU;
      totalDemandAddedUnits += addU;
      await rebalanceLiveDemand(state, {
        orderId: d.orderId,
        newDemandUnits: nextU,
        reason: `${senderRole === 'supervisor' ? 'Supervisor Chatbot' : 'Technician AI'} +${analysis.demandIncreasePct}% demand surge: ${query}`,
      });
    }
  } else if ((analysis.demandIncreaseUnits || 0) > 0) {
    const targetItem =
      (state.liveDemand || []).find((d) => d.orderId === analysis.targetOrderId) ||
      (state.liveDemand || [])[0];
    if (targetItem) {
      totalDemandAddedUnits = analysis.demandIncreaseUnits;
      const nextUnits = (targetItem.currentDemandUnits || 100) + analysis.demandIncreaseUnits;
      await rebalanceLiveDemand(state, {
        orderId: targetItem.orderId,
        newDemandUnits: nextUnits,
        reason: `${senderRole === 'supervisor' ? 'Supervisor Chatbot' : 'Technician AI'} +${analysis.demandIncreaseUnits}u surge: ${query}`,
      });
    }
  }

  // Update Live demand rate telemetry
  state.liveDemandRate = await fetchAiLiveDemandRate(state);

  // Reassign / allocate off-shift extra workers if machines increased OR demand increased
  const offShiftNotifiedWorkers = [];
  if (analysis.notifyOffShift || addedMachines.length > 0 || totalDemandAddedUnits > 0) {
    const offShiftWorkers = (state.workers || []).filter(
      (w) => w.shift !== activeShift && w.availability !== 'Unavailable'
    );
    const matchingOffShift = offShiftWorkers.filter((w) =>
      analysis.requiredSkills.includes(w.skill)
    );
    const targets = matchingOffShift.length > 0 ? matchingOffShift : offShiftWorkers;

    const targetIds = targets.map((w) => w.employeeId);
    targets.forEach((w) => offShiftNotifiedWorkers.push({
      employeeId: w.employeeId,
      fullName: w.fullName,
      shift: w.shift,
      skill: w.skill,
    }));

    if (targetIds.length > 0) {
      const targetMachineLabel = addedMachines.length
        ? addedMachines.map((m) => `#${m.machineNumber} (${m.id})`).join(', ')
        : analysis.targetOrderId;
      const reqId = `WREQ-EXT-${Date.now().toString().slice(-5)}`;
      if (!Array.isArray(state.workforceRequests)) state.workforceRequests = [];
      state.workforceRequests.unshift({
        requestId: reqId,
        factoryCode: state.factoryCode,
        sector: analysis.sector,
        site: 'Extra Shift Callout (Off-Shift Workers)',
        skill: analysis.requiredSkills[0] || 'CNC Operator',
        count: Math.max(1, addedMachines.length + (totalDemandAddedUnits > 0 ? 1 : 0)),
        shift: `Extra Shift -> ${activeShift}`,
        urgency: 'Urgent — Extra Shift Required',
        durationHours: 4,
        reason: `AI Auto-Callout (${analysis.provider}): ${targetMachineLabel} expansion & demand update. Extra off-shift crew requested.`,
        mode: 'broadcast',
        eligibleEmployeeIds: targetIds,
        responses: {},
        status: 'Open',
        isExtraShiftCallout: true,
        createdBy: `${senderRole === 'supervisor' ? 'Supervisor Chatbot AI' : 'Technician AI Coordinator'} (${submittedBy})`,
        createdAt: now,
      });

      targetIds.forEach((empId) => {
        state.notifications.unshift({
          notificationId: `NTF-EXT-${Date.now().toString().slice(-5)}-${empId}`,
          factoryCode: state.factoryCode,
          targetEmployeeIds: [empId],
          title: `EXTRA SHIFT CALLOUT: ${targetMachineLabel}`,
          message: `You are currently OFF-SHIFT (${offShiftNotifiedWorkers.find((x) => x.employeeId === empId)?.shift || 'Reserve'}). ${analysis.workerBrief} Accept in Staffing Requests if available.`,
          source: senderRole === 'supervisor' ? 'SUPERVISOR_CHATBOT_ALERT' : 'TECHNICIAN_AI_OFFSHIFT_ALERT',
          createdAt: now,
        });
      });
    }
  }

  // Also ensure Manager Notification Stream gets updated automatically
  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
  const headlineParts = [];
  if (failedMachines.length) {
    headlineParts.unshift(`Offline: ${failedMachines.map((m) => `#${m.machineNumber} (${m.id})`).join(', ')}`);
  }
  if (addedMachines.length) {
    headlineParts.push(`Added ${addedMachines.map((m) => `#${m.machineNumber} (${m.id})`).join(', ')}`);
  }
  if (analysis.demandIncreasePct > 0) {
    headlineParts.push(`Demand +${analysis.demandIncreasePct}% (+${totalDemandAddedUnits}u)`);
  } else if (totalDemandAddedUnits > 0) {
    headlineParts.push(`Demand +${totalDemandAddedUnits}u`);
  }
  if (updatedAssignments.length > 0) {
    headlineParts.push(`${updatedAssignments.length} Crew Reassigned`);
  }
  if (offShiftNotifiedWorkers.length > 0) {
    headlineParts.push(`${offShiftNotifiedWorkers.length} Off-Shift Notified`);
  }

  state.managerNotifications.unshift({
    id: `MNF-AI-${Date.now().toString().slice(-5)}`,
    type: senderRole === 'supervisor' ? 'SUPERVISOR_CHATBOT_AI_UPDATE' : 'TECHNICIAN_AI_UPDATE',
    severity: addedMachines.length || totalDemandAddedUnits >= 40 ? 'High' : 'Medium',
    title: `${senderRole === 'supervisor' ? 'Supervisor AI Chatbot Sync' : 'Technician Query AI Sync'}: ${headlineParts.join(' • ') || 'Operational Update'}`,
    message: `${submittedBy} (${senderRole}) wrote: "${query}". AI (${analysis.provider}) auto-updated Manager assignments & fleet: ${analysis.managerBrief}`,
    verified: false,
    createdAt: now,
  });

  if (!Array.isArray(state.technicianQueries)) state.technicianQueries = [];
  const queryRecord = {
    queryId: `${senderRole === 'supervisor' ? 'SCHAT' : 'TQ'}-${Date.now().toString().slice(-5)}`,
    senderRole,
    query,
    submittedBy,
    employeeId: employeeId || null,
    submittedAt: now,
    analysis,
    addedMachines: addedMachines.map((m) => ({ machineNumber: m.machineNumber, id: m.id, name: m.name, sector: m.sector })),
    failedMachines,
    restoredMachines,
    createdIncidents: createdIncidents.map((i) => ({ incidentId: i.incidentId, machineId: i.machineId, status: i.status })),
    createdEscalations: createdEscalations.map((e) => ({ escalationId: e.escalationId, machineId: e.machineId, status: e.status })),
    createdDispatches: createdDispatches.map((d) => ({
      dispatchId: d.dispatchId,
      machineId: d.machineId,
      requiredSpecialty: d.requiredSpecialty,
      targetRole: d.targetRole,
      assignedWorkerId: d.assignedWorkerId,
      assignedWorkerName: d.assignedWorkerName,
      status: d.status,
    })),
    createdRoleNotifications,
    updatedAssignments,
    demandDeltaUnits: totalDemandAddedUnits,
    demandDeltaPct: analysis.demandIncreasePct || 0,
    offShiftWorkersNotified: offShiftNotifiedWorkers,
  };
  state.technicianQueries.unshift(queryRecord);

  return queryRecord;
}

async function computeCsvFuturePredictions(state, { records, evaluation, csvFilename }) {
  const rows = Array.isArray(records) && records.length ? records : (state.records || []);
  const machines = state.machines || [];
  const workers = state.workers || [];
  const thresholds = state.thresholds || {};
  const demandRatePct = state.liveDemandRate?.surgePct || 15;
  const growthMultiplier = Math.max(1.08, 1 + Math.min(0.45, Math.max(0.08, demandRatePct / 100)));

  // 1. Future Demand Prediction per order
  const orderMap = new Map();
  for (const r of rows) {
    if (!r.orderId) continue;
    if (!orderMap.has(r.orderId)) orderMap.set(r.orderId, []);
    orderMap.get(r.orderId).push(r);
  }

  const demandForecasts = [];
  let currentTotalDemand = 0;
  let futureDemandUnits = 0;
  let totalSupplyIncreaseNeeded = 0;
  let csvWorkerDeficitSum = 0;
  const supplyNeeds = [];
  const sectorStaffShortfalls = new Map();

  for (const [orderId, list] of orderMap.entries()) {
    const sorted = [...list].sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));
    const latest = sorted[sorted.length - 1];
    const currentPlan = latest.outputPlan || 100;
    const actual = latest.outputActual ?? 0;
    const defects = latest.defects ?? 0;
    const scrapFactor = actual > 0 ? Math.min(0.2, defects / actual) : 0.03;
    const projectedDemand = Math.round(currentPlan * (growthMultiplier + scrapFactor));
    const deltaUnits = Math.max(0, projectedDemand - currentPlan);

    currentTotalDemand += currentPlan;
    futureDemandUnits += projectedDemand;

    demandForecasts.push({
      orderId,
      machineId: latest.machine,
      currentPlanUnits: currentPlan,
      projectedFutureDemandUnits: projectedDemand,
      deltaUnits,
      growthPct: currentPlan > 0 ? Math.round((deltaUnits / currentPlan) * 1000) / 10 : 0,
    });

    // 2. Material Supply Increase Needed
    const matAvail = latest.matAvail ?? 0;
    const matReqFuture = Math.round(Math.max(latest.matReq || currentPlan, projectedDemand) * 1.15);
    const extraSupplyNeeded = Math.max(0, matReqFuture - matAvail);
    totalSupplyIncreaseNeeded += extraSupplyNeeded;
    supplyNeeds.push({
      orderId,
      currentMaterialAvail: matAvail,
      requiredForFutureDemand: matReqFuture,
      extraSupplyNeededUnits: extraSupplyNeeded,
      urgency: extraSupplyNeeded > 60 ? 'Critical' : extraSupplyNeeded > 20 ? 'High' : 'Moderate',
    });

    // 3. Workers Needed per order/CSV row
    if (latest.workersReq !== null && latest.workersAvail !== null && latest.workersReq > latest.workersAvail) {
      const gap = latest.workersReq - latest.workersAvail;
      csvWorkerDeficitSum += gap;
      const mObj = machines.find((m) => m.id === latest.machine);
      const sec = mObj?.sector || 'Sector A — Fabrication';
      sectorStaffShortfalls.set(sec, (sectorStaffShortfalls.get(sec) || 0) + gap);
    }
  }

  const extraDemandWorkers = Math.ceil(Math.max(0, futureDemandUnits - currentTotalDemand) / 90);
  const unassignedMachines = machines.filter((m) => !(m.assignedMembers || []).length).length;
  const totalExtraWorkersNeeded = Math.max(csvWorkerDeficitSum + unassignedMachines, csvWorkerDeficitSum + extraDemandWorkers);
  const activeShift = state.activeShift || 'Day';
  const offShiftReserveWorkers = workers.filter(
    (w) => w.shift !== activeShift && w.availability !== 'Unavailable'
  );

  // 4. Systems / Machines Likely to Fail
  const machineReadings = new Map();
  for (const r of rows) {
    if (!r.machine) continue;
    if (!machineReadings.has(r.machine)) machineReadings.set(r.machine, []);
    machineReadings.get(r.machine).push(r);
  }

  const atRiskMachines = [];
  for (const m of machines) {
    const hist = (machineReadings.get(m.id) || []).sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));
    const latest = hist[hist.length - 1] || null;
    const earliest = hist[0] || null;
    const evidences = [];
    let riskPoints = 0;

    if (!isMachineOperationalStatus(m.operationalStatus)) {
      riskPoints += 42;
      evidences.push(`Machine status is ${m.operationalStatus}`);
    }
    if (latest && latest.tempC !== null) {
      if (latest.tempC >= (thresholds.tempCriticalC || 88)) {
        riskPoints += 35;
        evidences.push(`Critical temperature ${latest.tempC}°C >= ${thresholds.tempCriticalC || 88}°C`);
      } else if (latest.tempC >= (thresholds.tempWarningC || 78)) {
        riskPoints += 22;
        evidences.push(`Elevated temperature ${latest.tempC}°C >= ${thresholds.tempWarningC || 78}°C`);
      }
      if (earliest && hist.length >= 2 && latest.tempC - (earliest.tempC ?? latest.tempC) >= 3) {
        riskPoints += 12;
        evidences.push(`Rising temp trend (+${Math.round((latest.tempC - earliest.tempC) * 10) / 10}°C across CSV)`);
      }
    }
    if (latest && latest.vibMmS !== null) {
      if (latest.vibMmS >= (thresholds.vibCriticalMmS || 4.5)) {
        riskPoints += 35;
        evidences.push(`Critical vibration ${latest.vibMmS} mm/s >= ${thresholds.vibCriticalMmS || 4.5} mm/s`);
      } else if (latest.vibMmS >= (thresholds.vibWarningMmS || 3.2)) {
        riskPoints += 20;
        evidences.push(`Elevated vibration ${latest.vibMmS} mm/s >= ${thresholds.vibWarningMmS || 3.2} mm/s`);
      }
    }
    const utilPct = m.capacityUnits > 0 ? Math.round((m.workloadUnits / m.capacityUnits) * 100) : 0;
    if (utilPct >= 80) {
      riskPoints += 15;
      evidences.push(`High load utilization (${utilPct}%) increases stress under surge`);
    }

    if (riskPoints >= 20 || (evaluation?.machineAssessments || []).some((ma) => ma.machineId === m.id && ['Critical', 'High'].includes(ma.status))) {
      const score = Math.min(99, Math.max(25, riskPoints));
      atRiskMachines.push({
        machineNumber: m.machineNumber || null,
        machineId: m.id,
        machineName: m.name,
        sector: m.sector,
        failureRiskScore: score,
        riskTier: score >= 75 ? 'Critical' : score >= 50 ? 'High' : 'Elevated',
        evidences,
        recommendedCheck: score >= 75 ? 'Immediate bearing, thermal cooling & load transfer inspection' : 'Schedule preventive inspection before next demand ramp',
      });
    }
  }
  atRiskMachines.sort((a, b) => b.failureRiskScore - a.failureRiskScore);

  const demandGrowthPct =
    currentTotalDemand > 0 ? Math.round(((futureDemandUnits - currentTotalDemand) / currentTotalDemand) * 1000) / 10 : 0;

  const metrics = {
    csvFilename: csvFilename || state.uploadedDatasetMeta?.filename || 'active_dataset.csv',
    analyzedRowsCount: rows.length,
    currentTotalDemand,
    futureDemandUnits,
    demandGrowthPct,
    totalSupplyIncreaseNeeded,
    shortfallOrdersCount: supplyNeeds.filter((s) => s.extraSupplyNeededUnits > 0).length,
    totalExtraWorkersNeeded,
    csvWorkerDeficitSum,
    offShiftReserveAvailable: offShiftReserveWorkers.length,
    demandForecasts,
    supplyNeeds: supplyNeeds.sort((a, b) => b.extraSupplyNeededUnits - a.extraSupplyNeededUnits),
    sectorStaffBreakdown: [...sectorStaffShortfalls.entries()].map(([sector, needed]) => ({ sector, needed })),
    offShiftWorkersList: offShiftReserveWorkers.map((w) => ({
      employeeId: w.employeeId,
      fullName: w.fullName,
      skill: w.skill,
      shift: w.shift,
    })),
    atRiskMachines,
  };

  const aiSummary = await generatePredictionDashboardSummary({
    metrics,
    rowsSample: rows,
    machinesCount: machines.length,
  });

  const report = {
    generatedAt: new Date().toISOString(),
    disclaimer: 'Quantitative trend projection from uploaded CSV + live telemetry + AI narrative synthesis (not a certified physical reliability guarantee).',
    ...metrics,
    aiSummary,
  };
  state.latestPredictionReport = report;
  return report;
}

const SKILL_KEYWORDS_MAP = {
  fabricator: /(fabricat|press|stamp|forge|sheet|frame|die)/i,
  electrician: /(electric|weld|laser|induction|power|plc|panel|cnc)/i,
  mechanical: /(cnc|mill|lathe|hobber|grinder|bore|spindle|rotor|mech)/i,
  hydraulic: /(hydraulic|press|forge|die|fluid|pump|cylinder)/i,
  welder: /(weld|plasma|laser|mig|arc|seam|frame)/i,
  quality: /(qa|quality|inspect|cmm|test|torque|balanc|calib|metrology|assembly)/i,
};

function computeMachineSkillScore(machine, workerSkill, workerSector = '') {
  const skillLower = String(workerSkill || '').toLowerCase();
  const workerRoleKey = normalizeRoleKey(workerSkill);
  const machText = `${machine.processType || ''} ${machine.name || ''} ${machine.capabilities || ''} ${machine.sector || ''}`;
  let score = 0;

  if (machine.requiredSpecialty) {
    const reqRoleKey = normalizeRoleKey(machine.requiredSpecialty);
    if (reqRoleKey === workerRoleKey) score += 75;
    else if (!isMachineOperationalStatus(machine.operationalStatus)) score -= 120;
  }

  if (/weld/.test(skillLower) && SKILL_KEYWORDS_MAP.welder.test(machText)) score += 50;
  else if (/hydraulic/.test(skillLower) && SKILL_KEYWORDS_MAP.hydraulic.test(machText)) score += 50;
  else if (/electric/.test(skillLower) && SKILL_KEYWORDS_MAP.electrician.test(machText)) score += 50;
  else if (/(quality|qa|inspect)/.test(skillLower) && SKILL_KEYWORDS_MAP.quality.test(machText)) score += 50;
  else if (/fabricat/.test(skillLower) && SKILL_KEYWORDS_MAP.fabricator.test(machText)) score += 50;
  else if (/(mechanic|cnc|maint|machinist|operator)/.test(skillLower) && SKILL_KEYWORDS_MAP.mechanical.test(machText)) score += 50;

  const assignedCount = (machine.assignedMembers || []).length;
  if (assignedCount === 0) score += 40;
  else score -= assignedCount * 8;

  if (isMachineOperationalStatus(machine.operationalStatus)) score += 20;
  if (workerSector && machine.sector && machine.sector.toLowerCase().includes(workerSector.toLowerCase().split('—')[0].trim())) {
    score += 10;
  }
  score += Math.min(10, Math.round((machine.freeCapacityUnits || 20) / 10));
  return score;
}

function assignWorkerBySkillToFleet(state, workerObj, preferredMachineId = null) {
  const machines = state.machines || [];
  if (!machines.length || !workerObj?.employeeId) return null;
  const empId = workerObj.employeeId;

  // 1. Honor explicit machine assignment if that machine exists in current fleet
  let targetMachine = preferredMachineId
    ? machines.find((m) => m.id.toLowerCase() === String(preferredMachineId).toLowerCase())
    : null;

  // 2. Otherwise check if any machine in current fleet already lists this employee
  if (!targetMachine) {
    targetMachine = machines.find((m) =>
      (m.assignedMembers || []).some((id) => String(id).toLowerCase() === empId.toLowerCase())
    );
  }

  // 3. Otherwise choose highest skill-matched machine (prioritizing machines needing crew)
  if (!targetMachine) {
    const ranked = [...machines]
      .map((m) => ({ m, score: computeMachineSkillScore(m, workerObj.skill, workerObj.sector) }))
      .sort((a, b) => b.score - a.score);
    targetMachine = ranked[0]?.m || machines[0];
  }

  if (targetMachine) {
    if (!Array.isArray(targetMachine.assignedMembers)) targetMachine.assignedMembers = [];
    if (!targetMachine.assignedMembers.some((id) => String(id).toLowerCase() === empId.toLowerCase())) {
      targetMachine.assignedMembers.push(empId);
    }
    workerObj.assignedMachineId = targetMachine.id;
    workerObj.sector = workerObj.sector || targetMachine.sector;
  }
  return targetMachine;
}

function reconcileWorkersWithMachines(state, explicitWorkers = null) {
  const list = explicitWorkers || state.workers || [];
  const assignments = [];
  for (const w of list) {
    const mach = assignWorkerBySkillToFleet(state, w, w.assignedMachineId);
    if (mach) {
      assignments.push({
        employeeId: w.employeeId,
        fullName: w.fullName,
        skill: w.skill,
        assignedMachineId: mach.id,
        machineName: mach.name,
      });
    }
  }
  return assignments;
}

function computeWorkerMismatchInfo(state, registeredPersonnel = []) {
  const isCustomFleet = Boolean(state.fleetMeta?.isCustom);
  const registeredWorkers = (registeredPersonnel || []).filter((p) => p.role === 'worker');
  const registeredIds = new Set(
    registeredWorkers.map((p) => String(p.employeeId || '').toUpperCase()).filter(Boolean)
  );
  const referencedIds = new Set();
  for (const m of state.machines || []) {
    for (const id of m.assignedMembers || []) {
      const clean = String(id || '').trim().toUpperCase();
      if (clean) referencedIds.add(clean);
    }
  }
  const rawUnmatchedIds = [...referencedIds].filter((id) => !registeredIds.has(id));
  const unmatchedEmployeeIds = isCustomFleet ? rawUnmatchedIds : [];
  const machinesWithoutWorkers = (state.machines || []).filter((m) => !(m.assignedMembers || []).length);
  const expectedWorkerCount = Math.max(referencedIds.size, referencedIds.size + machinesWithoutWorkers.length);
  const hasMismatch = isCustomFleet && (unmatchedEmployeeIds.length > 0 || machinesWithoutWorkers.length > 0);

  return {
    hasMismatch,
    isCustomFleet,
    registeredWorkerCount: registeredWorkers.length,
    loggedInWorkerCount: registeredWorkers.filter((w) => w.hasLoggedIn).length,
    expectedWorkerCount,
    unmatchedEmployeeIds,
    machinesWithoutWorkersCount: machinesWithoutWorkers.length,
    machinesWithoutWorkersIds: machinesWithoutWorkers.map((m) => m.id),
  };
}

function computeFleetStatusSummary(machines = []) {
  const countsMap = new Map();
  for (const m of machines || []) {
    const label = String(m.operationalStatus || 'Operational').trim() || 'Operational';
    countsMap.set(label, (countsMap.get(label) || 0) + 1);
  }
  const list = [...countsMap.entries()].map(([status, count]) => ({
    status,
    count,
    isOperational: isMachineOperationalStatus(status),
  }));
  const operationalCount = (machines || []).filter((m) => isMachineOperationalStatus(m.operationalStatus)).length;
  return {
    totalCount: (machines || []).length,
    operationalCount,
    nonOperationalCount: Math.max(0, (machines || []).length - operationalCount),
    byStatus: list,
  };
}

function dispatchFleetFaultsBySkill(state, { uploadedBy = 'Manager', filename = '', registeredPersonnel = [], preserveAccepted = false } = {}) {
  const now = new Date().toISOString();
  if (!Array.isArray(state.workerDispatches)) state.workerDispatches = [];
  if (!Array.isArray(state.roleNotifications)) state.roleNotifications = [];
  if (!Array.isArray(state.notifications)) state.notifications = [];
  if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];

  const preservedAccepted = preserveAccepted
    ? state.workerDispatches.filter((d) => d.source === 'CSV_FLEET_AUTO_DISPATCH' && d.status === 'Accepted / In Progress')
    : [];
  const acceptedMachineIds = new Set(preservedAccepted.map((d) => String(d.machineId || '').toUpperCase()));

  // Replace pending CSV auto-dispatches on fresh upload while keeping chatbot/manual dispatches
  state.workerDispatches = [
    ...preservedAccepted,
    ...state.workerDispatches.filter((d) => d.source !== 'CSV_FLEET_AUTO_DISPATCH'),
  ];
  state.roleNotifications = state.roleNotifications.filter((n) => n.source !== 'CSV_FLEET_AUTO_DISPATCH');
  state.notifications = state.notifications.filter((n) => n.source !== 'CSV_FLEET_AUTO_DISPATCH');

  const specialtyCounts = {};
  const unmatchedMachineIds = [];
  const dispatchedList = [];

  for (const m of state.machines || []) {
    const operational = isMachineOperationalStatus(m.operationalStatus);
    m.isOperational = operational;
    if (operational) continue;
    if (preserveAccepted && acceptedMachineIds.has(String(m.id || '').toUpperCase())) continue;

    const specialty = canonicalizeSpecialty(m.requiredSpecialty) || inferSpecialtyFromMachine(m);
    m.requiredSpecialty = specialty;
    const targetRole = normalizeRoleKey(specialty);
    const specialist = findSpecialistWorkerForDispatch(state, specialty, [], registeredPersonnel);

    // Strip any unrelated default fallback EMP-101 unless this fault explicitly requires Fabricator
    const existingClean = (m.assignedMembers || []).filter((id) => {
      if (specialty !== 'Fabricator' && String(id || '').toUpperCase() === 'EMP-101') return false;
      return true;
    });

    if (specialist) {
      if (!existingClean.some((id) => String(id).toUpperCase() === specialist.employeeId.toUpperCase())) {
        existingClean.unshift(specialist.employeeId);
      }
      m.assignedMembers = existingClean;
      const stateWorker = (state.workers || []).find(
        (w) => w.employeeId.toLowerCase() === specialist.employeeId.toLowerCase()
      );
      if (stateWorker && !stateWorker.assignedMachineId) {
        stateWorker.assignedMachineId = m.id;
      }
    } else {
      m.assignedMembers = existingClean;
      unmatchedMachineIds.push(m.id);
    }

    const location = `${m.sector || 'Plant Floor'} (${m.id})`;
    const orderId = m.assignedOrderId || 'ORD-4082';
    const actionText = `Urgent dispatch (${m.operationalStatus}): Report to ${m.id} (${m.name}) — ${specialty} required.`;
    const suffix = `${m.machineNumber || '0'}-${String(m.id || 'M').replace(/[^a-zA-Z0-9]/g, '')}`;
    const dispatchId = `DSP-FLT-${suffix}`;

    const dispatch = {
      dispatchId,
      factoryCode: state.factoryCode,
      machineId: m.id,
      machineNumber: m.machineNumber,
      machineName: m.name,
      sector: location,
      orderId,
      operationalStatus: m.operationalStatus,
      requiredSpecialty: specialty,
      targetRole,
      broadcastToRole: true,
      assignedWorkerId: specialist ? specialist.employeeId : null,
      assignedWorkerName: specialist ? specialist.fullName : `Pending ${specialty}`,
      assignedWorkerSkill: specialty,
      issueSummary: `${m.operationalStatus}${m.capabilities ? ` — ${m.capabilities}` : ''}`,
      promptMessage: actionText,
      status: 'Pending',
      source: 'CSV_FLEET_AUTO_DISPATCH',
      reportedBy: `${uploadedBy} (Fleet CSV)`,
      escalationId: null,
      incidentId: null,
      declineReason: null,
      declinedByIds: [],
      createdAt: now,
      updatedAt: now,
      history: [{
        status: 'Pending',
        actor: `${uploadedBy} (AI Dispatch Engine)`,
        at: now,
        note: specialist
          ? `Matched ${m.operationalStatus} (${specialty}) -> ${specialist.fullName} (${specialist.employeeId}).`
          : `Queued ${m.operationalStatus} (${specialty}) for matching Team Roster specialist.`,
      }],
    };
    state.workerDispatches.unshift(dispatch);
    dispatchedList.push(dispatch);
    specialtyCounts[specialty] = (specialtyCounts[specialty] || 0) + 1;

    state.roleNotifications.unshift({
      notificationId: `RNT-FLT-${suffix}`,
      factoryCode: state.factoryCode,
      targetRole,
      targetSkill: specialty,
      broadcastSkill: specialty,
      targetEmployeeIds: specialist ? [specialist.employeeId] : [],
      dispatchId,
      machineId: m.id,
      location,
      faultDescription: m.operationalStatus,
      conditionDescription: actionText,
      actionText,
      title: `${m.operationalStatus.toUpperCase()}: ${m.id} (${specialty})`,
      message: actionText,
      source: 'CSV_FLEET_AUTO_DISPATCH',
      requestedBy: uploadedBy,
      status: 'Pending',
      createdAt: now,
    });

    state.notifications.unshift({
      notificationId: `NTF-FLT-${suffix}`,
      factoryCode: state.factoryCode,
      targetRole,
      broadcastSkill: specialty,
      targetEmployeeIds: specialist ? [specialist.employeeId] : [],
      dispatchId,
      machineId: m.id,
      location,
      title: `${m.operationalStatus}: ${m.id} (${specialty})`,
      message: actionText,
      source: 'CSV_FLEET_AUTO_DISPATCH',
      createdAt: now,
    });
  }

  if (dispatchedList.length > 0) {
    const breakdownText = Object.entries(specialtyCounts)
      .map(([spec, cnt]) => `${spec}: ${cnt}`)
      .join(' • ');
    state.managerNotifications.unshift({
      id: `MNF-FLTDS-${Date.now().toString().slice(-5)}`,
      type: 'FLEET_SKILL_DISPATCH_SUMMARY',
      severity: 'High',
      title: `AI Skill Dispatch: ${dispatchedList.length} Non-Operational Machine(s) Routed`,
      message: `${filename ? `"${filename}": ` : ''}${breakdownText}. Every fault routed to its exact specialist (zero generic Fabricator fallback).`,
      verified: true,
      createdAt: now,
    });
  }

  return {
    dispatchedCount: dispatchedList.length,
    specialtyCounts,
    unmatchedMachineIds,
    statusSummary: computeFleetStatusSummary(state.machines || []),
  };
}

function generateCompany20DayForecast({ companyConfig, marketQuote = null, state, registeredPersonnel = [] }) {
  const symbol = String(marketQuote?.symbol || companyConfig?.symbol || 'NVDA').toUpperCase();
  const companyName = String(marketQuote?.companyName || companyConfig?.companyName || `${symbol} Corp.`);
  const price = Number(marketQuote?.price || companyConfig?.basePrice || 138.6);
  const changePct = Number(marketQuote?.changePct ?? companyConfig?.changePct ?? 1.5);
  const demandBias = Number(companyConfig?.demandBias || 60);
  const supplyBias = Number(companyConfig?.supplyBias || 56);
  const currency = String(marketQuote?.currency || companyConfig?.currency || 'USD');

  const machines = state.machines || [];
  const operationalMachines = machines.filter((m) => isMachineOperationalStatus(m.operationalStatus));
  const nonOperationalMachines = machines.filter((m) => !isMachineOperationalStatus(m.operationalStatus));
  const registeredWorkers = (registeredPersonnel || []).filter((p) => p.role === 'worker');
  const currentRosterCount = registeredWorkers.length;

  const currentPlantCapacityDaily = Math.max(
    240,
    operationalMachines.reduce((s, m) => s + Number(m.capacityUnits || 100), 0)
  );
  const lostFaultCapacityDaily = nonOperationalMachines.reduce((s, m) => s + Number(m.capacityUnits || 100), 0);

  const rawGrowth = (changePct * 4.4) + ((demandBias - supplyBias) * 0.72) + Number(state.liveDemandRate?.surgePct || 8) * 0.3;
  const growthRatePct = Math.round(Math.max(-16, Math.min(44, rawGrowth)) * 10) / 10;

  const utilizationSeed = Math.max(0.48, Math.min(0.98, 0.68 + ((demandBias - 52) * 0.009)));
  const baselineDailyDemand = Math.max(120, Math.round(currentPlantCapacityDaily * utilizationSeed));

  const peakCenter = growthRatePct >= 0 ? 15.5 : 4.5;
  const days = [];
  let projected20DayDemandTotal = 0;
  let capacityExceedDays = 0;
  let firstBottleneckDay = null;

  for (let i = 0; i < 20; i++) {
    const progress = (i + 1) / 20;
    const cyclical = Math.sin(i * 0.68) * 0.035;
    const dayDemand = Math.max(
      40,
      Math.round(baselineDailyDemand * (1 + (growthRatePct / 100) * progress + cyclical))
    );
    const uncertaintyPct = 0.04 + progress * 0.09;
    const confidenceLow = Math.max(20, Math.round(dayDemand * (1 - uncertaintyPct)));
    const confidenceHigh = Math.round(dayDemand * (1 + uncertaintyPct));
    const gauss = Math.exp(-Math.pow((i - peakCenter) / 6.2, 2));
    const probabilityDensity = Math.round((0.35 + gauss * 0.65) * 1000) / 1000;

    projected20DayDemandTotal += dayDemand;
    const exceedsCapacity = dayDemand > currentPlantCapacityDaily;
    if (exceedsCapacity) {
      capacityExceedDays++;
      if (!firstBottleneckDay) firstBottleneckDay = i + 1;
    }

    days.push({
      dayNumber: i + 1,
      label: `D${i + 1}`,
      projectedDemand: dayDemand,
      plantCapacity: currentPlantCapacityDaily,
      confidenceLow,
      confidenceHigh,
      probabilityDensity,
      exceedsCapacity,
    });
  }

  const projectedDay20Demand = days[19].projectedDemand;
  const avgDailyDemand = Math.round(projected20DayDemandTotal / 20);
  const avgPerMachineCap = Math.max(80, currentPlantCapacityDaily / Math.max(6, operationalMachines.length || 6));
  const requiredWorkersCount = Math.max(
    4,
    Math.ceil((projectedDay20Demand / avgPerMachineCap) * 0.85) + nonOperationalMachines.length
  );
  const staffingDelta = requiredWorkersCount - currentRosterCount;

  const activeCustomerRunRatePerHr = Math.round((baselineDailyDemand / 16) * 10) / 10;
  const projectedRunRatePerHr = Math.round((projectedDay20Demand / 16) * 10) / 10;
  const throughputEfficiencyPct = Math.round((avgDailyDemand / currentPlantCapacityDaily) * 1000) / 10;

  const standardCostPerUnitUsd = Math.round(
    Math.max(24, 46.5 - (operationalMachines.length * 0.14) + (nonOperationalMachines.length * 1.35) + (growthRatePct > 12 ? 1.8 : 0)) * 100
  ) / 100;
  const benchmarkCostPerUnitUsd = 48.0;
  const costVariancePct = Math.round(((standardCostPerUnitUsd - benchmarkCostPerUnitUsd) / benchmarkCostPerUnitUsd) * 1000) / 10;

  const trendDirection =
    growthRatePct >= 10 ? 'High Surge' : growthRatePct >= 2 ? 'Steady Growth' : growthRatePct <= -2 ? 'Moderating' : 'Stable';

  // Resource & Workforce Allocation Breakdown across the 6 specialist skills
  const SKILL_PALETTE = [
    { skill: 'Fabricator',            color: '#38BDF8', baseWeight: 22 },
    { skill: 'Electrician',           color: '#A78BFA', baseWeight: 18 },
    { skill: 'Mechanical Technician', color: '#F59E0B', baseWeight: 24 },
    { skill: 'Hydraulics Specialist', color: '#FB7185', baseWeight: 14 },
    { skill: 'Welder',                color: '#10B981', baseWeight: 12 },
    { skill: 'Quality Inspector',     color: '#EC4899', baseWeight: 10 },
  ];

  const skillDemandScores = SKILL_PALETTE.map((entry) => {
    const roleKey = normalizeRoleKey(entry.skill);
    const dbRosterInSkill = registeredWorkers.filter((w) => normalizeRoleKey(w.skill) === roleKey).length;
    const faultInSkill = nonOperationalMachines.filter(
      (m) => normalizeRoleKey(m.requiredSpecialty || inferSpecialtyFromMachine(m)) === roleKey
    ).length;
    const weight = entry.baseWeight + dbRosterInSkill * 4 + faultInSkill * 9 + (growthRatePct > 10 && /mechanic|electric/i.test(entry.skill) ? 5 : 0);
    return { ...entry, weight, registeredCount: dbRosterInSkill, faultCount: faultInSkill };
  });

  const totalSkillWeight = skillDemandScores.reduce((s, x) => s + x.weight, 0) || 100;
  const resourceAllocation = skillDemandScores.map((x) => {
    const sharePct = Math.round((x.weight / totalSkillWeight) * 1000) / 10;
    const allocatedCrew = Math.max(1, Math.round((requiredWorkersCount * x.weight) / totalSkillWeight));
    return {
      skill: x.skill,
      color: x.color,
      sharePct,
      allocatedCrew,
      registeredCount: x.registeredCount,
      faultCount: x.faultCount,
    };
  });

  // Top Needed Skill for staffing recommendation
  const topFaultSkill = [...resourceAllocation].sort((a, b) => (b.faultCount - a.faultCount) || (b.allocatedCrew - b.registeredCount))[0];

  // Prescriptive Action Plan ("What To Do Next")
  const recommendedActions = [];
  if (staffingDelta > 0) {
    recommendedActions.push({
      step: '01',
      priority: staffingDelta >= 4 ? 'CRITICAL' : 'HIGH',
      title: `Close +${staffingDelta} Specialist Staffing Gap`,
      detail: `Current registered roster has ${currentRosterCount} worker(s) vs ${requiredWorkersCount} required for ${companyName}'s 20-day demand (${projectedDay20Demand.toLocaleString()} u/day peak). Upload additional Team Roster shifts or dispatch reserve ${topFaultSkill.skill} crew before Day ${firstBottleneckDay || 7}.`,
    });
  } else {
    recommendedActions.push({
      step: '01',
      priority: 'OPTIMAL',
      title: `Maintain Balanced Crew Allocation (${currentRosterCount} Registered)`,
      detail: `Your active database roster (${currentRosterCount} workers) covers the projected ${requiredWorkersCount}-worker peak for ${companyName}. Cross-train ${Math.min(3, currentRosterCount)} operators on ${topFaultSkill.skill} tasks for surge resilience.`,
    });
  }

  if (nonOperationalMachines.length > 0) {
    recommendedActions.push({
      step: '02',
      priority: 'CRITICAL',
      title: `Recover ${nonOperationalMachines.length} Non-Operational Machine(s)`,
      detail: `Clearing active faults restores +${lostFaultCapacityDaily.toLocaleString()} u/day capacity immediately. Confirm pending skill-matched dispatches on Worker Portals so Utilization stabilizes below 90%.`,
    });
  } else {
    recommendedActions.push({
      step: '02',
      priority: 'MEDIUM',
      title: 'Schedule Preventive Maintenance Window (Days 6–8)',
      detail: `All ${operationalMachines.length} active machines are operational. Lock a 4-hour off-peak spindle/hydraulic check prior to Day 10 ramp to avoid unplanned downtime during ${companyName}'s peak fulfillment window.`,
    });
  }

  if (capacityExceedDays > 0 || growthRatePct >= 10) {
    recommendedActions.push({
      step: '03',
      priority: capacityExceedDays >= 5 ? 'HIGH' : 'MEDIUM',
      title: `Activate Overflow Shift Before Day ${firstBottleneckDay || 10}`,
      detail: `${capacityExceedDays > 0 ? `Projected daily demand exceeds ${currentPlantCapacityDaily.toLocaleString()} u/day plant capacity on ${capacityExceedDays} day(s). ` : ''}Shift 15–20% batch volume to Swing/Night reserve shift to boost throughput from ${activeCustomerRunRatePerHr} to ${projectedRunRatePerHr} u/hr.`,
    });
  } else {
    recommendedActions.push({
      step: '03',
      priority: 'OPTIMAL',
      title: 'Optimize Single-Shift Batch Cadence',
      detail: `Daily demand stays within current ${currentPlantCapacityDaily.toLocaleString()} u/day plant capacity (${throughputEfficiencyPct}% avg utilization). Consolidate changeovers to trim idle spindle time.`,
    });
  }

  recommendedActions.push({
    step: '04',
    priority: standardCostPerUnitUsd > benchmarkCostPerUnitUsd ? 'HIGH' : 'MEDIUM',
    title: `Protect $${standardCostPerUnitUsd.toFixed(2)}/unit Operating Margin`,
    detail: `${costVariancePct <= 0 ? `Currently ${Math.abs(costVariancePct)}% below the $${benchmarkCostPerUnitUsd.toFixed(2)} benchmark. ` : `Running +${costVariancePct}% above $${benchmarkCostPerUnitUsd.toFixed(2)} benchmark due to fault recovery overhead. `}Pre-stage raw inventory (+${Math.max(8, Math.round(Math.max(0, growthRatePct) * 0.6))}% safety stock) for ${companyName}.`,
  });

  return {
    generatedAt: new Date().toISOString(),
    company: {
      symbol,
      companyName,
      currency,
      price: Math.round(price * 100) / 100,
      changePct: Math.round(changePct * 100) / 100,
      feedMode: marketQuote?.feedMode || 'Simulated Live Feed',
      isSimulated: marketQuote?.isSimulated !== false,
    },
    kpis: {
      projected20DayDemandTotal,
      projectedDay20Demand,
      avgDailyDemand,
      growthRatePct,
      trendDirection,
      requiredWorkersCount,
      currentRosterCount,
      staffingDelta,
      activeCustomerRunRatePerHr,
      projectedRunRatePerHr,
      throughputEfficiencyPct,
      currentPlantCapacityDaily,
      operationalMachinesCount: operationalMachines.length,
      nonOperationalMachinesCount: nonOperationalMachines.length,
      standardCostPerUnitUsd,
      benchmarkCostPerUnitUsd,
      costVariancePct,
      capacityExceedDays,
      firstBottleneckDay,
    },
    days,
    resourceAllocation,
    recommendedActions,
  };
}

module.exports = {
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
};
