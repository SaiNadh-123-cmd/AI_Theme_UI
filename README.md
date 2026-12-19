# FactoryGuard AI — Intelligent Manufacturing Disruption Early Warning & Operational Decision Support Platform

[![Live Demo](https://img.shields.io/badge/Live%20Demo-ai--theme--ui.vercel.app-007CC3?style=for-the-badge&logo=vercel)](https://ai-theme-ui.vercel.app/signin)
[![Tests](https://img.shields.io/badge/Tests-20%2F20%20Passing-10B981?style=for-the-badge)](./tests/factoryguard.test.js)
[![Node.js](https://img.shields.io/badge/Node.js-Express%20%2B%20PostgreSQL-38BDF8?style=for-the-badge)](./src/server.js)

**Live Application:** [https://ai-theme-ui.vercel.app/signin](https://ai-theme-ui.vercel.app/signin)

**FactoryGuard AI (AI Inventory)** is an AI-enabled production disruption early warning, workforce coordination, and predictive operational decision-support platform built for modern manufacturing plants. Rather than acting as a passive monitoring dashboard, it operates as a closed-loop system that **detects problems early, understands cross-order dependencies, recommends feasible corrective actions, and coordinates the exact specialists responsible for resolving them.**

---

## 1. Live Demo Access

Open the live portal at **[https://ai-theme-ui.vercel.app/signin](https://ai-theme-ui.vercel.app/signin)**

| Credential | Value |
| :--- | :--- |
| **Factory Code** | `988573` |
| **Manager Authorization Code** (8-digit) | `98857368` |

### Sample Specialist Worker Directory (6 Roles)
| Specialty | Employee ID | Password |
| :--- | :--- | :--- |
| **Fabricator** | `EMP-101` | `worker101` |
| **Electrician** | `EMP-102` | `worker102` |
| **Mechanical Technician** | `EMP-112` | `worker112` |
| **Hydraulics Specialist** | `EMP-129` | `worker129` |
| **Welder** | `EMP-120` | `worker120` |
| **Quality Inspector** | `EMP-107` | `worker107` |

---

## 2. Core Product Philosophy (4-Stage Intelligence Loop)

1. **Detect** — Continuously identifies abnormal operational signals (temperature spikes, vibration breaches, declining output, material shortfalls, rising defect rates, skill shortages, and approaching deadlines).
2. **Understand** — Maps every risk across linked machines, production orders, sectors, material constraints, and workforce availability using real identifiers.
3. **Decide** — Prioritizes disruptions with a transparent **35 / 25 / 25 / 15** deterministic triage formula (`Severity 35% + Evidence 25% + Impact 25% + Urgency 15%`) and generates feasible recovery actions.
4. **Coordinate** — Routes alerts strictly to matching specialists, tracks acknowledgement (`Accept & Go` / `Reject`), triggers SLA-based AI fallback if unresolved, escalates critical issues, and records resolutions in real time.

---

## 3. Key Features

### Role-Based Access Control (RBAC)
- **Plant Manager:** Full plant health overview, fleet & worker CSV uploads, 20-day company predictive growth analytics, risk prioritization, SLA verification/override, team roster, escalations, and threshold configuration.
- **Production Supervisor:** Sector operations, AI Operations Chatbot for instant fault logging and role dispatch, worker coordination, and escalation management.
- **Worker / Technician:** Clean, focused single-view **Worker Operations Overview** showing only their skill-matched machines, shift schedule, live alerts, and actionable `Accept & Go` / `Reject` work-order dispatches (with management-only financial analytics hidden).

### Real-Time Operational Synchronization
- **Server-Sent Events (`GET /api/events`)** broadcast state updates instantly across all logged-in Manager, Supervisor, and Worker sessions.
- When a Supervisor reports *"Machine 16 is not working"* via the AI Ops Chatbot, `M-16` immediately switches to `Offline / Maintenance Required` across every role's view, creates a persistent escalation ticket, and dispatches the matching specialist.

### Dynamic Machine Fleet & Worker Roster CSV/JSON Upload
- **Custom Machine Fleet (`01 OVERVIEW` & `05 MACHINES`)**: Upload any `.csv` or `.json` fleet file (with downloadable sample templates) to dynamically replace the default 20-machine sample fleet across the entire app, updating KPI counts and telemetry cards in real time.
- **Dynamic Status Recognition**: Automatically recognizes and color-codes `Operational` (Emerald), `Under Maintenance` (Amber), `Electrical Fault` (Rose), `Hydraulic Failure` (Orange), and any custom future status string in the CSV.
- **Worker Roster Sync (`06 WORKFORCE`, `07 TEAM ROSTER`, `08 WORKER PORTAL`)**: Upload `.csv` / `.json` worker rosters to populate the database and reconcile machine assignments. Newly logged-in workers are automatically registered and skill-matched to machines needing crew.
- **One-Click Non-Destructive Resets**: Dedicated **`Remove CSV & Restore Default`** and **`Reset to Default`** controls restore demo baselines without logging users out or deleting real user-created Supervisor or Worker accounts.

### Strict Skill-Matched Specialist Dispatch
- Zero generic fallback: non-operational machines are routed strictly to the matching specialist from the active Team Roster:
  - `Electrical Fault` / `Electrician` → **Priya Nair (`EMP-102`)**
  - `Hydraulic Failure` / `Hydraulics Specialist` → **Sandeep Yadav (`EMP-129`)**
  - `Under Maintenance` / `Mechanical Technician` → **Rahul Sharma (`EMP-112`)**
  - `Welder` → **Manoj Kumar (`EMP-120`)**
  - `Quality Inspector` → **Meera Krishnan (`EMP-107`)**
  - `Fabricator` → **Arjun Verma (`EMP-101`)**
- Includes persistent role-based notification broadcasts so even newly created specialist accounts immediately see pending alerts for their role.

### Company Intelligence & 20-Day Predictive Growth Engine (`12 PREDICTIONS & IMPACT`)
- **Interactive Company Selector & Live Search**: Quick-select chips synced with the bottom `SIMULATED LIVE FEED` ticker (`NVDA`, `AAPL`, `MSFT`, `AMZN`, `GOOGL`, `META`, `TSLA`, `AVGO`, `TSM`, `LLY`), plus search for any custom company.
- **20-Day KPIs**: Projected 20-day demand & growth rate, required workers vs. current registered roster delta, active customer run-rate & throughput utilization, and cost-per-unit benchmark.
- **AI Recommended Actions ("What To Do Next")**: 4 prioritized, plain-language operational steps covering staffing gaps, fault recovery, overflow shift activation, and margin protection.
- **3 Interactive Dark-Glass Charts**:
  - **Bar Graph**: Daily projected demand vs. plant capacity over 20 days.
  - **Density / Area Plot**: Demand growth trajectory with confidence probability envelope.
  - **Donut Chart**: Workforce allocation across all 6 specialist skills.
- **Secondary CSV Analytics Tab**: Upload any business/operational CSV to auto-generate Bar/Pie charts and Today vs. Tomorrow demand forecasts.

### Additional Enterprise Capabilities
- **Live Ambient Temperature Monitoring (`TEMP_API`)**: Secure server-side weather API route with browser geolocation (`Enable Location`) and automatic fallback to **Guntur, Andhra Pradesh, India** (`16.3067, 80.4365`), powering live updating thermal graphs and animated industrial machine icons.
- **10 Indian Languages**: Persistent post-login language switcher supporting English, Hindi, Telugu, Tamil, Kannada, Malayalam, Odia, Marathi, Bengali, and Gujarati.
- **Dedicated PostgreSQL Persistence + Serverless Resilience**: Uses PostgreSQL (`factoryguard_ai_db` / `DATABASE_URL`) when configured, with automatic fallback to file storage and bundled HTML assets (`src/htmlFallback.json`) for reliable Vercel deployments.
- **13 Integrated Modules**:
  `01 OVERVIEW` · `02 RISKS & GRAPH` · `03 ORDERS & DEMAND` · `04 RECOVERY` · `05 MACHINES` · `06 WORKFORCE` · `07 TEAM ROSTER` · `08 WORKER PORTAL` · `09 ACTIONS` · `10 ESCALATIONS` · `11 CSV & LOGS` · `12 PREDICTIONS & IMPACT` · `13 THRESHOLDS`

---

## 4. Advantages Over Traditional Manufacturing Tools

| Traditional Approach | FactoryGuard AI Advantage |
| :--- | :--- |
| Fragmented spreadsheets & delayed shift handovers | Single shared operational state synced live via SSE across all roles |
| Reactive repairs after a machine breaks down | Early anomaly detection + transparent **35/25/25/15** risk prioritization |
| Generic broadcast messages sent to every employee | Strict skill-matched dispatch routing to the exact qualified specialist |
| Static, read-only charts with no action plan | Actionable **Recovery Plans**, **SLA-backed AI fallback**, and **20-day prescriptive actions** |
| Hardcoded demo data that breaks on custom files | Dynamic CSV/JSON parsing for machines, workers, statuses, and forecasts with safe one-click resets |
| English-only desktop dashboards | **10 Indian languages**, role-isolated mobile-friendly Worker Portal, and high-contrast obsidian glass UI |

---

## 5. Advancements & Engineering Improvements

- **Deterministic Core + Grounded AI Explanation Engine**: Core risk scoring and recovery math remain 100% deterministic; if the LLM API is unavailable or rate-limited, the platform continues operating smoothly with rule-based insights and clear status labeling.
- **Zero-False-Alert Default State**: Missing sensor readings are explicitly marked **`Unavailable`** rather than zero-risk, and default demo fleets never trigger false worker-database mismatch banners.
- **SLA Timeout Autonomous Fallback**: When a worker reports a machine problem and the Manager SLA window expires, FactoryGuard AI automatically rebalances workload to healthy backup machines and notifies affected personnel.
- **Clean, Non-Overlapping Dual Navigation Shell**: Unclipped top brand header (`AI INVENTORY // FACTORYGUARD AI`) with utilities cleanly right-aligned, while the glowing 5-item primary jury shortcut bar sits neatly above the 13-item sub-bar.
- **Isolated Background Layering**: Dedicated `z-0` animated WebGL/video backdrop keeps all foreground typography, KPI cards, forms, and live market feed panels completely crisp and static.
- **Account Preservation on Reset**: Removing temporary CSV uploads clears only CSV-only rows and preserves all real user-created Supervisor and Worker accounts in the database.

---

## 6. How It Increases Productivity & Reduces Risk

### Increasing Productivity
- **Eliminates Dispatch Delays**: Instant parsing of floor issues from the Supervisor AI Chatbot routes the right specialist (`Electrician`, `Hydraulics Specialist`, `Mechanical Technician`, etc.) in seconds instead of manual phone trees.
- **Maximizes Machine Utilization**: Automatic workload rebalancing shifts production away from faulted units to compatible online machines with free capacity.
- **Proactive Workforce Planning**: The 20-day forecast highlights exact staffing deltas against the current registered database roster before peak demand bottlenecks hit.
- **Multilingual Floor Adoption**: Supporting 10 Indian languages reduces miscommunication and speeds up response times for frontline workers.

### Reducing Risk
- **Multi-Category Early Warning**: Tracks Machine, Material, Quality, Workforce, and Delivery risks simultaneously with linked dependency graphs.
- **Complete Audit Trail**: Every action status change, escalation, CSV upload, reset, and login event is logged with actor identity and timestamp.
- **Human-in-the-Loop Safety**: All machine integrations are read-only; critical operational changes support manager verification and override.
- **Strict Data Isolation**: Factory-level authorization, hashed passwords (`scrypt`), signed sessions, and role-based API guards prevent unauthorized cross-role or cross-factory access.

---

## 7. How Much Damage It Prevents

In manufacturing environments, unplanned downtime, late deliveries, and misaligned staffing create compounding financial losses. Below is how FactoryGuard AI helps quantify and reduce operational exposure *(note: observed, estimated, and simulated metrics are strictly separated inside the app—realized savings are only claimed when backed by recorded outcomes)*:

| Risk Area | Typical Operational Exposure | How FactoryGuard AI Prevents Damage |
| :--- | :--- | :--- |
| **Unplanned Machine Downtime** | Cascading line stoppages when thermal/vibration anomalies go unnoticed | Detects threshold breaches early and triggers **SLA auto-rebalancing** to healthy backup machines before total failure |
| **Response Time Lag** | Baseline **42 min** average disruption response (tracked in-app against observed ack time) | Instant SSE alerts + strict specialist routing cut acknowledgement and mobilization latency dramatically |
| **Missed Customer Deadlines** | Contract penalties and order value at risk (`$190K–$480K` per Tier-1/Enterprise sample customer) | Linked dependency graphs flag at-risk orders early so managers can activate overflow shifts before Day-20 bottlenecks |
| **Quality & Defect Scrap** | Repeated out-of-spec batches when defect rates rise unchecked | Tracks defect ratios accurately (never confusing counts with percentages) and dispatches **Quality Inspectors** proactively |
| **Staffing & Over-Allocation** | Uncovered critical machines or double-booked technicians during surges | Identifies exact skill shortfalls (`Required − Available`), prevents double allocation, and alerts eligible off-shift reserves |

---

## 8. Tech Stack & Project Structure

- **Backend**: Node.js, Express (`src/server.js`), Server-Sent Events (`/api/events`)
- **Database**: PostgreSQL (`db/schema.sql`, `pg`) with automatic JSON file fallback (`src/store.js`)
- **Engines**:
  - `src/engines/riskEngine.js` — Deterministic 35/25/25/15 risk scoring & recovery planning
  - `src/engines/autonomousEngine.js` — SLA auto-decision, strict skill-matched dispatch, 20-day company forecast
  - `src/engines/csvParser.js` — Edge-case CSV/JSON parser for telemetry, fleets, and worker rosters
  - `src/engines/aiEngine.js` — Server-side LLM explanation & natural-language query parser with safe fallback
- **Frontend**: `factoryguard.html` (dark obsidian glassmorphism dashboard), `auth.html` (Sign In / Sign Up), `public/fg-i18n-fx.js` (10-language localization)
- **Deployment**: Vercel serverless entrypoint (`api/index.js`, `vercel.json`) with bundled HTML fallback (`scripts/build-bundle.js` → `src/htmlFallback.json`)

---

## 9. Local Setup & Verification

```bash
# 1. Install dependencies
npm install

# 2. Configure environment variables (.env)
#    Optional: DATABASE_URL, GEMINI_API_KEY / OPENAI_API_KEY, TEMP_API, FACTORY_CODE, MANAGER_AUTH_CODE

# 3. Build the serverless HTML fallback bundle
npm run build

# 4. Run the full automated test suite (20/20 tests)
npm test

# 5. Start the local server
npm start
# Open http://localhost:8765/signin
```

---

## 10. Security & Reliability Notes

- API keys (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `TEMP_API`) and database credentials are kept strictly server-side and never exposed to client code.
- Passwords are hashed using salted `scrypt` with timing-safe comparisons (`crypto.timingSafeEqual`).
- Critical operational actions require authorized human roles and maintain an immutable audit trail.
