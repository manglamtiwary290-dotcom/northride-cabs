const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const backupFile = process.argv[2];
if (!backupFile) {
  console.error('Usage: node scripts/restore-db.js <path-to-backup.sqlite>');
  process.exit(1);
}

const resolvedBackup = path.resolve(backupFile);
if (!fs.existsSync(resolvedBackup)) {
  console.error('Backup file does not exist:', resolvedBackup);
  process.exit(1);
}

const dbPath = process.env.DATABASE_PATH || path.join(__dirname, '..', 'northride.sqlite');

async function run() {
  // Verify backup is readable before touching active DB
  const src = new Database(resolvedBackup, { readonly: true });
  const tables = src.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name);
  if (!tables.includes('bookings') || !tables.includes('users')) {
    src.close();
    throw new Error('Backup file is missing required NorthRide tables.');
  }

  // Take a safety snapshot of current DB first if it exists
  if (fs.existsSync(dbPath)) {
    const safetyDir = path.join(__dirname, '..', 'backups');
    fs.mkdirSync(safetyDir, { recursive: true });
    const safetyFile = path.join(safetyDir, `pre-restore-safety-${Date.now()}.sqlite`);
    const current = new Database(dbPath, { readonly: true });
    await current.backup(safetyFile);
    current.close();
    console.log('Safety snapshot of current DB saved to:', safetyFile);
  }

  await src.backup(dbPath);
  src.close();
  console.log('Database restored successfully from:', resolvedBackup, 'to:', dbPath);
}

run().catch(err => {
  console.error('Restore failed:', err.message);
  process.exit(1);
});
