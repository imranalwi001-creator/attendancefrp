import * as XLSX from 'xlsx';
import {
  UserProfile,
  getEmployeeCategoryGroup,
  isLeadershipSpecialFieldOfficer,
} from '@/types/hrm';
import { hrmService } from '@/services/hrmService';

export type SplRowKey = 'm15' | 'm2w' | 'm2r' | 'm3' | 'm4';

export interface ParsedAttendanceItem {
  userId: string;
  userName: string;
  userNip: string;
  attendanceDate: string; // YYYY-MM-DD
  code: string; // '1' | '0' | 'CT' | 'S' | 'I' | 'A'
  status: 'hadir' | 'off' | 'cuti' | 'sakit' | 'izin' | 'alfa';
}

export interface ParsedOvertimeItem {
  userId: string;
  userName: string;
  userNip: string;
  date: string; // YYYY-MM-DD
  rowKey: SplRowKey;
  rateMultiplier: number;
  durationHours: number;
  effectiveHours: number;
  paidHours: number;
  estimatedPay: number;
  isWeekendHoliday: boolean;
  taskDescription: string;
}

export interface ParsedEmployeeSummary {
  userId: string;
  nip: string;
  fullName: string;
  group: string;
  divisionName: string;
  attendanceCount: number;
  workDaysCount: number;
  overtimeEntriesCount: number;
  totalRealHours: number;
  totalPaidHours: number;
  estimatedPay: number;
  isPermanentBlocked: boolean;
}

export interface SplMatrixParseWarning {
  type: 'unmatched_employee' | 'permanent_blocked' | 'invalid_cell' | 'period_mismatch' | 'info';
  rowIndex?: number;
  message: string;
}

export interface SplMatrixParseResult {
  fileName: string;
  sheetName: string;
  detectedPeriodText?: string;
  targetMonth: string;
  attendances: ParsedAttendanceItem[];
  overtimes: ParsedOvertimeItem[];
  employeeSummaries: ParsedEmployeeSummary[];
  warnings: SplMatrixParseWarning[];
  totals: {
    matchedEmployees: number;
    attendanceCells: number;
    overtimeCells: number;
    totalRealHours: number;
    totalPaidHours: number;
    totalEstimatedPay: number;
  };
}

function normalizeNip(raw: string): string {
  return String(raw || '').replace(/[\s.\-_]/g, '').toUpperCase().trim();
}

function normalizeName(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[.,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseNumericCell(val: unknown): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const s = String(val ?? '').trim().replace(',', '.');
  if (!s || s === '-' || s === '0') return 0;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseAttendanceCode(
  val: unknown
): { code: string; status: 'hadir' | 'off' | 'cuti' | 'sakit' | 'izin' | 'alfa' } | null {
  const s = String(val ?? '').trim().toUpperCase();
  if (!s || s === '-') return null;
  if (s === '1' || s === 'H' || s === 'HADIR' || s === 'P' || s === 'PRESENT') {
    return { code: '1', status: 'hadir' };
  }
  if (s === '0' || s === 'OFF' || s === 'LIBUR' || s === 'L') {
    return { code: '0', status: 'off' };
  }
  if (s === 'CT' || s === 'C' || s === 'CUTI') {
    return { code: 'CT', status: 'cuti' };
  }
  if (s === 'S' || s === 'SK' || s === 'SAKIT') {
    return { code: 'S', status: 'sakit' };
  }
  if (s === 'I' || s === 'IZIN') {
    return { code: 'I', status: 'izin' };
  }
  if (s === 'A' || s === 'ALFA' || s === 'ALPHA' || s === 'MANGKIR') {
    return { code: 'A', status: 'alfa' };
  }
  return null;
}

function getEmployeeHourlyRate(emp: UserProfile): number {
  const sp = hrmService.getSalaryProfile(emp.id);
  const rawRate = Number(
    (emp as any)?.hourly_overtime_rate ||
      (emp as any)?.hourlyOvertimeRate ||
      (sp as any)?.overtimeRateOverride ||
      0
  );
  if (rawRate > 0) return Math.round(rawRate);
  const baseSalary = Number(
    sp?.baseSalary || (emp as any)?.base_salary || (emp as any)?.baseSalary || 4045050
  );
  return Math.round(baseSalary / 173);
}

function computeEffectiveHours(emp: UserProfile, duration: number, isHolidayOrRelief: boolean): number {
  const divName = (emp.divisionName || (emp as any).division_name || '').toLowerCase();
  const empName = (emp.fullName || (emp as any).full_name || '').toLowerCase();
  const empNip = (emp.nip || '').toUpperCase();
  const isRumahTangga =
    getEmployeeCategoryGroup(emp) === 'RUMAH TANGGA' ||
    divName.includes('wisma') ||
    divName.includes('rumah tangga');
  const isTimbanganOrSegel = divName.includes('timbangan') || divName.includes('segel');
  const isMatchingOrIchtiar =
    divName.includes('matching') ||
    empName.includes('ichtiar') ||
    empName.includes('icthiar') ||
    empNip.includes('7044') ||
    empNip.includes('7047');

  if (isRumahTangga || isTimbanganOrSegel) {
    return duration;
  }
  if (isMatchingOrIchtiar) {
    return isHolidayOrRelief
      ? duration > 1 ? Math.max(0, duration - 1) : duration
      : duration > 6 ? Math.max(0, duration - 1) : duration;
  }
  return isHolidayOrRelief
    ? duration > 1 ? Math.max(0, duration - 1) : duration
    : duration > 6 ? Math.max(0, duration - 1) : duration;
}

function isPermanentEmployee(emp: UserProfile): boolean {
  return (
    isLeadershipSpecialFieldOfficer(emp) ||
    getEmployeeCategoryGroup(emp) === 'KARYAWAN TETAP'
  );
}

function pickBestCandidate(
  candidates: UserProfile[],
  rawName: string
): UserProfile | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) {
    const only = candidates[0];
    // Jika satu-satunya kandidat adalah Karyawan Tetap, pastikan nama di Excel benar-benar merujuk padanya
    // (mencegah karyawan operasional yang NIP-nya mirip salah masuk ke Aslam/Samsi/Takdir)
    if (isPermanentEmployee(only) && rawName) {
      const normRaw = normalizeName(rawName);
      const normOnly = normalizeName(only.fullName || '');
      const rawTokens = normRaw.split(' ').filter((t) => t.length >= 3);
      const matchesName =
        normRaw === normOnly ||
        normOnly.includes(normRaw) ||
        normRaw.includes(normOnly) ||
        rawTokens.some((t) => normOnly.includes(t));
      if (!matchesName) return null;
    }
    return only;
  }

  const normRaw = normalizeName(rawName);
  if (normRaw) {
    // 1. Exact name match
    const exact = candidates.find((e) => normalizeName(e.fullName || '') === normRaw);
    if (exact) return exact;

    // 2. Substring / token match (misal "RUSLI" cocok ke "Rusli", bukan "LA UNGA SAMSI, S.K.M")
    const rawTokens = normRaw.split(' ').filter((t) => t.length >= 3);
    const partial = candidates.filter((e) => {
      const en = normalizeName(e.fullName || '');
      return (
        en.includes(normRaw) ||
        normRaw.includes(en) ||
        rawTokens.some((t) => en.includes(t))
      );
    });
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) {
      const nonPermPartial = partial.find((e) => !isPermanentEmployee(e));
      if (nonPermPartial) return nonPermPartial;
      return partial[0];
    }
  }

  // 3. Fallback: Pada form Rekap SPL (80 personil sah), selalu utamakan karyawan operasional (non-Karyawan Tetap)
  const nonPerm = candidates.find((e) => !isPermanentEmployee(e));
  return nonPerm || candidates[0];
}

function matchEmployee(
  rawNip: string,
  rawName: string,
  employees: UserProfile[],
  nipIndex: Map<string, UserProfile[]>,
  nameIndex: Map<string, UserProfile[]>
): UserProfile | null {
  const normNip = normalizeNip(rawNip);
  if (normNip) {
    const byNip = nipIndex.get(normNip);
    if (byNip && byNip.length > 0) {
      const picked = pickBestCandidate(byNip, rawName);
      if (picked) return picked;
    }
    // Fallback numeric suffix match for FR07xxx vs FRP07xxx (hanya pilih yang paling cocok nama / non-tetap)
    const digits = normNip.replace(/\D/g, '');
    if (digits.length >= 4) {
      const digitCandidates = employees.filter(
        (e) => normalizeNip(e.nip || '').replace(/\D/g, '') === digits
      );
      if (digitCandidates.length > 0) {
        const picked = pickBestCandidate(digitCandidates, rawName);
        if (picked) return picked;
      }
    }
  }

  const normName = normalizeName(rawName);
  if (normName) {
    const byExact = nameIndex.get(normName);
    if (byExact && byExact.length > 0) {
      const nonPerm = byExact.find((e) => !isPermanentEmployee(e));
      return nonPerm || byExact[0];
    }
    // Fallback partial match if unambiguous
    const partials = employees.filter((e) => {
      const en = normalizeName(e.fullName || '');
      return en && (en.includes(normName) || normName.includes(en));
    });
    if (partials.length === 1) return partials[0];
    if (partials.length > 1) {
      const nonPerm = partials.filter((e) => !isPermanentEmployee(e));
      if (nonPerm.length === 1) return nonPerm[0];
    }
  }

  return null;
}

export async function parseSplMatrixExcelFile(
  file: File,
  targetMonth: string,
  employees: UserProfile[]
): Promise<SplMatrixParseResult> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array' });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new Error('File Excel tidak memiliki sheet yang dapat dibaca.');
  }

  const ws = workbook.Sheets[sheetName];
  const rawRows: any[][] = XLSX.utils.sheet_to_json(ws, {
    header: 1,
    defval: '',
    raw: true,
  });

  if (!rawRows || rawRows.length < 5) {
    throw new Error('Isi file Excel terlalu pendek atau tidak sesuai format Rekap SPL Matrix.');
  }

  const [yearNum, monthNum] = targetMonth.split('-').map(Number);
  const daysInMonth = new Date(yearNum, monthNum, 0).getDate();

  // 1. Cari baris header nomor tanggal (1, 2, 3, ..., 10+)
  let dateHeaderRowIdx = -1;
  const dayColMap = new Map<number, number>(); // dayNumber (1..31) -> colIdx

  for (let r = 0; r < Math.min(rawRows.length, 25); r++) {
    const row = rawRows[r] || [];
    const candidateMap = new Map<number, number>();
    for (let c = 0; c < row.length; c++) {
      const val = row[c];
      const num = typeof val === 'number' ? val : Number(String(val ?? '').trim());
      if (Number.isInteger(num) && num >= 1 && num <= 31 && !candidateMap.has(num)) {
        candidateMap.set(num, c);
      }
    }
    // Pastikan minimal ada deret 1..10 secara berurutan
    let consecutive = 0;
    for (let d = 1; d <= 10; d++) {
      if (candidateMap.has(d)) consecutive++;
    }
    if (consecutive === 10) {
      dateHeaderRowIdx = r;
      candidateMap.forEach((colIdx, dayNum) => {
        if (dayNum <= daysInMonth) dayColMap.set(dayNum, colIdx);
      });
      break;
    }
  }

  if (dateHeaderRowIdx === -1 || dayColMap.size < 10) {
    throw new Error(
      'Header tanggal (1 s/d 31) tidak ditemukan. Pastikan menggunakan file Ekspor Excel (.xlsx) atau Template resmi Rekap SPL Matrix.'
    );
  }

  // 2. Deteksi posisi kolom NAMA, NO ID, PENGALI dan metadata PERIODE
  let colName = 1;
  let colNip = 2;
  let colPengali = 4;
  let detectedPeriodText: string | undefined;

  for (let r = 0; r <= dateHeaderRowIdx; r++) {
    const row = rawRows[r] || [];
    for (let c = 0; c < row.length; c++) {
      const text = String(row[c] ?? '').trim().toUpperCase();
      if (!text) continue;
      if (text.startsWith('PERIODE')) {
        detectedPeriodText = text;
      }
      if (text === 'NAMA' || text === 'NAMA KARYAWAN') colName = c;
      if (text === 'NO ID' || text === 'NIP' || text === 'NO. ID' || text === 'ID') colNip = c;
      if (text === 'PENGALI' || text === 'MULTIPLIER') colPengali = c;
    }
  }

  // Index employees for O(1) multi-candidate lookup (menangani tabrakan NIP seperti FR07066 Rusli vs LA UNGA SAMSI)
  const nipIndex = new Map<string, UserProfile[]>();
  const nameIndex = new Map<string, UserProfile[]>();
  employees.forEach((e) => {
    const nn = normalizeNip(e.nip || '');
    if (nn) {
      const list = nipIndex.get(nn) || [];
      list.push(e);
      nipIndex.set(nn, list);
    }
    const nm = normalizeName(e.fullName || '');
    if (nm) {
      const list = nameIndex.get(nm) || [];
      list.push(e);
      nameIndex.set(nm, list);
    }
  });

  const warnings: SplMatrixParseWarning[] = [];
  const attendances: ParsedAttendanceItem[] = [];
  const overtimes: ParsedOvertimeItem[] = [];
  const summaryMap = new Map<string, ParsedEmployeeSummary>();

  // Cek periode bulan di header bila ada
  const expectedMonthName = new Date(yearNum, monthNum - 1, 1)
    .toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })
    .toUpperCase();
  if (detectedPeriodText && !detectedPeriodText.includes(expectedMonthName.split(' ')[0])) {
    warnings.push({
      type: 'period_mismatch',
      message: `Periode di file tertulis "${detectedPeriodText}", sedangkan bulan target yang dipilih adalah "${expectedMonthName}". Pastikan bulan target sudah sesuai sebelum menyimpan.`,
    });
  }

  // 3. Iterasi baris data karyawan (blok 7 baris per personil)
  let currentEmp: UserProfile | null = null;
  let currentUnmatchedLabel: string | null = null;
  let seenRow2Count = 0; // Membedakan baris '2' pertama (m2w) vs baris '2' kedua (m2r)
  const warnedUnmatched = new Set<string>();
  const warnedPermanent = new Set<string>();

  const ensureSummary = (emp: UserProfile, isPermanentBlocked: boolean): ParsedEmployeeSummary => {
    let s = summaryMap.get(emp.id);
    if (!s) {
      s = {
        userId: emp.id,
        nip: emp.nip || '-',
        fullName: emp.fullName || '-',
        group: getEmployeeCategoryGroup(emp),
        divisionName: emp.divisionName || (emp as any).division_name || '-',
        attendanceCount: 0,
        workDaysCount: 0,
        overtimeEntriesCount: 0,
        totalRealHours: 0,
        totalPaidHours: 0,
        estimatedPay: 0,
        isPermanentBlocked,
      };
      summaryMap.set(emp.id, s);
    }
    return s;
  };

  for (let r = dateHeaderRowIdx + 1; r < rawRows.length; r++) {
    const row = rawRows[r] || [];
    const firstCellUpper = String(row[0] ?? '').trim().toUpperCase();
    const rawName = String(row[colName] ?? '').trim();
    const rawNip = String(row[colNip] ?? '').trim();
    const rawPengali = String(row[colPengali] ?? '').trim();
    const pengaliUpper = rawPengali.toUpperCase();

    // Stop di GRAND TOTAL
    if (
      firstCellUpper.includes('GRAND TOTAL') ||
      rawName.toUpperCase().includes('GRAND TOTAL') ||
      pengaliUpper.includes('GRAND TOTAL')
    ) {
      break;
    }

    // Lewati baris subtotal karyawan ("TOTAL" / "TOTAL LEMBUR:")
    if (
      pengaliUpper === 'TOTAL' ||
      pengaliUpper.startsWith('TOTAL') ||
      rawName.toUpperCase().startsWith('TOTAL')
    ) {
      continue;
    }

    // Deteksi awal blok karyawan baru (ada NAMA atau NO ID terisi)
    if (rawName || rawNip) {
      const matched = matchEmployee(rawNip, rawName, employees, nipIndex, nameIndex);
      if (matched) {
        currentEmp = matched;
        currentUnmatchedLabel = null;
        seenRow2Count = 0;
      } else {
        currentEmp = null;
        const label = `${rawName || '(Tanpa Nama)'} (${rawNip || 'Tanpa NIP'})`;
        currentUnmatchedLabel = label;
        seenRow2Count = 0;
        if (!warnedUnmatched.has(label)) {
          warnedUnmatched.add(label);
          warnings.push({
            type: 'unmatched_employee',
            rowIndex: r + 1,
            message: `Baris ${r + 1}: Karyawan "${label}" tidak ditemukan di database HRM dan akan dilewati.`,
          });
        }
      }
    }

    if (!currentEmp) {
      if (currentUnmatchedLabel) continue;
      continue;
    }

    const isPermanent =
      isLeadershipSpecialFieldOfficer(currentEmp) ||
      getEmployeeCategoryGroup(currentEmp) === 'KARYAWAN TETAP';

    // Identifikasi jenis sub-baris berdasarkan kolom PENGALI
    const normPengali = pengaliUpper.replace(',', '.').replace(/X$/i, '').trim();

    let rowKind: 'attendance' | SplRowKey | null = null;
    if (normPengali === '' || normPengali === '-' || normPengali === 'ABSEN') {
      rowKind = 'attendance';
    } else if (normPengali === '1.5' || normPengali === '1.50') {
      rowKind = 'm15';
    } else if (normPengali.startsWith('2')) {
      if (
        normPengali.includes('LIBUR') ||
        normPengali.includes('RELIEF') ||
        normPengali.includes('OFF') ||
        seenRow2Count >= 1
      ) {
        rowKind = 'm2r';
      } else {
        rowKind = 'm2w';
      }
      seenRow2Count++;
    } else if (normPengali === '3' || normPengali === '3.0') {
      rowKind = 'm3';
    } else if (normPengali === '4' || normPengali === '4.0') {
      rowKind = 'm4';
    } else {
      continue;
    }

    const empSummary = ensureSummary(currentEmp, isPermanent);

    if (rowKind === 'attendance') {
      dayColMap.forEach((colIdx, dayNum) => {
        const cellVal = row[colIdx];
        const rawStr = String(cellVal ?? '').trim();
        if (!rawStr) return;

        const parsed = parseAttendanceCode(cellVal);
        if (!parsed) {
          warnings.push({
            type: 'invalid_cell',
            rowIndex: r + 1,
            message: `Baris ${r + 1} (${currentEmp!.fullName}, tgl ${dayNum}): kode presensi "${rawStr}" tidak dikenali (gunakan 1/0/CT/S/I/A).`,
          });
          return;
        }

        const dateStr = `${yearNum}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
        attendances.push({
          userId: currentEmp!.id,
          userName: currentEmp!.fullName,
          userNip: currentEmp!.nip || '-',
          attendanceDate: dateStr,
          code: parsed.code,
          status: parsed.status,
        });
        empSummary.attendanceCount++;
        if (parsed.status === 'hadir') empSummary.workDaysCount++;
      });
    } else {
      // Multiplier row (m15, m2w, m2r, m3, m4)
      const mult =
        rowKind === 'm15' ? 1.5 : rowKind === 'm3' ? 3.0 : rowKind === 'm4' ? 4.0 : 2.0;
      const isHolidayOrRelief = rowKind === 'm2r' || rowKind === 'm3' || rowKind === 'm4';
      const defaultDesc =
        rowKind === 'm15'
          ? 'Kelebihan Jam Shift Reguler (Jam ke-1)'
          : rowKind === 'm2w'
          ? 'Kelebihan Jam Shift Reguler (Jam ke-2 dst)'
          : rowKind === 'm2r'
          ? 'Tugas Pengganti Pos Resmi / Relief'
          : rowKind === 'm3'
          ? 'Lembur Hari Libur Resmi Jam Ke-8'
          : 'Lembur Hari Libur Resmi Jam Ke-9+';

      const hourlyRate = getEmployeeHourlyRate(currentEmp);

      dayColMap.forEach((colIdx, dayNum) => {
        const hours = parseNumericCell(row[colIdx]);
        if (hours <= 0) return;

        if (isPermanent) {
          if (!warnedPermanent.has(currentEmp!.id)) {
            warnedPermanent.add(currentEmp!.id);
            warnings.push({
              type: 'permanent_blocked',
              rowIndex: r + 1,
              message: `Karyawan Tetap "${currentEmp!.fullName}" (${currentEmp!.nip}) dilarang menerima lembur sesuai kebijakan PT FRP — seluruh jam lemburnya otomatis diblokir.`,
            });
          }
          return;
        }

        const dateStr = `${yearNum}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
        // Angka pada sel baris pengali Matriks SPL (1.5 / 2 / 2 relief / 3 / 4) sudah merupakan jam netto per tier pengali
        const effectiveHours = hours;
        const paidHours = Number((effectiveHours * mult).toFixed(2));
        const estimatedPay = Math.round(paidHours * hourlyRate);

        overtimes.push({
          userId: currentEmp!.id,
          userName: currentEmp!.fullName,
          userNip: currentEmp!.nip || '-',
          date: dateStr,
          rowKey: rowKind,
          rateMultiplier: mult,
          durationHours: hours,
          effectiveHours,
          paidHours,
          estimatedPay,
          isWeekendHoliday: isHolidayOrRelief,
          taskDescription: defaultDesc,
        });

        empSummary.overtimeEntriesCount++;
        empSummary.totalRealHours = Number((empSummary.totalRealHours + hours).toFixed(2));
        empSummary.totalPaidHours = Number((empSummary.totalPaidHours + paidHours).toFixed(2));
        empSummary.estimatedPay += estimatedPay;
      });
    }
  }

  const employeeSummaries = Array.from(summaryMap.values()).filter(
    (s) => s.attendanceCount > 0 || s.overtimeEntriesCount > 0 || s.isPermanentBlocked
  );

  const totals = employeeSummaries.reduce(
    (acc, s) => {
      acc.matchedEmployees++;
      acc.attendanceCells += s.attendanceCount;
      acc.overtimeCells += s.overtimeEntriesCount;
      acc.totalRealHours = Number((acc.totalRealHours + s.totalRealHours).toFixed(2));
      acc.totalPaidHours = Number((acc.totalPaidHours + s.totalPaidHours).toFixed(2));
      acc.totalEstimatedPay += s.estimatedPay;
      return acc;
    },
    {
      matchedEmployees: 0,
      attendanceCells: 0,
      overtimeCells: 0,
      totalRealHours: 0,
      totalPaidHours: 0,
      totalEstimatedPay: 0,
    }
  );

  return {
    fileName: file.name,
    sheetName,
    detectedPeriodText,
    targetMonth,
    attendances,
    overtimes,
    employeeSummaries,
    warnings,
    totals,
  };
}

/**
 * Menghasilkan file Template Excel (.xlsx) resmi yang siap diisi & diimpor kembali
 * sesuai struktur 7 baris per karyawan pada Rekap SPL Multiplier Matrix.
 */
export function downloadSplMatrixTemplateExcel(params: {
  employees: UserProfile[];
  selectedGroup: 'SHIPMENT' | 'RUMAH TANGGA' | 'ALL';
  selectedMonth: string;
  orgMeta: { dept: string; unit: string; seksi: string };
}) {
  const { employees, selectedGroup, selectedMonth, orgMeta } = params;
  const [yearNum, monthNum] = selectedMonth.split('-').map(Number);
  const daysInMonth = new Date(yearNum, monthNum, 0).getDate();
  const monthLabel = new Date(yearNum, monthNum - 1, 1)
    .toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })
    .toUpperCase();
  const dayNames = ['MG', 'SN', 'SL', 'RB', 'KM', 'JM', 'SB'];

  const daysMeta = Array.from({ length: daysInMonth }, (_, idx) => {
    const d = idx + 1;
    const dt = new Date(yearNum, monthNum - 1, d);
    const dow = dt.getDay();
    return { dayNumber: d, dayAbbr: dayNames[dow], isWeekend: dow === 0 || dow === 6 };
  });

  const allSheet: any[][] = [
    ['REKAP SURAT PERINTAH LEMBUR (SPL) - TEMPLATE IMPOR'],
    [`DEPARTEMEN : ${orgMeta.dept}`],
    [`UNIT KERJA : ${orgMeta.unit}`],
    [`SEKSI : ${orgMeta.seksi}`],
    [`PERIODE : ${monthLabel}`],
    ['PETUNJUK: Isi baris "-" dengan kode 1 (Hadir), 0 (Off), CT (Cuti), S (Sakit), I (Izin), A (Alfa). Isi baris 1.5 / 2 / 2 / 3 / 4 dengan angka jam lembur real. Jangan ubah kolom NO ID.'],
    [
      'NO',
      'NAMA',
      'NO ID',
      'POLA SHIFT',
      'PENGALI',
      ...Array(daysInMonth).fill(monthLabel.split(' ')[0]),
      'TOTAL HARI KERJA & LEMBUR REAL (Jam)',
      'JUMLAH LEMBUR YG DIBAYAR (Jam)',
    ],
    ['', '', '', '', '', ...daysMeta.map((d) => d.dayAbbr), '', ''],
    ['', '', '', '', '', ...daysMeta.map((d) => d.dayNumber), '', ''],
  ];

  employees.forEach((emp, idx) => {
    const nipDisplay = emp.nip
      ? emp.nip.includes('.')
        ? emp.nip
        : emp.nip.replace(/(FR)(07)(\d+)/, '$1.$2.$3')
      : `FR.07.${String(idx + 34).padStart(3, '0')}`;

    // Baris 1: Presensi (kosongkan agar user isi, atau biarkan kosong untuk tidak menimpa)
    allSheet.push([
      idx + 1,
      (emp.fullName || '').toUpperCase(),
      nipDisplay,
      'SIFT 213',
      '-',
      ...Array(daysInMonth).fill(''),
      '',
      '',
    ]);
    // Baris 2-6: Pengali
    allSheet.push(['', '', '', '', '1.5', ...Array(daysInMonth).fill(''), '', '']);
    allSheet.push(['', '', '', '', '2', ...Array(daysInMonth).fill(''), '', '']);
    allSheet.push(['', '', '', '', '2', ...Array(daysInMonth).fill(''), '', '']);
    allSheet.push(['', '', '', '', '3', ...Array(daysInMonth).fill(''), '', '']);
    allSheet.push(['', '', '', '', '4', ...Array(daysInMonth).fill(''), '', '']);
    // Baris 7: Subtotal
    allSheet.push(['', '', '', '', 'TOTAL', ...Array(daysInMonth).fill('-'), '', '']);
  });

  allSheet.push(['GRAND TOTAL', '', '', '', '', ...Array(daysInMonth).fill(''), '', '']);

  const ws = XLSX.utils.aoa_to_sheet(allSheet);
  ws['!cols'] = [
    { wch: 5 },
    { wch: 26 },
    { wch: 13 },
    { wch: 11 },
    { wch: 9 },
    ...Array(daysInMonth).fill({ wch: 4.5 }),
    { wch: 16 },
    { wch: 16 },
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, `Template_SPL_${selectedGroup}`);
  XLSX.writeFile(wb, `Template_Impor_SPL_${selectedGroup}_${selectedMonth}.xlsx`);
}
