/**
 * Server-side Explainable AI & Autonomous Decision Engine.
 * Reads GEMINI_API_KEY and OPENAI_API_KEY strictly from .env (process.env).
 * Tries Gemini first, then OpenAI if configured, and falls back cleanly to deterministic rule-based output.
 */

let quotaCooldownUntil = 0;
let resolvedGeminiModel = null;

function buildRuleBasedExplanation(findings, role = 'manager') {
  const topRisk = (findings.risks || [])[0] || null;
  const order = findings.focusOrder || null;

  const roleFocus = {
    manager: 'Executive priority: delivery exposure, cross-sector impact, and approval of recovery/staffing actions.',
    supervisor: 'Floor priority: shift continuity, immediate worker/material coordination, and alert acknowledgement.',
    maintenance: 'Engineering priority: inspect sensor trends, verify physical calibration, and log inspection findings.',
    worker: 'Shift priority: follow assigned task instructions, confirm safety checks, and respond to staffing alerts.',
  }[role] || 'Operational summary based on verified deterministic telemetry.';

  if (!topRisk) {
    return {
      source: 'rule-based-fallback',
      isAiGenerated: false,
      label: 'Rule-Based Deterministic Summary (AI Unavailable)',
      roleFocus,
      whatDetected: 'No active threshold-breach risks detected across verified operational records.',
      evidence: ['All evaluated sensor, material, quality, and staffing metrics are within configured limits.'],
      whyImportant: 'Production continuity is nominal; continue scheduled monitoring.',
      affectedOrders: [],
      businessConsequences: 'No verified disruption exposure at this time.',
      recommendedActions: ['Maintain routine preventive inspection cadence.'],
      missingInformation: findings.missingSummary || ['None flagged in active dataset.'],
      responsibleOwner: 'Production Supervisor',
    };
  }

  return {
    source: 'rule-based-fallback',
    isAiGenerated: false,
    label: 'Rule-Based Deterministic Summary (AI Unavailable)',
    roleFocus,
    whatDetected: topRisk.title,
    evidence: topRisk.evidence || ['Deterministic threshold evaluation triggered alert.'],
    whyImportant: `${topRisk.category} risk scored ${topRisk.score !== null ? topRisk.score + '/100 (' + topRisk.status + ')' : 'Unavailable (missing required fields)'}.`,
    affectedOrders: order ? [`${order.orderId} (${order.completionPct ?? 'N/A'}% complete)`] : topRisk.orderId ? [topRisk.orderId] : [],
    businessConsequences:
      order && order.estimatedValueAtRiskUsd !== null
        ? `Estimated order value remaining: $${order.estimatedValueAtRiskUsd.toLocaleString()} (estimate based on remaining units, not realized loss).`
        : 'Potential schedule delay if unresolved; exact financial impact requires order valuation data.',
    recommendedActions: (findings.recommendedActions || []).slice(0, 3).map((a) => `${a.title} [${a.ownerRole}]`),
    missingInformation: findings.missingSummary || ['Supplier replenishment lead times are not stored in local telemetry.'],
    responsibleOwner:
      topRisk.category === 'Machine' ? 'Maintenance Team & Production Supervisor' : 'Plant Manager & Production Supervisor',
  };
}

async function callConfiguredLlmJson(systemPrompt, payloadObj, forceRetry = false) {
  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const openaiKey = String(process.env.OPENAI_API_KEY || '').trim();
  const now = Date.now();

  if (!forceRetry && now < quotaCooldownUntil) {
    return { ok: false, status: 'cooldown', reason: 'AI quota cooldown active' };
  }
  if (!geminiKey && !openaiKey) {
    return { ok: false, status: 'unconfigured', reason: 'No GEMINI_API_KEY or OPENAI_API_KEY configured in .env' };
  }

  const payload = JSON.stringify(payloadObj);
  let lastErr = 'Unavailable';

  if (geminiKey) {
    const preferred = resolvedGeminiModel || process.env.AI_MODEL || 'gemini-3.5-flash-lite';
    const candidates = [...new Set([preferred, 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-flash-latest'])];
    for (const model of candidates) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(4500),
          body: JSON.stringify({
            contents: [{ parts: [{ text: `${systemPrompt}\n\nVALIDATED_INPUT:\n${payload}` }] }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
          }),
        });
        if (resp.status === 429) {
          quotaCooldownUntil = Date.now() + 90000;
          lastErr = 'Gemini quota exceeded (429)';
          break;
        } else if (resp.status === 404 || resp.status >= 500) {
          lastErr = `Gemini HTTP ${resp.status} (${model})`;
          if (resolvedGeminiModel === model) resolvedGeminiModel = null;
          continue;
        } else if (!resp.ok) {
          lastErr = `Gemini HTTP ${resp.status}`;
          break;
        } else {
          const json = await resp.json();
          const rawText = (json?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim().replace(/^```json\s*/i, '').replace(/\s*```$/i, '');
          const parsed = JSON.parse(rawText);
          resolvedGeminiModel = model;
          return { ok: true, provider: `Gemini (${model})`, data: parsed };
        }
      } catch (err) {
        lastErr = err.message;
      }
    }
  }

  if (openaiKey && openaiKey !== geminiKey && openaiKey.startsWith('sk-')) {
    try {
      const resp = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(4500),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          temperature: 0.2,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: payload },
          ],
        }),
      });
      if (resp.status === 429) {
        quotaCooldownUntil = Date.now() + 90000;
        lastErr = 'OpenAI quota exceeded (429)';
      } else if (!resp.ok) {
        lastErr = `OpenAI HTTP ${resp.status}`;
      } else {
        const json = await resp.json();
        const rawText = json?.choices?.[0]?.message?.content || '';
        const parsed = JSON.parse(rawText);
        return { ok: true, provider: 'OpenAI (gpt-4o-mini)', data: parsed };
      }
    } catch (err) {
      lastErr = err.message;
    }
  }

  return { ok: false, status: lastErr.includes('429') ? 'quota_exceeded' : 'error', reason: lastErr };
}

async function generateExplanation({ findings, role = 'manager', forceRetry = false }) {
  const systemPrompt = [
    'You are FactoryGuard AI, an industrial operations explanation assistant for AI Inventory.',
    'STRICT RULES:',
    '- Use ONLY the validated operational facts provided in JSON.',
    '- NEVER invent numbers, timestamps, costs, worker availability, material quantities, or mechanical failure diagnoses.',
    '- Clearly distinguish observed facts from inferences/estimates.',
    `- Tailor focus for role: "${role}".`,
    'Return valid JSON with exact keys: whatDetected (string), evidence (string[]), whyImportant (string), affectedOrders (string[]), businessConsequences (string), recommendedActions (string[]), missingInformation (string[]), responsibleOwner (string).',
  ].join('\n');

  const res = await callConfiguredLlmJson(systemPrompt, { role, findings }, forceRetry);
  if (!res.ok || !res.data || typeof res.data.whatDetected !== 'string' || !Array.isArray(res.data.evidence)) {
    return {
      ...buildRuleBasedExplanation(findings, role),
      aiStatus: res.status || 'error',
      aiNotice: res.reason
        ? `${res.reason} — showing verified rule-based deterministic summary.`
        : 'AI unavailable — showing verified rule-based deterministic summary.',
    };
  }

  return {
    source: 'llm-api',
    isAiGenerated: true,
    label: `AI-Generated Explanation via ${res.provider}`,
    aiStatus: 'ok',
    aiNotice: null,
    whatDetected: res.data.whatDetected,
    evidence: res.data.evidence,
    whyImportant: String(res.data.whyImportant || ''),
    affectedOrders: Array.isArray(res.data.affectedOrders) ? res.data.affectedOrders : [],
    businessConsequences: String(res.data.businessConsequences || ''),
    recommendedActions: Array.isArray(res.data.recommendedActions) ? res.data.recommendedActions : [],
    missingInformation: Array.isArray(res.data.missingInformation) ? res.data.missingInformation : [],
    responsibleOwner: String(res.data.responsibleOwner || 'Production Supervisor'),
  };
}

async function generateAutonomousDecisionNote(decisionContext) {
  const systemPrompt = [
    'You are FactoryGuard AI Autonomous Operations Coordinator.',
    'A worker reported a machine issue and the manager response SLA timed out, OR live demand shifted.',
    'Summarize the deterministic decision taken (machine rerouting, worker reallocation, workload/supply adjustment) in concise operational language using ONLY provided JSON.',
    'Return valid JSON with exact keys: headline (string), rationale (string), managerVerifyPrompt (string), workerInstruction (string).',
  ].join('\n');

  const res = await callConfiguredLlmJson(systemPrompt, decisionContext, false);
  if (res.ok && res.data && typeof res.data.headline === 'string') {
    return {
      isAiGenerated: true,
      provider: res.provider,
      headline: res.data.headline,
      rationale: String(res.data.rationale || ''),
      managerVerifyPrompt: String(res.data.managerVerifyPrompt || 'Please verify or modify the updated assignment.'),
      workerInstruction: String(res.data.workerInstruction || 'Follow updated machine and workload assignment.'),
    };
  }

  return {
    isAiGenerated: false,
    provider: 'Deterministic Operations Rule Engine',
    headline: decisionContext.fallbackHeadline,
    rationale: decisionContext.fallbackRationale,
    managerVerifyPrompt: 'Manager verification required: confirm or override machine/worker reallocation.',
    workerInstruction: decisionContext.fallbackWorkerNote,
  };
}

const CANONICAL_SPECIALTIES = [
  'Fabricator',
  'Electrician',
  'Mechanical Technician',
  'Hydraulics Specialist',
  'Welder',
  'Quality Inspector',
];

const ROLE_KEY_MAP = {
  Fabricator: 'fabricator',
  Electrician: 'electrician_engineer',
  'Electrician Engineer': 'electrician_engineer',
  'Mechanical Technician': 'mechanical_technician',
  'Maintenance Tech': 'mechanical_technician',
  'Hydraulics Specialist': 'hydraulics_specialist',
  Welder: 'welder',
  'Quality Inspector': 'quality_inspector',
  'QA Inspector': 'quality_inspector',
};

function normalizeRoleKey(skillOrRole) {
  const raw = String(skillOrRole || '').trim();
  if (!raw) return 'worker';
  if (ROLE_KEY_MAP[raw]) return ROLE_KEY_MAP[raw];
  const lower = raw.toLowerCase();
  if (lower.includes('electrician')) return 'electrician_engineer';
  if (lower.includes('hydraulic')) return 'hydraulics_specialist';
  if (lower.includes('weld')) return 'welder';
  if (lower.includes('quality') || lower.includes('qa')) return 'quality_inspector';
  if (lower.includes('fabricat')) return 'fabricator';
  if (lower.includes('mechanic') || lower.includes('maint')) return 'mechanical_technician';
  return lower.replace(/[^a-z0-9]+/g, '_');
}

function detectRequiredSpecialty(query) {
  const q = String(query || '');
  const lower = q.toLowerCase();
  if (/\b(weld(?:ing|er|s)?|plasma\s*weld|seam|torch|solder|braz(?:e|ing))\b/i.test(lower)) return 'Welder';
  if (/\b(hydraulic(?:s)?|fluid\s*leak|oil\s*leak|pressure\s*drop|valve|cylinder|pump|pneumatic|hose|seal|coolant)\b/i.test(lower)) return 'Hydraulics Specialist';
  if (/\b(electric(?:al|ian|ity)?|wiring|voltage|circuit|short\s*circuit|breaker|induction|power\s*supply|spark|plc|panel)\b/i.test(lower)) return 'Electrician';
  if (/\b(quality|defect(?:s|ive)?|inspect(?:ion|or)?|\bqa\b|tolerance|reject(?:s|ion)?|calibrat(?:e|ion)|scrap|metrology|out\s*of\s*spec)\b/i.test(lower)) return 'Quality Inspector';
  if (/\b(fabricat(?:or|ion|e|ing)?|sheet\s*metal|frame|bracket|stamping|chassis|structur(?:e|al)|bending)\b/i.test(lower)) return 'Fabricator';
  if (/\b(mechanic(?:al)?|spindle|bearing|gear(?:box)?|rotor|vibrat(?:e|ing|ion)|jam(?:med)?|belt|shaft|axis|alignment|coupling|overheat(?:ing)?|malfunction|broken|not\s+work|isn'?t\s+work|\bdown\b|offline|fail(?:ed|ing|ure)?|issue|problem|fault|repair|maint(?:enance)?)\b/i.test(lower)) {
    return 'Mechanical Technician';
  }
  return null;
}

function extractMachineStatusEvents(query) {
  const q = String(query || '').trim();
  const lower = q.toLowerCase();
  const refs = new Set();
  for (const m of q.matchAll(/\b(?:machine|mach|unit)\s*#?\s*(\d{1,3})\b/gi)) {
    refs.add(String(Number(m[1])));
  }
  for (const m of q.matchAll(/\bM-(\d{1,3})\b/gi)) {
    refs.add(`M-${m[1]}`);
  }
  const refList = [...refs];

  const isFailurePhrase = /(?:not\s+work|isn'?t\s+work|down\b|fail(?:ed|ing)?\b|broken|offline|stopped|fault|issue|problem|jam(?:med)?|halt(?:ed)?|maint(?:enance)?|repair|damage|error|crash|overheat|spark|shut\s*down|out\s+of\s+order|malfunction|escalat|leak|defect|weld)/i.test(lower);
  const isRestorePhrase = /(?:back\s+online|repaired|fixed|resolved|restored|operational\s+again|running\s+again)/i.test(lower) && !/not\s+work/i.test(lower);
  const detectedSpecialty = detectRequiredSpecialty(q);
  const isRoleRequest = Boolean(
    detectedSpecialty &&
      /(?:\b(?:need|send|dispatch|call|require|assign|request|summon|get|bring|want|alert|notify)\b.*\b(?:electrician|welder|fabricator|hydraulic|inspector|mechanic|technician|engineer|specialist)\b|\b(?:electrician|welder|fabricator|hydraulics\s+specialist|quality\s+inspector|mechanical\s+technician)\b.*\b(?:needed|required|to\s+(?:M-\d+|machine\s*\d+))\b)/i.test(lower)
  );

  const failedMachines = isFailurePhrase && !isRestorePhrase ? refList : [];
  const requiredSpecialty = (failedMachines.length || isRoleRequest)
    ? (detectedSpecialty || 'Mechanical Technician')
    : null;

  return {
    failedMachines,
    restoredMachines: isRestorePhrase ? refList : [],
    requestedMachines: refList,
    isFailurePhrase,
    isRestorePhrase,
    isRoleRequest: Boolean(isRoleRequest || failedMachines.length > 0),
    requiredSpecialty,
    targetRoleKey: requiredSpecialty ? normalizeRoleKey(requiredSpecialty) : null,
  };
}

function deterministicParseTechnicianQuery(query, nextMachineNumber, defaultSector = null) {
  const q = String(query || '').trim();
  const lower = q.toLowerCase();
  const statusEvents = extractMachineStatusEvents(q);

  let newMachinesCount = 0;
  const countMatchBefore = lower.match(/(?:add|added|install(?:ed)?|commission(?:ed)?|new|deploy(?:ed)?)\s+(\d+)\s*(?:new\s+)?(?:machine|unit|cnc|press|lathe|welder)/);
  const countMatchInline = lower.match(/\b(\d+)\s+(?:new\s+)?(?:machine|unit|cnc|press|lathe|welder)s?(?:\s+(?:added|installed|commissioned|deployed))?\b/);
  if (!statusEvents.isFailurePhrase && !statusEvents.isRestorePhrase) {
    if (countMatchBefore) {
      newMachinesCount = Math.min(5, Math.max(1, Number(countMatchBefore[1])));
    } else if (countMatchInline && /(?:add|added|new|install|commission|deploy)/i.test(lower)) {
      newMachinesCount = Math.min(5, Math.max(1, Number(countMatchInline[1])));
    } else if (/(?:new machine|add machine|added machine|machine added|commission(?:ed)?\s+(?:a|an)\s+|installed\s+(?:a|an)\s+)/i.test(lower)) {
      newMachinesCount = 1;
    }
  }

  let sector = defaultSector || 'Sector A — Fabrication';
  if (/sector\s*b|precision|cnc|lathe/i.test(lower)) sector = 'Sector B — Precision CNC';
  else if (/sector\s*c|assembly|qa|testing/i.test(lower)) sector = 'Sector C — Assembly & QA';
  else if (/sector\s*a|fabricat|press|weld/i.test(lower)) sector = 'Sector A — Fabrication';

  let processType = 'CNC-5Axis';
  if (/press|stamp|forge/i.test(lower)) processType = 'Press-Form';
  else if (/weld|laser|plasma/i.test(lower)) processType = 'Weld-Frame';
  else if (/assembly|qa|torque|rivet/i.test(lower)) processType = 'Assembly-QA';

  let demandDeltaUnits = 0;
  let demandIncreasePct = 0;
  const pctMatch = lower.match(/(\d+(?:\.\d+)?)\s*%/);
  const unitMatch = lower.match(/(?:demand|order|enterprise|volume|load)[^0-9%+-]*([+-]?\d+)\s*(?:units|u\b|pcs|batches)/);
  if (pctMatch && /(?:demand|enterprise|order|surge|increas|tomorrow|tommrrow)/i.test(lower)) {
    demandIncreasePct = Math.min(100, Math.max(1, Number(pctMatch[1])));
  } else if (unitMatch && /(?:increas|surge|up|rise|boost|grow|extra|add)/i.test(lower)) {
    demandDeltaUnits = Math.min(400, Math.max(15, Math.abs(Number(unitMatch[1]))));
  } else {
    const looseUnit = lower.match(/(?:\+|by\s+)(\d+)\s*(?:units|u\b)/);
    if (looseUnit && /(?:demand|order|enterprise|increas)/i.test(lower)) {
      demandDeltaUnits = Math.min(400, Math.max(15, Number(looseUnit[1])));
    } else if (/(?:demand\s*(?:increas|incread)|surge|high\s*demand|enterprise\s*demand|ramp\s*up)/i.test(lower)) {
      demandIncreasePct = 10;
    }
  }

  const orderMatch = q.match(/\b(ORD-\d+)\b/i);
  const targetOrderId = orderMatch ? orderMatch[1].toUpperCase() : 'ORD-4082';

  const notifyOffShift =
    newMachinesCount > 0 ||
    demandDeltaUnits > 0 ||
    demandIncreasePct > 0 ||
    /(?:extra worker|off-?shift|other shift|night shift|additional crew|more staff|worker)/i.test(lower);

  const requiredSkills = [];
  if (/fabricator|weld|press/i.test(lower)) requiredSkills.push('Fabricator');
  if (/cnc|lathe|mill|machinist/i.test(lower)) requiredSkills.push('CNC Operator');
  if (/electrician|power|wiring/i.test(lower)) requiredSkills.push('Electrician');
  if (/qa|quality|inspect/i.test(lower)) requiredSkills.push('QA Inspector');
  if (/maint|repair|bearing|spindle/i.test(lower)) requiredSkills.push('Maintenance Tech');
  if (!requiredSkills.length) requiredSkills.push('CNC Operator', 'Fabricator');

  const summaryParts = [];
  if (statusEvents.failedMachines.length) {
    summaryParts.push(`Marked Machine(s) ${statusEvents.failedMachines.join(', ')} Offline / Maintenance Required & escalated to Manager`);
  }
  if (statusEvents.restoredMachines.length) {
    summaryParts.push(`Restored Machine(s) ${statusEvents.restoredMachines.join(', ')} back Online`);
  }
  if (newMachinesCount > 0) {
    summaryParts.push(`${newMachinesCount} new machine(s) (#${nextMachineNumber}+)`);
  }
  if (demandIncreasePct > 0) {
    summaryParts.push(`demand +${demandIncreasePct}% across plant orders`);
  } else if (demandDeltaUnits > 0) {
    summaryParts.push(`demand +${demandDeltaUnits}u on ${targetOrderId}`);
  }
  if (notifyOffShift && !statusEvents.failedMachines.length) {
    summaryParts.push('reallocated work assignments & notified extra workers');
  }

  return {
    isAiGenerated: false,
    provider: 'Deterministic Operations NLP Fallback',
    newMachinesCount,
    newMachineName: `Adaptive Unit #${nextMachineNumber}`,
    failedMachines: statusEvents.failedMachines,
    restoredMachines: statusEvents.restoredMachines,
    requestedMachines: statusEvents.requestedMachines,
    isRoleRequest: statusEvents.isRoleRequest,
    sector,
    processType,
    capacityUnits: 100,
    demandDeltaUnits,
    demandIncreaseUnits: demandDeltaUnits,
    demandIncreasePct,
    targetOrderId,
    notifyOffShift,
    requiredSkills,
    requiredSpecialty: statusEvents.requiredSpecialty,
    targetRoleKey: statusEvents.targetRoleKey,
    aiActionSummary: summaryParts.length
      ? `Parsed updates: ${summaryParts.join(', ')}.`
      : statusEvents.requiredSpecialty
        ? `Dispatched role-based alert to ${statusEvents.requiredSpecialty} (${statusEvents.targetRoleKey}).`
        : `Logged operational update: "${q}".`,
    managerBrief: `Operations chat update: ${q}`,
    workerBrief: statusEvents.failedMachines.length
      ? `Machine ${statusEvents.failedMachines.join(', ')} placed Offline / Maintenance Required; Manager escalated.`
      : `Work assignments, machine roster, and shift schedule updated automatically.`,
  };
}

async function analyzeTechnicianQueryWithAi({ query, state, nextMachineNumber, senderRole = 'worker', senderSector = null }) {
  const statusEvents = extractMachineStatusEvents(query);
  const systemPrompt = [
    'You are FactoryGuard AI Operations Coordinator for AI Inventory (Manager, Supervisor, and Technician automation).',
    `Analyze this ${senderRole} message/command and extract structured factory updates grounded in the provided factory snapshot.`,
    'Rules:',
    `- Next sequential machine number MUST start at ${nextMachineNumber} (if existing fleet is 1-20, new machine is 21, then 22, etc.).`,
    '- If message reports a machine breakdown / failure / not working / offline / maintenance (e.g. "Machine 16 is not working"), list affected machine IDs/numbers in failedMachines (e.g. ["16"]) and keep newMachinesCount = 0.',
    '- If message reports adding/commissioning new machine(s) (e.g. "1 new machine added"), set newMachinesCount (int >= 1).',
    `- If message mentions percentage demand increase (e.g. "demand increased in 10% tomorrow"), set demandIncreasePct (e.g. 10) and demandIncreaseUnits = 0. Otherwise if fixed units are given (e.g. "+85 units"), set demandIncreaseUnits and demandIncreasePct = 0.`,
    '- Set notifyOffShift = true whenever new machines or demand growth require rebalancing work assignments and alerting extra workers.',
    `- If no sector is specified and senderSector="${senderSector || ''}" is provided, prefer that sector.`,
    '- Return ONLY valid JSON with exact keys:',
    '  newMachinesCount (int 0..5), failedMachines (string[]), restoredMachines (string[]), requiredSpecialty (Fabricator|Electrician|Mechanical Technician|Hydraulics Specialist|Welder|Quality Inspector|null), newMachineName (string), sector (string), processType (CNC-5Axis|Press-Form|Weld-Frame|Assembly-QA), capacityUnits (int), demandIncreaseUnits (int), demandIncreasePct (number), targetOrderId (string), notifyOffShift (boolean), requiredSkills (string[]), aiActionSummary (string), managerBrief (string), workerBrief (string).',
  ].join('\n');

  const snapshot = {
    query,
    senderRole,
    senderSector,
    activeShift: state.activeShift || 'Day',
    currentMachineCount: (state.machines || []).length,
    nextMachineNumber,
    sectors: (state.sectors || []).map((s) => s.name),
    machines: (state.machines || []).map((m) => ({ machineNumber: m.machineNumber, id: m.id, status: m.operationalStatus })),
    orders: (state.liveDemand || []).map((d) => ({ orderId: d.orderId, customer: d.customerName, currentUnits: d.currentDemandUnits })),
  };

  const res = await callConfiguredLlmJson(systemPrompt, snapshot, false);
  if (res.ok && res.data && typeof res.data.aiActionSummary === 'string') {
    const pct = Math.max(0, Math.min(200, Number(res.data.demandIncreasePct || 0)));
    const units = Math.max(0, Math.round(Number(res.data.demandIncreaseUnits || 0)));
    const aiFailed = Array.isArray(res.data.failedMachines) ? res.data.failedMachines.map(String) : [];
    const aiRestored = Array.isArray(res.data.restoredMachines) ? res.data.restoredMachines.map(String) : [];
    const mergedFailed = [...new Set([...statusEvents.failedMachines, ...aiFailed])];
    const mergedRestored = [...new Set([...statusEvents.restoredMachines, ...aiRestored])];
    const aiSpecialty = CANONICAL_SPECIALTIES.includes(res.data.requiredSpecialty) ? res.data.requiredSpecialty : null;
    const resolvedSpecialty = (mergedFailed.length || statusEvents.isRoleRequest)
      ? (aiSpecialty || statusEvents.requiredSpecialty || 'Mechanical Technician')
      : null;
    return {
      isAiGenerated: true,
      provider: res.provider,
      newMachinesCount: mergedFailed.length ? 0 : Math.min(5, Math.max(0, Math.round(Number(res.data.newMachinesCount || 0)))),
      failedMachines: mergedFailed,
      restoredMachines: mergedRestored,
      requestedMachines: statusEvents.requestedMachines || [],
      isRoleRequest: Boolean(statusEvents.isRoleRequest || mergedFailed.length),
      requiredSpecialty: resolvedSpecialty,
      targetRoleKey: resolvedSpecialty ? normalizeRoleKey(resolvedSpecialty) : null,
      newMachineName: String(res.data.newMachineName || `Smart Production Unit #${nextMachineNumber}`),
      sector: String(res.data.sector || senderSector || 'Sector A — Fabrication'),
      processType: ['CNC-5Axis', 'Press-Form', 'Weld-Frame', 'Assembly-QA'].includes(res.data.processType)
        ? res.data.processType
        : 'CNC-5Axis',
      capacityUnits: Math.max(60, Math.min(200, Number(res.data.capacityUnits || 100))),
      demandIncreaseUnits: units,
      demandIncreasePct: pct,
      targetOrderId: String(res.data.targetOrderId || 'ORD-4082'),
      notifyOffShift: Boolean(res.data.notifyOffShift),
      requiredSkills: Array.isArray(res.data.requiredSkills) && res.data.requiredSkills.length ? res.data.requiredSkills : ['CNC Operator', 'Fabricator'],
      aiActionSummary: res.data.aiActionSummary,
      managerBrief: String(res.data.managerBrief || res.data.aiActionSummary),
      workerBrief: String(res.data.workerBrief || 'Report to updated machine assignment; check shift instructions.'),
    };
  }

  return deterministicParseTechnicianQuery(query, nextMachineNumber, senderSector);
}

async function fetchAiLiveDemandRate(state) {
  const priorityOrders = (state.liveDemand || []).filter((d) => /ORD-4082|ORD-1001|apex|powertrain/i.test(`${d.orderId} ${d.customerName || ''}`));
  const totalPriorityUnits = priorityOrders.reduce((s, d) => s + Number(d.currentDemandUnits || 0), 0);
  const allDemandUnits = (state.liveDemand || []).reduce((s, d) => s + Number(d.currentDemandUnits || 0), 0);
  const onlineMachines = (state.machines || []).filter((m) => m.operationalStatus === 'Online').length;
  const baselineRate = Math.max(20, Math.round(totalPriorityUnits / 4));
  const activeWorkers = (state.workers || []).filter((w) => w.shift === (state.activeShift || 'Day') && w.availability !== 'Unavailable').length;

  const systemPrompt = [
    'You are the Live Demand Telemetry & Plant Throughput API Analyzer for AI Inventory.',
    'Compute an operational live hourly demand rate assessment strictly grounded in the provided JSON plant metrics.',
    'Never invent external stock prices; analyze current order volume, machine online ratio, and worker shift capacity.',
    'Return ONLY valid JSON with keys: currentDemandRateUnitsPerHr (number), signal (string), supplyReadinessNote (string).',
  ].join('\n');

  const computedFallbackRate = Math.max(24, Math.round((totalPriorityUnits / 3.2) * (1 + Math.max(0, (onlineMachines - 18) * 0.02))));
  const res = await callConfiguredLlmJson(systemPrompt, {
    priorityOrders,
    totalPriorityUnits,
    allDemandUnits,
    onlineMachines,
    totalMachines: (state.machines || []).length,
    activeWorkers,
  }, false);

  const rate =
    res.ok && res.data && Number.isFinite(Number(res.data.currentDemandRateUnitsPerHr)) && Number(res.data.currentDemandRateUnitsPerHr) > 0
      ? Math.round(Number(res.data.currentDemandRateUnitsPerHr) * 10) / 10
      : computedFallbackRate;

  const surgePct = baselineRate > 0 ? Math.round(((rate - baselineRate) / baselineRate) * 1000) / 10 : 0;

  return {
    customer: 'AI Inventory Demand Feed',
    ticker: 'AI-OPS-DEMAND',
    currentDemandRateUnitsPerHr: rate,
    baselineRateUnitsPerHr: baselineRate,
    surgePct,
    activePriorityOrderUnits: totalPriorityUnits,
    forecastNextShiftUnits: Math.round(rate * 8),
    signal: res.ok && res.data?.signal ? String(res.data.signal) : surgePct > 10 ? 'Elevated Enterprise Pull Rate' : 'Nominal Enterprise Demand Flow',
    supplyReadinessNote:
      res.ok && res.data?.supplyReadinessNote
        ? String(res.data.supplyReadinessNote)
        : `Computed from ${priorityOrders.length} active Tier-1 order(s) across ${onlineMachines}/${(state.machines || []).length} online machines.`,
    apiSource: res.ok ? `Live AI Telemetry (${res.provider})` : 'Deterministic Demand Telemetry Engine',
    isAiGenerated: Boolean(res.ok),
    lastPolledAt: new Date().toISOString(),
  };
}

async function generatePredictionDashboardSummary({ metrics, rowsSample, machinesCount }) {
  const systemPrompt = [
    'You are FactoryGuard AI Predictive Analytics Engine for AI Inventory.',
    'Given validated CSV metrics and fleet capacity, synthesize a clear operational prediction briefing covering:',
    '1) Future Demand Trajectory, 2) Material Supply Increase Required, 3) Additional Workers Required (including off-shift callout), and 4) Machines/Systems at Risk of Failure.',
    'STRICT RULE: Use ONLY provided counts/metrics; never invent sensor readings or probabilities.',
    'Return ONLY valid JSON with keys: executiveForecast (string), demandAction (string), supplyAction (string), workforceAction (string), failureMitigation (string).',
  ].join('\n');

  const res = await callConfiguredLlmJson(systemPrompt, { metrics, machinesCount, rowsSample: (rowsSample || []).slice(0, 8) }, false);
  if (res.ok && res.data && typeof res.data.executiveForecast === 'string') {
    return {
      isAiGenerated: true,
      provider: res.provider,
      executiveForecast: res.data.executiveForecast,
      demandAction: String(res.data.demandAction || ''),
      supplyAction: String(res.data.supplyAction || ''),
      workforceAction: String(res.data.workforceAction || ''),
      failureMitigation: String(res.data.failureMitigation || ''),
    };
  }

  return {
    isAiGenerated: false,
    provider: 'Deterministic Quantitative Forecast Engine',
    executiveForecast: `Projected future demand of ${metrics.futureDemandUnits} units (+${metrics.demandGrowthPct}%) requires +${metrics.totalSupplyIncreaseNeeded} material supply units and ${metrics.totalExtraWorkersNeeded} additional worker(s) across ${machinesCount} machines.`,
    demandAction: `Scale capacity for top growth orders (${(metrics.demandForecasts || []).slice(0, 2).map((d) => d.orderId).join(', ') || 'active lines'}).`,
    supplyAction: `Replenish ${metrics.totalSupplyIncreaseNeeded} units (${metrics.shortfallOrdersCount} order(s) under buffer).`,
    workforceAction: `Assign ${metrics.totalExtraWorkersNeeded} worker(s); ${metrics.offShiftReserveAvailable} off-shift reserve worker(s) available for overtime callout.`,
    failureMitigation: `Prioritize preventive inspection on top ${Math.min(3, (metrics.atRiskMachines || []).length)} flagged machine(s).`,
  };
}

module.exports = {
  CANONICAL_SPECIALTIES,
  normalizeRoleKey,
  detectRequiredSpecialty,
  generateExplanation,
  generateAutonomousDecisionNote,
  buildRuleBasedExplanation,
  analyzeTechnicianQueryWithAi,
  fetchAiLiveDemandRate,
  generatePredictionDashboardSummary,
};
