import React, { useState, useEffect, useCallback } from 'react';
import { api } from '@/services/apiClient';
import { hrmService } from '@/services/hrmService';
import { UserProfile, AttendanceRecord, OvertimeRecord, LeaveRequest } from '@/types/hrm';
import { HrmSplMultiplierMatrixModal } from '@/components/hrm/HrmSplMultiplierMatrixModal';
import { HrmTimeSheetPdfModal } from '@/components/hrm/HrmTimeSheetPdfModal';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  FileSpreadsheet,
  Layers,
  RefreshCw,
  CheckCircle2,
  Calendar,
} from 'lucide-react';

export const HrmPimpinanLaporanPage: React.FC = () => {
  const [activeTab, setActiveTab] = useState<'spl' | 'timesheet'>('spl');
  const [selectedMonth, setSelectedMonth] = useState<string>(() => new Date().toISOString().slice(0, 7));
  const [employees, setEmployees] = useState<UserProfile[]>(() =>
    hrmService.getUsers().filter((u) => u.isActive && u.roleName !== 'superadmin')
  );
  const [attendances, setAttendances] = useState<AttendanceRecord[]>(() => hrmService.getAttendances());
  const [overtimes, setOvertimes] = useState<OvertimeRecord[]>(() => hrmService.getOvertimeRecords());
  const [leaves, setLeaves] = useState<LeaveRequest[]>(() => hrmService.getLeaves());
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string>('');
  const [syncKey, setSyncKey] = useState<number>(0);

  const loadLiveReportData = useCallback(async (ym: string) => {
    setIsSyncing(true);
    const ts = Date.now();
    try {
      const [uRes, aRes, oRes, lRes] = await Promise.all([
        api.get<{ success: boolean; data: any[] }>(`/users?_t=${ts}`).catch(() => null),
        api.get<{ success: boolean; data: any[] }>(`/attendances?month=${ym}&_t=${ts}`).catch(() => null),
        api.get<{ success: boolean; data: any[] }>(`/overtime?month=${ym}&_t=${ts}`).catch(() => null),
        api.get<{ success: boolean; data: any[] }>(`/leaves?_t=${ts}`).catch(() => null),
      ]);

      if (uRes?.success && Array.isArray(uRes.data) && uRes.data.length > 0) {
        setEmployees(
          uRes.data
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
            }))
        );
      }
      if (aRes?.success && Array.isArray(aRes.data)) setAttendances(aRes.data);
      if (oRes?.success && Array.isArray(oRes.data)) setOvertimes(oRes.data);
      if (lRes?.success && Array.isArray(lRes.data)) setLeaves(lRes.data);
      setLastSyncedAt(
        new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      );
    } finally {
      setIsSyncing(false);
    }
  }, []);

  useEffect(() => {
    loadLiveReportData(selectedMonth);
  }, [selectedMonth, loadLiveReportData]);

  // Sinkronisasi 2 arah antara Tab 1 (SPL) dan Tab 2 (Time Sheet)
  const handleBidirectionalSync = useCallback(() => {
    loadLiveReportData(selectedMonth);
    setSyncKey((k) => k + 1);
    window.dispatchEvent(new CustomEvent('hrm_overtime_updated'));
    window.dispatchEvent(new CustomEvent('hrm_attendance_updated'));
  }, [loadLiveReportData, selectedMonth]);

  return (
    <div className="space-y-4 pb-8">
      {/* Executive Report Header */}
      <div className="rounded-2xl border border-border bg-card p-4 sm:p-5 shadow-xs flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge className="bg-emerald-600 text-white text-[10px] font-bold px-2 py-0.5 gap-1">
              <CheckCircle2 className="w-3 h-3" /> SINKRON REAL-TIME 2 ARAH
            </Badge>
            {lastSyncedAt && (
              <span className="text-[11px] font-mono text-muted-foreground">
                Live DB • {lastSyncedAt} WITA
              </span>
            )}
          </div>
          <h1 className="text-lg sm:text-xl font-black text-foreground tracking-tight">
            Laporan Resmi Pimpinan — Rekap SPL &amp; Time Sheet Bulanan
          </h1>
          <p className="text-xs text-muted-foreground">
            Perubahan jam lembur pada <strong>Tab 1 (Rekap SPL)</strong> otomatis tersinkronisasi ke <strong>Tab 2 (Time Sheet Lengkap)</strong> dan database PostgreSQL secara real-time.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 bg-muted/50 border border-border rounded-xl px-2.5 h-9">
            <Calendar className="w-3.5 h-3.5 text-primary" />
            <input
              type="month"
              value={selectedMonth}
              onChange={(e) => e.target.value && setSelectedMonth(e.target.value)}
              className="bg-transparent text-xs font-mono font-bold text-foreground focus:outline-none"
            />
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={handleBidirectionalSync}
            disabled={isSyncing}
            className="h-9 rounded-xl text-xs font-bold gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
            Sinkronkan
          </Button>
        </div>
      </div>

      {/* 2-Tab Executive Switcher */}
      <div className="flex flex-wrap items-center gap-2 p-1.5 rounded-2xl bg-muted/60 border border-border w-fit">
        <button
          type="button"
          onClick={() => setActiveTab('spl')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition-all ${
            activeTab === 'spl'
              ? 'bg-indigo-600 text-white shadow-sm'
              : 'text-muted-foreground hover:text-foreground hover:bg-card/60'
          }`}
        >
          <FileSpreadsheet className="w-4 h-4" />
          <span>Tab 1: Rekap Surat Perintah Lembur (SPL)</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setActiveTab('timesheet');
            loadLiveReportData(selectedMonth);
          }}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition-all ${
            activeTab === 'timesheet'
              ? 'bg-emerald-600 text-white shadow-sm'
              : 'text-muted-foreground hover:text-foreground hover:bg-card/60'
          }`}
        >
          <Layers className="w-4 h-4" />
          <span>Tab 2: Time Sheet Lengkap (3 Kelompok + Gaji &amp; Potongan)</span>
        </button>
      </div>

      {/* Tab 1: Rekap SPL Multiplier Matrix (Lampiran III) */}
      {activeTab === 'spl' && (
        <HrmSplMultiplierMatrixModal
          key={`spl-${selectedMonth}`}
          open={true}
          embedded={true}
          onClose={() => {}}
          employees={employees}
          attendances={attendances}
          overtimes={overtimes}
          leaves={leaves}
          initialMonth={selectedMonth}
          onMonthChange={(m) => setSelectedMonth(m)}
          onDataChanged={handleBidirectionalSync}
        />
      )}

      {/* Tab 2: Time Sheet Lengkap (Auto-synced with Tab 1 SPL) */}
      {activeTab === 'timesheet' && (
        <HrmTimeSheetPdfModal
          key={`ts-${selectedMonth}-${syncKey}`}
          open={true}
          embedded={true}
          onClose={() => {}}
          employees={employees}
          attendances={attendances}
          overtimes={overtimes}
          leaves={leaves}
          initialMonth={selectedMonth}
          onMonthChange={(m) => setSelectedMonth(m)}
        />
      )}
    </div>
  );
};
