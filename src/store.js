/**
 * Unified Persistent Store for FactoryGuard AI (AI Inventory)
 * Supports dedicated PostgreSQL DB (factoryguard_ai_db) when PGPASSWORD is set,
 * and automatic persistent JSON file storage (data/factoryguard_db.json) otherwise.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const { DEFAULT_THRESHOLDS } = require('./engines/riskEngine');

const IS_SERVERLESS = Boolean(
  process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME
);
const REPO_DATA_FILE = path.join(__dirname, '..', 'data', 'factoryguard_db.json');
const DATA_FILE = IS_SERVERLESS
  ? path.join(os.tmpdir(), 'factoryguard_db.json')
  : REPO_DATA_FILE;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const [salt, keyHex] = String(storedHash || '').split(':');
  if (!salt || !keyHex) return false;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(String(password), salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function getSessionSecret() {
  if (process.env.SESSION_SECRET) return String(process.env.SESSION_SECRET);
  return crypto
    .createHash('sha256')
    .update(`${process.env.MANAGER_AUTH_CODE || '98857368'}:${process.env.FACTORY_CODE || '988573'}:factoryguard_v1`)
    .digest('hex');
}

function signStatelessSession(user) {
  const payload = {
    id: user.id,
    role: user.role,
    factory_code: user.factory_code,
    employee_id: user.employee_id || null,
    email: user.email || null,
    full_name: user.full_name,
    sector: user.sector || null,
    skills: user.skills || [],
    shift: user.shift || 'Day',
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
    nonce: crypto.randomBytes(8).toString('hex'),
  };
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(b64).digest('base64url');
  return `${b64}.${sig}`;
}

function verifyStatelessSession(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return null;
  const [b64, sig] = parts;
  const expected = crypto.createHmac('sha256', getSessionSecret()).update(b64).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    if (!payload || !payload.exp || payload.exp <= Date.now()) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

const DEMO_SPECIALIST_WORKERS = [
  { employeeId: 'EMP-101', fullName: 'Arjun Verma',    roleLabel: 'Fabricator',            skill: 'Fabricator',            sector: 'Sector A — Fabrication',   shift: 'Day', assignedMachineId: 'M-201', password: 'worker101' },
  { employeeId: 'EMP-102', fullName: 'Priya Nair',     roleLabel: 'Electrician',           skill: 'Electrician',           sector: 'Sector A — Fabrication',   shift: 'Day', assignedMachineId: 'M-201', password: 'worker102' },
  { employeeId: 'EMP-112', fullName: 'Rahul Sharma',   roleLabel: 'Mechanical Technician', skill: 'Mechanical Technician', sector: 'Sector A — Fabrication',   shift: 'Day', assignedMachineId: 'M-04',  password: 'worker112' },
  { employeeId: 'EMP-129', fullName: 'Sandeep Yadav',  roleLabel: 'Hydraulics Specialist', skill: 'Hydraulics Specialist', sector: 'Sector B — Precision CNC', shift: 'Day', assignedMachineId: 'M-02',  password: 'worker129' },
  { employeeId: 'EMP-120', fullName: 'Manoj Kumar',    roleLabel: 'Welder',                skill: 'Welder',                sector: 'Sector A — Fabrication',   shift: 'Day', assignedMachineId: 'M-13',  password: 'worker120' },
  { employeeId: 'EMP-107', fullName: 'Meera Krishnan', roleLabel: 'Quality Inspector',     skill: 'Quality Inspector',     sector: 'Sector C — Assembly & QA', shift: 'Day', assignedMachineId: 'M-05',  password: 'worker107' },
];

function getDefaultDemoMachines(factoryCode) {
  const isPrimary = factoryCode === (process.env.FACTORY_CODE || '988573');
  return isPrimary
    ? [
        { machineNumber: 1, id: 'M-01', name: 'CNC Milling Unit 01', sector: 'Sector B — Precision CNC', processType: 'CNC-5Axis', tooling: ['TOOL-A1', 'TOOL-B2'], capabilities: '5-Axis Milling, Titanium Slotting', capacityUnits: 100, workloadUnits: 55, freeCapacityUnits: 45, operationalStatus: 'Online', criticality: 'High', known: true, assignedOrderId: 'ORD-1001', supplyUnitsAvail: 110, supplyUnitsReq: 100, assignedMembers: ['EMP-106', 'EMP-109'] },
        { machineNumber: 2, id: 'M-02', name: 'Hydraulic Press 02', sector: 'Sector A — Fabrication', processType: 'Press-Form', tooling: ['DIE-400', 'DIE-420'], capabilities: '400T Heavy Stamping, Frame Forming', capacityUnits: 100, workloadUnits: 75, freeCapacityUnits: 25, operationalStatus: 'Online', criticality: 'High', known: true, assignedOrderId: 'ORD-1003', supplyUnitsAvail: 125, supplyUnitsReq: 120, assignedMembers: ['EMP-101', 'EMP-110'] },
        { machineNumber: 3, id: 'M-03', name: 'Precision Lathe 03', sector: 'Sector B — Precision CNC', processType: 'CNC-5Axis', tooling: ['TOOL-A1', 'TOOL-C4'], capabilities: 'High-RPM Turning, Concentric Bore', capacityUnits: 120, workloadUnits: 50, freeCapacityUnits: 70, operationalStatus: 'Online', criticality: 'Medium', known: true, assignedOrderId: 'ORD-1002', supplyUnitsAvail: 140, supplyUnitsReq: 120, assignedMembers: ['EMP-111'] },
        { machineNumber: 4, id: 'M-04', name: 'Robotic Welder 04', sector: 'Sector A — Fabrication', processType: 'Weld-Frame', tooling: ['ARC-9', 'MIG-2'], capabilities: '6-Axis MIG/ARC Structural Welding', capacityUnits: 100, workloadUnits: 70, freeCapacityUnits: 30, operationalStatus: 'Online', criticality: 'Medium', known: true, assignedOrderId: 'ORD-1004', supplyUnitsAvail: 110, supplyUnitsReq: 120, assignedMembers: ['EMP-102', 'EMP-112'] },
        { machineNumber: 5, id: 'M-05', name: 'Final QA Assembly 05', sector: 'Sector C — Assembly & QA', processType: 'Assembly-QA', tooling: ['CAL-PRO', 'TORQ-8'], capabilities: 'ISO-9001 Dimensional Inspection', capacityUnits: 100, workloadUnits: 50, freeCapacityUnits: 50, operationalStatus: 'Online', criticality: 'Medium', known: true, assignedOrderId: 'ORD-1005', supplyUnitsAvail: 155, supplyUnitsReq: 150, assignedMembers: ['EMP-107'] },
        { machineNumber: 6, id: 'M-06', name: 'CNC Turning Cell 06', sector: 'Sector B — Precision CNC', processType: 'CNC-5Axis', tooling: ['TOOL-A1', 'TOOL-B2'], capabilities: 'Automated Shaft Turning', capacityUnits: 100, workloadUnits: 35, freeCapacityUnits: 65, operationalStatus: 'Online', criticality: 'Medium', known: true, assignedOrderId: 'ORD-1001', supplyUnitsAvail: 90, supplyUnitsReq: 80, assignedMembers: ['EMP-113'] },
        { machineNumber: 7, id: 'M-07', name: 'Stamping Line 07', sector: 'Sector A — Fabrication', processType: 'Press-Form', tooling: ['DIE-400'], capabilities: 'Progressive Sheet Stamping', capacityUnits: 100, workloadUnits: 45, freeCapacityUnits: 55, operationalStatus: 'Online', criticality: 'Low', known: true, assignedOrderId: 'ORD-1003', supplyUnitsAvail: 100, supplyUnitsReq: 90, assignedMembers: ['EMP-114'] },
        { machineNumber: 8, id: 'M-08', name: 'Laser Cutter 08', sector: 'Sector A — Fabrication', processType: 'Weld-Frame', tooling: ['ARC-9'], capabilities: '4kW Fiber Laser Profile Cut', capacityUnits: 100, workloadUnits: 40, freeCapacityUnits: 60, operationalStatus: 'Online', criticality: 'Medium', known: true, assignedOrderId: 'ORD-1004', supplyUnitsAvail: 95, supplyUnitsReq: 90, assignedMembers: ['EMP-115'] },
        { machineNumber: 9, id: 'M-09', name: '5-Axis Profiler 09', sector: 'Sector B — Precision CNC', processType: 'CNC-5Axis', tooling: ['TOOL-A1', 'ROTOR-7'], capabilities: 'Impeller & Housing Contouring', capacityUnits: 110, workloadUnits: 30, freeCapacityUnits: 80, operationalStatus: 'Online', criticality: 'High', known: true, assignedOrderId: 'ORD-1002', supplyUnitsAvail: 115, supplyUnitsReq: 100, assignedMembers: ['EMP-116'] },
        { machineNumber: 10, id: 'M-10', name: 'Automated Riveter 10', sector: 'Sector C — Assembly & QA', processType: 'Assembly-QA', tooling: ['CAL-PRO'], capabilities: 'Servo Blind Rivet Fastening', capacityUnits: 100, workloadUnits: 40, freeCapacityUnits: 60, operationalStatus: 'Online', criticality: 'Low', known: true, assignedOrderId: 'ORD-1005', supplyUnitsAvail: 100, supplyUnitsReq: 95, assignedMembers: ['EMP-117'] },
        { machineNumber: 11, id: 'M-11', name: 'Induction Heater 11', sector: 'Sector A — Fabrication', processType: 'Press-Form', tooling: ['DIE-420'], capabilities: 'RF Thermal Shrink Fitting', capacityUnits: 100, workloadUnits: 50, freeCapacityUnits: 50, operationalStatus: 'Online', criticality: 'Medium', known: true, assignedOrderId: 'ORD-1003', supplyUnitsAvail: 105, supplyUnitsReq: 100, assignedMembers: ['EMP-118'] },
        { machineNumber: 12, id: 'M-12', name: 'Gear Hobber 12', sector: 'Sector B — Precision CNC', processType: 'CNC-5Axis', tooling: ['TOOL-C4'], capabilities: 'Helical Gear Teeth Cutting', capacityUnits: 100, workloadUnits: 35, freeCapacityUnits: 65, operationalStatus: 'Online', criticality: 'Medium', known: true, assignedOrderId: 'ORD-1001', supplyUnitsAvail: 90, supplyUnitsReq: 85, assignedMembers: ['EMP-119'] },
        { machineNumber: 13, id: 'M-13', name: 'Plasma Seam Welder 13', sector: 'Sector A — Fabrication', processType: 'Weld-Frame', tooling: ['MIG-2'], capabilities: 'High-Density Plasma Seam Weld', capacityUnits: 100, workloadUnits: 45, freeCapacityUnits: 55, operationalStatus: 'Online', criticality: 'Low', known: true, assignedOrderId: 'ORD-1004', supplyUnitsAvail: 85, supplyUnitsReq: 80, assignedMembers: ['EMP-120'] },
        { machineNumber: 14, id: 'M-14', name: 'Surface Grinder 14', sector: 'Sector B — Precision CNC', processType: 'CNC-5Axis', tooling: ['TOOL-B2'], capabilities: 'Sub-Micron Flatness Finish', capacityUnits: 100, workloadUnits: 30, freeCapacityUnits: 70, operationalStatus: 'Online', criticality: 'Low', known: true, assignedOrderId: 'ORD-1002', supplyUnitsAvail: 80, supplyUnitsReq: 75, assignedMembers: ['EMP-121'] },
        { machineNumber: 15, id: 'M-15', name: 'Torque Test Rig 15', sector: 'Sector C — Assembly & QA', processType: 'Assembly-QA', tooling: ['TORQ-8'], capabilities: 'Load Cell Torque Verification', capacityUnits: 100, workloadUnits: 40, freeCapacityUnits: 60, operationalStatus: 'Online', criticality: 'Medium', known: true, assignedOrderId: 'ORD-1005', supplyUnitsAvail: 100, supplyUnitsReq: 90, assignedMembers: ['EMP-104'] },
        { machineNumber: 16, id: 'M-16', name: 'Rotor Balancing 16', sector: 'Sector C — Assembly & QA', processType: 'Assembly-QA', tooling: ['CAL-PRO', 'TORQ-8'], capabilities: 'Dynamic Two-Plane Balancing', capacityUnits: 100, workloadUnits: 35, freeCapacityUnits: 65, operationalStatus: 'Online', criticality: 'High', known: true, assignedOrderId: 'ORD-1005', supplyUnitsAvail: 95, supplyUnitsReq: 90, assignedMembers: ['EMP-122'] },
        { machineNumber: 17, id: 'M-17', name: 'Die Forging Unit 17', sector: 'Sector A — Fabrication', processType: 'Press-Form', tooling: ['DIE-400'], capabilities: 'Closed-Die Hot Forging', capacityUnits: 100, workloadUnits: 55, freeCapacityUnits: 45, operationalStatus: 'Online', criticality: 'Medium', known: true, assignedOrderId: 'ORD-1003', supplyUnitsAvail: 110, supplyUnitsReq: 100, assignedMembers: ['EMP-103'] },
        { machineNumber: 18, id: 'M-18', name: 'Boring Mill 18', sector: 'Sector B — Precision CNC', processType: 'CNC-5Axis', tooling: ['TOOL-A1'], capabilities: 'Heavy Frame Deep Boring', capacityUnits: 100, workloadUnits: 25, freeCapacityUnits: 75, operationalStatus: 'Online', criticality: 'Low', known: true, assignedOrderId: 'ORD-1001', supplyUnitsAvail: 90, supplyUnitsReq: 80, assignedMembers: ['EMP-105'] },
        { machineNumber: 19, id: 'M-19', name: 'Thermal Cure Chamber 19', sector: 'Sector C — Assembly & QA', processType: 'Assembly-QA', tooling: ['CAL-PRO'], capabilities: 'Programmable Thermal Cure', capacityUnits: 100, workloadUnits: 40, freeCapacityUnits: 60, operationalStatus: 'Online', criticality: 'Medium', known: true, assignedOrderId: 'ORD-1004', supplyUnitsAvail: 95, supplyUnitsReq: 90, assignedMembers: ['EMP-108'] },
        { machineNumber: 20, id: 'M-201', name: 'Heavy Rotor CNC 20 (M-201)', sector: 'Sector A — Fabrication', processType: 'CNC-5Axis', tooling: ['TOOL-A1', 'ROTOR-7'], capabilities: 'EV Traction Rotor Machining', capacityUnits: 100, workloadUnits: 80, freeCapacityUnits: 20, operationalStatus: 'Online', criticality: 'High', known: true, assignedOrderId: 'ORD-4082', supplyUnitsAvail: 95, supplyUnitsReq: 120, assignedMembers: ['EMP-101', 'EMP-102'] },
      ]
    : [
        { machineNumber: 1, id: 'M-B1', name: 'Aux Lathe B1', sector: 'Aux Sector 1', processType: 'Lathe', tooling: ['TOOL-X'], capabilities: 'Precision Aux Turning', capacityUnits: 100, workloadUnits: 40, freeCapacityUnits: 60, operationalStatus: 'Online', criticality: 'Low', known: true, assignedOrderId: null, supplyUnitsAvail: 60, supplyUnitsReq: 50, assignedMembers: [] },
      ];
}

function createInitialFactoryState(factoryCode) {
  const isPrimary = factoryCode === (process.env.FACTORY_CODE || '988573');
  return {
    factoryCode,
    factoryName: isPrimary ? 'AI INVENTORY // SMART PLANT A' : 'AI INVENTORY // AUX PLANT B',
    location: isPrimary ? 'Pune Industrial Corridor' : 'Chennai Tech Park',
    thresholds: { ...DEFAULT_THRESHOLDS },
    activeScenario: null,
    referenceTimeIso: '2026-12-15T12:00:00+05:30',
    customers: isPrimary
      ? [
          { customerId: 'CUST-01', companyName: 'Apex Mobility Powertrain', tier: 'Tier-1', region: 'Pune', contractValueUsd: 480000, slaPriority: 'Tier-1', historicalOnTimePct: 96.2 },
          { customerId: 'CUST-02', companyName: 'Bharat Heavy Electricals', tier: 'Enterprise', region: 'Hyderabad', contractValueUsd: 320000, slaPriority: 'Tier-1', historicalOnTimePct: 93.8 },
          { customerId: 'CUST-03', companyName: 'Mahindra Aero Structures', tier: 'Tier-1', region: 'Bengaluru', contractValueUsd: 275000, slaPriority: 'Tier-2', historicalOnTimePct: 97.4 },
          { customerId: 'CUST-04', companyName: 'Larsen Precision Systems', tier: 'Enterprise', region: 'Mumbai', contractValueUsd: 190000, slaPriority: 'Tier-2', historicalOnTimePct: 91.5 },
          { customerId: 'CUST-05', companyName: 'Reliance Energy Storage', tier: 'Strategic', region: 'Jamnagar', contractValueUsd: 410000, slaPriority: 'Tier-1', historicalOnTimePct: 94.9 },
        ]
      : [
          { customerId: 'CUST-B1', companyName: 'Southern Grid Components', tier: 'Standard', region: 'Chennai', contractValueUsd: 140000, slaPriority: 'Tier-2', historicalOnTimePct: 95.0 },
        ],
    sectors: isPrimary
      ? [
          {
            id: 'SEC-A',
            name: 'Sector A — Fabrication',
            site: 'Site A',
            supervisorId: 'SUP-201',
            supervisorName: 'R. Deshmukh',
            requiredSkills: { Fabricator: 3, Electrician: 2, 'Site Supervisor': 1 },
            productionTarget: 220,
            completedQty: 162,
          },
          {
            id: 'SEC-B',
            name: 'Sector B — Precision CNC',
            site: 'Site B',
            supervisorId: 'SUP-202',
            supervisorName: 'K. Nair',
            requiredSkills: { 'CNC Operator': 3, Electrician: 1, 'QA Inspector': 1 },
            productionTarget: 240,
            completedQty: 204,
          },
          {
            id: 'SEC-C',
            name: 'Sector C — Assembly & QA',
            site: 'Site C',
            supervisorId: 'SUP-203',
            supervisorName: 'M. Kulkarni',
            requiredSkills: { 'QA Inspector': 2, Fabricator: 2, Electrician: 1 },
            productionTarget: 200,
            completedQty: 178,
          },
        ]
      : [
          {
            id: 'SEC-B1',
            name: 'Aux Sector 1',
            site: 'Site D',
            supervisorId: 'SUP-901',
            supervisorName: 'V. Rao',
            requiredSkills: { Fabricator: 2 },
            productionTarget: 100,
            completedQty: 88,
          },
        ],
    machines: getDefaultDemoMachines(factoryCode),
    fleetMeta: {
      isCustom: false,
      modeLabel: 'Default Demo Data — Sample Fleet',
      filename: null,
      machineCount: isPrimary ? 20 : 1,
      uploadedAt: null,
      uploadedBy: null,
    },
    workerMeta: {
      isCustom: false,
      modeLabel: 'Current Registered Database Workers',
      filename: null,
      uploadedCount: 0,
      uploadedAt: null,
      uploadedBy: null,
    },
    companyIntegrations: [],
    orders: isPrimary
      ? [
          { orderId: 'ORD-1001', productName: 'EV Stator Housing Batch', customerId: 'CUST-01', sector: 'Sector B — Precision CNC', machineId: 'M-01', unitValueUsd: 620 },
          { orderId: 'ORD-1002', productName: 'High-Torque Busbar Assembly', customerId: 'CUST-02', sector: 'Sector B — Precision CNC', machineId: 'M-03', unitValueUsd: 480 },
          { orderId: 'ORD-1003', productName: 'Aero Bracket Forging', customerId: 'CUST-03', sector: 'Sector A — Fabrication', machineId: 'M-02', unitValueUsd: 540 },
          { orderId: 'ORD-1004', productName: 'Switchgear Enclosure Frame', customerId: 'CUST-04', sector: 'Sector A — Fabrication', machineId: 'M-04', unitValueUsd: 390 },
          { orderId: 'ORD-1005', productName: 'Battery Cooling Manifold', customerId: 'CUST-05', sector: 'Sector C — Assembly & QA', machineId: 'M-05', unitValueUsd: 510 },
          { orderId: 'ORD-4082', productName: 'EV Traction Rotor Core', customerId: 'CUST-01', sector: 'Sector A — Fabrication', machineId: 'M-201', unitValueUsd: 780 },
        ]
      : [],
    workers: isPrimary
      ? [
          { employeeId: 'EMP-101', fullName: 'Arjun Verma', skill: 'Fabricator', qualification: 'Level-3 Certified', experienceYears: 5, sector: 'Sector A — Fabrication', site: 'Site A', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-201', assignedTaskId: null },
          { employeeId: 'EMP-102', fullName: 'Priya Nair', skill: 'Electrician', qualification: 'HV Industrial', experienceYears: 6, sector: 'Sector A — Fabrication', site: 'Site A', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-201', assignedTaskId: null },
          { employeeId: 'EMP-103', fullName: 'Rohan Patil', skill: 'Electrician', qualification: 'HV Industrial', experienceYears: 4, sector: 'Sector A — Fabrication', site: 'Site A', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-17', assignedTaskId: null },
          { employeeId: 'EMP-104', fullName: 'Sneha Iyer', skill: 'Fabricator', qualification: 'Level-3 Certified', experienceYears: 7, sector: 'Sector C — Assembly & QA', site: 'Site C', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-15', assignedTaskId: null },
          { employeeId: 'EMP-105', fullName: 'Vikram Singh', skill: 'Fabricator', qualification: 'Level-2 Certified', experienceYears: 3, sector: 'Sector B — Precision CNC', site: 'Site B', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-18', assignedTaskId: null },
          { employeeId: 'EMP-106', fullName: 'Deepak Joshi', skill: 'CNC Operator', qualification: '5-Axis Specialist', experienceYears: 8, sector: 'Sector B — Precision CNC', site: 'Site B', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-01', assignedTaskId: null },
          { employeeId: 'EMP-107', fullName: 'Meera Krishnan', skill: 'Quality Inspector', qualification: 'ISO-9001 Lead', experienceYears: 6, sector: 'Sector C — Assembly & QA', site: 'Site C', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-05', assignedTaskId: null },
          { employeeId: 'EMP-108', fullName: 'Karan Mehta', skill: 'Site Supervisor', qualification: 'Plant Safety L4', experienceYears: 9, sector: 'Sector C — Assembly & QA', site: 'Site C', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-19', assignedTaskId: null },
          { employeeId: 'EMP-109', fullName: 'Ananya Rao', skill: 'CNC Operator', qualification: '5-Axis Specialist', experienceYears: 4, sector: 'Sector B — Precision CNC', site: 'Site B', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-01', assignedTaskId: null },
          { employeeId: 'EMP-110', fullName: 'Siddharth Gupta', skill: 'Fabricator', qualification: 'Level-3 Certified', experienceYears: 5, sector: 'Sector A — Fabrication', site: 'Site A', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-02', assignedTaskId: null },
          { employeeId: 'EMP-111', fullName: 'Neha Kulkarni', skill: 'CNC Operator', qualification: 'Lathe Lead', experienceYears: 6, sector: 'Sector B — Precision CNC', site: 'Site B', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-03', assignedTaskId: null },
          { employeeId: 'EMP-112', fullName: 'Rahul Sharma', skill: 'Mechanical Technician', qualification: 'Robotics & Spindle L3', experienceYears: 7, sector: 'Sector A — Fabrication', site: 'Site A', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-04', assignedTaskId: null },
          { employeeId: 'EMP-113', fullName: 'Pooja Menon', skill: 'CNC Operator', qualification: 'Turning Tech', experienceYears: 4, sector: 'Sector B — Precision CNC', site: 'Site B', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-06', assignedTaskId: null },
          { employeeId: 'EMP-114', fullName: 'Amit Tiwari', skill: 'Fabricator', qualification: 'Stamping L2', experienceYears: 5, sector: 'Sector A — Fabrication', site: 'Site A', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-07', assignedTaskId: null },
          { employeeId: 'EMP-115', fullName: 'Divya Shetty', skill: 'Maintenance Tech', qualification: 'Laser Optics', experienceYears: 5, sector: 'Sector A — Fabrication', site: 'Site A', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-08', assignedTaskId: null },
          { employeeId: 'EMP-116', fullName: 'Nikhil Bansal', skill: 'CNC Operator', qualification: '5-Axis Specialist', experienceYears: 6, sector: 'Sector B — Precision CNC', site: 'Site B', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-09', assignedTaskId: null },
          { employeeId: 'EMP-117', fullName: 'Kavita Das', skill: 'Quality Inspector', qualification: 'ISO-9001', experienceYears: 4, sector: 'Sector C — Assembly & QA', site: 'Site C', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-10', assignedTaskId: null },
          { employeeId: 'EMP-118', fullName: 'Suresh Babu', skill: 'Electrician', qualification: 'Thermal Induction', experienceYears: 8, sector: 'Sector A — Fabrication', site: 'Site A', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-11', assignedTaskId: null },
          { employeeId: 'EMP-119', fullName: 'Tarun Khanna', skill: 'CNC Operator', qualification: 'Gear Precision', experienceYears: 5, sector: 'Sector B — Precision CNC', site: 'Site B', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-12', assignedTaskId: null },
          { employeeId: 'EMP-120', fullName: 'Manoj Kumar', skill: 'Welder', qualification: 'Plasma Weld L3', experienceYears: 6, sector: 'Sector A — Fabrication', site: 'Site A', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-13', assignedTaskId: null },
          { employeeId: 'EMP-121', fullName: 'Swati Mishra', skill: 'CNC Operator', qualification: 'Surface Metrology', experienceYears: 4, sector: 'Sector B — Precision CNC', site: 'Site B', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-14', assignedTaskId: null },
          { employeeId: 'EMP-122', fullName: 'Harish Reddy', skill: 'Maintenance Tech', qualification: 'Rotor Diagnostics', experienceYears: 7, sector: 'Sector C — Assembly & QA', site: 'Site C', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-16', assignedTaskId: null },
          { employeeId: 'EMP-129', fullName: 'Sandeep Yadav', skill: 'Hydraulics Specialist', qualification: 'High-Pressure Fluid L3', experienceYears: 6, sector: 'Sector B — Precision CNC', site: 'Site B', shift: 'Day', availability: 'Available', attendance: 'Present', assignedMachineId: 'M-02', assignedTaskId: null },
          { employeeId: 'EMP-123', fullName: 'Rajesh Kulkarni', skill: 'Fabricator', qualification: 'Level-3 Certified', experienceYears: 6, sector: 'Sector A — Fabrication', site: 'Site A', shift: 'Night', availability: 'Available', attendance: 'Off-Shift Reserve', assignedMachineId: null, assignedTaskId: null },
          { employeeId: 'EMP-124', fullName: 'Sunita Verma', skill: 'CNC Operator', qualification: '5-Axis Specialist', experienceYears: 5, sector: 'Sector B — Precision CNC', site: 'Site B', shift: 'Night', availability: 'Available', attendance: 'Off-Shift Reserve', assignedMachineId: null, assignedTaskId: null },
          { employeeId: 'EMP-125', fullName: 'Arvind Nair', skill: 'Maintenance Tech', qualification: 'Spindle & CNC L4', experienceYears: 8, sector: 'Sector C — Assembly & QA', site: 'Site C', shift: 'Night', availability: 'Available', attendance: 'Off-Shift Reserve', assignedMachineId: null, assignedTaskId: null },
          { employeeId: 'EMP-126', fullName: 'Meenakshi Iyer', skill: 'Electrician', qualification: 'HV Industrial', experienceYears: 5, sector: 'Sector A — Fabrication', site: 'Site A', shift: 'Swing', availability: 'Available', attendance: 'Off-Shift Reserve', assignedMachineId: null, assignedTaskId: null },
          { employeeId: 'EMP-127', fullName: 'Gaurav Deshpande', skill: 'CNC Operator', qualification: 'Precision Milling', experienceYears: 4, sector: 'Sector B — Precision CNC', site: 'Site B', shift: 'Swing', availability: 'Available', attendance: 'Off-Shift Reserve', assignedMachineId: null, assignedTaskId: null },
          { employeeId: 'EMP-128', fullName: 'Lakshmi Menon', skill: 'QA Inspector', qualification: 'ISO-9001 Lead', experienceYears: 6, sector: 'Sector C — Assembly & QA', site: 'Site C', shift: 'Night', availability: 'Available', attendance: 'Off-Shift Reserve', assignedMachineId: null, assignedTaskId: null },
        ]
      : [],
    activeShift: 'Day',
    records: isPrimary
      ? [
          { id: 'BASE-1', timestamp: '2026-12-15T09:00:00+05:30', timestampMs: Date.parse('2026-12-15T09:00:00+05:30'), machine: 'M-01', orderId: 'ORD-1001', tempC: 71.2, vibMmS: 2.1, outputActual: 68, outputPlan: 80, defects: 1, matAvail: 110, matReq: 100, workersAvail: 6, workersReq: 6, deadline: '2026-12-16T06:00:00+05:30', deadlineMs: Date.parse('2026-12-16T06:00:00+05:30'), flags: ['LIVE_BASELINE'] },
          { id: 'BASE-2', timestamp: '2026-12-15T09:30:00+05:30', timestampMs: Date.parse('2026-12-15T09:30:00+05:30'), machine: 'M-02', orderId: 'ORD-1003', tempC: 74.6, vibMmS: 2.3, outputActual: 88, outputPlan: 100, defects: 2, matAvail: 125, matReq: 120, workersAvail: 4, workersReq: 5, deadline: '2026-12-15T20:00:00+05:30', deadlineMs: Date.parse('2026-12-15T20:00:00+05:30'), flags: ['LIVE_BASELINE'] },
          { id: 'BASE-3', timestamp: '2026-12-15T10:00:00+05:30', timestampMs: Date.parse('2026-12-15T10:00:00+05:30'), machine: 'M-03', orderId: 'ORD-1002', tempC: 67.4, vibMmS: 1.7, outputActual: 112, outputPlan: 120, defects: 0, matAvail: 140, matReq: 120, workersAvail: 5, workersReq: 5, deadline: '2026-12-16T10:00:00+05:30', deadlineMs: Date.parse('2026-12-16T10:00:00+05:30'), flags: ['LIVE_BASELINE'] },
          { id: 'BASE-4', timestamp: '2026-12-15T10:30:00+05:30', timestampMs: Date.parse('2026-12-15T10:30:00+05:30'), machine: 'M-04', orderId: 'ORD-1004', tempC: 73.1, vibMmS: 2.6, outputActual: 70, outputPlan: 80, defects: 1, matAvail: 110, matReq: 120, workersAvail: 3, workersReq: 4, deadline: '2026-12-15T19:00:00+05:30', deadlineMs: Date.parse('2026-12-15T19:00:00+05:30'), flags: ['LIVE_BASELINE'] },
          { id: 'BASE-5', timestamp: '2026-12-15T11:00:00+05:30', timestampMs: Date.parse('2026-12-15T11:00:00+05:30'), machine: 'M-05', orderId: 'ORD-1005', tempC: 66.8, vibMmS: 1.6, outputActual: 96, outputPlan: 100, defects: 1, matAvail: 155, matReq: 150, workersAvail: 5, workersReq: 5, deadline: '2026-12-16T12:00:00+05:30', deadlineMs: Date.parse('2026-12-16T12:00:00+05:30'), flags: ['LIVE_BASELINE'] },
          { id: 'BASE-6', timestamp: '2026-12-15T11:30:00+05:30', timestampMs: Date.parse('2026-12-15T11:30:00+05:30'), machine: 'M-201', orderId: 'ORD-4082', tempC: 84.5, vibMmS: 4.3, outputActual: 74, outputPlan: 100, defects: 3, matAvail: 95, matReq: 120, workersAvail: 3, workersReq: 5, deadline: '2026-12-15T18:00:00+05:30', deadlineMs: Date.parse('2026-12-15T18:00:00+05:30'), flags: ['LIVE_BASELINE'] },
        ]
      : [],
    uploadedDatasetMeta: null,
    machineIncidents: [],
    workerDispatches: [],
    roleNotifications: [],
    managerNotifications: [],
    technicianQueries: [],
    teamRoster: [],
    latestPredictionReport: null,
    liveDemandRate: {
      customer: 'AI Inventory Demand Feed',
      ticker: 'AI-OPS-DEMAND',
      currentDemandRateUnitsPerHr: isPrimary ? 54 : 18,
      baselineRateUnitsPerHr: isPrimary ? 46 : 16,
      surgePct: isPrimary ? 17.4 : 12.5,
      forecastNextShiftUnits: isPrimary ? 432 : 144,
      signal: isPrimary ? 'Elevated Enterprise Powertrain Pull' : 'Steady Component Pull',
      apiSource: 'Server API Feed (.env AI Key + Telemetry)',
      isAiGenerated: false,
      lastPolledAt: '2026-12-15T12:00:00+05:30',
    },
    liveDemand: isPrimary
      ? [
          { orderId: 'ORD-4082', customerName: 'Apex Mobility Powertrain', productName: 'EV Traction Rotor Core', baselineDemandUnits: 100, currentDemandUnits: 100, deltaPct: 0, lastUpdatedAt: '2026-12-15T11:30:00+05:30', history: [] },
          { orderId: 'ORD-1001', customerName: 'Apex Mobility Powertrain', productName: 'EV Stator Housing Batch', baselineDemandUnits: 80, currentDemandUnits: 80, deltaPct: 0, lastUpdatedAt: '2026-12-15T11:00:00+05:30', history: [] },
          { orderId: 'ORD-1002', customerName: 'Bharat Heavy Electricals', productName: 'High-Torque Busbar Assembly', baselineDemandUnits: 120, currentDemandUnits: 120, deltaPct: 0, lastUpdatedAt: '2026-12-15T11:00:00+05:30', history: [] },
          { orderId: 'ORD-1003', customerName: 'Mahindra Aero Structures', productName: 'Aero Bracket Forging', baselineDemandUnits: 100, currentDemandUnits: 100, deltaPct: 0, lastUpdatedAt: '2026-12-15T11:00:00+05:30', history: [] },
          { orderId: 'ORD-1004', customerName: 'Larsen Precision Systems', productName: 'Switchgear Enclosure Frame', baselineDemandUnits: 80, currentDemandUnits: 80, deltaPct: 0, lastUpdatedAt: '2026-12-15T11:00:00+05:30', history: [] },
          { orderId: 'ORD-1005', customerName: 'Reliance Energy Storage', productName: 'Battery Cooling Manifold', baselineDemandUnits: 100, currentDemandUnits: 100, deltaPct: 0, lastUpdatedAt: '2026-12-15T11:00:00+05:30', history: [] },
        ]
      : [],
    workforceRequests: [],
    notifications: [],
    sectorIssues: [],
    actions: [
      {
        actionId: 'ACT-1001',
        riskId: 'RSK-MCH-M-201',
        orderId: 'ORD-4082',
        description: 'Inspect M-201 thermal cooling loop and spindle vibration sensor mount',
        priority: 'High',
        owner: 'Maintenance Team',
        createdAt: '2026-12-15T11:32:00+05:30',
        dueAt: '2026-12-15T13:00:00+05:30',
        status: 'Pending',
        notes: [],
        history: [{ status: 'Pending', actor: 'System Risk Engine', at: '2026-12-15T11:32:00+05:30', note: 'Created from M-201 baseline threshold warning' }],
      },
    ],
    escalations: [],
    outcomes: {
      baselineAvgResponseMins: 42,
      baselineDisruptionsPerShift: 4,
      beforeAfterRecords: [],
    },
  };
}

function createInitialDb() {
  const primaryFactory = process.env.FACTORY_CODE || '988573';
  return {
    factories: {
      [primaryFactory]: { factoryCode: primaryFactory, name: 'AI INVENTORY // SMART PLANT A', location: 'Pune Industrial Corridor' },
      '774411': { factoryCode: '774411', name: 'AI INVENTORY // AUX PLANT B', location: 'Chennai Tech Park' },
    },
    users: [],
    sessions: [],
    factoryStates: {
      [primaryFactory]: createInitialFactoryState(primaryFactory),
      '774411': createInitialFactoryState('774411'),
    },
    auditLogs: [],
  };
}

class StorageManager {
  constructor() {
    this.mode = 'file';
    this.pool = null;
    this.memDb = null;
    this.onFactoryStateSaved = null;
  }

  async init() {
    const connStr = String(process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim();
    const hasPgPass = Boolean(String(process.env.PGPASSWORD || '').trim());
    if (connStr || hasPgPass) {
      const poolConfig = connStr
        ? {
            connectionString: connStr,
            ssl: /localhost|127\.0\.0\.1/.test(connStr) ? false : { rejectUnauthorized: false },
          }
        : {
            host: process.env.PGHOST || 'localhost',
            port: Number(process.env.PGPORT || 5432),
            user: process.env.PGUSER || 'postgres',
            password: process.env.PGPASSWORD,
            database: process.env.PGDATABASE || 'factoryguard_ai_db',
          };
      const pool = new Pool(poolConfig);
      try {
        await pool.query('SELECT 1');
        await this._ensurePostgresSchema(pool);
        this.pool = pool;
        this.mode = 'postgres';
        console.log(`Storage connected to PostgreSQL DB: ${connStr ? 'DATABASE_URL' : process.env.PGDATABASE || 'factoryguard_ai_db'}`);
        return;
      } catch (err) {
        console.warn(`PostgreSQL unavailable (${err.message}); falling back to JSON store.`);
        await pool.end().catch(() => {});
      }
    }

    this.mode = 'file';
    this._loadFileDb();
    this._seedDemoSpecialistUsersFile();
    console.log(`Storage initialized with ${IS_SERVERLESS ? 'ephemeral /tmp' : 'persistent'} file store: ${DATA_FILE}`);
  }

  _seedDemoSpecialistUsersFile() {
    if (!this.memDb) return;
    const primaryFactory = process.env.FACTORY_CODE || '988573';
    let changed = false;
    for (const spec of DEMO_SPECIALIST_WORKERS) {
      if (!this.memDb.users.some((u) => (u.employee_id || '').toLowerCase() === spec.employeeId.toLowerCase())) {
        this.memDb.users.push({
          id: (this.memDb.users[this.memDb.users.length - 1]?.id || 0) + 1,
          role: 'worker',
          factory_code: primaryFactory,
          employee_id: spec.employeeId,
          email: null,
          full_name: spec.fullName,
          sector: spec.sector,
          skills: [spec.skill],
          shift: spec.shift,
          availability: 'Available',
          password_hash: hashPassword(spec.password),
          created_at: '2026-12-01T06:00:00.000Z',
          last_login_at: '2026-12-15T06:00:00.000Z',
        });
        changed = true;
      }
      const st = this.memDb.factoryStates[primaryFactory];
      if (st && Array.isArray(st.workers) && !st.workers.some((w) => w.employeeId === spec.employeeId)) {
        st.workers.push({
          employeeId: spec.employeeId,
          fullName: spec.fullName,
          skill: spec.skill,
          qualification: 'Specialist Certified',
          experienceYears: 6,
          sector: spec.sector,
          site: 'Site B',
          shift: spec.shift,
          availability: 'Available',
          attendance: 'Present',
          assignedMachineId: spec.assignedMachineId,
          assignedTaskId: null,
        });
        changed = true;
      }
    }
    if (changed) this._saveFileDb();
  }

  async _ensurePostgresSchema(pool) {
    const schemaPath = path.join(__dirname, '..', 'db', 'schema.sql');
    if (fs.existsSync(schemaPath)) {
      const schemaSql = fs.readFileSync(schemaPath, 'utf8');
      await pool.query(schemaSql);
    }
    // Safe idempotent column migrations for pre-existing PostgreSQL DBs
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ`).catch(() => {});
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS availability VARCHAR(32) DEFAULT 'Available'`).catch(() => {});
    const primaryFactory = process.env.FACTORY_CODE || '988573';
    for (const [code, name, loc] of [
      [primaryFactory, 'AI INVENTORY // SMART PLANT A', 'Pune Industrial Corridor'],
      ['774411', 'AI INVENTORY // AUX PLANT B', 'Chennai Tech Park'],
    ]) {
      await pool.query(
        `INSERT INTO factories (factory_code, name, location) VALUES ($1, $2, $3) ON CONFLICT (factory_code) DO NOTHING`,
        [code, name, loc]
      );
      const existing = await pool.query('SELECT factory_code FROM operational_state WHERE factory_code = $1', [code]);
      if (existing.rowCount === 0) {
        const initState = createInitialFactoryState(code);
        await pool.query(
          `INSERT INTO operational_state (factory_code, state_json, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (factory_code) DO NOTHING`,
          [code, JSON.stringify(initState)]
        );
      }
    }
    for (const spec of DEMO_SPECIALIST_WORKERS) {
      await pool.query(
        `INSERT INTO users (role, factory_code, employee_id, email, full_name, sector, skills, shift, password_hash, created_at, last_login_at)
         VALUES ('worker', $1, $2, NULL, $3, $4, $5::jsonb, $6, $7, $8, $9)
         ON CONFLICT (employee_id) DO UPDATE SET
           last_login_at = COALESCE(users.last_login_at, EXCLUDED.last_login_at)`,
        [primaryFactory, spec.employeeId, spec.fullName, spec.sector, JSON.stringify([spec.skill]), spec.shift, hashPassword(spec.password), '2026-12-01T06:00:00.000Z', '2026-12-15T06:00:00.000Z']
      );
    }
  }

  _loadFileDb() {
    try {
      if (!fs.existsSync(path.dirname(DATA_FILE))) {
        fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      }
      const sourceFile = fs.existsSync(DATA_FILE)
        ? DATA_FILE
        : IS_SERVERLESS && fs.existsSync(REPO_DATA_FILE)
          ? REPO_DATA_FILE
          : null;
      if (sourceFile) {
        try {
          this.memDb = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
          if (IS_SERVERLESS && sourceFile !== DATA_FILE) this._saveFileDb();
          return;
        } catch (_) {}
      }
    } catch (_) {}
    this.memDb = createInitialDb();
    this._saveFileDb();
  }

  _saveFileDb() {
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify(this.memDb, null, 2), 'utf8');
    } catch (_) {
      // Keep in-memory state intact if filesystem write is restricted
    }
  }

  getStatus() {
    return {
      mode: this.mode === 'postgres' ? 'postgres' : IS_SERVERLESS ? 'serverless-tmp' : 'file',
      database:
        this.mode === 'postgres'
          ? process.env.DATABASE_URL || process.env.POSTGRES_URL
            ? 'Cloud PostgreSQL (DATABASE_URL)'
            : process.env.PGDATABASE || 'factoryguard_ai_db'
          : IS_SERVERLESS
            ? '/tmp/factoryguard_db.json (configure DATABASE_URL on Vercel for permanent persistence)'
            : 'data/factoryguard_db.json',
    };
  }

  async getFactory(factoryCode) {
    if (this.mode === 'postgres') {
      const res = await this.pool.query('SELECT factory_code, name, location FROM factories WHERE factory_code = $1 AND active = TRUE', [factoryCode]);
      if (res.rowCount === 0) return null;
      return { factoryCode: res.rows[0].factory_code, name: res.rows[0].name, location: res.rows[0].location };
    }
    return this.memDb.factories[factoryCode] || null;
  }

  async findUserByLogin({ role, identifier, factoryCode }) {
    const norm = String(identifier || '').trim();
    if (this.mode === 'postgres') {
      if (role === 'worker') {
        const res = await this.pool.query('SELECT * FROM users WHERE role = $1 AND LOWER(employee_id) = LOWER($2)', ['worker', norm]);
        return res.rows[0] || null;
      }
      const res = await this.pool.query(
        'SELECT * FROM users WHERE role = $1 AND factory_code = $2 AND (LOWER(email) = LOWER($3) OR LOWER(employee_id) = LOWER($3))',
        [role, factoryCode, norm]
      );
      return res.rows[0] || null;
    }

    if (role === 'worker') {
      return this.memDb.users.find((u) => u.role === 'worker' && (u.employee_id || '').toLowerCase() === norm.toLowerCase()) || null;
    }
    return (
      this.memDb.users.find(
        (u) =>
          u.role === role &&
          u.factory_code === factoryCode &&
          ((u.email || '').toLowerCase() === norm.toLowerCase() || (u.employee_id || '').toLowerCase() === norm.toLowerCase())
      ) || null
    );
  }

  async markUserLogin(userId) {
    const now = new Date().toISOString();
    if (this.mode === 'postgres') {
      await this.pool.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [userId]);
      return now;
    }
    const u = (this.memDb.users || []).find((x) => x.id === userId);
    if (u) {
      u.last_login_at = now;
      this._saveFileDb();
    }
    return now;
  }

  async upsertUploadedWorkers(factoryCode, uploadedWorkers, filename, actorLabel) {
    const state = await this.getFactoryState(factoryCode);
    const now = new Date().toISOString();
    if (!Array.isArray(state.workers)) state.workers = [];
    if (!Array.isArray(state.teamRoster)) state.teamRoster = [];
    if (!Array.isArray(state.machines)) state.machines = [];

    for (const w of uploadedWorkers) {
      // 1. Provision user row in DB so uploaded workers are registered and can sign in immediately
      const defaultPass = `worker${String(w.employeeId || '').replace(/[^a-z0-9]/gi, '').toLowerCase() || '123'}`;
      if (this.mode === 'postgres') {
        await this.pool.query(
          `INSERT INTO users (role, factory_code, employee_id, email, full_name, sector, skills, shift, password_hash, created_at)
           VALUES ('worker', $1, $2, $3, $4, $5, $6::jsonb, $7, $8, NOW())
           ON CONFLICT (employee_id) DO UPDATE SET
             full_name = EXCLUDED.full_name,
             email = COALESCE(EXCLUDED.email, users.email),
             sector = EXCLUDED.sector,
             skills = EXCLUDED.skills,
             shift = EXCLUDED.shift`,
          [factoryCode, w.employeeId, w.email || null, w.fullName, w.sector, JSON.stringify([w.skill]), w.shift, hashPassword(defaultPass)]
        );
      } else {
        const existingUser = (this.memDb.users || []).find(
          (u) => (u.employee_id || '').toLowerCase() === w.employeeId.toLowerCase()
        );
        if (existingUser) {
          existingUser.full_name = w.fullName;
          if (w.email) existingUser.email = w.email;
          existingUser.sector = w.sector;
          existingUser.skills = [w.skill];
          existingUser.shift = w.shift;
        } else {
          this.memDb.users.push({
            id: (this.memDb.users[this.memDb.users.length - 1]?.id || 0) + 1,
            role: 'worker',
            factory_code: factoryCode,
            employee_id: w.employeeId,
            email: w.email || null,
            full_name: w.fullName,
            sector: w.sector,
            skills: [w.skill],
            shift: w.shift,
            availability: 'Available',
            password_hash: hashPassword(defaultPass),
            created_at: now,
            last_login_at: null,
          });
        }
      }

      // 2. Sync into state.workers
      const wIdx = state.workers.findIndex((x) => x.employeeId.toLowerCase() === w.employeeId.toLowerCase());
      if (wIdx >= 0) {
        state.workers[wIdx] = {
          ...state.workers[wIdx],
          fullName: w.fullName,
          email: w.email || state.workers[wIdx].email || null,
          skill: w.skill,
          sector: w.sector,
          shift: w.shift,
          assignedMachineId: w.assignedMachineId || state.workers[wIdx].assignedMachineId || null,
        };
      } else {
        state.workers.push({
          ...w,
          joinedAt: now,
        });
      }

      // 3. Sync into state.teamRoster
      const rIdx = state.teamRoster.findIndex(
        (r) => String(r.employeeId || r.identifier || '').toLowerCase() === w.employeeId.toLowerCase()
      );
      const rosterEntry = {
        id: w.employeeId,
        fullName: w.fullName,
        role: 'worker',
        identifier: w.email || w.employeeId,
        employeeId: w.employeeId,
        email: w.email || null,
        factoryCode,
        zone: w.assignedZoneRaw || w.sector,
        skill: w.skill,
        shift: w.shift,
        joinedAt: now,
        isNew: true,
        source: `Uploaded (${filename})`,
      };
      if (rIdx >= 0) state.teamRoster[rIdx] = rosterEntry;
      else state.teamRoster.unshift(rosterEntry);
    }

    const priorUploadedIds = Array.isArray(state.workerMeta?.uploadedEmployeeIds) ? state.workerMeta.uploadedEmployeeIds : [];
    const nextUploadedIds = [...new Set([...priorUploadedIds, ...uploadedWorkers.map((w) => String(w.employeeId || '').trim()).filter(Boolean)])];

    state.workerMeta = {
      isCustom: true,
      modeLabel: 'Custom Company Workers Active',
      filename,
      uploadedCount: uploadedWorkers.length,
      uploadedEmployeeIds: nextUploadedIds,
      uploadedAt: now,
      uploadedBy: actorLabel || 'Manager',
    };

    if (this.mode !== 'postgres') this._saveFileDb();
    return state;
  }

  async resetUploadedWorkers(factoryCode, actorLabel, preserveEmpId = null) {
    const state = await this.getFactoryState(factoryCode);
    const now = new Date().toISOString();
    const demoIds = new Set(DEMO_SPECIALIST_WORKERS.map((d) => d.employeeId.toLowerCase()));
    const selfId = String(preserveEmpId || '').trim().toLowerCase();

    const uploadedIdsFromRoster = (state.teamRoster || [])
      .filter((r) => String(r.source || '').startsWith('Uploaded ('))
      .map((r) => String(r.employeeId || '').trim().toLowerCase())
      .filter(Boolean);
    const uploadedIdsFromMeta = (state.workerMeta?.uploadedEmployeeIds || [])
      .map((id) => String(id || '').trim().toLowerCase())
      .filter(Boolean);
    const removeIds = new Set(
      [...uploadedIdsFromRoster, ...uploadedIdsFromMeta].filter((id) => !demoIds.has(id) && (!selfId || id !== selfId))
    );

    if (removeIds.size > 0) {
      if (this.mode === 'postgres') {
        await this.pool.query(
          `DELETE FROM users WHERE LOWER(TRIM(factory_code)) = LOWER(TRIM($1)) AND LOWER(TRIM(role)) = 'worker' AND LOWER(employee_id) = ANY($2::text[]) AND last_login_at IS NULL`,
          [factoryCode, [...removeIds]]
        );
      } else {
        this.memDb.users = (this.memDb.users || []).filter(
          (u) =>
            !(
              String(u.factory_code || '').trim().toLowerCase() === String(factoryCode || '').trim().toLowerCase() &&
              String(u.role || '').toLowerCase() === 'worker' &&
              u.employee_id &&
              removeIds.has(String(u.employee_id).toLowerCase()) &&
              !u.last_login_at
            )
        );
      }
    }

    const baselineWorkers = createInitialFactoryState(factoryCode).workers;
    const registeredNonUploaded = (state.teamRoster || []).filter(
      (r) => r.role === 'worker' && !String(r.source || '').startsWith('Uploaded (') && r.employeeId
    );
    state.workers = baselineWorkers.map((w) => ({ ...w }));

    // Ensure every user-created / active DB worker account remains preserved in state.workers
    let dbWorkers = [];
    if (this.mode === 'postgres') {
      const res = await this.pool.query(
        `SELECT employee_id, email, full_name, sector, skills, shift, created_at, last_login_at
         FROM users WHERE LOWER(TRIM(factory_code)) = LOWER(TRIM($1)) AND LOWER(TRIM(role)) = 'worker'`,
        [factoryCode]
      );
      dbWorkers = res.rows;
    } else {
      dbWorkers = (this.memDb.users || []).filter(
        (u) =>
          String(u.factory_code || '').trim().toLowerCase() === String(factoryCode || '').trim().toLowerCase() &&
          String(u.role || '').toLowerCase() === 'worker'
      );
    }

    for (const u of dbWorkers) {
      if (!u.employee_id) continue;
      if (!state.workers.some((w) => w.employeeId.toLowerCase() === u.employee_id.toLowerCase())) {
        state.workers.push({
          employeeId: u.employee_id,
          email: u.email || null,
          fullName: u.full_name,
          skill: (Array.isArray(u.skills) && u.skills[0]) || 'Fabricator',
          qualification: 'Certified Operator',
          experienceYears: 3,
          sector: u.sector || 'Sector A — Fabrication',
          site: 'Site A',
          shift: u.shift || 'Day',
          availability: 'Available',
          attendance: 'Present',
          assignedMachineId: null,
          assignedTaskId: null,
          joinedAt: u.created_at ? new Date(u.created_at).toISOString() : now,
          hasLoggedIn: Boolean(u.last_login_at),
          lastLoginAt: u.last_login_at ? new Date(u.last_login_at).toISOString() : null,
        });
      }
    }

    for (const r of registeredNonUploaded) {
      if (!state.workers.some((w) => w.employeeId.toLowerCase() === r.employeeId.toLowerCase())) {
        state.workers.push({
          employeeId: r.employeeId,
          fullName: r.fullName,
          skill: r.skill || 'Fabricator',
          qualification: 'Certified Operator',
          experienceYears: 3,
          sector: r.zone || 'Sector A — Fabrication',
          site: 'Site A',
          shift: r.shift || 'Day',
          availability: 'Available',
          attendance: 'Present',
          assignedMachineId: null,
          assignedTaskId: null,
          joinedAt: r.joinedAt,
        });
      }
    }

    state.teamRoster = (state.teamRoster || []).filter((r) => !String(r.source || '').startsWith('Uploaded ('));
    if (removeIds.size > 0) {
      for (const m of state.machines || []) {
        if (Array.isArray(m.assignedMembers)) {
          m.assignedMembers = m.assignedMembers.filter((id) => !removeIds.has(String(id || '').toLowerCase()));
        }
      }
    }

    state.workerMeta = {
      isCustom: false,
      modeLabel: 'Current Registered Database Workers',
      filename: null,
      uploadedCount: 0,
      uploadedEmployeeIds: [],
      uploadedAt: null,
      uploadedBy: null,
    };

    if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
    state.managerNotifications.unshift({
      id: `MNF-WRST-${Date.now().toString().slice(-5)}`,
      type: 'WORKERS_CSV_REMOVED',
      severity: 'Nominal',
      title: 'Removed Workers CSV & Restored Default Roster',
      message: `${actorLabel || 'Manager'} removed custom uploaded worker CSV data and restored baseline database workers across all views.`,
      verified: true,
      createdAt: now,
    });

    await this.saveFactoryState(factoryCode, state);
    return state;
  }

  async createUser({ role, factoryCode, employeeId, email, fullName, sector, skills, shift, password }) {
    const passwordHash = hashPassword(password);
    let createdUser;
    if (this.mode === 'postgres') {
      const res = await this.pool.query(
        `INSERT INTO users (role, factory_code, employee_id, email, full_name, sector, skills, shift, password_hash, last_login_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, NOW())
         RETURNING *`,
        [role, factoryCode, employeeId || null, email || null, fullName, sector || null, JSON.stringify(skills || []), shift || 'Day', passwordHash]
      );
      createdUser = res.rows[0];
    } else {
      if (employeeId && this.memDb.users.some((u) => (u.employee_id || '').toLowerCase() === employeeId.toLowerCase())) {
        const err = new Error('Employee ID already exists');
        err.code = '23505';
        throw err;
      }
      if (email && this.memDb.users.some((u) => (u.email || '').toLowerCase() === email.toLowerCase())) {
        const err = new Error('Email already exists');
        err.code = '23505';
        throw err;
      }

      createdUser = {
        id: (this.memDb.users[this.memDb.users.length - 1]?.id || 0) + 1,
        role,
        factory_code: factoryCode,
        employee_id: employeeId || null,
        email: email || null,
        full_name: fullName,
        sector: sector || null,
        skills: skills || [],
        shift: shift || 'Day',
        availability: 'Available',
        password_hash: passwordHash,
        created_at: new Date().toISOString(),
        last_login_at: new Date().toISOString(),
      };
      this.memDb.users.push(createdUser);
    }

    // Sync newly joined workers & supervisors into shared factory state (teamRoster + worker allocation + notification)
    if (role === 'worker' || role === 'supervisor') {
      const state = await this.getFactoryState(factoryCode);
      if (!Array.isArray(state.teamRoster)) state.teamRoster = [];
      const joinedAt = createdUser.created_at ? new Date(createdUser.created_at).toISOString() : new Date().toISOString();
      const identifier = email || employeeId || `USR-${createdUser.id}`;
      const existingIdx = state.teamRoster.findIndex(
        (r) => String(r.identifier || '').toLowerCase() === String(identifier).toLowerCase()
      );
      const rosterEntry = {
        id: createdUser.id,
        fullName,
        role,
        identifier,
        employeeId: employeeId || null,
        email: email || null,
        factoryCode,
        zone: sector || 'Sector A — Fabrication',
        skill: (skills && skills[0]) || (role === 'supervisor' ? 'Sector Supervisor' : 'Fabricator'),
        shift: shift || 'Day',
        joinedAt,
        isNew: true,
        source: 'Registered Account',
      };
      if (existingIdx >= 0) {
        state.teamRoster[existingIdx] = rosterEntry;
      } else {
        state.teamRoster.unshift(rosterEntry);
      }

      if (role === 'worker' && employeeId && !state.workers.some((w) => w.employeeId.toLowerCase() === employeeId.toLowerCase())) {
        const targetMachine = state.machines.find((m) => m.id === 'M-201') || state.machines[0];
        if (targetMachine && !targetMachine.assignedMembers.includes(employeeId)) {
          targetMachine.assignedMembers.push(employeeId);
        }
        state.workers.push({
          employeeId,
          fullName,
          skill: (skills && skills[0]) || 'Fabricator',
          qualification: 'Certified Operator',
          experienceYears: 3,
          sector: (targetMachine && targetMachine.sector) || sector || 'Sector A — Fabrication',
          site: 'Site A',
          shift: shift || 'Day',
          availability: 'Available',
          attendance: 'Present',
          assignedMachineId: targetMachine ? targetMachine.id : null,
          assignedTaskId: null,
          joinedAt,
        });
      }

      if (!Array.isArray(state.managerNotifications)) state.managerNotifications = [];
      state.managerNotifications.unshift({
        id: `MNF-JOIN-${Date.now().toString().slice(-5)}`,
        type: 'NEW_PERSONNEL_JOINED',
        severity: 'Medium',
        title: `New ${role === 'supervisor' ? 'Supervisor' : 'Worker'} Joined: ${fullName}`,
        message: `${fullName} (${identifier}) registered for Factory ${factoryCode} • ${sector || 'Sector A — Fabrication'} (${shift || 'Day'} shift).`,
        verified: false,
        createdAt: joinedAt,
      });

      await this.saveFactoryState(factoryCode, state);
    }

    if (this.mode !== 'postgres') {
      this._saveFileDb();
    }
    return createdUser;
  }

  async listPersonnelRoster(factoryCode, stateSnapshot = null) {
    const state = stateSnapshot || (await this.getFactoryState(factoryCode));
    const merged = new Map();
    const nowMs = Date.now();
    const oneDayMs = 24 * 60 * 60 * 1000;
    const workerByEmp = new Map((state.workers || []).map((w) => [String(w.employeeId || '').toLowerCase(), w]));
    const findMachineForEmp = (empId) => {
      if (!empId) return null;
      const w = workerByEmp.get(String(empId).toLowerCase());
      if (w?.assignedMachineId && (state.machines || []).some((m) => m.id === w.assignedMachineId)) {
        return w.assignedMachineId;
      }
      const m = (state.machines || []).find((mach) =>
        (mach.assignedMembers || []).some((id) => String(id).toLowerCase() === String(empId).toLowerCase())
      );
      return m ? m.id : null;
    };

    const activeUserIds = new Set();
    let registeredUsers = [];
    if (this.mode === 'postgres') {
      const res = await this.pool.query(
        `SELECT u.id, u.role, u.factory_code, u.employee_id, u.email, u.full_name, u.sector, u.skills, u.shift, u.availability, u.created_at, u.last_login_at,
                EXISTS (SELECT 1 FROM user_sessions s WHERE s.user_id = u.id AND s.expires_at > NOW()) AS has_active_session
         FROM users u
         WHERE LOWER(TRIM(u.factory_code)) = LOWER(TRIM($1))
           AND LOWER(TRIM(u.role)) IN ('worker', 'supervisor')
         ORDER BY u.created_at DESC`,
        [factoryCode]
      );
      registeredUsers = res.rows;
      for (const r of registeredUsers) {
        if (r.has_active_session) activeUserIds.add(r.id);
      }
    } else {
      const normFc = String(factoryCode || '').trim().toLowerCase();
      for (const s of this.memDb.sessions || []) {
        if ((Date.parse(s.expires_at) || 0) > nowMs) activeUserIds.add(s.user_id);
      }
      registeredUsers = (this.memDb.users || [])
        .filter(
          (u) =>
            String(u.factory_code || '').trim().toLowerCase() === normFc &&
            ['worker', 'supervisor'].includes(String(u.role || '').trim().toLowerCase())
        )
        .map((u) => ({ ...u, has_active_session: activeUserIds.has(u.id) }));
    }

    const presenceMap = state.presenceByUser && typeof state.presenceByUser === 'object' ? state.presenceByUser : {};
    const uploadedCsvOnlyKeys = new Set();
    for (const r of state.teamRoster || []) {
      if (String(r.source || '').startsWith('Uploaded (')) {
        const rk = String(r.employeeId || r.identifier || r.email || '').trim().toLowerCase();
        if (rk) uploadedCsvOnlyKeys.add(rk);
      }
    }

    for (const u of registeredUsers) {
      const identifier = u.email || u.employee_id || `USR-${u.id}`;
      const joinedAt = u.created_at ? new Date(u.created_at).toISOString() : new Date().toISOString();
      const ageMs = nowMs - (Date.parse(joinedAt) || nowMs);
      const lastLoginAt = u.last_login_at ? new Date(u.last_login_at).toISOString() : null;
      const key = String(u.employee_id || u.email || `usr-${u.id}`).trim().toLowerCase();
      const hasSessionOrLogin = Boolean(lastLoginAt || u.has_active_session);
      const isCsvPending = !hasSessionOrLogin && uploadedCsvOnlyKeys.has(key);
      const isAccountActive = hasSessionOrLogin || !isCsvPending;

      // Strict real-time presence: ONLY true when an active authenticated session or explicit online presence exists
      const pRec = presenceMap[key] || presenceMap[String(identifier).trim().toLowerCase()] || null;
      const isOnline = pRec ? Boolean(pRec.isOnline) : Boolean(u.has_active_session);
      const sw = u.employee_id ? workerByEmp.get(String(u.employee_id).toLowerCase()) : null;
      const availability = pRec?.availability || sw?.availability || u.availability || (isOnline ? 'Available' : 'Offline');
      const presenceStatus = isOnline
        ? (availability === 'Unavailable' ? 'Unavailable' : 'Online')
        : 'Offline';

      merged.set(key, {
        id: u.id,
        fullName: u.full_name,
        role: String(u.role || 'worker').toLowerCase(),
        identifier,
        employeeId: u.employee_id || null,
        email: u.email || null,
        factoryCode: u.factory_code,
        zone: u.sector || 'Sector A — Fabrication',
        skill: (Array.isArray(u.skills) && u.skills[0]) || (String(u.role).toLowerCase() === 'supervisor' ? 'Sector Supervisor' : 'Fabricator'),
        shift: u.shift || 'Day',
        joinedAt,
        lastLoginAt: lastLoginAt || (isAccountActive ? joinedAt : null),
        hasLoggedIn: isAccountActive,
        portalStatus: isAccountActive ? 'Active / Logged In' : 'Pending Portal Login',
        isOnline,
        availability,
        presenceStatus,
        isRegisteredDb: true,
        assignedMachineId: findMachineForEmp(u.employee_id),
        isNew: ageMs <= oneDayMs,
        source: isCsvPending ? 'Uploaded CSV Roster' : 'Registered Database User',
      });
    }

    for (const r of state.teamRoster || []) {
      const key = String(r.employeeId || r.email || r.identifier || r.fullName).trim().toLowerCase();
      if (!merged.has(key)) {
        const ageMs = nowMs - (Date.parse(r.joinedAt) || nowMs);
        const isCsvPending = String(r.source || '').startsWith('Uploaded (') && !r.hasLoggedIn && !r.lastLoginAt;
        const isAccountActive = !isCsvPending;
        const pRec = presenceMap[key] || null;
        const isOnline = pRec ? Boolean(pRec.isOnline) : false;
        const availability = pRec?.availability || r.availability || (isOnline ? 'Available' : 'Offline');
        const presenceStatus = isOnline
          ? (availability === 'Unavailable' ? 'Unavailable' : 'Online')
          : 'Offline';
        merged.set(key, {
          ...r,
          hasLoggedIn: isAccountActive,
          portalStatus: isAccountActive ? 'Active / Logged In' : 'Pending Portal Login',
          isOnline,
          availability,
          presenceStatus,
          isRegisteredDb: true,
          assignedMachineId: findMachineForEmp(r.employeeId),
          isNew: Boolean(r.isNew) || ageMs <= oneDayMs,
        });
      }
    }

    return [...merged.values()].sort((a, b) => {
      if (Boolean(a.isOnline) !== Boolean(b.isOnline)) return a.isOnline ? -1 : 1;
      if (a.hasLoggedIn !== b.hasLoggedIn) return a.hasLoggedIn ? -1 : 1;
      if (a.isNew !== b.isNew) return a.isNew ? -1 : 1;
      return (Date.parse(b.joinedAt) || 0) - (Date.parse(a.joinedAt) || 0);
    });
  }

  async createSession(userId) {
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    if (this.mode === 'postgres') {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashToken(rawToken);
      await this.pool.query(
        'INSERT INTO user_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
        [userId, tokenHash, expiresAt]
      );
      await this.pool.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [userId]);
      return rawToken;
    }

    const u = this.memDb.users.find((x) => x.id === userId);
    const rawToken = u ? signStatelessSession(u) : crypto.randomBytes(32).toString('hex');
    const tokenHash = hashToken(rawToken);
    this.memDb.sessions.push({ token_hash: tokenHash, user_id: userId, expires_at: expiresAt });
    if (u) u.last_login_at = new Date().toISOString();
    this._saveFileDb();
    return rawToken;
  }

  async getUserBySession(rawToken) {
    if (!rawToken) return null;
    const tokenHash = hashToken(rawToken);
    if (this.mode === 'postgres') {
      const res = await this.pool.query(
        `SELECT u.* FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
        [tokenHash]
      );
      return res.rows[0] || null;
    }

    if (Array.isArray(this.memDb.revokedTokens) && this.memDb.revokedTokens.includes(tokenHash)) {
      return null;
    }
    const nowMs = Date.now();
    const sess = this.memDb.sessions.find((s) => s.token_hash === tokenHash && Date.parse(s.expires_at) > nowMs);
    if (sess) {
      const found = this.memDb.users.find((u) => u.id === sess.user_id);
      if (found) return found;
    }
    // Cross-container serverless session fallback (when another instance signed the cookie)
    return verifyStatelessSession(rawToken);
  }

  async deleteSession(rawToken) {
    if (!rawToken) return;
    const tokenHash = hashToken(rawToken);
    if (this.mode === 'postgres') {
      await this.pool.query('DELETE FROM user_sessions WHERE token_hash = $1', [tokenHash]);
      return;
    }
    if (!Array.isArray(this.memDb.revokedTokens)) this.memDb.revokedTokens = [];
    this.memDb.revokedTokens.push(tokenHash);
    this.memDb.sessions = this.memDb.sessions.filter((s) => s.token_hash !== tokenHash);
    this._saveFileDb();
  }

  async getFactoryState(factoryCode) {
    let state;
    if (this.mode === 'postgres') {
      const res = await this.pool.query('SELECT state_json FROM operational_state WHERE factory_code = $1', [factoryCode]);
      if (res.rowCount > 0) {
        state = res.rows[0].state_json;
      } else {
        state = createInitialFactoryState(factoryCode);
        await this.saveFactoryState(factoryCode, state);
      }
    } else {
      if (!this.memDb.factoryStates[factoryCode]) {
        this.memDb.factoryStates[factoryCode] = createInitialFactoryState(factoryCode);
        this._saveFileDb();
      }
      state = this.memDb.factoryStates[factoryCode];
    }
    if (!Array.isArray(state.roleNotifications)) state.roleNotifications = [];
    if (!Array.isArray(state.workerDispatches)) state.workerDispatches = [];
    if (!Array.isArray(state.companyIntegrations)) state.companyIntegrations = [];
    if (!state.fleetMeta) {
      state.fleetMeta = {
        isCustom: false,
        modeLabel: 'Default Demo Data — Sample Fleet',
        filename: null,
        machineCount: (state.machines || []).length,
        uploadedAt: null,
        uploadedBy: null,
      };
    }
    if (!state.workerMeta) {
      state.workerMeta = {
        isCustom: false,
        modeLabel: 'Current Registered Database Workers',
        filename: null,
        uploadedCount: 0,
        uploadedAt: null,
        uploadedBy: null,
      };
    }
    if (!state.presenceByUser || typeof state.presenceByUser !== 'object') state.presenceByUser = {};
    if (!state.liveDemandRate) {
      state.liveDemandRate = state.tataLiveDemand || createInitialFactoryState(factoryCode).liveDemandRate;
      delete state.tataLiveDemand;
    }
    return state;
  }

  async hasActiveSessionForUser(userId) {
    if (!userId) return false;
    if (this.mode === 'postgres') {
      const res = await this.pool.query(
        'SELECT 1 FROM user_sessions WHERE user_id = $1 AND expires_at > NOW() LIMIT 1',
        [userId]
      );
      return res.rowCount > 0;
    }
    const nowMs = Date.now();
    return (this.memDb.sessions || []).some(
      (s) => s.user_id === userId && (Date.parse(s.expires_at) || 0) > nowMs
    );
  }

  async updateUserAvailabilityInDb(factoryCode, employeeId, availability) {
    if (!employeeId) return;
    if (this.mode === 'postgres') {
      await this.pool.query(
        `UPDATE users SET availability = $1 WHERE LOWER(TRIM(factory_code)) = LOWER(TRIM($2)) AND LOWER(employee_id) = LOWER($3)`,
        [availability, factoryCode, employeeId]
      );
      return;
    }
    const u = (this.memDb.users || []).find(
      (x) =>
        String(x.factory_code || '').trim().toLowerCase() === String(factoryCode || '').trim().toLowerCase() &&
        String(x.employee_id || '').toLowerCase() === String(employeeId).toLowerCase()
    );
    if (u) {
      u.availability = availability;
      this._saveFileDb();
    }
  }

  async saveFactoryState(factoryCode, stateJson) {
    if (this.mode === 'postgres') {
      await this.pool.query(
        `INSERT INTO operational_state (factory_code, state_json, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (factory_code) DO UPDATE SET state_json = EXCLUDED.state_json, updated_at = NOW()`,
        [factoryCode, JSON.stringify(stateJson)]
      );
    } else {
      this.memDb.factoryStates[factoryCode] = stateJson;
      this._saveFileDb();
    }
    if (typeof this.onFactoryStateSaved === 'function') {
      try {
        this.onFactoryStateSaved(factoryCode, stateJson);
      } catch (_) {}
    }
  }

  async appendAuditLog({ factoryCode, actorId, actorRole, actorLabel, eventType, details }) {
    if (this.mode === 'postgres') {
      await this.pool.query(
        `INSERT INTO audit_logs (factory_code, actor_id, actor_role, actor_label, event_type, details)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [factoryCode, actorId || null, actorRole || null, actorLabel || null, eventType, JSON.stringify(details || {})]
      );
      return;
    }
    this.memDb.auditLogs.push({
      id: this.memDb.auditLogs.length + 1,
      factoryCode,
      actorId,
      actorRole,
      actorLabel,
      eventType,
      details: details || {},
      createdAt: new Date().toISOString(),
    });
    if (this.memDb.auditLogs.length > 500) {
      this.memDb.auditLogs = this.memDb.auditLogs.slice(-500);
    }
    this._saveFileDb();
  }

  async getAuditLogs(factoryCode, limit = 40) {
    if (this.mode === 'postgres') {
      const res = await this.pool.query(
        'SELECT * FROM audit_logs WHERE factory_code = $1 ORDER BY id DESC LIMIT $2',
        [factoryCode, limit]
      );
      return res.rows;
    }
    return this.memDb.auditLogs.filter((l) => l.factoryCode === factoryCode).slice(-limit).reverse();
  }
}

module.exports = {
  StorageManager,
  DEMO_SPECIALIST_WORKERS,
  getDefaultDemoMachines,
  hashPassword,
  verifyPassword,
  createInitialFactoryState,
};
