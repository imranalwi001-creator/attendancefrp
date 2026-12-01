import React, { useState, useMemo, useRef } from 'react';
import { UserProfile, AttendanceRecord, OvertimeRecord, LeaveRequest, EmployeeCategoryGroup, getEmployeeCategoryGroup, isLeadershipSpecialFieldOfficer } from '@/types/hrm';
import { hrmService } from '@/services/hrmService';
import { api } from '@/services/apiClient';
import {
  STANDARD_BASE_SALARY,
  KARYAWAN_TETAP_DAILY_RATE,
  DEFAULT_ABSENCE_DEDUCTION_RATE,
  countWeekdaysInMonth,
} from '@/lib/frpPayrollCalculations';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Printer, Download, FileSpreadsheet, X, Users, Calendar, Info, RotateCw, Search, Layers, Clock, Wallet, ShieldCheck } from 'lucide-react';
import defaultLogo from '@/assets/logo.png';
import * as XLSX from 'xlsx';

export type TimeSheetGroupOption = 'SHIPMENT' | 'RUMAH TANGGA' | 'KARYAWAN TETAP' | 'ALL';

export interface HrmTimeSheetPdfModalProps {
  open: boolean;
  onClose: () => void;
  employees: UserProfile[];
  attendances: AttendanceRecord[];
  overtimes: OvertimeRecord[];
  leaves: LeaveRequest[];
  initialMonth?: string;
  initialGroup?: TimeSheetGroupOption;
  embedded?: boolean;
  onMonthChange?: (month: string) => void;
}

export const HrmTimeSheetPdfModal: React.FC<HrmTimeSheetPdfModalProps> = ({
  open,
  onClose,
  employees,
  attendances,
  overtimes,
  leaves,
  initialMonth = new Date().toISOString().slice(0, 7),
  initialGroup = 'SHIPMENT',
  embedded = false,
  onMonthChange,
}) => {
  const [selectedMonth, setSelectedMonth] = useState<string>(initialMonth);
  const [selectedGroup, setSelectedGroup] = useState<TimeSheetGroupOption>(initialGroup);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [rowFilter, setRowFilter] = useState<'ALL' | 'OT_ONLY' | 'ABSENCE_ONLY'>('ALL');
  const printAreaRef = useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (open) {
      if (initialGroup) setSelectedGroup(initialGroup);
      if (initialMonth) setSelectedMonth(initialMonth);
    }
  }, [open, initialGroup, initialMonth]);

  // Local Reactive States for Live PostgreSQL Synchronization
  const [activeEmployees, setActiveEmployees] = useState<UserProfile[]>(employees || []);
  const [activeAttendances, setActiveAttendances] = useState<AttendanceRecord[]>(attendances || []);
  const [activeOvertimes, setActiveOvertimes] = useState<OvertimeRecord[]>(overtimes || []);
  const [activeLeaves, setActiveLeaves] = useState<LeaveRequest[]>(leaves || []);
  const [activeSchedules, setActiveSchedules] = useState<any[]>([]);
  const [activeSalaryProfiles, setActiveSalaryProfiles] = useState<any[]>([]);
  const [lastSyncedAt, setLastSyncedAt] = useState<string>('');
  const [isFetchingData, setIsFetchingData] = useState<boolean>(false);

  React.useEffect(() => {
    if (employees && employees.length > 0) setActiveEmployees(employees);
  }, [employees]);
  React.useEffect(() => {
    if (attendances && attendances.length > 0) setActiveAttendances(attendances);
  }, [attendances]);
  React.useEffect(() => {
    if (overtimes && overtimes.length > 0) setActiveOvertimes(overtimes);
  }, [overtimes]);
  React.useEffect(() => {
    if (leaves && leaves.length > 0) setActiveLeaves(leaves);
  }, [leaves]);

  const fetchLatestTimeSheetData = React.useCallback(async (targetMonth: string) => {
    setIsFetchingData(true);
    const ts = Date.now();
    try {
      const [uJson, aJson, oJson, lJson, sJson, spJson] = await Promise.all([
        api.get<{ success: boolean; data: any[] }>(`/users?_t=${ts}`).catch(() => null),
        api.get<{ success: boolean; data: any[] }>(`/attendances?month=${targetMonth}&_t=${ts}`).catch(() => null),
        api.get<{ success: boolean; data: any[] }>(`/overtime?month=${targetMonth}&_t=${ts}`).catch(() => null),
        api.get<{ success: boolean; data: any[] }>(`/leaves?_t=${ts}`).catch(() => null),
        api.get<{ success: boolean; data: any[] }>(`/employee-schedules?month=${targetMonth}&_t=${ts}`).catch(() => null),
        api.get<{ success: boolean; data: any[] }>(`/payroll/profiles?_t=${ts}`).catch(() => null),
      ]);
      if (uJson?.success && Array.isArray(uJson.data) && uJson.data.length > 0) {
        const mappedUsers: UserProfile[] = uJson.data
          .filter((u: any) => u.is_active !== false && u.isActive !== false && (u.role_name || u.roleName) !== 'superadmin')
          .map((u: any) => ({
            ...u,
            id: u.id,
            nip: u.nip || '',
            fullName: u.full_name || u.fullName || u.name || '',
            email: u.email || '',
            divisionId: u.division_id || u.divisionId || '',
            divisionName: u.division_name || u.divisionName || u.division || '',
            divisionCode: u.division_code || u.divisionCode || '',
            jobTitle: u.job_title || u.jobTitle || u.position || '',
            operationalGroup: u.operational_group || u.operationalGroup || '',
            isActive: true,
          }));
        setActiveEmployees(mappedUsers);
      }
      if (aJson?.success && Array.isArray(aJson.data)) {
        setActiveAttendances(aJson.data);
      }
      if (oJson?.success && Array.isArray(oJson.data)) {
        setActiveOvertimes(oJson.data);
      }
      if (lJson?.success && Array.isArray(lJson.data)) {
        setActiveLeaves(lJson.data);
      }
      if (sJson?.success && Array.isArray(sJson.data)) {
        setActiveSchedules(sJson.data);
      }
      if (spJson?.success && Array.isArray(spJson.data)) {
        setActiveSalaryProfiles(spJson.data);
      }
      setLastSyncedAt(
        new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      );
    } catch (err) {
      console.warn('[TimeSheet Sync Warn]:', err);
    } finally {
      setIsFetchingData(false);
    }
  }, []);

  React.useEffect(() => {
    if (open) {
      fetchLatestTimeSheetData(selectedMonth);
    }
  }, [open, selectedMonth, fetchLatestTimeSheetData]);

  React.useEffect(() => {
    const handleSyncEvent = () => {
      if (open) {
        fetchLatestTimeSheetData(selectedMonth);
      }
    };
    window.addEventListener('hrm_overtime_updated', handleSyncEvent);
    window.addEventListener('hrm_attendance_updated', handleSyncEvent);
    window.addEventListener('hrm_payroll_updated', handleSyncEvent);
    window.addEventListener('hrm_data_updated', handleSyncEvent);
    return () => {
      window.removeEventListener('hrm_overtime_updated', handleSyncEvent);
      window.removeEventListener('hrm_attendance_updated', handleSyncEvent);
      window.removeEventListener('hrm_payroll_updated', handleSyncEvent);
      window.removeEventListener('hrm_data_updated', handleSyncEvent);
    };
  }, [open, selectedMonth, fetchLatestTimeSheetData]);

  // Month Math
  const [yearNum, monthNum] = useMemo(() => {
    const parts = selectedMonth.split('-').map(Number);
    return [parts[0] || new Date().getFullYear(), parts[1] || new Date().getMonth() + 1];
  }, [selectedMonth]);

  const monthLabel = useMemo(() => {
    return new Date(yearNum, monthNum - 1, 1).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' }).toUpperCase();
  }, [yearNum, monthNum]);

  const daysInMonth = useMemo(() => {
    return new Date(yearNum, monthNum, 0).getDate();
  }, [yearNum, monthNum]);

  // Days metadata (1..daysInMonth)
  const daysMeta = useMemo(() => {
    const dayNames = ['MG', 'SN', 'SL', 'RB', 'KM', 'JM', 'SB'];
    const res = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const dt = new Date(yearNum, monthNum - 1, d);
      const dayOfWeek = dt.getDay(); // 0 = MG, 1 = SN...
      res.push({
        dayNumber: d,
        dayAbbr: dayNames[dayOfWeek],
        isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
        dateStr: `${yearNum}-${String(monthNum).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      });
    }
    return res;
  }, [yearNum, monthNum, daysInMonth]);

  // Departemen / Unit Metadata by selectedGroup
  const getOrgMetaForGroup = (grp: TimeSheetGroupOption) => {
    if (grp === 'RUMAH TANGGA') {
      return {
        title: 'TIME SHEET TENAGA ALIH DAYA PT. FAWWAZ RESKI PERWIRA',
        dept: 'Dept. of General Affairs & Household',
        unit: 'Unit Wisma Biring Ere & Kantor Pusat Semen Tonasa',
        seksi: 'Seksi Pengelola Rumah Tangga & Wisma',
        budgetCap: 4000000,
      };
    }
    if (grp === 'KARYAWAN TETAP') {
      return {
        title: 'REKAPITULASI TIME SHEET KARYAWAN TETAP PT. FAWWAZ RESKI PERWIRA',
        dept: 'Direktorat Operasional & Pengawasan Lapangan',
        unit: 'Unit Petugas Khusus Pimpinan (Non-Lembur)',
        seksi: 'Pengawasan Pos & Administrasi PT. FRP',
        budgetCap: 0,
      };
    }
    if (grp === 'ALL') {
      return {
        title: 'TIME SHEET REKAPITULASI SELURUH KELOMPOK PT. FAWWAZ RESKI PERWIRA',
        dept: 'Seluruh Kelompok Resmi (Shipment, Rumah Tangga & Karyawan Tetap)',
        unit: 'Operasional Lapangan, Wisma Biring Ere & Petugas Khusus Pimpinan',
        seksi: 'Konsolidasi Bulanan PT. FAWWAZ RESKI PERWIRA',
        budgetCap: 69000000,
      };
    }
    return {
      title: 'TIME SHEET TENAGA ALIH DAYA PT. FAWWAZ RESKI PERWIRA',
      dept: 'Dept. of Distribution Management',
      unit: 'Unit of Outbond Inventory I & IV',
      seksi: 'Sec. of Shipment Management 2',
      budgetCap: 65000000,
    };
  };

  const orgMeta = useMemo(() => getOrgMetaForGroup(selectedGroup), [selectedGroup]);

  // Dynamic counts per official FRP group (from live PostgreSQL activeEmployees)
  const groupCounts = useMemo(() => {
    let shipment = 0;
    let rumahTangga = 0;
    let karyawanTetap = 0;
    for (const emp of activeEmployees) {
      const nipClean = (emp.nip || '').replace(/[\s.]/g, '').toUpperCase();
      const grp = getEmployeeCategoryGroup(emp);
      if (grp === 'KARYAWAN TETAP') karyawanTetap++;
      else if (nipClean.startsWith('FR') && grp === 'SHIPMENT') shipment++;
      else if (nipClean.startsWith('FR') && grp === 'RUMAH TANGGA') rumahTangga++;
    }
    return { shipment, rumahTangga, karyawanTetap, total: shipment + rumahTangga + karyawanTetap };
  }, [activeEmployees]);

  const filterEmployeesByGroup = React.useCallback((grpTarget: TimeSheetGroupOption) => {
    return activeEmployees
      .filter((emp) => {
        const nipClean = (emp.nip || '').replace(/[\s.]/g, '').toUpperCase();
        const grp = getEmployeeCategoryGroup(emp);
        if (grpTarget === 'KARYAWAN TETAP') return grp === 'KARYAWAN TETAP';
        if (grpTarget === 'SHIPMENT') return nipClean.startsWith('FR') && grp === 'SHIPMENT';
        if (grpTarget === 'RUMAH TANGGA') return nipClean.startsWith('FR') && grp === 'RUMAH TANGGA';
        return grp === 'KARYAWAN TETAP' || (nipClean.startsWith('FR') && (grp === 'SHIPMENT' || grp === 'RUMAH TANGGA'));
      })
      .sort((a, b) => {
        const grpOrder = (u: UserProfile) => {
          const g = getEmployeeCategoryGroup(u);
          if (g === 'SHIPMENT') return 1;
          if (g === 'RUMAH TANGGA') return 2;
          return 3;
        };
        const go = grpOrder(a) - grpOrder(b);
        if (grpTarget === 'ALL' && go !== 0) return go;
        const aNum = parseInt((a.nip || '').replace(/\D/g, ''), 10) || 0;
        const bNum = parseInt((b.nip || '').replace(/\D/g, ''), 10) || 0;
        return aNum - bNum;
      });
  }, [activeEmployees]);

  // Semua 3 Kelompok Resmi sekaligus (instant tab switching + 1-click 3-sheet Excel export)
  const allOfficialEmployees = useMemo(() => filterEmployeesByGroup('ALL'), [filterEmployeesByGroup]);

  // Lookup Profil Gaji langsung dari PostgreSQL (activeSalaryProfiles) dengan fallback local cache
  const getLiveSalaryProfile = React.useCallback(
    (emp: UserProfile) => {
      const empId = String(emp.id || '');
      const empNip = (emp.nip || '').replace(/[\s.]/g, '').toUpperCase();
      const dbProfile = activeSalaryProfiles.find((p: any) => {
        const pId = String(p.user_id || p.userId || '');
        const pNip = String(p.user_nip || p.userNip || '').replace(/[\s.]/g, '').toUpperCase();
        return (empId && pId === empId) || (empNip && pNip && pNip === empNip);
      });
      if (dbProfile) return dbProfile;
      return hrmService.getSalaryProfile(emp.id);
    },
    [activeSalaryProfiles]
  );

  // Tarif Lembur per Karyawan sinkron 100% dengan PostgreSQL /admin/payroll (hrm_payroll_salary_profiles: Math.round(baseSalary / 173))
  const getEmpHourlyRate = (emp: UserProfile): number => {
    const sp: any = getLiveSalaryProfile(emp);
    const rawRate = Number((emp as any)?.hourly_overtime_rate || (emp as any)?.hourlyOvertimeRate || sp?.overtime_rate_override || sp?.overtimeRateOverride || 0);
    if (rawRate > 0) return Math.round(rawRate);
    const baseSalary = Number(sp?.base_salary || sp?.baseSalary || (emp as any)?.base_salary || (emp as any)?.baseSalary || STANDARD_BASE_SALARY);
    return Math.round(baseSalary / 173);
  };

  // Process rows for all 3 official groups once
  const allTimeSheetRows = useMemo(() => {
    return allOfficialEmployees.map((emp, idx) => {
      const empNipNorm = (emp.nip || '').replace(/[\s.]/g, '').toUpperCase();
      const empIdStr = (emp.id || '').toString();
      const empNameNorm = (emp.fullName || (emp as any).name || '').toLowerCase().trim();
      const nipDisplay = emp.nip ? (emp.nip.includes('.') ? emp.nip : emp.nip.replace(/(FR)(07)(\d+)/, '$1.$2.$3')) : `FR.07.${String(idx + 34).padStart(3, '0')}`;

      // Strict user_id matching first (mencegah tabrakan NIP seperti FR.07.066 LA UNGA SAMSI vs FR07066 Shipment!)
      const matchesEmployeeStrict = (recUserId: string, recNipNorm: string, recName?: string) => {
        if (recUserId && empIdStr) {
          return recUserId === empIdStr;
        }
        if (empNipNorm && recNipNorm && empNipNorm === recNipNorm) return true;
        if (recName && empNameNorm && (empNameNorm === recName || (empNameNorm.includes('honnes') && recName.includes('honnes')))) return true;
        return false;
      };

      // 1. Attendances in selectedMonth (Strict user_id match, fallback NIP hanya jika user_id kosong)
      const empAtts = activeAttendances.filter((a) => {
        const aNipNorm = ((a as any).user_nip || (a as any).userNip || (a as any).nip || '').replace(/[\s.]/g, '').toUpperCase();
        const aUserId = ((a as any).user_id || (a as any).userId || '').toString();
        const aName = ((a as any).userName || (a as any).user_name || '').toLowerCase().trim();
        const aDateStr = ((a as any).attendanceDateStr || (a as any).attendance_date_str || (a as any).attendance_date || (a as any).attendanceDate || (a as any).date || '').toString().slice(0, 10);
        const inMonth = aDateStr.startsWith(selectedMonth);
        return inMonth && matchesEmployeeStrict(aUserId, aNipNorm, aName);
      });

      // 2. Approved leaves (Strict user_id match)
      const empLeaves = activeLeaves.filter((l) => {
        const lNipNorm = ((l as any).user_nip || (l as any).userNip || (l as any).nip || '').replace(/[\s.]/g, '').toUpperCase();
        const lUserId = ((l as any).user_id || (l as any).userId || '').toString();
        const lName = ((l as any).userName || (l as any).user_name || (l as any).full_name || '').toLowerCase().trim();
        const isApp = (l.status || '').toLowerCase() === 'approved';
        return isApp && matchesEmployeeStrict(lUserId, lNipNorm, lName);
      });

      // 3. Employee shift schedules (Roster Database — Strict user_id match)
      const empSchedules = activeSchedules.filter((s) => {
        const sNip = ((s as any).userNip || (s as any).user_nip || (s as any).nip || '').replace(/[\s.]/g, '').toUpperCase();
        const sUserId = ((s as any).userId || (s as any).user_id || '').toString();
        return matchesEmployeeStrict(sUserId, sNip);
      });

      const isSpecialPermanent = isLeadershipSpecialFieldOfficer(emp) || getEmployeeCategoryGroup(emp) === 'KARYAWAN TETAP';

      // Divisi Makassar (Matching Paotere, Matching PP Makassar, Wisma Makassar) BELUM terdaftar presensi -> TIDAK BOLEH dianggap Alpa (A)
      const empDivLower = String(emp.divisionName || (emp as any).division || '').toLowerCase();
      const empDivCode = String((emp as any).divisionCode || (emp as any).division_code || '').toUpperCase().trim();
      const isMakassarUnregistered =
        !isSpecialPermanent &&
        (empDivLower.includes('makassar') ||
          empDivLower.includes('paotere') ||
          empDivCode === 'MP' ||
          empDivCode === 'MPPMKSR' ||
          empDivCode === 'WSM');

      // 4. Approved overtimes (0 untuk 3 Karyawan Tetap Pimpinan — Strict user_id match)
      const empOts = isSpecialPermanent ? [] : activeOvertimes.filter((o) => {
        const oNipNorm = ((o as any).user_nip || (o as any).userNip || (o as any).nip || '').replace(/[\s.]/g, '').toUpperCase();
        const oUserId = ((o as any).user_id || (o as any).userId || '').toString();
        const oDateStr = ((o as any).date_str || (o as any).date || '').toString().slice(0, 10);
        const inMonth = oDateStr.startsWith(selectedMonth);
        const isApp = (o.status || '').toLowerCase() === 'approved' || Boolean((o as any).assignedByAdmin || (o as any).isManualAdmin);
        return inMonth && isApp && matchesEmployeeStrict(oUserId, oNipNorm);
      });

      // Daily cells: 1..daysInMonth
      const dailyCells: string[] = [];
      let totalHadir = 0;
      let totalLateMinutes = 0;
      let billableLateMinutes = 0;
      let countA = 0;
      let countS = 0;
      let countI = 0;
      let countCT = 0;
      const todayYmd = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

      daysMeta.forEach((d) => {
        // 0. Untuk 3 Karyawan Tetap (Senin–Jumat), Sabtu & Minggu selalu libur akhir pekan ('0')
        if (isSpecialPermanent && d.isWeekend) {
          dailyCells.push('0');
          return;
        }

        // A. Check leave
        const leaveOnDay = empLeaves.find((l) => {
          const s = ((l as any).start_date || (l as any).startDate || '').toString().slice(0, 10);
          const e = ((l as any).end_date || (l as any).endDate || '').toString().slice(0, 10);
          return s <= d.dateStr && e >= d.dateStr;
        });
        if (leaveOnDay) {
          const type = ((leaveOnDay as any).leave_type || (leaveOnDay as any).leaveType || '').toLowerCase();
          if (type.includes('sakit') || type.includes('sick')) {
            dailyCells.push('SK');
            countS++;
            return;
          } else if (type.includes('izin') || type.includes('permission')) {
            dailyCells.push('I');
            countI++;
            return;
          } else {
            dailyCells.push('CT');
            countCT++;
            return;
          }
        }

        // B. Cek Jadwal Roster Resmi (Roster OFF = 0, BUKAN A!)
        const sched = empSchedules.find((s) => {
          const dt = (s.scheduleDate || s.schedule_date || s.date || '').slice(0, 10);
          return dt === d.dateStr;
        });
        const isSchedOff = Boolean(
          sched && (sched.isOff || sched.is_off || sched.shiftCode === 'OFF' || sched.shift_code === 'OFF')
        );

        // C. Check attendance record in DB
        const attOnDay = empAtts.find((a) => {
          const dt = ((a as any).attendanceDateStr || (a as any).attendance_date_str || (a as any).attendance_date || (a as any).attendanceDate || (a as any).date || '').toString().slice(0, 10);
          return dt === d.dateStr;
        });

        // D. Check overtime on day
        const otOnDay = empOts.find((o) => {
          const dt = ((o as any).date_str || (o as any).date || '').toString().slice(0, 10);
          return dt === d.dateStr;
        });

        if (attOnDay) {
          const st = (attOnDay.status || '').toLowerCase().trim();
          if (st === 'cuti' || st.includes('cuti')) {
            dailyCells.push('CT');
            countCT++;
            return;
          } else if (st === 'sakit' || st.includes('sakit')) {
            dailyCells.push('SK');
            countS++;
            return;
          } else if (st === 'izin' || st.includes('izin')) {
            dailyCells.push('I');
            countI++;
            return;
          } else if (st === 'mangkir' || st === 'alpa' || st === 'alfa') {
            if (isMakassarUnregistered) {
              dailyCells.push('-');
            } else {
              dailyCells.push('A');
              countA++;
            }
            return;
          } else if (isSchedOff || st === 'off' || st === 'libur') {
            dailyCells.push('0');
            return;
          } else if (st === 'hadir' || st === 'terlambat' || st === 'present' || (attOnDay as any).clock_in || (attOnDay as any).clockIn) {
            if (isSchedOff) {
              dailyCells.push('0');
            } else {
              dailyCells.push('1');
              totalHadir++;
              // Total keterlambatan (menit) sinkron real-time dari database untuk SEMUA 3 kelompok (Shipment, Rumah Tangga, Karyawan Tetap)
              const lm = Number((attOnDay as any).late_minutes ?? (attOnDay as any).lateMinutes ?? 0);
              if (lm > 0) {
                totalLateMinutes += lm;
                // Potongan keterlambatan (Rp 1.000/menit) HANYA berlaku untuk 3 Karyawan Tetap (Aslam, Takdir, Samsi) mulai 3 Okt 2026
                if (isSpecialPermanent && d.dateStr >= '2026-10-03') {
                  billableLateMinutes += lm;
                }
              }
            }
            return;
          } else {
            // Status lain (e.g. 'belum absen'): jika belum masuk di hari kerja tetap '0'
            dailyCells.push('0');
            return;
          }
        }

        // E. Jika jadwal di Roster adalah OFF: 100% adalah '0', BUKAN 'A'
        if (isSchedOff) {
          dailyCells.push('0');
          return;
        }

        // F. Fallback: Divisi Makassar belum terdaftar presensi -> JANGAN dianggap Alpa ('-')
        if (isMakassarUnregistered) {
          dailyCells.push(d.isWeekend ? '0' : '-');
          return;
        }

        // G. Fallback: Oktober 2026 (Pra-PWA) vs November 2026+ (Real-Time PWA)
        const isOctober2026 = selectedMonth === '2026-10';
        if (isOctober2026) {
          if (d.isWeekend && !sched) {
            dailyCells.push('0');
          } else {
            dailyCells.push('1');
            totalHadir++;
          }
        } else if (d.isWeekend) {
          dailyCells.push('0');
        } else if (d.dateStr < todayYmd) {
          if (sched && !sched.isOff) {
            dailyCells.push('A');
            countA++;
          } else if (!sched) {
            if (otOnDay) {
              dailyCells.push('0');
            } else {
              dailyCells.push('A');
              countA++;
            }
          } else {
            dailyCells.push('0');
          }
        } else {
          // Tanggal hari ini (jika belum absen) atau tanggal mendatang (seperti 14 dan seterusnya yang belum dimulai)
          // Sesuai aturan pimpinan: Hari mendatang atau hari ini yang belum clock-in tetap '0'.
          // Hanya berubah menjadi '1' jika sudah masuk di hari kerja (status hadir/terlambat/clock_in di atas).
          dailyCells.push('0');
        }
      });

      // Overtime Real & Overtime Paid Sesuai Aturan Baku PT FRP
      let realHours = 0;
      let paidHours = 0;

      const empDiv = ((emp.divisionName || (emp as any).division_name || (emp as any).seksi || emp.jobTitle || '')).toLowerCase();
      const empName = ((emp.fullName || (emp as any).full_name || (emp as any).name || '')).toLowerCase();
      const empNip = ((emp.nip || '')).toUpperCase();
      const isTimbanganOrSegel = empDiv.includes('timbangan') || empDiv.includes('segel');
      const isMatchingOrIchtiar = empDiv.includes('matching') || empName.includes('ichtiar') || empName.includes('icthiar') || empNip.includes('7044') || empNip.includes('7047');
      const isRumahTangga = getEmployeeCategoryGroup(emp) === 'RUMAH TANGGA' || empDiv.includes('wisma') || empDiv.includes('rumah tangga');

      empOts.forEach((o) => {
        const rawDur = parseFloat((o as any).duration_hours || (o as any).durationHours || (o as any).approved_hours || (o as any).approvedHours || 0);
        const desc = ((o as any).task_description || (o as any).taskDescription || '').toLowerCase();
        const notes = ((o as any).approval_notes || (o as any).approvalNotes || '').toLowerCase();
        const tagInfo = `${desc} ${notes}`;
        const oDateStr = ((o as any).date_str || (o as any).date || '').toString().slice(0, 10);
        const schedOnDay = empSchedules.find((s) => (s.scheduleDate || s.schedule_date || '').slice(0, 10) === oDateStr);
        const isSchedOff = Boolean(schedOnDay && (schedOnDay.isOff || schedOnDay.is_off || schedOnDay.shiftCode === 'OFF' || schedOnDay.shift_code === 'OFF'));
        const hasActiveWorkShift = Boolean(schedOnDay && !isSchedOff);
        const isDayOff = hasActiveWorkShift
          ? false
          : Boolean(
              isSchedOff ||
              (o as any).is_weekend_holiday ||
              (o as any).isWeekendHoliday ||
              desc.includes('[off]') ||
              desc.includes('libur roster') ||
              desc.includes('hari libur')
            );

        const explicitMult = Number((o as any).rate_multiplier || (o as any).rateMultiplier);

        let effectiveHours = rawDur;
        let empPaid = 0;

        // Prioritas 1: Tag sub-baris eksplisit dari Lampiran II (SPL Multiplier Matrix / Impor Excel)
        // Menjamin Lampiran I 100% identik dengan Lampiran II (tanpa potongan/dekomposisi ulang).
        if (tagInfo.includes('[m15]') || explicitMult === 1.5) {
          effectiveHours = rawDur;
          empPaid = rawDur * 1.5;
          realHours += rawDur;
        } else if (tagInfo.includes('[m3]') || explicitMult === 3.0) {
          effectiveHours = rawDur;
          empPaid = rawDur * 3.0;
          realHours += rawDur;
        } else if (tagInfo.includes('[m4]') || explicitMult === 4.0) {
          effectiveHours = rawDur;
          empPaid = rawDur * 4.0;
          realHours += rawDur;
        } else if (tagInfo.includes('[m2w]') || tagInfo.includes('[m2r]')) {
          effectiveHours = rawDur;
          empPaid = rawDur * 2.0;
          realHours += rawDur;
        } else if (isRumahTangga) {
          // ── 0. RUMAH TANGGA (Wisma Biring Ere & Wisma Makassar — FR07001–FR07033) ──
          // Jam lembur sudah netto (dipotong istirahat) dan langsung pengali 2.0x tanpa pengali 1.5x
          effectiveHours = rawDur;
          empPaid = rawDur * 2.0;
          realHours += rawDur;
        } else if (explicitMult === 2.0 && !isDayOff && (desc.includes('[m2w]') || desc.includes('kelebihan'))) {
          // Khusus sub-row m2w (jam ke-2 dst hari kerja)
          effectiveHours = rawDur;
          empPaid = rawDur * 2.0;
          realHours += rawDur;
        } else if (explicitMult === 2.0 && isDayOff) {
          // Khusus lembur di Hari OFF murni
          if (isMatchingOrIchtiar) {
            const breakDed = rawDur > 1 ? 1 : 0;
            effectiveHours = Math.max(0, rawDur - breakDed);
          } else {
            effectiveHours = rawDur;
          }
          empPaid = effectiveHours * 2.0;
          realHours += rawDur;
        } else if (isMatchingOrIchtiar) {
          // ── 1. MATCHING & ICHTIAR ───────────────────────────────────────────
          if (isDayOff) {
            // Hari OFF: dipotong 1 jam istirahat jika > 1 jam, langsung pengali 2.0x
            const breakDed = rawDur > 1 ? 1 : 0;
            effectiveHours = Math.max(0, rawDur - breakDed);
            empPaid = effectiveHours * 2.0;
            realHours += rawDur;
          } else {
            // Hari Kerja:
            // - Jika <= 6 jam (termasuk < 4 jam): TIDAK DIPOTONG ISTIRAHAT
            // - Jika > 6 jam: DIPOTONG ISTIRAHAT 1 JAM
            // - Pengali: 1 jam pertama 1.5x, sisanya 2.0x
            const breakDed = rawDur > 6 ? 1 : 0;
            effectiveHours = Math.max(0, rawDur - breakDed);
            const h1 = Math.min(1, effectiveHours);
            const h2 = Math.max(0, effectiveHours - 1);
            empPaid = (h1 * 1.5) + (h2 * 2.0);
            realHours += rawDur;
          }
        } else if (isTimbanganOrSegel) {
          // ── 2. TIMBANGAN & SEGEL ────────────────────────────────────────────
          if (isDayOff) {
            // Lembur mengganti cuti/izin di hari OFF: TANPA POTONGAN ISTIRAHAT, langsung 2.0x
            effectiveHours = rawDur;
            empPaid = effectiveHours * 2.0;
            realHours += rawDur;
          } else {
            // Hari Kerja (lembur < 5 jam maupun mengganti cuti/izin di hari kerja):
            // TANPA POTONGAN ISTIRAHAT, 1 jam pertama 1.5x, sisanya 2.0x
            effectiveHours = rawDur;
            const h1 = Math.min(1, rawDur);
            const h2 = Math.max(0, rawDur - 1);
            empPaid = (h1 * 1.5) + (h2 * 2.0);
            realHours += rawDur;
          }
        } else if (isDayOff) {
          // ── 3. SHIPMENT UMUM LAINNYA ────────────────────────────────────────
          const breakDed = rawDur > 1 ? 1 : 0;
          effectiveHours = Math.max(0, rawDur - breakDed);
          empPaid = effectiveHours * 2.0;
          realHours += rawDur;
        } else {
          // Hari Kerja Biasa:
          const breakDed = rawDur > 6 ? 1 : 0;
          effectiveHours = Math.max(0, rawDur - breakDed);
          const h1 = Math.min(1, effectiveHours);
          const h2 = Math.max(0, effectiveHours - 1);
          empPaid = (h1 * 1.5) + (h2 * 2.0);
          realHours += rawDur;
        }

        paidHours += empPaid;
      });

      // Total Upah Lembur Bayar sinkron 100% dengan /admin/payroll: Math.round(paidHours * empHourlyRate)
      // Aturan Baku 11: 3 Karyawan Tetap (Aslam, Samsi, Takdir) Non-Lembur (Rp 0)
      const empHourlyRate = isSpecialPermanent ? 0 : getEmpHourlyRate(emp);
      const finalRealHours = isSpecialPermanent ? 0 : realHours;
      const finalPaidHours = isSpecialPermanent ? 0 : paidHours;
      const totalPay = isSpecialPermanent ? 0 : Math.round(finalPaidHours * empHourlyRate);

      // Gaji Pokok, Potongan (BPJS TK 3% + BPJS Kes 1% + Alpa, PPh 21 = Rp 0), & Gaji Bersih (THP)
      const sp: any = getLiveSalaryProfile(emp);
      const payrollSettings = hrmService.getPayrollSettings();
      const absenceRate = Number(payrollSettings?.absenceDeductionPerDay || DEFAULT_ABSENCE_DEDUCTION_RATE);
      const workdaysInMonth = countWeekdaysInMonth(selectedMonth);

      const rawBase = Number(sp?.base_salary || sp?.baseSalary || (emp as any)?.base_salary || (emp as any)?.baseSalary || 0);
      // 3 Karyawan Tetap (Aslam, Takdir, Samsi) WAJIB pakai tarif harian resmi: workdaysInMonth × Rp 140.000 (sinkron 100% dengan hrm_payroll_slips & frpPayrollCalculations.ts)
      const baseSalary = isSpecialPermanent
        ? workdaysInMonth * KARYAWAN_TETAP_DAILY_RATE
        : (rawBase > 0 ? Math.round(rawBase) : STANDARD_BASE_SALARY);

      const bpjsTk = isSpecialPermanent ? 0 : Math.round(baseSalary * 0.03);
      const bpjsKes = isSpecialPermanent ? 0 : Math.round(baseSalary * 0.01);
      // Potongan Keterlambatan (Rp 1.000/menit) HANYA aktif untuk 3 Karyawan Tetap (Aslam, Takdir, Samsi). Shipment & Rumah Tangga = 0 (kolom tetap tampil tapi kosong '-').
      const lateDeduction = isSpecialPermanent ? billableLateMinutes * 1000 : 0;
      // Divisi Makassar belum terdaftar presensi -> Potongan Alpa = Rp 0
      const alpaDeduction = isMakassarUnregistered
        ? 0
        : isSpecialPermanent
          ? countA * KARYAWAN_TETAP_DAILY_RATE
          : countA * absenceRate;
      const totalPotongan = bpjsTk + bpjsKes + lateDeduction + alpaDeduction;
      const gajiBersih = Math.max(0, baseSalary + totalPay - totalPotongan);

      // Default shift pattern name
      const shiftPattern = isSpecialPermanent
        ? 'TETAP'
        : emp.jobTitle?.includes('DAY')
          ? 'DAY SIFT'
          : emp.shiftId
            ? 'SIFT 213'
            : 'SIFT 213';

      return {
        no: idx + 1,
        nama: (emp.fullName || '').toUpperCase(),
        noId: nipDisplay,
        polaShift: shiftPattern,
        group: getEmployeeCategoryGroup(emp),
        isNonOvertime: isSpecialPermanent,
        isMakassarUnregistered,
        dailyCells,
        totalHadir,
        totalLateMinutes,
        countA,
        countS,
        countI,
        countCT,
        realHours: finalRealHours,
        paidHours: finalPaidHours,
        tarifLembur: empHourlyRate,
        totalUpahLembur: totalPay,
        baseSalary,
        bpjsTk,
        bpjsKes,
        lateDeduction,
        alpaDeduction,
        totalPotongan,
        gajiBersih,
      };
    });
  }, [allOfficialEmployees, activeAttendances, activeLeaves, activeOvertimes, activeSchedules, activeSalaryProfiles, getLiveSalaryProfile, selectedMonth, daysMeta]);

  // Rows filtered by selectedGroup with sequential numbering 1..N
  const timeSheetRows = useMemo(() => {
    const filtered =
      selectedGroup === 'ALL'
        ? allTimeSheetRows
        : allTimeSheetRows.filter((r) => r.group === selectedGroup);
    return filtered.map((r, i) => ({ ...r, no: i + 1 }));
  }, [allTimeSheetRows, selectedGroup]);

  // Filtered rows for interactive screen search/filter (keeps full group in grandTotals & exports when search is empty)
  const visibleRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return timeSheetRows.filter((r) => {
      if (q && !r.nama.toLowerCase().includes(q) && !r.noId.toLowerCase().includes(q)) return false;
      if (rowFilter === 'OT_ONLY' && r.realHours <= 0) return false;
      if (rowFilter === 'ABSENCE_ONLY' && r.countA + r.countS + r.countI + r.countCT <= 0) return false;
      return true;
    });
  }, [timeSheetRows, searchQuery, rowFilter]);

  // Grand Totals (computed from visibleRows so screen filter totals match what's displayed)
  const grandTotals = useMemo(() => {
    return visibleRows.reduce(
      (acc, r) => {
        acc.hadir += r.totalHadir;
        acc.lateMinutes += r.totalLateMinutes;
        acc.a += r.countA;
        acc.s += r.countS;
        acc.i += r.countI;
        acc.ct += r.countCT;
        acc.realHours += r.realHours;
        acc.paidHours += r.paidHours;
        acc.upahLembur += r.totalUpahLembur;
        acc.baseSalary += r.baseSalary;
        acc.bpjsTk += r.bpjsTk;
        acc.bpjsKes += r.bpjsKes;
        acc.lateDeduction += r.lateDeduction;
        acc.alpaDeduction += r.alpaDeduction;
        acc.totalPotongan += r.totalPotongan;
        acc.gajiBersih += r.gajiBersih;
        return acc;
      },
      {
        hadir: 0,
        lateMinutes: 0,
        a: 0,
        s: 0,
        i: 0,
        ct: 0,
        realHours: 0,
        paidHours: 0,
        upahLembur: 0,
        baseSalary: 0,
        bpjsTk: 0,
        bpjsKes: 0,
        lateDeduction: 0,
        alpaDeduction: 0,
        totalPotongan: 0,
        gajiBersih: 0,
      }
    );
  }, [visibleRows]);

  const budgetUsagePct = orgMeta.budgetCap > 0 ? Math.round((grandTotals.upahLembur / orgMeta.budgetCap) * 1000) / 10 : 0;
  const avgWorkDays = visibleRows.length > 0 ? (grandTotals.hadir / visibleRows.length).toFixed(1) : '0.0';
  // Kolom TOTAL TELAT (Mnt) & POT. TELAT tampil untuk SEMUA 3 kelompok;
  // Khusus Shipment & Rumah Tangga, POT. TELAT dibiarkan kosong ('-' / Rp 0), sedangkan Karyawan Tetap terisi Rp 1.000/mnt.
  const showLateColumn = true;
  const showBpjsColumns = selectedGroup !== 'KARYAWAN TETAP';
  const salaryGroupColSpan = 1 + (showBpjsColumns ? 2 : 0) + 2 + 3; // Gaji Pokok + [BPJS TK, BPJS Kes] + Total Telat + Pot. Telat + Pot. Alpa + Total Potongan + Gaji Bersih

  // Print Handler
  const handlePrint = () => {
    if (!printAreaRef.current) return;
    const printWindow = window.open('', '_blank', 'width=1400,height=900');
    if (!printWindow) return;

    const CSS = `
      * { box-sizing: border-box; margin: 0; padding: 0; }
      body {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
        color: #000;
        background: #fff;
        padding: 15px;
      }
      @page {
        size: A3 landscape;
        margin: 8mm;
      }
      .timesheet-wrapper {
        width: 100%;
        max-width: 100%;
      }
      .timesheet-hdr {
        text-align: center;
        margin-bottom: 12px;
      }
      .timesheet-hdr h1 {
        font-size: 14pt;
        font-weight: 900;
        letter-spacing: 0.5px;
        margin-bottom: 2px;
      }
      .timesheet-hdr p {
        font-size: 9.5pt;
        font-weight: 700;
        margin-top: 1px;
      }
      .timesheet-hdr .month-title {
        font-size: 11pt;
        font-weight: 900;
        margin-top: 4px;
        text-decoration: underline;
      }
      table.ts-table {
        width: 100%;
        border-collapse: collapse;
        font-size: 7pt;
      }
      table.ts-table th, table.ts-table td {
        border: 1px solid #000;
        padding: 2.5px 2px;
        text-align: center;
        vertical-align: middle;
      }
      table.ts-table th {
        background-color: #f2f2f2;
        font-weight: 800;
      }
      table.ts-table td.col-left {
        text-align: left;
        padding-left: 4px;
      }
      table.ts-table td.col-right {
        text-align: right;
        padding-right: 4px;
      }
      table.ts-table tr.total-row {
        background-color: #f9f9f9;
        font-weight: 900;
      }
      .sig-block {
        margin-top: 25px;
        display: grid;
        grid-template-columns: 1fr 1fr 1fr;
        text-align: center;
        font-size: 8.5pt;
      }
      .sig-space {
        height: 60px;
      }
      .sig-name {
        font-weight: 900;
        text-decoration: underline;
      }
      @media print {
        body { -webkit-print-color-adjust: exact; print-color-adjust: exact; padding: 0; }
        .sticky-col { position: static !important; box-shadow: none !important; }
      }
    `;

    printWindow.document.write(`
      <!DOCTYPE html>
      <html>
        <head>
          <title>TIME SHEET - ${selectedGroup} - ${monthLabel}</title>
          <style>${CSS}</style>
        </head>
        <body>
          <div class="timesheet-wrapper">
            ${printAreaRef.current.innerHTML}
          </div>
        </body>
      </html>
    `);

    printWindow.document.close();
    printWindow.focus();
    setTimeout(() => {
      printWindow.print();
      printWindow.close();
    }, 450);
  };

  // Helper pembuat worksheet AOA lengkap (Presensi + Lembur + Gaji & Potongan) untuk kelompok tertentu
  const buildGroupSheetAoa = (rows: typeof timeSheetRows, grpKey: TimeSheetGroupOption) => {
    const meta = getOrgMetaForGroup(grpKey);
    const totals = rows.reduce(
      (acc, r) => {
        acc.hadir += r.totalHadir;
        acc.lateMinutes += r.totalLateMinutes;
        acc.a += r.countA;
        acc.s += r.countS;
        acc.i += r.countI;
        acc.ct += r.countCT;
        acc.realHours += r.realHours;
        acc.paidHours += r.paidHours;
        acc.upahLembur += r.totalUpahLembur;
        acc.baseSalary += r.baseSalary;
        acc.bpjsTk += r.bpjsTk;
        acc.bpjsKes += r.bpjsKes;
        acc.lateDeduction += r.lateDeduction;
        acc.alpaDeduction += r.alpaDeduction;
        acc.totalPotongan += r.totalPotongan;
        acc.gajiBersih += r.gajiBersih;
        return acc;
      },
      {
        hadir: 0,
        lateMinutes: 0,
        a: 0,
        s: 0,
        i: 0,
        ct: 0,
        realHours: 0,
        paidHours: 0,
        upahLembur: 0,
        baseSalary: 0,
        bpjsTk: 0,
        bpjsKes: 0,
        lateDeduction: 0,
        alpaDeduction: 0,
        totalPotongan: 0,
        gajiBersih: 0,
      }
    );

    const headers1 = [meta.title];
    const headers2 = [`DEPARTEMEN : ${meta.dept}`];
    const headers3 = [`UNIT : ${meta.unit}`];
    const headers4 = [`SEKSI : ${meta.seksi}`];
    const headers5 = [`PERIODE : ${monthLabel}`];

    const showBpjsForGroup = grpKey !== 'KARYAWAN TETAP';
    const salaryColCount = 1 + (showBpjsForGroup ? 2 : 0) + 2 + 3; // Gaji Pokok + [BPJS TK, BPJS Kes] + Total Telat + Pot. Telat + Pot. Alpa + Total Potongan + Gaji Bersih

    const tableHeader1 = [
      'NO',
      'NAMA',
      'NO ID',
      'POLA SHIFT',
      ...Array(daysInMonth).fill(monthLabel.split(' ')[0]),
      'JUMLAH HARI KERJA',
      'KET.',
      '',
      '',
      '',
      'JUMLAH LEMBUR REAL (Jam)',
      'JUMLAH LEMBUR YG DIBAYAR (Jam)',
      'TARIF LEMBUR PER JAM (Rp)',
      'TOTAL UPAH LEMBUR BAYAR (Rp)',
      'GAJI & POTONGAN BULAN BERJALAN (Rp)',
      ...Array(salaryColCount - 1).fill(''),
    ];

    const tableHeader2 = [
      '',
      '',
      '',
      '',
      ...daysMeta.map((d) => d.dayAbbr),
      '',
      'A',
      'SK',
      'I',
      'CT',
      '',
      '',
      '',
      '',
      'GAJI POKOK',
      ...(showBpjsForGroup ? ['BPJS TK (3%)', 'BPJS KES (1%)'] : []),
      'TOTAL TELAT (Mnt)',
      'POT. TELAT',
      'POT. ALPA',
      'TOTAL POTONGAN',
      'GAJI BERSIH (THP)',
    ];

    const tableHeader3 = [
      '',
      '',
      '',
      '',
      ...daysMeta.map((d) => d.dayNumber),
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '(Rp)',
      ...(showBpjsForGroup ? ['(Rp)', '(Rp)'] : []),
      '(Menit)',
      '(Rp)',
      '(Rp)',
      '(Rp)',
      '(Rp)',
    ];

    const dataRows = rows.map((r, idx) => [
      idx + 1,
      r.nama,
      r.noId,
      r.polaShift,
      ...r.dailyCells,
      r.totalHadir,
      r.countA,
      r.countS,
      r.countI,
      r.countCT,
      r.isNonOvertime ? '0.0' : r.realHours.toFixed(1),
      r.isNonOvertime ? '0.0' : r.paidHours.toFixed(1),
      r.isNonOvertime ? 0 : r.tarifLembur,
      r.isNonOvertime ? 0 : r.totalUpahLembur,
      r.baseSalary,
      ...(showBpjsForGroup ? [r.bpjsTk, r.bpjsKes] : []),
      r.totalLateMinutes > 0 ? r.totalLateMinutes : 0,
      r.isNonOvertime && r.lateDeduction > 0 ? r.lateDeduction : '',
      r.alpaDeduction,
      r.totalPotongan,
      r.gajiBersih,
    ]);

    const totalRow = [
      'TOTAL',
      '',
      '',
      '',
      ...Array(daysInMonth).fill(''),
      totals.hadir,
      totals.a,
      totals.s,
      totals.i,
      totals.ct,
      totals.realHours.toFixed(1),
      totals.paidHours.toFixed(1),
      '',
      totals.upahLembur,
      totals.baseSalary,
      ...(showBpjsForGroup ? [totals.bpjsTk, totals.bpjsKes] : []),
      totals.lateMinutes,
      totals.lateDeduction > 0 ? totals.lateDeduction : '',
      totals.alpaDeduction,
      totals.totalPotongan,
      totals.gajiBersih,
    ];

    const sigRightName =
      grpKey === 'RUMAH TANGGA'
        ? 'ZAM ZAM'
        : grpKey === 'KARYAWAN TETAP'
          ? 'RESKI FAISAL / ALAM AS SIMPUANG AGO, S.Sos'
          : 'ABD. RAHMAN';
    const sigRightRole =
      grpKey === 'RUMAH TANGGA'
        ? 'Mgr Rumah Tangga'
        : grpKey === 'KARYAWAN TETAP'
          ? 'Pimpinan / Direktur Utama PT. FRP'
          : 'Mgr of Shiftment Management 2';

    const sigHeaderRow =
      grpKey === 'ALL'
        ? ['', 'Dibayarkan oleh :', '', '', ...Array(Math.max(0, Math.floor(daysInMonth / 2) - 2)).fill(''), 'Mengetahui :', ...Array(Math.max(0, daysInMonth - Math.floor(daysInMonth / 2) + 2)).fill(''), 'Mengetahui :']
        : ['', 'Dibayarkan oleh :', '', '', ...Array(daysInMonth + 1).fill(''), 'Mengetahui :'];
    const sigNameRow =
      grpKey === 'ALL'
        ? ['', 'TAKDIR', '', '', ...Array(Math.max(0, Math.floor(daysInMonth / 2) - 2)).fill(''), 'ABD. RAHMAN', ...Array(Math.max(0, daysInMonth - Math.floor(daysInMonth / 2) + 2)).fill(''), 'ZAM ZAM']
        : ['', 'TAKDIR', '', '', ...Array(daysInMonth + 1).fill(''), sigRightName];
    const sigRoleRow =
      grpKey === 'ALL'
        ? ['', 'Administration', '', '', ...Array(Math.max(0, Math.floor(daysInMonth / 2) - 2)).fill(''), 'Mgr of Shiftment Management 2', ...Array(Math.max(0, daysInMonth - Math.floor(daysInMonth / 2) + 2)).fill(''), 'Mgr Rumah Tangga']
        : ['', 'Administration', '', '', ...Array(daysInMonth + 1).fill(''), sigRightRole];

    return [
      headers1,
      headers2,
      headers3,
      headers4,
      headers5,
      [],
      tableHeader1,
      tableHeader2,
      tableHeader3,
      ...dataRows,
      totalRow,
      [],
      [],
      sigHeaderRow,
      [],
      [],
      [],
      sigNameRow,
      sigRoleRow,
    ];
  };

  // Ekspor Excel (.xlsx) untuk kelompok aktif
  const handleExportExcel = () => {
    const ws = XLSX.utils.aoa_to_sheet(buildGroupSheetAoa(timeSheetRows, selectedGroup));
    const wb = XLSX.utils.book_new();
    const safeSheetName =
      selectedGroup === 'RUMAH TANGGA'
        ? 'Rumah_Tangga'
        : selectedGroup === 'KARYAWAN TETAP'
          ? 'Karyawan_Tetap'
          : selectedGroup === 'ALL'
            ? 'Semua_Kelompok'
            : 'Shipment';
    XLSX.utils.book_append_sheet(wb, ws, `TimeSheet_${safeSheetName}`.slice(0, 31));
    XLSX.writeFile(wb, `TimeSheet_FRP_${safeSheetName}_${selectedMonth}.xlsx`);
  };

  // Ekspor Excel Multi-Sheet (1 Workbook = 3 Sheet Terpisah: Shipment, Rumah Tangga, Karyawan Tetap)
  const handleExportAllGroupsWorkbook = () => {
    const wb = XLSX.utils.book_new();
    const allGroups: Array<{ key: TimeSheetGroupOption; sheetName: string }> = [
      { key: 'SHIPMENT', sheetName: 'Shipment' },
      { key: 'RUMAH TANGGA', sheetName: 'Rumah_Tangga' },
      { key: 'KARYAWAN TETAP', sheetName: 'Karyawan_Tetap' },
    ];
    allGroups.forEach(({ key, sheetName }) => {
      const grpRows = allTimeSheetRows
        .filter((r) => r.group === key)
        .map((r, i) => ({ ...r, no: i + 1 }));
      const ws = XLSX.utils.aoa_to_sheet(buildGroupSheetAoa(grpRows, key));
      XLSX.utils.book_append_sheet(wb, ws, sheetName);
    });
    XLSX.writeFile(wb, `Rekap_TimeSheet_3Kelompok_FRP_${selectedMonth}.xlsx`);
  };

  const innerContent = (
    <div className={embedded ? 'w-full rounded-2xl border border-border bg-card overflow-hidden shadow-xs' : ''}>
        {/* Modal Top Control Bar */}
        <div className="p-4 bg-card border-b border-border flex flex-wrap items-center justify-between gap-3 sticky top-0 z-30 backdrop-blur-md">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-primary/10 rounded-xl text-primary">
              <FileSpreadsheet size={20} />
            </div>
            <div>
              <h2 className="text-sm md:text-base font-black text-foreground flex items-center gap-2">
                TIME SHEET TENAGA ALIH DAYA PT. FAWWAZ RESKI PERWIRA
              </h2>
              <p className="text-xs text-muted-foreground flex flex-wrap items-center gap-2">
                <span>Format Master Lengkap • Sinkronisasi Real-Time PostgreSQL (Presensi, Cuti, Lembur SPKL &amp; Gaji)</span>
                {lastSyncedAt && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/10 text-emerald-700 border border-emerald-500/25">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                    Live DB • {lastSyncedAt}
                  </span>
                )}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Group Switcher (3 Official FRP Groups + Gabungan) */}
            <div className="flex flex-wrap bg-muted p-1 rounded-xl text-xs font-semibold border border-border gap-0.5">
              <button
                type="button"
                onClick={() => setSelectedGroup('SHIPMENT')}
                className={`px-3 py-1.5 rounded-lg transition-all ${
                  selectedGroup === 'SHIPMENT' ? 'bg-sky-600 text-white shadow-xs font-bold' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Shipment ({groupCounts.shipment || 47})
              </button>
              <button
                type="button"
                onClick={() => setSelectedGroup('RUMAH TANGGA')}
                className={`px-3 py-1.5 rounded-lg transition-all ${
                  selectedGroup === 'RUMAH TANGGA' ? 'bg-amber-600 text-white shadow-xs font-bold' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Rumah Tangga ({groupCounts.rumahTangga || 33})
              </button>
              <button
                type="button"
                onClick={() => setSelectedGroup('KARYAWAN TETAP')}
                className={`px-3 py-1.5 rounded-lg transition-all ${
                  selectedGroup === 'KARYAWAN TETAP' ? 'bg-violet-600 text-white shadow-xs font-bold' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Karyawan Tetap ({groupCounts.karyawanTetap || 3})
              </button>
              <button
                type="button"
                onClick={() => setSelectedGroup('ALL')}
                className={`px-3 py-1.5 rounded-lg transition-all ${
                  selectedGroup === 'ALL' ? 'bg-primary text-primary-foreground shadow-xs font-bold' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Semua ({groupCounts.total || 83})
              </button>
            </div>

            {/* Month Input */}
            <input
              type="month"
              value={selectedMonth}
              onChange={(e) => {
                if (e.target.value) {
                  setSelectedMonth(e.target.value);
                  if (typeof onMonthChange === 'function') onMonthChange(e.target.value);
                }
              }}
              className="h-9 px-2.5 text-xs rounded-xl border border-border bg-card font-mono font-bold"
            />

            {/* Live Refresh Button */}
            <Button
              variant="outline"
              size="sm"
              onClick={() => fetchLatestTimeSheetData(selectedMonth)}
              disabled={isFetchingData}
              className="h-9 text-xs gap-1.5 rounded-xl font-bold border-primary/30 text-primary hover:bg-primary/10"
              title="Sinkronisasi Ulang Data Realtime dari Database"
            >
              <RotateCw size={13} className={isFetchingData ? 'animate-spin text-primary' : ''} />
              {isFetchingData ? 'Menyinkronkan...' : 'Sinkron'}
            </Button>

            {/* Print & Excel Buttons */}
            <Button onClick={handlePrint} className="h-9 text-xs gap-1.5 rounded-xl font-bold bg-primary text-primary-foreground shadow-sm">
              <Printer size={14} /> PDF (A3)
            </Button>
            <Button
              variant="outline"
              onClick={handleExportExcel}
              className="h-9 text-xs gap-1.5 rounded-xl font-semibold text-emerald-700 border-emerald-500/40 hover:bg-emerald-50"
              title="Ekspor Excel kelompok yang sedang tampil"
            >
              <Download size={14} /> Excel
            </Button>
            <Button
              variant="outline"
              onClick={handleExportAllGroupsWorkbook}
              className="h-9 text-xs gap-1.5 rounded-xl font-semibold text-sky-700 border-sky-500/40 hover:bg-sky-50"
              title="Ekspor 1 file Excel berisi 3 Sheet terpisah: Shipment, Rumah Tangga, Karyawan Tetap"
            >
              <Layers size={14} /> 3-Sheet (.xlsx)
            </Button>
            {!embedded && (
              <Button variant="ghost" size="icon" onClick={onClose} className="rounded-xl h-9 w-9">
                <X size={16} />
              </Button>
            )}
          </div>
        </div>

        {/* Executive 5-Card KPI Summary Strip */}
        <div className="px-4 md:px-6 pt-4 pb-3 bg-muted/20 border-b border-border space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            {/* KPI 1: Personil & Hari Kerja */}
            <div className="p-3 rounded-xl bg-card border border-border/80 shadow-xs flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <Users size={17} />
              </div>
              <div className="min-w-0">
                <p className="text-[11px] font-medium text-muted-foreground">Personil &amp; Hari Kerja</p>
                <p className="text-sm font-black text-foreground">
                  {visibleRows.length} Org <span className="text-xs font-semibold text-muted-foreground">• {grandTotals.hadir} HK</span>
                </p>
                <p className="text-[10px] text-muted-foreground">Rata-rata {avgWorkDays} hari / org</p>
              </div>
            </div>

            {/* KPI 2: Keterangan Absensi */}
            <div className="p-3 rounded-xl bg-card border border-border/80 shadow-xs flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-amber-500/10 text-amber-600 flex items-center justify-center shrink-0">
                <Calendar size={17} />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-medium text-muted-foreground">Rekap Keterangan</p>
                <div className="flex flex-wrap items-center gap-1 mt-1 text-[10px] font-bold">
                  <span className="px-1.5 py-0.5 rounded bg-sky-500/10 text-sky-700 border border-sky-500/20">CT: {grandTotals.ct}</span>
                  <span className="px-1.5 py-0.5 rounded bg-rose-500/10 text-rose-700 border border-rose-500/20">SK: {grandTotals.s}</span>
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-700 border border-amber-500/20">I: {grandTotals.i}</span>
                  <span className="px-1.5 py-0.5 rounded bg-red-500/10 text-red-700 border border-red-500/20">A: {grandTotals.a}</span>
                </div>
              </div>
            </div>

            {/* KPI 3: Upah Lembur & Pagu */}
            <div className="p-3 rounded-xl bg-card border border-border/80 shadow-xs flex items-center gap-3">
              <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                selectedGroup === 'KARYAWAN TETAP'
                  ? 'bg-violet-500/10 text-violet-600'
                  : budgetUsagePct > 92
                    ? 'bg-rose-500/10 text-rose-600'
                    : budgetUsagePct > 80
                      ? 'bg-amber-500/10 text-amber-600'
                      : 'bg-sky-500/10 text-sky-600'
              }`}>
                <Clock size={17} />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-medium text-muted-foreground">Lembur ({grandTotals.realHours.toFixed(1)}j → {grandTotals.paidHours.toFixed(1)}j)</p>
                {selectedGroup === 'KARYAWAN TETAP' ? (
                  <>
                    <p className="text-sm font-black text-violet-700 font-mono">Non-Lembur</p>
                    <p className="text-[10px] text-muted-foreground">Upah Pokok Tunggal</p>
                  </>
                ) : (
                  <>
                    <p className="text-sm font-black text-sky-700 font-mono truncate">
                      Rp {grandTotals.upahLembur.toLocaleString('id-ID')}
                    </p>
                    {orgMeta.budgetCap > 0 && (
                      <p className="text-[10px] text-muted-foreground font-mono">
                        {budgetUsagePct}% pagu Rp {(orgMeta.budgetCap / 1000000).toFixed(0)} jt
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* KPI 4: Total Potongan (BPJS 4% + Alpa, PPh 21 = 0) */}
            <div className="p-3 rounded-xl bg-card border border-border/80 shadow-xs flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-rose-500/10 text-rose-600 flex items-center justify-center shrink-0">
                <ShieldCheck size={17} />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-medium text-muted-foreground">Total Potongan</p>
                <p className="text-sm font-black text-rose-600 font-mono truncate">
                  Rp {grandTotals.totalPotongan.toLocaleString('id-ID')}
                </p>
                <p className="text-[10px] text-muted-foreground truncate">
                  BPJS 4% + Alpa (PPh21 Rp 0)
                </p>
              </div>
            </div>

            {/* KPI 5: Total Gaji Bersih (THP) */}
            <div className="p-3 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/20 border border-emerald-200/80 dark:border-emerald-800/50 shadow-xs flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
                <Wallet size={17} />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">Total Gaji Bersih (THP)</p>
                <p className="text-sm font-black text-emerald-700 dark:text-emerald-400 font-mono truncate">
                  Rp {grandTotals.gajiBersih.toLocaleString('id-ID')}
                </p>
                <p className="text-[10px] text-emerald-700/80 dark:text-emerald-400/80 font-mono truncate">
                  Pokok: Rp {grandTotals.baseSalary.toLocaleString('id-ID')}
                </p>
              </div>
            </div>
          </div>

          {/* Search, Quick Filter & Semantic Legend Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Cari nama atau NO ID..."
                  className="h-8 pl-8 pr-3 text-xs rounded-lg border border-border bg-card w-48 sm:w-56 focus:outline-none focus:ring-1 focus:ring-primary"
                />
              </div>
              <div className="flex items-center bg-muted/70 p-0.5 rounded-lg border border-border text-[11px] font-semibold">
                {(
                  [
                    { id: 'ALL', label: 'Semua' },
                    { id: 'OT_ONLY', label: 'Ada Lembur' },
                    { id: 'ABSENCE_ONLY', label: 'Ada CT/SK/I/A' },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setRowFilter(f.id)}
                    className={`px-2.5 py-1 rounded-md transition-all ${
                      rowFilter === f.id ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-[10px] font-semibold text-muted-foreground">
              <span className="inline-flex items-center gap-1"><span className="px-1.5 py-0.2 rounded border border-slate-300 bg-white text-black font-mono">1</span> Hadir</span>
              <span className="inline-flex items-center gap-1"><span className="px-1.5 py-0.2 rounded border border-slate-300 bg-slate-50 text-slate-500 font-mono">0</span> Off</span>
              <span className="inline-flex items-center gap-1"><span className="px-1.5 py-0.2 rounded border border-sky-300 bg-sky-50 text-sky-800 font-mono">CT</span> Cuti</span>
              <span className="inline-flex items-center gap-1"><span className="px-1.5 py-0.2 rounded border border-rose-300 bg-rose-50 text-rose-800 font-mono">SK</span> Sakit</span>
              <span className="inline-flex items-center gap-1"><span className="px-1.5 py-0.2 rounded border border-amber-300 bg-amber-50 text-amber-800 font-mono">I</span> Izin</span>
              <span className="inline-flex items-center gap-1"><span className="px-1.5 py-0.2 rounded border border-red-300 bg-red-100 text-red-800 font-mono">A</span> Alpa</span>
            </div>
          </div>
        </div>

        {/* Printable Sheet Viewport (Exact Official Matrix — Clean Horizontal Scroll Without Left Bleed) */}
        <div className="p-4 md:p-6 bg-slate-100 dark:bg-slate-900/50">
          <div
            ref={printAreaRef}
            className="w-full bg-white text-black p-4 md:p-6 rounded-xl shadow-xs font-sans text-xs mx-auto"
          >
            {/* KOP / HEADER */}
            <div className="timesheet-hdr text-center mb-4 space-y-0.5">
              <h1 className="text-base md:text-lg font-black tracking-wide uppercase">
                {orgMeta.title}
              </h1>
              <p className="text-xs font-bold text-slate-800">
                DEPARTEMEN : {orgMeta.dept}
              </p>
              <p className="text-xs font-bold text-slate-800">
                UNIT : {orgMeta.unit}
              </p>
              <p className="text-xs font-bold text-slate-800">
                SEKSI : {orgMeta.seksi}
              </p>
              <div className="month-title text-sm font-black underline uppercase pt-1">
                {monthLabel}
              </div>
            </div>

            {/* MASTER TABLE — Dedicated overflow-x-auto wrapper so sticky left-0 aligns flush with table edge */}
            <div className="w-full overflow-x-auto">
            <table className="ts-table w-full border-collapse border border-black text-[9px]" style={{ minWidth: '1650px' }}>
              <thead>
                {/* Header Row 1: Top Groupings */}
                <tr className="bg-slate-100">
                  <th rowSpan={3} className="sticky-col sticky left-0 z-20 bg-slate-100 border border-black px-1 py-1 w-[32px] min-w-[32px] max-w-[32px]">NO</th>
                  <th rowSpan={3} className="sticky-col sticky left-[32px] z-20 bg-slate-100 border border-black px-2 py-1 text-left w-[155px] min-w-[155px] max-w-[155px]">NAMA</th>
                  <th rowSpan={3} className="sticky-col sticky left-[187px] z-20 bg-slate-100 border border-black px-1.5 py-1 w-[88px] min-w-[88px] max-w-[88px] shadow-[2px_0_4px_-2px_rgba(0,0,0,0.18)]">NO ID</th>
                  <th rowSpan={3} className="border border-black px-1.5 py-1 w-16">POLA SHIFT</th>
                  <th colSpan={daysInMonth} className="border border-black py-0.5 font-black uppercase bg-slate-200">
                    {monthLabel.split(' ')[0]}
                  </th>
                  <th rowSpan={3} className="border border-black px-1 py-1 w-12 font-black leading-tight">
                    JUMLAH HARI KERJA
                  </th>
                  <th colSpan={4} className="border border-black py-0.5 font-black bg-slate-200">
                    KET.
                  </th>
                  <th rowSpan={3} className="border border-black px-1 py-1 w-14 font-black leading-tight">
                    JUMLAH LEMBUR REAL (Jam)
                  </th>
                  <th rowSpan={3} className="border border-black px-1 py-1 w-16 font-black leading-tight">
                    JUMLAH LEMBUR YG DIBAYAR (Jam)
                  </th>
                  <th rowSpan={3} className="border border-black px-1.5 py-1 w-14 font-black leading-tight">
                    TARIF LEMBUR PER JAM (Rp)
                  </th>
                  <th rowSpan={3} className="border border-black px-2 py-1 w-24 font-black leading-tight">
                    TOTAL UPAH LEMBUR BAYAR (Rp)
                  </th>
                  <th colSpan={salaryGroupColSpan} className="border border-black py-0.5 font-black uppercase bg-emerald-100 text-emerald-950">
                    GAJI &amp; POTONGAN BULAN BERJALAN (Rp)
                  </th>
                </tr>

                {/* Header Row 2: Day Abbreviations (KM, JM, SB, MG...) & KET subcolumns & Gaji/Potongan */}
                <tr className="bg-slate-100 text-[8px]">
                  {daysMeta.map((d) => (
                    <th key={`day-${d.dayNumber}`} className={`border border-black px-0.5 py-0.5 w-6 font-bold text-red-600 ${d.isWeekend ? 'bg-red-50' : ''}`}>
                      {d.dayAbbr}
                    </th>
                  ))}
                  <th className="border border-black px-1 py-0.5 w-5 font-bold">A</th>
                  <th className="border border-black px-1 py-0.5 w-5 font-bold">SK</th>
                  <th className="border border-black px-1 py-0.5 w-5 font-bold">I</th>
                  <th className="border border-black px-1 py-0.5 w-5 font-bold">CT</th>
                  <th rowSpan={2} className="border border-black px-1.5 py-0.5 w-20 font-bold bg-slate-100 leading-tight">GAJI POKOK</th>
                  {showBpjsColumns && (
                    <>
                      <th rowSpan={2} className="border border-black px-1 py-0.5 w-16 font-bold bg-rose-50 text-rose-900 leading-tight">BPJS TK (3%)</th>
                      <th rowSpan={2} className="border border-black px-1 py-0.5 w-16 font-bold bg-rose-50 text-rose-900 leading-tight">BPJS KES (1%)</th>
                    </>
                  )}
                  {showLateColumn && (
                    <>
                      <th rowSpan={2} className="border border-black px-1 py-0.5 w-16 font-bold bg-amber-50/70 text-amber-950 leading-tight">TOTAL TELAT (Mnt)</th>
                      <th rowSpan={2} className="border border-black px-1 py-0.5 w-16 font-bold bg-amber-50 text-amber-900 leading-tight">POT. TELAT</th>
                    </>
                  )}
                  <th rowSpan={2} className="border border-black px-1 py-0.5 w-16 font-bold bg-rose-50 text-rose-900 leading-tight">POT. ALPA</th>
                  <th rowSpan={2} className="border border-black px-1.5 py-0.5 w-20 font-bold bg-rose-100 text-rose-950 leading-tight">TOTAL POTONGAN</th>
                  <th rowSpan={2} className="border border-black px-2 py-0.5 w-24 font-black bg-emerald-100 text-emerald-950 leading-tight">GAJI BERSIH (THP)</th>
                </tr>

                {/* Header Row 3: Day Numbers (1, 2, 3... 31) */}
                <tr className="bg-slate-100 text-[8.5px] font-mono">
                  {daysMeta.map((d) => (
                    <th key={`num-${d.dayNumber}`} className={`border border-black px-0.5 py-0.5 ${d.isWeekend ? 'bg-red-50 text-red-700' : ''}`}>
                      {d.dayNumber}
                    </th>
                  ))}
                  <th className="border border-black bg-slate-200 p-0"></th>
                  <th className="border border-black bg-slate-200 p-0"></th>
                  <th className="border border-black bg-slate-200 p-0"></th>
                  <th className="border border-black bg-slate-200 p-0"></th>
                </tr>
              </thead>

              <tbody>
                {visibleRows.length === 0 ? (
                  <tr>
                    <td colSpan={13 + salaryGroupColSpan + daysInMonth} className="border border-black py-8 text-center text-slate-500 italic">
                      Tidak ada data personil pada kriteria kelompok / pencarian ini.
                    </td>
                  </tr>
                ) : (
                  visibleRows.map((r, rowIdx) => (
                    <tr key={`${r.noId}-${rowIdx}`} className="hover:bg-slate-50 group">
                      <td className="sticky-col sticky left-0 z-10 bg-white group-hover:bg-slate-50 border border-black text-center font-mono py-1 w-[32px] min-w-[32px] max-w-[32px]">{r.no}</td>
                      <td className="sticky-col sticky left-[32px] z-10 bg-white group-hover:bg-slate-50 border border-black text-left font-bold px-1.5 py-1 whitespace-nowrap w-[155px] min-w-[155px] max-w-[155px] truncate">
                        {r.nama}
                      </td>
                      <td className="sticky-col sticky left-[187px] z-10 bg-white group-hover:bg-slate-50 border border-black text-center font-mono px-1 py-1 whitespace-nowrap w-[88px] min-w-[88px] max-w-[88px] shadow-[2px_0_4px_-2px_rgba(0,0,0,0.12)]">
                        {r.noId}
                      </td>
                      <td className="border border-black text-center font-semibold px-1 py-1 whitespace-nowrap">
                        {r.polaShift}
                      </td>

                      {/* Daily Cells */}
                      {r.dailyCells.map((val, dIdx) => {
                        const isZero = val === '0';
                        const isCt = val === 'CT';
                        const isSk = val === 'SK' || val === 'S';
                        const isI = val === 'I';
                        const isA = val === 'A';
                        const displayVal = val === 'S' ? 'SK' : val;

                        return (
                          <td
                            key={`cell-${r.no}-${dIdx}`}
                            title={`${r.nama} • ${daysMeta[dIdx]?.dayAbbr}, ${daysMeta[dIdx]?.dateStr}: ${displayVal}`}
                            className={`border border-black text-center font-mono font-bold py-1 px-0.5 ${
                              isCt
                                ? 'bg-sky-50 text-sky-800'
                                : isSk
                                ? 'bg-rose-50 text-rose-800'
                                : isI
                                ? 'bg-amber-50 text-amber-800'
                                : isA
                                ? 'bg-red-100 text-red-800'
                                : isZero
                                ? 'text-slate-400'
                                : 'text-black'
                            }`}
                          >
                            {displayVal}
                          </td>
                        );
                      })}

                      {/* Hari Kerja */}
                      <td className="border border-black text-center font-mono font-black py-1">
                        {r.totalHadir}
                      </td>

                      {/* KET: A, SK, I, CT */}
                      <td className="border border-black text-center font-mono py-1">{r.countA}</td>
                      <td className="border border-black text-center font-mono py-1">{r.countS}</td>
                      <td className="border border-black text-center font-mono py-1">{r.countI}</td>
                      <td className="border border-black text-center font-mono font-bold py-1">{r.countCT}</td>

                      {/* Overtime Columns */}
                      <td className="border border-black text-right font-mono pr-1 py-1">
                        {r.isNonOvertime ? '-' : r.realHours > 0 ? r.realHours.toFixed(1) : '0.0'}
                      </td>
                      <td className="border border-black text-right font-mono font-bold pr-1 py-1">
                        {r.isNonOvertime ? '-' : r.paidHours > 0 ? r.paidHours.toFixed(1) : '0.0'}
                      </td>
                      <td className="border border-black text-right font-mono pr-1 py-1">
                        {r.isNonOvertime ? '-' : r.tarifLembur.toLocaleString('id-ID')}
                      </td>
                      <td className="border border-black text-right font-mono font-black pr-1.5 py-1 whitespace-nowrap">
                        {r.isNonOvertime || r.totalUpahLembur <= 0 ? '-' : r.totalUpahLembur.toLocaleString('id-ID')}
                      </td>

                      {/* Gaji Pokok, Potongan (BPJS khusus Shipment/RT, Telat khusus 3 Tetap, Alpa non-Makassar), Total Potongan, Gaji Bersih (THP) */}
                      <td className="border border-black text-right font-mono pr-1.5 py-1 whitespace-nowrap">
                        {r.baseSalary.toLocaleString('id-ID')}
                      </td>
                      {showBpjsColumns && (
                        <>
                          <td className="border border-black text-right font-mono pr-1 py-1 whitespace-nowrap text-rose-700">
                            {r.bpjsTk > 0 ? r.bpjsTk.toLocaleString('id-ID') : '-'}
                          </td>
                          <td className="border border-black text-right font-mono pr-1 py-1 whitespace-nowrap text-rose-700">
                            {r.bpjsKes > 0 ? r.bpjsKes.toLocaleString('id-ID') : '-'}
                          </td>
                        </>
                      )}
                      {showLateColumn && (
                        <>
                          <td
                            className="border border-black text-center font-mono px-1 py-1 whitespace-nowrap text-amber-800 font-semibold"
                            title={`Akumulasi keterlambatan real-time: ${r.totalLateMinutes} menit`}
                          >
                            {r.totalLateMinutes > 0 ? `${r.totalLateMinutes} mnt` : '-'}
                          </td>
                          <td
                            className="border border-black text-right font-mono pr-1 py-1 whitespace-nowrap text-amber-700"
                            title={r.isNonOvertime ? `${r.totalLateMinutes} menit × Rp 1.000` : 'Potongan keterlambatan belum berlaku untuk Shipment & Rumah Tangga'}
                          >
                            {r.isNonOvertime && r.lateDeduction > 0 ? r.lateDeduction.toLocaleString('id-ID') : ''}
                          </td>
                        </>
                      )}
                      <td
                        className="border border-black text-right font-mono pr-1 py-1 whitespace-nowrap text-rose-700"
                        title={r.isMakassarUnregistered ? 'Divisi Makassar belum terdaftar presensi (bebas alpa)' : ''}
                      >
                        {r.alpaDeduction > 0 ? r.alpaDeduction.toLocaleString('id-ID') : '-'}
                      </td>
                      <td className="border border-black text-right font-mono font-bold pr-1.5 py-1 whitespace-nowrap bg-rose-50/60 text-rose-800">
                        {r.totalPotongan > 0 ? r.totalPotongan.toLocaleString('id-ID') : '-'}
                      </td>
                      <td className="border border-black text-right font-mono font-black pr-1.5 py-1 whitespace-nowrap bg-emerald-50/70 text-emerald-900">
                        {r.gajiBersih.toLocaleString('id-ID')}
                      </td>
                    </tr>
                  ))
                )}

                {/* GRAND TOTAL ROW */}
                <tr className="total-row bg-slate-200 border-t-2 border-black font-black">
                  <td colSpan={4} className="border border-black text-center py-1.5 font-bold uppercase tracking-wider">
                    TOTAL KESELURUHAN
                  </td>
                  {/* Empty day cells in total */}
                  {Array(daysInMonth)
                    .fill(null)
                    .map((_, i) => (
                      <td key={`tot-${i}`} className="border border-black"></td>
                    ))}
                  <td className="border border-black text-center font-mono font-black py-1.5">
                    {grandTotals.hadir}
                  </td>
                  <td className="border border-black text-center font-mono py-1.5">{grandTotals.a}</td>
                  <td className="border border-black text-center font-mono py-1.5">{grandTotals.s}</td>
                  <td className="border border-black text-center font-mono py-1.5">{grandTotals.i}</td>
                  <td className="border border-black text-center font-mono py-1.5 font-black">{grandTotals.ct}</td>
                  <td className="border border-black text-right font-mono font-black pr-1 py-1.5">
                    {selectedGroup === 'KARYAWAN TETAP' ? '-' : grandTotals.realHours.toFixed(1)}
                  </td>
                  <td className="border border-black text-right font-mono font-black pr-1 py-1.5">
                    {selectedGroup === 'KARYAWAN TETAP' ? '-' : grandTotals.paidHours.toFixed(1)}
                  </td>
                  <td className="border border-black"></td>
                  <td className="border border-black text-right font-mono font-black pr-1.5 py-1.5 whitespace-nowrap text-[10px]">
                    {selectedGroup === 'KARYAWAN TETAP' || grandTotals.upahLembur <= 0
                      ? '-'
                      : `Rp ${grandTotals.upahLembur.toLocaleString('id-ID')}`}
                  </td>
                  <td className="border border-black text-right font-mono font-black pr-1.5 py-1.5 whitespace-nowrap text-[9.5px]">
                    {grandTotals.baseSalary.toLocaleString('id-ID')}
                  </td>
                  {showBpjsColumns && (
                    <>
                      <td className="border border-black text-right font-mono font-bold pr-1 py-1.5 whitespace-nowrap text-rose-800">
                        {grandTotals.bpjsTk > 0 ? grandTotals.bpjsTk.toLocaleString('id-ID') : '-'}
                      </td>
                      <td className="border border-black text-right font-mono font-bold pr-1 py-1.5 whitespace-nowrap text-rose-800">
                        {grandTotals.bpjsKes > 0 ? grandTotals.bpjsKes.toLocaleString('id-ID') : '-'}
                      </td>
                    </>
                  )}
                  {showLateColumn && (
                    <>
                      <td className="border border-black text-center font-mono font-bold px-1 py-1.5 whitespace-nowrap text-amber-900">
                        {grandTotals.lateMinutes > 0 ? `${grandTotals.lateMinutes} mnt` : '-'}
                      </td>
                      <td className="border border-black text-right font-mono font-bold pr-1 py-1.5 whitespace-nowrap text-amber-800">
                        {grandTotals.lateDeduction > 0 ? grandTotals.lateDeduction.toLocaleString('id-ID') : ''}
                      </td>
                    </>
                  )}
                  <td className="border border-black text-right font-mono font-bold pr-1 py-1.5 whitespace-nowrap text-rose-800">
                    {grandTotals.alpaDeduction > 0 ? grandTotals.alpaDeduction.toLocaleString('id-ID') : '-'}
                  </td>
                  <td className="border border-black text-right font-mono font-black pr-1.5 py-1.5 whitespace-nowrap bg-rose-100 text-rose-900">
                    {grandTotals.totalPotongan > 0 ? `Rp ${grandTotals.totalPotongan.toLocaleString('id-ID')}` : '-'}
                  </td>
                  <td className="border border-black text-right font-mono font-black pr-1.5 py-1.5 whitespace-nowrap bg-emerald-200 text-emerald-950 text-[10px]">
                    Rp {grandTotals.gajiBersih.toLocaleString('id-ID')}
                  </td>
                </tr>
              </tbody>
            </table>
            </div>

            {/* FORMAL SIGNATURE BLOCK (GROUP-ADAPTIVE: SHIPMENT / RUMAH TANGGA / KARYAWAN TETAP / GABUNGAN) */}
            {selectedGroup === 'ALL' ? (
              <div className="sig-block grid grid-cols-3 gap-6 text-center mt-8 text-xs font-sans">
                <div className="space-y-16">
                  <div>
                    <p className="font-bold text-slate-900">Dibayarkan oleh :</p>
                  </div>
                  <div>
                    <p className="sig-name font-bold underline text-slate-900">TAKDIR</p>
                    <p className="text-[11px] font-bold text-slate-800">Administration</p>
                  </div>
                </div>
                <div className="space-y-16">
                  <div>
                    <p className="font-bold text-slate-900">Mengetahui :</p>
                  </div>
                  <div>
                    <p className="sig-name font-bold underline text-slate-900">ABD. RAHMAN</p>
                    <p className="text-[11px] font-bold text-slate-800">Mgr of Shiftment Management 2</p>
                  </div>
                </div>
                <div className="space-y-16">
                  <div>
                    <p className="font-bold text-slate-900">Mengetahui :</p>
                  </div>
                  <div>
                    <p className="sig-name font-bold underline text-slate-900">ZAM ZAM</p>
                    <p className="text-[11px] font-bold text-slate-800">Mgr Rumah Tangga</p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="sig-block grid grid-cols-2 gap-12 text-center mt-8 text-xs font-sans px-8">
                <div className="space-y-16">
                  <div>
                    <p className="font-bold text-slate-900">Dibuat / Dibayarkan oleh :</p>
                  </div>
                  <div>
                    <p className="sig-name font-bold underline text-slate-900">TAKDIR</p>
                    <p className="text-[11px] font-bold text-slate-800">Administration</p>
                  </div>
                </div>

                <div className="space-y-16">
                  <div>
                    <p className="font-bold text-slate-900">Mengetahui :</p>
                  </div>
                  <div>
                    <p className="sig-name font-bold underline text-slate-900">
                      {selectedGroup === 'RUMAH TANGGA'
                        ? 'ZAM ZAM'
                        : selectedGroup === 'KARYAWAN TETAP'
                          ? 'RESKI FAISAL / ALAM AS SIMPUANG AGO, S.Sos'
                          : 'ABD. RAHMAN'}
                    </p>
                    <p className="text-[11px] font-bold text-slate-800">
                      {selectedGroup === 'RUMAH TANGGA'
                        ? 'Mgr Rumah Tangga'
                        : selectedGroup === 'KARYAWAN TETAP'
                          ? 'Pimpinan / Direktur Utama PT. FAWWAZ RESKI PERWIRA'
                          : 'Mgr of Shiftment Management 2'}
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
    </div>
  );

  if (embedded) {
    return open ? innerContent : null;
  }

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-[96vw] w-[1400px] max-h-[94vh] rounded-2xl p-0 overflow-y-auto border border-border shadow-2xl">
        {innerContent}
      </DialogContent>
    </Dialog>
  );
};

