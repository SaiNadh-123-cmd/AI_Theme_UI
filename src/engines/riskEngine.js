/**
 * Deterministic Operational Risk Detection, Prioritization, Dependency Graph,
 * Production Recovery Feasibility, Customer Prediction, and Business Impact Engine.
 *
 * Weights (fixed prioritization formula):
 *   Risk Score = (Severity * 0.35) + (Evidence * 0.25) + (Impact * 0.25) + (Urgency * 0.15)
 * NOTE: Risk Score is an operational triage priority (0..100), not a statistical failure probability.
 * Missing required data marks the relevant risk category "Unavailable" (never auto-zero).
 */

const DEFAULT_THRESHOLDS = {
  tempWarningC: 78,
  tempCriticalC: 88,
  vibWarningMmS: 3.2,
  vibCriticalMmS: 4.5,
  defectWarnPct: 2.5,
  defectCriticalPct: 5.0,
  deliveryTightHours: 6.0,
  criticalCutoff: 75,
  highCutoff: 55,
  mediumCutoff: 35,
  lowCutoff: 15,
  escalationAutoSuggestMinutes: 30,
  isDemoThresholdLabel: 'Configurable Example Limits (Not Certified Industrial Safety Limits)',
};

function clamp(v, min = 0, max = 100) {
  return Math.max(min, Math.min(max, Math.round(v * 10) / 10));
}

function classifyScore(score, thresholds) {
  if (score === null || score === undefined) return 'Unavailable';
  if (score >= thresholds.criticalCutoff) return 'Critical';
  if (score >= thresholds.highCutoff) return 'High';
  if (score >= thresholds.mediumCutoff) return 'Medium';
  if (score >= thresholds.lowCutoff) return 'Low';
  return 'Nominal';
}

function computePriorityScore({ severity, evidence, impact, urgency }) {
  if ([severity, evidence, impact, urgency].some((v) => v === null || v === undefined)) {
    return null;
  }
  const s = clamp(severity);
  const e = clamp(evidence);
  const i = clamp(impact);
  const u = clamp(urgency);
  const score = clamp(s * 0.35 + e * 0.25 + i * 0.25 + u * 0.15);
  return {
    score,
    breakdown: {
      severity: { value: s, weight: 0.35, weighted: Math.round(s * 0.35 * 10) / 10 },
      evidence: { value: e, weight: 0.25, weighted: Math.round(e * 0.25 * 10) / 10 },
      impact: { value: i, weight: 0.25, weighted: Math.round(i * 0.25 * 10) / 10 },
      urgency: { value: u, weight: 0.15, weighted: Math.round(u * 0.15 * 10) / 10 },
    },
  };
}

function evaluateRisks({ records, machines, orders, customers, workers, thresholds, referenceTimeIso, scenarioTag }) {
  const th = { ...DEFAULT_THRESHOLDS, ...(thresholds || {}) };
  const refMs = Date.parse(referenceTimeIso || '2026-12-15T12:00:00+05:30');
  const sorted = [...(records || [])].sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));

  const machineMap = new Map((machines || []).map((m) => [m.id, m]));
  const orderMap = new Map((orders || []).map((o) => [o.orderId, o]));
  const customerMap = new Map((customers || []).map((c) => [c.customerId, c]));

  // Group readings by machine and by order
  const readingsByMachine = new Map();
  const readingsByOrder = new Map();

  for (const rec of sorted) {
    if (rec.machine) {
      if (!readingsByMachine.has(rec.machine)) readingsByMachine.set(rec.machine, []);
      readingsByMachine.get(rec.machine).push(rec);
    }
    if (rec.orderId) {
      if (!readingsByOrder.has(rec.orderId)) readingsByOrder.set(rec.orderId, []);
      readingsByOrder.get(rec.orderId).push(rec);
    }
  }

  const risks = [];
  const machineAssessments = [];

  // A. Machine Risk Evaluation
  const allMachineIds = new Set([...machineMap.keys(), ...readingsByMachine.keys()]);
  for (const machineId of allMachineIds) {
    const meta = machineMap.get(machineId) || { id: machineId, name: machineId, sector: 'Unassigned', known: false };
    const hist = readingsByMachine.get(machineId) || [];
    const latest = hist[hist.length - 1] || null;
    const prev = hist.length >= 2 ? hist[hist.length - 2] : null;

    if (!latest || (latest.tempC === null && latest.vibMmS === null)) {
      machineAssessments.push({
        machineId,
        sector: meta.sector,
        status: 'Unavailable',
        tempC: latest ? latest.tempC : null,
        vibMmS: latest ? latest.vibMmS : null,
        missingFields: [
          !latest ? 'No telemetry records' : null,
          latest && latest.tempC === null ? 'Temperature missing' : null,
          latest && latest.vibMmS === null ? 'Vibration missing' : null,
        ].filter(Boolean),
      });

      risks.push({
        riskId: `RSK-MCH-${machineId}`,
        category: 'Machine',
        targetId: machineId,
        orderId: latest ? latest.orderId : null,
        sector: meta.sector,
        status: 'Unavailable',
        score: null,
        breakdown: null,
        title: `Machine ${machineId} sensor telemetry incomplete`,
        summary: 'Required temperature or vibration reading is missing; risk cannot be verified as nominal.',
        evidence: ['Missing sensor reading(s) explicitly preserved without zero-substitution.'],
        isSimulated: Boolean(scenarioTag),
        note: 'Sensor absence does not imply healthy operation.',
      });
      continue;
    }

    const temp = latest.tempC;
    const vib = latest.vibMmS;
    const tempBreachCrit = temp !== null && temp >= th.tempCriticalC;
    const tempBreachWarn = temp !== null && temp >= th.tempWarningC;
    const vibBreachCrit = vib !== null && vib >= th.vibCriticalMmS;
    const vibBreachWarn = vib !== null && vib >= th.vibWarningMmS;
    const extremeSensor = (temp !== null && (temp < 0 || temp > 180)) || (vib !== null && (vib < 0 || vib > 15));

    const tempDelta = prev && prev.tempC !== null && temp !== null ? Math.round((temp - prev.tempC) * 10) / 10 : 0;
    const vibDelta = prev && prev.vibMmS !== null && vib !== null ? Math.round((vib - prev.vibMmS) * 100) / 100 : 0;
    const repeatedAbnormal = hist.filter(
      (r) => (r.tempC !== null && r.tempC >= th.tempWarningC) || (r.vibMmS !== null && r.vibMmS >= th.vibWarningMmS)
    ).length;

    let severity = 10;
    if (extremeSensor) severity = 95;
    else if (tempBreachCrit || vibBreachCrit) severity = 88;
    else if (tempBreachWarn && vibBreachWarn) severity = 74;
    else if (tempBreachWarn || vibBreachWarn) severity = 58;
    else if (tempDelta > 6 || vibDelta > 0.8) severity = 42;

    const evidenceStrength =
      temp === null || vib === null
        ? 45
        : Math.min(100, 55 + repeatedAbnormal * 12 + (Math.abs(tempDelta) > 4 || Math.abs(vibDelta) > 0.6 ? 15 : 0));
    const linkedOrdersCount = new Set(hist.map((h) => h.orderId).filter(Boolean)).size;
    const impact = Math.min(100, 25 + linkedOrdersCount * 22 + (meta.criticality === 'High' ? 20 : 0));
    const urgency = tempBreachCrit || vibBreachCrit || extremeSensor ? 90 : tempBreachWarn || vibBreachWarn ? 65 : 20;

    const prio = computePriorityScore({
      severity,
      evidence: evidenceStrength,
      impact,
      urgency,
    });
    const status = temp === null || vib === null ? 'Unavailable' : classifyScore(prio.score, th);
    const finalScore = status === 'Unavailable' ? null : prio.score;
    const finalBreakdown = status === 'Unavailable' ? null : prio.breakdown;

    const evidenceList = [];
    if (temp !== null) evidenceList.push(`Temperature: ${temp}°C (warn ${th.tempWarningC}°C, crit ${th.tempCriticalC}°C, delta ${tempDelta >= 0 ? '+' : ''}${tempDelta}°C)`);
    else evidenceList.push('Temperature: MISSING');
    if (vib !== null) evidenceList.push(`Vibration: ${vib} mm/s (warn ${th.vibWarningMmS} mm/s, crit ${th.vibCriticalMmS} mm/s, delta ${vibDelta >= 0 ? '+' : ''}${vibDelta})`);
    else evidenceList.push('Vibration: MISSING');
    if (repeatedAbnormal > 1) evidenceList.push(`Repeated above-threshold readings observed (${repeatedAbnormal} samples)`);
    if (extremeSensor) evidenceList.push('Extreme/out-of-range sensor reading flagged — verify sensor calibration & physical inspection');

    machineAssessments.push({
      machineId,
      sector: meta.sector,
      status,
      score: finalScore,
      tempC: temp,
      vibMmS: vib,
      tempDelta,
      vibDelta,
      repeatedAbnormal,
      timestamp: latest.timestamp,
      missingFields: [
        temp === null ? 'Temp (°C)' : null,
        vib === null ? 'Vib (mm/s)' : null,
      ].filter(Boolean),
    });

    if (status !== 'Nominal') {
      risks.push({
        riskId: `RSK-MCH-${machineId}`,
        category: 'Machine',
        targetId: machineId,
        orderId: latest.orderId || null,
        sector: meta.sector,
        status,
        score: finalScore,
        breakdown: finalBreakdown,
        title: `Machine ${machineId} abnormal sensor profile (${status})`,
        summary: status === 'Unavailable'
          ? `Incomplete sensor telemetry on ${machineId}; missing reading(s) prevent verification.`
          : `Observed thermal/vibration excursion on ${machineId}. Inspection required; sensor telemetry alone does not confirm root mechanical failure.`,
        evidence: evidenceList,
        isSimulated: Boolean(scenarioTag),
      });
    }
  }

  // B, C, D, E. Per-Order Material, Quality, Workforce, and Delivery Risks
  const orderAssessments = [];
  const allOrderIds = new Set([...orderMap.keys(), ...readingsByOrder.keys()]);

  for (const orderId of allOrderIds) {
    const meta = orderMap.get(orderId) || {
      orderId,
      customerId: null,
      sector: 'Unassigned',
      machineId: null,
      productName: 'Industrial Component Batch',
      unitValueUsd: 420,
    };
    const hist = readingsByOrder.get(orderId) || [];
    const latest = hist[hist.length - 1] || null;
    const machineId = (latest && latest.machine) || meta.machineId;
    const machineMeta = machineMap.get(machineId) || {};
    const sector = meta.sector !== 'Unassigned' ? meta.sector : machineMeta.sector || 'Sector A — Fabrication';
    const customer = meta.customerId ? customerMap.get(meta.customerId) : null;

    const outActual = latest ? latest.outputActual : meta.completedQty ?? null;
    const outPlan = latest ? latest.outputPlan : meta.plannedQty ?? null;
    const completionPct =
      outActual !== null && outPlan !== null && outPlan > 0
        ? Math.min(100, Math.round((outActual / outPlan) * 1000) / 10)
        : null;
    const remainingQty = outActual !== null && outPlan !== null ? Math.max(0, outPlan - outActual) : null;

    // B. Material Risk: Material Shortfall = max(0, Required - Available)
    const matAvail = latest ? latest.matAvail : meta.matAvail ?? null;
    const matReq = latest ? latest.matReq : meta.matReq ?? null;
    if (matAvail === null || matReq === null || matReq === 0) {
      risks.push({
        riskId: `RSK-MAT-${orderId}`,
        category: 'Material',
        targetId: orderId,
        orderId,
        sector,
        status: 'Unavailable',
        score: null,
        breakdown: null,
        title: `${orderId} material availability unavailable`,
        summary: 'Required or available material quantity is missing or zero-denominator; shortfall cannot be assumed zero.',
        evidence: ['Material telemetry incomplete. No supplier lead times fabricated.'],
        isSimulated: Boolean(scenarioTag),
      });
    } else {
      const matShortfall = Math.max(0, matReq - matAvail);
      if (matShortfall > 0) {
        const shortfallPct = (matShortfall / matReq) * 100;
        const prio = computePriorityScore({
          severity: Math.min(100, 35 + shortfallPct * 1.1),
          evidence: 90,
          impact: Math.min(100, 40 + shortfallPct * 0.9),
          urgency: remainingQty !== null && matAvail < remainingQty ? 85 : 55,
        });
        const status = classifyScore(prio.score, th);
        risks.push({
          riskId: `RSK-MAT-${orderId}`,
          category: 'Material',
          targetId: orderId,
          orderId,
          sector,
          status,
          score: prio.score,
          breakdown: prio.breakdown,
          title: `Material shortfall on ${orderId}: ${matShortfall} units short`,
          summary: `Available (${matAvail}) < Required (${matReq}). Shortfall = ${matShortfall} units (${Math.round(shortfallPct)}%). Supplier replenishment dates are not assumed.`,
          evidence: [`Material Shortfall = max(0, ${matReq} - ${matAvail}) = ${matShortfall} units`],
          isSimulated: Boolean(scenarioTag),
        });
      }
    }

    // C. Quality Risk: Defect Rate = Defects / Actual Output * 100
    const defects = latest ? latest.defects : meta.defects ?? null;
    let defectRatePct = null;
    if (defects === null || outActual === null || outActual === 0) {
      if (defects !== null && defects > 0 && outActual === 0) {
        const prio = computePriorityScore({ severity: 85, evidence: 85, impact: 75, urgency: 80 });
        risks.push({
          riskId: `RSK-QLT-${orderId}`,
          category: 'Quality',
          targetId: orderId,
          orderId,
          sector,
          status: classifyScore(prio.score, th),
          score: prio.score,
          breakdown: prio.breakdown,
          title: `Quality anomaly on ${orderId}: ${defects} defects with 0 output`,
          summary: 'Defects recorded while actual output is zero; requires immediate QA audit.',
          evidence: [`Defects = ${defects}, Actual Output = 0 (rate division avoided)`],
          isSimulated: Boolean(scenarioTag),
        });
      } else {
        risks.push({
          riskId: `RSK-QLT-${orderId}`,
          category: 'Quality',
          targetId: orderId,
          orderId,
          sector,
          status: 'Unavailable',
          score: null,
          breakdown: null,
          title: `${orderId} quality defect rate unavailable`,
          summary: 'Actual output or defect inspection count is unavailable or zero.',
          evidence: ['Cannot compute defect percentage safely without non-zero inspected output.'],
          isSimulated: Boolean(scenarioTag),
        });
      }
    } else {
      defectRatePct = Math.round((defects / outActual) * 10000) / 100;
      const defectsExceed = defects > outActual;
      if (defectsExceed || defectRatePct >= th.defectWarnPct) {
        const severity = defectsExceed ? 96 : defectRatePct >= th.defectCriticalPct ? 86 : 62;
        const prio = computePriorityScore({
          severity,
          evidence: 92,
          impact: Math.min(100, 35 + defectRatePct * 5),
          urgency: defectsExceed || defectRatePct >= th.defectCriticalPct ? 85 : 55,
        });
        risks.push({
          riskId: `RSK-QLT-${orderId}`,
          category: 'Quality',
          targetId: orderId,
          orderId,
          sector,
          status: classifyScore(prio.score, th),
          score: prio.score,
          breakdown: prio.breakdown,
          title: defectsExceed
            ? `Quality data anomaly on ${orderId}: defects (${defects}) > output (${outActual})`
            : `Elevated defect rate on ${orderId}: ${defectRatePct}% (${defects}/${outActual})`,
          summary: defectsExceed
            ? 'Defect count exceeds reported output; flagged for immediate inspection.'
            : `Defect rate ${defectRatePct}% exceeds warning threshold (${th.defectWarnPct}%).`,
          evidence: [`Defect Rate = (${defects} / ${outActual}) * 100 = ${defectRatePct}%`],
          isSimulated: Boolean(scenarioTag),
        });
      }
    }

    // D. Workforce Risk: Workforce Shortfall = max(0, Required - Available)
    const wAvail = latest ? latest.workersAvail : meta.workersAvail ?? null;
    const wReq = latest ? latest.workersReq : meta.workersReq ?? null;
    if (wAvail === null || wReq === null || wReq === 0) {
      risks.push({
        riskId: `RSK-WRK-${orderId}`,
        category: 'Workforce',
        targetId: orderId,
        orderId,
        sector,
        status: 'Unavailable',
        score: null,
        breakdown: null,
        title: `${orderId} workforce staffing data unavailable`,
        summary: 'Required or available qualified worker count is missing.',
        evidence: ['Staffing coverage cannot be verified.'],
        isSimulated: Boolean(scenarioTag),
      });
    } else {
      const wShortfall = Math.max(0, wReq - wAvail);
      if (wShortfall > 0) {
        const shortPct = (wShortfall / wReq) * 100;
        const prio = computePriorityScore({
          severity: Math.min(100, 40 + shortPct * 0.9),
          evidence: 90,
          impact: Math.min(100, 35 + wShortfall * 20),
          urgency: wAvail === 0 ? 92 : 70,
        });
        risks.push({
          riskId: `RSK-WRK-${orderId}`,
          category: 'Workforce',
          targetId: orderId,
          orderId,
          sector,
          status: classifyScore(prio.score, th),
          score: prio.score,
          breakdown: prio.breakdown,
          title: `Workforce shortage on ${orderId}: ${wShortfall} worker(s) missing (${wAvail}/${wReq})`,
          summary: `Workforce Shortfall = max(0, ${wReq} - ${wAvail}) = ${wShortfall}. Skill-matched staffing request recommended.`,
          evidence: [`Qualified Staffing: ${wAvail} available vs ${wReq} required in ${sector}`],
          isSimulated: Boolean(scenarioTag),
        });
      }
    }

    // E. Delivery Risk
    const deadlineMs = latest ? latest.deadlineMs : meta.deadlineMs ?? (meta.deadline ? Date.parse(meta.deadline) : null);
    let hoursRemaining = null;
    let deliveryStatus = 'Nominal';
    let deliveryScore = 10;

    if (!deadlineMs || !Number.isFinite(deadlineMs) || remainingQty === null || outPlan === null || outPlan === 0) {
      deliveryStatus = 'Unavailable';
      deliveryScore = null;
      risks.push({
        riskId: `RSK-DLV-${orderId}`,
        category: 'Delivery',
        targetId: orderId,
        orderId,
        sector,
        status: 'Unavailable',
        score: null,
        breakdown: null,
        title: `${orderId} delivery feasibility unavailable`,
        summary: 'Missing valid deadline or production plan/output figures; delivery feasibility cannot be calculated.',
        evidence: ['Explicitly marked Unavailable instead of estimating without data.'],
        isSimulated: Boolean(scenarioTag),
      });
    } else {
      hoursRemaining = Math.round(((deadlineMs - refMs) / 3600000) * 10) / 10;
      const machineRiskForOrder = machineAssessments.find((m) => m.machineId === machineId);
      const hasLinkedMachineIssue = machineRiskForOrder && ['Critical', 'High'].includes(machineRiskForOrder.status);
      const hasMatIssue = matAvail !== null && matReq !== null && matAvail < matReq;
      const hasWorkforceIssue = wAvail !== null && wReq !== null && wAvail < wReq;

      if (remainingQty > 0 && (hoursRemaining <= 0 || hoursRemaining <= th.deliveryTightHours || hasLinkedMachineIssue || hasMatIssue || hasWorkforceIssue)) {
        const urgency = hoursRemaining <= 0 ? 98 : hoursRemaining <= th.deliveryTightHours ? 86 : 60;
        const severity =
          hoursRemaining <= 0
            ? 92
            : (hasLinkedMachineIssue ? 28 : 0) + (hasMatIssue ? 25 : 0) + (hasWorkforceIssue ? 22 : 0) + (completionPct < 60 ? 20 : 10);
        const impact = Math.min(100, 35 + (remainingQty / Math.max(1, outPlan)) * 55 + (customer && customer.slaPriority === 'Tier-1' ? 18 : 0));
        const evidence = 82;
        const prio = computePriorityScore({ severity, evidence, impact, urgency });
        deliveryScore = prio.score;
        deliveryStatus = classifyScore(prio.score, th);
        if (deliveryStatus !== 'Nominal') {
          risks.push({
            riskId: `RSK-DLV-${orderId}`,
            category: 'Delivery',
            targetId: orderId,
            orderId,
            sector,
            status: deliveryStatus,
            score: prio.score,
            breakdown: prio.breakdown,
            title:
              hoursRemaining <= 0
                ? `Deadline overdue on ${orderId} (${Math.abs(hoursRemaining)}h past due, ${remainingQty} units left)`
                : `Delivery exposure on ${orderId} (${hoursRemaining}h left, ${remainingQty} units remaining)`,
            summary: `Completion ${completionPct}%. Feasibility constrained by ${[
              hoursRemaining <= th.deliveryTightHours ? 'tight deadline window' : null,
              hasLinkedMachineIssue ? `machine ${machineId} warning` : null,
              hasMatIssue ? 'material shortfall' : null,
              hasWorkforceIssue ? 'workforce shortfall' : null,
            ].filter(Boolean).join(', ') || 'current throughput'}. Estimated feasibility only — not a guaranteed completion forecast.`,
            evidence: [
              `Progress: ${outActual}/${outPlan} (${completionPct}%), Remaining: ${remainingQty} units`,
              `Time to deadline: ${hoursRemaining}h (ref: ${new Date(refMs).toISOString()})`,
            ],
            isSimulated: Boolean(scenarioTag),
          });
        }
      }
    }

    const orderRisks = risks.filter((r) => r.orderId === orderId);
    const numericScores = orderRisks.map((r) => r.score).filter((s) => s !== null);
    const maxOrderScore = numericScores.length ? Math.max(...numericScores) : 0;
    const overallStatus =
      orderRisks.some((r) => r.status === 'Unavailable') && numericScores.length === 0
        ? 'Unavailable'
        : classifyScore(maxOrderScore, th);

    orderAssessments.push({
      orderId,
      productName: meta.productName || 'Precision Assembly Batch',
      customerId: meta.customerId || null,
      customerName: customer ? customer.companyName : 'Internal Inventory Stock',
      customerTier: customer ? customer.tier : 'Standard',
      sector,
      machineId,
      actualQty: outActual,
      plannedQty: outPlan,
      completionPct,
      remainingQty,
      defects,
      defectRatePct,
      matAvail,
      matReq,
      matShortfall: matAvail !== null && matReq !== null ? Math.max(0, matReq - matAvail) : null,
      workersAvail: wAvail,
      workersReq: wReq,
      workersShortfall: wAvail !== null && wReq !== null ? Math.max(0, wReq - wAvail) : null,
      deadline: latest ? latest.deadline : meta.deadline || null,
      hoursRemaining,
      overallStatus,
      maxRiskScore: maxOrderScore,
      linkedRiskCount: orderRisks.length,
      estimatedValueAtRiskUsd: remainingQty !== null ? Math.round(remainingQty * (meta.unitValueUsd || 420)) : null,
    });
  }

  // Sort risks by numeric score descending (Unavailable placed after numeric high/medium or visible clearly)
  risks.sort((a, b) => {
    if (a.score === null && b.score === null) return 0;
    if (a.score === null) return 1;
    if (b.score === null) return -1;
    return b.score - a.score;
  });

  // Linked Risk & Dependency Graph (Explicitly separating Observed vs Inferred)
  const dependencyGraphs = orderAssessments.map((ord) => {
    const orderRisks = risks.filter((r) => r.orderId === ord.orderId);
    const machineRisks = risks.filter((r) => r.category === 'Machine' && r.targetId === ord.machineId);
    const combined = [...new Map([...orderRisks, ...machineRisks].map((r) => [r.riskId, r])).values()];

    return {
      orderId: ord.orderId,
      machineId: ord.machineId,
      sector: ord.sector,
      customerName: ord.customerName,
      observedLinks: [
        ord.machineId ? `Observed: ${ord.orderId} is assigned to machine ${ord.machineId} in ${ord.sector}.` : null,
        ord.matShortfall > 0 ? `Observed: Material shortfall of ${ord.matShortfall} units recorded on ${ord.orderId}.` : null,
        ord.workersShortfall > 0 ? `Observed: Workforce shortfall of ${ord.workersShortfall} worker(s) recorded on ${ord.orderId}.` : null,
        machineRisks.length > 0 ? `Observed: Machine ${ord.machineId} active alert (${machineRisks[0].status}).` : null,
      ].filter(Boolean),
      inferredConsequences: [
        machineRisks.length > 0 && ord.remainingQty > 0
          ? `Inferred (not proven causal): If ${ord.machineId} stops for inspection, ${ord.remainingQty} remaining units on ${ord.orderId} may slip past deadline.`
          : null,
        ord.matShortfall > 0 && ord.workersShortfall > 0
          ? 'Inferred compound constraint: Resolving only staffing will not unblock full completion while material shortfall remains.'
          : null,
      ].filter(Boolean),
      riskNodes: combined.map((r) => ({
        riskId: r.riskId,
        category: r.category,
        status: r.status,
        score: r.score,
        title: r.title,
      })),
    };
  });

  // Customer Analytics & Disruption Prediction
  const customerAnalytics = (customers || []).map((c) => {
    const cOrders = orderAssessments.filter((o) => o.customerId === c.customerId);
    const highestRisk = cOrders.length ? Math.max(...cOrders.map((o) => o.maxRiskScore || 0)) : 0;
    const totalUnitsRemaining = cOrders.reduce((sum, o) => sum + (o.remainingQty || 0), 0);
    const totalAtRiskUsd = cOrders.reduce((sum, o) => sum + (o.maxRiskScore >= 55 && o.estimatedValueAtRiskUsd ? o.estimatedValueAtRiskUsd : 0), 0);
    // Transparent deterministic exposure index (labelled clearly as analytical prediction, not guaranteed outcome)
    const disruptionExposurePct = cOrders.length
      ? Math.min(99, Math.round((highestRisk * 0.65 + (100 - c.historicalOnTimePct) * 0.35) * 10) / 10)
      : null;

    return {
      ...c,
      activeOrders: cOrders.map((o) => o.orderId),
      highestRiskScore: highestRisk,
      riskTier: cOrders.length ? classifyScore(highestRisk, th) : 'Unavailable',
      totalUnitsRemaining,
      estimatedValueAtRiskUsd: totalAtRiskUsd,
      predictedDelayLikelihoodPct: disruptionExposurePct,
      predictionNote: 'Analytical risk exposure score derived from active order risk + historical on-time SLA.',
    };
  });

  return {
    thresholds: th,
    referenceTimeIso: new Date(refMs).toISOString(),
    risks,
    machineAssessments,
    orderAssessments,
    dependencyGraphs,
    customerAnalytics,
  };
}

/**
 * Generates feasible Production Recovery Plan for a selected production order.
 * Validates machine compatibility, capacity, availability, and tooling before proposing alternative machines.
 */
function buildRecoveryPlan({ orderId, evaluation, machines, workers }) {
  const order = evaluation.orderAssessments.find((o) => o.orderId === orderId) || evaluation.orderAssessments[0];
  if (!order) return null;

  const orderRisks = evaluation.risks.filter((r) => r.orderId === order.orderId);
  const machineRisks = evaluation.risks.filter((r) => r.category === 'Machine' && r.targetId === order.machineId);
  const currentMachine = (machines || []).find((m) => m.id === order.machineId);

  const recommendedActions = [];

  if (machineRisks.length > 0) {
    recommendedActions.push({
      code: 'ACT-INSPECT-MACHINE',
      title: `Inspect ${order.machineId} thermal & vibration assembly`,
      ownerRole: 'Maintenance Team',
      feasible: true,
      expectedEffect: 'Establishes mechanical root cause before unplanned stoppage; prevents unverified PLC changes.',
    });
    recommendedActions.push({
      code: 'ACT-CHECK-SPARES',
      title: `Verify spare-part & bearing inventory for ${order.machineId}`,
      ownerRole: 'Maintenance Team',
      feasible: true,
      expectedEffect: 'Reduces repair wait time if component replacement is needed.',
    });
  }

  // Evaluate alternative machines ONLY with real compatibility, capacity, availability, and tooling checks
  const machineChecks = (machines || [])
    .filter((m) => m.id !== order.machineId)
    .map((candidate) => {
      const candidateRisk = evaluation.machineAssessments.find((a) => a.machineId === candidate.id);
      const compatibleProcess = currentMachine ? candidate.processType === currentMachine.processType : false;
      const toolingMatch = currentMachine ? (candidate.tooling || []).some((t) => (currentMachine.tooling || []).includes(t)) : false;
      const hasCapacity = (candidate.freeCapacityUnits || 0) >= (order.remainingQty || 0);
      const healthy = candidate.operationalStatus === 'Online' && (!candidateRisk || ['Nominal', 'Low'].includes(candidateRisk.status));
      const feasible = Boolean(compatibleProcess && toolingMatch && hasCapacity && healthy);
      return {
        machineId: candidate.id,
        sector: candidate.sector,
        processType: candidate.processType,
        compatibleProcess,
        toolingMatch,
        hasCapacity,
        freeCapacityUnits: candidate.freeCapacityUnits || 0,
        healthy,
        feasible,
        rejectionReason: feasible
          ? null
          : [
              !compatibleProcess ? `Incompatible process (${candidate.processType} vs ${currentMachine?.processType || 'Unknown'})` : null,
              !toolingMatch ? 'Required tooling not mounted' : null,
              !hasCapacity ? `Insufficient capacity (${candidate.freeCapacityUnits || 0} < ${order.remainingQty || 0})` : null,
              !healthy ? `Machine status ${candidate.operationalStatus} / active warning` : null,
            ].filter(Boolean).join('; '),
      };
    });

  const feasibleAlts = machineChecks.filter((c) => c.feasible);
  if (machineRisks.length > 0 && feasibleAlts.length > 0) {
    const best = feasibleAlts[0];
    recommendedActions.push({
      code: 'ACT-ALT-MACHINE',
      title: `Transfer remaining ${order.remainingQty ?? 0} units to validated backup machine ${best.machineId}`,
      ownerRole: 'Production Supervisor',
      feasible: true,
      expectedEffect: `Maintains continuity using verified capacity (${best.freeCapacityUnits} units free) & compatible tooling.`,
    });
  }

  if (order.workersShortfall > 0) {
    const eligibleWorkers = (workers || []).filter(
      (w) => w.availability === 'Available' && !w.assignedTaskId && (w.sector === order.sector || w.crossTrained)
    );
    if (eligibleWorkers.length >= order.workersShortfall) {
      recommendedActions.push({
        code: 'ACT-REALLOCATE-WORKERS',
        title: `Reallocate ${order.workersShortfall} available qualified worker(s) (${eligibleWorkers.slice(0, order.workersShortfall).map((w) => w.employeeId).join(', ')})`,
        ownerRole: 'Production Supervisor',
        feasible: true,
        expectedEffect: `Closes ${order.workersShortfall}-worker staffing shortfall without double-allocation.`,
      });
    } else {
      recommendedActions.push({
        code: 'ACT-REQUEST-WORKFORCE',
        title: `Trigger skill-based Workforce Request for ${order.workersShortfall} missing worker(s) in ${order.sector}`,
        ownerRole: 'Plant Manager',
        feasible: true,
        expectedEffect: 'Notifies eligible qualified workers on active/upcoming shift.',
      });
    }
  }

  if (order.matShortfall > 0) {
    recommendedActions.push({
      code: 'ACT-MATERIAL-STAGING',
      title: `Audit warehouse buffer & re-sequence ${order.orderId} for ${order.matShortfall}-unit material shortfall`,
      ownerRole: 'Production Supervisor',
      feasible: true,
      expectedEffect: 'Prevents idle machine run-out; requires verified inventory release (no fabricated lead times).',
    });
  }

  if (order.hoursRemaining !== null && order.hoursRemaining <= 8) {
    recommendedActions.push({
      code: 'ACT-PRIORITIZE-ORDER',
      title: `Prioritize ${order.orderId} (${order.customerName}) in shift queue`,
      ownerRole: 'Plant Manager',
      feasible: true,
      expectedEffect: 'Protects SLA deadline exposure while remaining quantity is completed.',
    });
  }

  return {
    order,
    machineRisks,
    orderRisks,
    alternativeMachineChecks: machineChecks,
    recommendedActions,
  };
}

module.exports = {
  DEFAULT_THRESHOLDS,
  classifyScore,
  computePriorityScore,
  evaluateRisks,
  buildRecoveryPlan,
};
