import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { api } from '@/services/apiClient';
import { getTodayDateStr } from '@/services/hrmService';
import { getEmployeeCategoryGroup, isLeadershipSpecialFieldOfficer } from '@/types/hrm';
import { shiftYearMonth, formatYearMonthId } from '@/lib/frpPayrollCalculations';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import {
  CheckCircle2,
  Clock,
  CalendarDays,
  Briefcase,
  RefreshCw,
  Search,
  Users,
  Wallet,
  TrendingUp,
  AlertTriangle,
  Ship,
  Home,
  UserCheck,
  Calendar,
} from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  PieChart,
  Pie,
  Cell,
  Legend,
} from 'recharts';

export type PimpinanStatusMode = 'hadir' | 'terlambat' | 'cuti' | 'lembur';
type FrpGroupKey = 'SHIPMENT' | 'RUMAH TANGGA' | 'KARYAWAN TETAP';

const SHIPMENT_CAP = 65_000_000;
const RUMAH_TANGGA_CAP = 4_000_000;
const TOTAL_CAP = SHIPMENT_CAP + RUMAH_TANGGA_CAP;

const fmtRp = (n: number) => `Rp ${Math.round(n || 0).toLocaleString('id-ID')}`;

const GROUP_COLORS: Record<FrpGroupKey, string> = {
  SHIPMENT: '#0284c7',
  'RUMAH TANGGA': '#d97706',
  'KARYAWAN TETAP': '#7c3aed',
};

const GROUP_META: Array<{ key: FrpGroupKey; label: string; short: string; icon: React.ElementType; badgeClass: string }> = [
  {
    key: 'SHIPMENT',
    label: 'Shipment',
    short: 'Shipment (47)',
    icon: Ship,
    badgeClass: 'bg-sky-500/10 text-sky-700 border-sky-500/30 dark:text-sky-300',
  },
  {
    key: 'RUMAH TANGGA',
    label: 'Rumah Tangga',
    short: 'Rumah Tangga (33)',
    icon: Home,
    badgeClass: 'bg-amber-500/10 text-amber-700 border-amber-500/30 dark:text-amber-300',
  },
  {
    key: 'KARYAWAN TETAP',
    label: 'Karyawan Tetap',
    short: 'Karyawan Tetap (3)',
    icon: UserCheck,
    badgeClass: 'bg-violet-500/10 text-violet-700 border-violet-500/30 dark:text-violet-300',
  },
];

function resolveGroup(item: any): FrpGroupKey {
  if (isLeadershipSpecialFieldOfficer(item)) return 'KARYAWAN TETAP';
  const g = getEmployeeCategoryGroup(item);
  if (g === 'KARYAWAN TETAP') return 'KARYAWAN TETAP';
  if (g === 'RUMAH TANGGA') return 'RUMAH TANGGA';
  return 'SHIPMENT';
}

export const HrmPimpinanStatusPage: React.FC<{ mode: PimpinanStatusMode }> = ({ mode }) => {
  const todayStr = getTodayDateStr();
  const currentYm = todayStr.slice(0, 7);

  const [selectedMonth, setSelectedMonth] = useState<string>(currentYm);
  const [scope, setScope] = useState<'today' | 'month'>(mode === 'hadir' || mode === 'terlambat' ? 'today' : 'month');
  const [groupFilter, setGroupFilter] = useState<'ALL' | FrpGroupKey>('ALL');
  const [search, setSearch] = useState('');

  const [attendances, setAttendances] = useState<any[]>([]);
  const [leaves, setLeaves] = useState<any[]>([]);
  const [overtimes, setOvertimes] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [lastSyncedAt, setLastSyncedAt] = useState('');

  useEffect(() => {
    setScope(mode === 'hadir' || mode === 'terlambat' ? 'today' : 'month');
    setSearch('');
  }, [mode]);

  const loadData = useCallback(async () => {
    setIsLoading(true);
    const ts = Date.now();
    try {
      const [aRes, lRes, oRes] = await Promise.all([
        api.get<{ success: boolean; data: any[] }>(`/attendances?month=${selectedMonth}&_t=${ts}`).catch(() => null),
        api.get<{ success: boolean; data: any[] }>(`/leaves?_t=${ts}`).catch(() => null),
        api.get<{ success: boolean; data: any[] }>(`/overtime?month=${selectedMonth}&_t=${ts}`).catch(() => null),
      ]);
      if (aRes?.success && Array.isArray(aRes.data)) setAttendances(aRes.data);
      if (lRes?.success && Array.isArray(lRes.data)) setLeaves(lRes.data);
      if (oRes?.success && Array.isArray(oRes.data)) setOvertimes(oRes.data);
      setLastSyncedAt(
        new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      );
    } finally {
      setIsLoading(false);
    }
  }, [selectedMonth]);

  useEffect(() => {
    loadData();
    const onMutated = () => loadData();
    window.addEventListener('hrm_attendance_updated', onMutated);
    window.addEventListener('hrm_overtime_updated', onMutated);
    window.addEventListener('hrm_leaves_updated', onMutated);
    return () => {
      window.removeEventListener('hrm_attendance_updated', onMutated);
      window.removeEventListener('hrm_overtime_updated', onMutated);
      window.removeEventListener('hrm_leaves_updated', onMutated);
    };
  }, [loadData]);

  // ── 1. HADIR DATA ──
  const hadirRecords = useMemo(() => {
    return attendances
      .filter((a) => {
        const dt = String(a.attendanceDateStr || a.attendance_date || a.attendanceDate || '').slice(0, 10);
        if (!dt.startsWith(selectedMonth)) return false;
        if (scope === 'today' && dt !== todayStr) return false;
        const st = String(a.status || '').toLowerCase();
        return st === 'hadir' || st === 'terlambat' || st === 'present' || Boolean(a.clock_in || a.clockIn);
      })
      .map((a) => {
        const grp = resolveGroup({
          nip: a.userNip || a.user_nip,
          fullName: a.userName || a.user_name,
          divisionName: a.division_name || a.divisionName,
        });
        const lm = Number(a.late_minutes ?? a.lateMinutes ?? 0);
        return {
          id: a.id,
          name: a.userName || a.user_name || 'Karyawan',
          nip: a.userNip || a.user_nip || '-',
          division: a.division_name || a.divisionName || '-',
          group: grp,
          date: String(a.attendanceDateStr || a.attendance_date || a.attendanceDate || '').slice(0, 10),
          clockIn: a.clock_in || a.clockIn || '-',
          clockOut: a.clock_out || a.clockOut || '-',
          lateMinutes: lm,
          isLate: lm > 0 || String(a.status || '').toLowerCase() === 'terlambat',
        };
      })
      .sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name));
  }, [attendances, selectedMonth, scope, todayStr]);

  // ── 2. TERLAMBAT DATA ──
  const terlambatRecords = useMemo(() => {
    return hadirRecords
      .filter((r) => r.isLate && r.lateMinutes > 0)
      .map((r) => ({
        ...r,
        // Potongan keterlambatan HANYA aktif untuk 3 Karyawan Tetap (Aslam, Samsi, Takdir)
        penaltyRp: r.group === 'KARYAWAN TETAP' && r.date >= '2026-10-03' ? r.lateMinutes * 1000 : 0,
      }))
      .sort((a, b) => b.lateMinutes - a.lateMinutes);
  }, [hadirRecords]);

  // ── 3. CUTI DATA ──
  const cutiRecords = useMemo(() => {
    const monthStart = `${selectedMonth}-01`;
    const monthEnd = `${selectedMonth}-31`;
    return leaves
      .filter((l) => {
        const s = String(l.start_date || l.startDate || '').slice(0, 10);
        const e = String(l.end_date || l.endDate || s).slice(0, 10);
        if (!s) return false;
        return s <= monthEnd && e >= monthStart;
      })
      .map((l) => {
        const grp = resolveGroup({
          nip: l.user_nip || l.userNip,
          fullName: l.user_name || l.userName || l.full_name,
          divisionName: l.division_name || l.divisionName,
        });
        const s = String(l.start_date || l.startDate || '').slice(0, 10);
        const e = String(l.end_date || l.endDate || s).slice(0, 10);
        const days = Number(l.total_days || l.totalDays || l.duration_days || 1);
        return {
          id: l.id,
          name: l.user_name || l.userName || l.full_name || 'Karyawan',
          nip: l.user_nip || l.userNip || '-',
          division: l.division_name || l.divisionName || '-',
          group: grp,
          leaveType: String(l.leave_type || l.leaveType || 'cuti'),
          startDate: s,
          endDate: e,
          days,
          status: String(l.status || 'pending').toLowerCase(),
          reason: l.reason || '-',
        };
      })
      .sort((a, b) => b.startDate.localeCompare(a.startDate));
  }, [leaves, selectedMonth]);

  // ── 4. LEMBUR DATA + BUDGET PROGRESS ──
  const lemburRecords = useMemo(() => {
    return overtimes
      .filter((o) => {
        const dt = String(o.date_str || o.date || '').slice(0, 10);
        if (!dt.startsWith(selectedMonth)) return false;
        const grp = resolveGroup({
          nip: o.userNip || o.user_nip,
          fullName: o.userName || o.user_name,
          divisionName: o.division_name || o.divisionName,
        });
        // 3 Karyawan Tetap Non-Lembur
        if (grp === 'KARYAWAN TETAP') return false;
        return true;
      })
      .map((o) => {
        const grp = resolveGroup({
          nip: o.userNip || o.user_nip,
          fullName: o.userName || o.user_name,
          divisionName: o.division_name || o.divisionName,
        });
        const realHours = Number(o.durationHours ?? o.duration_hours ?? 0);
        const paidHours = Number(o.approvedHours ?? o.approved_hours ?? realHours);
        const pay = Number(o.compensation_amount ?? o.compensationAmount ?? o.total_pay ?? o.totalPay ?? 0);
        return {
          id: o.id,
          name: o.userName || o.user_name || 'Karyawan',
          nip: o.userNip || o.user_nip || '-',
          division: o.division_name || o.divisionName || '-',
          group: grp,
          date: String(o.date_str || o.date || '').slice(0, 10),
          realHours,
          paidHours,
          pay,
          status: String(o.status || 'pending').toLowerCase(),
          task: o.taskDescription || o.task_description || '-',
        };
      })
      .sort((a, b) => b.date.localeCompare(a.date) || b.pay - a.pay);
  }, [overtimes, selectedMonth]);

  const overtimeBudget = useMemo(() => {
    const approved = lemburRecords.filter((r) => r.status === 'approved' || r.status === 'completed');
    const shipmentPay = approved.filter((r) => r.group === 'SHIPMENT').reduce((s, r) => s + r.pay, 0);
    const rtPay = approved.filter((r) => r.group === 'RUMAH TANGGA').reduce((s, r) => s + r.pay, 0);
    const totalPay = shipmentPay + rtPay;
    const shipmentPct = Math.round((shipmentPay / SHIPMENT_CAP) * 1000) / 10;
    const rtPct = Math.round((rtPay / RUMAH_TANGGA_CAP) * 1000) / 10;
    const totalPct = Math.round((totalPay / TOTAL_CAP) * 1000) / 10;
    return {
      shipmentPay,
      shipmentRemaining: Math.max(0, SHIPMENT_CAP - shipmentPay),
      shipmentPct,
      rtPay,
      rtRemaining: Math.max(0, RUMAH_TANGGA_CAP - rtPay),
      rtPct,
      totalPay,
      totalRemaining: Math.max(0, TOTAL_CAP - totalPay),
      totalPct,
      totalHours: approved.reduce((s, r) => s + r.realHours, 0),
      totalSpkl: approved.length,
    };
  }, [lemburRecords]);

  // ── GROUP CHART DATA ──
  const groupChartData = useMemo(() => {
    return GROUP_META.map((gm) => {
      if (mode === 'hadir') {
        const list = hadirRecords.filter((r) => r.group === gm.key);
        const onTime = list.filter((r) => !r.isLate).length;
        const late = list.filter((r) => r.isLate).length;
        return { name: gm.label, key: gm.key, primary: list.length, onTime, late };
      }
      if (mode === 'terlambat') {
        const list = terlambatRecords.filter((r) => r.group === gm.key);
        const mins = list.reduce((s, r) => s + r.lateMinutes, 0);
        const penalty = list.reduce((s, r) => s + r.penaltyRp, 0);
        return { name: gm.label, key: gm.key, primary: list.length, secondary: mins, penalty };
      }
      if (mode === 'cuti') {
        const list = cutiRecords.filter((r) => r.group === gm.key);
        const days = list.reduce((s, r) => s + r.days, 0);
        return { name: gm.label, key: gm.key, primary: list.length, secondary: days };
      }
      const list = lemburRecords.filter((r) => r.group === gm.key && (r.status === 'approved' || r.status === 'completed'));
      const payJuta = Math.round((list.reduce((s, r) => s + r.pay, 0) / 1_000_000) * 100) / 100;
      const capJuta = gm.key === 'SHIPMENT' ? 65 : gm.key === 'RUMAH TANGGA' ? 4 : 0;
      return { name: gm.label, key: gm.key, primary: payJuta, capJuta, count: list.length };
    });
  }, [mode, hadirRecords, terlambatRecords, cutiRecords, lemburRecords]);

  const pieData = useMemo(() => {
    if (mode === 'hadir') {
      const onTime = hadirRecords.filter((r) => !r.isLate).length;
      const late = hadirRecords.filter((r) => r.isLate).length;
      return [
        { name: 'Tepat Waktu', value: onTime, color: '#059669' },
        { name: 'Terlambat', value: late, color: '#f59e0b' },
      ];
    }
    return groupChartData.map((g) => ({
      name: g.name,
      value: g.primary,
      color: GROUP_COLORS[g.key as FrpGroupKey],
    }));
  }, [mode, hadirRecords, groupChartData]);

  // ── FILTERED ROWS FOR TABLE ──
  const filterByGroupAndSearch = <T extends { group: FrpGroupKey; name: string; nip: string; division: string }>(rows: T[]) => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (groupFilter !== 'ALL' && r.group !== groupFilter) return false;
      if (q && !r.name.toLowerCase().includes(q) && !r.nip.toLowerCase().includes(q) && !r.division.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  };

  const pageConfig = {
    hadir: {
      title: 'Karyawan Hadir per Kelompok',
      subtitle: 'Rekapitulasi real-time personil hadir (Tepat Waktu & Terlambat) berdasarkan 3 kelompok resmi PT. FRP.',
      icon: CheckCircle2,
      accent: 'text-emerald-600 bg-emerald-500/10',
    },
    terlambat: {
      title: 'Karyawan Terlambat per Kelompok',
      subtitle: 'Monitoring kedisiplinan jam masuk. Potongan denda keterlambatan (Rp 1.000/menit) hanya aktif untuk 3 Karyawan Tetap (Aslam, Samsi, Takdir).',
      icon: Clock,
      accent: 'text-amber-600 bg-amber-500/10',
    },
    cuti: {
      title: 'Karyawan Cuti, Izin & Sakit per Kelompok',
      subtitle: 'Pemantauan pengajuan dan realisasi cuti tahunan, sakit, serta izin berdasarkan 3 kelompok resmi PT. FRP.',
      icon: CalendarDays,
      accent: 'text-sky-600 bg-sky-500/10',
    },
    lembur: {
      title: 'Karyawan Lembur & Progress Budget Berjalan',
      subtitle: 'Pengawasan realisasi lembur SPKL dan serapan pagu anggaran (Shipment Rp 65 Jt • Rumah Tangga Rp 4 Jt • Karyawan Tetap Non-Lembur).',
      icon: Briefcase,
      accent: 'text-indigo-600 bg-indigo-500/10',
    },
  }[mode];

  const PageIcon = pageConfig.icon;
  const filteredHadir = useMemo(() => filterByGroupAndSearch(hadirRecords), [hadirRecords, groupFilter, search]);
  const filteredTerlambat = useMemo(() => filterByGroupAndSearch(terlambatRecords), [terlambatRecords, groupFilter, search]);
  const filteredCuti = useMemo(() => filterByGroupAndSearch(cutiRecords), [cutiRecords, groupFilter, search]);
  const filteredLembur = useMemo(() => filterByGroupAndSearch(lemburRecords), [lemburRecords, groupFilter, search]);

  const prevYm = shiftYearMonth(currentYm, -1);
  const nextYm = shiftYearMonth(currentYm, 1);

  return (
    <div className="space-y-5 pb-8">
      {/* Header Bar */}
      <Card className="rounded-2xl border-border bg-card shadow-xs">
        <CardContent className="p-4 sm:p-5 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 ${pageConfig.accent}`}>
                <PageIcon className="w-5 h-5" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-lg sm:text-xl font-black text-foreground tracking-tight">{pageConfig.title}</h1>
                  {lastSyncedAt && (
                    <Badge variant="outline" className="text-[10px] font-mono bg-emerald-500/10 text-emerald-700 border-emerald-500/30">
                      Live DB • {lastSyncedAt}
                    </Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground mt-0.5">{pageConfig.subtitle}</p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {(mode === 'hadir' || mode === 'terlambat') && (
                <div className="flex bg-muted p-1 rounded-xl border border-border text-xs font-bold">
                  <button
                    type="button"
                    onClick={() => setScope('today')}
                    className={`px-3 py-1 rounded-lg transition-all ${scope === 'today' ? 'bg-primary text-primary-foreground shadow-xs' : 'text-muted-foreground'}`}
                  >
                    Hari Ini
                  </button>
                  <button
                    type="button"
                    onClick={() => setScope('month')}
                    className={`px-3 py-1 rounded-lg transition-all ${scope === 'month' ? 'bg-primary text-primary-foreground shadow-xs' : 'text-muted-foreground'}`}
                  >
                    Bulan Ini
                  </button>
                </div>
              )}

              {mode === 'lembur' && (
                <div className="flex bg-muted p-1 rounded-xl border border-border text-[11px] font-bold">
                  {[
                    { ym: prevYm, label: `Bulan Lalu (${formatYearMonthId(prevYm, true)})` },
                    { ym: currentYm, label: `Berjalan (${formatYearMonthId(currentYm, true)})` },
                    { ym: nextYm, label: `Bulan Depan (${formatYearMonthId(nextYm, true)})` },
                  ].map((opt) => (
                    <button
                      key={opt.ym}
                      type="button"
                      onClick={() => setSelectedMonth(opt.ym)}
                      className={`px-2.5 py-1 rounded-lg transition-all ${selectedMonth === opt.ym ? 'bg-indigo-600 text-white shadow-xs' : 'text-muted-foreground hover:text-foreground'}`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}

              <div className="flex items-center gap-1.5 bg-muted/50 border border-border rounded-xl px-2.5 h-9">
                <Calendar className="w-3.5 h-3.5 text-primary" />
                <input
                  type="month"
                  value={selectedMonth}
                  onChange={(e) => e.target.value && setSelectedMonth(e.target.value)}
                  className="bg-transparent text-xs font-mono font-bold text-foreground focus:outline-none"
                />
              </div>

              <Button variant="outline" size="sm" onClick={loadData} disabled={isLoading} className="h-9 rounded-xl text-xs font-bold gap-1.5">
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                Sync
              </Button>
            </div>
          </div>

          {/* 3 Official FRP Group Pills */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-border/60">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setGroupFilter('ALL')}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-all ${
                  groupFilter === 'ALL' ? 'bg-primary text-primary-foreground border-primary' : 'bg-muted/40 text-muted-foreground border-border hover:bg-muted'
                }`}
              >
                Semua Kelompok (83)
              </button>
              {GROUP_META.map((g) => {
                const Icon = g.icon;
                return (
                  <button
                    key={g.key}
                    type="button"
                    onClick={() => setGroupFilter(g.key)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition-all ${
                      groupFilter === g.key ? 'bg-primary text-primary-foreground border-primary' : 'bg-muted/40 text-muted-foreground border-border hover:bg-muted'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    {g.short}
                  </button>
                );
              })}
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Cari nama, NIP, atau divisi..."
                className="h-9 pl-8 text-xs rounded-xl"
              />
            </div>
          </div>
        </CardContent>
      </Card>

      {/* SPECIAL HERO: PROGRESS BUDGET LEMBUR BERJALAN (KHUSUS MENU LEMBUR) */}
      {mode === 'lembur' && (
        <Card className="rounded-2xl border-border bg-card shadow-xs overflow-hidden">
          <CardHeader className="pb-3 border-b border-border/60 bg-indigo-500/5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-sm font-black flex items-center gap-2">
                  <Wallet className="w-4 h-4 text-indigo-600" />
                  Progress Budget Lembur — {formatYearMonthId(selectedMonth)}
                </CardTitle>
                <CardDescription className="text-xs">
                  Pagu Sah Perusahaan Rp 69.000.000/bulan (Shipment Rp 65 Jt + Rumah Tangga Rp 4 Jt • Karyawan Tetap Non-Lembur).
                </CardDescription>
              </div>
              <Badge
                className={`text-xs font-bold px-2.5 py-1 ${
                  overtimeBudget.totalPct > 92
                    ? 'bg-rose-600 text-white'
                    : overtimeBudget.totalPct > 80
                      ? 'bg-amber-500 text-white'
                      : 'bg-emerald-600 text-white'
                }`}
              >
                Serapan Total: {overtimeBudget.totalPct}% ({overtimeBudget.totalPct > 92 ? 'Strict Gate' : overtimeBudget.totalPct > 80 ? 'Waspada' : 'Aman'})
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="p-4 sm:p-5 grid grid-cols-1 lg:grid-cols-3 gap-4">
            {[
              {
                title: 'Total Pagu Lembur Sah',
                cap: TOTAL_CAP,
                used: overtimeBudget.totalPay,
                rem: overtimeBudget.totalRemaining,
                pct: overtimeBudget.totalPct,
                bar: overtimeBudget.totalPct > 92 ? 'bg-rose-500' : overtimeBudget.totalPct > 80 ? 'bg-amber-500' : 'bg-emerald-500',
                sub: `${overtimeBudget.totalSpkl} SPKL disetujui • ${overtimeBudget.totalHours.toFixed(1)} jam real`,
              },
              {
                title: 'Kelompok Shipment (47 Org)',
                cap: SHIPMENT_CAP,
                used: overtimeBudget.shipmentPay,
                rem: overtimeBudget.shipmentRemaining,
                pct: overtimeBudget.shipmentPct,
                bar: overtimeBudget.shipmentPct > 92 ? 'bg-rose-500' : overtimeBudget.shipmentPct > 80 ? 'bg-amber-500' : 'bg-sky-500',
                sub: 'Target optimal Rp 55 Jt – Rp 60 Jt / bulan',
              },
              {
                title: 'Kelompok Rumah Tangga (33 Org)',
                cap: RUMAH_TANGGA_CAP,
                used: overtimeBudget.rtPay,
                rem: overtimeBudget.rtRemaining,
                pct: overtimeBudget.rtPct,
                bar: overtimeBudget.rtPct > 92 ? 'bg-rose-500' : overtimeBudget.rtPct > 80 ? 'bg-amber-500' : 'bg-amber-500',
                sub: 'Plafon baku Wisma Biring Ere Rp 4 Jt / bulan',
              },
            ].map((b) => (
              <div key={b.title} className="p-4 rounded-xl border border-border bg-muted/20 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-foreground">{b.title}</span>
                  <span className="text-xs font-mono font-black text-foreground">{b.pct}%</span>
                </div>
                <div className="h-2.5 w-full bg-muted rounded-full overflow-hidden">
                  <div className={`h-full rounded-full transition-all ${b.bar}`} style={{ width: `${Math.min(b.pct, 100)}%` }} />
                </div>
                <div className="flex items-center justify-between text-[11px] font-mono">
                  <span className="text-foreground font-bold">Terpakai: {fmtRp(b.used)}</span>
                  <span className="text-emerald-700 dark:text-emerald-400 font-bold">Sisa: {fmtRp(b.rem)}</span>
                </div>
                <p className="text-[10.5px] text-muted-foreground">{b.sub} • Pagu {fmtRp(b.cap)}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* VISUALISASI DATA EKSEKUTIF (BAR + DONUT PER 3 KELOMPOK) */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Card className="lg:col-span-2 rounded-2xl border-border bg-card shadow-xs">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-bold flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-primary" />
              Visualisasi Perbandingan 3 Kelompok Resmi
            </CardTitle>
            <CardDescription className="text-xs">
              {mode === 'lembur'
                ? 'Perbandingan Realisasi Lembur vs Pagu Anggaran (dalam Juta Rupiah).'
                : mode === 'hadir'
                  ? 'Perbandingan jumlah kehadiran Tepat Waktu vs Terlambat per kelompok.'
                  : mode === 'terlambat'
                    ? 'Frekuensi keterlambatan karyawan per kelompok.'
                    : 'Jumlah pengajuan cuti/izin/sakit per kelompok.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="h-60 pt-2">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={groupChartData} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" opacity={0.25} />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                {mode === 'hadir' ? (
                  <>
                    <Bar dataKey="onTime" name="Tepat Waktu" fill="#059669" radius={[6, 6, 0, 0]} />
                    <Bar dataKey="late" name="Terlambat" fill="#f59e0b" radius={[6, 6, 0, 0]} />
                  </>
                ) : mode === 'lembur' ? (
                  <>
                    <Bar dataKey="primary" name="Realisasi (Juta Rp)" fill="#4f46e5" radius={[6, 6, 0, 0]} />
                    <Bar dataKey="capJuta" name="Pagu (Juta Rp)" fill="#cbd5e1" radius={[6, 6, 0, 0]} />
                  </>
                ) : (
                  <Bar
                    dataKey="primary"
                    name={mode === 'terlambat' ? 'Kejadian Terlambat' : 'Pengajuan Cuti/Izin'}
                    fill={mode === 'terlambat' ? '#f59e0b' : '#0284c7'}
                    radius={[6, 6, 0, 0]}
                  />
                )}
              </BarChart>
            </ResponsiveContainer>
          </CardContent>
        </Card>

        <Card className="rounded-2xl border-border bg-card shadow-xs">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-bold flex items-center gap-2">
              <Users className="w-4 h-4 text-primary" />
              Proporsi Komposisi
            </CardTitle>
            <CardDescription className="text-xs">Distribusi instan untuk tinjauan cepat pimpinan.</CardDescription>
          </CardHeader>
          <CardContent className="h-60 pt-2">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie data={pieData} dataKey="value" nameKey="name" cx="50%" cy="48%" innerRadius={46} outerRadius={72} paddingAngle={3}>
                  {pieData.map((entry, idx) => (
                    <Cell key={idx} fill={entry.color} />
                  ))}
                </Pie>
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 11 }} />
              </PieChart>
            </ResponsiveContainer>
          </CardContent>
        </Card>
      </div>

      {/* TABEL DETAIL PERSONIL */}
      <Card className="rounded-2xl border-border bg-card shadow-xs overflow-hidden">
        <CardHeader className="pb-3 border-b border-border/60">
          <CardTitle className="text-sm font-bold flex items-center justify-between">
            <span>
              Daftar Rinci —{' '}
              {mode === 'hadir'
                ? `${filteredHadir.length} Kehadiran`
                : mode === 'terlambat'
                  ? `${filteredTerlambat.length} Keterlambatan`
                  : mode === 'cuti'
                    ? `${filteredCuti.length} Pengajuan Cuti/Izin/Sakit`
                    : `${filteredLembur.length} Catatan SPKL Lembur`}
            </span>
            <Badge variant="outline" className="text-[11px] font-mono">
              {groupFilter === 'ALL' ? 'Semua Kelompok' : groupFilter}
            </Badge>
          </CardTitle>
        </CardHeader>
        <div className="overflow-x-auto max-h-[55vh]">
          <table className="w-full text-xs text-left">
            <thead className="bg-muted/50 text-muted-foreground font-bold border-b border-border sticky top-0">
              {mode === 'hadir' && (
                <tr>
                  <th className="py-2.5 px-3">No</th>
                  <th className="py-2.5 px-3">Karyawan</th>
                  <th className="py-2.5 px-3">Kelompok</th>
                  <th className="py-2.5 px-3">Tanggal</th>
                  <th className="py-2.5 px-3 text-center">Masuk</th>
                  <th className="py-2.5 px-3 text-center">Pulang</th>
                  <th className="py-2.5 px-3 text-center">Status</th>
                </tr>
              )}
              {mode === 'terlambat' && (
                <tr>
                  <th className="py-2.5 px-3">No</th>
                  <th className="py-2.5 px-3">Karyawan</th>
                  <th className="py-2.5 px-3">Kelompok</th>
                  <th className="py-2.5 px-3">Tanggal</th>
                  <th className="py-2.5 px-3 text-center">Jam Masuk</th>
                  <th className="py-2.5 px-3 text-center">Telat (Menit)</th>
                  {(groupFilter === 'ALL' || groupFilter === 'KARYAWAN TETAP') && (
                    <th className="py-2.5 px-3 text-right">Potongan Denda (Khusus 3 Tetap)</th>
                  )}
                </tr>
              )}
              {mode === 'cuti' && (
                <tr>
                  <th className="py-2.5 px-3">No</th>
                  <th className="py-2.5 px-3">Karyawan</th>
                  <th className="py-2.5 px-3">Kelompok</th>
                  <th className="py-2.5 px-3">Jenis</th>
                  <th className="py-2.5 px-3">Periode</th>
                  <th className="py-2.5 px-3 text-center">Durasi</th>
                  <th className="py-2.5 px-3 text-center">Status</th>
                </tr>
              )}
              {mode === 'lembur' && (
                <tr>
                  <th className="py-2.5 px-3">No</th>
                  <th className="py-2.5 px-3">Karyawan</th>
                  <th className="py-2.5 px-3">Kelompok</th>
                  <th className="py-2.5 px-3">Tanggal</th>
                  <th className="py-2.5 px-3 text-center">Jam Real / Bayar</th>
                  <th className="py-2.5 px-3 text-right">Upah Lembur</th>
                  <th className="py-2.5 px-3 text-center">Status</th>
                </tr>
              )}
            </thead>
            <tbody className="divide-y divide-border/60">
              {mode === 'hadir' &&
                (filteredHadir.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-muted-foreground">
                      Belum ada data kehadiran pada filter ini.
                    </td>
                  </tr>
                ) : (
                  filteredHadir.map((r, i) => (
                    <tr key={`${r.id}-${i}`} className="hover:bg-muted/20">
                      <td className="py-2.5 px-3 font-mono text-muted-foreground">{i + 1}</td>
                      <td className="py-2.5 px-3">
                        <div className="font-bold text-foreground">{r.name}</div>
                        <div className="text-[10px] font-mono text-muted-foreground">{r.nip} • {r.division}</div>
                      </td>
                      <td className="py-2.5 px-3">
                        <Badge variant="outline" className={`text-[10px] ${GROUP_META.find((g) => g.key === r.group)?.badgeClass}`}>
                          {r.group}
                        </Badge>
                      </td>
                      <td className="py-2.5 px-3 font-mono">{r.date}</td>
                      <td className="py-2.5 px-3 text-center font-mono font-bold text-emerald-700">{r.clockIn}</td>
                      <td className="py-2.5 px-3 text-center font-mono">{r.clockOut}</td>
                      <td className="py-2.5 px-3 text-center">
                        {r.isLate ? (
                          <Badge variant="outline" className="bg-amber-500/10 text-amber-700 border-amber-500/30 text-[10px]">
                            Telat {r.lateMinutes}m
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="bg-emerald-500/10 text-emerald-700 border-emerald-500/30 text-[10px]">
                            Tepat Waktu
                          </Badge>
                        )}
                      </td>
                    </tr>
                  ))
                ))}

              {mode === 'terlambat' &&
                (filteredTerlambat.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-muted-foreground">
                      Tidak ada keterlambatan tercatat pada filter ini.
                    </td>
                  </tr>
                ) : (
                  filteredTerlambat.map((r, i) => (
                    <tr key={`${r.id}-${i}`} className="hover:bg-muted/20">
                      <td className="py-2.5 px-3 font-mono text-muted-foreground">{i + 1}</td>
                      <td className="py-2.5 px-3">
                        <div className="font-bold text-foreground">{r.name}</div>
                        <div className="text-[10px] font-mono text-muted-foreground">{r.nip} • {r.division}</div>
                      </td>
                      <td className="py-2.5 px-3">
                        <Badge variant="outline" className={`text-[10px] ${GROUP_META.find((g) => g.key === r.group)?.badgeClass}`}>
                          {r.group}
                        </Badge>
                      </td>
                      <td className="py-2.5 px-3 font-mono">{r.date}</td>
                      <td className="py-2.5 px-3 text-center font-mono font-bold text-amber-700">{r.clockIn}</td>
                      <td className="py-2.5 px-3 text-center font-mono font-black text-rose-600">{r.lateMinutes} menit</td>
                      {(groupFilter === 'ALL' || groupFilter === 'KARYAWAN TETAP') && (
                        <td className="py-2.5 px-3 text-right font-mono font-bold">
                          {r.penaltyRp > 0 ? (
                            <span className="text-rose-600">{fmtRp(r.penaltyRp)}</span>
                          ) : (
                            <span className="text-muted-foreground text-[10.5px]">Belum Berlaku</span>
                          )}
                        </td>
                      )}
                    </tr>
                  ))
                ))}

              {mode === 'cuti' &&
                (filteredCuti.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-muted-foreground">
                      Tidak ada data cuti/izin/sakit pada bulan ini.
                    </td>
                  </tr>
                ) : (
                  filteredCuti.map((r, i) => (
                    <tr key={`${r.id}-${i}`} className="hover:bg-muted/20">
                      <td className="py-2.5 px-3 font-mono text-muted-foreground">{i + 1}</td>
                      <td className="py-2.5 px-3">
                        <div className="font-bold text-foreground">{r.name}</div>
                        <div className="text-[10px] font-mono text-muted-foreground">{r.nip} • {r.division}</div>
                      </td>
                      <td className="py-2.5 px-3">
                        <Badge variant="outline" className={`text-[10px] ${GROUP_META.find((g) => g.key === r.group)?.badgeClass}`}>
                          {r.group}
                        </Badge>
                      </td>
                      <td className="py-2.5 px-3 uppercase font-semibold text-[11px]">{r.leaveType.replace(/_/g, ' ')}</td>
                      <td className="py-2.5 px-3 font-mono text-[11px]">{r.startDate} s/d {r.endDate}</td>
                      <td className="py-2.5 px-3 text-center font-mono font-bold">{r.days} hari</td>
                      <td className="py-2.5 px-3 text-center">
                        <Badge
                          variant="outline"
                          className={`text-[10px] uppercase ${
                            r.status === 'approved'
                              ? 'bg-emerald-500/10 text-emerald-700 border-emerald-500/30'
                              : r.status === 'rejected'
                                ? 'bg-rose-500/10 text-rose-700 border-rose-500/30'
                                : 'bg-amber-500/10 text-amber-700 border-amber-500/30'
                          }`}
                        >
                          {r.status}
                        </Badge>
                      </td>
                    </tr>
                  ))
                ))}

              {mode === 'lembur' &&
                (filteredLembur.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-muted-foreground">
                      Tidak ada data lembur SPKL pada bulan ini (Karyawan Tetap berstatus Non-Lembur).
                    </td>
                  </tr>
                ) : (
                  filteredLembur.map((r, i) => (
                    <tr key={`${r.id}-${i}`} className="hover:bg-muted/20">
                      <td className="py-2.5 px-3 font-mono text-muted-foreground">{i + 1}</td>
                      <td className="py-2.5 px-3">
                        <div className="font-bold text-foreground">{r.name}</div>
                        <div className="text-[10px] font-mono text-muted-foreground">{r.nip} • {r.division}</div>
                      </td>
                      <td className="py-2.5 px-3">
                        <Badge variant="outline" className={`text-[10px] ${GROUP_META.find((g) => g.key === r.group)?.badgeClass}`}>
                          {r.group}
                        </Badge>
                      </td>
                      <td className="py-2.5 px-3 font-mono">{r.date}</td>
                      <td className="py-2.5 px-3 text-center font-mono font-bold">
                        {r.realHours.toFixed(1)}j → <span className="text-sky-700">{r.paidHours.toFixed(1)}j</span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-black text-emerald-700">{fmtRp(r.pay)}</td>
                      <td className="py-2.5 px-3 text-center">
                        <Badge
                          variant="outline"
                          className={`text-[10px] uppercase ${
                            r.status === 'approved' || r.status === 'completed'
                              ? 'bg-emerald-500/10 text-emerald-700 border-emerald-500/30'
                              : 'bg-amber-500/10 text-amber-700 border-amber-500/30'
                          }`}
                        >
                          {r.status}
                        </Badge>
                      </td>
                    </tr>
                  ))
                ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
};
