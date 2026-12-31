import React, { useState, useMemo, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Coins,
  FileSpreadsheet,
  FileText,
  Search,
  ShieldCheck,
  TrendingUp,
  Clock,
  Layers,
  Building2,
  Users,
  CheckCircle2,
  Calendar,
  Briefcase,
  AlertTriangle,
  UserCheck,
  Percent,
  CalendarDays,
  Sparkles,
  Download,
  RefreshCw,
} from 'lucide-react';
import { UserProfile, OvertimeRecord, AttendanceRecord, EmployeeSchedule, LeaveRequest, isOfficialFrEmployee, getEmployeeCategoryGroup } from '@/types/hrm';
import {
  aggregateFrpGroupPayroll,
  calculateFrpEmployeeRealtimePay,
  countWeekdaysInMonth,
  formatYearMonthId,
  getNextYearMonth,
  getPreviousYearMonth,
} from '@/lib/frpPayrollCalculations';
import { useKaryawanTetapWorkdays } from '@/lib/karyawanTetapWorkdays';
import { getTodayDateStr } from '@/services/hrmService';
import { toast } from 'sonner';
import { HrmTimeSheetPdfModal } from '@/components/hrm/HrmTimeSheetPdfModal';
import { HrmSplMultiplierMatrixModal } from '@/components/hrm/HrmSplMultiplierMatrixModal';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  users: UserProfile[];
  overtimes: OvertimeRecord[];
  attendances?: AttendanceRecord[];
  schedules?: EmployeeSchedule[];
  leaves?: LeaveRequest[];
  initialMonth?: string;
  initialGroup?: 'ALL' | 'SHIPMENT' | 'RUMAH TANGGA' | 'KARYAWAN TETAP';
}

const getOpGroupBadgeLabel = (grp: string) =>
  grp === 'KARYAWAN TETAP' ? 'Tetap (140rb/hr)' : grp === 'SHIPMENT' ? 'Shipment' : 'Wisma';

const getOpGroupFullLabel = (grp: string) =>
  grp === 'KARYAWAN TETAP'
    ? '3 Karyawan Tetap (Rp 140rb/hr)'
    : grp === 'SHIPMENT'
    ? '47 Shiftman Lapangan'
    : '33 Wisma Biring Ere';

const getOpGroupBadgeClass = (grp: string) =>
  grp === 'KARYAWAN TETAP'
    ? 'bg-purple-500/10 text-purple-700 dark:text-purple-300 border-purple-500/20'
    : grp === 'SHIPMENT'
    ? 'bg-blue-500/10 text-blue-700 dark:text-blue-300 border-blue-500/20'
    : 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20';

export const HrmMonthlyFinancialRecapModal: React.FC<Props> = ({
  isOpen,
  onClose,
  users,
  overtimes: initialOvertimes,
  attendances = [],
  schedules = [],
  leaves = [],
  initialMonth,
  initialGroup,
}) => {
  const todayStr = getTodayDateStr();
  const currentMonthStr = todayStr.slice(0, 7); // 'YYYY-MM'

  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState<'attendance_matrix' | 'budget_80' | 'employee_overtime' | 'payroll_recap' | 'division_overtime'>('payroll_recap');
  const [selectedMonth, setSelectedMonth] = useState<string>(initialMonth || currentMonthStr);
  const [search, setSearch] = useState('');
  const [selectedGroup, setSelectedGroup] = useState<'ALL' | 'SHIPMENT' | 'RUMAH TANGGA' | 'KARYAWAN TETAP'>(initialGroup || 'ALL');
  const [filterOnlyWithOvertime, setFilterOnlyWithOvertime] = useState<boolean>(false);
  const [timeSheetOpen, setTimeSheetOpen] = useState(false);
  const [splMatrixOpen, setSplMatrixOpen] = useState(false);

  // Live overtimes, live PostgreSQL payroll slips & synced PT FRP next-month payroll projection
  const [liveOvertimes, setLiveOvertimes] = useState<any[]>(initialOvertimes || []);
  const [livePayrollPeriods, setLivePayrollPeriods] = useState<any[]>([]);
  const [livePayrollSlips, setLivePayrollSlips] = useState<any[]>([]);
  const [syncedNextArrears, setSyncedNextArrears] = useState<any>(null);
  const [syncedArrearsRecap, setSyncedArrearsRecap] = useState<any>(null);
  const [regeneratingPayroll, setRegeneratingPayroll] = useState(false);

  const refreshPayrollData = async () => {
    const ts = Date.now();
    const [perRes, slipRes] = await Promise.all([
      fetch(`/api/payroll/periods?_t=${ts}`, { cache: 'no-store' }).then((r) => r.json()).catch(() => null),
      fetch(`/api/payroll/slips?_t=${ts}`, { cache: 'no-store' }).then((r) => r.json()).catch(() => null),
    ]);
    if (perRes?.success && Array.isArray(perRes.data)) setLivePayrollPeriods(perRes.data);
    if (slipRes?.success && Array.isArray(slipRes.data)) setLivePayrollSlips(slipRes.data);
  };

  // Periode gaji bulan terpilih + penanda perlu generate ulang (presensi berubah setelah slip dibuat)
  const selectedPayrollPeriod = useMemo(() => {
    const [selY, selM] = selectedMonth.split('-').map(Number);
    return livePayrollPeriods.find((p: any) => Number(p.year) === selY && Number(p.month) === selM) || null;
  }, [livePayrollPeriods, selectedMonth]);
  const needsPayrollRegen = Boolean(
    selectedPayrollPeriod?.needs_regeneration &&
    String(selectedPayrollPeriod?.status) !== 'paid' &&
    Number(selectedPayrollPeriod?.actual_slip_count || 0) > 0
  );

  const handleRegeneratePayroll = async () => {
    if (!selectedPayrollPeriod || regeneratingPayroll) return;
    setRegeneratingPayroll(true);
    try {
      const res = await fetch(`/api/payroll/periods/${selectedPayrollPeriod.id}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const json = await res.json().catch(() => null);
      if (!json?.success) throw new Error(json?.error || 'Gagal generate ulang slip');
      await refreshPayrollData();
      window.dispatchEvent(new CustomEvent('hrm_data_updated'));
      toast.success(`Slip gaji ${selectedMonthLabel} berhasil disinkronkan ulang.`);
    } catch (e: any) {
      toast.error(e?.message || 'Gagal generate ulang slip');
    } finally {
      setRegeneratingPayroll(false);
    }
  };

  // Muat ulang periode & slip saat ada perubahan presensi (mis. admin mengedit presensi di tab lain)
  useEffect(() => {
    if (!isOpen) return;
    const handler = () => { refreshPayrollData(); };
    window.addEventListener('hrm_attendance_updated', handler);
    window.addEventListener('hrm_leave_updated', handler);
    return () => {
      window.removeEventListener('hrm_attendance_updated', handler);
      window.removeEventListener('hrm_leave_updated', handler);
    };
  }, [isOpen]);

  // Sinkronisasi prop initialOvertimes jika berubah
  useEffect(() => {
    if (initialOvertimes && initialOvertimes.length > 0) {
      setLiveOvertimes(initialOvertimes);
    }
  }, [initialOvertimes]);

  // Fetch data lembur, periode gaji, & slip gaji terbaru dari PostgreSQL saat modal dibuka
  useEffect(() => {
    if (isOpen) {
      if (initialMonth) setSelectedMonth(initialMonth);
      if (initialGroup) setSelectedGroup(initialGroup);
      const ts = Date.now();
      Promise.all([
        fetch(`/api/overtime?_t=${ts}`).then((r) => r.json()).catch(() => null),
        fetch(`/api/payroll/periods?_t=${ts}`).then((r) => r.json()).catch(() => null),
        fetch(`/api/payroll/slips?_t=${ts}`).then((r) => r.json()).catch(() => null),
      ]).then(([otRes, perRes, slipRes]) => {
        if (otRes?.success && Array.isArray(otRes.data)) {
          setLiveOvertimes(otRes.data);
        }
        if (perRes?.success && Array.isArray(perRes.data)) {
          setLivePayrollPeriods(perRes.data);
        }
        if (slipRes?.success && Array.isArray(slipRes.data)) {
          setLivePayrollSlips(slipRes.data);
        }
      });
    }
  }, [isOpen, initialMonth, initialGroup]);

  // Bulan Mundur (N-1) & Bulan Berikutnya (N+1) untuk sinkronisasi pembayaran lembur PT FRP
  const arrearsMonth = useMemo(() => getPreviousYearMonth(selectedMonth), [selectedMonth]);
  const nextPayrollMonth = useMemo(() => getNextYearMonth(selectedMonth), [selectedMonth]);
  const selectedMonthShort = useMemo(() => formatYearMonthId(selectedMonth, true), [selectedMonth]);
  const arrearsMonthLabel = useMemo(() => formatYearMonthId(arrearsMonth), [arrearsMonth]);
  const arrearsMonthShort = useMemo(() => formatYearMonthId(arrearsMonth, true), [arrearsMonth]);
  const nextMonthLabel = useMemo(() => formatYearMonthId(nextPayrollMonth), [nextPayrollMonth]);
  const nextMonthShort = useMemo(() => formatYearMonthId(nextPayrollMonth, true), [nextPayrollMonth]);

  const [timesheetAttSummary, setTimesheetAttSummary] = useState<Record<string, { totalHadir: number; countA: number; countSK: number; countI: number; countCT: number }>>({});

  // Rekap lembur resmi server untuk payroll bulan terpilih (sumber lembur N-1 = arrearsMonth)
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setSyncedArrearsRecap(null);
    fetch(`/api/overtime/payroll-arrears-recap?payrollMonth=${encodeURIComponent(selectedMonth)}`)
      .then((r) => r.json())
      .then((res) => {
        if (!cancelled && res?.success && res.data) {
          setSyncedArrearsRecap(res.data);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isOpen, selectedMonth]);

  // Map hasil kalkulasi resmi server per karyawan (userId & NIP)
  const buildRecapEmployeeMap = (recap: any, expectedPayrollMonth: string) => {
    const map = new Map<string, any>();
    if (!recap || recap.payrollMonth !== expectedPayrollMonth || !Array.isArray(recap.employees)) return map;
    recap.employees.forEach((e: any) => {
      if (e.userId) map.set(String(e.userId), e);
      if (e.nip) map.set(String(e.nip).replace(/[\s.]/g, '').toUpperCase(), e);
    });
    return map;
  };
  const arrearsRecapMap = useMemo(
    () => buildRecapEmployeeMap(syncedArrearsRecap, selectedMonth),
    [syncedArrearsRecap, selectedMonth]
  );
  const nextRecapMap = useMemo(
    () => buildRecapEmployeeMap(syncedNextArrears, nextPayrollMonth),
    [syncedNextArrears, nextPayrollMonth]
  );

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    fetch(`/api/overtime/payroll-arrears-recap?payrollMonth=${encodeURIComponent(nextPayrollMonth)}`)
      .then((r) => r.json())
      .then((res) => {
        if (!cancelled && res?.success && res.data) {
          setSyncedNextArrears(res.data);
        }
      })
      .catch(() => {});
    const loadAttendanceSummary = () => {
      fetch(`/api/timesheet/attendance-summary?month=${encodeURIComponent(selectedMonth)}&_t=${Date.now()}`, { cache: 'no-store' })
        .then((r) => r.json())
        .then((res) => {
          if (!cancelled && res?.success && res.data?.byUserId) {
            setTimesheetAttSummary(res.data.byUserId);
          }
        })
        .catch(() => {});
    };
    loadAttendanceSummary();
    const handleAttSync = () => {
      if (!cancelled) loadAttendanceSummary();
    };
    window.addEventListener('hrm_attendance_updated', handleAttSync);
    window.addEventListener('hrm_leave_updated', handleAttSync);
    window.addEventListener('hrm_data_updated', handleAttSync);
    return () => {
      cancelled = true;
      window.removeEventListener('hrm_attendance_updated', handleAttSync);
      window.removeEventListener('hrm_leave_updated', handleAttSync);
      window.removeEventListener('hrm_data_updated', handleAttSync);
    };
  }, [isOpen, nextPayrollMonth, selectedMonth]);

  // Format label bulan terpilih (contoh: "November 2026")
  const selectedMonthLabel = useMemo(() => {
    try {
      const [y, m] = selectedMonth.split('-').map(Number);
      const dt = new Date(y, m - 1, 1);
      return dt.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
    } catch {
      return selectedMonth;
    }
  }, [selectedMonth]);

  // Filter 80 Karyawan Resmi Operasional Sah PT FRP
  const officialEmps = useMemo(() => {
    return users.filter((u) => u.isActive && isOfficialFrEmployee(u));
  }, [users]);

  // Helper normalisasi record lembur (PostgreSQL snake_case & camelCase)
  const normalizedOvertimes = useMemo(() => {
    return (liveOvertimes || []).map((o: any) => ({
      ...o,
      id: o.id,
      userId: o.userId || o.user_id,
      userNip: o.userNip || o.user_nip || o.employeeNip,
      userName: o.userName || o.user_name,
      divisionName: o.divisionName || o.division_name,
      date: String(o.date || o.overtimeDate || o.overtime_date || o.createdAt || o.created_at || '').slice(0, 10),
      startTime: o.startTime || o.start_time,
      endTime: o.endTime || o.end_time,
      durationHours: Number(o.durationHours || o.duration_hours || 0),
      approvedHours: Number(o.approvedHours ?? o.approved_hours ?? o.durationHours ?? o.duration_hours ?? 0),
      compensationAmount: Number(o.compensationAmount ?? o.compensation_amount ?? o.totalPay ?? o.total_pay ?? 0),
      taskDescription: o.taskDescription || o.task_description || '',
      status: o.status || 'pending',
      source: o.source || '',
    }));
  }, [liveOvertimes]);

  // Map Slip Gaji resmi PostgreSQL per userId untuk bulan terpilih (selectedMonth) & bulan pembayaran berikutnya (nextPayrollMonth)
  const { selectedMonthSlipsMap, nextMonthSlipsMap, hasAuthoritativeSlips, hasNextMonthSlips } = useMemo(() => {
    const [selY, selM] = selectedMonth.split('-').map(Number);
    const [nxtY, nxtM] = nextPayrollMonth.split('-').map(Number);
    const selPeriod = livePayrollPeriods.find((p: any) => Number(p.year) === selY && Number(p.month) === selM);
    const nxtPeriod = livePayrollPeriods.find((p: any) => Number(p.year) === nxtY && Number(p.month) === nxtM);

    const selMap = new Map<string, any>();
    const nxtMap = new Map<string, any>();
    livePayrollSlips.forEach((s: any) => {
      if (selPeriod && s.period_id === selPeriod.id) {
        if (s.user_id) selMap.set(String(s.user_id), s);
        if (s.employee_nip) selMap.set(String(s.employee_nip).replace(/[\s.]/g, '').toUpperCase(), s);
      }
      if (nxtPeriod && s.period_id === nxtPeriod.id) {
        if (s.user_id) nxtMap.set(String(s.user_id), s);
        if (s.employee_nip) nxtMap.set(String(s.employee_nip).replace(/[\s.]/g, '').toUpperCase(), s);
      }
    });
    return {
      selectedMonthSlipsMap: selMap,
      nextMonthSlipsMap: nxtMap,
      hasAuthoritativeSlips: selMap.size > 0,
      hasNextMonthSlips: nxtMap.size > 0,
    };
  }, [livePayrollPeriods, livePayrollSlips, selectedMonth, nextPayrollMonth]);

  // ─── 1. PERHITUNGAN LENGKAP DETAIL BULANAN PER KARYAWAN ───
  const tetapWorkdaysVersion = useKaryawanTetapWorkdays();
  const employeeFinancialList = useMemo(() => {
    return officialEmps.map((u, idx) => {
      const cat = getEmployeeCategoryGroup(u);
      const isWisma = cat === 'RUMAH TANGGA';
      const opGroup: 'RUMAH TANGGA' | 'SHIPMENT' | 'KARYAWAN TETAP' =
        cat === 'KARYAWAN TETAP' ? 'KARYAWAN TETAP' : isWisma ? 'RUMAH TANGGA' : 'SHIPMENT';

      const isFaceEnrolled = Boolean(
        u.isFaceEnrolled ||
        u.faceEnrolledPhoto ||
        (u.faceDescriptor && (u.faceDescriptor as any).length > 0) ||
        (u as any).is_face_enrolled
      );

      // Normalisasi NIP untuk pencocokan presensi
      const uNipNorm = (u.nip || '').replace(/[\s.]/g, '').toUpperCase();

      // Filter presensi karyawan di bulan terpilih
      const userMonthAtts = attendances.filter((a) => {
        const aNipNorm = (a.userNip || '').replace(/[\s.]/g, '').toUpperCase();
        const isUserMatch =
          (a.userId && u.id && a.userId === u.id) ||
          (uNipNorm && aNipNorm && uNipNorm === aNipNorm) ||
          a.userId === u.nip ||
          (a.userNip && a.userNip === u.nip);
        const aDate = a.attendanceDate || (a as any).date;
        return isUserMatch && aDate && aDate.startsWith(selectedMonth);
      });

      // Filter Cuti & Sakit dari data Leaves yang telah disetujui untuk bulan terpilih
      const userMonthLeaves = leaves.filter((l) => {
        const lNipNorm = ((l as any).userNip || '').replace(/[\s.]/g, '').toUpperCase();
        const isUserMatch =
          (l.userId && u.id && l.userId === u.id) ||
          (uNipNorm && lNipNorm && uNipNorm === lNipNorm) ||
          l.userId === u.nip ||
          ((l as any).userNip && (l as any).userNip === u.nip);
        const inMonth = (l.startDate && l.startDate.startsWith(selectedMonth)) || (l.endDate && l.endDate.startsWith(selectedMonth));
        return isUserMatch && inMonth && l.status === 'approved';
      });

      // Hitung Hari Cuti, Sakit, Izin bebas duplikasi tanggal
      const cutiDates = new Set<string>();
      const sakitDates = new Set<string>();
      const izinDates = new Set<string>();
      const hadirDates = new Set<string>();
      const telatDates = new Set<string>();
      let totalLateMinutes = 0;

      userMonthAtts.forEach((a) => {
        const dt = a.attendanceDate || (a as any).date;
        if (!dt) return;
        if (a.clockIn || a.status === 'hadir' || a.status === 'terlambat') {
          hadirDates.add(dt);
        }
        if (a.status === 'terlambat' || (a.lateMinutes && a.lateMinutes > 0)) {
          telatDates.add(dt);
          totalLateMinutes += Number(a.lateMinutes || 0);
        }
        if (a.status === 'cuti') cutiDates.add(dt);
        if (a.status === 'sakit') sakitDates.add(dt);
        if (a.status === 'izin') izinDates.add(dt);
      });

      userMonthLeaves.forEach((l) => {
        const type = (l.leaveType || '').toLowerCase();
        try {
          const start = new Date(l.startDate);
          const end = new Date(l.endDate);
          for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
            const ymd = d.toISOString().slice(0, 10);
            if (ymd.startsWith(selectedMonth)) {
              if (type === 'sakit') {
                sakitDates.add(ymd);
              } else if (type === 'izin') {
                izinDates.add(ymd);
              } else {
                cutiDates.add(ymd);
              }
            }
          }
        } catch (e) {
          console.warn('Error parsing leave dates:', e);
        }
      });

      const hadirCount = hadirDates.size;
      const telatCount = telatDates.size;
      const tepatWaktuCount = Math.max(0, hadirCount - telatCount);
      const cutiCount = cutiDates.size;
      const sakitCount = sakitDates.size;
      const izinCount = izinDates.size;

      // Alpa dihitung dari presensi status alpa/mangkir
      const alpaCount = userMonthAtts.filter(
        (a) => a.status === 'alpa' || a.status === 'alfa' || (a as any).absentSubtype === 'mangkir'
      ).length;

      // Libur / OFF
      const offCount = userMonthAtts.filter(
        (a) => a.status === 'off' || (a as any).absentSubtype === 'off'
      ).length;

      // Persentase Kehadiran & Rasio Disiplin
      const totalEvaluatedDays = hadirCount + alpaCount + izinCount + sakitCount;
      const attendanceRate = totalEvaluatedDays > 0 ? Math.round((hadirCount / totalEvaluatedDays) * 100) : (isFaceEnrolled ? 100 : 0);
      const punctualityRate = hadirCount > 0 ? Math.round((tepatWaktuCount / hadirCount) * 100) : 100;

      // Kuota Cuti (Baku 12 Hari - Use-It-Or-Lose-It)
      const annualLeaveQuota = 12;
      const remainingLeave = Math.max(0, annualLeaveQuota - cutiCount);

      // ── Lembur Bulan Terpilih (Realisasi Kerja Bulan N -> Dibayar N+1; Karyawan Tetap = 0) ──
      const userMonthOts = opGroup === 'KARYAWAN TETAP'
        ? []
        : normalizedOvertimes.filter(
            (o) => (o.userId === u.id || o.userNip === u.nip) && o.date.startsWith(selectedMonth) && (o.status === 'approved' || o.status === 'completed')
          );
      const monthOtHours = userMonthOts.reduce((sum, o) => sum + o.approvedHours, 0);
      const monthOtPay = userMonthOts.reduce(
        (sum, o) => sum + (o.compensationAmount || (o.approvedHours * 23381.79)),
        0
      );
      const spklCount = userMonthOts.length;

      // ── Lembur Bulan Mundur (N-1 -> Dibayarkan pada Payroll Bulan Terpilih N; Karyawan Tetap = 0) ──
      const userArrearsOts = opGroup === 'KARYAWAN TETAP'
        ? []
        : normalizedOvertimes.filter(
            (o) => (o.userId === u.id || o.userNip === u.nip) && o.date.startsWith(arrearsMonth) && (o.status === 'approved' || o.status === 'completed')
          );
      const arrearsOtHours = userArrearsOts.reduce((sum, o) => sum + o.approvedHours, 0);
      const arrearsOtPay = userArrearsOts.reduce(
        (sum, o) => sum + (o.compensationAmount || (o.approvedHours * 23381.79)),
        0
      );
      const arrearsSpklCount = userArrearsOts.length;

      // Rincian string per tanggal lembur
      const otDateDetails = opGroup === 'KARYAWAN TETAP'
        ? 'Non-Lembur'
        : userMonthOts
            .map((o) => `${o.date.slice(8, 10)} ${selectedMonthLabel.slice(0, 3)}: ${o.approvedHours}J (Rp ${Math.round(o.compensationAmount || (o.approvedHours * 23381.79)).toLocaleString('id-ID')})`)
            .join(', ');

      // ── Lembur Hari Ini (Live Overtime jika selectedMonth adalah bulan berjalan) ──
      const todayApprovedOts = opGroup === 'KARYAWAN TETAP'
        ? []
        : normalizedOvertimes.filter(
            (o) => (o.userId === u.id || o.userNip === u.nip) && o.date === todayStr && (o.status === 'approved' || o.status === 'completed')
          );
      const todayOtHours = todayApprovedOts.reduce((sum, o) => sum + o.approvedHours, 0);
      const todayOtPay = todayApprovedOts.reduce(
        (sum, o) => sum + (o.compensationAmount || (o.approvedHours * 23381.79)),
        0
      );
      const isTodayRelief = todayApprovedOts.some(
        (o) => o.source === 'shift_relief' || o.source === 'relief_duty'
      );

      // ── Jadwal Shift Hari Ini ──
      const userSched = schedules.find((s) => s.userId === u.id && s.scheduleDate === todayStr);
      const shiftName = userSched?.shiftName || u.shiftName || 'Day Shift (07:30 - 16:30)';
      const isShiftOff = userSched?.isOff === true || userSched?.shiftCode === 'OFF';

      // ── Standar Remunerasi Resmi PT FRP (Sinkron 100% dengan Slip Gaji PostgreSQL) ──
      // Prioritas 1: Jika bulan terpilih sudah memiliki Slip Gaji resmi di hrm_payroll_slips (mis. November 2026),
      //              gunakan angka persis dari Slip Gaji (Upah Pokok, Pesangon, Lembur N-1, BPJS 1%/3%/Keluarga, Pot. Lain, THP).
      // Prioritas 2: Jika bulan terpilih belum punya slip (mis. Oktober 2026), gunakan perhitungan real-time;
      //              khusus Lembur bulan terpilih (Oktober 2026), jika slip bulan berikutnya (November 2026) sudah terbit,
      //              sinkronkan nominal lembur bulan terpilih dengan angka final di slip pembayaran berikutnya!
      const authSlip = selectedMonthSlipsMap.get(String(u.id)) || selectedMonthSlipsMap.get(uNipNorm) || null;
      const nextMonthSlip = nextMonthSlipsMap.get(String(u.id)) || nextMonthSlipsMap.get(uNipNorm) || null;

      const payCalc = calculateFrpEmployeeRealtimePay({
        user: u,
        month: selectedMonth,
        attendances,
        monthOvertimePay: Math.round(arrearsOtPay),
      });

      const baseSalary = authSlip ? Number(authSlip.base_salary || 0) : payCalc.baseSalary;
      const pesangonAmount = authSlip
        ? Number(authSlip.pesangon_amount || 0)
        : (opGroup === 'SHIPMENT' ? Math.round(baseSalary / 12) : 0);
      // Data resmi hasil mesin kalkulasi server (pengali SPL, potongan istirahat, plafon grup)
      const serverArrearsEmp = arrearsRecapMap.get(String(u.id)) || arrearsRecapMap.get(uNipNorm) || null;
      const serverNextEmp = nextRecapMap.get(String(u.id)) || nextRecapMap.get(uNipNorm) || null;
      const effectiveArrearsOtPay = authSlip
        ? Number(authSlip.total_overtime_pay || 0)
        : serverArrearsEmp
        ? Math.round(Number(serverArrearsEmp.calculatedPay || 0))
        : Math.round(arrearsOtPay);
      const effectiveArrearsOtHours = serverArrearsEmp
        ? Number(serverArrearsEmp.rawApprovedHours || 0)
        : arrearsOtHours;
      const effectiveArrearsSpklCount = serverArrearsEmp
        ? Number(serverArrearsEmp.spklApprovedCount || 0)
        : arrearsSpklCount;
      const effectiveMonthOtPay = nextMonthSlip
        ? Number(nextMonthSlip.total_overtime_pay || 0)
        : serverNextEmp
        ? Math.round(Number(serverNextEmp.calculatedPay || 0))
        : Math.round(monthOtPay);
      const effectiveMonthOtHours = serverNextEmp
        ? Number(serverNextEmp.rawApprovedHours || 0)
        : monthOtHours;
      const effectiveSpklCount = serverNextEmp
        ? Number(serverNextEmp.spklApprovedCount || 0)
        : spklCount;
      const bpjsTk = authSlip ? Number(authSlip.bpjs_ketenagakerjaan_deduction || 0) : payCalc.bpjsTk;
      const bpjsKes = authSlip ? Number(authSlip.bpjs_kesehatan_deduction || 0) : payCalc.bpjsKes;
      const bpjsKesKeluarga = authSlip ? Number(authSlip.bpjs_kesehatan_keluarga_deduction || 0) : 0;
      const totalBpjs = bpjsTk + bpjsKes + bpjsKesKeluarga;
      const lateDeduction = authSlip ? Number(authSlip.late_deduction || 0) : 0;
      const alpaDeduction = authSlip ? Number(authSlip.absence_deduction || 0) : payCalc.alpaDeduction;
      const arrearsAbsenceDeduction = authSlip ? Number(authSlip.arrears_absence_deduction || 0) : 0;
      const arrearsAbsenceDays = authSlip ? Number(authSlip.arrears_absence_days || 0) : 0;
      const otherDeduction = lateDeduction + alpaDeduction + arrearsAbsenceDeduction;
      const totalDeductions = authSlip ? Number(authSlip.total_deductions || 0) : (totalBpjs + otherDeduction);
      const netSalary = authSlip
        ? Number(authSlip.net_salary || 0)
        : Math.max(0, baseSalary + pesangonAmount + effectiveArrearsOtPay - totalDeductions);

      return {
        sequenceNo: idx + 1,
        userId: u.id,
        name: u.fullName,
        nip: u.nip,
        divisionName: u.divisionName || (isWisma ? 'Wisma Biring Ere' : 'Shiftman Lapangan'),
        opGroup,
        isFaceEnrolled,
        shiftName: isShiftOff ? 'Libur / OFF' : shiftName,
        isShiftOff,
        hadirCount,
        tepatWaktuCount,
        telatCount,
        totalLateMinutes,
        cutiCount,
        remainingLeave,
        sakitCount,
        izinCount,
        alpaCount,
        offCount,
        attendanceRate,
        punctualityRate,
        todayOtHours,
        todayOtPay: Math.round(todayOtPay),
        isTodayRelief,
        monthOtHours: effectiveMonthOtHours,
        monthOtPay: effectiveMonthOtPay,
        spklCount: effectiveSpklCount,
        arrearsOtHours: effectiveArrearsOtHours,
        arrearsOtPay: effectiveArrearsOtPay,
        arrearsSpklCount: effectiveArrearsSpklCount,
        otDateDetails: otDateDetails || '-',
        rawOts: userMonthOts,
        baseSalary,
        pesangonAmount,
        bpjsTk,
        bpjsKes,
        bpjsKesKeluarga,
        totalBpjs,
        lateDeduction,
        alpaDeduction,
        arrearsAbsenceDeduction,
        arrearsAbsenceDays,
        otherDeduction,
        totalDeductions,
        netSalary,
        hasSlipSync: Boolean(authSlip),
      };
    });
  }, [officialEmps, normalizedOvertimes, schedules, attendances, leaves, todayStr, selectedMonth, arrearsMonth, selectedMonthLabel, selectedMonthSlipsMap, nextMonthSlipsMap, arrearsRecapMap, nextRecapMap, tetapWorkdaysVersion]);

  // ─── 2. REKAPAN LEMBUR & KINERJA PER KELOMPOK (3 KELOMPOK RESMI PT FRP) ───
  const divisionRecap = useMemo(() => {
    const GROUP_DEFS: Array<{ key: 'SHIPMENT' | 'RUMAH TANGGA' | 'KARYAWAN TETAP'; label: string }> = [
      { key: 'SHIPMENT', label: 'Shipment (FR07034–FR07080)' },
      { key: 'RUMAH TANGGA', label: 'Rumah Tangga (FR07001–FR07033)' },
      { key: 'KARYAWAN TETAP', label: 'Karyawan Tetap (Aslam, Samsi, Takdir)' },
    ];

    return GROUP_DEFS.map((grp) => {
      const members = employeeFinancialList.filter((emp) => emp.opGroup === grp.key);
      const isNonOt = grp.key === 'KARYAWAN TETAP';
      let hadirSum = 0;
      let telatSum = 0;
      let overtimeEmployeeCount = 0;
      let totalSpklCount = 0;
      let totalHours = 0;
      let totalPay = 0;
      let totalBaseSalary = 0;
      let totalPesangon = 0;
      let totalArrearsOtPay = 0;
      let totalDeductions = 0;
      let totalNetSalary = 0;

      members.forEach((emp) => {
        hadirSum += emp.hadirCount;
        telatSum += emp.telatCount;
        totalBaseSalary += emp.baseSalary;
        totalPesangon += emp.pesangonAmount;
        totalArrearsOtPay += emp.arrearsOtPay;
        totalDeductions += emp.totalDeductions;
        totalNetSalary += emp.netSalary;
        if (!isNonOt && (emp.monthOtHours > 0 || emp.monthOtPay > 0)) {
          overtimeEmployeeCount += 1;
          totalSpklCount += emp.spklCount;
          totalHours += emp.monthOtHours;
          totalPay += emp.monthOtPay;
        }
      });

      return {
        divisionName: grp.label,
        opGroup: grp.key,
        totalEmployees: members.length,
        hadirSum,
        telatSum,
        overtimeEmployeeCount,
        totalSpklCount,
        totalHours: Number(totalHours.toFixed(1)),
        totalPay,
        totalBaseSalary,
        totalPesangon,
        totalArrearsOtPay,
        totalDeductions,
        totalNetSalary,
      };
    });
  }, [employeeFinancialList]);

  // Filter list karyawan sesuai pencarian dan grup
  const filteredList = useMemo(() => {
    return employeeFinancialList.filter((item) => {
      const matchGroup = selectedGroup === 'ALL' || item.opGroup === selectedGroup;
      const q = search.toLowerCase();
      const matchSearch =
        !q ||
        item.name.toLowerCase().includes(q) ||
        item.nip.toLowerCase().includes(q) ||
        item.divisionName.toLowerCase().includes(q);
      return matchGroup && matchSearch;
    });
  }, [employeeFinancialList, selectedGroup, search]);

  // Filter list karyawan untuk Tab Lembur
  const filteredEmployees = useMemo(() => {
    return employeeFinancialList.filter((item) => {
      const matchGroup = selectedGroup === 'ALL' || item.opGroup === selectedGroup;
      const q = search.toLowerCase();
      const matchSearch =
        !q ||
        item.name.toLowerCase().includes(q) ||
        item.nip.toLowerCase().includes(q) ||
        item.divisionName.toLowerCase().includes(q);
      const matchOtOnly = !filterOnlyWithOvertime || item.monthOtHours > 0;
      return matchGroup && matchSearch && matchOtOnly;
    });
  }, [employeeFinancialList, selectedGroup, search, filterOnlyWithOvertime]);

  // Filter divisi
  const filteredDivisions = useMemo(() => {
    const q = search.toLowerCase();
    return divisionRecap.filter((d) => {
      const matchGroup = selectedGroup === 'ALL' || d.opGroup === selectedGroup;
      const matchSearch = !q || d.divisionName.toLowerCase().includes(q) || d.opGroup.toLowerCase().includes(q);
      return matchGroup && matchSearch;
    });
  }, [divisionRecap, selectedGroup, search]);

  // Agregasi Finansial Seluruh Karyawan & Budget Monitoring PT FRP
  const summary = useMemo(() => {
    const TOTAL_BUDGET_CAP = 69000000;
    const SHIPMENT_BUDGET_CAP = 65000000;
    const WISMA_BUDGET_CAP = 4000000;

    let totalBaseSal = 0;
    let totalBpjs = 0;
    let totalAlpaDed = 0;
    let totalOtPay = 0;
    let totalOtHours = 0;
    let totalArrearsOtPay = 0;
    let totalArrearsOtHours = 0;
    let totalNetSal = 0;
    let totalSpklCount = 0;
    let employeesWithOtCount = 0;

    let shipmentOtPay = 0;
    let shipmentOtHours = 0;
    let wismaOtPay = 0;
    let wismaOtHours = 0;

    let totalHadirDays = 0;
    let totalTelatDays = 0;
    let totalTelatMinutes = 0;
    let totalCutiDays = 0;
    let totalSakitDays = 0;
    let totalIzinDays = 0;
    let totalAlpaDays = 0;

    employeeFinancialList.forEach((row) => {
      totalBaseSal += row.baseSalary;
      totalBpjs += row.totalBpjs;
      totalAlpaDed += row.alpaDeduction;
      totalOtPay += row.monthOtPay;
      totalOtHours += row.monthOtHours;
      totalArrearsOtPay += row.arrearsOtPay;
      totalArrearsOtHours += row.arrearsOtHours;
      totalNetSal += row.netSalary;
      totalSpklCount += row.spklCount;

      totalHadirDays += row.hadirCount;
      totalTelatDays += row.telatCount;
      totalTelatMinutes += row.totalLateMinutes;
      totalCutiDays += row.cutiCount;
      totalSakitDays += row.sakitCount;
      totalIzinDays += row.izinCount;
      totalAlpaDays += row.alpaCount;

      if (row.monthOtHours > 0) {
        employeesWithOtCount += 1;
      }

      if (row.opGroup === 'RUMAH TANGGA') {
        wismaOtPay += row.monthOtPay;
        wismaOtHours += row.monthOtHours;
      } else if (row.opGroup === 'SHIPMENT') {
        shipmentOtPay += row.monthOtPay;
        shipmentOtHours += row.monthOtHours;
      }
    });

    const byGroup = aggregateFrpGroupPayroll(
      employeeFinancialList.map((row) => ({
        group: row.opGroup,
        baseSalary: row.baseSalary,
        totalBpjs: row.totalBpjs,
        alpaDeduction: row.alpaDeduction,
        overtimePay: row.arrearsOtPay,
        netSalary: row.netSalary,
      }))
    );
    const workdaysInMonth = countWeekdaysInMonth(selectedMonth);

    const totalBurnPct = Math.min(100, (totalOtPay / TOTAL_BUDGET_CAP) * 100);
    const shipmentBurnPct = Math.min(100, (shipmentOtPay / SHIPMENT_BUDGET_CAP) * 100);
    const wismaBurnPct = Math.min(100, (wismaOtPay / WISMA_BUDGET_CAP) * 100);

    const totalRemBudget = Math.max(0, TOTAL_BUDGET_CAP - totalOtPay);
    const shipmentRemBudget = Math.max(0, SHIPMENT_BUDGET_CAP - shipmentOtPay);
    const wismaRemBudget = Math.max(0, WISMA_BUDGET_CAP - wismaOtPay);

    const avgAttendanceRate = employeeFinancialList.length > 0
      ? Math.round(employeeFinancialList.reduce((s, i) => s + i.attendanceRate, 0) / employeeFinancialList.length)
      : 100;

    const avgPunctualityRate = employeeFinancialList.length > 0
      ? Math.round(employeeFinancialList.reduce((s, i) => s + i.punctualityRate, 0) / employeeFinancialList.length)
      : 100;

    return {
      TOTAL_BUDGET_CAP,
      SHIPMENT_BUDGET_CAP,
      WISMA_BUDGET_CAP,
      workdaysInMonth,
      byGroup,
      arrearsMonth,
      arrearsMonthLabel,
      arrearsMonthShort,
      selectedMonthShort,
      nextMonthShort,
      totalBaseSal,
      totalBpjs,
      totalAlpaDed,
      totalOtPay,
      totalOtHours,
      totalArrearsOtPay,
      totalArrearsOtHours,
      totalNetSal,
      totalSpklCount,
      employeesWithOtCount,
      shipmentOtPay,
      shipmentOtHours,
      wismaOtPay,
      wismaOtHours,
      totalBurnPct,
      shipmentBurnPct,
      wismaBurnPct,
      totalRemBudget,
      shipmentRemBudget,
      wismaRemBudget,
      isTotalOverBudget: totalOtPay >= TOTAL_BUDGET_CAP,
      isShipmentOverBudget: shipmentOtPay >= SHIPMENT_BUDGET_CAP,
      isWismaOverBudget: wismaOtPay >= WISMA_BUDGET_CAP,
      totalHadirDays,
      totalTelatDays,
      totalTelatMinutes,
      totalCutiDays,
      totalSakitDays,
      totalIzinDays,
      totalAlpaDays,
      avgAttendanceRate,
      avgPunctualityRate,
    };
  }, [employeeFinancialList, selectedMonth, arrearsMonth, arrearsMonthLabel, arrearsMonthShort, selectedMonthShort, nextMonthShort]);

  // ─── 3. MULTI-SHEET EXCEL EXPORT (5 LAPORAN LENGKAP DALAM 1 WORKBOOK) ───
  const handleExportExcel = () => {
    try {
      const workbook = XLSX.utils.book_new();

      // Sheet 1: Rekap Presensi & Kedisiplinan Bulanan
      const sheet1Rows = employeeFinancialList.map((item, idx) => ({
        No: idx + 1,
        NIP: item.nip,
        'Nama Karyawan': item.name,
        Divisi: item.divisionName,
        Grup: getOpGroupFullLabel(item.opGroup),
        'Status Wajah': item.isFaceEnrolled ? 'Terdaftar (Aktif)' : 'Belum Registrasi',
        'Hadir Tepat Waktu': item.tepatWaktuCount,
        'Terlambat (Kali)': item.telatCount,
        'Total Menit Telat': item.totalLateMinutes,
        'Cuti (Hari)': item.cutiCount,
        'Sisa Cuti Thn (Hari)': item.remainingLeave,
        'Sakit (Hari)': item.sakitCount,
        'Izin (Hari)': item.izinCount,
        'Alpa / Mangkir': item.alpaCount,
        'Libur / OFF': item.offCount,
        'Tingkat Kehadiran (%)': `${item.attendanceRate}%`,
        'Rasio Disiplin (%)': `${item.punctualityRate}%`,
      }));
      sheet1Rows.push({
        No: '' as any,
        NIP: 'TOTAL',
        'Nama Karyawan': `${employeeFinancialList.length} Personil Sah`,
        Divisi: '',
        Grup: '',
        'Status Wajah': '',
        'Hadir Tepat Waktu': employeeFinancialList.reduce((s, i) => s + i.tepatWaktuCount, 0),
        'Terlambat (Kali)': summary.totalTelatDays,
        'Total Menit Telat': summary.totalTelatMinutes,
        'Cuti (Hari)': summary.totalCutiDays,
        'Sisa Cuti Thn (Hari)': '' as any,
        'Sakit (Hari)': summary.totalSakitDays,
        'Izin (Hari)': summary.totalIzinDays,
        'Alpa / Mangkir': summary.totalAlpaDays,
        'Libur / OFF': employeeFinancialList.reduce((s, i) => s + i.offCount, 0),
        'Tingkat Kehadiran (%)': `${summary.avgAttendanceRate}%`,
        'Rasio Disiplin (%)': `${summary.avgPunctualityRate}%`,
      });
      const ws1 = XLSX.utils.json_to_sheet(sheet1Rows);
      XLSX.utils.book_append_sheet(workbook, ws1, 'Rekap_Presensi_Bulanan');

      // Sheet 2: Rekap Karyawan & Budget Efektif Rp 69 Jt
      const sheet2Rows = employeeFinancialList.map((item, idx) => ({
        No: idx + 1,
        NIP: item.nip,
        'Nama Karyawan': item.name,
        Divisi: item.divisionName,
        'Grup Operasional': getOpGroupFullLabel(item.opGroup),
        [`Jam Lembur Kerja ${selectedMonthShort} (-> Payroll ${nextMonthShort})`]: item.monthOtHours,
        [`Nominal Lembur Kerja ${selectedMonthShort} (Rp)`]: item.monthOtPay,
        [`Lembur N-1 Masuk Payroll (${arrearsMonthShort}) (Rp)`]: item.arrearsOtPay,
        'Gaji Pokok / Harian (Rp)': item.baseSalary,
        'BPJS Ketenagakerjaan 3% (Rp)': item.bpjsTk,
        'BPJS Kesehatan 1% (Rp)': item.bpjsKes,
        'Total Potongan BPJS (Rp)': item.totalBpjs,
        'Potongan Alpa (Rp)': item.alpaDeduction,
        'Potongan Alpa November 2026 (Rp)': item.arrearsAbsenceDeduction,
        'Estimasi Gaji Bersih Realtime (Rp)': item.netSalary,
      }));
      sheet2Rows.push({
        No: '' as any,
        NIP: 'GRAND TOTAL',
        'Nama Karyawan': `Total ${employeeFinancialList.length} Karyawan Sah`,
        Divisi: '',
        'Grup Operasional': '',
        [`Jam Lembur Kerja ${selectedMonthShort} (-> Payroll ${nextMonthShort})`]: summary.totalOtHours,
        [`Nominal Lembur Kerja ${selectedMonthShort} (Rp)`]: summary.totalOtPay,
        [`Lembur N-1 Masuk Payroll (${arrearsMonthShort}) (Rp)`]: summary.totalArrearsOtPay,
        'Gaji Pokok / Harian (Rp)': summary.totalBaseSal,
        'BPJS Ketenagakerjaan 3% (Rp)': employeeFinancialList.reduce((s, i) => s + i.bpjsTk, 0),
        'BPJS Kesehatan 1% (Rp)': employeeFinancialList.reduce((s, i) => s + i.bpjsKes, 0),
        'Total Potongan BPJS (Rp)': summary.totalBpjs,
        'Potongan Alpa (Rp)': summary.totalAlpaDed,
        'Potongan Alpa November 2026 (Rp)': employeeFinancialList.reduce((s, i) => s + (i.arrearsAbsenceDeduction || 0), 0),
        'Estimasi Gaji Bersih Realtime (Rp)': summary.totalNetSal,
      });
      const ws2 = XLSX.utils.json_to_sheet(sheet2Rows);
      XLSX.utils.book_append_sheet(workbook, ws2, 'Plafon_Lembur_69Jt');

      // Sheet 3: Laporan Nominal Lembur Per Karyawan
      const sheet3Rows = employeeFinancialList
        .filter((i) => i.monthOtHours > 0)
        .map((item, idx) => ({
          No: idx + 1,
          NIP: item.nip,
          'Nama Karyawan': item.name,
          Divisi: item.divisionName,
          Grup: getOpGroupBadgeLabel(item.opGroup),
          'Frekuensi SPKL': `${item.spklCount}x Penugasan`,
          'Total Jam Lembur': item.monthOtHours,
          'Rincian Tanggal Lembur': item.otDateDetails,
          'Total Nominal Kompensasi Lembur (Rp)': item.monthOtPay,
          Status: 'Disetujui',
        }));
      sheet3Rows.push({
        No: '' as any,
        NIP: 'TOTAL',
        'Nama Karyawan': `${summary.employeesWithOtCount} Karyawan Memiliki Lembur`,
        Divisi: '',
        Grup: '',
        'Frekuensi SPKL': `${summary.totalSpklCount}x Total`,
        'Total Jam Lembur': summary.totalOtHours,
        'Rincian Tanggal Lembur': `Akumulasi Bulan ${selectedMonthLabel}`,
        'Total Nominal Kompensasi Lembur (Rp)': summary.totalOtPay,
        Status: 'Disetujui & Sah',
      });
      const ws3 = XLSX.utils.json_to_sheet(sheet3Rows);
      XLSX.utils.book_append_sheet(workbook, ws3, 'Rincian_SPKL_Lembur');

      // Sheet 4: Rekap Remunerasi & Gaji Bersih (Sinkron 100% Slip Gaji Resmi, Tanpa PPh 21 & Divisi)
      const sheet4Rows = employeeFinancialList.map((item, idx) => ({
        No: idx + 1,
        NIP: item.nip,
        'Nama Karyawan': item.name,
        Kelompok: getOpGroupBadgeLabel(item.opGroup),
        'Upah Pokok (Rp)': item.baseSalary,
        'Pesangon (Rp)': item.pesangonAmount,
        [`Lembur ${arrearsMonthShort} (Rp)`]: item.arrearsOtPay,
        'BPJS TK 3% (Rp)': item.bpjsTk,
        'BPJS Kes 1% (Rp)': item.bpjsKes,
        'BPJS Keluarga (Rp)': item.bpjsKesKeluarga,
        'Pot. Lain / Alpa (Rp)': item.otherDeduction,
        'Total Potongan (Rp)': item.totalDeductions,
        'Gaji Bersih / THP (Rp)': item.netSalary,
      }));
      const ws4 = XLSX.utils.json_to_sheet(sheet4Rows);
      XLSX.utils.book_append_sheet(workbook, ws4, 'Remunerasi_Gaji_Bersih');

      // Sheet 5: Rekapan Nominal Lembur Per Kelompok (Shipment, Rumah Tangga, Karyawan Tetap)
      const sheet5Rows = divisionRecap.map((d, idx) => ({
        No: idx + 1,
        'Kelompok Resmi': d.divisionName,
        'Grup Operasional': getOpGroupFullLabel(d.opGroup),
        'Total Personil': d.totalEmployees,
        'Karyawan Lembur': d.opGroup === 'KARYAWAN TETAP' ? 0 : d.overtimeEmployeeCount,
        'Frekuensi SPKL': d.opGroup === 'KARYAWAN TETAP' ? 'Non-Lembur' : `${d.totalSpklCount}x`,
        'Total Jam Lembur': d.opGroup === 'KARYAWAN TETAP' ? 0 : d.totalHours,
        'Total Nominal Lembur (Rp)': d.opGroup === 'KARYAWAN TETAP' ? 0 : d.totalPay,
        'Rata-rata Per Personil (Rp)': d.totalEmployees > 0 && d.opGroup !== 'KARYAWAN TETAP' ? Math.round(d.totalPay / d.totalEmployees) : 0,
      }));
      sheet5Rows.push({
        No: '' as any,
        'Kelompok Resmi': 'TOTAL PERUSAHAAN',
        'Grup Operasional': `${employeeFinancialList.length} Personil Sah (80 Lembur + 3 Tetap)`,
        'Total Personil': employeeFinancialList.length,
        'Karyawan Lembur': summary.employeesWithOtCount,
        'Frekuensi SPKL': `${summary.totalSpklCount}x`,
        'Total Jam Lembur': summary.totalOtHours,
        'Total Nominal Lembur (Rp)': summary.totalOtPay,
        'Rata-rata Per Personil (Rp)': employeeFinancialList.length > 0 ? Math.round(summary.totalOtPay / employeeFinancialList.length) : 0,
      });
      const ws5 = XLSX.utils.json_to_sheet(sheet5Rows);
      XLSX.utils.book_append_sheet(workbook, ws5, 'Rekapan_Per_Kelompok');

      const filename = `Rekapitulasi_Bulanan_Lengkap_PT_FRP_${selectedMonth}.xlsx`;
      XLSX.writeFile(workbook, filename);
      toast.success(`Workbook Excel Rekapan Bulanan (${selectedMonthLabel}) berhasil diunduh!`);
    } catch (err: any) {
      console.error('Excel Export Error:', err);
      toast.error('Gagal mengekspor Excel: ' + (err?.message || 'Kesalahan sistem'));
    }
  };

  // ─── 4. PDF EXPORTER RESMI PT FRP ───
  const handleExportPdf = () => {
    try {
      const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
      const runAutoTable = (typeof autoTable === 'function' ? autoTable : (autoTable as any)?.default) || (doc as any).autoTable;

      // Kop Resmi Perusahaan
      doc.setFontSize(13);
      doc.setFont('helvetica', 'bold');
      doc.text('PT. FAWWAZ RESKI PERWIRA', 14, 13);
      doc.setFontSize(9);
      doc.setFont('helvetica', 'normal');

      if (activeTab === 'attendance_matrix') {
        doc.text(`LAPORAN REKAPITULASI PRESENSI & KEDISIPLINAN BULANAN - ${selectedMonthLabel.toUpperCase()}`, 14, 18);
        doc.setFontSize(7.5);
        doc.text(`Total Personil: ${employeeFinancialList.length} Orang | Rata-rata Hadir: ${summary.avgAttendanceRate}% | Rata-rata Disiplin: ${summary.avgPunctualityRate}% | Dicetak: ${todayStr}`, 14, 22);

        const headers = [['No', 'NIP', 'Nama Karyawan', 'Tepat Waktu', 'Telat (x)', 'Telat (m)', 'Cuti', 'Sakit', 'Izin', 'Alpa', '% Hadir']];
        const body = filteredList.map((i, idx) => [
          idx + 1,
          i.nip,
          i.name,
          i.tepatWaktuCount,
          i.telatCount > 0 ? `${i.telatCount}x` : '-',
          i.totalLateMinutes > 0 ? `${i.totalLateMinutes}m` : '-',
          i.cutiCount > 0 ? `${i.cutiCount}h` : '-',
          i.sakitCount > 0 ? `${i.sakitCount}h` : '-',
          i.izinCount > 0 ? `${i.izinCount}h` : '-',
          i.alpaCount > 0 ? `${i.alpaCount}h` : '-',
          `${i.attendanceRate}%`,
        ]);

        runAutoTable(doc, {
          startY: 25,
          head: headers,
          body,
          theme: 'grid',
          styles: { fontSize: 7, cellPadding: 1.5, halign: 'center' },
          headStyles: { fillColor: [15, 118, 110], textColor: [255, 255, 255], fontStyle: 'bold' },
          columnStyles: {
            2: { halign: 'left', fontStyle: 'bold' },
          },
          didDrawPage: (data: any) => {
            const pageCount = doc.getNumberOfPages ? doc.getNumberOfPages() : (doc.internal as any)?.getNumberOfPages?.() || 1;
            doc.setFontSize(7);
            doc.text(`Halaman ${data.pageNumber} dari ${pageCount}`, doc.internal.pageSize.getWidth() - 30, doc.internal.pageSize.getHeight() - 5);
          }
        });

        doc.save(`Rekap_Presensi_Bulanan_FRP_${selectedMonth}.pdf`);
      } else if (activeTab === 'employee_overtime') {
        doc.text(`LAPORAN DETAIL NOMINAL LEMBUR PER KARYAWAN (SPKL DIGITAL) - ${selectedMonthLabel.toUpperCase()}`, 14, 18);
        doc.setFontSize(7.5);
        doc.text(`Total Realisasi: Rp ${summary.totalOtPay.toLocaleString('id-ID')} (${summary.totalOtHours} Jam • ${summary.totalSpklCount}x SPKL) • Tanggal Cetak: ${todayStr}`, 14, 22);

        const headers = [['No', 'NIP', 'Nama Karyawan', 'SPKL', 'Jam', 'Rincian Tanggal Lembur', 'Nominal Lembur (Rp)']];
        const body = filteredEmployees
          .filter((i) => i.monthOtHours > 0)
          .map((i, idx) => [
            idx + 1,
            i.nip,
            i.name,
            `${i.spklCount}x`,
            `${i.monthOtHours} Jam`,
            i.otDateDetails,
            `Rp ${i.monthOtPay.toLocaleString('id-ID')}`,
          ]);
        body.push([
          '',
          'TOTAL',
          `${summary.employeesWithOtCount} Karyawan Lembur`,
          `${summary.totalSpklCount}x`,
          `${summary.totalOtHours} Jam`,
          'Akumulasi Bulan Berjalan',
          `Rp ${summary.totalOtPay.toLocaleString('id-ID')}`,
        ]);

        runAutoTable(doc, {
          startY: 25,
          head: headers,
          body,
          theme: 'grid',
          styles: { fontSize: 7, cellPadding: 2 },
          headStyles: { fillColor: [217, 119, 6], textColor: [255, 255, 255], fontStyle: 'bold' },
          columnStyles: {
            2: { fontStyle: 'bold' },
            5: { fontSize: 6.5 },
          },
          didDrawPage: (data: any) => {
            const pageCount = doc.getNumberOfPages ? doc.getNumberOfPages() : (doc.internal as any)?.getNumberOfPages?.() || 1;
            doc.setFontSize(7);
            doc.text(`Halaman ${data.pageNumber} dari ${pageCount}`, doc.internal.pageSize.getWidth() - 30, doc.internal.pageSize.getHeight() - 5);
          }
        });

        doc.save(`Laporan_Nominal_Lembur_Karyawan_${selectedMonth}.pdf`);
      } else if (activeTab === 'payroll_recap') {
        doc.text(`REKAPITULASI PENGGAJIAN & REMUNERASI BAKU PT FRP - ${selectedMonthLabel.toUpperCase()}`, 14, 18);
        doc.setFontSize(7.5);
        const pdfBase = filteredList.reduce((s, i) => s + i.baseSalary, 0);
        const pdfOt = filteredList.reduce((s, i) => s + i.arrearsOtPay, 0);
        const pdfTk = filteredList.reduce((s, i) => s + i.bpjsTk, 0);
        const pdfKes = filteredList.reduce((s, i) => s + i.bpjsKes, 0);
        const pdfLateMinutes = filteredList.reduce((s, i) => s + i.totalLateMinutes, 0);
        const pdfMangkir = filteredList.reduce((s, i) => s + i.alpaDeduction + i.arrearsAbsenceDeduction, 0);
        const pdfTelat = filteredList.reduce((s, i) => s + i.lateDeduction, 0);
        const pdfNet = filteredList.reduce((s, i) => s + i.netSalary, 0);
        doc.text(`Lembur Bulan Mundur (N-1: ${summary.arrearsMonthLabel}) -> Dibayar di ${selectedMonthLabel} | Tetap: Rp 140rb/hk Tanpa Lembur & BPJS • Total THP: Rp ${pdfNet.toLocaleString('id-ID')}`, 14, 22);

        const pdfPesangon = filteredList.reduce((s, i) => s + i.pesangonAmount, 0);
        const pdfKeluarga = filteredList.reduce((s, i) => s + i.bpjsKesKeluarga, 0);
        const pdfTotalPot = filteredList.reduce((s, i) => s + i.totalDeductions, 0);
        const isWismaPdf = selectedGroup === 'RUMAH TANGGA';

        const headers: any[] = [['No', 'NIP', 'Nama Karyawan', 'Hari Kerja', 'A', 'SK', 'I', 'CT', 'TOTAL TELAT (Mnt)', 'Upah']];
        if (!isWismaPdf) headers[0].push('Pesangon');
        headers[0].push(`Lembur ${summary.arrearsMonthShort}`);
        headers[0].push('BPJS Kes 1%');
        if (!isWismaPdf) headers[0].push('BPJS Keluarga');
        headers[0].push('BPJS TK 3%');
        headers[0].push('Pot. Mangkir');
        headers[0].push('POT. TELAT');
        headers[0].push('Total Potongan');
        headers[0].push('THP');

        const body = filteredList.map((i, idx) => {
          const l1 = timesheetAttSummary[i.userId];
          const jmlHk = l1 ? l1.totalHadir : i.hadirCount;
          const cntA = l1 ? l1.countA : i.alpaCount;
          const cntSK = l1 ? l1.countSK : i.sakitCount;
          const cntI = l1 ? l1.countI : i.izinCount;
          const cntCT = l1 ? l1.countCT : i.cutiCount;
          const row: any[] = [
            idx + 1,
            i.nip,
            i.name,
            jmlHk,
            cntA > 0 ? cntA : '-',
            cntSK > 0 ? cntSK : '-',
            cntI > 0 ? cntI : '-',
            cntCT > 0 ? cntCT : '-',
            i.totalLateMinutes > 0 ? `${i.totalLateMinutes}m` : '-',
            `Rp ${i.baseSalary.toLocaleString('id-ID')}`,
          ];
          if (!isWismaPdf) row.push(i.pesangonAmount > 0 ? `+Rp ${i.pesangonAmount.toLocaleString('id-ID')}` : '-');
          row.push(i.arrearsOtPay > 0 ? `Rp ${i.arrearsOtPay.toLocaleString('id-ID')}` : 'Rp 0');
          row.push(i.bpjsKes > 0 ? `-Rp ${i.bpjsKes.toLocaleString('id-ID')}` : '-');
          if (!isWismaPdf) row.push(i.bpjsKesKeluarga > 0 ? `-Rp ${i.bpjsKesKeluarga.toLocaleString('id-ID')}` : '-');
          row.push(i.bpjsTk > 0 ? `-Rp ${i.bpjsTk.toLocaleString('id-ID')}` : '-');
          const mangkirDed = i.alpaDeduction + i.arrearsAbsenceDeduction;
          row.push(mangkirDed > 0 ? `-Rp ${mangkirDed.toLocaleString('id-ID')}` : '-');
          row.push(i.lateDeduction > 0 ? `-Rp ${i.lateDeduction.toLocaleString('id-ID')}` : '-');
          row.push(i.totalDeductions > 0 ? `-Rp ${i.totalDeductions.toLocaleString('id-ID')}` : '-');
          row.push(`Rp ${i.netSalary.toLocaleString('id-ID')}`);
          return row;
        });
        const totalRow: any[] = [
          '',
          'TOTAL',
          `${filteredList.length} Karyawan`,
          filteredList.reduce((s, i) => s + (timesheetAttSummary[i.userId]?.totalHadir ?? i.hadirCount), 0),
          filteredList.reduce((s, i) => s + (timesheetAttSummary[i.userId]?.countA ?? i.alpaCount), 0),
          filteredList.reduce((s, i) => s + (timesheetAttSummary[i.userId]?.countSK ?? i.sakitCount), 0),
          filteredList.reduce((s, i) => s + (timesheetAttSummary[i.userId]?.countI ?? i.izinCount), 0),
          filteredList.reduce((s, i) => s + (timesheetAttSummary[i.userId]?.countCT ?? i.cutiCount), 0),
          pdfLateMinutes > 0 ? `${pdfLateMinutes}m` : '-',
          `Rp ${pdfBase.toLocaleString('id-ID')}`,
        ];
        if (!isWismaPdf) totalRow.push(`+Rp ${pdfPesangon.toLocaleString('id-ID')}`);
        totalRow.push(`Rp ${pdfOt.toLocaleString('id-ID')}`);
        totalRow.push(`-Rp ${pdfKes.toLocaleString('id-ID')}`);
        if (!isWismaPdf) totalRow.push(`-Rp ${pdfKeluarga.toLocaleString('id-ID')}`);
        totalRow.push(`-Rp ${pdfTk.toLocaleString('id-ID')}`);
        totalRow.push(pdfMangkir > 0 ? `-Rp ${pdfMangkir.toLocaleString('id-ID')}` : '-');
        totalRow.push(pdfTelat > 0 ? `-Rp ${pdfTelat.toLocaleString('id-ID')}` : '-');
        totalRow.push(`-Rp ${pdfTotalPot.toLocaleString('id-ID')}`);
        totalRow.push(`Rp ${pdfNet.toLocaleString('id-ID')}`);
        body.push(totalRow);

        runAutoTable(doc, {
          startY: 25,
          head: headers,
          body,
          theme: 'grid',
          styles: { fontSize: 6.5, cellPadding: 1.2, halign: 'center' },
          headStyles: { fillColor: [16, 185, 129], textColor: [255, 255, 255], fontStyle: 'bold' },
          columnStyles: {
            2: { halign: 'left', fontStyle: 'bold' },
          },
          didDrawPage: (data: any) => {
            const pageCount = doc.getNumberOfPages ? doc.getNumberOfPages() : (doc.internal as any)?.getNumberOfPages?.() || 1;
            doc.setFontSize(7);
            doc.text(`Halaman ${data.pageNumber} dari ${pageCount}`, doc.internal.pageSize.getWidth() - 30, doc.internal.pageSize.getHeight() - 5);
          }
        });

        doc.save(`Rekapitulasi_Gaji_Bersih_FRP_${selectedMonth}.pdf`);
      } else if (activeTab === 'division_overtime') {
        doc.text(`REKAPAN REALISASI LEMBUR & PERSONIL PER KELOMPOK - ${selectedMonthLabel.toUpperCase()}`, 14, 18);
        doc.setFontSize(7.5);
        doc.text(`Total Realisasi: Rp ${summary.totalOtPay.toLocaleString('id-ID')} • Budget Efektif: Rp 69.000.000 • Tanggal Cetak: ${todayStr}`, 14, 22);

        const headers = [['No', 'Kelompok Resmi', 'Total Personil', 'Personil Lembur', 'Frekuensi SPKL', 'Total Jam', 'Total Nominal Lembur (Rp)', 'Rata-rata/Org']];
        const body = filteredDivisions.map((d, idx) => [
          idx + 1,
          d.divisionName,
          d.totalEmployees,
          d.overtimeEmployeeCount,
          `${d.totalSpklCount}x`,
          `${d.totalHours} Jam`,
          `Rp ${d.totalPay.toLocaleString('id-ID')}`,
          `Rp ${(d.totalEmployees > 0 ? Math.round(d.totalPay / d.totalEmployees) : 0).toLocaleString('id-ID')}`,
        ]);
        body.push([
          '',
          'TOTAL',
          employeeFinancialList.length,
          summary.employeesWithOtCount,
          `${summary.totalSpklCount}x`,
          `${summary.totalOtHours} Jam`,
          `Rp ${summary.totalOtPay.toLocaleString('id-ID')}`,
          `Rp ${Math.round(summary.totalOtPay / employeeFinancialList.length).toLocaleString('id-ID')}`,
        ]);

        runAutoTable(doc, {
          startY: 25,
          head: headers,
          body,
          theme: 'grid',
          styles: { fontSize: 8, cellPadding: 2, halign: 'center' },
          headStyles: { fillColor: [79, 70, 229], textColor: [255, 255, 255], fontStyle: 'bold' },
          columnStyles: {
            1: { halign: 'left', fontStyle: 'bold' },
            6: { halign: 'right', fontStyle: 'bold' },
            7: { halign: 'right' },
          },
          didDrawPage: (data: any) => {
            const pageCount = doc.getNumberOfPages ? doc.getNumberOfPages() : (doc.internal as any)?.getNumberOfPages?.() || 1;
            doc.setFontSize(7);
            doc.text(`Halaman ${data.pageNumber} dari ${pageCount}`, doc.internal.pageSize.getWidth() - 30, doc.internal.pageSize.getHeight() - 5);
          }
        });

        doc.save(`Rekapan_Lembur_Per_Divisi_${selectedMonth}.pdf`);
      } else {
        // Tab budget_80
        doc.text(`REKAPITULASI KARYAWAN SAH & BUDGET LEMBUR RP 69 JT - ${selectedMonthLabel.toUpperCase()}`, 14, 18);
        doc.setFontSize(7.5);
        doc.text(`Budget Efektif: Rp 69.000.000 (Shipment: Rp 65 Jt | Wisma: Rp 4 Jt) • Tetap: Rp 140rb/hk Tanpa Lembur & BPJS • Dicetak: ${todayStr}`, 14, 22);

        const headers = [['No', 'NIP', 'Nama Karyawan', 'Divisi', 'Grup', 'Jam Lembur', 'Lembur (Rp)', 'Gaji Pokok', 'BPJS 4%', 'Gaji Bersih (THP)']];
        const body = filteredEmployees.map((i, idx) => [
          idx + 1,
          i.nip,
          i.name,
          i.divisionName,
          getOpGroupBadgeLabel(i.opGroup),
          `${i.monthOtHours}h`,
          `Rp ${i.monthOtPay.toLocaleString('id-ID')}`,
          `Rp ${i.baseSalary.toLocaleString('id-ID')}`,
          `Rp ${i.totalBpjs.toLocaleString('id-ID')}`,
          `Rp ${i.netSalary.toLocaleString('id-ID')}`,
        ]);
        body.push([
          '',
          'TOTAL',
          `Total ${filteredEmployees.length} Karyawan`,
          '',
          '',
          `${summary.totalOtHours}h`,
          `Rp ${summary.totalOtPay.toLocaleString('id-ID')}`,
          `Rp ${summary.totalBaseSal.toLocaleString('id-ID')}`,
          `Rp ${summary.totalBpjs.toLocaleString('id-ID')}`,
          `Rp ${summary.totalNetSal.toLocaleString('id-ID')}`,
        ]);

        runAutoTable(doc, {
          startY: 25,
          head: headers,
          body,
          theme: 'grid',
          styles: { fontSize: 7, cellPadding: 1.5, halign: 'center' },
          headStyles: { fillColor: [30, 41, 59], textColor: [255, 255, 255], fontStyle: 'bold' },
          columnStyles: {
            2: { halign: 'left', fontStyle: 'bold' },
            6: { halign: 'right' },
            7: { halign: 'right' },
            9: { halign: 'right', fontStyle: 'bold' },
          },
          didDrawPage: (data: any) => {
            const pageCount = doc.getNumberOfPages ? doc.getNumberOfPages() : (doc.internal as any)?.getNumberOfPages?.() || 1;
            doc.setFontSize(7);
            doc.text(`Halaman ${data.pageNumber} dari ${pageCount}`, doc.internal.pageSize.getWidth() - 30, doc.internal.pageSize.getHeight() - 5);
          }
        });

        doc.save(`Rekap_Finansial_80_Karyawan_${selectedMonth}.pdf`);
      }

      toast.success(`Laporan PDF (${selectedMonthLabel}) berhasil diunduh!`);
    } catch (err: any) {
      console.error('PDF Export Error:', err);
      toast.error('Gagal mengekspor PDF: ' + (err?.message || 'Kesalahan sistem'));
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="max-w-6xl max-h-[94vh] overflow-y-auto p-0 rounded-2xl shadow-2xl">
        <DialogHeader className="p-5 pb-3 bg-muted/30 border-b border-border">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <DialogTitle className="flex items-center gap-2 text-base font-bold text-foreground">
                <CalendarDays className="w-5 h-5 text-emerald-600" />
                Rekapitulasi Bulanan Lengkap (Presensi, Lembur &amp; Remunerasi)
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground mt-0.5">
                Pantauan 360° performa kehadiran, budget lembur efektif Rp 69 Jt (80 Org), dan gaji bersih 83 personil PT. FRP (termasuk 3 Tetap @ Rp 140rb/hk).
              </DialogDescription>
            </div>

            {/* Kontrol Bulan & Tombol Export */}
            <div className="flex items-center gap-2 flex-wrap">
              <div className="flex items-center gap-1.5 bg-background border border-border px-2.5 py-1 rounded-xl shadow-2xs">
                <Calendar className="w-3.5 h-3.5 text-primary" />
                <span className="text-[11px] font-semibold text-muted-foreground">Bulan:</span>
                <input
                  type="month"
                  value={selectedMonth}
                  onChange={(e) => {
                    if (e.target.value) setSelectedMonth(e.target.value);
                  }}
                  className="bg-transparent text-xs font-bold text-foreground border-none outline-none cursor-pointer"
                />
              </div>

              <Button
                size="sm"
                onClick={() => setTimeSheetOpen(true)}
                className="h-8 text-xs font-semibold gap-1.5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white shadow-2xs"
                title="Buka Time Sheet Resmi Tenaga Alih Daya 41 Kolom PDF/Excel"
              >
                <FileSpreadsheet size={13} /> Time Sheet 41-Kolom
              </Button>
              <Button
                size="sm"
                onClick={() => setSplMatrixOpen(true)}
                className="h-8 text-xs font-semibold gap-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white shadow-2xs"
                title="Buka Matriks Input SPL 7-Row (Sinkron Database)"
              >
                <Sparkles size={13} /> Matriks Input SPL
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={handleExportExcel}
                className="h-8 text-xs font-semibold gap-1.5 rounded-xl border-emerald-500/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/10 shadow-2xs"
                title="Unduh 5 Lembar Kerja Excel Lengkap"
              >
                <FileSpreadsheet size={13} /> Excel (5 Sheet)
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={handleExportPdf}
                className="h-8 text-xs font-semibold gap-1.5 rounded-xl border-rose-500/40 text-rose-700 dark:text-rose-300 hover:bg-rose-500/10 shadow-2xs"
                title="Unduh Dokumen PDF Berkop Resmi PT FRP"
              >
                <FileText size={13} /> Cetak PDF
              </Button>
            </div>
          </div>

          {/* ── 5-TAB NAVIGATION BAR ── */}
          <div className="flex items-center gap-1.5 mt-3 pt-2 border-t border-border/60 overflow-x-auto no-scrollbar">
            <button
              type="button"
              onClick={() => setActiveTab('attendance_matrix')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
                activeTab === 'attendance_matrix'
                  ? 'bg-teal-700 text-white shadow-xs'
                  : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
              }`}
            >
              <UserCheck className="w-3.5 h-3.5" />
              1. Presensi &amp; Kedisiplinan
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('budget_80')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
                activeTab === 'budget_80'
                  ? 'bg-primary text-primary-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              2. Plafon Lembur 80 Org (Rp 69 Jt)
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('employee_overtime')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
                activeTab === 'employee_overtime'
                  ? 'bg-amber-600 text-white shadow-xs'
                  : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
              }`}
            >
              <Clock className="w-3.5 h-3.5" />
              3. Rincian SPKL Lembur
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('payroll_recap')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
                activeTab === 'payroll_recap'
                  ? 'bg-emerald-600 text-white shadow-xs'
                  : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
              }`}
            >
              <Coins className="w-3.5 h-3.5" />
              4. Gaji Bersih (THP)
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('division_overtime')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
                activeTab === 'division_overtime'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
              }`}
            >
              <Building2 className="w-3.5 h-3.5" />
              5. Rekap Kelompok
            </button>
          </div>
        </DialogHeader>

        <div className="p-5 space-y-4">
          {/* ── 1. KPI SUMMARY CARDS (DYNAMIC PER TAB) ── */}
          {activeTab === 'attendance_matrix' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {/* Card 1: Rata-rata Kehadiran */}
              <Card className="border-border bg-gradient-to-br from-teal-500/10 via-card to-card rounded-xl shadow-2xs">
                <CardContent className="p-3.5 space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                      <Percent className="w-3.5 h-3.5 text-teal-600" /> Rata-rata Kehadiran
                    </span>
                    <Badge variant="outline" className="text-[10px] bg-teal-500/10 text-teal-700 border-teal-500/20 font-bold">
                      {selectedMonthLabel}
                    </Badge>
                  </div>
                  <p className="text-2xl font-bold font-mono text-teal-700 dark:text-teal-300">
                    {summary.avgAttendanceRate}%
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    Total Hadir Terakumulasi: <strong className="text-foreground">{summary.totalHadirDays} Kali</strong>
                  </p>
                </CardContent>
              </Card>

              {/* Card 2: Kedisiplinan & Telat */}
              <Card className="border-border bg-gradient-to-br from-amber-500/10 via-card to-card rounded-xl shadow-2xs">
                <CardContent className="p-3.5 space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                      <Clock className="w-3.5 h-3.5 text-amber-600" /> Rasio Ketepatan Waktu
                    </span>
                    <Badge variant="outline" className="text-[10px] bg-amber-500/10 text-amber-700 border-amber-500/20 font-bold">
                      {summary.avgPunctualityRate}% Disiplin
                    </Badge>
                  </div>
                  <p className="text-2xl font-bold font-mono text-amber-700 dark:text-amber-300">
                    {summary.totalTelatDays} <span className="text-xs font-normal text-muted-foreground">Insiden Telat</span>
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    Total Keterlambatan: <strong className="text-foreground font-mono">{summary.totalTelatMinutes} Menit</strong>
                  </p>
                </CardContent>
              </Card>

              {/* Card 3: Cuti, Sakit, Izin */}
              <Card className="border-border bg-gradient-to-br from-blue-500/10 via-card to-card rounded-xl shadow-2xs">
                <CardContent className="p-3.5 space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                      <CalendarDays className="w-3.5 h-3.5 text-blue-600" /> Cuti, Sakit &amp; Izin
                    </span>
                    <Badge variant="outline" className="text-[10px] bg-blue-500/10 text-blue-700 border-blue-500/20 font-bold">
                      Sah Disetujui
                    </Badge>
                  </div>
                  <p className="text-2xl font-bold font-mono text-blue-700 dark:text-blue-300">
                    {summary.totalCutiDays + summary.totalSakitDays + summary.totalIzinDays} <span className="text-xs font-normal text-muted-foreground">Hari</span>
                  </p>
                  <p className="text-[11px] text-muted-foreground flex items-center gap-2 font-mono">
                    <span>Cuti: <strong>{summary.totalCutiDays}h</strong></span> • 
                    <span>Sakit: <strong>{summary.totalSakitDays}h</strong></span> • 
                    <span>Izin: <strong>{summary.totalIzinDays}h</strong></span>
                  </p>
                </CardContent>
              </Card>

              {/* Card 4: Mangkir / Alpa */}
              <Card className="border-border bg-gradient-to-br from-rose-500/10 via-card to-card rounded-xl shadow-2xs">
                <CardContent className="p-3.5 space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 text-rose-600" /> Mangkir / Alpa
                    </span>
                    <Badge variant="outline" className={`text-[10px] font-bold ${summary.totalAlpaDays > 0 ? 'bg-rose-500/15 text-rose-700 border-rose-500/30' : 'bg-emerald-500/10 text-emerald-700 border-emerald-500/20'}`}>
                      {summary.totalAlpaDays > 0 ? '⚠️ Terkena Denda' : '✅ Nihil Alpa'}
                    </Badge>
                  </div>
                  <p className="text-2xl font-bold font-mono text-rose-700 dark:text-rose-300">
                    {summary.totalAlpaDays} <span className="text-xs font-normal text-muted-foreground">Hari Alpa</span>
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    Potongan Gaji Alpa: <strong className="text-rose-600 font-mono">-Rp {summary.totalAlpaDed.toLocaleString('id-ID')}</strong>
                  </p>
                </CardContent>
              </Card>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
              {/* Plafon Lembur Card */}
              <Card className="border-border bg-gradient-to-br from-emerald-500/10 via-card to-card rounded-xl shadow-2xs">
                <CardContent className="p-4 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-foreground flex items-center gap-1.5">
                      <Coins className="w-4 h-4 text-emerald-600" />
                      Plafon Lembur Sah Perusahaan
                    </span>
                    <Badge
                      variant="outline"
                      className={`text-[10px] font-bold ${
                        summary.isTotalOverBudget
                          ? 'bg-rose-500/15 text-rose-700 border-rose-500/30'
                          : summary.totalBurnPct > 85
                          ? 'bg-amber-500/15 text-amber-700 border-amber-500/30'
                          : 'bg-emerald-500/15 text-emerald-700 border-emerald-500/30'
                      }`}
                    >
                      {summary.isTotalOverBudget ? '🔒 KUOTA TERCAPAI' : `Serapan ${summary.totalBurnPct.toFixed(1)}%`}
                    </Badge>
                  </div>
                  <div>
                    <div className="flex items-baseline justify-between">
                      <p className="text-xl font-bold font-mono text-foreground">
                        Rp {(
                          !hasNextMonthSlips && syncedNextArrears?.payrollMonth === nextPayrollMonth && syncedNextArrears?.totals
                            ? Number(syncedNextArrears.totals.grandTotalPay || 0)
                            : summary.totalOtPay
                        ).toLocaleString('id-ID')}
                      </p>
                      <span className="text-xs font-mono text-muted-foreground">
                        / Rp {summary.TOTAL_BUDGET_CAP.toLocaleString('id-ID')}
                      </span>
                    </div>
                    <div className="w-full h-2 bg-muted rounded-full mt-2 overflow-hidden">
                      <div
                        className={`h-full transition-all duration-500 ${
                          summary.isTotalOverBudget
                            ? 'bg-rose-500'
                            : summary.totalBurnPct > 85
                            ? 'bg-amber-500'
                            : 'bg-emerald-500'
                        }`}
                        style={{ width: `${summary.totalBurnPct}%` }}
                      />
                    </div>
                    <p className="text-[11px] text-muted-foreground mt-1 flex items-center justify-between">
                      <span>Sisa Pagu Bersih ({selectedMonthLabel}):</span>
                      <strong className="text-emerald-600 dark:text-emerald-400 font-mono">
                        Rp {(
                          !hasNextMonthSlips && syncedNextArrears?.payrollMonth === nextPayrollMonth && syncedNextArrears?.budgetMeta
                            ? Math.max(0, Number(syncedNextArrears.budgetMeta.totalCap || 69000000) - Number(syncedNextArrears.totals?.grandTotalPay || 0))
                            : summary.totalRemBudget
                        ).toLocaleString('id-ID')}
                      </strong>
                    </p>
                    <p className="text-[10px] text-muted-foreground flex items-center justify-between">
                      <span>{hasNextMonthSlips ? `Final Slip ${summary.nextMonthShort}:` : `Siap Payroll ${summary.nextMonthShort} (x2):`}</span>
                      <strong className="font-mono text-emerald-700 dark:text-emerald-400">
                        Rp {(
                          !hasNextMonthSlips && syncedNextArrears?.payrollMonth === nextPayrollMonth
                            ? Number(syncedNextArrears.totals?.grandTotalPay || summary.totalOtPay)
                            : summary.totalOtPay
                        ).toLocaleString('id-ID')} ({summary.totalOtHours}j • {summary.totalSpklCount} SPKL)
                      </strong>
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        navigate(`/admin/lembur?tab=arrears&payrollMonth=${encodeURIComponent(nextPayrollMonth)}`);
                      }}
                      className="mt-2 w-full py-1.5 px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[10.5px] font-bold transition-colors text-center"
                    >
                      Proses &amp; Masukkan ke Payroll {nextMonthLabel} →
                    </button>
                  </div>
                </CardContent>
              </Card>

              {/* Rincian 2 Grup Sah (Shipment vs Wisma) */}
              <Card className="border-border bg-card rounded-xl shadow-2xs">
                <CardContent className="p-4 space-y-2">
                  <span className="text-xs font-bold text-foreground flex items-center gap-1.5">
                    <Layers className="w-4 h-4 text-primary" />
                    Alokasi Kuota 2 Grup Sah (SK Direksi)
                  </span>
                  <div className="space-y-2 text-xs pt-1">
                    <div className="p-2 rounded-lg bg-muted/40 border border-border">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-semibold text-foreground">Grup SHIPMENT (47 Orang)</span>
                        <span className="font-mono text-muted-foreground">Budget Efektif Rp 65 Jt</span>
                      </div>
                      <div className="flex items-center justify-between mt-1">
                        <span className="font-mono font-bold text-emerald-700 dark:text-emerald-300">
                          Rp {(
                            !hasNextMonthSlips && syncedNextArrears?.payrollMonth === nextPayrollMonth && syncedNextArrears?.totals?.shipment
                              ? Number(syncedNextArrears.totals.shipment.totalPay || 0)
                              : summary.shipmentOtPay
                          ).toLocaleString('id-ID')} ({
                            !hasNextMonthSlips && syncedNextArrears?.payrollMonth === nextPayrollMonth && syncedNextArrears?.totals?.shipment
                              ? Number(syncedNextArrears.totals.shipment.totalRawHours || 0)
                              : summary.shipmentOtHours
                          } Jam)
                        </span>
                        <span className="text-[10px] font-bold text-muted-foreground">
                          Sisa: Rp {(
                            !hasNextMonthSlips && syncedNextArrears?.payrollMonth === nextPayrollMonth && syncedNextArrears?.totals?.shipment
                              ? Number(syncedNextArrears.totals.shipment.budgetRemaining ?? summary.shipmentRemBudget)
                              : summary.shipmentRemBudget
                          ).toLocaleString('id-ID')}
                        </span>
                      </div>
                    </div>
                    <div className="p-2 rounded-lg bg-muted/40 border border-border">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-semibold text-foreground">Grup RUMAH TANGGA (33 Orang)</span>
                        <span className="font-mono text-muted-foreground">Plafon Rp 4 Jt</span>
                      </div>
                      <div className="flex items-center justify-between mt-1">
                        <span className="font-mono font-bold text-emerald-700 dark:text-emerald-300">
                          Rp {(
                            !hasNextMonthSlips && syncedNextArrears?.payrollMonth === nextPayrollMonth && syncedNextArrears?.totals?.rumahTangga
                              ? Number(syncedNextArrears.totals.rumahTangga.totalPay || 0)
                              : summary.wismaOtPay
                          ).toLocaleString('id-ID')} ({
                            !hasNextMonthSlips && syncedNextArrears?.payrollMonth === nextPayrollMonth && syncedNextArrears?.totals?.rumahTangga
                              ? Number(syncedNextArrears.totals.rumahTangga.totalRawHours || 0)
                              : summary.wismaOtHours
                          } Jam)
                        </span>
                        <span className="text-[10px] font-bold text-muted-foreground">
                          Sisa: Rp {(
                            !hasNextMonthSlips && syncedNextArrears?.payrollMonth === nextPayrollMonth && syncedNextArrears?.totals?.rumahTangga
                              ? Number(syncedNextArrears.totals.rumahTangga.budgetRemaining ?? summary.wismaRemBudget)
                              : summary.wismaRemBudget
                          ).toLocaleString('id-ID')}
                        </span>
                      </div>
                    </div>
                  </div>
                </CardContent>
              </Card>

              {/* Total Beban Gaji Bersih Realtime */}
              <Card className="border-border bg-gradient-to-br from-primary/10 via-card to-card rounded-xl shadow-2xs">
                <CardContent className="p-4 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-foreground flex items-center gap-1.5">
                      <TrendingUp className="w-4 h-4 text-primary" />
                      Total Gaji Bersih ({selectedGroup === 'ALL' ? '83 Org' : selectedGroup})
                    </span>
                    <Badge variant="outline" className="bg-primary/10 text-primary border-primary/20 text-[10px] font-bold">
                      {selectedMonthLabel}
                    </Badge>
                  </div>
                  {(() => {
                    const activeBucket =
                      selectedGroup === 'SHIPMENT'
                        ? summary.byGroup.shipment
                        : selectedGroup === 'RUMAH TANGGA'
                        ? summary.byGroup.rumahTangga
                        : selectedGroup === 'KARYAWAN TETAP'
                        ? summary.byGroup.karyawanTetap
                        : summary.byGroup.all;
                    return (
                      <div>
                        <p className="text-xl font-bold font-mono text-primary">
                          Rp {activeBucket.totalNetSalary.toLocaleString('id-ID')}
                        </p>
                        <div className="mt-1.5 text-[10.5px] text-muted-foreground space-y-0.5 font-mono">
                          <div className="flex justify-between">
                            <span>🚢 Shipment ({summary.byGroup.shipment.employeeCount}):</span>
                            <span className="text-foreground font-semibold">Rp {summary.byGroup.shipment.totalNetSalary.toLocaleString('id-ID')}</span>
                          </div>
                          <div className="flex justify-between">
                            <span>🏠 Rumah Tangga ({summary.byGroup.rumahTangga.employeeCount}):</span>
                            <span className="text-foreground font-semibold">Rp {summary.byGroup.rumahTangga.totalNetSalary.toLocaleString('id-ID')}</span>
                          </div>
                          <div className="flex justify-between">
                            <span>⭐ Tetap ({summary.byGroup.karyawanTetap.employeeCount} org × {Math.round(summary.byGroup.karyawanTetap.totalBaseSalary / 140000)}hk total @140rb):</span>
                            <span className="text-foreground font-semibold">Rp {summary.byGroup.karyawanTetap.totalNetSalary.toLocaleString('id-ID')}</span>
                          </div>
                          <div className="flex justify-between pt-0.5 border-t border-border/50 text-[10px]">
                            <span>⏳ Lembur N-1 ({summary.arrearsMonthShort}):</span>
                            <span className="text-emerald-600 dark:text-emerald-400 font-semibold">+Rp {activeBucket.totalOvertimePay.toLocaleString('id-ID')}</span>
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </CardContent>
              </Card>
            </div>
          )}

          {/* ── 2. FILTER & SEARCH CONTROLS ── */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
            <div className="flex items-center gap-1 p-1 bg-muted/60 rounded-xl border border-border text-xs flex-wrap">
              <button
                type="button"
                onClick={() => setSelectedGroup('ALL')}
                className={`py-1.5 px-3 rounded-lg font-semibold transition-all ${
                  selectedGroup === 'ALL'
                    ? 'bg-primary text-primary-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Semua ({employeeFinancialList.length})
              </button>
              <button
                type="button"
                onClick={() => setSelectedGroup('SHIPMENT')}
                className={`py-1.5 px-3 rounded-lg font-semibold transition-all ${
                  selectedGroup === 'SHIPMENT'
                    ? 'bg-primary text-primary-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                47 Shipment
              </button>
              <button
                type="button"
                onClick={() => setSelectedGroup('RUMAH TANGGA')}
                className={`py-1.5 px-3 rounded-lg font-semibold transition-all ${
                  selectedGroup === 'RUMAH TANGGA'
                    ? 'bg-primary text-primary-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                33 Rumah Tangga
              </button>
              <button
                type="button"
                onClick={() => setSelectedGroup('KARYAWAN TETAP')}
                className={`py-1.5 px-3 rounded-lg font-semibold transition-all ${
                  selectedGroup === 'KARYAWAN TETAP'
                    ? 'bg-purple-600 text-white shadow-2xs'
                    : 'text-purple-700 dark:text-purple-300 hover:bg-purple-500/10'
                }`}
              >
                ⭐ 3 Karyawan Tetap (140rb/hr)
              </button>
              {activeTab === 'employee_overtime' && (
                <button
                  type="button"
                  onClick={() => setFilterOnlyWithOvertime(!filterOnlyWithOvertime)}
                  className={`py-1.5 px-3 rounded-lg font-semibold transition-all ${
                    filterOnlyWithOvertime
                      ? 'bg-amber-600 text-white shadow-2xs'
                      : 'text-amber-700 dark:text-amber-300 hover:bg-amber-500/10'
                  }`}
                >
                  ⚡ Hanya Yang Lembur ({summary.employeesWithOtCount})
                </button>
              )}
            </div>

            <div className="relative w-full sm:w-72">
              <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
              <Input
                placeholder="Cari nama karyawan / NIP / divisi..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-8 text-xs rounded-xl h-8"
              />
            </div>
          </div>

          {/* ── 3. DATA TABLES SESUAI TAB AKTIF ── */}

          {/* TAB 1: MATRIKS PRESENSI & KEDISIPLINAN BULANAN */}
          {activeTab === 'attendance_matrix' && (
            <div className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="overflow-x-auto max-h-[48vh]">
                <Table>
                  <TableHeader className="bg-teal-700/10 sticky top-0 z-10">
                    <TableRow className="text-[11px] font-semibold text-muted-foreground border-b border-border">
                      <TableHead className="w-10 text-center">#</TableHead>
                      <TableHead className="min-w-[170px]">Karyawan &amp; NIP</TableHead>
                      <TableHead className="min-w-[100px] text-center">Kelompok</TableHead>
                      <TableHead className="min-w-[90px] text-center">Hadir</TableHead>
                      <TableHead className="min-w-[100px] text-center">Tepat Waktu</TableHead>
                      <TableHead className="min-w-[100px] text-center">Terlambat</TableHead>
                      <TableHead className="min-w-[90px] text-center">Cuti (Hari)</TableHead>
                      <TableHead className="min-w-[80px] text-center">Sakit</TableHead>
                      <TableHead className="min-w-[80px] text-center">Izin</TableHead>
                      <TableHead className="min-w-[90px] text-center">Alpa</TableHead>
                      <TableHead className="min-w-[100px] text-center">% Kehadiran</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="divide-y divide-border/60 text-xs">
                    {filteredList.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={11} className="py-8 text-center text-muted-foreground text-xs">
                          Tidak ada data karyawan yang cocok.
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredList.map((item, idx) => (
                        <TableRow key={item.userId} className="hover:bg-muted/30 transition-colors">
                          <TableCell className="text-center font-mono text-[11px] text-muted-foreground">
                            {idx + 1}
                          </TableCell>
                          <TableCell>
                            <p className="font-semibold text-foreground text-xs truncate max-w-[170px]">{item.name}</p>
                            <p className="text-[10px] text-muted-foreground font-mono">{item.nip}</p>
                          </TableCell>
                          <TableCell className="text-center">
                            <Badge
                              variant="outline"
                              className={`text-[9.5px] px-1.5 py-0.5 rounded-md ${getOpGroupBadgeClass(item.opGroup)}`}
                            >
                              {getOpGroupBadgeLabel(item.opGroup)}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-center font-mono font-bold text-xs text-teal-700 dark:text-teal-300">
                            {item.hadirCount}h
                          </TableCell>
                          <TableCell className="text-center font-mono text-xs text-emerald-600">
                            {item.tepatWaktuCount}h
                          </TableCell>
                          <TableCell className="text-center">
                            {item.telatCount > 0 ? (
                              <div className="flex flex-col items-center">
                                <Badge variant="outline" className="bg-amber-50 text-amber-700 border-amber-300 text-[9.5px]">
                                  {item.telatCount}x
                                </Badge>
                                <span className="font-mono text-[9px] text-amber-600">{item.totalLateMinutes}m</span>
                              </div>
                            ) : (
                              <span className="text-muted-foreground/40 font-mono text-xs">0</span>
                            )}
                          </TableCell>
                          <TableCell className="text-center font-mono text-xs">
                            {item.cutiCount > 0 ? (
                              <span className="font-bold text-blue-600">{item.cutiCount}h</span>
                            ) : (
                              <span className="text-muted-foreground/40">-</span>
                            )}
                          </TableCell>
                          <TableCell className="text-center font-mono text-xs">
                            {item.sakitCount > 0 ? `${item.sakitCount}h` : '-'}
                          </TableCell>
                          <TableCell className="text-center font-mono text-xs">
                            {item.izinCount > 0 ? `${item.izinCount}h` : '-'}
                          </TableCell>
                          <TableCell className="text-center font-mono text-xs">
                            {item.alpaCount > 0 ? (
                              <Badge variant="outline" className="bg-rose-50 text-rose-700 border-rose-300 font-bold text-[9.5px]">
                                {item.alpaCount}h
                              </Badge>
                            ) : (
                              <span className="text-muted-foreground/40 font-mono">0</span>
                            )}
                          </TableCell>
                          <TableCell className="text-center">
                            <Badge
                              variant="outline"
                              className={`text-[10px] font-mono font-bold ${
                                item.attendanceRate >= 95
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                                  : item.attendanceRate >= 80
                                  ? 'bg-amber-50 text-amber-700 border-amber-300'
                                  : 'bg-rose-50 text-rose-700 border-rose-300'
                              }`}
                            >
                              {item.attendanceRate}%
                            </Badge>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* Footer Summary Bar */}
              <div className="p-3 bg-muted/40 border-t border-border flex flex-col sm:flex-row items-center justify-between text-xs gap-2">
                <span className="text-muted-foreground font-medium">
                  Periode: <strong className="text-foreground">{selectedMonthLabel}</strong> • Ditampilkan: <strong className="text-foreground">{filteredList.length} Orang</strong>
                </span>
                <div className="flex items-center gap-4 font-mono font-bold text-xs">
                  <span>Total Kehadiran: <span className="text-teal-600">{filteredList.reduce((s, i) => s + i.hadirCount, 0)} Hari</span></span>
                  <span>Total Telat: <span className="text-amber-600">{filteredList.reduce((s, i) => s + i.telatCount, 0)}x ({filteredList.reduce((s, i) => s + i.totalLateMinutes, 0)}m)</span></span>
                  <span>Total Cuti/Izin/Sakit: <span className="text-blue-600">{filteredList.reduce((s, i) => s + i.cutiCount + i.sakitCount + i.izinCount, 0)}h</span></span>
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: REKAPAN 80 KARYAWAN & PLAFON RP 76 JT */}
          {activeTab === 'budget_80' && (
            <div className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="overflow-x-auto max-h-[48vh]">
                <Table>
                  <TableHeader className="bg-muted/40 sticky top-0 z-10">
                    <TableRow className="text-[11px] font-semibold text-muted-foreground border-b border-border">
                      <TableHead className="w-10 text-center">#</TableHead>
                      <TableHead className="min-w-[170px]">Karyawan &amp; NIP</TableHead>
                      <TableHead className="min-w-[130px]">Grup &amp; Shift</TableHead>
                      <TableHead className="min-w-[120px] text-center">Lembur Hari Live</TableHead>
                      <TableHead className="min-w-[130px] text-center">Lembur Kerja {summary.selectedMonthShort} (→ {summary.nextMonthShort})</TableHead>
                      <TableHead className="min-w-[110px] text-right">Gaji Pokok</TableHead>
                      <TableHead className="min-w-[100px] text-right">Pot. BPJS 4%</TableHead>
                      <TableHead className="min-w-[130px] text-right">Gaji Bersih (+N-1)</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="divide-y divide-border/60 text-xs">
                    {filteredList.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={8} className="py-8 text-center text-muted-foreground text-xs">
                          Tidak ada data karyawan yang cocok.
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredList.map((item, idx) => (
                        <TableRow key={item.userId} className="hover:bg-muted/30 transition-colors">
                          <TableCell className="text-center font-mono text-[11px] text-muted-foreground">
                            {idx + 1}
                          </TableCell>
                          <TableCell>
                            <p className="font-semibold text-foreground text-xs truncate max-w-[170px]">{item.name}</p>
                            <p className="text-[10px] text-muted-foreground font-mono">{item.nip}</p>
                          </TableCell>
                          <TableCell>
                            <Badge
                              variant="outline"
                              className={`text-[9.5px] px-1.5 py-0.2 rounded-md ${getOpGroupBadgeClass(item.opGroup)}`}
                            >
                              {getOpGroupBadgeLabel(item.opGroup)}
                            </Badge>
                            <p className="text-[10px] text-muted-foreground font-mono mt-0.5 truncate max-w-[120px]">
                              {item.shiftName}
                            </p>
                          </TableCell>
                          <TableCell className="text-center">
                            {item.todayOtHours > 0 ? (
                              <div className="flex flex-col items-center">
                                <Badge variant="outline" className="bg-emerald-50 text-emerald-700 border-emerald-300 font-bold text-[10px] px-1.5 py-0.2 rounded-full">
                                  ⚡ {item.todayOtHours} Jam {item.isTodayRelief ? '(Relief)' : ''}
                                </Badge>
                                <span className="font-mono text-[9px] text-emerald-600 dark:text-emerald-400 font-semibold">
                                  Rp {item.todayOtPay.toLocaleString('id-ID')}
                                </span>
                              </div>
                            ) : (
                              <span className="text-muted-foreground/40 font-mono text-[11px]">-</span>
                            )}
                          </TableCell>
                          <TableCell className="text-center">
                            <div className="flex flex-col items-center">
                              <span className="font-mono font-bold text-xs text-foreground">
                                {item.monthOtHours} Jam
                              </span>
                              <span className="font-mono text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                                Rp {item.monthOtPay.toLocaleString('id-ID')}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs">
                            Rp {item.baseSalary.toLocaleString('id-ID')}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs text-rose-600 dark:text-rose-400">
                            -Rp {item.totalBpjs.toLocaleString('id-ID')}
                          </TableCell>
                          <TableCell className="text-right font-mono font-bold text-xs text-primary">
                            Rp {item.netSalary.toLocaleString('id-ID')}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* Footer Summary Bar */}
              <div className="p-3 bg-muted/40 border-t border-border flex flex-col sm:flex-row items-center justify-between text-xs gap-2">
                <span className="text-muted-foreground font-medium">
                  Total Karyawan Ditampilkan: <strong className="text-foreground">{filteredList.length} Orang</strong> • Lembur masuk THP: <strong className="text-emerald-600">{summary.arrearsMonthShort} (N-1)</strong>
                </span>
                <div className="flex flex-wrap items-center gap-4 font-mono font-bold text-xs">
                  <span>Lembur Kerja ({summary.selectedMonthShort}): <span className="text-amber-600">Rp {filteredList.reduce((s, i) => s + i.monthOtPay, 0).toLocaleString('id-ID')}</span></span>
                  <span>Lembur Payroll ({summary.arrearsMonthShort}): <span className="text-emerald-600">Rp {filteredList.reduce((s, i) => s + i.arrearsOtPay, 0).toLocaleString('id-ID')}</span></span>
                  <span>Total Gaji Bersih: <span className="text-primary">Rp {filteredList.reduce((s, i) => s + i.netSalary, 0).toLocaleString('id-ID')}</span></span>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: LAPORAN LEMBUR PER KARYAWAN */}
          {activeTab === 'employee_overtime' && (
            <div className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="overflow-x-auto max-h-[48vh]">
                <Table>
                  <TableHeader className="bg-amber-500/10 sticky top-0 z-10">
                    <TableRow className="text-[11px] font-semibold text-muted-foreground border-b border-border">
                      <TableHead className="w-10 text-center">#</TableHead>
                      <TableHead className="min-w-[160px]">Karyawan &amp; NIP</TableHead>
                      <TableHead className="min-w-[95px] text-center">Kelompok</TableHead>
                      <TableHead className="min-w-[90px] text-center">SPKL</TableHead>
                      <TableHead className="min-w-[90px] text-center">Total Jam</TableHead>
                      <TableHead className="min-w-[200px]">Rincian Tanggal Lembur ({selectedMonthLabel})</TableHead>
                      <TableHead className="min-w-[130px] text-right">Nominal Lembur (Rp)</TableHead>
                      <TableHead className="min-w-[100px] text-center">Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="divide-y divide-border/60 text-xs">
                    {filteredEmployees.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={9} className="py-8 text-center text-muted-foreground text-xs">
                          Tidak ada data karyawan yang cocok.
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredEmployees.map((item, idx) => (
                        <TableRow key={item.userId} className={`hover:bg-muted/30 transition-colors ${item.monthOtHours > 0 ? 'bg-amber-500/5' : ''}`}>
                          <TableCell className="text-center font-mono text-[11px] text-muted-foreground">
                            {idx + 1}
                          </TableCell>
                          <TableCell>
                            <p className="font-semibold text-foreground text-xs truncate max-w-[160px]">{item.name}</p>
                            <p className="text-[10px] text-muted-foreground font-mono">{item.nip}</p>
                          </TableCell>
                          <TableCell className="text-center">
                            <Badge
                              variant="outline"
                              className={`text-[9.5px] px-1.5 py-0.5 rounded-md ${getOpGroupBadgeClass(item.opGroup)}`}
                            >
                              {getOpGroupBadgeLabel(item.opGroup)}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-center font-mono font-bold text-xs">
                            {item.spklCount > 0 ? `${item.spklCount}x` : '-'}
                          </TableCell>
                          <TableCell className="text-center font-mono font-bold text-xs text-amber-700 dark:text-amber-400">
                            {item.monthOtHours > 0 ? `${item.monthOtHours} Jam` : '0 Jam'}
                          </TableCell>
                          <TableCell>
                            <p className="text-[10.5px] font-mono text-muted-foreground max-w-[280px] truncate" title={item.otDateDetails}>
                              {item.otDateDetails}
                            </p>
                          </TableCell>
                          <TableCell className="text-right font-mono font-bold text-xs text-emerald-600 dark:text-emerald-400">
                            Rp {item.monthOtPay.toLocaleString('id-ID')}
                          </TableCell>
                          <TableCell className="text-center">
                            {item.monthOtHours > 0 ? (
                              <Badge variant="outline" className="bg-emerald-50 text-emerald-700 border-emerald-300 text-[9.5px]">
                                Disetujui
                              </Badge>
                            ) : (
                              <span className="text-muted-foreground/40 text-[10px]">-</span>
                            )}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* Footer Summary Bar */}
              <div className="p-3 bg-muted/40 border-t border-border flex flex-col sm:flex-row items-center justify-between text-xs gap-2">
                <span className="text-muted-foreground font-medium">
                  Karyawan Lembur: <strong className="text-amber-600">{filteredEmployees.filter(i => i.monthOtHours > 0).length} Orang</strong> • Total Penugasan: <strong className="text-foreground">{filteredEmployees.reduce((s, i) => s + i.spklCount, 0)}x SPKL</strong>
                </span>
                <div className="flex items-center gap-4 font-mono font-bold text-xs">
                  <span>Total Jam Lembur: <span className="text-foreground">{filteredEmployees.reduce((s, i) => s + i.monthOtHours, 0)} Jam</span></span>
                  <span>Total Nominal: <span className="text-amber-600">Rp {filteredEmployees.reduce((s, i) => s + i.monthOtPay, 0).toLocaleString('id-ID')}</span></span>
                </div>
              </div>
            </div>
          )}

          {/* TAB 4: REKAPITULASI PENGGAJIAN & REMUNERASI (SINKRON 1:1 DENGAN SLIP GAJI RESMI — TANPA PPH 21 & DIVISI) */}
          {activeTab === 'payroll_recap' && (
            <>
            {needsPayrollRegen && (
              <div className="mb-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-50 dark:bg-amber-950/30 px-3 py-2">
                <div className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                  <span>
                    Presensi bulan {selectedMonthLabel} berubah setelah slip gaji dibuat. Rekap masih memakai potongan lama — klik <strong>Generate Ulang</strong> agar sinkron.
                  </span>
                </div>
                <Button
                  type="button"
                  size="sm"
                  onClick={handleRegeneratePayroll}
                  disabled={regeneratingPayroll}
                  className="bg-amber-600 hover:bg-amber-700 text-white text-xs h-7 shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 mr-1 ${regeneratingPayroll ? 'animate-spin' : ''}`} />
                  {regeneratingPayroll ? 'Menyinkronkan...' : 'Generate Ulang'}
                </Button>
              </div>
            )}
            <div className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="overflow-x-auto max-h-[48vh]">
                <Table>
                  <TableHeader className="bg-emerald-700/10 sticky top-0 z-10">
                    <TableRow className="text-[11px] font-semibold text-muted-foreground border-b border-border">
                      <TableHead rowSpan={2} className="w-10 text-center align-middle">#</TableHead>
                      <TableHead rowSpan={2} className="min-w-[165px] align-middle">Karyawan &amp; NIP</TableHead>
                      <TableHead rowSpan={2} className="min-w-[100px] text-center align-middle">Kelompok</TableHead>
                      <TableHead rowSpan={2} className="min-w-[72px] text-center align-middle bg-sky-50/60 dark:bg-sky-950/30">Jumlah Hari Kerja</TableHead>
                      <TableHead colSpan={4} className="text-center border-b border-border bg-sky-50/60 dark:bg-sky-950/30">KET.</TableHead>
                      <TableHead rowSpan={2} className="min-w-[110px] text-right align-middle">
                        {selectedGroup === 'RUMAH TANGGA' ? 'Upah' : 'Nilai Upah'}
                      </TableHead>
                      {selectedGroup !== 'RUMAH TANGGA' && (
                        <TableHead rowSpan={2} className="min-w-[105px] text-right text-sky-700 align-middle">Pesangon</TableHead>
                      )}
                      <TableHead rowSpan={2} className="min-w-[120px] text-right align-middle">Lembur {summary.arrearsMonthShort}</TableHead>
                      <TableHead rowSpan={2} className="min-w-[95px] text-right align-middle">BPJS Kes 1%</TableHead>
                      {selectedGroup !== 'RUMAH TANGGA' && (
                        <TableHead rowSpan={2} className="min-w-[105px] text-right align-middle">BPJS Kes. Keluarga</TableHead>
                      )}
                      <TableHead rowSpan={2} className="min-w-[95px] text-right align-middle">BPJS TK 3%</TableHead>
                      <TableHead rowSpan={2} className="min-w-[90px] text-right align-middle">Pot. Lain</TableHead>
                      <TableHead rowSpan={2} className="min-w-[110px] text-right align-middle">Total Potongan</TableHead>
                      <TableHead rowSpan={2} className="min-w-[130px] text-right text-emerald-700 align-middle">
                        {selectedGroup === 'RUMAH TANGGA' ? 'Total Upah' : 'THP + Lembur'}
                      </TableHead>
                    </TableRow>
                    <TableRow className="text-[10.5px] font-bold text-muted-foreground border-b border-border bg-sky-50/60 dark:bg-sky-950/30">
                      <TableHead className="w-10 text-center text-rose-700">A</TableHead>
                      <TableHead className="w-10 text-center text-amber-700">SK</TableHead>
                      <TableHead className="w-10 text-center text-blue-700">I</TableHead>
                      <TableHead className="w-10 text-center text-emerald-700">CT</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="divide-y divide-border/60 text-xs">
                    {filteredList.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={selectedGroup === 'RUMAH TANGGA' ? 15 : 17} className="py-8 text-center text-muted-foreground text-xs">
                          Tidak ada data karyawan yang cocok.
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredList.map((item, idx) => {
                        const l1 = timesheetAttSummary[item.userId];
                        const jmlHk = l1 ? l1.totalHadir : item.hadirCount;
                        const cntA = l1 ? l1.countA : item.alpaCount;
                        const cntSK = l1 ? l1.countSK : item.sakitCount;
                        const cntI = l1 ? l1.countI : item.izinCount;
                        const cntCT = l1 ? l1.countCT : item.cutiCount;
                        return (
                        <TableRow key={item.userId} className="hover:bg-muted/30 transition-colors">
                          <TableCell className="text-center font-mono text-[11px] text-muted-foreground">
                            {idx + 1}
                          </TableCell>
                          <TableCell>
                            <p className="font-semibold text-foreground text-xs truncate max-w-[165px]">{item.name}</p>
                            <p className="text-[10px] text-muted-foreground font-mono">{item.nip}</p>
                          </TableCell>
                          <TableCell className="text-center">
                            <Badge
                              variant="outline"
                              className={`text-[9.5px] px-1.5 py-0.5 rounded-md ${getOpGroupBadgeClass(item.opGroup)}`}
                            >
                              {getOpGroupBadgeLabel(item.opGroup)}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-center font-mono font-bold text-xs">{jmlHk}</TableCell>
                          <TableCell className="text-center font-mono text-xs text-rose-700">{cntA}</TableCell>
                          <TableCell className="text-center font-mono text-xs text-amber-700">{cntSK}</TableCell>
                          <TableCell className="text-center font-mono text-xs text-blue-700">{cntI}</TableCell>
                          <TableCell className="text-center font-mono text-xs text-emerald-700">{cntCT}</TableCell>
                          <TableCell className="text-right font-mono text-xs">
                            Rp {item.baseSalary.toLocaleString('id-ID')}
                          </TableCell>
                          {selectedGroup !== 'RUMAH TANGGA' && (
                            <TableCell className="text-right font-mono text-xs font-semibold text-sky-700 dark:text-sky-400">
                              {item.pesangonAmount > 0 ? `+Rp ${item.pesangonAmount.toLocaleString('id-ID')}` : <span className="text-muted-foreground font-normal">-</span>}
                            </TableCell>
                          )}
                          <TableCell className="text-right font-mono text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                            {item.opGroup === 'KARYAWAN TETAP' ? (
                              <span className="text-muted-foreground font-normal">-</span>
                            ) : item.arrearsOtPay > 0 ? (
                              <>+Rp {item.arrearsOtPay.toLocaleString('id-ID')}</>
                            ) : (
                              <span className="text-muted-foreground font-normal">Rp 0</span>
                            )}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs text-rose-600 dark:text-rose-400">
                            {item.bpjsKes > 0 ? `-Rp ${item.bpjsKes.toLocaleString('id-ID')}` : <span className="text-muted-foreground">-</span>}
                          </TableCell>
                          {selectedGroup !== 'RUMAH TANGGA' && (
                            <TableCell className="text-right font-mono text-xs text-rose-600 dark:text-rose-400">
                              {item.bpjsKesKeluarga > 0 ? `-Rp ${item.bpjsKesKeluarga.toLocaleString('id-ID')}` : <span className="text-muted-foreground">-</span>}
                            </TableCell>
                          )}
                          <TableCell className="text-right font-mono text-xs text-rose-600 dark:text-rose-400">
                            {item.bpjsTk > 0 ? `-Rp ${item.bpjsTk.toLocaleString('id-ID')}` : <span className="text-muted-foreground">-</span>}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs text-rose-600 dark:text-rose-400">
                            {item.otherDeduction > 0 ? `-Rp ${item.otherDeduction.toLocaleString('id-ID')}` : <span className="text-muted-foreground">-</span>}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs font-semibold text-rose-700 dark:text-rose-400">
                            {item.totalDeductions > 0 ? `-Rp ${item.totalDeductions.toLocaleString('id-ID')}` : <span className="text-muted-foreground">-</span>}
                          </TableCell>
                          <TableCell className="text-right font-mono font-bold text-xs text-primary">
                            Rp {item.netSalary.toLocaleString('id-ID')}
                          </TableCell>
                        </TableRow>
                        );
                      })
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* Footer Summary Bar */}
              <div className="p-3 bg-muted/40 border-t border-border flex flex-col sm:flex-row items-center justify-between text-xs gap-2">
                <span className="text-muted-foreground font-medium">
                  {hasAuthoritativeSlips ? (
                    <>✅ Sinkron Live Slip Gaji <strong className="text-foreground">{selectedMonthLabel}</strong> (Lembur {summary.arrearsMonthLabel})</>
                  ) : (
                    <>Bulan Mundur N-1: <strong className="text-foreground">Lembur {summary.arrearsMonthLabel} → Dibayar {selectedMonthLabel}</strong></>
                  )}
                </span>
                <div className="flex flex-wrap items-center gap-3 font-mono font-bold text-xs">
                  <span>Pokok: <span className="text-foreground">Rp {filteredList.reduce((s, i) => s + i.baseSalary, 0).toLocaleString('id-ID')}</span></span>
                  <span>Pesangon: <span className="text-sky-600">+Rp {filteredList.reduce((s, i) => s + i.pesangonAmount, 0).toLocaleString('id-ID')}</span></span>
                  <span>Lembur ({summary.arrearsMonthShort}): <span className="text-emerald-600">+Rp {filteredList.reduce((s, i) => s + i.arrearsOtPay, 0).toLocaleString('id-ID')}</span></span>
                  <span>Potongan: <span className="text-rose-600">-Rp {filteredList.reduce((s, i) => s + i.totalDeductions, 0).toLocaleString('id-ID')}</span></span>
                  <span>THP: <span className="text-primary">Rp {filteredList.reduce((s, i) => s + i.netSalary, 0).toLocaleString('id-ID')}</span></span>
                </div>
              </div>
            </div>
            </>
          )}

          {/* TAB 5: REKAPAN PER KELOMPOK (3 KELOMPOK RESMI PT FRP — SINKRON SLIP GAJI) */}
          {activeTab === 'division_overtime' && (
            <div className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="overflow-x-auto max-h-[48vh]">
                <Table>
                  <TableHeader className="bg-indigo-500/10 sticky top-0 z-10">
                    <TableRow className="text-[11px] font-semibold text-muted-foreground border-b border-border">
                      <TableHead className="w-10 text-center">#</TableHead>
                      <TableHead className="min-w-[180px]">Kelompok Resmi PT. FRP</TableHead>
                      <TableHead className="min-w-[90px] text-center">Personil</TableHead>
                      <TableHead className="min-w-[120px] text-right">Upah Pokok</TableHead>
                      <TableHead className="min-w-[115px] text-right text-sky-700">Pesangon</TableHead>
                      <TableHead className="min-w-[125px] text-right">Lembur {summary.arrearsMonthShort}</TableHead>
                      <TableHead className="min-w-[115px] text-right">Total Potongan</TableHead>
                      <TableHead className="min-w-[135px] text-right text-emerald-700">Total Gaji Bersih (THP)</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="divide-y divide-border/60 text-xs">
                    {filteredDivisions.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={8} className="py-8 text-center text-muted-foreground text-xs">
                          Tidak ada data kelompok yang cocok.
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredDivisions.map((d, idx) => (
                        <TableRow key={d.divisionName} className="hover:bg-muted/30 transition-colors">
                          <TableCell className="text-center font-mono text-[11px] text-muted-foreground">
                            {idx + 1}
                          </TableCell>
                          <TableCell className="font-semibold text-foreground text-xs">
                            <p>{d.divisionName}</p>
                            <Badge
                              variant="outline"
                              className={`text-[9px] px-1.5 py-0 rounded-md mt-0.5 ${getOpGroupBadgeClass(d.opGroup)}`}
                            >
                              {getOpGroupFullLabel(d.opGroup)}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-center font-mono font-medium text-xs">
                            {d.totalEmployees} Org
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs">
                            Rp {d.totalBaseSalary.toLocaleString('id-ID')}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs font-semibold text-sky-700 dark:text-sky-400">
                            {d.totalPesangon > 0 ? `+Rp ${d.totalPesangon.toLocaleString('id-ID')}` : '-'}
                          </TableCell>
                          <TableCell className="text-right font-mono font-bold text-xs text-emerald-600 dark:text-emerald-400">
                            {d.opGroup === 'KARYAWAN TETAP' ? (
                              <span className="text-muted-foreground font-normal">Non-Lembur</span>
                            ) : (
                              `+Rp ${d.totalArrearsOtPay.toLocaleString('id-ID')}`
                            )}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs text-rose-600 dark:text-rose-400">
                            -Rp {d.totalDeductions.toLocaleString('id-ID')}
                          </TableCell>
                          <TableCell className="text-right font-mono font-bold text-xs text-primary">
                            Rp {d.totalNetSalary.toLocaleString('id-ID')}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* Footer Summary Bar */}
              <div className="p-3 bg-muted/40 border-t border-border flex flex-col sm:flex-row items-center justify-between text-xs gap-2">
                <span className="text-muted-foreground font-medium">
                  Total Kelompok: <strong className="text-foreground">{filteredDivisions.length} Kelompok</strong> • Total Personil: <strong className="text-foreground">{filteredDivisions.reduce((s, d) => s + d.totalEmployees, 0)} Orang</strong>
                </span>
                <div className="flex flex-wrap items-center gap-3 font-mono font-bold text-xs">
                  <span>Lembur ({summary.arrearsMonthShort}): <span className="text-emerald-600">Rp {filteredDivisions.reduce((s, d) => s + d.totalArrearsOtPay, 0).toLocaleString('id-ID')}</span></span>
                  <span>Total THP: <span className="text-primary">Rp {filteredDivisions.reduce((s, d) => s + d.totalNetSalary, 0).toLocaleString('id-ID')}</span></span>
                </div>
              </div>
            </div>
          )}
        </div>

        <DialogFooter className="p-4 bg-muted/20 border-t border-border flex items-center justify-end">
          <Button variant="ghost" size="sm" onClick={onClose} className="rounded-xl text-xs">
            Tutup
          </Button>
        </DialogFooter>

        {/* Master 41-Column Time Sheet & Overtime PDF Modal */}
        <HrmTimeSheetPdfModal
          open={timeSheetOpen}
          onClose={() => setTimeSheetOpen(false)}
          employees={users}
          attendances={attendances}
          overtimes={initialOvertimes}
          leaves={leaves}
          initialMonth={selectedMonth}
        />

        {/* Interactive 7-Sub-Row SPL Multiplier Matrix Modal */}
        <HrmSplMultiplierMatrixModal
          open={splMatrixOpen}
          onClose={() => setSplMatrixOpen(false)}
          employees={users}
          attendances={attendances}
          overtimes={initialOvertimes}
          leaves={leaves}
          initialMonth={selectedMonth}
        />
      </DialogContent>
    </Dialog>
  );
};
