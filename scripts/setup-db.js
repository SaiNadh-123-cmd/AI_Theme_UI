/**
 * Creates the isolated PostgreSQL database (factoryguard_tcs_db)
 * without altering any existing databases, applies db/schema.sql,
 * and seeds the authorized factory registry & sample customer analytics table.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const targetDb = process.env.PGDATABASE || 'factoryguard_tcs_db';
if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(targetDb)) {
  console.error(`Invalid PGDATABASE identifier: "${targetDb}"`);
  process.exit(1);
}

const baseConfig = {
  host: process.env.PGHOST || 'localhost',
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || '',
};

async function setup() {
  const admin = new Client({ ...baseConfig, database: 'postgres' });
  await admin.connect();
  try {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [targetDb]);
    if (exists.rowCount === 0) {
      await admin.query(`CREATE DATABASE "${targetDb}"`);
      console.log(`Created isolated database: ${targetDb}`);
    } else {
      console.log(`Database ${targetDb} already exists — existing DBs left untouched.`);
    }
  } finally {
    await admin.end().catch(() => {});
  }

  const db = new Client({ ...baseConfig, database: targetDb });
  await db.connect();
  try {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
    await db.query(schema);
    const factoryCode = process.env.FACTORY_CODE || '988573';
    await db.query(
      `INSERT INTO factories (factory_code, name, location)
       VALUES ($1, 'TCS Inventory Smart Plant A', 'Pune Industrial Corridor'),
              ('774411', 'TCS Inventory Aux Plant B', 'Chennai Tech Park')
       ON CONFLICT (factory_code) DO NOTHING`,
      [factoryCode]
    );
    console.log(`Applied FactoryGuard AI schema & seeded factory registry in ${targetDb}.`);
  } finally {
    await db.end().catch(() => {});
  }
}

setup().catch((err) => {
  console.error('PostgreSQL setup error:', err.message);
  process.exit(1);
});
