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

module.exports = {
  CSV_TEMPLATE,
  KNOWN_MACHINES,
  parseCsvDataset,
  serializeValidatedCsv,
};
