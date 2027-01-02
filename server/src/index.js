import express from 'express';
import cors from 'cors';
import { pool, initDb } from './db.js';
import { seedInitialUsers } from './seed.js';
import {
  classifyFrpGroup,
  getLeavePeriodStart,
  recalculateUserLeaveUsedDays,
  seedOfficialLeaveBaselines,
  recordLeaveSubmitLedger,
  recordLeaveDecisionLedger,
  buildExecutiveLeaveRecap,
  getUserLeaveMonthlyBreakdown,
  reviseUserMonthlyLeaves,
  resolveEffectiveBudgets,
  buildPayrollArrearsOvertimeRecap,
  generateBackendPayrollForPeriod,
  buildShipmentCostControlRadar,
  buildTimesheetAttendanceSummary,
} from './frpLeaveOvertimeSync.js';
import {
  rolloverMonthSchedules,
  ensureMonthRosterContinuity,
  shiftYearMonth,
} from './rosterContinuityEngine.js';
import systemMaintenance from './systemMaintenance.js';

// ─── KENDALA JALAN: SATU LOGIKA TOLERANSI MAKSIMAL 60 MENIT ───
const TRAVEL_INCIDENT_MAX_GRACE_MINUTES = 60;

function clampTravelGraceMinutes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(TRAVEL_INCIDENT_MAX_GRACE_MINUTES, Math.round(n));
}

function minutesFromHHMM(value) {
  const [h, m] = String(value || '').slice(0, 5).split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

// Keterlambatan dihitung sekali di sini: toleransi shift dan dispensasi kendala jalan
// tidak pernah dijumlahkan, cukup ambil batas terbesar (maksimal 60 menit).
function computeLatenessWithTravelGrace(delayMins, shiftToleranceMinutes, travelGraceMinutes) {
  const travelGrace = clampTravelGraceMinutes(travelGraceMinutes);
  const effectiveGrace = Math.max(Number(shiftToleranceMinutes) || 0, travelGrace);
  const delay = Number(delayMins) || 0;
  if (delay > effectiveGrace) {
    return { status: 'terlambat', lateMinutes: delay - effectiveGrace, exempt: false };
  }
  return {
    status: 'hadir',
    lateMinutes: 0,
    exempt: travelGrace > 0 && delay > 0 && delay <= travelGrace,
  };
}

async function getActiveTravelIncidentForDate(db, userId, dateStr) {
  try {
    const res = await db.query(
      `SELECT incident_type, grace_period_minutes
       FROM hrm_field_travel_incidents
       WHERE user_id = $1 AND status = 'approved'
         AND (created_at AT TIME ZONE 'Asia/Makassar')::date = $2::date
       ORDER BY created_at DESC LIMIT 1`,
      [userId, dateStr]
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    const graceMinutes = clampTravelGraceMinutes(row.grace_period_minutes ?? TRAVEL_INCIDENT_MAX_GRACE_MINUTES);
    if (graceMinutes <= 0) return null;
    return { graceMinutes, label: row.incident_type || 'Kendala Perjalanan' };
  } catch (err) {
    console.warn('[Travel Incident Lookup Warn]:', err.message);
    return null;
  }
}

const app = express();
const PORT = process.env.PORT || 5000;
const FACE_AI_URL = process.env.FACE_AI_URL || 'http://hrm-face-ai:5001';

import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const downloadsDir = path.join(__dirname, '../public/downloads');
if (!fs.existsSync(downloadsDir)) {
  fs.mkdirSync(downloadsDir, { recursive: true });
}

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use('/downloads', express.static(downloadsDir));

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Health Check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// Mobile App Version & In-App Auto-Update API
app.get('/api/app-version', (req, res) => {
  res.json({
    success: true,
    latestVersion: '1.0.6',
    versionCode: 7,
    minVersion: '1.0.0',
    downloadUrl: 'https://fawwazreskiperwira.com/downloads/hrm-attendance.apk',
    forceUpdate: false,
    title: 'Sistem Presensi HRM FRP',
    releaseNotes: 'Perbaikan: clock-in palsu dihilangkan, data clock-in tidak lagi terhapus saat cuti disetujui.',
    releasedAt: '2027-01-01'
  });
});

// ─── 1. AUTHENTICATION ────────────────────────────────────────────────────────
app.post('/api/auth/login', async (req, res) => {
  const { identifier, password, deviceId, deviceModel } = req.body;
  if (!identifier || !password) {
    return res.status(400).json({ success: false, error: 'Email/NIP dan kata sandi wajib diisi' });
  }

  const cleanId = identifier.trim().toLowerCase();
  try {
    const query = `
      SELECT p.*, r.name as role_code, r.label as role_label,
             d.name as division_title,
             COALESCE(d.name, p.division_name, 'Umum') as resolved_division_name,
             d.location_name as division_location_name,
             d.radius_meters as division_radius_meters,
             d.latitude as division_latitude,
             d.longitude as division_longitude,
             d.address as division_address,
             d.allowed_posts as division_allowed_posts,
             s.name as shift_name, s.start_time as shift_start_time, s.end_time as shift_end_time,
             sp.hourly_overtime_rate, sp.base_salary, sp.severance_scheme,
             (SELECT a.photo_in FROM hrm_attendances a WHERE a.user_id = p.id AND a.photo_in IS NOT NULL ORDER BY a.attendance_date DESC, a.created_at DESC LIMIT 1) as latest_attendance_photo
      FROM hrm_profiles p
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_shifts s ON p.shift_id = s.id
      LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
      WHERE (LOWER(p.email) = $1 OR LOWER(p.nip) = $1) AND (p.is_active = true OR EXISTS (SELECT 1 FROM hrm_payroll_slips s WHERE s.user_id = p.id AND s.status = 'paid'))
      LIMIT 1;
    `;
    const result = await pool.query(query, [cleanId]);
    if (result.rows.length === 0) {
      return res.status(401).json({ success: false, error: 'Email atau NIP tidak terdaftar dalam sistem' });
    }

    const row = result.rows[0];
    if (row.password && row.password !== password) {
      return res.status(401).json({ success: false, error: 'Kata sandi tidak sesuai' });
    }

    const roleName = (row.role_code || row.role_name || '').toLowerCase().replace(/[\s_-]/g, '');
    const isRestrictedRole = roleName === 'karyawan' || roleName === 'staff' || roleName === 'security' || roleName === 'cleaning' || roleName === 'danru';

    // Anti Titip Akun / Multi-Device Protection:
    // Karyawan hanya boleh mengakses dari 1 perangkat HP yang terikat pada login pertama kali
    if (isRestrictedRole) {
      const isLegacyGenericAndroidId = row.device_id === 'DEV-HW-UUID-ANDROID-882910';
      const isBothAndroid = (/Android/i.test(row.device_model || '') || isLegacyGenericAndroidId) && /Android/i.test(deviceModel || '');

      if (row.is_device_bound && row.device_id) {
        if (deviceId && row.device_id !== deviceId) {
          if (isLegacyGenericAndroidId || isBothAndroid) {
            const boundModel = deviceModel || row.device_model || 'Android Device';
            await pool.query(
              `UPDATE hrm_profiles SET device_id = $1, device_model = $2, is_device_bound = true, device_bound_at = NOW(), updated_at = NOW() WHERE id = $3`,
              [deviceId, boundModel, row.id]
            );
            row.device_id = deviceId;
            row.device_model = boundModel;
          } else {
            return res.status(403).json({
              success: false,
              code: 'DEVICE_BINDING_MISMATCH',
              error: `Akses Ditolak: Akun Anda telah terkunci secara permanen pada perangkat (${row.device_model || 'HP Karyawan Terdaftar'}). Penggunaan akun bersama dilarang untuk meminimalisir kecurangan. Silakan hubungi Superadmin / HRD jika Anda telah mengganti HP.`
            });
          }
        }
      } else if (deviceId) {
        // Tautkan perangkat secara otomatis pada login pertama kali
        const boundModel = deviceModel || 'Perangkat Karyawan';
        await pool.query(
          `UPDATE hrm_profiles SET device_id = $1, device_model = $2, is_device_bound = true, device_bound_at = NOW() WHERE id = $3`,
          [deviceId, boundModel, row.id]
        );
        row.device_id = deviceId;
        row.device_model = boundModel;
        row.is_device_bound = true;
        row.device_bound_at = new Date();
      }
    }

    const user = formatUserRow(row);
    res.json({ success: true, user });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ success: false, error: 'Kesalahan internal server' });
  }
});

// Over-The-Air (OTA) Live Update endpoint for CapacitorUpdater
app.get('/api/app-update/check', (req, res) => {
  res.json({
    version: '2.1.0',
    bundleUrl: 'https://fawwazreskiperwira.com/downloads/bundle.zip',
    force: true,
    notes: 'Pembaruan v2.1.0 Final: Auto-Live Sync, zero-quota presensi cloud, dan perbaikan hardware binding.',
  });
});

// Change Password endpoint for Employee
app.post('/api/auth/change-password', async (req, res) => {
  const { userId, oldPassword, newPassword } = req.body;
  if (!userId || !newPassword) {
    return res.status(400).json({ success: false, error: 'Data tidak lengkap' });
  }
  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }
    const uRes = await pool.query('SELECT * FROM hrm_profiles WHERE id = $1 LIMIT 1', [validUserId]);
    if (uRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }
    const row = uRes.rows[0];
    if (oldPassword && row.password && row.password !== oldPassword) {
      return res.status(400).json({ success: false, error: 'Kata sandi lama tidak sesuai' });
    }
    await pool.query('UPDATE hrm_profiles SET password = $1, updated_at = NOW() WHERE id = $2', [newPassword, validUserId]);
    await broadcastNotification({
      targetUserId: validUserId,
      title: '🔐 Kata Sandi Berhasil Diperbarui',
      message: 'Kata sandi login Anda telah berhasil diperbarui.',
      type: 'info',
    });
    res.json({ success: true, message: 'Kata sandi berhasil diperbarui' });
  } catch (err) {
    console.error('Change password error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Reset Password endpoint for Superadmin
app.post('/api/users/:id/reset-password', async (req, res) => {
  const { id } = req.params;
  const { newPassword = 'password123' } = req.body;
  try {
    let validUserId = id;
    if (!UUID_REGEX.test(id)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [id]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }
    const uRes = await pool.query('SELECT * FROM hrm_profiles WHERE id = $1 LIMIT 1', [validUserId]);
    if (uRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }
    await pool.query('UPDATE hrm_profiles SET password = $1, updated_at = NOW() WHERE id = $2', [newPassword, validUserId]);
    await broadcastNotification({
      targetUserId: validUserId,
      title: '🔐 Reset Kata Sandi Akun',
      message: `Kata sandi akun Anda telah diatur ulang oleh Superadmin menjadi: ${newPassword}. Harap segera ganti setelah masuk.`,
      type: 'warning',
    });
    res.json({ success: true, message: `Kata sandi berhasil direset menjadi ${newPassword}` });
  } catch (err) {
    console.error('Reset password error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Reset Security Hub (Device Binding, Biometric Face, and Location/Perimeter Lock)
app.post('/api/users/:id/reset-security', async (req, res) => {
  const { id } = req.params;
  const { target = 'device', adminName = 'Superadmin' } = req.body;
  try {
    let validUserId = id;
    if (!UUID_REGEX.test(id)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [id]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }
    const uRes = await pool.query('SELECT * FROM hrm_profiles WHERE id = $1 LIMIT 1', [validUserId]);
    if (uRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }

    let actionsDone = [];

    // 1. Reset Kunci Perangkat Fisik (Device Binding)
    if (target === 'device' || target === 'all') {
      await pool.query(
        `UPDATE hrm_profiles SET device_id = NULL, device_model = NULL, is_device_bound = false, device_bound_at = NULL, updated_at = NOW() WHERE id = $1`,
        [validUserId]
      );
      actionsDone.push('Kunci perangkat fisik HP berhasil direset');
    }

    // 2. Reset Registrasi Biometrik Wajah Master
    if (target === 'face' || target === 'all') {
      await pool.query(
        `UPDATE hrm_profiles SET is_face_enrolled = false, face_descriptor = NULL, face_enrolled_photo = NULL, face_enrolled_at = NULL, face_photo_url = NULL, face_embedding = NULL, avatar_url = NULL, updated_at = NOW() WHERE id = $1`,
        [validUserId]
      );
      actionsDone.push('Data biometrik wajah master berhasil direset');
    }

    // 3. Reset / Buka Kunci Lokasi & Pelanggaran Perimeter
    if (target === 'location' || target === 'all') {
      await pool.query(
        `UPDATE hrm_attendances SET is_locked = false, is_perimeter_breached = false, notes = COALESCE(notes, '') || ' [Dispensasi Kunci Lokasi oleh ' || $1 || ']', updated_at = NOW() WHERE user_id = $2 AND attendance_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date - INTERVAL '1 day'`,
        [adminName, validUserId]
      );
      await pool.query(
        `UPDATE hrm_perimeter_violations SET status = 'resolved', resolution_notes = 'Kunci lokasi dibuka oleh ' || $1, resolved_at = NOW(), updated_at = NOW() WHERE user_id = $2 AND status = 'active'`,
        [adminName, validUserId]
      );
      actionsDone.push('Kunci lokasi & pelanggaran perimeter berhasil dibuka');
    }

    // Ambil data profile terbaru
    const refreshed = await pool.query(`
      SELECT p.*, r.name as role_code, r.label as role_label, d.name as division_title
      FROM hrm_profiles p
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      WHERE p.id = $1 LIMIT 1
    `, [validUserId]);

    const formattedUser = formatUserRow(refreshed.rows[0]);
    const summaryMsg = actionsDone.join('. ') + '.';

    await broadcastNotification({
      targetUserId: validUserId,
      title: '🛡️ Reset Keamanan Akun',
      message: `${adminName} telah mereset pengaturan keamanan Anda: ${summaryMsg}`,
      type: 'info',
    });

    res.json({ success: true, message: summaryMsg, user: formattedUser });
  } catch (err) {
    console.error('Reset security error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Tautkan perangkat resmi karyawan
app.post('/api/users/:id/bind-device', async (req, res) => {
  const { id } = req.params;
  const { deviceId, deviceModel } = req.body;
  if (!deviceId) {
    return res.status(400).json({ success: false, error: 'Device ID wajib disertakan' });
  }

  try {
    let validUserId = id;
    if (!UUID_REGEX.test(id)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [id]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }
    const model = deviceModel || 'Android Device';
    await pool.query(
      `UPDATE hrm_profiles SET device_id = $1, device_model = $2, is_device_bound = true, device_bound_at = NOW(), updated_at = NOW() WHERE id = $3`,
      [deviceId, model, validUserId]
    );

    res.json({ success: true, message: `Perangkat berhasil ditautkan sebagai ${model}.` });
  } catch (err) {
    console.error('Bind device error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper: Safely parse 512-D (InsightFace AI) or 128-D face descriptor from any format (JSON string, array, or serialized indexed object)
function parseDescriptorRow(raw) {
  if (!raw) return null;
  let parsed = raw;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const values = Object.values(parsed).map(Number).filter(Number.isFinite);
    if (values.length === 512 || values.length === 128) {
      parsed = values;
    }
  }
  if (Array.isArray(parsed) && (parsed.length === 512 || parsed.length === 128)) {
    const cleanNumbers = parsed.map(Number);
    if (cleanNumbers.every(Number.isFinite)) {
      return cleanNumbers;
    }
  }
  return null;
}

// Helper: 3 Petugas Lapangan Khusus Pimpinan (Aslam, Samsi, Takdir)
export function isLeadershipSpecialFieldOfficer(user) {
  if (!user) return false;
  let email = '';
  let rawNip = '';
  let id = '';
  let name = '';
  if (typeof user === 'string') {
    const s = user.trim().toLowerCase();
    email = s;
    id = s;
    rawNip = user.toUpperCase().trim();
  } else {
    email = (user.email || '').toLowerCase().trim();
    rawNip = (user.nip || '').toUpperCase().trim();
    id = (user.id || user.userId || user.user_id || '').toString().toLowerCase();
    name = (user.full_name || user.fullName || user.name || '').toLowerCase().trim();
  }

  const cleanNip = rawNip.replace(/[\s.]/g, '');

  // Guard eksklusif: Rusli (FR07066 / FR07027), Honnes, Rusdi BUKAN 3 Petugas Lapangan Khusus Pimpinan!
  if (
    name.includes('rusli') ||
    name.includes('honnes') ||
    name.includes('rusdi') ||
    email.includes('fr07066') ||
    email.includes('fr07065') ||
    email.includes('fr07046') ||
    email.includes('fr07027') ||
    id === '5dcb6ce4-2812-494f-bf84-2260e5207a1c' || // Rusli Matching Bontoa (Shipment)
    id === '0ad737f8-97f1-4a9e-bdd2-b0cc50ae1075' || // Rusli Wisma Makassar (Rumah Tangga)
    id === 'c323bc67-21ef-455b-bade-68e2337da062' ||
    id === 'f0aaf721-203c-4b45-b610-213204bc7ffe'
  ) {
    return false;
  }

  // Jika NIP adalah FR07066 tetapi BUKAN akun resmi Samsi, tolak seketika!
  if (cleanNip === 'FR07066' && email !== 'abangelsamsi@gmail.com' && !name.includes('samsi') && !name.includes('unga')) {
    return false;
  }

  // 1. Cek UUID Resmi 3 Petugas Lapangan Khusus Pimpinan
  const exemptIds = [
    'ebf10b16-ab2f-4b53-ab22-b3ffc00694db', // Muh Aslam Faisal
    '2ce41a19-0c65-45d3-913e-a68a02203fe2', // LA UNGA SAMSI, S.K.M
    '0a49f92e-5733-4b72-947c-7361f9490632'  // TAKDIR
  ];
  if (exemptIds.includes(id)) return true;

  // 2. Cek Email Resmi
  const exemptEmails = [
    'aslamfaisal10okt@gmail.com',
    'abangelsamsi@gmail.com',
    'mtakdir46@gmail.com'
  ];
  if (exemptEmails.includes(email)) return true;

  // 3. Cek Nama Resmi
  if (name.includes('aslam') || name.includes('samsi') || name.includes('unga') || (name.includes('takdir') && !name.includes('rusdi'))) {
    return true;
  }

  // 4. Cek NIP Lengkap Mutlak (HANYA jika format NIP sesuai dan terbukti milik Samsi/Aslam/Takdir)
  if (cleanNip === 'FRP07065' || (cleanNip === 'FR07066' && (email === 'abangelsamsi@gmail.com' || name.includes('samsi') || name.includes('unga'))) || cleanNip === 'FRP07046') {
    return true;
  }

  return false;
}

// Helper: 2 Petugas Khusus Dukungan Direksi & Mobilitas Tinggi Perusahaan (Hasri. S & Ita Purnamasari)
export function isExecutiveMobileSupportOfficer(user) {
  if (!user) return false;
  let email = '';
  let rawNip = '';
  let id = '';
  let name = '';
  if (typeof user === 'string') {
    const s = user.trim().toLowerCase();
    email = s;
    id = s;
    rawNip = user.toUpperCase().trim();
    name = s;
  } else {
    email = (user.email || '').toLowerCase().trim();
    rawNip = (user.nip || user.userNip || user.employeeNip || user.employee_nip || '').toUpperCase().trim();
    id = (user.id || user.userId || user.user_id || '').toString().toLowerCase();
    name = (user.full_name || user.fullName || user.name || '').toLowerCase().trim();
  }

  const cleanNip = rawNip.replace(/[\s.]/g, '');

  // Guard eksklusif: Hasriani (FR07019 / FR.07.019) BUKAN Petugas Dukungan Khusus Direksi!
  if (cleanNip.includes('7019') || name.includes('hasriani')) {
    return false;
  }

  // 1. UUID Resmi
  const exemptIds = [
    '4a28c8e5-ce1d-4663-815e-6e53888ef17a', // Hasri. S
    'd9ebc69e-64d1-4192-871e-f4f09a9c24ba', // Ita Purnamasari
  ];
  if (exemptIds.includes(id)) return true;

  // 2. Email Resmi
  const exemptEmails = [
    'fr07001@fawwazreski.co.id',
    'fr07016@fawwazreski.co.id',
  ];
  if (exemptEmails.includes(email)) return true;

  // 3. NIP Resmi
  if (['FR07001', 'FRP07001', 'FR07016', 'FRP07016'].includes(cleanNip)) {
    return true;
  }

  // 4. Nama Resmi (Hanya Hasri. S dan Ita Purnamasari, DILARANG mencocokkan Hasriani)
  const isHasriS = (name.includes('hasri.') || name.includes('hasri s') || name === 'hasri') && !name.includes('hasriani');
  const isIta = name.includes('ita purnamasari');
  if (isHasriS || isIta) {
    return true;
  }

  return false;
}

// Helper: Petugas Lapangan Khusus Pimpinan & Petugas Dukungan Direksi (Bebas Aturan Divisi & Pos OGS)
function isExemptFieldOfficer(user) {
  return isLeadershipSpecialFieldOfficer(user) || isExecutiveMobileSupportOfficer(user);
}

// Helper: Memeriksa apakah karyawan merupakan personil resmi PT FRP (NIP berawalan FR)
function isOfficialFrEmployee(user) {
  if (!user) return false;
  let nip = '';
  if (typeof user === 'string') {
    nip = user.toUpperCase().trim().replace(/[\s.]/g, '');
  } else {
    nip = (user.nip || user.userNip || user.employee_nip || user.employeeNip || '').toUpperCase().trim().replace(/[\s.]/g, '');
  }
  return nip.startsWith('FR');
}

// Helper: Akun Simulasi (Semua akun selain yang memiliki NIP berawalan FR)
function isSimulationAccount(user) {
  if (!user) return false;
  return !isOfficialFrEmployee(user);
}

// Helper: Format PostgreSQL row to match TypeScript UserProfile
function formatUserRow(r) {
  const descriptor = parseDescriptorRow(r.face_descriptor) || parseDescriptorRow(r.face_embedding);
  const isSpecial = isExemptFieldOfficer(r);
  
  // Prioritas jam shift:
  // 1. Jika terdaftar shift_id resmi di master shifts, gunakan jam shift resmi!
  // 2. Jika petugas khusus pimpinan dan punya custom_start_time, gunakan jam dinas pimpinan
  // 3. Jika belum memiliki shift, set null (bukan default palsu 07:30)
  let resolvedStart = null;
  let resolvedEnd = null;
  if (r.shift_start_time) {
    resolvedStart = r.shift_start_time.substring(0, 5);
    resolvedEnd = r.shift_end_time ? r.shift_end_time.substring(0, 5) : '17:00';
  } else if (isSpecial) {
    resolvedStart = r.custom_start_time ? r.custom_start_time.substring(0, 5) : '08:00';
    resolvedEnd = r.custom_end_time ? r.custom_end_time.substring(0, 5) : '16:00';
  }

  const hasPhoto = Boolean(
    r.has_avatar ||
    (typeof r.avatar_url === 'string' && r.avatar_url.length > 50) ||
    (typeof r.face_photo_url === 'string' && r.face_photo_url.length > 50) ||
    (typeof r.face_enrolled_photo === 'string' && r.face_enrolled_photo.length > 50) ||
    (typeof r.latest_attendance_photo === 'string' && r.latest_attendance_photo.length > 50)
  );
  const photoVer = r.face_enrolled_at ? new Date(r.face_enrolled_at).getTime() : (r.updated_at ? new Date(r.updated_at).getTime() : 1);
  const avatarEndpointUrl = hasPhoto ? `/api/users/${r.id}/avatar?v=${photoVer}` : null;

  return {
    id: r.id,
    nip: r.nip,
    fullName: r.full_name,
    email: r.email,
    password: r.password,
    phone: r.phone || '',
    roleId: r.role_id,
    roleName: (r.role_code || r.role_name || 'karyawan').toLowerCase().replace(/\s+/g, ''),
    roleLabel: r.role_label || r.role_name || 'Karyawan',
    divisionId: r.division_id,
    divisionName: r.resolved_division_name || r.division_title || (r.division_name && r.division_name.trim() ? r.division_name : 'Umum'),
    divisionLocationName: r.division_location_name || '',
    divisionRadiusMeters: r.division_radius_meters ? parseFloat(r.division_radius_meters) : 150,
    divisionLatitude: r.division_latitude ? parseFloat(r.division_latitude) : null,
    divisionLongitude: r.division_longitude ? parseFloat(r.division_longitude) : null,
    divisionAddress: r.division_address || '',
    divisionAllowedPosts: r.division_allowed_posts ? (typeof r.division_allowed_posts === 'string' ? JSON.parse(r.division_allowed_posts) : r.division_allowed_posts) : [],
    placementLocation: r.placement_location || '',
    jobTitle: r.job_title || '',
    employeeSequenceNo: r.employee_sequence_no || 0,
    hourlyOvertimeRate: r.hourly_overtime_rate ? parseFloat(r.hourly_overtime_rate) : 23381.79,
    baseSalary: r.base_salary ? parseFloat(r.base_salary) : 4045050,
    shiftId: r.today_shift_id || r.shift_id,
    shiftCode: r.today_shift_code || null,
    shiftName: r.shift_name || '',
    shiftStartTime: resolvedStart,
    shiftEndTime: resolvedEnd,
    isOffToday: Boolean(r.today_is_off),
    customStartTime: isSpecial && r.custom_start_time ? r.custom_start_time.substring(0, 5) : null,
    customEndTime: isSpecial && r.custom_end_time ? r.custom_end_time.substring(0, 5) : null,
    avatarUrl: avatarEndpointUrl,
    gender: r.gender,
    birthPlace: r.birth_place,
    birthDate: r.birth_date,
    address: r.address,
    city: r.city || '',
    province: r.province || '',
    postalCode: r.postal_code || '',
    nickname: r.nickname || '',
    nik: r.nik || '',
    npwpPersonal: r.npwp || '',
    religion: r.religion || '',
    maritalStatus: r.marital_status || '',
    bloodType: r.blood_type || '',
    education: r.education || '',
    emergencyContact: r.emergency_contact,
    emergencyPhone: r.emergency_phone,
    emergencyContactRelation: r.emergency_relation || '',
    employmentStatus: r.employment_status || 'permanent',
    joinDate: r.join_date,
    contractType: r.contract_type || '',
    contractEndDate: r.contract_end_date,
    bpjsKesehatan: r.bpjs_kesehatan || '',
    bpjsKetenagakerjaan: r.bpjs_ketenagakerjaan || '',
    operationalGroup: r.operational_group || (r.nip >= 'FR07034' && r.nip <= 'FR07080' ? 'SHIPMENT' : (r.nip >= 'FR07001' && r.nip <= 'FR07033' ? 'RUMAH TANGGA' : null)),
    annualLeaveQuota: r.annual_leave_quota ?? 12,
    usedLeaveDays: r.used_leave_days || 0,
    emergencyDiscretionaryQuota: r.emergency_discretionary_quota ?? 2,
    usedEmergencyLeaveDays: r.used_emergency_leave_days || 0,
    permissionQuota: r.permission_quota ?? 5,
    usedPermissionDays: r.used_permission_days || 0,
    overtimeEligible: r.overtime_eligible === true || ['SHIPMENT', 'RUMAH TANGGA'].includes(r.operational_group),
    maxDailyOvertimeHours: r.max_daily_overtime_hours ? parseFloat(r.max_daily_overtime_hours) : 4.0,
    overtimeRateOverride: r.overtime_rate_override ? parseFloat(r.overtime_rate_override) : null,
    isActive: r.is_active !== false,
    isFaceEnrolled: r.is_face_enrolled === true || r.has_face_descriptor === true || !!descriptor || (Array.isArray(r.face_embedding) && r.face_embedding.length > 0) || !!r.face_descriptor,
    faceDescriptor: null, // Lean payload: AI descriptor disimpan di backend, tidak perlu ditransfer ke browser
    faceEnrolledPhoto: (r.is_face_enrolled || r.face_enrolled_photo) ? avatarEndpointUrl : null,
    faceEnrolledAt: r.face_enrolled_at || null,
    deviceId: r.device_id || null,
    registeredDeviceId: r.device_id || r.registered_device_id || null,
    deviceModel: r.device_model || null,
    isDeviceBound: r.is_device_bound === true,
    deviceBoundAt: r.device_bound_at || null,
    kepalaReguId: r.kepala_regu_id || null,
    kepalaReguName: r.kepala_regu_name || null,
    assignedLocationName: r.assigned_location_name || '',
    assignedLatitude: r.assigned_latitude ? parseFloat(r.assigned_latitude) : null,
    assignedLongitude: r.assigned_longitude ? parseFloat(r.assigned_longitude) : null,
    assignedRadiusMeters: r.assigned_radius_meters ? parseFloat(r.assigned_radius_meters) : 150,
    isFieldSentinelEnabled: r.is_field_sentinel_enabled === true,
    lastKnownLatitude: r.last_known_latitude ? parseFloat(r.last_known_latitude) : null,
    lastKnownLongitude: r.last_known_longitude ? parseFloat(r.last_known_longitude) : null,
    lastKnownAccuracy: r.last_known_accuracy ? parseFloat(r.last_known_accuracy) : null,
    lastKnownPingAt: r.last_known_ping_at || null,
    isOutOfBounds: r.is_out_of_bounds === true,
    outOfBoundsDistance: r.out_of_bounds_distance ? parseFloat(r.out_of_bounds_distance) : 0,
    currentActivePostId: r.current_active_post_id || null,
    currentActivePostName: r.current_active_post_name || null,
    currentActivePostEnteredAt: r.current_active_post_entered_at || null,
    allowedPosts: r.allowed_posts ? (typeof r.allowed_posts === 'string' ? JSON.parse(r.allowed_posts) : r.allowed_posts) : [],
    allowOgsClockOut: r.allow_ogs_clock_out !== false,
    isLateDeductionEnabled: r.is_late_deduction_enabled === true || isSpecial,
    lateDeductionPerMinute: r.late_deduction_per_minute ? parseFloat(r.late_deduction_per_minute) : (isSpecial ? 1000.00 : 1000.00),
    welcomeWaSent: r.welcome_wa_sent === true,
    welcomeWaSentAt: r.welcome_wa_sent_at || null,
    createdAt: r.created_at,
  };
}

async function resolveRoleId(roleId, roleName) {
  if (roleId && UUID_REGEX.test(roleId)) return roleId;
  const target = roleName || (typeof roleId === 'string' ? roleId.replace(/^role-/, '') : null);
  if (target) {
    const res = await pool.query('SELECT id FROM hrm_roles WHERE LOWER(name) = LOWER($1) LIMIT 1', [target]);
    if (res.rows.length > 0) return res.rows[0].id;
  }
  const fallback = await pool.query("SELECT id FROM hrm_roles WHERE name = 'karyawan' LIMIT 1");
  return fallback.rows[0]?.id || null;
}

async function resolveDivisionId(divisionId, divisionName) {
  if (divisionId && UUID_REGEX.test(divisionId)) return divisionId;
  const target = divisionName || (typeof divisionId === 'string' ? divisionId.replace(/^div-/, '') : null);
  if (target) {
    const res = await pool.query(
      'SELECT id FROM hrm_divisions WHERE LOWER(code) = LOWER($1) OR LOWER(name) LIKE LOWER($2) LIMIT 1',
      [target, `%${target}%`]
    );
    if (res.rows.length > 0) return res.rows[0].id;
  }
  const fallback = await pool.query('SELECT id FROM hrm_divisions LIMIT 1');
  return fallback.rows[0]?.id || null;
}

async function resolveShiftId(shiftId) {
  if (shiftId && UUID_REGEX.test(shiftId)) return shiftId;
  const fallback = await pool.query('SELECT id FROM hrm_shifts WHERE is_default = true LIMIT 1');
  if (fallback.rows.length > 0) return fallback.rows[0].id;
  const anyShift = await pool.query('SELECT id FROM hrm_shifts LIMIT 1');
  return anyShift.rows[0]?.id || null;
}

// ─── 2. BOOTSTRAP INITIAL SYNC ───────────────────────────────────────────────
let lastBootstrapAutoCloseMs = 0;

function sanitizeLeaveRow(l) {
  if (!l) return l;
  const rawAtt = l.attachment_url;
  return {
    ...l,
    attachment_url: (typeof rawAtt === 'string' && rawAtt.startsWith('data:image/'))
      ? `/api/leaves/${l.id}/attachment`
      : rawAtt,
  };
}

function streamBase64Media(req, res, raw, etagPrefix, entityId, notFoundMsg) {
  if (!raw || typeof raw !== 'string') {
    return res.status(404).json({ success: false, error: notFoundMsg });
  }
  const match = raw.match(/^data:([^;]+);base64,(.+)$/);
  if (match) {
    const etag = `"${etagPrefix}-${entityId}-${match[2].length}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    res.setHeader('Content-Type', match[1]);
    return res.send(Buffer.from(match[2], 'base64'));
  }
  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    return res.redirect(raw);
  }
  return res.status(404).json({ success: false, error: notFoundMsg });
}

app.get('/api/sync/bootstrap', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  try {
    // Jalankan auto-close rekonsiliasi secara periodik di latar belakang (non-blocking) agar bootstrap tetap instan
    if (Date.now() - lastBootstrapAutoCloseMs > 5 * 60 * 1000) {
      lastBootstrapAutoCloseMs = Date.now();
      runAutoCloseCompliantAttendance().catch(() => {});
    }

    const [
      usersRes,
      rolesRes,
      divisionsRes,
      shiftsRes,
      officeRes,
      companyRes,
      attendancesRes,
      leavesRes,
      overtimeSettingsRes,
      overtimeRecordsRes,
      payrollSettingsRes,
      violationsRes,
      notificationsRes,
      shiftSwapsRes,
      salaryProfilesRes,
      payrollPeriodsRes,
      disciplinaryRes,
      kpiRes,
    ] = await Promise.all([
      pool.query(`
        SELECT p.*, r.name as role_code, r.label as role_label,
               kr.full_name as kepala_regu_name,
               COALESCE(d.name, p.division_name, 'Umum') as resolved_division_name,
               d.location_name as division_location_name,
               d.radius_meters as division_radius_meters,
               d.latitude as division_latitude,
               d.longitude as division_longitude,
               d.address as division_address,
               d.allowed_posts as division_allowed_posts,
               s.name as shift_name,
               s.start_time as shift_start_time,
               s.end_time as shift_end_time,
               sp.hourly_overtime_rate, sp.base_salary, sp.severance_scheme
        FROM hrm_profiles p
        LEFT JOIN hrm_roles r ON p.role_id = r.id
        LEFT JOIN hrm_divisions d ON p.division_id = d.id
        LEFT JOIN hrm_shifts s ON p.shift_id = s.id
        LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
        LEFT JOIN hrm_profiles kr ON p.kepala_regu_id = kr.id
        ORDER BY p.employee_sequence_no ASC NULLS LAST, p.created_at ASC
      `),
      pool.query('SELECT * FROM hrm_roles ORDER BY created_at ASC'),
      pool.query('SELECT * FROM hrm_divisions ORDER BY code ASC'),
      pool.query('SELECT * FROM hrm_shifts ORDER BY created_at ASC'),
      pool.query('SELECT * FROM hrm_office_locations WHERE is_active = true LIMIT 1'),
      pool.query('SELECT * FROM hrm_company_profile LIMIT 1'),
      pool.query(`
        SELECT a.id, a.user_id, a.attendance_date, a.clock_in, a.clock_out,
               a.lat_in, a.long_in, a.lat_out, a.long_out, a.status,
               a.late_minutes, a.early_leaving_minutes, a.work_duration_minutes,
               a.is_locked, a.is_perimeter_breached, a.perimeter_breach_count, a.time_outside_minutes,
               a.notes, a.biometric_score, a.biometric_match, a.geofence_distance_meters,
               a.geofence_valid, a.is_mock_location, a.security_flags,
               a.is_early_leave, a.early_leave_reason, a.early_leave_category,
               a.is_remote_unlocked, a.remote_unlocked_by, a.remote_unlocked_at,
               a.is_on_break, a.break_start_time, a.break_end_time, a.break_duration_minutes,
               (a.photo_in IS NOT NULL) as has_photo_in,
               (a.photo_out IS NOT NULL) as has_photo_out,
               p.full_name as user_name, p.nip as user_nip, CASE WHEN (p.avatar_url IS NOT NULL OR p.face_photo_url IS NOT NULL) THEN '/api/users/' || p.id || '/avatar' ELSE NULL END as user_avatar,
               COALESCE(d.name, p.division_name, 'Umum') as division_name
        FROM hrm_attendances a
        LEFT JOIN hrm_profiles p ON a.user_id = p.id
        LEFT JOIN hrm_divisions d ON p.division_id = d.id
        ORDER BY a.attendance_date DESC, a.clock_in DESC LIMIT 500
      `),
      pool.query(`
        SELECT l.*, 
               p.full_name as user_name, 
               p.nip as user_nip, 
               d.name as division_name,
               ap.full_name as approver_name
        FROM hrm_leave_requests l
        LEFT JOIN hrm_profiles p ON l.user_id = p.id
        LEFT JOIN hrm_divisions d ON p.division_id = d.id
        LEFT JOIN hrm_profiles ap ON l.approved_by = ap.id
        ORDER BY l.created_at DESC LIMIT 200
      `),
      pool.query('SELECT * FROM hrm_overtime_settings LIMIT 1'),
      pool.query(`
        SELECT o.*, 
               p.full_name as user_name, 
               p.nip as user_nip, 
               d.name as division_name,
               ap.full_name as approver_name
        FROM hrm_overtime_records o
        LEFT JOIN hrm_profiles p ON o.user_id = p.id
        LEFT JOIN hrm_divisions d ON p.division_id = d.id
        LEFT JOIN hrm_profiles ap ON o.approved_by = ap.id
        ORDER BY o.date DESC, o.created_at DESC LIMIT 2000
      `),
      pool.query('SELECT * FROM hrm_payroll_settings LIMIT 1'),
      pool.query(`
        SELECT v.*, p.full_name as user_name, p.nip as user_nip, d.name as division_name, r.full_name as resolved_by_name
        FROM hrm_perimeter_violations v
        LEFT JOIN hrm_profiles p ON v.user_id = p.id
        LEFT JOIN hrm_divisions d ON v.division_id = d.id
        LEFT JOIN hrm_profiles r ON v.resolved_by = r.id
        ORDER BY v.detected_at DESC LIMIT 200
      `),
      pool.query('SELECT * FROM hrm_notifications ORDER BY created_at DESC LIMIT 100'),
      pool.query(`
        SELECT s.*, 
               rp.full_name as requester_name, rp.nip as requester_nip,
               sp.full_name as substitute_name, sp.nip as substitute_nip
        FROM hrm_shift_swaps s
        JOIN hrm_profiles rp ON s.requester_id = rp.id
        JOIN hrm_profiles sp ON s.substitute_id = sp.id
        ORDER BY s.created_at DESC LIMIT 100
      `),
      pool.query(`
        SELECT sp.*, p.full_name as user_name, p.nip as user_nip, d.name as division_name
        FROM hrm_payroll_salary_profiles sp
        JOIN hrm_profiles p ON sp.user_id = p.id
        LEFT JOIN hrm_divisions d ON p.division_id = d.id
        ORDER BY p.full_name ASC
      `),
      pool.query('SELECT * FROM hrm_payroll_periods ORDER BY year DESC, month DESC LIMIT 24'),
      pool.query(`
        SELECT d.*, p.full_name as user_name, p.nip as user_nip, div.name as division_name
        FROM hrm_disciplinary_records d
        LEFT JOIN hrm_profiles p ON d.user_id = p.id
        LEFT JOIN hrm_divisions div ON p.division_id = div.id
        ORDER BY d.violation_date DESC, d.created_at DESC LIMIT 200
      `).catch(() => ({ rows: [] })),
      pool.query(`
        SELECT k.*, p.full_name as user_name, p.nip as user_nip, div.name as division_name
        FROM hrm_employee_kpi k
        LEFT JOIN hrm_profiles p ON k.user_id = p.id
        LEFT JOIN hrm_divisions div ON p.division_id = div.id
        ORDER BY k.period_month DESC, k.final_score DESC LIMIT 200
      `).catch(() => ({ rows: [] })),
    ]);

    const users = usersRes.rows.map(formatUserRow);

    const roles = rolesRes.rows.map((r) => ({
      id: r.id,
      name: r.name,
      label: r.label,
      description: r.description,
      permissions: r.permissions,
      isSystem: r.is_system,
    }));

    const divisions = divisionsRes.rows.map(formatDivisionRow);

    const shifts = shiftsRes.rows.map((s) => {
      let code = 'SHF';
      if (s.name.includes('Day Shift')) code = 'DAY';
      else if (s.name.includes('Shift III')) code = 'SHF-III';
      else if (s.name.includes('Shift II')) code = 'SHF-II';
      else if (s.name.includes('Shift I ') || s.name.includes('Shift I(')) code = 'SHF-I';
      else if (s.code) code = s.code;
      else code = s.name.substring(0, 4).toUpperCase();

      return {
        id: s.id,
        code,
        name: s.name,
        startTime: s.start_time ? s.start_time.substring(0, 5) : '08:00',
        endTime: s.end_time ? s.end_time.substring(0, 5) : '17:00',
        breakStartTime: s.break_start_time ? s.break_start_time.substring(0, 5) : '12:00',
        breakEndTime: s.break_end_time ? s.break_end_time.substring(0, 5) : '13:00',
        breakDurationMinutes: s.break_duration_minutes || 60,
        lateToleranceMinutes: s.late_tolerance_minutes || 15,
        isDefault: s.is_default,
      };
    });

    const office = formatOfficeRow(officeRes.rows[0]);

    const company = companyRes.rows[0]
      ? {
          id: companyRes.rows[0].id,
          companyName: companyRes.rows[0].company_name,
          shortName: companyRes.rows[0].short_name,
          legalType: companyRes.rows[0].legal_type,
          businessSector: companyRes.rows[0].business_sector,
          foundedDate: companyRes.rows[0].founded_date,
          npwp: companyRes.rows[0].npwp,
          nib: companyRes.rows[0].nib,
          siupNumber: companyRes.rows[0].siup_number,
          deedNumber: companyRes.rows[0].deed_number,
          address: companyRes.rows[0].address,
          city: companyRes.rows[0].city,
          province: companyRes.rows[0].province,
          postalCode: companyRes.rows[0].postal_code,
          phone: companyRes.rows[0].phone,
          email: companyRes.rows[0].email,
          website: companyRes.rows[0].website,
          directorName: companyRes.rows[0].director_name,
          hrManagerName: companyRes.rows[0].hr_manager_name,
          logoUrl: companyRes.rows[0].logo_url,
        }
      : null;

    const attendances = attendancesRes.rows.map((a) => {
      const attDate = a.attendance_date ? (typeof a.attendance_date === 'string' ? a.attendance_date.substring(0, 10) : new Date(a.attendance_date).toISOString().split('T')[0]) : '';
      return {
        id: a.id,
        userId: a.user_id,
        user_id: a.user_id,
        userName: a.user_name || undefined,
        userNip: a.user_nip || undefined,
        userAvatar: a.user_avatar || undefined,
        divisionName: a.division_name || undefined,
        date: attDate,
        attendanceDate: attDate,
        clockIn: a.clock_in ? a.clock_in.substring(0, 5) : undefined,
        clock_in: a.clock_in,
        clockOut: a.clock_out ? a.clock_out.substring(0, 5) : undefined,
        clock_out: a.clock_out,
        photoIn: (a.has_photo_in || a.photo_in) ? `/api/attendances/${a.id}/photo?type=in` : null,
        photoOut: (a.has_photo_out || a.photo_out) ? `/api/attendances/${a.id}/photo?type=out` : null,
        clockInPhoto: (a.has_photo_in || a.photo_in) ? `/api/attendances/${a.id}/photo?type=in` : null,
        clockOutPhoto: (a.has_photo_out || a.photo_out) ? `/api/attendances/${a.id}/photo?type=out` : null,
        hasPhotoIn: Boolean(a.has_photo_in || a.photo_in),
        hasPhotoOut: Boolean(a.has_photo_out || a.photo_out),
        clockInLat: parseFloat(a.lat_in) || undefined,
        clockInLong: parseFloat(a.long_in) || undefined,
        clockOutLat: parseFloat(a.lat_out) || undefined,
        clockOutLong: parseFloat(a.long_out) || undefined,
        status: a.status,
        lateMinutes: a.late_minutes || 0,
        earlyLeavingMinutes: a.early_leaving_minutes || 0,
        workDurationMinutes: a.work_duration_minutes || 0,
        isLocked: a.is_locked === true,
        isPerimeterBreached: a.is_perimeter_breached === true,
        perimeterBreachCount: a.perimeter_breach_count || 0,
        timeOutsideMinutes: a.time_outside_minutes || 0,
        notes: a.notes,
        biometricScore: a.biometric_score != null ? parseFloat(a.biometric_score) : undefined,
        biometricMatch: a.biometric_match != null ? a.biometric_match : undefined,
        geofenceDistance: a.geofence_distance_meters != null ? parseFloat(a.geofence_distance_meters) : undefined,
        geofenceValid: a.geofence_valid != null ? a.geofence_valid : undefined,
        isMockLocation: a.is_mock_location === true,
        securityFlags: Array.isArray(a.security_flags) ? a.security_flags : (typeof a.security_flags === 'string' ? JSON.parse(a.security_flags) : []),
        isEarlyLeave: a.is_early_leave === true,
        earlyLeaveReason: a.early_leave_reason,
        earlyLeaveCategory: a.early_leave_category,
        isRemoteUnlocked: a.is_remote_unlocked === true,
        remoteUnlockedBy: a.remote_unlocked_by,
        remoteUnlockedAt: a.remote_unlocked_at,
        isOnBreak: a.is_on_break === true,
        breakStartTime: a.break_start_time,
        breakEndTime: a.break_end_time,
        breakDurationMinutes: a.break_duration_minutes || 0,
      };
    });

    const perimeterViolations = violationsRes.rows.map((v) => ({
      id: v.id,
      userId: v.user_id,
      userName: v.user_name || 'Karyawan',
      userNip: v.user_nip || '',
      attendanceId: v.attendance_id,
      divisionId: v.division_id,
      divisionName: v.division_name || '',
      violationDate: v.violation_date ? new Date(v.violation_date).toISOString().split('T')[0] : '',
      detectedAt: v.detected_at,
      distanceMeters: v.distance_meters != null ? parseFloat(v.distance_meters) : 0,
      exitLatitude: v.exit_latitude != null ? parseFloat(v.exit_latitude) : undefined,
      exitLongitude: v.exit_longitude != null ? parseFloat(v.exit_longitude) : undefined,
      durationOutsideMinutes: v.duration_outside_minutes || 0,
      status: v.status || 'active',
      notes: v.notes || '',
      resolutionNotes: v.resolution_notes || '',
      resolvedBy: v.resolved_by,
      resolvedByName: v.resolved_by_name || '',
      resolvedAt: v.resolved_at,
      createdAt: v.created_at,
    }));

    res.json({
      success: true,
      data: {
        serverTime: new Date().toISOString(),
        users,
        roles,
        divisions,
        shifts,
        office,
        company,
        attendances,
        perimeterViolations,
        leaves: leavesRes.rows.map(sanitizeLeaveRow),
        overtimeSettings: overtimeSettingsRes.rows[0] || null,
        overtimeRecords: overtimeRecordsRes.rows,
        payrollSettings: payrollSettingsRes.rows[0] || null,
        notifications: notificationsRes.rows,
        shiftSwaps: shiftSwapsRes.rows,
        salaryProfiles: salaryProfilesRes.rows,
        payrollPeriods: payrollPeriodsRes.rows,
        disciplinary: (disciplinaryRes?.rows || []).map((d) => ({
          id: d.id,
          userId: d.user_id,
          userName: d.user_name || 'Karyawan',
          userNip: d.user_nip || '',
          divisionName: d.division_name || '-',
          spType: d.sp_type,
          letterNumber: d.letter_number || '',
          violationDate: d.violation_date ? new Date(d.violation_date).toISOString().split('T')[0] : '',
          violationType: d.violation_type || 'Kedisiplinan',
          description: d.description || '',
          sanction: d.sanction || '',
          issuedBy: d.issued_by,
          issuedByName: d.issued_by_name || 'Super Administrator',
          validUntil: d.valid_until ? new Date(d.valid_until).toISOString().split('T')[0] : '',
          status: d.status || 'active',
          notes: d.notes || '',
          createdAt: d.created_at,
          updatedAt: d.updated_at,
        })),
        kpi: (kpiRes?.rows || []).map((k) => ({
          id: k.id,
          userId: k.user_id,
          userName: k.user_name || 'Karyawan',
          userNip: k.user_nip || '',
          divisionName: k.division_name || '-',
          periodMonth: k.period_month,
          attendanceScore: Number(k.attendance_score) || 100,
          operationalScore: Number(k.operational_score) || 85,
          competencyScore: Number(k.competency_score) || 85,
          finalScore: Number(k.final_score) || 88,
          grade: k.grade || 'A',
          evaluatorId: k.evaluator_id,
          evaluatorName: k.evaluator_name || 'Super Administrator',
          feedback: k.feedback || '',
          status: k.status || 'final',
          createdAt: k.created_at,
          updatedAt: k.updated_at,
        })),
      },
    });
  } catch (err) {
    console.error('Bootstrap error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 2.1 SHIFTS MANAGEMENT ──────────────────────────────────────────────────
app.get('/api/shifts', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM hrm_shifts ORDER BY start_time ASC');
    const shifts = result.rows.map((s) => {
      let code = 'SHF';
      if (s.name.includes('Day Shift')) code = 'DAY';
      else if (s.name.includes('Shift III')) code = 'SHF-III';
      else if (s.name.includes('Shift II')) code = 'SHF-II';
      else if (s.name.includes('Shift I ') || s.name.includes('Shift I(')) code = 'SHF-I';
      else if (s.code) code = s.code;
      else code = s.name.substring(0, 4).toUpperCase();
      return {
        id: s.id,
        code,
        name: s.name,
        startTime: s.start_time ? s.start_time.substring(0, 5) : '08:00',
        endTime: s.end_time ? s.end_time.substring(0, 5) : '17:00',
        breakStartTime: s.break_start_time ? s.break_start_time.substring(0, 5) : '12:00',
        breakEndTime: s.break_end_time ? s.break_end_time.substring(0, 5) : '13:00',
        breakDurationMinutes: s.break_duration_minutes || 60,
        lateToleranceMinutes: s.late_tolerance_minutes || 15,
        isDefault: s.is_default,
      };
    });
    res.json({ success: true, data: shifts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/shifts', async (req, res) => {
  const { name, startTime, endTime, breakStartTime, breakEndTime, breakDurationMinutes, lateToleranceMinutes, isDefault } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ success: false, error: 'Nama shift wajib diisi' });

  const sanitizeTimeParam = (val, fallback = '08:00:00') => {
    if (!val) return fallback;
    const parts = String(val).trim().split(':');
    const h = parts[0] || '08';
    const m = parts[1] || '00';
    const s = parts[2] || '00';
    return `${h.padStart(2, '0')}:${m.padStart(2, '0')}:${s.padStart(2, '0')}`;
  };

  const cleanName = name.trim();
  const cleanStart = sanitizeTimeParam(startTime, '07:30:00');
  const cleanEnd = sanitizeTimeParam(endTime, '16:30:00');
  const isCrossDay = cleanEnd < cleanStart;

  let shiftCode = req.body.code ? String(req.body.code).trim().toUpperCase() : '';
  if (!shiftCode) {
    if (cleanName.includes('Day Shift')) shiftCode = 'DAY';
    else if (cleanName.includes('Shift III')) shiftCode = 'SHF-III';
    else if (cleanName.includes('Shift II')) shiftCode = 'SHF-II';
    else if (cleanName.includes('Shift I')) shiftCode = 'SHF-I';
    else shiftCode = cleanName.replace(/[^a-zA-Z0-9]/g, '').substring(0, 8).toUpperCase() || 'SHF';
  }

  try {
    if (isDefault) {
      await pool.query('UPDATE hrm_shifts SET is_default = false');
    }
    const result = await pool.query(
      `INSERT INTO hrm_shifts (name, code, start_time, end_time, break_start_time, break_end_time, break_duration_minutes, late_tolerance_minutes, is_default, is_cross_day)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (name) DO UPDATE SET
         code = COALESCE(EXCLUDED.code, hrm_shifts.code),
         start_time = EXCLUDED.start_time,
         end_time = EXCLUDED.end_time,
         break_start_time = EXCLUDED.break_start_time,
         break_end_time = EXCLUDED.break_end_time,
         break_duration_minutes = EXCLUDED.break_duration_minutes,
         late_tolerance_minutes = EXCLUDED.late_tolerance_minutes,
         is_default = EXCLUDED.is_default,
         is_cross_day = EXCLUDED.is_cross_day
       RETURNING *;`,
      [
        cleanName,
        shiftCode,
        cleanStart,
        cleanEnd,
        sanitizeTimeParam(breakStartTime, '12:00:00'),
        sanitizeTimeParam(breakEndTime, '13:00:00'),
        Number(breakDurationMinutes) || 60,
        Number(lateToleranceMinutes) || 15,
        isDefault === true,
        isCrossDay
      ]
    );

    const s = result.rows[0];
    res.json({
      success: true,
      data: {
        id: s.id,
        code: s.code || shiftCode,
        name: s.name,
        startTime: s.start_time ? s.start_time.substring(0, 5) : '08:00',
        endTime: s.end_time ? s.end_time.substring(0, 5) : '17:00',
        breakStartTime: s.break_start_time ? s.break_start_time.substring(0, 5) : '12:00',
        breakEndTime: s.break_end_time ? s.break_end_time.substring(0, 5) : '13:00',
        breakDurationMinutes: s.break_duration_minutes || 60,
        lateToleranceMinutes: s.late_tolerance_minutes || 15,
        isDefault: s.is_default,
        isCrossDay: s.is_cross_day,
      }
    });
  } catch (err) {
    console.error('[Add Shift Error]:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/shifts/:id', async (req, res) => {
  const { id } = req.params;
  const { name, startTime, endTime, breakStartTime, breakEndTime, breakDurationMinutes, lateToleranceMinutes, isDefault, code } = req.body;

  const sanitizeTimeParam = (val, fallback = '08:00:00') => {
    if (!val) return fallback;
    const parts = String(val).trim().split(':');
    const h = parts[0] || '08';
    const m = parts[1] || '00';
    const s = parts[2] || '00';
    return `${h.padStart(2, '0')}:${m.padStart(2, '0')}:${s.padStart(2, '0')}`;
  };

  try {
    if (isDefault) {
      await pool.query('UPDATE hrm_shifts SET is_default = false WHERE id != $1', [id]);
    }
    const cleanStart = startTime ? sanitizeTimeParam(startTime) : null;
    const cleanEnd = endTime ? sanitizeTimeParam(endTime) : null;
    const isCrossDay = (cleanStart && cleanEnd) ? (cleanEnd < cleanStart) : null;

    const result = await pool.query(
      `UPDATE hrm_shifts SET
         name = COALESCE($1, name),
         code = COALESCE($2, code),
         start_time = COALESCE($3, start_time),
         end_time = COALESCE($4, end_time),
         break_start_time = COALESCE($5, break_start_time),
         break_end_time = COALESCE($6, break_end_time),
         break_duration_minutes = COALESCE($7, break_duration_minutes),
         late_tolerance_minutes = COALESCE($8, late_tolerance_minutes),
         is_default = COALESCE($9, is_default),
         is_cross_day = COALESCE($10, is_cross_day)
       WHERE id = $11
       RETURNING *;`,
      [
        name ? name.trim() : null,
        code ? code.trim().toUpperCase() : null,
        cleanStart,
        cleanEnd,
        breakStartTime ? sanitizeTimeParam(breakStartTime) : null,
        breakEndTime ? sanitizeTimeParam(breakEndTime) : null,
        breakDurationMinutes != null ? Number(breakDurationMinutes) : null,
        lateToleranceMinutes != null ? Number(lateToleranceMinutes) : null,
        isDefault != null ? isDefault : null,
        isCrossDay,
        id
      ]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Shift tidak ditemukan' });
    }
    const s = result.rows[0];
    res.json({
      success: true,
      data: {
        id: s.id,
        code: s.code || (s.name.substring(0, 4).toUpperCase()),
        name: s.name,
        startTime: s.start_time ? s.start_time.substring(0, 5) : '08:00',
        endTime: s.end_time ? s.end_time.substring(0, 5) : '17:00',
        breakStartTime: s.break_start_time ? s.break_start_time.substring(0, 5) : '12:00',
        breakEndTime: s.break_end_time ? s.break_end_time.substring(0, 5) : '13:00',
        breakDurationMinutes: s.break_duration_minutes || 60,
        lateToleranceMinutes: s.late_tolerance_minutes || 15,
        isDefault: s.is_default,
        isCrossDay: s.is_cross_day,
      }
    });
  } catch (err) {
    console.error('[Update Shift Error]:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/shifts/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const isUuid = UUID_REGEX.test(id);
    let targetShift = null;

    if (isUuid) {
      const sRes = await pool.query('SELECT * FROM hrm_shifts WHERE id = $1', [id]);
      if (sRes.rows.length > 0) targetShift = sRes.rows[0];
    } else {
      const sRes = await pool.query('SELECT * FROM hrm_shifts WHERE code = $1 OR name ILIKE $1 LIMIT 1', [id]);
      if (sRes.rows.length > 0) targetShift = sRes.rows[0];
    }

    if (!targetShift) {
      return res.json({ success: true, message: 'Shift tidak ada di database atau sudah terhapus.' });
    }

    const shiftUuid = targetShift.id;

    if (targetShift.is_default) {
      return res.status(400).json({ success: false, error: 'Shift utama (default) tidak dapat dihapus.' });
    }

    const countCheck = await pool.query('SELECT count(*) FROM hrm_shifts');
    if (parseInt(countCheck.rows[0].count) <= 1) {
      return res.status(400).json({ success: false, error: 'Minimal harus ada 1 shift yang aktif di sistem.' });
    }

    const userCheck = await pool.query('SELECT count(*) FROM hrm_profiles WHERE shift_id = $1', [shiftUuid]);
    if (parseInt(userCheck.rows[0].count) > 0) {
      return res.status(400).json({
        success: false,
        error: `Shift "${targetShift.name}" tidak dapat dihapus karena masih digunakan oleh ${userCheck.rows[0].count} karyawan.`
      });
    }

    // Unlink any foreign key references gracefully
    await pool.query('UPDATE hrm_shift_substitutions SET shift_id = NULL WHERE shift_id = $1', [shiftUuid]).catch(() => {});
    await pool.query('UPDATE hrm_employee_schedules SET shift_id = NULL WHERE shift_id = $1', [shiftUuid]).catch(() => {});
    await pool.query('UPDATE hrm_attendances SET shift_id = NULL WHERE shift_id = $1', [shiftUuid]).catch(() => {});

    await pool.query('DELETE FROM hrm_shifts WHERE id = $1', [shiftUuid]);
    res.json({ success: true, message: `Shift "${targetShift.name}" berhasil dihapus.` });
  } catch (err) {
    console.error('[Delete Shift Error]', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/shifts/:id/default', async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('UPDATE hrm_shifts SET is_default = false');
    const result = await pool.query('UPDATE hrm_shifts SET is_default = true WHERE id = $1 RETURNING *', [id]);
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 3. USERS MANAGEMENT ──────────────────────────────────────────────────────
app.get('/api/users', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT p.*, r.name as role_code, r.label as role_label,
             COALESCE(d.name, p.division_name, 'Umum') as resolved_division_name,
             d.location_name as division_location_name,
             d.radius_meters as division_radius_meters,
             d.latitude as division_latitude,
             d.longitude as division_longitude,
             COALESCE(today_sched.today_shift_name, s.name) as shift_name,
             COALESCE(today_sched.today_shift_start_time, s.start_time::text) as shift_start_time,
             COALESCE(today_sched.today_shift_end_time, s.end_time::text) as shift_end_time,
             today_sched.today_shift_id,
             today_sched.today_shift_code,
             today_sched.today_is_off,
             sp.hourly_overtime_rate, sp.base_salary, sp.severance_scheme
      FROM hrm_profiles p
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_shifts s ON p.shift_id = s.id
      LEFT JOIN LATERAL (
        SELECT es.shift_id as today_shift_id,
               es.shift_name as today_shift_name,
               es.start_time as today_shift_start_time,
               es.end_time as today_shift_end_time,
               es.is_off as today_is_off,
               es.shift_code as today_shift_code
        FROM hrm_employee_schedules es
        WHERE es.user_id = p.id AND es.schedule_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date
        LIMIT 1
      ) today_sched ON true
      LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
      ORDER BY p.employee_sequence_no ASC NULLS LAST, p.created_at ASC
    `);
    res.json({ success: true, data: result.rows.map(formatUserRow) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/users/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query(`
      SELECT p.*, r.name as role_code, r.label as role_label,
             COALESCE(d.name, p.division_name, 'Umum') as resolved_division_name,
             d.location_name as division_location_name,
             d.radius_meters as division_radius_meters,
             d.latitude as division_latitude,
             d.longitude as division_longitude,
             COALESCE(today_sched.today_shift_name, s.name) as shift_name,
             COALESCE(today_sched.today_shift_start_time, s.start_time::text) as shift_start_time,
             COALESCE(today_sched.today_shift_end_time, s.end_time::text) as shift_end_time,
             today_sched.today_shift_id,
             today_sched.today_shift_code,
             today_sched.today_is_off,
             sp.hourly_overtime_rate, sp.base_salary, sp.severance_scheme,
             (SELECT a.photo_in FROM hrm_attendances a WHERE a.user_id = p.id AND a.photo_in IS NOT NULL ORDER BY a.attendance_date DESC, a.created_at DESC LIMIT 1) as latest_attendance_photo
      FROM hrm_profiles p
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_shifts s ON p.shift_id = s.id
      LEFT JOIN LATERAL (
        SELECT es.shift_id as today_shift_id,
               es.shift_name as today_shift_name,
               es.start_time as today_shift_start_time,
               es.end_time as today_shift_end_time,
               es.is_off as today_is_off,
               es.shift_code as today_shift_code
        FROM hrm_employee_schedules es
        WHERE es.user_id = p.id AND es.schedule_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date
        LIMIT 1
      ) today_sched ON true
      LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
      WHERE p.id::text = $1 OR p.nip = $1 OR LOWER(p.email) = LOWER($1)
      LIMIT 1
    `, [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }
    const formatted = formatUserRow(result.rows[0]);
    res.json({ success: true, user: formatted, data: formatted });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Endpoint avatar foto profil karyawan on-demand dengan HTTP Cache + ETag (Zero subquery lag)
app.get('/api/users/:id/avatar', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query(
      `SELECT p.id, p.avatar_url, p.face_photo_url, p.face_enrolled_photo
       FROM hrm_profiles p
       WHERE p.id::text = $1 OR p.nip = $1 OR LOWER(p.email) = LOWER($1)
       LIMIT 1`,
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'User tidak ditemukan' });
    }
    const r = result.rows[0];
    const isValidPhoto = (s) => typeof s === 'string' && (s.startsWith('data:image/') || s.startsWith('http://') || s.startsWith('https://'));
    let targetAvatar = [r.avatar_url, r.face_enrolled_photo, r.face_photo_url].find(isValidPhoto);

    // Hanya query hrm_attendances jika ketiga kolom foto di profil kosong
    if (!targetAvatar) {
      const attPhotoRes = await pool.query(
        'SELECT photo_in FROM hrm_attendances WHERE user_id = $1 AND photo_in IS NOT NULL ORDER BY attendance_date DESC, created_at DESC LIMIT 1',
        [r.id]
      );
      if (attPhotoRes.rows.length > 0 && isValidPhoto(attPhotoRes.rows[0].photo_in)) {
        targetAvatar = attPhotoRes.rows[0].photo_in;
      }
    }

    return streamBase64Media(req, res, targetAvatar, 'av', r.id, 'Avatar belum diset');
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/users', async (req, res) => {
  const u = req.body;
  if (!u.nip || !u.fullName || !u.email) {
    return res.status(400).json({ success: false, error: 'NIP, nama lengkap, dan email wajib diisi' });
  }

  // Enforce: Hanya Superadmin yang bisa menentukan role Superadmin
  const operatorRole = req.headers['x-user-role'] || req.body.operatorRole || req.body.currentOperatorRole;
  if ((u.roleName === 'superadmin' || u.roleId === 'role-superadmin') && operatorRole && operatorRole !== 'superadmin') {
    return res.status(403).json({ success: false, error: 'Hanya Superadmin yang berhak menetapkan role Superadmin.' });
  }

  try {
    const resolvedRole = await resolveRoleId(u.roleId, u.roleName);
    const resolvedDiv = await resolveDivisionId(u.divisionId, u.divisionName);
    const resolvedShift = await resolveShiftId(u.shiftId);
    const resolvedKrId = u.kepalaReguId && UUID_REGEX.test(u.kepalaReguId) ? u.kepalaReguId : null;

    const query = `
      INSERT INTO hrm_profiles (
        nip, full_name, email, password, phone, role_name, role_id,
        division_name, division_id, shift_id, employment_status,
        annual_leave_quota, used_leave_days, is_active,
        address, city, province, postal_code,
        gender, birth_place, birth_date,
        emergency_contact, emergency_phone, emergency_relation,
        nickname, nik, npwp, religion, marital_status, blood_type, education,
        join_date, contract_type, contract_end_date,
        bpjs_kesehatan, bpjs_ketenagakerjaan, avatar_url, kepala_regu_id
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11,
        $12, $13, $14,
        $15, $16, $17, $18,
        $19, $20, $21,
        $22, $23, $24,
        $25, $26, $27, $28, $29, $30, $31,
        $32, $33, $34,
        $35, $36, $37, $38
      )
      ON CONFLICT (email) DO UPDATE SET
        nip = EXCLUDED.nip,
        full_name = EXCLUDED.full_name,
        password = COALESCE(EXCLUDED.password, hrm_profiles.password),
        phone = EXCLUDED.phone,
        role_name = EXCLUDED.role_name,
        role_id = EXCLUDED.role_id,
        division_name = EXCLUDED.division_name,
        division_id = EXCLUDED.division_id,
        shift_id = EXCLUDED.shift_id,
        employment_status = EXCLUDED.employment_status,
        annual_leave_quota = EXCLUDED.annual_leave_quota,
        is_active = EXCLUDED.is_active,
        address = EXCLUDED.address,
        city = EXCLUDED.city,
        province = EXCLUDED.province,
        postal_code = EXCLUDED.postal_code,
        gender = EXCLUDED.gender,
        birth_place = EXCLUDED.birth_place,
        birth_date = EXCLUDED.birth_date,
        emergency_contact = EXCLUDED.emergency_contact,
        emergency_phone = EXCLUDED.emergency_phone,
        emergency_relation = EXCLUDED.emergency_relation,
        nickname = EXCLUDED.nickname,
        nik = EXCLUDED.nik,
        npwp = EXCLUDED.npwp,
        religion = EXCLUDED.religion,
        marital_status = EXCLUDED.marital_status,
        blood_type = EXCLUDED.blood_type,
        education = EXCLUDED.education,
        join_date = EXCLUDED.join_date,
        contract_type = EXCLUDED.contract_type,
        contract_end_date = EXCLUDED.contract_end_date,
        bpjs_kesehatan = EXCLUDED.bpjs_kesehatan,
        bpjs_ketenagakerjaan = EXCLUDED.bpjs_ketenagakerjaan,
        avatar_url = COALESCE(EXCLUDED.avatar_url, hrm_profiles.avatar_url),
        kepala_regu_id = COALESCE(EXCLUDED.kepala_regu_id, hrm_profiles.kepala_regu_id),
        updated_at = NOW()
      RETURNING *;
    `;
    let divName = u.divisionName;
    if (!divName && resolvedDiv) {
      const dRes = await pool.query('SELECT name FROM hrm_divisions WHERE id = $1', [resolvedDiv]);
      if (dRes.rows.length > 0) divName = dRes.rows[0].name;
    }

    const result = await pool.query(query, [
      u.nip,
      u.fullName,
      u.email.trim().toLowerCase(),
      u.password || 'password123',
      u.phone || '',
      u.roleName || 'karyawan',
      resolvedRole,
      divName || '',
      resolvedDiv,
      resolvedShift,
      u.employmentStatus || 'permanent',
      u.annualLeaveQuota || 12,
      u.usedLeaveDays || 0,
      u.isActive !== false,
      u.address || null,
      u.city || null,
      u.province || null,
      u.postalCode || null,
      u.gender || null,
      u.birthPlace || null,
      u.birthDate || null,
      u.emergencyContact || u.emergencyContactName || null,
      u.emergencyPhone || u.emergencyContactPhone || null,
      u.emergencyRelation || u.emergencyContactRelation || null,
      u.nickname || null,
      u.nik || null,
      u.npwp || u.npwpPersonal || null,
      u.religion || null,
      u.maritalStatus || null,
      u.bloodType || null,
      u.education || null,
      u.joinDate || null,
      u.contractType || null,
      u.contractEndDate || null,
      u.bpjsKesehatan || null,
      u.bpjsKetenagakerjaan || null,
      u.avatarUrl || null,
      resolvedKrId,
    ]);

    const createdId = result.rows[0].id;
    const fullUserRes = await pool.query(`
      SELECT p.*, r.name as role_code, r.label as role_label,
             kr.full_name as kepala_regu_name,
             COALESCE(d.name, p.division_name, 'Umum') as resolved_division_name,
             d.location_name as division_location_name,
             d.radius_meters as division_radius_meters,
             d.latitude as division_latitude,
             d.longitude as division_longitude,
             s.name as shift_name,
             s.start_time as shift_start_time,
             s.end_time as shift_end_time
      FROM hrm_profiles p
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_shifts s ON p.shift_id = s.id
      LEFT JOIN hrm_profiles kr ON p.kepala_regu_id = kr.id
      WHERE p.id = $1
      LIMIT 1
    `, [createdId]);

    if (u.phone && String(u.phone).trim()) {
      sendFaceEnrollmentWelcomeWhatsApp(targetId).catch(e => console.warn('[Auto Welcome on User Update]:', e.message));
    }

    res.json({ success: true, data: formatUserRow(fullUserRes.rows[0]) });
  } catch (err) {
    console.error('Add user error:', err);
    res.status(400).json({ success: false, error: err.message });
  }
});

app.put('/api/users/:id', async (req, res) => {
  const { id } = req.params;
  const u = req.body;

  // Enforce: Hanya Superadmin yang bisa menentukan role Superadmin
  const operatorRole = req.headers['x-user-role'] || req.body.operatorRole || req.body.currentOperatorRole;
  if ((u.roleName === 'superadmin' || u.roleId === 'role-superadmin') && operatorRole && operatorRole !== 'superadmin') {
    return res.status(403).json({ success: false, error: 'Hanya Superadmin yang berhak menetapkan role Superadmin.' });
  }

  try {
    const isUuid = UUID_REGEX.test(id);
    let resolvedRole = undefined;
    let resolvedDiv = undefined;
    let resolvedShift = undefined;

    if (u.roleId || u.roleName) resolvedRole = await resolveRoleId(u.roleId, u.roleName);
    if (u.divisionId || u.divisionName) resolvedDiv = await resolveDivisionId(u.divisionId, u.divisionName);
    if (u.shiftId) resolvedShift = await resolveShiftId(u.shiftId);

    // If id is not a valid UUID, search by email or NIP
    let existing;
    if (isUuid) {
      existing = await pool.query('SELECT * FROM hrm_profiles WHERE id = $1', [id]);
    } else {
      existing = await pool.query(
        'SELECT * FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($2)',
        [u.email || '', u.nip || '']
      );
    }

    if (existing.rows.length === 0) {
      // If not found, forward to create/upsert
      const insertRes = await pool.query(
        `INSERT INTO hrm_profiles (
          nip, full_name, email, password, phone, role_name, role_id,
          division_name, division_id, shift_id, address, city, province, postal_code, is_active
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, true)
        ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name, updated_at = NOW()
        RETURNING *;`,
        [
          u.nip || `EMP${Date.now().toString().slice(-4)}`,
          u.fullName || 'Karyawan',
          (u.email || '').trim().toLowerCase(),
          u.password || 'password123',
          u.phone || '',
          u.roleName || 'karyawan',
          resolvedRole || null,
          u.divisionName || '',
          resolvedDiv || null,
          resolvedShift || null,
          u.address || '',
          u.city || '',
          u.province || '',
          u.postalCode || '',
        ]
      );
      return res.json({ success: true, data: formatUserRow(insertRes.rows[0]) });
    }

    let divName = u.divisionName;
    if (!divName && resolvedDiv) {
      const dRes = await pool.query('SELECT name FROM hrm_divisions WHERE id = $1', [resolvedDiv]);
      if (dRes.rows.length > 0) divName = dRes.rows[0].name;
    }

    const targetId = existing.rows[0].id;
    const krParam = u.kepalaReguId === null || u.kepalaReguId === '' ? '__SET_NULL__' : (u.kepalaReguId && UUID_REGEX.test(u.kepalaReguId) ? u.kepalaReguId : undefined);

    const query = `
      UPDATE hrm_profiles SET
        nip = COALESCE($1, nip),
        full_name = COALESCE($2, full_name),
        email = COALESCE($3, email),
        phone = COALESCE($4, phone),
        role_name = COALESCE($5, role_name),
        role_id = COALESCE(NULLIF($6::text, '')::uuid, role_id),
        division_name = COALESCE($7, division_name),
        division_id = COALESCE(NULLIF($8::text, '')::uuid, division_id),
        shift_id = COALESCE(NULLIF($9::text, '')::uuid, shift_id),
        password = COALESCE($10, password),
        is_active = COALESCE($11::boolean, is_active),
        address = COALESCE($12, address),
        city = COALESCE($13, city),
        province = COALESCE($14, province),
        postal_code = COALESCE($15, postal_code),
        gender = COALESCE($16, gender),
        birth_place = COALESCE($17, birth_place),
        birth_date = COALESCE(NULLIF($18::text, '')::date, birth_date),
        emergency_contact = COALESCE($19, emergency_contact),
        emergency_phone = COALESCE($20, emergency_phone),
        annual_leave_quota = COALESCE($21::integer, annual_leave_quota),
        used_leave_days = COALESCE($22::integer, used_leave_days),
        permission_quota = COALESCE($23::integer, permission_quota),
        used_permission_days = COALESCE($24::integer, used_permission_days),
        overtime_eligible = COALESCE($25::boolean, overtime_eligible),
        max_daily_overtime_hours = COALESCE($26::numeric, max_daily_overtime_hours),
        overtime_rate_override = COALESCE($27::numeric, overtime_rate_override),
        avatar_url = COALESCE($28, avatar_url),
        kepala_regu_id = CASE WHEN $29 = '__SET_NULL__' THEN NULL WHEN $29 IS NOT NULL AND $29 != '' THEN $29::uuid ELSE kepala_regu_id END,
        updated_at = NOW()
      WHERE id = $30::uuid
      RETURNING id;
    `;
    await pool.query(query, [
      u.nip || null,
      u.fullName || null,
      u.email ? u.email.trim().toLowerCase() : null,
      u.phone || null,
      u.roleName || null,
      resolvedRole ? String(resolvedRole) : null,
      divName || null,
      resolvedDiv ? String(resolvedDiv) : null,
      resolvedShift ? String(resolvedShift) : null,
      u.password || null,
      u.isActive !== undefined ? Boolean(u.isActive) : null,
      u.address || null,
      u.city || null,
      u.province || null,
      u.postalCode || null,
      u.gender || null,
      u.birthPlace || null,
      u.birthDate ? String(u.birthDate) : null,
      u.emergencyContact || u.emergencyContactName || null,
      u.emergencyPhone || u.emergencyContactPhone || null,
      u.annualLeaveQuota !== undefined && u.annualLeaveQuota !== null ? Number(u.annualLeaveQuota) : null,
      u.usedLeaveDays !== undefined && u.usedLeaveDays !== null ? Number(u.usedLeaveDays) : null,
      u.permissionQuota !== undefined && u.permissionQuota !== null ? Number(u.permissionQuota) : null,
      u.usedPermissionDays !== undefined && u.usedPermissionDays !== null ? Number(u.usedPermissionDays) : null,
      u.overtimeEligible !== undefined && u.overtimeEligible !== null ? Boolean(u.overtimeEligible) : null,
      u.maxDailyOvertimeHours !== undefined && u.maxDailyOvertimeHours !== null ? Number(u.maxDailyOvertimeHours) : null,
      u.overtimeRateOverride !== undefined && u.overtimeRateOverride !== null ? (u.overtimeRateOverride ? Number(u.overtimeRateOverride) : null) : null,
      u.avatarUrl || null,
      krParam || null,
      targetId,
    ]);

    // Sinkronisasi otomatis ke Roster Jadwal Kerja harian (hrm_employee_schedules)
    // agar perubahan shift dari Superadmin langsung aktif seketika di PWA tanpa konflik jadwal basi
    if (resolvedShift) {
      try {
        const sRes = await pool.query('SELECT * FROM hrm_shifts WHERE id = $1', [resolvedShift]);
        if (sRes.rows.length > 0) {
          const s = sRes.rows[0];
          const sStart = s.start_time ? s.start_time.substring(0, 5) : '07:30';
          const sEnd = s.end_time ? s.end_time.substring(0, 5) : '16:30';
          const isNight = Boolean(s.is_cross_day || (sEnd < sStart));

          // 1. Update seluruh jadwal yang ada mulai hari ini ke depan
          await pool.query(
            `UPDATE hrm_employee_schedules SET
              shift_id = $1,
              shift_code = COALESCE($2, shift_code, 'SHF'),
              shift_name = $3,
              start_time = $4,
              end_time = $5,
              duration_hours = 8.0,
              is_night_shift = $6,
              is_off = false,
              notes = 'Penugasan Shift Resmi (' || $3 || ')',
              updated_at = NOW()
            WHERE user_id = $7
              AND schedule_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date`,
            [s.id, s.code || 'SHF', s.name, sStart, sEnd, isNight, targetId]
          );

          // 2. Pastikan jadwal hari ini terdaftar (upsert)
          await pool.query(
            `INSERT INTO hrm_employee_schedules (
              user_id, schedule_date, shift_id, shift_code, shift_name,
              start_time, end_time, duration_hours, is_night_shift, is_off, notes, updated_at
            ) VALUES (
              $1, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date,
              $2, COALESCE($3, 'SHF'), $4, $5, $6, 8.0, $7, false,
              'Penugasan Shift Resmi (' || $4 || ')', NOW()
            )
            ON CONFLICT (user_id, schedule_date) DO UPDATE SET
              shift_id = EXCLUDED.shift_id,
              shift_code = EXCLUDED.shift_code,
              shift_name = EXCLUDED.shift_name,
              start_time = EXCLUDED.start_time,
              end_time = EXCLUDED.end_time,
              duration_hours = EXCLUDED.duration_hours,
              is_night_shift = EXCLUDED.is_night_shift,
              is_off = false,
              notes = EXCLUDED.notes,
              updated_at = NOW()`,
            [targetId, s.id, s.code || 'SHF', s.name, sStart, sEnd, isNight]
          );
        }
      } catch (schedSyncErr) {
        console.warn('[Sync Employee Shift Schedules] Notice:', schedSyncErr.message);
      }
    }

    const fullUserRes = await pool.query(`
      SELECT p.*, r.name as role_code, r.label as role_label,
             kr.full_name as kepala_regu_name,
             COALESCE(d.name, p.division_name, 'Umum') as resolved_division_name,
             d.location_name as division_location_name,
             d.radius_meters as division_radius_meters,
             d.latitude as division_latitude,
             d.longitude as division_longitude,
             s.name as shift_name,
             s.start_time as shift_start_time,
             s.end_time as shift_end_time
      FROM hrm_profiles p
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_shifts s ON p.shift_id = s.id
      LEFT JOIN hrm_profiles kr ON p.kepala_regu_id = kr.id
      WHERE p.id = $1
      LIMIT 1
    `, [targetId]);

    if (u.phone && String(u.phone).trim()) {
      sendFaceEnrollmentWelcomeWhatsApp(targetId).catch(e => console.warn('[Auto Welcome on User Update]:', e.message));
    }

    res.json({ success: true, data: formatUserRow(fullUserRes.rows[0]) });
  } catch (err) {
    console.error('Update user error:', err);
    res.status(400).json({ success: false, error: err.message });
  }
});

app.delete('/api/users/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const isUuid = UUID_REGEX.test(id);
    if (isUuid) {
      await pool.query('DELETE FROM hrm_profiles WHERE id = $1', [id]);
    } else {
      await pool.query('DELETE FROM hrm_profiles WHERE LOWER(nip) = LOWER($1) OR LOWER(email) = LOWER($1)', [id]);
    }
    res.json({ success: true, message: 'Karyawan berhasil dihapus' });
  } catch (err) {
    console.error('Delete user error:', err);
    res.status(400).json({ success: false, error: err.message });
  }
});

// ─── 4. ATTENDANCES (PRESENSI DENGAN SERVER-SIDE ANTI-FRAUD) ──────────────────

// Helper: Haversine Spherical Distance (Meters)
function calculateHaversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 10) / 10;
}


app.post('/api/attendances/clock-in', async (req, res) => {
  let {
    userId,
    date,
    time,
    photo,
    latitude,
    longitude,
    status,
    lateMinutes,
    notes,
    biometricScore,
    biometricMatch,
    geofenceDistance,
    geofenceValid,
    isMockLocation,
    securityFlags,
    deviceId,
    deviceModel,
  } = req.body;
  try {
    // 0. Profile & Device Binding Check (1 Karyawan = 1 HP Terdaftar)
    let validUserId = userId;
    let userProfile = null;
    let crossMidnightForcedShift = null;
    const userRes = await pool.query(
      `SELECT p.id, p.full_name, p.email, p.nip, p.division_id, p.shift_id, p.operational_group,
              p.custom_start_time, p.custom_end_time, p.late_tolerance_minutes, p.device_id, p.device_model, 
              p.is_device_bound, p.face_embedding, p.allowed_posts, p.allow_ogs_clock_out,
              d.name as division_name, d.code as division_code
       FROM hrm_profiles p
       LEFT JOIN hrm_divisions d ON p.division_id = d.id
       WHERE p.id::text = $1 OR p.nip = $1 OR LOWER(p.email) = LOWER($1) 
       LIMIT 1`,
      [userId]
    );
    if (userRes.rows.length > 0) {
      userProfile = userRes.rows[0];
      validUserId = userProfile.id;
      userId = validUserId;
    }

    const isExempt = isExemptFieldOfficer(userProfile);

    // ─── NORMALISASI TANGGAL CEKLOK LINTAS HARI (Shift III / SPKL Lembur Malam) ───
    // Ceklok masuk dini hari (sebelum tengah hari) bisa merupakan lanjutan Shift III atau SPKL lembur
    // tanggal sebelumnya yang melewati tengah malam. Jangan dicatat pada tanggal kalender hari ini,
    // karena dapat menabrak jadwal Shift III hari ini dan menimbulkan presensi terlambat palsu.
    try {
      if (validUserId) {
        const witaNowForDate = new Date(Date.now() + 8 * 3600000);
        let requestedDateStr = date ? String(date).slice(0, 10) : witaNowForDate.toISOString().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDateStr)) {
          requestedDateStr = witaNowForDate.toISOString().slice(0, 10);
        }
        let checkInMinsForDate = witaNowForDate.getUTCHours() * 60 + witaNowForDate.getUTCMinutes();
        if (time && typeof time === 'string' && /^\d{2}:\d{2}/.test(time)) {
          const [cH, cM] = time.substring(0, 5).split(':').map(Number);
          if (Number.isFinite(cH) && Number.isFinite(cM)) checkInMinsForDate = cH * 60 + cM;
        }
        if (checkInMinsForDate < 12 * 60) {
          const baseUtc = Date.parse(`${requestedDateStr}T00:00:00Z`);
          if (Number.isFinite(baseUtc)) {
            const prevDateStr = new Date(baseUtc - 86400000).toISOString().slice(0, 10);
            const toMins = (t) => {
              const s = String(t || '').substring(0, 5);
              if (!/^\d{2}:\d{2}$/.test(s)) return null;
              const [h, m] = s.split(':').map(Number);
              return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
            };
            // 1. SPKL lembur lintas hari pada tanggal sebelumnya
            const prevOtRes = await pool.query(
              `SELECT start_time, end_time FROM hrm_overtime_records
               WHERE user_id = $1 AND date = $2::date AND status = 'approved'
                 AND start_time IS NOT NULL AND end_time IS NOT NULL`,
              [validUserId, prevDateStr]
            );
            for (const otRow of prevOtRes.rows) {
              const otS = String(otRow.start_time).substring(0, 5);
              const otE = String(otRow.end_time).substring(0, 5);
              const otStartMins = toMins(otS);
              const otEndMins = toMins(otE);
              if (otStartMins == null || otEndMins == null) continue;
              const isCrossMidnightOt = otEndMins < otStartMins;
              if (!isCrossMidnightOt || checkInMinsForDate > otEndMins) continue;
              const existingNightAtt = await pool.query(
                `SELECT id FROM hrm_attendances
                 WHERE user_id = $1 AND attendance_date = $2::date AND clock_in IS NOT NULL
                   AND ((EXTRACT(HOUR FROM clock_in) * 60 + EXTRACT(MINUTE FROM clock_in)) >= $3
                        OR (EXTRACT(HOUR FROM clock_in) * 60 + EXTRACT(MINUTE FROM clock_in)) < $4)
                   AND (LOWER(COALESCE(shift_name, '')) LIKE '%shift iii%'
                        OR LOWER(COALESCE(shift_name, '')) LIKE '%shift 3%'
                        OR LOWER(COALESCE(shift_name, '')) LIKE '%lembur%'
                        OR LOWER(COALESCE(shift_name, '')) LIKE '%pengganti%')
                 LIMIT 1`,
                [validUserId, prevDateStr, otStartMins, otEndMins]
              );
              if (existingNightAtt.rows.length === 0) {
                let forcedName = `Shift Pengganti / Lembur (${otS} - ${otE} WITA)`;
                let forcedId = null;
                const shMatch = await pool.query(
                  `SELECT id, name FROM hrm_shifts WHERE start_time::text LIKE $1 AND end_time::text LIKE $2 LIMIT 1`,
                  [`${otS}%`, `${otE}%`]
                ).catch(() => ({ rows: [] }));
                if (shMatch.rows.length > 0) {
                  forcedId = shMatch.rows[0].id;
                  forcedName = `Shift Pengganti / Lembur (${otS} - ${otE} WITA)`;
                }
                crossMidnightForcedShift = { id: forcedId, name: forcedName, startTime: otS, endTime: otE, isCrossDay: true };
                date = prevDateStr;
                break;
              }
            }
            // 2. Jadwal Shift III lintas hari pada tanggal sebelumnya tanpa presensi malam
            if (!crossMidnightForcedShift) {
              const prevSchedRes = await pool.query(
                `SELECT shift_id, shift_name, shift_code, start_time, end_time, is_off, is_night_shift
                 FROM hrm_employee_schedules WHERE user_id = $1 AND schedule_date = $2::date LIMIT 1`,
                [validUserId, prevDateStr]
              );
              if (prevSchedRes.rows.length > 0 && !prevSchedRes.rows[0].is_off) {
                const ps = prevSchedRes.rows[0];
                const sMins = toMins(ps.start_time);
                const eMins = toMins(ps.end_time);
                const isCrossMidnightSched = eMins != null && sMins != null && (eMins < sMins || Boolean(ps.is_night_shift));
                if (isCrossMidnightSched && checkInMinsForDate <= eMins) {
                  const existingNightAtt = await pool.query(
                    `SELECT id FROM hrm_attendances
                     WHERE user_id = $1 AND attendance_date = $2::date AND clock_in IS NOT NULL
                       AND ((EXTRACT(HOUR FROM clock_in) * 60 + EXTRACT(MINUTE FROM clock_in)) >= $3
                            OR (EXTRACT(HOUR FROM clock_in) * 60 + EXTRACT(MINUTE FROM clock_in)) < $4)
                       AND (LOWER(COALESCE(shift_name, '')) LIKE '%shift iii%'
                            OR LOWER(COALESCE(shift_name, '')) LIKE '%shift 3%'
                            OR LOWER(COALESCE(shift_name, '')) LIKE '%lembur%'
                            OR LOWER(COALESCE(shift_name, '')) LIKE '%pengganti%')
                     LIMIT 1`,
                    [validUserId, prevDateStr, sMins, eMins]
                  );
                  if (existingNightAtt.rows.length === 0) {
                    crossMidnightForcedShift = {
                      id: ps.shift_id || null,
                      name: ps.shift_name || 'Shift III (22:30 - 07:30 WITA)',
                      startTime: String(ps.start_time || '22:30').substring(0, 5),
                      endTime: String(ps.end_time || '07:30').substring(0, 5),
                      isCrossDay: true,
                    };
                    date = prevDateStr;
                  }
                }
              }
            }
          }
        }
      }
    } catch (crossMidnightErr) {
      console.warn('[ClockIn] Cross-midnight date normalization warn:', crossMidnightErr.message);
    }

    // Cek apakah presensi dilakukan dalam konteks Simulasi Sosialisasi (DIV-SIM)
    let isSimulationSession = false;
    let simDivision = null;
    try {
      const simDivRes = await pool.query(`SELECT * FROM hrm_divisions WHERE code = 'DIV-SIM' LIMIT 1`);
      if (simDivRes.rows.length > 0) {
        simDivision = simDivRes.rows[0];
        const isUserInSimDiv = userProfile && (userProfile.division_id === simDivision.id || userProfile.division_code === 'DIV-SIM');
        const isExplicitSim = req.body.isSimulation === true || req.body.isSimulation === 'true';
        // HANYA aktif jika karyawan memang berasal dari divisi DIV-SIM atau eksplisit sesi simulasi
        if (isUserInSimDiv || isExplicitSim) {
          isSimulationSession = true;
        }
      }
    } catch (simErr) {
      console.warn('[SimulationCheck] Warning:', simErr.message);
    }

    // Validasi Jam Kerja Shift Karyawan (Server-side Shift Window Guard)
    // Sesi simulasi / sosialisasi otomatis diizinkan bebas jadwal 24 jam penuh!
    // ─── UNIFIED REALTIME SHIFT & ROSTER RESOLUTION (UNTUK SEMUA POLA SHIFT) ───
    let activeShiftId = null;
    let activeShiftName = null;
    let shiftStartTime = '07:30';
    let shiftEndTime = '16:30';
    let isCrossDay = false;
    let isEmployeeOffToday = false;
    let effectiveLateTolerance = (userProfile && Number.isFinite(userProfile.late_tolerance_minutes))
      ? Number(userProfile.late_tolerance_minutes)
      : 15;

    const isEmergencyOverride = req.body.isEmergencyOverride === true || req.body.isEmergencyOverride === 'true';
    const cleanEmergencyReason = (req.body.emergencyReason || req.body.emergencyOvertimeReason || notes || '').trim();

    let hasDailySchedule = false;

    // Prioritas 1: Periksa Roster Jadwal Kerja harian (hrm_employee_schedules) hari ini
    if (userProfile) {
      try {
        const schedRes = await pool.query(
          `SELECT es.*, s.is_cross_day as shift_is_cross_day, s.id as master_shift_id, s.name as master_shift_name, s.late_tolerance_minutes as master_shift_tolerance
           FROM hrm_employee_schedules es
           LEFT JOIN hrm_shifts s ON es.shift_id = s.id OR s.code = es.shift_code
           WHERE es.user_id = $1 AND es.schedule_date = $2::date
           LIMIT 1`,
          [validUserId, date]
        );
        if (schedRes.rows.length > 0) {
          hasDailySchedule = true;
          const es = schedRes.rows[0];
          if (es.is_off) {
            isEmployeeOffToday = true;
          }
          if (es.start_time) {
            shiftStartTime = es.start_time.substring(0, 5);
          }
          if (es.end_time) {
            shiftEndTime = es.end_time.substring(0, 5);
          }
          isCrossDay = Boolean(es.is_night_shift || es.shift_is_cross_day);
          activeShiftName = es.shift_name || es.master_shift_name || `Shift ${es.shift_code}`;
          activeShiftId = (es.shift_id && UUID_REGEX.test(es.shift_id)) ? es.shift_id : (es.master_shift_id || null);
          if (!activeShiftId) {
            const codeUpper = String(es.shift_code || '').trim().toUpperCase();
            const nameUpper = String(activeShiftName || '').toUpperCase();
            if (codeUpper === 'M' || nameUpper.includes('SHIFT III') || nameUpper.includes('SHIFT 3')) {
              activeShiftId = 'c394c927-d6b1-4376-9739-84c78aa8477d';
              isCrossDay = true;
            } else if (codeUpper === 'S' || nameUpper.includes('SHIFT II') || nameUpper.includes('SHIFT 2')) {
              activeShiftId = 'd61c9fd6-d93e-406e-8781-0bfe8189dbfa';
            } else if (codeUpper === 'P' || nameUpper.includes('SHIFT I ') || nameUpper.includes('SHIFT I(') || nameUpper.includes('SHIFT 1')) {
              activeShiftId = '6203b9f0-b42d-40e2-8e8d-fd5767e0ef4b';
            }
          }
          if (es.master_shift_tolerance != null && userProfile.late_tolerance_minutes == null) {
            effectiveLateTolerance = Number(es.master_shift_tolerance);
          }
        }
      } catch (schedErr) {
        console.warn('[ShiftSchedLookup Warning]:', schedErr.message);
      }
    }

    // ─── OTORITAS JADWAL HARIAN: shift dari klien (profil/default lokal yang basi) TIDAK BOLEH
    // menimpa roster harian. Override hanya sah untuk sesi ke-2 (sudah clock-out hari ini),
    // SPKL lembur approved, pengganti/relief, atau tukar shift approved.
    let allowRequestedShiftOverride = true;
    if (hasDailySchedule && !isEmployeeOffToday && validUserId && date) {
      try {
        const overrideRes = await pool.query(
          `SELECT 1 FROM hrm_attendances WHERE user_id = $1 AND attendance_date = $2::date AND clock_out IS NOT NULL
           UNION ALL SELECT 1 FROM hrm_overtime_records WHERE user_id = $1 AND date = $2::date AND status = 'approved'
           UNION ALL SELECT 1 FROM hrm_shift_substitutions WHERE (relief_user_id = $1 OR original_user_id = $1) AND duty_date = $2::date AND status = 'approved'
           UNION ALL SELECT 1 FROM hrm_leave_daily_substitutes WHERE substitute_id = $1 AND duty_date = $2::date
           UNION ALL SELECT 1 FROM hrm_shift_swaps WHERE (substitute_id = $1 OR requester_id = $1) AND swap_date = $2::date AND status = 'approved'
           LIMIT 1`,
          [validUserId, date]
        );
        allowRequestedShiftOverride = overrideRes.rows.length > 0;
      } catch (overrideErr) {
        console.warn('[ClockIn] Schedule authority override check warn:', overrideErr.message);
        allowRequestedShiftOverride = true;
      }
    }
    const ignoreRequestedShift = Boolean(hasDailySchedule && !isEmployeeOffToday && !allowRequestedShiftOverride);

    // Prioritas 2: Jika tidak ada jadwal roster harian spesifik, ATAU jika frontend secara eksplisit mengirim target shiftId lanjutan (multi-shift: menyambung maju/mundur)
    const explicitReqShiftId = (req.body.shiftId && UUID_REGEX.test(req.body.shiftId)) ? req.body.shiftId : null;
    const isStaleProfileShiftFallback = ignoreRequestedShift || Boolean(
      hasDailySchedule &&
      userProfile &&
      explicitReqShiftId &&
      explicitReqShiftId === userProfile.shift_id
    );
    const effectiveExplicitShiftId = isStaleProfileShiftFallback ? null : explicitReqShiftId;
    if (((!hasDailySchedule && !activeShiftId) || (effectiveExplicitShiftId && effectiveExplicitShiftId !== activeShiftId)) && userProfile) {
      let targetShiftId = effectiveExplicitShiftId;
      if (!targetShiftId && userProfile.shift_id && UUID_REGEX.test(userProfile.shift_id)) {
        targetShiftId = userProfile.shift_id;
      }
      if (!targetShiftId && userProfile.shift_id) {
        targetShiftId = await resolveShiftId(userProfile.shift_id);
      }

      if (targetShiftId) {
        try {
          const shiftRes = await pool.query(
            `SELECT id, name, start_time, end_time, is_cross_day, late_tolerance_minutes FROM hrm_shifts WHERE id = $1 LIMIT 1`,
            [targetShiftId]
          );
          if (shiftRes.rows.length > 0) {
            const sh = shiftRes.rows[0];
            shiftStartTime = sh.start_time ? sh.start_time.substring(0, 5) : '07:30';
            shiftEndTime = sh.end_time ? sh.end_time.substring(0, 5) : '16:30';
            isCrossDay = Boolean(sh.is_cross_day);
            activeShiftName = sh.name;
            activeShiftId = targetShiftId;
            if (sh.late_tolerance_minutes != null && userProfile.late_tolerance_minutes == null) {
              effectiveLateTolerance = Number(sh.late_tolerance_minutes);
            }
          }
        } catch (shErr) {
          console.warn('[ShiftLookup Warning]:', shErr.message);
        }
      }
    }

    // Prioritas Khusus Pimpinan: Jika karyawan memiliki jam kerja khusus (custom_start_time), prioritaskan jam kerja tersebut
    if (userProfile && userProfile.custom_start_time) {
      shiftStartTime = userProfile.custom_start_time.substring(0, 5);
      if (userProfile.custom_end_time) {
        shiftEndTime = userProfile.custom_end_time.substring(0, 5);
      }
      activeShiftName = `Shift Khusus (${shiftStartTime} - ${shiftEndTime} WITA)`;
      if (userProfile.late_tolerance_minutes != null) {
        effectiveLateTolerance = Number(userProfile.late_tolerance_minutes);
      }
    }

    // Auto-crossday detection jika jam pulang lebih kecil dari jam masuk
    const [sH_chk, sM_chk] = shiftStartTime.split(':').map(Number);
    const [eH_chk, eM_chk] = shiftEndTime.split(':').map(Number);
    const sMins_chk = (Number.isFinite(sH_chk) ? sH_chk : 7) * 60 + (Number.isFinite(sM_chk) ? sM_chk : 0);
    const eMins_chk = (Number.isFinite(eH_chk) ? eH_chk : 16) * 60 + (Number.isFinite(eM_chk) ? eM_chk : 0);
    if (eMins_chk < sMins_chk) {
      isCrossDay = true;
    }

    // ─── DEBOUNCE ANTI-DUPLICATE CLOCK-IN PASCA CLOCK-OUT (BERLAKU SEMUA KARYAWAN) ───
    // Jika karyawan baru saja melakukan Absen Pulang (clock_out) dalam kurun waktu 15 menit,
    // tolak presensi masuk ulang yang tidak sengaja tertekan (misal double tap / lag jaringan).
    if (!isSimulationSession && !isEmergencyOverride) {
      const recentClockOutCheck = await pool.query(
        `SELECT id, shift_name, clock_in, clock_out, updated_at FROM hrm_attendances 
         WHERE user_id = $1 AND attendance_date = $2::date AND clock_out IS NOT NULL 
         ORDER BY updated_at DESC LIMIT 1`,
        [validUserId, date]
      ).catch(() => ({ rows: [] }));

      if (recentClockOutCheck.rows.length > 0) {
        const prevRow = recentClockOutCheck.rows[0];
        const prevOutTime = (prevRow.clock_out || '').substring(0, 5);
        if (prevRow.updated_at) {
          const outMs = new Date(prevRow.updated_at).getTime();
          const nowMs = Date.now();
          const diffMinutes = (nowMs - outMs) / 60000;
          if (diffMinutes < 15 && diffMinutes >= 0) {
            return res.status(400).json({
              success: false,
              error: `Presensi Dibatalkan: Anda baru saja melakukan Absen Pulang pk ${prevOutTime} WITA (${Math.ceil(diffMinutes * 60)} detik lalu). Presensi masuk kedua untuk shift yang sama tidak diperlukan.`,
              code: 'RECENT_CLOCKOUT_DEBOUNCE',
            });
          }
        }
      }
    }

    // ─── SHIFT WINDOW GUARD (HANYA UNTUK KARYAWAN REGULER) ───
    if (!isExempt && !isSimulationSession && userProfile) {
      const otRes = await pool.query(
        `SELECT id FROM hrm_overtime_records WHERE user_id = $1 AND date = $2 AND status = 'approved' LIMIT 1`,
        [userId, date]
      ).catch(() => ({ rows: [] }));
      const subRes = await pool.query(
        `SELECT id FROM hrm_shift_substitutions WHERE (relief_user_id = $1 OR original_user_id = $1) AND duty_date = $2 AND status = 'approved' LIMIT 1`,
        [userId, date]
      ).catch(() => ({ rows: [] }));
      const dailySubRes = await pool.query(
        `SELECT id FROM hrm_leave_daily_substitutes WHERE substitute_id = $1 AND duty_date = $2 LIMIT 1`,
        [userId, date]
      ).catch(() => ({ rows: [] }));
      const schedSubRes = await pool.query(
        `SELECT id FROM hrm_employee_schedules WHERE user_id = $1 AND schedule_date = $2 AND is_off = false AND LOWER(COALESCE(notes, '')) LIKE '%pengganti%' LIMIT 1`,
        [userId, date]
      ).catch(() => ({ rows: [] }));
      const swapRes = await pool.query(
        `SELECT id FROM hrm_shift_swaps WHERE (substitute_id = $1 OR requester_id = $1) AND swap_date = $2 AND status = 'approved' LIMIT 1`,
        [userId, date]
      ).catch(() => ({ rows: [] }));

      const hasApprovedException = (otRes.rows.length > 0) || (subRes.rows.length > 0) || (dailySubRes.rows.length > 0) || (schedSubRes.rows.length > 0) || (swapRes.rows.length > 0);

      // Guard Dobel Shift / Shift Lanjutan: Jika karyawan sudah menyelesaikan shift hari ini
      const completedAttCheck = await pool.query(
        `SELECT id, shift_name, clock_in, clock_out FROM hrm_attendances 
         WHERE user_id = $1 AND attendance_date = $2 AND clock_out IS NOT NULL 
         ORDER BY created_at DESC LIMIT 1`,
        [validUserId, date]
      ).catch(() => ({ rows: [] }));

      if (completedAttCheck.rows.length > 0 && !hasApprovedException && !isEmergencyOverride && !isExempt && !isSimulationSession) {
        const prevShift = completedAttCheck.rows[0].shift_name || 'Shift sebelumnya';
        const outTime = (completedAttCheck.rows[0].clock_out || '').substring(0, 5);
        return res.status(403).json({
          success: false,
          error: `Presensi Shift Tambahan Ditolak: Anda telah menyelesaikan tugas (${prevShift}, pulang pk ${outTime} WITA) hari ini. Untuk melanjutkan ke shift berikutnya, wajib memiliki persetujuan SPKL Lembur / Relief Duty, atau gunakan opsi '🚨 Absen Tugas Darurat Mandiri'.`,
          code: 'REQUIRES_APPROVED_OVERTIME_OR_SUBSTITUTE',
          canEmergencyOverride: true
        });
      }

      if (!hasApprovedException && !isEmployeeOffToday) {
        let nowMins = 0;
        if (time && typeof time === 'string') {
          const [cH, cM] = time.split(':').map(Number);
          nowMins = (Number.isFinite(cH) ? cH : 0) * 60 + (Number.isFinite(cM) ? cM : 0);
        } else {
          const witaDate = new Date(Date.now() + 8 * 3600000);
          nowMins = witaDate.getUTCHours() * 60 + witaDate.getUTCMinutes();
        }

        // Window dibuka 120 menit (2 jam) sebelum jam masuk resmi shift
        const openMins = (sMins_chk - 120 + 1440) % 1440;
        let isShiftOpen = false;

        if (isCrossDay) {
          if (nowMins >= openMins || nowMins < eMins_chk) {
            isShiftOpen = true;
          }
        } else {
          if (openMins > sMins_chk) {
            if (nowMins >= openMins || nowMins <= eMins_chk) isShiftOpen = true;
          } else {
            if (nowMins >= openMins && nowMins <= eMins_chk) isShiftOpen = true;
          }
        }

        // Toleransi khusus jika karyawan melakukan presensi tugas darurat / on-call di hari libur atau di luar jam shift
        const isEmergencyOnCall = (notes && (notes.includes('On-Call') || notes.includes('Darurat'))) ||
                                  (req.body.isEmergencyOvertime === true || req.body.isEmergencyOvertime === 'true') ||
                                  isEmergencyOverride;

        if (!isShiftOpen && !isEmergencyOnCall) {
          const openH = Math.floor(openMins / 60).toString().padStart(2, '0');
          const openM = (openMins % 60).toString().padStart(2, '0');
          return res.status(403).json({
            success: false,
            error: `Presensi Masuk Ditolak: Jam saat ini (${time || 'sekarang'} WITA) berada di luar jendela shift kerja resmi (${activeShiftName || 'Shift'}: ${shiftStartTime} - ${shiftEndTime} WITA). Presensi dibuka mulai pk ${openH}:${openM} WITA.`,
            code: 'OUTSIDE_SHIFT_WINDOW'
          });
        }
      }
    }

    // Validasi Khusus Pos OGS: Titik Pos OGS (-4.787904, 119.613399) HANYA untuk Ceklok Pulang bagi divisi/karyawan biasa
    // Kecuali 3 Petugas Lapangan Khusus yang 100% dikecualikan (Aslam, Samsi, Takdir)
    if (!isExempt && latitude && longitude) {
      const curLat = parseFloat(latitude);
      const curLon = parseFloat(longitude);
      const distToOgs = calculateHaversineMeters(curLat, curLon, -4.787904, 119.613399);
      // Pos OGS radius gerbang adalah 60m (bukan 250m yang menabrak Pos Segel 4/5 [jarak 207m] dan Timbangan 4/5 [jarak 205m]).
      if (distToOgs <= 60) {
        return res.status(403).json({
          success: false,
          error: 'Presensi Masuk Ditolak: Titik Pos OGS hanya diizinkan untuk Ceklok Pulang (Presensi Keluar) bagi divisi dan karyawan yang ditentukan.',
          code: 'OGS_CLOCKOUT_ONLY'
        });
      }
    }

    if (userProfile && deviceId) {
      const ua = req.headers['user-agent'] || '';
      const isAndroidEnv = /Android/i.test(deviceModel || '') || /Android/i.test(ua) || /Android/i.test(userProfile.device_model || '') || userProfile.device_id === 'DEV-HW-UUID-ANDROID-882910';
      const isBiometricValid = biometricMatch === true || (typeof biometricScore === 'number' && biometricScore >= 70);

      if (userProfile.is_device_bound && userProfile.device_id && userProfile.device_id !== deviceId) {
        if (isAndroidEnv || isBiometricValid) {
          await pool.query(
            `UPDATE hrm_profiles SET device_id = $1, device_model = $2, is_device_bound = true, device_bound_at = NOW(), updated_at = NOW() WHERE id = $3`,
            [deviceId, deviceModel || 'Android Device', userId]
          );
        } else {
          return res.status(403).json({
            success: false,
            error: `Peringatan Keamanan: Akun Anda telah terkunci pada perangkat HP resmi Anda (${userProfile.device_model || 'HP Terdaftar'}). Hubungi HRD/Admin untuk reset perangkat jika Anda mengganti HP.`,
            code: 'DEVICE_BINDING_MISMATCH'
          });
        }
      }

      // Auto-bind on first clock-in if not bound yet
      if (!userProfile.is_device_bound) {
        await pool.query(
          `UPDATE hrm_profiles SET device_id = $1, device_model = $2, is_device_bound = true, device_bound_at = NOW() WHERE id = $3`,
          [deviceId, deviceModel || 'Android Phone', userId]
        );
      }
    }

    // 1. Validasi Server-Side Geofencing
    let serverDistance = geofenceDistance;
    let isServerGeofenceValid = geofenceValid !== false;
    let locationName = 'Kantor Pusat';

    if (isSimulationSession && simDivision) {
      const distToSim = (latitude && longitude && simDivision.latitude && simDivision.longitude)
        ? Math.round(calculateHaversineMeters(parseFloat(latitude), parseFloat(longitude), parseFloat(simDivision.latitude), parseFloat(simDivision.longitude)))
        : 0;
      serverDistance = distToSim;
      isServerGeofenceValid = true;
      locationName = `${simDivision.location_name || 'Venue Simulasi Presentasi'} [DIV-SIM]`;
    } else if (latitude && longitude && userId) {
      const candidateLocations = [];

      // A. Bank Pos Lapangan Karyawan (hrm_field_assigned_posts)
      try {
        const fieldPosts = await pool.query(
          `SELECT post_name as name, post_code as code, latitude, longitude, radius_meters 
           FROM hrm_field_assigned_posts 
           WHERE user_id = $1 AND is_active = true 
             AND (is_relief IS NOT TRUE OR relief_until >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date)`,
          [userId]
        );
        for (const fp of fieldPosts.rows) {
          if (fp.latitude && fp.longitude) {
            candidateLocations.push({
              name: `${fp.name} [${fp.code || 'POS'}]`,
              lat: parseFloat(fp.latitude),
              lon: parseFloat(fp.longitude),
              radius: parseFloat(fp.radius_meters || 100),
            });
          }
        }
      } catch (fpErr) {
        console.warn('[ClockIn] Field posts query warn:', fpErr.message);
      }

      // A2. Warisan Geofence Karyawan Pengganti (Relief Duty Geofence Inheritance)
      // Jika karyawan bertugas menggantikan rekan lain hari ini (dari Tukar Shift atau Pengganti Cuti/Izin resmi)
      try {
        const todayStr = date || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Makassar' });
        const reliefPostsRes = await pool.query(
          `SELECT 
             orig_p.full_name as orig_user_name,
             COALESCE(orig_p.assigned_latitude, orig_d.latitude) as lat,
             COALESCE(orig_p.assigned_longitude, orig_d.longitude) as lon,
             COALESCE(orig_p.assigned_radius_meters, orig_d.radius_meters, 150) as radius,
             COALESCE(orig_p.assigned_location_name, orig_d.location_name, orig_d.name, 'Pos Lapangan') as pos_name
           FROM (
             -- 1. Pengganti Cuti/Izin yang Disetujui (Single)
             SELECT user_id as orig_user_id FROM hrm_leave_requests 
             WHERE substitute_id = $1 AND status = 'approved' AND $2::date BETWEEN start_date::date AND end_date::date
             UNION
             -- 1B. Pengganti Cuti Harian Multi-Hari yang Disetujui
             SELECT l.user_id as orig_user_id 
             FROM hrm_leave_daily_substitutes ds
             JOIN hrm_leave_requests l ON ds.leave_request_id = l.id
             WHERE ds.substitute_id = $1 AND l.status = 'approved' AND ds.duty_date = $2::date
             UNION
             -- 2. Pengganti Tukar Shift yang Disetujui
             SELECT requester_id as orig_user_id FROM hrm_shift_swaps 
             WHERE substitute_id = $1 AND status = 'approved' AND swap_date = $2::date
           ) r
           JOIN hrm_profiles orig_p ON r.orig_user_id = orig_p.id
           LEFT JOIN hrm_divisions orig_d ON orig_p.division_id = orig_d.id
           WHERE orig_p.assigned_latitude IS NOT NULL OR orig_d.latitude IS NOT NULL;`,
          [userId, todayStr]
        );
        for (const rp of reliefPostsRes.rows) {
          if (rp.lat && rp.lon) {
            candidateLocations.push({
              name: `Pos Tugas Pengganti: ${rp.pos_name} [Ganti: ${rp.orig_user_name}]`,
              lat: parseFloat(rp.lat),
              lon: parseFloat(rp.lon),
              radius: parseFloat(rp.radius || 150),
              isReliefPost: true,
            });
          }
        }
      } catch (reliefErr) {
        console.warn('[ClockIn] Relief duty post inheritance warn:', reliefErr.message);
      }

      // B. Divisi & Kantor Pusat Resmi Karyawan (hrm_divisions & hrm_office_locations)
      try {
        const locRes = await pool.query(
          `SELECT 
             p.assigned_latitude, p.assigned_longitude, p.assigned_radius_meters, p.assigned_location_name,
             p.allowed_posts as user_allowed_posts,
             d.latitude as div_lat, d.longitude as div_lon, d.radius_meters as div_radius, d.name as div_name,
             d.allowed_posts as div_allowed_posts,
             o.latitude as office_lat, o.longitude as office_lon, o.radius_meters as office_radius, o.name as office_name
           FROM hrm_profiles p
           LEFT JOIN hrm_divisions d ON p.division_id = d.id
           LEFT JOIN hrm_office_locations o ON o.is_active = true
           WHERE p.id = $1 LIMIT 1`,
          [userId]
        );

        if (locRes.rows.length > 0) {
          const loc = locRes.rows[0];
          const divNameUpper = (loc.div_name || userProfile?.division_name || '').toUpperCase();
          const opGroupUpper = (userProfile?.operational_group || '').toUpperCase();
          const isFieldWorker = (
            divNameUpper.includes('SEGEL') ||
            divNameUpper.includes('TIMBANGAN') ||
            divNameUpper.includes('MATCHING') ||
            opGroupUpper === 'SHIPMENT'
          ) && !isExempt;

          if (loc.div_lat && loc.div_lon) {
            candidateLocations.push({
              name: `Pos Divisi ${loc.div_name || 'Divisi'}`,
              lat: parseFloat(loc.div_lat),
              lon: parseFloat(loc.div_lon),
              radius: parseFloat(loc.div_radius || 150),
            });
          }
          // Pos kantor umum HANYA berlaku jika BUKAN personil regu lapangan!
          if (!isFieldWorker && loc.office_lat && loc.office_lon) {
            candidateLocations.push({
              name: loc.office_name || 'Kantor Pusat PT FRP',
              lat: parseFloat(loc.office_lat),
              lon: parseFloat(loc.office_lon),
              radius: parseFloat(loc.office_radius || 50),
            });
          }
          if (loc.assigned_latitude && loc.assigned_longitude) {
            candidateLocations.push({
              name: loc.assigned_location_name || 'Lokasi Khusus Karyawan',
              lat: parseFloat(loc.assigned_latitude),
              lon: parseFloat(loc.assigned_longitude),
              radius: parseFloat(loc.assigned_radius_meters || 150),
            });
          }
          // Parsing allowed posts dari divisi atau user
          let allowedPostsList = [];
          if (loc.div_allowed_posts) {
            const parsed = typeof loc.div_allowed_posts === 'string' ? JSON.parse(loc.div_allowed_posts) : loc.div_allowed_posts;
            if (Array.isArray(parsed)) allowedPostsList.push(...parsed);
          }
          if (loc.user_allowed_posts) {
            const parsed = typeof loc.user_allowed_posts === 'string' ? JSON.parse(loc.user_allowed_posts) : loc.user_allowed_posts;
            if (Array.isArray(parsed)) allowedPostsList.push(...parsed);
          }
          for (const ap of allowedPostsList) {
            if (ap.latitude && ap.longitude && ap.allowClockIn !== false && !ap.isClockOutOnly) {
              candidateLocations.push({
                name: ap.name || ap.code || 'Pos Divisi',
                lat: parseFloat(ap.latitude),
                lon: parseFloat(ap.longitude),
                radius: parseFloat(ap.radiusMeters || ap.radius_meters || 150),
              });
            }
          }
        }
      } catch (locErr) {
        console.warn('[ClockIn] Div/Office query warn:', locErr.message);
      }

      // C. Pos Default Kantor Pusat PT FRP (Biring Ere / Kalabbirang)
      // Opsi A (Strict Post Lock): DILARANG dimasukkan untuk personil regu lapangan (Segel, Timbangan, Matching, dll.)!
      const userDivName = (userProfile?.division_name || '').toUpperCase();
      const userOpGroup = (userProfile?.operational_group || '').toUpperCase();
      const isFieldWorkerStrict = (
        userDivName.includes('SEGEL') ||
        userDivName.includes('TIMBANGAN') ||
        userDivName.includes('MATCHING') ||
        userOpGroup === 'SHIPMENT'
      ) && !isExempt;

      if (!isFieldWorkerStrict) {
        candidateLocations.push({
          name: 'Kantor Pusat PT FRP',
          lat: -4.79396318,
          lon: 119.60433745,
          radius: 50,
        });
      }

      // Evaluasi jarak terhadap seluruh kandidat lokasi sah perusahaan
      const curLat = parseFloat(latitude);
      const curLon = parseFloat(longitude);
      const evaluated = candidateLocations.map((c) => {
        const dist = calculateHaversineMeters(curLat, curLon, c.lat, c.lon);
        return { ...c, distance: dist, isValid: dist <= (c.radius + 25) }; // toleransi GPS 25m
      });

      const matched = evaluated.find((e) => e.isValid);
      if (matched) {
        serverDistance = Math.round(matched.distance);
        isServerGeofenceValid = true;
        locationName = matched.name;
      } else if (evaluated.length > 0) {
        const nearest = evaluated.sort((a, b) => a.distance - b.distance)[0];
        serverDistance = Math.round(nearest.distance);
        if (isExecutiveMobileSupportOfficer(userProfile)) {
          isServerGeofenceValid = true;
          locationName = `Dinas Luar Dukungan Direksi (${nearest.name})`;
        } else {
          isServerGeofenceValid = false;
          locationName = nearest.name;
        }
      } else if (isExecutiveMobileSupportOfficer(userProfile)) {
        isServerGeofenceValid = true;
        locationName = 'Dinas Luar Dukungan Direksi & Perusahaan';
      }

      // ─── STRICT POST LOCK GUARD (OPSI A): TOLAK CLOCK-IN JIKA PERSONIL LAPANGAN DI LUAR POS TUGAS ───
      if (isFieldWorkerStrict && !isServerGeofenceValid) {
        const designatedPost = (candidateLocations[0] && candidateLocations[0].name) || userProfile?.division_name || 'Pos Segel 4/5';
        return res.status(400).json({
          success: false,
          error: `Presensi ditolak! Anda ditugaskan di Pos ${designatedPost}. Silakan lakukan presensi di titik lokasi pos tugas Anda.`,
          code: 'GEOFENCE_STRICT_FIELD_VIOLATION'
        });
      }
    }

    // 2. Audit Trail & Fraud Violation Logging (Anti-Fake GPS / Out of Bounds)
    const detectedFlags = Array.isArray(securityFlags) ? [...securityFlags] : [];
    if (isMockLocation === true) {
      detectedFlags.push('MOCK_LOCATION_DETECTED');
      try {
        await pool.query(
          `INSERT INTO hrm_perimeter_violations (
             user_id, violation_date, distance_meters, exit_latitude, exit_longitude, notes, status
           ) VALUES ($1, $2, $3, $4, $5, $6, 'active')`,
          [
            userId,
            date || new Date().toISOString().split('T')[0],
            serverDistance || 0,
            latitude || 0,
            longitude || 0,
            'FRAUD DETECTED: Aplikasi Fake GPS / Lokasi Tiruan Terdeteksi saat Clock-In',
          ]
        );
      } catch (logErr) {
        console.error('Error logging perimeter violation:', logErr);
      }
    }

    // 3. Biometric Face AI Verification via InsightFace (Container hrm-face-ai Port 5001)
    let computedBiometricScore = biometricScore;
    let computedBiometricMatch = biometricMatch;

    // Pastikan master embedding 512D InsightFace tersedia
    let masterEmbedding = userProfile ? userProfile.face_embedding : null;
    if (userProfile && (!masterEmbedding || !Array.isArray(masterEmbedding) || masterEmbedding.length === 0) && userProfile.face_enrolled_photo) {
      try {
        const extRes = await fetch(`${FACE_AI_URL}/extract-embedding-json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image_base64: userProfile.face_enrolled_photo })
        });
        if (extRes.ok) {
          const extData = await extRes.json();
          if (extData.success && Array.isArray(extData.embedding) && extData.embedding.length === 512) {
            masterEmbedding = extData.embedding;
            await pool.query('UPDATE hrm_profiles SET face_embedding = $1 WHERE id = $2', [masterEmbedding, userProfile.id]);
            console.log(`[InsightFace AI] Auto-extracted and cached 512D master embedding for ${userProfile.full_name}`);
          }
        }
      } catch (extErr) {
        console.warn('[BiometricAI] Auto-extraction of master photo failed:', extErr.message);
      }
    }

    const photoToVerify = req.body.cleanPhoto || photo;
    if (masterEmbedding && Array.isArray(masterEmbedding) && masterEmbedding.length > 0 && photoToVerify) {
      try {
        const aiRes = await fetch(`${FACE_AI_URL}/verify-face-json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            image_base64: photoToVerify,
            master_embedding: masterEmbedding,
            threshold: 0.60
          })
        });

        if (aiRes.ok) {
          const aiData = await aiRes.json();
          if (aiData.success) {
            if (aiData.is_spoof && !aiData.is_match) {
              return res.status(400).json({
                success: false,
                error: `Presensi Ditolak! ${aiData.error || 'Terdeteksi kecurangan: citra berasal dari layar HP / rekaman video sekunder.'}`,
                code: 'PRESENTATION_ATTACK_DETECTED'
              });
            } else if (aiData.is_spoof) {
              detectedFlags.push('ENVIRONMENT_LINE_FLAG');
            }
            computedBiometricMatch = aiData.is_match;
            computedBiometricScore = aiData.confidence;

            if (!aiData.is_match) {
              return res.status(400).json({
                success: false,
                error: `Verifikasi Wajah InsightFace Gagal: Wajah terdeteksi ${aiData.confidence}% cocok (ambang batas aman 60%). Pastikan wajah menghadap lurus ke kamera dan tidak diwakilkan orang lain.`,
                code: 'BIOMETRIC_MISMATCH',
                confidence: aiData.confidence
              });
            }
            console.log(`[InsightFace AI] Clock-in face matched successfully: ${aiData.confidence}% for user ${userProfile.full_name}`);
          } else {
            return res.status(400).json({
              success: false,
              error: aiData.error || `Wajah tidak terdeteksi oleh AI pada kamera. Harap pastikan seluruh wajah terlihat jelas menghadap kamera dan berada di area berpenerangan cukup.`,
              code: aiData.is_spoof ? 'PRESENTATION_ATTACK_DETECTED' : 'FACE_NOT_DETECTED'
            });
          }
        }
      } catch (aiErr) {
        console.warn('[BiometricAI] Face AI microservice offline/unreachable:', aiErr.message);
        detectedFlags.push('BIOMETRIC_SERVICE_OFFLINE');
      }
    }

    const { shiftId, shiftName } = req.body;
    let resolvedShiftId = null;
    let resolvedShiftName = ignoreRequestedShift ? null : (shiftName || null);

    if (!ignoreRequestedShift && resolvedShiftName) {
      if (resolvedShiftName.includes('Shift III') || resolvedShiftName.includes('Shift 3')) {
        resolvedShiftId = 'c394c927-d6b1-4376-9739-84c78aa8477d';
      } else if (resolvedShiftName.includes('Shift II') || resolvedShiftName.includes('Shift 2')) {
        resolvedShiftId = 'd61c9fd6-d93e-406e-8781-0bfe8189dbfa';
      } else if (resolvedShiftName.includes('Shift I') || resolvedShiftName.includes('Shift 1')) {
        resolvedShiftId = '6203b9f0-b42d-40e2-8e8d-fd5767e0ef4b';
      }
    }

    if (!resolvedShiftId) {
      if (!ignoreRequestedShift && shiftId && UUID_REGEX.test(shiftId)) {
        resolvedShiftId = shiftId;
      } else if (activeShiftId && UUID_REGEX.test(activeShiftId)) {
        resolvedShiftId = activeShiftId;
        if (!resolvedShiftName) resolvedShiftName = activeShiftName;
      } else if (userProfile && userProfile.shift_id && UUID_REGEX.test(userProfile.shift_id)) {
        resolvedShiftId = userProfile.shift_id;
        if (!resolvedShiftName) resolvedShiftName = userProfile.shift_name;
      } else {
        resolvedShiftId = await resolveShiftId(shiftId);
      }
    }

    if (resolvedShiftId) {
      try {
        const shInfo = await pool.query('SELECT name, start_time, end_time, is_cross_day FROM hrm_shifts WHERE id = $1 LIMIT 1', [resolvedShiftId]);
        if (shInfo.rows.length > 0) {
          const shRow = shInfo.rows[0];
          if (!resolvedShiftName) resolvedShiftName = shRow.name;
          const isSpecialLeadership = Boolean(
            userProfile && (
              userProfile.custom_start_time ||
              isLeadershipSpecialFieldOfficer(userProfile) ||
              isExemptFieldOfficer(userProfile)
            )
          );
          if (isSpecialLeadership) {
            shiftStartTime = (userProfile.custom_start_time || '08:00').substring(0, 5);
            shiftEndTime = (userProfile.custom_end_time || '16:00').substring(0, 5);
            isCrossDay = false;
          } else {
            if (shRow.start_time) shiftStartTime = shRow.start_time.substring(0, 5);
            if (shRow.end_time) shiftEndTime = shRow.end_time.substring(0, 5);
            isCrossDay = Boolean(shRow.is_cross_day || ((Number(shiftStartTime.split(':')[0]) * 60 + Number(shiftStartTime.split(':')[1])) > (Number(shiftEndTime.split(':')[0]) * 60 + Number(shiftEndTime.split(':')[1]))));
          }
        }
      } catch (shErr) {
        console.warn('[ClockIn] Target shift time sync warn:', shErr.message);
      }
    } else if (resolvedShiftName) {
      const timeMatch = resolvedShiftName.match(/(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})/);
      if (timeMatch) {
        shiftStartTime = timeMatch[1];
        shiftEndTime = timeMatch[2];
        isCrossDay = shiftStartTime > shiftEndTime;
      } else if (resolvedShiftName.toLowerCase().includes('shift iii') || resolvedShiftName.toLowerCase().includes('shift 3')) {
        shiftStartTime = '22:30';
        shiftEndTime = '07:30';
        isCrossDay = true;
      } else if (resolvedShiftName.toLowerCase().includes('shift ii') || resolvedShiftName.toLowerCase().includes('shift 2')) {
        shiftStartTime = '15:30';
        shiftEndTime = '22:30';
        isCrossDay = false;
      } else if (resolvedShiftName.toLowerCase().includes('shift i') || resolvedShiftName.toLowerCase().includes('shift 1')) {
        shiftStartTime = '07:30';
        shiftEndTime = '15:30';
        isCrossDay = false;
      }
    }

    // Terapkan shift yang dipaksa oleh deteksi sesi lintas hari (SPKL lembur malam / Shift III tanggal sebelumnya)
    if (crossMidnightForcedShift) {
      if (crossMidnightForcedShift.id) resolvedShiftId = crossMidnightForcedShift.id;
      if (crossMidnightForcedShift.name) resolvedShiftName = crossMidnightForcedShift.name;
      shiftStartTime = crossMidnightForcedShift.startTime;
      shiftEndTime = crossMidnightForcedShift.endTime;
      isCrossDay = Boolean(crossMidnightForcedShift.isCrossDay);
    }

    // Auto-close presensi terbuka dari hari-hari sebelumnya yang belum clock-out agar tidak memblokir presensi hari ini
    await pool.query(
      `UPDATE hrm_attendances 
       SET clock_out = COALESCE(
         (SELECT COALESCE(s.end_time, '16:30')::time FROM hrm_profiles p LEFT JOIN hrm_shifts s ON p.shift_id = s.id WHERE p.id = $1),
         '16:30'::time
       ),
       auto_closed_type = 'AUTO_CLOCKOUT_PREVIOUS_DAY',
       notes = COALESCE(notes, '') || ' [Auto-closed sistem: presensi hari berikutnya]',
       updated_at = NOW()
       WHERE user_id = $1 AND attendance_date < $2::date AND clock_out IS NULL;`,
      [validUserId, date]
    ).catch(e => console.warn('[AutoClosePastDays Warning]:', e.message));

    // Cek apakah karyawan masih memiliki presensi aktif KHUSUS HARI INI yang belum clock-out
    const openAttRes = isSimulationSession
      ? await pool.query(
          `SELECT * FROM hrm_attendances WHERE user_id = $1 AND attendance_date = $2::date AND clock_out IS NULL AND (is_simulation = true OR notes LIKE '%[SIMULASI%') ORDER BY created_at DESC LIMIT 1`,
          [validUserId, date]
        )
      : await pool.query(
          `SELECT * FROM hrm_attendances WHERE user_id = $1 AND attendance_date = $2::date AND clock_out IS NULL ORDER BY created_at DESC LIMIT 1`,
          [validUserId, date]
        );

    let result;
    const flagsJson = JSON.stringify(Array.isArray(detectedFlags) ? detectedFlags : []);
    if (openAttRes.rows.length > 0) {
      // Jika karyawan sudah dalam status clock-in dan belum clock-out hari ini, perbarui foto/koordinat jika ada
      const existingAtt = openAttRes.rows[0];
      const updateQuery = `
        UPDATE hrm_attendances SET
          photo_in = COALESCE($1, photo_in),
          lat_in = COALESCE($2, lat_in),
          long_in = COALESCE($3, long_in),
          biometric_score = COALESCE($4, biometric_score),
          biometric_match = COALESCE($5, biometric_match),
          updated_at = NOW()
        WHERE id = $6
        RETURNING *;
      `;
      result = await pool.query(updateQuery, [
        photo || null,
        latitude || null,
        longitude || null,
        computedBiometricScore != null ? computedBiometricScore : null,
        computedBiometricMatch != null ? computedBiometricMatch : null,
        existingAtt.id
      ]);
    } else {
      // Server-side authoritative late minutes computation
      let finalStatus = 'hadir';
      let finalLateMinutes = 0;
      let travelDispensationNote = '';

      const isEmergencySession = Boolean(
        isEmergencyOverride ||
        req.body.isEmergencyOvertime === true ||
        req.body.isEmergencyOvertime === 'true'
      );

      // Periksa apakah ini adalah sesi kedua (shift lanjutan / tambahan di tanggal yang sama)
      const prevSessionCheck = await pool.query(
        `SELECT id, clock_in, clock_out FROM hrm_attendances 
         WHERE user_id = $1 AND attendance_date = $2::date AND clock_out IS NOT NULL
         LIMIT 1`,
        [validUserId, date]
      ).catch(() => ({ rows: [] }));
      const isSecondSessionToday = prevSessionCheck.rows.length > 0;

      if (isSimulationSession || isEmployeeOffToday || isEmergencySession || isSecondSessionToday) {
        finalStatus = 'hadir';
        finalLateMinutes = 0;
      } else {
        // Definitif: Pastikan shiftStartTime, shiftEndTime, dan isCrossDay akurat sesuai shift resmi karyawan
        const activeNameNorm = (resolvedShiftName || activeShiftName || '').toLowerCase();
        const timeMatchActive = (resolvedShiftName || activeShiftName || '').match(/(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})/);

        if (userProfile && (userProfile.custom_start_time || isLeadershipSpecialFieldOfficer(userProfile) || isExemptFieldOfficer(userProfile))) {
          shiftStartTime = (userProfile.custom_start_time || '08:00').substring(0, 5);
          shiftEndTime = (userProfile.custom_end_time || '16:00').substring(0, 5);
          isCrossDay = false;
          effectiveLateTolerance = (userProfile.late_tolerance_minutes != null && Number.isFinite(Number(userProfile.late_tolerance_minutes)))
            ? Number(userProfile.late_tolerance_minutes)
            : 15;
        } else if (activeNameNorm.includes('khusus pimpinan') || (activeNameNorm.includes('08:00') && activeNameNorm.includes('16:00'))) {
          shiftStartTime = '08:00';
          shiftEndTime = '16:00';
          isCrossDay = false;
          effectiveLateTolerance = 15;
        } else if (timeMatchActive) {
          shiftStartTime = timeMatchActive[1];
          shiftEndTime = timeMatchActive[2];
          isCrossDay = shiftStartTime > shiftEndTime;
        } else if (activeNameNorm.includes('shift iii') || activeNameNorm.includes('shift 3') || activeNameNorm.includes('22:30')) {
          shiftStartTime = '22:30';
          shiftEndTime = '07:30';
          isCrossDay = true;
        } else if (activeNameNorm.includes('shift ii') || activeNameNorm.includes('shift 2') || activeNameNorm.includes('15:30')) {
          shiftStartTime = '15:30';
          shiftEndTime = '22:30';
          isCrossDay = false;
        } else if (activeNameNorm.includes('shift i') || activeNameNorm.includes('shift 1') || activeNameNorm.includes('07:30')) {
          if (!activeNameNorm.includes('shift ii') && !activeNameNorm.includes('shift iii')) {
            shiftStartTime = '07:30';
            shiftEndTime = '15:30';
            isCrossDay = false;
          }
        }

        // Hitung waktu ceklok riil (curMins) lebih dulu agar pencocokan SPKL Lembur Pra-Shift & Split-Shift 100% akurat
        let curMins = 0;
        if (time && typeof time === 'string') {
          const [cH, cM] = time.split(':').map(Number);
          curMins = (Number.isFinite(cH) ? cH : 0) * 60 + (Number.isFinite(cM) ? cM : 0);
        } else {
          const witaDate = new Date(Date.now() + 8 * 3600000);
          curMins = witaDate.getUTCHours() * 60 + witaDate.getUTCMinutes();
        }

        const circularTimeDist = (m1, m2) => {
          const d = Math.abs(m1 - m2);
          return d > 720 ? 1440 - d : d;
        };

        // ⚡ CONTINUOUS DUTY & SPLIT-SHIFT GUARD (Berlaku untuk SEMUA Karyawan):
        // Mencakup:
        // 1. Lembur Sebelum Shift (misal Lembur 07:30-15:30 sebelum Shift II 15:30-22:30, atau 15:30-22:30 sebelum Shift III 22:30-07:30)
        // 2. Split-Shift Pagi + Malam (misal Lembur Pengganti Shift I 07:30-15:30 padahal jadwal asli malamnya Shift III 22:30-07:30)
        // Evaluasi keterlambatan WAJIB memakai jam mulai SPKL (otStart) jika karyawan ceklok masuk untuk shift lembur tersebut,
        // agar tidak pernah terhitung terlambat 540 menit (9 jam) mundur ke Shift III!
        try {
          const preShiftOtRes = await pool.query(
            `SELECT start_time, end_time, task_description FROM hrm_overtime_records
             WHERE user_id = $1 AND date = $2::date AND status = 'approved'
             ORDER BY start_time ASC`,
            [validUserId, date]
          );
          if (preShiftOtRes.rows.length > 0) {
            const [baseSH, baseSM] = shiftStartTime.split(':').map(Number);
            const [baseEH, baseEM] = shiftEndTime.split(':').map(Number);
            const baseStartMins = (Number.isFinite(baseSH) ? baseSH : 7) * 60 + (Number.isFinite(baseSM) ? baseSM : 30);
            const baseEndMins = (Number.isFinite(baseEH) ? baseEH : 15) * 60 + (Number.isFinite(baseEM) ? baseEM : 30);
            const baseIsCross = Boolean(isCrossDay || baseEndMins < baseStartMins);
            const distToBaseStart = circularTimeDist(curMins, baseStartMins);

            for (const otRow of preShiftOtRes.rows) {
              if (!otRow.start_time || !otRow.end_time) continue;
              const otS = String(otRow.start_time).substring(0, 5);
              const otE = String(otRow.end_time).substring(0, 5);
              const [oSH, oSM] = otS.split(':').map(Number);
              const [oEH, oEM] = otE.split(':').map(Number);
              const otStartMins = (oSH || 0) * 60 + (oSM || 0);
              const otEndMins = (oEH || 0) * 60 + (oEM || 0);
              const otIsCross = otEndMins < otStartMins;
              const distToOtStart = circularTimeDist(curMins, otStartMins);

              // Cek apakah clock-in saat ini nyata-nyata untuk memulai sesi SPKL Lembur (dekat otStart, jauh dari baseStart)
              const isClockingInForOvertime = distToOtStart <= 180 && distToOtStart < distToBaseStart;
              const isClockingInForBaseShift = distToBaseStart <= 120 && distToBaseStart < distToOtStart;
              const isAfterCrossDayShift = baseIsCross && Math.abs(otStartMins - baseEndMins) <= 90 && !isClockingInForOvertime;
              const isBeforeBaseShift = !isAfterCrossDayShift && otStartMins < baseStartMins && otEndMins <= baseStartMins + 60;

              if (isClockingInForOvertime || (isBeforeBaseShift && !isClockingInForBaseShift)) {
                shiftStartTime = otS;
                // Jika Split-Shift (misal Shift I pagi 07:30-15:30 terpisah 7 jam dari Shift III 22:30-07:30),
                // gunakan jam & nama shift sesi lembur pagi agar tidak dianggap cross-day Shift III!
                const gapToBaseStart = (baseStartMins - otEndMins + 1440) % 1440;
                const isSplitShift = gapToBaseStart > 90 && isClockingInForOvertime;
                if (isSplitShift) {
                  shiftEndTime = otE;
                  isCrossDay = otIsCross;
                  resolvedShiftName = `Shift Pengganti / Lembur (${otS} - ${otE} WITA)`;
                } else {
                  isCrossDay = otIsCross || (baseIsCross && !isClockingInForOvertime);
                }
                break;
              }
            }
          }
        } catch (otStartErr) {
          console.warn('[Check-In Continuous Duty Pre-Shift OT Lookup Warn]:', otStartErr.message);
        }

        const [sH, sM] = shiftStartTime.split(':').map(Number);
        const startMins = (Number.isFinite(sH) ? sH : 7) * 60 + (Number.isFinite(sM) ? sM : 0);

        let diff = curMins - startMins;
        if (isCrossDay && curMins < 720 && startMins >= 720) {
          diff = (curMins + 1440) - startMins;
        }

        // DISPENSASI KENDALA JALAN: memakai satu helper toleransi (maksimal 60 menit, tanpa hitung ganda)
        const activeTravel = await getActiveTravelIncidentForDate(pool, validUserId, date);
        const latenessResult = computeLatenessWithTravelGrace(
          diff,
          effectiveLateTolerance,
          activeTravel?.graceMinutes || 0
        );
        finalStatus = latenessResult.status;
        finalLateMinutes = latenessResult.lateMinutes;
        if (latenessResult.exempt && activeTravel) {
          travelDispensationNote = `[DISPENSASI KENDALA JALAN +${activeTravel.graceMinutes}m]`;
        }
      }

      // Buat rekaman presensi baru, atau perbarui hanya jika ada rekaman kosong (clock_in IS NULL, misal alfa auto-mangkir) pada tanggal tersebut.
      // Jika sudah ada sesi shift sebelumnya yang sudah selesai (clock_out IS NOT NULL), INSERT baris baru agar multi-shift tercatat terpisah.
      const finalNotes = isSimulationSession
        ? `[SIMULASI SOSIALISASI] ${notes || ''}`.trim()
        : [notes || '', travelDispensationNote].filter(Boolean).join(' | ');

      const emptyAttRes = await pool.query(
        `SELECT id, notes, shift_id, shift_name FROM hrm_attendances
         WHERE user_id = $1 AND attendance_date = $2::date AND clock_in IS NULL
         ORDER BY created_at DESC LIMIT 1`,
        [validUserId, date]
      );

      const attParams = [
        validUserId,
        date,
        time,
        photo,
        latitude,
        longitude,
        finalStatus,
        finalLateMinutes,
        finalNotes,
        computedBiometricScore != null ? computedBiometricScore : null,
        computedBiometricMatch != null ? computedBiometricMatch : null,
        serverDistance != null ? serverDistance : geofenceDistance,
        isServerGeofenceValid,
        isMockLocation === true,
        flagsJson,
        resolvedShiftId || null,
        isEmergencySession ? (resolvedShiftName ? `Lembur Tugas Darurat (${resolvedShiftName})` : 'Lembur Tugas Darurat') : (resolvedShiftName || null),
        Boolean(isSimulationSession)
      ];

      if (emptyAttRes.rows.length > 0) {
        const emptyId = emptyAttRes.rows[0].id;
        const updateEmptyQuery = `
          UPDATE hrm_attendances SET
            clock_in = $1,
            photo_in = COALESCE($2, photo_in),
            lat_in = COALESCE($3, lat_in),
            long_in = COALESCE($4, long_in),
            status = $5,
            late_minutes = $6,
            notes = CASE
              WHEN notes IS NOT NULL AND notes != '' AND notes NOT LIKE '%MANGKIR%'
              THEN notes || ' | ' || $7
              ELSE $7
            END,
            biometric_score = COALESCE($8, biometric_score),
            biometric_match = COALESCE($9, biometric_match),
            geofence_distance_meters = COALESCE($10, geofence_distance_meters),
            geofence_valid = $11,
            is_mock_location = $12,
            security_flags = $13,
            shift_id = COALESCE($14, shift_id),
            shift_name = COALESCE($15, shift_name),
            is_simulation = $16,
            is_verified = true,
            is_locked = false,
            is_perimeter_breached = false,
            updated_at = NOW()
          WHERE id = $17
          RETURNING *;
        `;
        result = await pool.query(updateEmptyQuery, [
          time,
          photo,
          latitude,
          longitude,
          finalStatus,
          finalLateMinutes,
          finalNotes,
          computedBiometricScore != null ? computedBiometricScore : null,
          computedBiometricMatch != null ? computedBiometricMatch : null,
          serverDistance != null ? serverDistance : geofenceDistance,
          isServerGeofenceValid,
          isMockLocation === true,
          flagsJson,
          resolvedShiftId || null,
          isEmergencySession ? (resolvedShiftName ? `Lembur Tugas Darurat (${resolvedShiftName})` : 'Lembur Tugas Darurat') : (resolvedShiftName || null),
          Boolean(isSimulationSession),
          emptyId
        ]);
      } else {
        const insertQuery = `
          INSERT INTO hrm_attendances (
            user_id, attendance_date, clock_in, photo_in, lat_in, long_in, status, late_minutes, notes,
            biometric_score, biometric_match, geofence_distance_meters, geofence_valid, is_mock_location, security_flags,
            shift_id, shift_name, is_simulation, is_verified, is_locked, is_perimeter_breached, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, true, false, false, NOW(), NOW())
          RETURNING *;
        `;
        result = await pool.query(insertQuery, attParams);
      }
    }
    const insertedAttendance = result.rows[0];

    // ─── PENANGANAN KHUSUS ABSEN TUGAS DARURAT MANDIRI (REKOMENDASI 3) ───
    const isSpecialPermanentUser = Boolean(
      userProfile?.operational_group === 'KARYAWAN TETAP' ||
      userProfile?.overtime_eligible === false ||
      ['ebf10b16-ab2f-4b53-ab22-b3ffc00694db', '2ce41a19-0c65-45d3-913e-a68a02203fe2', '0a49f92e-5733-4b72-947c-7361f9490632'].includes(validUserId) ||
      /aslam|samsi|takdir/i.test(userProfile?.full_name || '')
    );
    if (isEmergencyOverride && insertedAttendance?.id && !isSpecialPermanentUser) {
      await pool.query(
        `UPDATE hrm_attendances SET
           is_emergency_overtime = true,
           emergency_overtime_reason = $1,
           emergency_overtime_status = 'pending_verification'
         WHERE id = $2`,
        [cleanEmergencyReason || 'Tugas operasional darurat mandiri (Kompensasi menunggu verifikasi atasan)', insertedAttendance.id]
      ).catch(() => {});

      // Buat tiket lembur berstatus pending di hrm_overtime_records
      await pool.query(
        `INSERT INTO hrm_overtime_records (
           user_id, date, start_time, end_time, duration_hours, requested_hours, approved_hours,
           task_description, is_emergency, source, status, overtime_phase, emergency_reported_at, approval_notes
         ) VALUES (
           $1, $2::date, $3, '23:59', 0, 0, 0,
           $4, true, 'emergency_override_clockin', 'pending', 'requested', NOW(),
           'Absen Masuk Tugas Darurat Mandiri (Kompensasi terkunci, wajib diverifikasi atasan di Dashboard)'
         )`,
        [
          validUserId,
          date,
          time || '15:30',
          cleanEmergencyReason || 'Tugas operasional darurat mandiri'
        ]
      ).catch(e => console.warn('[Emergency OT Record Insert]:', e.message));

      // Kirim WhatsApp alert seketika ke Pimpinan & Korlap
      const empName = userProfile?.full_name || 'Karyawan';
      const empNip = userProfile?.nip || '-';
      const posName = locationName || 'Pos Lapangan';
      const targetShift = resolvedShiftName || 'Shift Tambahan';

      const waMsg = `🚨 *NOTIFIKASI ABSEN MASUK TUGAS DARURAT MANDIRI*\n\n` +
        `👤 *Karyawan:* ${empName} (NIP: ${empNip})\n` +
        `🏢 *Divisi:* ${userProfile?.division_name || 'Operasional'}\n` +
        `📍 *Pos Presensi:* ${posName}\n` +
        `⏱️ *Jam Masuk:* ${time || '-'} WITA\n` +
        `⚡ *Shift:* ${targetShift}\n` +
        `📝 *Alasan Lapangan:* _"${cleanEmergencyReason || 'Tugas darurat mendadak lapangan'}"_\n` +
        `📸 *Bukti Forensik:* Selfie Presensi Ber-Watermark GPS Tersimpan\n` +
        `⏳ *Status Kompensasi:* TERKUNCI (Menunggu verifikasi Korlap / Admin di Dashboard).`;

      alertLeadershipViaWhatsAppAndSystem({
        title: 'Notifikasi Absen Masuk Tugas Darurat',
        message: `${empName} absen tugas darurat mandiri di ${posName} (${targetShift})`,
        waMessage: waMsg,
        metadata: {
          type: 'emergency_override_clockin',
          attendanceId: insertedAttendance.id,
          userId: validUserId
        }
      }).catch(err => console.error('[Emergency Override Alert Error]:', err.message));
    }

    // Ephemeral Rolling Photo Replacement: Foto check-in yang lalu otomatis dihapus dan digantikan hanya dengan foto check-in terbaru
    if (photo && validUserId && insertedAttendance?.id) {
      await pool.query(
        `UPDATE hrm_attendances 
         SET photo_in = NULL 
         WHERE user_id = $1 AND id != $2 AND photo_in IS NOT NULL;`,
        [validUserId, insertedAttendance.id]
      ).catch((err) => console.warn('[Photo Retention] Error clearing older clock-in photos:', err));

      // Jika user belum memiliki foto profil atau avatar yang valid (>150 char), perbarui juga avatar_url di hrm_profiles
      await pool.query(
        `UPDATE hrm_profiles 
         SET avatar_url = $1, face_photo_url = COALESCE(face_photo_url, $1) 
         WHERE id = $2 AND (avatar_url IS NULL OR LENGTH(avatar_url) < 150);`,
        [photo, validUserId]
      ).catch((err) => console.warn('[Photo Retention] Error syncing avatar to profile:', err));
    }

    // 📲 MANDAT KHUSUS: Laporan Notifikasi WhatsApp Instan saat Clock-In
    const isLeadershipSpecial = isLeadershipSpecialFieldOfficer(userProfile || { id: validUserId });
    const isExecutiveSupport = isExecutiveMobileSupportOfficer(userProfile || { id: validUserId });

    if (isExecutiveSupport) {
      // 🚗 KHUSUS HASRI. S & ITA PURNAMASARI: Notifikasi HANYA dikirim ke Korlap (085342470909) dan Superadmin (081355904897) saja!
      const witaTimeStr = new Date().toLocaleTimeString('id-ID', {
        timeZone: 'Asia/Makassar',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      }) + ' WITA';
      const posName = locationName || 'Dinas Luar Dukungan Direksi & Perusahaan';
      const waArrivalMsg =
`🚗 *LAPORAN PRESENSI MASUK DINAS (PT. FAWWAZ RESKI PERWIRA)*

👤 Petugas: *${userProfile?.full_name || 'Petugas'}* (NIP: ${userProfile?.nip || '-'})
🟢 Status: *BERHASIL CLOCK-IN DINAS LUAR*
📍 Lokasi / Pos: *${posName}*
📏 Jarak Geofence: ${serverDistance != null ? Math.round(serverDistance) : 0} meter
⏰ Waktu Masuk: *${time || '-'} WITA* (Tercatat: ${witaTimeStr})
📸 Biometrik Wajah: *${computedBiometricScore != null ? computedBiometricScore : 100}% Confidence*

✅ Kehadiran sah dan terverifikasi di database VPS PT FRP. Laporan diteruskan kepada Korlap dan Superadmin.`;

      broadcastNotification({
        title: `🚗 ${userProfile?.full_name} Masuk Dinas di ${posName}`,
        message: `${userProfile?.full_name} telah melakukan absen masuk di ${posName} pada ${time} WITA.`,
        type: 'info',
        link: '/admin/monitoring',
        metadata: {
          type: 'executive_clockin',
          userId: validUserId,
          attendanceId: insertedAttendance.id,
          locationName: posName
        }
      });

      sendWhatsAppAlert({ phone: '085342470909', message: waArrivalMsg }).catch(e => console.warn('[WA Korlap Clock-In Error]:', e.message)); // Korlap (Muh Aslam Faisal)
      sendWhatsAppAlert({ phone: '081355904897', message: waArrivalMsg }).catch(e => console.warn('[WA Superadmin Clock-In Error]:', e.message)); // Superadmin
    } else if (isLeadershipSpecial) {
      // 3 Petugas Lapangan Khusus Pimpinan (Aslam, Samsi, Takdir): Laporan ke Pimpinan, Dirut, dan Superadmin
      const witaTimeStr = new Date().toLocaleTimeString('id-ID', {
        timeZone: 'Asia/Makassar',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      }) + ' WITA';
      const posName = locationName || 'Pos Tugas Lapangan';
      const waArrivalMsg =
`📢 *LAPORAN KEHADIRAN / CLOCK-IN POS LAPANGAN (PT FRP)*

👤 Petugas: *${userProfile?.full_name || 'Petugas Khusus'}* (NIP: ${userProfile?.nip || '-'})
🟢 Status: *BERHASIL CLOCK-IN DI POS TUGAS*
📍 Lokasi / Pos: *${posName}*
📏 Jarak Geofence: ${serverDistance != null ? Math.round(serverDistance) : 0} meter
⏰ Waktu Masuk: *${time || '-'} WITA* (Tercatat: ${witaTimeStr})
📸 Biometrik Wajah: *${computedBiometricScore != null ? computedBiometricScore : 100}% Confidence*

✅ Kehadiran sah dan terverifikasi di database VPS PT FRP. Laporan diteruskan kepada Bpk Reski Faisal (Pimpinan), Dirut, dan Superadmin.`;

      alertLeadershipViaWhatsAppAndSystem({
        title: `📍 ${userProfile?.full_name} Masuk Dinas di ${posName}`,
        message: `${userProfile?.full_name} telah melakukan absen masuk di ${posName} pada ${time} WITA.`,
        waMessage: waArrivalMsg,
        link: '/admin/monitoring',
        metadata: {
          type: 'officer_clockin',
          userId: validUserId,
          attendanceId: insertedAttendance.id,
          locationName: posName
        }
      }).catch(e => console.warn('[Leadership Clock-In Alert Warning]:', e.message));
    }

    res.json({ success: true, data: insertedAttendance });
  } catch (err) {
    console.error('Clock-in error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Endpoint untuk mengambil foto verifikasi wajah presensi secara on-demand (mendukung format Image binary streaming & JSON)
app.get('/api/attendances/:id/photo', async (req, res) => {
  const { id } = req.params;
  const { type, format } = req.query; // type: 'in' | 'out', format: 'json' | 'image'
  try {
    const result = await pool.query(
      'SELECT id, photo_in, photo_out FROM hrm_attendances WHERE id = $1',
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Foto tidak ditemukan' });
    }
    const row = result.rows[0];
    const targetPhoto = type === 'out' ? (row.photo_out || row.photo_in) : (row.photo_in || row.photo_out);

    // Jika client secara eksplisit meminta format JSON:
    if (format === 'json') {
      return res.json({
        success: true,
        photoIn: row.photo_in,
        photoOut: row.photo_out,
      });
    }

    // Default: Sajikan langsung sebagai binary image jika berupa string data base64 (sangat cepat & ramah tag <img>)
    if (targetPhoto && typeof targetPhoto === 'string') {
      const match = targetPhoto.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        const mimeType = match[1];
        const base64Data = match[2];
        const imgBuffer = Buffer.from(base64Data, 'base64');
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        return res.send(imgBuffer);
      } else if (targetPhoto.startsWith('http://') || targetPhoto.startsWith('https://')) {
        return res.redirect(targetPhoto);
      }
    }

    // Fallback JSON jika tidak bisa di-stream sebagai image
    res.json({
      success: true,
      photoIn: row.photo_in,
      photoOut: row.photo_out,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── BIOMETRIC MASTER FACE ENROLLMENT & DEVICE RESET ──────────────────────────
app.post('/api/biometric/enroll-master', async (req, res) => {
  const { userId, photo, imageBase64 } = req.body;
  const targetPhoto = photo || imageBase64;
  if (!userId || !targetPhoto) {
    return res.status(400).json({ success: false, error: 'userId dan foto master wajib dikirim' });
  }

  try {
    const aiRes = await fetch(`${FACE_AI_URL}/extract-embedding-json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image_base64: targetPhoto })
    });

    const aiData = await aiRes.json();
    if (!aiData.success) {
      return res.status(400).json({ success: false, error: aiData.error || 'Gagal mengekstrak fitur wajah master' });
    }

    await pool.query(
      `UPDATE hrm_profiles SET face_embedding = $1, face_photo_url = $2, face_enrolled_photo = $2, avatar_url = $2, face_enrolled_at = NOW(), is_face_enrolled = true WHERE id = $3`,
      [aiData.embedding, targetPhoto, userId]
    );

    // Kirim notifikasi otomatis WhatsApp selamat datang & akun terverifikasi
    sendFaceEnrollmentWelcomeWhatsApp(userId).catch(e => console.warn('[Auto WA Enroll Error]:', e.message));

    res.json({
      success: true,
      message: 'Template biometrik wajah master 512-dimensi berhasil didaftarkan!',
      dimension: aiData.dimension,
      det_score: aiData.det_score
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 4C. FIELD SENTINEL, DYNAMIC GEOFENCING & LIVE PATROL RADAR ───────────

// WhatsApp Gateway Dispatcher Helper (MPWA / Fonnte / Webhook / Baileys)
async function sendWhatsAppAlert({ phone, message }) {
  if (!phone) return;
  try {
    let cleanPhone = phone.replace(/\D/g, '');
    if (cleanPhone.startsWith('0')) cleanPhone = '62' + cleanPhone.slice(1);
    if (!cleanPhone.startsWith('62')) cleanPhone = '62' + cleanPhone;

    const sRes = await pool.query(
      "SELECT key, value FROM hrm_system_settings WHERE key IN ('wa_gateway_endpoint', 'wa_gateway_api_key', 'wa_gateway_sender')"
    );
    const settings = {};
    sRes.rows.forEach(r => { settings[r.key] = r.value; });

    let endpoint = process.env.WA_GATEWAY_URL
      ? `${process.env.WA_GATEWAY_URL}/send-message`
      : (settings.wa_gateway_endpoint || 'http://hrm-wa-gateway:5002/send-message');
    const apiKey = settings.wa_gateway_api_key;
    const sender = settings.wa_gateway_sender || '087812379189';

    const isSelfHosted = endpoint.includes('hrm-wa-gateway') || endpoint.includes('5002') || endpoint.includes('localhost:5002') || endpoint.includes('103.197.188.211');

    if (isSelfHosted || (apiKey && apiKey.trim())) {
      const isFonnte = endpoint.includes('fonnte.com');
      const headers = isFonnte 
        ? { 'Authorization': apiKey }
        : { 'Content-Type': 'application/json', ...(apiKey ? { 'Authorization': apiKey } : {}) };

      const body = isFonnte
        ? new URLSearchParams({ target: cleanPhone, message: message })
        : JSON.stringify({ sender: sender, number: cleanPhone, message: message });

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers,
          body
        });
        const data = await response.json().catch(() => ({}));
        console.log(`[WhatsApp Success to ${cleanPhone}]:`, data);
        return data;
      } catch (httpErr) {
        console.warn(`[WhatsApp HTTP Failed to ${cleanPhone}]:`, httpErr.message);
      }
    } else {
      console.log(`[WhatsApp Broadcast to ${cleanPhone}]:\n${message}`);
    }
  } catch (err) {
    console.error('[sendWhatsAppAlert Error]:', err.message);
  }
}

// ─── NOTIFIKASI OTOMATIS WHATSAPP REGISTRASI BIOMETRIK WAJAH & AKUN ──────────
// Invariant Mutlak PT FRP: Hanya mengirimkan notifikasi selamat datang otomatis SATU KALI
// saat karyawan pertama kali terdaftar dan mendaftarkan WhatsApp-nya. Dilarang duplikasi.
async function sendFaceEnrollmentWelcomeWhatsApp(userIdOrProfile) {
  try {
    let targetId = typeof userIdOrProfile === 'object' && userIdOrProfile !== null ? (userIdOrProfile.id || userIdOrProfile.userId) : userIdOrProfile;
    if (!targetId) return;

    // Ambil data profil karyawan beserta flag welcome_wa_sent langsung dari PostgreSQL
    const q = await pool.query(`
      SELECT p.id, p.full_name, p.nip, p.phone, p.welcome_wa_sent, p.is_face_enrolled,
             d.name as division_name, s.name as shift_name
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_shifts s ON p.shift_id = s.id
      WHERE p.id::text = $1 OR p.nip = $1
      LIMIT 1
    `, [targetId]);

    const profile = q.rows[0];
    if (!profile) return;

    // 1. INVARIANT MUTLAK: Jika sudah pernah dikirimkan notifikasi selamat datang, HENTIKAN (ANTI GANDA)
    if (profile.welcome_wa_sent === true) {
      console.log(`[Face Enrollment Welcome WA Guard]: Melewati pengiriman. Karyawan ${profile.full_name} (${profile.nip}) SUDAH PERNAH menerima notifikasi selamat datang pertama kali.`);
      return;
    }

    // 2. Karyawan wajib sudah enroll wajah
    if (!profile.is_face_enrolled) {
      console.log(`[Face Enrollment Welcome WA Guard]: Karyawan ${profile.full_name} (${profile.nip}) belum enroll wajah biometrik.`);
      return;
    }

    // 3. Periksa kelayakan nomor telepon WhatsApp (minimal 9 digit numerik)
    const rawPhone = (profile.phone || '').trim();
    if (!rawPhone || rawPhone.replace(/\D/g, '').length < 9) {
      console.log(`[Face Enrollment Welcome WA Pending]: Belum ada nomor WhatsApp valid untuk ${profile.full_name} (${profile.nip}). Menunggu pendaftaran nomor.`);
      return;
    }

    const empName = profile.full_name || 'Karyawan';
    const empNip = profile.nip || '-';
    const divName = profile.division_name || 'Operasional Lapangan';
    const shiftName = profile.shift_name || 'Shift Terjadwal';

    const waWelcomeMsg =
`Halo Bpk/Ibu *${empName}* (NIP: *${empNip}*),

Selamat! Pendaftaran wajah master biometrik dan akun presensi Anda di sistem HRM *PT. FAWWAZ RESKI PERWIRA* telah *BERHASIL DIVERIFIKASI*.

📋 *Rincian Akun Terdaftar:*
• NIP: ${empNip}
• Divisi: ${divName}
• Shift Kerja: ${shiftName}
• Status Biometrik: Aktif & Terverifikasi (AI Face Recognition)

🔒 *Panduan Presensi Mobile (PWA):*
1. Buka aplikasi PWA: https://fawwazreskiperwira.com
2. Masuk menggunakan akun Anda.
3. Lakukan presensi masuk (Clock-In) dan pulang (Clock-Out) tepat waktu di radius titik pos tugas yang telah ditentukan.
4. Pastikan GPS ponsel aktif dengan akurasi yang baik.

Selamat bertugas dan utamakan keselamatan kerja.

_Pesan otomatis resmi dari Sistem HRM Terpadu PT. FAWWAZ RESKI PERWIRA._`;

    // Kirim via gateway WhatsApp
    await sendWhatsAppAlert({ phone: rawPhone, message: waWelcomeMsg });

    // 4. KUNCI PERMANEN: Tandai welcome_wa_sent = true di database agar tidak pernah dikirim ulang
    await pool.query(`
      UPDATE hrm_profiles
      SET welcome_wa_sent = true,
          welcome_wa_sent_at = NOW(),
          updated_at = NOW()
      WHERE id = $1
    `, [profile.id]);

    console.log(`[Face Enrollment Welcome WA Success]: Berhasil dikirim pertama kali ke ${empName} (${rawPhone}) dan dikunci welcome_wa_sent = true`);

    // In-app notification
    await pool.query(`
      INSERT INTO hrm_notifications (id, user_id, title, message, type, is_read, created_at)
      VALUES (gen_random_uuid(), $1, $2, $3, 'system', false, NOW())
    `, [profile.id, 'Registrasi Wajah Berhasil', `Wajah biometrik Anda (NIP: ${empNip}) telah berhasil didaftarkan dan terverifikasi di sistem.`]).catch(() => {});
  } catch (err) {
    console.error('[sendFaceEnrollmentWelcomeWhatsApp Error]:', err.message);
  }
}

// Unified System & WhatsApp Alert to Leadership (Superadmin & Pimpinan)
async function alertLeadershipViaWhatsAppAndSystem({ title, message, waMessage, link, metadata, skipPhones = [] }) {
  const skipSuffixes = new Set((skipPhones || []).map((p) => String(p || '').replace(/\D/g, '').slice(-9)).filter(Boolean));
  // 1. In-app WebSocket / Toast Broadcast
  broadcastNotification({
    title,
    message,
    type: metadata?.type === 'perimeter_breach' ? 'breach_alert' : 'info',
    link: link || '/admin/monitoring',
    data: metadata || {}
  });

  // 2. Persistent notification records in PostgreSQL & WhatsApp dispatch
  try {
    const leadRes = await pool.query(`
      SELECT DISTINCT p.id, p.phone, p.full_name, COALESCE(p.role_name, r.name) as role_name
      FROM hrm_profiles p
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      WHERE (LOWER(COALESCE(p.role_name, '')) IN ('superadmin', 'pimpinan') 
         OR LOWER(COALESCE(r.name, '')) IN ('superadmin', 'pimpinan'))
        AND p.is_active = true;
    `);

    const sentNumbers = new Set();

    for (const leader of leadRes.rows) {
      await pool.query(
        `INSERT INTO hrm_notifications (user_id, title, message, type, link, metadata, is_read, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, false, NOW())`,
        [leader.id, title, message, metadata?.type === 'perimeter_breach' ? 'disciplinary' : 'info', link || '/admin/monitoring', JSON.stringify(metadata || {})]
      );

      if (leader.phone) {
        const cleanP = leader.phone.replace(/\D/g, '');
        if (cleanP && !skipSuffixes.has(cleanP.slice(-9))) {
          sentNumbers.add(cleanP);
          await sendWhatsAppAlert({
            phone: leader.phone,
            message: waMessage || `${title}\n\n${message}`
          });
        }
      }
    }

    // Pastikan nomor Direktur Utama (Dirut: Alam AS simpuang ago, S.Sos), Pimpinan (Bpk Reski Faisal) & superadmin selalu menerima broadcast
    const defaultLeadershipPhones = ['082291998026', '082192755755', '081355904897'];
    for (const dPhone of defaultLeadershipPhones) {
      const cleanD = dPhone.replace(/\D/g, '');
      const alreadySent = Array.from(sentNumbers).some(n => n.endsWith(cleanD.slice(-9)));
      if (!alreadySent && !skipSuffixes.has(cleanD.slice(-9))) {
        await sendWhatsAppAlert({
          phone: dPhone,
          message: waMessage || `${title}\n\n${message}`
        });
      }
    }
  } catch (err) {
    console.error('[alertLeadershipViaWhatsAppAndSystem Error]:', err.message);
  }
}

// Universal WhatsApp Notification Hub for All Employee Submissions
// Mengirim serentak ke: Pemohon, Karyawan Pengganti, Korlap, K3, Admin, Superadmin, dan Pimpinan (Dirut/Pimpinan)
async function notifyAllPartiesViaWhatsApp({
  submissionType,     // e.g. 'CUTI', 'IZIN', 'SAKIT', 'LEMBUR (SPL)', 'TUKAR SHIFT'
  details,            // detail teks jadwal/waktu (untuk manajemen / Korlap / Admin)
  applicantDetails,   // detail teks jadwal/waktu khusus karyawan (tanpa nominal upah)
  applicant,          // { id, fullName, nip, phone, divisionName }
  substitute,         // { id, fullName, nip, phone } (opsional jika ada pengganti)
  reasonOrTask,       // alasan / tugas
  approvalLink = '/admin/approval',
  isDecision = false, // true jika ini notifikasi hasil keputusan (approved/rejected)
  decisionStatus = 'approved', // 'approved' | 'rejected'
  approverName,
  approvalNotes,
  isSpecialOfficer = false,
  execToken = null,
  quota = null,
}) {
  try {
    // 🛡️ REKONSILIASI & BACKFILL LEMBUR OKTOBER 2026:
    // Sesuai mandat operasional, matikan seluruh notifikasi WhatsApp lembur untuk periode Oktober 2026
    const checkDetailStr = `${details || ''} ${applicantDetails || ''} ${reasonOrTask || ''}`;
    if (checkDetailStr.includes('2026-10') && (submissionType || '').toUpperCase().includes('LEMBUR')) {
      console.log('[notifyAllPartiesViaWhatsApp] WhatsApp alert MUTED for October 2026 overtime recap/backfill.');
      return;
    }

    const isApproved = decisionStatus === 'approved';

    // 🛡️ KEBIJAKAN KERAHASIAAN NOMINAL PAYROLL PT FRP:
    // Bersihkan nominal rupiah (Rp) dari teks yang diterima oleh karyawan pemohon & petugas pengganti pos.
    // Nominal upah HANYA boleh tampil pada notifikasi manajemen / Korlap / K3 / Admin / Superadmin.
    const safeEmployeeDetails = applicantDetails || (
      typeof details === 'string'
        ? details.replace(/\s*[-•]\s*Est\.?\s*Rp\.?\s*[\d.,]+/gi, '').replace(/\s*\(Est\.?\s*Rp\.?\s*[\d.,]+\)/gi, '').trim()
        : details
    );

    // 0. KHUSUS 3 PETUGAS LAPANGAN KHUSUS PIMPINAN (ASLAM, SAMSI, TAKDIR):
    // TIDAK MEMBUTUHKAN PENGGANTI POS & OTORITAS PENUH BERADA PADA DIRUT ATAU PIMPINAN (FIRST-RESPONDER)
    if (isSpecialOfficer) {
      if (!isDecision) {
        // Notifikasi ke Pemohon sendiri
        if (applicant?.phone) {
          const applicantSpecialMsg =
`👑 *TANDA TERIMA PENGAJUAN PETUGAS KHUSUS (PT FRP)*

Halo *${applicant.fullName}* (${applicant.nip || '-'}),
Pengajuan *${submissionType}* Anda telah resmi diteruskan langsung ke *Direktur Utama (Bpk Alam AS)* dan *Pimpinan (Bpk Reski Faisal)* untuk persetujuan eksekutif.

📅 Jadwal: *${safeEmployeeDetails}*
🏢 Jabatan: *Petugas Lapangan Khusus Pimpinan (Bebas Pengganti)*
💬 Alasan: "${reasonOrTask || '-'}"

Pemberitahuan instan akan otomatis dikirimkan begitu salah satu Direksi memberikan keputusan.`;
          await sendWhatsAppAlert({ phone: applicant.phone, message: applicantSpecialMsg });
        }

        // Susun Rekapitulasi Kuota Cuti Pemohon
        const quotaSection = quota ?
`📊 *REKAPITULASI KUOTA CUTI PEMOHON:*
• Cuti yang Telah Dipakai: *${quota.usedDays || 0} Hari*
• Cuti yang Akan Dipakai: *${quota.requestedDays || 1} Hari*
• Sisa Cuti Saat Ini: *${quota.currentRemaining || 0} Hari* (dari Kuota ${quota.annualQuota || 14} Hari)
• *Estimasi Sisa Pasca Disetujui:* *${quota.estRemaining || 0} Hari*

` : '';

        const approveUrl = execToken
          ? `https://fawwazreskiperwira.com/executive-approval?token=${execToken}&decision=approved`
          : `https://fawwazreskiperwira.com/admin/approval`;
        const rejectUrl = execToken
          ? `https://fawwazreskiperwira.com/executive-approval?token=${execToken}&decision=rejected`
          : `https://fawwazreskiperwira.com/admin/approval`;

        const executiveMsg =
`👑 *PERMOHONAN KHUSUS DIREKSI (PT. FAWWAZ RESKI PERWIRA)*
*Pusat Otoritas & Komando Direksi*

Yth. *Bapak Direktur Utama / Bapak Pimpinan*,
Salah satu Petugas Lapangan Khusus mengajukan permohonan dinas resmi:

👤 *Nama Pemohon:* *${applicant.fullName}*
🆔 *NIP:* ${applicant.nip || '-'}
🏢 *Jabatan:* Petugas Lapangan Khusus Pimpinan *(Bebas Pengganti)*
📝 *Jenis Permohonan:* *${submissionType}*
📅 *Jadwal Pelaksanaan:* *${details}*
💬 *Alasan/Keterangan:* "${reasonOrTask || '-'}"

${quotaSection}*(Catatan Kebijakan: Hak cuti tahunan PT FRP bersifat Use-It-Or-Lose-It / tidak dapat diuangkan & tidak membebani kas perusahaan).*

━━━━━━━━━━━━━━━━━━━━━━━━━━━━
💬 *CARA PERSETUJUAN INSTAN (TANPA BUKA APLIKASI)*:
Bapak cukup membalas pesan WhatsApp ini secara langsung:
👉 Ketik: *SETUJU* (untuk menyetujui)
👉 Ketik: *TOLAK* (untuk menolak)
*(Bisa ditambahkan catatan, misal: SETUJU, silakan istirahat)*

Sistem otomatis mengenali balasan Bapak dan seketika menyinkronkan status ke database PostgreSQL dan aplikasi PWA karyawan.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━

*(Opsi Tautan Web Cepat jika ingin meninjau foto bukti/dokumen):*
✅ Setujui 1-Klik: ${approveUrl}
❌ Tolak 1-Klik: ${rejectUrl}`;

        // Kirim serentak ke Dirut, Pimpinan, dan Superadmin
        await sendWhatsAppAlert({ phone: '082291998026', message: executiveMsg }); // Bpk Alam AS (Dirut)
        await sendWhatsAppAlert({ phone: '082192755755', message: executiveMsg }); // Bpk Reski Faisal (Pimpinan)
        await sendWhatsAppAlert({ phone: '081355904897', message: executiveMsg }); // Superadmin
        return; // Selesai untuk pengajuan khusus direksi
      } else {
        // Laporan hasil keputusan direksi ke Dirut, Pimpinan, Superadmin, dan Pemohon
        const decisionSpecialMsg =
`📢 *KEPUTUSAN PERMOHONAN PETUGAS KHUSUS DIREKSI (PT FRP)*

👤 Pemohon: *${applicant.fullName}* (${applicant.nip || '-'})
📝 Jenis: *${submissionType}* (${details})
⚖️ Keputusan: *${isApproved ? '✅ DISETUJUI SAH' : '❌ DITOLAK'}*
👑 Disahkan Oleh: *${approverName || 'Direksi'}*
${approvalNotes ? `💬 Catatan: "${approvalNotes}"\n` : ''}
💾 Data dan kuota cuti di database PostgreSQL telah otomatis disinkronkan.`;

        await sendWhatsAppAlert({ phone: '082291998026', message: decisionSpecialMsg });
        await sendWhatsAppAlert({ phone: '082192755755', message: decisionSpecialMsg });
        await sendWhatsAppAlert({ phone: '081355904897', message: decisionSpecialMsg });

        if (applicant?.phone) {
          const applicantDecMsg =
`🔔 *KEPUTUSAN RESMI DIREKSI (PT FRP)*

Halo *${applicant.fullName}*,
Pengajuan *${submissionType}* Anda (${details}) telah *${isApproved ? '✅ DISETUJUI SAH' : '❌ DITOLAK'}* oleh *${approverName || 'Direksi'}*.
${approvalNotes ? `Catatan: "${approvalNotes}"\n` : ''}
Status presensi dan rekapan kuota cuti Anda telah otomatis diperbarui.`;
          await sendWhatsAppAlert({ phone: applicant.phone, message: applicantDecMsg });
        }
        return;
      }
    }

    // Susun Ringkasan Kuota Cuti Global jika tersedia
    const globalQuotaText = quota ?
`📊 *REKAPITULASI KUOTA CUTI PEMOHON:*
• Hak Kuota Tahunan: *${quota.annualQuota} Hari*
• Cuti Telah Digunakan: *${quota.usedDays || 0} Hari*
• Sisa Kuota Saat Ini: *${quota.currentRemaining || 0} Hari*
• Cuti Yang Diajukan: *${quota.requestedDays || 1} Hari*
• *Estimasi Sisa Pasca Disetujui:* *${quota.estRemaining || 0} Hari*
*(Kebijakan PT FRP: Hak cuti Use-It-Or-Lose-It / tidak dapat diuangkan)*\n\n` : '';

    // 1. KIRIM KE PEMOHON SENDIRI
    if (applicant?.phone) {
      let applicantMsg = '';
      if (!isDecision) {
        applicantMsg =
          `✅ *TANDA TERIMA PENGAJUAN ${submissionType} (PT FRP)*\n\n` +
          `Halo *${applicant.fullName}* (${applicant.nip || '-'}),\n` +
          `Pengajuan *${submissionType}* Anda telah berhasil tercatat resmi di sistem HRM:\n\n` +
          `📅 Jadwal/Detail: *${safeEmployeeDetails}*\n` +
          `🏢 Divisi: *${applicant.divisionName || 'Operasional'}*\n` +
          `💬 Alasan/Tugas: "${reasonOrTask || '-'}"\n` +
          (substitute?.fullName ? `🛡️ Usulan Pengganti Pos: *${substitute.fullName}* (${substitute.nip || '-'})\n` : '') +
          `\n${globalQuotaText}` +
          `📌 Status: *Menunggu Persetujuan Atasan (Korlap / K3 / Admin / Pimpinan)*\n\n` +
          `Pemberitahuan otomatis akan kembali dikirimkan ke nomor ini setelah pengajuan Anda ditinjau oleh atasan.`;
      } else {
        applicantMsg = isApproved
          ? `🎉 *PENGAJUAN ${submissionType} TELAH DISETUJUI*\n\n` +
            `Halo *${applicant.fullName}*,\n` +
            `Pengajuan *${submissionType}* Anda (${safeEmployeeDetails}) telah *DISETUJUI RESMI* oleh *${approverName || 'Atasan'}*.\n` +
            (approvalNotes ? `💬 Catatan: "${approvalNotes}"\n` : '') +
            (substitute?.fullName ? `🛡️ Petugas Pengganti Pos Resmi: *${substitute.fullName}*\n` : '') +
            (quota ? `\n📊 *Sisa Kuota Cuti Anda Saat Ini: ${quota.estRemaining ?? quota.currentRemaining} Hari* (dari Kuota ${quota.annualQuota} Hari, Terpakai: ${quota.usedDays} Hari)\n` : '') +
            `\nStatus presensi & jadwal roster kerja Anda telah otomatis disinkronkan di sistem HRM PT FRP.`
          : `⚠️ *PEMBERITAHUAN PENGAJUAN ${submissionType} DITOLAK*\n\n` +
            `Halo *${applicant.fullName}*,\n` +
            `Mohon maaf, pengajuan *${submissionType}* Anda (${safeEmployeeDetails}) *DITOLAK* oleh *${approverName || 'Atasan'}*.\n` +
            (approvalNotes ? `💬 Alasan: "${approvalNotes}"\n` : '') +
            `\nSilakan berkoordinasi langsung dengan Korlap atau Admin terkait kendala dinas Anda.`;
      }
      await sendWhatsAppAlert({ phone: applicant.phone, message: applicantMsg });
    }

    // 2. KIRIM KE KARYAWAN PENGGANTI (jika ada)
    if (substitute?.phone) {
      let subMsg = '';
      if (!isDecision) {
        subMsg =
          `🛡️ *PEMBERITAHUAN USULAN PENGGANTI POS DINAS (PT FRP)*\n\n` +
          `Halo *${substitute.fullName}* (${substitute.nip || '-'}),\n` +
          `Anda telah diusulkan sebagai *Petugas Pengganti Pos Dinas* untuk mengisi kekosongan:\n\n` +
          `👤 Karyawan yang Digantikan: *${applicant.fullName}*\n` +
          `🏢 Pos/Divisi: *${applicant.divisionName || 'Operasional'}*\n` +
          `📅 Jadwal: *${safeEmployeeDetails}*\n` +
          `📌 Status: *Menunggu Persetujuan Resmi Korlap / Pimpinan*\n\n` +
          `Tugas penggantian pos ini dihitung sebagai lembur resmi (Relief Duty Pay) sesuai ketentuan perusahaan. Harap bersiap untuk bertugas pada jadwal tersebut.`;
      } else if (isApproved) {
        subMsg =
          `📋 *SURAT PERINTAH TUGAS PENGGANTI POS DISAHKAN (PT FRP)*\n\n` +
          `Halo *${substitute.fullName}* (${substitute.nip || '-'}),\n` +
          `Penugasan Anda sebagai *Petugas Pengganti Pos Dinas* resmi *DISETUJUI & DISAHKAN* oleh *${approverName || 'Korlap'}*:\n\n` +
          `👤 Menggantikan: *${applicant.fullName}*\n` +
          `🏢 Pos/Divisi: *${applicant.divisionName || 'Operasional'}*\n` +
          `📅 Jadwal Dinas: *${safeEmployeeDetails}*\n` +
          `💰 Kompensasi: *Otomatis Dihitung Lembur (Relief Duty Pay)*\n\n` +
          `🚨 *BEBAS KENDALA RADIUS (RADIUS EXEMPTION AKTIF):*\n` +
          `Radius dan seluruh titik pos penugasan dari rekan yang Anda gantikan telah otomatis ditambahkan ke akun Anda di sistem HRM. Anda dapat langsung melakukan absensi masuk (Clock-In) di lokasi pos tersebut tanpa kendala radius.\n\n` +
          `⚡ *HUKUM ZERO VACANCY:* Pos dinas tidak boleh kosong tenaga kerja! Harap segera hadir di lokasi pos penugasan.`;
      }
      if (subMsg) {
        await sendWhatsAppAlert({ phone: substitute.phone, message: subMsg });
      }
    }

    // 3. LOGIKA ROUTING NOTIFIKASI FIRST-RESPONDER: KORLAP, K3, ADMIN, DAN SUPERADMIN (80 KARYAWAN REGULER)
    // Sesuai aturan resmi PT FRP: Pengajuan 80 karyawan reguler (termasuk Rusli FR07066)
    // HANYA ditujukan kepada Korlap, K3, Admin, dan Superadmin.
    // 🛡️ DILARANG KERAS MENGIRIM KE PIMPINAN (082192755755) ATAU DIREKTUR UTAMA (082291998026)!
    let isAslamOffOrLeave = false;
    let aslamPhone = '085342470909';
    try {
      const aslamQ = await pool.query(`
        SELECT p.id, p.phone,
               EXISTS (
                 SELECT 1 FROM hrm_leave_requests l 
                 WHERE l.user_id = p.id AND l.status = 'approved' 
                   AND (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date BETWEEN l.start_date AND l.end_date
               ) as is_on_leave
        FROM hrm_profiles p 
        WHERE p.nip = 'FRP 07065' OR p.id = 'ebf10b16-ab2f-4b53-ab22-b3ffc00694db' OR LOWER(p.email) = 'aslamfaisal10okt@gmail.com' 
        LIMIT 1;
      `);
      if (aslamQ.rows.length > 0) {
        if (aslamQ.rows[0].phone) aslamPhone = aslamQ.rows[0].phone;
        const witaNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Makassar' }));
        const isWeekend = witaNow.getDay() === 0 || witaNow.getDay() === 6; // Sabtu / Minggu
        isAslamOffOrLeave = aslamQ.rows[0].is_on_leave || isWeekend;
      }
    } catch (err) {
      console.warn('[Aslam Status Check Warning]:', err.message);
    }

    // Susun daftar nomor penerima resmi tingkat operasional:
    const operationalRecipients = new Set();
    operationalRecipients.add('081355904897'); // Superadmin selalu menerima salinan

    // Ambil nomor telepon staf Superadmin, K3, dan Admin resmi dari database
    try {
      const staffRes = await pool.query(`
        SELECT DISTINCT p.phone, LOWER(r.name) as role_name
        FROM hrm_profiles p
        JOIN hrm_roles r ON p.role_id = r.id
        WHERE (LOWER(r.name) IN ('superadmin', 'k3', 'admin', 'hrd')
           OR LOWER(r.label) LIKE '%superadmin%'
           OR LOWER(r.label) LIKE '%k3%'
           OR LOWER(r.label) LIKE '%admin%')
          AND p.phone IS NOT NULL AND p.phone != '' AND p.is_active = true;
      `);
      for (const row of staffRes.rows) {
        if (row.phone) operationalRecipients.add(row.phone.trim());
      }
    } catch (e) {
      console.warn('[Operational Staff Query Warning]:', e.message);
    }

    // Default fallbacks jika database belum memiliki nomor:
    // K3 (LA UNGA SAMSI): 088246270912
    // Admin (Budi Prakoso): 081234567891
    if (!Array.from(operationalRecipients).some(p => p.includes('088246270912') || p.includes('88246270912'))) {
      operationalRecipients.add('088246270912');
    }
    if (!Array.from(operationalRecipients).some(p => p.includes('081234567891') || p.includes('81234567891'))) {
      operationalRecipients.add('081234567891');
    }

    // Nomor Korlap (Muh Aslam Faisal) atau Pengawas Pengganti jika Korlap berhalangan
    if (!isAslamOffOrLeave) {
      operationalRecipients.add(aslamPhone);
    } else {
      operationalRecipients.add('088246270912'); // LA UNGA SAMSI
      operationalRecipients.add('085242606150'); // TAKDIR
    }

    // 🚗 MANDAT KHUSUS: Untuk Hasri. S dan Ita Purnamasari, notifikasi HANYA dikirim ke Korlap dan Superadmin saja!
    const isExecutiveApplicant = isExecutiveMobileSupportOfficer(applicant?.id || applicant?.nip || applicant?.fullName);
    if (isExecutiveApplicant) {
      operationalRecipients.clear();
      operationalRecipients.add('085342470909'); // Korlap (Muh Aslam Faisal)
      operationalRecipients.add('081355904897'); // Superadmin
    }

    // 🛡️ FILTER MUTLAK ANTI-LEAK: Hapus nomor Pimpinan dan Dirut agar TIDAK PERNAH terkirim untuk 80 karyawan reguler
    operationalRecipients.delete('082192755755');
    operationalRecipients.delete('6282192755755');
    operationalRecipients.delete('+6282192755755');
    operationalRecipients.delete('082291998026');
    operationalRecipients.delete('6282291998026');
    operationalRecipients.delete('+6282291998026');

    // Hindari duplikasi pesan ke pemohon dan personil pengganti
    if (applicant?.phone) {
      const cleanApp = applicant.phone.replace(/\D/g, '');
      for (const p of operationalRecipients) {
        if (p.replace(/\D/g, '') === cleanApp) operationalRecipients.delete(p);
      }
    }
    if (substitute?.phone) {
      const cleanSub = substitute.phone.replace(/\D/g, '');
      for (const p of operationalRecipients) {
        if (p.replace(/\D/g, '') === cleanSub) operationalRecipients.delete(p);
      }
    }

    let operationalMsg = '';
    if (!isDecision) {
      operationalMsg =
        `📋 *PENGAJUAN ${submissionType} KARYAWAN LAPANGAN (PT FRP)*\n\n` +
        `👤 Pemohon: *${applicant.fullName}* (${applicant.nip || '-'})\n` +
        `🏢 Pos/Divisi: *${applicant.divisionName || 'Operasional'}*\n` +
        `📝 Jenis: *${submissionType}*\n` +
        `📅 Detail: *${details}*\n` +
        `💬 Alasan/Tugas: "${reasonOrTask || '-'}"\n` +
        (substitute?.fullName ? `🛡️ Usulan Pengganti: *${substitute.fullName}* (${substitute.nip || '-'})\n` : '⚠️ *Petugas Pengganti:* Butuh penetapan pengawas (Zero Vacancy)\n') +
        `\n${globalQuotaText}` +
        `📌 *Persetujuan Tingkat 1 (First-Responder):* Superadmin, Korlap, K3, atau Admin salah satu dapat meninjau dan menyetujui di portal HRM:\n` +
        `🔗 Tautan: https://fawwazreskiperwira.com${approvalLink}\n\n` +
        `⚡ *HUKUM ZERO VACANCY:* Pos dinas tidak boleh kosong tenaga kerja!`;
    } else {
      operationalMsg =
        `📢 *KEPUTUSAN PENGAJUAN ${submissionType}: ${decisionStatus.toUpperCase()}*\n\n` +
        `👤 Pemohon: *${applicant.fullName}* (${applicant.nip || '-'})\n` +
        `🏢 Divisi: *${applicant.divisionName || 'Operasional'}*\n` +
        `📝 Jenis: *${submissionType}* (${details})\n` +
        `⚖️ Keputusan: *${isApproved ? 'DISETUJUI SAH' : 'DITOLAK'}* oleh *${approverName || 'Atasan Lapangan'}*\n` +
        (approvalNotes ? `💬 Catatan: "${approvalNotes}"\n` : '') +
        (substitute?.fullName ? `🛡️ Personil Pengganti Pos Resmi: *${substitute.fullName}*\n` : '') +
        (quota ? `\n📊 *Status Kuota Cuti Terkini:* Sisa ${quota.estRemaining ?? quota.currentRemaining} Hari (Terpakai: ${quota.usedDays} dari ${quota.annualQuota} Hari)\n` : '') +
        `\n💾 Audit trail & status presensi telah otomatis disinkronkan di sistem HRM PT FRP.`;
    }

    for (const phone of operationalRecipients) {
      await sendWhatsAppAlert({ phone, message: operationalMsg }).catch(() => {});
    }
  } catch (err) {
    console.error('[notifyAllPartiesViaWhatsApp Error]:', err.message);
  }
}

// 1. Multi-Titik / Bank Pos Lapangan: Fetch all saved posts
app.get('/api/field-sentinel/posts', async (req, res) => {
  const { userId } = req.query;
  try {
    let query = `
      SELECT fp.*, p.full_name as user_name, p.nip as user_nip,
             orig.full_name as relief_original_user_name, orig.nip as relief_original_user_nip
      FROM hrm_field_assigned_posts fp
      JOIN hrm_profiles p ON fp.user_id = p.id
      LEFT JOIN hrm_profiles orig ON fp.relief_original_user_id = orig.id
      WHERE fp.is_active = true
        AND (fp.is_relief IS NOT TRUE OR fp.relief_until >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date)
    `;
    const params = [];
    if (userId) {
      params.push(userId);
      query += ` AND fp.user_id = $1`;
    }
    query += ` ORDER BY fp.post_code ASC, fp.created_at ASC`;
    const result = await pool.query(query, params);
    const posts = [...result.rows];

    // Jika mencari untuk user spesifik, sertakan juga pos rekan yang digantikan hari ini secara dinamis (Relief Duty)
    if (userId) {
      try {
        const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Makassar' });
        const dynamicRelief = await pool.query(
          `SELECT 
             orig_p.id as relief_original_user_id,
             orig_p.full_name as relief_original_user_name,
             orig_p.nip as relief_original_user_nip,
             COALESCE(orig_d.code, 'RELIEF-POST') as post_code,
             COALESCE(orig_p.assigned_location_name, orig_d.location_name, orig_d.name, 'Pos Lapangan') as post_name,
             COALESCE(orig_p.assigned_latitude, orig_d.latitude) as latitude,
             COALESCE(orig_p.assigned_longitude, orig_d.longitude) as longitude,
             COALESCE(orig_p.assigned_radius_meters, orig_d.radius_meters, 150) as radius_meters,
             'Penugasan Pengganti Pos Resmi (Relief Duty)' as description,
             true as is_relief,
             $2::date as relief_until
           FROM (
             SELECT user_id as orig_user_id FROM hrm_leave_requests 
             WHERE substitute_id = $1 AND status = 'approved' AND $2::date BETWEEN start_date::date AND end_date::date
             UNION
             SELECT l.user_id as orig_user_id 
             FROM hrm_leave_daily_substitutes ds
             JOIN hrm_leave_requests l ON ds.leave_request_id = l.id
             WHERE ds.substitute_id = $1 AND l.status = 'approved' AND ds.duty_date = $2::date
             UNION
             SELECT requester_id as orig_user_id FROM hrm_shift_swaps 
             WHERE substitute_id = $1 AND status = 'approved' AND swap_date = $2::date
           ) r
           JOIN hrm_profiles orig_p ON r.orig_user_id = orig_p.id
           LEFT JOIN hrm_divisions orig_d ON orig_p.division_id = orig_d.id
           WHERE orig_p.assigned_latitude IS NOT NULL OR orig_d.latitude IS NOT NULL;`,
          [userId, todayStr]
        );
        for (const dr of dynamicRelief.rows) {
          if (dr.latitude && dr.longitude && !posts.some(p => Math.abs(parseFloat(p.latitude) - parseFloat(dr.latitude)) < 0.0001 && Math.abs(parseFloat(p.longitude) - parseFloat(dr.longitude)) < 0.0001)) {
            posts.push({
              id: `relief-${dr.relief_original_user_id}-${todayStr}`,
              user_id: userId,
              post_code: dr.post_code,
              post_name: `${dr.post_name} [Ganti: ${dr.relief_original_user_name}]`,
              latitude: dr.latitude,
              longitude: dr.longitude,
              radius_meters: dr.radius_meters,
              description: dr.description,
              is_active: true,
              is_relief: true,
              relief_until: dr.relief_until,
              relief_original_user_id: dr.relief_original_user_id,
              relief_original_user_name: dr.relief_original_user_name,
              relief_original_user_nip: dr.relief_original_user_nip,
            });
          }
        }
      } catch (dynErr) {
        console.warn('Dynamic relief fetch in posts API warn:', dynErr.message);
      }
    }

    res.json({ success: true, data: posts });
  } catch (err) {
    console.error('Fetch field posts error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Multi-Titik / Bank Pos Lapangan: Create or update a post (Titik A, B, C, etc.)
app.post('/api/field-sentinel/posts', async (req, res) => {
  const { id, userId, postCode, postName, latitude, longitude, radiusMeters, description, copyToAllFieldAgents } = req.body;
  if (!userId || !postName || latitude === undefined || longitude === undefined) {
    return res.status(400).json({ success: false, error: 'User ID, Nama Pos, Latitude, dan Longitude wajib diisi' });
  }

  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }

    const code = (postCode || 'POS').trim().toUpperCase();
    const name = postName.trim();
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    const radius = radiusMeters ? parseInt(radiusMeters, 10) : 150;
    const desc = (description || '').trim();

    let savedPost = null;

    if (id && UUID_REGEX.test(id)) {
      // Update existing post
      const updateRes = await pool.query(
        `UPDATE hrm_field_assigned_posts SET
           post_code = $1,
           post_name = $2,
           latitude = $3,
           longitude = $4,
           radius_meters = $5,
           description = $6,
           updated_at = NOW()
         WHERE id = $7
         RETURNING *;`,
        [code, name, lat, lng, radius, desc, id]
      );
      savedPost = updateRes.rows[0];
    } else {
      // Create new post
      const insertRes = await pool.query(
        `INSERT INTO hrm_field_assigned_posts (
           user_id, post_code, post_name, latitude, longitude, radius_meters, description, is_active
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, true)
         RETURNING *;`,
        [validUserId, code, name, lat, lng, radius, desc]
      );
      savedPost = insertRes.rows[0];
    }

    // Also update primary assigned location for quick fallback
    await pool.query(
      `UPDATE hrm_profiles SET
         assigned_location_name = $1,
         assigned_latitude = $2,
         assigned_longitude = $3,
         assigned_radius_meters = $4,
         is_field_sentinel_enabled = true,
         updated_at = NOW()
       WHERE id = $5;`,
      [name, lat, lng, radius, validUserId]
    );

    // If requested: Copy this post to all 3 Field Sentinel employees
    if (copyToAllFieldAgents === true) {
      const sentinelUsersRes = await pool.query(
        `SELECT id FROM hrm_profiles WHERE is_field_sentinel_enabled = true AND id != $1;`,
        [validUserId]
      );
      for (const u of sentinelUsersRes.rows) {
        await pool.query(
          `INSERT INTO hrm_field_assigned_posts (
             user_id, post_code, post_name, latitude, longitude, radius_meters, description, is_active
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, true)
           ON CONFLICT DO NOTHING;`,
          [u.id, code, name, lat, lng, radius, desc]
        );
      }
    }

    res.json({ success: true, data: savedPost, message: `Titik pos ${name} (${code}) berhasil disimpan ke Bank Titik Lapangan.` });
  } catch (err) {
    console.error('Save field post error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Multi-Titik / Bank Pos Lapangan: Delete a post
app.delete('/api/field-sentinel/posts/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('DELETE FROM hrm_field_assigned_posts WHERE id = $1;', [id]);
    res.json({ success: true, message: 'Titik pos berhasil dihapus dari Bank Titik Lapangan.' });
  } catch (err) {
    console.error('Delete field post error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. Legacy fallback: Superadmin sets custom flexible location
app.post('/api/field-sentinel/assign-location', async (req, res) => {
  const { userId, assignedLocationName, assignedLatitude, assignedLongitude, assignedRadiusMeters, isFieldSentinelEnabled } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID wajib disertakan' });
  }
  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }
    const updateRes = await pool.query(
      `UPDATE hrm_profiles SET
         assigned_location_name = $1,
         assigned_latitude = $2,
         assigned_longitude = $3,
         assigned_radius_meters = COALESCE($4, 150),
         is_field_sentinel_enabled = COALESCE($5, true),
         updated_at = NOW()
       WHERE id = $6
       RETURNING *;`,
      [
        assignedLocationName || 'Titik Penugasan Fleksibel',
        assignedLatitude ? parseFloat(assignedLatitude) : null,
        assignedLongitude ? parseFloat(assignedLongitude) : null,
        assignedRadiusMeters ? parseFloat(assignedRadiusMeters) : 150,
        isFieldSentinelEnabled !== false,
        validUserId
      ]
    );
    if (updateRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }

    // Also auto-record into Bank Pos Lapangan
    if (assignedLatitude && assignedLongitude) {
      await pool.query(
        `INSERT INTO hrm_field_assigned_posts (
           user_id, post_code, post_name, latitude, longitude, radius_meters, is_active
         ) VALUES ($1, 'POS', $2, $3, $4, $5, true)
         ON CONFLICT DO NOTHING;`,
        [validUserId, assignedLocationName || 'Pos Lapangan', parseFloat(assignedLatitude), parseFloat(assignedLongitude), assignedRadiusMeters ? parseInt(assignedRadiusMeters, 10) : 150]
      );
    }

    const user = formatUserRow(updateRes.rows[0]);
    broadcastNotification({
      targetUserId: validUserId,
      title: '📍 Pembaruan Titik Penugasan Kerja',
      message: `Superadmin telah menetapkan titik kerja baru Anda: ${user.assignedLocationName} (Radius: ${user.assignedRadiusMeters}m).`,
      type: 'info'
    });
    res.json({ success: true, data: user, message: 'Titik penugasan fleksibel berhasil diperbarui' });
  } catch (err) {
    console.error('Assign field location error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5. Periodic background location ping with Multi-Titik evaluation & WhatsApp alerts
app.post('/api/field-sentinel/location-ping', async (req, res) => {
  const { userId, latitude, longitude, accuracy, altitude, speed, isMockLocation } = req.body;
  if (!userId || latitude === undefined || longitude === undefined) {
    return res.status(400).json({ success: false, error: 'User ID dan koordinat wajib disertakan' });
  }
  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }

    const profRes = await pool.query(
      `SELECT p.id, p.full_name, p.nip, p.phone, p.email, p.current_active_post_id, p.current_active_post_name,
              p.assigned_latitude, p.assigned_longitude, p.assigned_radius_meters, p.assigned_location_name,
              COALESCE(d.latitude, o.latitude, -4.793963) as fallback_lat,
              COALESCE(d.longitude, o.longitude, 119.604337) as fallback_lon,
              COALESCE(d.radius_meters, o.radius_meters, 50) as fallback_radius,
              COALESCE(p.assigned_location_name, d.location_name, d.name, o.name, 'Kantor FRP') as fallback_name,
              d.allowed_posts as div_allowed_posts,
              p.allowed_posts as user_allowed_posts
       FROM hrm_profiles p
       LEFT JOIN hrm_divisions d ON p.division_id = d.id
       LEFT JOIN hrm_office_locations o ON o.is_active = true
       WHERE p.id = $1 LIMIT 1;`,
      [validUserId]
    );
    if (profRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }

    const prof = profRes.rows[0];
    const userLat = parseFloat(latitude);
    const userLon = parseFloat(longitude);
    const userAccuracy = accuracy ? parseFloat(accuracy) : 5;

    // 1. Ambil rekaman presensi hari ini
    const todayAttRes = await pool.query(
      `SELECT clock_in, clock_out, is_on_break, is_early_leave, status 
       FROM hrm_attendances 
       WHERE user_id = $1 AND attendance_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date 
       ORDER BY created_at DESC LIMIT 1`,
      [validUserId]
    );
    const hasClockedInToday = Boolean(todayAttRes.rows[0]?.clock_in);
    const hasClockedOutToday = Boolean(todayAttRes.rows[0]?.clock_out);
    const isOnBreakToday = todayAttRes.rows[0]?.is_on_break === true;
    const isEarlyLeaveToday = todayAttRes.rows[0]?.is_early_leave === true;

    // 2. Cek apakah ada pengajuan Cuti/Izin/Sakit yang aktif & disetujui hari ini
    const activeLeaveRes = await pool.query(
      `SELECT id FROM hrm_leaves 
       WHERE user_id = $1 
         AND status = 'approved' 
         AND (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date BETWEEN start_date AND end_date 
       LIMIT 1;`,
      [validUserId]
    ).catch(() => ({ rows: [] }));
    const hasActiveLeaveToday = activeLeaveRes.rows.length > 0;

    // 3. Cek jam shift karyawan hari ini
    const schedRes = await pool.query(`
      SELECT COALESCE(es.end_time::text, p.custom_end_time::text, s.end_time::text, '16:30') as shift_end_time,
             COALESCE(es.start_time::text, p.custom_start_time::text, s.start_time::text, '07:30') as shift_start_time,
             COALESCE(s.is_cross_day, false) as is_cross_day
      FROM hrm_profiles p
      LEFT JOIN hrm_shifts s ON p.shift_id = s.id
      LEFT JOIN hrm_employee_schedules es ON es.user_id = p.id AND es.schedule_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date
      WHERE p.id = $1 LIMIT 1;
    `, [validUserId]);

    const shiftInfo = schedRes.rows[0];
    const shiftEndStr = (shiftInfo?.shift_end_time || '16:30').substring(0, 5);
    const shiftStartStr = (shiftInfo?.shift_start_time || '07:30').substring(0, 5);
    const [endH, endM] = shiftEndStr.split(':').map(Number);
    const [startH, startM] = shiftStartStr.split(':').map(Number);
    const endTotalMins = (Number.isFinite(endH) ? endH : 16) * 60 + (Number.isFinite(endM) ? endM : 0);
    const startTotalMins = (Number.isFinite(startH) ? startH : 7) * 60 + (Number.isFinite(startM) ? startM : 0);

    const nowWitaDate = new Date(Date.now() + 8 * 60 * 60 * 1000);
    const nowH = nowWitaDate.getUTCHours();
    const nowM = nowWitaDate.getUTCMinutes();
    let nowTotalMins = nowH * 60 + nowM;

    const isCrossDay = Boolean(shiftInfo?.is_cross_day);
    if (isCrossDay && nowTotalMins < 720 && endTotalMins >= 720) {
      nowTotalMins += 1440;
    }

    // 4. Cek apakah ada pengajuan/penugasan Lembur (SPKL) yang pending atau disetujui hari ini
    const activeOvertimeRes = await pool.query(
      `SELECT id FROM hrm_overtime_records
       WHERE user_id = $1
         AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date
         AND status IN ('pending', 'approved')
       LIMIT 1;`,
      [validUserId]
    ).catch(() => ({ rows: [] }));
    const hasActiveOvertime = activeOvertimeRes.rows.length > 0;

    // Evaluasi apakah saat ini berada di luar jam kerja (shift)
    let isOutsideShiftHours = false;
    if (isCrossDay) {
      if (nowTotalMins < startTotalMins - 60 && nowTotalMins > endTotalMins + 30) {
        isOutsideShiftHours = true;
      }
    } else {
      if (nowTotalMins < startTotalMins - 60 || nowTotalMins >= endTotalMins + 30) {
        isOutsideShiftHours = true;
      }
    }

    // Jendela presensi masuk terbuka (120 menit sebelum jam shift dimulai hingga jam shift usai)
    const isShiftOpenWindow = isCrossDay
      ? (nowTotalMins >= (startTotalMins - 120 + 1440) % 1440 || nowTotalMins < endTotalMins)
      : (nowTotalMins >= Math.max(0, startTotalMins - 120) && nowTotalMins <= endTotalMins);

    // Pengecualian 3 Petugas Distribusi Online Mobile (Rusdi, Reza, Ichtiar)
    const isMobileOnlineSpecialist = [
      'f0aaf721-203c-4b45-b610-213204bc7ffe', // Rusdi Aryanto
      'd1e4eaf3-fa45-474b-b7a2-32e4114d8f2b', // M. Reza Angga Dwi S
      '2939502e-e63c-4c63-aafb-a69abccba828', // Ichtiar
    ].includes(validUserId) || 
    ['FR07046', 'FR07042', 'FR07044', 'FR.07.046', 'FR.07.042', 'FR.07.044', 'FRP07046', 'FRP07042', 'FRP07044'].includes((prof.nip || '').trim());

    // 🛡️ PRINSIP PERLINDUNGAN PRIVASI DI LUAR JAM KERJA:
    // Karyawan HANYA bisa aktif dimonitor perimeternya jika:
    // 1. Sudah Clock-In hari ini
    // 2. Belum Clock-Out
    // 3. Tidak sedang cuti/izin/sakit sah
    // 4. Berada dalam jam shift atau sedang lembur resmi
    const isCurrentlyOnDuty = hasClockedInToday && !hasClockedOutToday && !hasActiveLeaveToday && (!isOutsideShiftHours || hasActiveOvertime);

    // Karyawan dikecualikan dari alarm pelanggaran perimeter jika tidak aktif bertugas, sedang istirahat, izin pulang cepat, petugas mobile, atau petugas dukungan direksi
    const isExcusedFromBreach = !isCurrentlyOnDuty || isOnBreakToday || isEarlyLeaveToday || isMobileOnlineSpecialist || isExecutiveMobileSupportOfficer(prof || { id: validUserId });

    // ─── QUERY ALL REGISTERED ACTIVE POSTS IN THE BANK (Titik A, Titik B, Titik C, ...) ───
    const postsRes = await pool.query(
      `SELECT * FROM hrm_field_assigned_posts 
       WHERE user_id = $1 AND is_active = true 
         AND (is_relief IS NOT TRUE OR relief_until >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date)
       ORDER BY post_code ASC, created_at ASC;`,
      [validUserId]
    );

    let isOutOfBounds = false;
    let targetLocationName = '';
    let allowedRadius = 150;
    let distance = 0;
    let excessDist = 0;

    const witaTimeStr = new Date().toLocaleTimeString('id-ID', {
      timeZone: 'Asia/Makassar',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }) + ' WITA';

    let shouldPromptSelfie = false;
    let arrivedPost = null;

    if (postsRes.rows.length > 0) {
      // Multi-Titik evaluation: check against ALL saved posts
      const postsWithDist = postsRes.rows.map(p => {
        const d = calculateHaversineMeters(userLat, userLon, parseFloat(p.latitude), parseFloat(p.longitude));
        const r = parseFloat(p.radius_meters);
        const inside = d <= r;
        return { ...p, distance: d, radius: r, inside };
      });

      const insidePost = postsWithDist.find(p => p.inside);

      if (insidePost) {
        // 🟢 EMPLOYEE IS INSIDE ONE OF THE REGISTERED POSTS (Titik A / B / C)
        arrivedPost = insidePost;
        isOutOfBounds = false;
        targetLocationName = `${insidePost.post_name} [${insidePost.post_code}]`;
        allowedRadius = insidePost.radius;
        distance = Math.round(insidePost.distance);
        excessDist = 0;

        // Check if just arrived at this post or re-entered after exiting
        if (prof.current_active_post_id !== insidePost.id || prof.is_out_of_bounds) {
          const isSpecialDutyOfficer = isLeadershipSpecialFieldOfficer(prof || { id: validUserId });

          shouldPromptSelfie = isSpecialDutyOfficer;

          await pool.query(
            `UPDATE hrm_profiles SET
               current_active_post_id = $1,
               current_active_post_name = $2,
               current_active_post_entered_at = NOW(),
               is_out_of_bounds = false,
               out_of_bounds_distance = 0
             WHERE id = $3;`,
            [insidePost.id, insidePost.post_name, validUserId]
          );

          // 📲 MANDAT PIMPINAN: NOTIFIKASI HANYA DIKIRIMKAN DI JAM KERJA
          // Notifikasi WhatsApp radar kedatangan HANYA dikirimkan pada hari kerja resmi (Senin - Jumat) & selama jam kerja dinas:
          // 1. Hari kerja resmi (Senin - Jumat bagi Aslam, Samsi, Takdir; kecuali jika sedang ada lembur resmi SPKL)
          // 2. Tidak sedang cuti/izin/sakit sah
          // 3. Berada dalam rentang jam dinas (jendela shift masuk s/d selesai) atau sedang aktif bertugas / lembur resmi
          const witaNowDate = new Date(Date.now() + 8 * 60 * 60 * 1000);
          const dayOfWeekWita = witaNowDate.getUTCDay(); // 0 = Minggu, 6 = Sabtu
          const isWeekendToday = dayOfWeekWita === 0 || dayOfWeekWita === 6;

          const isWorkingDay = isSpecialDutyOfficer 
            ? (!isWeekendToday || hasActiveOvertime)
            : (!isWeekendToday || hasActiveOvertime);

          const isWorkingHoursNow = isWorkingDay && !hasActiveLeaveToday && (isCurrentlyOnDuty || isShiftOpenWindow || hasActiveOvertime);

          shouldPromptSelfie = isSpecialDutyOfficer && isWorkingHoursNow;

          // HANYA kirimkan notifikasi radar pos jika saat ini JAM KERJA RESMI & HANYA untuk 3 Petugas Lapangan Khusus Pimpinan
          const shouldSendArrivalAlert = isSpecialDutyOfficer && isWorkingHoursNow;
          if (shouldSendArrivalAlert) {
            if (prof.phone) {
              const officerArrivalWa =
`📍 *NOTIFIKASI TUGAS LAPANGAN PT FRP*

Halo *${prof.full_name}*, sistem mendeteksi Anda telah tiba di *${insidePost.post_name}* [${insidePost.post_code}].
Waktu: ${witaTimeStr}

📸 *INSTRUKSI PIMPINAN:*
Silakan segera buka aplikasi presensi dan lakukan *FOTO SELFIE VERIFIKASI WAJAH DI LOKASI POS* untuk mengonfirmasi kehadiran Anda di pos tugas ini. Terima kasih!`;
              await sendWhatsAppAlert({
                phone: prof.phone,
                message: officerArrivalWa
              }).catch(e => console.error('[WhatsApp Officer Arrival Error]:', e.message));
            }

            // 📲 TRIGGER AUTOMATIC SYSTEM & WHATSAPP ALERT TO PIMPINAN & SUPERADMIN
            const arrivalTitle = `📍 ${prof.full_name} Tiba di ${insidePost.post_name}`;
            const arrivalSystemMsg = `Petugas ${prof.full_name} (${prof.nip || 'FRP'}) terdeteksi aktif berada di ${insidePost.post_name} (${insidePost.post_code}). Jarak: ${distance}m (Radius aman: ${insidePost.radius}m).`;

            const arrivalWaMsg =
`📢 *NOTIFIKASI RADAR LAPANGAN PT. FAWWAZ RESKI PERWIRA*

👤 Petugas: *${prof.full_name}* (${prof.nip || 'FRP-FIELD'})
🟢 Status: *TIBA DI TITIK TUGAS RESMI*
📍 Pos Terdeteksi: *${insidePost.post_name}* [${insidePost.post_code}]
📏 Jarak ke Pusat: ${distance} meter (Radius aman: ${insidePost.radius}m)
🌐 Koordinat Live: ${userLat.toFixed(6)}, ${userLon.toFixed(6)}
⏰ Waktu Deteksi: ${witaTimeStr}

✅ Petugas sah dan aktif terpantau di dalam area kerja yang ditentukan pimpinan.`;

            await alertLeadershipViaWhatsAppAndSystem({
              title: arrivalTitle,
              message: arrivalSystemMsg,
              waMessage: arrivalWaMsg,
              link: '/admin/monitoring',
              metadata: {
                type: 'post_arrival',
                userId: validUserId,
                postId: insidePost.id,
                postCode: insidePost.post_code,
                postName: insidePost.post_name,
                latitude: userLat,
                longitude: userLon,
                distance: distance
              }
            });
          }
        }
      } else {
        // 🔴 EMPLOYEE IS OUTSIDE ALL REGISTERED POSTS
        isOutOfBounds = !isExcusedFromBreach;
        const sorted = postsWithDist.sort((a, b) => a.distance - b.distance);
        const nearest = sorted[0];
        targetLocationName = `${nearest.post_name} [${nearest.post_code}]`;
        allowedRadius = nearest.radius;
        distance = Math.round(nearest.distance);
        excessDist = isExcusedFromBreach ? 0 : Math.max(0, Math.round(nearest.distance - nearest.radius));

        // JIKA KARYAWAN TIDAK AKTIF BERTUGAS (Belum Masuk, Sudah Pulang, Di Luar Jam Kerja, atau Cuti):
        // Jangan pernah memicu peringatan perimeter breach atau mengubah status jadi out_of_bounds!
        if (!isCurrentlyOnDuty) {
          isOutOfBounds = false;
          excessDist = 0;
          if (prof.current_active_post_id || prof.is_out_of_bounds) {
            await pool.query(
              `UPDATE hrm_profiles SET
                 current_active_post_id = NULL,
                 current_active_post_name = NULL,
                 is_out_of_bounds = false,
                 out_of_bounds_distance = 0
               WHERE id = $1;`,
              [validUserId]
            );
          }
        } else if (prof.current_active_post_id) {
          // Karyawan memang sedang AKTIF BERTUGAS dan sebelumnya berada di pos tugas
          if (isExcusedFromBreach) {
            // Employee stepped out during authorized break or early leave
            await pool.query(
              `UPDATE hrm_profiles SET
                 current_active_post_id = NULL,
                 current_active_post_name = NULL,
                 is_out_of_bounds = false,
                 out_of_bounds_distance = 0
               WHERE id = $1;`,
              [validUserId]
            );
          } else {
            // Cek apakah jam kerja shift sebenarnya sudah usai (Auto-Clock Out saat meninggalkan pos setelah shift usai)
            if (nowTotalMins >= endTotalMins && !hasActiveOvertime) {
              const clockOutTime = `${shiftEndStr}:00`;
              const autoNote = ` [Auto-Clock Out: Karyawan meninggalkan pos kerja setelah shift usai (${shiftEndStr} WITA)]`;
              await pool.query(
                `UPDATE hrm_attendances SET
                   clock_out = $1,
                   status = CASE WHEN status = 'terlambat' OR late_minutes > 0 THEN 'terlambat' ELSE 'hadir' END,
                   is_locked = false,
                   is_perimeter_breached = false,
                   auto_closed_type = 'AUTO_CLOCKOUT_OUT_OF_BOUNDS',
                   notes = TRIM(COALESCE(notes, '') || $2),
                   updated_at = NOW()
                 WHERE user_id = $3 AND attendance_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date AND clock_out IS NULL;`,
                [clockOutTime, autoNote, validUserId]
              );
              await pool.query(
                `UPDATE hrm_profiles SET
                   current_active_post_id = NULL,
                   current_active_post_name = NULL,
                   is_out_of_bounds = false,
                   out_of_bounds_distance = 0
                 WHERE id = $1;`,
                [validUserId]
              );
              isOutOfBounds = false;
              excessDist = 0;
            } else {
              // Benar-benar pelanggaran perimeter pada saat jam aktif kerja!
              await pool.query(
                `UPDATE hrm_profiles SET
                   current_active_post_id = NULL,
                   current_active_post_name = NULL,
                   is_out_of_bounds = true,
                   out_of_bounds_distance = $1
                 WHERE id = $2;`,
                [excessDist, validUserId]
              );

              // 📲 Alert WhatsApp & Sistem ke Pimpinan HANYA untuk 3 Petugas Lapangan Khusus Pimpinan (Aslam, Samsi, Takdir)
              if (isLeadershipSpecialFieldOfficer(prof || { id: validUserId })) {
                const breachTitle = `🚨 ${prof.full_name} Bergerak Keluar Perimeter`;
                const breachSystemMsg = `Petugas ${prof.full_name} (${prof.nip || 'FRP'}) terdeteksi bergerak keluar dari area ${prof.current_active_post_name || targetLocationName} sejauh ${excessDist} meter!`;

                const breachWaMsg =
`🚨 *PERINGATAN RADAR LAPANGAN PT. FAWWAZ RESKI PERWIRA*

👤 Petugas: *${prof.full_name}* (${prof.nip || 'FRP-FIELD'})
⚠️ Status: *KELUAR DARI SEMUA TITIK TUGAS*
📍 Pos Terakhir: *${prof.current_active_post_name || targetLocationName}*
📏 Jarak Pelanggaran: ${excessDist} meter di luar perimeter aman!
🌐 Koordinat Live: ${userLat.toFixed(6)}, ${userLon.toFixed(6)}
⏰ Waktu Insiden: ${witaTimeStr}

Mohon segera pantau posisi petugas melalui menu Live Monitoring HRM.`;

                await alertLeadershipViaWhatsAppAndSystem({
                  title: breachTitle,
                  message: breachSystemMsg,
                  waMessage: breachWaMsg,
                  link: '/admin/monitoring',
                  metadata: {
                    type: 'perimeter_breach',
                    userId: validUserId,
                    excessDistance: excessDist,
                    latitude: userLat,
                    longitude: userLon
                  }
                });
              }
            }
          }
        }
      }
    } else {
      // Single assigned location or division
      const targetLat = prof.assigned_latitude ? parseFloat(prof.assigned_latitude) : parseFloat(prof.fallback_lat);
      const targetLon = prof.assigned_longitude ? parseFloat(prof.assigned_longitude) : parseFloat(prof.fallback_lon);
      allowedRadius = prof.assigned_radius_meters ? parseFloat(prof.assigned_radius_meters) : parseFloat(prof.fallback_radius);
      targetLocationName = prof.assigned_location_name || prof.fallback_name;

      distance = calculateHaversineMeters(userLat, userLon, targetLat, targetLon);
      const gpsBuffer = Math.min(Math.max(0, (userAccuracy - 15) * 0.5), 35);
      const effectiveRadius = allowedRadius + gpsBuffer;

      if (distance <= effectiveRadius) {
        isOutOfBounds = false;
        excessDist = 0;
      } else {
        // Also check if inside any allowed division posts
        let allowedPosts = [];
        try {
          if (prof.div_allowed_posts) {
            const pArr = typeof prof.div_allowed_posts === 'string' ? JSON.parse(prof.div_allowed_posts) : prof.div_allowed_posts;
            if (Array.isArray(pArr)) allowedPosts.push(...pArr);
          }
          if (prof.user_allowed_posts) {
            const pArr = typeof prof.user_allowed_posts === 'string' ? JSON.parse(prof.user_allowed_posts) : prof.user_allowed_posts;
            if (Array.isArray(pArr)) allowedPosts.push(...pArr);
          }
        } catch (_) {}

        const matchedAllowed = allowedPosts.find((ap) => {
          const d = calculateHaversineMeters(userLat, userLon, parseFloat(ap.latitude), parseFloat(ap.longitude));
          const r = parseFloat(ap.radiusMeters || ap.radius_meters || 50) + gpsBuffer;
          return d <= r;
        });

        if (matchedAllowed) {
          const d = calculateHaversineMeters(userLat, userLon, parseFloat(matchedAllowed.latitude), parseFloat(matchedAllowed.longitude));
          distance = Math.round(d);
          allowedRadius = parseFloat(matchedAllowed.radiusMeters || matchedAllowed.radius_meters || 50);
          targetLocationName = matchedAllowed.name || matchedAllowed.postName || matchedAllowed.code;
          isOutOfBounds = false;
          excessDist = 0;
        } else {
          isOutOfBounds = isExcusedFromBreach ? false : true;
          excessDist = isOutOfBounds ? Math.max(0, Math.round(distance - allowedRadius)) : 0;
        }
      }
    }

    // Always update last known GPS state
    await pool.query(
      `UPDATE hrm_profiles SET
         last_known_latitude = $1,
         last_known_longitude = $2,
         last_known_accuracy = $3,
         last_known_ping_at = NOW(),
         is_out_of_bounds = $4,
         out_of_bounds_distance = $5,
         updated_at = NOW()
       WHERE id = $6;`,
      [userLat, userLon, userAccuracy, isExcusedFromBreach ? false : isOutOfBounds, isExcusedFromBreach ? 0 : excessDist, validUserId]
    );

    // Jika terdeteksi di luar area kerja dan tidak sedang izin/excused:
    if (isOutOfBounds && !isExcusedFromBreach) {
      // 1. Ambil jam shift karyawan hari ini
      const schedRes = await pool.query(`
        SELECT COALESCE(es.end_time::text, p.custom_end_time::text, s.end_time::text, '16:30') as shift_end_time,
               COALESCE(es.start_time::text, p.custom_start_time::text, s.start_time::text, '07:30') as shift_start_time,
               COALESCE(s.is_cross_day, false) as is_cross_day
        FROM hrm_profiles p
        LEFT JOIN hrm_shifts s ON p.shift_id = s.id
        LEFT JOIN hrm_employee_schedules es ON es.user_id = p.id AND es.schedule_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date
        WHERE p.id = $1 LIMIT 1;
      `, [validUserId]);

      const shiftInfo = schedRes.rows[0];
      const shiftEndStr = (shiftInfo?.shift_end_time || '16:30').substring(0, 5);
      const [endH, endM] = shiftEndStr.split(':').map(Number);
      const endTotalMins = endH * 60 + endM;

      const nowWitaDate = new Date(Date.now() + 8 * 60 * 60 * 1000);
      const nowH = nowWitaDate.getUTCHours();
      const nowM = nowWitaDate.getUTCMinutes();
      let nowTotalMins = nowH * 60 + nowM;

      const isCrossDay = Boolean(shiftInfo?.is_cross_day);
      if (isCrossDay && nowTotalMins < 720 && endTotalMins >= 720) {
        nowTotalMins += 1440;
      }

      // JIKA WAKTU SUDAH MELEWATI JAM SELESAI SHIFT (misal >= 16:30) DAN TIDAK ADA LEMBUR AKTIF/PENDING:
      // Karyawan meninggalkan area kerja karena jam shift sudah usai (Auto-Clock Out Otomatis Opsi 2)
      if (nowTotalMins >= endTotalMins && !hasActiveOvertime) {
        const clockOutTime = `${shiftEndStr}:00`;
        const autoNote = ` [Auto-Clock Out: Karyawan telah meninggalkan area kerja setelah jam shift (${shiftEndStr} WITA) usai]`;

        const autoCloseRes = await pool.query(
          `UPDATE hrm_attendances SET
             clock_out = $1,
             status = CASE WHEN status = 'terlambat' OR late_minutes > 0 THEN 'terlambat' ELSE 'hadir' END,
             is_locked = false,
             is_perimeter_breached = false,
             auto_closed_type = 'AUTO_CLOCKOUT_OUT_OF_BOUNDS',
             notes = TRIM(COALESCE(notes, '') || $2),
             updated_at = NOW()
           WHERE user_id = $3 AND attendance_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date AND clock_out IS NULL
           RETURNING id;`,
          [clockOutTime, autoNote, validUserId]
        );

        if (autoCloseRes.rows.length > 0) {
          console.log(`[Auto-Clock Out On Leaving] Berhasil auto clock-out ${prof.full_name} (${prof.nip}) pk ${shiftEndStr} WITA.`);
          if (prof.phone) {
            const waAutoOut = `✅ *PRESENSI PULANG TERCATAT OTOMATIS (HRM FRP)*\n\nHalo *${prof.full_name}*,\nSistem mendeteksi Anda telah menyelesaikan jam kerja shift (${shiftEndStr} WITA) dan telah meninggalkan area penugasan.\n\nPresensi pulang Anda hari ini telah **otomatis dicatat resmi pada pk ${shiftEndStr} WITA**. Hak jam kerja Anda tetap aman dan lengkap.\n\nSelamat beristirahat!\n_Sistem Absensi Cerdas PT Fawwaz Reski Perwira_`;
            sendWhatsAppAlert({ phone: prof.phone, message: waAutoOut }).catch(() => null);
          }
        }
      } else {
        // MASIH DALAM JAM KERJA (sebelum jam shift berakhir) -> Ini benar pelanggaran batas pos kerja
        await pool.query(
          `UPDATE hrm_attendances SET
             is_locked = true,
             is_perimeter_breached = true,
             perimeter_breach_count = COALESCE(perimeter_breach_count, 0) + 1,
             updated_at = NOW()
           WHERE user_id = $1 AND attendance_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date AND clock_out IS NULL;`,
          [validUserId]
        );

        // 📲 REMINDER WHATSAPP LANGSUNG KE HP KARYAWAN (Jika HP di saku / aplikasi sleep)
        if (prof.phone) {
          const lastRem = prof.last_breach_reminder_at ? new Date(prof.last_breach_reminder_at).getTime() : 0;
          const nowMs = Date.now();
          // Cooldown 30 menit agar tidak spamming
          if (nowMs - lastRem > 30 * 60 * 1000) {
            const waEmployeeReminder =
`⚠️ *PERINGATAN RADAR PRESENSI PT. FAWWAZ RESKI PERWIRA*

Halo *${prof.full_name}*,
Sistem mendeteksi bahwa posisi Anda saat ini berada di luar radius area pos penugasan selama jam kerja berlangsung (${excessDist} meter di luar batas pos).

Jika Anda sedang menjalankan tugas dinas luar, keperluan darurat, atau terjadi kendala GPS/jaringan pada ponsel, mohon segera buka aplikasi HRM dan kirimkan *Pelaporan Insiden* di menu Presensi agar jam kepulangan Anda dapat dicatatkan secara otomatis.

Tautan Aplikasi: https://hrm.ptfrp.co.id`;

            sendWhatsAppAlert({ phone: prof.phone, message: waEmployeeReminder })
              .then(() => console.log(`[Breach Reminder sent to ${prof.full_name} (${prof.phone})]`))
              .catch(e => console.error('[Breach Reminder Error]:', e.message));

            await pool.query('UPDATE hrm_profiles SET last_breach_reminder_at = NOW() WHERE id = $1;', [validUserId]);
          }
        }
      }
    }

    if (isMockLocation === true) {
      const fakeGpsMsg = `🚨 *DETEKSI FAKE GPS*\nPetugas *${prof.full_name}* (${prof.nip}) terdeteksi menyalakan aplikasi Mock Location / Fake GPS!`;
      await alertLeadershipViaWhatsAppAndSystem({
        title: '🚨 Fake GPS Terdeteksi',
        message: `${prof.full_name} (${prof.nip}) terdeteksi menggunakan aplikasi Mock Location!`,
        waMessage: fakeGpsMsg,
        link: '/admin/monitoring',
        metadata: { type: 'fake_gps', userId: validUserId, latitude: userLat, longitude: userLon }
      });
    }

    res.json({
      success: true,
      isOutOfBounds,
      distanceFromTarget: distance,
      allowedRadius,
      targetLocationName,
      arrivedPostId: arrivedPost?.id || null,
      arrivedPostName: arrivedPost?.post_name || null,
      triggerVibration: Boolean(shouldPromptSelfie),
      shouldPromptSelfie: Boolean(shouldPromptSelfie),
      message: isOutOfBounds
        ? `Perhatian: Anda berada ${excessDist}m di luar seluruh radius pos resmi.`
        : `Posisi terpantau valid di dalam area kerja: ${targetLocationName}.`
    });
  } catch (err) {
    console.error('Location ping error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Submit face scan with burned-in forensic watermark
app.post('/api/field-sentinel/submit-patrol-check', async (req, res) => {
  const {
    userId,
    checkType,
    locationName,
    latitude,
    longitude,
    accuracyMeters,
    watermarkedPhotoUrl,
    biometricScore,
    notes
  } = req.body;

  if (!userId || !watermarkedPhotoUrl) {
    return res.status(400).json({ success: false, error: 'User ID dan foto watermark wajib disertakan' });
  }

  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }

    const uRes = await pool.query(
      `SELECT p.id, p.full_name, p.nip,
              COALESCE(p.assigned_latitude, d.latitude, o.latitude, -4.793963) as target_lat,
              COALESCE(p.assigned_longitude, d.longitude, o.longitude, 119.604337) as target_lon,
              COALESCE(p.assigned_radius_meters, d.radius_meters, o.radius_meters, 50) as target_radius,
              COALESCE(p.assigned_location_name, d.location_name, d.name, o.name, 'Kantor FRP') as target_loc_name,
              d.allowed_posts as div_allowed_posts,
              p.allowed_posts as user_allowed_posts
       FROM hrm_profiles p
       LEFT JOIN hrm_divisions d ON p.division_id = d.id
       LEFT JOIN hrm_office_locations o ON o.is_active = true
       WHERE p.id = $1 LIMIT 1;`,
      [validUserId]
    );

    if (uRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }

    const user = uRes.rows[0];
    const uLat = latitude ? parseFloat(latitude) : parseFloat(user.target_lat);
    const uLon = longitude ? parseFloat(longitude) : parseFloat(user.target_lon);
    const targetLat = parseFloat(user.target_lat);
    const targetLon = parseFloat(user.target_lon);
    const targetRad = parseFloat(user.target_radius);
    const gpsBuffer = Math.min(Math.max(0, ((accuracyMeters ? parseFloat(accuracyMeters) : 5) - 15) * 0.5), 35);
    let resolvedLocName = user.target_loc_name || locationName || 'Pos Lapangan';
    let distance = 0;
    let isWithinRadius = false;

    // 1. Cek Prioritas Utama: Lokasi Kantor Divisi / Penugasan Resmi Karyawan (Dari Database)
    const targetDist = calculateHaversineMeters(uLat, uLon, targetLat, targetLon);
    if (targetDist <= (targetRad + gpsBuffer)) {
      distance = Math.round(targetDist);
      isWithinRadius = true;
      resolvedLocName = user.target_loc_name;
    } else {
      // 2. Cek Bank Multi-Titik Pos Penugasan Karyawan (hrm_field_assigned_posts)
      const fieldPosts = await pool.query(
        `SELECT * FROM hrm_field_assigned_posts 
         WHERE user_id = $1 AND is_active = true 
           AND (is_relief IS NOT TRUE OR relief_until >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date)`,
        [validUserId]
      );

      let matchedBankPost = null;
      if (fieldPosts.rows.length > 0) {
        const postsWithDist = fieldPosts.rows.map(p => {
          const d = calculateHaversineMeters(uLat, uLon, parseFloat(p.latitude), parseFloat(p.longitude));
          const r = parseFloat(p.radius_meters) + gpsBuffer;
          return { ...p, distance: d, isValid: d <= r };
        });
        matchedBankPost = postsWithDist.find(p => p.isValid);
      }

      if (matchedBankPost) {
        distance = Math.round(matchedBankPost.distance);
        isWithinRadius = true;
        resolvedLocName = `${matchedBankPost.post_name} [${matchedBankPost.post_code}]`;
      } else {
        // 3. Cek Allowed Posts dari Divisi atau Profil Karyawan
        let allowedPosts = [];
        try {
          if (user.div_allowed_posts) {
            const pArr = typeof user.div_allowed_posts === 'string' ? JSON.parse(user.div_allowed_posts) : user.div_allowed_posts;
            if (Array.isArray(pArr)) allowedPosts.push(...pArr);
          }
          if (user.user_allowed_posts) {
            const pArr = typeof user.user_allowed_posts === 'string' ? JSON.parse(user.user_allowed_posts) : user.user_allowed_posts;
            if (Array.isArray(pArr)) allowedPosts.push(...pArr);
          }
        } catch (_) {}

        const matchedAllowed = allowedPosts.find((ap) => {
          const d = calculateHaversineMeters(uLat, uLon, parseFloat(ap.latitude), parseFloat(ap.longitude));
          const r = parseFloat(ap.radiusMeters || ap.radius_meters || 50) + gpsBuffer;
          return d <= r;
        });

        if (matchedAllowed) {
          const d = calculateHaversineMeters(uLat, uLon, parseFloat(matchedAllowed.latitude), parseFloat(matchedAllowed.longitude));
          distance = Math.round(d);
          isWithinRadius = true;
          resolvedLocName = matchedAllowed.name || matchedAllowed.postName || matchedAllowed.code;
        } else {
          // 4. Cek Titik Pos Resmi FRP (Termasuk Titik Pos Timbangan)
          const FRP_OFFICIAL_LOCATIONS = [
            { code: 'KANTOR FRP', name: 'Kantor FRP', lat: -4.794135, lon: 119.604382, radius: 250 },
            { code: 'KANTOR MATCHING BONTOA', name: 'Matching Bontoa', lat: -4.802450, lon: 119.598640, radius: 250 },
            { code: 'KANTOR PUSAT', name: 'Kantor Pusat', lat: -4.800089, lon: 119.608477, radius: 250 },
            { code: 'KANTOR STAFF', name: 'Kantor Staff', lat: -4.789289, lon: 119.612770, radius: 250 },
            { code: 'PINTU OGS', name: 'Pos OGS', lat: -4.787904, lon: 119.613399, radius: 60 },
            { code: 'WISMA RUMAH TANGGA', name: 'Wisma Rumah Tangga', lat: -4.792870, lon: 119.608797, radius: 250 },
            { code: 'TIMBANGAN 2/3', name: 'Timbangan 2/3', lat: -4.783865, lon: 119.615338, radius: 50 },
            { code: 'TIMBANGAN 4', name: 'Timbangan 4', lat: -4.789666, lon: 119.612852, radius: 50 },
            { code: 'TIMBANGAN 5', name: 'Timbangan 5', lat: -4.789809, lon: 119.612887, radius: 50 },
          ];

          const matchedFRP = FRP_OFFICIAL_LOCATIONS.find((p) => {
            const d = calculateHaversineMeters(uLat, uLon, p.lat, p.lon);
            return d <= (p.radius + gpsBuffer);
          });

          if (matchedFRP) {
            distance = Math.round(calculateHaversineMeters(uLat, uLon, matchedFRP.lat, matchedFRP.lon));
            isWithinRadius = true;
            resolvedLocName = `${matchedFRP.name} [${matchedFRP.code}]`;
          } else {
            // Pegawai berada di luar seluruh radius: tetap pertahankan target asli divisi/penugasan pegawai!
            distance = Math.round(targetDist);
            isWithinRadius = false;
            resolvedLocName = user.target_loc_name;
          }
        }
      }
    }

    // ⚡ Pengecualian Petugas Online Distribusi (Rusdi, Reza, Ichtiar) & Tugas Darurat On-Call
    const isMobileOnlineSpecialistCheck = [
      'f0aaf721-203c-4b45-b610-213204bc7ffe', // Rusdi Aryanto
      'd1e4eaf3-fa45-474b-b7a2-32e4114d8f2b', // M. Reza Angga Dwi S
      '2939502e-e63c-4c63-aafb-a69abccba828', // Ichtiar
    ].includes(validUserId) || 
    ['FR07046', 'FR07042', 'FR07044', 'FR.07.046', 'FR.07.042', 'FR.07.044', 'FRP07046', 'FRP07042', 'FRP07044'].includes((user.nip || '').trim()) ||
    checkType === 'emergency_on_call';

    if (isMobileOnlineSpecialistCheck) {
      isWithinRadius = true;
      if (!matchedFRP && (!fieldPosts || fieldPosts.rows.length === 0)) {
        resolvedLocName = locationName || 'Area Mobile / Online Remote (Matching/Pusat/Cafe/Rumah)';
      }
    }

    const insRes = await pool.query(
      `INSERT INTO hrm_field_patrol_checks (
         user_id, user_name, user_nip, check_type, location_name,
         latitude, longitude, accuracy_meters, distance_from_target,
         is_within_radius, watermarked_photo_url, biometric_score,
         biometric_verified, notes
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING *;`,
      [
        validUserId,
        user.full_name,
        user.nip,
        checkType || 'spot_check',
        resolvedLocName,
        uLat,
        uLon,
        accuracyMeters ? parseFloat(accuracyMeters) : 5,
        distance,
        isWithinRadius,
        watermarkedPhotoUrl,
        biometricScore ? parseFloat(biometricScore) : 98.6,
        true,
        notes || null
      ]
    );
    const patrol = insRes.rows[0];

    // Ephemeral Rolling Photo Replacement: Foto selfie di titik lokasi yang lalu otomatis dihapus dan digantikan hanya dengan 1 foto selfie terbaru
    if (watermarkedPhotoUrl && validUserId && patrol?.id) {
      await pool.query(
        `UPDATE hrm_field_patrol_checks 
         SET watermarked_photo_url = NULL 
         WHERE user_id = $1 AND id != $2 AND watermarked_photo_url IS NOT NULL;`,
        [validUserId, patrol.id]
      ).catch((err) => console.warn('[Photo Retention] Error clearing older patrol photos:', err));
    }

    // Clear spot-check requested flag
    await pool.query(
      `UPDATE hrm_profiles 
       SET spot_check_requested = false, 
           spot_check_requested_at = NULL, 
           spot_check_notes = NULL 
       WHERE id = $1;`,
      [validUserId]
    );

    // Waktu Realtime WITA (UTC+8)
    const nowWita = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Asia/Makassar' }).replace(/\./g, ':');
    const nowDateWita = new Date().toLocaleDateString('id-ID', { weekday: 'long', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Makassar' });

    // Send WhatsApp confirmation to Pimpinan & Superadmin
    let alertTitle = `📸 1 Selfie Realtime Diterima: ${user.full_name}`;
    let alertMsg = `${user.full_name} telah mengirimkan 1 foto bukti selfie realtime di ${patrol.location_name}.`;
    let patrolWaMsg = '';

    if (checkType === 'emergency_on_call') {
      alertTitle = `⚡ Tugas Darurat Online: ${user.full_name}`;
      alertMsg = `${user.full_name} aktif bertugas mendadak secara online (On-Call Remote) di ${patrol.location_name}.`;
      patrolWaMsg = 
`⚡ *LAPORAN TUGAS DARURAT ONLINE (ON-CALL DUTY)* ⚡
Petugas Operasional Online telah aktif bertugas mendadak!

👤 Petugas: *${user.full_name}* (${user.nip || 'FRP-DIST'})
📍 Area/Jaringan: *${patrol.location_name}*
📏 Status Akses: *✅ Sah (Penugasan Online Mobile / On-Call Duty)*
🛡️ Skor Biometrik: ${patrol.biometric_score || 98.6}% (Lolos 1:1)
🕒 Waktu Realtime: ${nowDateWita} • ${nowWita} WITA
📡 Koordinat GPS: ${uLat.toFixed(6)}, ${uLon.toFixed(6)} (±${Math.round(accuracyMeters || 5)}m)
📝 Catatan: *${notes || 'Tugas Darurat Online saat Libur/Cuti/Luar Jam Kerja'}*

_Karyawan telah aktif terhubung dan menjalankan tugas operasional online._`;
    } else {
      patrolWaMsg = 
`📸 *1 BUKTI SELFIE REALTIME LAPORAN WAJAH*

👤 Petugas: *${user.full_name}* (${user.nip || 'FRP-FIELD'})
📍 Lokasi Realtime: *${patrol.location_name}*
📏 Status Pos: *${isWithinRadius ? `✅ Sah di Dalam Pos (${Math.round(distance)}m)` : `⚠️ Di Luar Radius Pos (${Math.round(distance)}m)`}*
🛡️ Skor Biometrik: ${patrol.biometric_score || 98.6}% Match
🕒 Waktu Realtime: ${nowDateWita} • ${nowWita} WITA
📡 Koordinat GPS: ${uLat.toFixed(6)}, ${uLon.toFixed(6)} (±${Math.round(accuracyMeters || 5)}m)

_1 Bukti selfie realtime berhasil diverifikasi dan tersimpan di radar pengawasan FRP._`;
    }

    alertLeadershipViaWhatsAppAndSystem({
      title: alertTitle,
      message: alertMsg,
      waMessage: patrolWaMsg,
      link: '/admin/monitoring',
      metadata: {
        type: checkType === 'emergency_on_call' ? 'emergency_on_call' : 'patrol_verified',
        userId: validUserId,
        photoUrl: watermarkedPhotoUrl,
        locationName: patrol.location_name
      }
    }).catch(() => null);

    res.json({
      success: true,
      data: patrol,
      message: 'Foto verifikasi wajah dengan watermark forensik berhasil diterima dan diteruskan ke Pimpinan.'
    });
  } catch (err) {
    console.error('Submit patrol check error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 3.B. REPORT TRAVEL INCIDENT (BAN BOCOR, BENSIN HABIS, MOTOR RUSAK) ───
app.post('/api/field-sentinel/travel-incident', async (req, res) => {
  const {
    userId,
    incidentType,
    reason,
    photoUrl,
    latitude,
    longitude,
    accuracy
  } = req.body;

  if (!userId || !incidentType) {
    return res.status(400).json({ success: false, error: 'User ID dan jenis kendala perjalanan wajib diisi' });
  }

  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }

    const uRes = await pool.query(
      `SELECT p.id, p.full_name, p.nip, d.name as division_name, p.phone
       FROM hrm_profiles p
       LEFT JOIN hrm_divisions d ON p.division_id = d.id
       WHERE p.id = $1 LIMIT 1;`,
      [validUserId]
    );

    if (uRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }

    const user = uRes.rows[0];

    const incidentConfigs = {
      ban_bocor: {
        label: 'Ban Bocor / Kempes',
        graceMinutes: TRAVEL_INCIDENT_MAX_GRACE_MINUTES,
        recommendation: 'Tepikan kendaraan di bahu jalan yang aman. Nyalakan lampu darurat. Cari tambal ban terdekat atau hubungi rekan untuk bantuan. Diberikan toleransi maksimal 60 menit.'
      },
      kehabisan_bensin: {
        label: 'Kehabisan Bensin',
        graceMinutes: TRAVEL_INCIDENT_MAX_GRACE_MINUTES,
        recommendation: 'Tuntun kendaraan ke trotoar/lokasi aman. Beli bahan bakar di SPBU / Pertashop terdekat atau minta rekan mengantarkan bensin darurat. Diberikan toleransi maksimal 60 menit.'
      },
      motor_rusak: {
        label: 'Kendaraan Mogok / Mesin Rusak',
        graceMinutes: TRAVEL_INCIDENT_MAX_GRACE_MINUTES,
        recommendation: 'Jangan memaksakan starter mesin berulang kali. Cari bengkel resmi/panggilan terdekat. Simpan bukti servis darurat. Diberikan toleransi maksimal 60 menit.'
      },
      kecelakaan_ringan: {
        label: 'Insiden / Kecelakaan Ringan',
        graceMinutes: TRAVEL_INCIDENT_MAX_GRACE_MINUTES,
        recommendation: 'Prioritaskan pertolongan medis pertama dan keselamatan fisik Anda. Jangan panik, segera hubungi keluarga/pimpinan jika butuh pendampingan. Diberikan toleransi maksimal 60 menit.'
      },
      cuaca_ekstrem: {
        label: 'Cuaca Ekstrem / Banjir / Pohon Tumbang',
        graceMinutes: TRAVEL_INCIDENT_MAX_GRACE_MINUTES,
        recommendation: 'Berteduh di bangunan kokoh yang aman. Hindari pohon rindang, papan reklame dan genangan air dalam. Diberikan toleransi maksimal 60 menit.'
      }
    };

    const config = incidentConfigs[incidentType] || {
      label: 'Kendala Perjalanan Tak Terduga',
      graceMinutes: TRAVEL_INCIDENT_MAX_GRACE_MINUTES,
      recommendation: 'Jaga keselamatan diri dan segera menuju lokasi tugas setelah kendala teratasi. Diberikan toleransi maksimal 60 menit.'
    };
    const graceMinutes = clampTravelGraceMinutes(config.graceMinutes || TRAVEL_INCIDENT_MAX_GRACE_MINUTES) || TRAVEL_INCIDENT_MAX_GRACE_MINUTES;

    await pool.query(
      `INSERT INTO hrm_field_travel_incidents (
         user_id, incident_type, reason, photo_url, latitude, longitude, accuracy, grace_period_minutes, status, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'approved', NOW());`,
      [
        validUserId,
        config.label,
        reason || 'Kendala teknis di perjalanan menuju lokasi kerja',
        photoUrl || null,
        latitude ? parseFloat(latitude) : null,
        longitude ? parseFloat(longitude) : null,
        accuracy ? parseFloat(accuracy) : null,
        graceMinutes
      ]
    );

    // Tanggal WITA hari ini (bukan UTC) agar dispensasi tepat pada hari tugas
    const todayStr = new Date(Date.now() + 8 * 3600000).toISOString().split('T')[0];

    // Terapkan dispensasi pada presensi hari ini: dalam batas 60 menit tidak dianggap terlambat
    const attRes = await pool.query(
      `SELECT id, clock_in, late_minutes, notes FROM hrm_attendances
       WHERE user_id = $1 AND attendance_date = $2::date AND clock_in IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`,
      [validUserId, todayStr]
    ).catch(() => ({ rows: [] }));

    if (attRes.rows.length > 0) {
      const att = attRes.rows[0];
      let shiftStartStr = null;
      try {
        const schedRes = await pool.query(
          `SELECT COALESCE(es.start_time::text, s.start_time::text) AS start_time
           FROM hrm_employee_schedules es
           LEFT JOIN hrm_shifts s ON es.shift_id = s.id OR s.code = es.shift_code
           WHERE es.user_id = $1 AND es.schedule_date = $2::date LIMIT 1`,
          [validUserId, todayStr]
        );
        if (schedRes.rows[0]?.start_time) shiftStartStr = String(schedRes.rows[0].start_time).slice(0, 5);
        if (!shiftStartStr) {
          const profShiftRes = await pool.query(
            `SELECT COALESCE(p.custom_start_time, s.start_time::text) AS start_time
             FROM hrm_profiles p LEFT JOIN hrm_shifts s ON p.shift_id = s.id
             WHERE p.id = $1 LIMIT 1`,
            [validUserId]
          );
          if (profShiftRes.rows[0]?.start_time) shiftStartStr = String(profShiftRes.rows[0].start_time).slice(0, 5);
        }
      } catch (_) {}

      let delayMinsForAtt = Number(att.late_minutes || 0);
      if (shiftStartStr) {
        delayMinsForAtt = minutesFromHHMM(String(att.clock_in).slice(0, 5)) - minutesFromHHMM(shiftStartStr);
        if (delayMinsForAtt < -720) delayMinsForAtt += 1440;
      }
      const corrected = computeLatenessWithTravelGrace(delayMinsForAtt, 0, graceMinutes);
      const newStatus = corrected.status;
      const newLateMinutes = corrected.lateMinutes;

      await pool.query(
        `UPDATE hrm_attendances
         SET status = $1, late_minutes = $2,
             notes = COALESCE(notes, '') || $3,
             updated_at = NOW()
         WHERE id = $4`,
        [newStatus, newLateMinutes, ` | [DISPENSASI KENDALA JALAN: ${config.label} (+${graceMinutes}m)]`, att.id]
      );
    } else {
      await pool.query(
        `UPDATE hrm_attendances
         SET notes = COALESCE(notes, '') || $1
         WHERE user_id = $2 AND attendance_date = $3::date;`,
        [` | [DISPENSASI KENDALA JALAN: ${config.label} (+${graceMinutes}m)]`, validUserId, todayStr]
      ).catch(() => {});
    }

    const witaTimeStr = new Date().toLocaleTimeString('id-ID', {
      timeZone: 'Asia/Makassar',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }) + ' WITA';

    const mapsUrl = latitude && longitude ? `https://maps.google.com/?q=${latitude},${longitude}` : 'Koordinat GPS Tercatat';

    const waMessage =
`🚨 *LAPORAN KENDALA PERJALANAN KARYAWAN PT FRP*

👤 Nama: *${user.full_name}* (${user.nip || 'FRP'})
🏢 Divisi: *${user.division_name || '-'}*
⚠️ Kendala: *${config.label}*
⏰ Waktu: *${witaTimeStr}*
📝 Keterangan: ${reason || 'Dalam perjalanan ke lokasi tugas'}
📍 Lokasi GPS: ${mapsUrl} (Akurasi: ${accuracy || 10}m)

🛡️ *STATUS DISPENSASI:*
Diberikan perpanjangan toleransi maksimal *${graceMinutes} MENIT* otomatis. Keterlambatan dalam batas toleransi *TIDAK dihitung terlambat* dan tanpa potongan gaji atau sanksi kedisiplinan.`;

    // Notifikasi WhatsApp ke Korlap, K3, Admin, dan Superadmin (tanpa duplikasi nomor)
    const sentPhones = [];
    try {
      const recRes = await pool.query(
        `SELECT DISTINCT p.id, p.phone, p.full_name
         FROM hrm_profiles p
         LEFT JOIN hrm_roles r ON p.role_id = r.id
         LEFT JOIN hrm_divisions d ON p.division_id = d.id
         WHERE p.is_active = true
           AND p.id <> $1
           AND p.phone IS NOT NULL AND TRIM(p.phone) <> ''
           AND (
             p.id = (SELECT kepala_regu_id FROM hrm_profiles WHERE id = $1)
             OR LOWER(COALESCE(NULLIF(TRIM(p.role_name), ''), r.name, '')) ~ '(korlap|kepala regu|k3|hse|admin|hrd|superadmin)'
             OR LOWER(COALESCE(r.name, '')) ~ '(korlap|k3|admin|hrd|superadmin)'
             OR LOWER(COALESCE(r.label, '')) ~ '(korlap|kepala regu|k3|admin|hrd|superadmin)'
             OR LOWER(COALESCE(p.job_title, '')) ~ '(k3|hse|korlap|kepala regu)'
             OR LOWER(COALESCE(d.name, '')) ~ '(k3|hse)'
           )
         ORDER BY p.phone`,
        [validUserId]
      );
      const seen = new Set();
      for (const row of recRes.rows) {
        const clean = String(row.phone || '').replace(/\D/g, '');
        if (clean.length < 9) continue;
        const key = clean.slice(-9);
        if (seen.has(key)) continue;
        seen.add(key);
        sentPhones.push(clean);
        await sendWhatsAppAlert({ phone: row.phone, message: waMessage }).catch(() => null);
      }
    } catch (waRecErr) {
      console.warn('[Travel Incident WA Recipients Warn]:', waRecErr.message);
    }

    await alertLeadershipViaWhatsAppAndSystem({
      title: `🚨 Laporan Kendala: ${user.full_name} (${config.label})`,
      message: `Karyawan ${user.full_name} melaporkan kendala ${config.label}. Diberikan toleransi maksimal ${graceMinutes} menit dan tidak dihitung terlambat dalam batas toleransi.`,
      waMessage,
      link: '/admin/monitoring',
      metadata: {
        type: 'travel_incident',
        userId: validUserId,
        incidentType,
        graceMinutes,
        latitude,
        longitude,
        photoUrl
      },
      skipPhones: sentPhones
    });

    await pool.query(
      `INSERT INTO hrm_notifications (user_id, title, message, type, link, metadata, is_read, created_at)
       VALUES ($1, $2, $3, 'info', '/pwa', $4, false, NOW())`,
      [
        validUserId,
        `Laporan Kendala Diterima: ${config.label}`,
        `Dispensasi maksimal ${graceMinutes} menit aktif. Dalam batas toleransi, keterlambatan tidak dihitung terlambat.`,
        JSON.stringify({ type: 'travel_incident', graceMinutes, incidentType })
      ]
    ).catch(() => {});

    res.json({
      success: true,
      label: config.label,
      graceMinutes: graceMinutes,
      recommendation: config.recommendation,
      message: `Laporan kendala perjalanan diterima. Anda diberikan toleransi dispensasi keterlambatan maksimal ${graceMinutes} menit dan tidak dianggap terlambat dalam batas tersebut.`
    });
  } catch (err) {
    console.error('Travel incident error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. Fetch all active field agents with live radar coordinates & multi-titik bank posts
app.get('/api/field-sentinel/active-agents', async (req, res) => {
  try {
    const query = `
      SELECT p.*, r.name as role_code, r.label as role_label,
             d.name as division_title,
             COALESCE(d.name, p.division_name, 'Umum') as resolved_division_name,
             (
               SELECT json_build_object(
                 'id', sub.id,
                 'checkType', sub.check_type,
                 'check_type', sub.check_type,
                 'createdAt', sub.created_at,
                 'created_at', sub.created_at,
                 'checkedAt', sub.created_at,
                 'time', to_char(sub.created_at AT TIME ZONE 'Asia/Makassar', 'HH24:MI:SS "WITA"'),
                 'date', to_char(sub.created_at AT TIME ZONE 'Asia/Makassar', 'YYYY-MM-DD'),
                 'photoUrl', sub.photo_url,
                 'watermarked_photo_url', sub.photo_url,
                 'watermarkedPhotoUrl', sub.photo_url,
                 'locationName', sub.location_name,
                 'location_name', sub.location_name,
                 'isWithinRadius', sub.is_within_radius,
                 'is_within_radius', sub.is_within_radius,
                 'distanceFromTarget', sub.distance,
                 'distance_from_target', sub.distance,
                 'distance', sub.distance,
                 'biometricScore', sub.biometric_score,
                 'biometric_score', sub.biometric_score,
                 'faceMatchScore', COALESCE(sub.biometric_score, 98) / 100.0,
                 'userName', p.full_name,
                 'user_name', p.full_name,
                 'userNip', p.nip,
                 'user_nip', p.nip
               )
               FROM (
                 SELECT 
                   pc.id,
                   pc.check_type,
                   pc.created_at,
                   CASE WHEN pc.watermarked_photo_url LIKE 'data:image/%' THEN '/api/field-sentinel/patrol-checks/' || pc.id || '/photo' ELSE pc.watermarked_photo_url END as photo_url,
                   pc.location_name,
                   pc.is_within_radius,
                   pc.distance_from_target as distance,
                   pc.biometric_score
                 FROM hrm_field_patrol_checks pc
                 WHERE pc.user_id = p.id AND pc.watermarked_photo_url IS NOT NULL
                 
                 UNION ALL
                 
                 SELECT
                   a.id,
                   'attendance_selfie' as check_type,
                   (a.attendance_date + COALESCE(a.clock_in, a.clock_out, '08:00:00'::time))::timestamp with time zone as created_at,
                   '/api/attendances/' || a.id || '/photo?type=' || CASE WHEN a.photo_in IS NOT NULL THEN 'in' ELSE 'out' END as photo_url,
                   COALESCE(p.assigned_location_name, 'Pos Lapangan Terdaftar') as location_name,
                   COALESCE(a.geofence_valid, true) as is_within_radius,
                   COALESCE(a.geofence_distance_meters, 0) as distance,
                   COALESCE(a.biometric_score, 98.6) as biometric_score
                 FROM hrm_attendances a
                 WHERE a.user_id = p.id AND (a.photo_in IS NOT NULL OR a.photo_out IS NOT NULL)
                 
                 ORDER BY created_at DESC LIMIT 1
               ) sub
             ) as latest_patrol_check,
             (
               SELECT COALESCE(json_agg(
                 json_build_object(
                   'id', fp.id,
                   'userId', fp.user_id,
                   'postCode', fp.post_code,
                   'postName', fp.post_name,
                   'latitude', fp.latitude,
                   'longitude', fp.longitude,
                   'radiusMeters', fp.radius_meters,
                   'description', fp.description,
                   'isActive', fp.is_active,
                   'isRelief', fp.is_relief,
                   'reliefUntil', fp.relief_until,
                   'createdAt', fp.created_at
                 ) ORDER BY fp.post_code ASC, fp.created_at ASC
               ), '[]'::json)
               FROM hrm_field_assigned_posts fp
               WHERE fp.user_id = p.id AND fp.is_active = true
                 AND (fp.is_relief IS NOT TRUE OR fp.relief_until >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date)
             ) as assigned_posts
      FROM hrm_profiles p
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      WHERE p.is_field_sentinel_enabled = true OR LOWER(p.email) IN ('aslamfaisal10okt@gmail.com', 'abangelsamsi@gmail.com', 'mtakdir46@gmail.com')
      ORDER BY p.full_name ASC;
    `;
    const result = await pool.query(query);
    const users = result.rows.map((r) => {
      const u = formatUserRow(r);
      return {
        ...u,
        latestPatrolCheck: r.latest_patrol_check || null,
        assignedPosts: r.assigned_posts || [],
      };
    });
    res.json({ success: true, data: users });
  } catch (err) {
    console.error('Active agents error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// On-demand Patrol Check watermarked photo stream (menghindari transfer base64 1.7MB tiap polling)
app.get('/api/field-sentinel/patrol-checks/:id/photo', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT watermarked_photo_url FROM hrm_field_patrol_checks WHERE id::text = $1 LIMIT 1',
      [req.params.id]
    );
    return streamBase64Media(req, res, result.rows[0]?.watermarked_photo_url, 'pc', req.params.id, 'Foto patrol tidak ditemukan');
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4b. Set custom work hours & late tolerance for Field Sentinel Officers
app.post('/api/field-sentinel/set-work-hours', async (req, res) => {
  const { userId, startTime, endTime, lateToleranceMinutes, applyToAllThree } = req.body;
  if (!startTime || !endTime) {
    return res.status(400).json({ success: false, error: 'Jam Masuk dan Jam Pulang wajib diisi' });
  }

  const cleanStart = startTime.trim().substring(0, 5);
  const cleanEnd = endTime.trim().substring(0, 5);
  const cleanTol = Math.max(0, parseInt(lateToleranceMinutes) || 15);

  try {
    if (applyToAllThree) {
      // 3 Karyawan Khusus (Petugas Lapangan) sesuai AGENTS.md
      const targetEmails = ['aslamfaisal10okt@gmail.com', 'abangelsamsi@gmail.com', 'mtakdir46@gmail.com'];
      const targetNips = ['FRP 07065', 'FR.07.066', 'FRP.07.046'];
      const targetUuids = [
        'ebf10b16-ab2f-4b53-ab22-b3ffc00694db',
        '2ce41a19-0c65-45d3-913e-a68a02203fe2',
        '0a49f92e-5733-4b72-947c-7361f9490632'
      ];

      await pool.query(
        `UPDATE hrm_profiles 
         SET custom_start_time = $1, custom_end_time = $2, late_tolerance_minutes = $3, updated_at = NOW()
         WHERE id = ANY($4::uuid[])
            OR LOWER(email) = ANY($5::text[])
            OR TRIM(nip) = ANY($6::text[])
            OR is_field_sentinel_enabled = true;`,
        [cleanStart, cleanEnd, cleanTol, targetUuids, targetEmails, targetNips]
      );

      // Simpan juga di hrm_system_settings
      await pool.query(
        `INSERT INTO hrm_system_settings (key, value, updated_at) 
         VALUES ('field_officer_start_time', $1, NOW()), ('field_officer_end_time', $2, NOW()), ('field_officer_late_tolerance', $3, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();`,
        [cleanStart, cleanEnd, String(cleanTol)]
      );

      return res.json({
        success: true,
        message: `Jam kerja berhasil disetel (${cleanStart} - ${cleanEnd} WITA, Toleransi: ${cleanTol} menit) untuk seluruh 3 Petugas Lapangan Khusus.`,
        data: { startTime: cleanStart, endTime: cleanEnd, lateToleranceMinutes: cleanTol, appliedCount: 3 }
      });
    }

    if (!userId) {
      return res.status(400).json({ success: false, error: 'User ID wajib disertakan jika tidak diterapkan ke semua' });
    }

    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }

    await pool.query(
      `UPDATE hrm_profiles 
       SET custom_start_time = $1, custom_end_time = $2, late_tolerance_minutes = $3, updated_at = NOW()
       WHERE id = $4;`,
      [cleanStart, cleanEnd, cleanTol, validUserId]
    );

    res.json({
      success: true,
      message: `Jam kerja khusus berhasil disetel (${cleanStart} - ${cleanEnd} WITA, Toleransi: ${cleanTol} menit).`,
      data: { userId: validUserId, startTime: cleanStart, endTime: cleanEnd, lateToleranceMinutes: cleanTol }
    });
  } catch (err) {
    console.error('Set work hours error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5. Fetch patrol check history
app.get('/api/field-sentinel/patrol-checks', async (req, res) => {
  const { userId, limit } = req.query;
  try {
    let query = `SELECT * FROM hrm_field_patrol_checks`;
    const params = [];
    if (userId) {
      params.push(userId);
      query += ` WHERE user_id = $1`;
    }
    query += ` ORDER BY created_at DESC LIMIT ${limit ? parseInt(limit) : 50}`;
    const result = await pool.query(query, params);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 6. Pimpinan / Superadmin sends urgent spot-check instruction
app.post('/api/field-sentinel/request-spot-check', async (req, res) => {
  const { userId, instructionNotes } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'userId wajib diisi' });
  }
  try {
    const uRes = await pool.query('SELECT id, full_name, nip, phone FROM hrm_profiles WHERE id::text = $1 OR nip = $1 LIMIT 1', [userId]);
    if (uRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }
    const target = uRes.rows[0];

    const noteText = instructionNotes || 'Pimpinan meminta Anda segera melakukan verifikasi scan wajah di pos tugas.';

    // 1. Mark in database: spot_check_requested = true
    await pool.query(
      `UPDATE hrm_profiles 
       SET spot_check_requested = true, 
           spot_check_requested_at = NOW(), 
           spot_check_notes = $1 
       WHERE id = $2;`,
      [noteText, target.id]
    );

    // 2. Dispatch High Priority Emergency WhatsApp to the employee's phone
    if (target.phone) {
      const waNotice = 
`🚨 *INSTRUKSI KHUSUS PIMPINAN PT. FAWWAZ RESKI PERWIRA*

Halo *${target.full_name}* (${target.nip || 'FRP-FIELD'}),
Pimpinan menginstruksikan Anda untuk *SEGERA LAPOR WAJAH & POSISI* di titik lokasi tugas Anda saat ini.

⚠️ Mohon buka aplikasi presensi dan ambil foto verifikasi wajah dalam batas waktu 5 menit:
👉 https://fawwazreskiperwira.com

_Sistem memantau koordinat GPS live dan menyematkan bukti forensik otomatis._`;

      sendWhatsAppAlert({ phone: target.phone, message: waNotice });
    }

    // 3. Broadcast in-app WebSocket notification
    broadcastNotification({
      targetUserId: target.id,
      title: '🚨 Instruksi Pimpinan: Konfirmasi Posisi Wajah',
      message: noteText,
      type: 'spot_check_request',
      data: {
        requestedAt: new Date().toISOString(),
        requireWatermark: true,
      }
    });

    res.json({
      success: true,
      message: `Instruksi verifikasi wajah telah dikirimkan ke HP ${target.full_name} (${target.nip}).`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Check if employee has pending spot check request
app.get('/api/field-sentinel/spot-check-status/:userId', async (req, res) => {
  const { userId } = req.params;
  try {
    const q = await pool.query(
      `SELECT spot_check_requested, spot_check_requested_at, spot_check_notes 
       FROM hrm_profiles WHERE id::text = $1 OR nip = $1 LIMIT 1`,
      [userId]
    );
    if (q.rows.length === 0) return res.json({ success: true, requested: false });
    const r = q.rows[0];
    res.json({
      success: true,
      requested: r.spot_check_requested === true,
      requestedAt: r.spot_check_requested_at,
      notes: r.spot_check_notes
    });
  } catch (err) {
    res.status(500).json({ success: false, requested: false, error: err.message });
  }
});

app.post('/api/biometric/reset-device', async (req, res) => {
  const { userId } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'userId wajib diisi' });
  }

  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }
    await pool.query(
      `UPDATE hrm_profiles SET device_id = NULL, device_model = NULL, is_device_bound = false, device_bound_at = NULL, updated_at = NOW() WHERE id = $1`,
      [validUserId]
    );

    res.json({ success: true, message: 'Kunci perangkat berhasil di-reset. Karyawan dapat login dan clock-in dari perangkat baru.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/apk/latest-info', (req, res) => {
  res.json({
    version: '1.0.0+1',
    apkName: 'hrm_attendance_app.apk',
    downloadUrl: '/downloads/hrm_attendance_app.apk',
    releaseNotes: 'HRM Mobile APK Resmi - On-Device Face Recognition, GPS Geofencing, & Shift Swaps'
  });
});

// ─── 13. PAYROLL & SLIP GAJI RESMI PT. FAWWAZ RESKI PERWIRA ───────────────────
app.get('/api/payroll/settings', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM hrm_payroll_settings LIMIT 1');
    if (result.rows.length === 0) {
      return res.json({
        success: true,
        data: {
          salaryCalculationDay: 25,
          paymentDay: 1,
          workingDaysPerMonth: 22,
          lateDeductionPerMinute: 1000,
          absenceDeductionPerDay: 155000,
          defaultTaxRate: 0,
          bpjsKesehatanEmployee: 1,
          bpjsKesehatanEmployer: 4,
          bpjsKetenagakerjaanEmployee: 3,
          bpjsKetenagakerjaanEmployer: 3.7,
          includeOvertimeInPayroll: true,
          isLateDeductionEnabled: false,
          currency: 'IDR'
        }
      });
    }
    const r = result.rows[0];
    res.json({
      success: true,
      data: {
        id: r.id,
        salaryCalculationDay: r.cutoff_date || r.salary_calculation_day || 25,
        paymentDay: r.payment_date || r.payment_day || 1,
        workingDaysPerMonth: 22,
        lateDeductionPerMinute: parseFloat(r.late_deduction_per_minute || 1000),
        absenceDeductionPerDay: parseFloat(r.absence_deduction_per_day || 155000),
        defaultTaxRate: parseFloat(r.default_tax_rate || 5),
        bpjsKesehatanEmployee: parseFloat(r.bpjs_kesehatan_employee || 1),
        bpjsKesehatanEmployer: parseFloat(r.bpjs_kesehatan_employer || 4),
        bpjsKetenagakerjaanEmployee: parseFloat(r.bpjs_ketenagakerjaan_employee || 3),
        bpjsKetenagakerjaanEmployer: parseFloat(r.bpjs_ketenagakerjaan_employer || 5.7),
        includeOvertimeInPayroll: true,
        isLateDeductionEnabled: r.is_late_deduction_enabled === true,
        currency: 'IDR'
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/payroll/settings', async (req, res) => {
  const settings = req.body;
  try {
    const isLateDeduction = settings.isLateDeductionEnabled === true;
    await pool.query(`
      UPDATE hrm_payroll_settings SET
        cutoff_date = COALESCE($1, cutoff_date),
        payment_date = COALESCE($2, payment_date),
        late_deduction_per_minute = COALESCE($3, late_deduction_per_minute),
        absence_deduction_per_day = COALESCE($4, absence_deduction_per_day),
        default_tax_rate = COALESCE($5, default_tax_rate),
        bpjs_kesehatan_employee = COALESCE($6, bpjs_kesehatan_employee),
        bpjs_kesehatan_employer = COALESCE($7, bpjs_kesehatan_employer),
        bpjs_ketenagakerjaan_employee = COALESCE($8, bpjs_ketenagakerjaan_employee),
        bpjs_ketenagakerjaan_employer = COALESCE($9, bpjs_ketenagakerjaan_employer),
        is_late_deduction_enabled = $10,
        updated_at = NOW()
    `, [
      settings.salaryCalculationDay,
      settings.paymentDay,
      settings.lateDeductionPerMinute,
      settings.absenceDeductionPerDay,
      settings.defaultTaxRate,
      settings.bpjsKesehatanEmployee,
      settings.bpjsKesehatanEmployer,
      settings.bpjsKetenagakerjaanEmployee,
      settings.bpjsKetenagakerjaanEmployer,
      isLateDeduction
    ]);
    res.json({ success: true, message: 'Pengaturan payroll berhasil disimpan' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/payroll/periods', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT p.*,
        COUNT(s.id) as actual_slip_count,
        CASE WHEN COUNT(s.id) > 0 AND COALESCE((
          SELECT MAX(a.updated_at) FROM hrm_attendances a
          WHERE EXTRACT(YEAR FROM a.attendance_date) = p.year
            AND EXTRACT(MONTH FROM a.attendance_date) = p.month
        ), 'epoch'::timestamptz) > COALESCE(MAX(s.updated_at), 'epoch'::timestamptz)
        THEN true ELSE false END AS needs_regeneration
      FROM hrm_payroll_periods p
      LEFT JOIN hrm_payroll_slips s ON s.period_id = p.id
      GROUP BY p.id
      ORDER BY p.year DESC, p.month DESC
    `);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/payroll/slips', async (req, res) => {
  const { periodId, userId, search } = req.query;
  try {
    let query = `
      SELECT 
        s.*,
        p.full_name as employee_name,
        p.nip as employee_nip,
        p.email as employee_email,
        p.division_id as division_id,
        COALESCE(p.operational_group, 'SHIPMENT') as operational_group,
        d.name as division_name,
        COALESCE(sp.bank_name, 'Bank Mandiri') as bank_name,
        COALESCE(sp.bank_account_number, '-') as bank_account_number,
        COALESCE(sp.bank_account_holder, p.full_name) as bank_account_holder
      FROM hrm_payroll_slips s
      JOIN hrm_profiles p ON s.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
      WHERE 1=1
        AND UPPER(REPLACE(REPLACE(p.nip, ' ', ''), '.', '')) LIKE 'FR%'
    `;
    const params = [];

    if (periodId) {
      params.push(periodId);
      query += ` AND s.period_id = $${params.length}`;
    }
    if (userId) {
      params.push(userId);
      query += ` AND (s.user_id::text = $${params.length} OR p.email = $${params.length} OR p.nip = $${params.length})`;
    }
    if (search) {
      params.push(`%${search}%`);
      query += ` AND (p.full_name ILIKE $${params.length} OR p.nip ILIKE $${params.length})`;
    }

    query += ` ORDER BY s.created_at DESC, p.full_name ASC`;
    const result = await pool.query(query, params);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/payroll/my-slip', async (req, res) => {
  const { userId, periodId } = req.query;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'Parameter userId wajib disertakan' });
  }

  try {
    let query = `
      SELECT 
        s.*,
        p.full_name as employee_name,
        p.nip as employee_nip,
        p.email as employee_email,
        p.placement_location,
        COALESCE(sp.employee_sequence_no, p.employee_sequence_no, 0) as employee_sequence_no,
        COALESCE(sp.severance_scheme, 'tabungan') as severance_scheme,
        COALESCE(sp.saved_severance_balance, 0) as saved_severance_balance,
        r.name as role_name,
        d.name as division_name,
        COALESCE(sp.bank_name, 'Bank Central Asia (BCA)') as bank_name,
        COALESCE(sp.bank_account_number, '-') as bank_account_number,
        COALESCE(sp.bank_account_holder, p.full_name) as bank_account_holder
      FROM hrm_payroll_slips s
      JOIN hrm_profiles p ON s.user_id = p.id
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
      WHERE (s.user_id::text = $1 OR LOWER(p.email) = LOWER($1) OR p.nip = $1)
    `;
    const params = [userId];

    if (periodId) {
      params.push(periodId);
      query += ` AND s.period_id = $2`;
    }

    query += ` ORDER BY s.created_at DESC LIMIT 1`;

    let result = await pool.query(query, params);
    let row;

    if (result.rows.length > 0) {
      row = result.rows[0];
      // Kebijakan PT. FAWWAZ RESKI PERWIRA:
      // Slip gaji HANYA muncul di PWA karyawan jika diaktifkan disisi Superadmin (published_to_employee = true)
      // atau jika karyawan yang bersangkutan memintanya (requested_by_employee = true) dan telah disetujui.
      if (!row.published_to_employee) {
        return res.json({
          success: false,
          isLocked: true,
          hasRequested: Boolean(row.requested_by_employee),
          requestStatus: row.request_status || 'none',
          requestReason: row.request_reason || null,
          requestedAt: row.requested_at || null,
          periodLabel: row.period_label,
          slipId: row.id,
          message: row.requested_by_employee
            ? 'Permintaan slip gaji Anda telah diajukan dan sedang menunggu persetujuan Superadmin.'
            : 'Slip gaji periode ini belum diaktifkan oleh Superadmin atau belum diajukan permohonan.'
        });
      }
    } else {
      return res.json({
        success: false,
        isLocked: true,
        hasRequested: false,
        message: 'Belum ada dokumen slip gaji resmi untuk akun Anda.'
      });
    }

    // Dynamic month calculation
    const INDO_MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
    let activeMonth = INDO_MONTHS[new Date().getMonth()];
    if (row.period_label) {
      for (const m of INDO_MONTHS) {
        if (row.period_label.toLowerCase().includes(m.toLowerCase())) {
          activeMonth = m;
          break;
        }
      }
    }
    const dynamicPesangonLabel = `Pesangon ${activeMonth}`;

    // Dual severance scheme determination
    const seqNo = Number(row.employee_sequence_no || 0);
    const severanceScheme = row.severance_scheme || (seqNo > 0 && seqNo <= 33 ? 'tabungan' : 'cash_with_salary');
    const rawPesangon = Number(row.pesangon_amount || 0);

    let pesangonAmount = 0;
    let savedPesangonAmount = 0;
    let isSeveranceSaved = false;

    if (severanceScheme === 'tabungan' || (seqNo > 0 && seqNo <= 33)) {
      pesangonAmount = 0;
      savedPesangonAmount = rawPesangon;
      isSeveranceSaved = true;
    } else {
      pesangonAmount = rawPesangon;
      savedPesangonAmount = 0;
      isSeveranceSaved = false;
    }

    const upah = Number(row.base_salary || 4045050);
    const lembur = Number(row.total_overtime_pay || 0);
    const calculatedGross = Number(row.gross_income || (upah + lembur + pesangonAmount));

    let bpjsTk = Number(row.bpjs_ketenagakerjaan_deduction || 0);
    let bpjsKes = Number(row.bpjs_kesehatan_deduction || 0);
    const bpjsKesKeluarga = Number(row.bpjs_kesehatan_keluarga_deduction || 0);
    const arrearsAbsenceDeduction = Number(row.arrears_absence_deduction || 0);
    const arrearsAbsenceDays = Number(row.arrears_absence_days || 0);
    if (!bpjsTk || bpjsTk === 121351) bpjsTk = Math.round(upah * 0.03);
    if (!bpjsKes || bpjsKes === 40450) bpjsKes = Math.round(upah * 0.01);

    const alpaAmount = Number(row.absence_deduction || 0);
    const lateAmount = Number(row.late_deduction || 0);
    const panjarAmount = Number(row.panjar_deduction || 0);
    const totalDeductions = row.total_deductions !== undefined && row.total_deductions !== null
      ? Number(row.total_deductions)
      : (bpjsTk + bpjsKes + bpjsKesKeluarga + alpaAmount + lateAmount + arrearsAbsenceDeduction + panjarAmount);
    const netSalary = row.net_salary !== undefined && row.net_salary !== null
      ? Number(row.net_salary)
      : (calculatedGross - totalDeductions);

    // Structured format matching the official template + Flutter mobile SalarySlipModal
    const formattedSlip = {
      id: row.id,
      period: row.period_label || 'September 2026',
      printedDate: row.printed_date ? new Date(row.printed_date).toLocaleDateString('id-ID', { day: '2-digit', month: 'long', year: 'numeric' }) : new Date().toLocaleDateString('id-ID'),
      status: (row.status || 'paid').toUpperCase(),
      employee: {
        id: row.user_id,
        name: row.employee_name,
        nip: row.employee_nip,
        sequenceNo: seqNo,
        severanceScheme: severanceScheme,
        savedSeveranceBalance: Number(row.saved_severance_balance || 0),
        placementLocation: row.placement_location || '-',
        division: row.division_name || 'Umum',
        role: row.role_name || 'karyawan',
        bankName: row.bank_name || 'Bank Central Asia (BCA)',
        bankAccount: row.bank_account_number || '-'
      },
      // PENDAPATAN
      upah: upah,
      lembur: lembur,
      pesangonLabel: dynamicPesangonLabel,
      pesangonAmount: pesangonAmount,
      savedPesangonAmount: savedPesangonAmount,
      isSeveranceSaved: isSeveranceSaved,
      grossEarnings: calculatedGross,
      earnings: [
        { label: 'Upah', amount: upah },
        { label: 'Lembur', amount: lembur },
        { label: dynamicPesangonLabel, amount: pesangonAmount }
      ],
      // POTONGAN
      bpjsTkLabel: 'BPJS Ketenagakerjaan 3%',
      bpjsTkAmount: bpjsTk,
      bpjsKesLabel: 'BPJS Kesehatan 1%',
      bpjsKesAmount: bpjsKes,
      bpjsKesKeluargaLabel: 'BPJS Kesehatan Keluarga',
      bpjsKesKeluargaAmount: bpjsKesKeluarga,
      arrearsAbsenceDeduction: arrearsAbsenceDeduction,
      arrearsAbsenceDays: arrearsAbsenceDays,
      alpaDays: Number(row.alpa_days || 0),
      alpaRate: Number(row.alpa_rate || 0),
      alpaAmount: alpaAmount,
      panjarAmount: panjarAmount,
      totalDeductions: totalDeductions,
      deductions: [
        { label: 'BPJS Ketenagakerjaan 3%', amount: bpjsTk },
        { label: 'BPJS Kesehatan 1%', amount: bpjsKes },
        ...(bpjsKesKeluarga > 0 ? [{ label: 'BPJS Kesehatan Keluarga', amount: bpjsKesKeluarga }] : []),
        ...(arrearsAbsenceDeduction > 0 ? [{ label: `Mangkir (${arrearsAbsenceDays} Hari)`, amount: arrearsAbsenceDeduction }] : []),
        ...(alpaAmount > 0 ? [{ label: `Mangkir (${row.alpa_days || 0} Hari)`, amount: alpaAmount }] : []),
        ...(panjarAmount > 0 ? [{ label: 'Panjar', amount: panjarAmount }] : [])
      ],
      // HASIL
      netSalary: netSalary,
      notes: row.notes || 'Slip gaji resmi PT. FAWWAZ RESKI PERWIRA'
    };

    res.json({
      success: true,
      slip: formattedSlip,
      raw: row
    });
  } catch (err) {
    console.error('Error fetching salary slip:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/payroll/slips/:id/status', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  try {
    const result = await pool.query(
      `UPDATE hrm_payroll_slips SET status = $1, paid_at = CASE WHEN $1 = 'paid' THEN NOW() ELSE paid_at END, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [status, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Slip gaji tidak ditemukan' });
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/payroll/slips/:id/bpjs-keluarga', async (req, res) => {
  const { id } = req.params;
  const amount = Math.max(0, Math.round(Number(req.body?.amount || 0)));
  try {
    const existingRes = await pool.query('SELECT * FROM hrm_payroll_slips WHERE id = $1 LIMIT 1', [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Slip gaji tidak ditemukan' });
    }
    const slip = existingRes.rows[0];
    const baseDed =
      Number(slip.bpjs_kesehatan_deduction || 0) +
      Number(slip.bpjs_ketenagakerjaan_deduction || 0) +
      Number(slip.absence_deduction || 0) +
      Number(slip.late_deduction || 0) +
      Number(slip.arrears_absence_deduction || 0) +
      Number(slip.panjar_deduction || 0);
    const totalDeductions = baseDed + amount;
    const grossIncome = Number(slip.gross_income || 0);
    const netSalary = Math.max(0, grossIncome - totalDeductions);

    const updatedRes = await pool.query(
      `UPDATE hrm_payroll_slips
       SET bpjs_kesehatan_keluarga_deduction = $1,
           total_deductions = $2,
           net_salary = $3,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *;`,
      [amount, totalDeductions, netSalary, id]
    );

    if (slip.period_id) {
      await pool.query(
        `UPDATE hrm_payroll_periods
         SET total_deductions = COALESCE((SELECT SUM(total_deductions) FROM hrm_payroll_slips WHERE period_id = $1), 0),
             total_net = COALESCE((SELECT SUM(net_salary) FROM hrm_payroll_slips WHERE period_id = $1), 0),
             updated_at = NOW()
         WHERE id = $1;`,
        [slip.period_id]
      );
    }

    res.json({ success: true, data: updatedRes.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Kontrol Akses PWA Karyawan (Aturan PT FRP) ─────────────────────────
app.put('/api/payroll/slips/:id/publish', async (req, res) => {
  const { id } = req.params;
  const { published } = req.body;
  try {
    const isPub = Boolean(published);
    const result = await pool.query(
      `UPDATE hrm_payroll_slips 
       SET published_to_employee = $1, 
           status = CASE WHEN $1 = true AND status = 'draft' THEN 'paid' ELSE status END,
           paid_at = CASE WHEN $1 = true THEN COALESCE(paid_at, NOW()) ELSE paid_at END,
           request_status = CASE WHEN $1 = true AND requested_by_employee = true THEN 'approved' ELSE request_status END,
           updated_at = NOW() 
       WHERE id = $2 RETURNING *`,
      [isPub, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Slip gaji tidak ditemukan' });
    }
    res.json({ success: true, data: result.rows[0], message: isPub ? 'Slip gaji diaktifkan di PWA' : 'Slip gaji dikunci dari PWA' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/payroll/slips/bulk-publish', async (req, res) => {
  const { periodId, published } = req.body;
  try {
    const isPub = Boolean(published);
    const result = await pool.query(
      `UPDATE hrm_payroll_slips 
       SET published_to_employee = $1, 
           status = CASE WHEN $1 = true AND status = 'draft' THEN 'paid' ELSE status END,
           paid_at = CASE WHEN $1 = true THEN COALESCE(paid_at, NOW()) ELSE paid_at END,
           request_status = CASE WHEN $1 = true AND requested_by_employee = true THEN 'approved' ELSE request_status END,
           updated_at = NOW() 
       WHERE period_id = $2 RETURNING id`,
      [isPub, periodId]
    );
    if (isPub && periodId) {
      await pool.query(
        `UPDATE hrm_payroll_periods SET status = 'paid', paid_at = COALESCE(paid_at, NOW()), updated_at = NOW() WHERE id = $1`,
        [periodId]
      );
    }
    res.json({ success: true, count: result.rowCount, message: `${result.rowCount} slip berhasil ${isPub ? 'diaktifkan ke' : 'dikunci dari'} PWA` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/payroll/request-slip', async (req, res) => {
  const { userId, periodId, reason } = req.body;
  try {
    let query = `
      UPDATE hrm_payroll_slips 
      SET requested_by_employee = true,
          request_reason = $1,
          requested_at = NOW(),
          request_status = 'pending',
          updated_at = NOW()
      WHERE (user_id::text = $2 OR user_id IN (SELECT id FROM hrm_profiles WHERE id::text = $2 OR nip = $2 OR LOWER(email) = LOWER($2)))
    `;
    const params = [reason || 'Permohonan slip gaji karyawan', userId];
    if (periodId) {
      params.push(periodId);
      query += ` AND period_id = $3`;
    }
    query += ` RETURNING *`;
    const result = await pool.query(query, params);
    res.json({
      success: true,
      data: result.rows[0] || null,
      message: 'Permintaan slip gaji berhasil dikirim ke Superadmin'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Laporan Khusus Perhitungan Gaji Petugas Lapangan (Oktober 2026) ────────
// Khusus untuk 3 Karyawan Lapangan: Muh Aslam Faisal, TAKDIR, LA UNGA SAMSI, S.K.M
// Ketentuan:
// - Rate: Rp 140.000 / hari
// - Libur: Sabtu & Minggu (22 hari kerja di Oktober 2026)
// - Potongan keterlambatan: Rp 1.000 / menit berlaku mulai 3 Oktober 2026 (1-2 Okt bebas denda)
// - Cuti & Sakit: Dihitung sebagai hari kerja sah dibayar penuh (bukan mangkir)
app.get('/api/payroll/special-field-report/october-2026', async (req, res) => {
  try {
    const specialIds = [
      'ebf10b16-ab2f-4b53-ab22-b3ffc00694db', // Muh Aslam Faisal
      '0a49f92e-5733-4b72-947c-7361f9490632', // TAKDIR
      '2ce41a19-0c65-45d3-913e-a68a02203fe2'  // LA UNGA SAMSI
    ];

    const empsQuery = `
      SELECT p.id, p.nip, p.full_name, p.email, p.role_name, p.job_title, p.division_name,
             sp.bank_name, sp.bank_account_number, sp.bank_account_holder
      FROM hrm_profiles p
      LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
      WHERE p.id = ANY($1::uuid[])
         OR LOWER(p.email) IN ('aslamfaisal10okt@gmail.com', 'mtakdir46@gmail.com', 'abangelsamsi@gmail.com')
         OR (
            LOWER(p.full_name) ILIKE '%aslam faisal%'
            OR LOWER(p.full_name) = 'takdir'
            OR LOWER(p.full_name) ILIKE '%unga samsi%'
         )
      ORDER BY 
        CASE 
          WHEN LOWER(p.full_name) ILIKE '%aslam%' THEN 1
          WHEN LOWER(p.full_name) ILIKE '%takdir%' THEN 2
          ELSE 3
        END
    `;
    const empsRes = await pool.query(empsQuery, [specialIds]);
    const employees = empsRes.rows;

    const empIds = employees.map(e => e.id);

    const attsQuery = `
      SELECT a.id, a.user_id, a.attendance_date, a.status, a.clock_in, a.clock_out,
             a.late_minutes, a.early_leaving_minutes, a.notes, a.shift_name
      FROM hrm_attendances a
      WHERE a.user_id = ANY($1::uuid[])
        AND a.attendance_date >= '2026-10-01' AND a.attendance_date <= '2026-10-31'
      ORDER BY a.attendance_date ASC
    `;
    const attsRes = await pool.query(attsQuery, [empIds]);
    const attendances = attsRes.rows;

    const DAILY_RATE = 140000;
    const LATE_RATE_PER_MINUTE = 1000;
    const LATE_EFFECTIVE_DATE = '2026-10-03';

    let grandGross = 0;
    let grandLateDeduction = 0;
    let grandNet = 0;
    let grandPaidDays = 0;

    const reportData = employees.map(emp => {
      const userAtts = attendances.filter(a => a.user_id === emp.id);

      let hadirCount = 0;
      let terlambatCount = 0;
      let cutiCount = 0;
      let sakitCount = 0;
      let mangkirCount = 0;
      let exemptLateMinutes = 0;
      let billableLateMinutes = 0;

      const dailyDetails = [];

      for (let day = 1; day <= 31; day++) {
        const dayStr = String(day).padStart(2, '0');
        const dateStr = `2026-10-${dayStr}`;
        const dateObj = new Date(`${dateStr}T12:00:00Z`);
        const dayOfWeek = dateObj.getUTCDay(); // 0 is Sun, 6 is Sat
        const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

        const att = userAtts.find(a => a.attendance_date === dateStr);

        let status = isWeekend ? 'libur' : 'mangkir';
        let clockIn = null;
        let clockOut = null;
        let lateMinutes = 0;
        let notes = '';
        const isExemptDate = dateStr < LATE_EFFECTIVE_DATE;
        let lateDeduction = 0;
        let dailyPay = 0;

        if (att) {
          status = att.status;
          clockIn = att.clock_in;
          clockOut = att.clock_out;
          lateMinutes = parseInt(att.late_minutes || 0, 10);
          notes = att.notes || '';
        }

        if (isWeekend) {
          status = 'libur';
          dailyPay = 0;
          lateDeduction = 0;
        } else {
          if (status === 'hadir') {
            hadirCount++;
            dailyPay = DAILY_RATE;
          } else if (status === 'terlambat') {
            terlambatCount++;
            dailyPay = DAILY_RATE;
            if (isExemptDate) {
              exemptLateMinutes += lateMinutes;
              lateDeduction = 0;
            } else {
              billableLateMinutes += lateMinutes;
              lateDeduction = lateMinutes * LATE_RATE_PER_MINUTE;
            }
          } else if (status === 'cuti') {
            cutiCount++;
            dailyPay = DAILY_RATE; // Cuti tidak termasuk mangkir
          } else if (status === 'sakit') {
            sakitCount++;
            dailyPay = DAILY_RATE; // Sakit tidak termasuk mangkir
          } else {
            mangkirCount++;
            dailyPay = 0;
          }
        }

        dailyDetails.push({
          date: dateStr,
          dayNumber: day,
          dayOfWeek,
          isWeekend,
          status,
          clockIn,
          clockOut,
          lateMinutes,
          isExemptDate,
          lateDeductionRate: isExemptDate || isWeekend ? 0 : LATE_RATE_PER_MINUTE,
          dailyPay,
          lateDeduction,
          dailyNet: Math.max(0, dailyPay - lateDeduction),
          notes
        });
      }

      const paidDays = hadirCount + terlambatCount + cutiCount + sakitCount;
      const grossSalary = paidDays * DAILY_RATE;
      const totalLateDeduction = billableLateMinutes * LATE_RATE_PER_MINUTE;
      const netSalary = Math.max(0, grossSalary - totalLateDeduction);

      grandGross += grossSalary;
      grandLateDeduction += totalLateDeduction;
      grandNet += netSalary;
      grandPaidDays += paidDays;

      return {
        employee: {
          id: emp.id,
          nip: emp.nip,
          fullName: emp.full_name,
          email: emp.email,
          roleName: emp.role_name,
          jobTitle: emp.job_title || 'Petugas Lapangan',
          divisionName: emp.division_name || 'Operasional Lapangan',
          bankName: emp.bank_name || 'Bank Mandiri',
          bankAccount: emp.bank_account_number || '-',
          bankAccountHolder: emp.bank_account_holder || emp.full_name
        },
        summary: {
          totalDaysInMonth: 31,
          totalWorkdays: 22,
          weekendDays: 9,
          hadirCount,
          terlambatCount,
          cutiCount,
          sakitCount,
          mangkirCount,
          paidDays,
          dailyRate: DAILY_RATE,
          grossSalary,
          exemptLateMinutes,
          billableLateMinutes,
          totalLateMinutes: exemptLateMinutes + billableLateMinutes,
          lateDeductionRate: LATE_RATE_PER_MINUTE,
          totalLateDeduction,
          netSalary
        },
        dailyDetails
      };
    });

    res.json({
      success: true,
      data: {
        period: {
          month: 10,
          year: 2026,
          label: 'Oktober 2026',
          startDate: '2026-10-01',
          endDate: '2026-10-31',
          totalCalendarDays: 31,
          totalWorkdays: 22,
          weekendDays: 9
        },
        rules: {
          dailyRate: DAILY_RATE,
          weekendPolicy: 'Libur Sabtu dan Minggu (9 Hari Libur)',
          lateDeductionRate: LATE_RATE_PER_MINUTE,
          lateEffectiveDate: LATE_EFFECTIVE_DATE,
          lateExemptNote: 'Keterlambatan tanggal 1-2 Oktober 2026 dibebaskan dari potongan denda.',
          leaveAndSickPolicy: 'Cuti dan Sakit sah TIDAK TERMASUK MANGKIR dan tetap dibayarkan penuh Rp 140.000/hari.'
        },
        grandTotal: {
          totalOfficers: employees.length,
          grandPaidDays,
          grandGross,
          grandLateDeduction,
          grandNet
        },
        employees: reportData
      }
    });
  } catch (err) {
    console.error('[SpecialFieldReport] Error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/attendances/clock-out', async (req, res) => {
  let {
    userId,
    date,
    time,
    photo,
    latitude,
    longitude,
    earlyLeavingMinutes,
    workDurationMinutes,
    biometricScore,
    biometricMatch,
    geofenceDistance,
    geofenceValid,
    isMockLocation,
    securityFlags,
  } = req.body;
  try {
    let serverDistance = geofenceDistance;
    let isServerGeofenceValid = geofenceValid !== false;

    // Ambil info profil karyawan
    let validUserId = userId;
    let userProfile = null;
    const userRes = await pool.query(
      `SELECT id, full_name, email, nip, division_id, shift_id, custom_start_time, custom_end_time, allowed_posts, allow_ogs_clock_out 
       FROM hrm_profiles 
       WHERE id::text = $1 OR nip = $1 OR LOWER(email) = LOWER($1) 
       LIMIT 1`,
      [userId]
    );
    if (userRes.rows.length > 0) {
      userProfile = userRes.rows[0];
      validUserId = userProfile.id;
      userId = validUserId;
    }

    const isExempt = isExemptFieldOfficer(userProfile);

    // Cek apakah clock-out berada dalam konteks Simulasi Sosialisasi (DIV-SIM)
    let isSimulationSession = false;
    let simDivision = null;
    try {
      const simDivRes = await pool.query(`SELECT * FROM hrm_divisions WHERE code = 'DIV-SIM' AND is_active = true LIMIT 1`);
      if (simDivRes.rows.length > 0) {
        simDivision = simDivRes.rows[0];
        const isUserInSimDiv = userProfile && (userProfile.division_id === simDivision.id || userProfile.division_code === 'DIV-SIM');
        const isExplicitSim = req.body.isSimulation === true || req.body.isSimulation === 'true';
        if (isUserInSimDiv || isExplicitSim) {
          isSimulationSession = true;
        }
      }
    } catch (simErr) {
      console.warn('[SimulationClockOut] Warning:', simErr.message);
    }

    // Validasi Jam Pulang Shift Karyawan: Lewati jika dalam sesi simulasi
    if (userProfile && !isSimulationSession) {
      const leaveRes = await pool.query(
        `SELECT id FROM hrm_leave_requests WHERE user_id = $1 AND leave_type IN ('emergency_leave', 'izin_darurat') AND status = 'approved' AND $2 BETWEEN start_date AND end_date LIMIT 1`,
        [userId, date]
      );
      const attRes = await pool.query(
        `SELECT clock_in, is_early_leave, early_leave_approved, is_remote_unlocked FROM hrm_attendances 
         WHERE user_id = $1 AND (attendance_date = $2 OR attendance_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date - INTERVAL '1 day')
           AND clock_out IS NULL
         ORDER BY created_at DESC LIMIT 1`,
        [userId, date]
      );

      const isEmergencyPermitted = (leaveRes.rows.length > 0) ||
        (attRes.rows.length > 0 && (attRes.rows[0].is_early_leave || attRes.rows[0].early_leave_approved || attRes.rows[0].is_remote_unlocked));

      if (!isEmergencyPermitted) {
        let shiftStartTime = '07:30';
        let shiftEndTime = '16:30';
        let isCrossDay = false;

        // Prioritas 1: Ambil jam shift resmi dari rekaman presensi masuk aktif yang sedang ditutup (Shift 1, 2, 3, atau Day)
        const openAttForShift = await pool.query(
          `SELECT a.id, a.shift_id, a.shift_name, a.clock_in, a.attendance_date,
                  TO_CHAR(a.attendance_date, 'YYYY-MM-DD') as attendance_date_str,
                  s.start_time, s.end_time, s.is_cross_day
           FROM hrm_attendances a
           LEFT JOIN hrm_shifts s ON a.shift_id = s.id
           WHERE a.user_id = $1 AND (a.attendance_date = $2 OR a.attendance_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date - INTERVAL '1 day')
             AND a.clock_out IS NULL
           ORDER BY a.created_at DESC
           LIMIT 1`,
          [validUserId, date]
        ).catch(() => ({ rows: [] }));

        let shiftDetectedFromAtt = false;
        if (openAttForShift.rows.length > 0) {
          const row = openAttForShift.rows[0];
          // 1.1 Ekstraksi langsung dari nama shift (misal: "Shift III (22:30 - 07:30 WITA)")
          const timeMatch = (row.shift_name || '').match(/(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})/);
          if (timeMatch) {
            shiftStartTime = timeMatch[1];
            shiftEndTime = timeMatch[2];
            isCrossDay = shiftStartTime > shiftEndTime;
            shiftDetectedFromAtt = true;
          } else if ((row.shift_name || '').toLowerCase().includes('shift iii') || (row.shift_name || '').toLowerCase().includes('shift 3')) {
            shiftStartTime = '22:30';
            shiftEndTime = '07:30';
            isCrossDay = true;
            shiftDetectedFromAtt = true;
          } else if ((row.shift_name || '').toLowerCase().includes('shift ii') || (row.shift_name || '').toLowerCase().includes('shift 2')) {
            shiftStartTime = '15:30';
            shiftEndTime = '22:30';
            isCrossDay = false;
            shiftDetectedFromAtt = true;
          } else if ((row.shift_name || '').toLowerCase().includes('shift i') || (row.shift_name || '').toLowerCase().includes('shift 1')) {
            shiftStartTime = '07:30';
            shiftEndTime = '15:30';
            isCrossDay = false;
            shiftDetectedFromAtt = true;
          } else if (row.start_time && row.end_time) {
            shiftStartTime = row.start_time.substring(0, 5);
            shiftEndTime = row.end_time.substring(0, 5);
            isCrossDay = Boolean(row.is_cross_day);
            shiftDetectedFromAtt = true;
          }
        }

        if (!shiftDetectedFromAtt) {
          // Prioritas 2: Periksa Roster Jadwal Harian (hrm_employee_schedules)
          const schedRes = await pool.query(
            `SELECT es.*, s.is_cross_day as shift_is_cross_day FROM hrm_employee_schedules es
             LEFT JOIN hrm_shifts s ON es.shift_id = s.id OR s.code = es.shift_code
             WHERE es.user_id = $1 AND (es.schedule_date = $2::date OR es.schedule_date = ($2::date - INTERVAL '1 day'))
             ORDER BY es.schedule_date DESC LIMIT 1`,
            [validUserId, date]
          ).catch(() => ({ rows: [] }));

          if (schedRes.rows.length > 0 && schedRes.rows[0].start_time) {
            const es = schedRes.rows[0];
            shiftStartTime = es.start_time.substring(0, 5);
            shiftEndTime = es.end_time.substring(0, 5);
            isCrossDay = Boolean(es.is_night_shift || es.shift_is_cross_day);
          } else {
            // Prioritas 3: Fallback ke profil shift resmi
            const validProfileShiftId = (userProfile.shift_id && UUID_REGEX.test(userProfile.shift_id)) ? userProfile.shift_id : null;
            if (validProfileShiftId) {
              const shiftRes = await pool.query(
                `SELECT start_time, end_time, is_cross_day, name FROM hrm_shifts WHERE id = $1 LIMIT 1`,
                [validProfileShiftId]
              ).catch(() => ({ rows: [] }));
              if (shiftRes.rows.length > 0) {
                const sh = shiftRes.rows[0];
                shiftStartTime = sh.start_time ? sh.start_time.substring(0, 5) : '07:30';
                shiftEndTime = sh.end_time ? sh.end_time.substring(0, 5) : '16:30';
                isCrossDay = Boolean(sh.is_cross_day);
              }
            }
          }
        }

        // Khusus 3 Petugas Lapangan Khusus Pimpinan (Aslam, Samsi, Takdir): Jam pulang resmi 16:00 WITA
        if (userProfile && (userProfile.custom_end_time || isExempt)) {
          shiftEndTime = (userProfile.custom_end_time || '16:00').substring(0, 5);
          if (userProfile.custom_start_time || isExempt) {
            shiftStartTime = (userProfile.custom_start_time || '08:00').substring(0, 5);
          }
        }

        const [sH, sM] = shiftStartTime.split(':').map(Number);
        const [eH, eM] = shiftEndTime.split(':').map(Number);
        const startMins = (Number.isFinite(sH) ? sH : 7) * 60 + (Number.isFinite(sM) ? sM : 0);
        const endMins = (Number.isFinite(eH) ? eH : 16) * 60 + (Number.isFinite(eM) ? eM : 0);
        if (endMins < startMins) isCrossDay = true;

        const witaNowDate = new Date(Date.now() + 8 * 3600000);
        const currentWitaDateStr = witaNowDate.toISOString().slice(0, 10);

        let nowMins = 0;
        if (time && typeof time === 'string') {
          const [cH, cM] = time.split(':').map(Number);
          nowMins = (Number.isFinite(cH) ? cH : 0) * 60 + (Number.isFinite(cM) ? cM : 0);
        } else {
          nowMins = witaNowDate.getUTCHours() * 60 + witaNowDate.getUTCMinutes();
        }

        // Hitung selisih hari kalender antara tanggal ceklok masuk (attendance_date) dengan tanggal sekarang (WITA).
        // Mencegah bug midnight wrap-around: misal Shift II Packing Plant (16:00 - 23:59 / 24:00) yang ceklok pulang
        // di hari berikutnya pukul 00:07 WITA (dayDiff = 1 -> effectiveNowMins = 1447 >= 1440, sehingga VALID!).
        const openAttDateStr = openAttForShift.rows[0]?.attendance_date_str || null;
        let dayDiff = 0;
        if (openAttDateStr && /^\d{4}-\d{2}-\d{2}$/.test(openAttDateStr)) {
          const attUtcMs = Date.parse(`${openAttDateStr}T00:00:00Z`);
          const nowUtcMs = Date.parse(`${currentWitaDateStr}T00:00:00Z`);
          if (Number.isFinite(attUtcMs) && Number.isFinite(nowUtcMs)) {
            dayDiff = Math.round((nowUtcMs - attUtcMs) / 86400000);
          }
        }

        let isBeforeEndTime = false;
        if (openAttDateStr) {
          const effectiveNowMins = nowMins + (dayDiff * 1440);
          const effectiveEndMins = isCrossDay ? (endMins + 1440) : endMins;
          if (effectiveNowMins < effectiveEndMins) {
            isBeforeEndTime = true;
          }
        } else if (isCrossDay) {
          if (nowMins >= startMins || nowMins < endMins) {
            isBeforeEndTime = true;
          }
        } else {
          if (nowMins < endMins) {
            isBeforeEndTime = true;
          }
        }

        // Cek durasi kerja minimal 30 menit dari clock_in
        if (attRes.rows.length > 0 && attRes.rows[0].clock_in) {
          const [ciH, ciM] = attRes.rows[0].clock_in.split(':').map(Number);
          const ciTotal = (ciH || 0) * 60 + (ciM || 0);
          const elapsed = openAttDateStr && dayDiff > 0
            ? (nowMins + dayDiff * 1440) - ciTotal
            : (nowMins >= ciTotal ? nowMins - ciTotal : (nowMins + 1440) - ciTotal);
          if (elapsed < 30) {
            return res.status(403).json({
              success: false,
              error: `Presensi Pulang Ditolak: Durasi kerja minimal 30 menit setelah presensi masuk (${attRes.rows[0].clock_in.substring(0, 5)} WITA).`,
              code: 'MINIMUM_WORK_DURATION'
            });
          }
        }

        if (isBeforeEndTime) {
          return res.status(403).json({
            success: false,
            error: `Presensi Pulang Ditolak: Belum memasuki jam pulang shift Anda (${shiftEndTime} WITA). Silakan ajukan Izin Darurat jika ada keperluan mendesak.`,
            code: 'BEFORE_SHIFT_END'
          });
        }
      }
    }

    if (isSimulationSession && simDivision) {
      serverDistance = (latitude && longitude && simDivision.latitude && simDivision.longitude)
        ? Math.round(calculateHaversineMeters(parseFloat(latitude), parseFloat(longitude), parseFloat(simDivision.latitude), parseFloat(simDivision.longitude)))
        : 0;
      isServerGeofenceValid = true;
    } else if (latitude && longitude && userId) {
      const candidateLocations = [];

      // A. Bank Pos Lapangan Karyawan (hrm_field_assigned_posts)
      try {
        const fieldPosts = await pool.query(
          `SELECT post_name as name, post_code as code, latitude, longitude, radius_meters 
           FROM hrm_field_assigned_posts 
           WHERE user_id = $1 AND is_active = true 
             AND (is_relief IS NOT TRUE OR relief_until >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date)`,
          [userId]
        );
        for (const fp of fieldPosts.rows) {
          if (fp.latitude && fp.longitude) {
            candidateLocations.push({
              name: `${fp.name} [${fp.code || 'POS'}]`,
              lat: parseFloat(fp.latitude),
              lon: parseFloat(fp.longitude),
              radius: parseFloat(fp.radius_meters || 100),
            });
          }
        }
      } catch (fpErr) {
        console.warn('[ClockOut] Field posts query warn:', fpErr.message);
      }

      // B. Divisi & Kantor Pusat Resmi Karyawan (hrm_divisions & hrm_office_locations)
      try {
        const locRes = await pool.query(
          `SELECT 
             p.assigned_latitude, p.assigned_longitude, p.assigned_radius_meters, p.assigned_location_name,
             p.allowed_posts as user_allowed_posts,
             p.allow_ogs_clock_out,
             d.latitude as div_lat, d.longitude as div_lon, d.radius_meters as div_radius, d.name as div_name,
             d.allowed_posts as div_allowed_posts,
             o.latitude as office_lat, o.longitude as office_lon, o.radius_meters as office_radius, o.name as office_name
           FROM hrm_profiles p
           LEFT JOIN hrm_divisions d ON p.division_id = d.id
           LEFT JOIN hrm_office_locations o ON o.is_active = true
           WHERE p.id = $1 LIMIT 1`,
          [userId]
        );

        if (locRes.rows.length > 0) {
          const loc = locRes.rows[0];
          if (loc.div_lat && loc.div_lon) {
            candidateLocations.push({
              name: `Lokasi Divisi ${loc.div_name || 'Divisi'}`,
              lat: parseFloat(loc.div_lat),
              lon: parseFloat(loc.div_lon),
              radius: parseFloat(loc.div_radius || 150),
            });
          }
          if (loc.office_lat && loc.office_lon) {
            candidateLocations.push({
              name: loc.office_name || 'Kantor Pusat PT FRP',
              lat: parseFloat(loc.office_lat),
              lon: parseFloat(loc.office_lon),
              radius: parseFloat(loc.office_radius || 100),
            });
          }
          if (loc.assigned_latitude && loc.assigned_longitude) {
            candidateLocations.push({
              name: loc.assigned_location_name || 'Lokasi Khusus Karyawan',
              lat: parseFloat(loc.assigned_latitude),
              lon: parseFloat(loc.assigned_longitude),
              radius: parseFloat(loc.assigned_radius_meters || 150),
            });
          }

          // Cek Pos OGS khusus kepulangan
          if (loc.allow_ogs_clock_out !== false) {
            candidateLocations.push({
              name: 'Pintu OGS Tonasa',
              lat: -4.787904,
              lon: 119.613399,
              radius: 60,
            });
          }

          // Allowed posts dari divisi atau user
          let allowedPostsList = [];
          if (loc.div_allowed_posts) {
            const parsed = typeof loc.div_allowed_posts === 'string' ? JSON.parse(loc.div_allowed_posts) : loc.div_allowed_posts;
            if (Array.isArray(parsed)) allowedPostsList.push(...parsed);
          }
          if (loc.user_allowed_posts) {
            const parsed = typeof loc.user_allowed_posts === 'string' ? JSON.parse(loc.user_allowed_posts) : loc.user_allowed_posts;
            if (Array.isArray(parsed)) allowedPostsList.push(...parsed);
          }
          for (const ap of allowedPostsList) {
            if (ap.latitude && ap.longitude && ap.allowClockOut !== false) {
              candidateLocations.push({
                name: ap.name || ap.code || 'Pos Divisi',
                lat: parseFloat(ap.latitude),
                lon: parseFloat(ap.longitude),
                radius: parseFloat(ap.radiusMeters || ap.radius_meters || 150),
              });
            }
          }
        }
      } catch (locErr) {
        console.warn('[ClockOut] Div/Office query warn:', locErr.message);
      }

      // C. Pos Default Kantor Pusat PT FRP (Biring Ere / Kalabbirang)
      candidateLocations.push({
        name: 'Kantor Pusat PT FRP',
        lat: -4.79396318,
        lon: 119.60433745,
        radius: 200,
      });

      // Evaluasi jarak terhadap seluruh kandidat lokasi sah perusahaan
      const curLat = parseFloat(latitude);
      const curLon = parseFloat(longitude);
      const evaluated = candidateLocations.map((c) => {
        const dist = calculateHaversineMeters(curLat, curLon, c.lat, c.lon);
        return { ...c, distance: dist, isValid: dist <= (c.radius + 25) }; // toleransi GPS 25m
      });

      const matched = evaluated.find((e) => e.isValid);
      if (matched) {
        serverDistance = Math.round(matched.distance);
        isServerGeofenceValid = true;
      } else if (evaluated.length > 0) {
        const nearest = evaluated.sort((a, b) => a.distance - b.distance)[0];
        serverDistance = Math.round(nearest.distance);
        if (isExecutiveMobileSupportOfficer(userProfile)) {
          isServerGeofenceValid = true;
        } else {
          isServerGeofenceValid = false;
        }
      } else if (isExecutiveMobileSupportOfficer(userProfile)) {
        isServerGeofenceValid = true;
      }
    }

    // Validasi Biometrik Pulang via InsightFace (Container hrm-face-ai Port 5001)
    let computedClockOutScore = biometricScore;
    let computedClockOutMatch = biometricMatch;

    let masterEmbeddingOut = userProfile ? userProfile.face_embedding : null;
    if (userProfile && (!masterEmbeddingOut || !Array.isArray(masterEmbeddingOut) || masterEmbeddingOut.length === 0) && userProfile.face_enrolled_photo) {
      try {
        const extRes = await fetch(`${FACE_AI_URL}/extract-embedding-json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image_base64: userProfile.face_enrolled_photo })
        });
        if (extRes.ok) {
          const extData = await extRes.json();
          if (extData.success && Array.isArray(extData.embedding) && extData.embedding.length === 512) {
            masterEmbeddingOut = extData.embedding;
            await pool.query('UPDATE hrm_profiles SET face_embedding = $1 WHERE id = $2', [masterEmbeddingOut, userProfile.id]);
          }
        }
      } catch (e) {}
    }

    const photoToVerifyOut = req.body.cleanPhoto || photo;
    if (masterEmbeddingOut && Array.isArray(masterEmbeddingOut) && masterEmbeddingOut.length > 0 && photoToVerifyOut) {
      try {
        const aiRes = await fetch(`${FACE_AI_URL}/verify-face-json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            image_base64: photoToVerifyOut,
            master_embedding: masterEmbeddingOut,
            threshold: 0.60
          })
        });
        if (aiRes.ok) {
          const aiData = await aiRes.json();
          if (aiData.success) {
            computedClockOutMatch = aiData.is_match;
            computedClockOutScore = aiData.confidence;
            if (!aiData.is_match) {
              return res.status(400).json({
                success: false,
                error: `Verifikasi Wajah Pulang InsightFace Gagal: Wajah terdeteksi ${aiData.confidence}% cocok (ambang batas aman 60%). Pastikan tidak diwakilkan orang lain.`,
                code: 'BIOMETRIC_MISMATCH',
                confidence: aiData.confidence
              });
            }
          } else {
            return res.status(400).json({
              success: false,
              error: `Wajah tidak terdeteksi oleh AI pada kamera. Harap pastikan seluruh wajah terlihat jelas menghadap kamera dan berada di area berpenerangan cukup.`,
              code: 'FACE_NOT_DETECTED'
            });
          }
        }
      } catch (aiErr) {
        console.warn('[BiometricAI] Face AI microservice offline on clock-out:', aiErr.message);
      }
    }

    const flagsJson = JSON.stringify(Array.isArray(securityFlags) ? securityFlags : []);
    const query = `
      UPDATE hrm_attendances SET
        clock_out = $1,
        photo_out = $2,
        lat_out = $3,
        long_out = $4,
        early_leaving_minutes = $5,
        work_duration_minutes = $6,
        biometric_score = COALESCE($9, biometric_score),
        biometric_match = COALESCE($10, biometric_match),
        geofence_distance_meters = COALESCE($11, geofence_distance_meters),
        geofence_valid = COALESCE($12, geofence_valid),
        is_mock_location = COALESCE($13, is_mock_location),
        security_flags = COALESCE($14, security_flags),
        updated_at = NOW()
      WHERE id = (
        SELECT id FROM hrm_attendances
        WHERE user_id = $7 AND (attendance_date = $8 OR attendance_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date - INTERVAL '1 day')
          AND clock_out IS NULL
        ORDER BY created_at DESC
        LIMIT 1
      )
      RETURNING *;
    `;
    const result = await pool.query(query, [
      time,
      photo,
      latitude,
      longitude,
      earlyLeavingMinutes || 0,
      workDurationMinutes || 0,
      validUserId,
      date,
      computedClockOutScore != null ? computedClockOutScore : (biometricScore != null ? biometricScore : null),
      computedClockOutMatch != null ? computedClockOutMatch : (biometricMatch != null ? biometricMatch : null),
      serverDistance != null ? serverDistance : geofenceDistance,
      isServerGeofenceValid,
      isMockLocation === true,
      flagsJson,
    ]);
    const updatedAttendance = result.rows[0];

    // Sinkronisasi otomatis ke hrm_overtime_records jika presensi ini berasal dari emergency_override_clockin
    try {
      const emOtRes = await pool.query(
        `SELECT id, start_time FROM hrm_overtime_records 
         WHERE user_id = $1 AND date = $2::date AND source = 'emergency_override_clockin' 
           AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1`,
        [validUserId, date]
      );
      if (emOtRes.rows.length > 0) {
        const emOt = emOtRes.rows[0];
        const sTime = emOt.start_time ? String(emOt.start_time).substring(0, 5) : '18:43';
        const eTime = time ? String(time).substring(0, 5) : '23:21';
        const [inH, inM] = sTime.split(':').map(Number);
        const [outH, outM] = eTime.split(':').map(Number);
        let diffMins = (outH * 60 + outM) - (inH * 60 + inM);
        if (diffMins < 0) diffMins += 1440;
        const durHours = Math.round((diffMins / 60) * 10) / 10;
        await pool.query(
          `UPDATE hrm_overtime_records SET
             end_time = $1::time,
             actual_end_time = $1,
             duration_hours = $2,
             requested_hours = $2,
             updated_at = NOW()
           WHERE id = $3`,
          [time || '23:21', durHours, emOt.id]
        );
      }
    } catch (emErr) {
      console.warn('[Clock-out Emergency Overtime Sync Error]:', emErr.message);
    }

    // ⚡ AUTO-LEMBUR KHUSUS DIVISI PACKING PLANT & MATCHING PAOTERE (Tanggal Merah Nasional + Paotere 16:00-24:00)
    if (updatedAttendance && validUserId) {
      await syncPackingPlantPaotereAutoOvertime(
        validUserId,
        String(updatedAttendance.attendance_date || date || '').slice(0, 10),
        String(updatedAttendance.clock_in || '').slice(0, 5),
        String(time || updatedAttendance.clock_out || '').slice(0, 5)
      ).catch((aoErr) => console.warn('[Auto-OT PackingPlant/Paotere CheckOut Warn]:', aoErr.message));

      // ⚡ AUTO-LEMBUR DAY SHIFT PADA CUTI BERSAMA/NATAL 24-25 DESEMBER 2026
      await syncDayShiftHolidayAutoOvertime(
        validUserId,
        date || updatedAttendance.attendance_date,
        String(updatedAttendance.clock_in || '').slice(0, 5),
        String(time || updatedAttendance.clock_out || '').slice(0, 5)
      ).catch((dsErr) => console.warn('[Auto-OT DayShift Holiday CheckOut Warn]:', dsErr.message));
    }

    // ─── 3. EMERGENCY POST-SHIFT OVERTIME (DINONAKTIFKAN SESUAI KEBIJAKAN MANAJEMEN PT FRP) ───
    // Celah klaim mandiri pasca-shift dinonaktifkan permanen untuk mencegah manipulasi lembur.
    // Seluruh hak lembur sah HANYA terbit melalui:
    // a) Pengajuan Cuti/Izin -> Penetapan Karyawan Pengganti oleh Korlap (shift_relief), ATAU
    // b) Penerbitan Surat Perintah Kerja Lembur (SPKL) resmi oleh Manajemen / Pimpinan.

    // Ephemeral Rolling Photo Replacement: Foto checkout (pulang) yang lalu otomatis dihapus dan digantikan hanya dengan foto checkout terbaru
    if (photo && validUserId && updatedAttendance?.id) {
      await pool.query(
        `UPDATE hrm_attendances 
         SET photo_out = NULL 
         WHERE user_id = $1 AND id != $2 AND photo_out IS NOT NULL;`,
        [validUserId, updatedAttendance.id]
      ).catch((err) => console.warn('[Photo Retention] Error clearing older clock-out photos:', err));
    }

    // 🛡️ Reset radar perimeter & pos penugasan aktif saat karyawan clock-out
    await pool.query(
      `UPDATE hrm_profiles SET
         current_active_post_id = NULL,
         current_active_post_name = NULL,
         is_out_of_bounds = false,
         out_of_bounds_distance = 0
       WHERE id = $1;`,
      [validUserId]
    ).catch(e => console.warn('[Clock-Out Profile Reset Error]:', e.message));

    // 📲 MANDAT KHUSUS: Laporan WhatsApp saat Hasri. S & Ita Purnamasari Clock-Out HANYA ke Korlap dan Superadmin
    if (isExecutiveMobileSupportOfficer(userProfile || { id: validUserId })) {
      const witaTimeStr = new Date().toLocaleTimeString('id-ID', {
        timeZone: 'Asia/Makassar',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      }) + ' WITA';
      const waClockOutMsg =
`🚗 *LAPORAN PRESENSI PULANG / SELESAI DINAS (PT. FAWWAZ RESKI PERWIRA)*

👤 Petugas: *${userProfile?.full_name || 'Petugas'}* (NIP: ${userProfile?.nip || '-'})
🛑 Status: *SELESAI BERTUGAS DINAS (CLOCK-OUT)*
⏰ Waktu Pulang: *${time || '-'} WITA* (Tercatat: ${witaTimeStr})
📸 Biometrik Wajah: *${computedClockOutScore != null ? computedClockOutScore : 100}% Confidence*

✅ Presensi pulang terverifikasi di database VPS PT FRP. Laporan diteruskan kepada Korlap dan Superadmin.`;

      broadcastNotification({
        title: `🚗 ${userProfile?.full_name} Selesai Tugas Dinas`,
        message: `${userProfile?.full_name} telah melakukan absen pulang tugas dinas pada ${time} WITA.`,
        type: 'info',
        link: '/admin/monitoring',
        metadata: {
          type: 'executive_clockout',
          userId: validUserId,
          attendanceId: updatedAttendance?.id
        }
      });

      sendWhatsAppAlert({ phone: '085342470909', message: waClockOutMsg }).catch(e => console.warn('[WA Korlap Clock-Out Error]:', e.message)); // Korlap (Muh Aslam Faisal)
      sendWhatsAppAlert({ phone: '081355904897', message: waClockOutMsg }).catch(e => console.warn('[WA Superadmin Clock-Out Error]:', e.message)); // Superadmin
    }

    res.json({ success: true, data: updatedAttendance, emergencyOvertime: null });
  } catch (err) {
    console.error('Clock-out error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 4A. PULANG AWAL DARURAT (REKOMENDASI 1 - SELF-SERVICE) ─────────────────
app.post('/api/attendances/early-leave', async (req, res) => {
  const rawUserId = req.body.userId || req.body.employeeId;
  const {
    date,
    time,
    category,
    reason,
    photo,
    latitude,
    longitude,
    workDurationMinutes,
    biometricScore,
    biometricMatch,
    geofenceDistance,
    geofenceValid,
  } = req.body;

  if (!rawUserId) {
    return res.status(400).json({ success: false, error: 'User ID / Employee ID wajib disertakan' });
  }

  const userId = rawUserId;

  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }

    const todayDate = date || new Date().toISOString().split('T')[0];
    const clockOutTime = (time || new Date().toTimeString().split(' ')[0]).replace(/\./g, ':');

    // Update presensi hari ini
    const query = `
      UPDATE hrm_attendances SET
        clock_out = $1,
        photo_out = $2,
        lat_out = $3,
        long_out = $4,
        is_early_leave = true,
        early_leave_category = $5,
        early_leave_reason = $6,
        work_duration_minutes = COALESCE($7, work_duration_minutes),
        biometric_score = COALESCE($8, biometric_score),
        biometric_match = COALESCE($9, biometric_match),
        geofence_distance_meters = COALESCE($10, geofence_distance_meters),
        geofence_valid = COALESCE($11, geofence_valid),
        is_locked = false,
        is_perimeter_breached = false,
        is_on_break = false,
        notes = COALESCE(notes, '') || ' [PULANG AWAL DARURAT: ' || $14 || '] ' || $15,
        updated_at = NOW()
      WHERE id = (
        SELECT id FROM hrm_attendances
        WHERE user_id = $12 AND (attendance_date = $13 OR attendance_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date - INTERVAL '1 day')
          AND clock_out IS NULL
        ORDER BY created_at DESC
        LIMIT 1
      )
      RETURNING *;
    `;
    const result = await pool.query(query, [
      clockOutTime,
      photo,
      latitude,
      longitude,
      category || 'darurat',
      reason || 'Keperluan darurat/kesehatan',
      workDurationMinutes || 0,
      biometricScore != null ? biometricScore : null,
      biometricMatch != null ? biometricMatch : null,
      geofenceDistance != null ? geofenceDistance : null,
      geofenceValid !== false,
      validUserId,
      todayDate,
      category || 'darurat',
      reason || 'Keperluan darurat/kesehatan'
    ]);

    // Update profile status agar tidak dianggap out of bounds
    await pool.query(
      `UPDATE hrm_profiles SET is_out_of_bounds = false, out_of_bounds_distance = 0, current_active_post_id = NULL, current_active_post_name = NULL WHERE id = $1`,
      [validUserId]
    );

    // Ambil data profile karyawan lengkap (divisi, korlap) untuk format pesan
    const profRes = await pool.query(
      `SELECT p.*, d.name as division_name, kr.phone as korlap_phone, kr.full_name as korlap_name
       FROM hrm_profiles p
       LEFT JOIN hrm_divisions d ON p.division_id = d.id
       LEFT JOIN hrm_profiles kr ON p.kepala_regu_id = kr.id
       WHERE p.id = $1 LIMIT 1;`,
      [validUserId]
    );
    const prof = profRes.rows[0] || { full_name: 'Karyawan', nip: 'FRP' };

    const witaTimeStr = new Date().toLocaleTimeString('id-ID', {
      timeZone: 'Asia/Makassar',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }) + ' WITA';

    const categoryLabel = {
      sakit_mendadak: 'Sakit Mendadak / Kebutuhan Medis',
      darurat_keluarga: 'Darurat Keluarga / Musibah',
      tugas_luar: 'Tugas Luar / Panggilan Mendesak',
      lainnya: 'Keperluan Mendesak Lainnya',
    }[category] || category || 'Darurat';

    // 📲 FORMAT PESAN WHATSAPP PEMBERITAHUAN RESMI
    const alertTitle = `🚨 Pulang Awal Darurat: ${prof.full_name}`;
    const alertMsg = `Karyawan ${prof.full_name} (${prof.nip}) telah melakukan izin pulang darurat mandiri (${categoryLabel}). Alasan: "${reason}". Waktu: ${witaTimeStr}.`;

    const waMsg =
`🚨 *INFORMASI IZIN PULANG DARURAT (MANDIRI)*
*PT. FAWWAZ RESKI PERWIRA*
━━━━━━━━━━━━━━━━━━━━━━━━━━
👤 *Nama:* ${prof.full_name}
🆔 *NIP:* ${prof.nip || '-'}
🏢 *Divisi:* ${prof.division_name || '-'}
🏷️ *Kategori Darurat:* ${categoryLabel}
📝 *Alasan / Keterangan:*
_"${reason}"_
⏰ *Waktu Pulang:* ${witaTimeStr}
📍 *Pos Terakhir:* ${prof.current_active_post_name || 'Lokasi Kerja'}
🌐 *Koordinat GPS:* ${latitude && longitude ? `${latitude}, ${longitude}` : 'Terverifikasi GPS'}

*Catatan Sistem:*
Izin pulang darurat diproses mandiri tanpa konfirmasi agar tidak menghambat penanganan darurat. Pesan ini diteruskan otomatis sebagai informasi dan koordinasi bagi Korlap, Admin, K3, dan Superadmin.
━━━━━━━━━━━━━━━━━━━━━━━━━━`;

    // 1. Simpan notifikasi in-app ke Superadmin
    await alertLeadershipViaWhatsAppAndSystem({
      title: alertTitle,
      message: alertMsg,
      waMessage: waMsg,
      link: '/admin/monitoring',
      metadata: {
        type: 'early_leave_emergency',
        userId: validUserId,
        category,
        reason,
        latitude,
        longitude
      }
    });

    // 2. Dispatch WhatsApp ke Korlap (jika tersedia nomor korlap)
    if (prof.korlap_phone) {
      await sendWhatsAppAlert({ phone: prof.korlap_phone, message: waMsg }).catch(e => console.error('[WA Korlap Emergency Error]:', e.message));
    }

    // 3. Dispatch WhatsApp ke Petugas K3
    const k3Res = await pool.query(
      `SELECT p.phone FROM hrm_profiles p
       JOIN hrm_roles r ON p.role_id = r.id
       WHERE (r.name ILIKE '%k3%' OR r.label ILIKE '%k3%' OR p.job_title ILIKE '%k3%') AND p.phone IS NOT NULL AND p.phone != ''
       LIMIT 3;`
    ).catch(() => ({ rows: [] }));

    for (const k3Row of k3Res.rows) {
      if (k3Row.phone && k3Row.phone !== '081355904897' && k3Row.phone !== prof.korlap_phone) {
        await sendWhatsAppAlert({ phone: k3Row.phone, message: waMsg }).catch(e => console.error('[WA K3 Emergency Error]:', e.message));
      }
    }

    // 4. Jika karyawan adalah salah satu dari 3 Petugas Lapangan Khusus, teruskan juga ke Dirut & Pimpinan
    const isSpecialOfficer = isLeadershipSpecialFieldOfficer(prof);

    if (isSpecialOfficer) {
      // Dirut: 082291998026
      await sendWhatsAppAlert({ phone: '082291998026', message: waMsg }).catch(e => console.error('[WA Dirut Emergency Error]:', e.message));
      // Pimpinan: 082192755755
      await sendWhatsAppAlert({ phone: '082192755755', message: waMsg }).catch(e => console.error('[WA Pimpinan Emergency Error]:', e.message));
    }

    res.json({ success: true, data: result.rows[0], message: 'Presensi pulang awal darurat berhasil dicatat dan dilaporkan' });
  } catch (err) {
    console.error('[Early Leave Error]:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 4B. REMOTE UNLOCK CHECKOUT (REKOMENDASI 3 / REKOMENDASI 2 OLEH ADMIN / KORLAP) ────
app.post('/api/attendances/remote-unlock', async (req, res) => {
  const { userId, date, unlockedBy, reason } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID wajib disertakan' });
  }

  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }

    const todayDate = date || new Date().toISOString().split('T')[0];
    const approverName = unlockedBy || 'Admin / Korlap';

    const result = await pool.query(
      `UPDATE hrm_attendances SET
         is_remote_unlocked = true,
         remote_unlocked_by = $1,
         remote_unlocked_at = NOW(),
         is_locked = false,
         is_perimeter_breached = false,
         notes = COALESCE(notes, '') || ' [Kunci Checkout Dibuka oleh ' || $5 || ': ' || COALESCE($2, 'Izin Khusus') || ']',
         updated_at = NOW()
       WHERE user_id = $3 AND attendance_date = $4
       RETURNING *;`,
      [approverName, reason || 'Izin kepulangan', validUserId, todayDate, approverName]
    );

    // Kirim notifikasi in-app ke karyawan bahwa kunci kepulangan telah dibuka
    await pool.query(
      `INSERT INTO hrm_notifications (user_id, title, message, type, link, is_read, created_at)
       VALUES ($1, $2, $3, 'info', '/dashboard', false, NOW())`,
      [
        validUserId,
        `🔓 Tombol Checkout Telah Dibuka`,
        `Presensi pulang Anda telah diizinkan dan dibuka oleh ${approverName}. Anda sekarang dapat melakukan Clock Out melalui aplikasi.`
      ]
    );

    broadcastNotification({
      title: `🔓 Kunci Checkout Dibuka`,
      message: `Presensi pulang untuk karyawan telah dibuka oleh ${approverName}`,
      type: 'info',
      link: '/dashboard',
      data: { userId: validUserId, unlockedBy: approverName }
    });

    res.json({ success: true, message: 'Kunci presensi pulang berhasil dibuka untuk karyawan', data: result.rows[0] });
  } catch (err) {
    console.error('[Remote Unlock Error]:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 4C. BREAK TIME ENGINE (FITUR JAM ISTIRAHAT 1 JAM) ──────────────────────
app.post('/api/attendances/break/start', async (req, res) => {
  const { userId, date, startTime } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID wajib disertakan' });
  }

  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }

    const todayDate = date || new Date().toISOString().split('T')[0];
    const breakStart = startTime || new Date().toISOString();

    const result = await pool.query(
      `UPDATE hrm_attendances SET
         is_on_break = true,
         break_start_time = $1,
         updated_at = NOW()
       WHERE user_id = $2 AND attendance_date = $3
       RETURNING *;`,
      [breakStart, validUserId, todayDate]
    );

    // Tandai status profile agar jeda monitoring pelanggaran
    await pool.query(
      `UPDATE hrm_profiles SET is_out_of_bounds = false, updated_at = NOW() WHERE id = $1`,
      [validUserId]
    );

    res.json({ success: true, isOnBreak: true, breakStartTime: breakStart, data: result.rows[0] });
  } catch (err) {
    console.error('[Break Start Error]:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/attendances/break/end', async (req, res) => {
  const { userId, date, endTime, durationMinutes } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID wajib disertakan' });
  }

  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }

    const todayDate = date || new Date().toISOString().split('T')[0];
    const breakEnd = endTime || new Date().toISOString();
    const durMins = durationMinutes || 0;

    const result = await pool.query(
      `UPDATE hrm_attendances SET
         is_on_break = false,
         break_end_time = $1,
         break_duration_minutes = COALESCE(break_duration_minutes, 0) + $2,
         updated_at = NOW()
       WHERE user_id = $3 AND attendance_date = $4
       RETURNING *;`,
      [breakEnd, durMins, validUserId, todayDate]
    );

    res.json({ success: true, isOnBreak: false, breakEndTime: breakEnd, data: result.rows[0] });
  } catch (err) {
    console.error('[Break End Error]:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 4D. BREAK TIME POLICY SETTINGS (DASHBOARD SUPERADMIN) ───────────────────
app.get('/api/settings/break-policy', async (req, res) => {
  try {
    const sRes = await pool.query(
      "SELECT key, value FROM hrm_system_settings WHERE key IN ('break_policy_enabled', 'break_duration_minutes', 'break_allow_outside')"
    );
    const settings = {
      enabled: true,
      durationMinutes: 60,
      allowOutside: true,
    };
    sRes.rows.forEach(r => {
      if (r.key === 'break_policy_enabled') settings.enabled = r.value !== 'false';
      if (r.key === 'break_duration_minutes') settings.durationMinutes = parseInt(r.value, 10) || 60;
      if (r.key === 'break_allow_outside') settings.allowOutside = r.value !== 'false';
    });
    res.json({ success: true, data: settings });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/settings/break-policy', async (req, res) => {
  const { enabled, durationMinutes, allowOutside } = req.body;
  try {
    await pool.query(
      `INSERT INTO hrm_system_settings (key, value, updated_at)
       VALUES 
         ('break_policy_enabled', $1, NOW()),
         ('break_duration_minutes', $2, NOW()),
         ('break_allow_outside', $3, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();`,
      [
        enabled !== false ? 'true' : 'false',
        String(durationMinutes || 60),
        allowOutside !== false ? 'true' : 'false'
      ]
    );
    res.json({ success: true, message: 'Pengaturan jam istirahat berhasil diperbarui' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 4E. MACCINI BAJI VESSEL STATUS (STANDBY ON-CALL VS KAPAL BERSANDAR) ────────
app.get('/api/maccini-vessel/status', async (req, res) => {
  try {
    const sRes = await pool.query(
      "SELECT key, value FROM hrm_system_settings WHERE key IN ('maccini_baji_vessel_status', 'maccini_baji_vessel_name', 'maccini_baji_vessel_updated_at', 'maccini_baji_vessel_updated_by', 'maccini_baji_vessel_notes')"
    );
    const result = {
      status: 'idle', // 'idle' (Nihil Kapal / Standby On-Call) or 'docking' (Kapal Bersandar)
      vesselName: '',
      updatedAt: null,
      updatedBy: '',
      notes: '',
    };
    sRes.rows.forEach(r => {
      if (r.key === 'maccini_baji_vessel_status') result.status = r.value;
      if (r.key === 'maccini_baji_vessel_name') result.vesselName = r.value;
      if (r.key === 'maccini_baji_vessel_updated_at') result.updatedAt = r.value;
      if (r.key === 'maccini_baji_vessel_updated_by') result.updatedBy = r.value;
      if (r.key === 'maccini_baji_vessel_notes') result.notes = r.value;
    });
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/maccini-vessel/status', async (req, res) => {
  const { status, vesselName, updatedBy, notes, photoData, latitude, longitude, userId } = req.body;
  const newStatus = status === 'docking' ? 'docking' : 'idle';
  const now = new Date().toISOString();
  try {
    await pool.query(
      `INSERT INTO hrm_system_settings (key, value, updated_at)
       VALUES 
         ('maccini_baji_vessel_status', $1, NOW()),
         ('maccini_baji_vessel_name', $2, NOW()),
         ('maccini_baji_vessel_updated_at', $3, NOW()),
         ('maccini_baji_vessel_updated_by', $4, NOW()),
         ('maccini_baji_vessel_notes', $5, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();`,
      [
        newStatus,
        vesselName || '',
        now,
        updatedBy || 'Petugas Lapangan',
        notes || '',
      ]
    );

    // Jika disertai foto pelaporan / bukti patroli dari petugas
    if (photoData && userId) {
      try {
        await pool.query(
          `INSERT INTO hrm_field_patrol_checks 
             (user_id, check_type, location_name, latitude, longitude, accuracy_meters, watermarked_photo_url, biometric_score, notes, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW());`,
          [
            userId,
            newStatus === 'docking' ? 'vessel_docking_standby' : 'vessel_idle_on_call',
            'Pelabuhan Maccini Baji',
            latitude || -4.773545,
            longitude || 119.487525,
            10,
            photoData,
            98,
            newStatus === 'docking' 
              ? `Lapor Standby Kapal: ${vesselName || 'Kapal Bersandar'}`
              : `Lapor Selesai Kapal: Standby On-Call`,
          ]
        );
      } catch (pErr) {
        console.warn('[MacciniVessel] Patrol check insert warn:', pErr);
      }
    }

    // Broadcast in-app notification
    try {
      broadcastNotification({
        type: 'maccini_vessel_status_changed',
        title: newStatus === 'docking' ? '⚓ Info Kapal Bersandar (Maccini Baji)' : '🌊 Info Kapal Selesai (Maccini Baji)',
        message: newStatus === 'docking'
          ? `Kapal bersandar${vesselName ? ` (${vesselName})` : ''} di Pelabuhan Maccini Baji. Petugas wajib standby lokasi.`
          : 'Operasional kapal selesai / nihil kapal. Petugas beralih ke Standby On-Call.',
        data: { status: newStatus, vesselName, updatedBy, updatedAt: now }
      });
    } catch (bErr) {
      // ignore
    }

    res.json({
      success: true,
      message: newStatus === 'docking'
        ? 'Status Kapal Bersandar diaktifkan (Wajib Standby di Pelabuhan)'
        : 'Status Standby On-Call diaktifkan (Bebas Koordinat)',
      data: { status: newStatus, vesselName, updatedBy, updatedAt: now }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/attendances/today - Ambil data presensi hari ini untuk karyawan secara realtime & akurat
app.get('/api/attendances/today', async (req, res) => {
  const { userId, date } = req.query;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID wajib disertakan' });
  }
  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query(
        'SELECT id FROM hrm_profiles WHERE LOWER(TRIM(email)) = LOWER(TRIM($1)) OR LOWER(TRIM(nip)) = LOWER(TRIM($1)) OR id::text = $1 LIMIT 1',
        [userId]
      );
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }

    const query = `
      SELECT a.*, p.full_name as user_name, p.nip as user_nip, p.avatar_url as user_avatar,
             COALESCE(d.name, p.division_name, 'Umum') as division_name
      FROM hrm_attendances a
      LEFT JOIN hrm_profiles p ON a.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      WHERE (a.user_id::text = $1 OR a.user_id::text = $3 OR LOWER(p.nip) = LOWER($3) OR LOWER(p.email) = LOWER($3)) 
        AND (
          -- 1. Sesi presensi pada tanggal target (hari ini)
          a.attendance_date = COALESCE(NULLIF($2, '')::date, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date)
          -- 2. ATAU sesi shift malam lintas hari (cross-midnight shift / Shift III) dari kemarin yang masih terbuka (belum clock-out)
          OR (
            a.attendance_date = (COALESCE(NULLIF($2, '')::date, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date) - INTERVAL '1 day')
            AND a.clock_out IS NULL
            AND (a.clock_in >= '18:00:00'::time OR a.shift_name ILIKE '%shift iii%' OR a.shift_name ILIKE '%malam%')
          )
        )
      ORDER BY 
        -- Prioritaskan sesi yang masih aktif bertugas (clock_out IS NULL)
        CASE WHEN a.clock_out IS NULL THEN 0 ELSE 1 END,
        a.attendance_date DESC,
        a.clock_in DESC NULLS LAST,
        a.created_at DESC
      LIMIT 1;
    `;
    const result = await pool.query(query, [String(validUserId), date || null, String(userId)]);
    if (result.rows.length === 0) {
      return res.json({ success: true, attendance: null });
    }
    const a = result.rows[0];
    const attDate = a.attendance_date ? (typeof a.attendance_date === 'string' ? a.attendance_date.substring(0, 10) : new Date(a.attendance_date).toISOString().split('T')[0]) : '';
    const attendance = {
      id: a.id,
      userId: a.user_id,
      user_id: a.user_id,
      userName: a.user_name || undefined,
      userNip: a.user_nip || undefined,
      userAvatar: a.user_avatar || undefined,
      divisionName: a.division_name || undefined,
      date: attDate,
      attendanceDate: attDate,
      clockIn: a.clock_in ? a.clock_in.substring(0, 5) : null,
      clock_in: a.clock_in,
      clockOut: a.clock_out ? a.clock_out.substring(0, 5) : null,
      clock_out: a.clock_out,
      photoIn: a.photo_in,
      photoOut: a.photo_out,
      clockInPhoto: a.photo_in,
      clockOutPhoto: a.photo_out,
      clockInLat: parseFloat(a.lat_in) || undefined,
      clockInLong: parseFloat(a.long_in) || undefined,
      clockOutLat: parseFloat(a.lat_out) || undefined,
      clockOutLong: parseFloat(a.long_out) || undefined,
      status: a.status,
      workMode: a.work_mode || 'onsite',
      lateMinutes: a.late_minutes || 0,
      earlyLeavingMinutes: a.early_leaving_minutes || 0,
      workDurationMinutes: a.work_duration_minutes || 0,
      isLocked: a.is_locked === true,
      notes: a.notes,
      biometricScore: a.biometric_score != null ? parseFloat(a.biometric_score) : undefined,
      biometricMatch: a.biometric_match != null ? a.biometric_match : undefined,
      geofenceDistance: a.geofence_distance_meters != null ? parseFloat(a.geofence_distance_meters) : undefined,
      geofenceValid: a.geofence_valid != null ? a.geofence_valid : undefined,
      isOnBreak: a.is_on_break === true,
      breakStartTime: a.break_start_time,
      breakEndTime: a.break_end_time,
      breakDurationMinutes: a.break_duration_minutes || 0,
      isEarlyLeave: a.is_early_leave === true,
      earlyLeaveCategory: a.early_leave_category,
      earlyLeaveReason: a.early_leave_reason,
      createdAt: a.created_at,
    };
    res.json({ success: true, attendance });
  } catch (err) {
    console.error('Error fetching today attendance:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/attendances', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const { date, month, startDate, endDate, userId, includePhoto, limit } = req.query;
  try {
    const isFullPhoto = includePhoto === 'true';
    let query = isFullPhoto
      ? `SELECT a.*, a.user_id as "userId", a.attendance_date as "attendanceDate",
                TO_CHAR(a.attendance_date, 'YYYY-MM-DD') as "attendanceDateStr",
                p.full_name as user_name, p.full_name as "userName",
                p.nip as user_nip, p.nip as "userNip",
                p.avatar_url as user_avatar,
                COALESCE(d.name, p.division_name, 'Umum') as division_name
         FROM hrm_attendances a
         LEFT JOIN hrm_profiles p ON a.user_id = p.id
         LEFT JOIN hrm_divisions d ON p.division_id = d.id`
      : `SELECT a.id, a.user_id, a.user_id as "userId", 
                a.attendance_date, a.attendance_date as "attendanceDate",
                TO_CHAR(a.attendance_date, 'YYYY-MM-DD') as "attendanceDateStr",
                a.clock_in, a.clock_out,
                a.lat_in, a.long_in, a.lat_out, a.long_out, a.status,
                a.late_minutes, a.early_leaving_minutes, a.work_duration_minutes,
                a.is_locked, a.is_perimeter_breached, a.perimeter_breach_count, a.time_outside_minutes,
                a.notes, a.biometric_score, a.biometric_match, a.geofence_distance_meters,
                a.geofence_valid, a.is_mock_location, a.security_flags,
                a.is_early_leave, a.early_leave_reason, a.early_leave_category,
                a.is_remote_unlocked, a.remote_unlocked_by, a.remote_unlocked_at,
                a.is_on_break, a.break_start_time, a.break_end_time, a.break_duration_minutes,
                (a.photo_in IS NOT NULL) as has_photo_in,
                (a.photo_out IS NOT NULL) as has_photo_out,
                p.full_name as user_name, p.full_name as "userName",
                p.nip as user_nip, p.nip as "userNip",
                CASE WHEN (p.avatar_url IS NOT NULL OR p.face_photo_url IS NOT NULL) THEN '/api/users/' || p.id || '/avatar' ELSE NULL END as user_avatar,
                COALESCE(d.name, p.division_name, 'Umum') as division_name
         FROM hrm_attendances a
         LEFT JOIN hrm_profiles p ON a.user_id = p.id
         LEFT JOIN hrm_divisions d ON p.division_id = d.id`;
    const params = [];
    const conditions = [];
    // Rekapan hanya mencakup karyawan dengan NIP berawalan FR
    if (!userId) {
      conditions.push(`UPPER(REPLACE(REPLACE(p.nip, ' ', ''), '.', '')) LIKE 'FR%'`);
    }
    if (date) {
      params.push(date);
      conditions.push(`a.attendance_date = $${params.length}`);
    } else if (month) {
      params.push(month);
      conditions.push(`TO_CHAR(a.attendance_date, 'YYYY-MM') = $${params.length}`);
    } else if (startDate && endDate) {
      params.push(startDate);
      const pStart = params.length;
      params.push(endDate);
      const pEnd = params.length;
      conditions.push(`a.attendance_date BETWEEN $${pStart} AND $${pEnd}`);
    }
    if (userId) {
      let resolvedUserId = userId;
      if (!UUID_REGEX.test(userId)) {
        const u = await pool.query(
          'SELECT id FROM hrm_profiles WHERE LOWER(TRIM(email)) = LOWER(TRIM($1)) OR LOWER(TRIM(nip)) = LOWER(TRIM($1)) OR id::text = $1 LIMIT 1',
          [userId]
        );
        if (u.rows.length > 0) resolvedUserId = u.rows[0].id;
      }
      params.push(String(resolvedUserId));
      const p1 = params.length;
      params.push(String(userId));
      const p2 = params.length;
      conditions.push(`(a.user_id::text = $${p1} OR a.user_id::text = $${p2} OR LOWER(p.nip) = LOWER($${p2}) OR LOWER(p.email) = LOWER($${p2}))`);
    }
    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }
    const maxLimit = limit ? Math.min(parseInt(limit, 10), 10000) : (month || userId ? 5000 : 500);
    query += ` ORDER BY a.attendance_date DESC, a.clock_in DESC LIMIT ${maxLimit}`;
    const result = await pool.query(query, params);
    const data = result.rows.map((a) => {
      const attDate = a.attendance_date ? (typeof a.attendance_date === 'string' ? a.attendance_date.substring(0, 10) : new Date(a.attendance_date).toISOString().split('T')[0]) : '';
      const photoInUrl = (a.has_photo_in || a.photo_in) ? `/api/attendances/${a.id}/photo?type=in` : null;
      const photoOutUrl = (a.has_photo_out || a.photo_out) ? `/api/attendances/${a.id}/photo?type=out` : null;
      return {
        id: a.id,
        userId: a.user_id,
        user_id: a.user_id,
        userName: a.user_name || undefined,
        userNip: a.user_nip || undefined,
        userAvatar: a.user_avatar || undefined,
        divisionName: a.division_name || undefined,
        date: attDate,
        attendanceDate: attDate,
        clockIn: a.clock_in ? a.clock_in.substring(0, 5) : undefined,
        clock_in: a.clock_in,
        clockOut: a.clock_out ? a.clock_out.substring(0, 5) : undefined,
        clock_out: a.clock_out,
        photoIn: isFullPhoto ? a.photo_in : photoInUrl,
        photoOut: isFullPhoto ? a.photo_out : photoOutUrl,
        clockInPhoto: isFullPhoto ? a.photo_in : photoInUrl,
        clockOutPhoto: isFullPhoto ? a.photo_out : photoOutUrl,
        hasPhotoIn: Boolean(a.has_photo_in || a.photo_in),
        hasPhotoOut: Boolean(a.has_photo_out || a.photo_out),
        clockInLat: parseFloat(a.lat_in) || undefined,
        clockInLong: parseFloat(a.long_in) || undefined,
        clockOutLat: parseFloat(a.lat_out) || undefined,
        clockOutLong: parseFloat(a.long_out) || undefined,
        status: a.status,
        lateMinutes: a.late_minutes || 0,
        earlyLeavingMinutes: a.early_leaving_minutes || 0,
        workDurationMinutes: a.work_duration_minutes || 0,
        isLocked: a.is_locked === true,
        isPerimeterBreached: a.is_perimeter_breached === true,
        perimeterBreachCount: a.perimeter_breach_count || 0,
        timeOutsideMinutes: a.time_outside_minutes || 0,
        notes: a.notes,
        biometricScore: a.biometric_score != null ? parseFloat(a.biometric_score) : undefined,
        biometricMatch: a.biometric_match != null ? a.biometric_match : undefined,
        geofenceDistance: a.geofence_distance_meters != null ? parseFloat(a.geofence_distance_meters) : undefined,
        geofenceValid: a.geofence_valid != null ? a.geofence_valid : undefined,
        isMockLocation: a.is_mock_location === true,
        securityFlags: Array.isArray(a.security_flags) ? a.security_flags : (typeof a.security_flags === 'string' ? JSON.parse(a.security_flags) : []),
        isEarlyLeave: a.is_early_leave === true,
        earlyLeaveReason: a.early_leave_reason,
        earlyLeaveCategory: a.early_leave_category,
        isRemoteUnlocked: a.is_remote_unlocked === true,
        remoteUnlockedBy: a.remote_unlocked_by,
        remoteUnlockedAt: a.remote_unlocked_at,
        isOnBreak: a.is_on_break === true,
        breakStartTime: a.break_start_time,
        breakEndTime: a.break_end_time,
        breakDurationMinutes: a.break_duration_minutes || 0,
      };
    });
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 4A-1. GEOFENCE PERIMETER BREACH & DISCIPLINARY ENGINE ──────────────────────
app.post('/api/geofence/report-breach', async (req, res) => {
  const {
    userId,
    attendanceId,
    divisionId,
    distanceMeters,
    latitude,
    longitude,
    durationOutsideMinutes,
    notes,
  } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID wajib disertakan' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const today = new Date().toISOString().split('T')[0];
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    // Resolve valid user UUID
    let validUserId = userId;
    if (!uuidRegex.test(validUserId)) {
      const pRes = await client.query(
        'SELECT id, division_id FROM hrm_profiles WHERE id::text = $1 OR LOWER(nip) = LOWER($1) OR LOWER(full_name) = LOWER($1) LIMIT 1',
        [userId]
      );
      if (pRes.rows.length > 0) {
        validUserId = pRes.rows[0].id;
      } else {
        const fallback = await client.query('SELECT id FROM hrm_profiles ORDER BY created_at ASC LIMIT 1');
        validUserId = fallback.rows[0]?.id;
      }
    }

    // Resolve valid attendance UUID
    let validAttendanceId = null;
    if (attendanceId && uuidRegex.test(attendanceId)) {
      validAttendanceId = attendanceId;
    } else {
      const attRes = await client.query(
        'SELECT id FROM hrm_attendances WHERE user_id = $1 AND attendance_date = $2 LIMIT 1',
        [validUserId, today]
      );
      if (attRes.rows.length > 0) {
        validAttendanceId = attRes.rows[0].id;
      }
    }

    // Resolve valid division UUID
    let validDivisionId = null;
    if (divisionId && uuidRegex.test(divisionId)) {
      validDivisionId = divisionId;
    } else {
      const divRes = await client.query('SELECT division_id FROM hrm_profiles WHERE id = $1', [validUserId]);
      if (divRes.rows.length > 0) {
        validDivisionId = divRes.rows[0].division_id;
      }
    }

    // 1. Insert disciplinary breach record
    const insViol = `
      INSERT INTO hrm_perimeter_violations (
        user_id, attendance_id, division_id, violation_date, distance_meters,
        exit_latitude, exit_longitude, duration_outside_minutes, status, notes
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9)
      RETURNING *;
    `;
    const violResult = await client.query(insViol, [
      validUserId,
      validAttendanceId,
      validDivisionId,
      today,
      distanceMeters != null ? distanceMeters : null,
      latitude != null ? latitude : null,
      longitude != null ? longitude : null,
      durationOutsideMinutes || 1,
      notes || 'Meninggalkan area kantor tanpa izin dinas luar aktif saat jam kerja',
    ]);

    // 2. Lock employee attendance and mark perimeter breached
    if (validAttendanceId) {
      await client.query(`
        UPDATE hrm_attendances SET
          is_locked = true,
          is_perimeter_breached = true,
          perimeter_breach_count = COALESCE(perimeter_breach_count, 0) + 1,
          time_outside_minutes = COALESCE(time_outside_minutes, 0) + $1,
          updated_at = NOW()
        WHERE id = $2;
      `, [durationOutsideMinutes || 1, validAttendanceId]);
    } else {
      await client.query(`
        UPDATE hrm_attendances SET
          is_locked = true,
          is_perimeter_breached = true,
          perimeter_breach_count = COALESCE(perimeter_breach_count, 0) + 1,
          time_outside_minutes = COALESCE(time_outside_minutes, 0) + $1,
          updated_at = NOW()
        WHERE user_id = $2 AND attendance_date = $3 AND clock_out IS NULL;
      `, [durationOutsideMinutes || 1, validUserId, today]);
    }

    // 3. Create high-priority disciplinary notification
    await client.query(`
      INSERT INTO hrm_notifications (
        user_id, title, message, type, is_read, created_at
      ) VALUES (
        $1,
        'PERINGATAN DISIPLIN: Pelanggaran Perimeter Terdeteksi',
        $2,
        'alert',
        false,
        NOW()
      );
    `, [
      validUserId,
      `Anda terdeteksi meninggalkan lokasi kantor (${Math.round(distanceMeters || 0)}m) pada jam kerja aktif tanpa surat izin resmi. Presensi checkout dinonaktifkan otomatis demi integritas sistem.`,
    ]);

    await client.query('COMMIT');
    console.log(`[Geofence] Disciplinary perimeter breach recorded for user ${validUserId} at ${distanceMeters}m`);
    res.json({ success: true, violation: violResult.rows[0], data: violResult.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Report breach error:', err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

app.post('/api/geofence/resolve-breach', async (req, res) => {
  const { violationId, userId: reqUserId, attendanceId: reqAttId, resolvedBy, resolutionNotes, unlockAttendance } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    let validResolverId = null;
    let resolverName = resolvedBy || 'Superadmin / HRD';
    if (resolvedBy && uuidRegex.test(resolvedBy)) {
      validResolverId = resolvedBy;
    } else if (resolvedBy) {
      const rRes = await client.query(
        'SELECT id, full_name FROM hrm_profiles WHERE id::text = $1 OR LOWER(nip) = LOWER($1) OR LOWER(full_name) = LOWER($1) LIMIT 1',
        [resolvedBy]
      );
      if (rRes.rows.length > 0) {
        validResolverId = rRes.rows[0].id;
        resolverName = rRes.rows[0].full_name || resolverName;
      }
    }

    let viol = null;
    let targetUserId = reqUserId;
    let targetAttId = reqAttId;
    let targetDate = new Date().toISOString().split('T')[0];

    // Coba temukan dan update record pelanggaran resmi di hrm_perimeter_violations
    if (violationId && uuidRegex.test(violationId)) {
      const query = `
        UPDATE hrm_perimeter_violations SET
          status = 'resolved',
          resolution_notes = $1,
          resolved_by = $2,
          resolved_at = NOW(),
          updated_at = NOW()
        WHERE id::text = $3
        RETURNING *;
      `;
      const result = await client.query(query, [resolutionNotes || 'Disetujui oleh atasan / HRD', validResolverId, violationId]);
      if (result.rows.length > 0) {
        viol = result.rows[0];
        targetUserId = targetUserId || viol.user_id;
        targetAttId = targetAttId || viol.attendance_id;
        if (viol.violation_date) targetDate = viol.violation_date;
      }
    } else if (typeof violationId === 'string' && violationId.startsWith('violation-')) {
      const potentialUid = violationId.replace('violation-', '');
      if (uuidRegex.test(potentialUid)) {
        targetUserId = targetUserId || potentialUid;
      }
    }

    // Jika ada pelanggaran aktif untuk targetUserId hari ini, tandai resolved juga
    if (targetUserId) {
      await client.query(`
        UPDATE hrm_perimeter_violations SET
          status = 'resolved',
          resolution_notes = $1,
          resolved_by = $2,
          resolved_at = NOW(),
          updated_at = NOW()
        WHERE user_id = $3 AND status = 'active';
      `, [resolutionNotes || 'Dispensasi Perimeter oleh ' + resolverName, validResolverId, targetUserId]);
    }

    // Selalu buka kunci kehadiran jika diminta (atau default true)
    if (unlockAttendance !== false) {
      const noteAppend = ` [Dispensasi Perimeter oleh ${resolverName}: ${resolutionNotes || 'Disetujui Atasan'}]`;
      if (targetAttId) {
        await client.query(`
          UPDATE hrm_attendances SET
            is_locked = false,
            is_perimeter_breached = false,
            is_remote_unlocked = true,
            remote_unlocked_by = $1,
            remote_unlocked_at = NOW(),
            notes = COALESCE(notes, '') || $2,
            updated_at = NOW()
          WHERE id = $3;
        `, [resolverName, noteAppend, targetAttId]);
      } else if (targetUserId) {
        await client.query(`
          UPDATE hrm_attendances SET
            is_locked = false,
            is_perimeter_breached = false,
            is_remote_unlocked = true,
            remote_unlocked_by = $1,
            remote_unlocked_at = NOW(),
            notes = COALESCE(notes, '') || $2,
            updated_at = NOW()
          WHERE user_id = $3 AND attendance_date = $4;
        `, [resolverName, noteAppend, targetUserId, targetDate]);
      }
    }

    await client.query('COMMIT');
    console.log(`[Geofence] Breach ${violationId || targetUserId} resolved by ${resolverName}`);

    // In-app notification ke karyawan
    if (targetUserId) {
      try {
        await pool.query(
          `INSERT INTO hrm_notifications (user_id, title, message, type, link, is_read, created_at)
           VALUES ($1, $2, $3, 'info', '/dashboard', false, NOW())`,
          [
            targetUserId,
            '🔓 Kunci Presensi Telah Dibuka',
            `Presensi dan pembatasan perimeter Anda telah diizinkan dan dibuka oleh ${resolverName}. Anda sekarang dapat melanjutkan presensi.`
          ]
        );
      } catch (notifErr) {
        console.warn('[Resolve Breach Notif Warn]', notifErr.message);
      }
    }

    res.json({
      success: true,
      message: 'Kunci presensi berhasil dibuka dan dispensasi dicatat',
      violation: viol || { id: violationId, status: 'resolved' },
      data: viol || { id: violationId, status: 'resolved' }
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Resolve breach error:', err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

app.get('/api/geofence/violations', async (req, res) => {
  try {
    const query = `
      SELECT v.*, p.full_name as user_name, p.nip as user_nip, d.name as division_name, r.full_name as resolved_by_name
      FROM hrm_perimeter_violations v
      LEFT JOIN hrm_profiles p ON v.user_id = p.id
      LEFT JOIN hrm_divisions d ON v.division_id = d.id
      LEFT JOIN hrm_profiles r ON v.resolved_by = r.id
      ORDER BY v.detected_at DESC LIMIT 200;
    `;
    const result = await pool.query(query);
    const violations = result.rows.map((v) => ({
      id: v.id,
      userId: v.user_id,
      userName: v.user_name || '',
      nip: v.user_nip || '',
      attendanceId: v.attendance_id,
      divisionId: v.division_id,
      divisionName: v.division_name || '',
      violationDate: v.violation_date ? new Date(v.violation_date).toISOString().split('T')[0] : '',
      detectedAt: v.detected_at,
      distanceMeters: parseFloat(v.distance_meters) || 0,
      exitLatitude: v.exit_latitude ? parseFloat(v.exit_latitude) : null,
      exitLongitude: v.exit_longitude ? parseFloat(v.exit_longitude) : null,
      durationOutsideMinutes: v.duration_outside_minutes || 0,
      status: v.status,
      notes: v.notes || '',
      resolutionNotes: v.resolution_notes || '',
      resolvedBy: v.resolved_by,
      resolvedByName: v.resolved_by_name || '',
      resolvedAt: v.resolved_at,
      createdAt: v.created_at,
    }));
    res.json({ success: true, violations, data: violations });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 4B. BIOMETRIC FACE ENROLLMENT & IDENTITY MANAGEMENT ───────────────────────
app.post('/api/biometrics/enroll', async (req, res) => {
  const { userId, faceDescriptor, enrolledPhoto } = req.body;
  if (!userId || (!faceDescriptor && !enrolledPhoto)) {
    return res.status(400).json({ success: false, error: 'User ID dan foto atau data biometrik wajah wajib disertakan' });
  }
  try {
    let validDescriptor = faceDescriptor ? parseDescriptorRow(faceDescriptor) : null;
    let descriptorStr = validDescriptor ? JSON.stringify(validDescriptor) : null;

    // Ekstraksi otomatis vektor 512-dimensi via InsightFace AI Microservice (Port 5001)
    let aiEmbedding = (validDescriptor && validDescriptor.length === 512) ? validDescriptor : null;
    if (enrolledPhoto) {
      try {
        const aiRes = await fetch(`${FACE_AI_URL}/extract-embedding-json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image_base64: enrolledPhoto })
        });
        if (aiRes.ok) {
          const aiData = await aiRes.json();
          if (aiData.success && Array.isArray(aiData.embedding) && aiData.embedding.length === 512) {
            aiEmbedding = aiData.embedding;
            if (!descriptorStr) {
              descriptorStr = JSON.stringify(aiEmbedding);
            }
            console.log(`[Biometrics] InsightFace 512D embedding generated successfully for user ${userId}`);
          }
        }
      } catch (aiErr) {
        console.warn('[Biometrics] InsightFace extraction warning on enroll:', aiErr.message);
      }
    }

    const query = `
      UPDATE hrm_profiles SET
        is_face_enrolled = true,
        face_descriptor = COALESCE($1, face_descriptor),
        face_enrolled_photo = COALESCE($2, face_enrolled_photo),
        face_embedding = COALESCE($3, face_embedding),
        face_enrolled_at = NOW(),
        avatar_url = COALESCE($2, avatar_url),
        updated_at = NOW()
      WHERE id::text = $4 OR nip = $4 OR LOWER(email) = LOWER($4)
      RETURNING *;
    `;
    const result = await pool.query(query, [descriptorStr, enrolledPhoto || null, aiEmbedding, userId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }
    console.log(`[Biometrics] Master face enrolled successfully for user ${userId} with InsightFace 512D AI`);
    
    // Kirim notifikasi otomatis WhatsApp selamat datang & akun terverifikasi
    sendFaceEnrollmentWelcomeWhatsApp(result.rows[0]).catch(e => console.warn('[Auto WA Enroll Error]:', e.message));

    res.json({ success: true, data: formatUserRow(result.rows[0]), message: 'Wajah master biometrik berhasil didaftarkan (InsightFace 512D)' });
  } catch (err) {
    console.error('Enroll biometrics error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/biometrics/reset/:userId', async (req, res) => {
  const { userId } = req.params;
  try {
    const query = `
      UPDATE hrm_profiles SET
        is_face_enrolled = false,
        face_descriptor = NULL,
        face_enrolled_photo = NULL,
        face_embedding = NULL,
        face_enrolled_at = NULL,
        avatar_url = NULL,
        face_photo_url = NULL,
        updated_at = NOW()
      WHERE id::text = $1 OR nip = $1 OR LOWER(email) = LOWER($1)
      RETURNING *;
    `;
    const result = await pool.query(query, [userId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }
    console.log(`[Biometrics] Master face reset successfully for user ${userId}`);
    res.json({ success: true, data: formatUserRow(result.rows[0]), message: 'Data wajah master berhasil direset' });
  } catch (err) {
    console.error('Reset biometrics error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 5. DIVISIONS (CRUD POSTGRESQL & COORDINATE SYNC) ───────────────────────────
function formatDivisionRow(d) {
  if (!d) return null;
  let allowedPosts = [];
  try {
    allowedPosts = d.allowed_posts ? (typeof d.allowed_posts === 'string' ? JSON.parse(d.allowed_posts) : d.allowed_posts) : [];
  } catch (e) {
    allowedPosts = [];
  }
  return {
    id: d.id,
    code: d.code,
    name: d.name,
    description: d.description || '',
    locationName: d.location_name || '',
    address: d.address || '',
    latitude: d.latitude !== null && d.latitude !== undefined ? parseFloat(d.latitude) : -6.2088,
    longitude: d.longitude !== null && d.longitude !== undefined ? parseFloat(d.longitude) : 106.8456,
    radiusMeters: d.radius_meters || 150,
    polygonCoords: d.polygon_coords ? (typeof d.polygon_coords === 'string' ? JSON.parse(d.polygon_coords) : d.polygon_coords) : null,
    allowedPosts,
    bssidWhitelist: d.bssid_whitelist || '',
    wifiSsid: d.wifi_ssid || '',
    isActive: d.is_active !== false,
  };
}

app.get('/api/divisions', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM hrm_divisions ORDER BY code ASC');
    res.json({ success: true, data: result.rows.map(formatDivisionRow) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/divisions', async (req, res) => {
  const d = req.body;
  try {
    const polygonJson = d.polygonCoords ? (typeof d.polygonCoords === 'string' ? d.polygonCoords : JSON.stringify(d.polygonCoords)) : null;
    const allowedPostsJson = d.allowedPosts !== undefined
      ? (typeof d.allowedPosts === 'string' ? d.allowedPosts : JSON.stringify(d.allowedPosts))
      : (d.allowed_posts !== undefined ? (typeof d.allowed_posts === 'string' ? d.allowed_posts : JSON.stringify(d.allowed_posts)) : '[]');

    const query = `
      INSERT INTO hrm_divisions (
        code, name, description, location_name, address, latitude, longitude, radius_meters, polygon_coords, bssid_whitelist, wifi_ssid, allowed_posts
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
      ON CONFLICT (code) DO UPDATE SET
        name = EXCLUDED.name,
        description = EXCLUDED.description,
        location_name = EXCLUDED.location_name,
        address = EXCLUDED.address,
        latitude = EXCLUDED.latitude,
        longitude = EXCLUDED.longitude,
        radius_meters = EXCLUDED.radius_meters,
        polygon_coords = COALESCE(EXCLUDED.polygon_coords, hrm_divisions.polygon_coords),
        bssid_whitelist = COALESCE(EXCLUDED.bssid_whitelist, hrm_divisions.bssid_whitelist),
        wifi_ssid = COALESCE(EXCLUDED.wifi_ssid, hrm_divisions.wifi_ssid),
        allowed_posts = COALESCE(EXCLUDED.allowed_posts, hrm_divisions.allowed_posts),
        updated_at = NOW()
      RETURNING *;
    `;
    const result = await pool.query(query, [
      d.code ? d.code.trim().toUpperCase() : 'DIV',
      d.name || '',
      d.description || '',
      d.locationName || d.location_name || '',
      d.address || '',
      d.latitude !== undefined ? Number(d.latitude) : -6.2088,
      d.longitude !== undefined ? Number(d.longitude) : 106.8456,
      d.radiusMeters || d.radius_meters || 150,
      polygonJson,
      d.bssidWhitelist || null,
      d.wifiSsid || null,
      allowedPostsJson,
    ]);
    res.json({ success: true, data: formatDivisionRow(result.rows[0]) });
  } catch (err) {
    console.error('Add division error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/divisions/:id', async (req, res) => {
  const { id } = req.params;
  const d = req.body;
  try {
    const polygonJson = d.polygonCoords !== undefined ? (d.polygonCoords ? (typeof d.polygonCoords === 'string' ? d.polygonCoords : JSON.stringify(d.polygonCoords)) : null) : undefined;
    const allowedPostsJson = d.allowedPosts !== undefined
      ? (typeof d.allowedPosts === 'string' ? d.allowedPosts : JSON.stringify(d.allowedPosts))
      : (d.allowed_posts !== undefined ? (typeof d.allowed_posts === 'string' ? d.allowed_posts : JSON.stringify(d.allowed_posts)) : undefined);

    const query = `
      UPDATE hrm_divisions SET
        code = COALESCE($1, code),
        name = COALESCE($2, name),
        description = COALESCE($3, description),
        location_name = COALESCE($4, location_name),
        address = COALESCE($5, address),
        latitude = COALESCE($6, latitude),
        longitude = COALESCE($7, longitude),
        radius_meters = COALESCE($8, radius_meters),
        polygon_coords = COALESCE($9, polygon_coords),
        allowed_posts = COALESCE($10::jsonb, allowed_posts),
        updated_at = NOW()
      WHERE id::text = $11 OR code = $11
      RETURNING *;
    `;
    const result = await pool.query(query, [
      d.code ? d.code.trim().toUpperCase() : null,
      d.name,
      d.description,
      d.locationName !== undefined ? d.locationName : d.location_name,
      d.address,
      d.latitude !== undefined ? Number(d.latitude) : null,
      d.longitude !== undefined ? Number(d.longitude) : null,
      d.radiusMeters !== undefined ? Number(d.radiusMeters) : (d.radius_meters !== undefined ? Number(d.radius_meters) : null),
      polygonJson !== undefined ? polygonJson : null,
      allowedPostsJson !== undefined ? allowedPostsJson : null,
      id,
    ]);
    if (result.rows.length === 0) {
      // If not found by ID or code, try upserting
      const insQuery = `
        INSERT INTO hrm_divisions (
          code, name, description, location_name, address, latitude, longitude, radius_meters, polygon_coords, allowed_posts
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
        RETURNING *;
      `;
      const insRes = await pool.query(insQuery, [
        d.code || 'DIV',
        d.name || 'Divisi',
        d.description || '',
        d.locationName || d.location_name || '',
        d.address || '',
        d.latitude !== undefined ? Number(d.latitude) : -6.2088,
        d.longitude !== undefined ? Number(d.longitude) : 106.8456,
        d.radiusMeters || d.radius_meters || 150,
        polygonJson || null,
        allowedPostsJson || '[]',
      ]);
      return res.json({ success: true, data: formatDivisionRow(insRes.rows[0]) });
    }
    res.json({ success: true, data: formatDivisionRow(result.rows[0]) });
  } catch (err) {
    console.error('Update division error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/divisions/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('DELETE FROM hrm_divisions WHERE id::text = $1 OR code = $1', [id]);
    res.json({ success: true, message: 'Divisi berhasil dihapus dari database' });
  } catch (err) {
    console.error('Delete division error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 5B. SIMULATION & SOSIALISASI VENUE ENDPOINTS ──────────────────────────────────
app.get('/api/simulation/status', async (req, res) => {
  try {
    const divRes = await pool.query(`SELECT * FROM hrm_divisions WHERE code = 'DIV-SIM' LIMIT 1`);
    const div = divRes.rows[0] || null;
    
    // Hitung log presensi simulasi yang tercatat hari ini
    const countRes = await pool.query(
      `SELECT COUNT(*) FROM hrm_attendances 
       WHERE (is_simulation = true OR notes LIKE '%[SIMULASI%') 
         AND attendance_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date`
    );
    const count = parseInt(countRes.rows[0]?.count || 0, 10);

    res.json({
      success: true,
      data: {
        division: div ? formatDivisionRow(div) : null,
        simulationAttendanceCountToday: count,
        isActive: Boolean(div && div.is_active === true)
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/simulation/toggle', async (req, res) => {
  const { isActive } = req.body;
  try {
    const nextState = Boolean(isActive);
    const result = await pool.query(
      `UPDATE hrm_divisions SET is_active = $1, updated_at = NOW() WHERE code = 'DIV-SIM' RETURNING *`,
      [nextState]
    );
    const div = result.rows[0];
    res.json({
      success: true,
      message: nextState ? '🎯 Sesi Simulasi Sosialisasi DIAKTIFKAN!' : '🔒 Sesi Simulasi Sosialisasi DINONAKTIFKAN!',
      data: {
        division: div ? formatDivisionRow(div) : null,
        isActive: nextState
      }
    });
  } catch (err) {
    console.error('Toggle simulation error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/simulation/venue', async (req, res) => {
  const { latitude, longitude, radiusMeters, locationName, address } = req.body;
  try {
    const lat = latitude !== undefined ? parseFloat(latitude) : -4.78236486;
    const lng = longitude !== undefined ? parseFloat(longitude) : 119.57192181;
    const rad = radiusMeters !== undefined ? parseInt(radiusMeters, 10) : 300;
    const locName = locationName || 'Venue Acara / Ruang Sosialisasi';
    const addr = address || 'Lokasi Presentasi & Sosialisasi PT FRP';

    const query = `
      INSERT INTO hrm_divisions (
        code, name, description, location_name, address, latitude, longitude, radius_meters
      ) VALUES ('DIV-SIM', 'Divisi Uji Coba & Simulasi Sosialisasi', 'Divisi khusus sesi presentasi dan simulasi presensi wajah & lokasi karyawan tanpa batasan jadwal', $1, $2, $3, $4, $5)
      ON CONFLICT (code) DO UPDATE SET
        location_name = EXCLUDED.location_name,
        address = EXCLUDED.address,
        latitude = EXCLUDED.latitude,
        longitude = EXCLUDED.longitude,
        radius_meters = EXCLUDED.radius_meters,
        updated_at = NOW()
      RETURNING *;
    `;
    const result = await pool.query(query, [locName, addr, lat, lng, rad]);
    res.json({
      success: true,
      message: 'Titik koordinat venue simulasi berhasil diperbarui!',
      data: formatDivisionRow(result.rows[0])
    });
  } catch (err) {
    console.error('Update simulation venue error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/simulation/clean-logs', async (req, res) => {
  try {
    const delRes = await pool.query(
      `DELETE FROM hrm_attendances 
       WHERE is_simulation = true OR notes LIKE '%[SIMULASI%'
       RETURNING id;`
    );
    res.json({
      success: true,
      deletedCount: delRes.rowCount,
      message: `${delRes.rowCount} rekaman presensi simulasi berhasil dibersihkan dari database!`
    });
  } catch (err) {
    console.error('Clean simulation logs error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 6. OFFICE LOCATION (GEOFENCE PUSAT) ─────────────────────────────────────────
function formatOfficeRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    latitude: row.latitude !== null && row.latitude !== undefined ? parseFloat(row.latitude) : -6.2088,
    longitude: row.longitude !== null && row.longitude !== undefined ? parseFloat(row.longitude) : 106.8456,
    radiusMeters: row.radius_meters || 100,
    isActive: row.is_active,
    bssidWhitelist: row.bssid_whitelist || '',
    wifiSsid: row.wifi_ssid || '',
  };
}

app.get('/api/office', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM hrm_office_locations WHERE is_active = true LIMIT 1');
    res.json({ success: true, data: formatOfficeRow(result.rows[0]) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/office', async (req, res) => {
  const { name, address, latitude, longitude, radiusMeters, bssidWhitelist, wifiSsid } = req.body;
  try {
    const query = `
      UPDATE hrm_office_locations SET
        name = COALESCE($1, name),
        address = COALESCE($2, address),
        latitude = COALESCE($3, latitude),
        longitude = COALESCE($4, longitude),
        radius_meters = COALESCE($5, radius_meters),
        bssid_whitelist = COALESCE($6, bssid_whitelist),
        wifi_ssid = COALESCE($7, wifi_ssid)
      WHERE is_active = true
      RETURNING *;
    `;
    let result = await pool.query(query, [
      name,
      address,
      latitude !== undefined ? Number(latitude) : null,
      longitude !== undefined ? Number(longitude) : null,
      radiusMeters !== undefined ? Number(radiusMeters) : null,
      bssidWhitelist !== undefined ? bssidWhitelist : null,
      wifiSsid !== undefined ? wifiSsid : null,
    ]);
    if (result.rows.length === 0) {
      const insRes = await pool.query(
        `INSERT INTO hrm_office_locations (name, address, latitude, longitude, radius_meters, is_active, bssid_whitelist, wifi_ssid)
         VALUES ($1, $2, $3, $4, $5, true, $6, $7) RETURNING *;`,
        [name || 'Kantor Pusat', address || '', latitude || -6.2088, longitude || 106.8456, radiusMeters || 100, bssidWhitelist || '', wifiSsid || '']
      );
      result = insRes;
    }
    res.json({ success: true, data: formatOfficeRow(result.rows[0]) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 7. COMPANY PROFILE ────────────────────────────────────────────────────────
app.put('/api/company', async (req, res) => {
  const c = req.body;
  try {
    const query = `
      UPDATE hrm_company_profile SET
        company_name = COALESCE($1, company_name),
        short_name = COALESCE($2, short_name),
        legal_type = COALESCE($3, legal_type),
        business_sector = COALESCE($4, business_sector),
        address = COALESCE($5, address),
        city = COALESCE($6, city),
        province = COALESCE($7, province),
        postal_code = COALESCE($8, postal_code),
        phone = COALESCE($9, phone),
        email = COALESCE($10, email),
        website = COALESCE($11, website),
        director_name = COALESCE($12, director_name),
        hr_manager_name = COALESCE($13, hr_manager_name),
        updated_at = NOW()
      WHERE id = 'company-main' OR id IS NOT NULL
      RETURNING *;
    `;
    const result = await pool.query(query, [
      c.companyName,
      c.shortName,
      c.legalType,
      c.businessSector,
      c.address,
      c.city,
      c.province,
      c.postalCode,
      c.phone,
      c.email,
      c.website,
      c.directorName,
      c.hrManagerName,
    ]);
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 8. LEAVE REQUESTS (PENGAJUAN IZIN & CUTI) ────────────────────────────────
// NOTE: Duplicate route removed — definitive route with quota data is below at /api/leaves.

// ─── LEAVE BALANCE ENDPOINT — Flutter fetches fresh quota per karyawan ─────────
app.get('/api/leaves/balance', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const { userId } = req.query;
  if (!userId) return res.status(400).json({ success: false, error: 'userId wajib diisi' });
  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const uRes = await pool.query(
        'SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1',
        [userId]
      );
      if (uRes.rows.length > 0) validUserId = uRes.rows[0].id;
    }
    const profileRes = await pool.query(
      'SELECT id, nip, email, full_name, annual_leave_quota, used_leave_days FROM hrm_profiles WHERE id = $1 LIMIT 1',
      [validUserId]
    );
    if (profileRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }
    const p = profileRes.rows[0];
    const frpGroup = classifyFrpGroup(p);
    const leavePeriodStart = frpGroup === 'SHIPMENT' ? '2027-01-01' : '2026-10-01';
    let quota = parseInt(p.annual_leave_quota || 12, 10);
    let used = parseInt(p.used_leave_days || 0, 10);

    // Sinkronkan used_leave_days realtime dari ledger + pengajuan cuti tahunan aktif agar 100% konsisten dengan Rekap Admin
    if (frpGroup !== 'OTHER') {
      used = await recalculateUserLeaveUsedDays(pool, p.id);
    }

    const pendingRes = await pool.query(`
      SELECT COALESCE(SUM(total_days), 0) AS pending_days
      FROM hrm_leave_requests
      WHERE user_id = $1
        AND LOWER(leave_type) IN ('cuti_tahunan', 'annual_leave', 'cuti')
        AND status = 'pending'
        AND start_date >= $2::date
    `, [p.id, leavePeriodStart]);
    const pendingLeaveDays = parseInt(pendingRes.rows[0]?.pending_days || 0, 10);

    const frpGroupLabel = frpGroup === 'SHIPMENT'
      ? 'Shipment Operasional (Kuota 12 Hari)'
      : frpGroup === 'RUMAH TANGGA'
      ? 'Rumah Tangga & Wisma (Kuota 12 Hari)'
      : frpGroup === 'KARYAWAN TETAP'
      ? 'Karyawan Tetap (Kuota 12 Hari)'
      : `Karyawan Reguler (Kuota ${quota} Hari)`;

    // ⚡ ATURAN RESMI PT FRP: Lembur dihitung & dibayarkan adalah BULAN MUNDUR (N-1)
    // Serta DILARANG menampilkan informasi nominal kompensasi rupiah di PWA karyawan
    const now = new Date();
    const prevMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prevMonthStart = `${prevMonthDate.getFullYear()}-${String(prevMonthDate.getMonth() + 1).padStart(2, '0')}-01`;
    const otRes = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'approved') as approved_count,
         COALESCE(SUM(duration_hours) FILTER (WHERE status = 'approved'), 0) as approved_hours
       FROM hrm_overtime_records
       WHERE user_id = $1
         AND DATE_TRUNC('month', date) = DATE_TRUNC('month', $2::date)`,
      [validUserId, prevMonthStart]
    );
    const ot = otRes.rows[0];

    // ⚡ Lembur Bulan Berjalan (misal: November 2026) secara realtime tersinkron
    const curMonthDate = new Date(now.getFullYear(), now.getMonth(), 1);
    const curMonthStart = `${curMonthDate.getFullYear()}-${String(curMonthDate.getMonth() + 1).padStart(2, '0')}-01`;
    const curOtRes = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'approved') as approved_count,
         COALESCE(SUM(duration_hours) FILTER (WHERE status = 'approved'), 0) as approved_hours
       FROM hrm_overtime_records
       WHERE user_id = $1
         AND DATE_TRUNC('month', date) = DATE_TRUNC('month', $2::date)`,
      [validUserId, curMonthStart]
    );
    const curOt = curOtRes.rows[0];

    // Karyawan Tetap (Aturan 11): DILARANG LEMBUR (SPKL = Rp 0, 0 Jam)
    const isExemptLeader = frpGroup === 'KARYAWAN TETAP';
    const approvedPrevHours = isExemptLeader ? 0 : parseFloat(ot?.approved_hours || 0);
    const approvedPrevCount = isExemptLeader ? 0 : parseInt(ot?.approved_count || 0, 10);
    const approvedCurHours = isExemptLeader ? 0 : parseFloat(curOt?.approved_hours || 0);
    const approvedCurCount = isExemptLeader ? 0 : parseInt(curOt?.approved_count || 0, 10);

    const monthlyInfo = await getUserLeaveMonthlyBreakdown(pool, p);

    res.json({
      success: true,
      data: {
        annualLeaveQuota: quota,
        usedLeaveDays: used,
        pendingLeaveDays,
        approvedLeaveDays: Math.max(0, used - pendingLeaveDays),
        remainingLeaveDays: Math.max(0, quota - used),
        frpGroup,
        frpGroupLabel,
        months: monthlyInfo.months,
        monthlyBreakdown: monthlyInfo.monthlyBreakdown,
        // Lembur bulan mundur (approved) - Tanpa nominal rupiah untuk privasi karyawan
        overtimeThisMonth: {
          approvedCount: approvedPrevCount,
          approvedHours: approvedPrevHours,
          approvedCompensation: 0, // Informasi nominal disembunyikan dari PWA karyawan
          month: `${prevMonthDate.getFullYear()}-${String(prevMonthDate.getMonth() + 1).padStart(2, '0')}`,
          cycle: 'bulan_mundur',
        },
        // Update lembur bulan berjalan (November 2026) secara realtime di PWA karyawan
        overtimeCurrentMonth: {
          approvedCount: approvedCurCount,
          approvedHours: approvedCurHours,
          month: `${curMonthDate.getFullYear()}-${String(curMonthDate.getMonth() + 1).padStart(2, '0')}`,
          cycle: 'bulan_berjalan',
        },
      },
    });
  } catch (err) {
    console.error('[LeaveBalance] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/leaves/correct-quota - Fitur Koreksi Hak & Saldo Cuti Karyawan Realtime
app.post('/api/leaves/correct-quota', async (req, res) => {
  try {
    const { userId, annualLeaveQuota, usedLeaveDays, reason, operatorName } = req.body;
    if (!userId) {
      return res.status(400).json({ success: false, error: 'userId wajib diisi' });
    }

    const cleanQuota = annualLeaveQuota !== undefined && annualLeaveQuota !== null && !isNaN(annualLeaveQuota) ? parseInt(annualLeaveQuota, 10) : null;
    const cleanUsed = usedLeaveDays !== undefined && usedLeaveDays !== null && !isNaN(usedLeaveDays) ? parseInt(usedLeaveDays, 10) : null;

    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const uRes = await pool.query(
        'SELECT id FROM hrm_profiles WHERE LOWER(TRIM(email)) = LOWER(TRIM($1)) OR LOWER(TRIM(nip)) = LOWER(TRIM($1)) OR id::text = $1 LIMIT 1',
        [userId]
      );
      if (uRes.rows.length > 0) validUserId = uRes.rows[0].id;
    }

    const beforeRes = await pool.query(
      'SELECT id, nip, email, annual_leave_quota, used_leave_days FROM hrm_profiles WHERE id = $1 LIMIT 1',
      [validUserId]
    );
    if (beforeRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }
    const beforeProf = beforeRes.rows[0];
    const prevUsed = classifyFrpGroup(beforeProf) !== 'OTHER'
      ? await recalculateUserLeaveUsedDays(pool, validUserId)
      : Number(beforeProf.used_leave_days || 0);

    const updateRes = await pool.query(`
      UPDATE hrm_profiles
      SET annual_leave_quota = COALESCE($1::integer, annual_leave_quota),
          used_leave_days = COALESCE($2::integer, used_leave_days),
          updated_at = NOW()
      WHERE id = $3
      RETURNING id, full_name, nip, annual_leave_quota, used_leave_days;
    `, [cleanQuota, cleanUsed, validUserId]);

    const updated = updateRes.rows[0];
    if (cleanUsed !== null && cleanUsed !== prevUsed) {
      const delta = cleanUsed - prevUsed;
      const nowWita = new Date(Date.now() + 8 * 3600 * 1000);
      const monthKey = nowWita.toISOString().slice(0, 7);
      await pool.query(`
        INSERT INTO hrm_leave_ledger (user_id, leave_request_id, month_key, entry_type, days_delta, notes, created_by)
        VALUES ($1, NULL, $2, 'MANUAL_ADJUSTMENT', $3, $4, $5)
      `, [
        validUserId,
        monthKey,
        delta,
        reason || 'Koreksi resmi saldo cuti Superadmin',
        operatorName || 'Superadmin',
      ]).catch((e) => console.warn('[LeaveCorrection Ledger Note]:', e.message));
    }

    // Catat notifikasi / audit trail
    try {
      await pool.query(`
        INSERT INTO hrm_notifications (user_id, title, message, type, is_read, created_at)
        VALUES ($1, $2, $3, 'system', false, NOW());
      `, [
        validUserId,
        'Koreksi Saldo Cuti Karyawan',
        `Saldo cuti Anda telah disesuaikan oleh ${operatorName || 'Superadmin'}: Hak Kuota ${annualLeaveQuota} Hari, Cuti Terpakai ${usedLeaveDays} Hari. Alasan: ${reason || 'Koreksi resmi data cuti'}.`
      ]);
    } catch (e) {
      // ignore notification error
    }

    res.json({
      success: true,
      message: 'Koreksi saldo cuti berhasil disimpan ke PostgreSQL',
      data: {
        id: updated.id,
        fullName: updated.full_name,
        nip: updated.nip,
        annualLeaveQuota: parseInt(updated.annual_leave_quota, 10),
        usedLeaveDays: parseInt(updated.used_leave_days, 10),
        remainingLeaveDays: Math.max(0, parseInt(updated.annual_leave_quota, 10) - parseInt(updated.used_leave_days, 10)),
      }
    });
  } catch (err) {
    console.error('[LeaveCorrection] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT & POST /api/leaves/monthly-revision - Revisi data cuti karyawan per bulan oleh Admin/Superadmin
const handleMonthlyLeaveRevision = async (req, res) => {
  try {
    const { userId, monthlyValues, reason, operatorName } = req.body || {};
    const result = await reviseUserMonthlyLeaves(pool, {
      userId,
      monthlyValues,
      reason,
      operatorName,
    });
    const recap = await buildExecutiveLeaveRecap(pool);
    res.json({
      success: true,
      message: result.changes.length > 0
        ? `Revisi cuti bulanan ${result.fullName} berhasil disimpan (${result.changes.length} bulan diperbarui).`
        : `Tidak ada perubahan angka cuti untuk ${result.fullName}.`,
      data: result,
      recap,
    });
  } catch (err) {
    const msg = err?.message || 'Gagal menyimpan revisi cuti bulanan';
    const status = msg.includes('tidak ditemukan') ? 404 : (msg.includes('wajib') || msg.includes('valid') || msg.includes('harus') ? 400 : 500);
    console.error('[MonthlyLeaveRevision] Error:', msg);
    res.status(status).json({ success: false, error: msg });
  }
};
app.put('/api/leaves/monthly-revision', handleMonthlyLeaveRevision);
app.post('/api/leaves/monthly-revision', handleMonthlyLeaveRevision);

// POST /api/leaves/monthly-cell-save - Simpan nilai 1 sel cuti bulanan langsung dari form matriks input
app.post('/api/leaves/monthly-cell-save', async (req, res) => {
  try {
    const { userId, monthKey, days, reason, operatorName } = req.body || {};
    if (!userId || !monthKey) {
      return res.status(400).json({ success: false, error: 'userId dan monthKey wajib diisi' });
    }
    const cleanDays = parseInt(days, 10);
    if (isNaN(cleanDays) || cleanDays < 0 || cleanDays > 31) {
      return res.status(400).json({ success: false, error: 'Jumlah hari harus berupa bilangan bulat 0..31' });
    }
    const result = await reviseUserMonthlyLeaves(pool, {
      userId,
      monthlyValues: { [monthKey]: cleanDays },
      reason: reason || `Input langsung dari Form Matriks Cuti (${monthKey})`,
      operatorName: operatorName || 'Super Administrator',
    });
    res.json({
      success: true,
      message: `Cuti bulan ${monthKey} untuk ${result.fullName} berhasil diperbarui (${cleanDays} hari).`,
      data: result,
    });
  } catch (err) {
    console.error('[MonthlyCellSave] Error:', err.message);
    const msg = err?.message || 'Gagal menyimpan sel cuti';
    const status = msg.includes('tidak ditemukan') ? 404 : (msg.includes('wajib') || msg.includes('valid') || msg.includes('harus') ? 400 : 500);
    res.status(status).json({ success: false, error: msg });
  }
});

// GET /api/leaves/executive-recap - Rekapan Cuti Resmi Pimpinan (Rumah Tangga 12h, Shipment 9h, Karyawan Tetap)
app.get('/api/leaves/executive-recap', async (req, res) => {
  try {
    const recap = await buildExecutiveLeaveRecap(pool);
    res.json({ success: true, data: recap });
  } catch (err) {
    console.error('[ExecutiveLeaveRecap] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/leaves/sync-baselines - Sinkronisasi ulang baseline & kalkulasi saldo cuti seluruh karyawan
app.post('/api/leaves/sync-baselines', async (req, res) => {
  try {
    const count = await seedOfficialLeaveBaselines(pool);
    const recap = await buildExecutiveLeaveRecap(pool);
    res.json({ success: true, syncedCount: count, data: recap, message: `Baseline & saldo cuti ${count} personil berhasil disinkronkan.` });
  } catch (err) {
    console.error('[SyncLeaveBaselines] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── HELPER: BROADCAST SYSTEM & ROLE NOTIFICATIONS ─────────────────────────
async function broadcastNotification({
  title,
  message,
  type = 'info',
  recipientRoles = [],
  targetUserId = null,
  link = null,
  metadata = {},
  divisionId = null,   // if set, kepala_regu notifications are scoped to this division
}) {
  try {
    // 1. Send to specific user if provided
    if (targetUserId) {
      let validTargetId = targetUserId;
      if (!UUID_REGEX.test(targetUserId)) {
        const uRes = await pool.query(
          'SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1',
          [targetUserId]
        );
        if (uRes.rows.length > 0) validTargetId = uRes.rows[0].id;
      }
      if (UUID_REGEX.test(validTargetId)) {
        await pool.query(
          `INSERT INTO hrm_notifications (user_id, title, message, type, link, metadata, is_read, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, false, NOW());`,
          [validTargetId, title, message, type, link, JSON.stringify(metadata)]
        );
      }
    }

    // 2. Broadcast to roles
    if (recipientRoles && recipientRoles.length > 0) {
      for (const role of recipientRoles) {
        const normalizedRole = role.toLowerCase().replace(/\s+/g, '_');

        // Special handling for kepala_regu: if divisionId provided,
        // send to the SPECIFIC kepala_regu(s) responsible for that division
        if ((normalizedRole === 'kepala_regu' || normalizedRole === 'kepalaregu') && divisionId) {
          // Find kepala_regu users who are assigned to employees in this division
          const krRes = await pool.query(`
            SELECT DISTINCT p.id FROM hrm_profiles p
            LEFT JOIN hrm_roles r ON p.role_id = r.id
            WHERE (LOWER(r.name) = 'kepala_regu' OR LOWER(r.name) = 'kepalaregu')
              AND p.is_active = true
              AND (
                p.division_id = $1
                OR EXISTS (
                  SELECT 1 FROM hrm_profiles emp
                  WHERE emp.kepala_regu_id = p.id AND emp.division_id = $1
                )
              )
          `, [divisionId]);

          for (const kr of krRes.rows) {
            await pool.query(
              `INSERT INTO hrm_notifications (user_id, title, message, type, link, metadata, is_read, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, false, NOW());`,
              [kr.id, title, message, type, link, JSON.stringify(metadata)]
            );
          }
          // Also insert a role-wide notification for division context
          await pool.query(
            `INSERT INTO hrm_notifications (recipient_role, division_id, title, message, type, link, metadata, is_read, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, false, NOW());`,
            [normalizedRole, divisionId, title, message, type, link, JSON.stringify(metadata)]
          );
        } else {
          // Standard role broadcast (global — no division filter)
          await pool.query(
            `INSERT INTO hrm_notifications (recipient_role, title, message, type, link, metadata, is_read, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, false, NOW());`,
            [normalizedRole, title, message, type, link, JSON.stringify(metadata)]
          );
        }
      }
    }
  } catch (err) {
    console.error('[Notification] Error broadcasting notification:', err.message);
  }
}

// ─── 7.5. NATIONAL PUBLIC HOLIDAYS (SKB 3 MENTERI) ─────────────────────────
app.get('/api/holidays', async (req, res) => {
  try {
    const { year, month } = req.query;
    let query = `SELECT id, holiday_date as "date", holiday_name as "name", holiday_type as "type", description, year FROM hrm_national_holidays`;
    const params = [];
    const conditions = [];

    if (year) {
      params.push(parseInt(year, 10));
      conditions.push(`year = $${params.length}`);
    }
    if (month && year) {
      const monthStr = String(month).padStart(2, '0');
      const startStr = `${year}-${monthStr}-01`;
      const endStr = `${year}-${monthStr}-31`;
      params.push(startStr, endStr);
      conditions.push(`holiday_date BETWEEN $${params.length - 1} AND $${params.length}`);
    }

    if (conditions.length > 0) {
      query += ` WHERE ` + conditions.join(' AND ');
    }
    query += ` ORDER BY holiday_date ASC`;

    const result = await pool.query(query, params);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error('[Holidays API] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/holidays/check/:date', async (req, res) => {
  try {
    const { date } = req.params;
    const result = await pool.query(
      `SELECT id, holiday_date as "date", holiday_name as "name", holiday_type as "type" 
       FROM hrm_national_holidays 
       WHERE holiday_date = $1 LIMIT 1`,
      [date]
    );
    if (result.rows.length > 0) {
      res.json({ success: true, isHoliday: true, holiday: result.rows[0] });
    } else {
      res.json({ success: true, isHoliday: false, holiday: null });
    }
  } catch (err) {
    console.error('[Holiday Check API] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 8. LEAVE REQUESTS (PENGAJUAN IZIN / CUTI / SAKIT) ───────────────────────
app.get('/api/leaves', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const { userId, status, divisionId } = req.query;
  try {
    let query = `
      SELECT l.*, 
             TO_CHAR(l.start_date, 'YYYY-MM-DD') as "startDate",
             TO_CHAR(l.end_date, 'YYYY-MM-DD') as "endDate",
             l.leave_type as "leaveType",
             l.user_id as "userId",
             p.full_name as user_name, 
             p.full_name as "userName",
             p.nip as user_nip, 
             p.nip as "userNip",
             d.name as division_name,
             p.annual_leave_quota, p.used_leave_days, p.division_id as user_division_id,
             ap.full_name as approver_name,
             sp.phone as substitute_phone, sp.full_name as sub_profile_name, sp.nip as sub_profile_nip,
             COALESCE((
               SELECT json_agg(json_build_object(
                 'id', ds.id,
                 'dutyDate', ds.duty_date,
                 'daySequence', ds.day_sequence,
                 'substituteId', ds.substitute_id,
                 'substituteName', ds.substitute_name,
                 'substituteNip', ds.substitute_nip,
                 'substitutePhone', ds.substitute_phone,
                 'compensationAmount', ds.compensation_amount,
                 'confirmationStatus', ds.confirmation_status
               ) ORDER BY ds.duty_date ASC)
               FROM hrm_leave_daily_substitutes ds
               WHERE ds.leave_request_id = l.id
             ), '[]'::json) as daily_substitutes
      FROM hrm_leave_requests l
      JOIN hrm_profiles p ON l.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_profiles ap ON l.approved_by = ap.id
      LEFT JOIN hrm_profiles sp ON l.substitute_id = sp.id
    `;
    const params = [];
    const conditions = [];
    // Rekapan hanya mencakup karyawan dengan NIP berawalan FR
    if (!userId) {
      conditions.push(`UPPER(REPLACE(REPLACE(p.nip, ' ', ''), '.', '')) LIKE 'FR%'`);
    }

    if (userId) {
      params.push(userId);
      conditions.push(`(l.user_id::text = $${params.length} OR LOWER(p.email) = LOWER($${params.length}) OR LOWER(p.nip) = LOWER($${params.length}))`);
    }
    if (status && status !== 'all') {
      params.push(status);
      conditions.push(`l.status = $${params.length}`);
    }
    if (divisionId) {
      params.push(divisionId);
      conditions.push(`p.division_id::text = $${params.length}`);
    }
    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }
    query += ' ORDER BY l.created_at DESC LIMIT 200';
    const result = await pool.query(query, params);
    res.json({ success: true, data: result.rows.map(sanitizeLeaveRow) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Stream lampiran cuti/izin on-demand dengan cache HTTP
app.get('/api/leaves/:id/attachment', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT attachment_url FROM hrm_leave_requests WHERE id::text = $1 LIMIT 1',
      [req.params.id]
    );
    return streamBase64Media(req, res, result.rows[0]?.attachment_url, 'lv', req.params.id, 'Lampiran tidak ditemukan');
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── SMART RELIEF VACANCY ENGINE (AI SMART MATCHING 4 TIERS - DAILY 1-SUBSTITUTE LIMIT) ────────────────
const INDO_DAY_NAMES_HRM = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

function getDatesRangeHelper(startStr, endStr) {
  const dates = [];
  try {
    const s = new Date(startStr);
    const e = new Date(endStr);
    if (isNaN(s.getTime()) || isNaN(e.getTime())) {
      return [startStr || new Date().toISOString().split('T')[0]];
    }
    const cur = new Date(s);
    let count = 0;
    while (cur <= e && count < 31) {
      dates.push(cur.toISOString().split('T')[0]);
      cur.setDate(cur.getDate() + 1);
      count++;
    }
  } catch (_) {
    return [startStr];
  }
  return dates.length > 0 ? dates : [startStr];
}

async function evaluateCandidatesForSingleDate({
  validApplicantId,
  targetDate,
  applicantDivId,
  applicantName,
  applicantGroup,
  applicantPosts,
  allocatedSubstituteIds
}) {
  const query = `
    SELECT p.id, p.nip, p.full_name, p.phone, p.email, p.division_id, 
           COALESCE(d.name, 'Operasional') as division_name,
           p.placement_location, p.job_title,
           s.name as default_shift_name, s.start_time as default_shift_start, s.end_time as default_shift_end,
           es.shift_code, es.shift_name, es.is_off, es.start_time, es.end_time,
           COALESCE(sp.hourly_overtime_rate, 23381.79) as hourly_overtime_rate,
           COALESCE((SELECT SUM(o.duration_hours) FROM hrm_overtime_records o 
                     WHERE o.user_id = p.id AND o.status = 'approved' 
                     AND DATE_TRUNC('month', o.date) = DATE_TRUNC('month', $2::date)), 0) as ot_hours_month,
           EXISTS (
             SELECT 1 FROM hrm_leave_daily_substitutes lds
             WHERE lds.substitute_id = p.id
               AND lds.duty_date IN (($2::date - INTERVAL '1 day')::date, ($2::date + INTERVAL '1 day')::date)
             UNION
             SELECT 1 FROM hrm_shift_substitutions ss
             WHERE ss.relief_user_id = p.id
               AND ss.status = 'approved'
               AND ss.duty_date IN (($2::date - INTERVAL '1 day')::date, ($2::date + INTERVAL '1 day')::date)
           ) as has_adjacent_relief_duty
    FROM hrm_profiles p
    LEFT JOIN hrm_divisions d ON p.division_id = d.id
    LEFT JOIN hrm_shifts s ON p.shift_id = s.id
    LEFT JOIN hrm_employee_schedules es ON es.user_id = p.id AND es.schedule_date = $2::date
    LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
    WHERE p.id::text != $1 
      AND p.is_active = true
      AND NOT EXISTS (
        SELECT 1 FROM hrm_leave_requests lr
        WHERE lr.user_id = p.id
          AND lr.status IN ('approved', 'pending')
          AND (lr.start_date <= $2::date AND lr.end_date >= $2::date)
      )
      AND NOT EXISTS (
        SELECT 1 FROM hrm_attendances a
        WHERE a.user_id = p.id
          AND a.attendance_date = $2::date
          AND a.status IN ('cuti', 'izin', 'sakit')
      )
    ORDER BY (p.division_id::text = $3) DESC, p.full_name ASC;
  `;

  const result = await pool.query(query, [
    validApplicantId || '00000000-0000-0000-0000-000000000000',
    targetDate,
    applicantDivId ? String(applicantDivId) : ''
  ]);

  const ranked = [];
  const offDutyList = [];
  const differentShiftList = [];
  const extendedShiftList = [];
  const shiftTransitionList = [];

  const sameDivOff = [];
  const sameDivShift = [];
  const globalAll = [];

  for (const row of result.rows) {
    let candGroup = classifyFrpGroup(row);
    if (candGroup === 'OTHER') {
      const dName = String(row.division_name || row.placement_location || '').toLowerCase();
      if (dName.includes('rumah tangga') || dName.includes('wisma') || dName.includes('biring ere') || dName.includes('biringere')) {
        candGroup = 'RUMAH TANGGA';
      } else if (dName.includes('shipment') || dName.includes('timbangan') || dName.includes('bontoa') || dName.includes('maccini')) {
        candGroup = 'SHIPMENT';
      }
    }

    // ─── ATURAN KETAT: ISOLASI KELOMPOK (SHIPMENT HANYA SHIPMENT, RUMAH TANGGA HANYA RUMAH TANGGA) ───
    if (applicantGroup === 'SHIPMENT' && candGroup !== 'SHIPMENT') {
      continue;
    }
    if (applicantGroup === 'RUMAH TANGGA' && candGroup !== 'RUMAH TANGGA') {
      continue;
    }
    if (applicantGroup === 'KARYAWAN TETAP' && candGroup !== 'KARYAWAN TETAP') {
      continue;
    }

    const isSameDivision = applicantDivId && String(row.division_id) === String(applicantDivId);
    const isOff = row.is_off === true || row.shift_code === 'OFF' || (!row.shift_code && !row.default_shift_name);
    const currentShift = isOff ? 'Libur / Off Duty' : (row.shift_name || row.default_shift_name || 'Shift Reguler');
    const otMonth = parseFloat(row.ot_hours_month || 0);

    let cleanPhone = (row.phone || '').replace(/\D/g, '');
    if (cleanPhone.startsWith('0')) cleanPhone = '62' + cleanPhone.slice(1);
    if (cleanPhone && !cleanPhone.startsWith('62')) cleanPhone = '62' + cleanPhone;

    let recommendationType = 'shift_transition';
    let baseScore = 65;
    let categoryTitle = 'Prioritas 4: Peralihan Shift';
    let compensationLabel = 'Rotasi Tugas Reguler';

    if (isOff) {
      recommendationType = 'off_duty';
      baseScore = 95;
      categoryTitle = 'Prioritas 1: Sedang Libur / Off-Duty';
      compensationLabel = 'Lembur Resmi Pengganti Pos (SPKL 1 Shift Penuh - 8 Jam)';
    } else {
      const sStart = row.start_time || row.default_shift_start || '07:30';
      const sEnd = row.end_time || row.default_shift_end || '15:30';
      const isAdjacent = (sStart.startsWith('15:') || sEnd.startsWith('15:') || sStart.startsWith('22:') || sEnd.startsWith('22:') || sEnd.startsWith('07:'));
      if (isAdjacent) {
        recommendationType = 'extended_shift';
        baseScore = 75;
        categoryTitle = 'Prioritas 3: Karyawan Lanjut Shift';
        compensationLabel = 'Lembur Sambung Shift (SPKL Tambahan)';
      } else {
        recommendationType = 'different_shift';
        baseScore = 85;
        categoryTitle = 'Prioritas 2: Karyawan Beda Shift';
        compensationLabel = 'Tukar Jadwal / Lembur Pengganti';
      }
    }

    let finalScore = baseScore;
    const reasons = [categoryTitle];

    if (isSameDivision) {
      finalScore += 4;
      reasons.push(`Divisi Sama (${row.division_name})`);
    } else {
      reasons.push(`Lintas Divisi (${row.division_name})`);
    }

    if (otMonth === 0) {
      finalScore += 3;
      reasons.push('Pemerataan lembur: 0 jam bulan ini');
    } else if (otMonth > 14) {
      finalScore -= 8;
      reasons.push(`Lembur tinggi (${otMonth} jam)`);
    }

    // ─── ATURAN ANTI-BERTURUT-TURUT: TUGAS PENGGANTI DI HARI BERSEBELAHAN (D-1 atau D+1) ───
    const isConsecutiveConflict = Boolean(row.has_adjacent_relief_duty);
    if (isConsecutiveConflict) {
      finalScore -= 70;
      reasons.unshift('⛔ Bertugas pengganti di hari bersebelahan (Dilarang berturut-turut)');
    }

    // ─── ATURAN 1 HARI = 1 ORANG PENGGANTI (ANTI-KELELAHAN & SINGLE-DAY LIMIT) ───
    const isAlreadyAssignedAnotherDay = allocatedSubstituteIds && allocatedSubstituteIds.has(row.id);
    if (isAlreadyAssignedAnotherDay) {
      finalScore -= 60; // Strong penalty agar merekomendasikan karyawan berbeda tiap hari
      reasons.unshift('⚠️ Sudah dialokasikan di hari lain (Batas Maks 1 Hari Saja)');
    }

    finalScore = Math.max(10, Math.min(99, Math.round(finalScore)));

    const waText = `Halo Rekan *${row.full_name}*, kami dari Tim Pengawas PT FRP.\n\n` +
      `Rekan kerja Anda *${applicantName}* mengajukan cuti/izin untuk tanggal *${targetDate}*.\n` +
      `Sesuai aturan *Zero Vacancy & Batas Tugas 1 Hari*, pos dinas tidak boleh kosong.\n\n` +
      `📋 *Status Anda:* ${categoryTitle}\n` +
      `💰 *Kompensasi:* ${compensationLabel}\n\n` +
      `Apakah Anda bersedia bertugas sebagai *Petugas Pengganti Pos* pada tanggal ${targetDate}? (Tugas ini resmi dan dihitung lembur SPKL 8 Jam).\n` +
      `Mohon konfirmasinya. Terima kasih.`;

    const waConfirmUrl = cleanPhone ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(waText)}` : null;

    const candidate = {
      id: row.id,
      name: row.full_name,
      nip: row.nip || '-',
      phone: row.phone || '',
      divisionId: row.division_id,
      divisionName: row.division_name || 'Operasional',
      shiftName: currentShift,
      isOff,
      recommendationType,
      categoryTitle,
      compensationLabel,
      score: finalScore,
      reasons,
      hourlyOvertimeRate: Number(row.hourly_overtime_rate || 23381.79),
      otHoursMonth: otMonth,
      waConfirmUrl,
      applicantPosts,
      isAlreadyAssignedAnotherDay,
      isConsecutiveConflict
    };

    ranked.push(candidate);
    if (recommendationType === 'off_duty') offDutyList.push(candidate);
    else if (recommendationType === 'different_shift') differentShiftList.push(candidate);
    else if (recommendationType === 'extended_shift') extendedShiftList.push(candidate);
    else shiftTransitionList.push(candidate);

    if (isSameDivision) {
      if (isOff) {
        sameDivOff.push({ ...candidate, category: 'same_div_off', reason: 'Divisi Sama & Sedang Libur/OFF (Kandidat Terbaik)' });
      } else {
        sameDivShift.push({ ...candidate, category: 'same_div_shift', reason: `Divisi Sama (${currentShift})` });
      }
    } else {
      globalAll.push({ ...candidate, category: 'global_all', reason: `Lintas Divisi (${row.division_name || 'Operasional'})` });
    }
  }

  ranked.sort((a, b) => b.score - a.score);
  offDutyList.sort((a, b) => b.score - a.score);
  differentShiftList.sort((a, b) => b.score - a.score);
  extendedShiftList.sort((a, b) => b.score - a.score);
  shiftTransitionList.sort((a, b) => b.score - a.score);

  return { ranked, offDutyList, differentShiftList, extendedShiftList, shiftTransitionList, sameDivOff, sameDivShift, globalAll };
}

async function getSmartReliefRecommendations({ applicantId, startDate, endDate, divisionId, shiftId }) {
  const targetStart = startDate || new Date().toISOString().split('T')[0];
  const targetEnd = endDate || targetStart;

  let validApplicantId = applicantId;
  let applicantName = 'Karyawan Pemohon';
  let applicantDivId = divisionId;
  let applicantShiftId = shiftId;
  let applicantPosts = [];
  let applicantGroup = 'OTHER';

  if (applicantId) {
    const aRes = await pool.query(
      `SELECT p.id, p.full_name, p.nip, p.email, p.division_id, p.shift_id, p.placement_location,
              d.name as division_name
       FROM hrm_profiles p
       LEFT JOIN hrm_divisions d ON p.division_id = d.id
       WHERE p.id::text = $1 OR LOWER(p.email) = LOWER($1) OR LOWER(p.nip) = LOWER($1) LIMIT 1`,
      [applicantId]
    );
    if (aRes.rows.length > 0) {
      const a = aRes.rows[0];
      validApplicantId = a.id;
      applicantName = a.full_name;
      applicantGroup = classifyFrpGroup(a);
      if (applicantGroup === 'OTHER') {
        const dName = String(a.division_name || a.placement_location || '').toLowerCase();
        if (dName.includes('rumah tangga') || dName.includes('wisma') || dName.includes('biring ere') || dName.includes('biringere')) {
          applicantGroup = 'RUMAH TANGGA';
        } else if (dName.includes('shipment') || dName.includes('timbangan') || dName.includes('bontoa') || dName.includes('maccini')) {
          applicantGroup = 'SHIPMENT';
        }
      }
      if (!applicantDivId) applicantDivId = a.division_id;
      if (!applicantShiftId) applicantShiftId = a.shift_id;

      const pRes = await pool.query(
        `SELECT post_code, post_name, latitude, longitude, radius_meters
         FROM hrm_field_assigned_posts 
         WHERE user_id = $1 AND is_active = true`,
        [a.id]
      );
      applicantPosts = pRes.rows;
    }
  }

  const dateList = getDatesRangeHelper(targetStart, targetEnd);
  const allocatedSubstituteIds = new Set();
  const dailySlots = [];

  let combinedAllRanked = [];
  let combinedOffDuty = [];
  let combinedDifferentShift = [];
  let combinedExtendedShift = [];
  let combinedShiftTransition = [];
  let combinedSameDivOff = [];
  let combinedSameDivShift = [];
  let combinedGlobalAll = [];

  for (let idx = 0; idx < dateList.length; idx++) {
    const curDate = dateList[idx];
    const dtObj = new Date(curDate);
    const dayName = INDO_DAY_NAMES_HRM[dtObj.getDay()] || `Hari ke-${idx + 1}`;

    const evalRes = await evaluateCandidatesForSingleDate({
      validApplicantId,
      targetDate: curDate,
      applicantDivId,
      applicantName,
      applicantGroup,
      applicantPosts,
      allocatedSubstituteIds
    });

    // Pilih kandidat terbaik: TIDAK bertugas di hari lain DAN TIDAK ada konflik berturut-turut
    let chosen = evalRes.ranked.find(c => !c.isAlreadyAssignedAnotherDay && !c.isConsecutiveConflict);
    if (!chosen && evalRes.ranked.length > 0) {
      chosen = evalRes.ranked.find(c => !c.isAlreadyAssignedAnotherDay) || evalRes.ranked[0];
    }

    if (chosen) {
      allocatedSubstituteIds.add(chosen.id);
    }

    dailySlots.push({
      date: curDate,
      dayIndex: idx + 1,
      dayName,
      recommendedSubstitute: chosen || null,
      candidates: evalRes.ranked
    });

    if (idx === 0) {
      combinedAllRanked = evalRes.ranked;
      combinedOffDuty = evalRes.offDutyList;
      combinedDifferentShift = evalRes.differentShiftList;
      combinedExtendedShift = evalRes.extendedShiftList;
      combinedShiftTransition = evalRes.shiftTransitionList;
      combinedSameDivOff = evalRes.sameDivOff;
      combinedSameDivShift = evalRes.sameDivShift;
      combinedGlobalAll = evalRes.globalAll;
    }
  }

  return {
    isMultiDay: dateList.length > 1,
    totalDays: dateList.length,
    dailySlots,
    allRanked: combinedAllRanked,
    offDutyList: combinedOffDuty,
    differentShiftList: combinedDifferentShift,
    extendedShiftList: combinedExtendedShift,
    shiftTransitionList: combinedShiftTransition,
    sameDivOff: combinedSameDivOff,
    sameDivShift: combinedSameDivShift,
    globalAll: combinedGlobalAll,
    total: combinedAllRanked.length,
    applicantPosts
  };
}

// ─── HELPER: SYNC APPROVED LEAVE TO DAILY ATTENDANCES ────────────────────────
async function syncLeaveToAttendances(leave) {
  if (!leave || !leave.user_id || !leave.start_date) return;
  try {
    const sDate = new Date(leave.start_date);
    const eDate = new Date(leave.end_date || leave.start_date);
    const lType = String(leave.leave_type || 'cuti').toLowerCase();
    const attStatus = (lType.includes('sakit') || lType.includes('sick'))
      ? 'sakit'
      : (lType.includes('izin') || lType.includes('emergency') || lType.includes('permission') || lType.includes('unpaid') || lType.includes('dinas'))
      ? 'izin'
      : 'cuti';
    const noteText = leave.reason || (attStatus === 'cuti' ? 'Cuti Tahunan Disetujui' : (attStatus === 'sakit' ? 'Izin Sakit (Surat Dokter)' : 'Izin Resmi Disetujui'));

    for (let dt = new Date(sDate); dt <= eDate; dt.setDate(dt.getDate() + 1)) {
      const curDateStr = dt.toISOString().split('T')[0];
      // Lewati hari OFF roster dan tanggal merah: tidak ditandai cuti/izin
      try {
        const holChk = await pool.query(`SELECT 1 FROM hrm_national_holidays WHERE holiday_date = $1::date LIMIT 1`, [curDateStr]);
        if (holChk.rows.length > 0) continue;
        const schedChk = await pool.query(`SELECT is_off, shift_code FROM hrm_employee_schedules WHERE user_id = $1 AND schedule_date = $2::date LIMIT 1`, [leave.user_id, curDateStr]);
        if (schedChk.rows.length > 0) {
          const sc = schedChk.rows[0];
          if (sc.is_off === true || String(sc.shift_code || '').toUpperCase() === 'OFF') continue;
        }
      } catch (_) {}
      const existingLeaveAtt = await pool.query(
        `SELECT id FROM hrm_attendances WHERE user_id = $1 AND attendance_date = $2::date ORDER BY created_at DESC LIMIT 1`,
        [leave.user_id, curDateStr]
      );
      if (existingLeaveAtt.rows.length > 0) {
        const existingAttId = existingLeaveAtt.rows[0].id;
        // GUARD: Jika presensi sudah memiliki clock_in riil (karyawan sudah ceklok),
        // JANGAN hapus data presensi. Catat konflik cuti vs presensi agar admin bisa meninjau.
        const existingCiRes = await pool.query(`SELECT clock_in FROM hrm_attendances WHERE id = $1`, [existingAttId]);
        const hasClockIn = existingCiRes.rows.length > 0 && existingCiRes.rows[0].clock_in != null;
        if (hasClockIn) {
          await pool.query(`
            UPDATE hrm_attendances SET
              notes = COALESCE(notes, '') || ' [KONFLIK: cuti/izin disetujui tetapi presensi clock_in sudah ada - ditinjau admin]',
              updated_at = NOW()
            WHERE id = $1;
          `, [existingAttId]);
          console.warn(`[syncLeaveToAttendances] SKIP wipe: presensi ${existingAttId} user ${leave.user_id} tanggal ${curDateStr} sudah memiliki clock_in, data presensi dipertahankan.`);
        } else {
          await pool.query(`
            UPDATE hrm_attendances SET
              status = $1,
              clock_in = NULL,
              clock_out = NULL,
              photo_in = NULL,
              photo_out = NULL,
              lat_in = NULL,
              long_in = NULL,
              lat_out = NULL,
              long_out = NULL,
              work_duration_minutes = 0,
              late_minutes = 0,
              auto_closed_type = NULL,
              notes = $2,
              is_verified = true,
              is_locked = false,
              is_perimeter_breached = false,
              updated_at = NOW()
            WHERE id = $3;
          `, [attStatus, noteText, existingAttId]);
        }
      } else {
        await pool.query(`
          INSERT INTO hrm_attendances (
            user_id, attendance_date, status, clock_in, clock_out,
            photo_in, photo_out, lat_in, long_in, lat_out, long_out,
            work_duration_minutes, late_minutes, is_verified, is_locked, is_perimeter_breached,
            auto_closed_type, notes, created_at, updated_at
          ) VALUES (
            $1, $2, $3, NULL, NULL,
            NULL, NULL, NULL, NULL, NULL, NULL,
            0, 0, true, false, false,
            NULL, $4, NOW(), NOW()
          );
        `, [leave.user_id, curDateStr, attStatus, noteText]);
      }
    }
    console.log(`[syncLeaveToAttendances] Sukses sinkronisasi cuti/izin ${leave.user_id} (${leave.start_date} s/d ${leave.end_date}) ke tabel hrm_attendances`);
  } catch (err) {
    console.error('[syncLeaveToAttendances Error]:', err.message);
  }
}

// ─── HELPER: HITUNG HARI CUTI EFEKTIF (EXCLUDE HARI OFF & TANGGAL MERAH) ─────
async function countLeaveWorkingDays(pool, userId, startDate, endDate) {
  try {
    const s = new Date(String(startDate).slice(0, 10));
    const e = new Date(String(endDate).slice(0, 10));
    if (isNaN(s.getTime()) || isNaN(e.getTime()) || e < s) return 1;
    // Pastikan roster berkesinambungan untuk bulan yang terlibat
    const months = new Set();
    for (let dt = new Date(s); dt <= e; dt.setDate(dt.getDate() + 1)) {
      months.add(`${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`);
    }
    for (const m of months) {
      try { await ensureMonthRosterContinuity(pool, m); } catch (_) {}
    }
    const holRes = await pool.query(
      `SELECT TO_CHAR(holiday_date, 'YYYY-MM-DD') AS dt FROM hrm_national_holidays WHERE holiday_date BETWEEN $1::date AND $2::date`,
      [startDate, endDate]
    ).catch(() => ({ rows: [] }));
    const holidaySet = new Set((holRes.rows || []).map((r) => r.dt));
    const schedRes = await pool.query(
      `SELECT TO_CHAR(schedule_date, 'YYYY-MM-DD') AS dt, is_off, shift_code FROM hrm_employee_schedules WHERE user_id = $1 AND schedule_date BETWEEN $2::date AND $3::date`,
      [userId, startDate, endDate]
    ).catch(() => ({ rows: [] }));
    const schedMap = new Map((schedRes.rows || []).map((r) => [r.dt, r]));
    let count = 0;
    for (let dt = new Date(s); dt <= e; dt.setDate(dt.getDate() + 1)) {
      const iso = dt.toISOString().slice(0, 10);
      if (holidaySet.has(iso)) continue;
      const sched = schedMap.get(iso);
      if (sched && (sched.is_off === true || String(sched.shift_code || '').toUpperCase() === 'OFF')) continue;
      count++;
    }
    return Math.max(1, count);
  } catch (err) {
    console.warn('[countLeaveWorkingDays] fallback:', err.message);
    const s = new Date(String(startDate).slice(0, 10));
    const e = new Date(String(endDate).slice(0, 10));
    if (isNaN(s.getTime()) || isNaN(e.getTime()) || e < s) return 1;
    return Math.max(1, Math.round((e - s) / 86400000) + 1);
  }
}


async function assignReliefSubstituteHelper({
  leaveId,
  originalUserId,
  reliefUserId,
  startDate,
  endDate,
  notes,
  adminId,
  adminName
}) {
  const origRes = await pool.query(
    `SELECT p.id, p.full_name, p.nip, p.phone, p.division_id, d.name as division_name, p.shift_id
     FROM hrm_profiles p
     LEFT JOIN hrm_divisions d ON p.division_id = d.id
     WHERE p.id = $1`,
    [originalUserId]
  );
  if (origRes.rows.length === 0) throw new Error('Karyawan yang digantikan tidak ditemukan');
  const originalUser = origRes.rows[0];

  const reliefRes = await pool.query(
    `SELECT p.id, p.full_name, p.nip, p.phone, p.division_id, d.name as division_name,
            p.operational_group, p.overtime_eligible,
            COALESCE(sp.hourly_overtime_rate, 23381.79) as hourly_overtime_rate
     FROM hrm_profiles p
     LEFT JOIN hrm_divisions d ON p.division_id = d.id
     LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
     WHERE p.id = $1`,
    [reliefUserId]
  );
  if (reliefRes.rows.length === 0) throw new Error('Karyawan pengganti tidak ditemukan');
  const reliefUser = reliefRes.rows[0];

  const originalPostsRes = await pool.query(
    `SELECT * FROM hrm_field_assigned_posts WHERE user_id = $1 AND is_active = true`,
    [originalUserId]
  );
  const originalPosts = originalPostsRes.rows;

  const targetStart = startDate || (new Date().toISOString().split('T')[0]);
  const targetEnd = endDate || targetStart;

  // 1. Auto-inject bank multi-titik pos originalUser ke reliefUser (is_relief = true, relief_until = targetEnd)
  const injectedPosts = [];
  for (const post of originalPosts) {
    const existingRes = await pool.query(
      `SELECT id FROM hrm_field_assigned_posts 
       WHERE user_id = $1 AND post_code = $2 AND is_relief = true AND relief_until = $3::date`,
      [reliefUserId, post.post_code, targetEnd]
    );

    if (existingRes.rows.length === 0) {
      const insRes = await pool.query(
        `INSERT INTO hrm_field_assigned_posts (
          user_id, post_code, post_name, latitude, longitude, radius_meters, description,
          is_active, is_relief, relief_until, relief_original_user_id, relief_leave_request_id
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          true, true, $8::date, $9, $10
        ) RETURNING *;`,
        [
          reliefUserId,
          post.post_code,
          `${post.post_name} [Ganti: ${originalUser.full_name}]`,
          post.latitude,
          post.longitude,
          post.radius_meters || 150,
          `Penugasan Pengganti Pos Resmi untuk ${originalUser.full_name} (${targetStart} s/d ${targetEnd})`,
          targetEnd,
          originalUserId,
          leaveId || null
        ]
      );
      injectedPosts.push(insRes.rows[0]);
    }
  }

  // Jika karyawan yang digantikan tidak memiliki bank pos spesifik, wariskan lokasi pos divisi/kantornya
  if (originalPosts.length === 0) {
    const divLocRes = await pool.query(
      `SELECT COALESCE(p.assigned_latitude, d.latitude, -4.793963) as lat,
              COALESCE(p.assigned_longitude, d.longitude, 119.604337) as lon,
              COALESCE(p.assigned_radius_meters, d.radius_meters, 150) as rad,
              COALESCE(p.assigned_location_name, d.location_name, d.name, 'Pos Operasional FRP') as pos_name,
              COALESCE(d.code, 'POS-OPERASIONAL') as p_code
       FROM hrm_profiles p
       LEFT JOIN hrm_divisions d ON p.division_id = d.id
       WHERE p.id = $1 LIMIT 1`,
      [originalUserId]
    );
    if (divLocRes.rows.length > 0) {
      const dl = divLocRes.rows[0];
      const existingRes = await pool.query(
        `SELECT id FROM hrm_field_assigned_posts 
         WHERE user_id = $1 AND post_code = $2 AND is_relief = true AND relief_until = $3::date`,
        [reliefUserId, dl.p_code, targetEnd]
      );
      if (existingRes.rows.length === 0) {
        const insRes = await pool.query(
          `INSERT INTO hrm_field_assigned_posts (
            user_id, post_code, post_name, latitude, longitude, radius_meters, description,
            is_active, is_relief, relief_until, relief_original_user_id, relief_leave_request_id
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            true, true, $8::date, $9, $10
          ) RETURNING *;`,
          [
            reliefUserId,
            dl.p_code,
            `${dl.pos_name} [Ganti: ${originalUser.full_name}]`,
            dl.lat,
            dl.lon,
            dl.rad || 150,
            `Penugasan Pengganti Pos Resmi untuk ${originalUser.full_name} (${targetStart} s/d ${targetEnd})`,
            targetEnd,
            originalUserId,
            leaveId || null
          ]
        );
        injectedPosts.push(insRes.rows[0]);
      }
    }
  }

  // 2. Update hrm_leave_requests if leaveId provided
  if (leaveId) {
    await pool.query(
      `UPDATE hrm_leave_requests SET
         substitute_id = $1,
         substitute_name = $2,
         substitute_nip = $3,
         relief_duty_assigned = true,
         updated_at = NOW()
       WHERE id = $4`,
      [reliefUserId, reliefUser.full_name, reliefUser.nip, leaveId]
    );
  }

  // 3. Hitung Jam Tugas & Kompensasi Pengganti Sesuai Kebijakan Divisi PT FRP
  let appliedStartTime = '07:30';
  let appliedEndTime = '15:30';
  let appliedDuration = 8.0;
  let shiftId = originalUser.shift_id || null;
  let shiftCode = 'P';
  let shiftName = 'Shift I (07:30 - 15:30 WITA)';

  try {
    const origSchedRes = await pool.query(
      `SELECT * FROM hrm_employee_schedules WHERE user_id = $1 AND schedule_date = $2 LIMIT 1`,
      [originalUserId, targetStart]
    );
    if (origSchedRes.rows.length > 0 && !origSchedRes.rows[0].is_off) {
      const os = origSchedRes.rows[0];
      shiftId = os.shift_id || shiftId;
      shiftCode = os.shift_code || shiftCode;
      shiftName = os.shift_name || shiftName;
      appliedStartTime = os.start_time ? os.start_time.substring(0, 5) : appliedStartTime;
      appliedEndTime = os.end_time ? os.end_time.substring(0, 5) : appliedEndTime;
      appliedDuration = Number(os.duration_hours) || appliedDuration;
    }
  } catch (durErr) {
    console.error('[assignReliefSubstituteHelper Duration Check Error]:', durErr.message);
  }

  // Ambil Jadwal Resmi Personil Pengganti di Tanggal Tugas
  let reliefShiftName = 'Libur / OFF';
  let reliefIsOff = true;
  let reliefStart = '-';
  let reliefEnd = '-';
  try {
    const rSchedRes = await pool.query(
      `SELECT * FROM hrm_employee_schedules WHERE user_id = $1 AND schedule_date = $2 LIMIT 1`,
      [reliefUserId, targetStart]
    );
    if (rSchedRes.rows.length > 0) {
      const rs = rSchedRes.rows[0];
      reliefIsOff = Boolean(rs.is_off || rs.shift_code === 'OFF');
      reliefShiftName = reliefIsOff ? 'Libur / OFF' : (rs.shift_name || rs.shift_code || 'Shift Resmi');
      reliefStart = rs.start_time ? rs.start_time.substring(0, 5) : '-';
      reliefEnd = rs.end_time ? rs.end_time.substring(0, 5) : '-';
    }
  } catch (rSchedErr) {
    console.warn('[assignReliefSubstituteHelper Relief Sched Query Warning]:', rSchedErr.message);
  }

  let reliefCategory = 'Lembur Hari Libur / OFF (Relief Duty 8 Jam)';
  if (!reliefIsOff) {
    if (reliefEnd && appliedStartTime && reliefEnd <= appliedStartTime) {
      reliefCategory = `Lembur Setelah Shift (${reliefShiftName} Asli dilanjutkan ${shiftName} Pengganti)`;
    } else if (appliedEndTime && reliefStart && appliedEndTime <= reliefStart) {
      reliefCategory = `Lembur Sebelum Shift (${shiftName} Pengganti dilanjutkan ${reliefShiftName} Asli)`;
    } else {
      reliefCategory = `Lembur Pergantian Shift (${reliefShiftName} Asli + ${shiftName} Pengganti)`;
    }
  }

  const hourlyRate = parseFloat(reliefUser.hourly_overtime_rate || 23381.79);
  const divUpper = String(reliefUser.division_name || '').toUpperCase();
  const nameLower = String(reliefUser.full_name || '').toLowerCase();
  const nipUpper = String(reliefUser.nip || '').toUpperCase();
  const isTimbanganOrSegel = divUpper.includes('TIMBANGAN') || divUpper.includes('SEGEL');
  const isMatchingOrIchtiar = divUpper.includes('MATCHING') || nameLower.includes('ichtiar') || nameLower.includes('icthiar') || nipUpper.replace(/[^A-Z0-9]/g, '') === 'FR07044';

  let breakDed = 0;
  let payHours = 0;

  if (isMatchingOrIchtiar) {
    // Matching & Ichtiar: selalu dipotong istirahat 1 jam
    breakDed = appliedDuration > 1 ? 1 : 0;
    const effectiveHours = Math.max(0, appliedDuration - breakDed);
    if (reliefIsOff) {
      payHours = effectiveHours * 2.0;
    } else {
      const h1 = Math.min(1, effectiveHours);
      const h2 = Math.max(0, effectiveHours - 1);
      payHours = (h1 * 1.5) + (h2 * 2.0);
    }
  } else if (isTimbanganOrSegel) {
    // Timbangan & Segel: tanpa potongan istirahat, langsung 2.0x (kecuali lembur < 5 jam pakai 1.5x)
    breakDed = 0;
    payHours = appliedDuration < 5 ? appliedDuration * 1.5 : appliedDuration * 2.0;
  } else if (reliefIsOff) {
    breakDed = appliedDuration > 1 ? 1 : 0;
    const effectiveHours = Math.max(0, appliedDuration - breakDed);
    payHours = effectiveHours * 2.0;
  } else {
    breakDed = appliedDuration > 6 ? 1 : 0;
    const effectiveHours = Math.max(0, appliedDuration - breakDed);
    const h1 = Math.min(1, effectiveHours);
    const h2 = Math.max(0, effectiveHours - 1);
    payHours = (h1 * 1.5) + (h2 * 2.0);
  }

  const overtimeAmount = Math.round(payHours * hourlyRate);

  const subRes = await pool.query(
    `INSERT INTO hrm_shift_substitutions (
      original_user_id, relief_user_id, shift_id, duty_date, reason_type,
      reference_id, compensation_type, overtime_hours, overtime_rate, overtime_amount,
      status, notes, approved_by
    ) VALUES (
      $1, $2, $3, $4::date, 'leave_relief',
      $5, 'overtime', $6, $7, $8,
      'approved', $9, $10
    ) RETURNING *;`,
    [
      originalUserId,
      reliefUserId,
      originalUser.shift_id || '00000000-0000-0000-0000-000000000000',
      targetStart,
      leaveId || null,
      appliedDuration,
      hourlyRate,
      overtimeAmount,
      notes || `Tugas Pengganti Pos Resmi (${originalUser.full_name})`,
      adminId || null
    ]
  );

  // 3B. Sinkronkan Jadwal Shift di hrm_employee_schedules:
  // Karyawan pengganti (reliefUserId) mengambil alih shift kerja originalUser di tanggal cuti
  try {
    const sDateObj = new Date(targetStart);
    const eDateObj = new Date(targetEnd);
    for (let d = new Date(sDateObj); d <= eDateObj; d.setDate(d.getDate() + 1)) {
      const curDateStr = d.toISOString().split('T')[0];
      
      const origSchedRes = await pool.query(
        `SELECT * FROM hrm_employee_schedules WHERE user_id = $1 AND schedule_date = $2 LIMIT 1`,
        [originalUserId, curDateStr]
      );
      
      let curShiftId = shiftId;
      let curShiftCode = shiftCode;
      let curShiftName = shiftName;
      let curStart = appliedStartTime;
      let curEnd = appliedEndTime;
      let curDuration = appliedDuration;

      if (origSchedRes.rows.length > 0 && !origSchedRes.rows[0].is_off) {
        const os = origSchedRes.rows[0];
        curShiftId = os.shift_id || curShiftId;
        curShiftCode = os.shift_code || curShiftCode;
        curShiftName = os.shift_name || curShiftName;
        curStart = os.start_time ? os.start_time.substring(0, 5) : curStart;
        curEnd = os.end_time ? os.end_time.substring(0, 5) : curEnd;
        curDuration = os.duration_hours || curDuration;
      }

      const reliefSchedRes = await pool.query(
        `SELECT * FROM hrm_employee_schedules WHERE user_id = $1 AND schedule_date = $2 LIMIT 1`,
        [reliefUserId, curDateStr]
      );

      if (reliefSchedRes.rows.length > 0) {
        // Personil pengganti sudah memiliki jadwal resmi (baik Libur/OFF maupun Shift Kerjanya sendiri)
        // PERTAHANKAN jadwal asli karyawan agar tidak tertimpa/tidak memicu Alpa palsu saat hari libur!
        const existingNotes = reliefSchedRes.rows[0].notes || '';
        const subNote = `Tugas Pengganti Pos ${originalUser.full_name} (${curShiftName})`;
        const updatedNotes = existingNotes && !existingNotes.includes('Tugas Pengganti')
          ? `${existingNotes} • ${subNote}`
          : (existingNotes || subNote);
        await pool.query(
          `UPDATE hrm_employee_schedules SET notes = $1, updated_at = NOW() WHERE id = $2`,
          [updatedNotes, reliefSchedRes.rows[0].id]
        );
      } else {
        await pool.query(`
          INSERT INTO hrm_employee_schedules (
            user_id, schedule_date, shift_id, shift_code, shift_name, start_time, end_time, duration_hours, is_off, notes, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, false, $9, NOW()
          )
        `, [
          reliefUserId,
          curDateStr,
          curShiftId,
          curShiftCode,
          `${curShiftName} - Pengganti ${originalUser.full_name}`,
          curStart,
          curEnd,
          curDuration,
          `Tugas Pengganti Pos ${originalUser.full_name} (${curShiftName})`
        ]);
      }

      await pool.query(`
        UPDATE hrm_employee_schedules
        SET notes = $1, updated_at = NOW()
        WHERE user_id = $2 AND schedule_date = $3;
      `, [
        `Sedang Cuti (Digantikan: ${reliefUser.full_name})`,
        originalUserId,
        curDateStr
      ]);
    }
  } catch (schedErr) {
    console.error('[assignReliefSubstituteHelper Schedule Sync Error]:', schedErr.message);
  }

  // 4. Catat di hrm_overtime_records (SPKL Pengganti Pos Resmi)
  // ⚡ ATURAN BAKU PIMPINAN: Khusus 3 Karyawan Tetap (Muh Aslam Faisal, La Unga Samsi, Takdir)
  // TIDAK DIBERLAKUKAN LEMBUR MAUPUN LEMBUR PENGGANTI (Gaji Pokok Tunggal).
  const postNamesStr = originalPosts.map(p => p.post_name).join(', ') || 'Pos Dinas';
  const isSpecialPermanent = Boolean(
    reliefUser.operational_group === 'KARYAWAN TETAP' ||
    reliefUser.overtime_eligible === false ||
    ['ebf10b16-ab2f-4b53-ab22-b3ffc00694db', '2ce41a19-0c65-45d3-913e-a68a02203fe2', '0a49f92e-5733-4b72-947c-7361f9490632'].includes(reliefUserId) ||
    /aslam|samsi|takdir/i.test(reliefUser.full_name || '')
  );

  let otInsertRes = null;
  if (!isSpecialPermanent) {
    try {
      // 🛡️ ANTI-DUPLICATE GUARD: Cek apakah karyawan pengganti sudah memiliki rekaman lembur pada tanggal ini
      // (misal dia sudah mengajukan manual SPL lebih awal di aplikasi, atau sudah terdaftar tiket pending/approved)
      const existingOtCheck = await pool.query(`
        SELECT id, status, source, duration_hours, approved_hours, task_description
        FROM hrm_overtime_records
        WHERE user_id = $1 AND date = $2::date
          AND status IN ('pending', 'approved')
          AND (
            leave_request_id = $3
            OR (start_time = $4 AND end_time = $5)
            OR LOWER(task_description) LIKE '%' || LOWER($6) || '%'
            OR LOWER(task_description) LIKE '%pengganti%'
          )
        ORDER BY (CASE WHEN status = 'approved' THEN 1 ELSE 2 END), created_at DESC
        LIMIT 1;
      `, [
        reliefUserId,
        targetStart,
        leaveId || null,
        appliedStartTime,
        appliedEndTime,
        originalUser.full_name || ''
      ]);

      if (existingOtCheck.rows.length > 0) {
        // Rekonsiliasi & cegah duplikasi: Perbarui tiket lembur yang sudah ada agar terhubung resmi ke cuti rekan kerja
        const existingOtId = existingOtCheck.rows[0].id;
        otInsertRes = await pool.query(`
          UPDATE hrm_overtime_records SET
            start_time = $1,
            end_time = $2,
            duration_hours = $3,
            approved_hours = $3,
            rate_applied = $4,
            compensation_amount = $5,
            task_description = $6,
            status = 'approved',
            source = 'shift_relief',
            leave_request_id = $7,
            approved_by = $8,
            overtime_phase = 'completed',
            updated_at = NOW()
          WHERE id = $9
          RETURNING *;
        `, [
          appliedStartTime,
          appliedEndTime,
          appliedDuration,
          hourlyRate,
          overtimeAmount,
          `Tugas Pengganti Pos Resmi untuk ${originalUser.full_name} (${shiftName}) di ${postNamesStr}`,
          leaveId || null,
          adminId || null,
          existingOtId
        ]);
        console.log(`[assignReliefSubstituteHelper] Berhasil rekonsiliasi SPKL lembur pengganti pos tanpa duplikasi untuk ${reliefUser.full_name} (ID: ${existingOtId})`);
      } else {
        // Belum ada -> Lakukan INSERT baru
        otInsertRes = await pool.query(
          `INSERT INTO hrm_overtime_records (
            user_id, date, start_time, end_time, duration_hours, approved_hours, rate_applied, compensation_amount,
            task_description, status, source, leave_request_id, approved_by, overtime_phase
          ) VALUES (
            $1, $2::date, $3, $4, $5, $5, $6, $7,
            $8, 'approved', 'shift_relief', $9, $10, 'completed'
          ) RETURNING *;`,
          [
            reliefUserId,
            targetStart,
            appliedStartTime,
            appliedEndTime,
            appliedDuration,
            hourlyRate,
            overtimeAmount,
            `Tugas Pengganti Pos Resmi untuk ${originalUser.full_name} (${shiftName}) di ${postNamesStr}`,
            leaveId || null,
            adminId || null
          ]
        );
      }
    } catch (otErr) {
      console.error('[assignReliefSubstituteHelper Overtime Insert Error]:', otErr.message);
    }
  } else {
    console.log(`[assignReliefSubstituteHelper] Penugasan Pos Lapangan untuk Karyawan Tetap ${reliefUser.full_name} (${reliefUser.nip}) TANPA pembuatan SPKL lembur.`);
  }

  // 5. Kirim Notifikasi WhatsApp ke Karyawan Pengganti
  const compensationLine = isSpecialPermanent
    ? `📋 *Status Tugas:* Penugasan Pos Khusus Pimpinan (Gaji Pokok Tunggal - Tanpa Kompensasi Lembur)\n\n`
    : `💰 *Kompensasi:* Lembur Resmi Pengganti Pos (SPKL 1 Shift Penuh - ${appliedDuration} Jam)\n\n`;

  const reliefWaMsg = `🛡️ *SURAT TUGAS PENGGANTI POS (ZERO VACANCY) TERBIT*\n\n` +
    `Halo Rekan *${reliefUser.full_name}* (NIP: ${reliefUser.nip}),\n` +
    `Anda telah resmi ditugaskan menggantikan rekan kerja Anda:\n` +
    `👤 *Karyawan yang Diganti:* ${originalUser.full_name} (${originalUser.nip})\n` +
    `🏢 *Divisi Asal:* ${originalUser.division_name}\n` +
    `📍 *Pos Tugas:* ${postNamesStr}\n` +
    `📅 *Tanggal / Periode Tugas:* ${targetStart} s/d ${targetEnd}\n` +
    `⚡ *Shift yang Harus Diganti:* *${shiftName} (${appliedStartTime} - ${appliedEndTime} WITA)*\n` +
    `🗓️ *Jadwal Resmi Anda:* *${reliefShiftName}${!reliefIsOff ? ` (${reliefStart} - ${reliefEnd} WITA)` : ''}*\n` +
    `📋 *Kategori Penugasan:* ${reliefCategory}\n` +
    compensationLine +
    `✅ *Koordinat titik pos dinas telah diaktifkan otomatis di aplikasi PWA Anda.* Anda dapat langsung melakukan presensi masuk & pulang di pos tersebut tanpa alarm breach.\n\n` +
    `_Sistem Sentinel HRM PT Fawwaz Reski Perwira_`;

  if (reliefUser.phone) {
    await sendWhatsAppAlert({ phone: reliefUser.phone, message: reliefWaMsg }).catch(() => {});
  }

  // Broadcast ke Pimpinan & Superadmin
  const leaderWaMsg = `🛡️ *PENUGASAN PENGGANTI POS LAPANGAN RESMI*\n\n` +
    `👤 *Pengganti:* *${reliefUser.full_name}* (${reliefUser.nip})\n` +
    `👤 *Menggantikan:* *${originalUser.full_name}* (${originalUser.nip})\n` +
    `📍 *Pos Tugas:* ${postNamesStr}\n` +
    `📅 *Periode:* ${targetStart} s/d ${targetEnd}\n` +
    `⚡ *Shift yang Diganti:* *${shiftName} (${appliedStartTime} - ${appliedEndTime} WITA)*\n` +
    `🗓️ *Jadwal Resmi Pengganti:* *${reliefShiftName}${!reliefIsOff ? ` (${reliefStart} - ${reliefEnd} WITA)` : ''}*\n` +
    `📋 *Kategori Penugasan:* ${reliefCategory}\n` +
    `Status Area: Terisi & Aman (Zero Vacancy Terpenuhi)`;

  alertLeadershipViaWhatsAppAndSystem({
    title: 'Penugasan Pengganti Pos Resmi Terbit',
    message: `${reliefUser.full_name} resmi menggantikan ${originalUser.full_name} di ${postNamesStr}`,
    waMessage: leaderWaMsg
  }).catch(() => {});

  return {
    success: true,
    injectedPosts,
    substitution: subRes.rows[0],
    overtimeRecord: otInsertRes?.rows?.[0] || null
  };
}

// Rekomendasi Cerdas Karyawan Pengganti (Dual Endpoint Support)
app.get(['/api/leaves/substitute-candidates', '/api/hrm/relief/recommendations'], async (req, res) => {
  const { applicantId, userId, originalUserId, startDate, endDate, divisionId, shiftId } = req.query;
  try {
    const targetApplicantId = applicantId || userId || originalUserId;
    const recommendations = await getSmartReliefRecommendations({
      applicantId: targetApplicantId,
      startDate,
      endDate,
      divisionId,
      shiftId
    });
    res.json({
      success: true,
      data: recommendations
    });
  } catch (err) {
    console.error('Fetch smart relief recommendations error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Endpoint Penetapan Pengganti Pos Resmi & Pewarisan Geofence Otomatis
app.post('/api/hrm/relief/assign', async (req, res) => {
  const { leaveId, originalUserId, reliefUserId, startDate, endDate, notes, adminId, adminName } = req.body;
  if (!originalUserId || !reliefUserId) {
    return res.status(400).json({ success: false, error: 'originalUserId dan reliefUserId wajib diisi' });
  }
  try {
    const result = await assignReliefSubstituteHelper({
      leaveId,
      originalUserId,
      reliefUserId,
      startDate,
      endDate,
      notes,
      adminId,
      adminName
    });
    res.json(result);
  } catch (err) {
    console.error('Assign relief substitute error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Endpoint Konfirmasi WhatsApp Cepat & Reminder Resmi untuk Karyawan Pengganti (Sisi Korlap)
app.post(['/api/hrm/substitute/confirm-wa', '/api/hrm/substitute/request-confirmation'], async (req, res) => {
  const { substituteId, applicantId, startDate, endDate, submissionType, reason, leaveId } = req.body;
  if (!substituteId || !applicantId) {
    return res.status(400).json({ success: false, error: 'substituteId dan applicantId wajib disertakan' });
  }
  try {
    const subRes = await pool.query('SELECT id, full_name, nip, phone FROM hrm_profiles WHERE id = $1', [substituteId]);
    if (subRes.rows.length === 0) return res.status(404).json({ success: false, error: 'Karyawan pengganti tidak ditemukan' });
    const sub = subRes.rows[0];

    const appRes = await pool.query(`
      SELECT p.id, p.full_name, p.nip, d.name as division_name 
      FROM hrm_profiles p 
      LEFT JOIN hrm_divisions d ON p.division_id = d.id 
      WHERE p.id = $1
    `, [applicantId]);
    const applicant = appRes.rows[0] || { full_name: 'Karyawan', nip: '-', division_name: 'Operasional' };

    const typeStr = (submissionType || 'Cuti / Izin').toUpperCase();
    const datesStr = startDate && endDate ? (startDate === endDate ? startDate : `${startDate} s/d ${endDate}`) : 'Jadwal Terkait';

    // Buat token unik 16-hex untuk konfirmasi tautan 1-klik di WhatsApp
    const confirmToken = crypto.randomBytes(12).toString('hex');

    if (leaveId) {
      await pool.query(`
        UPDATE hrm_leave_requests SET
          substitute_id = $1,
          substitute_name = $2,
          substitute_nip = $3,
          substitute_confirm_token = $4,
          substitute_confirmation_status = 'pending_wa',
          substitute_confirmed = false,
          updated_at = NOW()
        WHERE id = $5
      `, [sub.id, sub.full_name, sub.nip, confirmToken, leaveId]);
    }

    const acceptLink = `https://fawwazreskiperwira.com/substitute-confirm?token=${confirmToken}&action=accept`;
    const declineLink = `https://fawwazreskiperwira.com/substitute-confirm?token=${confirmToken}&action=decline`;

    const reminderMsg =
`🔔 *KONFIRMASI KESANGGUPAN PENGGANTI POS (ZERO VACANCY)*
*PT. FAWWAZ RESKI PERWIRA*

Halo Rekan *${sub.full_name}* (${sub.nip || '-'}),
Koordinator Lapangan (*Muh Aslam Faisal*) merekomendasikan Anda sebagai *Petugas Pengganti Pos Dinas Resmi* untuk mengisi kekosongan tugas rekan Anda:

👤 Menggantikan: *${applicant.full_name}* (${applicant.nip || '-'})
🏢 Pos Dinas: *${applicant.division_name || 'Operasional'}*
📅 Jadwal Tugas: *${datesStr}*
📝 Permohonan: *${typeStr}*
💬 Alasan: "${reason || 'Izin Operasional'}"
💰 Kompensasi: *Otomatis Dihitung Lembur Penuh (SPKL 8 Jam)*

⚡ *ZERO VACANCY:* Pos dinas tidak boleh kosong! Mohon segera konfirmasi kesiapan & kesanggupan Anda dengan mengklik salah satu link resmi di bawah ini:

✅ *SAYA BERSEDIA BERTUGAS:*
${acceptLink}

❌ *SAYA BERHALANGAN:*
${declineLink}

Atau balas pesan ini / hubungi Korlap (*085342470909*).
Setelah disahkan, seluruh pos lokasi dinas rekan yang Anda gantikan otomatis aktif di akun Anda tanpa kendala radius. Terima kasih.`;

    let waSent = false;
    if (sub.phone) {
      await sendWhatsAppAlert({ phone: sub.phone, message: reminderMsg });
      waSent = true;
    }

    // Broadcast Notifikasi In-App ke Karyawan Pengganti
    await broadcastNotification({
      recipientUserIds: [sub.id],
      title: '🔔 Usulan Tugas Pengganti Pos (Zero Vacancy)',
      message: `Korlap merekomendasikan Anda menggantikan ${applicant.full_name} pada ${datesStr}. Harap segera konfirmasi kesiapan Anda.`,
      type: 'leave',
      link: '/admin/approval',
      metadata: { substituteId, applicantId, startDate, endDate, leaveId, token: confirmToken }
    });

    res.json({
      success: true,
      waSent,
      token: confirmToken,
      confirmationStatus: 'pending_wa',
      message: waSent
        ? `Notifikasi konfirmasi resmi WhatsApp berhasil dikirim ke ${sub.full_name} (${sub.phone}). Menunggu tanggapan karyawan.`
        : `Karyawan pengganti (${sub.full_name}) belum memiliki nomor telepon di sistem, notifikasi in-app telah dikirimkan.`
    });
  } catch (err) {
    console.error('[confirm-wa Error]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Endpoint Public: Ambil Informasi Tugas Pengganti Berdasarkan Token Konfirmasi
app.get('/api/hrm/substitute/token-info/:token', async (req, res) => {
  const { token } = req.params;
  try {
    const lRes = await pool.query(`
      SELECT l.*, 
             p.full_name as applicant_name, p.nip as applicant_nip, d.name as division_name,
             sp.full_name as substitute_full_name, sp.nip as substitute_full_nip, sp.phone as substitute_phone
      FROM hrm_leave_requests l
      JOIN hrm_profiles p ON l.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_profiles sp ON l.substitute_id = sp.id
      WHERE l.substitute_confirm_token = $1 LIMIT 1
    `, [token]);
    if (lRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Tautan konfirmasi tidak valid atau tugas pengganti telah diperbarui oleh Korlap.' });
    }
    const row = lRes.rows[0];
    res.json({
      success: true,
      data: {
        leaveId: row.id,
        applicantName: row.applicant_name,
        applicantNip: row.applicant_nip,
        divisionName: row.division_name || 'Operasional Lapangan',
        startDate: typeof row.start_date === 'string' ? row.start_date.substring(0, 10) : row.start_date,
        endDate: typeof row.end_date === 'string' ? row.end_date.substring(0, 10) : row.end_date,
        leaveType: row.leave_type,
        reason: row.reason,
        substituteName: row.substitute_name || row.substitute_full_name,
        substituteNip: row.substitute_nip || row.substitute_full_nip,
        substituteId: row.substitute_id,
        status: row.substitute_confirmation_status || 'unconfirmed',
        confirmedAt: row.substitute_confirmed_at,
        declineReason: row.substitute_decline_reason,
      }
    });
  } catch (err) {
    console.error('[token-info Error]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Endpoint Public: Respons Konfirmasi Calon Pengganti (Accept / Decline via 1-Klik WhatsApp)
app.post('/api/hrm/substitute/respond-token', async (req, res) => {
  const { token, action, reason } = req.body;
  if (!token || !['accept', 'decline'].includes(action)) {
    return res.status(400).json({ success: false, error: 'Token dan tindakan (accept / decline) wajib disertakan' });
  }
  try {
    const lRes = await pool.query(`
      SELECT l.*, 
             p.full_name as applicant_name, p.nip as applicant_nip, d.name as division_name,
             sp.full_name as sub_name, sp.nip as sub_nip, sp.phone as sub_phone
      FROM hrm_leave_requests l
      JOIN hrm_profiles p ON l.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_profiles sp ON l.substitute_id = sp.id
      WHERE l.substitute_confirm_token = $1 LIMIT 1
    `, [token]);
    if (lRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Tautan konfirmasi tidak ditemukan atau telah kedaluwarsa.' });
    }
    const leave = lRes.rows[0];
    const sDate = typeof leave.start_date === 'string' ? leave.start_date.substring(0, 10) : leave.start_date;
    const eDate = typeof leave.end_date === 'string' ? leave.end_date.substring(0, 10) : leave.end_date;
    const datesStr = sDate === eDate ? sDate : `${sDate} s/d ${eDate}`;
    const subName = leave.sub_name || leave.substitute_name;

    if (action === 'accept') {
      await pool.query(`
        UPDATE hrm_leave_requests SET
          substitute_confirmed = true,
          substitute_confirmation_status = 'confirmed',
          substitute_confirmed_at = NOW(),
          updated_at = NOW()
        WHERE id = $1
      `, [leave.id]);

      // Notifikasi WhatsApp ke Korlap (Muh Aslam Faisal: 085342470909) dan Superadmin (081355904897)
      const acceptMsg =
`✅ *KONFIRMASI PENGGANTI DITERIMA (PT FRP)*

Rekan *${subName}* (${leave.sub_nip || '-'}) TELAH MENYATAKAN BERSEDIA & SIAP bertugas mengisi kekosongan:
👤 Menggantikan: *${leave.applicant_name}* (${leave.applicant_nip})
🏢 Pos: *${leave.division_name || 'Operasional'}*
📅 Tanggal Tugas: *${datesStr}*
💰 Kompensasi: *Lembur Penuh SPKL (8 Jam)*

Status kesiapan kini telah terverifikasi. Silakan buka aplikasi Pusat Otoritas Lapangan untuk mengesahkan penetapan tugas Zero Vacancy.`;

      await sendWhatsAppAlert({ phone: '085342470909', message: acceptMsg });
      await sendWhatsAppAlert({ phone: '081355904897', message: acceptMsg });

      return res.json({
        success: true,
        action: 'accept',
        message: `Terima kasih! Kesiapan Anda (${subName}) telah berhasil dikonfirmasi. Koordinator Lapangan telah diberitahu.`
      });
    } else {
      // Decline
      await pool.query(`
        UPDATE hrm_leave_requests SET
          substitute_confirmed = false,
          substitute_confirmation_status = 'declined',
          substitute_decline_reason = $1,
          substitute_id = NULL,
          substitute_name = NULL,
          substitute_nip = NULL,
          substitute_confirm_token = NULL,
          updated_at = NOW()
        WHERE id = $2
      `, [reason || 'Karyawan berhalangan hadir', leave.id]);

      // Notifikasi WhatsApp ke Korlap bahwa pengganti berhalangan hadir
      const declineMsg =
`⚠️ *PENGGANTI BERHALANGAN HADIR (PT FRP)*

Rekan *${subName}* (${leave.sub_nip || '-'}) menyatakan BERHALANGAN hadir menggantikan *${leave.applicant_name}* pada *${datesStr}*.
💬 Alasan: "${reason || 'Sedang berhalangan hadir'}"

Pos dinas berisiko kosong! Sesuai aturan *Zero Vacancy*, mohon segera buka aplikasi Pusat Otoritas Lapangan untuk memilih kandidat pengganti lain dari rekomendasi sistem.`;

      await sendWhatsAppAlert({ phone: '085342470909', message: declineMsg });
      await sendWhatsAppAlert({ phone: '081355904897', message: declineMsg });

      return res.json({
        success: true,
        action: 'decline',
        message: 'Konfirmasi berhalangan telah disampaikan ke Koordinator Lapangan. Pos tugas akan dialihkan ke rekan lain.'
      });
    }
  } catch (err) {
    console.error('[respond-token Error]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Endpoint: Reset Karyawan Pengganti (Jika Pengganti Berhalangan Hadir Pasca-Disetujui / Saat Pending)
app.post('/api/leaves/:id/reset-substitute', async (req, res) => {
  const { id } = req.params;
  const { approverId, approverName, reason } = req.body;
  try {
    const lRes = await pool.query(`
      SELECT l.*, 
             p.full_name as applicant_name, p.nip as applicant_nip, d.name as division_name,
             sp.full_name as sub_name, sp.nip as sub_nip, sp.phone as sub_phone
      FROM hrm_leave_requests l
      JOIN hrm_profiles p ON l.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_profiles sp ON l.substitute_id = sp.id
      WHERE l.id::text = $1 LIMIT 1
    `, [id]);
    if (lRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Pengajuan cuti tidak ditemukan' });
    }
    const leave = lRes.rows[0];
    const oldSubId = leave.substitute_id;
    const oldSubName = leave.sub_name || leave.substitute_name;
    const oldSubPhone = leave.sub_phone;
    const sDate = typeof leave.start_date === 'string' ? leave.start_date.substring(0, 10) : leave.start_date;
    const eDate = typeof leave.end_date === 'string' ? leave.end_date.substring(0, 10) : leave.end_date;
    const datesStr = sDate === eDate ? sDate : `${sDate} s/d ${eDate}`;

    // 1. Cabut bank pos pewarisan relief duty di hrm_field_assigned_posts
    await pool.query(`
      DELETE FROM hrm_field_assigned_posts
      WHERE relief_leave_request_id = $1
         OR (user_id = $2 AND is_relief = true AND relief_original_user_id = $3)
    `, [leave.id, oldSubId || '00000000-0000-0000-0000-000000000000', leave.user_id]);

    // 2. Cabut rekapan lembur SPKL otomatis di hrm_overtime_records
    await pool.query(`
      DELETE FROM hrm_overtime_records
      WHERE leave_request_id = $1 AND source = 'shift_relief'
    `, [leave.id]);

    // 3. Batalkan rekapan di hrm_shift_substitutions
    await pool.query(`
      UPDATE hrm_shift_substitutions
      SET status = 'cancelled',
          notes = COALESCE(notes, '') || E'\\n[Direset/Dibatalkan oleh Korlap: Karyawan berhalangan hadir]'
      WHERE reference_id = $1
    `, [leave.id]);

    // 3A. Hapus rekapan alokasi pengganti harian di hrm_leave_daily_substitutes
    await pool.query(`
      DELETE FROM hrm_leave_daily_substitutes
      WHERE leave_request_id = $1
    `, [leave.id]);

    // 3B. Pulihkan Jadwal di hrm_employee_schedules ke Roster Asal (Libur / OFF)
    if (oldSubId) {
      try {
        const sDateObj = new Date(sDate);
        const eDateObj = new Date(eDate);
        for (let d = new Date(sDateObj); d <= eDateObj; d.setDate(d.getDate() + 1)) {
          const curDateStr = d.toISOString().split('T')[0];
          await pool.query(`
            UPDATE hrm_employee_schedules SET
              shift_code = 'OFF',
              shift_name = 'Libur / Off',
              start_time = '00:00',
              end_time = '00:00',
              duration_hours = 0,
              is_off = true,
              notes = 'Jadwal Normal (Pengganti Direset oleh Korlap)',
              updated_at = NOW()
            WHERE user_id = $1 AND schedule_date = $2;
          `, [oldSubId, curDateStr]);

          await pool.query(`
            UPDATE hrm_employee_schedules SET
              notes = 'Jadwal Matriks 11/2026',
              updated_at = NOW()
            WHERE user_id = $1 AND schedule_date = $2;
          `, [leave.user_id, curDateStr]);
        }
      } catch (rSchedErr) {
        console.error('[reset-substitute Schedule Restore Error]:', rSchedErr.message);
      }
    }

    // 4. Reset field pengganti di hrm_leave_requests & kembalikan status ke 'pending' agar Korlap dapat memilih pengganti baru
    const updateRes = await pool.query(`
      UPDATE hrm_leave_requests SET
        substitute_id = NULL,
        substitute_name = NULL,
        substitute_nip = NULL,
        relief_duty_assigned = false,
        substitute_confirmed = false,
        substitute_confirmation_status = 'unconfirmed',
        substitute_confirm_token = NULL,
        substitute_decline_reason = $1,
        status = 'pending',
        approval_notes = COALESCE(approval_notes, '') || E'\\n[Pengganti Direset oleh Korlap: ' || $2 || E']',
        updated_at = NOW()
      WHERE id = $3
      RETURNING *;
    `, [
      reason || 'Karyawan pengganti sebelumnya berhalangan hadir',
      `Pengganti (${oldSubName || '-'}) dibatalkan/direset pada ${(new Date()).toLocaleDateString('id-ID')}`,
      leave.id
    ]);

    // 5. Kirim pemberitahuan WhatsApp ke pengganti lama (jika ada nomor HP) agar tidak bingung
    if (oldSubPhone) {
      const notifyOldSub =
`ℹ️ *PEMBERITAHUAN PENYESUAIAN PENUGASAN (PT FRP)*

Halo Rekan *${oldSubName}*,
Penugasan sebagai Petugas Pengganti Pos untuk rekan *${leave.applicant_name}* pada *${datesStr}* telah disesuaikan / dibatalkan oleh Koordinator Lapangan (${approverName || 'Muh Aslam Faisal'}).

Jadwal kerja dan presensi Anda kembali normal sesuai shift rutin Anda. Terima kasih atas pengertiannya.`;
      await sendWhatsAppAlert({ phone: oldSubPhone, message: notifyOldSub });
    }

    res.json({
      success: true,
      message: `Penugasan pengganti (${oldSubName || 'sebelumnya'}) berhasil direset. Status permohonan kini kembali terbuka untuk menetapkan rekomendasi pengganti baru.`,
      data: updateRes.rows[0]
    });
  } catch (err) {
    console.error('[reset-substitute Error]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Endpoint Verifikasi Lembur Darurat Pasca-Shift (1-Klik Korlap / Admin)
app.post('/api/hrm/overtime/emergency-verify/:id', async (req, res) => {
  const { id } = req.params;
  const { action = 'approve', approverId, approverName, notes } = req.body;
  try {
    const otRes = await pool.query('SELECT * FROM hrm_overtime_records WHERE id = $1', [id]);
    if (otRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Record lembur tidak ditemukan' });
    }
    const ot = otRes.rows[0];
    const newStatus = action === 'reject' ? 'rejected' : 'approved';
    const attStatus = action === 'reject' ? 'rejected' : 'verified';

    await pool.query(`
      UPDATE hrm_overtime_records SET
        status = $1,
        approved_by = $2,
        approved_by_name = $3,
        approval_notes = $4,
        updated_at = NOW()
      WHERE id = $5
    `, [newStatus, approverId || null, approverName || 'Korlap / Admin', notes || null, id]);

    await pool.query(`
      UPDATE hrm_attendances SET
        emergency_overtime_status = $1,
        updated_at = NOW()
      WHERE user_id = $2 AND attendance_date = $3
    `, [attStatus, ot.user_id, ot.date]);

    res.json({
      success: true,
      message: `Lembur darurat berhasil di-${newStatus === 'approved' ? 'verifikasi & disetujui' : 'tolak'}`
    });
  } catch (err) {
    console.error('Verify emergency overtime error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});


// ─── EXECUTIVE 1-CLICK WHATSAPP APPROVAL ENDPOINTS (DIRUT & PIMPINAN) ───────
// Endpoint Public: Ambil Informasi Pengajuan Khusus Petugas Lapangan Khusus Direksi
app.get('/api/hrm/executive-approval/info/:token', async (req, res) => {
  const { token } = req.params;
  try {
    // 1. Cek di hrm_leave_requests
    const lRes = await pool.query(`
      SELECT l.*,
             p.full_name as applicant_name, p.nip as applicant_nip, p.phone as applicant_phone,
             p.annual_leave_quota, p.used_leave_days, d.name as division_name
      FROM hrm_leave_requests l
      JOIN hrm_profiles p ON l.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      WHERE l.executive_approval_token = $1 LIMIT 1
    `, [token]);

    if (lRes.rows.length > 0) {
      const row = lRes.rows[0];
      const annualQuota = Number(row.annual_leave_quota || 12);
      const usedDays = Number(row.used_leave_days || 0);
      const requestedDays = Number(row.total_days || 1);
      const currentRemaining = Math.max(0, annualQuota - usedDays);
      const estRemaining = Math.max(0, currentRemaining - requestedDays);

      return res.json({
        success: true,
        type: 'leave',
        id: row.id,
        applicant: {
          id: row.user_id,
          name: row.applicant_name,
          nip: row.applicant_nip,
          phone: row.applicant_phone,
          division: row.division_name || 'Operasional Lapangan',
        },
        details: {
          submissionType: (row.leave_type || 'cuti_tahunan').replace(/_/g, ' ').toUpperCase(),
          startDate: typeof row.start_date === 'string' ? row.start_date.substring(0, 10) : row.start_date,
          endDate: typeof row.end_date === 'string' ? row.end_date.substring(0, 10) : row.end_date,
          totalDays: requestedDays,
          reason: row.reason,
          attachmentUrl: row.attachment_url,
          isSpecialOfficer: true,
          noSubstituteNeeded: true,
        },
        quota: {
          annualQuota,
          usedDays,
          requestedDays,
          currentRemaining,
          estRemaining,
        },
        status: row.status,
        alreadyProcessed: row.status !== 'pending',
        processedBy: row.executive_approved_by_name || row.approval_notes,
        actionAt: row.executive_action_at,
      });
    }

    // 2. Cek di hrm_overtime_records
    const otRes = await pool.query(`
      SELECT ot.*,
             p.full_name as applicant_name, p.nip as applicant_nip, p.phone as applicant_phone,
             d.name as division_name
      FROM hrm_overtime_records ot
      JOIN hrm_profiles p ON ot.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      WHERE ot.executive_approval_token = $1 LIMIT 1
    `, [token]);

    if (otRes.rows.length > 0) {
      const row = otRes.rows[0];
      return res.json({
        success: true,
        type: 'overtime',
        id: row.id,
        applicant: {
          id: row.user_id,
          name: row.applicant_name,
          nip: row.applicant_nip,
          phone: row.applicant_phone,
          division: row.division_name || 'Operasional Lapangan',
        },
        details: {
          submissionType: 'LEMBUR (SPL)',
          date: typeof row.date === 'string' ? row.date.substring(0, 10) : row.date,
          startTime: row.start_time,
          endTime: row.end_time,
          durationHours: Number(row.duration_hours || 2),
          totalPay: Number(row.total_pay || 0),
          reason: row.task_description,
          isSpecialOfficer: true,
          noSubstituteNeeded: true,
        },
        status: row.status,
        alreadyProcessed: row.status !== 'pending',
        processedBy: row.executive_approved_by_name,
        actionAt: row.executive_action_at,
      });
    }

    return res.status(404).json({
      success: false,
      error: 'Tautan persetujuan tidak valid atau permohonan telah selesai diproses oleh Direksi.'
    });
  } catch (err) {
    console.error('[executive-approval/info Error]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Endpoint Public: Eksekusi Keputusan Direksi (One-Click Executive WhatsApp Response)
app.post('/api/hrm/executive-approval/respond', async (req, res) => {
  const { token, decision, notes, approverPhone, approverRole } = req.body;
  if (!token || !['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ success: false, error: 'Token dan keputusan (approved / rejected) wajib disertakan' });
  }
  try {
    let approverName = 'Direksi PT FRP';
    let approverId = '09b38e8f-856c-43aa-a889-3dd1f05adb6c'; // Default Pimpinan ID
    let roleName = 'pimpinan';

    if (approverRole === 'superadmin' || (approverPhone && approverPhone.includes('4897'))) {
      approverName = req.body.approverName || 'Superadmin PT FRP';
      approverId = '09b38e8f-856c-43aa-a889-3dd1f05adb6c';
      roleName = 'superadmin';
    } else if (approverRole === 'dirut' || (approverPhone && approverPhone.includes('8026'))) {
      approverName = 'Alam AS simpuang ago, S.Sos (Direktur Utama)';
      approverId = 'a1b2c3d4-e5f6-4a5b-8c9d-0e1f2a3b4c5e';
      roleName = 'dirut';
    } else {
      approverName = 'Reski Faisal (Pimpinan)';
      approverId = '09b38e8f-856c-43aa-a889-3dd1f05adb6c';
      roleName = 'pimpinan';
    }

    // 1. Coba proses di hrm_leave_requests
    const lRes = await pool.query(`
      SELECT l.*,
             p.full_name as applicant_name, p.nip as applicant_nip, p.phone as applicant_phone,
             p.annual_leave_quota, p.used_leave_days, d.name as division_name
      FROM hrm_leave_requests l
      JOIN hrm_profiles p ON l.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      WHERE l.executive_approval_token = $1 LIMIT 1
    `, [token]);

    if (lRes.rows.length > 0) {
      const leave = lRes.rows[0];
      if (leave.status !== 'pending') {
        return res.status(400).json({
          success: false,
          error: `Permohonan ini telah ${leave.status.toUpperCase()} sebelumnya oleh ${leave.executive_approved_by_name || 'Direksi lain'}.`
        });
      }

      if (decision === 'approved') {
        const overlapApproved = await pool.query(
          `SELECT id, leave_type, start_date, end_date FROM hrm_leave_requests
           WHERE user_id = $1 AND id != $2 AND status = 'approved'
             AND (start_date <= $4::date AND end_date >= $3::date)
           LIMIT 1`,
          [leave.user_id, leave.id, leave.start_date, leave.end_date]
        );
        if (overlapApproved.rows.length > 0) {
          return res.status(409).json({
            success: false,
            error: `Persetujuan ditolak: ${leave.applicant_name} sudah memiliki cuti (${overlapApproved.rows[0].leave_type}) yang disetujui pada rentang tanggal yang sama.`,
          });
        }
      }

      const requestedDays = Number(leave.total_days || 1);
      const finalNotes = notes || (decision === 'approved'
        ? `Disetujui sah via WhatsApp One-Click oleh ${approverName}`
        : `Ditolak via WhatsApp oleh ${approverName}`);

      // Atomic compare-and-swap: hanya 1 persetujuan yang bisa berhasil (cegah duplikat / race condition)
      const atomicLeaveRes = await pool.query(`
        UPDATE hrm_leave_requests SET
          status = $1,
          approved_by = $2,
          approved_at = NOW(),
          approval_notes = $3,
          executive_approval_token = NULL,
          executive_approver_role = $4,
          executive_approved_by_name = $5,
          executive_action_at = NOW(),
          updated_at = NOW()
        WHERE id = $6 AND status = 'pending'
        RETURNING id
      `, [decision, approverId, finalNotes, roleName, approverName, leave.id]);

      if (atomicLeaveRes.rows.length === 0) {
        return res.status(409).json({
          success: false,
          error: 'Permohonan cuti ini sudah diproses sebelumnya oleh pejabat lain (proteksi anti-duplikat).',
        });
      }

      // SINKRONISASI KUOTA CUTI DATABASE POSTGRESQL (IDEMPOTEN & AUTO-REFUND ON REJECT)
      if (decision === 'approved' || decision === 'rejected') {
        await recordLeaveDecisionLedger(pool, { leave, decision, approverName });
        if (decision === 'approved') {
          const type = (leave.leave_type || '').toLowerCase();
          if (type === 'izin' || type === 'permission') {
            await pool.query(`
              UPDATE hrm_profiles SET
                used_permission_days = COALESCE(used_permission_days, 0) + $1,
                updated_at = NOW()
              WHERE id = $2;
            `, [requestedDays, leave.user_id]);
          }
          // Sinkronkan presensi harian agar tidak muncul hadir/alfa/off pada hari cuti yang sah
          await syncLeaveToAttendances(leave);
        }
      }

      // Notifikasi WhatsApp ke Pemohon
      if (leave.applicant_phone) {
        const notifyApplicantMsg =
`🔔 *PEMBERITAHUAN KEPUTUSAN DIREKSI (PT FRP)*

Halo *${leave.applicant_name}* (${leave.applicant_nip || '-'}),
Permohonan *${(leave.leave_type || 'Cuti').toUpperCase()}* Anda (${leave.start_date} s/d ${leave.end_date}, ${requestedDays} Hari) telah resmi:
*${decision === 'approved' ? '✅ DISETUJUI SAH' : '❌ DITOLAK'}*
Oleh: *${approverName}*

${decision === 'approved' ? 'Status presensi dan kuota cuti Anda telah disinkronkan otomatis di sistem HRM.' : `Catatan: "${finalNotes}"`}`;

        await sendWhatsAppAlert({ phone: leave.applicant_phone, message: notifyApplicantMsg });
      }

      // Notifikasi tembusan ke Dirut, Pimpinan & Superadmin
      const auditBroadcast =
`📢 *AUDIT KEPUTUSAN DIREKSI (FIRST-RESPONDER PT FRP)*

Permohonan cuti Petugas Lapangan Khusus:
👤 Pemohon: *${leave.applicant_name}* (${leave.applicant_nip || '-'})
📝 Keputusan: *${decision === 'approved' ? '✅ DISETUJUI' : '❌ DITOLAK'}*
👑 Disahkan Oleh: *${approverName}*
📅 Jadwal: ${leave.start_date} s/d ${leave.end_date} (${requestedDays} Hari)

Status dan saldo kuota cuti di database telah tersinkronisasi otomatis.`;

      await sendWhatsAppAlert({ phone: '082291998026', message: auditBroadcast });
      await sendWhatsAppAlert({ phone: '082192755755', message: auditBroadcast });
      await sendWhatsAppAlert({ phone: '081355904897', message: auditBroadcast });

      return res.json({
        success: true,
        decision,
        message: `Permohonan ${leave.applicant_name} berhasil ${decision === 'approved' ? 'DISETUJUI' : 'DITOLAK'} oleh ${approverName}. Seluruh rekapan kuota cuti telah otomatis disinkronkan.`,
      });
    }

    // 2. Coba proses di hrm_overtime_records
    const otRes = await pool.query(`
      SELECT ot.*,
             p.full_name as applicant_name, p.nip as applicant_nip, p.phone as applicant_phone
      FROM hrm_overtime_records ot
      JOIN hrm_profiles p ON ot.user_id = p.id
      WHERE ot.executive_approval_token = $1 LIMIT 1
    `, [token]);

    if (otRes.rows.length > 0) {
      const ot = otRes.rows[0];
      if (ot.status !== 'pending') {
        return res.status(400).json({
          success: false,
          error: `Pengajuan lembur ini telah ${ot.status.toUpperCase()} sebelumnya oleh ${ot.executive_approved_by_name || 'Direksi lain'}.`
        });
      }

      if (decision === 'approved') {
        if (isLeadershipSpecialFieldOfficer({ id: ot.user_id, nip: ot.applicant_nip })) {
          return res.status(403).json({
            success: false,
            error: 'Sesuai kebijakan PT FRP, 3 Karyawan Tetap Khusus Pimpinan tidak diberlakukan lembur (SPKL).',
          });
        }
        const dupOt = await pool.query(`
          SELECT id FROM hrm_overtime_records
          WHERE user_id = $1 AND date = $2::date AND id != $3::uuid AND status = 'approved'
            AND ((start_time = $4 AND end_time = $5) OR (start_time < $5 AND end_time > $4))
          LIMIT 1
        `, [ot.user_id, ot.date, ot.id, ot.start_time, ot.end_time]);
        if (dupOt.rows.length > 0) {
          return res.status(409).json({
            success: false,
            error: `Persetujuan ditolak: ${ot.applicant_name} sudah memiliki lembur yang disetujui pada tanggal ${ot.date} di jam yang beririsan.`,
          });
        }
      }

      const finalNotes = notes || (decision === 'approved'
        ? `Disetujui sah via WhatsApp One-Click oleh ${approverName}`
        : `Ditolak via WhatsApp oleh ${approverName}`);

      const atomicOtRes = await pool.query(`
        UPDATE hrm_overtime_records SET
          status = $1,
          approved_by = $2,
          approval_notes = $3,
          executive_approval_token = NULL,
          executive_approver_role = $4,
          executive_approved_by_name = $5,
          executive_action_at = NOW(),
          updated_at = NOW()
        WHERE id = $6 AND status = 'pending'
        RETURNING id
      `, [decision, approverId, finalNotes, roleName, approverName, ot.id]);

      if (atomicOtRes.rows.length === 0) {
        return res.status(409).json({
          success: false,
          error: 'Pengajuan lembur ini sudah diproses sebelumnya oleh pejabat lain (proteksi anti-duplikat).',
        });
      }

      // Notifikasi ke pemohon
      if (ot.applicant_phone) {
        const notifyOtMsg =
`🔔 *KEPUTUSAN LEMBUR DIREKSI (PT FRP)*

Halo *${ot.applicant_name}*,
Pengajuan lembur SPL Anda tanggal ${ot.date} (${ot.duration_hours} Jam) telah:
*${decision === 'approved' ? '✅ DISETUJUI SAH' : '❌ DITOLAK'}*
Oleh: *${approverName}*`;
        await sendWhatsAppAlert({ phone: ot.applicant_phone, message: notifyOtMsg });
      }

      return res.json({
        success: true,
        decision,
        message: `Pengajuan lembur ${ot.applicant_name} berhasil ${decision === 'approved' ? 'DISETUJUI' : 'DITOLAK'} oleh ${approverName}.`,
      });
    }

    return res.status(404).json({
      success: false,
      error: 'Token persetujuan tidak ditemukan atau telah kedaluwarsa.'
    });
  } catch (err) {
    console.error('[executive-approval/respond Error]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── CONVERSATIONAL EXECUTIVE APPROVAL VIA WHATSAPP REPLY (TANPA LINK APLIKASI) ───
// Menangani balasan langsung chat "SETUJU" atau "TOLAK" dari WhatsApp Dirut, Pimpinan, dan Superadmin
// Mendukung berbagai format webhook gateway: MPWA, Fonnte, Baileys, atau direct POST
app.post(['/api/hrm/executive-approval/wa-inbound-action', '/api/whatsapp/webhook', '/api/wa/webhook'], async (req, res) => {
  const senderPhone = req.body.senderPhone || req.body.sender || req.body.from || req.body.phone || req.body.chatId;
  const messageText = req.body.messageText || req.body.message || req.body.body || req.body.text || (req.body.data && req.body.data.message);
  const quotedText = req.body.quotedText || req.body.quoted || req.body.quote || req.body.quotedMsg;
  if (!senderPhone || !messageText) {
    return res.status(400).json({ success: false, error: 'senderPhone dan messageText wajib disertakan' });
  }

  try {
    // 1. Verifikasi Nomor Resmi Pimpinan / Dirut / Superadmin
    let cleanSender = String(senderPhone).replace(/\D/g, '');
    if (cleanSender.startsWith('62')) cleanSender = '0' + cleanSender.slice(2);

    let approverName = null;
    let approverId = null;
    let roleName = null;

    if (cleanSender === '082291998026') {
      approverName = 'Alam AS simpuang ago, S.Sos (Direktur Utama)';
      approverId = 'a1b2c3d4-e5f6-4a5b-8c9d-0e1f2a3b4c5e';
      roleName = 'dirut';
    } else if (cleanSender === '082192755755') {
      approverName = 'Reski Faisal (Pimpinan)';
      approverId = '09b38e8f-856c-43aa-a889-3dd1f05adb6c';
      roleName = 'pimpinan';
    } else if (cleanSender === '081355904897') {
      approverName = 'Superadmin PT FRP';
      approverId = '09b38e8f-856c-43aa-a889-3dd1f05adb6c';
      roleName = 'superadmin';
    } else {
      // Bukan nomor resmi pejabat eksekutif -> abaikan
      return res.json({ success: false, ignored: true, reason: 'Pengirim bukan Direktur Utama, Pimpinan, atau Superadmin yang berwenang' });
    }

    // 2. Deteksi Keputusan: SETUJU vs TOLAK
    const rawText = String(messageText).trim();
    const lower = rawText.toLowerCase();

    let decision = null;
    let note = '';

    if (/^(setuju|acc|oke|ok|ya|setujui|disetujui|boleh|bisa|siap)\b/i.test(lower)) {
      decision = 'approved';
      note = rawText.replace(/^(setuju|acc|oke|ok|ya|setujui|disetujui|boleh|bisa|siap)[,\s:-]*/i, '').trim();
    } else if (/^(tolak|reject|batalkan|ditolak|tidak|gak|jangan)\b/i.test(lower)) {
      decision = 'rejected';
      note = rawText.replace(/^(tolak|reject|batalkan|ditolak|tidak|gak|jangan)[,\s:-]*/i, '').trim();
    } else {
      return res.json({ success: false, ignored: true, reason: 'Pesan bukan perintah SETUJU atau TOLAK' });
    }

    // 3. Cari Pengajuan yang Dimaksud
    const combinedText = `${quotedText || ''} ${rawText}`;
    const tokenMatch = combinedText.match(/token=([a-f0-9]{16,32})/i) || combinedText.match(/\b([a-f0-9]{32})\b/i);
    const token = tokenMatch ? tokenMatch[1] : null;

    let targetLeave = null;
    let targetOvertime = null;

    if (token) {
      const lRes = await pool.query(`
        SELECT l.*,
               p.full_name as applicant_name, p.nip as applicant_nip, p.phone as applicant_phone,
               p.annual_leave_quota, p.used_leave_days, d.name as division_name
        FROM hrm_leave_requests l
        JOIN hrm_profiles p ON l.user_id = p.id
        LEFT JOIN hrm_divisions d ON p.division_id = d.id
        WHERE l.executive_approval_token = $1 LIMIT 1
      `, [token]);
      if (lRes.rows.length > 0) targetLeave = lRes.rows[0];

      if (!targetLeave) {
        const otRes = await pool.query(`
          SELECT ot.*,
                 p.full_name as applicant_name, p.nip as applicant_nip, p.phone as applicant_phone,
                 d.name as division_name
          FROM hrm_overtime_records ot
          JOIN hrm_profiles p ON ot.user_id = p.id
          LEFT JOIN hrm_divisions d ON p.division_id = d.id
          WHERE ot.executive_approval_token = $1 LIMIT 1
        `, [token]);
        if (otRes.rows.length > 0) targetOvertime = otRes.rows[0];
      }
    }

    // Jika tidak ada token (misal langsung ketik "SETUJU" tanpa me-reply)
    // Superadmin berhak menyetujui SEMUA pengajuan pending karyawan (reguler maupun petugas khusus),
    // sedangkan Dirut & Pimpinan khusus untuk 3 Petugas Lapangan Khusus / pengajuan bertoken eksekutif.
    if (!targetLeave && !targetOvertime) {
      const isSuperadminSender = roleName === 'superadmin';
      const pendingLeaveRes = await pool.query(`
        SELECT l.*,
               p.full_name as applicant_name, p.nip as applicant_nip, p.phone as applicant_phone,
               p.annual_leave_quota, p.used_leave_days, d.name as division_name
        FROM hrm_leave_requests l
        JOIN hrm_profiles p ON l.user_id = p.id
        LEFT JOIN hrm_divisions d ON p.division_id = d.id
        WHERE l.status = 'pending'
          AND (
            $1::boolean = true
            OR l.user_id IN (
              'ebf10b16-ab2f-4b53-ab22-b3ffc00694db',
              '2ce41a19-0c65-45d3-913e-a68a02203fe2',
              '0a49f92e-5733-4b72-947c-7361f9490632'
            )
            OR l.executive_approval_token IS NOT NULL
          )
        ORDER BY l.created_at DESC
        LIMIT 1
      `, [isSuperadminSender]);
      if (pendingLeaveRes.rows.length > 0) {
        targetLeave = pendingLeaveRes.rows[0];
      } else {
        const pendingOtRes = await pool.query(`
          SELECT ot.*,
                 p.full_name as applicant_name, p.nip as applicant_nip, p.phone as applicant_phone,
                 d.name as division_name
          FROM hrm_overtime_records ot
          JOIN hrm_profiles p ON ot.user_id = p.id
          LEFT JOIN hrm_divisions d ON p.division_id = d.id
          WHERE ot.status = 'pending'
            AND (
              $1::boolean = true
              OR ot.user_id IN (
                'ebf10b16-ab2f-4b53-ab22-b3ffc00694db',
                '2ce41a19-0c65-45d3-913e-a68a02203fe2',
                '0a49f92e-5733-4b72-947c-7361f9490632'
              )
              OR ot.executive_approval_token IS NOT NULL
            )
          ORDER BY ot.created_at DESC
          LIMIT 1
        `, [isSuperadminSender]);
        if (pendingOtRes.rows.length > 0) targetOvertime = pendingOtRes.rows[0];
      }
    }

    if (!targetLeave && !targetOvertime) {
      await sendWhatsAppAlert({
        phone: cleanSender,
        message: `Halo Bapak *${approverName}*,\n\nSaat ini *tidak ada permohonan pending* dari Petugas Lapangan Khusus yang memerlukan persetujuan. Seluruh permohonan telah selesai diproses.`
      });
      return res.json({ success: false, error: 'Tidak ada permohonan pending yang cocok' });
    }

    // 4. Proses Eksekusi Cuti
    if (targetLeave) {
      if (targetLeave.status !== 'pending') {
        await sendWhatsAppAlert({
          phone: cleanSender,
          message: `Halo Bapak *${approverName}*,\n\nPermohonan Cuti *${targetLeave.applicant_name}* sudah selesai diproses sebelumnya dengan status: *${targetLeave.status.toUpperCase()}* oleh ${targetLeave.executive_approved_by_name || 'Direksi'}.`
        });
        return res.json({ success: false, error: `Permohonan sudah berstatus ${targetLeave.status}` });
      }

      if (decision === 'approved') {
        const overlapWaLeave = await pool.query(
          `SELECT id, leave_type FROM hrm_leave_requests
           WHERE user_id = $1 AND id != $2 AND status = 'approved'
             AND (start_date <= $4::date AND end_date >= $3::date)
           LIMIT 1`,
          [targetLeave.user_id, targetLeave.id, targetLeave.start_date, targetLeave.end_date]
        );
        if (overlapWaLeave.rows.length > 0) {
          await sendWhatsAppAlert({
            phone: cleanSender,
            message: `⚠️ *PERSETUJUAN DITOLAK (ANTI-DUPLIKAT)*\n\nKaryawan *${targetLeave.applicant_name}* sudah memiliki cuti yang disetujui pada rentang tanggal yang sama.`
          });
          return res.status(409).json({ success: false, error: 'Sudah ada cuti disetujui pada rentang tanggal yang sama' });
        }
      }

      const requestedDays = Number(targetLeave.total_days || 1);
      const finalNotes = note ? `Disetujui via Balasan WhatsApp: ${note}` : `Disetujui sah via Balasan WhatsApp oleh ${approverName}`;

      const atomicWaLeave = await pool.query(`
        UPDATE hrm_leave_requests SET
          status = $1,
          approved_by = $2,
          approved_at = NOW(),
          approval_notes = $3,
          executive_approval_token = NULL,
          executive_approver_role = $4,
          executive_approved_by_name = $5,
          executive_action_at = NOW(),
          updated_at = NOW()
        WHERE id = $6 AND status = 'pending'
        RETURNING id
      `, [decision, approverId, finalNotes, roleName, approverName, targetLeave.id]);

      if (atomicWaLeave.rows.length === 0) {
        return res.status(409).json({ success: false, error: 'Permohonan cuti sudah diproses sebelumnya (anti-duplikat)' });
      }

      let newUsedDays = Number(targetLeave.used_leave_days || 0);
      const annualQuota = Number(targetLeave.annual_leave_quota || 12);

      if (decision === 'approved' || decision === 'rejected') {
        newUsedDays = await recordLeaveDecisionLedger(pool, { leave: targetLeave, decision, approverName });
        if (decision === 'approved') {
          const type = (targetLeave.leave_type || '').toLowerCase();
          if (type === 'izin' || type === 'permission') {
            await pool.query(`
              UPDATE hrm_profiles SET
                used_permission_days = COALESCE(used_permission_days, 0) + $1,
                updated_at = NOW()
              WHERE id = $2;
            `, [requestedDays, targetLeave.user_id]);
          }
          await syncLeaveToAttendances(targetLeave);
        }
      }

      const newRemaining = Math.max(0, annualQuota - newUsedDays);

      // Konfirmasi Sukses ke Pejabat Pengirim (Dirut / Pimpinan)
      const ackMsg = decision === 'approved' ?
`✅ *BERHASIL DISETUJUI VIA BALASAN WHATSAPP!*
*PT. FAWWAZ RESKI PERWIRA*

Terima kasih, Bapak *${approverName}*.
Keputusan Bapak telah diproses ke sistem secara instan:

👤 Pemohon: *${targetLeave.applicant_name}* (NIP: ${targetLeave.applicant_nip || '-'})
📝 Jenis: *${(targetLeave.leave_type || 'Cuti').toUpperCase()}*
📅 Jadwal: *${targetLeave.start_date} s/d ${targetLeave.end_date} (${requestedDays} Hari)*
${note ? `💬 Catatan: "${note}"\n` : ''}
📊 *Ringkasan Kuota Cuti Karyawan*:
• Kuota Tahunan: ${annualQuota} Hari
• Total Telah Dipakai: ${newUsedDays} Hari
• *Sisa Kuota Terkini: ${newRemaining} Hari*

Status telah *SAH DISETUJUI* dan tersinkronisasi otomatis ke Database PostgreSQL, Sistem Absensi, dan PWA Karyawan.`
        :
`❌ *PERMOHONAN BERHASIL DITOLAK VIA WHATSAPP*
*PT. FAWWAZ RESKI PERWIRA*

Bapak *${approverName}* telah *MENOLAK* permohonan cuti:
👤 Pemohon: *${targetLeave.applicant_name}* (NIP: ${targetLeave.applicant_nip || '-'})
📅 Jadwal: *${targetLeave.start_date} s/d ${targetLeave.end_date} (${requestedDays} Hari)*
${note ? `💬 Alasan Penolakan: "${note}"\n` : ''}
Status pada sistem dan database telah diperbarui menjadi Ditolak.`;

      await sendWhatsAppAlert({ phone: cleanSender, message: ackMsg });

      // Beritahu Rekan Direksi Lainnya
      const otherLeadershipPhones = ['082291998026', '082192755755', '081355904897'].filter(p => p !== cleanSender);
      const peerInfoMsg =
`ℹ️ *INFO PERSETUJUAN DIREKSI (PT FRP)*

Permohonan Cuti Karyawan Khusus:
👤 *${targetLeave.applicant_name}* (${targetLeave.applicant_nip || '-'})
📅 Jadwal: *${targetLeave.start_date} s/d ${targetLeave.end_date} (${requestedDays} Hari)*
⚖️ Keputusan: *${decision === 'approved' ? '✅ DISETUJUI SAH' : '❌ DITOLAK'}*
👑 Disahkan Oleh: *${approverName}* (via Balasan WhatsApp)
${note ? `💬 Catatan: "${note}"\n` : ''}
Data telah tersinkronisasi penuh ke database sistem.`;

      for (const peerPhone of otherLeadershipPhones) {
        await sendWhatsAppAlert({ phone: peerPhone, message: peerInfoMsg });
      }

      // Notifikasi ke Karyawan Pemohon (Takdir / Aslam / Samsi)
      if (targetLeave.applicant_phone) {
        const applicantMsg = decision === 'approved' ?
`🎉 *PENGAJUAN CUTI ANDA TELAH DISETUJUI!*
*PT. FAWWAZ RESKI PERWIRA*

Halo *${targetLeave.applicant_name}*,
Permohonan Cuti Tahunan Anda untuk tanggal *${targetLeave.start_date} s/d ${targetLeave.end_date} (${requestedDays} Hari)* telah resmi *DISETUJUI* langsung oleh *${approverName}* melalui balasan WhatsApp.

📊 *Sisa Kuota Cuti Anda Saat Ini*: *${newRemaining} Hari*.
${note ? `💬 Catatan Direksi: "${note}"\n` : ''}
Status pada aplikasi PWA Anda telah otomatis terbarui menjadi "Disetujui". Selamat beristirahat!`
          :
`🔔 *PEMBERITAHUAN KEPUTUSAN PERMOHONAN CUTI*
*PT. FAWWAZ RESKI PERWIRA*

Halo *${targetLeave.applicant_name}*,
Permohonan Cuti Tahunan Anda untuk tanggal *${targetLeave.start_date} s/d ${targetLeave.end_date}* dinyatakan *DITOLAK* oleh *${approverName}*.
${note ? `Alasan: "${note}"\n` : ''}`;

        await sendWhatsAppAlert({ phone: targetLeave.applicant_phone, message: applicantMsg });
      }

      return res.json({
        success: true,
        action: 'leave',
        decision,
        applicant: targetLeave.applicant_name,
        approver: approverName,
      });
    }

    // 5. Proses Eksekusi Lembur
    if (targetOvertime) {
      if (targetOvertime.status !== 'pending') {
        await sendWhatsAppAlert({
          phone: cleanSender,
          message: `Halo Bapak *${approverName}*,\n\nPengajuan Lembur *${targetOvertime.applicant_name}* sudah selesai diproses dengan status: *${targetOvertime.status.toUpperCase()}*.`
        });
        return res.json({ success: false, error: `Lembur sudah berstatus ${targetOvertime.status}` });
      }

      if (decision === 'approved') {
        if (isLeadershipSpecialFieldOfficer({ id: targetOvertime.user_id, nip: targetOvertime.applicant_nip })) {
          await sendWhatsAppAlert({
            phone: cleanSender,
            message: `⚠️ *PERSETUJUAN DITOLAK*\n\nSesuai kebijakan PT FRP, 3 Karyawan Tetap Khusus Pimpinan tidak diberlakukan lembur (SPKL).`
          });
          return res.status(403).json({ success: false, error: '3 Karyawan Tetap Khusus Pimpinan tidak diberlakukan lembur' });
        }
        const dupWaOt = await pool.query(`
          SELECT id FROM hrm_overtime_records
          WHERE user_id = $1 AND date = $2::date AND id != $3::uuid AND status = 'approved'
            AND ((start_time = $4 AND end_time = $5) OR (start_time < $5 AND end_time > $4))
          LIMIT 1
        `, [targetOvertime.user_id, targetOvertime.date, targetOvertime.id, targetOvertime.start_time, targetOvertime.end_time]);
        if (dupWaOt.rows.length > 0) {
          await sendWhatsAppAlert({
            phone: cleanSender,
            message: `⚠️ *PERSETUJUAN DITOLAK (ANTI-DUPLIKAT)*\n\nKaryawan *${targetOvertime.applicant_name}* sudah memiliki lembur yang disetujui pada tanggal ${targetOvertime.date} di jam yang beririsan.`
          });
          return res.status(409).json({ success: false, error: 'Sudah ada lembur disetujui pada tanggal dan jam yang beririsan' });
        }
      }

      const finalNotes = note ? `Disetujui via Balasan WhatsApp: ${note}` : `Disetujui sah via Balasan WhatsApp oleh ${approverName}`;

      const atomicWaOt = await pool.query(`
        UPDATE hrm_overtime_records SET
          status = $1,
          approved_by = $2,
          approval_notes = $3,
          executive_approval_token = NULL,
          executive_approver_role = $4,
          executive_approved_by_name = $5,
          executive_action_at = NOW(),
          updated_at = NOW()
        WHERE id = $6 AND status = 'pending'
        RETURNING id
      `, [decision, approverId, finalNotes, roleName, approverName, targetOvertime.id]);

      if (atomicWaOt.rows.length === 0) {
        return res.status(409).json({ success: false, error: 'Pengajuan lembur sudah diproses sebelumnya (anti-duplikat)' });
      }

      const otAckMsg =
`✅ *LEMBUR BERHASIL DISETUJUI VIA WHATSAPP!*
*PT. FAWWAZ RESKI PERWIRA*

Terima kasih, Bapak *${approverName}*.
Pengajuan Lembur SPL:
👤 Karyawan: *${targetOvertime.applicant_name}* (NIP: ${targetOvertime.applicant_nip || '-'})
📅 Waktu: *${targetOvertime.date} (${targetOvertime.duration_hours} Jam)*
${note ? `💬 Catatan: "${note}"\n` : ''}
Status telah *SAH DISETUJUI* dan disinkronkan ke sistem penggajian/payroll.`;

      await sendWhatsAppAlert({ phone: cleanSender, message: otAckMsg });

      if (targetOvertime.applicant_phone) {
        await sendWhatsAppAlert({
          phone: targetOvertime.applicant_phone,
          message: `🎉 Pengajuan lembur SPL Anda tanggal ${targetOvertime.date} (${targetOvertime.duration_hours} Jam) telah resmi *DISETUJUI* oleh *${approverName}* via balasan WhatsApp.`
        });
      }

      return res.json({
        success: true,
        action: 'overtime',
        decision,
        applicant: targetOvertime.applicant_name,
        approver: approverName,
      });
    }

  } catch (err) {
    console.error('[wa-inbound-action Error]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});


app.post('/api/leaves', async (req, res) => {
  const { userId, leaveType, startDate, endDate, totalDays, reason, attachmentUrl, substituteId, substituteName, substituteNip, assignedByAdmin, isManualAdmin, status: requestedStatus, approvalNotes, adminId, adminName } = req.body;
  if (!userId || !startDate || !endDate || !reason) {
    return res.status(400).json({ success: false, error: 'Data pengajuan cuti tidak lengkap (userId, tanggal, alasan wajib diisi)' });
  }

  const isAdminDirect = Boolean(assignedByAdmin || isManualAdmin || requestedStatus === 'approved');
  const targetStatus = isAdminDirect ? (requestedStatus || 'approved') : 'pending';

  // Wajib Upload Foto Bukti Pendukung & Alasan (kecuali jika input manual superadmin)
  if (!isAdminDirect && (!attachmentUrl || !attachmentUrl.trim())) {
    return res.status(400).json({
      success: false,
      error: 'Semua pengajuan cuti, izin, dan izin darurat WAJIB melampirkan foto bukti pendukung (surat sakit/foto kondisi/bukti kegiatan) dan alasan jelas.',
    });
  }

  const finalAttachment = attachmentUrl?.trim() || (isAdminDirect ? 'DISPENSASI_MANUAL_SUPERADMIN' : null);

  try {
    let validUserId = userId;
    let userProfile = null;
    if (UUID_REGEX.test(userId)) {
      const uRes = await pool.query(`
        SELECT p.*, d.name as division_name, r.name as role_name 
        FROM hrm_profiles p 
        LEFT JOIN hrm_divisions d ON p.division_id = d.id 
        LEFT JOIN hrm_roles r ON p.role_id = r.id 
        WHERE p.id = $1 LIMIT 1
      `, [userId]);
      userProfile = uRes.rows[0];
    } else {
      const uRes = await pool.query(`
        SELECT p.*, d.name as division_name, r.name as role_name 
        FROM hrm_profiles p 
        LEFT JOIN hrm_divisions d ON p.division_id = d.id 
        LEFT JOIN hrm_roles r ON p.role_id = r.id 
        WHERE LOWER(p.email) = LOWER($1) OR LOWER(p.nip) = LOWER($1) LIMIT 1
      `, [userId]);
      userProfile = uRes.rows[0];
      if (userProfile) validUserId = userProfile.id;
    }

    if (!userProfile) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak terdaftar dalam sistem' });
    }

    const requestedDays = totalDays ? parseInt(totalDays, 10) : 1;
    const sMsAll = Date.UTC(Number(String(startDate).slice(0, 4)), Number(String(startDate).slice(5, 7)) - 1, Number(String(startDate).slice(8, 10)));
    const eMsAll = Date.UTC(Number(String(endDate).slice(0, 4)), Number(String(endDate).slice(5, 7)) - 1, Number(String(endDate).slice(8, 10)));
    const inclusiveDaysAll = !isNaN(sMsAll) && !isNaN(eMsAll) && eMsAll >= sMsAll ? Math.round((eMsAll - sMsAll) / 86400000) + 1 : 1;
    const workingDaysAll = await countLeaveWorkingDays(pool, validUserId, startDate, endDate);
    const normalizedRequestedDays = workingDaysAll;
    const type = leaveType || 'cuti_tahunan';

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const startDt = new Date(startDate);
    startDt.setHours(0, 0, 0, 0);
    const diffDays = Math.round((startDt - today) / (1000 * 60 * 60 * 24));

    let finalReason = reason.trim();
    let isUrgentSubmission = false;

    // Guard Anti-Double Approved Leave (berlaku juga untuk input manual Superadmin agar tidak ada cuti approved ganda di tanggal sama)
    if (isAdminDirect && targetStatus === 'approved') {
      const existingApprovedCheck = await pool.query(
        `SELECT id, leave_type, start_date, end_date
         FROM hrm_leave_requests
         WHERE user_id = $1
           AND status = 'approved'
           AND (start_date <= $3::date AND end_date >= $2::date)
         LIMIT 1`,
        [validUserId, startDate, endDate]
      );
      if (existingApprovedCheck.rows.length > 0) {
        const ex = existingApprovedCheck.rows[0];
        const sStr = ex.start_date.toISOString ? ex.start_date.toISOString().slice(0, 10) : String(ex.start_date).slice(0, 10);
        const eStr = ex.end_date.toISOString ? ex.end_date.toISOString().slice(0, 10) : String(ex.end_date).slice(0, 10);
        return res.status(409).json({
          success: false,
          error: `Data cuti duplikat dicegah: ${userProfile.full_name} sudah memiliki cuti ${ex.leave_type} berstatus DISETUJUI pada periode ${sStr} s/d ${eStr}.`,
        });
      }
    }

    // Guard Anti-Double Submission: Cegah pengajuan ganda untuk rentang tanggal yang sama
    if (!isAdminDirect) {
      const existingLeaveCheck = await pool.query(
        `SELECT id, leave_type, start_date, end_date, status 
         FROM hrm_leave_requests 
         WHERE user_id = $1 
           AND status IN ('pending', 'approved') 
           AND (start_date <= $3::date AND end_date >= $2::date)
         LIMIT 1`,
        [validUserId, startDate, endDate]
      );
      if (existingLeaveCheck.rows.length > 0) {
        const ex = existingLeaveCheck.rows[0];
        const sStr = ex.start_date.toISOString ? ex.start_date.toISOString().slice(0, 10) : String(ex.start_date).slice(0, 10);
        const eStr = ex.end_date.toISOString ? ex.end_date.toISOString().slice(0, 10) : String(ex.end_date).slice(0, 10);
        return res.status(400).json({
          success: false,
          error: `Anda sudah memiliki pengajuan ${ex.leave_type} aktif (status: ${ex.status.toUpperCase()}) pada periode ${sStr} s/d ${eStr}. Dilarang membuat pengajuan ganda di rentang tanggal yang sama.`
        });
      }

      // Guard Anti-Spam / Rapid-Fire Cooldown: Cegah karyawan mengajukan berturut-turut dalam waktu singkat sehingga data tidak duplikat
      const recentSubmission = await pool.query(
        `SELECT id, created_at FROM hrm_leave_requests 
         WHERE user_id = $1 AND created_at > (NOW() - INTERVAL '60 seconds')
         ORDER BY created_at DESC LIMIT 1`,
        [validUserId]
      );
      if (recentSubmission.rows.length > 0) {
        return res.status(429).json({
          success: false,
          error: 'Permohonan cuti/izin Anda baru saja terkirim ke sistem. Mohon tunggu 1 menit sebelum mengirim permohonan baru guna menghindari data ganda/duplikat.'
        });
      }
    }

    // Aturan Baku PT. FRP: Jika kuota cuti tahunan HABIS atau tidak mencukupi, pengajuan OTOMATIS DITOLAK oleh sistem
    if (['cuti_tahunan', 'annual_leave', 'cuti'].includes(String(type).toLowerCase()) && !isAdminDirect) {
      const frpGrp = classifyFrpGroup(userProfile);
      const officialDefaultQuota = 12;
      const annualQuota = Number(userProfile.annual_leave_quota) > 0 ? Number(userProfile.annual_leave_quota) : officialDefaultQuota;

      const sMs = Date.UTC(Number(String(startDate).slice(0, 4)), Number(String(startDate).slice(5, 7)) - 1, Number(String(startDate).slice(8, 10)));
      const eMs = Date.UTC(Number(String(endDate).slice(0, 4)), Number(String(endDate).slice(5, 7)) - 1, Number(String(endDate).slice(8, 10)));
      const inclusiveDays = !isNaN(sMs) && !isNaN(eMs) && eMs >= sMs ? Math.round((eMs - sMs) / 86400000) + 1 : 1;
      const workingDays = await countLeaveWorkingDays(pool, validUserId, startDate, endDate);
      const effectiveRequestedDays = workingDays;

      const usedDays = frpGrp !== 'OTHER'
        ? await recalculateUserLeaveUsedDays(pool, validUserId)
        : (userProfile.used_leave_days || 0);

      // Hitung juga pengajuan cuti tahunan yang masih berstatus pending agar tidak bisa tembus kuota
      const pendingRes = await pool.query(
        `SELECT COALESCE(SUM(total_days), 0) AS pending_days
         FROM hrm_leave_requests
         WHERE user_id = $1
           AND status = 'pending'
           AND LOWER(COALESCE(leave_type, '')) IN ('cuti_tahunan', 'annual_leave', 'cuti')
           AND start_date >= $2::date`,
        [validUserId, getLeavePeriodStart(frpGrp)]
      );
      const pendingDays = parseInt(pendingRes.rows[0]?.pending_days || 0, 10);
      // recalculateUserLeaveUsedDays sudah menghitung cuti pending + approved, jangan kurangi pending dua kali
      const remainingQuota = Math.max(0, annualQuota - usedDays);

      if (remainingQuota <= 0) {
        return res.status(400).json({
          success: false,
          autoRejected: true,
          error: `Pengajuan cuti otomatis ditolak oleh sistem: Kuota cuti tahunan Anda sudah HABIS (0 / ${annualQuota} hari tersisa; terpakai ${usedDays} hari${pendingDays > 0 ? `, menunggu ${pendingDays} hari` : ''}).`,
        });
      }
      if (effectiveRequestedDays > remainingQuota) {
        return res.status(400).json({
          success: false,
          autoRejected: true,
          error: `Pengajuan cuti otomatis ditolak oleh sistem: Durasi pengajuan (${effectiveRequestedDays} hari) melebihi sisa kuota cuti tahunan Anda (${remainingQuota} / ${annualQuota} hari tersisa).`,
        });
      }

      if (diffDays < 3) {
        isUrgentSubmission = true;
        const hLabel = diffDays > 0 ? `H-${diffDays}` : (diffDays === 0 ? 'HARI H' : 'DISPENSASI');
        finalReason = `[PENGAJUAN MENDESAK ${hLabel}] ` + finalReason;
      }
    }

    let validSubId = null;
    if (substituteId && UUID_REGEX.test(substituteId)) {
      validSubId = substituteId;
    }

    let validApproverId = null;
    if (adminId && UUID_REGEX.test(adminId)) {
      validApproverId = adminId;
    }

    const finalNotes = approvalNotes || (targetStatus === 'approved' ? 'Disetujui langsung oleh Super Administrator' : null);

    const query = `
      INSERT INTO hrm_leave_requests (
        user_id, leave_type, start_date, end_date, total_days, reason, attachment_url,
        substitute_id, substitute_name, substitute_nip, status, approved_by, approved_at, approval_notes
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      RETURNING *;
    `;
    const result = await pool.query(query, [
      validUserId,
      type,
      startDate,
      endDate,
      normalizedRequestedDays,
      finalReason,
      finalAttachment,
      validSubId,
      substituteName || null,
      substituteNip || null,
      targetStatus,
      targetStatus === 'approved' ? validApproverId : null,
      targetStatus === 'approved' ? new Date() : null,
      finalNotes,
    ]);

    const leaveRow = result.rows[0];
    // Update real-time kuota cuti langsung saat pengajuan dikirim (Reserve on Submit)
    let updatedUsedDays = Number(userProfile.used_leave_days || 0);
    if (type === 'cuti_tahunan' || type === 'annual_leave' || type === 'cuti') {
      updatedUsedDays = await recordLeaveSubmitLedger(pool, {
        userId: validUserId,
        leaveRequestId: leaveRow.id,
        leaveType: type,
        startDate,
        totalDays: normalizedRequestedDays,
        status: targetStatus,
        operatorName: adminName || userProfile.full_name,
      });
    } else if (targetStatus === 'approved' && (type === 'izin' || type === 'permission')) {
      await pool.query(`
        UPDATE hrm_profiles SET
          used_permission_days = COALESCE(used_permission_days, 0) + $1,
          updated_at = NOW()
        WHERE id = $2;
      `, [normalizedRequestedDays, validUserId]);
    }
    const typeLabel = type.replace(/_/g, ' ').toUpperCase();
    const submitterRole = (userProfile.role_name || '').toLowerCase();
    const isSpecial3FieldOfficer = isLeadershipSpecialFieldOfficer(userProfile);
    const requiresLeadershipApproval = ['korlap', 'admin', 'k3'].some(r => submitterRole.includes(r)) || isSpecial3FieldOfficer;

    const annualQuota = Number(userProfile.annual_leave_quota || 12);
    const usedDays = updatedUsedDays;
    const currentRemaining = Math.max(0, annualQuota - usedDays);
    const estRemaining = currentRemaining;

    const quotaInfo = {
      annualQuota,
      usedDays,
      requestedDays,
      currentRemaining,
      estRemaining,
    };

    let execToken = null;
    if (isSpecial3FieldOfficer) {
      execToken = crypto.randomBytes(16).toString('hex');
      await pool.query('UPDATE hrm_leave_requests SET executive_approval_token = $1 WHERE id = $2', [execToken, leaveRow.id]);
    }

    // Resolve substitute profile if specified (TIDAK WAJIB untuk 3 Petugas Lapangan Khusus)
    let substituteProfile = null;
    if (!isSpecial3FieldOfficer && (substituteId || substituteNip)) {
      try {
        const subRes = await pool.query(
          "SELECT id, full_name, nip, phone FROM hrm_profiles WHERE (id::text = $1 OR nip = $2) AND is_active = true LIMIT 1",
          [substituteId || '', substituteNip || '']
        );
        if (subRes.rows.length > 0) substituteProfile = subRes.rows[0];
      } catch (_) {}
    }

    // Jika Superadmin/Admin langsung menyetujui cuti saat pengajuan (targetStatus === 'approved'):
    // 1. Sinkronkan presensi pemohon (hrm_attendances) ke status Cuti/Izin/Sakit
    // 2. Terbitkan otomatis SPKL lembur pengganti pos (shift_relief) & pewarisan geofence untuk karyawan pengganti!
    if (targetStatus === 'approved') {
      try {
        await syncLeaveToAttendances(leaveRow);
      } catch (syncErr) {
        console.error('[POST /api/leaves syncLeaveToAttendances Error]:', syncErr.message);
      }

      const resolvedReliefUserId = validSubId || substituteProfile?.id || null;
      if (!isSpecial3FieldOfficer && resolvedReliefUserId) {
        try {
          await assignReliefSubstituteHelper({
            leaveId: leaveRow.id,
            originalUserId: validUserId,
            reliefUserId: resolvedReliefUserId,
            startDate,
            endDate,
            notes: finalNotes || `Pengganti resmi cuti/izin ${typeLabel}`,
            adminId: validApproverId,
            adminName: adminName || 'Super Administrator',
          });
        } catch (subAssignErr) {
          console.error('[POST /api/leaves assignReliefSubstituteHelper Error]:', subAssignErr.message);
        }
      }
    }

    // 📢 NOTIFIKASI WHATSAPP KE SELURUH PIHAK: Pemohon, Pengganti, Korlap, K3, Admin, Superadmin, Pimpinan & Dirut
    await notifyAllPartiesViaWhatsApp({
      submissionType: typeLabel,
      details: `${startDate} s/d ${endDate} (${requestedDays} Hari)`,
      applicant: {
        id: userProfile.id,
        fullName: userProfile.full_name,
        nip: userProfile.nip,
        phone: userProfile.phone,
        divisionName: userProfile.division_name,
      },
      substitute: isSpecial3FieldOfficer ? null : (substituteProfile ? {
        id: substituteProfile.id,
        fullName: substituteProfile.full_name,
        nip: substituteProfile.nip,
        phone: substituteProfile.phone,
      } : (substituteName ? { fullName: substituteName, nip: substituteNip } : null)),
      reasonOrTask: finalReason,
      approvalLink: '/admin/approval?tab=leaves',
      isDecision: targetStatus === 'approved',
      decisionStatus: targetStatus === 'approved' ? 'approved' : 'pending',
      approverName: targetStatus === 'approved' ? (adminName || 'Super Administrator') : undefined,
      approvalNotes: targetStatus === 'approved' ? (finalNotes || '') : undefined,
      isSpecialOfficer: isSpecial3FieldOfficer,
      execToken,
      quota: quotaInfo,
    });

    // In-App Notification Broadcast
    await broadcastNotification({
      recipientRoles: ['korlap', 'admin', 'k3', 'superadmin', 'pimpinan', 'dirut'],
      title: targetStatus === 'approved'
        ? `✅ Cuti/Izin Disetujui Langsung: ${userProfile.full_name}`
        : `📋 Pengajuan ${typeLabel} Baru: ${userProfile.full_name}`,
      message: targetStatus === 'approved'
        ? `${userProfile.full_name} (${userProfile.division_name || 'Operasional'}) disetujui ${typeLabel} ${requestedDays} hari (${startDate} s/d ${endDate})${substituteName ? ` dengan pengganti ${substituteName}` : ''}.`
        : `${userProfile.full_name} (${userProfile.division_name || 'Operasional'}) mengajukan ${typeLabel} ${requestedDays} hari (${startDate} s/d ${endDate}). Segera tetapkan petugas pengganti di menu Approval.`,
      type: 'leave',
      link: '/admin/approval?tab=leaves',
      metadata: { leaveId: leaveRow.id, userId: validUserId, type, totalDays: normalizedRequestedDays, isUrgent: isUrgentSubmission },
      divisionId: userProfile.division_id || null,
    });

    res.json({
      success: true,
      data: leaveRow,
      balance: {
        annualLeaveQuota: annualQuota,
        usedLeaveDays: usedDays,
        remainingLeaveDays: currentRemaining,
      },
      message: 'Pengajuan cuti/izin berhasil dikirim dan saldo kuota otomatis tersinkronisasi ke database & PWA.',
    });
  } catch (err) {
    console.error('Leave submit error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/leaves/:id - Batalkan / Hapus Pengajuan Cuti dengan Rollback Kuota & Presensi Otomatis
// PUT /api/leaves/:id — Edit pengajuan cuti/izin oleh Superadmin (termasuk pending, approved, maupun rejected)
// Otomatis menyinkronkan hrm_attendances, hrm_leave_ledger, dan hrm_profiles.used_leave_days secara real-time.
app.put('/api/leaves/:id', async (req, res) => {
  const { id } = req.params;
  const { leaveType, startDate, endDate, totalDays, reason, status, approvalNotes, editedBy } = req.body || {};

  try {
    const lRes = await pool.query(
      `SELECT l.*, p.full_name, p.nip
       FROM hrm_leave_requests l
       JOIN hrm_profiles p ON l.user_id = p.id
       WHERE l.id::text = $1 LIMIT 1`,
      [id]
    );
    if (lRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Pengajuan cuti tidak ditemukan' });
    }
    const existing = lRes.rows[0];

    const oldStart = String(existing.start_date instanceof Date ? existing.start_date.toISOString().slice(0, 10) : existing.start_date).slice(0, 10);
    const oldEnd = String(existing.end_date instanceof Date ? existing.end_date.toISOString().slice(0, 10) : (existing.end_date || oldStart)).slice(0, 10);
    const oldStatus = String(existing.status || 'pending').toLowerCase();

    const nextType = (leaveType || existing.leave_type || 'cuti_tahunan').trim();
    const nextStart = (startDate || oldStart).slice(0, 10);
    const nextEnd = (endDate || oldEnd).slice(0, 10);
    if (nextStart > nextEnd) {
      return res.status(400).json({ success: false, error: 'Tanggal selesai tidak boleh lebih awal dari tanggal mulai' });
    }

    const sMs = Date.UTC(Number(nextStart.slice(0, 4)), Number(nextStart.slice(5, 7)) - 1, Number(nextStart.slice(8, 10)));
    const eMs = Date.UTC(Number(nextEnd.slice(0, 4)), Number(nextEnd.slice(5, 7)) - 1, Number(nextEnd.slice(8, 10)));
    const calcDays = Math.max(1, Math.round((eMs - sMs) / 86400000) + 1);
    const nextTotalDays = totalDays && Number(totalDays) > 0 ? parseInt(totalDays, 10) : calcDays;
    const nextReason = typeof reason === 'string' && reason.trim() ? reason.trim() : existing.reason;
    const nextStatus = ['pending', 'approved', 'rejected'].includes(String(status || '').toLowerCase())
      ? String(status).toLowerCase()
      : oldStatus;
    const nextApprovalNotes = typeof approvalNotes === 'string' ? approvalNotes : existing.approval_notes;

    // 1. Update hrm_leave_requests
    const updRes = await pool.query(
      `UPDATE hrm_leave_requests
       SET leave_type = $1,
           start_date = $2::date,
           end_date = $3::date,
           total_days = $4,
           reason = $5,
           status = $6,
           approval_notes = $7,
           updated_at = NOW()
       WHERE id = $8
       RETURNING *`,
      [nextType, nextStart, nextEnd, nextTotalDays, nextReason, nextStatus, nextApprovalNotes, existing.id]
    );
    const updated = updRes.rows[0];

    // 2. Bersihkan catatan hrm_attendances lama (yang bukan hasil clock-in) pada rentang tanggal lama
    const oldDates = [];
    for (let d = new Date(`${oldStart}T00:00:00Z`); d <= new Date(`${oldEnd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
      oldDates.push(d.toISOString().slice(0, 10));
    }
    const newDates = [];
    for (let d = new Date(`${nextStart}T00:00:00Z`); d <= new Date(`${nextEnd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
      newDates.push(d.toISOString().slice(0, 10));
    }
    const newDateSet = new Set(newDates);

    for (const dtStr of oldDates) {
      if (nextStatus !== 'approved' || !newDateSet.has(dtStr)) {
        await pool.query(
          `DELETE FROM hrm_attendances
           WHERE user_id = $1 AND attendance_date = $2::date
             AND clock_in IS NULL
             AND LOWER(COALESCE(status, '')) IN ('cuti', 'sakit', 'izin')`,
          [existing.user_id, dtStr]
        );
      }
    }

    // 3. Jika status baru = approved, sinkronkan status cuti/sakit/izin ke hrm_attendances pada rentang baru
    //    (termasuk menimpa presensi hadir/alfa/off yang sudah usang agar konsisten dengan cuti resmi)
    if (nextStatus === 'approved') {
      await syncLeaveToAttendances({
        ...updated,
        user_id: existing.user_id,
        start_date: nextStart,
        end_date: nextEnd,
        leave_type: nextType,
        reason: nextReason,
      });
    }

    // 4. Sinkronkan ledger & rekalkulasi akurat used_leave_days karyawan di hrm_profiles
    // recalculateUserLeaveUsedDays menghitung pengajuan sekali; entri ledger per request tidak perlu ditambah lagi
    await pool.query('DELETE FROM hrm_leave_ledger WHERE leave_request_id = $1', [existing.id]).catch(() => {});
    await recalculateUserLeaveUsedDays(pool, existing.user_id).catch((e) =>
      console.warn('[Edit Leave Recalc Warn]:', e.message)
    );

    res.json({
      success: true,
      message: `Pengajuan cuti ${existing.full_name} berhasil diperbarui (${nextStart} s/d ${nextEnd}, ${nextTotalDays} hari, status: ${nextStatus}).`,
      data: updated,
    });
  } catch (err) {
    console.error('[PUT /api/leaves/:id Error]:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/leaves/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const lRes = await pool.query(
      `SELECT l.*, p.full_name, p.nip 
       FROM hrm_leave_requests l 
       JOIN hrm_profiles p ON l.user_id = p.id 
       WHERE l.id::text = $1 LIMIT 1`,
      [id]
    );
    if (lRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Pengajuan cuti tidak ditemukan' });
    }
    const leave = lRes.rows[0];

    // 1. Hitung hari yang benar-benar dikembalikan (hanya cuti tahunan aktif, dihitung sekali dari total_days)
    const isAnnualLeave = ['cuti_tahunan', 'annual_leave', 'cuti'].includes(String(leave.leave_type || '').toLowerCase());
    const deductedDays = isAnnualLeave && ['pending', 'approved'].includes(String(leave.status || '').toLowerCase())
      ? Math.max(0, Number(leave.total_days || 1))
      : 0;

    // 2. Hapus entri ledger terkait pengajuan ini (tidak dipakai untuk rollback agar tidak hitung ganda)
    await pool.query('DELETE FROM hrm_leave_ledger WHERE leave_request_id = $1', [leave.id]);

    // 4. Hapus relief substitutes & overtime records terkait
    const subRecords = await pool.query(
      'SELECT overtime_record_id FROM hrm_leave_daily_substitutes WHERE leave_request_id = $1 AND overtime_record_id IS NOT NULL',
      [leave.id]
    );
    for (const row of subRecords.rows) {
      if (row.overtime_record_id) {
        await pool.query('DELETE FROM hrm_overtime_records WHERE id = $1', [row.overtime_record_id]).catch(() => {});
      }
    }
    await pool.query('DELETE FROM hrm_leave_daily_substitutes WHERE leave_request_id = $1', [leave.id]);
    await pool.query('DELETE FROM hrm_shift_substitutions WHERE reference_id = $1::text', [leave.id]).catch(() => {});

    // 5. Rollback hrm_attendances untuk rentang tanggal cuti
    const sDate = new Date(leave.start_date);
    const eDate = new Date(leave.end_date || leave.start_date);
    for (let dt = new Date(sDate); dt <= eDate; dt.setDate(dt.getDate() + 1)) {
      const curDateStr = dt.toISOString().split('T')[0];
      const schedRes = await pool.query(
        'SELECT is_off FROM hrm_employee_schedules WHERE user_id = $1 AND schedule_date = $2::date LIMIT 1',
        [leave.user_id, curDateStr]
      );
      const isSchedOff = schedRes.rows.length > 0 && schedRes.rows[0].is_off;

      const attRes = await pool.query(
        'SELECT id, clock_in, status FROM hrm_attendances WHERE user_id = $1 AND attendance_date = $2::date',
        [leave.user_id, curDateStr]
      );

      for (const att of attRes.rows) {
        if (att.clock_in) {
          await pool.query(
            "UPDATE hrm_attendances SET status = 'hadir', updated_at = NOW() WHERE id = $1",
            [att.id]
          );
        } else if (isSchedOff) {
          await pool.query(
            "UPDATE hrm_attendances SET status = 'off', notes = 'Libur Sesuai Matriks Roster', updated_at = NOW() WHERE id = $1",
            [att.id]
          );
        } else if (att.status === 'cuti') {
          await pool.query('DELETE FROM hrm_attendances WHERE id = $1', [att.id]);
        }
      }
    }

    // 6. Hapus pengajuan cuti lalu hitung ulang used_leave_days dari sumber tunggal (request + baseline/manual)
    await pool.query('DELETE FROM hrm_leave_requests WHERE id = $1', [leave.id]);
    await recalculateUserLeaveUsedDays(pool, leave.user_id).catch((e) =>
      console.warn('[DeleteLeave Recalc Warn]:', e.message)
    );

    res.json({
      success: true,
      message: `Pengajuan cuti ${leave.full_name} (${String(leave.start_date).slice(0, 10)} s/d ${String(leave.end_date).slice(0, 10)}) berhasil dibatalkan/dihapus. Kuota cuti (${deductedDays} hari) dan status presensi otomatis dikembalikan.`,
    });
  } catch (err) {
    console.error('[DeleteLeave] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update Status Cuti / Izin / Izin Darurat (Approval oleh Korlap, Admin, K3, atau Pimpinan)
app.put('/api/leaves/:id/status', async (req, res) => {
  const { id } = req.params;
  const { status, approverId, approverName, notes, substituteId, substituteName, substituteNip, dailySubstitutes, noSubstituteNeeded } = req.body;
  const isNoSubNeeded = noSubstituteNeeded === true || noSubstituteNeeded === 'true';
  if (!['approved', 'rejected'].includes(status)) {
    return res.status(400).json({ success: false, error: 'Status tidak valid (hanya approved / rejected)' });
  }

  try {
    const lRes = await pool.query(`
      SELECT l.*, p.full_name as user_name, p.nip as user_nip, d.name as division_name, p.phone as user_phone
      FROM hrm_leave_requests l
      JOIN hrm_profiles p ON l.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      WHERE l.id::text = $1 LIMIT 1
    `, [id]);
    if (lRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Pengajuan cuti tidak ditemukan' });
    }
    const leave = lRes.rows[0];

    // Guard Anti-Reapproval & Anti-Double Approved Leave
    if (leave.status === 'approved' && status === 'approved') {
      return res.status(400).json({
        success: false,
        error: 'Permohonan cuti ini sudah berstatus DISETUJUI sebelumnya. Tidak diperbolehkan menyetujui ulang.',
      });
    }

    if (status === 'approved') {
      const overlapApproved = await pool.query(
        `SELECT id, leave_type, start_date, end_date FROM hrm_leave_requests
         WHERE user_id = $1 AND id != $2 AND status = 'approved'
           AND (start_date <= $4::date AND end_date >= $3::date)
         LIMIT 1`,
        [leave.user_id, leave.id, leave.start_date, leave.end_date]
      );
      if (overlapApproved.rows.length > 0) {
        return res.status(400).json({
          success: false,
          error: `Karyawan ${leave.user_name} sudah memiliki permohonan cuti (${overlapApproved.rows[0].leave_type}) yang disetujui pada periode tanggal yang sama. Dilarang menyetujui pengajuan ganda.`,
        });
      }

      // Guard Kuota Cuti Tahunan saat Persetujuan: cegah persetujuan jika kuota cuti tahunan karyawan sudah habis / tidak mencukupi
      if (['cuti_tahunan', 'annual_leave', 'cuti'].includes(String(leave.leave_type || '').toLowerCase())) {
        const profRes = await pool.query(`SELECT * FROM hrm_profiles WHERE id = $1 LIMIT 1`, [leave.user_id]);
        const prof = profRes.rows[0];
        if (prof) {
          const frpGrp = classifyFrpGroup(prof);
          const defaultQ = 12;
          const annualQuota = Number(prof.annual_leave_quota) > 0 ? Number(prof.annual_leave_quota) : defaultQ;
          const usedDays = frpGrp !== 'OTHER'
            ? await recalculateUserLeaveUsedDays(pool, leave.user_id)
            : Number(prof.used_leave_days || 0);
          const reqDays = Math.max(1, Number(leave.total_days || 1));
          const isCurrentlyPending = String(leave.status || '').toLowerCase() === 'pending';
          // Jika status saat ini masih 'pending', recalculateUserLeaveUsedDays / used_leave_days sudah menghitung reservasi pengajuan ini.
          // Kurangi reqDays terlebih dahulu agar pengajuan yang sedang disetujui tidak dihitung ganda (double-count).
          const usedDaysExcludingCurrent = isCurrentlyPending ? Math.max(0, usedDays - reqDays) : usedDays;
          const remainingQuota = Math.max(0, annualQuota - usedDaysExcludingCurrent);
          if (remainingQuota <= 0 || reqDays > remainingQuota) {
            return res.status(400).json({
              success: false,
              autoRejected: true,
              error: `Persetujuan otomatis ditolak: Kuota cuti tahunan ${leave.user_name} tidak mencukupi (tersisa ${remainingQuota} / ${annualQuota} hari, diajukan ${reqDays} hari).`,
            });
          }
        }
      }
    }

    // Aturan Zero Vacancy: Jika disetujui, pengganti wajib ada! (Kecuali 3 Petugas Lapangan Khusus Pimpinan)
    const isSpecial3 = isExemptFieldOfficer({
      id: leave.user_id,
      userId: leave.user_id,
      nip: leave.user_nip,
      email: leave.user_email,
    });
    const hasDaily = !isNoSubNeeded && Array.isArray(dailySubstitutes) && dailySubstitutes.length > 0;
    if (!isSpecial3 && !isNoSubNeeded && status === 'approved' && !substituteName && !leave.substitute_name && !hasDaily) {
      return res.status(400).json({
        success: false,
        error: 'Sesuai aturan Zero Vacancy, pekerjaan tidak boleh kosong! Anda wajib menetapkan Karyawan Pengganti Pos sebelum menyetujui pengajuan cuti (atau centang opsi Tanpa Pengganti jika pos tidak memerlukan pengganti).',
      });
    }

    // Aturan Ketat: Dilarang keras menggunakan karyawan pengganti yang sama secara berturut-turut (1 pengganti = maksimal 1 hari berturut-turut)
    if (!isSpecial3 && !isNoSubNeeded && status === 'approved') {
      const startD = new Date(String(leave.start_date).slice(0, 10) + 'T00:00:00Z');
      const endD = new Date(String(leave.end_date || leave.start_date).slice(0, 10) + 'T00:00:00Z');
      const totalLeaveDays = Math.max(1, Math.round((endD - startD) / 86400000) + 1);

      if (totalLeaveDays > 1 && !hasDaily) {
        return res.status(400).json({
          success: false,
          error: 'Dilarang menggunakan karyawan pengganti yang sama secara berturut-turut! Untuk cuti lebih dari 1 hari, wajib menetapkan rotasi pengganti harian yang berbeda setiap hari.',
        });
      }

      const assignmentsToValidate = hasDaily
        ? dailySubstitutes.map((ds) => ({
            subUserId: ds.substituteId || ds.id,
            subName: ds.substituteName || ds.name || 'Karyawan Pengganti',
            dutyDate: String(ds.date || ds.dutyDate || '').slice(0, 10),
          }))
        : (substituteId || leave.substitute_id)
        ? [{
            subUserId: substituteId || leave.substitute_id,
            subName: substituteName || leave.substitute_name || 'Karyawan Pengganti',
            dutyDate: String(leave.start_date).slice(0, 10),
          }]
        : [];

      // Urutkan per tanggal dan cek duplikat berturut-turut dalam pengajuan yang sama
      assignmentsToValidate.sort((a, b) => a.dutyDate.localeCompare(b.dutyDate));
      for (let i = 1; i < assignmentsToValidate.length; i++) {
        const prev = assignmentsToValidate[i - 1];
        const curr = assignmentsToValidate[i];
        if (prev.subUserId && curr.subUserId && String(prev.subUserId) === String(curr.subUserId)) {
          return res.status(400).json({
            success: false,
            error: `Pelanggaran Aturan Pengganti Berturut-Turut: ${curr.subName} tidak diperbolehkan menjadi pengganti pada ${prev.dutyDate} dan ${curr.dutyDate} secara berturut-turut.`,
          });
        }
      }

      // Cek juga terhadap database (apakah pengganti sudah mengganti di hari D-1 atau D+1 pada penugasan lain)
      for (const item of assignmentsToValidate) {
        if (!item.subUserId || !item.dutyDate) continue;
        const adjRes = await pool.query(
          `SELECT duty_date::text as conflict_date FROM hrm_leave_daily_substitutes
           WHERE substitute_id::text = $1
             AND leave_request_id != $2
             AND duty_date IN (($3::date - INTERVAL '1 day')::date, ($3::date + INTERVAL '1 day')::date)
           UNION
           SELECT duty_date::text as conflict_date FROM hrm_shift_substitutions
           WHERE relief_user_id::text = $1
             AND status = 'approved'
             AND duty_date IN (($3::date - INTERVAL '1 day')::date, ($3::date + INTERVAL '1 day')::date)
           LIMIT 1`,
          [String(item.subUserId), leave.id, item.dutyDate]
        ).catch(() => ({ rows: [] }));

        if (adjRes.rows.length > 0) {
          return res.status(400).json({
            success: false,
            error: `Pelanggaran Aturan Pengganti Berturut-Turut: ${item.subName} sudah bertugas sebagai pengganti pada ${adjRes.rows[0].conflict_date}, sehingga dilarang menjadi pengganti lagi pada ${item.dutyDate}.`,
          });
        }

        // Cek Zero Colliding Relief: Dilarang menugaskan lebih dari 1 personil pengganti untuk pos & tanggal yang sama
        const posConflictRes = await pool.query(
          `SELECT ss.duty_date::text as conflict_date, p.full_name as existing_sub_name
           FROM hrm_shift_substitutions ss
           JOIN hrm_profiles p ON ss.relief_user_id = p.id
           WHERE ss.original_user_id = $1
             AND ss.duty_date = $2::date
             AND ss.status = 'approved'
             AND (ss.reference_id IS NULL OR ss.reference_id != $3)
           LIMIT 1`,
          [leave.user_id, item.dutyDate, leave.id]
        ).catch(() => ({ rows: [] }));

        if (posConflictRes.rows.length > 0) {
          return res.status(400).json({
            success: false,
            error: `Bentrok Penugasan Pengganti: Pos ${leave.user_name} pada tanggal ${item.dutyDate} sudah resmi digantikan oleh ${posConflictRes.rows[0].existing_sub_name}. Dilarang menugaskan lebih dari 1 personil pengganti di hari dan pos yang sama.`,
          });
        }
      }
    }

    let validApproverId = null;
    if (approverId && UUID_REGEX.test(approverId)) {
      validApproverId = approverId;
    } else if (approverId) {
      const aRes = await pool.query(
        'SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) OR LOWER(full_name) = LOWER($1) LIMIT 1',
        [approverId]
      );
      if (aRes.rows.length > 0) validApproverId = aRes.rows[0].id;
    }

    let validSubId = isNoSubNeeded ? null : (substituteId || leave.substitute_id);
    if (validSubId && !UUID_REGEX.test(validSubId)) {
      const sRes = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [validSubId]);
      if (sRes.rows.length > 0) validSubId = sRes.rows[0].id;
    }

    let finalSubName = isNoSubNeeded ? null : (substituteName || leave.substitute_name);
    let finalSubNip = isNoSubNeeded ? null : (substituteNip || leave.substitute_nip);

    // Jika menggunakan format rotasi harian (1 hari = 1 orang)
    let dailySummaryFormatted = '';
    if (hasDaily) {
      const distinctNames = dailySubstitutes.map(s => s.substituteName || s.name).filter(Boolean);
      finalSubName = distinctNames.join(', ');
      validSubId = dailySubstitutes[0].substituteId || dailySubstitutes[0].id;
      finalSubNip = dailySubstitutes[0].substituteNip || dailySubstitutes[0].nip;
    }

    // Atomic compare-and-swap: cegah double-approval / race condition antar pejabat (Superadmin / Korlap / K3 / Admin)
    const updateRes = await pool.query(`
      UPDATE hrm_leave_requests SET
        status = $1,
        approved_by = $2,
        approval_notes = $3,
        substitute_id = $4,
        substitute_name = $5,
        substitute_nip = $6,
        forwarded_to_pimpinan = true,
        approved_at = NOW(),
        updated_at = NOW()
      WHERE id = $7
        AND ($1::varchar != 'approved' OR status != 'approved')
      RETURNING *;
    `, [status, validApproverId || null, notes || null, validSubId || null, finalSubName || null, finalSubNip || null, leave.id]);

    if (updateRes.rows.length === 0) {
      return res.status(409).json({
        success: false,
        error: 'Permohonan cuti ini sudah disetujui sebelumnya oleh pejabat lain (proteksi anti-duplikat aktif).',
      });
    }

    // 1. Sinkronisasi ledger saldo cuti (tanpa potong ganda jika sudah dipotong saat submit; auto-refund jika ditolak)
    const updatedUsedDays = await recordLeaveDecisionLedger(pool, { leave, decision: status, approverName });
    const quotaProfRes = await pool.query('SELECT annual_leave_quota, used_leave_days FROM hrm_profiles WHERE id = $1 LIMIT 1', [leave.user_id]);
    const quotaRow = quotaProfRes.rows[0] || {};
    const finalAnnualQuota = parseInt(quotaRow.annual_leave_quota || 12, 10);
    const finalUsedDays = parseInt(updatedUsedDays ?? quotaRow.used_leave_days ?? 0, 10);

    // 2. Jika disetujui & izin darurat, buka kunci kepulangan awal
    if (status === 'approved' && (leave.leave_type === 'izin_darurat' || leave.leave_type === 'emergency_leave')) {
      await pool.query(`
        UPDATE hrm_attendances SET
          is_early_leave = true,
          early_leave_approved = true,
          early_leave_reason = $1,
          is_locked = false,
          is_perimeter_breached = false,
          updated_at = NOW()
        WHERE user_id = $2 AND attendance_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date;
      `, [leave.reason, leave.user_id]);
    }

    // 2B. Sinkronisasi kehadiran harian (hrm_attendances) ke status Cuti/Izin agar tidak muncul hadir/mangkir
    if (status === 'approved') {
      await syncLeaveToAttendances(leave);
    }

    const typeLabel = (leave.leave_type || 'cuti').replace(/_/g, ' ').toUpperCase();
    const statusText = status === 'approved' ? 'DISETUJUI' : 'DITOLAK';

    if (status === 'approved') {
      // 3. AUTO-ASSIGN RELIEF SUBSTITUTES:
      if (hasDaily) {
        // Hapus alokasi lama jika ada
        await pool.query('DELETE FROM hrm_leave_daily_substitutes WHERE leave_request_id = $1', [leave.id]);

        const summaryLines = [];
        for (let idx = 0; idx < dailySubstitutes.length; idx++) {
          const ds = dailySubstitutes[idx];
          const subUserId = ds.substituteId || ds.id;
          const dutyDate = ds.date || ds.dutyDate;

          const sProfRes = await pool.query(
            'SELECT p.id, p.full_name, p.nip, p.phone, COALESCE(sp.hourly_overtime_rate, 23381.79) as rate FROM hrm_profiles p LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id WHERE p.id = $1',
            [subUserId]
          );
          const sProf = sProfRes.rows[0] || { id: subUserId, full_name: ds.substituteName || ds.name, nip: ds.substituteNip || ds.nip, phone: '' };
          const compensation = Math.round(parseFloat(sProf.rate || 23381.79) * 8.0);
          const subToken = crypto.randomBytes(12).toString('hex');

          await pool.query(`
            INSERT INTO hrm_leave_daily_substitutes (
              leave_request_id, duty_date, day_sequence, substitute_id, substitute_name, substitute_nip, substitute_phone,
              compensation_amount, confirmation_status, confirm_token, updated_at
            ) VALUES (
              $1, $2::date, $3, $4, $5, $6, $7, $8, 'confirmed', $9, NOW()
            )
            ON CONFLICT (leave_request_id, duty_date) DO UPDATE SET
              substitute_id = EXCLUDED.substitute_id,
              substitute_name = EXCLUDED.substitute_name,
              substitute_nip = EXCLUDED.substitute_nip,
              substitute_phone = EXCLUDED.substitute_phone,
              compensation_amount = EXCLUDED.compensation_amount,
              updated_at = NOW();
          `, [
            leave.id,
            dutyDate,
            idx + 1,
            sProf.id,
            sProf.full_name,
            sProf.nip,
            sProf.phone,
            compensation,
            subToken
          ]);

          // Terapkan pewarisan pos geofence dan SPKL lembur 1 hari khusus untuk pengganti ini di tanggal ini
          let createdOtId = null;
          try {
            const assignRes = await assignReliefSubstituteHelper({
              leaveId: leave.id,
              originalUserId: leave.user_id,
              reliefUserId: sProf.id,
              startDate: dutyDate,
              endDate: dutyDate,
              notes: notes || `Pengganti resmi cuti Hari ke-${idx + 1} (${dutyDate})`,
              adminId: validApproverId,
              adminName: approverName || 'Atasan / Korlap'
            });
            if (assignRes?.overtimeRecord?.id) {
              createdOtId = assignRes.overtimeRecord.id;
              await pool.query(
                'UPDATE hrm_leave_daily_substitutes SET overtime_record_id = $1 WHERE leave_request_id = $2 AND duty_date = $3::date',
                [createdOtId, leave.id, dutyDate]
              );
            }
          } catch (slotSubErr) {
            console.error(`[assignReliefSubstituteHelper Slot ${dutyDate} Error]:`, slotSubErr.message);
          }

          // In-App Notification (PWA / Mobile Flutter / Web UI)
          await pool.query(`
            INSERT INTO hrm_notifications (id, user_id, title, message, type, link, metadata, is_read, created_at)
            VALUES (gen_random_uuid(), $1, $2, $3, 'task', '/attendance', $4, false, NOW())
          `, [
            sProf.id,
            `🛡️ Surat Tugas Pengganti Pos (Hari ke-${idx + 1})`,
            `Anda resmi ditugaskan menggantikan ${leave.user_name} pada tanggal ${dutyDate}. Pos dinas & SPKL lembur 1 shift telah aktif otomatis.`,
            JSON.stringify({ leaveId: leave.id, dutyDate, overtimeId: createdOtId })
          ]).catch(() => {});

          // Realtime WebSocket broadcast
          broadcastNotification({
            title: `Surat Tugas Pengganti Pos (Hari ke-${idx + 1})`,
            message: `${sProf.full_name} resmi ditugaskan menggantikan ${leave.user_name} pada ${dutyDate}`,
            type: 'info',
            link: '/attendance',
            data: { userId: sProf.id, dutyDate, leaveId: leave.id }
          });

          // Ambil rincian shift yang diganti dan jadwal resmi pengganti
          let dutyShiftName = 'Shift I (07:30 - 15:30 WITA)';
          let dutyShiftStart = '07:30';
          let dutyShiftEnd = '15:30';
          try {
            const lSched = await pool.query(
              `SELECT * FROM hrm_employee_schedules WHERE user_id = $1 AND schedule_date = $2::date LIMIT 1`,
              [leave.user_id, dutyDate]
            );
            if (lSched.rows.length > 0 && !lSched.rows[0].is_off) {
              dutyShiftName = lSched.rows[0].shift_name || dutyShiftName;
              dutyShiftStart = lSched.rows[0].start_time ? lSched.rows[0].start_time.substring(0, 5) : dutyShiftStart;
              dutyShiftEnd = lSched.rows[0].end_time ? lSched.rows[0].end_time.substring(0, 5) : dutyShiftEnd;
            }
          } catch (_) {}

          let subOfficialShift = 'Libur / OFF';
          let subIsOff = true;
          try {
            const sSched = await pool.query(
              `SELECT * FROM hrm_employee_schedules WHERE user_id = $1 AND schedule_date = $2::date LIMIT 1`,
              [sProf.id, dutyDate]
            );
            if (sSched.rows.length > 0) {
              subIsOff = Boolean(sSched.rows[0].is_off || sSched.rows[0].shift_code === 'OFF');
              subOfficialShift = subIsOff ? 'Libur / OFF' : (sSched.rows[0].shift_name || 'Shift Resmi');
            }
          } catch (_) {}

          // Kirim notifikasi WhatsApp ke masing-masing personil pengganti harian
          if (sProf.phone) {
            const dailyWaMsg = `🛡️ *SURAT TUGAS PENGGANTI POS (HARI KE-${idx + 1})*\n` +
              `*PT. FAWWAZ RESKI PERWIRA*\n\n` +
              `Halo Rekan *${sProf.full_name}* (NIP: ${sProf.nip || '-'}),\n` +
              `Anda telah resmi ditugaskan menggantikan rekan kerja Anda:\n` +
              `👤 *Karyawan yang Diganti:* ${leave.user_name} (${leave.user_nip})\n` +
              `📅 *Tanggal Tugas:* *${dutyDate}* (Khusus 1 Hari)\n` +
              `⚡ *Shift yang Harus Diganti:* *${dutyShiftName} (${dutyShiftStart} - ${dutyShiftEnd} WITA)*\n` +
              `🗓️ *Jadwal Resmi Anda:* *${subOfficialShift}*\n` +
              `💰 *Kompensasi:* Lembur Resmi SPKL 1 Shift Penuh (8 Jam)\n\n` +
              `✅ Koordinat titik pos dinas telah diaktifkan otomatis di aplikasi PWA Anda untuk tanggal tersebut. Mohon bertugas sesuai jadwal.\n\n` +
              `_Sistem Sentinel HRM PT FRP_`;
            await sendWhatsAppAlert({ phone: sProf.phone, message: dailyWaMsg }).catch(() => {});
          }

          summaryLines.push(`• Hari ke-${idx + 1} (${dutyDate}): *${sProf.full_name}* (${sProf.nip || '-'}) gantikan *${dutyShiftName}* [Jadwal Asli: ${subOfficialShift}]`);
        }
        dailySummaryFormatted = summaryLines.join('\n');

        // Notifikasi In-App untuk Karyawan Pemohon Cuti
        await pool.query(`
          INSERT INTO hrm_notifications (id, user_id, title, message, type, link, metadata, is_read, created_at)
          VALUES (gen_random_uuid(), $1, $2, $3, 'leave', '/leave', $4, false, NOW())
        `, [
          leave.user_id,
          '✅ Pengajuan Cuti Disetujui Resmi',
          `Permohonan cuti Anda (${leave.start_date} s/d ${leave.end_date}) telah disetujui. Petugas pengganti harian telah dialokasikan sesuai SOP Zero Vacancy.`,
          JSON.stringify({ leaveId: leave.id })
        ]).catch(() => {});
      } else if (validSubId) {
        // Fallback single substitute
        try {
          await assignReliefSubstituteHelper({
            leaveId: leave.id,
            originalUserId: leave.user_id,
            reliefUserId: validSubId,
            startDate: leave.start_date,
            endDate: leave.end_date,
            notes: notes || `Pengganti resmi cuti/izin ${typeLabel}`,
            adminId: validApproverId,
            adminName: approverName || 'Atasan / Korlap'
          });
        } catch (subErr) {
          console.error('[assignReliefSubstituteHelper Error]:', subErr.message);
        }
      }

      // 4. NOTIFIKASI WHATSAPP KE SELURUH PIHAK: Pemohon, Korlap, K3, Admin, Superadmin, Pimpinan & Dirut
      let subProfile = null;
      if (validSubId) {
        try {
          const sRes = await pool.query("SELECT id, full_name, nip, phone FROM hrm_profiles WHERE id = $1 LIMIT 1", [validSubId]);
          if (sRes.rows.length > 0) subProfile = sRes.rows[0];
        } catch (_) {}
      }

      const formattedDetails = `${leave.start_date} s/d ${leave.end_date} (${leave.total_days} Hari)` +
        (dailySummaryFormatted ? `\n\n🛡️ *Rotasi Pengganti 1 Hari = 1 Orang:*\n${dailySummaryFormatted}` : '');

      await notifyAllPartiesViaWhatsApp({
        submissionType: typeLabel,
        details: formattedDetails,
        applicant: {
          id: leave.user_id,
          fullName: leave.user_name,
          nip: leave.user_nip,
          phone: leave.user_phone,
          divisionName: leave.division_name,
        },
        substitute: subProfile ? {
          id: subProfile.id,
          fullName: finalSubName || subProfile.full_name,
          nip: subProfile.nip,
          phone: subProfile.phone,
        } : (finalSubName ? { fullName: finalSubName, nip: substituteNip } : null),
        isDecision: true,
        decisionStatus: status,
        approverName: approverName || 'Atasan Lapangan',
        approvalNotes: notes || '',
        approvalLink: '/admin/approval?tab=leaves',
      });
    } else {
      // Jika permohonan Ditolak, kirimkan juga notifikasi penolakan ke pemohon dan tembusan manajemen
      await notifyAllPartiesViaWhatsApp({
        submissionType: typeLabel,
        details: `${leave.start_date} s/d ${leave.end_date} (${leave.total_days} Hari)`,
        applicant: {
          id: leave.user_id,
          fullName: leave.user_name,
          nip: leave.user_nip,
          phone: leave.user_phone,
          divisionName: leave.division_name,
        },
        isDecision: true,
        decisionStatus: 'rejected',
        approverName: approverName || 'Atasan Lapangan',
        approvalNotes: notes || '',
        approvalLink: '/admin/approval?tab=leaves',
      });
    }

    // In-app Notification ke pemohon
    await broadcastNotification({
      targetUserId: leave.user_id,
      title: `Pengajuan ${typeLabel} ${statusText}`,
      message: `Permohonan Anda (${leave.start_date} s/d ${leave.end_date}) telah ${statusText.toLowerCase()} oleh ${approverName || 'Atasan'}.${finalSubName ? ' Petugas Pengganti: ' + finalSubName : ''}`,
      type: status === 'approved' ? 'success' : 'warning',
      metadata: { leaveId: leave.id, status, approverName, substituteName: finalSubName, substituteId: validSubId },
    });

    // In-app Notification ke pengganti
    if (status === 'approved' && validSubId) {
      await broadcastNotification({
        targetUserId: validSubId,
        title: '🛡️ Surat Tugas Pengganti Pos (Zero Vacancy)',
        message: `Anda ditetapkan oleh ${approverName || 'Atasan'} sebagai Petugas Pengganti Pos untuk ${leave.user_name} pada periode ${leave.start_date} s/d ${leave.end_date}.`,
        type: 'info',
        metadata: { leaveId: leave.id, forUser: leave.user_name, startDate: leave.start_date, endDate: leave.end_date },
      });
    }

    res.json({
      success: true,
      data: updateRes.rows[0],
      balance: {
        annualLeaveQuota: finalAnnualQuota,
        usedLeaveDays: finalUsedDays,
        remainingLeaveDays: Math.max(0, finalAnnualQuota - finalUsedDays),
      },
      message: `Permohonan berhasil di-${statusText.toLowerCase()} dan notifikasi WhatsApp & sistem terkirim serentak.`,
    });
  } catch (err) {
    console.error('Leave status update error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 9. OVERTIME REQUESTS (SURAT PERINTAH LEMBUR) ─────────────────────────────
app.get('/api/overtime', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const { userId, status, divisionId, month, startDate, endDate } = req.query;
  try {
    let query = `
      SELECT o.*, 
             TO_CHAR(o.date, 'YYYY-MM-DD') as date_str,
             o.duration_hours as "durationHours",
             o.approved_hours as "approvedHours",
             o.rate_multiplier as "rateMultiplier",
             o.user_id as "userId",
             o.task_description as "taskDescription",
             p.full_name as user_name, 
             p.full_name as "userName",
             p.nip as user_nip, 
             p.nip as "userNip",
             d.name as division_name,
             d.name as "divisionName",
             p.division_id as user_division_id,
             ap.full_name as approver_name
      FROM hrm_overtime_records o
      JOIN hrm_profiles p ON o.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_profiles ap ON o.approved_by = ap.id
    `;
    const params = [];
    const conditions = [];
    // Rekapan hanya mencakup karyawan dengan NIP berawalan FR
    if (!userId) {
      conditions.push(`UPPER(REPLACE(REPLACE(p.nip, ' ', ''), '.', '')) LIKE 'FR%'`);
    }

    if (userId) {
      params.push(userId);
      conditions.push(`(o.user_id::text = $${params.length} OR LOWER(p.email) = LOWER($${params.length}) OR LOWER(p.nip) = LOWER($${params.length}))`);
    }
    if (status && status !== 'all') {
      params.push(status);
      conditions.push(`o.status = $${params.length}`);
    }
    if (divisionId) {
      params.push(divisionId);
      conditions.push(`p.division_id::text = $${params.length}`);
    }
    if (month) {
      params.push(month);
      conditions.push(`TO_CHAR(o.date, 'YYYY-MM') = $${params.length}`);
    } else if (startDate && endDate) {
      params.push(startDate);
      const p1 = params.length;
      params.push(endDate);
      const p2 = params.length;
      conditions.push(`o.date BETWEEN $${p1}::date AND $${p2}::date`);
    }
    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }
    query += ' ORDER BY o.date DESC, o.created_at DESC LIMIT 5000';
    const result = await pool.query(query, params);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper Guardrail Anti-Overbudget Lembur PT FRP
// 47 Shiftman Lapangan (Shipment): Plafon Rp 72.000.000 / bulan
// 33 Wisma Biring Ere (Rumah Tangga): Plafon Rp 4.000.000 / bulan
// Total Plafon Anggaran Sah Perusahaan: Rp 76.000.000 / bulan
const overtimeCostAlertSent = new Set();

async function verifyOvertimeBudgetGuardrail(dbPool, userId, otDateStr, newCompensationAmount, excludeRecordId = null, options = {}) {
  const monthStr = (otDateStr || '').substring(0, 7); // YYYY-MM
  if (!monthStr || monthStr.length !== 7) return { allowed: true };

  const uRes = await dbPool.query(`
    SELECT id, nip, email, full_name, operational_group, division_id
    FROM hrm_profiles
    WHERE id = $1
    LIMIT 1
  `, [userId]);
  if (uRes.rows.length === 0) return { allowed: true };
  const user = uRes.rows[0];

  if (classifyFrpGroup(user) === 'KARYAWAN TETAP') {
    return {
      allowed: false,
      reason: 'Karyawan Tetap (Muh Aslam Faisal, La Unga Samsi, Takdir) berstatus Non-Lembur dan tidak dapat diperlakukan lembur (SPKL). Hak lembur hanya untuk 80 personil Shipment & Rumah Tangga.',
    };
  }

  const nipUpper = (user.nip || '').toUpperCase();
  const groupUpper = (user.operational_group || '').toUpperCase();

  let isWisma = groupUpper.includes('RUMAH') || groupUpper.includes('WISMA');
  if (!isWisma && nipUpper.startsWith('FR')) {
    const num = parseInt(nipUpper.replace(/[^0-9]/g, ''), 10);
    if (num >= 1 && num <= 33) {
      isWisma = true;
    }
  }

  const [wmY, wmM] = String(monthStr || '').split('-').map(Number);
  const payDate = wmY && wmM ? new Date(wmY, wmM, 1) : new Date();
  const targetPayrollYm = `${payDate.getFullYear()}-${String(payDate.getMonth() + 1).padStart(2, '0')}`;
  const periodCapRes = await dbPool.query(
    'SELECT effective_shipment_budget, effective_wisma_budget, target_efficiency_min, target_efficiency_max, strict_gate_enabled FROM hrm_payroll_periods WHERE year = $1 AND month = $2 LIMIT 1',
    [payDate.getFullYear(), payDate.getMonth() + 1]
  );
  const effBudgets = resolveEffectiveBudgets(targetPayrollYm, periodCapRes.rows[0] || null);

  const groupName = isWisma ? 'RUMAH TANGGA (WISMA BIRING ERE)' : 'SHIPMENT (SHIFTMAN LAPANGAN)';
  const groupLimit = isWisma ? effBudgets.wismaCap : effBudgets.shipmentCap;
  const companyTotalLimit = effBudgets.totalCap;

  let queryAll = `
    SELECT COALESCE(SUM(o.compensation_amount), 0) as total_spent
    FROM hrm_overtime_records o
    JOIN hrm_profiles p ON o.user_id = p.id
    WHERE o.status = 'approved'
      AND to_char(o.date, 'YYYY-MM') = $1
  `;
  const paramsAll = [monthStr];
  if (excludeRecordId) {
    queryAll += ` AND o.id != $2`;
    paramsAll.push(excludeRecordId);
  }
  const allSpentRes = await dbPool.query(queryAll, paramsAll);
  const totalApprovedAll = parseFloat(allSpentRes.rows[0]?.total_spent || 0);

  let queryGroup = `
    SELECT COALESCE(SUM(o.compensation_amount), 0) as total_spent
    FROM hrm_overtime_records o
    JOIN hrm_profiles p ON o.user_id = p.id
    WHERE o.status = 'approved'
      AND to_char(o.date, 'YYYY-MM') = $1
  `;
  if (isWisma) {
    queryGroup += ` AND (UPPER(p.operational_group) LIKE '%RUMAH%' OR UPPER(p.operational_group) LIKE '%WISMA%' OR p.nip ~ '^(FR|FRP)0?7?0?(0[1-9]|1[0-9]|2[0-9]|3[0-3])$')`;
  } else {
    queryGroup += ` AND NOT (UPPER(p.operational_group) LIKE '%RUMAH%' OR UPPER(p.operational_group) LIKE '%WISMA%' OR p.nip ~ '^(FR|FRP)0?7?0?(0[1-9]|1[0-9]|2[0-9]|3[0-3])$')`;
  }
  const paramsGroup = [monthStr];
  if (excludeRecordId) {
    queryGroup += ` AND o.id != $2`;
    paramsGroup.push(excludeRecordId);
  }
  const groupSpentRes = await dbPool.query(queryGroup, paramsGroup);
  const currentGroupSpent = parseFloat(groupSpentRes.rows[0]?.total_spent || 0);

  const newTotalGroup = currentGroupSpent + Number(newCompensationAmount);
  const newTotalCompany = totalApprovedAll + Number(newCompensationAmount);

  if (newTotalGroup > groupLimit) {
    const sisa = Math.max(0, groupLimit - currentGroupSpent);
    return {
      allowed: false,
      reason: `Persetujuan/Pengajuan lembur ini melebihi Plafon Anggaran Resmi Grup ${groupName}. Plafon: Rp ${groupLimit.toLocaleString('id-ID')}, Realisasi: Rp ${Math.round(currentGroupSpent).toLocaleString('id-ID')}, Sisa Kuota: Rp ${Math.round(sisa).toLocaleString('id-ID')}. Nilai SPKL ini (Rp ${Math.round(newCompensationAmount).toLocaleString('id-ID')}) melebihi budget yang disediakan.`
    };
  }

  if (newTotalCompany > companyTotalLimit) {
    const sisa = Math.max(0, companyTotalLimit - totalApprovedAll);
    return {
      allowed: false,
      reason: `Persetujuan/Pengajuan lembur ini melebihi Plafon Anggaran Total Perusahaan (Rp ${companyTotalLimit.toLocaleString('id-ID')}). Realisasi Total: Rp ${Math.round(totalApprovedAll).toLocaleString('id-ID')}, Sisa Kuota: Rp ${Math.round(sisa).toLocaleString('id-ID')}. Ditolak oleh guardrail anti-overbudget.`
    };
  }

  // Strict Anti-Boncos Gate: Jika Shipment menembus Target Efisiensi Atas (default Rp 60jt dari Rp 65jt),
  // hanya Pimpinan / Direksi / Superadmin dengan flag forceBudgetOverride yang boleh meloloskan hingga Hard Cap.
  if (!isWisma && effBudgets.strictGateEnabled && newTotalGroup > effBudgets.targetMax) {
    const roleLower = String(options.approverRole || '').toLowerCase();
    const isExecutive =
      Boolean(options.forceBudgetOverride) &&
      (roleLower.includes('superadmin') || roleLower.includes('pimpinan') || roleLower.includes('direktur'));
    if (!isExecutive) {
      return {
        allowed: false,
        requiresExecutiveOverride: true,
        reason: `⛔ PENGAMAN ANTI-BONCOS AKTIF (Zona Ketat > Rp ${(effBudgets.targetMax / 1e6).toFixed(0)} Jt): Realisasi Shipment saat ini Rp ${Math.round(currentGroupSpent).toLocaleString('id-ID')} + SPKL ini (Rp ${Math.round(newCompensationAmount).toLocaleString('id-ID')}) melampaui Target Efisiensi Pimpinan Rp ${effBudgets.targetMax.toLocaleString('id-ID')} (dari budget Rp ${groupLimit.toLocaleString('id-ID')}). Diperlukan otorisasi khusus Pimpinan / Superadmin atau substitusi shift reguler.`
      };
    }
  }

  // WhatsApp Early Warning (dedup per bulan & ambang zona 55jt / 60jt)
  // Khusus rekonsiliasi Oktober 2026: mute early warning WhatsApp
  if (!isWisma && newTotalGroup >= effBudgets.targetMin && monthStr !== '2026-10') {
    const zoneKey = newTotalGroup > effBudgets.targetMax ? 'ORANGE_60JT' : 'YELLOW_55JT';
    const dedupKey = `${monthStr}_${zoneKey}`;
    if (!overtimeCostAlertSent.has(dedupKey)) {
      overtimeCostAlertSent.add(dedupKey);
      const pct = Math.round((newTotalGroup / groupLimit) * 100);
      const alertText =
        `⚠️ *EARLY WARNING BUDGET LEMBUR SHIPMENT (${monthStr})*\n\n` +
        `Realisasi lembur Shipment telah menyentuh *Rp ${Math.round(newTotalGroup).toLocaleString('id-ID')}* (*${pct}%* dari pagu efektif Rp ${groupLimit.toLocaleString('id-ID')}).\n` +
        `• Batas Aman Bawah: Rp ${effBudgets.targetMin.toLocaleString('id-ID')}\n` +
        `• Batas Ketat Atas: Rp ${effBudgets.targetMax.toLocaleString('id-ID')}\n\n` +
        `Sistem Anti-Boncos menyarankan seleksi ketat SPKL & rotasi personil jam rendah agar pencairan akhir bulan tetap terkendali di Rp 55–60 Juta.`;
      for (const phone of ['082291998026', '082192755755', '081355904897']) {
        sendWhatsAppAlert({ phone, message: alertText }).catch(() => {});
      }
    }
  }

  return { allowed: true, currentGroupSpent, remainingGroup: groupLimit - newTotalGroup };
}

app.post('/api/overtime', async (req, res) => {
  const {
    userId,
    date,
    startTime,
    endTime,
    durationHours,
    rateMultiplier,
    rate_multiplier,
    taskDescription,
    taskPhotoUrl,
    attachmentUrl,
    compensationAmount,
    supervisorName,
    supervisorSignature,
    scheduledEndTime,
    assignedByAdmin,
    isManualAdmin,
    status: requestedStatus,
    approvalNotes,
    adminId,
    adminName,
    fromSplMatrix,
  } = req.body;

  if (!userId || !date || !startTime || !endTime) {
    return res.status(400).json({ success: false, error: 'Data pengajuan lembur tidak lengkap (userId, tanggal, jam mulai & selesai wajib diisi)' });
  }

  // Wajib uraian tugas lembur
  if (!taskDescription || !taskDescription.trim()) {
    return res.status(400).json({ success: false, error: 'Uraian tugas/pekerjaan lembur wajib diisi sebelum mengajukan SPL.' });
  }

  const isAdminDirect = Boolean(assignedByAdmin || isManualAdmin || requestedStatus === 'approved');
  const targetStatus = isAdminDirect ? (requestedStatus || 'approved') : 'pending';

  const proofPhoto = taskPhotoUrl || attachmentUrl;
  if (!isAdminDirect && (!proofPhoto || !proofPhoto.trim())) {
    return res.status(400).json({ success: false, error: 'Pengajuan lembur WAJIB melampirkan foto bukti pekerjaan / lokasi tugas sebelum submit.' });
  }

  const finalProofPhoto = proofPhoto?.trim() || (isAdminDirect ? 'MANDAT_MANUAL_SUPERADMIN' : null);

  try {
    let validUserId = userId;
    let userProfile = null;
    if (UUID_REGEX.test(userId)) {
      const uRes = await pool.query(`
        SELECT p.*, d.name as division_name, r.name as role_name, COALESCE(sp.hourly_overtime_rate, 23381.79) as hourly_overtime_rate
        FROM hrm_profiles p
        LEFT JOIN hrm_divisions d ON p.division_id = d.id
        LEFT JOIN hrm_roles r ON p.role_id = r.id
        LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
        WHERE p.id = $1 LIMIT 1`, [userId]);
      userProfile = uRes.rows[0];
    } else {
      const uRes = await pool.query(`
        SELECT p.*, d.name as division_name, r.name as role_name, COALESCE(sp.hourly_overtime_rate, 23381.79) as hourly_overtime_rate
        FROM hrm_profiles p
        LEFT JOIN hrm_divisions d ON p.division_id = d.id
        LEFT JOIN hrm_roles r ON p.role_id = r.id
        LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
        WHERE LOWER(p.email) = LOWER($1) OR LOWER(p.nip) = LOWER($1) LIMIT 1`, [userId]);
      userProfile = uRes.rows[0];
      if (userProfile) validUserId = userProfile.id;
    }

    if (!userProfile) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan dalam sistem' });
    }

    // Aturan Direksi PT FRP: Karyawan Tetap (Aslam, Samsi, Takdir) berstatus Non-Lembur, dan hak lembur (SPKL) HANYA berlaku untuk 80 orang personil lapangan/operasional yang sah (Shipment & Rumah Tangga)
    if (classifyFrpGroup(userProfile) === 'KARYAWAN TETAP') {
      return res.status(403).json({
        success: false,
        error: 'Karyawan Tetap (Muh Aslam Faisal, La Unga Samsi, Takdir) tidak berhak dan tidak dapat diperlakukan lembur (SPKL). Hak lembur hanya untuk 80 personil Shipment & Rumah Tangga.'
      });
    }
    const isEligible = userProfile.overtime_eligible === true || 
                       ['SHIPMENT', 'RUMAH TANGGA'].includes((userProfile.operational_group || '').toUpperCase());
    if (!isEligible) {
      return res.status(403).json({
        success: false,
        error: 'Sesuai SK Direksi PT. FAWWAZ RESKI PERWIRA, hak lembur (SPKL) hanya berlaku untuk 80 orang personil operasional lapangan & wisma yang sah.'
      });
    }

    const officialRate = parseFloat(userProfile.hourly_overtime_rate) || 23381.79;
    let hours = durationHours !== undefined ? parseFloat(durationHours) : 2.0;

    // Batasan lembur wajib / perintah langsung maksimal 3 jam
    const isWajibDarurat = (taskDescription || '').toLowerCase().includes('wajib') || 
                           (taskDescription || '').toLowerCase().includes('darurat') ||
                           (taskDescription || '').toLowerCase().includes('darurat_wajib');
    if (isWajibDarurat && hours > 3) {
      hours = 3.0;
    }

    // Cek apakah tanggal lembur adalah hari libur nasional atau istirahat mingguan
    const otDateObj = new Date(date);
    const dayOfWeek = otDateObj.getDay();
    let isHolidayOrWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    if (!isHolidayOrWeekend) {
      const holCheck = await pool.query(`SELECT id FROM hrm_national_holidays WHERE holiday_date = $1 LIMIT 1`, [date]).catch(() => ({ rows: [] }));
      if (holCheck.rows.length > 0) isHolidayOrWeekend = true;
    }

    // Formula Lembur Berjenjang & Aturan Khusus Sub-Divisi PT FRP
    const divUpper = String(userProfile.division_name || '').toUpperCase();
    const nameLower = String(userProfile.full_name || '').toLowerCase();
    const nipUpper = String(userProfile.nip || '').toUpperCase();
    const isTimbanganOrSegel = divUpper.includes('TIMBANGAN') || divUpper.includes('SEGEL');
    const isMatchingOrIchtiar = divUpper.includes('MATCHING') || nameLower.includes('ichtiar') || nameLower.includes('icthiar') || nipUpper.replace(/[^A-Z0-9]/g, '') === 'FR07044';
    const descLower = String(taskDescription || '').toLowerCase();
    const isDayOff = Boolean(isHolidayOrWeekend || descLower.includes('[off]') || descLower.includes('libur roster') || descLower.includes('hari libur'));

    const reqMultiplier = rateMultiplier !== undefined ? Number(rateMultiplier) : (rate_multiplier !== undefined ? Number(rate_multiplier) : null);

    let comp = 0;
    let payHours = 0;
    let finalRateMultiplier = 2.0;

    if (reqMultiplier === 1.5) {
      // Input eksplisit pengali 1.5x (Kelebihan Jam Shift Reguler Jam ke-1)
      finalRateMultiplier = 1.5;
      payHours = hours * 1.5;
      comp = Math.round(payHours * officialRate);
    } else if (reqMultiplier === 3.0) {
      finalRateMultiplier = 3.0;
      payHours = hours * 3.0;
      comp = Math.round(payHours * officialRate);
    } else if (reqMultiplier === 4.0) {
      finalRateMultiplier = 4.0;
      payHours = hours * 4.0;
      comp = Math.round(payHours * officialRate);
    } else if (reqMultiplier === 2.0 && !isDayOff && (descLower.includes('[m2w]') || descLower.includes('kelebihan') || descLower.includes('reguler'))) {
      finalRateMultiplier = 2.0;
      payHours = hours * 2.0;
      comp = Math.round(payHours * officialRate);
    } else if (reqMultiplier === 2.0 && isDayOff) {
      finalRateMultiplier = 2.0;
      if (isMatchingOrIchtiar) {
        const breakDed = hours > 1 ? 1 : 0;
        payHours = Math.max(0, hours - breakDed) * 2.0;
      } else {
        payHours = hours * 2.0;
      }
      comp = Math.round(payHours * officialRate);
    } else if (isMatchingOrIchtiar) {
      // 1. MATCHING & ICHTIAR: selalu dipotong istirahat 1 jam.
      // Hari OFF: seluruh jam efektif 2.0x. Hari Kerja: jam ke-1 1.5x, sisa 2.0x.
      const breakDed = hours > 1 ? 1 : 0;
      const eff = Math.max(0, hours - breakDed);
      if (isDayOff) {
        finalRateMultiplier = 2.0;
        payHours = eff * 2.0;
        comp = Math.round(payHours * officialRate);
      } else {
        const h1 = Math.min(1, eff);
        const h2 = Math.max(0, eff - 1);
        payHours = (h1 * 1.5) + (h2 * 2.0);
        finalRateMultiplier = eff <= 1 ? 1.5 : 2.0;
        comp = Math.round(payHours * officialRate);
      }
    } else if (isTimbanganOrSegel) {
      // 2. TIMBANGAN & SEGEL: TANPA POTONGAN ISTIRAHAT.
      // Langsung pengali 2.0x, kecuali lembur di bawah 5 jam memakai pengali 1.5x.
      finalRateMultiplier = hours < 5 ? 1.5 : 2.0;
      payHours = hours < 5 ? hours * 1.5 : hours * 2.0;
      comp = Math.round(payHours * officialRate);
    } else if (isDayOff) {
      // 3. SHIPMENT UMUM LAINNYA:
      finalRateMultiplier = 2.0;
      const breakDed = hours > 1 ? 1 : 0;
      payHours = Math.max(0, hours - breakDed) * 2.0;
      comp = Math.round(payHours * officialRate);
    } else {
      const breakDed = hours > 6 ? 1 : 0;
      const eff = Math.max(0, hours - breakDed);
      const h1 = Math.min(1, eff);
      const h2 = Math.max(0, eff - 1);
      payHours = (h1 * 1.5) + (h2 * 2.0);
      finalRateMultiplier = hours === 1 ? 1.5 : 2.0;
      comp = Math.round(payHours * officialRate);
    }

    // Verifikasi Guardrail Anti-Overbudget Lembur PT FRP (Total Rp 76 Jt: Shipment Rp 72 Jt, Wisma Rp 4 Jt)
    if (targetStatus === 'approved') {
      const budgetGuard = await verifyOvertimeBudgetGuardrail(pool, validUserId, date, comp);
      if (!budgetGuard.allowed) {
        return res.status(403).json({ success: false, error: budgetGuard.reason });
      }
    }

    let validApproverId = null;
    if (adminId && UUID_REGEX.test(adminId)) {
      validApproverId = adminId;
    }

    const finalApproverName = targetStatus === 'approved' ? (adminName || 'Super Administrator') : null;
    const finalApprovalNotes = targetStatus === 'approved' ? (approvalNotes || 'Ditugaskan dan disahkan langsung oleh Super Administrator') : null;
    const finalPhase = targetStatus === 'approved' ? 'completed' : 'requested';

    // 🛡️ ANTI-DUPLICATE GUARD LEVEL 1:
    // Cegah pengajuan lembur jika sudah ada SPKL aktif/disetujui pada tanggal dan jam/shift yang sama.
    // Pengecualian presisi untuk Matriks SPL Superadmin: sub-baris pengali berbeda ([M15], [M2W], [M2R], [M3], [M4])
    // pada tanggal yang sama adalah tier pengali yang saling melengkapi (bukan duplikat shift), sehingga hanya diblokir jika tier-nya sama.
    const incomingMatrixTagMatch = String(finalApprovalNotes || approvalNotes || '').match(/\[(M15|M2W|M2R|M3|M4)\]/i);
    const incomingMatrixTag = incomingMatrixTagMatch ? incomingMatrixTagMatch[1].toUpperCase() : '';
    const incomingMult = Number(req.body.rateMultiplier || req.body.rate_multiplier || 0);

    const dupCheck = (isAdminDirect && incomingMatrixTag)
      ? await pool.query(`
          SELECT id, status, source, start_time, end_time, duration_hours, task_description, approved_by_name, rate_multiplier, approval_notes
          FROM hrm_overtime_records
          WHERE user_id = $1 AND date = $2::date
            AND status IN ('pending', 'approved')
            AND (
              COALESCE(approval_notes, '') ILIKE '%' || $3 || '%'
              OR (
                COALESCE(approval_notes, '') !~* '\\[(M15|M2W|M2R|M3|M4)\\]'
                AND $4::numeric > 0
                AND ABS(COALESCE(rate_multiplier, 0)::numeric - $4::numeric) < 0.01
              )
            )
          ORDER BY (CASE WHEN status = 'approved' THEN 1 ELSE 2 END), created_at DESC
          LIMIT 1;
        `, [validUserId, date, `[${incomingMatrixTag}]`, incomingMult])
      : await pool.query(`
          SELECT id, status, source, start_time, end_time, duration_hours, task_description, approved_by_name
          FROM hrm_overtime_records
          WHERE user_id = $1 AND date = $2::date
            AND status IN ('pending', 'approved')
            AND (
              (start_time = $3 AND end_time = $4)
              OR source = 'shift_relief'
              OR (start_time < $4 AND end_time > $3)
              OR created_at >= NOW() - INTERVAL '30 seconds'
            )
          ORDER BY (CASE WHEN status = 'approved' THEN 1 ELSE 2 END), created_at DESC
          LIMIT 1;
        `, [validUserId, date, startTime, endTime]);

    if (dupCheck.rows.length > 0) {
      const ex = dupCheck.rows[0];
      if (ex.status === 'approved') {
        const reliefDesc = ex.source === 'shift_relief' ? ' (Penugasan Pengganti Pos Resmi / Shift Relief)' : '';
        return res.status(409).json({
          success: false,
          error: `Pengajuan Ditolak: Anda sudah memiliki Surat Perintah Lembur (SPKL) yang telah DISETUJUI pada tanggal ${date} (${ex.start_time?.slice(0, 5)} - ${ex.end_time?.slice(0, 5)} WITA)${reliefDesc}. Dilarang mengajukan lembur ganda untuk jadwal shift yang sama.`,
          isDuplicateApproved: true,
          existingRecord: ex,
        });
      } else if (!isAdminDirect) {
        return res.json({
          success: true,
          data: ex,
          message: 'Pengajuan lembur Anda sudah tercatat sebelumnya dan sedang menunggu verifikasi.',
          isDuplicateSuppressed: true,
        });
      }
    }

    const query = `
      INSERT INTO hrm_overtime_records (
        user_id, date, start_time, end_time, scheduled_end_time, duration_hours, approved_hours, task_description, rate_applied, compensation_amount, status, supervisor_name, supervisor_signature, task_photo_url, overtime_phase, approved_by, approved_by_name, approval_notes, rate_multiplier
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
      RETURNING *;
    `;
    const result = await pool.query(query, [
      validUserId,
      date,
      startTime,
      endTime,
      scheduledEndTime || endTime,
      hours,
      targetStatus === 'approved' ? hours : null,
      taskDescription.trim(),
      officialRate,
      comp,
      targetStatus,
      supervisorName || null,
      supervisorSignature || null,
      finalProofPhoto,
      finalPhase,
      targetStatus === 'approved' ? validApproverId : null,
      finalApproverName,
      finalApprovalNotes,
      finalRateMultiplier,
    ]);

    const otRow = result.rows[0];

    const isOctober2026 = typeof date === 'string' && date.startsWith('2026-10');

    if (isAdminDirect && targetStatus === 'approved') {
      // Khusus pengeditan lembur dari Matriks SPL: jangan kirim notifikasi WhatsApp ke karyawan.
      if (userProfile.phone && !isOctober2026 && !fromSplMatrix) {
        const empWaMsg = `⏱️ *SURAT PERINTAH KERJA LEMBUR (SPKL) RESMI DITERBITKAN*\n\n` +
          `Halo *${userProfile.full_name}*,\n` +
          `Anda telah resmi ditugaskan lembur oleh *${finalApproverName}*:\n\n` +
          `📅 Tanggal: *${date}* (${startTime} - ${endTime}, ${hours} Jam)\n` +
          `📝 Tugas: "${taskDescription}"\n` +
          `📌 Status: *DISETUJUI RESMI*\n` +
          `💬 Catatan: "${finalApprovalNotes}"\n\n` +
          `⚡ Surat perintah lembur ini telah tercatat resmi di database operasional HRM PT FRP.`;
        sendWhatsAppAlert({ phone: userProfile.phone, message: empWaMsg }).catch(() => {});
      }

      await broadcastNotification({
        recipientRoles: ['superadmin', 'admin', 'pimpinan'],
        title: `⏱️ SPKL Lembur Manual Disahkan: ${userProfile.full_name}`,
        message: `${userProfile.full_name} ditugaskan lembur ${hours} Jam pada ${date} oleh ${finalApproverName}.`,
        type: 'overtime',
        link: '/admin/lembur',
        metadata: { overtimeId: otRow.id, userId: validUserId, date, hours },
        divisionId: userProfile.division_id || null,
      });

      return res.json({
        success: true,
        data: otRow,
        message: 'Surat Perintah Lembur berhasil diterbitkan dan langsung disetujui.',
      });
    }

    const submitterRole = (userProfile.role_name || userProfile.role_code || '').toLowerCase();
    const isSpecial3FieldOfficer = isLeadershipSpecialFieldOfficer(userProfile);
    const requiresLeadershipApproval = ['korlap', 'admin', 'k3'].some(r => submitterRole.includes(r)) || isSpecial3FieldOfficer;

    let execOtToken = null;
    if (isSpecial3FieldOfficer) {
      execOtToken = crypto.randomBytes(16).toString('hex');
      await pool.query('UPDATE hrm_overtime_records SET executive_approval_token = $1 WHERE id = $2', [execOtToken, otRow.id]);
    }

    // 📢 NOTIFIKASI WHATSAPP KE SELURUH PIHAK: Pemohon, Korlap, K3, Admin, Superadmin, Pimpinan & Dirut
    if (!isOctober2026) {
      await notifyAllPartiesViaWhatsApp({
        submissionType: 'LEMBUR (SPL)',
        details: `${date} (${startTime} - ${endTime}, ${hours} Jam) - Est. Rp ${comp.toLocaleString('id-ID')}`,
        applicantDetails: `${date} (${startTime} - ${endTime}, ${hours} Jam)`,
        applicant: {
          id: userProfile.id,
          fullName: userProfile.full_name,
          nip: userProfile.nip,
          phone: userProfile.phone,
          divisionName: userProfile.division_name,
        },
        reasonOrTask: taskDescription,
        approvalLink: '/admin/approval?tab=overtime',
        isSpecialOfficer: isSpecial3FieldOfficer,
        execToken: execOtToken,
      });
    }

    // Broadcast Notifikasi In-App
    await broadcastNotification({
      recipientRoles: ['korlap', 'admin', 'k3', 'superadmin', 'pimpinan', 'dirut'],
      title: '⏱️ Pengajuan Surat Perintah Lembur (SPL)',
      message: `${userProfile.full_name} (${userProfile.division_name || 'Operasional'}) mengajukan lembur pada ${date} (${startTime} - ${endTime}, ${hours} Jam): "${taskDescription}". Menunggu persetujuan.`,
      type: 'overtime',
      link: '/admin/approval?tab=overtime',
      metadata: { overtimeId: otRow.id, userId: validUserId, date, hours, compensation: comp, supervisorName },
      divisionId: userProfile.division_id || null,
    });

    res.json({
      success: true,
      data: otRow,
      message: 'Surat Perintah Lembur berhasil diajukan dan diteruskan via WA & sistem ke seluruh pihak terkait.',
    });
  } catch (err) {
    console.error('Overtime error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update Status Lembur (Approval / Rejection oleh Korlap / Admin / K3 / Pimpinan)
app.put('/api/overtime/:id/status', async (req, res) => {
  const { id } = req.params;
  const { status, approvedHours, approverId, approverName, notes } = req.body;
  if (!['approved', 'rejected'].includes(status)) {
    return res.status(400).json({ success: false, error: 'Status tidak valid (hanya approved / rejected)' });
  }

  try {
    const oRes = await pool.query(`
      SELECT o.*, p.full_name as user_name, p.nip as user_nip, d.name as division_name, p.phone as user_phone
      FROM hrm_overtime_records o
      JOIN hrm_profiles p ON o.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      WHERE o.id = $1 LIMIT 1
    `, [id]);
    if (oRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Pengajuan lembur tidak ditemukan' });
    }
    const ot = oRes.rows[0];

    // 🛡️ Guard Anti-Reapproval Lembur: cegah persetujuan ganda pada tiket SPKL yang sama
    if (ot.status === 'approved' && status === 'approved') {
      return res.status(409).json({
        success: false,
        error: 'Pengajuan lembur (SPKL) ini sudah berstatus DISETUJUI sebelumnya. Tidak diperbolehkan menyetujui ulang agar tidak terjadi data duplikat.',
        isDuplicateApprovalBlocked: true,
      });
    }

    // 🛡️ Aturan Khusus 3 Karyawan Tetap Pimpinan (Aslam, Samsi, Takdir): Dilarang lembur
    if (status === 'approved' && isLeadershipSpecialFieldOfficer({ id: ot.user_id, nip: ot.user_nip })) {
      return res.status(403).json({
        success: false,
        error: 'Sesuai kebijakan PT FRP, 3 Karyawan Tetap Khusus Pimpinan (Muh Aslam Faisal, La Unga Samsi, Takdir) tidak diberlakukan lembur (SPKL).',
      });
    }

    let validApproverId = null;
    if (approverId && UUID_REGEX.test(approverId)) {
      validApproverId = approverId;
    } else if (approverId) {
      const aRes = await pool.query(
        'SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) OR LOWER(full_name) = LOWER($1) LIMIT 1',
        [approverId]
      );
      if (aRes.rows.length > 0) validApproverId = aRes.rows[0].id;
    }

    const finalHours = approvedHours !== undefined ? Number(approvedHours) : Number(ot.duration_hours);
    const officialRate = Number(ot.rate_applied || 23381.79);

    const otDateObj = new Date(ot.date);
    const dayOfWeek = otDateObj.getDay();
    let isHolidayOrWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    if (!isHolidayOrWeekend) {
      const holCheck = await pool.query(`SELECT id FROM hrm_national_holidays WHERE holiday_date = $1 LIMIT 1`, [ot.date]).catch(() => ({ rows: [] }));
      if (holCheck.rows.length > 0) isHolidayOrWeekend = true;
    }

    const divUpper = String(ot.division_name || '').toUpperCase();
    const nameLower = String(ot.user_name || '').toLowerCase();
    const nipUpper = String(ot.user_nip || '').toUpperCase();
    const isTimbanganOrSegel = divUpper.includes('TIMBANGAN') || divUpper.includes('SEGEL');
    const isMatchingOrIchtiar = divUpper.includes('MATCHING') || nameLower.includes('ichtiar') || nameLower.includes('icthiar') || nipUpper.replace(/[^A-Z0-9]/g, '') === 'FR07044';
    const descLower = String(ot.task_description || '').toLowerCase();
    const isDayOff = Boolean(isHolidayOrWeekend || descLower.includes('[off]') || descLower.includes('libur roster') || descLower.includes('hari libur'));
    const isReliefDuty = Boolean(
      isHolidayOrWeekend ||
      descLower.includes('pengganti') ||
      descLower.includes('sambung') ||
      descLower.includes('relief') ||
      descLower.includes('cuti') ||
      descLower.includes('off') ||
      descLower.includes('libur')
    );

    let compensation = 0;
    let payHours = 0;
    if (isTimbanganOrSegel) {
      // 1. Divisi Timbangan & Segel:
      // Tanpa potongan istirahat (0 jam). Langsung pengali 2.0x, kecuali lembur < 5 jam pakai 1.5x.
      payHours = finalHours < 5 ? finalHours * 1.5 : finalHours * 2.0;
      compensation = Math.round(payHours * officialRate);
    } else if (isMatchingOrIchtiar) {
      // 2. Divisi Matching & Ichtiar: selalu potong istirahat 1 jam.
      // Hari Kerja: jam ke-1 1.5x, sisa 2.0x. Hari OFF: seluruh jam efektif 2.0x.
      const breakDed = finalHours > 1 ? 1 : 0;
      const eff = Math.max(0, finalHours - breakDed);
      if (isDayOff) {
        payHours = eff * 2.0;
      } else {
        const h1 = Math.min(1, eff);
        const h2 = Math.max(0, eff - 1);
        payHours = (h1 * 1.5) + (h2 * 2.0);
      }
      compensation = Math.round(payHours * officialRate);
    } else if (isReliefDuty) {
      // 3. Divisi Shipment lainnya (Pengganti Shift / Hari Libur OFF): Langsung Pengali 2.0x
      payHours = finalHours * 2.0;
      compensation = Math.round(payHours * officialRate);
    } else {
      // 4. Divisi Shipment Secara Keseluruhan (Kelebihan Jam Reguler Hari Kerja, misal Shift 7-7):
      // Jam ke-1 @ 1.5x, jam ke-2 & ke-3 @ 2.0x
      const h1 = Math.min(1, finalHours);
      const h2 = Math.max(0, finalHours - 1);
      payHours = (h1 * 1.5) + (h2 * 2.0);
      compensation = Math.round(payHours * officialRate);
    }

    // Verifikasi Guardrail Anti-Overbudget Lembur PT FRP
    if (status === 'approved') {
      // 🛡️ ANTI-DUPLICATE GUARD LEVEL 2 (APPROVAL LOCK):
      // Cegah approval jika karyawan sudah memiliki rekaman lembur lain yang sudah disetujui pada tanggal & jam yang beririsan
      const activeDuplicate = await pool.query(`
        SELECT id, source, task_description, start_time, end_time, duration_hours, approved_by_name
        FROM hrm_overtime_records
        WHERE user_id = $1 AND date = $2::date
          AND id != $3::uuid
          AND status = 'approved'
          AND (
            (start_time = $4 AND end_time = $5)
            OR (source = 'shift_relief' AND leave_request_id IS NOT NULL)
            OR (start_time < $5 AND end_time > $4)
          )
        ORDER BY created_at DESC LIMIT 1;
      `, [ot.user_id, ot.date, ot.id, ot.start_time, ot.end_time]);

      if (activeDuplicate.rows.length > 0) {
        const dup = activeDuplicate.rows[0];
        const dupSource = dup.source === 'shift_relief' ? 'Penugasan Pengganti Cuti (Shift Relief)' : 'SPKL resmi yang telah disahkan';
        return res.status(409).json({
          success: false,
          error: `Persetujuan Ditolak: Karyawan ini SUDAH memiliki lembur yang disetujui pada tanggal ${ot.date} melalui ${dupSource} (${dup.start_time?.slice(0, 5)} - ${dup.end_time?.slice(0, 5)} WITA, disetujui oleh: ${dup.approved_by_name || 'Admin'}). Tidak boleh menyetujui lembur ganda untuk sesi yang sama.`,
          isDuplicateApprovalBlocked: true,
          duplicateId: dup.id,
        });
      }

      const budgetGuard = await verifyOvertimeBudgetGuardrail(pool, ot.user_id, ot.date, compensation, ot.id, {
        forceBudgetOverride: Boolean(req.body?.forceBudgetOverride),
        approverRole: String(req.body?.approverRole || approverName || ''),
      });
      if (!budgetGuard.allowed) {
        return res.status(403).json({
          success: false,
          error: budgetGuard.reason,
          requiresExecutiveOverride: Boolean(budgetGuard.requiresExecutiveOverride),
        });
      }
    }

    const nextPhase = status === 'approved' ? 'in_progress' : 'rejected';

    // Atomic compare-and-swap: hanya 1 persetujuan yang boleh berhasil pada tiket SPKL yang sama
    const updateRes = await pool.query(`
      UPDATE hrm_overtime_records SET
        status = $1::varchar,
        overtime_phase = $2::varchar,
        duration_hours = $3::numeric,
        approved_hours = CASE WHEN $1::varchar = 'approved' THEN $3::numeric ELSE 0::numeric END,
        compensation_amount = $4::numeric,
        approved_by = $5::uuid,
        approved_by_name = $6::varchar,
        approval_notes = $7::text,
        forwarded_to_pimpinan = true,
        approved_at = NOW(),
        started_at = CASE WHEN $1::varchar = 'approved' AND started_at IS NULL THEN NOW() ELSE started_at END,
        updated_at = NOW()
      WHERE id = $8::uuid
        AND ($1::varchar != 'approved' OR status != 'approved')
      RETURNING *;
    `, [
      status,
      nextPhase,
      finalHours,
      compensation,
      validApproverId || null,
      approverName || 'Super Administrator',
      notes || (status === 'approved' ? 'Disetujui oleh Super Administrator' : 'Ditolak'),
      id
    ]);

    if (updateRes.rows.length === 0) {
      return res.status(409).json({
        success: false,
        error: 'Pengajuan lembur (SPKL) ini sudah disetujui sebelumnya oleh pejabat lain (proteksi anti-duplikat aktif).',
        isDuplicateApprovalBlocked: true,
      });
    }

    // 📢 NOTIFIKASI WHATSAPP KE SELURUH PIHAK: Pemohon, Korlap, K3, Admin, Superadmin, Pimpinan & Dirut
    // Kebijakan PT FRP: Informasi nominal dirahasiakan dari teks pengumuman/karyawan
    // Khusus rekonsiliasi & backfill lembur Oktober 2026: Jangan kirim notifikasi WhatsApp
    const isOtOctober2026 = ot.date && String(ot.date).startsWith('2026-10');
    if (!isOtOctober2026) {
      await notifyAllPartiesViaWhatsApp({
        submissionType: 'LEMBUR (SPL)',
        details: `${ot.date} (${ot.start_time} - ${ot.end_time}, ${finalHours} Jam)`,
        applicant: {
          id: ot.user_id,
          fullName: ot.user_name,
          nip: ot.user_nip,
          phone: ot.user_phone,
          divisionName: ot.division_name,
        },
        reasonOrTask: ot.task_description,
        isDecision: true,
        decisionStatus: status,
        approverName: approverName || 'Atasan Lapangan',
        approvalNotes: notes || '',
        approvalLink: '/admin/approval?tab=overtime',
      });
    }

    // Send notification to employee
    const statusText = status === 'approved' ? 'DISETUJUI' : 'DITOLAK';
    await broadcastNotification({
      targetUserId: ot.user_id,
      title: `Surat Perintah Lembur (SPL) ${statusText}`,
      message: `Permohonan lembur Anda pada tanggal ${ot.date} (${finalHours} Jam kerja) telah ${statusText} oleh ${approverName || 'Atasan/HRD'}. Waktu lembur aktif.${notes ? ' Catatan: ' + notes : ''}`,
      type: status === 'approved' ? 'success' : 'warning',
      metadata: { overtimeId: id, status, compensation, approverName },
    });

    res.json({
      success: true,
      data: updateRes.rows[0],
      message: `Pengajuan lembur berhasil di-${status} dan diteruskan ke Pimpinan.`,
    });
  } catch (err) {
    console.error('Update overtime error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/overtime/:id - Edit / Koreksi Detail SPKL Lembur (Superadmin / Admin)
app.put('/api/overtime/:id', async (req, res, next) => {
  const { id } = req.params;
  // Rute literal (mis. /api/overtime/real-limits, /cost-control-targets) terdaftar setelah ini: teruskan.
  if (!UUID_REGEX.test(String(id))) return next();
  const {
    date,
    startTime,
    endTime,
    durationHours,
    rateMultiplier,
    rate_multiplier,
    taskDescription,
    status: newStatus,
    approvalNotes,
  } = req.body;

  try {
    const oRes = await pool.query(`
      SELECT o.*, p.full_name as user_name, p.nip as user_nip, d.name as division_name, p.phone as user_phone
      FROM hrm_overtime_records o
      JOIN hrm_profiles p ON o.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      WHERE o.id = $1 LIMIT 1
    `, [id]);
    if (oRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Pengajuan lembur tidak ditemukan' });
    }
    const ot = oRes.rows[0];

    const finalDate = date || ot.date;
    const finalStart = startTime || ot.start_time;
    const finalEnd = endTime || ot.end_time;
    const finalDesc = taskDescription !== undefined ? taskDescription.trim() : ot.task_description;
    const finalStatus = newStatus || ot.status || 'approved';
    const finalHours = durationHours !== undefined ? Number(durationHours) : Number(ot.duration_hours);
    const officialRate = Number(ot.rate_applied || 23381.79);

    // Hitung ulang kompensasi sesuai Kepmenakertrans No. 102/2004 & PP 35/2021
    const otDateObj = new Date(finalDate);
    const dayOfWeek = otDateObj.getDay();
    let isHolidayOrWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    if (!isHolidayOrWeekend) {
      const holCheck = await pool.query(`SELECT id FROM hrm_national_holidays WHERE holiday_date = $1 LIMIT 1`, [finalDate]).catch(() => ({ rows: [] }));
      if (holCheck.rows.length > 0) isHolidayOrWeekend = true;
    }

    const divUpper = String(ot.division_name || '').toUpperCase();
    const nameLower = String(ot.user_name || '').toLowerCase();
    const nipUpper = String(ot.user_nip || '').toUpperCase();
    const isTimbanganOrSegel = divUpper.includes('TIMBANGAN') || divUpper.includes('SEGEL');
    const isMatchingOrIchtiar = divUpper.includes('MATCHING') || nameLower.includes('ichtiar') || nameLower.includes('icthiar') || nipUpper.replace(/[^A-Z0-9]/g, '') === 'FR07044';
    const descLower = String(finalDesc || '').toLowerCase();
    const isDayOff = Boolean(isHolidayOrWeekend || descLower.includes('[off]') || descLower.includes('libur roster') || descLower.includes('hari libur'));

    const reqMultiplier = rateMultiplier !== undefined ? Number(rateMultiplier) : (rate_multiplier !== undefined ? Number(rate_multiplier) : (ot.rate_multiplier ? Number(ot.rate_multiplier) : null));

    let compensation = 0;
    let payHours = 0;
    let finalRateMultiplier = 2.0;

    if (reqMultiplier === 1.5) {
      // Input eksplisit pengali 1.5x (Kelebihan Jam Shift Reguler Jam ke-1)
      finalRateMultiplier = 1.5;
      payHours = finalHours * 1.5;
      compensation = Math.round(payHours * officialRate);
    } else if (reqMultiplier === 3.0) {
      finalRateMultiplier = 3.0;
      payHours = finalHours * 3.0;
      compensation = Math.round(payHours * officialRate);
    } else if (reqMultiplier === 4.0) {
      finalRateMultiplier = 4.0;
      payHours = finalHours * 4.0;
      compensation = Math.round(payHours * officialRate);
    } else if (reqMultiplier === 2.0 && !isDayOff && (descLower.includes('[m2w]') || descLower.includes('kelebihan') || descLower.includes('reguler'))) {
      finalRateMultiplier = 2.0;
      payHours = finalHours * 2.0;
      compensation = Math.round(payHours * officialRate);
    } else if (reqMultiplier === 2.0 && isDayOff) {
      finalRateMultiplier = 2.0;
      if (isMatchingOrIchtiar) {
        const breakDed = finalHours > 1 ? 1 : 0;
        payHours = Math.max(0, finalHours - breakDed) * 2.0;
      } else {
        payHours = finalHours * 2.0;
      }
      compensation = Math.round(payHours * officialRate);
    } else if (isMatchingOrIchtiar) {
      // 1. MATCHING & ICHTIAR: selalu potong istirahat 1 jam.
      // Hari OFF: seluruh jam efektif 2.0x. Hari Kerja: jam ke-1 1.5x, sisa 2.0x.
      const breakDed = finalHours > 1 ? 1 : 0;
      const eff = Math.max(0, finalHours - breakDed);
      if (isDayOff) {
        finalRateMultiplier = 2.0;
        payHours = eff * 2.0;
      } else {
        const h1 = Math.min(1, eff);
        const h2 = Math.max(0, eff - 1);
        payHours = (h1 * 1.5) + (h2 * 2.0);
        finalRateMultiplier = eff <= 1 ? 1.5 : 2.0;
      }
      compensation = Math.round(payHours * officialRate);
    } else if (isTimbanganOrSegel) {
      // 2. TIMBANGAN & SEGEL: TANPA POTONGAN ISTIRAHAT.
      // Langsung 2.0x, kecuali lembur < 5 jam pakai 1.5x.
      finalRateMultiplier = finalHours < 5 ? 1.5 : 2.0;
      payHours = finalHours < 5 ? finalHours * 1.5 : finalHours * 2.0;
      compensation = Math.round(payHours * officialRate);
    } else if (isDayOff) {
      // 3. SHIPMENT UMUM LAINNYA:
      finalRateMultiplier = 2.0;
      const breakDed = finalHours > 1 ? 1 : 0;
      payHours = Math.max(0, finalHours - breakDed) * 2.0;
      compensation = Math.round(payHours * officialRate);
    } else {
      const breakDed = finalHours > 6 ? 1 : 0;
      const eff = Math.max(0, finalHours - breakDed);
      const h1 = Math.min(1, eff);
      const h2 = Math.max(0, eff - 1);
      payHours = (h1 * 1.5) + (h2 * 2.0);
      finalRateMultiplier = finalHours === 1 ? 1.5 : 2.0;
      compensation = Math.round(payHours * officialRate);
    }

    // Verifikasi Budget Guardrail jika disetujui
    if (finalStatus === 'approved') {
      const budgetGuard = await verifyOvertimeBudgetGuardrail(pool, ot.user_id, finalDate, compensation, ot.id);
      if (!budgetGuard.allowed) {
        return res.status(403).json({ success: false, error: budgetGuard.reason });
      }
    }

    const updateRes = await pool.query(`
      UPDATE hrm_overtime_records SET
        date = $1::date,
        start_time = $2::time,
        end_time = $3::time,
        scheduled_end_time = $3::text,
        duration_hours = $4::numeric,
        approved_hours = CASE WHEN $5 = 'approved' THEN $4::numeric ELSE 0 END,
        compensation_amount = $6::numeric,
        task_description = $7,
        status = $5,
        approval_notes = COALESCE($8, approval_notes),
        rate_multiplier = $9::numeric,
        updated_at = NOW()
      WHERE id = $10
      RETURNING *;
    `, [finalDate, finalStart, finalEnd, finalHours, finalStatus, compensation, finalDesc, approvalNotes || null, finalRateMultiplier, id]);

    res.json({ success: true, data: updateRes.rows[0], message: 'Data SPKL lembur berhasil diperbarui' });
  } catch (err) {
    console.error('Error updating overtime record:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/overtime/:id - Hapus / Batalkan SPKL Lembur (Superadmin / Admin)
app.delete('/api/overtime/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const delRes = await pool.query('DELETE FROM hrm_overtime_records WHERE id = $1 RETURNING *', [id]);
    if (delRes.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Pengajuan lembur tidak ditemukan' });
    }
    res.json({ success: true, message: 'SPKL Lembur berhasil dihapus' });
  } catch (err) {
    console.error('Error deleting overtime record:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── ENDPOINTS REKAPAN KINERJA LAPANGAN (KORLAP, ADMIN, K3) ─────────────────
app.get('/api/analytics/field-recap', async (req, res) => {
  const { period = 'current_month', divisionId, startDate, endDate } = req.query;
  try {
    let startD, endD;
    const now = new Date();
    
    if (period === 'last_month') {
      const firstDayLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const lastDayLastMonth = new Date(now.getFullYear(), now.getMonth(), 0);
      startD = firstDayLastMonth.toISOString().split('T')[0];
      endD = lastDayLastMonth.toISOString().split('T')[0];
    } else if (period === 'year' || period === 'ytd' || period === 'tahunan') {
      startD = `${now.getFullYear()}-01-01`;
      endD = now.toISOString().split('T')[0];
    } else if (startDate && endDate) {
      startD = startDate;
      endD = endDate;
    } else {
      // current_month
      startD = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
      endD = now.toISOString().split('T')[0];
    }

    let divFilterSql = '';
    const queryParams = [startD, endD];
    if (divisionId && divisionId !== 'all') {
      divFilterSql = ' AND (p.division_id = $3 OR LOWER(d.code) = LOWER($3) OR LOWER(d.name) = LOWER($3))';
      queryParams.push(divisionId);
    }

    const sql = `
      WITH att_stats AS (
        SELECT 
          user_id,
          COUNT(DISTINCT CASE WHEN status IN ('hadir', 'terlambat') THEN attendance_date END) as total_hadir,
          COUNT(DISTINCT CASE WHEN status = 'hadir' THEN attendance_date END) as tepat_waktu,
          COUNT(DISTINCT CASE WHEN status = 'terlambat' THEN attendance_date END) as total_terlambat,
          COALESCE(SUM(late_minutes), 0) as total_late_minutes,
          COUNT(DISTINCT CASE WHEN status = 'alpa' THEN attendance_date END) as total_alpa
        FROM hrm_attendances
        WHERE attendance_date BETWEEN $1 AND $2
        GROUP BY user_id
      ),
      leave_stats AS (
        SELECT
          user_id,
          COALESCE(SUM(CASE WHEN status = 'approved' AND leave_type IN ('cuti_tahunan', 'annual_leave', 'maternity_leave') THEN total_days ELSE 0 END), 0) as total_cuti_days,
          COALESCE(SUM(CASE WHEN status = 'approved' AND leave_type IN ('sick_leave', 'sakit') THEN total_days ELSE 0 END), 0) as total_sakit_days,
          COALESCE(SUM(CASE WHEN status = 'approved' AND leave_type NOT IN ('cuti_tahunan', 'annual_leave', 'sick_leave', 'sakit') THEN total_days ELSE 0 END), 0) as total_izin_days
        FROM hrm_leave_requests
        WHERE start_date <= $2 AND end_date >= $1 AND status = 'approved'
        GROUP BY user_id
      ),
      ot_stats AS (
        SELECT
          user_id,
          COUNT(id) as total_spl_count,
          COALESCE(SUM(duration_hours), 0) as total_ot_hours,
          COALESCE(SUM(compensation_amount), 0) as total_ot_comp
        FROM hrm_overtime_records
        WHERE date BETWEEN $1 AND $2 AND status = 'approved'
        GROUP BY user_id
      )
      SELECT 
        p.id as user_id,
        p.full_name,
        p.nip,
        COALESCE(d.name, 'Umum') as division_name,
        d.id as division_id,
        p.avatar_url,
        r.name as role_name,
        COALESCE(att.total_hadir, 0)::int as total_hadir,
        COALESCE(att.tepat_waktu, 0)::int as tepat_waktu,
        COALESCE(att.total_terlambat, 0)::int as total_terlambat,
        COALESCE(att.total_late_minutes, 0)::int as total_late_minutes,
        COALESCE(att.total_alpa, 0)::int as total_mangkir,
        COALESCE(lv.total_cuti_days, 0)::int as total_cuti,
        COALESCE(lv.total_sakit_days, 0)::int as total_sakit,
        COALESCE(lv.total_izin_days, 0)::int as total_izin,
        COALESCE(ot.total_spl_count, 0)::int as total_lembur_count,
        COALESCE(ot.total_ot_hours, 0)::numeric as total_lembur_hours,
        COALESCE(ot.total_ot_comp, 0)::numeric as total_lembur_comp
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN att_stats att ON att.user_id = p.id
      LEFT JOIN leave_stats lv ON lv.user_id = p.id
      LEFT JOIN ot_stats ot ON ot.user_id = p.id
      WHERE p.is_active = true ${divFilterSql}
      ORDER BY p.full_name ASC;
    `;

    const result = await pool.query(sql, queryParams);
    const rows = result.rows;

    const summary = {
      totalEmployees: rows.length,
      totalHadir: rows.reduce((acc, r) => acc + Number(r.total_hadir), 0),
      totalTepatWaktu: rows.reduce((acc, r) => acc + Number(r.tepat_waktu), 0),
      totalTerlambat: rows.reduce((acc, r) => acc + Number(r.total_terlambat), 0),
      totalMangkir: rows.reduce((acc, r) => acc + Number(r.total_mangkir), 0),
      totalCuti: rows.reduce((acc, r) => acc + Number(r.total_cuti), 0),
      totalSakit: rows.reduce((acc, r) => acc + Number(r.total_sakit), 0),
      totalIzin: rows.reduce((acc, r) => acc + Number(r.total_izin), 0),
      totalLemburHours: rows.reduce((acc, r) => acc + Number(r.total_lembur_hours), 0),
      totalLemburComp: rows.reduce((acc, r) => acc + Number(r.total_lembur_comp), 0),
      period,
      startDate: startD,
      endDate: endD,
    };

    res.json({ success: true, data: { summary, roster: rows } });
  } catch (err) {
    console.error('Field recap analytics error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── ENDPOINTS EXECUTIVE VISUAL RADAR (SUPERADMIN, DIRUT, PIMPINAN) ──────────
app.get('/api/analytics/executive-radar', async (req, res) => {
  const { year, month } = req.query;
  try {
    const targetYear = parseInt(year, 10) || new Date().getFullYear();
    const targetMonth = parseInt(month, 10) || (new Date().getMonth() + 1);

    // 1. Monthly 12-month Trend (Jan-Des tahun target)
    const trendSql = `
      SELECT 
        TO_CHAR(d.m, 'YYYY-MM') as month_str,
        TO_CHAR(d.m, 'Mon') as month_name,
        COALESCE(COUNT(DISTINCT CASE WHEN a.status IN ('hadir', 'terlambat') THEN a.id END), 0)::int as hadir,
        COALESCE(COUNT(DISTINCT CASE WHEN a.status = 'terlambat' THEN a.id END), 0)::int as terlambat,
        COALESCE(COUNT(DISTINCT CASE WHEN a.status = 'alpa' THEN a.id END), 0)::int as mangkir,
        COALESCE(SUM(CASE WHEN o.status = 'approved' THEN o.duration_hours ELSE 0 END), 0)::numeric as lembur_jam,
        COALESCE(SUM(CASE WHEN l.status = 'approved' AND l.leave_type IN ('cuti_tahunan', 'annual_leave') THEN l.total_days ELSE 0 END), 0)::int as cuti,
        COALESCE(SUM(CASE WHEN l.status = 'approved' AND l.leave_type IN ('sick_leave', 'sakit') THEN l.total_days ELSE 0 END), 0)::int as sakit
      FROM GENERATE_SERIES(
        DATE_TRUNC('year', MAKE_DATE($1, 1, 1)),
        DATE_TRUNC('year', MAKE_DATE($1, 1, 1)) + INTERVAL '11 months',
        INTERVAL '1 month'
      ) d(m)
      LEFT JOIN hrm_attendances a ON DATE_TRUNC('month', a.attendance_date) = d.m
      LEFT JOIN hrm_overtime_records o ON DATE_TRUNC('month', o.date) = d.m AND o.status = 'approved'
      LEFT JOIN hrm_leave_requests l ON DATE_TRUNC('month', l.start_date) = d.m AND l.status = 'approved'
      GROUP BY d.m
      ORDER BY d.m ASC;
    `;
    const trendRes = await pool.query(trendSql, [targetYear]);

    // 2. Division Performance Matrix
    const divMatrixSql = `
      SELECT 
        d.id as division_id,
        d.name as division_name,
        d.code as division_code,
        COUNT(DISTINCT p.id)::int as total_members,
        COUNT(DISTINCT CASE WHEN a.status IN ('hadir', 'terlambat') THEN a.id END)::int as total_hadir,
        COUNT(DISTINCT CASE WHEN a.status = 'terlambat' THEN a.id END)::int as total_terlambat,
        COUNT(DISTINCT CASE WHEN a.status = 'alpa' THEN a.id END)::int as total_mangkir,
        COALESCE(SUM(CASE WHEN o.status = 'approved' THEN o.duration_hours ELSE 0 END), 0)::numeric as total_lembur_jam
      FROM hrm_divisions d
      JOIN hrm_profiles p ON p.division_id = d.id AND p.is_active = true
      LEFT JOIN hrm_attendances a ON a.user_id = p.id AND EXTRACT(YEAR FROM a.attendance_date) = $1
      LEFT JOIN hrm_overtime_records o ON o.user_id = p.id AND EXTRACT(YEAR FROM o.date) = $1 AND o.status = 'approved'
      GROUP BY d.id, d.name, d.code
      ORDER BY total_members DESC;
    `;
    const divMatrixRes = await pool.query(divMatrixSql, [targetYear]);

    // 3. Day of Week Critical Pattern (Pola Hari Lapangan)
    const dayPatternSql = `
      SELECT 
        TO_CHAR(attendance_date, 'Day') as day_name,
        EXTRACT(DOW FROM attendance_date)::int as day_index,
        COUNT(DISTINCT CASE WHEN status IN ('hadir', 'terlambat') THEN id END)::int as total_hadir,
        COUNT(DISTINCT CASE WHEN status = 'terlambat' THEN id END)::int as total_terlambat,
        COUNT(DISTINCT CASE WHEN status = 'alpa' THEN id END)::int as total_mangkir
      FROM hrm_attendances
      WHERE EXTRACT(YEAR FROM attendance_date) = $1
      GROUP BY day_name, day_index
      ORDER BY day_index ASC;
    `;
    const dayPatternRes = await pool.query(dayPatternSql, [targetYear]);

    // 4. Overall Health Metric & KPI Cards
    const totalEmployeesRes = await pool.query("SELECT COUNT(*)::int as count FROM hrm_profiles p LEFT JOIN hrm_roles r ON p.role_id = r.id WHERE p.is_active = true AND COALESCE(r.name, '') NOT IN ('pimpinan', 'dirut', 'superadmin');");
    const totalEmployees = totalEmployeesRes.rows[0]?.count || 0;

    const todayStr = new Date().toISOString().split('T')[0];
    const todayAttRes = await pool.query(`
      SELECT 
        COUNT(DISTINCT CASE WHEN status IN ('hadir', 'terlambat') THEN user_id END)::int as hadir,
        COUNT(DISTINCT CASE WHEN status = 'hadir' THEN user_id END)::int as tepat_waktu,
        COUNT(DISTINCT CASE WHEN status = 'terlambat' THEN user_id END)::int as terlambat
      FROM hrm_attendances
      WHERE attendance_date = $1;
    `, [todayStr]);

    const todayHadir = todayAttRes.rows[0]?.hadir || 0;
    const todayTepat = todayAttRes.rows[0]?.tepat_waktu || 0;
    const todayLate = todayAttRes.rows[0]?.terlambat || 0;
    const todayAttendanceRate = totalEmployees > 0 ? Math.round((todayHadir / totalEmployees) * 100) : 0;
    const todayPunctualityRate = todayHadir > 0 ? Math.round((todayTepat / todayHadir) * 100) : 100;

    res.json({
      success: true,
      data: {
        targetYear,
        targetMonth,
        kpis: {
          totalEmployees,
          todayHadir,
          todayTepat,
          todayLate,
          todayAttendanceRate,
          todayPunctualityRate,
        },
        monthlyTrends: trendRes.rows,
        divisionMatrix: divMatrixRes.rows,
        dayPatterns: dayPatternRes.rows,
      }
    });
  } catch (err) {
    console.error('Executive radar analytics error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── ENDPOINTS JAM ISTIRAHAT & TELAT ISTIRAHAT ──────────────────────────────
app.post('/api/attendances/break/start', async (req, res) => {
  const { userId, date, startTime } = req.body;
  try {
    const d = date || new Date().toISOString().split('T')[0];
    await pool.query(`
      UPDATE hrm_attendances SET
        is_on_break = true,
        break_start_time = COALESCE($1, NOW()),
        updated_at = NOW()
      WHERE (user_id::text = $2 OR LOWER(user_id::text) = LOWER($2)) 
        AND attendance_date = $3::date
    `, [startTime || new Date(), userId, d]);
    res.json({ success: true, message: 'Jam istirahat resmi 60 menit dimulai' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/attendances/break/end', async (req, res) => {
  const { userId, date, endTime, durationMinutes } = req.body;
  try {
    const d = date || new Date().toISOString().split('T')[0];
    const dur = parseInt(durationMinutes || 0, 10);
    const lateMins = Math.max(0, dur - 60);
    await pool.query(`
      UPDATE hrm_attendances SET
        is_on_break = false,
        break_end_time = COALESCE($1, NOW()),
        break_duration_minutes = COALESCE(break_duration_minutes, 0) + $2,
        break_late_minutes = $3,
        updated_at = NOW()
      WHERE (user_id::text = $4 OR LOWER(user_id::text) = LOWER($4)) 
        AND attendance_date = $5::date
    `, [endTime || new Date(), dur, lateMins, userId, d]);
    res.json({ success: true, breakLateMinutes: lateMins, message: 'Jam istirahat selesai' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── REKAP KESELURUHAN REAL-TIME (CUTI, LEMBUR, IZIN, IZIN DARURAT) ─────────
app.get('/api/recap/all-requests', async (req, res) => {
  const { month, year, status } = req.query;
  try {
    const leavesRes = await pool.query(`
      SELECT l.id, l.user_id, l.leave_type as request_type, l.start_date, l.end_date,
             l.total_days, l.reason, l.attachment_url, l.status, l.created_at, l.approved_at,
             l.substitute_name, l.approval_notes,
             p.full_name as user_name, p.nip as user_nip, d.name as division_name,
             ap.full_name as approver_name
      FROM hrm_leave_requests l
      JOIN hrm_profiles p ON l.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_profiles ap ON l.approved_by = ap.id
      ORDER BY l.created_at DESC LIMIT 300
    `);

    const otRes = await pool.query(`
      SELECT o.id, o.user_id, 'lembur' as request_type, o.date as start_date, o.date as end_date,
             o.duration_hours, o.task_description as reason, COALESCE(o.task_photo_url, (o.completion_photos->>0)) as attachment_url,
             o.status, o.created_at, o.approved_at, o.compensation_amount, o.approval_notes,
             p.full_name as user_name, p.nip as user_nip, d.name as division_name,
             ap.full_name as approver_name
      FROM hrm_overtime_records o
      JOIN hrm_profiles p ON o.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_profiles ap ON o.approved_by = ap.id
      ORDER BY o.created_at DESC LIMIT 300
    `);

    const combined = [...leavesRes.rows, ...otRes.rows].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    res.json({ success: true, data: combined });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Selesaikan Pekerjaan Lembur (Early / Regular Finish dengan Upload Bukti Foto & Keterangan)
app.post('/api/overtime/:id/complete', async (req, res) => {
  const { id } = req.params;
  const { completionNotes, completionPhotos, actualEndTime } = req.body;
  try {
    const photosJson = JSON.stringify(Array.isArray(completionPhotos) ? completionPhotos : []);
    const updateRes = await pool.query(`
      UPDATE hrm_overtime_records SET
        overtime_phase = 'completed',
        completion_notes = $1,
        completion_photos = $2,
        actual_end_time = $3,
        updated_at = NOW()
      WHERE id = $4
      RETURNING *;
    `, [
      completionNotes || 'Pekerjaan lembur selesai tuntas',
      photosJson,
      actualEndTime || new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }),
      id,
    ]);

    if (updateRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Pengajuan lembur tidak ditemukan' });
    }

    const row = updateRes.rows[0];
    res.json({
      success: true,
      data: row,
      message: 'Pekerjaan lembur berhasil diselesaikan. Bukti hasil kerja tersimpan dan tombol checkout telah dibuka.',
    });
  } catch (err) {
    console.error('Complete overtime error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 10. SMART SUBSTITUTE ENGINE & DANRU-KORLAP WORKFLOW ────────────────────

// Helper: Smart Substitute Candidate Recommendation Algorithm
async function generateSmartSubstituteRecommendations(requesterId, swapDate, originalShift) {
  try {
    const reqRes = await pool.query(`
      SELECT p.id, p.full_name, p.nip, p.division_id, d.name as division_name, p.shift_id,
             p.placement_location, p.job_title
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      WHERE p.id = $1
    `, [requesterId]);

    if (reqRes.rows.length === 0) return [];
    const requester = reqRes.rows[0];

    const employeesRes = await pool.query(`
      SELECT p.id, p.full_name, p.nip, p.avatar_url, p.division_id, 
             p.placement_location, p.job_title,
             COALESCE(d.name, 'Operasional') as division_name,
             s.name as regular_shift_name,
             r.name as role_code, r.label as role_label,
             COALESCE(sp.hourly_overtime_rate, 23381.79) as hourly_overtime_rate,
             -- Dynamic Real-time Leave Metrics
             COALESCE((SELECT SUM(l.total_days) FROM hrm_leave_requests l
                       WHERE l.user_id = p.id AND LOWER(l.leave_type) IN ('cuti_tahunan', 'annual_leave', 'cuti') AND l.status = 'approved'), 0) as cuti_days,
             COALESCE((SELECT COUNT(*) FROM hrm_leave_requests l
                       WHERE l.user_id = p.id AND LOWER(l.leave_type) IN ('izin', 'permission', 'emergency_leave', 'izin_darurat', 'unpaid_leave', 'dinas') AND l.status = 'approved'), 0) as izin_count,
             COALESCE((SELECT COUNT(*) FROM hrm_leave_requests l
                       WHERE l.user_id = p.id AND LOWER(l.leave_type) IN ('sakit', 'sick_leave') AND l.status = 'approved'), 0) as sakit_count,
             -- Dynamic Real-time Overtime Metrics
             COALESCE((SELECT SUM(o.duration_hours) FROM hrm_overtime_records o 
                       WHERE o.user_id = p.id AND o.status = 'approved'), 0) as ot_hours_total,
             COALESCE((SELECT SUM(o.duration_hours) FROM hrm_overtime_records o 
                       WHERE o.user_id = p.id AND o.status = 'approved' 
                       AND DATE_TRUNC('month', o.date) = DATE_TRUNC('month', $2::date)), 0) as ot_hours_month,
             COALESCE((SELECT COUNT(*) FROM hrm_overtime_records o 
                       WHERE o.user_id = p.id AND o.status = 'approved'), 0) as ot_count,
             -- Dynamic Real-time Shift Relief / Swap Metrics
             COALESCE((SELECT COUNT(*) FROM hrm_shift_swaps sw 
                       WHERE sw.substitute_id = p.id AND sw.status = 'approved'), 0)
               + COALESCE((SELECT COUNT(*) FROM hrm_shift_substitutions sub 
                           WHERE sub.relief_user_id = p.id AND sub.status = 'approved'), 0) as swap_substitute_count,
             COALESCE((SELECT COUNT(*) FROM hrm_shift_swaps sw 
                       WHERE sw.requester_id = p.id AND sw.status = 'approved'), 0) as swap_requester_count,
             -- Availability on Target Date
             (SELECT COUNT(*) FROM hrm_attendances a
              WHERE a.user_id = p.id AND a.attendance_date = $2::date) as date_attendance_count,
             (SELECT COUNT(*) FROM hrm_shift_swaps sw
              WHERE sw.substitute_id = p.id AND sw.swap_date = $2::date AND sw.status = 'approved') as date_swap_count,
             -- Leave Quota Info
             COALESCE(p.annual_leave_quota, 12) as annual_leave_quota,
             COALESCE(p.used_leave_days, 0) as used_leave_days
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_shifts s ON p.shift_id = s.id
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
      WHERE p.id != $1 AND p.is_active = true
      ORDER BY (p.placement_location = $4) DESC, (p.division_id = $3) DESC, p.full_name ASC
    `, [requesterId, swapDate, requester.division_id, requester.placement_location || '']);

    const candidates = employeesRes.rows.map((emp) => {
      let score = 50;
      const reasons = [];

      // 1. Lokasi Penempatan (Sangat Krusial untuk Pos Timbangan / Segel / Wisma)
      const isSameLocation = emp.placement_location && requester.placement_location && 
        emp.placement_location.toLowerCase() === requester.placement_location.toLowerCase();
      if (isSameLocation) {
        score += 25;
        reasons.push(`Pos sama: ${emp.placement_location}`);
      } else if (emp.placement_location) {
        score += 5;
        reasons.push(`Pos: ${emp.placement_location}`);
      }

      // 2. Divisi / Departemen
      const isSameDivision = emp.division_id && requester.division_id && emp.division_id === requester.division_id;
      if (isSameDivision) {
        score += 20;
        reasons.push(`Departemen sama (${emp.division_name})`);
      } else {
        score += 5;
        reasons.push(`Lintas dept (${emp.division_name})`);
      }

      // 3. Status Kehadiran / Jadwal pada Hari H
      const hasAttendanceOnDate = parseInt(emp.date_attendance_count || 0) > 0;
      const hasSwapOnDate = parseInt(emp.date_swap_count || 0) > 0;

      if (!hasAttendanceOnDate && !hasSwapOnDate) {
        score += 25;
        reasons.push('Hari Libur / Tidak Bertugas di tanggal ini (Bisa Masuk)');
      } else {
        score -= 30;
        reasons.push('Terjadwal pada tanggal ini (Potensi jadwal ganda)');
      }

      // 4. Keadilan Alokasi Lembur (Fairness Index & PP 35/2021)
      const otMonth = parseFloat(emp.ot_hours_month || 0);
      let fairnessBadge = 'Pemerataan Lembur Terjaga';
      let restIntervalStatus = 'SAFE';

      if (otMonth === 0) {
        score += 15;
        fairnessBadge = 'Prioritas Utama (0 Jam Lembur)';
        reasons.push('Lembur bulan ini masih 0 jam (Pemerataan Prioritas)');
      } else if (otMonth <= 8) {
        score += 10;
        fairnessBadge = 'Beban Wajar';
        reasons.push(`Lembur bulan ini: ${otMonth} jam`);
      } else if (otMonth <= 14) {
        score -= 5;
        fairnessBadge = 'Beban Sedang';
        reasons.push(`Lembur bulan ini: ${otMonth} jam`);
      } else {
        score -= 20;
        fairnessBadge = 'Beban Tinggi / Mendekati Batas PP 35';
        restIntervalStatus = 'WARNING';
        reasons.push(`Lembur tinggi (${otMonth} jam bulan ini)`);
      }

      score = Math.max(15, Math.min(99, score));

      let badge = 'Alternatif Cadangan';
      let badgeColor = '#64748B';
      if (score >= 85) {
        badge = 'Sangat Direkomendasikan';
        badgeColor = '#059669';
      } else if (score >= 70) {
        badge = 'Memenuhi Syarat';
        badgeColor = '#2563EB';
      }

      const metrics = {
        cuti_days: Number(emp.cuti_days || 0),
        izin_count: Number(emp.izin_count || 0),
        sakit_count: Number(emp.sakit_count || 0),
        ot_hours_total: Number(emp.ot_hours_total || 0),
        ot_hours_month: Number(emp.ot_hours_month || 0),
        ot_count: Number(emp.ot_count || 0),
        swap_substitute_count: Number(emp.swap_substitute_count || 0),
        swap_requester_count: Number(emp.swap_requester_count || 0),
        annual_leave_quota: Number(emp.annual_leave_quota || 12),
        used_leave_days: Number(emp.used_leave_days || 0),
        remaining_leave_days: Number(emp.annual_leave_quota || 12) - Number(emp.used_leave_days || 0),
      };

      return {
        id: emp.id,
        name: emp.full_name,
        nip: emp.nip,
        division: emp.division_name,
        division_name: emp.division_name,
        placement_location: emp.placement_location || '-',
        job_title: emp.job_title || 'Operasional',
        hourly_overtime_rate: Number(emp.hourly_overtime_rate || 23381.79),
        avatarUrl: emp.avatar_url,
        regularShift: emp.regular_shift_name || 'Reguler',
        score,
        badge,
        badgeColor,
        badge_color: badgeColor,
        isSameDivision,
        isSameLocation,
        isAvailable: !hasAttendanceOnDate && !hasSwapOnDate,
        reasons: reasons,
        reasonSummary: reasons.join(' • '),
        metrics: metrics,
        fairness_badge: fairnessBadge,
        rest_interval_status: restIntervalStatus,
      };
    });

    candidates.sort((a, b) => b.score - a.score);
    return candidates.slice(0, 10);
  } catch (err) {
    console.error('Smart recommendation error:', err);
    return [];
  }
}

// 1. Get Smart Candidates Preview
app.get('/api/shift-swaps/smart-candidates', async (req, res) => {
  const { requesterId, swapDate, originalShift } = req.query;
  if (!requesterId || !swapDate) {
    return res.status(400).json({ success: false, error: 'requesterId dan swapDate wajib diisi' });
  }

  try {
    let validReqId = requesterId;
    if (!UUID_REGEX.test(requesterId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [requesterId]);
      if (u.rows.length > 0) validReqId = u.rows[0].id;
    }

    const candidates = await generateSmartSubstituteRecommendations(validReqId, swapDate, originalShift || 'Reguler');
    res.json({ success: true, data: candidates });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Get Shift Swaps List
app.get(['/api/shift-swaps', '/api/shift-swaps/all'], async (req, res) => {
  const { userId, role, status, divisionId } = req.query;
  try {
    let query = `
      SELECT s.*, 
             rp.full_name as requester_name, rp.nip as requester_nip, rd.name as requester_division, rp.avatar_url as requester_avatar,
             sp.full_name as substitute_name, sp.nip as substitute_nip, sd.name as substitute_division, sp.avatar_url as substitute_avatar,
             dp.full_name as danru_name,
             dsp.full_name as danru_recommended_name,
             kp.full_name as korlap_name,
             ap.full_name as approver_name
      FROM hrm_shift_swaps s
      LEFT JOIN hrm_profiles rp ON s.requester_id = rp.id
      LEFT JOIN hrm_divisions rd ON rp.division_id = rd.id
      LEFT JOIN hrm_profiles sp ON s.substitute_id = sp.id
      LEFT JOIN hrm_divisions sd ON sp.division_id = sd.id
      LEFT JOIN hrm_profiles dp ON s.danru_id = dp.id
      LEFT JOIN hrm_profiles dsp ON s.danru_substitute_id = dsp.id
      LEFT JOIN hrm_profiles kp ON s.korlap_id = kp.id
      LEFT JOIN hrm_profiles ap ON s.approved_by = ap.id
    `;
    const conditions = [];
    const params = [];

    if (userId && !['superadmin', 'admin', 'hrd', 'pimpinan', 'korlap', 'kepala_regu', 'pengawas', 'keuangan'].includes((role || '').toLowerCase())) {
      params.push(userId);
      conditions.push(`(s.requester_id::text = $${params.length} OR s.substitute_id::text = $${params.length} 
                 OR LOWER(rp.email) = LOWER($${params.length}) OR LOWER(sp.email) = LOWER($${params.length})
                 OR LOWER(rp.nip) = LOWER($${params.length}) OR LOWER(sp.nip) = LOWER($${params.length}))`);
    }

    if (status) {
      if (status === 'pending') {
        conditions.push(`s.status IN ('pending', 'pending_danru', 'pending_korlap')`);
      } else {
        params.push(status);
        conditions.push(`s.status = $${params.length}`);
      }
    }

    if (divisionId) {
      params.push(divisionId);
      conditions.push(`(rp.division_id::text = $${params.length} OR rd.id::text = $${params.length})`);
    }

    if (conditions.length > 0) {
      query += ` WHERE ${conditions.join(' AND ')}`;
    }

    query += ' ORDER BY s.created_at DESC LIMIT 150';
    const result = await pool.query(query, params);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Create Shift Swap Request (Karyawan tidak memilih pengganti sendiri)
app.post('/api/shift-swaps', async (req, res) => {
  const { requesterId, swapDate, originalShift, targetShift, reason } = req.body;
  if (!requesterId || !swapDate) {
    return res.status(400).json({ success: false, error: 'Data pengajuan tukar shift tidak lengkap' });
  }

  try {
    let validReqId = requesterId;
    if (!UUID_REGEX.test(requesterId)) {
      const u1 = await pool.query('SELECT id, full_name, division_id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [requesterId]);
      if (u1.rows.length > 0) validReqId = u1.rows[0].id;
    }

    const reqProfileRes = await pool.query(`
      SELECT p.id, p.full_name, p.nip, p.phone, p.division_id, d.name as division_name, r.name as role_name
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      WHERE p.id = $1
    `, [validReqId]);
    const reqProfile = reqProfileRes.rows[0];
    const requesterRole = (reqProfile?.role_name || '').toLowerCase();

    // Tentukan status awal & alur approval berdasarkan role pemohon:
    // - Kepala Regu mengajukan -> langsung ke Korlap (status: pending_korlap)
    // - Korlap mengajukan -> langsung ke Pimpinan/Admin/Keuangan (status: pending)
    // - Karyawan mengajukan -> ke Kepala Regu (checker) lalu Korlap (status: pending_danru)
    let initialStatus = 'pending_danru';
    let danruStatus = 'pending';
    let korlapStatus = 'pending';

    if (requesterRole === 'kepala_regu' || requesterRole === 'kepalaregu') {
      initialStatus = 'pending_korlap';
      danruStatus = 'auto_passed';
    } else if (requesterRole === 'korlap') {
      initialStatus = 'pending';
      danruStatus = 'auto_passed';
      korlapStatus = 'auto_passed';
    }

    // Sistem Pintar: generate rekomendasi kandidat secara otomatis
    const smartCandidates = await generateSmartSubstituteRecommendations(
      validReqId,
      swapDate,
      originalShift || 'Reguler'
    );

    const ins = await pool.query(`
      INSERT INTO hrm_shift_swaps (
        requester_id, substitute_id, swap_date, original_shift, target_shift, reason, 
        peer_status, supervisor_status, status, danru_status, korlap_status, system_recommendations
      ) VALUES ($1, NULL, $2, $3, $4, $5, 'pending', 'pending', $6, $7, $8, $9)
      RETURNING *;
    `, [
      validReqId,
      swapDate,
      originalShift || 'Reguler',
      targetShift || 'Shift Pengganti',
      reason || 'Permohonan pengisian kekosongan pos dinas',
      initialStatus,
      danruStatus,
      korlapStatus,
      JSON.stringify(smartCandidates),
    ]);

    const swapRow = ins.rows[0];

    // Ambil top candidate dari sistem rekomendasi pintar jika ada
    const topCand = smartCandidates && smartCandidates.length > 0 ? smartCandidates[0] : null;

    // 📢 NOTIFIKASI WHATSAPP KE SELURUH PIHAK: Pemohon, Rekomendasi Pengganti, Korlap, K3, Admin, Superadmin, Pimpinan & Dirut
    await notifyAllPartiesViaWhatsApp({
      submissionType: 'TUKAR SHIFT / PENGGANTI POS',
      details: `${swapDate} (Shift: ${originalShift || 'Reguler'} ➔ ${targetShift || 'Shift Pengganti'})`,
      applicant: {
        id: reqProfile?.id,
        fullName: reqProfile?.full_name,
        nip: reqProfile?.nip,
        phone: reqProfile?.phone,
        divisionName: reqProfile?.division_name,
      },
      substitute: topCand ? {
        id: topCand.id,
        fullName: topCand.name,
        nip: topCand.nip,
        phone: topCand.phone,
      } : null,
      reasonOrTask: reason || 'Permohonan pengisian kekosongan pos dinas',
      approvalLink: '/admin/approval?tab=tukar',
    });

    // Broadcast Notifikasi Terstruktur Berdasarkan Hirarki Pengajuan
    if (requesterRole === 'kepala_regu' || requesterRole === 'kepalaregu') {
      await broadcastNotification({
        recipientRoles: ['korlap', 'pimpinan', 'keuangan', 'superadmin', 'admin'],
        title: '🔁 Pengajuan Tukar Shift dari Kepala Regu',
        message: `Kepala Regu ${reqProfile?.full_name} (${reqProfile?.division_name || 'Operasional'}) mengajukan permohonan dinas pada ${swapDate}. Diteruskan langsung ke Korlap untuk penetapan personil.`,
        type: 'swap',
        link: '/admin/approval?tab=tukar',
        metadata: { swapId: swapRow.id, requesterId: validReqId, stage: 'korlap_review', swapDate },
      });
    } else if (requesterRole === 'korlap') {
      await broadcastNotification({
        recipientRoles: ['pimpinan', 'keuangan', 'superadmin', 'admin'],
        title: '🔁 Pengajuan Tukar Shift dari Korlap',
        message: `Korlap ${reqProfile?.full_name} mengajukan permohonan dinas pada ${swapDate}. Menunggu keputusan Pimpinan, Admin & Keuangan.`,
        type: 'swap',
        link: '/admin/approval?tab=tukar',
        metadata: { swapId: swapRow.id, requesterId: validReqId, stage: 'pimpinan_review', swapDate },
      });
    } else {
      await broadcastNotification({
        recipientRoles: ['kepala_regu'],
        title: '🔁 Permohonan Tukar Shift Menunggu Telaah Danru',
        message: `${reqProfile?.full_name || 'Karyawan'} (${reqProfile?.division_name || 'Operasional'}) mengajukan tukar dinas pada ${swapDate}. Membutuhkan telaah awal Danru.`,
        type: 'swap',
        link: '/admin/approval?tab=tukar',
        metadata: { swapId: swapRow.id, requesterId: validReqId, stage: 'danru_review', swapDate },
        divisionId: reqProfile?.division_id || null,
      });

      await broadcastNotification({
        recipientRoles: ['korlap', 'pimpinan', 'keuangan', 'superadmin', 'admin'],
        title: '🔁 Pengajuan Tukar Shift Masuk Antrean Danru',
        message: `${reqProfile?.full_name} (${reqProfile?.division_name || 'Operasional'}) mengajukan tukar dinas pada ${swapDate}. Menunggu telaah Danru -> penetapan Korlap.`,
        type: 'swap',
        link: '/admin/approval?tab=tukar',
        metadata: { swapId: swapRow.id, requesterId: validReqId, swapDate },
      });
    }

    // Notifikasi konfirmasi ke Pemohon
    await broadcastNotification({
      targetUserId: validReqId,
      title: 'Pengajuan Pengganti Pos Terkirim',
      message: `Permohonan dinas Anda untuk tanggal ${swapDate} berhasil dikirim ke Kepala Regu & Korlap untuk penetapan personil pengganti.`,
      type: 'success',
      link: '/pengajuan?tab=tukar',
      metadata: { swapId: swapRow.id },
    });

    res.json({
      success: true,
      data: { ...swapRow, system_recommendations: smartCandidates },
      message: 'Permohonan berhasil dikirim dan notifikasi otomatis diteruskan via WA & sistem ke seluruh pihak terkait.',
    });
  } catch (err) {
    console.error('Shift swap submit error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. Rekomendasi Kepala Regu (Danru)
app.put(['/api/shift-swaps/:id/danru-recommend', '/api/shift-swaps/:id/danru-approve'], async (req, res) => {
  const { id } = req.params;
  const { danruId, danruName, recommendedSubstituteId, danruNotes, notes, action = 'recommended' } = req.body;
  const finalDanruNotes = danruNotes || notes || null;

  try {
    const sRes = await pool.query('SELECT * FROM hrm_shift_swaps WHERE id = $1 LIMIT 1', [id]);
    if (sRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Permohonan tukar shift tidak ditemukan' });
    }
    const swap = sRes.rows[0];

    let validDanruId = danruId;
    if (danruId && !UUID_REGEX.test(danruId)) {
      const d = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [danruId]);
      if (d.rows.length > 0) validDanruId = d.rows[0].id;
    }

    let validSubId = recommendedSubstituteId;
    if (recommendedSubstituteId && !UUID_REGEX.test(recommendedSubstituteId)) {
      const s = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) OR LOWER(full_name) LIKE LOWER($2) LIMIT 1', [recommendedSubstituteId, `%${recommendedSubstituteId}%`]);
      if (s.rows.length > 0) validSubId = s.rows[0].id;
    }

    const nextStatus = action === 'rejected' ? 'rejected_danru' : 'pending_korlap';

    const up = await pool.query(`
      UPDATE hrm_shift_swaps SET
        danru_id = $1,
        danru_substitute_id = $2,
        danru_notes = $3,
        danru_status = $4,
        danru_at = NOW(),
        status = $5,
        updated_at = NOW()
      WHERE id = $6
      RETURNING *;
    `, [validDanruId || null, validSubId || null, finalDanruNotes, action, nextStatus, id]);

    const reqProfile = (await pool.query('SELECT full_name FROM hrm_profiles WHERE id = $1', [swap.requester_id])).rows[0];
    const recProfile = validSubId ? (await pool.query('SELECT full_name FROM hrm_profiles WHERE id = $1', [validSubId])).rows[0] : null;

    if (action === 'recommended') {
      // Notifikasi ke Korlap untuk penetapan resmi
      await broadcastNotification({
        recipientRoles: ['korlap'],
        title: 'Rekomendasi Danru Masuk - Butuh Penetapan Korlap',
        message: `Danru (${danruName || 'Kepala Regu'}) merekomendasikan personil ${recProfile?.full_name || 'kandidat pilihan'} untuk pengajuan ${reqProfile?.full_name} (${swap.swap_date}). Mohon penetapan resmi Anda.`,
        type: 'info',
        link: '/admin/approval?tab=tukar',
        metadata: { swapId: id, recommendedSubstituteId: validSubId, stage: 'korlap_decision' },
      });

      // Notifikasi update ke Pemohon
      await broadcastNotification({
        targetUserId: swap.requester_id,
        title: 'Rekomendasi Danru Selesai',
        message: `Kepala Regu telah menelaah pengajuan Anda dan merekomendasikan personil: ${recProfile?.full_name || '-'}. Berkas kini diteruskan ke Korlap untuk penetapan akhir.`,
        type: 'info',
        link: '/pengajuan?tab=tukar',
        metadata: { swapId: id },
      });

      // Notifikasi status update ke Admin, Keuangan, Pimpinan
      await broadcastNotification({
        recipientRoles: ['admin', 'keuangan', 'pimpinan', 'superadmin'],
        title: 'Update Alur Dinas: Menunggu Penetapan Korlap',
        message: `Danru merekomendasikan ${recProfile?.full_name || 'pengganti'} untuk pos dinas ${reqProfile?.full_name} pada ${swap.swap_date}. Menunggu persetujuan Korlap.`,
        type: 'info',
        link: '/admin/approval?tab=tukar',
        metadata: { swapId: id },
      });
    } else {
      // Ditolak oleh Danru
      await broadcastNotification({
        targetUserId: swap.requester_id,
        title: 'Pengajuan Ditolak oleh Danru',
        message: `Permohonan dinas Anda untuk tanggal ${swap.swap_date} tidak dapat direkomendasikan oleh Kepala Regu.${danruNotes ? ' Catatan: ' + danruNotes : ''}`,
        type: 'warning',
        link: '/pengajuan?tab=tukar',
        metadata: { swapId: id },
      });
    }

    res.json({
      success: true,
      data: up.rows[0],
      message: action === 'recommended'
        ? 'Rekomendasi personil berhasil diteruskan ke Korlap untuk penetapan akhir.'
        : 'Permohonan dinas ditolak oleh Danru.',
    });
  } catch (err) {
    console.error('Danru recommend error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5. Penetapan & Persetujuan Koordinator Lapangan (Korlap - Satu-Satunya yang Berhak Setujui)
app.put(['/api/shift-swaps/:id/approval', '/api/shift-swaps/:id/korlap-approve'], async (req, res) => {
  const { id } = req.params;
  const status = req.body.status || req.body.action; // 'approved' | 'rejected'
  const approverId = req.body.approverId || req.body.korlapId;
  const approverName = req.body.approverName || req.body.korlapName;
  const assignedSubstituteId = req.body.assignedSubstituteId || req.body.substituteId;
  const notes = req.body.notes || req.body.korlapNotes;

  if (!['approved', 'rejected'].includes(status)) {
    return res.status(400).json({ success: false, error: 'Status penetapan tidak valid (hanya approved / rejected)' });
  }

  try {
    const sRes = await pool.query('SELECT * FROM hrm_shift_swaps WHERE id = $1 LIMIT 1', [id]);
    if (sRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Permohonan tukar shift tidak ditemukan' });
    }
    const swap = sRes.rows[0];

    let validApproverId = approverId;
    if (approverId && !UUID_REGEX.test(approverId)) {
      const a = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [approverId]);
      if (a.rows.length > 0) validApproverId = a.rows[0].id;
    }

    // Resolve final substitute ID
    let finalSubId = assignedSubstituteId || swap.danru_substitute_id || swap.substitute_id;
    if (finalSubId && !UUID_REGEX.test(finalSubId)) {
      const s = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) OR LOWER(full_name) LIKE LOWER($2) LIMIT 1', [finalSubId, `%${finalSubId}%`]);
      if (s.rows.length > 0) finalSubId = s.rows[0].id;
    }

    // Auto-resolve substitute from system_recommendations if approving
    if (status === 'approved' && !finalSubId) {
      if (swap.system_recommendations) {
        try {
          const recs = Array.isArray(swap.system_recommendations)
            ? swap.system_recommendations
            : JSON.parse(swap.system_recommendations || '[]');
          if (recs.length > 0 && recs[0].id) {
            finalSubId = recs[0].id;
          }
        } catch (_) {}
      }
      if (!finalSubId && swap.requester_id) {
        const fallbackSub = await pool.query(`
          SELECT id FROM hrm_profiles
          WHERE division_id = (SELECT division_id FROM hrm_profiles WHERE id = $1)
            AND id != $1 AND is_active = true
          LIMIT 1
        `, [swap.requester_id]);
        if (fallbackSub.rows.length > 0) finalSubId = fallbackSub.rows[0].id;
      }
    }

    const up = await pool.query(`
      UPDATE hrm_shift_swaps SET
        substitute_id = $1,
        korlap_id = $2,
        korlap_status = $3,
        korlap_notes = $4,
        korlap_at = NOW(),
        status = $5,
        supervisor_status = $5,
        peer_status = 'accepted',
        approved_by = $2,
        approval_notes = $4,
        updated_at = NOW()
      WHERE id = $6
      RETURNING *;
    `, [finalSubId || null, validApproverId || null, status, notes || null, status, id]);

    const reqProfile = (await pool.query('SELECT id, full_name, nip, phone FROM hrm_profiles WHERE id = $1', [swap.requester_id])).rows[0];
    const subProfile = finalSubId ? (await pool.query('SELECT id, full_name, nip, phone FROM hrm_profiles WHERE id = $1', [finalSubId])).rows[0] : null;

    // 📢 NOTIFIKASI WHATSAPP KE SELURUH PIHAK: Pemohon, Pengganti, Korlap, K3, Admin, Superadmin, Pimpinan & Dirut
    await notifyAllPartiesViaWhatsApp({
      submissionType: 'TUKAR SHIFT / PENGGANTI POS',
      details: `${swap.swap_date} (${swap.original_shift} ➔ ${swap.target_shift})`,
      applicant: {
        id: swap.requester_id,
        fullName: reqProfile?.full_name,
        nip: reqProfile?.nip,
        phone: reqProfile?.phone,
      },
      substitute: subProfile ? {
        id: subProfile.id,
        fullName: subProfile.full_name,
        nip: subProfile.nip,
        phone: subProfile.phone,
      } : null,
      reasonOrTask: swap.reason || 'Permohonan pengisian kekosongan pos dinas',
      isDecision: true,
      decisionStatus: status,
      approverName: approverName || 'Koordinator Lapangan (Korlap)',
      approvalNotes: notes || '',
      approvalLink: '/admin/approval?tab=tukar',
    });

    if (status === 'approved') {
      // 1. Notifikasi Karyawan Pemohon (Beserta info pengganti resmi)
      await broadcastNotification({
        targetUserId: swap.requester_id,
        title: 'Pengajuan Pengganti Dinas DISETUJUI Korlap',
        message: `Permohonan dinas Anda untuk tanggal ${swap.swap_date} (${swap.original_shift}) telah DISETUJUI oleh Korlap. Pos dinas Anda resmi diisi oleh personil pengganti: ${subProfile?.full_name || 'Rekan Pengganti'}.${notes ? ' Catatan: ' + notes : ''}`,
        type: 'success',
        link: '/pengajuan?tab=tukar',
        metadata: { swapId: id, status: 'approved', substituteName: subProfile?.full_name, swapDate: swap.swap_date },
      });

      // 2. Notifikasi Otomatis ke Karyawan Pengganti (Penugasan Resmi Mengisi Kekosongan)
      if (finalSubId) {
        await broadcastNotification({
          targetUserId: finalSubId,
          title: 'Penugasan: Mengisi Kekosongan Pos Dinas',
          message: `Pemberitahuan Penugasan Resmi: Korlap (${approverName || 'Koordinator Lapangan'}) telah menugaskan Anda untuk mengisi kekosongan pos dinas (${swap.target_shift}) menggantikan ${reqProfile?.full_name} pada tanggal ${swap.swap_date}. Harap hadir tepat waktu sesuai jadwal.`,
          type: 'info',
          link: '/pengajuan?tab=tukar',
          metadata: { swapId: id, action: 'substitute_assignment', requesterName: reqProfile?.full_name, swapDate: swap.swap_date },
        });
      }

      // 3. Notifikasi ke Kepala Regu (Danru)
      await broadcastNotification({
        recipientRoles: ['kepala_regu', 'pengawas'],
        title: 'Penetapan Pengganti Selesai oleh Korlap',
        message: `Korlap telah menyetujui pengajuan ${reqProfile?.full_name} (${swap.swap_date}) dan menetapkan personil pengganti: ${subProfile?.full_name}.`,
        type: 'success',
        link: '/admin/approval?tab=tukar',
        metadata: { swapId: id, substituteId: finalSubId },
      });

      // 4. Notifikasi ke Admin / HRD (Penyesuaian Jadwal & Roster)
      await broadcastNotification({
        recipientRoles: ['admin', 'hrd'],
        title: 'Roster Dinas Diperbarui: Pengganti Disahkan Korlap',
        message: `Korlap telah mengesahkan ${subProfile?.full_name} sebagai pengganti resmi ${reqProfile?.full_name} pada ${swap.swap_date} (${swap.target_shift}). Roster dinas dan presensi telah disesuaikan.`,
        type: 'info',
        link: '/admin/approval?tab=tukar',
        metadata: { swapId: id },
      });

      // 5. Notifikasi ke Keuangan (Pencatatan Insentif / Premi Pengganti Payroll)
      await broadcastNotification({
        recipientRoles: ['keuangan'],
        title: 'Pencatatan Payroll: Penugasan Dinas Pengganti Disahkan',
        message: `Penugasan dinas pengganti oleh ${subProfile?.full_name} untuk ${reqProfile?.full_name} (${swap.swap_date}) telah disahkan Korlap. Masuk dalam catatan perhitungan kompensasi/premi shift.`,
        type: 'info',
        link: '/admin/payroll',
        metadata: { swapId: id, requesterId: swap.requester_id, substituteId: finalSubId },
      });

      // 6. Notifikasi ke Pimpinan & Superadmin (Laporan Operasional)
      await broadcastNotification({
        recipientRoles: ['pimpinan', 'superadmin'],
        title: 'Laporan Operasional: Penetapan Pengganti Dinas Disahkan',
        message: `Korlap (${approverName || 'Koordinator Lapangan'}) telah menyelesaikan penetapan pos dinas untuk ${reqProfile?.full_name} dengan menugaskan ${subProfile?.full_name} pada tanggal ${swap.swap_date}.`,
        type: 'info',
        link: '/admin/approval?tab=tukar',
        metadata: { swapId: id },
      });
    } else {
      // Ditolak oleh Korlap
      const rejectMsg = `Permohonan dinas untuk tanggal ${swap.swap_date} (${swap.original_shift}) DITOLAK oleh Korlap (${approverName || 'Koordinator Lapangan'}).${notes ? ' Alasan: ' + notes : ''}`;

      await broadcastNotification({
        targetUserId: swap.requester_id,
        title: 'Pengajuan Dinas Ditolak Korlap',
        message: rejectMsg,
        type: 'warning',
        link: '/pengajuan?tab=tukar',
        metadata: { swapId: id, status: 'rejected' },
      });

      await broadcastNotification({
        recipientRoles: ['kepala_regu', 'pengawas', 'admin', 'pimpinan'],
        title: 'Pengajuan Dinas Ditolak Korlap',
        message: `Pengajuan dinas ${reqProfile?.full_name} (${swap.swap_date}) ditolak oleh Korlap.`,
        type: 'warning',
        link: '/admin/approval?tab=tukar',
        metadata: { swapId: id },
      });
    }

    res.json({
      success: true,
      data: up.rows[0],
      message: status === 'approved'
        ? 'Penetapan pengganti pos dinas berhasil disetujui & notifikasi otomatis dikirimkan ke seluruh pihak terkait.'
        : 'Permohonan dinas berhasil ditolak oleh Korlap.',
    });
  } catch (err) {
    console.error('Korlap approval error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 10C. DIRECT FIELD SHIFT SWAP (KHUSUS KORLAP & SUPERADMIN) ───────────────
app.get('/api/shift-swaps/employee-schedule-preview', async (req, res) => {
  const { userId, date } = req.query;
  if (!userId || !date) {
    return res.status(400).json({ success: false, error: 'userId dan date wajib diisi' });
  }
  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const u = await pool.query('SELECT id FROM hrm_profiles WHERE nip = $1 OR LOWER(email) = LOWER($1) LIMIT 1', [userId]);
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }

    const pRes = await pool.query(`
      SELECT p.id, p.full_name, p.nip, p.shift_id,
             COALESCE(d.name, 'Umum') as division_name,
             p.placement_location
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      WHERE p.id = $1 LIMIT 1
    `, [validUserId]);

    if (pRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }
    const prof = pRes.rows[0];

    // Cek jadwal di hrm_employee_schedules
    const sRes = await pool.query(`
      SELECT es.*, s.name as ref_shift_name, s.start_time as ref_start, s.end_time as ref_end
      FROM hrm_employee_schedules es
      LEFT JOIN hrm_shifts s ON es.shift_id = s.id
      WHERE es.user_id = $1 AND es.schedule_date = $2::date
      LIMIT 1
    `, [validUserId, date]);

    if (sRes.rows.length > 0) {
      const row = sRes.rows[0];
      return res.json({
        success: true,
        data: {
          userId: prof.id,
          fullName: prof.full_name,
          nip: prof.nip,
          date,
          shiftId: row.shift_id,
          shiftCode: row.shift_code,
          shiftName: row.shift_name || row.ref_shift_name || (row.is_off ? 'LIBUR (OFF)' : 'Reguler'),
          startTime: (row.start_time || row.ref_start || '07:30').substring(0, 5),
          endTime: (row.end_time || row.ref_end || '15:30').substring(0, 5),
          durationHours: parseFloat(row.duration_hours || 8.0),
          isNightShift: Boolean(row.is_night_shift),
          isOff: Boolean(row.is_off),
          notes: row.notes || '',
          source: 'roster_database'
        }
      });
    }

    // Fallback: master shift profil
    const defRes = await pool.query(`
      SELECT s.* FROM hrm_shifts s WHERE s.id = $1 LIMIT 1
    `, [prof.shift_id]);

    const defShift = defRes.rows[0] || {
      id: null,
      code: 'P',
      name: 'Shift I (07:30 - 15:30 WITA)',
      start_time: '07:30:00',
      end_time: '15:30:00',
      duration_hours: 8.0,
      is_night_shift: false
    };

    res.json({
      success: true,
      data: {
        userId: prof.id,
        fullName: prof.full_name,
        nip: prof.nip,
        date,
        shiftId: defShift.id,
        shiftCode: defShift.code || 'P',
        shiftName: defShift.name || 'Shift I (07:30 - 15:30 WITA)',
        startTime: (defShift.start_time || '07:30').substring(0, 5),
        endTime: (defShift.end_time || '15:30').substring(0, 5),
        durationHours: parseFloat(defShift.duration_hours || 8.0),
        isNightShift: Boolean(defShift.is_night_shift),
        isOff: false,
        notes: 'Mengikuti Jadwal Pokok Profil',
        source: 'profile_default'
      }
    });
  } catch (err) {
    console.error('Schedule preview error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/shift-swaps/direct-execution', async (req, res) => {
  const {
    employeeAId,
    employeeBId,
    swapDate,
    swapType = 'MUTUAL_SWAP', // 'MUTUAL_SWAP' | 'DAY_OFF_SWAP' | 'RELIEF_OVERTIME'
    operatorId,
    operatorRole = 'superadmin',
    operatorName = 'Super Administrator',
    reason = 'Penyesuaian shift operasional oleh Korlap/Superadmin',
    customNotes = '',
    forceOverrideFatigue = false,
  } = req.body;

  const allowedRoles = ['superadmin', 'admin', 'korlap', 'k3'];
  const opRoleClean = (operatorRole || '').toLowerCase().trim();
  if (!allowedRoles.includes(opRoleClean)) {
    return res.status(403).json({
      success: false,
      error: 'Akses Ditolak: Fitur tukar shift langsung hanya dapat dieksekusi oleh Korlap, Superadmin, Admin, atau K3.'
    });
  }

  if (!employeeAId || !employeeBId || !swapDate) {
    return res.status(400).json({ success: false, error: 'Karyawan A, Karyawan B, dan Tanggal Tukar wajib diisi.' });
  }

  if (employeeAId === employeeBId) {
    return res.status(400).json({ success: false, error: 'Karyawan A dan Karyawan B tidak boleh orang yang sama.' });
  }

  try {
    const [pARes, pBRes] = await Promise.all([
      pool.query('SELECT id, full_name, nip, phone, shift_id, division_name, placement_location FROM hrm_profiles WHERE id = $1 LIMIT 1', [employeeAId]),
      pool.query('SELECT id, full_name, nip, phone, shift_id, division_name, placement_location FROM hrm_profiles WHERE id = $1 LIMIT 1', [employeeBId])
    ]);

    if (pARes.rows.length === 0 || pBRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Data karyawan A atau B tidak ditemukan.' });
    }

    const profA = pARes.rows[0];
    const profB = pBRes.rows[0];

    let validOpId = null;
    if (operatorId && typeof operatorId === 'string' && UUID_REGEX.test(operatorId)) {
      const opCheck = await pool.query('SELECT id FROM hrm_profiles WHERE id = $1 LIMIT 1', [operatorId]);
      if (opCheck.rows.length > 0) validOpId = operatorId;
    }

    // Helper: dapatkan jadwal efektif karyawan pada tanggal tertentu
    async function getEffectiveSchedule(uId, dt) {
      const s = await pool.query(`
        SELECT es.*, sh.name as ref_name, sh.code as ref_code, sh.start_time as ref_start, sh.end_time as ref_end, sh.is_cross_day as ref_cross
        FROM hrm_employee_schedules es
        LEFT JOIN hrm_shifts sh ON es.shift_id = sh.id
        WHERE es.user_id = $1 AND es.schedule_date = $2::date LIMIT 1
      `, [uId, dt]);

      if (s.rows.length > 0) {
        const r = s.rows[0];
        return {
          shiftId: r.shift_id,
          shiftCode: r.shift_code || r.ref_code || 'P',
          shiftName: r.shift_name || r.ref_name || (r.is_off ? 'LIBUR (OFF)' : 'Shift'),
          startTime: (r.start_time || r.ref_start || '07:30').substring(0, 5),
          endTime: (r.end_time || r.ref_end || '15:30').substring(0, 5),
          durationHours: parseFloat(r.duration_hours || 8.0),
          isNightShift: Boolean(r.is_night_shift || r.ref_cross),
          isOff: Boolean(r.is_off)
        };
      }

      // Profile default
      const p = (await pool.query('SELECT p.shift_id, sh.name, sh.code, sh.start_time, sh.end_time, sh.is_cross_day FROM hrm_profiles p LEFT JOIN hrm_shifts sh ON p.shift_id = sh.id WHERE p.id = $1', [uId])).rows[0];
      return {
        shiftId: p?.shift_id || null,
        shiftCode: p?.code || 'P',
        shiftName: p?.name || 'Shift I (07:30 - 15:30 WITA)',
        startTime: (p?.start_time || '07:30').substring(0, 5),
        endTime: (p?.end_time || '15:30').substring(0, 5),
        durationHours: 8.0,
        isNightShift: Boolean(p?.is_cross_day),
        isOff: false
      };
    }

    const schedA = await getEffectiveSchedule(profA.id, swapDate);
    const schedB = await getEffectiveSchedule(profB.id, swapDate);

    // ── GUARDRAIL 1: Rule 9 Larangan Keras Pengganti Berturut-Turut ──
    const consecutiveCheck = await pool.query(`
      SELECT id FROM hrm_shift_swaps 
      WHERE ((requester_id = $1 AND substitute_id = $2) OR (requester_id = $2 AND substitute_id = $1))
        AND swap_date = ($3::date - INTERVAL '1 day')
        AND status = 'approved'
      LIMIT 1
    `, [profA.id, profB.id, swapDate]);

    if (consecutiveCheck.rows.length > 0 && !forceOverrideFatigue) {
      return res.status(400).json({
        success: false,
        code: 'CONSECUTIVE_SUBSTITUTE_RULE_VIOLATION',
        error: `Sesuai Aturan Perusahaan (Rule 9), dilarang menggunakan personil pengganti yang sama (${profB.full_name}) secara berturut-turut untuk orang yang sama. Harap pilih personil pengganti yang lain.`
      });
    }

    // ── GUARDRAIL 2: Anti-Fatigue 11 Jam (PP 35/2021) ──
    let warningFatigue = null;
    const prevDayDate = new Date(new Date(swapDate).getTime() - 86400000).toISOString().split('T')[0];
    const prevDaySchedA = await getEffectiveSchedule(profA.id, prevDayDate);
    if (prevDaySchedA && !prevDaySchedA.isOff && !schedB.isOff) {
      const [endH, endM] = prevDaySchedA.endTime.split(':').map(Number);
      const [startH, startM] = schedB.startTime.split(':').map(Number);
      let diffHours = (startH + 24 - endH) + (startM - endM) / 60;
      if (diffHours >= 24) diffHours -= 24;
      if (diffHours < 11 && diffHours > 0) {
        warningFatigue = `Peringatan: Jeda istirahat ${profA.full_name} setelah shift sebelumnya hanya ${diffHours.toFixed(1)} jam (standar aman min. 11 jam).`;
      }
    }

    if (warningFatigue && !forceOverrideFatigue) {
      return res.status(400).json({
        success: false,
        code: 'FATIGUE_WARNING_CONFIRMATION_REQUIRED',
        warning: warningFatigue,
        message: 'Diperlukan konfirmasi pemaksaan penugasan (force override) dari pimpinan/korlap.'
      });
    }

    // ── ATOMIC DATABASE UPDATE ──
    // 1. Update Schedule A (menerima shift B)
    await pool.query(`
      INSERT INTO hrm_employee_schedules (
        user_id, schedule_date, shift_id, shift_code, shift_name,
        start_time, end_time, duration_hours, is_night_shift, is_off, notes, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
      ON CONFLICT (user_id, schedule_date) DO UPDATE SET
        shift_id = EXCLUDED.shift_id,
        shift_code = EXCLUDED.shift_code,
        shift_name = EXCLUDED.shift_name,
        start_time = EXCLUDED.start_time,
        end_time = EXCLUDED.end_time,
        duration_hours = EXCLUDED.duration_hours,
        is_night_shift = EXCLUDED.is_night_shift,
        is_off = EXCLUDED.is_off,
        notes = EXCLUDED.notes,
        updated_at = NOW();
    `, [
      profA.id,
      swapDate,
      schedB.shiftId,
      schedB.shiftCode,
      schedB.shiftName,
      schedB.startTime,
      schedB.endTime,
      schedB.durationHours,
      schedB.isNightShift,
      schedB.isOff,
      `[Tukar Shift Mandat ${opRoleClean.toUpperCase()}: ${operatorName} dengan ${profB.full_name}] ${customNotes || reason}`.trim()
    ]);

    // 2. Update Schedule B (menerima shift A)
    await pool.query(`
      INSERT INTO hrm_employee_schedules (
        user_id, schedule_date, shift_id, shift_code, shift_name,
        start_time, end_time, duration_hours, is_night_shift, is_off, notes, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
      ON CONFLICT (user_id, schedule_date) DO UPDATE SET
        shift_id = EXCLUDED.shift_id,
        shift_code = EXCLUDED.shift_code,
        shift_name = EXCLUDED.shift_name,
        start_time = EXCLUDED.start_time,
        end_time = EXCLUDED.end_time,
        duration_hours = EXCLUDED.duration_hours,
        is_night_shift = EXCLUDED.is_night_shift,
        is_off = EXCLUDED.is_off,
        notes = EXCLUDED.notes,
        updated_at = NOW();
    `, [
      profB.id,
      swapDate,
      schedA.shiftId,
      schedA.shiftCode,
      schedA.shiftName,
      schedA.startTime,
      schedA.endTime,
      schedA.durationHours,
      schedA.isNightShift,
      schedA.isOff,
      `[Tukar Shift Mandat ${opRoleClean.toUpperCase()}: ${operatorName} dengan ${profA.full_name}] ${customNotes || reason}`.trim()
    ]);

    // 3. Catat di hrm_shift_swaps (Status Langsung Approved)
    const insSwap = await pool.query(`
      INSERT INTO hrm_shift_swaps (
        requester_id, substitute_id, swap_date, original_shift, target_shift, reason,
        peer_status, supervisor_status, status, danru_status, korlap_status,
        korlap_id, approved_by, approval_notes, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        'accepted', 'approved', 'approved', 'auto_passed', 'approved',
        $7, $7, $8, NOW(), NOW()
      ) RETURNING *;
    `, [
      profA.id,
      profB.id,
      swapDate,
      schedA.shiftName,
      schedB.shiftName,
      reason,
      validOpId,
      `Otorisasi & Eksekusi Langsung Lapangan oleh ${opRoleClean.toUpperCase()} (${operatorName}). Catatan: ${customNotes || '-'}`
    ]);

    // 4. Jika swapType === 'RELIEF_OVERTIME', buat lembur SPKL resmi untuk personil pengganti (B)
    if (swapType === 'RELIEF_OVERTIME') {
      const otHours = schedA.durationHours || 8.0;
      await pool.query(`
        INSERT INTO hrm_overtimes (
          user_id, overtime_date, start_time, end_time, duration_hours,
          reason, status, approved_by, approved_at, approval_notes, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, 'approved', $7, NOW(), $8, NOW(), NOW()
        )
      `, [
        profB.id,
        swapDate,
        schedA.startTime,
        schedA.endTime,
        otHours,
        `[Lembur Pengganti Mandat Korlap] Menggantikan ${profA.full_name} (${schedA.shiftName})`,
        validOpId,
        `Ditetapkan langsung oleh ${opRoleClean.toUpperCase()} (${operatorName})`
      ]).catch(e => console.warn('[SPKL Direct Auto Insert Warning]:', e.message));
    }

    // 5. Broadcast WhatsApp Alerts
    const formattedDate = new Date(swapDate).toLocaleDateString('id-ID', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric'
    });

    const waMsgA =
`📢 *PEMBERITAHUAN PENYESUAIAN SHIFT KERJA PT FRP*

Yth. *${profA.full_name}* (${profA.nip || 'FRP'}),
Jadwal dinas Anda untuk *${formattedDate}* telah resmi disesuaikan oleh ${opRoleClean.toUpperCase()} (*${operatorName}*):

🔄 *Shift Baru Anda:* ${schedB.shiftName} (${schedB.startTime} – ${schedB.endTime} WITA)
👥 *Pertukaran dengan:* ${profB.full_name} (${schedA.shiftName})
📝 *Alasan Operasional:* ${reason}

✅ Roster di aplikasi PWA Anda telah diperbarui otomatis. Harap hadir tepat waktu sesuai jadwal baru. Terima kasih!`;

    const waMsgB =
`📢 *PEMBERITAHUAN PENYESUAIAN SHIFT KERJA PT FRP*

Yth. *${profB.full_name}* (${profB.nip || 'FRP'}),
Jadwal dinas Anda untuk *${formattedDate}* telah resmi disesuaikan oleh ${opRoleClean.toUpperCase()} (*${operatorName}*):

🔄 *Shift Baru Anda:* ${schedA.shiftName} (${schedA.startTime} – ${schedA.endTime} WITA)
👥 *Pertukaran dengan:* ${profA.full_name} (${schedB.shiftName})
📝 *Alasan Operasional:* ${reason}

✅ Roster di aplikasi PWA Anda telah diperbarui otomatis. Harap hadir tepat waktu sesuai jadwal baru. Terima kasih!`;

    const leadershipWa =
`📢 *LAPORAN PENYESUAIAN SHIFT LAPANGAN PT FRP*

👤 *Eksekutor:* ${operatorName} (${opRoleClean.toUpperCase()})
📅 *Tanggal Dinas:* ${formattedDate}
🔄 *Pertukaran:*
• *${profA.full_name}* (${schedA.shiftName} ➔ *${schedB.shiftName}*)
• *${profB.full_name}* (${schedB.shiftName} ➔ *${schedA.shiftName}*)
📊 *Tipe Pertukaran:* ${swapType === 'MUTUAL_SWAP' ? 'Saling Tukar Shift Normal (Rp 0 Lembur)' : (swapType === 'DAY_OFF_SWAP' ? 'Tukar Hari Libur' : 'Lembur Pengganti (SPKL)')}
📝 *Catatan:* ${reason}

✅ Roster kedua personil dan sinkronisasi presensi telah aktif otomatis di sistem.`;

    if (profA.phone) sendWhatsAppAlert({ phone: profA.phone, message: waMsgA }).catch(() => {});
    if (profB.phone) sendWhatsAppAlert({ phone: profB.phone, message: waMsgB }).catch(() => {});

    // Pimpinan & Superadmin WhatsApp Alerts
    sendWhatsAppAlert({ phone: '082291998026', message: leadershipWa }).catch(() => {}); // Dirut (Bpk Alam AS)
    sendWhatsAppAlert({ phone: '082192755755', message: leadershipWa }).catch(() => {}); // Pimpinan (Bpk Reski Faisal)
    sendWhatsAppAlert({ phone: '081355904897', message: leadershipWa }).catch(() => {}); // Superadmin

    // In-App Notifications
    broadcastNotification({
      targetUserId: profA.id,
      title: 'Jadwal Shift Disesuaikan oleh Korlap',
      message: `Jadwal shift Anda tanggal ${formattedDate} telah disesuaikan menjadi ${schedB.shiftName} (Tukar dengan ${profB.full_name}).`,
      type: 'info',
      link: '/admin/monitoring'
    }).catch(() => {});

    broadcastNotification({
      targetUserId: profB.id,
      title: 'Jadwal Shift Disesuaikan oleh Korlap',
      message: `Jadwal shift Anda tanggal ${formattedDate} telah disesuaikan menjadi ${schedA.shiftName} (Tukar dengan ${profA.full_name}).`,
      type: 'info',
      link: '/admin/monitoring'
    }).catch(() => {});

    res.json({
      success: true,
      message: `Tukar shift antara ${profA.full_name} dan ${profB.full_name} berhasil dieksekusi & disinkronkan ke database jadwal dan notifikasi WhatsApp.`,
      data: insSwap.rows[0],
      swapDetail: {
        swapDate,
        employeeA: { id: profA.id, name: profA.full_name, oldShift: schedA.shiftName, newShift: schedB.shiftName },
        employeeB: { id: profB.id, name: profB.full_name, oldShift: schedB.shiftName, newShift: schedA.shiftName },
        swapType
      }
    });
  } catch (err) {
    console.error('Direct shift swap error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 11. NOTIFICATIONS API (TERPUSAT DESKTOP & MOBILE) ───────────────────────
app.get('/api/notifications', async (req, res) => {
  const { userId, role } = req.query;
  try {
    let query = `
      SELECT n.*, 
             p.full_name as user_name,
             p.avatar_url as user_avatar
      FROM hrm_notifications n
      LEFT JOIN hrm_profiles p ON n.user_id = p.id
    `;
    const conditions = [];
    const params = [];

    if (userId) {
      let validUserId = userId;
      if (!UUID_REGEX.test(userId)) {
        const uRes = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
        if (uRes.rows.length > 0) validUserId = uRes.rows[0].id;
      }
      params.push(validUserId);
      conditions.push(`n.user_id = $${params.length}`);
    }

    if (role) {
      const normRole = role.toLowerCase();
      let matchedRoles = [normRole, 'all_admin', 'all'];
      if (normRole === 'superadmin') {
        matchedRoles.push('admin', 'hrd', 'pimpinan', 'korlap', 'kepala_regu', 'pengawas');
      } else if (normRole === 'pimpinan') {
        matchedRoles.push('admin', 'korlap', 'kepala_regu');
      } else if (normRole === 'korlap') {
        matchedRoles.push('kepala_regu', 'pengawas');
      } else if (normRole === 'kepala_regu') {
        matchedRoles.push('pengawas');
      } else if (normRole === 'admin' || normRole === 'hrd') {
        matchedRoles.push('admin', 'hrd');
      }
      params.push(matchedRoles);
      conditions.push(`LOWER(n.recipient_role) = ANY($${params.length})`);
    }

    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' OR ');
    }
    query += ' ORDER BY n.created_at DESC LIMIT 60';

    const result = await pool.query(query, params);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/notifications/:id/read', async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('UPDATE hrm_notifications SET is_read = true WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

const handleReadAllNotifications = async (req, res) => {
  const { userId, role } = req.body;
  try {
    if (userId) {
      let validUserId = userId;
      if (!UUID_REGEX.test(userId)) {
        const uRes = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
        if (uRes.rows.length > 0) validUserId = uRes.rows[0].id;
      }
      await pool.query('UPDATE hrm_notifications SET is_read = true WHERE user_id = $1', [validUserId]);
    }
    if (role) {
      await pool.query('UPDATE hrm_notifications SET is_read = true WHERE LOWER(recipient_role) = LOWER($1)', [role]);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

app.post('/api/notifications/read-all', handleReadAllNotifications);
app.patch('/api/notifications/read-all', handleReadAllNotifications);

// ─── 12. SALARY SLIP & PAYROLL MANAGEMENT (DATABASE STATUTORIS REAL) ─────────

function calculatePph21Ter(grossIncome) {
  if (grossIncome <= 5400000) return 0;
  if (grossIncome <= 5650000) return Math.round(grossIncome * 0.0025);
  if (grossIncome <= 5950000) return Math.round(grossIncome * 0.005);
  if (grossIncome <= 6300000) return Math.round(grossIncome * 0.0075);
  if (grossIncome <= 6750000) return Math.round(grossIncome * 0.01);
  if (grossIncome <= 7500000) return Math.round(grossIncome * 0.0125);
  if (grossIncome <= 8550000) return Math.round(grossIncome * 0.015);
  if (grossIncome <= 9650000) return Math.round(grossIncome * 0.0175);
  if (grossIncome <= 10050000) return Math.round(grossIncome * 0.02);
  if (grossIncome <= 10350000) return Math.round(grossIncome * 0.0225);
  if (grossIncome <= 10700000) return Math.round(grossIncome * 0.025);
  if (grossIncome <= 11050000) return Math.round(grossIncome * 0.03);
  if (grossIncome <= 11600000) return Math.round(grossIncome * 0.035);
  if (grossIncome <= 12500000) return Math.round(grossIncome * 0.04);
  if (grossIncome <= 13750000) return Math.round(grossIncome * 0.05);
  if (grossIncome <= 15100000) return Math.round(grossIncome * 0.06);
  if (grossIncome <= 16950000) return Math.round(grossIncome * 0.07);
  if (grossIncome <= 19750000) return Math.round(grossIncome * 0.08);
  if (grossIncome <= 24150000) return Math.round(grossIncome * 0.09);
  return Math.round(grossIncome * 0.10);
}

function toTerbilang(angka) {
  const bilangan = ['', 'Satu', 'Dua', 'Tiga', 'Empat', 'Lima', 'Enam', 'Tujuh', 'Delapan', 'Sembilan', 'Sepuluh', 'Sebelas'];
  const n = Math.floor(Math.abs(Number(angka) || 0));
  if (n < 12) return bilangan[n];
  if (n < 20) return toTerbilang(n - 10) + ' Belas';
  if (n < 100) return toTerbilang(Math.floor(n / 10)) + ' Puluh ' + toTerbilang(n % 10);
  if (n < 200) return 'Seratus ' + toTerbilang(n - 100);
  if (n < 1000) return toTerbilang(Math.floor(n / 100)) + ' Ratus ' + toTerbilang(n % 100);
  if (n < 2000) return 'Seribu ' + toTerbilang(n - 1000);
  if (n < 1000000) return toTerbilang(Math.floor(n / 1000)) + ' Ribu ' + toTerbilang(n % 1000);
  if (n < 1000000000) return toTerbilang(Math.floor(n / 1000000)) + ' Juta ' + toTerbilang(n % 1000000);
  return toTerbilang(Math.floor(n / 1000000000)) + ' Miliar ' + toTerbilang(n % 1000000000);
}

// REST Endpoints for Salary Profiles
app.get('/api/payroll/profiles', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT sp.*, p.full_name as user_name, p.nip as user_nip, d.name as division_name
      FROM hrm_payroll_salary_profiles sp
      JOIN hrm_profiles p ON sp.user_id = p.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      ORDER BY p.full_name ASC;
    `);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/payroll/profiles', async (req, res) => {
  const { userId, baseSalary, positionAllowance, mealAllowance, transportAllowance, bankName, bankAccount, bankAccountName } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'userId wajib diisi' });
  }
  try {
    const result = await pool.query(`
      INSERT INTO hrm_payroll_salary_profiles (
        user_id, base_salary, position_allowance, meal_allowance, transport_allowance,
        bank_name, bank_account_number, bank_account_holder, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
      ON CONFLICT (user_id) DO UPDATE SET
        base_salary = EXCLUDED.base_salary,
        position_allowance = EXCLUDED.position_allowance,
        meal_allowance = EXCLUDED.meal_allowance,
        transport_allowance = EXCLUDED.transport_allowance,
        bank_name = EXCLUDED.bank_name,
        bank_account_number = EXCLUDED.bank_account_number,
        bank_account_holder = EXCLUDED.bank_account_holder,
        updated_at = NOW()
      RETURNING *;
    `, [
      userId,
      baseSalary ? parseInt(baseSalary, 10) : 0,
      positionAllowance ? parseInt(positionAllowance, 10) : 0,
      mealAllowance ? parseInt(mealAllowance, 10) : 0,
      transportAllowance ? parseInt(transportAllowance, 10) : 0,
      bankName || 'Bank Mandiri',
      bankAccount || '-',
      bankAccountName || '-',
    ]);
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/payroll/periods', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM hrm_payroll_periods ORDER BY year DESC, month DESC LIMIT 24');
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/timesheet/attendance-summary - Ringkasan Lampiran IV (JML HK, A, SK, I, CT) sinkron dari Lampiran I
app.get('/api/timesheet/attendance-summary', async (req, res) => {
  try {
    const month = String(req.query.month || new Date().toISOString().slice(0, 7));
    const data = await buildTimesheetAttendanceSummary(pool, month);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data });
  } catch (err) {
    console.error('[TimesheetAttendanceSummary] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/overtime/payroll-arrears-recap - Rekap Lembur Dinamis Sistem Bulan Mundur (N-1 -> Payroll N)
app.get('/api/overtime/payroll-arrears-recap', async (req, res) => {
  try {
    const payrollMonth = req.query.payrollMonth || new Date().toISOString().slice(0, 7);
    const recap = await buildPayrollArrearsOvertimeRecap(pool, String(payrollMonth));
    res.json({ success: true, data: recap });
  } catch (err) {
    console.error('[OvertimeArrearsRecap] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/payroll/periods - Buat atau ambil periode payroll bulan N di PostgreSQL
app.post('/api/payroll/periods', async (req, res) => {
  try {
    const month = parseInt(req.body.month, 10);
    const year = parseInt(req.body.year, 10);
    if (!month || !year || month < 1 || month > 12) {
      return res.status(400).json({ success: false, error: 'Bulan dan tahun periode wajib valid' });
    }
    const INDO_MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
    const periodLabel = req.body.periodLabel || `${INDO_MONTHS[month - 1]} ${year}`;
    const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

    const existRes = await pool.query(
      'SELECT * FROM hrm_payroll_periods WHERE year = $1 AND month = $2 LIMIT 1',
      [year, month]
    );
    if (existRes.rows.length > 0) {
      return res.json({ success: true, data: existRes.rows[0], existed: true });
    }

    const insertRes = await pool.query(`
      INSERT INTO hrm_payroll_periods (
        id, period_label, month, year, start_date, end_date, status, created_at, updated_at
      ) VALUES (gen_random_uuid(), $1, $2, $3, $4::date, $5::date, 'draft', NOW(), NOW())
      RETURNING *;
    `, [periodLabel, month, year, startDate, endDate]);

    res.json({ success: true, data: insertRes.rows[0] });
  } catch (err) {
    console.error('[CreatePayrollPeriod] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/payroll/karyawan-tetap-workdays - Hitungan hari kerja permanen Karyawan Tetap per bulan
app.get('/api/payroll/karyawan-tetap-workdays', async (req, res) => {
  try {
    const month = req.query.month ? String(req.query.month) : null;
    const result = month
      ? await pool.query('SELECT user_id, year_month, workdays FROM hrm_karyawan_tetap_workdays WHERE year_month = $1 ORDER BY user_id', [month])
      : await pool.query('SELECT user_id, year_month, workdays FROM hrm_karyawan_tetap_workdays ORDER BY year_month, user_id');
    res.json({
      success: true,
      data: result.rows.map((r) => ({ userId: r.user_id, yearMonth: r.year_month, workdays: Number(r.workdays) })),
    });
  } catch (err) {
    console.error('[KaryawanTetapWorkdays] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/payroll/periods/:id/generate - Generate slip & sinkron lembur bulan mundur (N-1) ke PostgreSQL
app.post('/api/payroll/periods/:id/generate', async (req, res) => {
  try {
    const { id } = req.params;
    let periodRes;
    if (UUID_REGEX.test(id)) {
      periodRes = await pool.query('SELECT * FROM hrm_payroll_periods WHERE id = $1 LIMIT 1', [id]);
    } else if (req.body?.month && req.body?.year) {
      periodRes = await pool.query('SELECT * FROM hrm_payroll_periods WHERE year = $1 AND month = $2 LIMIT 1', [
        parseInt(req.body.year, 10),
        parseInt(req.body.month, 10),
      ]);
    } else {
      return res.status(400).json({ success: false, error: 'ID periode tidak valid' });
    }

    let period = periodRes?.rows?.[0];
    if (!period && req.body?.month && req.body?.year) {
      const m = parseInt(req.body.month, 10);
      const y = parseInt(req.body.year, 10);
      const INDO_MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
      const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
      const endDate = `${y}-${String(m).padStart(2, '0')}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
      const cr = await pool.query(`
        INSERT INTO hrm_payroll_periods (id, period_label, month, year, start_date, end_date, status, created_at, updated_at)
        VALUES (gen_random_uuid(), $1, $2, $3, $4::date, $5::date, 'draft', NOW(), NOW())
        RETURNING *;
      `, [`${INDO_MONTHS[m - 1]} ${y}`, m, y, startDate, endDate]);
      period = cr.rows[0];
    }

    if (!period) {
      return res.status(404).json({ success: false, error: 'Periode payroll tidak ditemukan di database' });
    }

    if (String(period.status || '').toLowerCase() === 'paid') {
      return res.status(409).json({ success: false, error: 'Periode payroll sudah dibayar (paid). Generate ulang tidak diizinkan agar nominal slip tidak tertimpa.' });
    }

    const summary = await generateBackendPayrollForPeriod(pool, period);
    res.json({
      success: true,
      data: summary,
      message: `Payroll ${summary.periodLabel} selesai digenerate (${summary.slipsCount} slip, lembur bulan ${summary.sourceOvertimeMonth} tersinkron).`,
    });
  } catch (err) {
    console.error('[GeneratePayrollPeriod] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/overtime/cost-control-radar - Radar Anti-Boncos & Proyeksi Burn-Rate Lembur Shipment
app.get('/api/overtime/cost-control-radar', async (req, res) => {
  try {
    const workMonth = String(req.query.workMonth || new Date().toISOString().slice(0, 7));
    const data = await buildShipmentCostControlRadar(pool, workMonth);
    res.json({ success: true, data });
  } catch (err) {
    console.error('[CostControlRadar] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/overtime/cost-control-targets - Simpan Target Efisiensi (55jt - 60jt) & Strict Gate per bulan kerja
app.put('/api/overtime/cost-control-targets', async (req, res) => {
  try {
    const { workMonth, targetMin, targetMax, strictGateEnabled } = req.body || {};
    const [wy, wm] = String(workMonth || '').split('-').map(Number);
    if (!wy || !wm || wm < 1 || wm > 12) {
      return res.status(400).json({ success: false, error: 'Format workMonth harus YYYY-MM' });
    }
    const payDate = new Date(wy, wm, 1);
    const py = payDate.getFullYear();
    const pm = payDate.getMonth() + 1;
    const tMin = Math.max(0, Math.round(Number(targetMin ?? 55000000)));
    const tMax = Math.max(tMin, Math.round(Number(targetMax ?? 60000000)));
    const strictFlag = strictGateEnabled !== undefined ? Boolean(strictGateEnabled) : true;
    const INDO_MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

    const exist = await pool.query('SELECT id FROM hrm_payroll_periods WHERE year = $1 AND month = $2 LIMIT 1', [py, pm]);
    if (exist.rows.length > 0) {
      await pool.query(
        'UPDATE hrm_payroll_periods SET target_efficiency_min = $1, target_efficiency_max = $2, strict_gate_enabled = $3, updated_at = NOW() WHERE id = $4',
        [tMin, tMax, strictFlag, exist.rows[0].id]
      );
    } else {
      const startDate = `${py}-${String(pm).padStart(2, '0')}-01`;
      const endDate = `${py}-${String(pm).padStart(2, '0')}-${String(new Date(py, pm, 0).getDate()).padStart(2, '0')}`;
      await pool.query(`
        INSERT INTO hrm_payroll_periods (id, period_label, month, year, start_date, end_date, status, target_efficiency_min, target_efficiency_max, strict_gate_enabled, created_at, updated_at)
        VALUES (gen_random_uuid(), $1, $2, $3, $4::date, $5::date, 'draft', $6, $7, $8, NOW(), NOW())
      `, [`${INDO_MONTHS[pm - 1]} ${py}`, pm, py, startDate, endDate, tMin, tMax, strictFlag]);
    }

    const updated = await buildShipmentCostControlRadar(pool, `${wy}-${String(wm).padStart(2, '0')}`);
    res.json({
      success: true,
      data: updated,
      message: `Target Efisiensi Anti-Boncos untuk kerja ${wy}-${String(wm).padStart(2, '0')} disimpan (Rp ${(tMin / 1e6).toFixed(1)}jt – Rp ${(tMax / 1e6).toFixed(1)}jt, Strict Gate: ${strictFlag ? 'AKTIF' : 'NONAKTIF'}).`,
    });
  } catch (err) {
    console.error('[SaveCostControlTargets] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/payroll/periods/effective-budget - Simpan konfigurasi Budget Efektif bulanan (mis. Okt->Nov Rp 65jt + Rp 4jt)
app.put('/api/payroll/periods/effective-budget', async (req, res) => {
  try {
    const { payrollMonth, effectiveShipmentBudget, effectiveWismaBudget } = req.body || {};
    const [yStr, mStr] = String(payrollMonth || '').split('-');
    const y = parseInt(yStr, 10);
    const m = parseInt(mStr, 10);
    if (!y || !m || m < 1 || m > 12) {
      return res.status(400).json({ success: false, error: 'Format payrollMonth harus YYYY-MM' });
    }
    const shipVal = Math.max(0, Math.round(Number(effectiveShipmentBudget ?? 72000000)));
    const wismaVal = Math.max(0, Math.round(Number(effectiveWismaBudget ?? 4000000)));
    const INDO_MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

    const exist = await pool.query('SELECT id FROM hrm_payroll_periods WHERE year = $1 AND month = $2 LIMIT 1', [y, m]);
    if (exist.rows.length > 0) {
      await pool.query(
        'UPDATE hrm_payroll_periods SET effective_shipment_budget = $1, effective_wisma_budget = $2, updated_at = NOW() WHERE id = $3',
        [shipVal, wismaVal, exist.rows[0].id]
      );
    } else {
      const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
      const endDate = `${y}-${String(m).padStart(2, '0')}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
      await pool.query(`
        INSERT INTO hrm_payroll_periods (id, period_label, month, year, start_date, end_date, status, effective_shipment_budget, effective_wisma_budget, created_at, updated_at)
        VALUES (gen_random_uuid(), $1, $2, $3, $4::date, $5::date, 'draft', $6, $7, NOW(), NOW())
      `, [`${INDO_MONTHS[m - 1]} ${y}`, m, y, startDate, endDate, shipVal, wismaVal]);
    }

    const updatedRecap = await buildPayrollArrearsOvertimeRecap(pool, `${y}-${String(m).padStart(2, '0')}`);
    res.json({
      success: true,
      data: updatedRecap,
      message: `Budget efektif Payroll ${INDO_MONTHS[m - 1]} ${y} disimpan: Shipment Rp ${shipVal.toLocaleString('id-ID')} + Wisma Rp ${wismaVal.toLocaleString('id-ID')} = Rp ${(shipVal + wismaVal).toLocaleString('id-ID')}`,
    });
  } catch (err) {
    console.error('[SaveEffectiveBudget] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/payroll/periods/:id/mark-paid - Tandai periode, slip & lembur N-1 sudah dibayarkan
app.post('/api/payroll/periods/:id/mark-paid', async (req, res) => {
  try {
    const { id } = req.params;
    let periodRes = UUID_REGEX.test(id)
      ? await pool.query('SELECT * FROM hrm_payroll_periods WHERE id = $1 LIMIT 1', [id])
      : { rows: [] };
    if (periodRes.rows.length === 0 && req.body?.month && req.body?.year) {
      periodRes = await pool.query('SELECT * FROM hrm_payroll_periods WHERE year = $1 AND month = $2 LIMIT 1', [
        parseInt(req.body.year, 10),
        parseInt(req.body.month, 10),
      ]);
    }
    if (periodRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Periode payroll tidak ditemukan' });
    }
    const period = periodRes.rows[0];
    await pool.query("UPDATE hrm_payroll_periods SET status = 'paid', updated_at = NOW() WHERE id = $1", [period.id]);
    await pool.query("UPDATE hrm_payroll_slips SET status = 'paid', paid_at = NOW(), updated_at = NOW() WHERE period_id = $1", [period.id]);
    await pool.query("UPDATE hrm_overtime_records SET payment_status = 'paid', updated_at = NOW() WHERE payroll_period_id = $1", [period.id]);

    res.json({ success: true, message: `Periode ${period.period_label} dan seluruh lembur bulan mundur terkait ditandai LUNAS (PAID).` });
  } catch (err) {
    console.error('[MarkPayrollPaid] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Electronic Official Salary Slip (Returns JSON for Mobile & Desktop)
app.get('/api/payroll/slip/:userId', async (req, res) => {
  const { userId } = req.params;
  const { periodId } = req.query;

  try {
    let query = `
      SELECT 
        s.*,
        p.full_name as employee_name,
        p.nip as employee_nip,
        p.email as employee_email,
        r.name as role_name,
        d.name as division_name,
        p.placement_location,
        COALESCE(sp.employee_sequence_no, p.employee_sequence_no, 0) as employee_sequence_no,
        COALESCE(sp.severance_scheme, 'tabungan') as severance_scheme,
        COALESCE(sp.saved_severance_balance, 0) as saved_severance_balance,
        COALESCE(sp.hourly_overtime_rate, 24173.06) as hourly_overtime_rate,
        COALESCE(sp.bank_name, 'Bank Central Asia (BCA)') as bank_name,
        COALESCE(sp.bank_account_number, '-') as bank_account_number,
        COALESCE(sp.bank_account_holder, p.full_name) as bank_account_holder
      FROM hrm_payroll_slips s
      JOIN hrm_profiles p ON s.user_id = p.id
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
      WHERE (s.user_id::text = $1 OR LOWER(p.email) = LOWER($1) OR p.nip = $1)
    `;
    const params = [userId];
    if (periodId) {
      params.push(periodId);
      query += ` AND s.period_id = $2`;
    }
    query += ` ORDER BY s.created_at DESC LIMIT 1`;

    let result = await pool.query(query, params);
    if (result.rows.length === 0) {
      return res.json({
        success: false,
        isLocked: true,
        message: 'Slip gaji resmi belum diterbitkan oleh Admin untuk periode ini.'
      });
    }

    const row = result.rows[0];

    // 🔒 KEBIJAKAN BAKU PT FRP: Slip gaji HANYA terbit jika Admin yang menerbitkan (published_to_employee = true)
    if (!row.published_to_employee) {
      return res.json({
        success: false,
        isLocked: true,
        hasRequested: Boolean(row.requested_by_employee),
        periodLabel: row.period_label,
        message: 'Slip gaji resmi belum diterbitkan oleh Admin untuk periode ini.'
      });
    }

    // Dynamic month calculation
    const INDO_MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
    let activeMonth = INDO_MONTHS[new Date().getMonth()];
    if (row.period_label) {
      for (const m of INDO_MONTHS) {
        if (row.period_label.toLowerCase().includes(m.toLowerCase())) {
          activeMonth = m;
          break;
        }
      }
    }
    const dynamicPesangonLabel = `Pesangon ${activeMonth}`;

    // Dual Severance Scheme:
    // No. 1 - 33: DITABUNGKAN (Accrued, not added to monthly cash THP)
    // No. 34 - 80: DIBAYARKAN BERSAMAAN DENGAN GAJI (Added to gross earnings and THP)
    const seqNo = Number(row.employee_sequence_no || 0);
    const isTabunganPesangon = row.severance_scheme === 'tabungan' || (seqNo > 0 && seqNo <= 33);
    const rawPesangon = Number(row.pesangon_amount || 0);
    const pesangonVal = isTabunganPesangon ? 0 : rawPesangon;
    const savedPesangonVal = isTabunganPesangon ? rawPesangon : 0;

    const upahVal = Number(row.base_salary || 4045050);
    const lemburVal = Number(row.total_overtime_pay || 0);
    const grossVal = Number(row.gross_income || (upahVal + lemburVal + pesangonVal));

    let bpjsTkVal = Number(row.bpjs_ketenagakerjaan_deduction || 0);
    let bpjsKesVal = Number(row.bpjs_kesehatan_deduction || 0);
    const bpjsKesKelVal = Number(row.bpjs_kesehatan_keluarga_deduction || 0);
    const arrearsAbsenceDeductionVal = Number(row.arrears_absence_deduction || 0);
    const arrearsAbsenceDaysVal = Number(row.arrears_absence_days || 0);
    if (!bpjsTkVal || bpjsTkVal === 121351) bpjsTkVal = Math.round(upahVal * 0.03);
    if (!bpjsKesVal || bpjsKesVal === 40450) bpjsKesVal = Math.round(upahVal * 0.01);

    const alpaVal = Number(row.absence_deduction || 0);
    const lateVal = Number(row.late_deduction || 0);
    const panjarVal = Number(row.panjar_deduction || 0);
    const totDeductVal = row.total_deductions !== undefined && row.total_deductions !== null
      ? Number(row.total_deductions)
      : (bpjsTkVal + bpjsKesVal + bpjsKesKelVal + alpaVal + lateVal + arrearsAbsenceDeductionVal + panjarVal);
    const netVal = row.net_salary !== undefined && row.net_salary !== null
      ? Number(row.net_salary)
      : (grossVal - totDeductVal);

    res.json({
      success: true,
      data: {
        id: row.id,
        period: row.period_label || 'Oktober 2026',
        printedDate: row.printed_date ? new Date(row.printed_date).toLocaleDateString('id-ID', { day: '2-digit', month: 'long', year: 'numeric' }) : new Date().toLocaleDateString('id-ID'),
        status: (row.status || 'paid').toUpperCase(),
        employee: {
          id: row.user_id,
          name: row.employee_name,
          nip: row.employee_nip,
          sequenceNo: seqNo,
          severanceScheme: row.severance_scheme || (isTabunganPesangon ? 'tabungan' : 'cash_with_salary'),
          savedSeveranceBalance: Number(row.saved_severance_balance || 0),
          placementLocation: row.placement_location || '-',
          division: row.division_name || 'Dept. of Distribution Management',
          role: row.role_name || 'Karyawan',
          bankName: row.bank_name || 'Bank Central Asia (BCA)',
          bankAccount: row.bank_account_number || '-'
        },
        upah: upahVal,
        lembur: lemburVal,
        pesangonLabel: dynamicPesangonLabel,
        pesangonAmount: pesangonVal,
        savedPesangonAmount: savedPesangonVal,
        isSeveranceSaved: isTabunganPesangon,
        grossEarnings: grossVal,
        earnings: [
          { label: 'Upah', amount: upahVal },
          { label: 'Lembur', amount: lemburVal },
          { label: dynamicPesangonLabel, amount: pesangonVal }
        ],
        bpjsTkLabel: 'BPJS Ketenagakerjaan 3%',
        bpjsTkAmount: bpjsTkVal,
        bpjsKesLabel: 'BPJS Kesehatan 1%',
        bpjsKesAmount: bpjsKesVal,
        bpjsKesKeluargaLabel: 'BPJS Kesehatan Keluarga',
        bpjsKesKeluargaAmount: bpjsKesKelVal,
        arrearsAbsenceDeduction: arrearsAbsenceDeductionVal,
        arrearsAbsenceDays: arrearsAbsenceDaysVal,
        alpaDays: Number(row.alpa_days || 0),
        alpaRate: Number(row.alpa_rate || 155000),
        alpaAmount: alpaVal,
        panjarAmount: panjarVal,
        totalDeductions: totDeductVal,
        deductions: [
          { label: 'BPJS Ketenagakerjaan 3%', amount: bpjsTkVal },
          { label: 'BPJS Kesehatan 1%', amount: bpjsKesVal },
          ...(bpjsKesKelVal > 0 ? [{ label: 'BPJS Kesehatan Keluarga', amount: bpjsKesKelVal }] : []),
          ...(arrearsAbsenceDeductionVal > 0 ? [{ label: `Mangkir (${arrearsAbsenceDaysVal} Hari)`, amount: arrearsAbsenceDeductionVal }] : []),
          ...(alpaVal > 0 ? [{ label: `Mangkir (${row.alpa_days || 0} Hari)`, amount: alpaVal }] : []),
          ...(panjarVal > 0 ? [{ label: 'Panjar', amount: panjarVal }] : [])
        ],
        netSalary: netVal,
        notes: row.notes || 'Slip gaji resmi PT. FAWWAZ RESKI PERWIRA'
      }
    });
  } catch (err) {
    console.error('Slip error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Printable HTML Slip Gaji (Format Resmi Boxed PT. Fawwaz Reski Perwira)
app.get('/api/payroll/slip/:userId/print', async (req, res) => {
  const { userId } = req.params;
  const { periodId } = req.query;

  try {
    let query = `
      SELECT 
        s.*,
        p.full_name as employee_name,
        p.nip as employee_nip,
        p.email as employee_email,
        r.name as role_name,
        d.name as division_name,
        COALESCE(sp.bank_name, 'Bank Central Asia (BCA)') as bank_name,
        COALESCE(sp.bank_account_number, '-') as bank_account_number
      FROM hrm_payroll_slips s
      JOIN hrm_profiles p ON s.user_id = p.id
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
      WHERE (s.user_id::text = $1 OR LOWER(p.email) = LOWER($1) OR p.nip = $1)
    `;
    const params = [userId];
    if (periodId) {
      params.push(periodId);
      query += ` AND s.period_id = $2`;
    }
    query += ` ORDER BY s.created_at DESC LIMIT 1`;

    let result = await pool.query(query, params);
    if (result.rows.length === 0 || !result.rows[0].published_to_employee) {
      return res.status(403).send(`
        <div style="font-family: Arial, sans-serif; text-align: center; padding: 60px 20px; color: #475569;">
          <h2 style="color: #0f172a; margin-bottom: 8px;">🔒 Dokumen Slip Gaji Belum Diterbitkan</h2>
          <p style="font-size: 14px; max-width: 480px; margin: 0 auto; line-height: 1.6;">
            Sesuai kebijakan PT. FAWWAZ RESKI PERWIRA, dokumen slip gaji hanya dapat diakses dan dicetak setelah diterbitkan secara resmi oleh Admin.
          </p>
        </div>
      `);
    }

    const row = result.rows[0];

    const fmt = (num) => {
      const n = Number(num || 0);
      return n.toLocaleString('en-US');
    };

    const upah = Number(row.base_salary || 4045050);
    const lembur = Number(row.total_overtime_pay || 0);

    const activeMonthPrint = (function() {
      const INDO_MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
      if (row.period_label) {
        for (const m of INDO_MONTHS) {
          if (row.period_label.toLowerCase().includes(m.toLowerCase())) return m;
        }
      }
      return INDO_MONTHS[new Date().getMonth()];
    })();
    const pesangonLabel = `Pesangon ${activeMonthPrint}`;

    const seqNoPrint = Number(row.employee_sequence_no || 0);
    const isTabunganPesangonPrint = row.severance_scheme === 'tabungan' || (seqNoPrint > 0 && seqNoPrint <= 33);
    const rawPesangonPrint = Number(row.pesangon_amount || 0);
    const pesangonAmount = isTabunganPesangonPrint ? 0 : rawPesangonPrint;
    const grossEarnings = Number(row.gross_income || (upah + lembur + pesangonAmount));

    const bpjsTk = Number(row.bpjs_ketenagakerjaan_deduction || 0) || (upah === 4045050 ? 121352 : Math.round(upah * 0.03));
    const bpjsKes = Number(row.bpjs_kesehatan_deduction || 0) || (upah === 4045050 ? 40451 : Math.round(upah * 0.01));
    const bpjsKesKeluarga = Number(row.bpjs_kesehatan_keluarga_deduction || 0);
    const arrearsAbsenceDeduction = Number(row.arrears_absence_deduction || 0);
    const alpaDays = Number(row.alpa_days || 0);
    const alpaRate = Number(row.alpa_rate || 155000);
    const alpaAmount = Number(row.absence_deduction || 0);
    const panjarAmount = Number(row.panjar_deduction || 0);
    const totalDeductions = row.total_deductions !== undefined && row.total_deductions !== null
      ? Number(row.total_deductions)
      : (bpjsTk + bpjsKes + bpjsKesKeluarga + alpaAmount + arrearsAbsenceDeduction + panjarAmount);
    const netSalary = row.net_salary !== undefined && row.net_salary !== null
      ? Number(row.net_salary)
      : (grossEarnings - totalDeductions);

    const printedDateStr = row.printed_date
      ? new Date(row.printed_date).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })
      : new Date().toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });

    // Terbilang nominal Rupiah Indonesia untuk Slip Gaji Cetak
    const toTerbilangPrint = (n) => {
      const units = ['', 'Satu', 'Dua', 'Tiga', 'Empat', 'Lima', 'Enam', 'Tujuh', 'Delapan', 'Sembilan', 'Sepuluh', 'Sebelas'];
      const conv = (num) => {
        const x = Math.floor(Math.abs(num));
        if (x < 12) return units[x];
        if (x < 20) return `${units[x - 10]} Belas`;
        if (x < 100) return `${units[Math.floor(x / 10)]} Puluh${x % 10 ? ' ' + conv(x % 10) : ''}`;
        if (x < 200) return `Seratus${x - 100 ? ' ' + conv(x - 100) : ''}`;
        if (x < 1000) return `${units[Math.floor(x / 100)]} Ratus${x % 100 ? ' ' + conv(x % 100) : ''}`;
        if (x < 2000) return `Seribu${x - 1000 ? ' ' + conv(x - 1000) : ''}`;
        if (x < 1000000) return `${conv(Math.floor(x / 1000))} Ribu${x % 1000 ? ' ' + conv(x % 1000) : ''}`;
        if (x < 1000000000) return `${conv(Math.floor(x / 1000000))} Juta${x % 1000000 ? ' ' + conv(x % 1000000) : ''}`;
        return `${conv(Math.floor(x / 1000000000))} Miliar${x % 1000000000 ? ' ' + conv(x % 1000000000) : ''}`;
      };
      if (!n || n <= 0) return 'Nol Rupiah';
      return `${conv(Math.round(n)).replace(/\s+/g, ' ').trim()} Rupiah`;
    };
    const netSalaryTerbilang = toTerbilangPrint(netSalary);

    // Read Logo as base64 for instant offline rendering
    let logoDataUrl = '';
    const logoFile = path.join(__dirname, 'assets/logo.png');
    if (fs.existsSync(logoFile)) {
      const buf = fs.readFileSync(logoFile);
      logoDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
    }

    const html = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <title>Slip Gaji - ${row.employee_name} (${row.period_label || 'September 2026'})</title>
  <style>
    @page {
      size: A4 portrait;
      margin: 15mm 20mm;
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      font-family: Arial, "Helvetica Neue", Helvetica, sans-serif;
      color: #000;
    }
    body {
      background: #f1f5f9;
      padding: 24px 16px;
    }
    .print-actions {
      max-width: 820px;
      margin: 0 auto 16px auto;
      display: flex;
      justify-content: flex-end;
      gap: 12px;
    }
    .btn-print {
      background: #059669;
      color: #fff;
      border: none;
      padding: 8px 18px;
      font-size: 13px;
      font-weight: 700;
      border-radius: 6px;
      cursor: pointer;
    }
    .slip-wrapper {
      max-width: 820px;
      margin: 0 auto;
      background: #fff;
      padding: 28px;
      box-shadow: 0 4px 16px rgba(0,0,0,0.08);
    }
    
    /* 1. Header Box */
    .header-box {
      border: 2px solid #000;
      margin-bottom: 8px;
    }
    .header-top {
      display: flex;
      border-bottom: 2px solid #000;
    }
    .header-company {
      flex: 1.1;
      display: flex;
      align-items: center;
      padding: 8px 14px;
      border-right: 2px solid #000;
      gap: 12px;
    }
    .company-logo {
      width: 48px;
      height: 48px;
      object-fit: contain;
    }
    .company-name {
      text-align: center;
      flex: 1;
      line-height: 1.25;
    }
    .company-name-underline {
      font-size: 17px;
      font-weight: 800;
      text-decoration: underline;
      text-underline-offset: 3px;
      letter-spacing: 0.5px;
    }
    .company-name-bold {
      font-size: 17px;
      font-weight: 800;
      letter-spacing: 1px;
    }
    .header-title {
      flex: 1.2;
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
      padding: 8px 14px;
      text-align: center;
    }
    .slip-main-title {
      font-size: 17px;
      font-weight: 800;
      letter-spacing: 0.5px;
    }
    .slip-period {
      font-size: 14px;
      font-weight: 700;
      margin-top: 6px;
    }
    .header-meta {
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      padding: 8px 14px;
      font-size: 13px;
      line-height: 1.6;
    }
    .meta-col-left {
      display: flex;
      flex-direction: column;
    }
    .meta-item {
      display: flex;
    }
    .meta-lbl {
      width: 60px;
      font-weight: 700;
    }
    .meta-sep {
      width: 14px;
      font-weight: 700;
    }
    .meta-val {
      font-weight: 700;
    }
    .meta-col-right {
      display: flex;
      align-items: flex-end;
      font-size: 12px;
      font-weight: 600;
    }

    /* 2. Columns: PENDAPATAN & POTONGAN */
    .columns-row {
      display: flex;
      gap: 10px;
      align-items: stretch;
    }
    .col-box {
      flex: 1;
      border: 2px solid #000;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }
    .col-header {
      text-align: center;
      font-size: 13.5px;
      font-weight: 800;
      padding: 6px 8px;
      border-bottom: 2px solid #000;
      letter-spacing: 0.5px;
    }
    .col-body {
      padding: 8px 10px;
      flex: 1;
      min-height: 100px;
    }
    .col-row {
      display: flex;
      justify-content: space-between;
      font-size: 13px;
      line-height: 1.75;
    }
    .col-label {
      flex: 1;
    }
    .col-sep {
      width: 14px;
      text-align: center;
    }
    .col-val {
      min-width: 110px;
      text-align: right;
      font-weight: 600;
    }
    .col-footer {
      border-top: 2px solid #000;
      padding: 6px 10px;
      display: flex;
      justify-content: space-between;
      font-size: 13px;
      font-weight: 800;
    }
    .footer-label {
      flex: 1;
    }
    .footer-sep {
      width: 14px;
      text-align: center;
    }
    .footer-val {
      min-width: 110px;
      text-align: right;
    }

    /* 3. Bottom: Jumlah Gaji */
    .total-thp-wrapper {
      display: flex;
      justify-content: flex-end;
      margin-top: 8px;
    }
    .total-thp-box {
      width: calc(50% - 5px);
      border: 2px solid #000;
      padding: 6px 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 14px;
      font-weight: 800;
    }
    .thp-label {
      font-weight: 800;
    }
    .thp-sep {
      width: 14px;
      text-align: center;
      font-weight: 800;
    }
    .thp-val {
      min-width: 120px;
      text-align: right;
      font-weight: 900;
      font-size: 15px;
    }

    @media print {
      body {
        background: #fff;
        padding: 0;
      }
      .print-actions {
        display: none !important;
      }
      .slip-wrapper {
        box-shadow: none;
        padding: 0;
        max-width: 100%;
      }
    }
  </style>
</head>
<body>
  <div class="print-actions">
    <button class="btn-print" onclick="window.print()">🖨️ Cetak / Simpan PDF</button>
  </div>

  <div class="slip-wrapper" style="position:relative; overflow:hidden;">
    ${logoDataUrl ? `<div style="position:absolute; inset:0; display:flex; align-items:center; justify-content:center; pointer-events:none; z-index:0;"><img src="${logoDataUrl}" alt="" style="width:240px; height:240px; object-fit:contain; opacity:0.08;"></div>` : ''}
    <div style="position:relative; z-index:1;">
    <!-- Header Box -->
    <div class="header-box">
      <div class="header-top">
        <div class="header-company">
          ${logoDataUrl ? `<img src="${logoDataUrl}" class="company-logo" alt="Logo FRP">` : ''}
          <div class="company-name">
            <div class="company-name-underline" style="white-space:nowrap;">PT. FAWWAZ RESKI PERWIRA</div>
          </div>
        </div>
        <div class="header-title">
          <div class="slip-main-title">SLIP GAJI KARYAWAN</div>
          <div class="slip-period">PERIODE : ${String(row.period_label || 'September 2026').toUpperCase()}</div>
        </div>
      </div>
      <div class="header-meta">
        <div class="meta-col-left">
          <div class="meta-item">
            <span class="meta-lbl">NAMA</span>
            <span class="meta-sep">:</span>
            <span class="meta-val">${row.employee_name || '-'}</span>
          </div>
          <div class="meta-item">
            <span class="meta-lbl">ID</span>
            <span class="meta-sep">:</span>
            <span class="meta-val">${row.employee_nip || '-'}</span>
          </div>
        </div>
        <div class="meta-col-right">
          <span>Dicetak Tanggal : &nbsp;${printedDateStr}</span>
        </div>
      </div>
    </div>

    <!-- 2 Columns Box -->
    <div class="columns-row">
      <!-- PENDAPATAN -->
      <div class="col-box">
        <div class="col-header">PENDAPATAN :</div>
        <div class="col-body">
          <div class="col-row">
            <span class="col-label">Upah</span>
            <span class="col-sep">:</span>
            <span class="col-val">Rp ${fmt(upah)}</span>
          </div>
          <div class="col-row">
            <span class="col-label">Lembur</span>
            <span class="col-sep">:</span>
            <span class="col-val">${lembur > 0 ? 'Rp ' + fmt(lembur) : ''}</span>
          </div>
          <div class="col-row">
            <span class="col-label">${pesangonLabel}</span>
            <span class="col-sep">:</span>
            <span class="col-val">${pesangonAmount > 0 ? 'Rp ' + fmt(pesangonAmount) : ''}</span>
          </div>
        </div>
        <div class="col-footer">
          <span class="footer-label">Total Pendapatan</span>
          <span class="footer-sep">:</span>
          <span class="footer-val">Rp ${fmt(grossEarnings)}</span>
        </div>
      </div>

      <!-- POTONGAN -->
      <div class="col-box">
        <div class="col-header">POTONGAN :</div>
        <div class="col-body">
          <div class="col-row">
            <span class="col-label">BPJS Ketenagakerjaan 3%</span>
            <span class="col-sep">:</span>
            <span class="col-val">Rp ${fmt(bpjsTk)}</span>
          </div>
          <div class="col-row">
            <span class="col-label">BPJS Kesehatan 1%</span>
            <span class="col-sep">:</span>
            <span class="col-val">Rp ${fmt(bpjsKes)}</span>
          </div>
          ${bpjsKesKeluarga > 0 ? `<div class="col-row">
            <span class="col-label">BPJS Kesehatan Keluarga</span>
            <span class="col-sep">:</span>
            <span class="col-val">Rp ${fmt(bpjsKesKeluarga)}</span>
          </div>` : ''}
          ${alpaAmount > 0 ? `<div class="col-row">
            <span class="col-label">Mangkir${alpaDays > 0 ? ` (${alpaDays} Hari)` : ''}</span>
            <span class="col-sep">:</span>
            <span class="col-val">Rp ${fmt(alpaAmount)}</span>
          </div>` : ''}
          ${arrearsAbsenceDeduction > 0 ? `<div class="col-row">
            <span class="col-label">Mangkir${Number(row.arrears_absence_days || 0) > 0 ? ` (${row.arrears_absence_days} Hari)` : ''}</span>
            <span class="col-sep">:</span>
            <span class="col-val">Rp ${fmt(arrearsAbsenceDeduction)}</span>
          </div>` : ''}
          ${panjarAmount > 0 ? `<div class="col-row">
            <span class="col-label">Panjar</span>
            <span class="col-sep">:</span>
            <span class="col-val">Rp ${fmt(panjarAmount)}</span>
          </div>` : ''}
        </div>
        <div class="col-footer">
          <span class="footer-label">Total Potongan</span>
          <span class="footer-sep">:</span>
          <span class="footer-val">Rp ${fmt(totalDeductions)}</span>
        </div>
      </div>
    </div>

    <!-- Jumlah Gaji & Terbilang Box -->
    <div class="total-thp-wrapper" style="display:flex; justify-content:space-between; align-items:stretch; gap:10px;">
      <div style="flex:1; border:2px solid #000; padding:6px 10px; display:flex; flex-direction:column; justify-content:center; background:rgba(255,255,255,0.85);">
        <span style="font-size:10px; font-weight:800; text-transform:uppercase; color:#475569;">Terbilang :</span>
        <span style="font-size:12px; font-weight:600; font-style:italic; margin-top:2px;">${netSalaryTerbilang}</span>
      </div>
      <div class="total-thp-box" style="flex:1; width:auto;">
        <span class="thp-label">Jumlah Gaji</span>
        <span class="thp-sep">:</span>
        <span class="thp-val">Rp ${fmt(netSalary)}</span>
      </div>
    </div>
    <div style="margin-top:12px; display:flex; justify-content:flex-end; padding:6px 14px 4px 14px;">
      <div style="text-align:center; min-width:230px;">
        <div style="font-size:12px; font-weight:800;">PT. FAWWAZ RESKI PERWIRA</div>
        <div style="height:64px;"></div>
        <div style="font-size:12.5px; font-weight:900; text-decoration:underline; text-underline-offset:3px;">Alam AS Simpuang Ago, S.Sos</div>
      </div>
    </div>
    <div style="margin-top:8px; border-top:1px dashed #94a3b8; padding-top:6px; font-size:10.5px; font-style:italic; color:#475569; line-height:1.45;">
      Catatan: Untuk salinan fisik (printout) slip gaji resmi yang telah dilengkapi tanda tangan dan stempel perusahaan, silakan berkoordinasi secara langsung dengan Staf Administrasi (Admin Staff).
    </div>
    </div>
  </div>

  <script>
    window.onload = function() {
      if (window.location.search.includes('autoprint=1')) {
        setTimeout(function() { window.print(); }, 400);
      }
    };
  </script>
</body>
</html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) {
    console.error('Print slip error:', err);
    res.status(500).send('<h3>Gagal membuat slip gaji: ' + err.message + '</h3>');
  }
});

// ─── 11. BIOMETRIC FACE STATUS & HANDOFF ────────────────────────────────

app.get('/api/biometrics/status/:userId', async (req, res) => {
  const { userId } = req.params;
  try {
    const result = await pool.query(
      'SELECT id, nip, full_name, is_face_enrolled, face_enrolled_photo, face_enrolled_at FROM hrm_profiles WHERE id::text = $1 OR nip = $1 OR LOWER(email) = LOWER($1) LIMIT 1',
      [userId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan' });
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 14. ENTERPRISE NOTIFICATION SYSTEM (POSTGRESQL MULTI-ROLE & PUSH SYNC) ──

app.get('/api/notifications', async (req, res) => {
  const { userId, role } = req.query;
  try {
    let query;
    let params = [];
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let validUserId = null;

    if (userId && uuidRegex.test(userId)) {
      validUserId = userId;
    } else if (userId) {
      const uRes = await pool.query(
        'SELECT id FROM hrm_profiles WHERE nip = $1 OR LOWER(email) = LOWER($1) LIMIT 1',
        [userId]
      );
      if (uRes.rows.length > 0) validUserId = uRes.rows[0].id;
    }

    const cleanRole = (role || '').toLowerCase().replace(/[\s_-]/g, '');

    if (validUserId && cleanRole) {
      query = `
        SELECT * FROM hrm_notifications
        WHERE user_id = $1
           OR recipient_role = $2
           OR recipient_role = 'all'
           OR ($2 IN ('admin', 'hrd') AND recipient_role IN ('admin', 'hrd', 'all_admin'))
           OR ($2 = 'superadmin' AND recipient_role IN ('superadmin', 'admin', 'hrd', 'all_admin', 'pimpinan'))
           OR ($2 = 'pimpinan' AND recipient_role IN ('pimpinan', 'all_pimpinan', 'all_admin'))
        ORDER BY created_at DESC
        LIMIT 60;
      `;
      params = [validUserId, cleanRole];
    } else if (validUserId) {
      query = `
        SELECT * FROM hrm_notifications
        WHERE user_id = $1 OR recipient_role = 'all'
        ORDER BY created_at DESC
        LIMIT 60;
      `;
      params = [validUserId];
    } else if (cleanRole) {
      query = `
        SELECT * FROM hrm_notifications
        WHERE recipient_role = $1
           OR recipient_role = 'all'
           OR ($1 IN ('admin', 'hrd') AND recipient_role IN ('admin', 'hrd', 'all_admin'))
           OR ($1 = 'superadmin' AND recipient_role IN ('superadmin', 'admin', 'hrd', 'all_admin', 'pimpinan'))
           OR ($1 = 'pimpinan' AND recipient_role IN ('pimpinan', 'all_pimpinan', 'all_admin'))
        ORDER BY created_at DESC
        LIMIT 60;
      `;
      params = [cleanRole];
    } else {
      query = `SELECT * FROM hrm_notifications ORDER BY created_at DESC LIMIT 60;`;
    }

    const result = await pool.query(query, params);

    // Deduplikasi notifikasi agar 1 pengajuan (misal cuti 3 hari) hanya tampil sebagai 1 notifikasi di sisi penerima
    const seenKeys = new Set();
    const dedupedRows = [];
    for (const row of result.rows) {
      let meta = row.metadata;
      if (typeof meta === 'string') {
        try { meta = JSON.parse(meta); } catch (_) { meta = null; }
      }
      const dedupKey = meta && meta.leaveId
        ? `leave:${meta.leaveId}`
        : meta && meta.overtimeId
        ? `ot:${meta.overtimeId}`
        : `${row.type || ''}|${row.title || ''}|${row.message || ''}`;
      if (!seenKeys.has(dedupKey)) {
        seenKeys.add(dedupKey);
        dedupedRows.push(row);
      }
    }

    res.json({ success: true, data: dedupedRows });
  } catch (err) {
    console.error('Fetch notifications error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/notifications/:id/read', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query(
      'UPDATE hrm_notifications SET is_read = true WHERE id::text = $1 RETURNING *',
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Notifikasi tidak ditemukan' });
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error('Mark notification read error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/notifications/read-all', async (req, res) => {
  const { userId, role } = req.body;
  try {
    const cleanRole = (role || '').toLowerCase().replace(/[\s_-]/g, '');
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let validUserId = null;

    if (userId && uuidRegex.test(userId)) {
      validUserId = userId;
    } else if (userId) {
      const uRes = await pool.query(
        'SELECT id FROM hrm_profiles WHERE nip = $1 OR LOWER(email) = LOWER($1) LIMIT 1',
        [userId]
      );
      if (uRes.rows.length > 0) validUserId = uRes.rows[0].id;
    }

    if (validUserId && cleanRole) {
      await pool.query(`
        UPDATE hrm_notifications
        SET is_read = true
        WHERE user_id = $1
           OR recipient_role = $2
           OR recipient_role = 'all'
           OR ($2 IN ('admin', 'hrd') AND recipient_role IN ('admin', 'hrd', 'all_admin'))
           OR ($2 = 'superadmin' AND recipient_role IN ('superadmin', 'admin', 'hrd', 'all_admin', 'pimpinan'))
           OR ($2 = 'pimpinan' AND recipient_role IN ('pimpinan', 'all_pimpinan', 'all_admin'));
      `, [validUserId, cleanRole]);
    } else if (validUserId) {
      await pool.query('UPDATE hrm_notifications SET is_read = true WHERE user_id = $1', [validUserId]);
    } else if (cleanRole) {
      await pool.query(`
        UPDATE hrm_notifications
        SET is_read = true
        WHERE recipient_role = $1
           OR recipient_role = 'all'
           OR ($1 IN ('admin', 'hrd') AND recipient_role IN ('admin', 'hrd', 'all_admin'))
           OR ($1 = 'superadmin' AND recipient_role IN ('superadmin', 'admin', 'hrd', 'all_admin', 'pimpinan'))
           OR ($1 = 'pimpinan' AND recipient_role IN ('pimpinan', 'all_pimpinan', 'all_admin'));
      `, [cleanRole]);
    } else {
      await pool.query('UPDATE hrm_notifications SET is_read = true');
    }

    res.json({ success: true, message: 'Semua notifikasi berhasil ditandai sudah dibaca' });
  } catch (err) {
    console.error('Mark all read error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/notifications', async (req, res) => {
  const { userId, title, message, type, link, recipientRole, metadata } = req.body;
  try {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let validUserId = null;

    if (userId && uuidRegex.test(userId)) {
      validUserId = userId;
    } else if (userId && userId !== 'all' && userId !== 'all_admin') {
      const uRes = await pool.query(
        'SELECT id FROM hrm_profiles WHERE nip = $1 OR LOWER(email) = LOWER($1) LIMIT 1',
        [userId]
      );
      if (uRes.rows.length > 0) validUserId = uRes.rows[0].id;
    }

    const query = `
      INSERT INTO hrm_notifications (
        user_id, title, message, type, link, recipient_role, metadata, is_read, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, false, NOW())
      RETURNING *;
    `;
    const result = await pool.query(query, [
      validUserId,
      title || 'Pemberitahuan Sistem',
      message || '',
      type || 'info',
      link || null,
      recipientRole || null,
      JSON.stringify(metadata || {}),
    ]);
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error('Create notification error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── ANALYTICS ENDPOINTS (Pimpinan / Keuangan / Superadmin / Korlap) ────────

// GET /api/analytics/summary — KPI cards + weekly chart data + division breakdown
app.get('/api/analytics/summary', async (req, res) => {
  try {
    const now = new Date();
    const monthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    const today = now.toISOString().split('T')[0];

    // KPI aggregations (parallel)
    const [empRes, hadirRes, pendingRes, avgRes, weeklyRes, divisionRes, submissionsRes] = await Promise.all([
      // Total active employees
      pool.query(`SELECT COUNT(*) as total FROM hrm_profiles WHERE is_active = true`),
      // Hadir today (biometric verified)
      pool.query(`SELECT COUNT(DISTINCT user_id) as total FROM hrm_attendances WHERE attendance_date = $1 AND status IN ('hadir','terlambat')`, [today]),
      // Pending approvals (cuti + lembur)
      pool.query(`
        SELECT
          (SELECT COUNT(*) FROM hrm_leave_requests WHERE status = 'pending') +
          (SELECT COUNT(*) FROM hrm_overtime_records WHERE status = 'pending') as total
      `),
      // Average monthly attendance %
      pool.query(`
        SELECT ROUND(
          COALESCE(
            (COUNT(DISTINCT a.user_id) FILTER (WHERE a.attendance_date >= $1)::float /
            NULLIF((SELECT COUNT(*) FROM hrm_profiles WHERE is_active = true), 0)) * 100, 0
          )::numeric, 1
        ) as avg_pct
        FROM hrm_attendances a
        WHERE a.attendance_date >= $1
      `, [monthStart]),
      // Weekly attendance (last 7 days, Sun=0 → Mon last week start)
      pool.query(`
        SELECT
          EXTRACT(DOW FROM attendance_date)::int as dow,
          attendance_date,
          COUNT(DISTINCT user_id) as hadir
        FROM hrm_attendances
        WHERE attendance_date >= ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date - INTERVAL '6 days')
        GROUP BY attendance_date, EXTRACT(DOW FROM attendance_date)
        ORDER BY attendance_date
      `),
      // Division breakdown
      pool.query(`
        SELECT d.name, COUNT(p.id) as count
        FROM hrm_profiles p
        LEFT JOIN hrm_divisions d ON p.division_id = d.id
        WHERE p.is_active = true
        GROUP BY d.name
        ORDER BY count DESC
        LIMIT 8
      `),
      // Submissions status count (this month)
      pool.query(`
        SELECT
          SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) as approved,
          SUM(CASE WHEN status = 'pending'  THEN 1 ELSE 0 END) as pending,
          SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) as rejected
        FROM (
          SELECT status FROM hrm_leave_requests WHERE created_at >= $1
          UNION ALL
          SELECT status FROM hrm_overtime_records WHERE created_at >= $1
        ) combined
      `, [monthStart]),
    ]);

    // Build weekly array [Mon..Sun] — last 7 days
    const weeklyMap = {};
    weeklyRes.rows.forEach(r => { weeklyMap[r.attendance_date] = parseInt(r.hadir, 10); });
    const weeklyAttendance = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const key = d.toISOString().split('T')[0];
      weeklyAttendance.push(weeklyMap[key] || 0);
    }

    const sub = submissionsRes.rows[0] || {};

    res.json({
      success: true,
      data: {
        totalEmployees:       parseInt(empRes.rows[0]?.total || 0, 10),
        hadirToday:           parseInt(hadirRes.rows[0]?.total || 0, 10),
        pendingApprovals:     parseInt(pendingRes.rows[0]?.total || 0, 10),
        avgAttendancePct:     parseFloat(avgRes.rows[0]?.avg_pct || 0),
        weeklyAttendance,
        divisionBreakdown:    divisionRes.rows.map(r => ({ name: r.name || 'Umum', count: parseInt(r.count, 10) })),
        approvedSubmissions:  parseInt(sub.approved || 0, 10),
        pendingSubmissions:   parseInt(sub.pending  || 0, 10),
        rejectedSubmissions:  parseInt(sub.rejected || 0, 10),
      },
    });
  } catch (err) {
    console.error('[Analytics Summary] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/superadmin/live-overview — Command Center Real-Time 83 Personil (47 Shipment, 33 Rumah Tangga, 3 Karyawan Tetap)
// Menyediakan agregasi live hari ini + total bulan berjalan + breakdown per Shift (Shift I, II, III, Day Shift) + tren harian 1..31 + drill-down detail
app.get('/api/superadmin/live-overview', async (req, res) => {
  try {
    const nowWitaDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Makassar' }); // YYYY-MM-DD
    const nowWitaTime = new Date().toLocaleTimeString('en-GB', {
      timeZone: 'Asia/Makassar',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });

    const requestedMonth = typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month)
      ? req.query.month
      : nowWitaDate.slice(0, 7);
    const [mYear, mMonth] = requestedMonth.split('-').map(Number);
    const daysInMonth = new Date(mYear, mMonth, 0).getDate();
    const monthStart = `${requestedMonth}-01`;
    const monthEnd = `${requestedMonth}-${String(daysInMonth).padStart(2, '0')}`;

    let targetDate = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
      ? req.query.date
      : (requestedMonth === nowWitaDate.slice(0, 7) ? nowWitaDate : monthEnd);
    if (!targetDate.startsWith(requestedMonth)) {
      targetDate = requestedMonth === nowWitaDate.slice(0, 7) ? nowWitaDate : monthEnd;
    }

    const groupFilterRaw = typeof req.query.group === 'string' ? req.query.group.toUpperCase().trim() : 'ALL';
    const validGroupFilters = ['ALL', 'SHIPMENT', 'RUMAH TANGGA', 'KARYAWAN TETAP'];
    const groupFilter = validGroupFilters.includes(groupFilterRaw) ? groupFilterRaw : 'ALL';

    // 1. Query paralel PostgreSQL untuk tepat 83 personil resmi + seluruh data bulan berjalan
    const [profilesRes, attsRes, schedsRes, leavesRes, otsRes, pendingRes] = await Promise.all([
      pool.query(`
        SELECT p.id, p.full_name, p.nip, p.email, p.operational_group,
               CASE WHEN (p.avatar_url IS NOT NULL OR p.face_photo_url IS NOT NULL) THEN '/api/users/' || p.id || '/avatar' ELSE NULL END as avatar_url,
               p.custom_start_time, p.custom_end_time,
               (p.face_descriptor IS NOT NULL) as has_face_desc,
               (p.face_enrolled_photo IS NOT NULL) as has_face_photo,
               d.name as division_name,
               s.code as shift_code, s.name as shift_name, s.start_time::text as shift_start, s.end_time::text as shift_end
        FROM hrm_profiles p
        LEFT JOIN hrm_divisions d ON p.division_id = d.id
        LEFT JOIN hrm_shifts s ON p.shift_id = s.id
        WHERE UPPER(REPLACE(REPLACE(COALESCE(p.nip, ''), ' ', ''), '.', '')) LIKE 'FR%'
          AND COALESCE(p.is_active, true) = true
        ORDER BY p.nip ASC
      `),
      pool.query(`
        SELECT user_id, attendance_date::text as att_date, status, clock_in::text as clock_in, clock_out::text as clock_out,
               COALESCE(late_minutes, 0) as late_minutes, shift_name
        FROM hrm_attendances
        WHERE attendance_date >= $1::date AND attendance_date <= $2::date
          AND COALESCE(is_simulation, false) = false
        ORDER BY attendance_date ASC, created_at ASC
      `, [monthStart, monthEnd]),
      pool.query(`
        SELECT user_id, schedule_date::text as sched_date, shift_code, shift_name,
               start_time::text as start_time, end_time::text as end_time, COALESCE(is_off, false) as is_off
        FROM hrm_employee_schedules
        WHERE schedule_date >= $1::date AND schedule_date <= $2::date
      `, [monthStart, monthEnd]),
      pool.query(`
        SELECT user_id, leave_type, start_date::text as start_date, end_date::text as end_date, status, reason
        FROM hrm_leave_requests
        WHERE status = 'approved'
          AND start_date <= $2::date AND end_date >= $1::date
      `, [monthStart, monthEnd]),
      pool.query(`
        SELECT id, user_id, date::text as ot_date, start_time::text as start_time, end_time::text as end_time,
               COALESCE(approved_hours, duration_hours, 0) as hours, source, task_description
        FROM hrm_overtime_records
        WHERE status = 'approved'
          AND date >= $1::date AND date <= $2::date
        ORDER BY date ASC, start_time ASC
      `, [monthStart, monthEnd]),
      pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM hrm_leave_requests WHERE status = 'pending') as pending_leaves,
          (SELECT COUNT(*)::int FROM hrm_overtime_records WHERE status = 'pending') as pending_overtimes
      `),
    ]);

    // Normalisasi grup 83 personil resmi
    const normalizeEmpGroup = (p) => {
      if (isLeadershipSpecialFieldOfficer(p)) return 'KARYAWAN TETAP';
      const og = (p.operational_group || '').toUpperCase().trim();
      if (og === 'KARYAWAN TETAP') return 'KARYAWAN TETAP';
      if (og === 'RUMAH TANGGA') return 'RUMAH TANGGA';
      if (og === 'SHIPMENT') return 'SHIPMENT';
      const num = parseInt((p.nip || '').replace(/[^0-9]/g, ''), 10);
      if (num >= 7001 && num <= 7033) return 'RUMAH TANGGA';
      return 'SHIPMENT';
    };

    const allOfficials = profilesRes.rows.map((p) => ({
      ...p,
      group: normalizeEmpGroup(p),
      isPermanent: isLeadershipSpecialFieldOfficer(p),
    }));

    const headcount = {
      total: allOfficials.length,
      shipment: allOfficials.filter((p) => p.group === 'SHIPMENT').length,
      rumahTangga: allOfficials.filter((p) => p.group === 'RUMAH TANGGA').length,
      karyawanTetap: allOfficials.filter((p) => p.group === 'KARYAWAN TETAP').length,
    };

    // Helper klasifikasi 4 bucket shift resmi (SHIFT_I, SHIFT_II, SHIFT_III, DAY_SHIFT)
    const classifyShiftBucket = (code, name, startStr, endStr, group) => {
      const c = String(code || '').toUpperCase().trim();
      const n = String(name || '').toUpperCase().trim();
      const s = String(startStr || '').substring(0, 5);
      const e = String(endStr || '').substring(0, 5);

      if (c === 'M' || c.includes('SHF-III') || c.includes('MALAM') || n.includes('SHIFT III') || n.includes('SHIFT 3') || n.includes('MALAM') || s === '22:30') {
        return 'SHIFT_III';
      }
      if (c === 'S' || c.includes('SHF-II') || c.includes('SIANG') || c.includes('SORE') || n.includes('SHIFT II') || n.includes('SHIFT 2') || s === '15:30') {
        return 'SHIFT_II';
      }
      if (c === 'P' || c.includes('SHF-I') || c.includes('PAGI') || n.includes('SHIFT I ') || n.includes('SHIFT I(') || n === 'SHIFT I' || n.includes('SHIFT 1') || (s === '07:30' && e === '15:30')) {
        return 'SHIFT_I';
      }
      if (c.includes('DAY') || c.includes('FIELD') || c.includes('EXEC') || n.includes('DAY') || n.includes('PIMPINAN') || n.includes('REGULER') || s === '08:00' || (s === '07:30' && e === '16:30')) {
        return 'DAY_SHIFT';
      }
      if (group === 'KARYAWAN TETAP' || group === 'RUMAH TANGGA') return 'DAY_SHIFT';
      return 'DAY_SHIFT';
    };

    const classifyOvertimeShiftBucket = (otStart, otEnd, baseShiftBucket) => {
      const s = String(otStart || '').substring(0, 5);
      const e = String(otEnd || '').substring(0, 5);
      const [sH] = s.split(':').map(Number);
      const [eH] = e.split(':').map(Number);
      if (Number.isFinite(sH)) {
        if (sH >= 20 || (Number.isFinite(eH) && eH < sH && eH <= 9)) return 'SHIFT_III';
        if (sH >= 15 && sH < 20) {
          // Jika karyawan Day Shift lembur harian singkat (16:30 - 19:30 / 20:30), bisa ikut DAY_SHIFT bila <= 4 jam, selain itu SHIFT_II
          if (baseShiftBucket === 'DAY_SHIFT' && s >= '16:30' && Number.isFinite(eH) && eH <= 20) return 'DAY_SHIFT';
          return 'SHIFT_II';
        }
        if (sH >= 5 && sH < 12) return baseShiftBucket === 'DAY_SHIFT' && e >= '16:00' ? 'DAY_SHIFT' : 'SHIFT_I';
      }
      return baseShiftBucket || 'DAY_SHIFT';
    };

    // Indexing maps untuk lookup O(1)
    const officialIdSet = new Set(allOfficials.map((p) => p.id));
    const usersWithAttendanceInMonth = new Set();
    const attByUserDate = new Map();
    for (const a of attsRes.rows) {
      if (!officialIdSet.has(a.user_id)) continue;
      if (a.status === 'hadir' || a.status === 'terlambat') {
        usersWithAttendanceInMonth.add(a.user_id);
      }
      const key = `${a.user_id}|${String(a.att_date).substring(0, 10)}`;
      const existing = attByUserDate.get(key);
      if (!existing || ((a.status === 'hadir' || a.status === 'terlambat') && existing.status !== 'hadir' && existing.status !== 'terlambat')) {
        attByUserDate.set(key, a);
      }
    }

    const schedByUserDate = new Map();
    for (const s of schedsRes.rows) {
      if (!officialIdSet.has(s.user_id)) continue;
      schedByUserDate.set(`${s.user_id}|${String(s.sched_date).substring(0, 10)}`, s);
    }

    const leaveByUserDate = new Map();
    for (const l of leavesRes.rows) {
      if (!officialIdSet.has(l.user_id)) continue;
      const sD = String(l.start_date).substring(0, 10);
      const eD = String(l.end_date || l.start_date).substring(0, 10);
      const startObj = new Date(`${sD}T00:00:00Z`);
      const endObj = new Date(`${eD}T00:00:00Z`);
      for (let d = new Date(startObj); d <= endObj; d.setUTCDate(d.getUTCDate() + 1)) {
        const dStr = d.toISOString().split('T')[0];
        if (dStr >= monthStart && dStr <= monthEnd) {
          leaveByUserDate.set(`${l.user_id}|${dStr}`, l);
        }
      }
    }

    // Anti-Duplikasi SPKL (Aturan 12) + Blokir Karyawan Tetap (Aturan 11)
    const otByUserDate = new Map();
    for (const o of otsRes.rows) {
      if (!officialIdSet.has(o.user_id)) continue;
      const emp = allOfficials.find((p) => p.id === o.user_id);
      if (!emp || emp.isPermanent) continue; // Aturan 11: Karyawan Tetap Rp 0 / 0 Jam
      const dStr = String(o.ot_date).substring(0, 10);
      const key = `${o.user_id}|${dStr}`;
      const list = otByUserDate.get(key) || [];
      const oS = String(o.start_time || '').substring(0, 5);
      const oE = String(o.end_time || '').substring(0, 5);
      const dupIdx = list.findIndex((ex) => {
        const eS = String(ex.start_time || '').substring(0, 5);
        const eE = String(ex.end_time || '').substring(0, 5);
        return (oS && eS && oS === eS && oE === eE) || (o.source === 'shift_relief' && ex.source !== 'shift_relief') || (ex.source === 'shift_relief' && o.source !== 'shift_relief');
      });
      if (dupIdx >= 0) {
        if (o.source === 'shift_relief') list[dupIdx] = o;
      } else {
        list.push(o);
      }
      otByUserDate.set(key, list);
    }

    const createEmptyShiftMap = () => ({
      SHIFT_I: { key: 'SHIFT_I', label: 'Shift I', range: '07:30 – 15:30', total: 0, hadir: 0, tepatWaktu: 0, terlambat: 0, off: 0, cuti: 0, izin: 0, sakit: 0, mangkir: 0, belumAbsen: 0, belumTerdaftar: 0, lemburOrang: 0, lemburJam: 0 },
      SHIFT_II: { key: 'SHIFT_II', label: 'Shift II', range: '15:30 – 22:30', total: 0, hadir: 0, tepatWaktu: 0, terlambat: 0, off: 0, cuti: 0, izin: 0, sakit: 0, mangkir: 0, belumAbsen: 0, belumTerdaftar: 0, lemburOrang: 0, lemburJam: 0 },
      SHIFT_III: { key: 'SHIFT_III', label: 'Shift III', range: '22:30 – 07:30', total: 0, hadir: 0, tepatWaktu: 0, terlambat: 0, off: 0, cuti: 0, izin: 0, sakit: 0, mangkir: 0, belumAbsen: 0, belumTerdaftar: 0, lemburOrang: 0, lemburJam: 0 },
      DAY_SHIFT: { key: 'DAY_SHIFT', label: 'Day Shift', range: '07:30 – 16:30', total: 0, hadir: 0, tepatWaktu: 0, terlambat: 0, off: 0, cuti: 0, izin: 0, sakit: 0, mangkir: 0, belumAbsen: 0, belumTerdaftar: 0, lemburOrang: 0, lemburJam: 0 },
      OFF_ROSTER: { key: 'OFF_ROSTER', label: 'OFF Roster', range: 'Libur Rotasi', total: 0, hadir: 0, tepatWaktu: 0, terlambat: 0, off: 0, cuti: 0, izin: 0, sakit: 0, mangkir: 0, belumAbsen: 0, belumTerdaftar: 0, lemburOrang: 0, lemburJam: 0 },
    });

    const createGroupAccumulator = (name, total) => ({
      group: name,
      total,
      today: { hadir: 0, tepatWaktu: 0, terlambat: 0, off: 0, cuti: 0, izin: 0, sakit: 0, mangkir: 0, belumAbsen: 0, belumTerdaftar: 0, lemburOrang: 0, lemburJam: 0 },
      month: { hadir: 0, tepatWaktu: 0, terlambat: 0, off: 0, cuti: 0, izin: 0, sakit: 0, mangkir: 0, belumTerdaftar: 0, lemburSpkl: 0, lemburJam: 0 },
    });

    const groupStats = {
      SHIPMENT: createGroupAccumulator('SHIPMENT', headcount.shipment),
      'RUMAH TANGGA': createGroupAccumulator('RUMAH TANGGA', headcount.rumahTangga),
      'KARYAWAN TETAP': createGroupAccumulator('KARYAWAN TETAP', headcount.karyawanTetap),
    };

    const filteredOfficials = groupFilter === 'ALL'
      ? allOfficials
      : allOfficials.filter((p) => p.group === groupFilter);

    const todaySummary = {
      hadir: 0, tepatWaktu: 0, terlambat: 0, off: 0, cuti: 0, izin: 0, sakit: 0, mangkir: 0, belumAbsen: 0, belumTerdaftar: 0,
      lemburOrang: 0, lemburJam: 0,
      lemburKerjaOrang: 0, lemburKerjaJam: 0,
      lemburOffOrang: 0, lemburOffJam: 0,
      shifts: createEmptyShiftMap(),
    };
    const monthSummary = {
      daysElapsed: 0,
      totalDaysInMonth: daysInMonth,
      hadir: 0, tepatWaktu: 0, terlambat: 0, off: 0, cuti: 0, izin: 0, sakit: 0, mangkir: 0, belumTerdaftar: 0,
      lemburSpkl: 0, lemburOrangUnik: 0, lemburJam: 0,
      lemburKerjaSpkl: 0, lemburKerjaJam: 0,
      lemburOffSpkl: 0, lemburOffJam: 0,
      shifts: createEmptyShiftMap(),
    };
    const monthUniqueOvertimeUsers = new Set();
    const dailySeries = [];
    const todayDetails = [];

    // Iterasi seluruh tanggal 1..daysInMonth untuk agregasi akurat
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${requestedMonth}-${String(day).padStart(2, '0')}`;
      const isFuture = dateStr > nowWitaDate;
      const isToday = dateStr === nowWitaDate;
      const isTargetDay = dateStr === targetDate;
      const dow = new Date(`${dateStr}T00:00:00Z`).getUTCDay(); // 0=Min, 6=Sab

      const dayRow = {
        date: dateStr,
        day,
        label: String(day),
        hadir: 0,
        tepatWaktu: 0,
        terlambat: 0,
        off: 0,
        cuti: 0,
        izin: 0,
        sakit: 0,
        mangkir: 0,
        belumAbsen: 0,
        belumTerdaftar: 0,
        wajibAktif: 0,
        attendanceRate: null,
        lemburOrang: 0,
        lemburJam: 0,
        lemburKerjaJam: 0,
        lemburOffJam: 0,
        isToday,
        isFuture,
      };

      if (!isFuture) {
        monthSummary.daysElapsed += 1;
      }

      for (const emp of allOfficials) {
        const inFilter = groupFilter === 'ALL' || emp.group === groupFilter;
        const gStat = groupStats[emp.group];
        const key = `${emp.id}|${dateStr}`;
        const att = attByUserDate.get(key);
        const sched = schedByUserDate.get(key);
        const leave = leaveByUserDate.get(key);
        const ots = otByUserDate.get(key) || [];
        const isUnenrolled = !emp.has_face_desc && !emp.has_face_photo && !usersWithAttendanceInMonth.has(emp.id);

        const isOffSched = Boolean(
          sched
            ? (sched.is_off || String(sched.shift_code || '').toUpperCase() === 'OFF' || String(sched.shift_name || '').toLowerCase().includes('off') || String(sched.shift_name || '').toLowerCase().includes('libur'))
            : (emp.group === 'KARYAWAN TETAP' && (dow === 0 || dow === 6))
        );

        // Evaluasi status harian mutually-exclusive
        let dayStatus = 'belum_absen';
        let isLate = false;
        if (att && (att.status === 'hadir' || att.status === 'terlambat')) {
          dayStatus = 'hadir';
          isLate = att.status === 'terlambat' || Number(att.late_minutes || 0) > 0;
        } else if (leave) {
          const lt = String(leave.leave_type || '').toLowerCase();
          if (lt.includes('cuti') || lt.includes('annual') || lt.includes('tahunan')) dayStatus = 'cuti';
          else if (lt.includes('sakit') || lt.includes('sick')) dayStatus = 'sakit';
          else dayStatus = 'izin';
        } else if (att && att.status === 'cuti') {
          dayStatus = 'cuti';
        } else if (att && att.status === 'sakit') {
          dayStatus = 'sakit';
        } else if (att && att.status === 'izin') {
          dayStatus = 'izin';
        } else if (att && (att.status === 'alfa' || att.status === 'alpha' || att.status === 'mangkir')) {
          dayStatus = 'mangkir';
        } else if (isOffSched) {
          dayStatus = 'off';
        } else if (isUnenrolled) {
          dayStatus = 'belum_terdaftar';
        } else if (!isFuture && dateStr < nowWitaDate) {
          dayStatus = 'mangkir';
        } else {
          dayStatus = 'belum_absen';
        }

        // Lembur hari tersebut (Aturan 11 & 12 sudah diterapkan)
        const empOtHours = ots.reduce((sum, o) => sum + (Number(o.hours) || 0), 0);
        const hasOt = ots.length > 0 && empOtHours > 0;
        const primaryOt = ots[0];

        // Klasifikasi bucket shift — pisahkan OFF_ROSTER agar tidak mencemari DAY_SHIFT
        let shiftBucket = classifyShiftBucket(
          sched?.shift_code || emp.shift_code,
          att?.shift_name || sched?.shift_name || emp.shift_name,
          sched?.start_time || emp.custom_start_time || emp.shift_start,
          sched?.end_time || emp.custom_end_time || emp.shift_end,
          emp.group
        );
        if (dayStatus === 'off') {
          shiftBucket = 'OFF_ROSTER';
        } else if (isOffSched && hasOt) {
          shiftBucket = classifyOvertimeShiftBucket(primaryOt?.start_time, primaryOt?.end_time, 'SHIFT_I');
        }
        const otBucket = hasOt ? classifyOvertimeShiftBucket(primaryOt?.start_time, primaryOt?.end_time, shiftBucket === 'OFF_ROSTER' ? 'SHIFT_I' : shiftBucket) : null;

        // Akumulasi Grup (untuk hari target & bulan berjalan)
        if (!isFuture) {
          if (dayStatus === 'hadir') {
            gStat.month.hadir += 1;
            if (isLate) gStat.month.terlambat += 1; else gStat.month.tepatWaktu += 1;
          } else if (dayStatus === 'off') gStat.month.off += 1;
          else if (dayStatus === 'cuti') gStat.month.cuti += 1;
          else if (dayStatus === 'sakit') { gStat.month.izin += 1; gStat.month.sakit += 1; }
          else if (dayStatus === 'izin') gStat.month.izin += 1;
          else if (dayStatus === 'mangkir') gStat.month.mangkir += 1;
          else if (dayStatus === 'belum_terdaftar') gStat.month.belumTerdaftar += 1;
          if (hasOt) {
            gStat.month.lemburSpkl += ots.length;
            gStat.month.lemburJam = Math.round((gStat.month.lemburJam + empOtHours) * 100) / 100;
          }
        }
        if (isTargetDay) {
          if (dayStatus === 'hadir') {
            gStat.today.hadir += 1;
            if (isLate) gStat.today.terlambat += 1; else gStat.today.tepatWaktu += 1;
          } else if (dayStatus === 'off') gStat.today.off += 1;
          else if (dayStatus === 'cuti') gStat.today.cuti += 1;
          else if (dayStatus === 'sakit') { gStat.today.izin += 1; gStat.today.sakit += 1; }
          else if (dayStatus === 'izin') gStat.today.izin += 1;
          else if (dayStatus === 'mangkir') gStat.today.mangkir += 1;
          else if (dayStatus === 'belum_terdaftar') gStat.today.belumTerdaftar += 1;
          else gStat.today.belumAbsen += 1;
          if (hasOt) {
            gStat.today.lemburOrang += 1;
            gStat.today.lemburJam = Math.round((gStat.today.lemburJam + empOtHours) * 100) / 100;
          }
        }

        // Akumulasi sesuai filter grup aktif
        if (!inFilter) continue;

        if (!isFuture) {
          const mShift = monthSummary.shifts[shiftBucket];
          mShift.total += 1;
          if (dayStatus === 'hadir') {
            dayRow.hadir += 1; monthSummary.hadir += 1; mShift.hadir += 1;
            if (isLate) { dayRow.terlambat += 1; monthSummary.terlambat += 1; mShift.terlambat += 1; }
            else { dayRow.tepatWaktu += 1; monthSummary.tepatWaktu += 1; mShift.tepatWaktu += 1; }
          } else if (dayStatus === 'off') {
            dayRow.off += 1; monthSummary.off += 1; mShift.off += 1;
          } else if (dayStatus === 'cuti') {
            dayRow.cuti += 1; monthSummary.cuti += 1; mShift.cuti += 1;
          } else if (dayStatus === 'sakit') {
            dayRow.izin += 1; dayRow.sakit += 1; monthSummary.izin += 1; monthSummary.sakit += 1; mShift.izin += 1; mShift.sakit += 1;
          } else if (dayStatus === 'izin') {
            dayRow.izin += 1; monthSummary.izin += 1; mShift.izin += 1;
          } else if (dayStatus === 'mangkir') {
            dayRow.mangkir += 1; monthSummary.mangkir += 1; mShift.mangkir += 1;
          } else if (dayStatus === 'belum_terdaftar') {
            dayRow.belumTerdaftar += 1; monthSummary.belumTerdaftar += 1; mShift.belumTerdaftar += 1;
          } else {
            dayRow.belumAbsen += 1; mShift.belumAbsen += 1;
          }

          if (hasOt) {
            dayRow.lemburOrang += 1;
            dayRow.lemburJam = Math.round((dayRow.lemburJam + empOtHours) * 100) / 100;
            monthSummary.lemburSpkl += ots.length;
            monthSummary.lemburJam = Math.round((monthSummary.lemburJam + empOtHours) * 100) / 100;
            if (isOffSched) {
              dayRow.lemburOffJam = Math.round((dayRow.lemburOffJam + empOtHours) * 100) / 100;
              monthSummary.lemburOffSpkl += ots.length;
              monthSummary.lemburOffJam = Math.round((monthSummary.lemburOffJam + empOtHours) * 100) / 100;
            } else {
              dayRow.lemburKerjaJam = Math.round((dayRow.lemburKerjaJam + empOtHours) * 100) / 100;
              monthSummary.lemburKerjaSpkl += ots.length;
              monthSummary.lemburKerjaJam = Math.round((monthSummary.lemburKerjaJam + empOtHours) * 100) / 100;
            }
            monthUniqueOvertimeUsers.add(emp.id);
            const otShiftObj = monthSummary.shifts[otBucket || shiftBucket];
            otShiftObj.lemburOrang += 1;
            otShiftObj.lemburJam = Math.round((otShiftObj.lemburJam + empOtHours) * 100) / 100;
          }
        }

        if (isTargetDay) {
          const tShift = todaySummary.shifts[shiftBucket];
          tShift.total += 1;
          if (dayStatus === 'hadir') {
            todaySummary.hadir += 1; tShift.hadir += 1;
            if (isLate) { todaySummary.terlambat += 1; tShift.terlambat += 1; }
            else { todaySummary.tepatWaktu += 1; tShift.tepatWaktu += 1; }
          } else if (dayStatus === 'off') {
            todaySummary.off += 1; tShift.off += 1;
          } else if (dayStatus === 'cuti') {
            todaySummary.cuti += 1; tShift.cuti += 1;
          } else if (dayStatus === 'sakit') {
            todaySummary.izin += 1; todaySummary.sakit += 1; tShift.izin += 1; tShift.sakit += 1;
          } else if (dayStatus === 'izin') {
            todaySummary.izin += 1; tShift.izin += 1;
          } else if (dayStatus === 'mangkir') {
            todaySummary.mangkir += 1; tShift.mangkir += 1;
          } else if (dayStatus === 'belum_terdaftar') {
            todaySummary.belumTerdaftar += 1; tShift.belumTerdaftar += 1;
          } else {
            todaySummary.belumAbsen += 1; tShift.belumAbsen += 1;
          }

          if (hasOt) {
            todaySummary.lemburOrang += 1;
            todaySummary.lemburJam = Math.round((todaySummary.lemburJam + empOtHours) * 100) / 100;
            if (isOffSched) {
              todaySummary.lemburOffOrang += 1;
              todaySummary.lemburOffJam = Math.round((todaySummary.lemburOffJam + empOtHours) * 100) / 100;
            } else {
              todaySummary.lemburKerjaOrang += 1;
              todaySummary.lemburKerjaJam = Math.round((todaySummary.lemburKerjaJam + empOtHours) * 100) / 100;
            }
            const otShiftObj = todaySummary.shifts[otBucket || shiftBucket];
            otShiftObj.lemburOrang += 1;
            otShiftObj.lemburJam = Math.round((otShiftObj.lemburJam + empOtHours) * 100) / 100;
          }

          todayDetails.push({
            id: emp.id,
            fullName: emp.full_name,
            nip: emp.nip,
            group: emp.group,
            divisionName: emp.division_name || '-',
            avatarUrl: emp.avatar_url || null,
            shiftBucket,
            shiftLabel: todaySummary.shifts[shiftBucket].label,
            status: dayStatus,
            isUnenrolled,
            isLate,
            clockIn: att?.clock_in ? String(att.clock_in).substring(0, 5) : null,
            clockOut: att?.clock_out ? String(att.clock_out).substring(0, 5) : null,
            lateMinutes: Number(att?.late_minutes || 0),
            hasOvertime: hasOt,
            overtimeType: hasOt ? (isOffSched ? 'hari_off' : 'hari_kerja') : null,
            overtimeHours: empOtHours,
            overtimeShiftBucket: otBucket,
            overtimeRange: primaryOt ? `${String(primaryOt.start_time || '').substring(0, 5)} – ${String(primaryOt.end_time || '').substring(0, 5)}` : null,
            overtimeDesc: primaryOt?.task_description || null,
            leaveReason: leave?.reason || null,
          });
        }
      }

      if (!isFuture) {
        const dayWajib = Math.max(filteredOfficials.length - dayRow.off - dayRow.cuti - dayRow.izin - dayRow.belumTerdaftar, 0);
        dayRow.wajibAktif = dayWajib;
        dayRow.attendanceRate = dayWajib > 0 ? Math.round((dayRow.hadir / dayWajib) * 1000) / 10 : 100;
      }

      dailySeries.push(dayRow);
    }

    monthSummary.lemburOrangUnik = monthUniqueOvertimeUsers.size;

    // Hitung tingkat kehadiran riil hari target: Hadir / Wajib Tugas Aktif (Total - OFF - Cuti - Izin - Belum Terdaftar)
    const wajibTugasToday = Math.max(filteredOfficials.length - todaySummary.off - todaySummary.cuti - todaySummary.izin - todaySummary.belumTerdaftar, 0);
    todaySummary.wajibTugas = wajibTugasToday;
    todaySummary.attendanceRate = wajibTugasToday > 0 ? Math.round((todaySummary.hadir / wajibTugasToday) * 1000) / 10 : 100;

    // Tentukan shift yang sedang aktif saat ini berdasarkan jam WITA
    const [curH, curM] = nowWitaTime.split(':').map(Number);
    const curMins = (curH || 0) * 60 + (curM || 0);
    let activeShiftNow = 'SHIFT_I';
    if (curMins >= 22 * 60 + 30 || curMins < 7 * 60 + 30) activeShiftNow = 'SHIFT_III';
    else if (curMins >= 15 * 60 + 30) activeShiftNow = 'SHIFT_II';
    else activeShiftNow = 'SHIFT_I';

    const pending = pendingRes.rows[0] || { pending_leaves: 0, pending_overtimes: 0 };

    res.json({
      success: true,
      data: {
        meta: {
          date: targetDate,
          month: requestedMonth,
          todayWita: nowWitaDate,
          serverTimeWita: nowWitaTime,
          activeShiftNow,
          groupFilter,
          filteredTotal: filteredOfficials.length,
        },
        headcount,
        pendingApprovals: {
          leaves: pending.pending_leaves || 0,
          overtimes: pending.pending_overtimes || 0,
          total: (pending.pending_leaves || 0) + (pending.pending_overtimes || 0),
        },
        groups: [
          groupStats.SHIPMENT,
          groupStats['RUMAH TANGGA'],
          groupStats['KARYAWAN TETAP'],
        ],
        today: todaySummary,
        month: monthSummary,
        dailySeries,
        todayDetails,
      },
    });
  } catch (err) {
    console.error('[Superadmin Live Overview] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/analytics/employees — individual employee metrics for progress chart
app.get('/api/analytics/employees', async (req, res) => {
  const { divisionId } = req.query;
  try {
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    let whereClause = 'WHERE p.is_active = true';
    const params = [monthStart.toISOString().split('T')[0]];
    if (divisionId) {
      params.push(divisionId);
      whereClause += ` AND p.division_id = $${params.length}`;
    }

    const result = await pool.query(`
      SELECT
        p.id,
        p.full_name,
        p.nip,
        p.avatar_url,
        d.name as division_name,
        r.label as role_label,
        -- Hadir this month
        COALESCE((
          SELECT COUNT(*)
          FROM hrm_attendances a
          WHERE a.user_id = p.id
            AND a.attendance_date >= $1
            AND a.status IN ('hadir', 'terlambat')
        ), 0) as hadir_count,
        -- Terlambat count
        COALESCE((
          SELECT COUNT(*)
          FROM hrm_attendances a
          WHERE a.user_id = p.id
            AND a.attendance_date >= $1
            AND a.status = 'terlambat'
        ), 0) as terlambat_count,
        -- Lembur hours approved
        COALESCE((
          SELECT SUM(duration_hours)
          FROM hrm_overtime_records o
          WHERE o.user_id = p.id
            AND o.status = 'approved'
            AND DATE_TRUNC('month', o.date) = DATE_TRUNC('month', $1::date)
        ), 0) as lembur_hours,
        -- Cuti used this year
        COALESCE(p.used_leave_days, 0) as used_leave_days,
        COALESCE(p.annual_leave_quota, 12) as annual_leave_quota,
        -- Working days in month (approximate)
        22 as target_days
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      ${whereClause}
      ORDER BY p.full_name
      LIMIT 80
    `, params);

    // Compute attendance_pct server-side
    const employees = result.rows.map(r => ({
      ...r,
      hadir_count:    parseInt(r.hadir_count, 10),
      terlambat_count:parseInt(r.terlambat_count, 10),
      lembur_hours:   parseFloat(r.lembur_hours),
      used_leave_days:parseInt(r.used_leave_days, 10),
      target_days:    22,
      attendance_pct: Math.round((parseInt(r.hadir_count, 10) / 22) * 100),
    }));

    res.json({ success: true, data: employees });
  } catch (err) {
    console.error('[Analytics Employees] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── KEPALA REGU ASSIGNMENT MANAGEMENT ────────────────────────────────────────

// GET /api/kepala-regu/list — list all kepala_regu users with their assigned employees
app.get('/api/kepala-regu/list', async (req, res) => {
  try {
    const krRes = await pool.query(`
      SELECT p.id, p.full_name, p.nip, p.avatar_url, d.name as division_name, d.id as division_id,
        COALESCE(json_agg(
          json_build_object('id', emp.id, 'fullName', emp.full_name, 'nip', emp.nip, 'divisionName', ed.name)
        ) FILTER (WHERE emp.id IS NOT NULL), '[]') as assigned_employees
      FROM hrm_profiles p
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_profiles emp ON emp.kepala_regu_id = p.id
      LEFT JOIN hrm_divisions ed ON emp.division_id = ed.id
      WHERE (LOWER(r.name) = 'kepala_regu' OR LOWER(r.name) = 'kepalaregu') AND p.is_active = true
      GROUP BY p.id, p.full_name, p.nip, p.avatar_url, d.name, d.id
      ORDER BY p.full_name
    `);
    res.json({ success: true, data: krRes.rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/kepala-regu/employees — list all employees with their kepala_regu assignment
app.get('/api/kepala-regu/employees', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT p.id, p.full_name, p.nip, p.avatar_url,
             d.name as division_name, d.id as division_id,
             kr.id as kepala_regu_id, kr.full_name as kepala_regu_name
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_profiles kr ON p.kepala_regu_id = kr.id
      LEFT JOIN hrm_roles r ON p.role_id = r.id
      WHERE p.is_active = true
        AND (LOWER(r.name) = 'karyawan' OR r.id IS NULL)
      ORDER BY d.name, p.full_name
    `);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/kepala-regu/assign — assign / update employee's kepala_regu
app.put('/api/kepala-regu/assign', async (req, res) => {
  const { employeeId, kepalaReguId } = req.body;
  if (!employeeId) return res.status(400).json({ success: false, error: 'employeeId wajib diisi' });
  try {
    await pool.query(
      'UPDATE hrm_profiles SET kepala_regu_id = $1, updated_at = NOW() WHERE id = $2',
      [kepalaReguId || null, employeeId]
    );
    res.json({ success: true, message: 'Penugasan Kepala Regu berhasil diperbarui' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/kepala-regu/bulk-assign — bulk assign division employees to a kepala_regu
app.put('/api/kepala-regu/bulk-assign', async (req, res) => {
  const { kepalaReguId, divisionId } = req.body;
  if (!kepalaReguId || !divisionId) return res.status(400).json({ success: false, error: 'kepalaReguId dan divisionId wajib diisi' });
  try {
    await pool.query(
      `UPDATE hrm_profiles SET kepala_regu_id = $1, updated_at = NOW()
       WHERE division_id = $2`,
      [kepalaReguId, divisionId]
    );
    res.json({ success: true, message: 'Semua karyawan divisi berhasil ditetapkan ke Kepala Regu' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── SHIFT SWAP: ALL SUBMISSIONS (for Approval Panel) ─────────────────────────

// GET /api/shift-swaps/all — get all shift swaps for approval (korlap/kepala_regu)
// ═══════════════════════════════════════════════════════════════════════════════
// 🔄 FITUR KHUSUS: TUKAR SHIFT ANTAR REKAN DIVISI WISMA MAKASSAR (PEER-TO-PEER)
// Alur: Rekan A ajukan di PWA -> Rekan B (sesama Wisma Makassar) Setujui di PWA
//       -> Jadwal hrm_employee_schedules keduanya otomatis tertukar atomik
//       + Notifikasi WA & In-App ke Admin/Korlap & kedua karyawan.
// ═══════════════════════════════════════════════════════════════════════════════
const WISMA_MAKASSAR_NIPS = new Set(['FR07010', 'FR07015', 'FR07026', 'FR07027', 'FR07032']);
function isWismaMakassarEmployee(row) {
  if (!row) return false;
  const divLow = String(row.division_name || '').toLowerCase();
  const nipUp = String(row.nip || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return divLow.includes('wisma makassar') || WISMA_MAKASSAR_NIPS.has(nipUp);
}

app.get('/api/wisma-makassar/shift-swaps', async (req, res) => {
  try {
    const rawUserId = String(req.query.userId || '').trim();
    if (!rawUserId) return res.status(400).json({ success: false, error: 'userId wajib diisi' });

    let validUserId = rawUserId;
    if (!UUID_REGEX.test(rawUserId)) {
      const u = await pool.query(
        'SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1',
        [rawUserId]
      );
      if (u.rows.length > 0) validUserId = u.rows[0].id;
    }

    const meRes = await pool.query(`
      SELECT p.id, p.nip, p.full_name, p.phone, p.division_id, d.name AS division_name
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON d.id = p.division_id
      WHERE p.id = $1 LIMIT 1
    `, [validUserId]);
    const me = meRes.rows[0];
    if (!me || !isWismaMakassarEmployee(me)) {
      return res.json({ success: true, eligible: false, colleagues: [], mySchedules: [], incoming: [], history: [] });
    }

    const colleaguesRes = await pool.query(`
      SELECT p.id, p.nip, p.full_name, p.phone, d.name AS division_name
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON d.id = p.division_id
      WHERE p.is_active = true
        AND p.id <> $1
        AND (LOWER(COALESCE(d.name, '')) LIKE '%wisma makassar%' OR UPPER(p.nip) = ANY($2::text[]))
      ORDER BY p.full_name ASC
    `, [validUserId, Array.from(WISMA_MAKASSAR_NIPS)]);

    const allIds = [validUserId, ...colleaguesRes.rows.map((c) => c.id)];
    const schedRes = await pool.query(`
      SELECT user_id, schedule_date::text AS schedule_date, shift_id, shift_code, shift_name, start_time, end_time, is_off
      FROM hrm_employee_schedules
      WHERE user_id = ANY($1::uuid[])
        AND schedule_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date
        AND schedule_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date + INTERVAL '21 days'
      ORDER BY schedule_date ASC
    `, [allIds]);

    const schedByUser = new Map();
    for (const s of schedRes.rows) {
      const list = schedByUser.get(s.user_id) || [];
      list.push(s);
      schedByUser.set(s.user_id, list);
    }

    const colleagues = colleaguesRes.rows.map((c) => ({
      ...c,
      schedules: schedByUser.get(c.id) || [],
    }));

    const swapsRes = await pool.query(`
      SELECT s.id, s.requester_id, s.substitute_id, s.swap_date::text AS swap_date,
             s.original_shift, s.target_shift, s.reason, s.peer_status, s.supervisor_status,
             s.status, s.approval_notes, s.created_at, s.updated_at,
             r.full_name AS requester_name, r.nip AS requester_nip,
             sub.full_name AS substitute_name, sub.nip AS substitute_nip
      FROM hrm_shift_swaps s
      JOIN hrm_profiles r ON r.id = s.requester_id
      LEFT JOIN hrm_profiles sub ON sub.id = s.substitute_id
      WHERE (s.requester_id = $1 OR s.substitute_id = $1)
      ORDER BY s.created_at DESC
      LIMIT 30
    `, [validUserId]);

    const incoming = swapsRes.rows.filter(
      (x) => x.substitute_id === validUserId && String(x.peer_status || '').toLowerCase() === 'pending'
    );

    return res.json({
      success: true,
      eligible: true,
      me: { id: me.id, nip: me.nip, full_name: me.full_name, division_name: me.division_name },
      colleagues,
      mySchedules: schedByUser.get(validUserId) || [],
      incoming,
      history: swapsRes.rows,
    });
  } catch (err) {
    console.error('[GET /api/wisma-makassar/shift-swaps Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/wisma-makassar/shift-swaps', async (req, res) => {
  try {
    const { requesterId, substituteId, swapDate, reason } = req.body || {};
    if (!requesterId || !substituteId || !swapDate) {
      return res.status(400).json({ success: false, error: 'Pemohon, rekan tujuan, dan tanggal tukar shift wajib diisi.' });
    }
    if (requesterId === substituteId) {
      return res.status(400).json({ success: false, error: 'Tidak dapat menukar shift dengan diri sendiri.' });
    }

    const profsRes = await pool.query(`
      SELECT p.id, p.nip, p.full_name, p.phone, d.name AS division_name
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON d.id = p.division_id
      WHERE p.id = ANY($1::uuid[])
    `, [[requesterId, substituteId]]);

    const requester = profsRes.rows.find((p) => p.id === requesterId);
    const substitute = profsRes.rows.find((p) => p.id === substituteId);

    if (!requester || !substitute) {
      return res.status(404).json({ success: false, error: 'Data karyawan tidak ditemukan.' });
    }
    if (!isWismaMakassarEmployee(requester) || !isWismaMakassarEmployee(substitute)) {
      return res.status(403).json({ success: false, error: 'Fitur tukar shift antar rekan ini khusus untuk Divisi Wisma Makassar.' });
    }

    // Cegah duplikasi pengajuan pending pada tanggal yang sama
    const dupRes = await pool.query(`
      SELECT id FROM hrm_shift_swaps
      WHERE swap_date = $1::date
        AND peer_status = 'pending'
        AND ((requester_id = $2 AND substitute_id = $3) OR (requester_id = $3 AND substitute_id = $2))
      LIMIT 1
    `, [swapDate, requesterId, substituteId]);
    if (dupRes.rows.length > 0) {
      return res.status(409).json({ success: false, error: 'Sudah ada permintaan tukar shift yang sedang menunggu persetujuan untuk tanggal tersebut.' });
    }

    // Ambil jadwal kedua karyawan pada swapDate
    const schRes = await pool.query(`
      SELECT user_id, shift_code, shift_name, start_time, end_time, is_off
      FROM hrm_employee_schedules
      WHERE user_id = ANY($1::uuid[]) AND schedule_date = $2::date
    `, [[requesterId, substituteId], swapDate]);
    const fmtShift = (row) => {
      if (!row) return 'Belum Terjadwal';
      if (row.is_off) return 'OFF (Libur)';
      return `${row.shift_name || row.shift_code} (${row.start_time || ''}-${row.end_time || ''})`;
    };
    const reqShiftLabel = fmtShift(schRes.rows.find((r) => r.user_id === requesterId));
    const subShiftLabel = fmtShift(schRes.rows.find((r) => r.user_id === substituteId));

    const ins = await pool.query(`
      INSERT INTO hrm_shift_swaps (
        requester_id, substitute_id, swap_date, original_shift, target_shift, reason,
        peer_status, supervisor_status, status, danru_status, korlap_status
      ) VALUES ($1, $2, $3::date, $4, $5, $6, 'pending', 'pending', 'pending_peer', 'auto_passed', 'auto_passed')
      RETURNING *
    `, [requesterId, substituteId, swapDate, reqShiftLabel, subShiftLabel, String(reason || 'Tukar shift antar rekan Wisma Makassar').trim()]);

    const swapRow = ins.rows[0];

    // Notifikasi WA & In-App ke rekan tujuan
    if (substitute.phone) {
      const waPeer = `🔄 *PERMINTAAN TUKAR SHIFT WISMA MAKASSAR*\n\n` +
        `Halo *${substitute.full_name}*,\n` +
        `Rekan Anda *${requester.full_name}* (${requester.nip}) mengajukan tukar shift untuk tanggal *${swapDate}*:\n\n` +
        `• Jadwal ${requester.full_name}: ${reqShiftLabel}\n` +
        `• Jadwal Anda: ${subShiftLabel}\n` +
        `• Alasan: "${swapRow.reason}"\n\n` +
        `Silakan buka aplikasi HRM (Menu *Aktivitas → Tukar Shift*) untuk **Menyetujui** atau **Menolak**. Jika disetujui, jadwal otomatis tertukar.`;
      sendWhatsAppAlert({ phone: substitute.phone, message: waPeer }).catch(() => null);
    }

    await pool.query(
      `INSERT INTO hrm_notifications (user_id, title, message, type, metadata)
       VALUES ($1, $2, $3, 'swap', $4::jsonb)`,
      [
        substituteId,
        '🔄 Permintaan Tukar Shift Wisma Makassar',
        `${requester.full_name} mengajak tukar shift pada ${swapDate} (${reqShiftLabel} ⇄ ${subShiftLabel}).`,
        JSON.stringify({ swapId: swapRow.id, swapDate, requesterId, scope: 'wisma_makassar' }),
      ]
    ).catch(() => null);

    return res.json({ success: true, data: swapRow, message: `Permintaan tukar shift berhasil dikirim ke ${substitute.full_name}.` });
  } catch (err) {
    console.error('[POST /api/wisma-makassar/shift-swaps Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/wisma-makassar/shift-swaps/:id/respond', async (req, res) => {
  const client = await pool.connect();
  try {
    const swapId = req.params.id;
    const { responderId, action, notes } = req.body || {};
    if (!responderId || !['approve', 'reject'].includes(String(action || '').toLowerCase())) {
      return res.status(400).json({ success: false, error: 'responderId dan action (approve/reject) wajib diisi.' });
    }

    const swapRes = await client.query(`
      SELECT s.*,
             r.full_name AS requester_name, r.nip AS requester_nip, r.phone AS requester_phone,
             sub.full_name AS substitute_name, sub.nip AS substitute_nip, sub.phone AS substitute_phone
      FROM hrm_shift_swaps s
      JOIN hrm_profiles r ON r.id = s.requester_id
      JOIN hrm_profiles sub ON sub.id = s.substitute_id
      WHERE s.id = $1 LIMIT 1
    `, [swapId]);
    const swap = swapRes.rows[0];
    if (!swap) {
      return res.status(404).json({ success: false, error: 'Data permintaan tukar shift tidak ditemukan.' });
    }
    if (swap.substitute_id !== responderId) {
      return res.status(403).json({ success: false, error: 'Hanya rekan tujuan tukar shift yang dapat merespons permintaan ini.' });
    }
    if (String(swap.peer_status || '').toLowerCase() !== 'pending') {
      return res.status(409).json({ success: false, error: 'Permintaan tukar shift ini sudah diproses sebelumnya.' });
    }

    const swapDateStr = typeof swap.swap_date === 'string'
      ? swap.swap_date.slice(0, 10)
      : swap.swap_date.toISOString().slice(0, 10);

    if (String(action).toLowerCase() === 'reject') {
      await client.query(`
        UPDATE hrm_shift_swaps SET
          peer_status = 'rejected',
          supervisor_status = 'rejected',
          status = 'rejected',
          approved_by = $1,
          approval_notes = $2,
          updated_at = NOW()
        WHERE id = $3
      `, [responderId, String(notes || 'Ditolak oleh rekan tujuan').trim(), swapId]);

      if (swap.requester_phone) {
        sendWhatsAppAlert({
          phone: swap.requester_phone,
          message: `❌ *TUKAR SHIFT DITOLAK*\n\nHalo *${swap.requester_name}*,\nPermintaan tukar shift Anda pada *${swapDateStr}* dengan *${swap.substitute_name}* tidak dapat disetujui.\nCatatan: "${notes || 'Tidak tersedia'}"`,
        }).catch(() => null);
      }
      return res.json({ success: true, status: 'rejected', message: 'Permintaan tukar shift telah ditolak.' });
    }

    // APPROVE: Tukar jadwal hrm_employee_schedules secara atomik dalam 1 transaksi DB
    await client.query('BEGIN');

    const schRes = await client.query(`
      SELECT * FROM hrm_employee_schedules
      WHERE user_id = ANY($1::uuid[]) AND schedule_date = $2::date
      FOR UPDATE
    `, [[swap.requester_id, swap.substitute_id], swapDateStr]);

    const schReq = schRes.rows.find((r) => r.user_id === swap.requester_id) || null;
    const schSub = schRes.rows.find((r) => r.user_id === swap.substitute_id) || null;

    const defaultOff = {
      shift_id: null,
      shift_code: 'OFF',
      shift_name: 'Libur / Off',
      start_time: '00:00',
      end_time: '00:00',
      duration_hours: 0,
      is_night_shift: false,
      is_off: true,
    };

    const newForReq = schSub || defaultOff;
    const newForSub = schReq || defaultOff;
    const swapNote = `Tukar Shift Wisma Makassar (${swap.requester_name} ⇄ ${swap.substitute_name})`;

    const upsertSchedule = async (uid, tpl) => {
      await client.query(`
        INSERT INTO hrm_employee_schedules (
          user_id, schedule_date, shift_id, shift_code, shift_name,
          start_time, end_time, duration_hours, is_night_shift, is_off, notes
        ) VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (user_id, schedule_date) DO UPDATE SET
          shift_id = EXCLUDED.shift_id,
          shift_code = EXCLUDED.shift_code,
          shift_name = EXCLUDED.shift_name,
          start_time = EXCLUDED.start_time,
          end_time = EXCLUDED.end_time,
          duration_hours = EXCLUDED.duration_hours,
          is_night_shift = EXCLUDED.is_night_shift,
          is_off = EXCLUDED.is_off,
          notes = EXCLUDED.notes,
          updated_at = NOW()
      `, [
        uid, swapDateStr, tpl.shift_id || null, tpl.shift_code || 'OFF', tpl.shift_name || 'Libur / Off',
        tpl.start_time || '00:00', tpl.end_time || '00:00', Number(tpl.duration_hours) || 0,
        Boolean(tpl.is_night_shift), Boolean(tpl.is_off), swapNote,
      ]);
    };

    await upsertSchedule(swap.requester_id, newForReq);
    await upsertSchedule(swap.substitute_id, newForSub);

    await client.query(`
      UPDATE hrm_shift_swaps SET
        peer_status = 'accepted',
        supervisor_status = 'approved',
        status = 'approved',
        approved_by = $1,
        approval_notes = $2,
        updated_at = NOW()
      WHERE id = $3
    `, [responderId, String(notes || 'Disetujui rekan Wisma Makassar (Jadwal otomatis tertukar)').trim(), swapId]);

    await client.query('COMMIT');

    // Kirim notifikasi ke pemohon + Admin/Korlap
    if (swap.requester_phone) {
      sendWhatsAppAlert({
        phone: swap.requester_phone,
        message: `✅ *TUKAR SHIFT DISETUJUI & OTOMATIS TERTUKAR*\n\nHalo *${swap.requester_name}*,\n*${swap.substitute_name}* telah menyetujui tukar shift pada *${swapDateStr}*.\n\nJadwal baru Anda: *${newForReq.is_off ? 'OFF (Libur)' : `${newForReq.shift_name} (${newForReq.start_time}-${newForReq.end_time})`}*\nJadwal ${swap.substitute_name}: *${newForSub.is_off ? 'OFF (Libur)' : `${newForSub.shift_name} (${newForSub.start_time}-${newForSub.end_time})`}*`,
      }).catch(() => null);
    }

    await broadcastNotification({
      recipientRoles: ['superadmin', 'admin', 'korlap'],
      title: '🔄 Tukar Shift Wisma Makassar Selesai',
      message: `${swap.requester_name} (${swap.requester_nip}) dan ${swap.substitute_name} (${swap.substitute_nip}) resmi bertukar shift untuk tanggal ${swapDateStr}. Jadwal roster telah diperbarui otomatis.`,
      type: 'swap',
      link: '/admin/monitoring',
      metadata: { swapId, swapDate: swapDateStr, scope: 'wisma_makassar' },
    }).catch(() => null);

    return res.json({
      success: true,
      status: 'approved',
      message: `Tukar shift disetujui! Jadwal ${swap.requester_name} dan ${swap.substitute_name} pada ${swapDateStr} telah otomatis tertukar.`,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => null);
    console.error('[PUT /api/wisma-makassar/shift-swaps/:id/respond Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

app.get('/api/shift-swaps/all', async (req, res) => {
  const { status, role, userId, divisionId } = req.query;
  try {
    let params = [];
    let whereClauses = [];

    if (status && status !== 'all') {
      params.push(status);
      whereClauses.push(`s.status = $${params.length}`);
    }

    // For kepala_regu — only show swaps from their division
    if (divisionId) {
      params.push(divisionId);
      whereClauses.push(`rp.division_id = $${params.length}`);
    }

    const whereStr = whereClauses.length > 0 ? 'WHERE ' + whereClauses.join(' AND ') : '';

    const result = await pool.query(`
      SELECT s.*,
        rp.full_name as requester_name, rp.nip as requester_nip,
        rd.name as requester_division, rd.id as requester_division_id,
        sp.full_name as substitute_name, sp.nip as substitute_nip,
        dp.full_name as danru_name,
        dsp.full_name as danru_substitute_name,
        kp.full_name as korlap_name,
        ap.full_name as approver_name
      FROM hrm_shift_swaps s
      LEFT JOIN hrm_profiles rp ON s.requester_id = rp.id
      LEFT JOIN hrm_divisions rd ON rp.division_id = rd.id
      LEFT JOIN hrm_profiles sp ON s.substitute_id = sp.id
      LEFT JOIN hrm_profiles dp ON s.danru_id = dp.id
      LEFT JOIN hrm_profiles dsp ON s.danru_substitute_id = dsp.id
      LEFT JOIN hrm_profiles kp ON s.korlap_id = kp.id
      LEFT JOIN hrm_profiles ap ON s.approved_by = ap.id
      ${whereStr}
      ORDER BY s.created_at DESC
      LIMIT 200
    `, params);

    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error('[ShiftSwap All] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/shift-swaps/:id/korlap-approve — Korlap final decision on shift swap
app.put('/api/shift-swaps/:id/korlap-approve', async (req, res) => {
  const { id } = req.params;
  const { korlapId, korlapName, action, substituteId, notes } = req.body;
  if (!['approved', 'rejected'].includes(action)) {
    return res.status(400).json({ success: false, error: 'action harus approved atau rejected' });
  }
  try {
    const sRes = await pool.query('SELECT * FROM hrm_shift_swaps WHERE id = $1 LIMIT 1', [id]);
    if (sRes.rows.length === 0) return res.status(404).json({ success: false, error: 'Data tidak ditemukan' });
    const swap = sRes.rows[0];

    const finalStatus = action === 'approved' ? 'approved' : 'rejected';
    await pool.query(`
      UPDATE hrm_shift_swaps SET
        status = $1,
        korlap_status = $2,
        korlap_id = $3,
        korlap_notes = $4,
        substitute_id = COALESCE($5, substitute_id),
        approved_by = $3,
        approval_notes = $4,
        updated_at = NOW()
      WHERE id = $6
    `, [finalStatus, action, korlapId || null, notes || null, substituteId || null, id]);

    // Notify requester
    const statusText = action === 'approved' ? 'DISETUJUI' : 'DITOLAK';
    await broadcastNotification({
      targetUserId: swap.requester_id,
      title: `Pengajuan Tukar Shift ${statusText}`,
      message: `Permohonan pengisian pos dinas Anda untuk tanggal ${swap.swap_date} telah ${statusText} oleh Korlap ${korlapName || ''}.${notes ? ' Catatan: ' + notes : ''}`,
      type: action === 'approved' ? 'success' : 'warning',
      metadata: { swapId: id, action },
    });

    res.json({ success: true, message: `Permohonan berhasil ${statusText} oleh Korlap` });
  } catch (err) {
    console.error('[ShiftSwap Korlap] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/shift-swaps/:id/danru-approve — Kepala Regu (Danru) checker action
app.put('/api/shift-swaps/:id/danru-approve', async (req, res) => {
  const { id } = req.params;
  const { danruId, danruName, action, recommendedSubstituteId, notes } = req.body;
  try {
    const sRes = await pool.query('SELECT * FROM hrm_shift_swaps WHERE id = $1 LIMIT 1', [id]);
    if (sRes.rows.length === 0) return res.status(404).json({ success: false, error: 'Data tidak ditemukan' });
    const swap = sRes.rows[0];

    await pool.query(`
      UPDATE hrm_shift_swaps SET
        danru_status = $1,
        danru_id = $2,
        danru_notes = $3,
        danru_substitute_id = COALESCE($4, danru_substitute_id),
        status = CASE WHEN $1 = 'rejected' THEN 'rejected' ELSE 'pending_korlap' END,
        updated_at = NOW()
      WHERE id = $5
    `, [action, danruId || null, notes || null, recommendedSubstituteId || null, id]);

    // Notify Korlap for final decision if danru recommends
    if (action !== 'rejected') {
      await broadcastNotification({
        recipientRoles: ['korlap', 'admin', 'superadmin'],
        title: '🔁 Tukar Shift Siap Diputuskan Korlap',
        message: `Kepala Regu ${danruName || ''} telah menelaah permohonan dinas tanggal ${swap.swap_date} dan meneruskan ke Korlap untuk keputusan akhir.`,
        type: 'info',
        link: '/admin/approval?tab=tukar',
        metadata: { swapId: id, danruId, swapDate: swap.swap_date },
      });
    } else {
      // Notify requester of rejection by danru
      await broadcastNotification({
        targetUserId: swap.requester_id,
        title: 'Pengajuan Tukar Shift DITOLAK',
        message: `Permohonan dinas Anda untuk tanggal ${swap.swap_date} ditolak oleh Kepala Regu.${notes ? ' Catatan: ' + notes : ''}`,
        type: 'warning',
        metadata: { swapId: id },
      });
    }

    res.json({ success: true, message: action === 'rejected' ? 'Pengajuan ditolak oleh Danru' : 'Pengajuan diteruskan ke Korlap' });
  } catch (err) {
    console.error('[ShiftSwap Danru] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── EMPLOYEE SELF-PROGRESS API ────────────────────────────────────────────────

// GET /api/analytics/self — Self-progress for individual employee
app.get('/api/analytics/self', async (req, res) => {
  const { userId } = req.query;
  if (!userId) return res.status(400).json({ success: false, error: 'userId wajib' });

  try {
    let validUserId = userId;
    if (!UUID_REGEX.test(userId)) {
      const uRes = await pool.query('SELECT id FROM hrm_profiles WHERE LOWER(email) = LOWER($1) OR LOWER(nip) = LOWER($1) LIMIT 1', [userId]);
      if (uRes.rows.length > 0) validUserId = uRes.rows[0].id;
    }

    const monthStart = new Date();
    monthStart.setDate(1);
    const monthStartStr = monthStart.toISOString().split('T')[0];
    const yearStart = `${new Date().getFullYear()}-01-01`;
    const today = new Date().toISOString().split('T')[0];

    const [profileRes, attendanceRes, otRes, leaveRes, weeklyRes] = await Promise.all([
      pool.query('SELECT p.*, d.name as division_name FROM hrm_profiles p LEFT JOIN hrm_divisions d ON p.division_id = d.id WHERE p.id = $1', [validUserId]),
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE status IN ('hadir','terlambat')) as hadir_count,
          COUNT(*) FILTER (WHERE status = 'terlambat') as terlambat_count,
          COUNT(*) FILTER (WHERE status = 'alpha') as alpha_count,
          ROUND(COALESCE(AVG(work_duration_minutes) / 60.0, 0)::numeric, 2) as avg_hours_per_day
        FROM hrm_attendances WHERE user_id = $1 AND attendance_date >= $2
      `, [validUserId, monthStartStr]),
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'approved') as approved_count,
          COALESCE(SUM(duration_hours) FILTER (WHERE status = 'approved'), 0) as total_hours,
          0 as total_compensation
        FROM hrm_overtime_records WHERE user_id = $1 AND DATE_TRUNC('month', date) = DATE_TRUNC('month', ($2::date - INTERVAL '1 month'))
      `, [validUserId, monthStartStr]),
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'approved' AND leave_type = 'cuti_tahunan') as cuti_used,
          COUNT(*) FILTER (WHERE status = 'pending') as pending_count
        FROM hrm_leave_requests WHERE user_id = $1 AND created_at >= $2
      `, [validUserId, yearStart]),
      // Last 14 days attendance
      pool.query(`
        SELECT attendance_date, status
        FROM hrm_attendances
        WHERE user_id = $1 AND attendance_date >= ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date - INTERVAL '13 days')
        ORDER BY attendance_date DESC
        LIMIT 14
      `, [validUserId]),
    ]);

    const profile = profileRes.rows[0];
    const att = attendanceRes.rows[0];
    const ot = otRes.rows[0];
    const leave = leaveRes.rows[0];
    const quota = parseInt(profile?.annual_leave_quota || 12, 10);
    const used = parseInt(profile?.used_leave_days || 0, 10);

    const weeklyData = weeklyRes.rows.reduce((acc, r) => {
      let dateStr = '';
      if (r.attendance_date instanceof Date) {
        // Use local or ISO YYYY-MM-DD
        const year = r.attendance_date.getFullYear();
        const month = String(r.attendance_date.getMonth() + 1).padStart(2, '0');
        const day = String(r.attendance_date.getDate()).padStart(2, '0');
        dateStr = `${year}-${month}-${day}`;
      } else if (typeof r.attendance_date === 'string') {
        dateStr = r.attendance_date.split('T')[0];
      } else {
        dateStr = String(r.attendance_date);
      }
      acc[dateStr] = r.status;
      return acc;
    }, {});

    const last14Days = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = d.toISOString().split('T')[0];
      last14Days.push({ date: key, status: weeklyData[key] || 'libur' });
    }

    res.json({
      success: true,
      data: {
        employee: {
          fullName: profile?.full_name,
          nip: profile?.nip,
          divisionName: profile?.division_name,
          avatarUrl: profile?.avatar_url,
        },
        attendance: {
          hadirCount: parseInt(att?.hadir_count || 0, 10),
          terlambatCount: parseInt(att?.terlambat_count || 0, 10),
          alphaCount: parseInt(att?.alpha_count || 0, 10),
          targetDays: 22,
          attendancePct: Math.round((parseInt(att?.hadir_count || 0, 10) / 22) * 100),
          avgHoursPerDay: parseFloat(att?.avg_hours_per_day || 0),
        },
        overtime: {
          approvedCount: parseInt(ot?.approved_count || 0, 10),
          totalHours: parseFloat(ot?.total_hours || 0),
          totalCompensation: parseFloat(ot?.total_compensation || 0),
        },
        leave: {
          annualQuota: quota,
          usedDays: used,
          remainingDays: Math.max(0, quota - used),
          pendingRequests: parseInt(leave?.pending_count || 0, 10),
        },
        last14Days,
      },
    });
  } catch (err) {
    console.error('[Analytics Self] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update /api/analytics/summary to support divisionId scoping for kepala_regu
// Update /api/analytics/employees to support kepalaReguId for Kepala Regu scope
// (These override the previous implementations to add division scope)

// ─── EMPLOYEE SHIFT SCHEDULES API ─────────────────────────────────────────

// GET /api/overtime/real-limits — Ambil daftar limit jam lembur real (30 / 56 / null) per karyawan
app.get('/api/overtime/real-limits', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const r = await pool.query(
      `SELECT id, nip, full_name, operational_group, overtime_real_limit_hours
       FROM hrm_profiles
       WHERE is_active = true
         AND UPPER(REPLACE(REPLACE(COALESCE(nip, ''), ' ', ''), '.', '')) LIKE 'FR%'
       ORDER BY nip ASC`
    );
    const map = {};
    for (const row of r.rows) {
      map[row.id] = row.overtime_real_limit_hours !== null ? Number(row.overtime_real_limit_hours) : null;
    }
    res.json({ success: true, data: r.rows, map });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/overtime/real-limits — Superadmin menetapkan limit 30 jam / 56 jam / Tanpa Limit (khusus Shipment; Rumah Tangga & Tetap selalu NULL)
app.put('/api/overtime/real-limits', async (req, res) => {
  try {
    const { updates } = req.body || {};
    if (!Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ success: false, error: 'Payload updates (array of { userId, limitHours }) wajib diisi' });
    }
    const client = await pool.connect();
    let updatedCount = 0;
    try {
      await client.query('BEGIN');
      for (const item of updates) {
        if (!item?.userId || !UUID_REGEX.test(String(item.userId))) continue;
        const lim = item.limitHours === 30 || item.limitHours === '30'
          ? 30
          : item.limitHours === 56 || item.limitHours === '56'
            ? 56
            : null;
        await client.query(
          `UPDATE hrm_profiles
           SET overtime_real_limit_hours = $1, updated_at = NOW()
           WHERE id = $2`,
          [lim, item.userId]
        );
        updatedCount++;
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    res.json({ success: true, updatedCount });
  } catch (err) {
    console.error('[PUT /api/overtime/real-limits Error]:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/employee-schedules/rollover-month - Sambung ulang jadwal shift lintas bulan secara matematis (tanpa menimpa Cuti/Pengganti)
app.post('/api/employee-schedules/rollover-month', async (req, res) => {
  try {
    const { sourceMonth, targetMonth, forceOverwrite } = req.body || {};
    if (!sourceMonth || !targetMonth) {
      return res.status(400).json({ success: false, error: 'sourceMonth dan targetMonth wajib diisi (YYYY-MM)' });
    }
    const result = await rolloverMonthSchedules(pool, {
      sourceMonth: String(sourceMonth),
      targetMonth: String(targetMonth),
      forceOverwrite: Boolean(forceOverwrite),
    });
    res.json({ success: true, data: result });
  } catch (err) {
    console.error('[Rollover Month Error]:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/employee-schedules - Retrieve scheduled shifts with optional filters
app.get('/api/employee-schedules', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const { month, year, divisionId, userId, date } = req.query;
  try {
    // Auto-rollover bersambung: jika bulan yang diminta belum lengkap, otomatis sambung dari bulan sebelumnya
    if (month && /^\d{4}-\d{2}$/.test(String(month))) {
      await ensureMonthRosterContinuity(pool, String(month));
    } else if (date && /^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
      await ensureMonthRosterContinuity(pool, String(date).slice(0, 7));
    }
    let query = `
      SELECT 
        s.id,
        s.user_id as "userId",
        p.full_name as "userName",
        p.nip as "userNip",
        p.employee_sequence_no as "employeeSequenceNo",
        p.division_id as "divisionId",
        p.division_name as "divisionName",
        TO_CHAR(s.schedule_date, 'YYYY-MM-DD') as "scheduleDate",
        s.shift_id as "shiftId",
        s.shift_code as "shiftCode",
        CASE
          WHEN p.id IN ('ebf10b16-ab2f-4b53-ab22-b3ffc00694db', '2ce41a19-0c65-45d3-913e-a68a02203fe2', '0a49f92e-5733-4b72-947c-7361f9490632') AND s.shift_code != 'OFF' THEN 'Day Shift Khusus Pimpinan (08:00 - 16:00 WITA)'
          ELSE s.shift_name
        END as "shiftName",
        CASE
          WHEN p.id IN ('ebf10b16-ab2f-4b53-ab22-b3ffc00694db', '2ce41a19-0c65-45d3-913e-a68a02203fe2', '0a49f92e-5733-4b72-947c-7361f9490632') AND s.shift_code != 'OFF' THEN '08:00'
          ELSE s.start_time
        END as "startTime",
        CASE
          WHEN p.id IN ('ebf10b16-ab2f-4b53-ab22-b3ffc00694db', '2ce41a19-0c65-45d3-913e-a68a02203fe2', '0a49f92e-5733-4b72-947c-7361f9490632') AND s.shift_code != 'OFF' THEN '16:00'
          ELSE s.end_time
        END as "endTime",
        CASE
          WHEN p.id IN ('ebf10b16-ab2f-4b53-ab22-b3ffc00694db', '2ce41a19-0c65-45d3-913e-a68a02203fe2', '0a49f92e-5733-4b72-947c-7361f9490632') AND s.shift_code != 'OFF' THEN 8.0
          ELSE s.duration_hours
        END as "durationHours",
        s.is_night_shift as "isNightShift",
        s.is_off as "isOff",
        s.notes,
        s.created_at as "createdAt",
        s.updated_at as "updatedAt"
      FROM hrm_employee_schedules s
      JOIN hrm_profiles p ON s.user_id = p.id
      WHERE 1=1
        AND UPPER(REPLACE(REPLACE(p.nip, ' ', ''), '.', '')) LIKE 'FR%'
    `;
    const params = [];

    if (userId) {
      params.push(userId);
      query += ` AND (s.user_id::text = $${params.length} OR p.nip = $${params.length} OR LOWER(p.email) = LOWER($${params.length}))`;
    }
    if (divisionId && divisionId !== 'all') {
      params.push(divisionId);
      query += ` AND p.division_id = $${params.length}`;
    }
    if (date) {
      params.push(date);
      query += ` AND s.schedule_date = $${params.length}`;
    }
    if (month) {
      if (typeof month === 'string' && month.includes('-')) {
        const [mYear, mMonth] = month.split('-').map(Number);
        params.push(mMonth);
        query += ` AND EXTRACT(MONTH FROM s.schedule_date) = $${params.length}`;
        params.push(mYear);
        query += ` AND EXTRACT(YEAR FROM s.schedule_date) = $${params.length}`;
      } else if (year) {
        params.push(Number(month));
        query += ` AND EXTRACT(MONTH FROM s.schedule_date) = $${params.length}`;
        params.push(Number(year));
        query += ` AND EXTRACT(YEAR FROM s.schedule_date) = $${params.length}`;
      }
    }

    query += ` ORDER BY s.schedule_date ASC, CASE WHEN p.nip LIKE 'FR%' THEN 0 ELSE 1 END, NULLIF(REGEXP_REPLACE(p.nip, '[^0-9]', '', 'g'), '')::INT ASC NULLS LAST, p.nip ASC, p.full_name ASC`;
    const result = await pool.query(query, params);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error('[Employee Schedules] Error fetching:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/employee-schedules/today/:userId - Retrieve today's schedule for specific user
app.get('/api/employee-schedules/today/:userId', async (req, res) => {
  const { userId } = req.params;
  const today = req.query.date || new Date().toISOString().split('T')[0];
  try {
    const query = `
      SELECT 
        s.id,
        s.user_id as "userId",
        p.full_name as "userName",
        p.nip as "userNip",
        TO_CHAR(s.schedule_date, 'YYYY-MM-DD') as "scheduleDate",
        s.shift_id as "shiftId",
        s.shift_code as "shiftCode",
        CASE
          WHEN p.id IN ('ebf10b16-ab2f-4b53-ab22-b3ffc00694db', '2ce41a19-0c65-45d3-913e-a68a02203fe2', '0a49f92e-5733-4b72-947c-7361f9490632') AND s.shift_code != 'OFF' THEN 'Day Shift Khusus Pimpinan (08:00 - 16:00 WITA)'
          ELSE s.shift_name
        END as "shiftName",
        CASE
          WHEN p.id IN ('ebf10b16-ab2f-4b53-ab22-b3ffc00694db', '2ce41a19-0c65-45d3-913e-a68a02203fe2', '0a49f92e-5733-4b72-947c-7361f9490632') AND s.shift_code != 'OFF' THEN '08:00'
          ELSE s.start_time
        END as "startTime",
        CASE
          WHEN p.id IN ('ebf10b16-ab2f-4b53-ab22-b3ffc00694db', '2ce41a19-0c65-45d3-913e-a68a02203fe2', '0a49f92e-5733-4b72-947c-7361f9490632') AND s.shift_code != 'OFF' THEN '16:00'
          ELSE s.end_time
        END as "endTime",
        CASE
          WHEN p.id IN ('ebf10b16-ab2f-4b53-ab22-b3ffc00694db', '2ce41a19-0c65-45d3-913e-a68a02203fe2', '0a49f92e-5733-4b72-947c-7361f9490632') AND s.shift_code != 'OFF' THEN 8.0
          ELSE s.duration_hours
        END as "durationHours",
        s.is_night_shift as "isNightShift",
        s.is_off as "isOff",
        s.notes
      FROM hrm_employee_schedules s
      JOIN hrm_profiles p ON s.user_id = p.id
      WHERE (s.user_id::text = $1 OR p.nip = $1 OR LOWER(p.email) = LOWER($1)) AND s.schedule_date = $2::date
      LIMIT 1
    `;
    const result = await pool.query(query, [userId, today]);
    res.json({ success: true, data: result.rows[0] || null });
  } catch (err) {
    console.error('[Employee Schedules Today] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/employee-schedules/batch - Upsert multiple employee schedules
app.post('/api/employee-schedules/batch', async (req, res) => {
  const { schedules } = req.body;
  if (!Array.isArray(schedules) || schedules.length === 0) {
    return res.status(400).json({ success: false, error: 'Daftar jadwal wajib disertakan' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let upsertedCount = 0;

    for (const item of schedules) {
      if (!item.userId || !item.scheduleDate) continue;
      const isSpecialLeadership = isExemptFieldOfficer({ id: item.userId, userId: item.userId });
      let finalStartTime = item.startTime || (item.shiftCode === 'M' ? '22:30' : item.shiftCode === 'S' ? '15:30' : '07:30');
      let finalEndTime = item.endTime || (item.shiftCode === 'DAY' ? '16:30' : item.shiftCode === 'M' ? '07:30' : item.shiftCode === 'S' ? '22:30' : '15:30');
      let finalShiftName = item.shiftName || (item.shiftCode === 'OFF' ? 'Libur / Off' : item.shiftCode === 'DAY' ? 'Day Shift (07:30 - 16:30 WITA)' : `Shift ${item.shiftCode}`);
      let finalDuration = item.durationHours ?? (item.shiftCode === 'OFF' ? 0 : item.shiftCode === 'DAY' ? 9 : item.shiftCode === 'M' ? 9 : item.shiftCode === 'S' ? 7 : 8);

      if (isSpecialLeadership && (item.shiftCode === 'DAY' || (!item.isOff && item.shiftCode !== 'OFF'))) {
        finalStartTime = '08:00';
        finalEndTime = '16:00';
        finalShiftName = 'Day Shift Khusus Pimpinan (08:00 - 16:00 WITA)';
        finalDuration = 8.0;
      }

      await client.query(`
        INSERT INTO hrm_employee_schedules (
          user_id,
          schedule_date,
          shift_id,
          shift_code,
          shift_name,
          start_time,
          end_time,
          duration_hours,
          is_night_shift,
          is_off,
          notes,
          updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
        ON CONFLICT (user_id, schedule_date) 
        DO UPDATE SET
          shift_id = EXCLUDED.shift_id,
          shift_code = EXCLUDED.shift_code,
          shift_name = EXCLUDED.shift_name,
          start_time = EXCLUDED.start_time,
          end_time = EXCLUDED.end_time,
          duration_hours = EXCLUDED.duration_hours,
          is_night_shift = EXCLUDED.is_night_shift,
          is_off = EXCLUDED.is_off,
          notes = EXCLUDED.notes,
          updated_at = NOW()
      `, [
        item.userId,
        item.scheduleDate,
        (item.shiftId && UUID_REGEX.test(item.shiftId)) ? item.shiftId : null,
        item.shiftCode || 'OFF',
        finalShiftName,
        finalStartTime,
        finalEndTime,
        finalDuration,
        Boolean(item.isNightShift || item.shiftCode === 'M'),
        Boolean(item.isOff || item.shiftCode === 'OFF'),
        item.notes || 'Disusun via Smart Roster Scheduler'
      ]);
      upsertedCount++;
    }

    // Otomatis sinkronisasi data presensi hrm_attendances yang sudah ada pada tanggal jadwal tersebut
    await client.query(`
      UPDATE hrm_attendances a
      SET shift_name = s.shift_name,
          shift_id = COALESCE(
            s.shift_id,
            (SELECT id FROM hrm_shifts sh WHERE sh.code = s.shift_code LIMIT 1),
            (SELECT id FROM hrm_shifts sh WHERE sh.name = s.shift_name LIMIT 1)
          ),
          notes = CASE 
            WHEN a.notes LIKE '%[MANGKIR OTOMATIS%' 
            THEN '[MANGKIR OTOMATIS: Tidak hadir tanpa keterangan hingga jam shift (' || s.end_time || ' WITA) berakhir]'
            ELSE a.notes
          END,
          clock_out = CASE 
            WHEN a.status = 'alfa' AND a.clock_in IS NULL 
            THEN s.end_time::time
            ELSE a.clock_out
          END
      FROM hrm_employee_schedules s
      WHERE a.user_id = s.user_id
        AND a.attendance_date = s.schedule_date
        AND (a.shift_name IS DISTINCT FROM s.shift_name OR a.shift_name != s.shift_name);
    `);

    await client.query('COMMIT');
    res.json({
      success: true,
      count: upsertedCount,
      message: `Berhasil menyimpan ${upsertedCount} jadwal shift ke database perusahaan`,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[Employee Schedules Batch] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

// ─── EPHEMERAL PHOTO RETENTION ENFORCER ──────────────────────────────────────
// Kebijakan: Foto absensi masuk, pulang, dan foto patroli selfie tidak tersimpan permanen menumpuk.
// Hanya 1 foto terbaru aktif per karyawan yang dipertahankan di database.
async function enforceEphemeralPhotoRetention() {
  try {
    // 1. Bersihkan photo_in lama (hanya sisakan 1 photo_in terbaru per user)
    const resIn = await pool.query(`
      UPDATE hrm_attendances a
      SET photo_in = NULL
      WHERE photo_in IS NOT NULL
        AND id NOT IN (
          SELECT DISTINCT ON (user_id) id
          FROM hrm_attendances
          WHERE photo_in IS NOT NULL
          ORDER BY user_id, attendance_date DESC, created_at DESC
        );
    `);

    // 2. Bersihkan photo_out lama (hanya sisakan 1 photo_out terbaru per user)
    const resOut = await pool.query(`
      UPDATE hrm_attendances a
      SET photo_out = NULL
      WHERE photo_out IS NOT NULL
        AND id NOT IN (
          SELECT DISTINCT ON (user_id) id
          FROM hrm_attendances
          WHERE photo_out IS NOT NULL
          ORDER BY user_id, attendance_date DESC, created_at DESC
        );
    `);

    // 3. Bersihkan foto selfie titik lokasi pos lama (hanya sisakan 1 foto selfie terbaru per user)
    const resPatrol = await pool.query(`
      UPDATE hrm_field_patrol_checks p
      SET watermarked_photo_url = NULL
      WHERE watermarked_photo_url IS NOT NULL
        AND id NOT IN (
          SELECT DISTINCT ON (user_id) id
          FROM hrm_field_patrol_checks
          WHERE watermarked_photo_url IS NOT NULL
          ORDER BY user_id, created_at DESC
        );
    `);

    console.log(`[Ephemeral Photo Retention] Cleanup completed: ${resIn.rowCount || 0} old check-ins, ${resOut.rowCount || 0} old check-outs, ${resPatrol.rowCount || 0} old patrol photos purged.`);
  } catch (err) {
    console.error('[Ephemeral Photo Retention] Error during photo purge:', err.message);
  }
}

// ─── ATTENDANCE MANUAL CORRECTION & CREATION API ────────────────────────────
// Sinkronkan slip payroll periode yang sudah digenerate (dan belum dibayar) setelah presensi diubah admin.
// Jika periode sudah 'paid', slip tidak diubah otomatis; rekap akan ditandai needs_regeneration untuk digenerate manual.
async function autoSyncPayrollAfterAttendanceChange(pool, yearMonthKey) {
  try {
    if (!/^\d{4}-\d{2}$/.test(String(yearMonthKey || ''))) return null;
    const [year, month] = String(yearMonthKey).split('-').map(Number);
    const perRes = await pool.query(
      'SELECT * FROM hrm_payroll_periods WHERE year = $1 AND month = $2 LIMIT 1',
      [year, month]
    );
    const period = perRes.rows[0];
    if (!period) return null;
    if (String(period.status) === 'paid') return { synced: false, reason: 'period_paid' };
    const slipCntRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM hrm_payroll_slips WHERE period_id = $1', [period.id]);
    if (!slipCntRes.rows[0] || slipCntRes.rows[0].cnt === 0) return null;
    await generateBackendPayrollForPeriod(pool, period);
    console.log(`[PayrollAutoSync] Slip periode ${period.period_label} disinkronkan ulang otomatis setelah perubahan presensi.`);
    return { synced: true, periodId: period.id };
  } catch (e) {
    console.error('[PayrollAutoSync] Gagal sinkron otomatis:', e.message);
    return { synced: false, reason: 'error', error: e.message };
  }
}

app.delete('/api/attendances/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const delRes = await pool.query(`DELETE FROM hrm_attendances WHERE id = $1 RETURNING *, to_char(attendance_date, 'YYYY-MM') AS _ym`, [id]);
    if (delRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Data presensi tidak ditemukan' });
    }
    const targetUserId = delRes.rows[0].user_id;
    if (targetUserId) {
      await recalculateUserLeaveUsedDays(pool, targetUserId);
    }
    const payrollSync = await autoSyncPayrollAfterAttendanceChange(pool, delRes.rows[0]._ym);
    res.json({ success: true, message: 'Data presensi berhasil dihapus', data: delRes.rows[0], payroll_sync: payrollSync });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/attendances/:id/manual-correct', async (req, res) => {
  try {
    const { id } = req.params;
    const { status, clockIn, clockOut, notes, lateMinutes, shiftId, shiftName } = req.body;

    const nonWorkingStatuses = ['off', 'libur', 'cuti', 'annual_leave', 'izin', 'permission', 'sakit', 'sick', 'alfa', 'alpha'];
    if (nonWorkingStatuses.includes(status)) {
      const canonicalStatus = (status === 'annual_leave' ? 'cuti' : (status === 'libur' ? 'off' : (status === 'permission' ? 'izin' : (status === 'sick' ? 'sakit' : (status === 'alpha' ? 'alfa' : status)))));
      const defaultNote = canonicalStatus === 'cuti'
        ? 'Cuti Resmi Disahkan'
        : (canonicalStatus === 'sakit'
          ? 'Izin Sakit'
          : (canonicalStatus === 'izin'
            ? 'Izin Resmi Disahkan'
            : (canonicalStatus === 'alfa'
              ? 'Mangkir / Alpa'
              : 'Jadwal Libur / OFF')));

      // GUARD: jika presensi sudah memiliki clock_in riil, jangan hapus data clock-in.
      const existingCiRes = await pool.query(`SELECT clock_in FROM hrm_attendances WHERE id = $1`, [id]);
      const hasClockIn = existingCiRes.rows.length > 0 && existingCiRes.rows[0].clock_in != null;

      let nonWorkingQuery;
      if (hasClockIn) {
        nonWorkingQuery = `
          UPDATE hrm_attendances
          SET status = $1,
              notes = COALESCE($2, notes, $3) || ' [clock_in dipertahankan - konflik status vs presensi]',
              is_verified = true,
              is_locked = false,
              is_perimeter_breached = false,
              updated_at = NOW()
          WHERE id = $4
          RETURNING *, to_char(attendance_date, 'YYYY-MM') AS _ym;
        `;
      } else {
        nonWorkingQuery = `
          UPDATE hrm_attendances
          SET status = $1,
              clock_in = NULL,
              clock_out = NULL,
              photo_in = NULL,
              photo_out = NULL,
              lat_in = NULL,
              long_in = NULL,
              lat_out = NULL,
              long_out = NULL,
              work_duration_minutes = 0,
              late_minutes = 0,
              auto_closed_type = NULL,
              notes = COALESCE($2, notes, $3),
              is_verified = true,
              is_locked = false,
              is_perimeter_breached = false,
              updated_at = NOW()
          WHERE id = $4
          RETURNING *, to_char(attendance_date, 'YYYY-MM') AS _ym;
        `;
      }
      const nonWorkingResult = await pool.query(nonWorkingQuery, [canonicalStatus, notes || null, defaultNote, id]);
      if (nonWorkingResult.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Data presensi tidak ditemukan' });
      }

      // Jika diubah menjadi cuti, pastikan kuota profil tersinkron tanpa merusak baseline ledger
      const targetUserId = nonWorkingResult.rows[0].user_id;
      if (targetUserId && canonicalStatus === 'cuti') {
        await recalculateUserLeaveUsedDays(pool, targetUserId);
      }

      const payrollSync = await autoSyncPayrollAfterAttendanceChange(pool, nonWorkingResult.rows[0]._ym);
      return res.json({ success: true, data: nonWorkingResult.rows[0], message: `Presensi berhasil diubah menjadi ${canonicalStatus.toUpperCase()}`, payroll_sync: payrollSync });
    }

    const cleanStatus = status || null;
    const cleanClockIn = clockIn !== undefined ? clockIn : null;
    const cleanNotes = notes !== undefined ? notes : null;
    const cleanLate = lateMinutes !== undefined ? Number(lateMinutes) : null;

    let clockInSql = 'clock_in = COALESCE($2, clock_in)';
    if (clockIn === null || clockIn === '') {
      clockInSql = 'clock_in = NULL';
    }

    let clockOutSql = 'clock_out = clock_out';
    const params = [cleanStatus, cleanClockIn, cleanNotes, cleanLate, id];

    if (clockOut !== undefined) {
      if (clockOut === null || clockOut === '') {
        clockOutSql = 'clock_out = NULL, photo_out = NULL, lat_out = NULL, long_out = NULL';
      } else {
        params.push(clockOut);
        clockOutSql = `clock_out = $${params.length}`;
      }
    }

    let extraShiftSql = '';
    if (shiftName) {
      params.push(shiftName);
      extraShiftSql += `, shift_name = $${params.length}`;
    }
    if (shiftId && UUID_REGEX.test(shiftId)) {
      params.push(shiftId);
      extraShiftSql += `, shift_id = $${params.length}`;
    }

    const query = `
      UPDATE hrm_attendances
      SET status = COALESCE($1, status),
          ${clockInSql},
          ${clockOutSql},
          notes = COALESCE($3, notes),
          late_minutes = COALESCE($4, late_minutes),
          is_verified = true,
          is_locked = false,
          is_perimeter_breached = false${extraShiftSql},
          updated_at = NOW()
      WHERE id = $5
      RETURNING *, to_char(attendance_date, 'YYYY-MM') AS _ym;
    `;
    const result = await pool.query(query, params);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Data presensi tidak ditemukan' });
    }

    // Otomatis sinkronisasi used_leave_days pada hrm_profiles secara realtime dari ledger & pengajuan
    const targetUserId = result.rows[0].user_id;
    if (targetUserId) {
      await recalculateUserLeaveUsedDays(pool, targetUserId);
    }

    const payrollSync = await autoSyncPayrollAfterAttendanceChange(pool, result.rows[0]._ym);
    res.json({ success: true, data: result.rows[0], payroll_sync: payrollSync });
  } catch (err) {
    console.error('Manual attendance correct error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/attendances/manual-entry', async (req, res) => {
  try {
    const { userId, attendanceDate, status, clockIn, clockOut, notes, lateMinutes } = req.body;
    if (!userId || !attendanceDate) {
      return res.status(400).json({ success: false, error: 'userId dan attendanceDate wajib diisi' });
    }

    const rawStatus = (status || 'hadir').toLowerCase().trim();
    const canonicalStatus = (rawStatus === 'annual_leave' ? 'cuti' : (rawStatus === 'libur' ? 'off' : (rawStatus === 'permission' ? 'izin' : (rawStatus === 'sick' ? 'sakit' : (rawStatus === 'alpha' ? 'alfa' : rawStatus)))));

    const nonWorkingStatuses = ['off', 'libur', 'cuti', 'annual_leave', 'izin', 'permission', 'sakit', 'sick', 'alfa', 'alpha', 'mangkir'];
    const isNonWorking = nonWorkingStatuses.includes(canonicalStatus);

    let finalClockIn = null;
    let finalClockOut = null;
    let finalLateMinutes = 0;

    if (isNonWorking) {
      finalClockIn = null;
      finalClockOut = null;
      finalLateMinutes = 0;
    } else {
      finalClockIn = clockIn ? clockIn : '07:30:00';
      finalClockOut = clockOut ? clockOut : null;
      finalLateMinutes = canonicalStatus === 'terlambat' ? Number(lateMinutes || 0) : 0;
    }

    // Jika membuat / memperbarui record dengan clock_out IS NULL (shift berjalan),
    // otomatis tutup / reconcile rekaman presensi masa lalu (< attendanceDate) yang masih menggantung
    if (finalClockIn && !finalClockOut) {
      await pool.query(`
        UPDATE hrm_attendances
        SET clock_out = COALESCE(clock_in + INTERVAL '8 hours', '16:30:00'::time),
            auto_closed_type = 'AUTO_CLOCKOUT_RECONCILED',
            updated_at = NOW()
        WHERE user_id = $1 AND attendance_date < $2::date AND clock_out IS NULL;
      `, [userId, attendanceDate]).catch(e => console.warn('[manual-entry Reconcile Warning]:', e.message));
    }

    const existingManualAtt = await pool.query(
      `SELECT id, clock_in FROM hrm_attendances WHERE user_id = $1 AND attendance_date = $2::date ORDER BY created_at DESC LIMIT 1`,
      [userId, attendanceDate]
    );
    const manualNotes = notes || (isNonWorking ? `Disahkan: ${canonicalStatus.toUpperCase()}` : 'Presensi manual divalidasi oleh Superadmin');
    // GUARD: jika existing memiliki clock_in riil dan status baru non-working, pertahankan clock_in.
    const existingHasClockIn = existingManualAtt.rows.length > 0 && existingManualAtt.rows[0].clock_in != null;
    const preserveClockIn = isNonWorking && existingHasClockIn;

    let result;
    if (existingManualAtt.rows.length > 0) {
      if (preserveClockIn) {
        result = await pool.query(`
          UPDATE hrm_attendances
          SET status = $1,
              notes = $4 || ' [clock_in dipertahankan - konflik status vs presensi]',
              is_verified = true,
              is_locked = false,
              is_perimeter_breached = false,
              updated_at = NOW()
          WHERE id = $6
          RETURNING *, to_char(attendance_date, 'YYYY-MM') AS _ym;
        `, [canonicalStatus, finalClockIn, finalClockOut, manualNotes, finalLateMinutes, existingManualAtt.rows[0].id]);
      } else {
        result = await pool.query(`
          UPDATE hrm_attendances
          SET status = $1,
              clock_in = $2,
              clock_out = $3,
              notes = $4,
              late_minutes = $5,
              is_verified = true,
              is_locked = false,
              is_perimeter_breached = false,
              updated_at = NOW()
          WHERE id = $6
          RETURNING *, to_char(attendance_date, 'YYYY-MM') AS _ym;
        `, [canonicalStatus, finalClockIn, finalClockOut, manualNotes, finalLateMinutes, existingManualAtt.rows[0].id]);
      }
    } else {
      result = await pool.query(`
          INSERT INTO hrm_attendances (user_id, attendance_date, status, clock_in, clock_out, notes, late_minutes, is_verified, is_locked, is_perimeter_breached, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, true, false, false, NOW(), NOW())
          RETURNING *, to_char(attendance_date, 'YYYY-MM') AS _ym;
        `, [userId, attendanceDate, canonicalStatus, finalClockIn, finalClockOut, manualNotes, finalLateMinutes]);
    }

    // Otomatis sinkronisasi used_leave_days pada hrm_profiles secara realtime dari ledger & pengajuan
    if (userId) {
      await recalculateUserLeaveUsedDays(pool, userId);
    }

    const payrollSync = await autoSyncPayrollAfterAttendanceChange(pool, result.rows[0]._ym);
    res.json({ success: true, data: result.rows[0], payroll_sync: payrollSync });
  } catch (err) {
    console.error('Manual attendance entry error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── BULK TRANSACTIONAL IMPORT: REKAP SPL MULTIPLIER MATRIX (.xlsx) ──────────
app.post('/api/spl-matrix/import', async (req, res) => {
  const {
    month,
    importAttendance = true,
    importOvertime = true,
    replaceMonthOvertimes = false,
    attendances = [],
    overtimes = [],
    importedByName = 'Super Administrator',
  } = req.body || {};

  if (!month || !/^\d{4}-\d{2}$/.test(String(month))) {
    return res.status(400).json({ success: false, error: 'Format bulan wajib YYYY-MM (misal: 2026-10)' });
  }

  const attList = Array.isArray(attendances) ? attendances : [];
  const otList = Array.isArray(overtimes) ? overtimes : [];

  if ((!importAttendance || attList.length === 0) && (!importOvertime || otList.length === 0)) {
    return res.status(400).json({ success: false, error: 'Tidak ada data presensi maupun lembur yang akan diimpor.' });
  }

  const userIdSet = new Set();
  attList.forEach((a) => { if (a?.userId) userIdSet.add(String(a.userId)); });
  otList.forEach((o) => { if (o?.userId) userIdSet.add(String(o.userId)); });
  const allUserIds = Array.from(userIdSet);

  if (allUserIds.length === 0) {
    return res.status(400).json({ success: false, error: 'Daftar karyawan valid kosong.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Fetch profil lengkap semua karyawan yang terlibat dalam 1 query
    const profRes = await client.query(`
      SELECT p.id, p.full_name, p.nip, p.email, p.operational_group,
             COALESCE(d.name, p.division_name, 'Umum') AS division_name,
             sp.hourly_overtime_rate, sp.base_salary
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
      WHERE p.id = ANY($1::uuid[])
    `, [allUserIds]);

    const profileMap = new Map();
    profRes.rows.forEach((r) => profileMap.set(String(r.id), r));

    const summary = {
      insertedAttendances: 0,
      updatedAttendances: 0,
      insertedOvertimes: 0,
      updatedOvertimes: 0,
      deletedOvertimes: 0,
      skippedPermanentOvertimes: 0,
      skippedUnknownUsers: 0,
      affectedUsersCount: 0,
    };
    const affectedUsers = new Set();
    const affectedAttUsers = new Set();

    // 2. Proses Presensi Harian (Upsert)
    if (importAttendance && attList.length > 0) {
      const nonWorkingStatuses = ['off', 'libur', 'cuti', 'annual_leave', 'izin', 'permission', 'sakit', 'sick', 'alfa', 'alpha', 'mangkir'];
      const seenAttKeys = new Set();

      for (const item of attList) {
        const uid = String(item?.userId || '');
        const attDate = String(item?.attendanceDate || '').slice(0, 10);
        if (!uid || !attDate.startsWith(month) || !profileMap.has(uid)) {
          if (!profileMap.has(uid)) summary.skippedUnknownUsers++;
          continue;
        }
        const dedupKey = `${uid}|${attDate}`;
        if (seenAttKeys.has(dedupKey)) continue;
        seenAttKeys.add(dedupKey);

        const rawStatus = String(item.status || 'hadir').toLowerCase().trim();
        const canonicalStatus =
          rawStatus === 'annual_leave' || rawStatus === 'ct' ? 'cuti'
          : rawStatus === 'libur' || rawStatus === '0' ? 'off'
          : rawStatus === 'permission' || rawStatus === 'i' ? 'izin'
          : rawStatus === 'sick' || rawStatus === 's' || rawStatus === 'sk' ? 'sakit'
          : rawStatus === 'alpha' || rawStatus === 'a' || rawStatus === 'mangkir' ? 'alfa'
          : rawStatus === '1' || rawStatus === 'present' ? 'hadir'
          : rawStatus;

        const isNonWorking = nonWorkingStatuses.includes(canonicalStatus);
        const finalClockIn = isNonWorking ? null : '07:30:00';
        const finalClockOut = isNonWorking ? null : '15:30:00';
        const manualNotes = item.notes || `Impor Excel Rekap SPL (${month}) oleh ${importedByName}`;

        const existingAtt = await client.query(
          `SELECT id, clock_in, clock_out FROM hrm_attendances WHERE user_id = $1 AND attendance_date = $2::date ORDER BY created_at DESC LIMIT 1`,
          [uid, attDate]
        );

        if (existingAtt.rows.length > 0) {
          const hasRealClockIn = existingAtt.rows[0].clock_in != null;
          if (hasRealClockIn) {
            // GUARD: jangan timpa data clock-in riil dengan nilai impor. Lewati baris ini.
            continue;
          } else {
            await client.query(`
              UPDATE hrm_attendances
              SET status = $1,
                  clock_in = $2,
                  clock_out = $3,
                  notes = $4,
                  late_minutes = 0,
                  is_verified = true,
                  is_locked = false,
                  is_perimeter_breached = false,
                  updated_at = NOW()
              WHERE id = $5
            `, [canonicalStatus, finalClockIn, finalClockOut, manualNotes, existingAtt.rows[0].id]);
          }
          summary.updatedAttendances++;
        } else {
          await client.query(`
            INSERT INTO hrm_attendances (
              user_id, attendance_date, status, clock_in, clock_out, notes, late_minutes,
              is_verified, is_locked, is_perimeter_breached, created_at, updated_at
            ) VALUES ($1, $2::date, $3, $4, $5, $6, 0, true, false, false, NOW(), NOW())
          `, [uid, attDate, canonicalStatus, finalClockIn, finalClockOut, manualNotes]);
          summary.insertedAttendances++;
        }

        affectedUsers.add(uid);
        affectedAttUsers.add(uid);
      }

      // Sinkronisasi ulang used_leave_days untuk user yang presensinya berubah
      for (const uid of affectedAttUsers) {
        await recalculateUserLeaveUsedDays(client, uid);
      }
    }

    // 3. Proses Lembur Matriks SPL (dengan Guard 3 Karyawan Tetap + Upsert/Replace)
    if (importOvertime && otList.length > 0) {
      const eligibleOtUserIds = new Set();
      for (const item of otList) {
        const uid = String(item?.userId || '');
        const prof = profileMap.get(uid);
        if (!prof) continue;
        const isPermanent = isExemptFieldOfficer(prof) || String(prof.operational_group || '').toUpperCase() === 'KARYAWAN TETAP';
        if (!isPermanent) eligibleOtUserIds.add(uid);
      }

      // Opsional: Mode Replace Penuh Bulan Ini untuk karyawan yang ada di file Excel
      if (replaceMonthOvertimes && eligibleOtUserIds.size > 0) {
        const monthStart = `${month}-01`;
        const delRes = await client.query(`
          DELETE FROM hrm_overtime_records
          WHERE user_id = ANY($1::uuid[])
            AND date >= $2::date
            AND date < ($2::date + INTERVAL '1 month')
        `, [Array.from(eligibleOtUserIds), monthStart]);
        summary.deletedOvertimes = delRes.rowCount || 0;
      }

      const seenOtKeys = new Set();
      for (const item of otList) {
        const uid = String(item?.userId || '');
        const otDate = String(item?.date || '').slice(0, 10);
        const duration = Number(item?.durationHours || 0);
        if (!uid || !otDate.startsWith(month) || duration <= 0) continue;

        const prof = profileMap.get(uid);
        if (!prof) {
          summary.skippedUnknownUsers++;
          continue;
        }

        // GUARD KERAS: 3 Karyawan Tetap Pimpinan DILARANG memiliki lembur
        const isPermanent = isExemptFieldOfficer(prof) || String(prof.operational_group || '').toUpperCase() === 'KARYAWAN TETAP';
        if (isPermanent) {
          summary.skippedPermanentOvertimes++;
          continue;
        }

        const rawRowKey = String(item.rowKey || 'm2r').toLowerCase();
        const validRowKey = ['m15', 'm2w', 'm2r', 'm3', 'm4'].includes(rawRowKey) ? rawRowKey : 'm2r';
        const dedupKey = `${uid}|${otDate}|${validRowKey}`;
        if (seenOtKeys.has(dedupKey)) continue;
        seenOtKeys.add(dedupKey);

        const mult =
          validRowKey === 'm15' ? 1.5
          : validRowKey === 'm3' ? 3.0
          : validRowKey === 'm4' ? 4.0
          : 2.0;

        const isHolidayOrRelief = Boolean(item.isWeekendHoliday || validRowKey === 'm2r' || validRowKey === 'm3' || validRowKey === 'm4');

        // Hitung tarif resmi per jam (sinkron dengan /admin/payroll: base_salary / 173)
        const baseSalary = Number(prof.base_salary || 4045050);
        const overrideRate = Number(prof.hourly_overtime_rate || 0);
        const officialRate = overrideRate > 0 ? Math.round(overrideRate) : Math.round(baseSalary / 173);

        // Angka pada sel baris pengali Matriks SPL ([M15]/[M2W]/[M2R]/[M3]/[M4]) sudah merupakan jam netto per tier pengali
        // sehingga langsung dikalikan pengalinya agar 100% sinkron antara Lampiran I, Lampiran II, dan Database.
        const effectiveHours = duration;
        const paidHours = Number((effectiveHours * mult).toFixed(2));
        const compensation = Math.round(paidHours * officialRate);

        const rowTag = `[${validRowKey.toUpperCase()}]`;
        const defaultDesc =
          validRowKey === 'm15' ? 'Kelebihan Jam Shift Reguler (Jam ke-1)'
          : validRowKey === 'm2w' ? 'Kelebihan Jam Shift Reguler (Jam ke-2 dst)'
          : validRowKey === 'm2r' ? 'Tugas Pengganti Pos Resmi / Relief'
          : validRowKey === 'm3' ? 'Lembur Hari Libur Resmi Jam Ke-8'
          : 'Lembur Hari Libur Resmi Jam Ke-9+';
        const finalDesc = (item.taskDescription && String(item.taskDescription).trim()) || defaultDesc;
        const finalApprovalNotes = `${rowTag} Diimpor via Excel Rekap SPL oleh ${importedByName}`;

        const endHour = Math.min(23, 7 + Math.floor(duration));
        const endMin = duration % 1 !== 0 ? '30' : '00';
        const startTime = '07:30:00';
        const endTime = `${String(endHour).padStart(2, '0')}:${endMin}:00`;

        // Cek apakah sudah ada record untuk user + tanggal + tier pengali yang sama
        let existingId = null;
        if (!replaceMonthOvertimes) {
          const exRes = await client.query(`
            SELECT id
            FROM hrm_overtime_records
            WHERE user_id = $1 AND date = $2::date
              AND status IN ('pending', 'approved')
              AND (
                COALESCE(approval_notes, '') ILIKE '%' || $3 || '%'
                OR (
                  COALESCE(approval_notes, '') !~* '\\[(M15|M2W|M2R|M3|M4)\\]'
                  AND ABS(COALESCE(rate_multiplier, 0)::numeric - $4::numeric) < 0.01
                )
              )
            ORDER BY (CASE WHEN status = 'approved' THEN 1 ELSE 2 END), created_at DESC
            LIMIT 1
          `, [uid, otDate, rowTag, mult]);
          if (exRes.rows.length > 0) {
            existingId = exRes.rows[0].id;
          }
        }

        if (existingId) {
          await client.query(`
            UPDATE hrm_overtime_records
            SET start_time = $1,
                end_time = $2,
                scheduled_end_time = $3,
                duration_hours = $4,
                approved_hours = $5,
                task_description = $6,
                rate_applied = $7,
                compensation_amount = $8,
                status = 'approved',
                overtime_phase = 'completed',
                approved_by_name = $9,
                approval_notes = $10,
                rate_multiplier = $11,
                updated_at = NOW()
            WHERE id = $12
          `, [startTime, endTime, endTime, duration, duration, finalDesc, officialRate, compensation, importedByName, finalApprovalNotes, mult, existingId]);
          summary.updatedOvertimes++;
        } else {
          await client.query(`
            INSERT INTO hrm_overtime_records (
              user_id, date, start_time, end_time, scheduled_end_time,
              duration_hours, approved_hours, task_description, rate_applied,
              compensation_amount, status, overtime_phase, approved_by_name,
              approval_notes, rate_multiplier
            ) VALUES (
              $1, $2::date, $3, $4, $5,
              $6, $7, $8, $9,
              $10, 'approved', 'completed', $11,
              $12, $13
            )
          `, [uid, otDate, startTime, endTime, endTime, duration, duration, finalDesc, officialRate, compensation, importedByName, finalApprovalNotes, mult]);
          summary.insertedOvertimes++;
        }

        affectedUsers.add(uid);
      }
    }

    summary.affectedUsersCount = affectedUsers.size;
    await client.query('COMMIT');

    res.json({
      success: true,
      data: summary,
      message: `Impor SPL ${month} berhasil: ${summary.insertedAttendances + summary.updatedAttendances} presensi & ${summary.insertedOvertimes + summary.updatedOvertimes} lembur tersinkron ke database.`,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[SPL Matrix Bulk Import Error]:', err);
    res.status(500).json({ success: false, error: err.message || 'Gagal mengimpor data SPL Matrix' });
  } finally {
    client.release();
  }
});

// ─── DISCIPLINARY & SURAT PERINGATAN (SP 1, 2, 3) API ───────────────────────
app.get('/api/disciplinary', async (req, res) => {
  try {
    const query = `
      SELECT d.*, 
             p.full_name as user_name, 
             p.nip as user_nip, 
             div.name as division_name,
             p.avatar_url as user_avatar
      FROM hrm_disciplinary_records d
      LEFT JOIN hrm_profiles p ON d.user_id = p.id
      LEFT JOIN hrm_divisions div ON p.division_id = div.id
      ORDER BY d.violation_date DESC, d.created_at DESC;
    `;
    const result = await pool.query(query);
    res.json({
      success: true,
      data: result.rows.map((d) => ({
        id: d.id,
        userId: d.user_id,
        userName: d.user_name || 'Karyawan',
        userNip: d.user_nip || '',
        divisionName: d.division_name || '-',
        spType: d.sp_type,
        letterNumber: d.letter_number || '',
        violationDate: d.violation_date ? new Date(d.violation_date).toISOString().split('T')[0] : '',
        violationType: d.violation_type || 'Kedisiplinan',
        description: d.description || '',
        sanction: d.sanction || '',
        issuedBy: d.issued_by,
        issuedByName: d.issued_by_name || 'Super Administrator',
        validUntil: d.valid_until ? new Date(d.valid_until).toISOString().split('T')[0] : '',
        status: d.status || 'active',
        notes: d.notes || '',
        createdAt: d.created_at,
        updatedAt: d.updated_at,
      })),
    });
  } catch (err) {
    console.error('Get disciplinary error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/disciplinary', async (req, res) => {
  try {
    const {
      userId,
      spType,
      letterNumber,
      violationDate,
      violationType,
      description,
      sanction,
      issuedBy,
      issuedByName,
      validUntil,
      status,
      notes,
    } = req.body;

    if (!userId || !spType || !description) {
      return res.status(400).json({ success: false, error: 'userId, spType, dan description wajib diisi' });
    }

    const query = `
      INSERT INTO hrm_disciplinary_records (
        user_id, sp_type, letter_number, violation_date, violation_type, 
        description, sanction, issued_by, issued_by_name, valid_until, 
        status, notes, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NOW())
      RETURNING *;
    `;
    const result = await pool.query(query, [
      userId,
      spType,
      letterNumber || `SP-${Date.now().toString().slice(-4)}/FRP/${new Date().getFullYear()}`,
      violationDate || new Date().toISOString().split('T')[0],
      violationType || 'Kedisiplinan',
      description,
      sanction || 'Peringatan tertulis',
      issuedBy || null,
      issuedByName || 'Super Administrator',
      validUntil || null,
      status || 'active',
      notes || '',
    ]);

    // Send in-app notification to employee
    try {
      await pool.query(
        `
        INSERT INTO hrm_notifications (user_id, title, message, type, link, metadata, created_at)
        VALUES ($1, $2, $3, 'disciplinary', '/riwayat', $4, NOW())
      `,
        [
          userId,
          `Pemberitahuan Sanksi Kedisiplinan (${spType.toUpperCase()})`,
          `Anda menerima ${spType.toUpperCase()} terkait: ${description}`,
          JSON.stringify({ spType, violationDate, letterNumber }),
        ]
      );
    } catch (notifErr) {
      console.error('Error sending SP notification:', notifErr.message);
    }

    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error('Create disciplinary error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/disciplinary/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status, notes } = req.body;
    const query = `
      UPDATE hrm_disciplinary_records
      SET status = $1,
          notes = COALESCE($2, notes),
          updated_at = NOW()
      WHERE id = $3
      RETURNING *;
    `;
    const result = await pool.query(query, [status, notes, id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Data pelanggaran tidak ditemukan' });
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error('Update disciplinary status error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/disciplinary/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await pool.query('DELETE FROM hrm_disciplinary_records WHERE id = $1', [id]);
    res.json({ success: true, message: 'Data pelanggaran berhasil dihapus' });
  } catch (err) {
    console.error('Delete disciplinary error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── KPI & PERFORMANCE APPRAISAL API ─────────────────────────────────────────
app.get('/api/kpi', async (req, res) => {
  try {
    const { month } = req.query;
    let query = `
      SELECT k.*, 
             p.full_name as user_name, 
             p.nip as user_nip, 
             div.name as division_name,
             p.avatar_url as user_avatar
      FROM hrm_employee_kpi k
      LEFT JOIN hrm_profiles p ON k.user_id = p.id
      LEFT JOIN hrm_divisions div ON p.division_id = div.id
    `;
    const params = [];
    if (month) {
      query += ` WHERE k.period_month = $1`;
      params.push(month);
    }
    query += ` ORDER BY k.period_month DESC, k.final_score DESC;`;
    const result = await pool.query(query, params);
    res.json({
      success: true,
      data: result.rows.map((k) => ({
        id: k.id,
        userId: k.user_id,
        userName: k.user_name || 'Karyawan',
        userNip: k.user_nip || '',
        divisionName: k.division_name || '-',
        periodMonth: k.period_month,
        attendanceScore: k.attendance_score !== null && k.attendance_score !== undefined ? Number(k.attendance_score) : 0,
        operationalScore: k.operational_score !== null && k.operational_score !== undefined ? Number(k.operational_score) : 0,
        competencyScore: k.competency_score !== null && k.competency_score !== undefined ? Number(k.competency_score) : 0,
        finalScore: k.final_score !== null && k.final_score !== undefined ? Number(k.final_score) : 0,
        grade: k.grade || 'D',
        evaluatorId: k.evaluator_id,
        evaluatorName: k.evaluator_name || 'Super Administrator',
        feedback: k.feedback || '',
        status: k.status || 'final',
        createdAt: k.created_at,
        updatedAt: k.updated_at,
      })),
    });
  } catch (err) {
    console.error('Get KPI error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/kpi', async (req, res) => {
  try {
    const {
      userId,
      periodMonth,
      attendanceScore,
      operationalScore,
      competencyScore,
      finalScore,
      grade,
      evaluatorId,
      evaluatorName,
      feedback,
      status,
    } = req.body;

    if (!userId || !periodMonth) {
      return res.status(400).json({ success: false, error: 'userId dan periodMonth wajib diisi' });
    }

    const query = `
      INSERT INTO hrm_employee_kpi (
        user_id, period_month, attendance_score, operational_score, 
        competency_score, final_score, grade, evaluator_id, evaluator_name, 
        feedback, status, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW(), NOW())
      ON CONFLICT (user_id, period_month) DO UPDATE
      SET attendance_score = EXCLUDED.attendance_score,
          operational_score = EXCLUDED.operational_score,
          competency_score = EXCLUDED.competency_score,
          final_score = EXCLUDED.final_score,
          grade = EXCLUDED.grade,
          evaluator_id = EXCLUDED.evaluator_id,
          evaluator_name = EXCLUDED.evaluator_name,
          feedback = EXCLUDED.feedback,
          status = EXCLUDED.status,
          updated_at = NOW()
      RETURNING *;
    `;
    const result = await pool.query(query, [
      userId,
      periodMonth,
      attendanceScore ?? 100,
      operationalScore ?? 85,
      competencyScore ?? 85,
      finalScore ?? 88,
      grade ?? 'A',
      evaluatorId || null,
      evaluatorName || 'Super Administrator',
      feedback || 'Performa kerja memuaskan dan memenuhi standar operasional.',
      status || 'final',
    ]);
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error('Save KPI error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/kpi/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await pool.query('DELETE FROM hrm_employee_kpi WHERE id = $1', [id]);
    res.json({ success: true, message: 'Data evaluasi KPI berhasil dihapus' });
  } catch (err) {
    console.error('Delete KPI error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Worker: Sinkronisasi 512-dimensi InsightFace Embedding untuk seluruh karyawan terdaftar
async function syncAllUserBiometricEmbeddings() {
  try {
    const res = await pool.query(
      "SELECT id, full_name, email, face_enrolled_photo FROM hrm_profiles WHERE (face_embedding IS NULL OR array_length(face_embedding, 1) = 0) AND face_enrolled_photo IS NOT NULL AND length(face_enrolled_photo) > 100"
    );
    if (res.rows.length === 0) {
      console.log('[InsightFace AI] Seluruh profil karyawan terdaftar telah memiliki vektor biometrik 512-dimensi.');
      return;
    }
    console.log(`[InsightFace AI] Menemukan ${res.rows.length} profil karyawan yang belum memiliki vektor 512-dimensi. Memproses via hrm-face-ai (port 5001)...`);
    for (const row of res.rows) {
      try {
        const aiRes = await fetch(`${FACE_AI_URL}/extract-embedding-json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image_base64: row.face_enrolled_photo })
        });
        if (aiRes.ok) {
          const data = await aiRes.json();
          if (data.success && Array.isArray(data.embedding) && data.embedding.length === 512) {
            await pool.query('UPDATE hrm_profiles SET face_embedding = $1 WHERE id = $2', [data.embedding, row.id]);
            console.log(`[InsightFace AI] Sukses mengekstrak & menyimpan 512D vektor biometrik untuk ${row.full_name} (${row.email})`);
          }
        }
      } catch (err) {
        console.warn(`[InsightFace AI] Gagal mengekstrak vektor untuk ${row.email}:`, err.message);
      }
    }
  } catch (err) {
    console.warn('[InsightFace AI] Worker error:', err.message);
  }
}

// ─── 17. SUBMIT LAPORAN KELUAR AREA & AUTO-FILL JAM PULANG STANDAR ───
app.post('/api/attendances/submit-breach-report', async (req, res) => {
  const { userId, notes, latitude, longitude } = req.body;
  if (!userId || !notes || !notes.trim()) {
    return res.status(400).json({ success: false, error: 'User ID dan alasan pelaporan wajib diisi.' });
  }

  try {
    // 1. Ambil data profil karyawan
    const profRes = await pool.query(
      `SELECT p.*, s.name as shift_name, s.start_time, s.end_time, s.is_cross_day, d.name as division_name,
              kr.phone as korlap_phone, kr.full_name as korlap_name
       FROM hrm_profiles p
       LEFT JOIN hrm_shifts s ON p.shift_id = s.id
       LEFT JOIN hrm_divisions d ON p.division_id = d.id
       LEFT JOIN hrm_profiles kr ON p.kepala_regu_id = kr.id
       WHERE p.id = $1 LIMIT 1;`,
      [userId]
    );

    if (profRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Karyawan tidak ditemukan.' });
    }
    const prof = profRes.rows[0];

    // 2. Ambil presensi hari ini
    const todayRes = await pool.query(
      `SELECT * FROM hrm_attendances
       WHERE user_id = $1 AND attendance_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date
       ORDER BY created_at DESC LIMIT 1;`,
      [userId]
    );

    if (todayRes.rows.length === 0 || !todayRes.rows[0].clock_in) {
      return res.status(400).json({ success: false, error: 'Anda belum melakukan presensi masuk hari ini.' });
    }

    const todayAtt = todayRes.rows[0];

    // 3. Tentukan jam pulang standar shift
    const defaultEndTime = prof.custom_end_time || (prof.end_time ? prof.end_time.substring(0, 5) : '16:30');
    const clockOutTimeStr = defaultEndTime.length === 5 ? `${defaultEndTime}:00` : defaultEndTime;

    // Hitung estimasi durasi kerja
    const [inH, inM] = (todayAtt.clock_in || '08:00:00').split(':').map(Number);
    const [outH, outM] = clockOutTimeStr.split(':').map(Number);
    let workDur = (outH * 60 + outM) - (inH * 60 + inM);
    if (prof.is_cross_day && workDur < 0) workDur += 24 * 60;
    workDur = Math.max(0, workDur);

    const reportNoteFull = `[PELAPORAN KELUAR AREA: ${notes.trim()}]`;
    const updatedNotes = todayAtt.notes ? `${todayAtt.notes} | ${reportNoteFull}` : reportNoteFull;

    // 4. Update presensi di database: isi clock_out, buka kunci, simpan alasan
    await pool.query(
      `UPDATE hrm_attendances SET
         clock_out = $1,
         lat_out = COALESCE($2, lat_out),
         long_out = COALESCE($3, long_out),
         work_duration_minutes = $4,
         status = 'present',
         is_locked = false,
         notes = $5,
         breach_report_notes = $6,
         breach_reported_at = NOW(),
         auto_closed_type = 'BREACH_SELF_REPORTED',
         updated_at = NOW()
       WHERE id = $7;`,
      [
        clockOutTimeStr,
        latitude != null ? parseFloat(latitude) : null,
        longitude != null ? parseFloat(longitude) : null,
        workDur,
        updatedNotes,
        notes.trim(),
        todayAtt.id
      ]
    );

    // Buka status out of bounds pada profil
    await pool.query(
      `UPDATE hrm_profiles SET
         is_out_of_bounds = false,
         out_of_bounds_distance = 0,
         updated_at = NOW()
       WHERE id = $1;`,
      [userId]
    );

    // 5. Format waktu WITA untuk WhatsApp
    const nowWita = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().replace('T', ' ').substring(0, 19) + ' WITA';

    // 6. Cek apakah termasuk 3 Petugas Lapangan Khusus
    const isSpecialOfficer = isLeadershipSpecialFieldOfficer(prof);

    if (isSpecialOfficer) {
      // Dispatch WhatsApp ke Dirut, Pimpinan, dan Superadmin (Tembusan)
      const waSpecialMsg =
`📝 *LAPORAN KELUAR AREA & KONFIRMASI KEPULANGAN*
*PT. FAWWAZ RESKI PERWIRA*

👤 Petugas Khusus: *${prof.full_name}*
🆔 NIP: *${prof.nip || '-'}*
🏢 Divisi: *${prof.division_name || 'Petugas Lapangan'}*
🕒 Jam Pulang Standar: *${defaultEndTime} WITA* (Tercatat Otomatis)
⏰ Waktu Pelaporan: ${nowWita}

📄 *Alasan / Klarifikasi Petugas:*
_"${notes.trim()}"_

✅ Status presensi kepulangan telah tercatat di sistem dan kunci presensi telah dibuka.
Tembusan: Direktur Utama, Pimpinan & Superadmin.`;

      // 1. Dirut: 082291998026
      await sendWhatsAppAlert({ phone: '082291998026', message: waSpecialMsg }).catch(e => console.error('[WA Dirut Breach Report Error]:', e.message));
      // 2. Pimpinan: 082192755755
      await sendWhatsAppAlert({ phone: '082192755755', message: waSpecialMsg }).catch(e => console.error('[WA Pimpinan Breach Report Error]:', e.message));
      // 3. Superadmin: 081355904897
      await sendWhatsAppAlert({ phone: '081355904897', message: waSpecialMsg }).catch(e => console.error('[WA Superadmin Breach Report Error]:', e.message));

    } else {
      // Dispatch WhatsApp untuk Karyawan Reguler ke Korlap, K3, dan Admin
      const waRegularMsg =
`📝 *LAPORAN KELUAR AREA & KONFIRMASI KEPULANGAN*
*PT. FAWWAZ RESKI PERWIRA*

👤 Karyawan: *${prof.full_name}*
🆔 NIP: *${prof.nip || '-'}*
🏢 Divisi: *${prof.division_name || '-'}*
🕒 Jam Pulang Standar: *${defaultEndTime} WITA* (Tercatat Otomatis)
⏰ Waktu Pelaporan: ${nowWita}

📄 *Alasan / Keterangan:*
_"${notes.trim()}"_

✅ Jam kepulangan standar telah tercatat di sistem presensi.
Tembusan: Korlap, K3 & Admin HRD.`;

      // Admin HRD: 081355904897
      await sendWhatsAppAlert({ phone: '081355904897', message: waRegularMsg }).catch(e => console.error('[WA Admin Breach Report Error]:', e.message));

      // Jika ada nomor Korlap
      if (prof.korlap_phone) {
        await sendWhatsAppAlert({ phone: prof.korlap_phone, message: waRegularMsg }).catch(e => console.error('[WA Korlap Breach Report Error]:', e.message));
      }

      // Cari nomor K3 di database jika ada
      const k3Res = await pool.query(
        `SELECT p.phone FROM hrm_profiles p
         JOIN hrm_roles r ON p.role_id = r.id
         WHERE (r.name ILIKE '%k3%' OR r.label ILIKE '%k3%' OR p.job_title ILIKE '%k3%') AND p.phone IS NOT NULL AND p.phone != ''
         LIMIT 3;`
      ).catch(() => ({ rows: [] }));

      for (const k3Row of k3Res.rows) {
        if (k3Row.phone && k3Row.phone !== '081355904897' && k3Row.phone !== prof.korlap_phone) {
          await sendWhatsAppAlert({ phone: k3Row.phone, message: waRegularMsg }).catch(e => console.error('[WA K3 Breach Report Error]:', e.message));
        }
      }
    }

    res.json({
      success: true,
      message: `Laporan berhasil dikirim. Jam pulang standar (${defaultEndTime} WITA) telah otomatis tercatat di sistem.`,
      clockOut: clockOutTimeStr,
      workDurationMinutes: workDur
    });
  } catch (err) {
    console.error('[submit-breach-report Error]:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 18. AUTO-CLOSE SERVICE: AUTO-CLOCK OUT OTOMATIS (OPSI 2) ───
// Menutup presensi pulang secara otomatis di jam akhir shift bagi karyawan yang:
// a) Sudah lewat jam shift >= 2 jam (diffMins >= 120), ATAU
// b) Terdeteksi di luar area kerja (is_out_of_bounds) setelah jam shift usai, ATAU
// ⚡ STANDAR JAM BAKU SHIFT PT FRP (Shift I = 8 jam, Shift II = 7 jam, Shift III = 9 jam)
// Durasi lembur otomatis yang melekat pada shift tidak boleh melebihi/mengurangi jam baku shift.
const STANDARD_SHIFT_META_BY_CODE = {
  P: { hours: 8, start: '07:30', end: '15:30' },
  S: { hours: 7, start: '15:30', end: '22:30' },
  M: { hours: 9, start: '22:30', end: '07:30' },
  DAY: { hours: 8, start: '07:30', end: '16:30' },
  'DAY-PIM': { hours: 8, start: '08:00', end: '16:00' },
  'P-PP': { hours: 8, start: '08:00', end: '16:00' },
  'S-PP': { hours: 8, start: '16:00', end: '23:59' },
  PAOTERE: { hours: 16, start: '08:00', end: '23:59' },
  SHIFTKOO: { hours: 8, start: '08:00', end: '16:00' },
};

function normalizeStandardShiftCode(code) {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return '';
  if (c === 'P' || c === '1' || c === 'SHIFT I' || c === 'SHIFT 1' || c === 'SHIFT1' || c === 'SHF-I') return 'P';
  if (c === 'S' || c === '2' || c === 'SHIFT II' || c === 'SHIFT 2' || c === 'SHIFT2' || c === 'SHF-II') return 'S';
  if (c === 'M' || c === '3' || c === 'SHIFT III' || c === 'SHIFT 3' || c === 'SHIFT3' || c === 'SHF-III') return 'M';
  if (c.startsWith('DAY-PIM') || c.includes('PIMPINAN')) return 'DAY-PIM';
  if (c.startsWith('DAY')) return 'DAY';
  if (c === 'P-PP' || c.includes('PACKING I')) return 'P-PP';
  if (c === 'S-PP' || c.includes('PACKING II')) return 'S-PP';
  if (c.includes('PAOTERE')) return 'PAOTERE';
  if (c.includes('KOORDINATOR')) return 'SHIFTKOO';
  return c;
}

function formatShiftClock(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  return s.slice(0, 5);
}

// Resolusi jam standar shift karyawan pada tanggal tertentu (jadwal roster diutamakan, lalu shift profil).
async function resolveEmployeeShiftStandardForDate(userId, dateStr) {
  const dateKey = normalizeHolidayDateKey(dateStr);
  try {
    if (dateKey) {
      const schedRes = await pool.query(
        `SELECT shift_code, shift_name, start_time, end_time, duration_hours, is_off
         FROM hrm_employee_schedules
         WHERE user_id = $1 AND schedule_date = $2::date LIMIT 1`,
        [userId, dateKey]
      );
      const sched = schedRes.rows[0];
      const rawCode = String(sched?.shift_code || '').toUpperCase().trim();
      if (sched && !sched.is_off && rawCode && rawCode !== 'OFF' && rawCode !== 'LIBUR') {
        const code = normalizeStandardShiftCode(rawCode);
        const meta = STANDARD_SHIFT_META_BY_CODE[code];
        let hours = Number(sched.duration_hours) > 0 ? Number(sched.duration_hours) : (meta?.hours || 8);
        if (code === 'DAY' || code === 'DAY-PIM') hours = 8;
        return {
          hours,
          start: formatShiftClock(sched.start_time) || meta?.start || '',
          end: formatShiftClock(sched.end_time) || meta?.end || '',
          code,
          shiftName: sched.shift_name || '',
        };
      }
    }

    const profRes = await pool.query(
      `SELECT ps.code, ps.name, ps.start_time, ps.end_time
       FROM hrm_profiles p
       LEFT JOIN hrm_shifts ps ON ps.id = p.shift_id
       WHERE p.id = $1 LIMIT 1`,
      [userId]
    );
    const prof = profRes.rows[0];
    if (prof && prof.code) {
      const code = normalizeStandardShiftCode(prof.code);
      const meta = STANDARD_SHIFT_META_BY_CODE[code];
      const hours = meta?.hours || 8;
      return {
        hours,
        start: meta?.start || formatShiftClock(prof.start_time),
        end: meta?.end || formatShiftClock(prof.end_time),
        code,
        shiftName: prof.name || '',
      };
    }
  } catch (err) {
    console.warn('[ShiftStandard] Gagal resolve standar shift:', err.message);
  }
  return null;
}

// ⚡ AUTO-LEMBUR KHUSUS PACKING PLANT (FR07077, FR07080) & MATCHING PAOTERE (FR07078, FR07079)
// Hari biasa TIDAK ada lembur otomatis (hanya 2 shift: Shift I 08:00-16:00 & Shift II 16:00-24:00, tanpa Shift III).
// Auto-lembur HANYA berlaku jika masuk bertepatan dengan Tanggal Merah / Hari Raya Nasional (hrm_national_holidays) -> otomatis hitung lembur 2.0x tanpa pengajuan SPKL.
async function syncPackingPlantPaotereAutoOvertime(userId, attDateStr, clockInStr, clockOutStr) {
  if (!userId || !attDateStr || !clockOutStr) return;

  const profRes = await pool.query(`
    SELECT p.id, p.nip, p.full_name, d.name AS division_name,
           COALESCE(sp.base_salary, 4045050) AS base_salary
    FROM hrm_profiles p
    LEFT JOIN hrm_divisions d ON d.id = p.division_id
    LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
    WHERE p.id = $1 LIMIT 1
  `, [userId]);
  const emp = profRes.rows[0];
  if (!emp) return;

  const nipUp = String(emp.nip || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const divLow = String(emp.division_name || '').toLowerCase();
  const isPackingPlant = divLow.includes('pack') || nipUp === 'FR07077' || nipUp === 'FR07080';
  const isPaotere = divLow.includes('paotere') || nipUp === 'FR07078' || nipUp === 'FR07079';
  if (!isPackingPlant && !isPaotere) return;

  // Pastikan bukan 3 karyawan tetap non-lembur
  if (nipUp === 'FRP07065' || nipUp === 'FR07066' || nipUp === 'FRP07046') return;

  // Cek apakah tanggal presensi adalah Tanggal Merah / Hari Raya Nasional — jika BUKAN, tidak ada lembur otomatis
  const holRes = await pool.query(
    `SELECT holiday_name FROM hrm_national_holidays WHERE holiday_date = $1::date LIMIT 1`,
    [attDateStr]
  ).catch(() => ({ rows: [] }));
  if (holRes.rows.length === 0) return;

  const holidayName = String(holRes.rows[0].holiday_name || 'Hari Libur Nasional');

  const parseHM = (str, fallback) => {
    const clean = String(str || fallback || '08:00').slice(0, 5);
    const [h, m] = clean.split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return 480;
    if (h === 23 && m >= 58) return 1440;
    return h * 60 + m;
  };

  const baseSalary = Number(emp.base_salary) > 0 ? Number(emp.base_salary) : 4045050;
  const officialRate = Math.round(baseSalary / 173);

  const inMins = parseHM(clockInStr, '08:00');
  const outMins = parseHM(clockOutStr, '16:00');

  let diffMins = outMins - inMins;
  if (diffMins < 0) diffMins += 1440;
  const realHours = Math.min(16, Math.round((diffMins / 60) * 10) / 10);
  if (realHours < 0.5) return;

  // Jam lembur mengikuti durasi baku shift (Shift I 8j, Shift II 7j, Shift III 9j, dll), bukan selisih ceklok.
  const standardShift = await resolveEmployeeShiftStandardForDate(userId, attDateStr);
  const effectiveHours = standardShift?.hours > 0 ? standardShift.hours : Math.min(16, realHours);
  const breakDed = effectiveHours > 1 ? 1 : 0;
  const payHours = Math.max(0, effectiveHours - breakDed) * 2.0;
  const comp = Math.round(payHours * officialRate);
  const rateMultiplier = 2.0;
  const otStart = standardShift?.start || String(clockInStr || '08:00').slice(0, 5);
  const otEnd = standardShift?.end || (outMins >= 1440 ? '23:59' : String(clockOutStr).slice(0, 5));
  const sourceTag = 'auto_national_holiday';
  const taskDesc = `[TANGGAL MERAH] Lembur Otomatis Hari Libur Nasional (${holidayName})`;
  const approverName = 'Sistem Otomatis (Tanggal Merah Nasional)';

  // Anti-Duplicate Guard: cek jika sudah ada SPKL approved di tanggal yang sama
  const existingRes = await pool.query(
    `SELECT id, source FROM hrm_overtime_records
     WHERE user_id = $1 AND date = $2::date AND status = 'approved'
     ORDER BY created_at DESC LIMIT 1`,
    [userId, attDateStr]
  );

  if (existingRes.rows.length > 0) {
    const ex = existingRes.rows[0];
    if (ex.source === sourceTag) {
      await pool.query(
        `UPDATE hrm_overtime_records SET
           start_time = $1::time,
           end_time = $2::time,
           scheduled_end_time = $2,
           duration_hours = $3,
           approved_hours = $3,
           rate_applied = $4,
           compensation_amount = $5,
           rate_multiplier = $6,
           task_description = $7,
           updated_at = NOW()
         WHERE id = $8`,
        [otStart, otEnd, effectiveHours, officialRate, comp, rateMultiplier, taskDesc, ex.id]
      );
    }
    return;
  }

  await pool.query(
    `INSERT INTO hrm_overtime_records (
       user_id, date, start_time, end_time, scheduled_end_time,
       duration_hours, approved_hours, task_description,
       rate_applied, compensation_amount, status,
       overtime_phase, approved_by_name, approval_notes, rate_multiplier, source
     ) VALUES ($1, $2::date, $3::time, $4::time, $4, $5, $5, $6, $7, $8, 'approved', 'post_shift', $9, $10, $11, $12)`,
    [
      userId, attDateStr, otStart, otEnd,
      effectiveHours, taskDesc,
      officialRate, comp,
      approverName,
      `Auto-lembur Tanggal Merah: ${holidayName}`,
      rateMultiplier, sourceTag,
    ]
  );
  console.log(`[Auto-OT] ${emp.full_name} (${emp.nip}) ${attDateStr} ${otStart}-${otEnd} (${effectiveHours}j, Rp ${comp.toLocaleString('id-ID')}) [${sourceTag}]`);
}

// ⚡ AUTO-LEMBUR DAY SHIFT PADA CUTI BERSAMA & NATAL 24-25 DESEMBER 2026
// Jika karyawan Day Shift tetap masuk pada tanggal merah tersebut, presensinya otomatis dihitung lembur 2.0x.
const DAY_SHIFT_AUTO_OVERTIME_DATES = new Set(['2026-12-24', '2026-12-25']);
// Hari libur nasional (25 Des 2026 - Hari Raya Natal): SEMUA karyawan resmi yang tetap masuk otomatis dihitung lembur 2.0x.
const ALL_STAFF_HOLIDAY_AUTO_OVERTIME_DATES = new Set(['2026-12-25']);
// Cuti bersama khusus Day Shift (bukan hari libur nasional): Day Shift OFF, shift lain tetap normal.
const DAY_SHIFT_CUTI_BERSAMA_DATES = new Set(['2026-12-24']);

function normalizeHolidayDateKey(value) {
  if (!value) return '';
  if (typeof value === 'string') {
    const m = value.match(/(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
    return '';
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return '';
}

async function syncDayShiftHolidayAutoOvertime(userId, attDateStr, clockInStr, clockOutStr) {
  if (!userId || !attDateStr || !clockOutStr) return;
  const dateKey = normalizeHolidayDateKey(attDateStr);
  if (!DAY_SHIFT_AUTO_OVERTIME_DATES.has(dateKey)) return;

  const profRes = await pool.query(`
    SELECT p.id, p.nip, p.full_name, p.overtime_eligible, p.operational_group,
           d.name AS division_name, s.code AS shift_code, s.name AS shift_name,
           COALESCE(sp.hourly_overtime_rate, 0) AS hourly_rate,
           COALESCE(sp.base_salary, 4045050) AS base_salary
    FROM hrm_profiles p
    LEFT JOIN hrm_divisions d ON d.id = p.division_id
    LEFT JOIN hrm_shifts s ON s.id = p.shift_id
    LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
    WHERE p.id = $1 LIMIT 1
  `, [userId]);
  const emp = profRes.rows[0];
  if (!emp) return;

  // Kecualikan 3 karyawan tetap non-lembur (Aslam, Samsi, Takdir) — helper ini sudah menjaga nama Rusli/FR07066
  if (isLeadershipSpecialFieldOfficer({ id: emp.id, nip: emp.nip, full_name: emp.full_name })) return;

  // Hari libur nasional (25 Des): berlaku untuk semua karyawan. Cuti bersama (24 Des): hanya Day Shift.
  const isAllStaffHoliday = ALL_STAFF_HOLIDAY_AUTO_OVERTIME_DATES.has(dateKey);

  let isDayShift = String(emp.shift_code || '').toUpperCase().startsWith('DAY') ||
    String(emp.shift_name || '').toLowerCase().includes('day shift');
  if (!isDayShift && !isAllStaffHoliday) {
    const schedRes = await pool.query(
      `SELECT shift_code, shift_name, notes FROM hrm_employee_schedules
       WHERE user_id = $1 AND schedule_date = $2::date LIMIT 1`,
      [userId, dateKey]
    );
    const sched = schedRes.rows[0];
    const schedText = `${sched?.shift_code || ''} ${sched?.shift_name || ''} ${sched?.notes || ''}`.toLowerCase();
    isDayShift = schedText.includes('day shift') || String(sched?.shift_code || '').toUpperCase() === 'DAY';
  }
  if (!isDayShift && !isAllStaffHoliday) return;

  // Hanya personil resmi PT FRP yang berhak lembur (bukan admin/direksi/akun non-operasional)
  if (!isOfficialFrEmployee(emp)) return;
  const groupUp = String(emp.operational_group || '').toUpperCase();
  const isEligible = emp.overtime_eligible === true || ['SHIPMENT', 'RUMAH TANGGA'].includes(groupUp);
  if (!isEligible) return;

  const parseHM = (str, fallback) => {
    const clean = String(str || fallback || '07:30').slice(0, 5);
    const [h, m] = clean.split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return 450;
    if (h === 23 && m >= 58) return 1440;
    return h * 60 + m;
  };

  const inMins = parseHM(clockInStr, '07:30');
  const outMins = parseHM(clockOutStr, '16:30');
  let diffMins = outMins - inMins;
  if (diffMins < 0) diffMins += 1440;
  const realHours = Math.min(16, Math.round((diffMins / 60) * 10) / 10);
  if (realHours < 0.5) return;

  // Jam lembur mengikuti durasi baku shift (Shift I 8j, Shift II 7j, Shift III 9j, dll), bukan selisih ceklok.
  const standardShift = await resolveEmployeeShiftStandardForDate(userId, dateKey);
  const effectiveHours = standardShift?.hours > 0 ? standardShift.hours : realHours;

  const divUpper = String(emp.division_name || '').toUpperCase();
  const isRumahTangga = groupUp === 'RUMAH TANGGA' || divUpper.includes('WISMA') || divUpper.includes('RUMAH TANGGA');
  const isTimbanganOrSegel = divUpper.includes('TIMBANGAN') || divUpper.includes('SEGEL');
  const breakDed = (!isRumahTangga && !isTimbanganOrSegel && effectiveHours > 1) ? 1 : 0;
  const payHours = Math.max(0, effectiveHours - breakDed) * 2.0;

  const baseSalary = Number(emp.base_salary) > 0 ? Number(emp.base_salary) : 4045050;
  const hourlyRate = Number(emp.hourly_rate) > 0 ? Math.round(Number(emp.hourly_rate)) : Math.round(baseSalary / 173);
  const comp = Math.round(payHours * hourlyRate);
  const rateMultiplier = 2.0;
  const otStart = standardShift?.start || String(clockInStr || '07:30').slice(0, 5);
  const otEnd = standardShift?.end || (outMins >= 1440 ? '23:59' : String(clockOutStr).slice(0, 5));
  const holidayLabel = dateKey === '2026-12-24' ? 'Cuti Bersama Khusus Day Shift' : 'Hari Raya Natal';
  const sourceTag = isDayShift ? 'auto_day_shift_holiday' : 'auto_presensi_hari_raya';
  const taskDesc = isDayShift
    ? `[TANGGAL MERAH] Lembur Otomatis Day Shift (${holidayLabel})`
    : `[TANGGAL MERAH] Lembur Otomatis Hari Libur Nasional (${holidayLabel})`;
  const approverName = isDayShift
    ? 'Sistem Otomatis (Day Shift Tanggal Merah)'
    : 'Sistem Otomatis (Tanggal Merah Nasional)';

  // Anti-Duplicate Guard: cek jika sudah ada SPKL approved di tanggal yang sama
  const existingRes = await pool.query(
    `SELECT id, source FROM hrm_overtime_records
     WHERE user_id = $1 AND date = $2::date AND status = 'approved'
     ORDER BY created_at DESC LIMIT 1`,
    [userId, dateKey]
  );

  if (existingRes.rows.length > 0) {
    const ex = existingRes.rows[0];
    if (ex.source === sourceTag) {
      await pool.query(
        `UPDATE hrm_overtime_records SET
           start_time = $1::time,
           end_time = $2::time,
           scheduled_end_time = $2,
           duration_hours = $3,
           approved_hours = $3,
           rate_applied = $4,
           compensation_amount = $5,
           rate_multiplier = $6,
           task_description = $7,
           updated_at = NOW()
         WHERE id = $8`,
        [otStart, otEnd, effectiveHours, hourlyRate, comp, rateMultiplier, taskDesc, ex.id]
      );
    }
    return;
  }

  await pool.query(
    `INSERT INTO hrm_overtime_records (
       user_id, date, start_time, end_time, scheduled_end_time,
       duration_hours, approved_hours, task_description,
       rate_applied, compensation_amount, status,
       overtime_phase, approved_by_name, approval_notes, rate_multiplier, source
     ) VALUES ($1, $2::date, $3::time, $4::time, $4, $5, $5, $6, $7, $8, 'approved', 'post_shift', $9, $10, $11, $12)`,
    [
      userId, dateKey, otStart, otEnd,
      effectiveHours, taskDesc,
      hourlyRate, comp,
      approverName,
      isDayShift
        ? `Auto-lembur Day Shift pada ${holidayLabel}`
        : `Auto-lembur Tanggal Merah: ${holidayLabel}`,
      rateMultiplier, sourceTag,
    ]
  );
  console.log(`[Auto-OT${isDayShift ? ' DayShift' : ''}] ${emp.full_name} (${emp.nip}) ${dateKey} ${otStart}-${otEnd} (${effectiveHours}j, Rp ${comp.toLocaleString('id-ID')}) [${sourceTag}]`);
}

// c) Presensi hari kemarin yang belum ditutup (isPastDate)
async function runAutoCloseCompliantAttendance() {
  try {
    const candidates = await pool.query(`
      SELECT a.id, a.user_id, a.attendance_date, a.clock_in, a.notes, a.shift_id as att_shift_id, a.shift_name as att_shift_name,
             COALESCE(CASE WHEN es.is_off = false THEN es.end_time::text ELSE NULL END, ash.end_time::text, p.custom_end_time::text, s.end_time::text, '16:30') as shift_end_time,
             COALESCE(CASE WHEN es.is_off = false THEN es.start_time::text ELSE NULL END, ash.start_time::text, p.custom_start_time::text, s.start_time::text, '07:30') as shift_start_time,
             COALESCE(ash.is_cross_day, es.is_night_shift, s.is_cross_day, false) as is_cross_day,
             p.full_name, p.nip, p.phone, p.is_out_of_bounds,
             (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date as today_wita
      FROM hrm_attendances a
      JOIN hrm_profiles p ON a.user_id = p.id
      LEFT JOIN hrm_shifts ash ON a.shift_id = ash.id
      LEFT JOIN hrm_shifts s ON p.shift_id = s.id
      LEFT JOIN hrm_employee_schedules es ON es.user_id = p.id AND es.schedule_date = a.attendance_date
      WHERE a.attendance_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date
        AND a.clock_in IS NOT NULL
        AND a.clock_out IS NULL
        AND a.status IN ('hadir', 'terlambat');
    `);

    if (candidates.rows.length === 0) return;

    // ⚡ CONTINUOUS DUTY PROTECTION: Ambil semua SPKL Lembur ('pending' maupun 'approved') & sesi selesai (Split-Shift) milik kandidat pada tanggal presensi & H+1
    const candidateUserIds = Array.from(new Set(candidates.rows.map((r) => r.user_id)));
    const approvedOvertimesByUser = new Map();
    const completedSessionsByUser = new Map();
    try {
      const [otRowsRes, completedRes] = await Promise.all([
        pool.query(
          `SELECT user_id, date::text as ot_date, start_time::text as start_time, end_time::text as end_time, duration_hours, task_description, status
           FROM hrm_overtime_records
           WHERE user_id = ANY($1::uuid[])
             AND status IN ('pending', 'approved')
             AND date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date - INTERVAL '3 days'
             AND date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date + INTERVAL '1 day'
           ORDER BY date ASC, start_time ASC`,
          [candidateUserIds]
        ),
        pool.query(
          `SELECT user_id, attendance_date::text as att_date, clock_in::text as clock_in, clock_out::text as clock_out
           FROM hrm_attendances
           WHERE user_id = ANY($1::uuid[])
             AND clock_in IS NOT NULL
             AND clock_out IS NOT NULL
             AND attendance_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date - INTERVAL '3 days'
             AND attendance_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Makassar')::date + INTERVAL '1 day'`,
          [candidateUserIds]
        ),
      ]);
      for (const otRow of otRowsRes.rows) {
        const list = approvedOvertimesByUser.get(otRow.user_id) || [];
        list.push(otRow);
        approvedOvertimesByUser.set(otRow.user_id, list);
      }
      for (const cRow of completedRes.rows) {
        const list = completedSessionsByUser.get(cRow.user_id) || [];
        list.push(cRow);
        completedSessionsByUser.set(cRow.user_id, list);
      }
    } catch (otFetchErr) {
      console.warn('[Auto-Close Continuous Duty OT Fetch Warn]:', otFetchErr.message);
    }

    const nowUtcMs = Date.now();

    for (const row of candidates.rows) {
      const attDateStr = typeof row.attendance_date === 'string'
        ? row.attendance_date.substring(0, 10)
        : (row.attendance_date.toISOString ? row.attendance_date.toISOString().split('T')[0] : String(row.attendance_date).substring(0, 10));

      let shiftStartStr = (row.shift_start_time || '07:30').substring(0, 5);
      let shiftEndStr = (row.shift_end_time || '16:30').substring(0, 5);
      let isCrossDay = Boolean(row.is_cross_day);

      // Prioritas Utama: Ekstraksi jam dan cross-day langsung dari att_shift_name
      const attNameLower = (row.att_shift_name || '').toLowerCase();
      const timeMatch = (row.att_shift_name || '').match(/(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})/);
      if (timeMatch) {
        shiftStartStr = timeMatch[1];
        shiftEndStr = timeMatch[2];
        isCrossDay = shiftStartStr > shiftEndStr;
      } else if (attNameLower.includes('shift iii') || attNameLower.includes('shift 3')) {
        shiftStartStr = '22:30';
        shiftEndStr = '07:30';
        isCrossDay = true;
      } else if (attNameLower.includes('shift ii') || attNameLower.includes('shift 2')) {
        shiftStartStr = '15:30';
        shiftEndStr = '22:30';
        isCrossDay = false;
      } else if (attNameLower.includes('shift i') || attNameLower.includes('shift 1')) {
        shiftStartStr = '07:30';
        shiftEndStr = '15:30';
        isCrossDay = false;
      }

      const [startH, startM] = shiftStartStr.split(':').map(Number);
      const [endH, endM] = shiftEndStr.split(':').map(Number);
      if ((startH * 60 + startM) > (endH * 60 + endM)) {
        isCrossDay = true;
      }

      // Hitung waktu awal dan akhir shift sebagai timestamp absolut UTC+8 (WITA)
      const [attY, attM, attD] = attDateStr.split('-').map(Number);
      const shiftStartUtcMs = Date.UTC(attY, attM - 1, attD, startH - 8, startM, 0);
      const endDayOffset = isCrossDay ? 1 : 0;
      const shiftEndUtcMs = Date.UTC(attY, attM - 1, attD + endDayOffset, endH - 8, endM, 0);

      // Hitung tanggal H+1 (untuk mendeteksi lembur lanjutan pasca Shift III lintas hari)
      const nextDateObj = new Date(Date.UTC(attY, attM - 1, attD + 1));
      const nextDateStr = nextDateObj.toISOString().split('T')[0];

      // ⚡ CONTINUOUS DUTY & SPLIT-SHIFT EXTENSION (LEMBUR SEBELUM SHIFT, SETELAH SHIFT, MELANGKAHI 1 SHIFT, & HARI OFF):
      // 1. Jika SPKL sudah terpenuhi oleh sesi terpisah yang selesai sebelumnya (Split-Shift), ABAIKAN agar tidak memperpanjang shift reguler berikutnya!
      // 2. Jika ada jeda > 90 menit (melangkahi 1 shift), perlakukan sebagai sesi terpisah (Split-Shift), BUKAN sesi kontinu.
      let effectiveEndUtcMs = shiftEndUtcMs;
      let effectiveEndStr = shiftEndStr;
      let hasActiveContinuousOvertime = false;

      const parseMin = (hhmm) => {
        if (!hhmm) return null;
        const [h, m] = String(hhmm).substring(0, 5).split(':').map(Number);
        return Number.isFinite(h) ? h * 60 + (m || 0) : null;
      };
      const circMinDist = (a, b) => {
        if (a == null || b == null) return 9999;
        const d = Math.abs(a - b);
        return d > 720 ? 1440 - d : d;
      };

      const rowClockInMin = parseMin(row.clock_in || shiftStartStr);
      const shiftStartMin = startH * 60 + startM;
      const shiftEndMin = endH * 60 + endM;
      const userCompleted = completedSessionsByUser.get(row.user_id) || [];
      const userOts = approvedOvertimesByUser.get(row.user_id) || [];

      for (const otRow of userOts) {
        const otDateStr = String(otRow.ot_date || '').substring(0, 10);
        if (!otRow.start_time || !otRow.end_time) {
          if (otDateStr === attDateStr || (isCrossDay && otDateStr === nextDateStr)) {
            const extraMs = Math.max(1, Number(otRow.duration_hours || 2)) * 3600000;
            effectiveEndUtcMs = Math.max(effectiveEndUtcMs, shiftEndUtcMs + extraMs);
            hasActiveContinuousOvertime = true;
          }
          continue;
        }
        const otS = String(otRow.start_time).substring(0, 5);
        const otE = String(otRow.end_time).substring(0, 5);
        const [oSH, oSM] = otS.split(':').map(Number);
        const [oEH, oEM] = otE.split(':').map(Number);
        if (!Number.isFinite(oSH) || !Number.isFinite(oEH)) continue;

        const otStartMin = oSH * 60 + (oSM || 0);
        const otEndMin = oEH * 60 + (oEM || 0);
        const otCrossDay = otEndMin < otStartMin;

        // 🛡️ GUARD SPLIT-SHIFT FULFILLED: Cek apakah SPKL ini sudah selesai dijalankan oleh sesi presensi terpisah sebelumnya
        const alreadyFulfilled = userCompleted.some((c) => {
          const cDate = String(c.att_date || '').substring(0, 10);
          if (cDate !== otDateStr) return false;
          const cInMin = parseMin(c.clock_in);
          const cOutMin = parseMin(c.clock_out);
          return circMinDist(cInMin, otStartMin) <= 150 && circMinDist(cOutMin, otEndMin) <= 180;
        });
        if (alreadyFulfilled) {
          continue;
        }

        if (otDateStr === attDateStr) {
          // Cek apakah sesi terbuka ini adalah Sesi 1 Split-Shift Pagi (misal Lembur Shift I 07:30-15:30 sebelum Shift III 22:30-07:30)
          const gapOtEndToShiftStart = (shiftStartMin - otEndMin + 1440) % 1440;
          const gapShiftEndToOtStart = (otStartMin - shiftEndMin + 1440) % 1440;
          const clockedInNearOt = rowClockInMin != null && circMinDist(rowClockInMin, otStartMin) <= 150 && circMinDist(rowClockInMin, otStartMin) < circMinDist(rowClockInMin, shiftStartMin);
          const clockedInNearShift = rowClockInMin != null && circMinDist(rowClockInMin, shiftStartMin) <= 150;

          if (gapOtEndToShiftStart > 90 && clockedInNearOt) {
            // Sesi 1 Split-Shift (Lembur Pagi melangkahi 1 shift menuju Shift Malam): selesai di akhir lembur pagi!
            const otEndDayOffset = otCrossDay ? 1 : 0;
            effectiveEndUtcMs = Date.UTC(attY, attM - 1, attD + otEndDayOffset, oEH - 8, oEM || 0, 0);
            effectiveEndStr = otE;
            hasActiveContinuousOvertime = true;
            continue;
          }

          if (gapShiftEndToOtStart > 90 && !isCrossDay && clockedInNearShift && !clockedInNearOt) {
            // Sesi 1 Split-Shift (Shift I Pagi melangkahi Shift II menuju Lembur Shift III Malam): selesai di akhir Shift I!
            continue;
          }

          // Kasus Kontinu 1: SPKL menyambung di tanggal yang sama (termasuk Shift III 22:30-07:30 lanjut Lembur Shift I 07:30-15:30 H+1)
          let otStartDayOffset = 0;
          if (isCrossDay && otStartMin < shiftStartMin && Math.abs(otStartMin - shiftEndMin) <= 120) {
            otStartDayOffset = 1;
          }
          const otEndDayOffset = otStartDayOffset + (otCrossDay ? 1 : 0);
          const otEndUtcMs = Date.UTC(attY, attM - 1, attD + otEndDayOffset, oEH - 8, oEM || 0, 0);

          if (otEndUtcMs > effectiveEndUtcMs) {
            effectiveEndUtcMs = otEndUtcMs;
            effectiveEndStr = otE;
            hasActiveContinuousOvertime = true;
          } else {
            // Lembur Sebelum Shift (kontinu tanpa jeda, misal 07:30-15:30 lanjut Shift II 15:30-22:30):
            hasActiveContinuousOvertime = true;
          }
        } else if (isCrossDay && otDateStr === nextDateStr) {
          // Kasus Kontinu 2: Shift lintas hari (misal Shift III 22:30-07:30 pada tgl D) lanjut Lembur Shift I (07:30-15:30 pada tgl D+1)
          const otStartUtcMs = Date.UTC(attY, attM - 1, attD + 1, oSH - 8, oSM || 0, 0);
          const gapFromShiftEndMins = Math.abs(otStartUtcMs - shiftEndUtcMs) / 60000;
          if (gapFromShiftEndMins <= 90) {
            const otEndDayOffset = 1 + (otCrossDay ? 1 : 0);
            const otEndUtcMs = Date.UTC(attY, attM - 1, attD + otEndDayOffset, oEH - 8, oEM || 0, 0);
            if (otEndUtcMs > effectiveEndUtcMs) {
              effectiveEndUtcMs = otEndUtcMs;
              effectiveEndStr = otE;
              hasActiveContinuousOvertime = true;
            }
          }
        }
      }

      // Waktu clock-in riil karyawan
      const [inH, inM] = (row.clock_in || shiftStartStr).split(':').map(Number);
      const clockInUtcMs = Date.UTC(attY, attM - 1, attD, inH - 8, inM, 0);

      const diffMinsFromEnd = Math.floor((nowUtcMs - effectiveEndUtcMs) / 60000);
      const clockInAgeMins = Math.floor((nowUtcMs - clockInUtcMs) / 60000);

      // GUARD MUTLAK 1: Jika waktu dinas efektif (Shift Asli + SPKL Lembur) BELUM usai (diffMinsFromEnd < 0),
      // DILARANG KERAS melakukan auto-close!
      if (diffMinsFromEnd < 0) {
        continue;
      }

      // GUARD MUTLAK 2: Dilarang keras auto-close presensi karyawan yang baru clock-in kurang dari 120 menit (2 jam)!
      if (clockInAgeMins < 120) {
        continue;
      }

      // GUARD MUTLAK 3: Jika karyawan clock-in SETELAH jam selesai dinas efektif,
      // jangan pernah menutup dengan jam lebih awal dari clock_in (clock_out < clock_in).
      if (clockInUtcMs >= effectiveEndUtcMs) {
        continue;
      }

      // Kondisi Opsi 2 (Auto-Clock Out Otomatis):
      // 1. Seluruh dinas efektif (termasuk SPKL lembur lanjutan) sudah usai (diffMinsFromEnd >= 0) DAN karyawan keluar perimeter
      // 2. ATAU dinas efektif sudah berakhir lebih dari 2 jam (diffMinsFromEnd >= 120)
      const shouldAutoClose = (row.is_out_of_bounds && diffMinsFromEnd >= 0) || (diffMinsFromEnd >= 120);

      if (shouldAutoClose) {
        let workDur = Math.round((effectiveEndUtcMs - clockInUtcMs) / 60000);
        workDur = Math.max(0, workDur);

        const dutyLabel = hasActiveContinuousOvertime ? 'SHIFT + LEMBUR SPKL' : 'JAM SHIFT';
        const autoCloseNote = `[AUTO-CLOSED: ${dutyLabel} USAI (${effectiveEndStr} WITA) & TINGGALKAN AREA]`;
        const updatedNotes = row.notes ? `${row.notes} | ${autoCloseNote}` : autoCloseNote;
        const clockOutTime = effectiveEndStr.length === 5 ? `${effectiveEndStr}:00` : effectiveEndStr;

        await pool.query(`
          UPDATE hrm_attendances SET
            clock_out = $1,
            work_duration_minutes = $2,
            status = CASE WHEN status = 'terlambat' OR late_minutes > 0 THEN 'terlambat' ELSE 'hadir' END,
            is_locked = false,
            is_perimeter_breached = false,
            auto_closed_type = 'AUTO_CLOCKOUT_OPTION_2',
            notes = $3,
            updated_at = NOW()
          WHERE id = $4;
        `, [clockOutTime, workDur, updatedNotes, row.id]);

        console.log(`[Auto-Close Option 2] Sukses menutup presensi ${row.full_name} (${row.nip}) jam ${clockOutTime}${hasActiveContinuousOvertime ? ' (termasuk SPKL Lembur)' : ''}`);

        // ⚡ AUTO-LEMBUR KHUSUS DIVISI PACKING PLANT & MATCHING PAOTERE (Tanggal Merah Nasional + Paotere 16:00-24:00)
        await syncPackingPlantPaotereAutoOvertime(
          row.user_id,
          attDateStr,
          String(row.clock_in || shiftStartStr).slice(0, 5),
          String(effectiveEndStr || clockOutTime).slice(0, 5)
        ).catch((aoErr) => console.warn('[Auto-OT PackingPlant/Paotere AutoClose Warn]:', aoErr.message));

        // ⚡ AUTO-LEMBUR DAY SHIFT PADA CUTI BERSAMA/NATAL 24-25 DESEMBER 2026
        await syncDayShiftHolidayAutoOvertime(
          row.user_id,
          attDateStr,
          String(row.clock_in || shiftStartStr).slice(0, 5),
          String(effectiveEndStr || clockOutTime).slice(0, 5)
        ).catch((dsErr) => console.warn('[Auto-OT DayShift Holiday AutoClose Warn]:', dsErr.message));

        // Kirim WhatsApp pemberitahuan santun
        if (row.phone) {
          const dateLabel = attDateStr;
          const dutyText = hasActiveContinuousOvertime
            ? `jam kerja shift & lembur SPKL (${effectiveEndStr} WITA)`
            : `jam kerja shift (${effectiveEndStr} WITA)`;
          const waAutoMsg = `✅ *NOTIFIKASI ABSEN PULANG OTOMATIS (HRM FRP)*\n\nHalo *${row.full_name}*,\nSistem mendeteksi Anda telah menyelesaikan ${dutyText} dan telah meninggalkan lokasi penugasan.\n\nPresensi pulang Anda untuk tanggal *${dateLabel}* telah **otomatis ditutup resmi pada pk ${effectiveEndStr} WITA**. Jam kerja${hasActiveContinuousOvertime ? ', lembur,' : ''} dan hak kehadiran Anda aman.\n\nSelamat beristirahat!\n_Sistem Absensi Cerdas PT Fawwaz Reski Perwira_`;
          sendWhatsAppAlert({ phone: row.phone, message: waAutoMsg }).catch(() => null);
        }
      }
    }
  } catch (err) {
    console.error('[runAutoCloseCompliantAttendance Error]:', err.message);
  }
}

// ─── 11. AUTO-MARKING MANGKIR (ALFA / TANPA KETERANGAN) ────────────────────
async function runAutoMarkMangkirAttendance(targetDateStr = null) {
  try {
    // Tanggal dan waktu WITA (Asia/Makassar) yang presisi & tahan format 24 jam
    const nowWitaDate = targetDateStr || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Makassar' });
    const todayWitaDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Makassar' });

    // Format jam WITA dengan format en-GB yang aman (menghasilkan 00 s/d 23, BUKAN 24)
    const timeParts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Makassar',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(new Date());

    let witaH = 0;
    let witaM = 0;
    for (const p of timeParts) {
      if (p.type === 'hour') witaH = parseInt(p.value, 10) % 24;
      if (p.type === 'minute') witaM = parseInt(p.value, 10);
    }
    const nowWitaMinutes = witaH * 60 + witaM;
    const nowWitaTime = `${String(witaH).padStart(2, '0')}:${String(witaM).padStart(2, '0')}`;

    console.log(`[Auto-Mangkir Engine] Memeriksa status ketidakhadiran untuk tanggal ${nowWitaDate} (pk ${nowWitaTime} WITA)...`);

    // 0. Periksa apakah tanggal adalah Hari Libur Nasional
    const holidayCheck = await pool.query(
      'SELECT id, holiday_name FROM hrm_national_holidays WHERE holiday_date = $1 LIMIT 1',
      [nowWitaDate]
    );
    if (holidayCheck.rows.length > 0) {
      console.log(`[Auto-Mangkir Engine] ${nowWitaDate} adalah Hari Libur Nasional (${holidayCheck.rows[0].holiday_name}). Melewati auto-mangkir.`);
      return 0;
    }

    const dateObj = new Date(nowWitaDate + 'T12:00:00+08:00');
    const dayOfWeek = dateObj.getDay(); // 0 = Minggu, 6 = Sabtu
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

    // 1. Ambil seluruh karyawan aktif yang SUDAH TERDAFTAR BIOMETRIK WAJAH & BUKAN AKUN SIMULASI
    const usersRes = await pool.query(`
      SELECT p.id, p.full_name, p.nip, p.email, p.phone, p.shift_id, p.is_face_enrolled,
             (p.face_embedding IS NOT NULL OR p.face_descriptor IS NOT NULL) as has_face,
             s.code as shift_code, s.name as shift_name, s.start_time as shift_start, s.end_time as shift_end, s.is_cross_day
      FROM hrm_profiles p
      LEFT JOIN hrm_shifts s ON p.shift_id = s.id
      WHERE p.is_active = true 
        AND UPPER(REPLACE(REPLACE(p.nip, ' ', ''), '.', '')) LIKE 'FR%'
        AND p.is_face_enrolled = true
        AND (p.face_embedding IS NOT NULL OR p.face_descriptor IS NOT NULL)
    `);

    let markedCount = 0;

    for (const emp of usersRes.rows) {
      // Safeguard ganda: Hanya personil resmi NIP FR dan sudah enroll wajah yang dievaluasi
      if (!isOfficialFrEmployee(emp) || !emp.is_face_enrolled || !emp.has_face) {
        continue;
      }

      // 1.5 Cek jadwal roster / shift kerja karyawan pada tanggal ini
      const scheduleCheck = await pool.query(`
        SELECT id, shift_id, shift_code, shift_name, start_time, end_time, is_off, is_night_shift 
        FROM hrm_employee_schedules 
        WHERE user_id = $1 AND schedule_date = $2 LIMIT 1
      `, [emp.id, nowWitaDate]);

      const hasSchedule = scheduleCheck.rows.length > 0;
      const sched = hasSchedule ? scheduleCheck.rows[0] : null;
      const isScheduleOff = sched && sched.is_off === true;

      // Jika karyawan memiliki jadwal OFF atau pada akhir pekan (Sabtu/Minggu) tidak dijadwalkan masuk, lewati (karyawan OFF)
      if (isScheduleOff || (isWeekend && (!hasSchedule || sched?.is_off))) {
        continue;
      }

      // Khusus cuti bersama Day Shift (24 Des 2026): Day Shift libur, jangan tandai mangkir
      if (DAY_SHIFT_CUTI_BERSAMA_DATES.has(nowWitaDate)) {
        const shiftIdentity = `${emp.shift_code || ''} ${emp.shift_name || ''} ${sched?.shift_code || ''} ${sched?.shift_name || ''}`.toUpperCase();
        if (shiftIdentity.includes('DAY')) continue;
      }

      // 2. Periksa apakah sudah ada presensi pada tanggal tersebut
      const attCheck = await pool.query(`
        SELECT id, status, clock_in FROM hrm_attendances 
        WHERE user_id = $1 AND attendance_date = $2 LIMIT 1
      `, [emp.id, nowWitaDate]);

      if (attCheck.rows.length > 0) {
        // Karyawan sudah memiliki record presensi (hadir, terlambat, atau sudah ditandai)
        continue;
      }

      // 3. Periksa apakah karyawan memiliki pengajuan Cuti / Izin / Sakit yang disetujui (Approved)
      const leaveCheck = await pool.query(`
        SELECT id, leave_type FROM hrm_leave_requests
        WHERE user_id = $1 
          AND $2 >= start_date AND $2 <= end_date
          AND status = 'approved'
        LIMIT 1
      `, [emp.id, nowWitaDate]);

      if (leaveCheck.rows.length > 0) {
        // Tidak mangkir karena ada izin/cuti resmi
        continue;
      }

      // 4. Periksa apakah jam shift kerja sudah benar-benar usai
      const effectiveShiftId = sched?.shift_id || emp.shift_id;
      const effectiveShiftName = sched?.shift_name || emp.shift_name || 'Shift Reguler';
      const effectiveShiftStart = (sched?.start_time || emp.shift_start || '07:30').slice(0, 5);
      const effectiveShiftEnd = (sched?.end_time || emp.shift_end || '16:30').slice(0, 5);
      const isCrossDay = Boolean(sched?.is_night_shift || emp.is_cross_day || sched?.shift_code === 'M');

      const [startH, startM] = effectiveShiftStart.split(':').map(Number);
      const [endH, endM] = effectiveShiftEnd.split(':').map(Number);
      const startMinutes = (startH || 0) * 60 + (startM || 0);
      const endMinutes = (endH || 0) * 60 + (endM || 0);

      // Karyawan HANYA bisa ditandai Mangkir jika:
      // a. Tanggal target adalah hari lampau (sebelum hari ini), ATAU
      // b. Tanggal target adalah HARI INI dan jam sekarang SUDAH MELEWATI jam berakhir shift
      const isTargetPastDate = nowWitaDate < todayWitaDate;
      const isTargetToday = nowWitaDate === todayWitaDate;

      if (!isTargetPastDate && !isTargetToday) {
        // Tanggal masa depan (belum terjadi)
        continue;
      }

      if (isTargetToday) {
        // DINI HARI / PAGI SEBELUM SHIFT DIMULAI: Sama sekali TIDAK BOLEH ditandai mangkir!
        if (nowWitaMinutes < startMinutes) {
          continue;
        }

        if (!isCrossDay) {
          // Shift reguler (misal 07:30 - 15:30 atau 15:30 - 22:30):
          // Jika waktu saat ini masih sebelum jam selesai shift, JANGAN tandai mangkir!
          if (nowWitaMinutes < endMinutes) {
            continue;
          }
        } else {
          // Shift lintas hari (malam, misal 22:30 - 07:30):
          // Jam berakhir adalah keesokan harinya pk 07:30 pagi WITA.
          // Jadi pada hari berjalan H, shift malam baru selesai besok pagi (H+1).
          continue;
        }
      }

      // 5. ATURAN PENETAPAN KOMPENSASI MANGKIR & KINERJA (PT. FAWWAZ RESKI PERWIRA):
      // - Prioritas 1: Jika masih ada cuti, cuti dipotong otomatis 1 hari. Masuk kategori Mangkir untuk Penilaian Kinerja, tetapi TANPA POTONGAN UANG.
      // - Prioritas 2: Jika cuti habis, dipotong 100% ke uang lembur (SPKL) jika ada lembur bulan tersebut. Masuk Penilaian Kinerja sebagai Mangkir.
      // - Prioritas 3: Jika cuti habis & tidak ada lembur, dipotong otomatis ke gaji pokok. Masuk Penilaian Kinerja sebagai Mangkir.
      const profRes = await pool.query(
        'SELECT annual_leave_quota, used_leave_days FROM hrm_profiles WHERE id = $1',
        [emp.id]
      );
      const profile = profRes.rows[0] || {};
      const annualQuota = parseInt(profile.annual_leave_quota ?? 12, 10);
      const usedLeave = parseInt(profile.used_leave_days ?? 0, 10);
      const remainingLeave = Math.max(0, annualQuota - usedLeave);
      const baseSalary = Number(profile.base_salary || 4045050);
      const dailyRate = Math.round(baseSalary / 25); // Standar operasional 25 hari kerja

      let penaltyType = 'gaji_pokok';
      let penaltyAmount = dailyRate;
      let notesMsg = '';
      const targetMonthStr = nowWitaDate.slice(0, 7); // 'YYYY-MM'

      if (remainingLeave > 0) {
        // TIER 1: Masih ada cuti -> Potong cuti otomatis, TANPA POTONGAN FINANSIAL, dilaporkan ke Kinerja sebagai Mangkir
        penaltyType = 'cuti';
        penaltyAmount = 0;
        await pool.query(
          'UPDATE hrm_profiles SET used_leave_days = used_leave_days + 1, updated_at = NOW() WHERE id = $1',
          [emp.id]
        );
        const newRemaining = remainingLeave - 1;
        notesMsg = `[MANGKIR VALID: Hak Cuti dipotong 1 hari (Sisa Cuti: ${newRemaining} hari). Tanpa potongan uang. Tercatat dalam Penilaian Kinerja]`;
      } else {
        // Cuti sudah habis -> Cek akumulasi uang lembur (SPKL) yang disetujui pada bulan berjalan
        const otCheck = await pool.query(`
          SELECT id, compensation_amount, duration_hours 
          FROM hrm_overtime_records 
          WHERE user_id = $1 
            AND TO_CHAR(date, 'YYYY-MM') = $2 
            AND status = 'approved'
            AND COALESCE(compensation_amount, 0) > 0
          ORDER BY date ASC
        `, [emp.id, targetMonthStr]);

        const totalOtAvailable = otCheck.rows.reduce((sum, r) => sum + Number(r.compensation_amount || 0), 0);

        if (totalOtAvailable > 0) {
          // TIER 2: Cuti habis tetapi ADA LEMBUR -> Dipotong 100% ke lembur senilai 1 hari upah mangkir
          penaltyType = 'lembur';
          penaltyAmount = Math.min(dailyRate, totalOtAvailable);

          let remainingToDeduct = penaltyAmount;
          for (const otRow of otCheck.rows) {
            if (remainingToDeduct <= 0) break;
            const currentComp = Number(otRow.compensation_amount || 0);
            const deduct = Math.min(currentComp, remainingToDeduct);
            await pool.query(`
              UPDATE hrm_overtime_records 
              SET compensation_amount = compensation_amount - $1,
                  mangkir_deduction_amount = COALESCE(mangkir_deduction_amount, 0) + $1,
                  updated_at = NOW()
              WHERE id = $2
            `, [deduct, otRow.id]);
            remainingToDeduct -= deduct;
          }

          notesMsg = `[MANGKIR VALID: Cuti habis. Dipotong 100% dari Kompensasi Lembur senilai Rp ${penaltyAmount.toLocaleString('id-ID')}. Tercatat dalam Penilaian Kinerja]`;
        } else {
          // TIER 3: Cuti habis & TIDAK ADA LEMBUR -> Dipotong otomatis ke Gaji Pokok
          penaltyType = 'gaji_pokok';
          penaltyAmount = dailyRate;
          notesMsg = `[MANGKIR VALID: Cuti habis & Tidak ada lembur. Dipotong otomatis ke Gaji Pokok senilai Rp ${penaltyAmount.toLocaleString('id-ID')}. Tercatat dalam Penilaian Kinerja]`;
        }
      }

      // 6. Buat record resmi Mangkir (status = 'alfa') di hrm_attendances
      await pool.query(`
        INSERT INTO hrm_attendances (
          user_id, attendance_date, status, late_minutes, early_leaving_minutes,
          work_duration_minutes, is_locked, notes, shift_id, shift_name,
          mangkir_penalty_type, mangkir_penalty_amount, mangkir_kpi_flagged,
          created_at, updated_at
        ) VALUES (
          $1, $2, 'alfa', 0, 0,
          0, false, $3, $4, $5,
          $6, $7, true,
          NOW(), NOW()
        )
        ON CONFLICT DO NOTHING
      `, [emp.id, nowWitaDate, notesMsg, effectiveShiftId, effectiveShiftName, penaltyType, penaltyAmount]);

      markedCount++;
      console.log(`[Auto-Mangkir Engine] Berhasil mencatat Mangkir untuk ${emp.full_name} (${emp.nip})`);
    }

    console.log(`[Auto-Mangkir Engine] Selesai. Total karyawan dicatat Mangkir/Alfa: ${markedCount} orang.`);
    return markedCount;
  } catch (err) {
    console.error('[runAutoMarkMangkirAttendance Error]:', err.message);
    return 0;
  }
}

// ─── NOTIFIKASI LUPA CEKLOK MASUK/PULANG (WA + IN-APP, 2x) ─────────────────
async function runClockReminderJob() {
  try {
    const nowWitaDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Makassar' });
    const todayWitaDate = nowWitaDate;
    const timeParts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Makassar', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
    let witaH = 0, witaM = 0;
    for (const p of timeParts) {
      if (p.type === 'hour') witaH = parseInt(p.value, 10) % 24;
      if (p.type === 'minute') witaM = parseInt(p.value, 10);
    }
    const nowMin = witaH * 60 + witaM;

    // Hari libur nasional: skip
    const hol = await pool.query('SELECT 1 FROM hrm_national_holidays WHERE holiday_date = $1 LIMIT 1', [nowWitaDate]);
    if (hol.rows.length > 0) return;

    const usersRes = await pool.query(`
      SELECT p.id, p.full_name, p.nip, p.phone, p.shift_id,
             s.code as shift_code, s.name as shift_name, s.start_time as shift_start, s.end_time as shift_end, s.is_cross_day
      FROM hrm_profiles p
      LEFT JOIN hrm_shifts s ON p.shift_id = s.id
      WHERE p.is_active = true
        AND UPPER(REPLACE(REPLACE(p.nip, ' ', ''), '.', '')) LIKE 'FR%'
        AND (p.face_embedding IS NOT NULL OR p.face_descriptor IS NOT NULL)
    `);

    for (const emp of usersRes.rows) {
      // cek jadwal roster hari ini
      const schedRes = await pool.query(
        'SELECT shift_id, shift_code, shift_name, start_time, end_time, is_off, is_night_shift FROM hrm_employee_schedules WHERE user_id = $1 AND schedule_date = $2 LIMIT 1',
        [emp.id, nowWitaDate]
      );
      const sched = schedRes.rows[0] || null;
      if (!sched || sched.is_off === true) continue;

      const startT = (sched.start_time || emp.shift_start || '07:30').slice(0, 5);
      const endT = (sched.end_time || emp.shift_end || '16:30').slice(0, 5);
      const isCross = Boolean(sched.is_night_shift || emp.is_cross_day);
      const [sh, sm] = startT.split(':').map(Number);
      const [eh, em] = endT.split(':').map(Number);
      const startMin = (sh || 0) * 60 + (sm || 0);
      const endMin = (eh || 0) * 60 + (em || 0);

      // cek cuti/izin approved hari ini
      const leaveRes = await pool.query(
        'SELECT 1 FROM hrm_leave_requests WHERE user_id = $1 AND $2::date >= start_date AND $2::date <= end_date AND status = \'approved\' LIMIT 1',
        [emp.id, nowWitaDate]
      );
      if (leaveRes.rows.length > 0) continue;

      // cek presensi hari ini
      const attRes = await pool.query(
        'SELECT id, clock_in, clock_out FROM hrm_attendances WHERE user_id = $1 AND attendance_date = $2 LIMIT 1',
        [emp.id, nowWitaDate]
      );
      const att = attRes.rows[0] || null;

      // --- Kasus 1: belum ceklok masuk ---
      if (!att || !att.clock_in) {
        // hanya setelah jam mulai + 15 menit
        if (nowMin >= startMin + 15) {
          // attempt 1
          const r1 = await pool.query(
            'INSERT INTO hrm_clock_reminder_log (user_id, reminder_date, reminder_type, attempt, channel) VALUES ($1,$2,$3,1,$4) ON CONFLICT DO NOTHING',
            [emp.id, nowWitaDate, 'clock_in', 'wa']
          );
          if (r1.rowCount > 0) {
            await sendWhatsAppAlert({ phone: emp.phone, message: `Halo ${emp.full_name}, Anda belum melakukan ceklok MASUK hari ini (shift ${startT}). Segera lakukan presensi di aplikasi HRM.` });
            await pool.query('INSERT INTO hrm_notifications (user_id, title, message, type, link) VALUES ($1,$2,$3,$4,$5)',
              [emp.id, 'Lupa Ceklok Masuk', `Anda belum ceklok masuk hari ini (shift ${startT}).`, 'warning', '/pwa-attendance']);
          }
          // attempt 2 setelah +45 menit
          if (nowMin >= startMin + 45) {
            const r2 = await pool.query(
              'INSERT INTO hrm_clock_reminder_log (user_id, reminder_date, reminder_type, attempt, channel) VALUES ($1,$2,$3,2,$4) ON CONFLICT DO NOTHING',
              [emp.id, nowWitaDate, 'clock_in', 'wa']
            );
            if (r2.rowCount > 0) {
              await sendWhatsAppAlert({ phone: emp.phone, message: `Pengingat ke-2: ${emp.full_name}, Anda BELUM ceklok MASUK hari ini. Segera presensi di aplikasi HRM.` });
              await pool.query('INSERT INTO hrm_notifications (user_id, title, message, type, link) VALUES ($1,$2,$3,$4,$5)',
                [emp.id, 'Pengingat Ceklok Masuk (2)', `Pengingat ke-2: Anda belum ceklok masuk hari ini.`, 'warning', '/pwa-attendance']);
            }
          }
        }
        continue;
      }

      // --- Kasus 2: sudah masuk, belum pulang ---
      if (att.clock_in && !att.clock_out) {
        // untuk shift cross-day, jam pulang besok; skip hari ini
        if (isCross) continue;
        if (nowMin >= endMin + 15) {
          const r1 = await pool.query(
            'INSERT INTO hrm_clock_reminder_log (user_id, reminder_date, reminder_type, attempt, channel) VALUES ($1,$2,$3,1,$4) ON CONFLICT DO NOTHING',
            [emp.id, nowWitaDate, 'clock_out', 'wa']
          );
          if (r1.rowCount > 0) {
            await sendWhatsAppAlert({ phone: emp.phone, message: `Halo ${emp.full_name}, Anda belum melakukan ceklok PULANG hari ini (shift selesai ${endT}). Segera lakukan presensi.` });
            await pool.query('INSERT INTO hrm_notifications (user_id, title, message, type, link) VALUES ($1,$2,$3,$4,$5)',
              [emp.id, 'Lupa Ceklok Pulang', `Anda belum ceklok pulang hari ini (shift selesai ${endT}).`, 'warning', '/pwa-attendance']);
          }
          if (nowMin >= endMin + 45) {
            const r2 = await pool.query(
              'INSERT INTO hrm_clock_reminder_log (user_id, reminder_date, reminder_type, attempt, channel) VALUES ($1,$2,$3,2,$4) ON CONFLICT DO NOTHING',
              [emp.id, nowWitaDate, 'clock_out', 'wa']
            );
            if (r2.rowCount > 0) {
              await sendWhatsAppAlert({ phone: emp.phone, message: `Pengingat ke-2: ${emp.full_name}, Anda BELUM ceklok PULANG hari ini.` });
              await pool.query('INSERT INTO hrm_notifications (user_id, title, message, type, link) VALUES ($1,$2,$3,$4,$5)',
                [emp.id, 'Pengingat Ceklok Pulang (2)', `Pengingat ke-2: Anda belum ceklok pulang hari ini.`, 'warning', '/pwa-attendance']);
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('[runClockReminderJob Error]:', err.message);
  }
}

// Auto-tutup tahun: tandai periode Desember 2026 sebagai PAID otomatis setelah Shift III tanggal 31 Desember 2026 berakhir (07:30 WITA 1 Januari 2027).
async function runYearEndAutoClose() {
  try {
    const witaNow = new Date(Date.now() + 8 * 3600 * 1000);
    const y = witaNow.getUTCFullYear();
    const m = witaNow.getUTCMonth();
    const d = witaNow.getUTCDate();
    const hh = witaNow.getUTCHours();
    const mm = witaNow.getUTCMinutes();
    const isAfterShift3End =
      (y > 2027) ||
      (y === 2027 && m > 0) ||
      (y === 2027 && m === 0 && d > 1) ||
      (y === 2027 && m === 0 && d === 1 && (hh > 7 || (hh === 7 && mm >= 30)));
    if (!isAfterShift3End) return 0;

    const periodRes = await pool.query(
      "SELECT * FROM hrm_payroll_periods WHERE year = 2026 AND month = 12 LIMIT 1"
    );
    if (periodRes.rows.length === 0) return 0;
    const period = periodRes.rows[0];

    const markerRes = await pool.query(
      "SELECT value FROM hrm_system_settings WHERE key = 'year_end_reset_2027_done' LIMIT 1"
    );
    const resetDone = markerRes.rows[0]?.value === 'true';
    if (period.status === 'paid' && resetDone) return 0;

    if (period.status !== 'paid') {
      const slipCountRes = await pool.query(
        'SELECT COUNT(*)::int AS c FROM hrm_payroll_slips WHERE period_id = $1',
        [period.id]
      );
      if ((slipCountRes.rows[0]?.c || 0) === 0) return 0;

      await pool.query("UPDATE hrm_payroll_periods SET status = 'paid', updated_at = NOW() WHERE id = $1", [period.id]);
      await pool.query("UPDATE hrm_payroll_slips SET status = 'paid', paid_at = NOW(), updated_at = NOW() WHERE period_id = $1", [period.id]);
      await pool.query("UPDATE hrm_overtime_records SET payment_status = 'paid', updated_at = NOW() WHERE payroll_period_id = $1", [period.id]);
    }

    // Reset data awal tahun (sekali saja, idempoten via marker): kuota cuti, izin, sakit, lembur.
    // Berlaku hanya untuk kelompok SHIPMENT dan KARYAWAN TETAP.
    // Kelompok RUMAH TANGGA tetap melanjutkan kuota cuti yang tersisa sampai masa kontrak habis.
    if (!resetDone) {
      const profRes = await pool.query(
        'SELECT id, nip, email, full_name, annual_leave_quota, used_leave_days, operational_group FROM hrm_profiles WHERE is_active = true'
      );
      for (const p of profRes.rows) {
        const group = classifyFrpGroup(p);
        if (group === 'OTHER') continue;
        if (group === 'RUMAH TANGGA') continue;

        // SHIPMENT & KARYAWAN TETAP: kuota cuti 12 hari + 2 hari cuti darurat (khusus admin), pemakaian 0.
        await pool.query(
          'UPDATE hrm_profiles SET annual_leave_quota = 12, emergency_discretionary_quota = 2, used_leave_days = 0, updated_at = NOW() WHERE id = $1',
          [p.id]
        );
        // Bersihkan ledger cuti lama dan permohonan cuti/izin/sakit tahun lama agar saldo baru bersih.
        await pool.query('DELETE FROM hrm_leave_ledger WHERE user_id = $1', [p.id]);
        await pool.query(
          "DELETE FROM hrm_leave_requests WHERE user_id = $1 AND start_date < DATE '2027-01-01'",
          [p.id]
        );
        // Hitung ulang pemakaian dari pengajuan tahun 2027 yang sudah ada (jika ada).
        await recalculateUserLeaveUsedDays(pool, p.id);
      }
      await pool.query(`
        INSERT INTO hrm_system_settings (key, value, updated_at)
        VALUES ('year_end_reset_2027_done', 'true', NOW())
        ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = NOW()
      `);
      console.log('[Year-End Auto-Close] Reset kuota cuti SHIPMENT & KARYAWAN TETAP selesai: 12 hari + 2 hari darurat, pemakaian 0.');
    }

    console.log(`[Year-End Auto-Close] Periode ${period.period_label} otomatis ditandai PAID setelah Shift III 31 Des 2026 berakhir. Reset kuota cuti & ledger untuk SHIPMENT + KARYAWAN TETAP; RUMAH TANGGA melanjutkan sisa kuota.`);
    return 1;
  } catch (err) {
    console.error('[Year-End Auto-Close Error]:', err.message);
    return 0;
  }
}

// Endpoint manual trigger sinkronisasi mangkir oleh Superadmin
app.post('/api/attendances/sync-mangkir', async (req, res) => {
  try {
    const { targetDate } = req.body;
    const count = await runAutoMarkMangkirAttendance(targetDate || null);
    res.json({
      success: true,
      markedCount: count,
      message: `Audit mangkir selesai. Sebanyak ${count} karyawan tanpa keterangan telah dicatat berstatus Alfa.`
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Endpoint manual reconcile auto clock-out
app.post('/api/attendances/auto-close-reconcile', async (req, res) => {
  try {
    await runAutoCloseCompliantAttendance();
    res.json({ success: true, message: 'Rekonsiliasi auto-clock out berhasil diproses.' });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ─── 4D. SUPERADMIN WHATSAPP BROADCAST UNTUK 80 KARYAWAN ─────────────────────

// GET /api/whatsapp/gateway-status - Cek status koneksi Baileys WhatsApp Gateway
app.get('/api/whatsapp/gateway-status', async (req, res) => {
  try {
    const sRes = await pool.query(
      "SELECT key, value FROM hrm_system_settings WHERE key IN ('wa_gateway_endpoint', 'wa_gateway_sender')"
    );
    const settings = {};
    sRes.rows.forEach(r => { settings[r.key] = r.value; });

    const endpoint = process.env.WA_GATEWAY_URL
      ? `${process.env.WA_GATEWAY_URL}/status`
      : (settings.wa_gateway_endpoint ? `${settings.wa_gateway_endpoint.replace('/send-message', '')}/status` : 'http://hrm-wa-gateway:5002/status');

    try {
      const response = await fetch(endpoint, { method: 'GET', signal: AbortSignal.timeout(4000) });
      const data = await response.json().catch(() => ({}));
      return res.json({
        success: true,
        connected: data.status === 'connected',
        phone: data.phone || settings.wa_gateway_sender || '087812379189',
        status: data.status || 'unknown',
        hasQr: Boolean(data.hasQr),
        timestamp: new Date().toISOString()
      });
    } catch (httpErr) {
      return res.json({
        success: true,
        connected: false,
        phone: settings.wa_gateway_sender || '087812379189',
        status: 'disconnected',
        error: httpErr.message,
        timestamp: new Date().toISOString()
      });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper klasifikasi periode shift harian (PAGI / SIANG / MALAM / OFF / UNSCHEDULED)
function classifyEmployeeShiftPeriod({ isOff, shiftCode, shiftName, startTime }) {
  const codeUpper = String(shiftCode || '').trim().toUpperCase();
  const nameUpper = String(shiftName || '').trim().toUpperCase();

  if (
    isOff === true ||
    ['OFF', 'L', 'LIBUR', 'CT', 'CUTI', 'SK', 'SAKIT', 'IZ', 'IZIN', 'A', 'ALPA'].includes(codeUpper) ||
    nameUpper === 'OFF' ||
    nameUpper.includes('LIBUR') ||
    nameUpper.includes('CUTI')
  ) {
    return 'OFF';
  }

  // Shift III / Malam
  if (
    ['M', 'SHF-III', 'SHF3', 'SHIFT3', 'S3', 'MLM', 'MALAM', 'N', 'NIGHT'].includes(codeUpper) ||
    nameUpper.includes('SHIFT III') ||
    nameUpper.includes('SHIFT 3') ||
    nameUpper.includes('MALAM') ||
    nameUpper.includes('NIGHT')
  ) {
    return 'MALAM';
  }

  // Shift II / Siang / Sore
  if (
    ['S', 'SHF-II', 'SHF2', 'SHIFT2', 'S2', 'SNG', 'SIANG', 'SORE'].includes(codeUpper) ||
    nameUpper.includes('SHIFT II') ||
    nameUpper.includes('SHIFT 2') ||
    nameUpper.includes('SIANG') ||
    nameUpper.includes('SORE') ||
    nameUpper.includes('AFTERNOON')
  ) {
    return 'SIANG';
  }

  // Shift I / Pagi / Day Shift / Reguler / 7-7
  if (
    ['P', 'SHF-I', 'SHF1', 'SHIFT1', 'S1', 'DAY', 'PG', 'PAGI', 'REG', 'D', '7-7', 'SHF-77'].includes(codeUpper) ||
    nameUpper.includes('SHIFT I ') ||
    nameUpper.includes('SHIFT I(') ||
    nameUpper === 'SHIFT I' ||
    nameUpper.includes('SHIFT 1') ||
    nameUpper.includes('PAGI') ||
    nameUpper.includes('DAY SHIFT') ||
    nameUpper.includes('REGULER') ||
    nameUpper.includes('MORNING') ||
    nameUpper.includes('7-7') ||
    nameUpper.includes('NORMAL')
  ) {
    return 'PAGI';
  }

  // Fallback berdasarkan jam mulai (start_time)
  if (startTime) {
    const match = String(startTime).match(/^(\d{1,2}):(\d{2})/);
    if (match) {
      const hour = parseInt(match[1], 10);
      if (hour >= 19 || hour < 4) return 'MALAM';
      if (hour >= 12 && hour < 19) return 'SIANG';
      if (hour >= 4 && hour < 12) return 'PAGI';
    }
  }

  return 'UNSCHEDULED';
}

// GET /api/whatsapp/employees-80 - Ambil 80 personil sah operasional & wisma beserta jadwal shift harian
app.get('/api/whatsapp/employees-80', async (req, res) => {
  try {
    // Opsional ?date=YYYY-MM-DD (default tanggal hari ini WITA / Asia/Makassar)
    const rawDate = String(req.query.date || '').trim();
    const isValidDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate);
    const nowWita = new Date(Date.now() + 8 * 3600000);
    const scheduleDate = isValidDate
      ? rawDate
      : nowWita.toISOString().slice(0, 10);

    const query = `
      SELECT 
        p.id,
        p.nip,
        p.full_name as "fullName",
        p.phone,
        p.division_id as "divisionId",
        COALESCE(d.name, p.division_name, 'Operasional Lapangan') as "divisionName",
        p.role_name as "roleName",
        p.job_title as "jobTitle",
        p.job_title as "jobPosition",
        p.operational_group as "operationalGroup",
        CASE 
          WHEN p.operational_group = 'SHIPMENT' OR (p.nip >= 'FR07034' AND p.nip <= 'FR07080') THEN 'SHIPMENT'
          WHEN p.operational_group = 'RUMAH TANGGA' OR (p.nip >= 'FR07001' AND p.nip <= 'FR07033') THEN 'RUMAH TANGGA'
          ELSE 'OPERASIONAL'
        END as "groupName",
        CASE 
          WHEN p.phone IS NOT NULL AND TRIM(p.phone) != '' AND LENGTH(REGEXP_REPLACE(p.phone, '[^0-9]', '', 'g')) >= 9 
          THEN true ELSE false 
        END as "hasPhone",
        COALESCE(today_sched.today_shift_code, s.code) as "shiftCode",
        COALESCE(today_sched.today_shift_name, s.name) as "shiftName",
        COALESCE(today_sched.today_shift_start_time, s.start_time::text) as "shiftStartTime",
        COALESCE(today_sched.today_shift_end_time, s.end_time::text) as "shiftEndTime",
        COALESCE(today_sched.today_is_off, false) as "isOff",
        CASE
          WHEN today_sched.today_has_row = true THEN 'roster'
          WHEN s.id IS NOT NULL THEN 'default_shift'
          ELSE 'unscheduled'
        END as "scheduleSource"
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      LEFT JOIN hrm_shifts s ON p.shift_id = s.id
      LEFT JOIN LATERAL (
        SELECT true as today_has_row,
               es.shift_code as today_shift_code,
               es.shift_name as today_shift_name,
               es.start_time::text as today_shift_start_time,
               es.end_time::text as today_shift_end_time,
               es.is_off as today_is_off
        FROM hrm_employee_schedules es
        WHERE es.user_id = p.id AND es.schedule_date = $1::date
        LIMIT 1
      ) today_sched ON true
      WHERE (p.nip >= 'FR07001' AND p.nip <= 'FR07080')
         OR p.operational_group IN ('SHIPMENT', 'RUMAH TANGGA')
      ORDER BY 
        CASE WHEN p.nip LIKE 'FR%' THEN 0 ELSE 1 END,
        NULLIF(REGEXP_REPLACE(p.nip, '[^0-9]', '', 'g'), '')::INT ASC NULLS LAST,
        p.nip ASC
    `;
    const result = await pool.query(query, [scheduleDate]);
    const rows = result.rows.map((r) => {
      const startShort = r.shiftStartTime ? String(r.shiftStartTime).slice(0, 5) : null;
      const endShort = r.shiftEndTime ? String(r.shiftEndTime).slice(0, 5) : null;
      const shiftPeriod = classifyEmployeeShiftPeriod({
        isOff: r.isOff,
        shiftCode: r.shiftCode,
        shiftName: r.shiftName,
        startTime: startShort,
      });
      const shiftHours = startShort && endShort ? `${startShort} - ${endShort} WITA` : null;
      return {
        ...r,
        shiftStartTime: startShort,
        shiftEndTime: endShort,
        shiftHours,
        shiftPeriod,
      };
    });

    const totalCount = rows.length;
    const shipmentCount = rows.filter(r => r.groupName === 'SHIPMENT').length;
    const rumahTanggaCount = rows.filter(r => r.groupName === 'RUMAH TANGGA').length;
    const withPhoneCount = rows.filter(r => r.hasPhone).length;
    const withoutPhoneCount = totalCount - withPhoneCount;

    const pagiRows = rows.filter(r => r.shiftPeriod === 'PAGI');
    const siangRows = rows.filter(r => r.shiftPeriod === 'SIANG');
    const malamRows = rows.filter(r => r.shiftPeriod === 'MALAM');
    const offRows = rows.filter(r => r.shiftPeriod === 'OFF');
    const unscheduledRows = rows.filter(r => r.shiftPeriod === 'UNSCHEDULED');

    res.json({
      success: true,
      scheduleDate,
      summary: {
        totalCount,
        shipmentCount,
        rumahTanggaCount,
        withPhoneCount,
        withoutPhoneCount,
        pagiCount: pagiRows.length,
        pagiWithPhoneCount: pagiRows.filter(r => r.hasPhone).length,
        siangCount: siangRows.length,
        siangWithPhoneCount: siangRows.filter(r => r.hasPhone).length,
        malamCount: malamRows.length,
        malamWithPhoneCount: malamRows.filter(r => r.hasPhone).length,
        offCount: offRows.length,
        unscheduledCount: unscheduledRows.length,
      },
      employees: rows,
    });
  } catch (err) {
    console.error('[Get 80 Employees Error]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/whatsapp/update-phone - Update nomor telepon karyawan oleh Superadmin
app.post('/api/whatsapp/update-phone', async (req, res) => {
  const { userId, phone } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID wajib disertakan' });
  }
  try {
    const cleanPhone = (phone || '').trim();
    const updateRes = await pool.query(
      `UPDATE hrm_profiles SET phone = $1, updated_at = NOW() WHERE id::text = $2 OR nip = $2 RETURNING id, full_name, nip, is_face_enrolled, welcome_wa_sent`,
      [cleanPhone || null, userId]
    );

    // Jika karyawan sudah enroll wajah tetapi belum pernah mendapatkan notifikasi welcome pertama kali:
    const updatedUser = updateRes.rows[0];
    if (updatedUser && updatedUser.is_face_enrolled && !updatedUser.welcome_wa_sent && cleanPhone.replace(/\D/g, '').length >= 9) {
      sendFaceEnrollmentWelcomeWhatsApp(updatedUser.id).catch(e => console.warn('[Auto Welcome on Phone Update Error]:', e.message));
    }

    res.json({ success: true, message: 'Nomor telepon berhasil diperbarui', phone: cleanPhone });
  } catch (err) {
    console.error('[Update Phone Error]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/whatsapp/broadcast-80 - Kirim broadcast pesan WhatsApp massal ke 80 personil
app.post('/api/whatsapp/broadcast-80', async (req, res) => {
  const { recipients, messageTemplate, delayMs = 1200 } = req.body;

  if (!Array.isArray(recipients) || recipients.length === 0) {
    return res.status(400).json({ success: false, error: 'Daftar penerima pesan wajib disertakan' });
  }

  if (!messageTemplate || !messageTemplate.trim()) {
    return res.status(400).json({ success: false, error: 'Konten pesan template wajib diisi' });
  }

  // Format tanggal hari ini dalam format Bahasa Indonesia
  const now = new Date(Date.now() + 8 * 3600000); // WITA
  const monthsIndo = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
  ];
  const daysIndo = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
  const formattedDate = `${daysIndo[now.getUTCDay()]}, ${now.getUTCDate()} ${monthsIndo[now.getUTCMonth()]} ${now.getUTCFullYear()}`;
  const formattedTime = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')} WITA`;

  const results = [];
  let sentCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (let i = 0; i < recipients.length; i++) {
    const r = recipients[i];
    const rawPhone = (r.phone || '').trim();
    const cleanPhone = rawPhone.replace(/[^0-9]/g, '');

    // Cek kelayakan nomor telepon
    if (!cleanPhone || cleanPhone.length < 9) {
      skippedCount++;
      results.push({
        userId: r.userId || r.id,
        name: r.name || r.fullName,
        nip: r.nip,
        phone: rawPhone || '-',
        status: 'skipped',
        error: 'Nomor WhatsApp belum terdaftar di sistem',
      });
      continue;
    }

    // Personalisasi template pesan dinamis
    const shiftPeriodLabel =
      r.shiftPeriod === 'PAGI'
        ? 'Pagi (Shift I)'
        : r.shiftPeriod === 'SIANG'
        ? 'Siang (Shift II)'
        : r.shiftPeriod === 'MALAM'
        ? 'Malam (Shift III)'
        : r.shiftPeriod === 'OFF'
        ? 'OFF / Libur'
        : 'Reguler';

    let personalized = messageTemplate
      .replace(/{nama}/gi, r.name || r.fullName || 'Rekan Karyawan')
      .replace(/{name}/gi, r.name || r.fullName || 'Rekan Karyawan')
      .replace(/{nip}/gi, r.nip || '-')
      .replace(/{divisi}/gi, r.division || r.divisionName || 'Operasional Lapangan')
      .replace(/{division}/gi, r.division || r.divisionName || 'Operasional Lapangan')
      .replace(/{grup}/gi, r.group || r.groupName || 'Operasional PT FRP')
      .replace(/{group}/gi, r.group || r.groupName || 'Operasional PT FRP')
      .replace(/{shift}/gi, r.shiftName || shiftPeriodLabel)
      .replace(/{jam_shift}/gi, r.shiftHours || '-')
      .replace(/{waktu_shift}/gi, shiftPeriodLabel)
      .replace(/{tanggal}/gi, formattedDate)
      .replace(/{date}/gi, formattedDate)
      .replace(/{waktu}/gi, formattedTime)
      .replace(/{time}/gi, formattedTime);

    try {
      await sendWhatsAppAlert({ phone: cleanPhone, message: personalized });
      sentCount++;
      results.push({
        userId: r.userId || r.id,
        name: r.name || r.fullName,
        nip: r.nip,
        phone: cleanPhone,
        status: 'sent',
        messagePreview: personalized.slice(0, 60) + '...',
      });
    } catch (err) {
      failedCount++;
      results.push({
        userId: r.userId || r.id,
        name: r.name || r.fullName,
        nip: r.nip,
        phone: cleanPhone,
        status: 'failed',
        error: err.message,
      });
    }

    // Jeda anti-spam jika masih ada pesan berikutnya
    if (i < recipients.length - 1 && delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }

  res.json({
    success: true,
    summary: {
      total: recipients.length,
      sent: sentCount,
      skipped: skippedCount,
      failed: failedCount,
    },
    results,
  });
});

// POST /api/whatsapp/send-personal - Kirim pesan WhatsApp manual dari Superadmin ke karyawan tertentu
app.post('/api/whatsapp/send-personal', async (req, res) => {
  try {
    const { userId, phone, message, subject } = req.body;
    if (!userId && !phone) {
      return res.status(400).json({ success: false, error: 'User ID atau Nomor Telepon wajib disertakan' });
    }
    if (!message || !message.trim()) {
      return res.status(400).json({ success: false, error: 'Isi pesan WhatsApp tidak boleh kosong' });
    }

    let targetUser = null;
    if (userId) {
      const uRes = await pool.query(
        'SELECT id, full_name, nip, phone, division_id FROM hrm_profiles WHERE id::text = $1 OR nip = $1 LIMIT 1',
        [userId]
      );
      targetUser = uRes.rows[0];
    }

    const rawPhone = (phone || targetUser?.phone || '').trim();
    const cleanPhone = rawPhone.replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.length < 9) {
      return res.status(400).json({ success: false, error: 'Nomor WhatsApp tidak valid atau belum terdaftar untuk karyawan ini' });
    }

    // Jika nomor diupdate dan ada userId, simpan juga ke profile
    if (userId && phone && phone.trim() !== (targetUser?.phone || '').trim()) {
      await pool.query('UPDATE hrm_profiles SET phone = $1, updated_at = NOW() WHERE id = $2', [phone.trim(), targetUser?.id || userId]).catch(() => {});
    }

    // Format tanggal & waktu WITA
    const now = new Date(Date.now() + 8 * 3600000); // WITA
    const monthsIndo = [
      'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
      'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
    ];
    const daysIndo = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
    const formattedDate = `${daysIndo[now.getUTCDay()]}, ${now.getUTCDate()} ${monthsIndo[now.getUTCMonth()]} ${now.getUTCFullYear()}`;
    const formattedTime = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')} WITA`;

    let personalized = message
      .replace(/{nama}/gi, targetUser?.full_name || 'Rekan Karyawan')
      .replace(/{name}/gi, targetUser?.full_name || 'Rekan Karyawan')
      .replace(/{nip}/gi, targetUser?.nip || '-')
      .replace(/{tanggal}/gi, formattedDate)
      .replace(/{waktu}/gi, formattedTime);

    // Kirim via gateway WhatsApp
    await sendWhatsAppAlert({ phone: cleanPhone, message: personalized });

    // Catat notifikasi in-app
    if (targetUser?.id) {
      await pool.query(`
        INSERT INTO hrm_notifications (id, user_id, title, message, type, is_read, created_at)
        VALUES (gen_random_uuid(), $1, $2, $3, 'system', false, NOW())
      `, [targetUser.id, subject || 'Pemberitahuan Resmi Superadmin', personalized]).catch(() => {});
    }

    res.json({
      success: true,
      message: `Pesan WhatsApp berhasil dikirim ke ${targetUser?.full_name || cleanPhone}`,
      sentTo: cleanPhone
    });
  } catch (err) {
    console.error('[send-personal WA Error]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── 4E. LAPORAN REKAPITULASI SHIFT & PRESENSI OTOMATIS KE SUPERADMIN ───────
// Sesuai instruksi baku Pimpinan & Superadmin:
// Dikirim otomatis setiap hari rentang waktu 2 jam setelah shift dibuka:
// 1. Day Shift & Shift I: 09:30 WITA (Buka 07:30 WITA)
// 2. Shift II: 17:30 WITA (Buka 15:30 WITA)
// 3. Shift III: 00:30 WITA (Buka 22:30 WITA malam sebelumnya)
// Menjangkau 83 personil sah resmi PT FRP (Shipment: 47, Rumah Tangga: 33, Karyawan Tetap: 3)
// Rincian: OFF, HADIR, MANGKIR, CUTI, IZIN/SAKIT, LEMBUR pada Dayshift, Shift I, II, dan III.
// Penerima: KHUSUS SUPERADMIN (081355904897). Dilarang broadcast berkala ini ke Dirut/Pimpinan.

const sentShiftCheckpoints = new Set();

async function generateAndSendSuperadminShiftReport(targetDateStr = null, checkpointTitle = null) {
  try {
    const nowWita = new Date(Date.now() + 8 * 3600000); // WITA
    const finalDateStr = targetDateStr || `${nowWita.getUTCFullYear()}-${String(nowWita.getUTCMonth() + 1).padStart(2, '0')}-${String(nowWita.getUTCDate()).padStart(2, '0')}`;

    const monthsIndo = [
      'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
      'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
    ];
    const daysIndo = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
    const dObj = new Date(finalDateStr + 'T00:00:00Z');
    const formattedDate = `${daysIndo[dObj.getUTCDay()]}, ${dObj.getUTCDate()} ${monthsIndo[dObj.getUTCMonth()]} ${dObj.getUTCFullYear()}`;
    const formattedTime = `${String(nowWita.getUTCHours()).padStart(2, '0')}:${String(nowWita.getUTCMinutes()).padStart(2, '0')} WITA`;

    // Ambil nomor Superadmin dari database
    const sRes = await pool.query("SELECT value FROM hrm_system_settings WHERE key = 'wa_superadmin_phone'");
    const superadminPhone = sRes.rows[0]?.value || '081355904897';

    const todayWitaStr = `${nowWita.getUTCFullYear()}-${String(nowWita.getUTCMonth() + 1).padStart(2, '0')}-${String(nowWita.getUTCDate()).padStart(2, '0')}`;
    const curWitaMins = nowWita.getUTCHours() * 60 + nowWita.getUTCMinutes();
    const isTargetToday = finalDateStr === todayWitaStr;
    const monthPrefix = finalDateStr.slice(0, 7);
    const monthStart = `${monthPrefix}-01`;
    const [mY, mM] = monthPrefix.split('-').map(Number);
    const monthEnd = `${monthPrefix}-${String(new Date(mY, mM, 0).getDate()).padStart(2, '0')}`;
    const targetDow = dObj.getUTCDay(); // 0=Min, 6=Sab

    // Query paralel 83 personil resmi + jadwal + presensi + cuti/izin + lembur SPKL (100% sinkron dengan Dashboard)
    const [profilesRes, schedsRes, attsRes, monthAttUsersRes, leavesRes, otsRes] = await Promise.all([
      pool.query(`
        SELECT p.id, p.full_name, p.nip, p.email, p.operational_group,
               p.custom_start_time::text as custom_start_time, p.custom_end_time::text as custom_end_time,
               (p.face_descriptor IS NOT NULL) as has_face_desc,
               (p.face_enrolled_photo IS NOT NULL) as has_face_photo,
               s.code as shift_code, s.name as shift_name, s.start_time::text as shift_start, s.end_time::text as shift_end
        FROM hrm_profiles p
        LEFT JOIN hrm_shifts s ON p.shift_id = s.id
        WHERE UPPER(REPLACE(REPLACE(COALESCE(p.nip, ''), ' ', ''), '.', '')) LIKE 'FR%'
          AND COALESCE(p.is_active, true) = true
        ORDER BY p.nip ASC
      `),
      pool.query(`
        SELECT user_id, shift_code, shift_name, start_time::text as start_time, end_time::text as end_time, COALESCE(is_off, false) as is_off
        FROM hrm_employee_schedules
        WHERE schedule_date = $1::date
      `, [finalDateStr]),
      pool.query(`
        SELECT user_id, status, clock_in::text as clock_in, clock_out::text as clock_out,
               COALESCE(late_minutes, 0) as late_minutes, shift_name
        FROM hrm_attendances
        WHERE attendance_date = $1::date
          AND COALESCE(is_simulation, false) = false
        ORDER BY created_at ASC
      `, [finalDateStr]),
      pool.query(`
        SELECT DISTINCT user_id
        FROM hrm_attendances
        WHERE attendance_date >= $1::date AND attendance_date <= $2::date
          AND COALESCE(is_simulation, false) = false
          AND status IN ('hadir', 'terlambat', 'present', 'late')
      `, [monthStart, monthEnd]),
      pool.query(`
        SELECT user_id, leave_type, reason
        FROM hrm_leave_requests
        WHERE status = 'approved'
          AND $1::date BETWEEN start_date AND end_date
      `, [finalDateStr]),
      pool.query(`
        SELECT id, user_id, start_time::text as start_time, end_time::text as end_time,
               COALESCE(approved_hours, duration_hours, 0) as hours, source, task_description
        FROM hrm_overtime_records
        WHERE status IN ('approved', 'completed')
          AND date = $1::date
        ORDER BY start_time ASC
      `, [finalDateStr]),
    ]);

    const normalizeGrp = (p) => {
      if (isLeadershipSpecialFieldOfficer(p)) return 'KARYAWAN TETAP';
      const og = (p.operational_group || '').toUpperCase().trim();
      if (og === 'KARYAWAN TETAP') return 'KARYAWAN TETAP';
      if (og === 'RUMAH TANGGA') return 'RUMAH TANGGA';
      if (og === 'SHIPMENT') return 'SHIPMENT';
      const num = parseInt((p.nip || '').replace(/[^0-9]/g, ''), 10);
      if (num >= 7001 && num <= 7033) return 'RUMAH TANGGA';
      return 'SHIPMENT';
    };

    // Urutan WAJIB: SHIFT III -> SHIFT II -> SHIFT I -> DAY SHIFT (mencegah 'Shift II'/'Shift III' salah cocok ke 'Shift I')
    const classifyShiftKey = (code, name, startStr, endStr, grp) => {
      const c = String(code || '').toUpperCase().trim();
      const n = String(name || '').toUpperCase().trim();
      const s = String(startStr || '').substring(0, 5);
      const e = String(endStr || '').substring(0, 5);

      if (c === 'M' || c.includes('SHF-III') || c.includes('MALAM') || n.includes('SHIFT III') || n.includes('SHIFT 3') || n.includes('MALAM') || s === '22:30') {
        return 'SHIFT III';
      }
      if (c === 'S' || c.includes('SHF-II') || c.includes('SIANG') || c.includes('SORE') || n.includes('SHIFT II') || n.includes('SHIFT 2') || s === '15:30') {
        return 'SHIFT II';
      }
      if (c === 'P' || c.includes('SHF-I') || c.includes('PAGI') || n.includes('SHIFT I ') || n.includes('SHIFT I(') || n === 'SHIFT I' || n.includes('SHIFT 1') || (s === '07:30' && e === '15:30')) {
        return 'SHIFT I';
      }
      if (c.includes('DAY') || c.includes('FIELD') || c.includes('EXEC') || n.includes('DAY') || n.includes('PIMPINAN') || n.includes('REGULER') || s === '08:00' || (s === '07:30' && e === '16:30')) {
        return 'DAY SHIFT';
      }
      return grp === 'KARYAWAN TETAP' || grp === 'RUMAH TANGGA' ? 'DAY SHIFT' : 'DAY SHIFT';
    };

    const classifyOtShiftKey = (otStart, otEnd, fallbackShift) => {
      const s = String(otStart || '').substring(0, 5);
      const e = String(otEnd || '').substring(0, 5);
      const [sH] = s.split(':').map(Number);
      const [eH] = e.split(':').map(Number);
      if (Number.isFinite(sH)) {
        if (sH >= 20 || (Number.isFinite(eH) && eH < sH && eH <= 9)) return 'SHIFT III';
        if (sH >= 15 && sH < 20) {
          if (fallbackShift === 'DAY SHIFT' && s >= '16:30' && Number.isFinite(eH) && eH <= 20) return 'DAY SHIFT';
          return 'SHIFT II';
        }
        if (sH >= 5 && sH < 12) return fallbackShift === 'DAY SHIFT' && e >= '16:00' ? 'DAY SHIFT' : 'SHIFT I';
      }
      return fallbackShift || 'DAY SHIFT';
    };

    const isShiftNotStartedYet = (shiftKey) => {
      if (!isTargetToday) return false;
      if (shiftKey === 'SHIFT III') return curWitaMins < 22 * 60 + 30;
      if (shiftKey === 'SHIFT II') return curWitaMins < 15 * 60 + 30;
      if (shiftKey === 'SHIFT I' || shiftKey === 'DAY SHIFT') return curWitaMins < 7 * 60 + 30;
      return false;
    };

    const schedMap = new Map(schedsRes.rows.map((s) => [s.user_id, s]));
    const attMap = new Map();
    for (const a of attsRes.rows) {
      const ex = attMap.get(a.user_id);
      if (!ex || ((a.status === 'hadir' || a.status === 'terlambat') && ex.status !== 'hadir' && ex.status !== 'terlambat')) {
        attMap.set(a.user_id, a);
      }
    }
    const monthAttUserSet = new Set(monthAttUsersRes.rows.map((r) => r.user_id));
    const leaveMap = new Map(leavesRes.rows.map((l) => [l.user_id, l]));

    // Anti-Duplikasi SPKL (Aturan 12)
    const otMap = new Map();
    for (const o of otsRes.rows) {
      const list = otMap.get(o.user_id) || [];
      const oS = String(o.start_time || '').substring(0, 5);
      const oE = String(o.end_time || '').substring(0, 5);
      const dupIdx = list.findIndex((ex) => {
        const eS = String(ex.start_time || '').substring(0, 5);
        const eE = String(ex.end_time || '').substring(0, 5);
        return (oS && eS && oS === eS && oE === eE) || (o.source === 'shift_relief' && ex.source !== 'shift_relief') || (ex.source === 'shift_relief' && o.source !== 'shift_relief');
      });
      if (dupIdx >= 0) {
        if (o.source === 'shift_relief') list[dupIdx] = o;
      } else {
        list.push(o);
      }
      otMap.set(o.user_id, list);
    }

    const emptyBucket = () => ({ total: 0, hadir: 0, telat: 0, cuti: 0, izin: 0, mangkir: 0, blmDaftar: 0, menunggu: 0, off: 0 });
    const makeGroupAcc = () => ({
      total: 0,
      shifts: {
        'SHIFT I': emptyBucket(),
        'SHIFT II': emptyBucket(),
        'SHIFT III': emptyBucket(),
        'DAY SHIFT': emptyBucket(),
        'OFF': emptyBucket(),
      },
    });

    const groupAcc = {
      'SHIPMENT': makeGroupAcc(),
      'RUMAH TANGGA': makeGroupAcc(),
      'KARYAWAN TETAP': makeGroupAcc(),
    };

    const totals = { total: 0, hadir: 0, telat: 0, off: 0, cuti: 0, izin: 0, mangkir: 0, blmDaftar: 0, menunggu: 0 };
    const cutiIzinList = [];
    const mangkirList = [];
    const blmDaftarList = [];
    const lemburList = [];
    let otKerjaCount = 0;
    let otKerjaJam = 0;
    let otOffCount = 0;
    let otOffJam = 0;

    const shortGrp = (g) => (g === 'SHIPMENT' ? 'Shipment' : g === 'RUMAH TANGGA' ? 'R.Tangga' : 'Tetap');
    const shortShift = (s) => (s === 'DAY SHIFT' ? 'Day Shift' : s === 'SHIFT I' ? 'Shift I' : s === 'SHIFT II' ? 'Shift II' : s === 'SHIFT III' ? 'Shift III' : 'OFF');

    for (const p of profilesRes.rows) {
      const grp = normalizeGrp(p);
      const isPermanent = isLeadershipSpecialFieldOfficer(p);
      const sched = schedMap.get(p.id);
      const att = attMap.get(p.id);
      const leave = leaveMap.get(p.id);
      const ots = isPermanent ? [] : (otMap.get(p.id) || []); // Aturan 11: Karyawan Tetap Rp 0 / non-lembur
      const isUnenrolled = !p.has_face_desc && !p.has_face_photo && !monthAttUserSet.has(p.id);

      const isOffSched = Boolean(
        sched
          ? (sched.is_off || String(sched.shift_code || '').toUpperCase() === 'OFF' || String(sched.shift_name || '').toLowerCase().includes('off') || String(sched.shift_name || '').toLowerCase().includes('libur'))
          : (grp === 'KARYAWAN TETAP' && (targetDow === 0 || targetDow === 6))
      );

      let shiftKey = classifyShiftKey(
        sched?.shift_code || p.shift_code,
        att?.shift_name || sched?.shift_name || p.shift_name,
        sched?.start_time || p.custom_start_time || p.shift_start,
        sched?.end_time || p.custom_end_time || p.shift_end,
        grp
      );

      const empOtHours = ots.reduce((sum, o) => sum + (Number(o.hours) || 0), 0);
      const hasOt = ots.length > 0 && empOtHours > 0;
      const primaryOt = ots[0];

      // Status harian mutually-exclusive (100% sama dengan Dashboard)
      let status = 'MENUNGGU';
      let isLate = false;
      let leaveTag = '';
      if (att && (att.status === 'hadir' || att.status === 'terlambat' || att.status === 'present' || att.status === 'late')) {
        status = 'HADIR';
        isLate = att.status === 'terlambat' || att.status === 'late' || Number(att.late_minutes || 0) > 0;
      } else if (leave) {
        const lt = String(leave.leave_type || '').toLowerCase();
        if (lt.includes('sakit') || lt.includes('sick')) { status = 'IZIN'; leaveTag = 'Sakit'; }
        else if (lt.includes('izin') || lt.includes('permit')) { status = 'IZIN'; leaveTag = 'Izin'; }
        else { status = 'CUTI'; leaveTag = 'Cuti'; }
      } else if (att && att.status === 'cuti') {
        status = 'CUTI'; leaveTag = 'Cuti';
      } else if (att && att.status === 'sakit') {
        status = 'IZIN'; leaveTag = 'Sakit';
      } else if (att && att.status === 'izin') {
        status = 'IZIN'; leaveTag = 'Izin';
      } else if (att && (att.status === 'alfa' || att.status === 'alpha' || att.status === 'mangkir')) {
        status = 'MANGKIR';
      } else if (isOffSched) {
        status = 'OFF';
      } else if (isUnenrolled) {
        status = 'BELUM_DAFTAR';
      } else if (isShiftNotStartedYet(shiftKey)) {
        status = 'MENUNGGU';
      } else {
        status = 'MANGKIR';
      }

      if (status === 'OFF') {
        shiftKey = 'OFF';
      } else if (isOffSched && hasOt) {
        shiftKey = classifyOtShiftKey(primaryOt?.start_time, primaryOt?.end_time, 'SHIFT I');
      }

      const gBucket = groupAcc[grp];
      const sBucket = gBucket.shifts[shiftKey] || gBucket.shifts['DAY SHIFT'];
      gBucket.total++;
      sBucket.total++;
      totals.total++;

      if (status === 'HADIR') {
        sBucket.hadir++; totals.hadir++;
        if (isLate) { sBucket.telat++; totals.telat++; }
      } else if (status === 'OFF') {
        sBucket.off++; totals.off++;
      } else if (status === 'CUTI') {
        sBucket.cuti++; totals.cuti++;
        cutiIzinList.push(`• [${shortGrp(grp)} • ${shortShift(shiftKey)}] ${p.full_name} (${leaveTag || 'Cuti'})`);
      } else if (status === 'IZIN') {
        sBucket.izin++; totals.izin++;
        cutiIzinList.push(`• [${shortGrp(grp)} • ${shortShift(shiftKey)}] ${p.full_name} (${leaveTag || 'Izin/Sakit'})`);
      } else if (status === 'MANGKIR') {
        sBucket.mangkir++; totals.mangkir++;
        mangkirList.push(`• [${shortGrp(grp)} • ${shortShift(shiftKey)}] ${p.full_name} (${p.nip})`);
      } else if (status === 'BELUM_DAFTAR') {
        sBucket.blmDaftar++; totals.blmDaftar++;
        blmDaftarList.push({ grp, shift: shiftKey, nip: p.nip, name: p.full_name });
      } else {
        sBucket.menunggu++; totals.menunggu++;
      }

      if (hasOt) {
        const otShiftKey = classifyOtShiftKey(primaryOt?.start_time, primaryOt?.end_time, shiftKey === 'OFF' ? 'SHIFT I' : shiftKey);
        const otRange = primaryOt?.start_time && primaryOt?.end_time
          ? `${String(primaryOt.start_time).substring(0, 5)}–${String(primaryOt.end_time).substring(0, 5)}`
          : '';
        const otTypeLabel = isOffSched ? 'Hari OFF' : 'Hari Kerja';
        if (isOffSched) {
          otOffCount++;
          otOffJam = Math.round((otOffJam + empOtHours) * 100) / 100;
        } else {
          otKerjaCount++;
          otKerjaJam = Math.round((otKerjaJam + empOtHours) * 100) / 100;
        }
        lemburList.push(
          `• [${shortGrp(grp)} • ${shortShift(otShiftKey)}] ${p.full_name} (${otRange ? `${otRange}, ` : ''}${empOtHours}j • ${otTypeLabel})`
        );
      }
    }

    const formatGroupBlock = (icon, title, grpKey) => {
      const g = groupAcc[grpKey];
      const lines = [`${icon} *${title} (${g.total} Org):*`];
      const activeShiftKeys = ['SHIFT I', 'SHIFT II', 'SHIFT III', 'DAY SHIFT'];
      const shiftStartLabel = { 'SHIFT I': '07:30', 'SHIFT II': '15:30', 'SHIFT III': '22:30', 'DAY SHIFT': '07:30' };

      for (const sk of activeShiftKeys) {
        const b = g.shifts[sk];
        if (!b || b.total === 0) continue;
        if (b.menunggu === b.total) {
          lines.push(`• ${shortShift(sk)} (${b.total}): ⏳ Menunggu buka ${shiftStartLabel[sk]} WITA`);
          continue;
        }
        const parts = [`Hadir ${b.hadir}${b.telat > 0 ? ` (${b.telat} telat)` : ''}`];
        if (b.cuti + b.izin > 0) parts.push(`Cuti/Izin ${b.cuti + b.izin}`);
        if (b.mangkir > 0) parts.push(`Mangkir ${b.mangkir}`);
        if (b.blmDaftar > 0) parts.push(`Blm Daftar ${b.blmDaftar}`);
        if (b.menunggu > 0) parts.push(`Tunggu ${b.menunggu}`);
        lines.push(`• ${shortShift(sk)} (${b.total}): ${parts.join(' | ')}`);
      }
      if (g.shifts['OFF'].total > 0) {
        lines.push(`• OFF Roster: ${g.shifts['OFF'].total} Org`);
      }
      return lines.join('\n');
    };

    const totalSumCheck = totals.hadir + totals.off + totals.cuti + totals.izin + totals.mangkir + totals.blmDaftar + totals.menunggu;
    const totalOtCount = otKerjaCount + otOffCount;
    const totalOtJam = Math.round((otKerjaJam + otOffJam) * 100) / 100;

    const msgLines = [
      `📊 *UPDATE PRESENSI SDM — PT. FAWWAZ RESKI PERWIRA*`,
      `📅 ${formattedDate} • ⏰ ${formattedTime}`,
      `📌 ${checkpointTitle || 'Laporan Checkpoint Shift'}`,
      `━━━━━━━━━━━━━━━━━━━━━━━━`,
      formatGroupBlock('🚢', 'SHIPMENT', 'SHIPMENT'),
      ``,
      formatGroupBlock('🏠', 'RUMAH TANGGA', 'RUMAH TANGGA'),
      ``,
      formatGroupBlock('⭐', 'KARYAWAN TETAP', 'KARYAWAN TETAP'),
      `━━━━━━━━━━━━━━━━━━━━━━━━`,
      `📈 *TOTAL ${totalSumCheck}/${totals.total} PERSONIL ✓*`,
      `✅ Hadir: *${totals.hadir}*${totals.telat > 0 ? ` (${totals.telat} telat)` : ''} | 🏖️ OFF: *${totals.off}*`,
      `📝 Cuti: *${totals.cuti}* | 🏥 Izin/Sakit: *${totals.izin}*`,
      `⚠️ Mangkir: *${totals.mangkir}* | 👤 Blm Daftar: *${totals.blmDaftar}*${totals.menunggu > 0 ? ` | ⏳ Tunggu: *${totals.menunggu}*` : ''}`,
    ];

    if (cutiIzinList.length > 0) {
      msgLines.push(`━━━━━━━━━━━━━━━━━━━━━━━━`);
      msgLines.push(`📝 *CUTI / IZIN / SAKIT (${cutiIzinList.length} Org):*`);
      msgLines.push(...cutiIzinList);
    }

    if (mangkirList.length > 0) {
      msgLines.push(`━━━━━━━━━━━━━━━━━━━━━━━━`);
      msgLines.push(`⚠️ *MANGKIR / ALPA RIIL (${mangkirList.length} Org):*`);
      msgLines.push(...mangkirList);
    }

    if (blmDaftarList.length > 0) {
      msgLines.push(`👤 *Blm Daftar Wajah (${blmDaftarList.length} Org):* ${blmDaftarList.map((x) => `${x.name} (${x.nip})`).join(', ')}`);
    }

    msgLines.push(`━━━━━━━━━━━━━━━━━━━━━━━━`);
    if (totalOtCount > 0) {
      msgLines.push(`⚡ *LEMBUR SPKL (${totalOtCount} Org • ${totalOtJam} Jam)* _(Terpisah dari Headcount)_`);
      msgLines.push(`   Hari Kerja: ${otKerjaCount} (${otKerjaJam}j) | Hari OFF: ${otOffCount} (${otOffJam}j)`);
      msgLines.push(...lemburList);
    } else {
      msgLines.push(`⚡ *LEMBUR SPKL:* Nihil (0 Org)`);
    }

    msgLines.push(`━━━━━━━━━━━━━━━━━━━━━━━━`);
    msgLines.push(`_Radar Otomatis PT. FAWWAZ RESKI PERWIRA (Khusus Superadmin)_`);

    const message = msgLines.join('\n');

    console.log(`[Superadmin Shift Report] Mengirim update presensi ke Superadmin (${superadminPhone})...`);
    const waRes = await sendWhatsAppAlert({ phone: superadminPhone, message });
    console.log(`[Superadmin Shift Report] Sukses dikirim.`);

    return {
      success: true,
      targetDate: finalDateStr,
      recipient: superadminPhone,
      message,
      summary: {
        totalOfficial: totals.total,
        ...totals,
        lembur: { totalOtCount, totalOtJam, otKerjaCount, otKerjaJam, otOffCount, otOffJam },
        groups: groupAcc,
      },
      waRes,
    };
  } catch (err) {
    console.error('[generateAndSendSuperadminShiftReport Error]:', err.message);
    return { success: false, error: err.message };
  }
}

// Background scheduler pemeriksaan jam checkpoint shift
async function checkAndSendScheduledShiftReports() {
  try {
    const nowWita = new Date(Date.now() + 8 * 3600000); // WITA
    const hours = String(nowWita.getUTCHours()).padStart(2, '0');
    const minutes = String(nowWita.getUTCMinutes()).padStart(2, '0');
    const timeStr = `${hours}:${minutes}`;
    const dateStr = `${nowWita.getUTCFullYear()}-${String(nowWita.getUTCMonth() + 1).padStart(2, '0')}-${String(nowWita.getUTCDate()).padStart(2, '0')}`;

    let checkpointTitle = null;
    let targetDate = dateStr;

    if (timeStr === '09:30') {
      checkpointTitle = 'Checkpoint 1 (2 Jam Pasca Buka Day Shift & Shift I - 07:30 WITA)';
    } else if (timeStr === '17:30') {
      checkpointTitle = 'Checkpoint 2 (2 Jam Pasca Buka Shift II - 15:30 WITA)';
    } else if (timeStr === '00:30') {
      checkpointTitle = 'Checkpoint 3 (2 Jam Pasca Buka Shift III - 22:30 WITA)';
      // Shift III dibuka 22:30 pada malam sebelumnya (N-1)
      const prevDate = new Date(nowWita.getTime() - 24 * 3600000);
      targetDate = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, '0')}-${String(prevDate.getUTCDate()).padStart(2, '0')}`;
    }

    if (checkpointTitle) {
      const checkpointKey = `${targetDate}_${timeStr}`;
      if (!sentShiftCheckpoints.has(checkpointKey)) {
        sentShiftCheckpoints.add(checkpointKey);
        console.log(`[Scheduler] Triggering Superadmin Shift Report for ${checkpointKey}: ${checkpointTitle}`);
        await generateAndSendSuperadminShiftReport(targetDate, checkpointTitle);
      }
    }
  } catch (err) {
    console.warn('[checkAndSendScheduledShiftReports Error]:', err.message);
  }
}

// Endpoint manual trigger laporan shift ke Superadmin
app.post('/api/admin/reports/send-shift-checkpoint', async (req, res) => {
  try {
    const { targetDate, checkpointTitle } = req.body;
    const result = await generateAndSendSuperadminShiftReport(targetDate || null, checkpointTitle || null);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// SUPERADMIN BACKUP OTOMATIS, RESTORE & SYSTEM MAINTENANCE
// ══════════════════════════════════════════════════════════════════════════════
app.get('/api/system/maintenance-status', async (req, res) => {
  try {
    const settings = await systemMaintenance.getMaintenanceSettings(pool);
    res.json({
      success: true,
      maintenanceMode: settings.maintenanceMode,
      maintenanceMessage: settings.maintenanceMessage,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/superadmin/maintenance/overview', async (req, res) => {
  try {
    const data = await systemMaintenance.getDatabaseHealthOverview(pool);
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/superadmin/maintenance/settings', async (req, res) => {
  try {
    const settings = await systemMaintenance.saveMaintenanceSettings(pool, req.body || {});
    res.json({ success: true, data: settings });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/superadmin/maintenance/backup', async (req, res) => {
  try {
    const trigger = req.body?.trigger === 'auto' ? 'auto' : 'manual';
    const result = await systemMaintenance.createDatabaseBackup(pool, trigger);
    res.json({ success: true, data: result });
  } catch (err) {
    console.error('[Maintenance Backup Error]:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/superadmin/maintenance/backups/:filename/download', async (req, res) => {
  try {
    const { base, resolved } = systemMaintenance.getSafeBackupPath(req.params.filename);
    res.download(resolved, base);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/superadmin/maintenance/restore', express.json({ limit: '100mb' }), async (req, res) => {
  try {
    const { filename, base64Data } = req.body || {};
    let result;
    if (base64Data) {
      result = await systemMaintenance.restoreDatabaseFromBase64(pool, { filename, base64Data });
    } else if (filename) {
      result = await systemMaintenance.restoreDatabaseFromFile(pool, filename);
    } else {
      return res.status(400).json({ success: false, error: 'Pilih file backup atau unggah file .dump/.sql' });
    }
    res.json({ success: true, data: result });
  } catch (err) {
    console.error('[Maintenance Restore Error]:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/superadmin/maintenance/backups/:filename', async (req, res) => {
  try {
    const result = await systemMaintenance.deleteBackupFile(req.params.filename);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/superadmin/maintenance/vacuum', async (req, res) => {
  try {
    const result = await systemMaintenance.runDatabaseVacuum(pool);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/superadmin/maintenance/cleanup-photos', async (req, res) => {
  try {
    await enforceEphemeralPhotoRetention();
    res.json({ success: true, data: { cleanedAt: new Date().toISOString() } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Start Server
async function start() {
  try {
    await initDb();
    await seedInitialUsers();
    await seedOfficialLeaveBaselines(pool).catch((e) => console.warn('[BaselineSeed Note]:', e.message));
    await enforceEphemeralPhotoRetention();
    await syncAllUserBiometricEmbeddings();

    // Jalankan pembersihan foto berkala setiap 6 jam
    setInterval(enforceEphemeralPhotoRetention, 6 * 60 * 60 * 1000);

    // Jalankan auto-close presensi tertib setiap 15 menit
    setInterval(runAutoCloseCompliantAttendance, 15 * 60 * 1000);
    // Jalankan satu kali saat startup
    runAutoCloseCompliantAttendance().catch(() => {});

    // Jalankan auto-marking mangkir setiap 30 menit
    setInterval(() => runAutoMarkMangkirAttendance().catch(() => {}), 30 * 60 * 1000);
    // Jalankan satu kali saat startup
    runAutoMarkMangkirAttendance().catch(() => {});

    // Jalankan pengingat lupa ceklok masuk/pulang setiap 15 menit
    setInterval(() => runClockReminderJob().catch(() => {}), 15 * 60 * 1000);
    runClockReminderJob().catch(() => {});

    // Jalankan auto-tutup tahun setelah Shift III 31 Des 2026 berakhir, cek tiap 5 menit
    setInterval(() => runYearEndAutoClose().catch(() => {}), 5 * 60 * 1000);
    runYearEndAutoClose().catch(() => {});

    // Jalankan auto-rollover jadwal shift bersambung (bulan berjalan N, N+1, N+2) saat startup & tiap 6 jam
    const runContinuousRosterRolloverJob = async () => {
      try {
        const witaNow = new Date(Date.now() + 8 * 3600 * 1000);
        const curYm = `${witaNow.getUTCFullYear()}-${String(witaNow.getUTCMonth() + 1).padStart(2, '0')}`;
        const next1 = shiftYearMonth(curYm, 1);
        const next2 = shiftYearMonth(curYm, 2);
        await ensureMonthRosterContinuity(pool, curYm);
        await ensureMonthRosterContinuity(pool, next1);
        await ensureMonthRosterContinuity(pool, next2);
      } catch (e) {
        console.warn('[RosterContinuity Job Warn]:', e.message);
      }
    };
    setInterval(runContinuousRosterRolloverJob, 6 * 60 * 60 * 1000);
    runContinuousRosterRolloverJob().catch(() => {});

    // Jalankan scheduler laporan berkala shift 83 SDM ke Superadmin setiap 1 menit (09:30, 17:30, 00:30 WITA)
    setInterval(checkAndSendScheduledShiftReports, 60 * 1000);
    checkAndSendScheduledShiftReports().catch(() => {});

    // Jalankan scheduler backup database otomatis harian (WITA)
    systemMaintenance.startDailyBackupScheduler(pool);

    const server = app.listen(PORT, '0.0.0.0', () => {
      console.log(`[HRM-Backend] Server running on port ${PORT}`);
    });
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    server.requestTimeout = 120000;
  } catch (err) {
    console.error('[HRM-Backend] Startup fatal error:', err);
    process.exit(1);
  }
}

start();
