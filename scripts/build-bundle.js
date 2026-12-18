const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FILES = [
  'auth.html',
  'factoryguard.html',
  'synthesis_matured_ai_application_shell.html',
  'data/factoryguard_edge_cases.csv',
  'public/fg-i18n-fx.js',
];

const bundle = {};
for (const rel of FILES) {
  const full = path.join(ROOT, rel);
  if (fs.existsSync(full)) {
    bundle[rel] = fs.readFileSync(full, 'utf8');
  }
}

const outPath = path.join(ROOT, 'src', 'htmlFallback.json');
fs.writeFileSync(outPath, JSON.stringify(bundle), 'utf8');
console.log('Generated src/htmlFallback.json with keys:', Object.keys(bundle));
