const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const dbPath = process.env.DATABASE_PATH || path.join(__dirname, '..', 'northride.sqlite');
const backupDir = path.join(__dirname, '..', 'backups');
fs.mkdirSync(backupDir, { recursive: true });

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const target = path.join(backupDir, `northride-backup-${stamp}.sqlite`);

async function run() {
  const db = new Database(dbPath, { readonly: true });
  try {
    await db.backup(target);
    console.log('Backup created successfully:', target);
  } finally {
    db.close();
  }
}

run().catch(err => {
  console.error('Backup failed:', err.message);
  process.exit(1);
});
