import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { hrmService } from '@/services/hrmService';
import { api } from '@/services/apiClient';
import { useHrmAuth } from '@/contexts/HrmAuthContext';
import { LeaveRequest, LeaveStatus, UserProfile } from '@/types/hrm';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { toast } from 'sonner';
import {
  CalendarDays,
  CheckCircle2,
  XCircle,
  FileText,
  Clock,
  Search,
  RefreshCw,
  FileCheck2,
  CalendarCheck,
  Paperclip,
  Plus,
  ArrowRight,
  Users,
  Pencil,
  Trash2,
} from 'lucide-react';
import { HrmManualLeaveModal } from '@/components/hrm/superadmin/HrmManualLeaveModal';
import { HrmEmployeeLeaveCorrectionModal } from '@/components/hrm/HrmEmployeeLeaveCorrectionModal';
import {
  HrmLeaveExecutiveRecapTab,
  ExecutiveLeaveRecapResponse,
  LeaveExecutiveRecapRow,
} from '@/components/hrm/superadmin/HrmLeaveExecutiveRecapTab';

export const HrmCutiManagementTab: React.FC = () => {
  const { user: currentUser, role: currentRole } = useHrmAuth();
  const isSuperadminOrAdmin = ['superadmin', 'admin', 'hrd'].some((r) => (currentRole || '').toLowerCase().includes(r));

  const [leaves, setLeaves] = useState<LeaveRequest[]>([]);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [divisions, setDivisions] = useState<any[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [selectedDivision, setSelectedDivision] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [subTab, setSubTab] = useState<'requests' | 'executive_recap'>('requests');
  const [recapFocusGroup, setRecapFocusGroup] = useState<'rumahTangga' | 'shipment' | 'karyawanTetap'>('rumahTangga');
  const [execRecap, setExecRecap] = useState<ExecutiveLeaveRecapResponse | null>(null);

  // Approval Modal State
  const [actionModalOpen, setActionModalOpen] = useState(false);
  const [selectedLeave, setSelectedLeave] = useState<LeaveRequest | null>(null);
  const [actionType, setActionType] = useState<'approve' | 'reject'>('approve');
  const [actionNotes, setActionNotes] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [noSubstituteNeeded, setNoSubstituteNeeded] = useState(false);
  const [chosenSubstituteId, setChosenSubstituteId] = useState<string>('');

  // Attachment Preview Modal
  const [attachmentPreview, setAttachmentPreview] = useState<string | null>(null);

  // Manual Leave Modal State
  const [manualLeaveModalOpen, setManualLeaveModalOpen] = useState(false);

  // Leave Quota Correction Modal State
  const [leaveCorrectionOpen, setLeaveCorrectionOpen] = useState(false);

  // Superadmin Edit Leave Modal State
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingLeave, setEditingLeave] = useState<LeaveRequest | null>(null);
  const [editLeaveType, setEditLeaveType] = useState<string>('cuti_tahunan');
  const [editStartDate, setEditStartDate] = useState<string>('');
  const [editEndDate, setEditEndDate] = useState<string>('');
  const [editReason, setEditReason] = useState<string>('');
  const [editStatus, setEditStatus] = useState<'pending' | 'approved' | 'rejected'>('pending');
  const [editNotes, setEditNotes] = useState<string>('');
  const [isSavingEdit, setIsSavingEdit] = useState<boolean>(false);

  const computedEditDays = useMemo(() => {
    if (!editStartDate || !editEndDate) return 1;
    const s = new Date(`${editStartDate}T00:00:00Z`).getTime();
    const e = new Date(`${editEndDate}T00:00:00Z`).getTime();
    if (isNaN(s) || isNaN(e) || e < s) return 1;
    return Math.round((e - s) / 86400000) + 1;
  }, [editStartDate, editEndDate]);

  const handleOpenEdit = (l: LeaveRequest) => {
    setEditingLeave(l);
    setEditLeaveType(l.leaveType || 'cuti_tahunan');
    setEditStartDate(String(l.startDate || '').slice(0, 10));
    setEditEndDate(String(l.endDate || l.startDate || '').slice(0, 10));
    setEditReason(l.reason || '');
    setEditStatus((['pending', 'approved', 'rejected'].includes(l.status) ? l.status : 'pending') as 'pending' | 'approved' | 'rejected');
    setEditNotes((l as any).approvalNotes || '');
    setEditModalOpen(true);
  };

  const handleSaveEdit = async () => {
    if (!editingLeave) return;
    if (!editStartDate || !editEndDate) {
      toast.error('Tanggal mulai dan selesai wajib diisi');
      return;
    }
    if (editEndDate < editStartDate) {
      toast.error('Tanggal selesai tidak boleh lebih awal dari tanggal mulai');
      return;
    }
    if (!editReason.trim()) {
      toast.error('Alasan / keterangan cuti wajib diisi');
      return;
    }
    setIsSavingEdit(true);
    try {
      const res: any = await api.put(`/leaves/${editingLeave.id}`, {
        leaveType: editLeaveType,
        startDate: editStartDate,
        endDate: editEndDate,
        totalDays: computedEditDays,
        reason: editReason.trim(),
        status: editStatus,
        approvalNotes: editNotes.trim(),
        editedBy: currentUser?.fullName || 'Superadmin',
      });
      if (res?.success) {
        toast.success(res.message || 'Pengajuan cuti berhasil diperbarui!');
        setEditModalOpen(false);
        setEditingLeave(null);
        await loadData(true);
        window.dispatchEvent(new Event('hrm_leaves_updated'));
        window.dispatchEvent(new Event('hrm_attendance_updated'));
        window.dispatchEvent(new Event('hrm_data_updated'));
      } else {
        toast.error(res?.error || 'Gagal menyimpan perubahan cuti');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Gagal menghubungi server');
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleDeleteLeave = async (l: LeaveRequest) => {
    if (!window.confirm(`Hapus permanen pengajuan cuti/izin milik ${l.userName} (${l.startDate} s/d ${l.endDate})? Kuota cuti akan otomatis dikembalikan.`)) {
      return;
    }
    try {
      const res: any = await api.delete(`/leaves/${l.id}`);
      if (res?.success) {
        toast.success('Pengajuan cuti berhasil dihapus dan kuota telah disinkronkan.');
        await loadData(true);
        window.dispatchEvent(new Event('hrm_leaves_updated'));
        window.dispatchEvent(new Event('hrm_attendance_updated'));
        window.dispatchEvent(new Event('hrm_data_updated'));
      } else {
        toast.error(res?.error || 'Gagal menghapus pengajuan cuti');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Gagal menghubungi server');
    }
  };

  const fetchQuotaRecap = useCallback(async () => {
    try {
      const res: any = await api.get('/leaves/executive-recap');
      if (res?.success && res.data) {
        setExecRecap(res.data);
      }
    } catch (_) {
      // Fallback silently when offline
    }
  }, []);

  const loadData = useCallback(async (forceSync: boolean = false) => {
    setIsLoading(true);
    setUsers(hrmService.getUsers());
    setDivisions(hrmService.getDivisions());
    setLeaves(hrmService.getLeaves());
    try {
      await Promise.all([
        hrmService.syncWithBackend(forceSync),
        fetchQuotaRecap(),
      ]);
      setUsers(hrmService.getUsers());
      setDivisions(hrmService.getDivisions());
      setLeaves(hrmService.getLeaves());
    } finally {
      setIsLoading(false);
    }
  }, [fetchQuotaRecap]);

  useEffect(() => {
    loadData(false);
    const handleSync = () => {
      setUsers(hrmService.getUsers());
      setDivisions(hrmService.getDivisions());
      setLeaves(hrmService.getLeaves());
      fetchQuotaRecap();
    };
    window.addEventListener('hrm_leaves_updated', handleSync);
    window.addEventListener('hrm_users_updated', handleSync);
    window.addEventListener('hrm_data_updated', handleSync);
    return () => {
      window.removeEventListener('hrm_leaves_updated', handleSync);
      window.removeEventListener('hrm_users_updated', handleSync);
      window.removeEventListener('hrm_data_updated', handleSync);
    };
  }, [loadData, fetchQuotaRecap]);

  const recapRowByUserId = useMemo(() => {
    const map = new Map<string, LeaveExecutiveRecapRow>();
    if (!execRecap) return map;
    [execRecap.rumahTangga, execRecap.shipment, execRecap.karyawanTetap].forEach((sec) => {
      sec?.rows?.forEach((r) => {
        map.set(r.userId, r);
      });
    });
    return map;
  }, [execRecap]);

  const filteredLeaves = leaves.filter((l) => {
    const user = users.find((u) => u.id === l.userId);
    const uName = l.userName || user?.fullName || '';
    const uNip = l.userNip || user?.nip || '';
    const uDiv = l.divisionName || user?.divisionName || user?.division || '';

    const matchesSearch =
      uName.toLowerCase().includes(searchQuery.toLowerCase()) ||
      uNip.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (l.reason || '').toLowerCase().includes(searchQuery.toLowerCase());

    const matchesDivision =
      selectedDivision === 'all' || uDiv.toLowerCase() === selectedDivision.toLowerCase();

    const matchesStatus = statusFilter === 'all' || l.status === statusFilter;

    return matchesSearch && matchesDivision && matchesStatus;
  });

  // Calculate Metrics (dukung alias snake_case Indonesia & Inggris)
  const totalLeaves = leaves.length;
  const pendingLeaves = leaves.filter((l) => l.status === 'pending').length;
  const approvedLeaves = leaves.filter((l) => l.status === 'approved').length;
  const sickLeaves = leaves.filter((l) => ['sakit', 'sick_leave'].includes(String(l.leaveType || '').toLowerCase()) && l.status === 'approved').length;
  const annualLeaves = leaves.filter((l) => ['cuti_tahunan', 'annual_leave', 'cuti'].includes(String(l.leaveType || '').toLowerCase()) && l.status === 'approved').length;

  const handleOpenAction = (leave: LeaveRequest, type: 'approve' | 'reject') => {
    setSelectedLeave(leave);
    setActionType(type);
    const hasExistingSub = Boolean(leave.substituteId || leave.substituteName);
    setNoSubstituteNeeded(!hasExistingSub);
    setChosenSubstituteId(leave.substituteId || '');
    setActionNotes(
      type === 'approve'
        ? (!hasExistingSub
            ? 'Disetujui tanpa petugas pengganti (Pos aman)'
            : 'Disetujui oleh Super Administrator')
        : 'Permohonan cuti tidak dapat disetujui'
    );
    setActionModalOpen(true);
  };

  const handleExecuteAction = async () => {
    if (!selectedLeave) return;
    setIsSubmitting(true);
    try {
      const currentAdmin = hrmService.getCurrentUser();
      const pickedSub = users.find((u) => u.id === chosenSubstituteId);
      const finalSubId = noSubstituteNeeded ? undefined : (chosenSubstituteId || selectedLeave.substituteId);
      const finalSubName = noSubstituteNeeded ? undefined : (pickedSub?.fullName || selectedLeave.substituteName);
      const finalSubNip = noSubstituteNeeded ? undefined : (pickedSub?.nip || selectedLeave.substituteNip);

      await hrmService.updateLeaveStatus(
        selectedLeave.id,
        actionType === 'approve' ? 'approved' : 'rejected',
        currentAdmin?.id || 'Super Administrator',
        actionNotes,
        finalSubId,
        finalSubName,
        finalSubNip,
        undefined,
        noSubstituteNeeded
      );

      toast.success(
        actionType === 'approve'
          ? (noSubstituteNeeded
              ? 'Permohonan cuti/izin disetujui (Tanpa Pengganti) dan kuota tersinkronisasi.'
              : 'Permohonan cuti/izin disetujui dan kuota tersinkronisasi ke Database & PWA.')
          : 'Permohonan cuti/izin ditolak dan saldo cuti dikembalikan otomatis.'
      );
      setActionModalOpen(false);
      await loadData(true);
    } catch (err: any) {
      toast.error(err?.message || 'Gagal memproses permohonan cuti');
    } finally {
      setIsSubmitting(false);
    }
  };

  const getStatusBadge = (status: LeaveStatus) => {
    switch (status) {
      case 'approved':
        return <Badge className="bg-emerald-600 text-white hover:bg-emerald-700 text-[11px]">Disetujui</Badge>;
      case 'pending':
        return <Badge className="bg-amber-500 text-white hover:bg-amber-600 text-[11px] animate-pulse">Menunggu</Badge>;
      case 'rejected':
        return <Badge variant="destructive" className="text-[11px]">Ditolak</Badge>;
      default:
        return <Badge variant="outline" className="text-[11px]">{status}</Badge>;
    }
  };

  const getLeaveTypeBadge = (type: string) => {
    const labels: Record<string, string> = {
      cuti_tahunan: 'Cuti Tahunan',
      annual_leave: 'Cuti Tahunan',
      cuti: 'Cuti Tahunan',
      sakit: 'Izin Sakit',
      sick_leave: 'Izin Sakit',
      izin: 'Izin Keperluan',
      permission: 'Izin Keperluan',
      cuti_menikah: 'Cuti Menikah',
      cuti_melahirkan: 'Cuti Melahirkan',
      cuti_duka: 'Cuti Duka',
      izin_darurat: 'Izin Darurat',
      emergency_leave: 'Izin Darurat',
      unpaid_leave: 'Izin Khusus / Dinas',
    };
    const key = String(type || '').toLowerCase();
    return (
      <Badge variant="outline" className="bg-muted text-foreground text-[11px] font-medium border-border">
        {labels[key] || labels[type] || type}
      </Badge>
    );
  };

  return (
    <div className="space-y-5">
      {/* Sub-Tab Switcher: Pengajuan & Approval vs Rekap Pimpinan 3 Kelompok */}
      <div className="flex flex-wrap items-center justify-between gap-3 p-1.5 rounded-2xl bg-muted/40 border border-border">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant={subTab === 'requests' ? 'default' : 'ghost'}
            onClick={() => setSubTab('requests')}
            className={`h-8 text-xs rounded-xl font-semibold ${
              subTab === 'requests' ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs' : 'text-muted-foreground'
            }`}
          >
            📋 Antrean Pengajuan &amp; Persetujuan ({totalLeaves})
          </Button>
          <Button
            type="button"
            size="sm"
            variant={subTab === 'executive_recap' ? 'default' : 'ghost'}
            onClick={() => setSubTab('executive_recap')}
            className={`h-8 text-xs rounded-xl font-semibold ${
              subTab === 'executive_recap' ? 'bg-blue-600 hover:bg-blue-700 text-white shadow-xs' : 'text-muted-foreground'
            }`}
          >
            📊 Rekap Kuota &amp; Laporan Pimpinan (3 Kelompok FRP)
          </Button>
        </div>
        <span className="text-[11px] text-muted-foreground px-2 hidden sm:inline">
          Rumah Tangga (12h) • Shipment (9h) • Karyawan Tetap (12h)
        </span>
      </div>

      {subTab === 'executive_recap' ? (
        <HrmLeaveExecutiveRecapTab
          initialGroup={recapFocusGroup}
          onSynced={() => loadData(true)}
        />
      ) : (
        <div className="space-y-6">
      {/* Panel Ringkasan Kuota Cuti 3 Kelompok Resmi PT. FRP (Tampil Langsung di /admin/cuti & Terhubung ke PWA) */}
      <Card className="border-emerald-500/25 bg-gradient-to-br from-card via-card to-emerald-500/5 shadow-xs">
        <CardHeader className="pb-2.5 pt-3.5 px-4 border-b border-border/60">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Users className="w-4 h-4 text-emerald-600 shrink-0" />
              <div>
                <p className="text-xs font-bold text-foreground">
                  Ringkasan Kuota Cuti 3 Kelompok Resmi PT. FRP (Sinkron PostgreSQL &amp; PWA Karyawan)
                </p>
                <p className="text-[11px] text-muted-foreground">
                  Klik salah satu kartu kelompok untuk melihat rincian kuota per orang &amp; matriks bulanan.
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setSubTab('executive_recap')}
              className="h-7 text-[11px] rounded-xl gap-1 border-blue-500/30 text-blue-600 dark:text-blue-400 hover:bg-blue-500/10 font-semibold"
            >
              Lihat Matriks Lengkap 83 Personil
              <ArrowRight className="w-3 h-3" />
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-3.5">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {[
              {
                key: 'rumahTangga' as const,
                title: '🏠 Rumah Tangga (FR07001–033)',
                quotaLabel: 'Kuota Baku 12 Hari/Org • Mar 2026–Feb 2027',
                section: execRecap?.rumahTangga,
                fallbackCount: 33,
                badgeCls: 'bg-teal-600 text-white',
                borderCls: 'border-teal-500/30 hover:border-teal-500 bg-teal-500/5',
              },
              {
                key: 'shipment' as const,
                title: '🚢 Shipment (FR07034–080)',
                quotaLabel: 'Kuota Baku 12 Hari/Org (+2 Hari Darurat) • Jan–Des 2027',
                section: execRecap?.shipment,
                fallbackCount: 47,
                badgeCls: 'bg-blue-600 text-white',
                borderCls: 'border-blue-500/30 hover:border-blue-500 bg-blue-500/5',
              },
              {
                key: 'karyawanTetap' as const,
                title: '⭐ Karyawan Tetap (Aslam, Samsi, Takdir)',
                quotaLabel: 'Kuota Baku 12 Hari/Org • Persetujuan Pimpinan',
                section: execRecap?.karyawanTetap,
                fallbackCount: 3,
                badgeCls: 'bg-purple-600 text-white',
                borderCls: 'border-purple-500/30 hover:border-purple-500 bg-purple-500/5',
              },
            ].map((grp) => {
              const s = grp.section?.summary;
              return (
                <button
                  key={grp.key}
                  type="button"
                  onClick={() => {
                    setRecapFocusGroup(grp.key);
                    setSubTab('executive_recap');
                  }}
                  className={`text-left p-3.5 rounded-xl border transition-all ${grp.borderCls}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-foreground">{grp.title}</span>
                    <Badge className={`text-[10px] ${grp.badgeCls}`}>
                      {s?.totalEmployees ?? grp.fallbackCount} Org
                    </Badge>
                  </div>
                  <p className="text-[11px] text-muted-foreground mt-0.5">{grp.quotaLabel}</p>
                  <div className="grid grid-cols-3 gap-2 mt-2.5 pt-2 border-t border-border/60 text-center">
                    <div>
                      <span className="block text-[10px] text-muted-foreground">Total Hak</span>
                      <span className="text-xs font-bold font-mono text-foreground">{s ? `${s.totalQuota}h` : '...'}</span>
                    </div>
                    <div>
                      <span className="block text-[10px] text-muted-foreground">Terpakai</span>
                      <span className="text-xs font-bold font-mono text-amber-600 dark:text-amber-400">
                        {s ? `${s.totalUsed}h` : '...'}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10px] text-muted-foreground">Sisa Kuota</span>
                      <span className="text-xs font-bold font-mono text-emerald-600 dark:text-emerald-400">
                        {s ? `${s.totalRemaining}h` : '...'}
                      </span>
                    </div>
                  </div>
                  {s && (
                    <div className="flex items-center justify-between text-[10px] mt-1.5 text-muted-foreground">
                      <span>Pending: {s.totalPending}h</span>
                      <span className={s.exhaustedCount > 0 ? 'text-rose-600 font-semibold' : ''}>
                        Kuota Habis: {s.exhaustedCount} Org
                      </span>
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {/* Metric Overview Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3.5">
        <Card className="border-border bg-card shadow-xs">
          <CardContent className="p-4 flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <CalendarDays className="w-4 h-4" />
            </div>
            <div>
              <p className="text-[11px] font-medium text-muted-foreground">Total Pengajuan</p>
              <p className="text-xl font-bold text-foreground">{totalLeaves}</p>
            </div>
          </CardContent>
        </Card>

        <Card className="border-border bg-card shadow-xs">
          <CardContent className="p-4 flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-500/10 text-amber-600 flex items-center justify-center shrink-0">
              <Clock className="w-4 h-4" />
            </div>
            <div>
              <p className="text-[11px] font-medium text-muted-foreground">Perlu Approval</p>
              <p className="text-xl font-bold text-amber-600">{pendingLeaves}</p>
            </div>
          </CardContent>
        </Card>

        <Card className="border-border bg-card shadow-xs">
          <CardContent className="p-4 flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/10 text-emerald-600 flex items-center justify-center shrink-0">
              <CheckCircle2 className="w-4 h-4" />
            </div>
            <div>
              <p className="text-[11px] font-medium text-muted-foreground">Disetujui</p>
              <p className="text-xl font-bold text-emerald-600">{approvedLeaves}</p>
            </div>
          </CardContent>
        </Card>

        <Card className="border-border bg-card shadow-xs">
          <CardContent className="p-4 flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-sky-500/10 text-sky-600 flex items-center justify-center shrink-0">
              <CalendarCheck className="w-4 h-4" />
            </div>
            <div>
              <p className="text-[11px] font-medium text-muted-foreground">Cuti Tahunan</p>
              <p className="text-xl font-bold text-sky-600">{annualLeaves}</p>
            </div>
          </CardContent>
        </Card>

        <Card className="border-border bg-card shadow-xs">
          <CardContent className="p-4 flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-purple-500/10 text-purple-600 flex items-center justify-center shrink-0">
              <FileText className="w-4 h-4" />
            </div>
            <div>
              <p className="text-[11px] font-medium text-muted-foreground">Izin Sakit</p>
              <p className="text-xl font-bold text-purple-600">{sickLeaves}</p>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Main Table Card */}
      <Card className="border-border bg-card shadow-xs">
        <CardHeader className="pb-3 border-b border-border">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <CardTitle className="text-base font-bold text-foreground flex items-center gap-2">
                <FileCheck2 className="w-4 h-4 text-primary" />
                Manajemen Data Izin & Cuti Karyawan
              </CardTitle>
              <CardDescription className="text-xs">
                Verifikasi pengajuan cuti tahunan, izin sakit (lampiran dokter), serta pembaruan saldo cuti otomatis.
              </CardDescription>
            </div>

            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => loadData(true)}
                disabled={isLoading}
                className="h-8 text-xs rounded-xl gap-1.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                Muat Ulang
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setLeaveCorrectionOpen(true)}
                className="h-8 text-xs rounded-xl gap-1.5 border-emerald-500/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/10 font-medium"
                title="Koreksi kuota dan saldo cuti terpakai karyawan"
              >
                <CalendarCheck className="w-3.5 h-3.5 text-emerald-600" />
                Koreksi Saldo Cuti
              </Button>
              <Button
                size="sm"
                onClick={() => setManualLeaveModalOpen(true)}
                className="h-8 text-xs rounded-xl gap-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold shadow-xs"
              >
                <Plus className="w-3.5 h-3.5" />
                Input Cuti / Izin Manual
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent className="pt-4 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="relative">
              <Search className="w-4 h-4 absolute left-3 top-2.5 text-muted-foreground" />
              <Input
                placeholder="Cari nama, NIP, atau alasan..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9 h-9 text-xs rounded-xl"
              />
            </div>

            <div>
              <Select value={selectedDivision} onValueChange={setSelectedDivision}>
                <SelectTrigger className="h-9 text-xs rounded-xl">
                  <SelectValue placeholder="Pilih Divisi" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Semua Divisi</SelectItem>
                  {divisions.map((d) => (
                    <SelectItem key={d.id || d.name} value={d.name}>
                      {d.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div>
              <Select value={statusFilter} onValueChange={setStatusFilter}>
                <SelectTrigger className="h-9 text-xs rounded-xl">
                  <SelectValue placeholder="Status Persetujuan" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Semua Status</SelectItem>
                  <SelectItem value="pending">Menunggu Persetujuan</SelectItem>
                  <SelectItem value="approved">Disetujui</SelectItem>
                  <SelectItem value="rejected">Ditolak</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="border border-border rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-foreground">
                <thead className="bg-muted/40 border-b border-border uppercase text-[11px] text-muted-foreground font-semibold">
                  <tr>
                    <th className="py-3 px-4">Karyawan</th>
                    <th className="py-3 px-4">Divisi</th>
                    <th className="py-3 px-4">Kategori Permohonan</th>
                    <th className="py-3 px-4 text-center">Tanggal & Durasi</th>
                    <th className="py-3 px-4">Alasan</th>
                    <th className="py-3 px-4 text-center">Lampiran</th>
                    <th className="py-3 px-4 text-center">Sisa Saldo</th>
                    <th className="py-3 px-4 text-center">Status</th>
                    <th className="py-3 px-4 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {filteredLeaves.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="py-8 text-center text-muted-foreground">
                        Belum ada permohonan izin atau cuti yang tercatat.
                      </td>
                    </tr>
                  ) : (
                    filteredLeaves.map((l) => {
                      const user = users.find((u) => u.id === l.userId);
                      const recapRow = recapRowByUserId.get(l.userId);
                      const quotaVal = recapRow?.quota ?? user?.annualLeaveQuota ?? 12;
                      const usedVal = recapRow?.usedLeaveDays ?? user?.usedLeaveDays ?? 0;
                      const remainingVal = recapRow?.remainingLeaveDays ?? Math.max(0, quotaVal - usedVal);
                      return (
                        <tr key={l.id} className="hover:bg-muted/30 transition-colors">
                          <td className="py-3 px-4">
                            <div>
                              <p className="font-semibold text-foreground">{l.userName || user?.fullName || 'Karyawan'}</p>
                              <div className="flex items-center gap-1.5 mt-0.5">
                                <span className="text-[10px] text-muted-foreground font-mono">{l.userNip || user?.nip || '-'}</span>
                                {recapRow && (
                                  <Badge variant="outline" className="text-[9.5px] px-1.5 py-0 h-4 font-semibold border-border text-muted-foreground">
                                    {recapRow.group}
                                  </Badge>
                                )}
                              </div>
                            </div>
                          </td>
                          <td className="py-3 px-4 text-muted-foreground whitespace-nowrap">
                            {l.divisionName || user?.divisionName || '-'}
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap">
                            {getLeaveTypeBadge(l.leaveType)}
                          </td>
                          <td className="py-3 px-4 text-center whitespace-nowrap">
                            <span className="font-mono">{l.startDate} s/d {l.endDate}</span>
                            <p className="text-[10px] text-muted-foreground font-semibold">({l.totalDays || 1} Hari)</p>
                          </td>
                          <td className="py-3 px-4 max-w-xs truncate text-[11px] text-muted-foreground">
                            {l.reason || '-'}
                          </td>
                          <td className="py-3 px-4 text-center">
                            {l.attachmentUrl ? (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setAttachmentPreview(l.attachmentUrl!)}
                                className="h-6 w-6 p-0 rounded-lg text-primary hover:bg-primary/10"
                                title="Lihat Berkas Lampiran"
                              >
                                <Paperclip className="w-3.5 h-3.5" />
                              </Button>
                            ) : (
                              <span className="text-[10px] text-muted-foreground">-</span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-center font-mono font-medium text-foreground whitespace-nowrap">
                            <span className={remainingVal === 0 ? 'text-rose-600 font-bold' : 'text-emerald-600 font-bold'}>
                              {remainingVal}/{quotaVal} Hari
                            </span>
                            <span className="block text-[10px] text-muted-foreground">
                              Terpakai {usedVal}h
                            </span>
                          </td>
                          <td className="py-3 px-4 text-center whitespace-nowrap">
                            {getStatusBadge(l.status)}
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <div className="flex items-center justify-end gap-1.5">
                              {l.status === 'pending' && (
                                <>
                                  <Button
                                    size="sm"
                                    onClick={() => handleOpenAction(l, 'approve')}
                                    className="h-7 text-[11px] rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold px-2"
                                  >
                                    Setujui
                                  </Button>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => handleOpenAction(l, 'reject')}
                                    className="h-7 text-[11px] rounded-lg border-rose-300 text-rose-600 hover:bg-rose-50 px-2"
                                  >
                                    Tolak
                                  </Button>
                                </>
                              )}
                              {isSuperadminOrAdmin ? (
                                <>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => handleOpenEdit(l)}
                                    className="h-7 text-[11px] rounded-lg border-sky-300 text-sky-700 hover:bg-sky-50 dark:hover:bg-sky-950/40 px-2 gap-1 font-semibold"
                                    title="Edit Pengajuan Cuti / Izin"
                                  >
                                    <Pencil className="w-3 h-3" />
                                    Edit
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => handleDeleteLeave(l)}
                                    className="h-7 w-7 p-0 rounded-lg text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                                    title="Hapus Pengajuan Cuti"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </Button>
                                </>
                              ) : (
                                l.status !== 'pending' && (
                                  <span className="text-[11px] text-muted-foreground">Telah Diproses</span>
                                )
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </CardContent>
      </Card>
        </div>
      )}

      {/* Modal Action Approval/Rejection */}
      <Dialog open={actionModalOpen} onOpenChange={setActionModalOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base font-bold flex items-center gap-2">
              {actionType === 'approve' ? (
                <>
                  <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                  Konfirmasi Persetujuan Cuti / Izin
                </>
              ) : (
                <>
                  <XCircle className="w-4 h-4 text-rose-600" />
                  Tolak Pengajuan Cuti / Izin
                </>
              )}
            </DialogTitle>
            <DialogDescription className="text-xs">
              {actionType === 'approve'
                ? 'Persetujuan ini akan otomatis memotong kuota saldo cuti tahunan karyawan (jika berlaku).'
                : 'Berikan alasan penolakan permohonan cuti.'}
            </DialogDescription>
          </DialogHeader>

          {selectedLeave && (
            <div className="space-y-3 py-2 text-xs">
              <div className="p-3 bg-muted/40 rounded-xl border border-border space-y-1">
                <p className="font-semibold text-foreground">{selectedLeave.userName}</p>
                <p className="text-muted-foreground">
                  Periode: {selectedLeave.startDate} s/d {selectedLeave.endDate} ({selectedLeave.totalDays} Hari)
                </p>
                <p className="text-[11px] text-muted-foreground italic mt-1">"{selectedLeave.reason}"</p>
              </div>

              {/* Opsi Pengganti Pos (Zero Vacancy Rule) */}
              {actionType === 'approve' && (
                <div className="space-y-2.5">
                  <div className={`p-3 rounded-xl border transition-all ${
                    noSubstituteNeeded
                      ? 'bg-sky-50 dark:bg-sky-950/40 border-sky-300 dark:border-sky-800'
                      : 'bg-muted/30 border-border'
                  }`}>
                    <label className="flex items-start gap-2.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={noSubstituteNeeded}
                        onChange={(e) => {
                          const val = e.target.checked;
                          setNoSubstituteNeeded(val);
                          if (val) {
                            if (!actionNotes || actionNotes === 'Disetujui oleh Super Administrator') {
                              setActionNotes('Disetujui tanpa petugas pengganti (Pos aman)');
                            }
                          } else {
                            if (actionNotes === 'Disetujui tanpa petugas pengganti (Pos aman)') {
                              setActionNotes('Disetujui oleh Super Administrator');
                            }
                          }
                        }}
                        className="w-4 h-4 mt-0.5 rounded border-slate-300 text-sky-600 focus:ring-sky-500 cursor-pointer accent-sky-600"
                      />
                      <div className="space-y-0.5">
                        <span className="font-bold text-xs text-foreground flex items-center gap-1.5">
                          <span>Tidak Membutuhkan Pengganti Pos</span>
                          <span className="text-[10px] font-normal px-1.5 py-0.5 rounded-full bg-sky-100 dark:bg-sky-900 text-sky-700 dark:text-sky-300">
                            Zero Vacancy Dikecualikan
                          </span>
                        </span>
                        <p className="text-[11px] text-muted-foreground leading-relaxed">
                          Centang jika pos dinas aman, dicover oleh rekan seregu lainnya, bukan pos tunggal, atau izin darurat/sakit tanpa lembur pengganti.
                        </p>
                      </div>
                    </label>
                  </div>

                  {!noSubstituteNeeded && (
                    <div className="space-y-1.5 p-3 rounded-xl bg-amber-50/60 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800/40">
                      <label className="text-xs font-semibold text-amber-900 dark:text-amber-200 flex items-center justify-between">
                        <span>Karyawan Pengganti Pos (Zero Vacancy):</span>
                        {selectedLeave.substituteName && (
                          <span className="text-[10px] text-muted-foreground font-normal">
                            Usulan: {selectedLeave.substituteName}
                          </span>
                        )}
                      </label>
                      <select
                        value={chosenSubstituteId}
                        onChange={(e) => setChosenSubstituteId(e.target.value)}
                        className="w-full h-9 text-xs rounded-xl border border-input bg-background px-3 py-1 text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                      >
                        <option value="">-- Pilih Karyawan Pengganti --</option>
                        {users
                          .filter((u) => u.id !== selectedLeave.userId && u.role !== 'superadmin')
                          .map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.fullName} ({u.nip || '-'}) - {u.divisionName || 'Operasional'}
                            </option>
                          ))}
                      </select>
                    </div>
                  )}
                </div>
              )}

              <div className="space-y-1.5">
                <label className="text-xs font-semibold">Catatan Keputusan</label>
                <Input
                  value={actionNotes}
                  onChange={(e) => setActionNotes(e.target.value)}
                  className="h-9 text-xs rounded-xl"
                  placeholder="Catatan..."
                />
              </div>
            </div>
          )}

          <DialogFooter className="gap-2">
            <Button variant="outline" size="sm" onClick={() => setActionModalOpen(false)} className="rounded-xl">
              Batal
            </Button>
            <Button
              size="sm"
              onClick={handleExecuteAction}
              disabled={isSubmitting}
              className={`rounded-xl text-white font-semibold ${
                actionType === 'approve' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
              }`}
            >
              {isSubmitting ? 'Memproses...' : actionType === 'approve' ? 'Ya, Setujui Permohonan' : 'Tolak Permohonan'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Modal Preview Lampiran */}
      {attachmentPreview && (
        <Dialog open={Boolean(attachmentPreview)} onOpenChange={() => setAttachmentPreview(null)}>
          <DialogContent className="max-w-md p-4 text-center">
            <DialogHeader>
              <DialogTitle className="text-sm font-bold flex items-center justify-center gap-2">
                <Paperclip className="w-4 h-4 text-primary" />
                Bukti Lampiran Permohonan Izin / Cuti
              </DialogTitle>
            </DialogHeader>
            <div className="mt-3 flex justify-center">
              <img
                src={attachmentPreview}
                alt="Lampiran"
                className="max-h-80 w-auto rounded-xl object-contain border border-border shadow-md"
              />
            </div>
            <div className="mt-4 flex justify-end">
              <Button size="sm" variant="outline" onClick={() => setAttachmentPreview(null)} className="rounded-xl">
                Tutup
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}

      {/* Modal Edit Pengajuan Cuti / Izin (Superadmin) */}
      <Dialog open={editModalOpen} onOpenChange={setEditModalOpen}>
        <DialogContent className="max-w-md rounded-2xl">
          <DialogHeader>
            <DialogTitle className="text-base font-bold flex items-center gap-2">
              <Pencil className="w-4 h-4 text-sky-600" />
              Edit Pengajuan Cuti / Izin (Superadmin)
            </DialogTitle>
            <DialogDescription className="text-xs">
              Perubahan tanggal, jenis, atau status akan otomatis menyinkronkan kuota cuti dan presensi karyawan di PostgreSQL.
            </DialogDescription>
          </DialogHeader>

          {editingLeave && (
            <div className="space-y-3.5 py-1 text-xs">
              <div className="p-2.5 rounded-xl bg-muted/50 border border-border flex items-center justify-between">
                <div>
                  <p className="font-bold text-foreground">{editingLeave.userName}</p>
                  <p className="text-[10.5px] font-mono text-muted-foreground">
                    {editingLeave.userNip} • {editingLeave.divisionName || '-'}
                  </p>
                </div>
                <Badge variant="outline" className="font-mono text-[10px] font-bold">
                  {computedEditDays} Hari
                </Badge>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-muted-foreground">Jenis Cuti / Izin</label>
                  <Select value={editLeaveType} onValueChange={setEditLeaveType}>
                    <SelectTrigger className="h-9 text-xs rounded-xl">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="cuti_tahunan">Cuti Tahunan</SelectItem>
                      <SelectItem value="sakit">Sakit (Surat Dokter)</SelectItem>
                      <SelectItem value="izin_pribadi">Izin Pribadi</SelectItem>
                      <SelectItem value="dinas_luar">Dinas Luar</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-muted-foreground">Status Pengajuan</label>
                  <Select value={editStatus} onValueChange={(v) => setEditStatus(v as 'pending' | 'approved' | 'rejected')}>
                    <SelectTrigger className="h-9 text-xs rounded-xl">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="pending">Pending (Menunggu)</SelectItem>
                      <SelectItem value="approved">Disetujui (Approved)</SelectItem>
                      <SelectItem value="rejected">Ditolak (Rejected)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-muted-foreground">Tanggal Mulai</label>
                  <Input
                    type="date"
                    value={editStartDate}
                    onChange={(e) => setEditStartDate(e.target.value)}
                    className="h-9 text-xs rounded-xl font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-muted-foreground">Tanggal Selesai</label>
                  <Input
                    type="date"
                    value={editEndDate}
                    onChange={(e) => setEditEndDate(e.target.value)}
                    className="h-9 text-xs rounded-xl font-mono"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-muted-foreground">Alasan / Keterangan</label>
                <Input
                  value={editReason}
                  onChange={(e) => setEditReason(e.target.value)}
                  placeholder="Alasan cuti/izin..."
                  className="h-9 text-xs rounded-xl"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-muted-foreground">Catatan Superadmin (Opsional)</label>
                <Input
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  placeholder="Catatan revisi atau persetujuan..."
                  className="h-9 text-xs rounded-xl"
                />
              </div>
            </div>
          )}

          <DialogFooter className="gap-2 pt-2">
            <Button variant="outline" size="sm" onClick={() => setEditModalOpen(false)} className="rounded-xl text-xs">
              Batal
            </Button>
            <Button
              size="sm"
              onClick={handleSaveEdit}
              disabled={isSavingEdit}
              className="rounded-xl text-xs font-bold bg-sky-600 hover:bg-sky-700 text-white"
            >
              {isSavingEdit ? 'Menyimpan...' : 'Simpan Perubahan'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Modal Input Cuti / Izin Manual Superadmin */}
      <HrmManualLeaveModal
        open={manualLeaveModalOpen}
        onClose={() => setManualLeaveModalOpen(false)}
        onSuccess={() => loadData(true)}
      />

      {/* Modal Koreksi Saldo Cuti Karyawan */}
      <HrmEmployeeLeaveCorrectionModal
        isOpen={leaveCorrectionOpen}
        onClose={() => setLeaveCorrectionOpen(false)}
        allUsers={users}
        onSaved={() => loadData(true)}
      />
    </div>
  );
};
