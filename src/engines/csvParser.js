/**
 * Strict CSV Parser & Validator for FactoryGuard AI
 * Expected headers:
 * Timestamp, Machine, Order, Temp (°C), Vib (mm/s), Output / Plan, Defects, Mat (Avail/Req), Workers, Deadline
 */

const REQUIRED_COLUMNS = [
  'Timestamp',
  'Machine',
  'Order',
  'Temp',
  'Vib',
  'Output / Plan',
  'Defects',
  'Mat (Avail/Req)',
  'Workers',
  'Deadline',
];

const KNOWN_MACHINES = new Set([
  'M-01', 'M-02', 'M-03', 'M-04', 'M-05',
  'M-06', 'M-07', 'M-08', 'M-09', 'M-10',
  'M-11', 'M-12', 'M-13', 'M-14', 'M-15',
  'M-16', 'M-17', 'M-18', 'M-19', 'M-20', 'M-201',
]);

const CSV_TEMPLATE = [
  'Timestamp,Machine,Order,Temp (°C),Vib (mm/s),Output / Plan,Defects,Mat (Avail/Req),Workers,Deadline',
  '2026-12-15T06:00:00+05:30,M-201,ORD-4082,82.5,4.8,75/100,5,80/120,3/5,2026-12-15T18:00:00+05:30',
  '2026-12-15T06:15:00+05:30,M-01,ORD-1001,68.4,1.9,80/100,1,120/120,5/5,2026-12-16T10:00:00+05:30',
].join('\n');

function splitCsvLine(line) {
  const result = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result;
}

function normalizeHeader(h) {
  const clean = String(h || '').replace(/^\uFEFF/, '').trim();
  if (/^temp/i.test(clean)) return 'Temp';
  if (/^vib/i.test(clean)) return 'Vib';
  return clean;
}

function parseRatio(raw, label) {
  const s = String(raw || '').trim();
  if (!s) return { present: false, actual: null, required: null, error: null, zeroDenom: false };
  const match = s.match(/^(-?\d+(?:\.\d+)?)\s*\/\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) {
    return { present: true, actual: null, required: null, error: `Malformed ${label} ratio "${s}"`, zeroDenom: false };
  }
  const actual = Number(match[1]);
  const required = Number(match[2]);
  if (!Number.isFinite(actual) || !Number.isFinite(required) || actual < 0 || required < 0) {
    return { present: true, actual: null, required: null, error: `Negative or invalid ${label} ratio "${s}"`, zeroDenom: false };
  }
  return {
    present: true,
    actual,
    required,
    error: null,
    zeroDenom: required === 0,
  };
}

function parseOptionalNumber(raw, label) {
  const s = String(raw || '').trim();
  if (s === '') return { present: false, value: null, error: null };
  const n = Number(s);
  if (!Number.isFinite(n)) {
    return { present: true, value: null, error: `Invalid numeric ${label} "${s}"` };
  }
  return { present: true, value: n, error: null };
}

function parseCsvDataset(csvText, options = {}) {
  const refTimeMs = options.referenceTimeMs || Date.parse('2026-12-15T12:00:00+05:30');
  const knownMachines = options.knownMachines || KNOWN_MACHINES;
  const text = String(csvText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();

  if (!text) {
    return {
      valid: false,
      fatalError: 'CSV file is empty.',
      headers: [],
      accepted: [],
      rejected: [],
      warnings: [],
      summary: { totalRows: 0, acceptedCount: 0, rejectedCount: 0, duplicateCount: 0, warningCount: 0 },
    };
  }

  const lines = text.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    return {
      valid: false,
      fatalError: 'CSV contains headers only and no data rows.',
      headers: splitCsvLine(lines[0]),
      accepted: [],
      rejected: [],
      warnings: [],
      summary: { totalRows: 0, acceptedCount: 0, rejectedCount: 0, duplicateCount: 0, warningCount: 0 },
    };
  }

  const rawHeaders = splitCsvLine(lines[0]);
  const normalized = rawHeaders.map(normalizeHeader);
  const missingHeaders = REQUIRED_COLUMNS.filter((req) => !normalized.includes(req));

  if (missingHeaders.length > 0) {
    return {
      valid: false,
      fatalError: `Missing required CSV header(s): ${missingHeaders.join(', ')}`,
      headers: rawHeaders,
      accepted: [],
      rejected: [],
      warnings: [],
      summary: { totalRows: lines.length - 1, acceptedCount: 0, rejectedCount: lines.length - 1, duplicateCount: 0, warningCount: 0 },
    };
  }

  const colIndex = {};
  normalized.forEach((name, idx) => {
    colIndex[name] = idx;
  });

  const accepted = [];
  const rejected = [];
  const warnings = [];
  const seenEventKeys = new Set();
  const seenTimestampsByMachine = new Map();
  let duplicateCount = 0;

  for (let i = 1; i < lines.length; i++) {
    const rowNum = i + 1;
    const cells = splitCsvLine(lines[i]);
    const get = (col) => (colIndex[col] !== undefined ? (cells[colIndex[col]] ?? '') : '');

    const rowErrors = [];
    const rowFlags = [];

    const rawTimestamp = get('Timestamp').trim();
    const tsMs = Date.parse(rawTimestamp);
    if (!rawTimestamp || !Number.isFinite(tsMs)) {
      rowErrors.push(`Invalid or missing Timestamp "${rawTimestamp}"`);
    } else {
      const diffHours = (tsMs - refTimeMs) / 3600000;
      if (diffHours > 48) {
        rowFlags.push('FUTURE_TIMESTAMP');
      } else if (diffHours < -168) {
        rowFlags.push('STALE_TIMESTAMP');
      }
    }

    const machine = get('Machine').trim();
    if (!machine) {
      rowErrors.push('Missing Machine identifier');
    } else if (!knownMachines.has(machine)) {
      rowFlags.push('UNKNOWN_MACHINE');
    }

    const orderId = get('Order').trim();
    if (!orderId) {
      rowFlags.push('MISSING_ORDER_ID');
    }

    const tempParsed = parseOptionalNumber(get('Temp'), 'Temp (°C)');
    if (tempParsed.error) rowErrors.push(tempParsed.error);
    if (tempParsed.present && tempParsed.value !== null) {
      if (tempParsed.value < 0 || tempParsed.value > 180) {
        rowFlags.push('EXTREME_TEMPERATURE');
      }
    } else if (!tempParsed.present) {
      rowFlags.push('MISSING_TEMPERATURE');
    }

    const vibParsed = parseOptionalNumber(get('Vib'), 'Vib (mm/s)');
    if (vibParsed.error) rowErrors.push(vibParsed.error);
    if (vibParsed.present && vibParsed.value !== null) {
      if (vibParsed.value < 0 || vibParsed.value > 15) {
        rowFlags.push('EXTREME_VIBRATION');
      }
    } else if (!vibParsed.present) {
      rowFlags.push('MISSING_VIBRATION');
    }

    const outPlan = parseRatio(get('Output / Plan'), 'Output / Plan');
    if (outPlan.error) rowErrors.push(outPlan.error);
    if (!outPlan.present) rowFlags.push('MISSING_OUTPUT_PLAN');
    if (outPlan.zeroDenom) rowFlags.push('ZERO_PLANNED_OUTPUT');

    const defectsParsed = parseOptionalNumber(get('Defects'), 'Defects');
    if (defectsParsed.error) rowErrors.push(defectsParsed.error);
    if (!defectsParsed.present) {
      rowFlags.push('MISSING_DEFECTS');
    } else if (defectsParsed.value < 0) {
      rowErrors.push('Negative Defects count');
    } else if (outPlan.actual !== null && defectsParsed.value > outPlan.actual) {
      rowFlags.push('DEFECTS_EXCEED_OUTPUT');
    }

    const matParsed = parseRatio(get('Mat (Avail/Req)'), 'Mat (Avail/Req)');
    if (matParsed.error) rowErrors.push(matParsed.error);
    if (!matParsed.present) rowFlags.push('MISSING_MATERIAL');
    if (matParsed.zeroDenom) rowFlags.push('ZERO_REQUIRED_MATERIAL');

    const workersParsed = parseRatio(get('Workers'), 'Workers');
    if (workersParsed.error) rowErrors.push(workersParsed.error);
    if (!workersParsed.present) rowFlags.push('MISSING_WORKERS');
    if (workersParsed.zeroDenom) rowFlags.push('ZERO_REQUIRED_WORKERS');

    const rawDeadline = get('Deadline').trim();
    let deadlineMs = null;
    if (!rawDeadline) {
      rowFlags.push('MISSING_DEADLINE');
    } else {
      deadlineMs = Date.parse(rawDeadline);
      if (!Number.isFinite(deadlineMs)) {
        rowErrors.push(`Invalid Deadline timestamp "${rawDeadline}"`);
      }
    }

    // Duplicate timestamp detection that respects machine + order identity
    const eventKey = `${rawTimestamp}|${machine}|${orderId}`;
    if (rawTimestamp && machine && seenEventKeys.has(eventKey)) {
      duplicateCount++;
      rowErrors.push(`Exact duplicate record for (${rawTimestamp}, ${machine}, ${orderId || 'NO_ORDER'})`);
    } else if (rawTimestamp && machine) {
      seenEventKeys.add(eventKey);
      const prevTs = seenTimestampsByMachine.get(machine);
      if (prevTs && Number.isFinite(tsMs) && tsMs < prevTs) {
        rowFlags.push('OUT_OF_ORDER_TIMESTAMP');
      }
      if (Number.isFinite(tsMs)) {
        seenTimestampsByMachine.set(machine, Math.max(prevTs || 0, tsMs));
      }
    }

    if (rowErrors.length > 0) {
      rejected.push({
        rowNumber: rowNum,
        raw: lines[i],
        machine,
        orderId,
        timestamp: rawTimestamp,
        errors: rowErrors,
        flags: rowFlags,
      });
      continue;
    }

    if (rowFlags.length > 0) {
      warnings.push({
        rowNumber: rowNum,
        machine,
        orderId,
        timestamp: rawTimestamp,
        flags: rowFlags,
      });
    }

    accepted.push({
      id: `REC-${rowNum}`,
      rowNumber: rowNum,
      timestamp: rawTimestamp,
      timestampMs: tsMs,
      machine,
      orderId: orderId || null,
      tempC: tempParsed.present ? tempParsed.value : null,
      vibMmS: vibParsed.present ? vibParsed.value : null,
      outputActual: outPlan.present ? outPlan.actual : null,
      outputPlan: outPlan.present ? outPlan.required : null,
      defects: defectsParsed.present ? defectsParsed.value : null,
      matAvail: matParsed.present ? matParsed.actual : null,
      matReq: matParsed.present ? matParsed.required : null,
      workersAvail: workersParsed.present ? workersParsed.actual : null,
      workersReq: workersParsed.present ? workersParsed.required : null,
      deadline: rawDeadline || null,
      deadlineMs: Number.isFinite(deadlineMs) ? deadlineMs : null,
      flags: rowFlags,
    });
  }

  return {
    valid: accepted.length > 0,
    fatalError: accepted.length === 0 ? 'No valid operational rows accepted after validation.' : null,
    headers: rawHeaders,
    accepted,
    rejected,
    warnings,
    summary: {
      totalRows: lines.length - 1,
      acceptedCount: accepted.length,
      rejectedCount: rejected.length,
      duplicateCount,
      warningCount: warnings.length,
    },
  };
}

function serializeValidatedCsv(records) {
  const header = 'Timestamp,Machine,Order,Temp (°C),Vib (mm/s),Output / Plan,Defects,Mat (Avail/Req),Workers,Deadline';
  const rows = (records || []).map((r) => [
    r.timestamp || '',
    r.machine || '',
    r.orderId || '',
    r.tempC !== null && r.tempC !== undefined ? r.tempC : '',
    r.vibMmS !== null && r.vibMmS !== undefined ? r.vibMmS : '',
    r.outputActual !== null && r.outputPlan !== null ? `${r.outputActual}/${r.outputPlan}` : '',
    r.defects !== null && r.defects !== undefined ? r.defects : '',
    r.matAvail !== null && r.matReq !== null ? `${r.matAvail}/${r.matReq}` : '',
    r.workersAvail !== null && r.workersReq !== null ? `${r.workersAvail}/${r.workersReq}` : '',
    r.deadline || '',
  ].join(','));
  return [header, ...rows].join('\n');
}

const MACHINE_FLEET_TEMPLATE = [
  'Machine ID,Machine Name,Type/Category,Sector,Capacity/Load,Status,Assigned Workers,Capabilities',
  'M-101,5-Axis Impeller Mill A1,CNC-5Axis,Sector B — Precision CNC,120/75,Online,"EMP-106, EMP-109","5-Axis Milling, Titanium Alloy, Sub-Micron Finish"',
  'M-102,Servo Stamping Press B2,Press-Form,Sector A — Fabrication,150/90,Online,"EMP-101, EMP-110","600T Deep Draw, Sheet Stamping, Die Auto-Change"',
  'M-103,Robotic Plasma Cell C3,Weld-Frame,Sector A — Fabrication,100/60,Online,"EMP-120, EMP-112","MIG/Plasma Seam Weld, Structural Frame Assembly"',
  'M-104,Automated CMM Tester D4,Assembly-QA,Sector C — Assembly & QA,100/45,Online,"EMP-107","ISO-9001 Calibration, Torque & Laser Scan"',
].join('\n');

function parseCapacityAndLoad(rawCap, rawLoad) {
  const s = String(rawCap ?? '').trim();
  const ratio = s.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (ratio) {
    const first = Number(ratio[1]);
    const second = Number(ratio[2]);
    // Supports either Capacity/Load (e.g. 120/75 -> cap 120, load 75) or Load/Capacity (e.g. 60/100 -> cap 100, load 60)
    const cap = Math.max(10, Math.round(Math.max(first, second)));
    const load = Math.max(0, Math.round(Math.min(first, second)));
    return { capacityUnits: cap, workloadUnits: Math.min(cap, load) };
  }
  const numCap = Number(s.replace(/[^\d.]/g, ''));
  const cap = Number.isFinite(numCap) && numCap > 0 ? Math.round(numCap) : 100;
  const numLoad = Number(String(rawLoad ?? '').replace(/[^\d.]/g, ''));
  const load = Number.isFinite(numLoad) && numLoad >= 0 ? Math.min(cap, Math.round(numLoad)) : Math.round(cap * 0.45);
  return { capacityUnits: cap, workloadUnits: load };
}

function isMachineOperationalStatus(status) {
  const s = String(status || '').trim();
  if (!s) return true;
  return /^(online|operational|running|active|nominal|normal|healthy|up)$/i.test(s);
}

function canonicalizeSpecialty(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (/electric/.test(low)) return 'Electrician';
  if (/hydraulic|fluid|pressure|pump|valve/.test(low)) return 'Hydraulics Specialist';
  if (/weld/.test(low)) return 'Welder';
  if (/quality|\bqa\b|inspect|calib|metrology/.test(low)) return 'Quality Inspector';
  if (/fabricat/.test(low)) return 'Fabricator';
  if (/mechanic|maint/.test(low)) return 'Mechanical Technician';
  return s;
}

function inferSpecialtyFromMachine({ operationalStatus, requiredSpecialty, processType, capabilities, name } = {}) {
  const explicit = canonicalizeSpecialty(requiredSpecialty);
  if (explicit) return explicit;

  const statusLow = String(operationalStatus || '').toLowerCase();
  if (/(electrical?\s*fault|electric|wiring|voltage|short\s*circuit|breaker|plc|panel|spark|power)/i.test(statusLow)) {
    return 'Electrician';
  }
  if (/(hydraulic|fluid\s*leak|oil\s*leak|pressure\s*drop|pump|valve|cylinder)/i.test(statusLow)) {
    return 'Hydraulics Specialist';
  }
  if (/(weld|seam|arc|plasma)/i.test(statusLow)) {
    return 'Welder';
  }
  if (/(quality|defect|inspect|calib|\bqa\b|tolerance)/i.test(statusLow)) {
    return 'Quality Inspector';
  }
  if (/(fabricat|stamp|sheet|frame\s*damage)/i.test(statusLow)) {
    return 'Fabricator';
  }
  if (/(under\s*maintenance|maintenance|service|repair|mech|warning|overheat|vibration|jam|bearing|spindle)/i.test(statusLow)) {
    return 'Mechanical Technician';
  }

  // Fallback for any other custom non-operational status: inspect machine metadata (never defaulting to Fabricator)
  const meta = `${processType || ''} ${capabilities || ''} ${name || ''}`.toLowerCase();
  if (/(electric|plc|induction|power|panel)/i.test(meta)) return 'Electrician';
  if (/(hydraulic|press|fluid|pump|cylinder)/i.test(meta)) return 'Hydraulics Specialist';
  if (/(weld|plasma|laser|mig|arc)/i.test(meta)) return 'Welder';
  if (/(cmm|quality|\bqa\b|inspect|torque|calib)/i.test(meta)) return 'Quality Inspector';
  return 'Mechanical Technician';
}

function normalizeMachineFleetEntry(rawObj, index) {
  const getField = (keys) => {
    for (const k of Object.keys(rawObj || {})) {
      const normK = k.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (keys.includes(normK)) return rawObj[k];
    }
    return undefined;
  };

  const num = index + 1;
  const rawId = String(getField(['machineid', 'id', 'code', 'machineno']) ?? '').trim();
  const id = rawId || `M-${String(num).padStart(2, '0')}`;
  const rawName = String(getField(['machinename', 'name', 'title', 'label']) ?? '').trim();
  const name = rawName || `Custom Machine ${num}`;
  const processType = String(getField(['typecategory', 'category', 'type', 'processtype', 'machinetype']) ?? 'CNC-5Axis').trim() || 'CNC-5Axis';
  const sector = String(getField(['sector', 'department', 'zone', 'line', 'location']) ?? 'Sector A — Custom Line').trim() || 'Sector A — Custom Line';
  const rawCap = getField(['capacityload', 'capacity', 'load', 'maxcapacity']);
  const rawLoad = getField(['currentload', 'workload', 'workloadunits']);
  const { capacityUnits, workloadUnits } = parseCapacityAndLoad(rawCap, rawLoad);
  const rawStatus = String(getField(['status', 'operationalstatus', 'machinestatus', 'healthstatus', 'condition', 'state']) ?? 'Operational').trim();
  const operationalStatus = rawStatus || 'Operational';
  const isOperational = isMachineOperationalStatus(operationalStatus);

  const rawReqSpec = String(getField(['requiredspecialty', 'specialty', 'requiredskill', 'skillrequired', 'maintenancespecialty', 'targetrole']) ?? '').trim();
  const requiredSpecialty = rawReqSpec
    ? canonicalizeSpecialty(rawReqSpec)
    : (!isOperational ? inferSpecialtyFromMachine({ operationalStatus, processType, capabilities: '', name }) : null);

  const rawWorkers = getField(['assignedworkers', 'workers', 'assignedmembers', 'crew', 'operators']);
  const assignedMembers = Array.isArray(rawWorkers)
    ? rawWorkers.map((x) => String(x || '').trim()).filter(Boolean)
    : String(rawWorkers ?? '').split(/[;|,]/).map((s) => s.trim()).filter(Boolean);

  const rawCaps = getField(['capabilities', 'skills', 'tooling', 'specs']);
  const capText = Array.isArray(rawCaps)
    ? rawCaps.map((x) => String(x || '').trim()).filter(Boolean).join(', ')
    : String(rawCaps ?? '').trim();
  const finalReqSpec = rawReqSpec
    ? canonicalizeSpecialty(rawReqSpec)
    : (!isOperational ? inferSpecialtyFromMachine({ operationalStatus, processType, capabilities: capText, name }) : null);
  const tooling = capText ? capText.split(/[;|,]/).map((s) => s.trim()).filter(Boolean).slice(0, 6) : [processType];

  return {
    machineNumber: num,
    id,
    name,
    sector,
    processType,
    tooling,
    capabilities: capText || `${processType} Standard Operations`,
    capacityUnits,
    workloadUnits,
    freeCapacityUnits: Math.max(0, capacityUnits - workloadUnits),
    operationalStatus,
    isOperational,
    requiredSpecialty: finalReqSpec || requiredSpecialty,
    criticality: isOperational ? 'Medium' : 'High',
    known: true,
    assignedOrderId: null,
    supplyUnitsAvail: 100,
    supplyUnitsReq: 90,
    assignedMembers,
  };
}

function parseMachineFleetFile(rawText, filename = 'custom_fleet.csv') {
  const clean = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!clean) {
    return { ok: false, error: 'Uploaded file is empty. Provide a valid .csv or .json machine fleet file.', machines: [] };
  }

  const looksJson = clean.startsWith('[') || clean.startsWith('{') || /\.json$/i.test(filename);
  if (looksJson) {
    try {
      const parsed = JSON.parse(clean);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.machines) ? parsed.machines : null;
      if (!list || !list.length) {
        return { ok: false, error: 'JSON must be a non-empty array of machine objects (or { "machines": [...] }).', machines: [] };
      }
      const machines = list.map((item, idx) => normalizeMachineFleetEntry(item || {}, idx));
      return { ok: true, format: 'json', machines };
    } catch (err) {
      return { ok: false, error: `Invalid JSON fleet file: ${err.message}`, machines: [] };
    }
  }

  const rawLines = clean.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (rawLines.length < 2) {
    return { ok: false, error: 'CSV fleet file must include a header row and at least 1 machine row.', machines: [] };
  }

  const headers = splitCsvLine(rawLines[0]);
  if (!headers.length) {
    return { ok: false, error: 'CSV header row could not be parsed.', machines: [] };
  }

  const machines = [];
  for (let i = 1; i < rawLines.length; i++) {
    const cells = splitCsvLine(rawLines[i]);
    if (!cells.some((c) => c.trim() !== '')) continue;
    const rowObj = {};
    headers.forEach((h, idx) => { rowObj[h] = cells[idx] ?? ''; });
    machines.push(normalizeMachineFleetEntry(rowObj, machines.length));
  }

  if (!machines.length) {
    return { ok: false, error: 'No non-empty machine rows found in CSV file.', machines: [] };
  }

  return { ok: true, format: 'csv', machines };
}

const WORKER_ROSTER_TEMPLATE = [
  'Full Name,Employee ID,Email,Skill / Specialty,Shift,Assigned Machine/Zone',
  'Aarav Kulkarni,EMP-201,aarav.k@company.com,Fabricator,Day,M-102 / Sector A',
  'Nandini Rao,EMP-202,nandini.r@company.com,Electrician,Day,M-101 / Sector B',
  'Ritesh Verma,EMP-203,ritesh.v@company.com,Mechanical Technician,Day,M-101 / Sector B',
  'Divya Menon,EMP-204,divya.m@company.com,Hydraulics Specialist,Day,M-102 / Sector A',
  'Sanjay Tiwari,EMP-205,sanjay.t@company.com,Welder,Night,M-103 / Sector A',
  'Anjali Deshmukh,EMP-206,anjali.d@company.com,Quality Inspector,Day,M-104 / Sector C',
].join('\n');

function normalizeWorkerRosterEntry(rawObj, index) {
  const getField = (keys) => {
    for (const k of Object.keys(rawObj || {})) {
      const normK = k.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (keys.includes(normK)) return rawObj[k];
    }
    return undefined;
  };

  const num = index + 1;
  const rawEmpId = String(getField(['employeeid', 'empid', 'id', 'workerid', 'badgeid']) ?? '').trim().toUpperCase();
  const employeeId = rawEmpId || `EMP-${200 + num}`;
  const rawName = String(getField(['fullname', 'name', 'workername', 'employeename']) ?? '').trim();
  const fullName = rawName || `Operator ${employeeId}`;
  const rawEmail = String(getField(['email', 'emailaddress', 'mail']) ?? '').trim().toLowerCase() || null;
  const rawSkill = String(getField(['skillspecialty', 'skill', 'specialty', 'skills', 'specialization']) ?? 'Fabricator').trim() || 'Fabricator';
  const rawShift = String(getField(['shift', 'workshift']) ?? 'Day').trim();
  const shift = /night/i.test(rawShift) ? 'Night' : /swing/i.test(rawShift) ? 'Swing' : 'Day';
  const rawAssigned = String(getField(['assignedmachinezone', 'assignedmachine', 'machine', 'zone', 'sector', 'line']) ?? '').trim();

  const machMatch = rawAssigned.match(/\b([A-Z]{1,4}-\d{1,4})\b/i);
  const assignedMachineId = machMatch ? machMatch[1].toUpperCase() : null;
  const sector = rawAssigned && rawAssigned.includes('/')
    ? rawAssigned.split('/').slice(1).join('/').trim()
    : rawAssigned && !machMatch
      ? rawAssigned
      : 'Sector A — Fabrication';

  return {
    employeeId,
    fullName,
    email: rawEmail,
    skill: rawSkill,
    qualification: `${rawSkill} Certified`,
    experienceYears: 4,
    sector: sector || 'Sector A — Fabrication',
    site: 'Site A',
    shift,
    availability: 'Available',
    attendance: 'Present',
    assignedMachineId,
    assignedZoneRaw: rawAssigned || sector,
    assignedTaskId: null,
  };
}

function parseWorkerRosterFile(rawText, filename = 'custom_workers.csv') {
  const clean = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!clean) {
    return { ok: false, error: 'Uploaded workers file is empty. Provide a valid .csv or .json worker roster file.', workers: [] };
  }

  const looksJson = clean.startsWith('[') || clean.startsWith('{') || /\.json$/i.test(filename);
  if (looksJson) {
    try {
      const parsed = JSON.parse(clean);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.workers) ? parsed.workers : null;
      if (!list || !list.length) {
        return { ok: false, error: 'JSON must be a non-empty array of worker objects (or { "workers": [...] }).', workers: [] };
      }
      const workers = list.map((item, idx) => normalizeWorkerRosterEntry(item || {}, idx));
      return { ok: true, format: 'json', workers };
    } catch (err) {
      return { ok: false, error: `Invalid JSON worker roster file: ${err.message}`, workers: [] };
    }
  }

  const rawLines = clean.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (rawLines.length < 2) {
    return { ok: false, error: 'CSV worker roster file must include a header row and at least 1 worker row.', workers: [] };
  }

  const headers = splitCsvLine(rawLines[0]);
  if (!headers.length) {
    return { ok: false, error: 'Worker CSV header row could not be parsed.', workers: [] };
  }

  const workers = [];
  for (let i = 1; i < rawLines.length; i++) {
    const cells = splitCsvLine(rawLines[i]);
    if (!cells.some((c) => c.trim() !== '')) continue;
    const rowObj = {};
    headers.forEach((h, idx) => { rowObj[h] = cells[idx] ?? ''; });
    workers.push(normalizeWorkerRosterEntry(rowObj, workers.length));
  }

  if (!workers.length) {
    return { ok: false, error: 'No non-empty worker rows found in CSV file.', workers: [] };
  }

  return { ok: true, format: 'csv', workers };
}

module.exports = {
  CSV_TEMPLATE,
  MACHINE_FLEET_TEMPLATE,
  WORKER_ROSTER_TEMPLATE,
  KNOWN_MACHINES,
  isMachineOperationalStatus,
  canonicalizeSpecialty,
  inferSpecialtyFromMachine,
  parseCsvDataset,
  serializeValidatedCsv,
  parseMachineFleetFile,
  parseWorkerRosterFile,
};
