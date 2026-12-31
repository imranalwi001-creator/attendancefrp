// ═══════════════════════════════════════════════════════════════════════════════
// PT. FAWWAZ RESKI PERWIRA (FRP) — LEAVE LEDGER & OVERTIME ARREARS (N-1) SYNC
// Covers 3 Official Groups:
//   1. RUMAH TANGGA (FR07001 - FR07033): Quota 12 Days (Mar 2026 - Feb 2027)
//   2. SHIPMENT     (FR07034 - FR07080): Quota  9 Days (Apr 2026 - Dec 2026)
//   3. KARYAWAN TETAP (Aslam, Samsi, Takdir): Quota 12 Days (Mar 2026 - Feb 2027)
// ═══════════════════════════════════════════════════════════════════════════════

const LEADERSHIP_NIPS = new Set(['FRP07065', 'FRP07046']);
const LEADERSHIP_EMAILS = new Set([
  'aslamfaisal10okt@gmail.com',
  'abangelsamsi@gmail.com',
  'mtakdir46@gmail.com',
]);

const DAY_SHIFT_NIPS = new Set([
  'FR07001', 'FR07002', 'FR07003', 'FR07004', 'FR07005',
  'FR07007',
  'FR07013', 'FR07014', 'FR07015', 'FR07016', 'FR07017', 'FR07018', 'FR07019', 'FR07020', 'FR07021', 'FR07022',
  'FR07028',
  'FR07042', 'FR07044', 'FR07046',
]);

function normalizeNip(nip) {
  return String(nip || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function classifyFrpGroup(profile) {
  if (!profile) return 'OTHER';
  const email = String(profile.email || '').trim().toLowerCase();
  const normNip = normalizeNip(profile.nip);
  const fullName = String(profile.full_name || profile.fullName || '').trim().toLowerCase();
  const opGroup = String(profile.operational_group || profile.operationalGroup || '').trim().toUpperCase();
  const id = String(profile.id || '').trim().toLowerCase();

  // 1. Karyawan Tetap (Muh Aslam Faisal, La Unga Samsi, Takdir)
  if (opGroup === 'KARYAWAN TETAP' || opGroup.includes('TETAP')) {
    return 'KARYAWAN TETAP';
  }

  if (['ebf10b16-ab2f-4b53-ab22-b3ffc00694db', '2ce41a19-0c65-45d3-913e-a68a02203fe2', '0a49f92e-5733-4b72-947c-7361f9490632'].includes(id)) {
    return 'KARYAWAN TETAP';
  }

  if (LEADERSHIP_EMAILS.has(email) || LEADERSHIP_NIPS.has(normNip)) {
    return 'KARYAWAN TETAP';
  }

  if (email.includes('samsi') || email.includes('abangelsamsi') || fullName.includes('samsi') || fullName.includes('unga') || fullName.includes('aslam') || (fullName.includes('takdir') && !fullName.includes('rusdi'))) {
    return 'KARYAWAN TETAP';
  }

  // 2. Grup Operasional Database jika sudah diset
  if (opGroup.includes('RUMAH TANGGA') || opGroup.includes('WISMA')) return 'RUMAH TANGGA';
  if (opGroup.includes('SHIPMENT')) return 'SHIPMENT';

  // 3. Ekstrak nomor urut NIP FR: FR07001-FR07033 (Rumah Tangga) vs FR07034-FR07080 (Shipment)
  const m = normNip.match(/^FR(?:07)?(\d{2,3})$/);
  if (m) {
    const seq = parseInt(m[1], 10);
    if (seq >= 1 && seq <= 33) return 'RUMAH TANGGA';
    if (seq >= 34 && seq <= 80) return 'SHIPMENT';
  }
  return 'OTHER';
}

function isOfficialFrpEmployee(profile) {
  if (!profile) return false;
  const email = String(profile.email || '').trim().toLowerCase();
  if (email.includes('simulasi') || email.includes('demo') || email.includes('test')) return false;
  const grp = classifyFrpGroup(profile);
  return grp !== 'OTHER';
}

function extractFrpSequence(nip) {
  const m = normalizeNip(nip).match(/^FR(?:P)?(?:07)?(\d{2,3})$/);
  return m ? parseInt(m[1], 10) : 9999;
}

const KARYAWAN_TETAP_DAILY_RATE = 140000;

function countWeekdaysInMonth(yearMonth) {
  const [yStr, mStr] = String(yearMonth || '').split('-');
  const year = parseInt(yStr, 10);
  const month = parseInt(mStr, 10);
  if (!year || !month || month < 1 || month > 12) return 21;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  let workdays = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const dow = new Date(Date.UTC(year, month - 1, d)).getUTCDay();
    if (dow !== 0 && dow !== 6) workdays += 1;
  }
  return workdays;
}

// Override permanen hari kerja Karyawan Tetap per bulan (tabel hrm_karyawan_tetap_workdays).
// Jika tidak ada baris untuk user+bulan, dipakai jumlah hari Senin-Jumat bulan tersebut.
async function loadKaryawanTetapWorkdaysMap(pool, yearMonth) {
  const map = new Map();
  try {
    const res = await pool.query(
      'SELECT user_id, workdays FROM hrm_karyawan_tetap_workdays WHERE year_month = $1',
      [yearMonth]
    );
    for (const r of res.rows) map.set(r.user_id, Number(r.workdays));
  } catch (e) {
    console.warn('[KaryawanTetapWorkdays] Override belum tersedia:', e.message);
  }
  return map;
}

// Baseline resmi dari dokumen Excel Pimpinan:
// 1. REKAP CUTI RUMAH TANGGA DAN WISMA TAHUN KE 2 (Mar 2026 - Okt 2026)
const RUMAH_TANGGA_BASELINE = {
  FR07001: { '2026-04': 2, '2026-07': 1, '2026-09': 2, '2026-10': 2 },
  FR07002: { '2026-10': 2 },
  FR07003: { '2026-04': 2 },
  FR07004: { '2026-04': 1, '2026-07': 4 },
  FR07005: { '2026-06': 1, '2026-07': 1 },
  FR07006: { '2026-05': 2, '2026-08': 1 },
  FR07007: { '2026-03': 2, '2026-04': 2, '2026-07': 1, '2026-09': 1, '2026-10': 1 },
  FR07008: { '2026-03': 4 },
  FR07009: {},
  FR07010: { '2026-03': 2, '2026-09': 1, '2026-10': 2 },
  FR07011: {},
  FR07012: { '2026-04': 1, '2026-06': 1, '2026-08': 2 },
  FR07013: { '2026-04': 3, '2026-07': 1 },
  FR07014: { '2026-04': 1 },
  FR07015: { '2026-04': 2, '2026-05': 1, '2026-08': 1, '2026-10': 1 },
  FR07016: {},
  FR07017: { '2026-04': 1, '2026-09': 1 },
  FR07018: { '2026-06': 2 },
  FR07019: { '2026-05': 1, '2026-09': 1 },
  FR07020: { '2026-10': 6 },
  FR07021: { '2026-07': 2 },
  FR07022: { '2026-06': 1, '2026-07': 1, '2026-10': 1 },
  FR07023: { '2026-08': 4 },
  FR07024: {},
  FR07025: { '2026-03': 3, '2026-08': 5 },
  FR07026: { '2026-07': 1 },
  FR07027: {},
  FR07028: { '2026-05': 1, '2026-06': 1, '2026-07': 1, '2026-10': 1 },
  FR07029: { '2026-03': 2 },
  FR07030: { '2026-09': 1 },
  FR07031: { '2026-04': 2, '2026-07': 1, '2026-08': 1 },
  FR07032: {},
  FR07033: { '2026-03': 1, '2026-06': 2 },
};

// 2. REKAPAN CUTI ADENDDUM SHIPMENT PT FAWWAZ RESKI PERWIRA (Apr 2026 - Okt 2026: Total 225 terpakai, 198 sisa s/d Okt)
const SHIPMENT_BASELINE = {
  FR07034: { '2026-07': 1, '2026-10': 1 },
  FR07035: { '2026-04': 5, '2026-07': 1, '2026-09': 1 },
  FR07036: { '2026-04': 4, '2026-06': 1, '2026-07': 1, '2026-08': 1, '2026-10': 2 },
  FR07037: { '2026-06': 1, '2026-08': 1, '2026-09': 2, '2026-10': 1 },
  FR07038: { '2026-04': 2, '2026-10': 2 },
  FR07039: { '2026-05': 3, '2026-06': 1, '2026-09': 2, '2026-10': 1 },
  FR07040: { '2026-04': 2, '2026-06': 1, '2026-08': 2, '2026-09': 1 },
  FR07041: { '2026-04': 1, '2026-06': 1, '2026-07': 1, '2026-08': 2, '2026-10': 1 },
  FR07042: { '2026-04': 1, '2026-06': 1, '2026-08': 1 },
  FR07043: { '2026-04': 2, '2026-09': 1, '2026-10': 1 },
  FR07044: {},
  FR07045: { '2026-09': 4 },
  FR07046: { '2026-05': 1, '2026-06': 1 },
  FR07047: { '2026-07': 5 },
  FR07048: { '2026-04': 2, '2026-05': 2, '2026-07': 2 },
  FR07049: { '2026-05': 3, '2026-07': 1, '2026-08': 2, '2026-10': 1 },
  FR07050: { '2026-06': 1, '2026-07': 1, '2026-08': 3, '2026-09': 2, '2026-10': 1 },
  FR07051: { '2026-04': 1, '2026-05': 1, '2026-06': 2, '2026-07': 1, '2026-08': 1, '2026-09': 3 },
  FR07052: { '2026-05': 1, '2026-06': 3, '2026-07': 2 },
  FR07053: { '2026-04': 1, '2026-05': 2, '2026-06': 1, '2026-07': 2, '2026-08': 3 },
  FR07054: { '2026-07': 2, '2026-09': 2, '2026-10': 2 },
  FR07055: { '2026-04': 3, '2026-10': 2 },
  FR07056: { '2026-06': 5, '2026-07': 1 },
  FR07057: { '2026-04': 1, '2026-05': 3, '2026-08': 1 },
  FR07058: { '2026-05': 1, '2026-07': 2, '2026-08': 3, '2026-10': 3 },
  FR07059: { '2026-04': 2, '2026-05': 4, '2026-07': 1, '2026-08': 2 },
  FR07060: { '2026-05': 3, '2026-06': 1, '2026-09': 2, '2026-10': 2 },
  FR07061: { '2026-05': 1, '2026-07': 1, '2026-08': 1, '2026-10': 1 },
  FR07062: { '2026-04': 3, '2026-05': 1, '2026-07': 2, '2026-08': 1, '2026-09': 2 },
  FR07063: { '2026-07': 1, '2026-09': 3 },
  FR07064: { '2026-04': 1, '2026-07': 1, '2026-08': 1, '2026-09': 1, '2026-10': 1 },
  FR07065: { '2026-04': 2, '2026-07': 2, '2026-08': 1, '2026-10': 4 },
  FR07066: { '2026-04': 2, '2026-07': 1, '2026-09': 1 },
  FR07067: {},
  FR07068: { '2026-07': 1 },
  FR07069: { '2026-04': 2, '2026-06': 3, '2026-09': 1 },
  FR07070: { '2026-09': 1, '2026-10': 4 },
  FR07071: { '2026-04': 2, '2026-08': 1, '2026-09': 1, '2026-10': 2 },
  FR07072: { '2026-04': 1, '2026-05': 1, '2026-07': 4 },
  FR07073: { '2026-07': 3 },
  FR07074: { '2026-08': 3 },
  FR07075: {},
  FR07076: { '2026-09': 3 },
  FR07077: {},
  FR07078: {},
  FR07079: {},
  FR07080: {},
};

function isAnnualLeaveType(leaveType) {
  const t = String(leaveType || '').trim().toLowerCase();
  return t === 'cuti_tahunan' || t === 'annual_leave' || t === 'cuti';
}

const RT_MONTHS = ['2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02'];
const SHP_MONTHS = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'];
const MONTH_SHORT_ID = {
  '01': 'JAN', '02': 'FEB', '03': 'MAR', '04': 'APR',
  '05': 'MEI', '06': 'JUN', '07': 'JUL', '08': 'AGU',
  '09': 'SEP', '10': 'OKT', '11': 'NOV', '12': 'DES',
};

function formatMonthLabel(mk) {
  const [y, m] = String(mk || '').split('-');
  return `${MONTH_SHORT_ID[m] || m} '${(y || '').slice(2)}`;
}

function extractMonthKey(val) {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    return `${y}-${m}`;
  }
  const s = String(val || '').trim();
  return /^\d{4}-\d{2}/.test(s) ? s.slice(0, 7) : '';
}

async function recalculateUserLeaveUsedDays(pool, userId) {
  if (!userId) return 0;
  // 1. Historical baseline + manual adjustment from ledger
  const ledgerRes = await pool.query(`
    SELECT COALESCE(SUM(days_delta), 0) AS ledger_days
    FROM hrm_leave_ledger
    WHERE user_id = $1
      AND entry_type IN ('HISTORICAL_BASELINE', 'MANUAL_ADJUSTMENT')
  `, [userId]);
  const ledgerDays = parseInt(ledgerRes.rows[0]?.ledger_days || 0, 10);

  // 2. Active annual leave requests (pending = langsung potong saat pengajuan, approved = tetap terhitung)
  const reqRes = await pool.query(`
    SELECT COALESCE(SUM(total_days), 0) AS req_days
    FROM hrm_leave_requests
    WHERE user_id = $1
      AND LOWER(leave_type) IN ('cuti_tahunan', 'annual_leave', 'cuti')
      AND status IN ('pending', 'approved')
      AND start_date >= '2026-10-01'
  `, [userId]);
  const reqDays = parseInt(reqRes.rows[0]?.req_days || 0, 10);

  const totalUsed = Math.max(0, ledgerDays + reqDays);
  await pool.query(
    'UPDATE hrm_profiles SET used_leave_days = $1, updated_at = NOW() WHERE id = $2',
    [totalUsed, userId]
  );
  return totalUsed;
}

async function seedOfficialLeaveBaselines(pool) {
  const profRes = await pool.query(
    'SELECT id, nip, email, full_name, annual_leave_quota, used_leave_days FROM hrm_profiles WHERE is_active = true'
  );
  let syncedCount = 0;

  for (const p of profRes.rows) {
    const group = classifyFrpGroup(p);
    if (group === 'OTHER') continue;

    const normNip = normalizeNip(p.nip);
    const targetQuota = group === 'SHIPMENT' ? 9 : 12;
    if (Number(p.annual_leave_quota) !== targetQuota) {
      await pool.query('UPDATE hrm_profiles SET annual_leave_quota = $1 WHERE id = $2', [targetQuota, p.id]);
    }

    if (group === 'RUMAH TANGGA' || group === 'SHIPMENT') {
      const monthMap = group === 'RUMAH TANGGA'
        ? (RUMAH_TANGGA_BASELINE[normNip] || {})
        : (SHIPMENT_BASELINE[normNip] || {});

      for (const [mKey, days] of Object.entries(monthMap)) {
        if (!days || days <= 0) continue;
        await pool.query(`
          INSERT INTO hrm_leave_ledger (user_id, leave_request_id, month_key, entry_type, days_delta, notes, created_by)
          VALUES ($1, NULL, $2, 'HISTORICAL_BASELINE', $3, $4, 'SYSTEM_EXCEL_SYNC')
          ON CONFLICT (user_id, month_key, entry_type) WHERE entry_type = 'HISTORICAL_BASELINE'
          DO UPDATE SET days_delta = EXCLUDED.days_delta, notes = EXCLUDED.notes;
        `, [p.id, mKey, days, `Rekap Resmi ${group} (${mKey})`]);
      }
      syncedCount++;
    } else if (group === 'KARYAWAN TETAP') {
      // Pertahankan riwayat existing jika belum ada entry baseline di ledger
      const existRes = await pool.query(
        "SELECT 1 FROM hrm_leave_ledger WHERE user_id = $1 AND entry_type = 'HISTORICAL_BASELINE' LIMIT 1",
        [p.id]
      );
      if (existRes.rows.length === 0) {
        const postOctRes = await pool.query(`
          SELECT COALESCE(SUM(total_days), 0) AS d
          FROM hrm_leave_requests
          WHERE user_id = $1
            AND LOWER(leave_type) IN ('cuti_tahunan', 'annual_leave', 'cuti')
            AND status IN ('pending', 'approved')
            AND start_date >= '2026-10-01'
        `, [p.id]);
        const postOctDays = parseInt(postOctRes.rows[0]?.d || 0, 10);
        const priorDays = Math.max(0, Number(p.used_leave_days || 0) - postOctDays);
        if (priorDays > 0) {
          await pool.query(`
            INSERT INTO hrm_leave_ledger (user_id, leave_request_id, month_key, entry_type, days_delta, notes, created_by)
            VALUES ($1, NULL, '2026-09', 'HISTORICAL_BASELINE', $2, 'Saldo Terpakai Awal Karyawan Tetap', 'SYSTEM_INITIAL_SYNC')
            ON CONFLICT (user_id, month_key, entry_type) WHERE entry_type = 'HISTORICAL_BASELINE'
            DO NOTHING;
          `, [p.id, priorDays]);
        }
      }
      syncedCount++;
    }

    await recalculateUserLeaveUsedDays(pool, p.id);
  }

  // Perbaiki status hrm_attendances yang sebelumnya tersinkronisasi sebagai 'cuti' padahal pengajuannya adalah sick_leave / izin / unpaid_leave
  await pool.query(`
    UPDATE hrm_attendances a
    SET status = CASE
      WHEN LOWER(l.leave_type) LIKE '%sakit%' OR LOWER(l.leave_type) LIKE '%sick%' THEN 'sakit'
      ELSE 'izin'
    END,
    updated_at = NOW()
    FROM hrm_leave_requests l
    WHERE a.user_id = l.user_id
      AND a.attendance_date BETWEEN l.start_date AND l.end_date
      AND l.status = 'approved'
      AND a.status = 'cuti'
      AND (
        LOWER(l.leave_type) LIKE '%sakit%'
        OR LOWER(l.leave_type) LIKE '%sick%'
        OR LOWER(l.leave_type) LIKE '%izin%'
        OR LOWER(l.leave_type) LIKE '%emergency%'
        OR LOWER(l.leave_type) LIKE '%permission%'
        OR LOWER(l.leave_type) LIKE '%unpaid%'
        OR LOWER(l.leave_type) LIKE '%dinas%'
      )
  `).catch((err) => console.warn('[SickLeaveAttendanceFix Note]:', err.message));

  return syncedCount;
}

async function recordLeaveSubmitLedger(pool, { userId, leaveRequestId, leaveType, startDate, totalDays, status, operatorName }) {
  if (!isAnnualLeaveType(leaveType)) {
    return recalculateUserLeaveUsedDays(pool, userId);
  }
  const monthKey = extractMonthKey(startDate) || extractMonthKey(new Date());
  const entryType = status === 'approved' ? 'CONFIRMED_APPROVED' : 'RESERVE_ON_SUBMIT';
  await pool.query(`
    INSERT INTO hrm_leave_ledger (user_id, leave_request_id, month_key, entry_type, days_delta, notes, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (leave_request_id, entry_type) WHERE leave_request_id IS NOT NULL
    DO UPDATE SET days_delta = EXCLUDED.days_delta, notes = EXCLUDED.notes;
  `, [
    userId,
    leaveRequestId,
    monthKey,
    entryType,
    Number(totalDays || 1),
    status === 'approved' ? 'Cuti Disetujui Langsung (Auto-Potong)' : 'Potong Otomatis Saat Pengajuan Cuti (Reserved)',
    operatorName || 'EMPLOYEE_SUBMIT',
  ]);
  return recalculateUserLeaveUsedDays(pool, userId);
}

async function recordLeaveDecisionLedger(pool, { leave, decision, approverName }) {
  if (!leave || !leave.user_id) return 0;
  if (!isAnnualLeaveType(leave.leave_type)) {
    return recalculateUserLeaveUsedDays(pool, leave.user_id);
  }
  const monthKey = extractMonthKey(leave.start_date) || extractMonthKey(new Date());
  const days = Number(leave.total_days || 1);

  if (decision === 'approved') {
    await pool.query(`
      INSERT INTO hrm_leave_ledger (user_id, leave_request_id, month_key, entry_type, days_delta, notes, created_by)
      VALUES ($1, $2, $3, 'CONFIRMED_APPROVED', $4, $5, $6)
      ON CONFLICT (leave_request_id, entry_type) WHERE leave_request_id IS NOT NULL
      DO NOTHING;
    `, [leave.user_id, leave.id, monthKey, days, `Disetujui oleh ${approverName || 'Atasan'}`, approverName || 'APPROVER']);
  } else if (decision === 'rejected' || decision === 'cancelled') {
    await pool.query(`
      INSERT INTO hrm_leave_ledger (user_id, leave_request_id, month_key, entry_type, days_delta, notes, created_by)
      VALUES ($1, $2, $3, 'REFUND_REJECTED', $4, $5, $6)
      ON CONFLICT (leave_request_id, entry_type) WHERE leave_request_id IS NOT NULL
      DO NOTHING;
    `, [leave.user_id, leave.id, monthKey, -days, `Pengembalian saldo (${decision}) oleh ${approverName || 'Atasan'}`, approverName || 'APPROVER']);
  }
  return recalculateUserLeaveUsedDays(pool, leave.user_id);
}

function computeUserMonthlyLeaveMetrics(monthKeys, userBaselineMap, userManualMap, userRequests) {
  const months = {};
  const pendingMonths = {};
  const monthBreakdown = {};
  const reqApprovedByMonth = {};
  const reqPendingByMonth = {};

  for (const mk of monthKeys) {
    reqApprovedByMonth[mk] = 0;
    reqPendingByMonth[mk] = 0;
  }

  let approvedPostOct = 0;
  let pendingPostOct = 0;
  for (const req of (userRequests || [])) {
    const mk = req.month_key || extractMonthKey(req.start_date);
    const days = Number(req.total_days || 1);
    if (req.status === 'pending') {
      pendingPostOct += days;
      if (reqPendingByMonth[mk] !== undefined) reqPendingByMonth[mk] += days;
    } else {
      approvedPostOct += days;
      if (reqApprovedByMonth[mk] !== undefined) reqApprovedByMonth[mk] += days;
    }
  }

  let manualInPeriod = 0;
  for (const mk of monthKeys) {
    const baseline = Number(userBaselineMap?.[mk] || 0);
    const manualAdj = Number(userManualMap?.[mk] || 0);
    const approvedReq = Number(reqApprovedByMonth[mk] || 0);
    const pendingReq = Number(reqPendingByMonth[mk] || 0);
    const total = Math.max(0, baseline + manualAdj + approvedReq + pendingReq);

    months[mk] = total;
    pendingMonths[mk] = pendingReq;
    manualInPeriod += manualAdj;
    monthBreakdown[mk] = {
      baseline,
      approvedReq,
      pendingReq,
      manualAdj,
      total,
    };
  }

  const baselineTotal = Object.values(userBaselineMap || {}).reduce((s, v) => s + Number(v || 0), 0);
  const manualTotal = Object.values(userManualMap || {}).reduce((s, v) => s + Number(v || 0), 0);
  const otherManualAdjustment = manualTotal - manualInPeriod;
  const totalUsed = Math.max(0, baselineTotal + manualTotal + approvedPostOct + pendingPostOct);

  return {
    months,
    pendingMonths,
    monthBreakdown,
    manualTotal,
    otherManualAdjustment,
    approvedPostOct,
    pendingPostOct,
    approvedUsedDays: Math.max(0, baselineTotal + manualTotal + approvedPostOct),
    totalUsed,
  };
}

async function buildExecutiveLeaveRecap(pool) {
  const profRes = await pool.query(`
    SELECT p.id, p.nip, p.email, p.full_name, p.annual_leave_quota, p.used_leave_days,
           d.name AS division_name, r.name AS role_name
    FROM hrm_profiles p
    LEFT JOIN hrm_divisions d ON p.division_id = d.id
    LEFT JOIN hrm_roles r ON p.role_id = r.id
    WHERE p.is_active = true
  `);

  const ledgerRes = await pool.query(`
    SELECT user_id, month_key, entry_type, SUM(days_delta)::int AS days
    FROM hrm_leave_ledger
    WHERE entry_type IN ('HISTORICAL_BASELINE', 'MANUAL_ADJUSTMENT')
    GROUP BY user_id, month_key, entry_type
  `);

  const reqRes = await pool.query(`
    SELECT id, user_id, leave_type, TO_CHAR(start_date, 'YYYY-MM') AS month_key, start_date, end_date, total_days, status
    FROM hrm_leave_requests
    WHERE LOWER(leave_type) IN ('cuti_tahunan', 'annual_leave', 'cuti')
      AND status IN ('pending', 'approved')
      AND start_date >= '2026-10-01'
  `);

  const baselineMap = {};
  const manualMonthMap = {};
  for (const row of ledgerRes.rows) {
    if (row.entry_type === 'HISTORICAL_BASELINE') {
      baselineMap[row.user_id] = baselineMap[row.user_id] || {};
      baselineMap[row.user_id][row.month_key] = (baselineMap[row.user_id][row.month_key] || 0) + Number(row.days || 0);
    } else if (row.entry_type === 'MANUAL_ADJUSTMENT') {
      manualMonthMap[row.user_id] = manualMonthMap[row.user_id] || {};
      manualMonthMap[row.user_id][row.month_key] = (manualMonthMap[row.user_id][row.month_key] || 0) + Number(row.days || 0);
    }
  }

  const reqByUser = {};
  for (const r of reqRes.rows) {
    reqByUser[r.user_id] = reqByUser[r.user_id] || [];
    reqByUser[r.user_id].push(r);
  }

  // ⚡ Ambil data lembur bulan November 2026 secara real-time dari PostgreSQL
  const otNovRes = await pool.query(`
    SELECT user_id,
           COUNT(*) FILTER (WHERE status = 'approved')::int AS approved_count,
           COALESCE(SUM(duration_hours) FILTER (WHERE status = 'approved'), 0)::float AS approved_hours
    FROM hrm_overtime_records
    WHERE DATE_TRUNC('month', date) = '2026-11-01'::date
    GROUP BY user_id
  `);
  const otNovByUser = {};
  for (const ot of otNovRes.rows) {
    otNovByUser[ot.user_id] = {
      approvedCount: Number(ot.approved_count || 0),
      approvedHours: Number(ot.approved_hours || 0),
    };
  }

  const buildRows = (groupName, monthKeys) => {
    const members = profRes.rows
      .filter((p) => classifyFrpGroup(p) === groupName)
      .sort((a, b) => extractFrpSequence(a.nip) - extractFrpSequence(b.nip) || String(a.full_name).localeCompare(String(b.full_name)));

    return members.map((p, idx) => {
      const m = computeUserMonthlyLeaveMetrics(
        monthKeys,
        baselineMap[p.id],
        manualMonthMap[p.id],
        reqByUser[p.id]
      );
      const quota = Number(p.annual_leave_quota || (groupName === 'SHIPMENT' ? 9 : 12));
      const remaining = Math.max(0, quota - m.totalUsed);

      const otNov = (groupName === 'KARYAWAN TETAP')
        ? { approvedCount: 0, approvedHours: 0 } // Karyawan Tetap: DILARANG LEMBUR (SPKL = Rp 0, 0 Jam)
        : (otNovByUser[p.id] || { approvedCount: 0, approvedHours: 0 });

      return {
        no: idx + 1,
        userId: p.id,
        nip: p.nip,
        fullName: p.full_name,
        divisionName: p.division_name || '-',
        roleName: p.role_name || 'Karyawan',
        group: groupName,
        quota,
        months: m.months,
        pendingMonths: m.pendingMonths,
        monthBreakdown: m.monthBreakdown,
        manualAdjustment: m.manualTotal,
        otherManualAdjustment: m.otherManualAdjustment,
        approvedUsedDays: m.approvedUsedDays,
        pendingDays: m.pendingPostOct,
        usedLeaveDays: m.totalUsed,
        remainingLeaveDays: remaining,
        // Update lembur bulan November 2026 secara realtime & tersinkron
        novemberOvertimeHours: otNov.approvedHours,
        novemberOvertimeCount: otNov.approvedCount,
        hasNovemberOvertime: otNov.approvedHours > 0,
      };
    });
  };

  const rumahTangga = buildRows('RUMAH TANGGA', RT_MONTHS);
  const shipment = buildRows('SHIPMENT', SHP_MONTHS);
  const karyawanTetap = buildRows('KARYAWAN TETAP', RT_MONTHS);

  const summarize = (rows, monthKeys) => {
    const monthlyTotals = {};
    for (const mk of monthKeys) {
      monthlyTotals[mk] = rows.reduce((s, r) => s + (r.months[mk] || 0), 0);
    }
    return {
      totalEmployees: rows.length,
      totalQuota: rows.reduce((s, r) => s + r.quota, 0),
      totalUsed: rows.reduce((s, r) => s + r.usedLeaveDays, 0),
      totalPending: rows.reduce((s, r) => s + r.pendingDays, 0),
      totalRemaining: rows.reduce((s, r) => s + r.remainingLeaveDays, 0),
      exhaustedCount: rows.filter((r) => r.remainingLeaveDays === 0).length,
      totalNovemberOvertimeHours: rows.reduce((s, r) => s + (r.novemberOvertimeHours || 0), 0),
      totalEmployeesWithNovemberOvertime: rows.filter((r) => r.hasNovemberOvertime).length,
      monthlyTotals,
    };
  };

  return {
    generatedAt: new Date().toISOString(),
    rumahTangga: {
      title: 'REKAP CUTI RUMAH TANGGA DAN WISMA TAHUN KE 2 (MAR 2026 - FEB 2027)',
      periodLabel: 'Maret 2026 – Februari 2027',
      defaultQuota: 12,
      monthKeys: RT_MONTHS,
      rows: rumahTangga,
      summary: summarize(rumahTangga, RT_MONTHS),
    },
    shipment: {
      title: 'REKAPAN CUTI ADENDDUM SHIPMENT PT FAWWAZ RESKI PERWIRA (APR - DES 2026)',
      periodLabel: 'April – Desember 2026',
      defaultQuota: 9,
      monthKeys: SHP_MONTHS,
      rows: shipment,
      summary: summarize(shipment, SHP_MONTHS),
    },
    karyawanTetap: {
      title: 'REKAP CUTI KARYAWAN TETAP KHUSUS PIMPINAN (ASLAM, SAMSI, TAKDIR)',
      periodLabel: 'Maret 2026 – Februari 2027',
      defaultQuota: 12,
      monthKeys: RT_MONTHS,
      rows: karyawanTetap,
      summary: summarize(karyawanTetap, RT_MONTHS),
    },
  };
}

async function getUserLeaveMonthlyBreakdown(pool, profile) {
  if (!profile || !profile.id) {
    return { monthKeys: RT_MONTHS, months: {}, monthlyBreakdown: [] };
  }
  const frpGroup = classifyFrpGroup(profile);
  const monthKeys = frpGroup === 'SHIPMENT' ? SHP_MONTHS : RT_MONTHS;

  const [ledgerRes, reqRes] = await Promise.all([
    pool.query(`
      SELECT month_key, entry_type, SUM(days_delta)::int AS days
      FROM hrm_leave_ledger
      WHERE user_id = $1
        AND entry_type IN ('HISTORICAL_BASELINE', 'MANUAL_ADJUSTMENT')
      GROUP BY month_key, entry_type
    `, [profile.id]),
    pool.query(`
      SELECT id, TO_CHAR(start_date, 'YYYY-MM') AS month_key, start_date, total_days, status
      FROM hrm_leave_requests
      WHERE user_id = $1
        AND LOWER(leave_type) IN ('cuti_tahunan', 'annual_leave', 'cuti')
        AND status IN ('pending', 'approved')
        AND start_date >= '2026-10-01'
    `, [profile.id]),
  ]);

  const userBaseline = {};
  const userManual = {};
  for (const row of ledgerRes.rows) {
    if (row.entry_type === 'HISTORICAL_BASELINE') {
      userBaseline[row.month_key] = (userBaseline[row.month_key] || 0) + Number(row.days || 0);
    } else if (row.entry_type === 'MANUAL_ADJUSTMENT') {
      userManual[row.month_key] = (userManual[row.month_key] || 0) + Number(row.days || 0);
    }
  }

  const m = computeUserMonthlyLeaveMetrics(monthKeys, userBaseline, userManual, reqRes.rows);
  const monthlyBreakdown = monthKeys
    .filter((mk) => (m.months[mk] || 0) > 0)
    .map((mk) => ({
      monthKey: mk,
      label: formatMonthLabel(mk),
      days: m.months[mk],
      pendingDays: m.pendingMonths[mk] || 0,
    }));

  return {
    monthKeys,
    months: m.months,
    monthlyBreakdown,
  };
}

async function reviseUserMonthlyLeaves(pool, { userId, monthlyValues, reason, operatorName }) {
  if (!userId) {
    throw new Error('userId wajib diisi');
  }
  if (!monthlyValues || typeof monthlyValues !== 'object' || Array.isArray(monthlyValues)) {
    throw new Error('monthlyValues wajib berupa objek { "YYYY-MM": jumlahHari }');
  }

  const entries = Object.entries(monthlyValues);
  if (entries.length === 0) {
    throw new Error('Minimal 1 bulan harus dikirim untuk direvisi');
  }

  for (const [mk, rawVal] of entries) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(mk))) {
      throw new Error(`Format bulan tidak valid: ${mk} (gunakan YYYY-MM)`);
    }
    const num = Number(rawVal);
    if (!Number.isInteger(num) || num < 0 || num > 31) {
      throw new Error(`Jumlah hari cuti untuk ${mk} harus bilangan bulat 0..31`);
    }
  }

  const client = await pool.connect();
  const changes = [];
  let profile = null;
  let updatedUsedDays = 0;

  try {
    await client.query('BEGIN');

    const uRes = await client.query(`
      SELECT id, nip, email, full_name, annual_leave_quota, used_leave_days
      FROM hrm_profiles
      WHERE id::text = $1
         OR LOWER(TRIM(nip)) = LOWER(TRIM($1))
         OR LOWER(TRIM(email)) = LOWER(TRIM($1))
      LIMIT 1
      FOR UPDATE
    `, [String(userId).trim()]);

    if (uRes.rows.length === 0) {
      throw new Error('Karyawan tidak ditemukan');
    }
    profile = uRes.rows[0];
    const cleanReason = String(reason || '').trim() || 'Revisi data cuti bulanan oleh Superadmin';
    const actor = String(operatorName || '').trim() || 'Super Administrator';

    for (const [mk, rawVal] of entries) {
      const desiredDays = parseInt(rawVal, 10);

      const [ledRes, reqRes] = await Promise.all([
        client.query(`
          SELECT
            COALESCE(SUM(days_delta) FILTER (WHERE entry_type = 'HISTORICAL_BASELINE'), 0)::int AS baseline_days,
            COALESCE(SUM(days_delta) FILTER (WHERE entry_type = 'MANUAL_ADJUSTMENT'), 0)::int AS manual_days
          FROM hrm_leave_ledger
          WHERE user_id = $1 AND month_key = $2
            AND entry_type IN ('HISTORICAL_BASELINE', 'MANUAL_ADJUSTMENT')
        `, [profile.id, mk]),
        client.query(`
          SELECT COALESCE(SUM(total_days), 0)::int AS req_days
          FROM hrm_leave_requests
          WHERE user_id = $1
            AND LOWER(leave_type) IN ('cuti_tahunan', 'annual_leave', 'cuti')
            AND status IN ('pending', 'approved')
            AND start_date >= '2026-10-01'
            AND TO_CHAR(start_date, 'YYYY-MM') = $2
        `, [profile.id, mk]),
      ]);

      const baselineDays = Number(ledRes.rows[0]?.baseline_days || 0);
      const manualDays = Number(ledRes.rows[0]?.manual_days || 0);
      const reqDays = Number(reqRes.rows[0]?.req_days || 0);

      const rawCurrent = baselineDays + manualDays + reqDays;
      const displayedCurrent = Math.max(0, rawCurrent);
      const deltaDiff = desiredDays - rawCurrent;

      if (deltaDiff !== 0) {
        const noteText = `[REVISI BULANAN ${formatMonthLabel(mk)}: ${displayedCurrent}h → ${desiredDays}h] ${cleanReason}`;
        await client.query(`
          INSERT INTO hrm_leave_ledger (user_id, leave_request_id, month_key, entry_type, days_delta, notes, created_by)
          VALUES ($1, NULL, $2, 'MANUAL_ADJUSTMENT', $3, $4, $5)
        `, [profile.id, mk, deltaDiff, noteText, actor]);

        changes.push({
          monthKey: mk,
          label: formatMonthLabel(mk),
          previousDays: displayedCurrent,
          newDays: desiredDays,
          delta: deltaDiff,
        });
      }
    }

    updatedUsedDays = await recalculateUserLeaveUsedDays(client, profile.id);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const frpGroup = classifyFrpGroup(profile);
  const quota = Number(profile.annual_leave_quota ?? (frpGroup === 'SHIPMENT' ? 9 : 12));
  const remaining = Math.max(0, quota - updatedUsedDays);

  if (changes.length > 0) {
    const changeSummary = changes.map((c) => `${c.label}: ${c.previousDays}h→${c.newDays}h`).join(', ');
    await pool.query(`
      INSERT INTO hrm_notifications (user_id, title, message, type, is_read, created_at)
      VALUES ($1, $2, $3, 'leave', false, NOW())
    `, [
      profile.id,
      'Revisi Data Cuti Bulanan',
      `Data cuti bulanan Anda direvisi oleh ${operatorName || 'Admin'} (${changeSummary}). Total terpakai: ${updatedUsedDays} Hari, Sisa Kuota: ${remaining}/${quota} Hari.`,
    ]).catch(() => {});
  }

  const breakdown = await getUserLeaveMonthlyBreakdown(pool, profile);

  return {
    userId: profile.id,
    nip: profile.nip,
    fullName: profile.full_name,
    frpGroup,
    annualLeaveQuota: quota,
    usedLeaveDays: updatedUsedDays,
    remainingLeaveDays: remaining,
    changes,
    ...breakdown,
  };
}

function getPreviousMonthKey(payrollMonthKey) {
  const [yStr, mStr] = String(payrollMonthKey || '').split('-');
  const y = parseInt(yStr, 10);
  const m = parseInt(mStr, 10);
  if (!y || !m) {
    const d = new Date();
    const prev = new Date(d.getFullYear(), d.getMonth() - 1, 1);
    return `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`;
  }
  const prev = new Date(y, m - 2, 1);
  return `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`;
}

function calculateFwpOvertimeServer(baseSalary, rawHours, isDayShift, overrideRate, divisionName = '', ots = [], userName = '', userNip = '', group = '', overtimeLimit = null) {
  const effectiveSalary = Number(baseSalary || 4045050);
  const hourlyRate = overrideRate && overrideRate > 0 ? Math.round(Number(overrideRate)) : Math.round(effectiveSalary / 173);
  const maxRealHours = isDayShift ? 56 : 30;
  const cappedRealHours = Math.min(Number(rawHours || 0), maxRealHours);

  const divUpper = String(divisionName || '').toUpperCase();
  const nameLower = String(userName || '').toLowerCase();
  const nipUpper = String(userNip || '').toUpperCase();
  const isRumahTangga = group === 'RUMAH TANGGA' || divUpper.includes('WISMA') || divUpper.includes('RUMAH TANGGA');
  const isTimbanganOrSegel = divUpper.includes('TIMBANGAN') || divUpper.includes('SEGEL');
  const isMatchingOrIchtiar = divUpper.includes('MATCHING') || nameLower.includes('ichtiar') || nameLower.includes('icthiar') || nipUpper.replace(/[^A-Z0-9]/g, '') === 'FR07044';

  let paidHours = 0;
  let totalBreakDeductionHours = 0;

  if (Array.isArray(ots) && ots.length > 0) {
    for (const ot of ots) {
      const h = Number(ot.approved_hours ?? ot.duration_hours ?? 0);
      if (h <= 0) continue;
      const desc = String(ot.task_description || '').toLowerCase();
      const notes = String(ot.approval_notes || '').toLowerCase();
      const tagInfo = `${desc} ${notes}`;
      const reason = String(ot.reason || '').toLowerCase();
      const isDayOff = ot._resolvedDayOff !== undefined
        ? Boolean(ot._resolvedDayOff)
        : Boolean(
            ot.is_weekend_holiday ||
            ot.isWeekendHoliday ||
            desc.includes('[off]') ||
            desc.includes('libur roster') ||
            desc.includes('hari libur') ||
            reason.includes('[off]') ||
            reason.includes('libur roster')
          );

      const mult = Number(ot.rate_multiplier || ot.rateMultiplier);

      // Prioritas 1: Tag sub-baris eksplisit dari Matriks SPL / Impor Excel ([M15], [M2W], [M2R], [M3], [M4])
      if (tagInfo.includes('[m15]') || mult === 1.5) {
        paidHours += h * 1.5;
      } else if (tagInfo.includes('[m3]') || mult === 3.0) {
        paidHours += h * 3.0;
      } else if (tagInfo.includes('[m4]') || mult === 4.0) {
        paidHours += h * 4.0;
      } else if (tagInfo.includes('[m2w]') || tagInfo.includes('[m2r]')) {
        paidHours += h * 2.0;
      } else if (isRumahTangga) {
        paidHours += h * 2.0;
      } else if (mult === 2.0 && !isDayOff && (desc.includes('kelebihan') || desc.includes('reguler'))) {
        paidHours += h * 2.0;
      } else if (mult === 2.0 && isDayOff) {
        if (isMatchingOrIchtiar) {
          const breakDed = h > 1 ? 1 : 0;
          totalBreakDeductionHours += breakDed;
          paidHours += Math.max(0, h - breakDed) * 2.0;
        } else {
          paidHours += h * 2.0;
        }
      } else if (isMatchingOrIchtiar) {
        // ── 1. MATCHING & ICHTIAR ──────────────────────────────────────────
        if (isDayOff) {
          // Hari OFF: Dipotong 1 jam istirahat jika > 1 jam, langsung pengali 2.0x
          const breakDed = h > 1 ? 1 : 0;
          totalBreakDeductionHours += breakDed;
          paidHours += Math.max(0, h - breakDed) * 2.0;
        } else {
          // Hari Kerja:
          // - Jika <= 6 jam (termasuk < 4 jam): TIDAK DIPOTONG ISTIRAHAT
          // - Jika > 6 jam: DIPOTONG ISTIRAHAT 1 JAM
          // - Pengali: 1 jam pertama 1.5x, sisanya 2.0x
          const breakDed = h > 6 ? 1 : 0;
          totalBreakDeductionHours += breakDed;
          const eff = Math.max(0, h - breakDed);
          const h1 = Math.min(1, eff);
          const h2 = Math.max(0, eff - 1);
          paidHours += (h1 * 1.5) + (h2 * 2.0);
        }
      } else if (isTimbanganOrSegel) {
        // ── 2. TIMBANGAN & SEGEL ───────────────────────────────────────────
        if (isDayOff) {
          // Lembur mengganti cuti/izin di hari OFF: TANPA POTONGAN ISTIRAHAT, langsung 2.0x
          paidHours += h * 2.0;
        } else {
          // Hari Kerja (lembur < 5 jam maupun mengganti cuti/izin di hari kerja):
          // TANPA POTONGAN ISTIRAHAT, 1 jam pertama 1.5x, sisanya 2.0x
          const h1 = Math.min(1, h);
          const h2 = Math.max(0, h - 1);
          paidHours += (h1 * 1.5) + (h2 * 2.0);
        }
      } else if (isDayOff) {
        // ── 3. SHIPMENT UMUM LAINNYA ───────────────────────────────────────
        const breakDed = h > 1 ? 1 : 0;
        totalBreakDeductionHours += breakDed;
        paidHours += Math.max(0, h - breakDed) * 2.0;
      } else {
        // Hari Kerja Reguler:
        const breakDed = h > 6 ? 1 : 0;
        totalBreakDeductionHours += breakDed;
        const eff = Math.max(0, h - breakDed);
        const h1 = Math.min(1, eff);
        const h2 = Math.max(0, eff - 1);
        paidHours += (h1 * 1.5) + (h2 * 2.0);
      }
    }
  } else {
    // Fallback jika tidak ada breakdown per record lembur
    paidHours = cappedRealHours * 2;
  }

  const limitNum = overtimeLimit === 30 || overtimeLimit === 56 ? overtimeLimit : null;
  const isLimitCapped = Boolean(group === 'SHIPMENT' && limitNum && Number(rawHours || 0) > limitNum);
  const finalCappedRealHours = isLimitCapped && limitNum ? limitNum : cappedRealHours;
  const finalPaidHours = isLimitCapped && limitNum ? limitNum * 2 : paidHours;
  const totalPay = Math.round(finalPaidHours * hourlyRate);
  return { hourlyRate, maxRealHours, cappedRealHours: finalCappedRealHours, paidHours: finalPaidHours, totalPay, totalBreakDeductionHours };
}

function resolveEffectiveBudgets(targetPayrollMonth, linkedPeriod) {
  const defaultShip = 65000000;
  const defaultWisma = 4000000;
  const shipmentCap =
    linkedPeriod && linkedPeriod.effective_shipment_budget != null && Number(linkedPeriod.effective_shipment_budget) > 0
      ? Number(linkedPeriod.effective_shipment_budget)
      : defaultShip;
  const wismaCap =
    linkedPeriod && linkedPeriod.effective_wisma_budget != null && Number(linkedPeriod.effective_wisma_budget) >= 0
      ? Number(linkedPeriod.effective_wisma_budget)
      : defaultWisma;
  const targetMin =
    linkedPeriod && linkedPeriod.target_efficiency_min != null && Number(linkedPeriod.target_efficiency_min) > 0
      ? Number(linkedPeriod.target_efficiency_min)
      : Math.min(55000000, shipmentCap);
  const targetMax =
    linkedPeriod && linkedPeriod.target_efficiency_max != null && Number(linkedPeriod.target_efficiency_max) > 0
      ? Number(linkedPeriod.target_efficiency_max)
      : Math.min(60000000, shipmentCap);
  const strictGateEnabled =
    linkedPeriod && linkedPeriod.strict_gate_enabled !== undefined && linkedPeriod.strict_gate_enabled !== null
      ? Boolean(linkedPeriod.strict_gate_enabled)
      : true;
  const totalCap = shipmentCap + wismaCap;
  return {
    shipmentCap,
    wismaCap,
    totalCap,
    targetMin,
    targetMax: Math.max(targetMin, Math.min(targetMax, shipmentCap)),
    strictGateEnabled,
    skShipmentCap: 72000000,
    skWismaCap: 4000000,
    skTotalCap: 76000000,
    isEffectiveOverride: shipmentCap !== 72000000 || wismaCap !== 4000000,
    perWismaPersonCap: wismaCap > 0 ? Math.floor(wismaCap / 33) : 0,
  };
}

async function buildPayrollArrearsOvertimeRecap(pool, payrollMonthKey) {
  const targetPayrollMonth = payrollMonthKey || new Date().toISOString().slice(0, 7);
  const sourceOvertimeMonth = getPreviousMonthKey(targetPayrollMonth);

  const profRes = await pool.query(`
    SELECT p.id, p.nip, p.email, p.full_name,
           d.name AS division_name, s.name AS shift_name,
           COALESCE(sp.base_salary, 4045050) AS effective_salary,
           COALESCE(sp.severance_scheme, 'tabungan') AS severance_scheme,
           p.overtime_real_limit_hours,
           sp.hourly_overtime_rate
    FROM hrm_profiles p
    LEFT JOIN hrm_divisions d ON p.division_id = d.id
    LEFT JOIN hrm_shifts s ON p.shift_id = s.id
    LEFT JOIN hrm_payroll_salary_profiles sp ON sp.user_id = p.id
    WHERE p.is_active = true
  `);

  const otRes = await pool.query(`
    SELECT o.*, p.nip AS user_nip, p.full_name AS user_name
    FROM hrm_overtime_records o
    JOIN hrm_profiles p ON o.user_id = p.id
    WHERE TO_CHAR(o.date, 'YYYY-MM') = $1
    ORDER BY o.date ASC, p.nip ASC
  `, [sourceOvertimeMonth]);

  const schedRes = await pool.query(`
    SELECT user_id, TO_CHAR(schedule_date, 'YYYY-MM-DD') AS sched_date, is_off, shift_code
    FROM hrm_employee_schedules
    WHERE TO_CHAR(schedule_date, 'YYYY-MM') = $1
  `, [sourceOvertimeMonth]);
  const schedByUserDate = new Map();
  for (const s of schedRes.rows) {
    schedByUserDate.set(`${s.user_id}|${s.sched_date}`, s);
  }

  const [py, pm] = targetPayrollMonth.split('-').map(Number);
  const periodRes = await pool.query(
    'SELECT * FROM hrm_payroll_periods WHERE year = $1 AND month = $2 LIMIT 1',
    [py, pm]
  );
  const linkedPeriod = periodRes.rows[0] || null;
  const budgetMeta = resolveEffectiveBudgets(targetPayrollMonth, linkedPeriod);
  const tetapWorkdaysMap = await loadKaryawanTetapWorkdaysMap(pool, targetPayrollMonth);

  const otByUser = {};
  for (const r of otRes.rows) {
    if (!otByUser[r.user_id]) otByUser[r.user_id] = [];
    otByUser[r.user_id].push(r);
  }

  let employees = profRes.rows
    .filter((p) => isOfficialFrpEmployee(p))
    .sort((a, b) => extractFrpSequence(a.nip) - extractFrpSequence(b.nip) || String(a.full_name).localeCompare(String(b.full_name)))
    .map((p) => {
      const group = classifyFrpGroup(p);
      const normNip = normalizeNip(p.nip);
      const isOvertimeEligible = group !== 'KARYAWAN TETAP';
      const isDayShift = DAY_SHIFT_NIPS.has(normNip) || String(p.shift_name || '').toUpperCase().includes('DAY');

      // Kebijakan Direksi PT FRP: Karyawan Tetap (Aslam, Samsi, Takdir) Rp 140.000/hari kerja Senin-Jumat, tanpa lembur & tanpa BPJS.
      if (!isOvertimeEligible) {
        const workdays = tetapWorkdaysMap.has(p.id)
          ? tetapWorkdaysMap.get(p.id)
          : countWeekdaysInMonth(targetPayrollMonth);
        return {
          userId: p.id,
          nip: p.nip,
          fullName: p.full_name,
          divisionName: p.division_name || '-',
          group,
          isOvertimeEligible: false,
          isDayShift,
          workdaysInMonth: workdays,
          dailyRate: KARYAWAN_TETAP_DAILY_RATE,
          baseSalary: workdays * KARYAWAN_TETAP_DAILY_RATE,
          hourlyRate: 0,
          spklApprovedCount: 0,
          spklPendingCount: 0,
          rawApprovedHours: 0,
          cappedRealHours: 0,
          paidHours: 0,
          flexytimeHours: 0,
          rawCalculatedPay: 0,
          calculatedPay: 0,
          recordedCompensationSum: 0,
          syncState: 'non_overtime_exempt',
          overtimeIds: [],
        };
      }

      const userOts = otByUser[p.id] || [];
      const rawApprovedOts = userOts.filter((r) => r.status === 'approved' || r.status === 'completed');
      // Deduplikasi cerdas SPKL per tanggal + jam (Aturan 12: Anti-Duplicate Overtime Guard),
      // sambil tetap mempertahankan sub-baris Matriks Pengali yang memiliki tag berbeda ([M15]/[M2W]/[M2R]/[M3]/[M4]).
      const dedupedMap = new Map();
      for (const r of rawApprovedOts) {
        const dKey = String(r.date || '').slice(0, 10);
        const sKey = String(r.start_time || '').slice(0, 5);
        const eKey = String(r.end_time || '').slice(0, 5);
        const tagMatch = `${r.task_description || ''} ${r.approval_notes || ''}`.match(/\[(m15|m2w|m2r|m3|m4)\]/i);
        const tagKey = tagMatch ? tagMatch[1].toLowerCase() : '';
        const compositeKey = `${dKey}|${sKey}|${eKey}|${tagKey}`;
        const existing = dedupedMap.get(compositeKey);
        if (!existing) {
          dedupedMap.set(compositeKey, r);
        } else if (r.source === 'shift_relief' && existing.source !== 'shift_relief') {
          dedupedMap.set(compositeKey, r);
        } else if (Number(r.compensation_amount || 0) > Number(existing.compensation_amount || 0)) {
          dedupedMap.set(compositeKey, r);
        }
      }
      const approvedOts = Array.from(dedupedMap.values()).map((r) => {
        const dStr = String(r.date || '').slice(0, 10);
        const sched = schedByUserDate.get(`${p.id}|${dStr}`);
        const isSchedOff = Boolean(sched && (sched.is_off || sched.shift_code === 'OFF'));
        const hasActiveWorkShift = Boolean(sched && !isSchedOff);
        const desc = String(r.task_description || '').toLowerCase();
        const reason = String(r.reason || '').toLowerCase();
        const resolvedOff = hasActiveWorkShift
          ? false
          : Boolean(
              isSchedOff ||
              r.is_weekend_holiday ||
              r.isWeekendHoliday ||
              desc.includes('[off]') ||
              desc.includes('libur roster') ||
              desc.includes('hari libur') ||
              reason.includes('[off]') ||
              reason.includes('libur roster')
            );
        return { ...r, _resolvedDayOff: resolvedOff };
      });
      const pendingOts = userOts.filter((r) => r.status === 'pending');

      const rawApprovedHours = approvedOts.reduce((s, r) => s + Number(r.approved_hours ?? r.duration_hours ?? 0), 0);
      const recordedCompSum = Math.round(approvedOts.reduce((s, r) => s + Number(r.compensation_amount || 0), 0));
      const calc = calculateFwpOvertimeServer(
        p.effective_salary,
        rawApprovedHours,
        isDayShift,
        p.hourly_overtime_rate,
        p.division_name,
        approvedOts,
        p.full_name,
        p.nip,
        group,
        p.overtime_real_limit_hours ? Number(p.overtime_real_limit_hours) : null
      );

      // Prioritaskan hasil kalkulasi aturan terbaru (calc.totalPay), fallback ke recordedCompSum jika 0
      let finalPay = calc.totalPay > 0 ? calc.totalPay : recordedCompSum;
      const effectivePaidHours = calc.paidHours > 0
        ? calc.paidHours
        : (recordedCompSum > 0 && calc.hourlyRate > 0 ? Number((recordedCompSum / calc.hourlyRate).toFixed(1)) : 0);
      let flexytimeHours = 0;

      const paidCount = approvedOts.filter((r) => r.payment_status === 'paid').length;
      const includedCount = approvedOts.filter((r) => r.payment_status === 'included_in_payroll').length;
      let syncState = 'no_overtime';
      if (approvedOts.length > 0) {
        if (paidCount === approvedOts.length) syncState = 'paid';
        else if (paidCount + includedCount === approvedOts.length) syncState = 'included_in_payroll';
        else syncState = 'ready_for_payroll';
      }

      return {
        userId: p.id,
        nip: p.nip,
        fullName: p.full_name,
        divisionName: p.division_name || '-',
        group,
        isOvertimeEligible: true,
        isDayShift,
        severanceScheme: p.severance_scheme || 'tabungan',
        baseSalary: Number(p.effective_salary || 4045050),
        hourlyRate: Number(calc.hourlyRate.toFixed(2)),
        spklApprovedCount: approvedOts.length,
        spklPendingCount: pendingOts.length,
        rawApprovedHours: Number(rawApprovedHours.toFixed(2)),
        cappedRealHours: Number(calc.cappedRealHours.toFixed(2)),
        paidHours: Number(effectivePaidHours.toFixed(2)),
        flexytimeHours,
        rawCalculatedPay: finalPay,
        calculatedPay: finalPay,
        recordedCompensationSum: Math.round(approvedOts.reduce((s, r) => s + Number(r.compensation_amount || 0), 0)),
        syncState,
        overtimeIds: approvedOts.map((r) => r.id),
      };
    });

  // Enforce Effective Shipment & Rumah Tangga Group Caps cleanly (pro-rata scaling only when group total exceeds cap)
  const rawShipmentTotal = employees
    .filter((e) => e.group === 'SHIPMENT')
    .reduce((s, e) => s + e.rawCalculatedPay, 0);
  const shipmentScaleFactor =
    rawShipmentTotal > budgetMeta.shipmentCap && budgetMeta.shipmentCap > 0
      ? budgetMeta.shipmentCap / rawShipmentTotal
      : 1;

  const rawWismaTotal = employees
    .filter((e) => e.group === 'RUMAH TANGGA')
    .reduce((s, e) => s + e.rawCalculatedPay, 0);
  const wismaScaleFactor =
    rawWismaTotal > budgetMeta.wismaCap && budgetMeta.wismaCap > 0
      ? budgetMeta.wismaCap / rawWismaTotal
      : 1;

  if (shipmentScaleFactor < 1 || wismaScaleFactor < 1) {
    employees = employees.map((e) => {
      if (e.group === 'SHIPMENT' && shipmentScaleFactor < 1) {
        return { ...e, calculatedPay: Math.floor(e.rawCalculatedPay * shipmentScaleFactor) };
      }
      if (e.group === 'RUMAH TANGGA' && wismaScaleFactor < 1) {
        const scaledPay = Math.floor(e.rawCalculatedPay * wismaScaleFactor);
        const flexyRatio = e.rawCalculatedPay > 0 ? (e.rawCalculatedPay - scaledPay) / e.rawCalculatedPay : 0;
        return {
          ...e,
          calculatedPay: scaledPay,
          flexytimeHours: Number((e.rawApprovedHours * flexyRatio).toFixed(1)),
        };
      }
      return e;
    });
  }

  const groupTotals = (grp) => {
    const list = employees.filter((e) => e.group === grp);
    const totalPay = list.reduce((s, e) => s + e.calculatedPay, 0);
    const rawTotalPay = list.reduce((s, e) => s + e.rawCalculatedPay, 0);
    const budgetCap = grp === 'SHIPMENT' ? budgetMeta.shipmentCap : grp === 'RUMAH TANGGA' ? budgetMeta.wismaCap : 0;
    return {
      employeeCount: list.length,
      withOvertimeCount: list.filter((e) => e.spklApprovedCount > 0).length,
      totalRawHours: Number(list.reduce((s, e) => s + e.rawApprovedHours, 0).toFixed(2)),
      totalPaidHours: Number(list.reduce((s, e) => s + e.paidHours, 0).toFixed(2)),
      totalFlexytimeHours: Number(list.reduce((s, e) => s + e.flexytimeHours, 0).toFixed(2)),
      rawTotalPay,
      totalPay,
      budgetCap,
      budgetRemaining: budgetCap > 0 ? Math.max(0, budgetCap - totalPay) : 0,
      isProratedToCap: grp === 'SHIPMENT' && shipmentScaleFactor < 1,
      readyCount: list.filter((e) => e.syncState === 'ready_for_payroll').length,
      includedCount: list.filter((e) => e.syncState === 'included_in_payroll').length,
      paidCount: list.filter((e) => e.syncState === 'paid').length,
    };
  };

  return {
    payrollMonth: targetPayrollMonth,
    sourceOvertimeMonth,
    linkedPeriod,
    budgetMeta: {
      ...budgetMeta,
      shipmentScaleFactor: Number(shipmentScaleFactor.toFixed(6)),
      isShipmentProrated: shipmentScaleFactor < 1,
    },
    totals: {
      rumahTangga: groupTotals('RUMAH TANGGA'),
      shipment: groupTotals('SHIPMENT'),
      karyawanTetap: groupTotals('KARYAWAN TETAP'),
      grandTotalPay: employees.reduce((s, e) => s + e.calculatedPay, 0),
      grandTotalHours: Number(employees.reduce((s, e) => s + e.rawApprovedHours, 0).toFixed(2)),
    },
    employees,
    records: otRes.rows,
  };
}

async function generateBackendPayrollForPeriod(pool, period) {
  const targetPayrollMonth = `${period.year}-${String(period.month).padStart(2, '0')}`;
  const arrears = await buildPayrollArrearsOvertimeRecap(pool, targetPayrollMonth);

  // Attendance counts for targetPayrollMonth (alpa & terlambat)
  const attRes = await pool.query(`
    SELECT user_id,
           COUNT(*) FILTER (WHERE status IN ('alfa', 'alpa', 'mangkir'))::int AS alpa_days,
           COUNT(*) FILTER (WHERE status IN ('alfa', 'alpa', 'mangkir') AND EXTRACT(ISODOW FROM attendance_date) < 6)::int AS weekday_alpa_days,
           COALESCE(SUM(CASE WHEN late_minutes > 0 THEN late_minutes ELSE 0 END), 0)::int AS total_late_minutes,
           COALESCE(SUM(CASE WHEN late_minutes > 0 AND EXTRACT(ISODOW FROM attendance_date) < 6 AND (attendance_date >= '2026-10-03' OR TO_CHAR(attendance_date, 'YYYY-MM') <> '2026-10') THEN late_minutes ELSE 0 END), 0)::int AS weekday_late_minutes
    FROM hrm_attendances
    WHERE TO_CHAR(attendance_date, 'YYYY-MM') = $1
    GROUP BY user_id
  `, [targetPayrollMonth]);
  const attMap = {};
  for (const r of attRes.rows) attMap[r.user_id] = r;

  // Ringkasan presensi resmi (sama dengan Lampiran II timesheet): termasuk alpa dari hari kerja lampau
  // yang terjadwal masuk tetapi tanpa presensi/cuti/sakit/izin/off.
  const timesheetAttSummary = await buildTimesheetAttendanceSummary(pool, targetPayrollMonth);

  const settingsRes = await pool.query('SELECT * FROM hrm_payroll_settings ORDER BY updated_at DESC LIMIT 1');
  const pSettings = settingsRes.rows[0] || {};
  const absenceRate = Number(pSettings.absence_deduction_per_day || 155000);
  const lateRatePerMinute = Number(pSettings.late_deduction_per_minute || 1000);
  const workdaysInMonth = countWeekdaysInMonth(targetPayrollMonth);
  const tetapWorkdaysMap = await loadKaryawanTetapWorkdaysMap(pool, targetPayrollMonth);

  const slipsCreated = [];
  const allLinkedOtIds = [];

  const INDO_MONTHS_SHORT = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const monthName = INDO_MONTHS_SHORT[(Number(period.month) || 1) - 1] || '';

  for (const emp of arrears.employees) {
    const isKaryawanTetap = emp.group === 'KARYAWAN TETAP';
    const empWorkdays = isKaryawanTetap
      ? (tetapWorkdaysMap.has(emp.userId) ? tetapWorkdaysMap.get(emp.userId) : (emp.workdaysInMonth ?? workdaysInMonth))
      : workdaysInMonth;
    const baseSalary = isKaryawanTetap
      ? empWorkdays * KARYAWAN_TETAP_DAILY_RATE
      : (emp.baseSalary || 4045050);
    // Pesangon (1/12 Upah Pokok) hanya untuk Shipment (cash_with_salary), tidak untuk Rumah Tangga / Karyawan Tetap
    const pesangonAmount = !isKaryawanTetap && emp.severanceScheme === 'cash_with_salary'
      ? Math.round(baseSalary / 12)
      : 0;
    const pesangonLabel = pesangonAmount > 0 ? `Pesangon ${monthName}`.trim() : 'Pesangon';
    const overtimePay = isKaryawanTetap ? 0 : (emp.calculatedPay || 0);
    const grossIncome = baseSalary + pesangonAmount + overtimePay;

    const bpjsKes = isKaryawanTetap ? 0 : Math.round(baseSalary * 0.01);
    const bpjsTk = isKaryawanTetap ? 0 : Math.round(baseSalary * 0.03);
    const alpaDays = isKaryawanTetap
      ? Number(timesheetAttSummary?.byUserId?.[emp.userId]?.countA ?? attMap[emp.userId]?.weekday_alpa_days ?? 0)
      : Number(attMap[emp.userId]?.alpa_days || 0);
    const empAlpaRate = isKaryawanTetap ? KARYAWAN_TETAP_DAILY_RATE : absenceRate;
    const absenceDeduction = alpaDays * empAlpaRate;

    // Kebijakan PT FRP: Potongan keterlambatan HANYA aktif untuk 3 Karyawan Tetap (Rp 1.000/menit).
    // Untuk Shipment (47 org) & Rumah Tangga (33 org), potongan keterlambatan belum diaktifkan (Rp 0).
    const lateMinutes = isKaryawanTetap
      ? Number(attMap[emp.userId]?.weekday_late_minutes || 0)
      : 0;
    const lateDeduction = isKaryawanTetap ? lateMinutes * lateRatePerMinute : 0;

    // BPJS Kesehatan Keluarga tiap bulan berbeda -> dikosongkan (0) untuk periode baru; diisi manual oleh Superadmin
    const totalBaseDeductions = bpjsKes + bpjsTk + absenceDeduction + lateDeduction;
    const netSalary = Math.max(0, grossIncome - totalBaseDeductions);
    const slipNotes = isKaryawanTetap
      ? `Gaji Karyawan Tetap Rp 140.000/hari kerja Senin-Jumat (${empWorkdays} hk, Denda Telat ${lateMinutes} mnt @ Rp ${lateRatePerMinute.toLocaleString('id-ID')}, Tanpa Lembur & BPJS)`
      : `Lembur disinkronkan dari periode kerja ${arrears.sourceOvertimeMonth} (Sistem Bulan Mundur N-1)`;

    const slipRes = await pool.query(`
      INSERT INTO hrm_payroll_slips (
        period_id, user_id, period_label, base_salary,
        pesangon_label, pesangon_amount,
        position_allowance, meal_allowance, transport_allowance, other_allowances,
        total_overtime_pay, gross_income, late_deduction, absence_deduction,
        bpjs_kesehatan_deduction, bpjs_kesehatan_keluarga_deduction, bpjs_ketenagakerjaan_deduction, tax_deduction,
        total_deductions, net_salary, alpa_days, alpa_rate, status,
        notes, updated_at
      ) VALUES (
        $1, $2, $3, $4,
        $5, $6,
        0, 0, 0, '[]'::jsonb,
        $7, $8, $9, $10,
        $11, 0, $12, 0,
        $13, $14, $15, $16, 'draft',
        $17, NOW()
      )
      ON CONFLICT (period_id, user_id) DO UPDATE SET
        period_label = EXCLUDED.period_label,
        base_salary = EXCLUDED.base_salary,
        pesangon_label = EXCLUDED.pesangon_label,
        pesangon_amount = EXCLUDED.pesangon_amount,
        total_overtime_pay = EXCLUDED.total_overtime_pay,
        gross_income = EXCLUDED.gross_income,
        late_deduction = EXCLUDED.late_deduction,
        absence_deduction = EXCLUDED.absence_deduction,
        bpjs_kesehatan_deduction = EXCLUDED.bpjs_kesehatan_deduction,
        bpjs_kesehatan_keluarga_deduction = COALESCE(hrm_payroll_slips.bpjs_kesehatan_keluarga_deduction, 0),
        bpjs_ketenagakerjaan_deduction = EXCLUDED.bpjs_ketenagakerjaan_deduction,
        tax_deduction = 0,
        total_deductions = EXCLUDED.total_deductions + COALESCE(hrm_payroll_slips.bpjs_kesehatan_keluarga_deduction, 0) + COALESCE(hrm_payroll_slips.arrears_absence_deduction, 0) + COALESCE(hrm_payroll_slips.panjar_deduction, 0),
        net_salary = GREATEST(0, EXCLUDED.gross_income - (EXCLUDED.total_deductions + COALESCE(hrm_payroll_slips.bpjs_kesehatan_keluarga_deduction, 0) + COALESCE(hrm_payroll_slips.arrears_absence_deduction, 0) + COALESCE(hrm_payroll_slips.panjar_deduction, 0))),
        alpa_days = EXCLUDED.alpa_days,
        alpa_rate = EXCLUDED.alpa_rate,
        notes = EXCLUDED.notes,
        updated_at = NOW()
      RETURNING *;
    `, [
      period.id,
      emp.userId,
      period.period_label,
      baseSalary,
      pesangonLabel,
      pesangonAmount,
      overtimePay,
      grossIncome,
      lateDeduction,
      absenceDeduction,
      bpjsKes,
      bpjsTk,
      totalBaseDeductions,
      netSalary,
      alpaDays,
      empAlpaRate,
      slipNotes,
    ]);
    slipsCreated.push(slipRes.rows[0]);
    allLinkedOtIds.push(...emp.overtimeIds);
  }

  if (allLinkedOtIds.length > 0) {
    await pool.query(`
      UPDATE hrm_overtime_records
      SET payment_status = CASE WHEN payment_status = 'paid' THEN 'paid' ELSE 'included_in_payroll' END,
          payroll_period_id = $1,
          updated_at = NOW()
      WHERE id = ANY($2::uuid[])
    `, [period.id, allLinkedOtIds]);
  }

  const totalGross = slipsCreated.reduce((s, r) => s + Number(r.gross_income || 0), 0);
  const totalDed = slipsCreated.reduce((s, r) => s + Number(r.total_deductions || 0), 0);
  const totalNet = slipsCreated.reduce((s, r) => s + Number(r.net_salary || 0), 0);

  await pool.query(`
    UPDATE hrm_payroll_periods
    SET status = CASE WHEN status = 'paid' THEN 'paid' ELSE 'processing' END,
        total_employees = $1,
        total_gross = $2,
        total_deductions = $3,
        total_net = $4,
        updated_at = NOW()
    WHERE id = $5
  `, [slipsCreated.length, totalGross, totalDed, totalNet, period.id]);

  return {
    periodId: period.id,
    periodLabel: period.period_label,
    sourceOvertimeMonth: arrears.sourceOvertimeMonth,
    slipsCount: slipsCreated.length,
    overtimeSyncedCount: allLinkedOtIds.length,
    totalOvertimePay: arrears.totals.grandTotalPay,
    totalGross,
    totalNet,
  };
}

function getNextMonthKey(workMonthKey) {
  const [yStr, mStr] = String(workMonthKey || '').split('-');
  const y = parseInt(yStr, 10);
  const m = parseInt(mStr, 10);
  if (!y || !m) {
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`;
  }
  const next = new Date(y, m, 1);
  return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`;
}

async function buildShipmentCostControlRadar(pool, workMonthKey) {
  const wm = /^\d{4}-\d{2}$/.test(String(workMonthKey || ''))
    ? String(workMonthKey)
    : new Date().toISOString().slice(0, 7);
  const payrollMonth = getNextMonthKey(wm);
  const arrears = await buildPayrollArrearsOvertimeRecap(pool, payrollMonth);
  const budgets = arrears.budgetMeta;

  const shipmentEmployees = arrears.employees.filter((e) => e.group === 'SHIPMENT');
  const shipmentUserIds = new Set(shipmentEmployees.map((e) => e.userId));
  const shipmentRecords = (arrears.records || []).filter((r) => shipmentUserIds.has(r.user_id));

  const approvedRecs = shipmentRecords.filter((r) => r.status === 'approved' || r.status === 'completed');
  const pendingRecs = shipmentRecords.filter((r) => r.status === 'pending');

  const approvedPay = approvedRecs.reduce((s, r) => s + Number(r.compensation_amount || 0), 0);
  const approvedHours = approvedRecs.reduce((s, r) => s + Number(r.approved_hours ?? r.duration_hours ?? 0), 0);
  const pendingPay = pendingRecs.reduce((s, r) => s + Number(r.compensation_amount || 0), 0);
  const pendingHours = pendingRecs.reduce((s, r) => s + Number(r.duration_hours || 0), 0);
  const committedPay = approvedPay + pendingPay;

  // Calendar Burn-Rate Projection in Asia/Makassar (WITA)
  const [wy, wmo] = wm.split('-').map(Number);
  const totalDays = new Date(wy, wmo, 0).getDate();
  const witaNowStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Makassar' }); // YYYY-MM-DD
  const curYm = witaNowStr.slice(0, 7);
  let elapsedDays = totalDays;
  if (wm === curYm) {
    elapsedDays = Math.max(1, Math.min(totalDays, parseInt(witaNowStr.slice(8, 10), 10) || 1));
  } else if (wm > curYm) {
    elapsedDays = 1;
  }
  const remainingDays = Math.max(0, totalDays - elapsedDays);
  const dailyAvgPay = Math.round(approvedPay / elapsedDays);
  const projectedMonthEndPay = wm === curYm ? Math.round(dailyAvgPay * totalDays) : approvedPay;
  const isProjectedBoncos = projectedMonthEndPay > budgets.targetMax || committedPay > budgets.targetMax;

  const safeDivDays = Math.max(1, remainingDays);
  const safeDailyPayForTargetMin = Math.max(0, Math.round((budgets.targetMin - approvedPay) / safeDivDays));
  const safeDailyPayForTargetMax = Math.max(0, Math.round((budgets.targetMax - approvedPay) / safeDivDays));
  const avgHourlyRate2x = 23381.79 * 2;
  const safeDailyHoursForTargetMax = Number((safeDailyPayForTargetMax / avgHourlyRate2x).toFixed(1));

  let zone = 'GREEN_AMAN';
  if (approvedPay >= budgets.shipmentCap) zone = 'RED_HARDCAP_65JT';
  else if (approvedPay > budgets.targetMax) zone = 'ORANGE_KETAT_60JT';
  else if (approvedPay >= budgets.targetMin || committedPay > budgets.targetMax) zone = 'YELLOW_WASPADA_55JT';

  const topSpenders = [...shipmentEmployees]
    .filter((e) => e.spklApprovedCount > 0 || e.spklPendingCount > 0)
    .sort((a, b) => b.calculatedPay - a.calculatedPay || b.rawApprovedHours - a.rawApprovedHours)
    .slice(0, 8)
    .map((e) => ({
      userId: e.userId,
      nip: e.nip,
      fullName: e.fullName,
      divisionName: e.divisionName,
      isDayShift: e.isDayShift,
      maxHoursCap: e.isDayShift ? 56 : 30,
      rawApprovedHours: e.rawApprovedHours,
      spklApprovedCount: e.spklApprovedCount,
      spklPendingCount: e.spklPendingCount,
      calculatedPay: e.calculatedPay,
      utilizationPct: Math.min(100, Math.round((e.rawApprovedHours / (e.isDayShift ? 56 : 30)) * 100)),
    }));

  const pendingQueue = [...pendingRecs]
    .sort((a, b) => Number(b.compensation_amount || 0) - Number(a.compensation_amount || 0))
    .slice(0, 12)
    .map((r) => ({
      id: r.id,
      userId: r.user_id,
      userName: r.user_name,
      userNip: r.user_nip,
      date: r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date).slice(0, 10),
      durationHours: Number(r.duration_hours || 0),
      compensationAmount: Math.round(Number(r.compensation_amount || 0)),
      taskDescription: r.task_description,
    }));

  const lowUtilizationCount = shipmentEmployees.filter((e) => e.rawApprovedHours < 10).length;
  const savingsRecommendations = [];
  if (pendingPay > 0 && approvedPay + pendingPay > budgets.targetMax) {
    savingsRecommendations.push(
      `Tahan/seleksi ${pendingRecs.length} antrean SPKL pending senilai Rp ${Math.round(pendingPay).toLocaleString('id-ID')} agar realisasi + antrean tidak melampaui target Rp ${(budgets.targetMax / 1e6).toFixed(0)} jt.`
    );
  }
  if (isProjectedBoncos && wm === curYm) {
    savingsRecommendations.push(
      `Laju pengeluaran harian saat ini Rp ${dailyAvgPay.toLocaleString('id-ID')}/hari (proyeksi akhir bulan Rp ${projectedMonthEndPay.toLocaleString('id-ID')}). Batasi persetujuan SPKL harian maksimal Rp ${safeDailyPayForTargetMax.toLocaleString('id-ID')}/hari (~${safeDailyHoursForTargetMax} jam/hari untuk seluruh tim).`
    );
  }
  if (lowUtilizationCount > 0) {
    savingsRecommendations.push(
      `Terdapat ${lowUtilizationCount} personil Shipment dengan jam lembur < 10 jam; prioritaskan rotasi/pengganti shift ke personil tersebut daripada menumpuk lembur panjang bertarif progresif.`
    );
  }
  if (savingsRecommendations.length === 0) {
    savingsRecommendations.push(
      `Realisasi & proyeksi masih aman di bawah target efisiensi Rp ${(budgets.targetMin / 1e6).toFixed(0)}–${(budgets.targetMax / 1e6).toFixed(0)} jt. Pertahankan pembatasan SPKL maksimal 2–3 jam/sesi di hari kerja.`
    );
  }

  return {
    workMonth: wm,
    payrollMonth,
    zone,
    budget: {
      targetMin: budgets.targetMin,
      targetMax: budgets.targetMax,
      hardCap: budgets.shipmentCap,
      wismaCap: budgets.wismaCap,
      strictGateEnabled: budgets.strictGateEnabled,
    },
    realization: {
      approvedPay: Math.round(approvedPay),
      approvedHours: Number(approvedHours.toFixed(1)),
      approvedCount: approvedRecs.length,
      pendingPay: Math.round(pendingPay),
      pendingHours: Number(pendingHours.toFixed(1)),
      pendingCount: pendingRecs.length,
      committedPay: Math.round(committedPay),
      remainingToTargetMin: Math.max(0, Math.round(budgets.targetMin - approvedPay)),
      remainingToTargetMax: Math.max(0, Math.round(budgets.targetMax - approvedPay)),
      remainingToHardCap: Math.max(0, Math.round(budgets.shipmentCap - approvedPay)),
    },
    burnRate: {
      elapsedDays,
      remainingDays,
      totalDays,
      dailyAvgPay,
      projectedMonthEndPay,
      isProjectedBoncos,
      projectedVarianceFromTargetMax: projectedMonthEndPay - budgets.targetMax,
      safeDailyPayForTargetMin,
      safeDailyPayForTargetMax,
      safeDailyHoursForTargetMax,
    },
    topSpenders,
    pendingQueue,
    savingsRecommendations,
  };
}

async function buildTimesheetAttendanceSummary(pool, monthKey) {
  const ym = /^\d{4}-\d{2}$/.test(String(monthKey || ''))
    ? String(monthKey)
    : new Date().toISOString().slice(0, 7);
  const [yNum, mNum] = ym.split('-').map(Number);
  const daysInMonth = new Date(yNum, mNum, 0).getDate();
  const witaNow = new Date(Date.now() + 8 * 3600000);
  const todayYmd = witaNow.toISOString().slice(0, 10);

  const [profRes, attRes, leaveRes, schedRes, otRes] = await Promise.all([
    pool.query(`
      SELECT p.id, p.nip, p.full_name, d.name AS division_name
      FROM hrm_profiles p
      LEFT JOIN hrm_divisions d ON p.division_id = d.id
      WHERE p.is_active = true
    `),
    pool.query(`
      SELECT user_id, TO_CHAR(attendance_date, 'YYYY-MM-DD') AS att_date, status, clock_in
      FROM hrm_attendances
      WHERE TO_CHAR(attendance_date, 'YYYY-MM') = $1
    `, [ym]),
    pool.query(`
      SELECT user_id, leave_type, status,
             TO_CHAR(start_date, 'YYYY-MM-DD') AS start_str,
             TO_CHAR(end_date, 'YYYY-MM-DD') AS end_str
      FROM hrm_leave_requests
      WHERE status = 'approved'
        AND start_date <= ($1 || '-' || LPAD($2::text, 2, '0'))::date
        AND end_date >= ($1 || '-01')::date
    `, [ym, daysInMonth]),
    pool.query(`
      SELECT user_id, TO_CHAR(schedule_date, 'YYYY-MM-DD') AS sched_date, is_off, shift_code
      FROM hrm_employee_schedules
      WHERE TO_CHAR(schedule_date, 'YYYY-MM') = $1
    `, [ym]),
    pool.query(`
      SELECT user_id, TO_CHAR(date, 'YYYY-MM-DD') AS ot_date
      FROM hrm_overtime_records
      WHERE TO_CHAR(date, 'YYYY-MM') = $1 AND status IN ('approved', 'completed')
    `, [ym]),
  ]);

  const attMap = new Map();
  for (const a of attRes.rows) {
    const k = `${a.user_id}|${a.att_date}`;
    const existing = attMap.get(k);
    if (!existing || (!existing.clock_in && a.clock_in)) {
      attMap.set(k, a);
    }
  }
  const schedMap = new Map();
  for (const s of schedRes.rows) {
    schedMap.set(`${s.user_id}|${s.sched_date}`, s);
  }
  const otSet = new Set();
  for (const o of otRes.rows) {
    otSet.add(`${o.user_id}|${o.ot_date}`);
  }
  const leaveByUser = new Map();
  for (const l of leaveRes.rows) {
    if (!leaveByUser.has(l.user_id)) leaveByUser.set(l.user_id, []);
    leaveByUser.get(l.user_id).push(l);
  }

  const byUserId = {};
  for (const p of profRes.rows) {
    if (!isOfficialFrpEmployee(p)) continue;
    const divName = String(p.division_name || '').toLowerCase();
    const isMakassarUnregistered = divName.includes('makassar');
    const userLeaves = leaveByUser.get(p.id) || [];

    let totalHadir = 0;
    let countA = 0;
    let countSK = 0;
    let countI = 0;
    let countCT = 0;

    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${ym}-${String(day).padStart(2, '0')}`;
      const dow = new Date(yNum, mNum - 1, day).getDay();
      const isWeekend = dow === 0 || dow === 6;

      const sched = schedMap.get(`${p.id}|${dateStr}`);
      const isSchedOff = Boolean(sched && (sched.is_off || sched.shift_code === 'OFF'));

      const leaveOnDay = userLeaves.find((l) => l.start_str <= dateStr && l.end_str >= dateStr);
      if (leaveOnDay) {
        const lt = String(leaveOnDay.leave_type || '').toLowerCase();
        if (lt.includes('sakit') || lt.includes('sick')) { countSK++; continue; }
        if (lt.includes('izin') || lt.includes('emergency') || lt.includes('permission') || lt.includes('unpaid') || lt.includes('dinas')) { countI++; continue; }
        countCT++;
        continue;
      }

      const att = attMap.get(`${p.id}|${dateStr}`);
      if (att) {
        const st = String(att.status || '').toLowerCase().trim();
        if (st === 'cuti' || st.includes('cuti')) { countCT++; continue; }
        if (st === 'sakit' || st.includes('sakit')) { countSK++; continue; }
        if (st === 'izin' || st.includes('izin')) { countI++; continue; }
        if (st === 'mangkir' || st === 'alpa' || st === 'alfa') {
          if (!isMakassarUnregistered) countA++;
          continue;
        }
        if (isSchedOff || st === 'off' || st === 'libur') {
          continue;
        }
        if (st === 'hadir' || st === 'terlambat' || st === 'present' || att.clock_in) {
          totalHadir++;
          continue;
        }
        continue;
      }

      if (isSchedOff || isMakassarUnregistered) continue;

      if (ym === '2026-10') {
        if (!isWeekend || sched) totalHadir++;
      } else if (!isWeekend && dateStr < todayYmd) {
        if (sched && !sched.is_off) countA++;
        else if (!sched && !otSet.has(`${p.id}|${dateStr}`)) countA++;
      }
    }

    byUserId[p.id] = { totalHadir, countA, countSK, countI, countCT };
  }

  return { month: ym, byUserId };
}

export {
  classifyFrpGroup,
  isOfficialFrpEmployee,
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
};
