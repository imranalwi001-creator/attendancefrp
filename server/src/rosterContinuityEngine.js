// ==============================================================================
// CONTINUOUS ROSTER ROLLOVER ENGINE — PT. FAWWAZ RESKI PERWIRA (FRP)
// Menjamin seluruh jadwal shift bersambung 100% matematis lintas bulan
// (2S-2P-2M-2OFF, 2P-2S-2M-2OFF, Day Shift Senin-Jumat, & Khusus Pimpinan)
// tanpa pernah putus / reset saat masuk tanggal 1 bulan baru.
// ==============================================================================

// Cuti bersama khusus Day Shift (tanggal merah hanya untuk Day Shift)
const DAY_SHIFT_CUTI_BERSAMA_DATES = new Set(['2026-12-24']);

const CANDIDATE_8DAY_CYCLES = [
  ['S', 'S', 'P', 'P', 'M', 'M', 'OFF', 'OFF'], // Shipment SIFT 213 (2S-2P-2M-2OFF)
  ['P', 'P', 'S', 'S', 'M', 'M', 'OFF', 'OFF'], // Wisma / Reguler (2P-2S-2M-2OFF)
  ['M', 'M', 'S', 'S', 'P', 'P', 'OFF', 'OFF'],
  ['S', 'S', 'M', 'M', 'P', 'P', 'OFF', 'OFF'],
  ['P', 'P', 'M', 'M', 'S', 'S', 'OFF', 'OFF'],
  ['M', 'M', 'P', 'P', 'S', 'S', 'OFF', 'OFF'],
];

const DEFAULT_SHIFT_META = {
  P: {
    shift_id: '6203b9f0-b42d-40e2-8e8d-fd5767e0ef4b',
    shift_code: 'P',
    shift_name: 'Shift I (07:30 - 15:30 WITA)',
    start_time: '07:30',
    end_time: '15:30',
    duration_hours: 8,
    is_night_shift: false,
    is_off: false,
  },
  S: {
    shift_id: 'd61c9fd6-d93e-406e-8781-0bfe8189dbfa',
    shift_code: 'S',
    shift_name: 'Shift II (15:30 - 22:30 WITA)',
    start_time: '15:30',
    end_time: '22:30',
    duration_hours: 7,
    is_night_shift: false,
    is_off: false,
  },
  M: {
    shift_id: 'c394c927-d6b1-4376-9739-84c78aa8477d',
    shift_code: 'M',
    shift_name: 'Shift III (22:30 - 07:30 WITA)',
    start_time: '22:30',
    end_time: '07:30',
    duration_hours: 9,
    is_night_shift: true,
    is_off: false,
  },
  DAY: {
    shift_id: '717c4613-c2fc-4216-814f-dacdac502181',
    shift_code: 'DAY',
    shift_name: 'Day Shift (07:30 - 16:30 WITA)',
    start_time: '07:30',
    end_time: '16:30',
    duration_hours: 8,
    is_night_shift: false,
    is_off: false,
  },
  OFF: {
    shift_id: null,
    shift_code: 'OFF',
    shift_name: 'Libur / Off',
    start_time: '00:00',
    end_time: '00:00',
    duration_hours: 0,
    is_night_shift: false,
    is_off: true,
  },
};

function parseYearMonth(ym) {
  const [yStr, mStr] = String(ym || '').split('-');
  const year = parseInt(yStr, 10);
  const month = parseInt(mStr, 10);
  if (!year || !month || month < 1 || month > 12) return null;
  return { year, month };
}

function shiftYearMonth(ym, delta) {
  const parsed = parseYearMonth(ym);
  if (!parsed) return ym;
  const dt = new Date(Date.UTC(parsed.year, parsed.month - 1 + delta, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
}

function getDaysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function toIsoDate(year, month, day) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function normalizeShiftCode(row) {
  if (!row) return null;
  const code = String(row.shift_code || '').toUpperCase().trim();
  if (row.is_off || code === 'OFF' || code === 'LIBUR') return 'OFF';
  if (code === 'P' || code === 'SHF-I' || code === 'SHIFT I' || code === '1') return 'P';
  if (code === 'S' || code === 'SHF-II' || code === 'SHIFT II' || code === '2') return 'S';
  if (code === 'M' || code === 'SHF-III' || code === 'SHIFT III' || code === '3') return 'M';
  if (code.includes('DAY')) return 'DAY';
  return code || 'DAY';
}

function isProtectedOverrideNote(notes) {
  const n = String(notes || '').toLowerCase();
  return n.includes('cuti') || n.includes('pengganti') || n.includes('sakit') || n.includes('izin');
}

/**
 * Deteksi pola rotasi eksak 1 karyawan dari seluruh baris jadwal di bulan sumber (sourceMonth).
 * Mengembalikan fungsi generator(targetDayOffsetFromSourceDay1, targetIsoDate) => shiftCode.
 */
function detectEmployeePattern(sourceRows, sourceDaysCount, holidayDates = new Set()) {
  // Kumpulkan metadata template shift per code dari bulan sumber agar shift_id & jam kerja khusus (misal Pimpinan 08:00-16:00) tetap terjaga 100%
  const customMetaByCode = {};
  const cleanByDayIdx = new Map(); // dayIdx (0..sourceDaysCount-1) => normalized code

  for (const r of sourceRows) {
    const dtStr = String(r.schedule_date_str || r.schedule_date || '').slice(0, 10);
    const dayNum = parseInt(dtStr.slice(8, 10), 10);
    if (!dayNum || dayNum < 1 || dayNum > sourceDaysCount) continue;

    const code = normalizeShiftCode(r);
    if (!isProtectedOverrideNote(r.notes)) {
      cleanByDayIdx.set(dayNum - 1, code);
      if (code && !customMetaByCode[code] && code !== 'OFF') {
        customMetaByCode[code] = {
          shift_id: r.shift_id || DEFAULT_SHIFT_META[code]?.shift_id || null,
          shift_code: code,
          shift_name: r.shift_name || DEFAULT_SHIFT_META[code]?.shift_name || code,
          start_time: r.start_time || DEFAULT_SHIFT_META[code]?.start_time || '07:30',
          end_time: r.end_time || DEFAULT_SHIFT_META[code]?.end_time || '16:30',
          duration_hours: Number(r.duration_hours || DEFAULT_SHIFT_META[code]?.duration_hours || 8),
          is_night_shift: Boolean(r.is_night_shift || code === 'M'),
          is_off: false,
        };
      }
    }
  }

  const nonOffCodes = new Set();
  for (const code of cleanByDayIdx.values()) {
    if (code && code !== 'OFF') nonOffCodes.add(code);
  }

  // Case 1: Day Shift (Senin-Jumat DAY, Sabtu-Minggu OFF, Tanggal Merah OFF)
  if (nonOffCodes.size === 0 || (nonOffCodes.size === 1 && nonOffCodes.has('DAY'))) {
    return {
      kind: 'DAY_WEEKDAY',
      customMetaByCode,
      predict: (_absDayIdx, targetIsoDate) => {
        if (holidayDates.has(targetIsoDate)) return 'OFF';
        const [y, m, d] = targetIsoDate.split('-').map(Number);
        const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun, 6=Sat
        return dow === 0 || dow === 6 ? 'OFF' : 'DAY';
      },
    };
  }

  // Case 1B: Rotasi 4-Hari (2 Hari Kerja, 2 Hari OFF — misal Shift Paotere 08:00-24:00 untuk Wahyudi FR07078 & Wahyu FR07079)
  if (nonOffCodes.size === 1 && !nonOffCodes.has('DAY')) {
    const workCode = Array.from(nonOffCodes)[0];
    const cycle4 = [workCode, workCode, 'OFF', 'OFF'];
    let best4Offset = 0;
    let best4Score = -1;
    for (let offset = 0; offset < 4; offset++) {
      let score = 0;
      for (const [dayIdx, code] of cleanByDayIdx.entries()) {
        if (cycle4[(dayIdx + offset) % 4] === code) score += 1;
      }
      if (score > best4Score) {
        best4Score = score;
        best4Offset = offset;
      }
    }
    if (cleanByDayIdx.size >= 4 && best4Score / cleanByDayIdx.size >= 0.75) {
      return {
        kind: 'ROTATION_4D_2ON_2OFF',
        cycle: cycle4,
        offset: best4Offset,
        matchRatio: best4Score / cleanByDayIdx.size,
        customMetaByCode,
        predict: (absDayIdx) => cycle4[(absDayIdx + best4Offset) % 4],
      };
    }
  }

  // Case 1D: Rotasi 4-Hari 2-Shift (2 kerja + 2 OFF — Maccini Baji pasca-pensiun Muh. Adam: Irfan/Ikram/Rahmatan)
  if (nonOffCodes.size === 2 && !nonOffCodes.has('DAY')) {
    const [cA, cB] = Array.from(nonOffCodes);
    const candidate4TwoShift = [
      [cA, cB, 'OFF', 'OFF'],
      [cB, cA, 'OFF', 'OFF'],
    ];
    let best4TS = candidate4TwoShift[0];
    let best4TSOffset = 0;
    let best4TSScore = -1;
    for (const cyc of candidate4TwoShift) {
      for (let offset = 0; offset < 4; offset++) {
        let score = 0;
        for (const [dayIdx, code] of cleanByDayIdx.entries()) {
          if (cyc[(dayIdx + offset) % 4] === code) score += 1;
        }
        if (score > best4TSScore) {
          best4TSScore = score;
          best4TS = cyc;
          best4TSOffset = offset;
        }
      }
    }
    if (cleanByDayIdx.size >= 4 && best4TSScore / cleanByDayIdx.size >= 0.75) {
      return {
        kind: 'ROTATION_4D_2SHIFT',
        cycle: best4TS,
        offset: best4TSOffset,
        matchRatio: best4TSScore / cleanByDayIdx.size,
        customMetaByCode,
        predict: (absDayIdx) => best4TS[(absDayIdx + best4TSOffset) % 4],
      };
    }
  }

  // Case 1C: Rotasi 6-Hari (2P-2S-2OFF / 2S-2P-2OFF — misal Packing Plant Zulkifli Nasir FR07077)
  if (nonOffCodes.size === 2 && !nonOffCodes.has('DAY')) {
    const [cA, cB] = Array.from(nonOffCodes);
    const candidate6Cycles = [
      [cA, cA, cB, cB, 'OFF', 'OFF'],
      [cB, cB, cA, cA, 'OFF', 'OFF'],
    ];
    let best6Cycle = candidate6Cycles[0];
    let best6Offset = 0;
    let best6Score = -1;
    for (const cyc of candidate6Cycles) {
      for (let offset = 0; offset < 6; offset++) {
        let score = 0;
        for (const [dayIdx, code] of cleanByDayIdx.entries()) {
          if (cyc[(dayIdx + offset) % 6] === code) score += 1;
        }
        if (score > best6Score) {
          best6Score = score;
          best6Cycle = cyc;
          best6Offset = offset;
        }
      }
    }
    if (cleanByDayIdx.size >= 6 && best6Score / cleanByDayIdx.size >= 0.75) {
      return {
        kind: 'ROTATION_6D',
        cycle: best6Cycle,
        offset: best6Offset,
        matchRatio: best6Score / cleanByDayIdx.size,
        customMetaByCode,
        predict: (absDayIdx) => best6Cycle[(absDayIdx + best6Offset) % 6],
      };
    }
  }

  // Case 2: Rotasi Shift 8-Hari (P, S, M, OFF)
  let bestCycle = CANDIDATE_8DAY_CYCLES[0];
  let bestOffset = 0;
  let bestScore = -1;

  for (const cycle of CANDIDATE_8DAY_CYCLES) {
    for (let offset = 0; offset < 8; offset++) {
      let score = 0;
      for (const [dayIdx, code] of cleanByDayIdx.entries()) {
        if (cycle[(dayIdx + offset) % 8] === code) {
          score += 1;
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestCycle = cycle;
        bestOffset = offset;
      }
    }
  }

  // Jika kecocokan pola 8-hari kuat (>= 60% dari hari bersih), teruskan siklus 8-hari secara persis
  if (cleanByDayIdx.size > 0 && bestScore / cleanByDayIdx.size >= 0.6) {
    return {
      kind: 'ROTATION_8D',
      cycle: bestCycle,
      offset: bestOffset,
      matchRatio: bestScore / cleanByDayIdx.size,
      customMetaByCode,
      predict: (absDayIdx) => bestCycle[(absDayIdx + bestOffset) % 8],
    };
  }

  // Case 3: Shift tetap tunggal (misal fixed M setiap hari kerja)
  const singleCode = Array.from(nonOffCodes)[0] || 'DAY';
  return {
    kind: 'FIXED_WEEKDAY',
    customMetaByCode,
    predict: (_absDayIdx, targetIsoDate) => {
      if (singleCode === 'DAY' && holidayDates.has(targetIsoDate)) return 'OFF';
      const [y, m, d] = targetIsoDate.split('-').map(Number);
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      return dow === 0 || dow === 6 ? 'OFF' : singleCode;
    },
  };
}

/**
 * Menyambung jadwal shift dari sourceMonth (YYYY-MM) ke targetMonth (YYYY-MM) secara berkesinambungan.
 * - forceOverwrite=false: hanya mengisi karyawan/tanggal yang belum ada di targetMonth (aman untuk auto-rollover).
 * - forceOverwrite=true: menimpa jadwal reguler lama di targetMonth dengan kelanjutan eksak dari sourceMonth,
 *   SAMBIL TETAP MEMPERTAHANKAN baris yang memiliki catatan Cuti / Pengganti Pos / Sakit / Izin!
 */
async function rolloverMonthSchedules(pool, { sourceMonth, targetMonth, forceOverwrite = false }) {
  const src = parseYearMonth(sourceMonth);
  const tgt = parseYearMonth(targetMonth);
  if (!src || !tgt) {
    throw new Error(`Format bulan tidak valid (source=${sourceMonth}, target=${targetMonth})`);
  }

  const srcDays = getDaysInMonth(src.year, src.month);
  const tgtDays = getDaysInMonth(tgt.year, tgt.month);
  const srcStart = toIsoDate(src.year, src.month, 1);
  const srcEnd = toIsoDate(src.year, src.month, srcDays);
  const tgtStart = toIsoDate(tgt.year, tgt.month, 1);
  const tgtEnd = toIsoDate(tgt.year, tgt.month, tgtDays);

  // Hitung selisih hari antara 1 sourceMonth dan 1 targetMonth agar lintas beberapa bulan pun tetap presisi
  const dayDelta = Math.round(
    (Date.UTC(tgt.year, tgt.month - 1, 1) - Date.UTC(src.year, src.month - 1, 1)) / 86400000
  );
  if (dayDelta <= 0) {
    throw new Error(`targetMonth (${targetMonth}) harus lebih besar dari sourceMonth (${sourceMonth})`);
  }

  // Ambil seluruh jadwal bulan sumber (hanya user aktif)
  const srcRes = await pool.query(
    `SELECT s.*, TO_CHAR(s.schedule_date, 'YYYY-MM-DD') as schedule_date_str
     FROM hrm_employee_schedules s
     JOIN hrm_profiles p ON p.id = s.user_id
     WHERE s.schedule_date BETWEEN $1::date AND $2::date
       AND p.is_active = true
     ORDER BY s.user_id, s.schedule_date ASC`,
    [srcStart, srcEnd]
  );

  if (srcRes.rows.length === 0) {
    return { sourceMonth, targetMonth, employeesProcessed: 0, rowsUpserted: 0, rowsPreserved: 0 };
  }

  // Kelompokkan per user_id
  const rowsByUser = new Map();
  for (const r of srcRes.rows) {
    if (!rowsByUser.has(r.user_id)) rowsByUser.set(r.user_id, []);
    rowsByUser.get(r.user_id).push(r);
  }

  // Ambil jadwal existing di targetMonth untuk proteksi Cuti/Pengganti (atau skip jika !forceOverwrite)
  const existingRes = await pool.query(
    `SELECT user_id, TO_CHAR(schedule_date, 'YYYY-MM-DD') as dt, notes
     FROM hrm_employee_schedules
     WHERE schedule_date BETWEEN $1::date AND $2::date`,
    [tgtStart, tgtEnd]
  );
  const existingMap = new Map();
  for (const r of existingRes.rows) {
    existingMap.set(`${r.user_id}__${r.dt}`, r.notes || '');
  }

  // Ambil daftar Tanggal Merah (hari libur nasional) di bulan target.
  // Karyawan Day Shift libur pada hari libur nasional dan Cuti Bersama khusus Day Shift.
  let holidayDates = new Set();
  try {
    const holRes = await pool.query(
      `SELECT TO_CHAR(holiday_date, 'YYYY-MM-DD') AS dt
       FROM hrm_national_holidays
       WHERE holiday_date BETWEEN $1::date AND $2::date`,
      [tgtStart, tgtEnd]
    );
    holidayDates = new Set(holRes.rows.map((r) => r.dt));
  } catch (e) {
    // Tabel hari libur nasional opsional; lanjut tanpa data libur
  }
  const dayShiftCutiBersamaDates = new Set();
  for (const dt of DAY_SHIFT_CUTI_BERSAMA_DATES) {
    if (dt >= tgtStart && dt <= tgtEnd) {
      holidayDates.add(dt);
      dayShiftCutiBersamaDates.add(dt);
    }
  }

  const client = await pool.connect();
  let rowsUpserted = 0;
  let rowsPreserved = 0;
  const rolloverTag = `Rollover Bersambung dari ${sourceMonth}`;

  try {
    await client.query('BEGIN');

    for (const [userId, userSrcRows] of rowsByUser.entries()) {
      const pattern = detectEmployeePattern(userSrcRows, srcDays, holidayDates);

      for (let d = 1; d <= tgtDays; d++) {
        const dtIso = toIsoDate(tgt.year, tgt.month, d);
        const key = `${userId}__${dtIso}`;
        const hasExisting = existingMap.has(key);
        const existingNote = existingMap.get(key) || '';

        // Selalu lindungi baris Cuti / Pengganti Pos / Sakit / Izin
        if (hasExisting && isProtectedOverrideNote(existingNote)) {
          rowsPreserved++;
          continue;
        }
        // Jika bukan forceOverwrite dan sudah ada barisnya, jangan timpa
        if (hasExisting && !forceOverwrite) {
          rowsPreserved++;
          continue;
        }

        const absDayIdx = dayDelta + (d - 1);
        const predictedCode = pattern.predict(absDayIdx, dtIso);
        const meta =
          pattern.customMetaByCode[predictedCode] ||
          DEFAULT_SHIFT_META[predictedCode] ||
          DEFAULT_SHIFT_META.OFF;

        const noteText =
          predictedCode === 'OFF'
            ? (dayShiftCutiBersamaDates.has(dtIso)
                ? `Cuti Bersama Khusus Day Shift • ${rolloverTag}`
                : holidayDates.has(dtIso)
                  ? `Hari Libur Nasional • ${rolloverTag}`
                  : `Hari Libur Terjadwal • ${rolloverTag}`)
            : `Shift Kerja ${predictedCode} • ${rolloverTag}`;

        await client.query(
          `INSERT INTO hrm_employee_schedules (
             user_id, schedule_date, shift_id, shift_code, shift_name,
             start_time, end_time, duration_hours, is_night_shift, is_off, notes, updated_at
           ) VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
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
             updated_at = NOW()`,
          [
            userId,
            dtIso,
            meta.shift_id,
            meta.shift_code,
            meta.shift_name,
            meta.start_time,
            meta.end_time,
            meta.duration_hours,
            meta.is_night_shift,
            meta.is_off,
            noteText,
          ]
        );
        rowsUpserted++;
      }
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return {
    sourceMonth,
    targetMonth,
    employeesProcessed: rowsByUser.size,
    rowsUpserted,
    rowsPreserved,
  };
}

/**
 * Auto-rollover guard: memastikan bulan targetMonth (dan bulan depannya) selalu lengkap & bersambung
 * dari bulan sebelumnya secara otomatis tanpa intervensi manual.
 */
const _inFlightMonths = new Set();
async function ensureMonthRosterContinuity(pool, targetMonth) {
  const parsed = parseYearMonth(targetMonth);
  if (!parsed) return null;
  if (_inFlightMonths.has(targetMonth)) return null;

  try {
    _inFlightMonths.add(targetMonth);
    const prevMonth = shiftYearMonth(targetMonth, -1);
    const prevParsed = parseYearMonth(prevMonth);
    const prevStart = toIsoDate(prevParsed.year, prevParsed.month, 1);
    const prevEnd = toIsoDate(prevParsed.year, prevParsed.month, getDaysInMonth(prevParsed.year, prevParsed.month));
    const tgtStart = toIsoDate(parsed.year, parsed.month, 1);
    const tgtEnd = toIsoDate(parsed.year, parsed.month, getDaysInMonth(parsed.year, parsed.month));

    // Cek jumlah karyawan aktif yang punya jadwal di bulan lalu vs bulan target
    const checkRes = await pool.query(
      `SELECT
         (SELECT COUNT(DISTINCT s.user_id) FROM hrm_employee_schedules s JOIN hrm_profiles p ON p.id=s.user_id WHERE s.schedule_date BETWEEN $1::date AND $2::date AND p.is_active=true) AS prev_emps,
         (SELECT COUNT(DISTINCT s.user_id) FROM hrm_employee_schedules s JOIN hrm_profiles p ON p.id=s.user_id WHERE s.schedule_date BETWEEN $3::date AND $4::date AND p.is_active=true) AS tgt_emps`,
      [prevStart, prevEnd, tgtStart, tgtEnd]
    );
    const prevEmps = Number(checkRes.rows[0]?.prev_emps || 0);
    const tgtEmps = Number(checkRes.rows[0]?.tgt_emps || 0);

    // Jika bulan lalu punya data dan bulan target masih kosong atau kurang karyawan, lengkapi otomatis
    if (prevEmps > 0 && tgtEmps < prevEmps) {
      const res = await rolloverMonthSchedules(pool, {
        sourceMonth: prevMonth,
        targetMonth,
        forceOverwrite: false,
      });
      if (res.rowsUpserted > 0) {
        console.log(`[RosterContinuity] Auto-rollover ${prevMonth} -> ${targetMonth}: ${res.rowsUpserted} baris dilengkapi untuk ${res.employeesProcessed} personil.`);
      }
      return res;
    }
    return null;
  } catch (err) {
    console.warn(`[RosterContinuity] Warn memastikan bulan ${targetMonth}:`, err.message);
    return null;
  } finally {
    _inFlightMonths.delete(targetMonth);
  }
}

export {
  rolloverMonthSchedules,
  ensureMonthRosterContinuity,
  shiftYearMonth,
};
