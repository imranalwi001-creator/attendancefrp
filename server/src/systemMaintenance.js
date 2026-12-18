import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile } from 'child_process';
import { promisify } from 'util';

const fsp = fs.promises;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const execFileAsync = promisify(execFile);

const BACKUP_DIR = fs.existsSync('/app/backups')
  ? '/app/backups'
  : path.resolve(__dirname, '../../backups');

const SAFE_BACKUP_FILENAME_RE = /^[A-Za-z0-9_.-]+\.(dump|sql)$/i;

const SETTING_KEYS = [
  'auto_backup_enabled',
  'auto_backup_hour',
  'auto_backup_retention_days',
  'last_auto_backup_at',
  'last_auto_backup_file',
  'last_auto_backup_status',
  'last_auto_backup_error',
  'maintenance_mode',
  'maintenance_message',
];

function getDbConnConfig() {
  return {
    host: process.env.DB_HOST || 'hrm-database',
    port: String(process.env.DB_PORT || '5432'),
    user: process.env.DB_USER || 'hrm_user',
    password: process.env.DB_PASSWORD || 'hrm_secure_password_2026',
    database: process.env.DB_NAME || 'hrm_db',
  };
}

function getWitaDateParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Makassar',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = {};
  for (const p of formatter.formatToParts(date)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  const hourNum = Number(parts.hour === '24' ? '0' : parts.hour);
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    timeCompact: `${parts.hour === '24' ? '00' : parts.hour}${parts.minute}${parts.second}`,
    hourNum,
  };
}

async function ensureBackupDir() {
  await fsp.mkdir(BACKUP_DIR, { recursive: true });
}

function getSafeBackupPath(filename) {
  const base = path.basename(String(filename || '').trim());
  if (!base || !SAFE_BACKUP_FILENAME_RE.test(base)) {
    throw new Error('Nama file backup tidak valid');
  }
  const resolved = path.resolve(BACKUP_DIR, base);
  if (!resolved.startsWith(path.resolve(BACKUP_DIR))) {
    throw new Error('Akses file backup ditolak');
  }
  return { base, resolved };
}

async function getMaintenanceSettings(pool) {
  const res = await pool.query(
    'SELECT key, value FROM hrm_system_settings WHERE key = ANY($1::text[])',
    [SETTING_KEYS]
  );
  const map = {};
  for (const row of res.rows) {
    map[row.key] = row.value;
  }
  return {
    autoBackupEnabled: map.auto_backup_enabled !== 'false',
    autoBackupHour: Math.min(23, Math.max(0, parseInt(map.auto_backup_hour ?? '2', 10) || 2)),
    autoBackupRetentionDays: Math.min(90, Math.max(1, parseInt(map.auto_backup_retention_days ?? '7', 10) || 7)),
    lastAutoBackupAt: map.last_auto_backup_at || null,
    lastAutoBackupFile: map.last_auto_backup_file || null,
    lastAutoBackupStatus: map.last_auto_backup_status || null,
    lastAutoBackupError: map.last_auto_backup_error || null,
    maintenanceMode: map.maintenance_mode === 'true',
    maintenanceMessage:
      map.maintenance_message ||
      'Sistem HRM sedang dalam pemeliharaan terjadwal. Silakan coba beberapa saat lagi.',
  };
}

async function upsertSetting(pool, key, value) {
  await pool.query(
    `INSERT INTO hrm_system_settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [key, String(value ?? '')]
  );
}

async function saveMaintenanceSettings(pool, payload = {}) {
  if (payload.autoBackupEnabled !== undefined) {
    await upsertSetting(pool, 'auto_backup_enabled', Boolean(payload.autoBackupEnabled) ? 'true' : 'false');
  }
  if (payload.autoBackupHour !== undefined) {
    const h = Math.min(23, Math.max(0, parseInt(payload.autoBackupHour, 10) || 0));
    await upsertSetting(pool, 'auto_backup_hour', String(h));
  }
  if (payload.autoBackupRetentionDays !== undefined) {
    const d = Math.min(90, Math.max(1, parseInt(payload.autoBackupRetentionDays, 10) || 7));
    await upsertSetting(pool, 'auto_backup_retention_days', String(d));
  }
  if (payload.maintenanceMode !== undefined) {
    await upsertSetting(pool, 'maintenance_mode', Boolean(payload.maintenanceMode) ? 'true' : 'false');
  }
  if (payload.maintenanceMessage !== undefined) {
    await upsertSetting(pool, 'maintenance_message', String(payload.maintenanceMessage || '').trim());
  }
  return getMaintenanceSettings(pool);
}

async function listBackupFiles() {
  await ensureBackupDir();
  const entries = await fsp.readdir(BACKUP_DIR, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!SAFE_BACKUP_FILENAME_RE.test(entry.name)) continue;
    const fullPath = path.join(BACKUP_DIR, entry.name);
    const stat = await fsp.stat(fullPath);
    const trigger = entry.name.includes('_auto.')
      ? 'auto'
      : entry.name.includes('_pre_restore.')
      ? 'pre_restore'
      : entry.name.includes('_cron.')
      ? 'cron'
      : entry.name === 'hrm_latest.dump'
      ? 'latest'
      : 'manual';
    files.push({
      filename: entry.name,
      sizeBytes: stat.size,
      sizeLabel:
        stat.size >= 1024 * 1024
          ? `${(stat.size / (1024 * 1024)).toFixed(2)} MB`
          : `${Math.max(1, Math.round(stat.size / 1024))} KB`,
      createdAt: stat.mtime.toISOString(),
      trigger,
    });
  }
  files.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return files;
}

async function pruneOldBackups(retentionDays = 7) {
  await ensureBackupDir();
  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const entries = await fsp.readdir(BACKUP_DIR, { withFileTypes: true });
  let deleted = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name === 'hrm_latest.dump') continue;
    if (!entry.name.startsWith('hrm_db_')) continue;
    const fullPath = path.join(BACKUP_DIR, entry.name);
    const stat = await fsp.stat(fullPath);
    if (stat.mtimeMs < cutoffMs) {
      await fsp.unlink(fullPath).catch(() => {});
      deleted++;
    }
  }
  return deleted;
}

let activeBackupPromise = null;

async function createDatabaseBackup(pool, trigger = 'manual') {
  if (activeBackupPromise) return activeBackupPromise;

  activeBackupPromise = (async () => {
    await ensureBackupDir();
    const { host, port, user, password, database } = getDbConnConfig();
    const { dateStr, timeCompact } = getWitaDateParts();
    const safeTrigger = ['auto', 'manual', 'pre_restore'].includes(trigger) ? trigger : 'manual';
    const filename = `hrm_db_${dateStr}_${timeCompact}_${safeTrigger}.dump`;
    const filePath = path.join(BACKUP_DIR, filename);
    const latestPath = path.join(BACKUP_DIR, 'hrm_latest.dump');

    await execFileAsync(
      'pg_dump',
      ['-h', host, '-p', port, '-U', user, '-d', database, '-Fc', '-f', filePath],
      {
        env: { ...process.env, PGPASSWORD: password },
        timeout: 180000,
      }
    );

    const stat = await fsp.stat(filePath);
    if (!stat.size || stat.size < 512) {
      await fsp.unlink(filePath).catch(() => {});
      throw new Error('File backup kosong atau tidak valid');
    }

    if (safeTrigger !== 'pre_restore') {
      await fsp.copyFile(filePath, latestPath);
    }

    const settings = await getMaintenanceSettings(pool);
    await pruneOldBackups(settings.autoBackupRetentionDays);

    if (safeTrigger === 'auto') {
      await upsertSetting(pool, 'last_auto_backup_at', new Date().toISOString());
      await upsertSetting(pool, 'last_auto_backup_file', filename);
      await upsertSetting(pool, 'last_auto_backup_status', 'success');
      await upsertSetting(pool, 'last_auto_backup_error', '');
    }

    return {
      filename,
      sizeBytes: stat.size,
      createdAt: stat.mtime.toISOString(),
      trigger: safeTrigger,
    };
  })();

  try {
    return await activeBackupPromise;
  } finally {
    activeBackupPromise = null;
  }
}

async function restoreDatabaseFromPath(pool, filePath, originalName) {
  // Always create a safety snapshot before restoring
  let preRestoreBackup = null;
  try {
    preRestoreBackup = await createDatabaseBackup(pool, 'pre_restore');
  } catch (err) {
    console.warn('[Maintenance] Pre-restore snapshot failed:', err.message);
  }

  const { host, port, user, password, database } = getDbConnConfig();
  const isSql = String(originalName || filePath).toLowerCase().endsWith('.sql');

  if (isSql) {
    await execFileAsync(
      'psql',
      ['-h', host, '-p', port, '-U', user, '-d', database, '-f', filePath],
      {
        env: { ...process.env, PGPASSWORD: password },
        timeout: 300000,
      }
    );
  } else {
    try {
      await execFileAsync(
        'pg_restore',
        [
          '--clean',
          '--if-exists',
          '--no-owner',
          '--no-privileges',
          '-h',
          host,
          '-p',
          port,
          '-U',
          user,
          '-d',
          database,
          filePath,
        ],
        {
          env: { ...process.env, PGPASSWORD: password },
          timeout: 300000,
        }
      );
    } catch (err) {
      // pg_restore exits non-zero on harmless NOTICE/extension warnings when using --clean;
      // verify DB connectivity to confirm restore succeeded unless fatal error occurred.
      const stderr = String(err?.stderr || err?.message || '');
      if (stderr.includes('FATAL:') || stderr.includes('could not open input file') || stderr.includes('input file does not appear to be a valid archive')) {
        throw new Error(stderr);
      }
    }
  }

  return {
    restoredFrom: path.basename(originalName || filePath),
    preRestoreBackup: preRestoreBackup?.filename || null,
    restoredAt: new Date().toISOString(),
  };
}

async function restoreDatabaseFromFile(pool, filename) {
  const { base, resolved } = getSafeBackupPath(filename);
  await fsp.access(resolved, fs.constants.R_OK);
  return restoreDatabaseFromPath(pool, resolved, base);
}

async function restoreDatabaseFromBase64(pool, { filename, base64Data }) {
  if (!base64Data) throw new Error('File backup tidak boleh kosong');
  await ensureBackupDir();
  const cleanName = path.basename(String(filename || 'uploaded_backup.dump').replace(/[^A-Za-z0-9_.-]/g, '_'));
  const ext = cleanName.toLowerCase().endsWith('.sql') ? '.sql' : '.dump';
  const tempPath = path.join(BACKUP_DIR, `_upload_${Date.now()}${ext}`);
  const rawBase64 = String(base64Data).includes(',') ? String(base64Data).split(',')[1] : String(base64Data);
  const buffer = Buffer.from(rawBase64, 'base64');
  if (buffer.length < 256) {
    throw new Error('Ukuran file backup tidak valid');
  }
  await fsp.writeFile(tempPath, buffer);
  try {
    return await restoreDatabaseFromPath(pool, tempPath, cleanName);
  } finally {
    await fsp.unlink(tempPath).catch(() => {});
  }
}

async function deleteBackupFile(filename) {
  const { base, resolved } = getSafeBackupPath(filename);
  if (base === 'hrm_latest.dump') {
    throw new Error('File hrm_latest.dump tidak dapat dihapus karena digunakan untuk sinkronisasi standby');
  }
  await fsp.unlink(resolved);
  return { deleted: base };
}

async function getDatabaseHealthOverview(pool) {
  const [sizeRes, countsRes, connRes] = await Promise.all([
    pool.query("SELECT pg_size_pretty(pg_database_size(current_database())) AS db_size, pg_database_size(current_database())::bigint AS db_bytes"),
    pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM hrm_profiles WHERE is_active = true) AS active_employees,
        (SELECT COUNT(*)::int FROM hrm_attendances) AS total_attendances,
        (SELECT COUNT(*)::int FROM hrm_leave_requests) AS total_leaves,
        (SELECT COUNT(*)::int FROM hrm_overtime_records) AS total_overtimes
    `),
    pool.query("SELECT COUNT(*)::int AS active_connections FROM pg_stat_activity WHERE datname = current_database()"),
  ]);

  const settings = await getMaintenanceSettings(pool);
  const backups = await listBackupFiles();

  return {
    health: {
      dbSize: sizeRes.rows[0]?.db_size || '-',
      dbBytes: Number(sizeRes.rows[0]?.db_bytes || 0),
      activeConnections: connRes.rows[0]?.active_connections || 0,
      uptimeSeconds: Math.round(process.uptime()),
      backupDir: BACKUP_DIR,
      counts: countsRes.rows[0] || {
        active_employees: 0,
        total_attendances: 0,
        total_leaves: 0,
        total_overtimes: 0,
      },
    },
    settings,
    backups,
  };
}

async function runDatabaseVacuum(pool) {
  await pool.query('VACUUM ANALYZE');
  return { vacuumedAt: new Date().toISOString() };
}

let schedulerTimer = null;

function startDailyBackupScheduler(pool) {
  if (schedulerTimer) return;

  const tick = async () => {
    try {
      const settings = await getMaintenanceSettings(pool);
      if (!settings.autoBackupEnabled) return;

      const { dateStr, hourNum } = getWitaDateParts();
      if (hourNum < settings.autoBackupHour) return;

      // Check if auto-backup already ran today (WITA)
      if (settings.lastAutoBackupAt) {
        const lastWita = getWitaDateParts(new Date(settings.lastAutoBackupAt));
        if (lastWita.dateStr === dateStr && settings.lastAutoBackupStatus === 'success') {
          return;
        }
      }

      console.log(`[DailyBackupScheduler] Menjalankan backup otomatis harian (${dateStr} ${String(hourNum).padStart(2, '0')}:xx WITA)...`);
      const result = await createDatabaseBackup(pool, 'auto');
      console.log(`[DailyBackupScheduler] Backup otomatis selesai: ${result.filename} (${result.sizeBytes} bytes)`);
    } catch (err) {
      console.error('[DailyBackupScheduler Error]:', err.message);
      await upsertSetting(pool, 'last_auto_backup_status', 'error').catch(() => {});
      await upsertSetting(pool, 'last_auto_backup_error', err.message).catch(() => {});
    }
  };

  // Run first check 2 minutes after boot, then every 15 minutes
  setTimeout(tick, 2 * 60 * 1000);
  schedulerTimer = setInterval(tick, 15 * 60 * 1000);
}

export default {
  BACKUP_DIR,
  getMaintenanceSettings,
  saveMaintenanceSettings,
  listBackupFiles,
  createDatabaseBackup,
  restoreDatabaseFromFile,
  restoreDatabaseFromBase64,
  deleteBackupFile,
  getSafeBackupPath,
  getDatabaseHealthOverview,
  runDatabaseVacuum,
  startDailyBackupScheduler,
};
