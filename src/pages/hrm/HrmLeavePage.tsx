import React, { useState, useEffect, useRef } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { useHrmAuth } from '@/contexts/HrmAuthContext';
import { hrmService } from '@/services/hrmService';
import { api } from '@/services/apiClient';
import { LeaveRequest, LeaveType, OvertimeRecord, getEmployeeCategoryGroup, getEmployeeCategoryLabel } from '@/types/hrm';
import { getPreviousYearMonth, getNextYearMonth } from '@/lib/frpPayrollCalculations';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import {
  CalendarCheck2,
  Plus,
  CheckCircle2,
  Clock,
  XCircle,
  AlertCircle,
  Upload,
  Image as ImageIcon,
  Eye,
  FileText,
  X,
  Coins,
  Calculator,
  Zap,
  Users,
  User,
  ExternalLink,
  ShieldCheck,
  FileCheck2,
  ArrowRight,
  Info,
  RotateCcw,
  Trash2,
  Calendar,
  CalendarDays,
  Search,
  Ship,
  Home,
  Star,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { DatePicker } from '@/components/ui/date-picker';
import { TimePicker } from '@/components/ui/time-picker';
import { HrmManualLeaveModal } from '@/components/hrm/superadmin/HrmManualLeaveModal';
import { HrmManualLemburModal } from '@/components/hrm/superadmin/HrmManualLemburModal';
import { HrmAnnualLeaveMatrixModal } from '@/components/hrm/HrmAnnualLeaveMatrixModal';

export const HrmLeavePage: React.FC = () => {
  const { user } = useHrmAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [activeTab, setActiveTab] = useState<'leaves' | 'overtime'>('leaves');
  const [leaves, setLeaves] = useState<LeaveRequest[]>([]);
  const [overtimes, setOvertimes] = useState<OvertimeRecord[]>([]);
  const [modalOpen, setModalOpen] = useState(false);

  // Supervisor & Officer View State
  const userRole = (user?.roleName || user?.role || '').toLowerCase();
  const isSupervisorRole = ['superadmin', 'admin', 'hrd', 'pimpinan', 'dirut', 'pengawas', 'korlap', 'k3'].includes(userRole);
  const isOvertimeAllowedForSelf = user
    ? getEmployeeCategoryGroup(user) !== 'KARYAWAN TETAP' && (user as any)?.overtimeEligible !== false
    : false;
  const [viewScope, setViewScope] = useState<'incoming' | 'personal'>(isSupervisorRole ? 'incoming' : 'personal');
  const [allLeaves, setAllLeaves] = useState<LeaveRequest[]>([]);
  const [allOvertimes, setAllOvertimes] = useState<OvertimeRecord[]>([]);

  // Segmentasi Periode & Kelompok Operasional Resmi PT FRP
  const curMonthStr = React.useMemo(() => new Date().toISOString().slice(0, 7), []);
  const pastMonthStr = React.useMemo(() => getPreviousYearMonth(curMonthStr), [curMonthStr]);
  const curMonthLabel = React.useMemo(() => {
    const [y, m] = curMonthStr.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
  }, [curMonthStr]);
  const pastMonthLabel = React.useMemo(() => {
    const [y, m] = pastMonthStr.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
  }, [pastMonthStr]);
  const nextMonthStr = React.useMemo(() => getNextYearMonth(curMonthStr), [curMonthStr]);
  const nextMonthLabel = React.useMemo(() => {
    const [y, m] = nextMonthStr.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
  }, [nextMonthStr]);

  const [periodFilter, setPeriodFilter] = useState<'current' | 'previous' | 'next' | 'all'>('all');
  const [groupFilter, setGroupFilter] = useState<'all' | 'SHIPMENT' | 'RUMAH TANGGA' | 'KARYAWAN TETAP'>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Helper filter periode
  const matchLeavePeriod = (l: LeaveRequest, period: 'current' | 'previous' | 'next' | 'all') => {
    if (period === 'all') return true;
    const sStr = String(l.startDate || l.createdAt || '');
    const eStr = String(l.endDate || sStr);
    const targetYm = period === 'current' ? curMonthStr : period === 'previous' ? pastMonthStr : nextMonthStr;
    return sStr.startsWith(targetYm) || eStr.startsWith(targetYm);
  };

  const matchOtPeriod = (o: OvertimeRecord, period: 'current' | 'previous' | 'next' | 'all') => {
    if (period === 'all') return true;
    const dStr = String(o.date || o.createdAt || '');
    const targetYm = period === 'current' ? curMonthStr : period === 'previous' ? pastMonthStr : nextMonthStr;
    return dStr.startsWith(targetYm);
  };

  const targetLeavesList = isSupervisorRole && viewScope === 'incoming' ? allLeaves : leaves;

  const periodScopedLeaves = React.useMemo(() => {
    return targetLeavesList.filter((l) => matchLeavePeriod(l, periodFilter));
  }, [targetLeavesList, periodFilter, curMonthStr, pastMonthStr, nextMonthStr]);

  const leaveGroupCounts = React.useMemo(() => {
    return {
      all: periodScopedLeaves.length,
      shipment: periodScopedLeaves.filter((l) => getEmployeeCategoryGroup(l) === 'SHIPMENT').length,
      rumahTangga: periodScopedLeaves.filter((l) => getEmployeeCategoryGroup(l) === 'RUMAH TANGGA').length,
      karyawanTetap: periodScopedLeaves.filter((l) => getEmployeeCategoryGroup(l) === 'KARYAWAN TETAP').length,
    };
  }, [periodScopedLeaves]);

  const filteredLeaves = React.useMemo(() => {
    return periodScopedLeaves.filter((l) => {
      if (groupFilter !== 'all') {
        const grp = getEmployeeCategoryGroup(l);
        if (grp !== groupFilter) return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const matchName = (l.userName || '').toLowerCase().includes(q);
        const matchNip = (l.userNip || '').toLowerCase().includes(q);
        const matchReason = (l.reason || '').toLowerCase().includes(q);
        const matchDiv = (l.divisionName || '').toLowerCase().includes(q);
        if (!matchName && !matchNip && !matchReason && !matchDiv) return false;
      }
      return true;
    });
  }, [periodScopedLeaves, groupFilter, searchQuery]);

  const targetOtList = isSupervisorRole && viewScope === 'incoming' ? allOvertimes : overtimes;

  const periodScopedOvertimes = React.useMemo(() => {
    return targetOtList.filter((o) => matchOtPeriod(o, periodFilter));
  }, [targetOtList, periodFilter, curMonthStr, pastMonthStr, nextMonthStr]);

  const otGroupCounts = React.useMemo(() => {
    return {
      all: periodScopedOvertimes.length,
      shipment: periodScopedOvertimes.filter((o) => getEmployeeCategoryGroup(o) === 'SHIPMENT').length,
      rumahTangga: periodScopedOvertimes.filter((o) => getEmployeeCategoryGroup(o) === 'RUMAH TANGGA').length,
      karyawanTetap: periodScopedOvertimes.filter((o) => getEmployeeCategoryGroup(o) === 'KARYAWAN TETAP').length,
    };
  }, [periodScopedOvertimes]);

  const filteredOvertimes = React.useMemo(() => {
    return periodScopedOvertimes.filter((o) => {
      if (groupFilter !== 'all') {
        const grp = getEmployeeCategoryGroup(o);
        if (grp !== groupFilter) return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const matchName = (o.userName || '').toLowerCase().includes(q);
        const matchNip = (o.userNip || '').toLowerCase().includes(q);
        const matchTask = (o.taskDescription || '').toLowerCase().includes(q);
        const matchDiv = (o.divisionName || '').toLowerCase().includes(q);
        if (!matchName && !matchNip && !matchTask && !matchDiv) return false;
      }
      return true;
    });
  }, [periodScopedOvertimes, groupFilter, searchQuery]);

  // Detail Modal States
  const [selectedDetailLeave, setSelectedDetailLeave] = useState<LeaveRequest | null>(null);
  const [selectedDetailOt, setSelectedDetailOt] = useState<OvertimeRecord | null>(null);

  // Superadmin Manual Entry Modals
  const [manualLeaveModalOpen, setManualLeaveModalOpen] = useState(false);
  const [manualLemburModalOpen, setManualLemburModalOpen] = useState(false);
  const [leaveMatrixModalOpen, setLeaveMatrixModalOpen] = useState(false);

  useEffect(() => {
    const tab = searchParams.get('tab');
    if (tab === 'overtime' || tab === 'lembur') {
      setActiveTab('overtime');
    } else if (tab === 'leaves' || tab === 'cuti' || tab === 'izin') {
      setActiveTab('leaves');
    }
  }, [searchParams]);

  // Leave Form State
  const [leaveType, setLeaveType] = useState<LeaveType>('cuti_tahunan');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [reason, setReason] = useState('');
  const [attachmentUrl, setAttachmentUrl] = useState('');
  const [substituteId, setSubstituteId] = useState('');
  const [substituteName, setSubstituteName] = useState('');
  const [substituteNip, setSubstituteNip] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [submittingLeave, setSubmittingLeave] = useState(false);

  // Overtime Form State
  const [otModalOpen, setOtModalOpen] = useState(false);
  const [otDate, setOtDate] = useState(new Date().toISOString().split('T')[0]);
  const [otStartTime, setOtStartTime] = useState('17:00');
  const [otEndTime, setOtEndTime] = useState('20:00');
  const [otTask, setOtTask] = useState('');
  const [otIsWeekend, setOtIsWeekend] = useState(false);
  const [isEmergencyOt, setIsEmergencyOt] = useState(false);
  const [otFormError, setOtFormError] = useState<string | null>(null);

  // Users for Substitute Recommendations
  const [allUsers, setAllUsers] = useState<import('@/types/hrm').UserProfile[]>([]);
  const [liveBalance, setLiveBalance] = useState<{
    annualLeaveQuota: number;
    usedLeaveDays: number;
    remainingLeaveDays: number;
    monthlyBreakdown?: Array<{ monthKey: string; label: string; days: number }>;
  } | null>(null);

  // Attachment Preview Modal
  const [previewAttachment, setPreviewAttachment] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [resettingSubId, setResettingSubId] = useState<string | null>(null);

  const handleResetSubstitute = async (leave: LeaveRequest) => {
    const subName = leave.substituteName || 'karyawan pengganti';
    const confirmReset = window.confirm(
      `Batalkan penugasan pengganti (${subName}) untuk ${leave.userName}?\n\n` +
      `Sistem akan otomatis mencabut pos bantuan dan SPKL lembur pengganti sebelumnya, serta mengembalikan status permohonan ke 'Pending' agar dapat memilih rekan pengganti baru.`
    );
    if (!confirmReset) return;

    setResettingSubId(leave.id);
    try {
      const res = await fetch(`/api/leaves/${leave.id}/reset-substitute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approverId: user?.id,
          approverName: user?.fullName || 'Superadmin',
          reason: 'Pengganti berhalangan hadir / dibatalkan',
        }),
      });
      const json = await res.json();
      if (json.success) {
        toast.success(json.message);
        setSelectedDetailLeave(null);
        loadData();
      } else {
        toast.error(json.error || 'Gagal mereset karyawan pengganti.');
      }
    } catch (err: any) {
      toast.error('Gagal menghubungi server: ' + err.message);
    } finally {
      setResettingSubId(null);
    }
  };

  const loadData = () => {
    if (!user) return;
    setLeaves(hrmService.getUserLeaves(user.id));
    setOvertimes(hrmService.getUserOvertimeRecords(user.id));
    setAllLeaves(hrmService.getLeaves());
    setAllOvertimes(hrmService.getOvertimeRecords());
    setAllUsers(hrmService.getUsers());
    api.get<{ success: boolean; data: any }>(`/leaves/balance?userId=${encodeURIComponent(user.id)}`)
      .then((res) => {
        if (res?.success && res.data) {
          setLiveBalance({
            annualLeaveQuota: Number(res.data.annualLeaveQuota ?? 12),
            usedLeaveDays: Number(res.data.usedLeaveDays ?? 0),
            remainingLeaveDays: Number(res.data.remainingLeaveDays ?? 0),
            monthlyBreakdown: Array.isArray(res.data.monthlyBreakdown) ? res.data.monthlyBreakdown : [],
          });
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    loadData();
    hrmService.syncWithBackend().then(loadData);
    window.addEventListener('hrm_leaves_updated', loadData);
    window.addEventListener('hrm_users_updated', loadData);
    window.addEventListener('hrm_overtime_updated', loadData);
    window.addEventListener('hrm_data_updated', loadData);
    return () => {
      window.removeEventListener('hrm_leaves_updated', loadData);
      window.removeEventListener('hrm_users_updated', loadData);
      window.removeEventListener('hrm_overtime_updated', loadData);
      window.removeEventListener('hrm_data_updated', loadData);
    };
  }, [user]);

  // Auto-focus and open targeted request when navigated with id parameter
  useEffect(() => {
    const idParam = searchParams.get('id');
    if (idParam) {
      if (allLeaves.length > 0) {
        const match = allLeaves.find((l) => l.id === idParam);
        if (match) {
          setSelectedDetailLeave(match);
        }
      }
      if (allOvertimes.length > 0) {
        const matchOt = allOvertimes.find((o) => o.id === idParam);
        if (matchOt) {
          setSelectedDetailOt(matchOt);
        }
      }
    }
  }, [searchParams, allLeaves, allOvertimes]);

  const handleOpenModal = () => {
    const today = new Date().toISOString().split('T')[0];
    setLeaveType('cuti_tahunan');
    setStartDate(today);
    setEndDate(today);
    setReason('');
    setAttachmentUrl('');
    setSubstituteId('');
    setSubstituteName('');
    setSubstituteNip('');
    setFormError(null);
    setModalOpen(true);
  };

  const handleDeleteLeave = async (leave: LeaveRequest) => {
    const isApproved = leave.status === 'approved';
    const confirmMsg = isApproved
      ? `PERINGATAN: Pengajuan cuti untuk ${leave.userName} (${leave.startDate} s/d ${leave.endDate}, ${leave.totalDays} hari) sudah disetujui.\n\nApakah Anda yakin ingin MEMBATALKAN & MENGHAPUS pengajuan cuti ini?\n- Saldo kuota cuti akan otomatis dikembalikan ke karyawan (${leave.totalDays} hari).\n- Status presensi pada rentang tanggal tersebut akan dipulihkan.`
      : `Batalkan dan hapus pengajuan ${leave.leaveType.toUpperCase()} untuk ${leave.userName} (${leave.startDate} s/d ${leave.endDate})?`;

    if (!window.confirm(confirmMsg)) return;

    try {
      const res = await api.delete(`/api/leaves/${leave.id}`);
      if (res.data?.success) {
        toast.success(res.data.message || 'Pengajuan cuti berhasil dibatalkan');
        loadLeaves();
      } else {
        toast.error(res.data?.error || 'Gagal membatalkan pengajuan cuti');
      }
    } catch (err: any) {
      toast.error(err.response?.data?.error || 'Gagal membatalkan pengajuan cuti');
    }
  };

  const compressImage = (dataUrl: string, maxDimension = 1200, quality = 0.75): Promise<string> => {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        let width = img.width;
        let height = img.height;
        if (width > maxDimension || height > maxDimension) {
          if (width > height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', quality));
        } else {
          resolve(dataUrl);
        }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 15 * 1024 * 1024) {
      setFormError('Ukuran file foto maksimal 15MB');
      return;
    }

    const reader = new FileReader();
    reader.onloadend = async () => {
      const rawData = reader.result as string;
      if (rawData.startsWith('data:image')) {
        const compressed = await compressImage(rawData);
        setAttachmentUrl(compressed);
      } else {
        setAttachmentUrl(rawData);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!startDate || !endDate) {
      setFormError('Tanggal mulai dan selesai wajib dipilih');
      return;
    }
    if (new Date(startDate) > new Date(endDate)) {
      setFormError('Tanggal mulai tidak boleh melebihi tanggal selesai');
      return;
    }
    if (!reason.trim()) {
      setFormError('Alasan pengajuan wajib diisi');
      return;
    }
    if (!attachmentUrl || !attachmentUrl.trim()) {
      setFormError('Semua pengajuan cuti, izin, dan sakit WAJIB melampirkan foto bukti pendukung (surat dokter / tiket / surat tugas / keperluan).');
      return;
    }

    // Aturan Otomatis: Jika kuota cuti tahunan habis atau tidak mencukupi, tolak otomatis sebelum dikirim
    if (leaveType === 'cuti_tahunan') {
      if (effectiveRemainingLeave <= 0) {
        setFormError(`Pengajuan cuti otomatis ditolak oleh sistem: Kuota cuti tahunan Anda sudah HABIS (Sisa: 0 dari ${annualQuota} hari).`);
        return;
      }
      if (requestedLeaveDays > effectiveRemainingLeave) {
        setFormError(`Pengajuan cuti otomatis ditolak oleh sistem: Permohonan (${requestedLeaveDays} hari) melebihi sisa kuota cuti tahunan Anda (${effectiveRemainingLeave} dari ${annualQuota} hari).`);
        return;
      }
    }

    setSubmittingLeave(true);
    try {
      await hrmService.createLeaveRequest({
        userId: user!.id,
        leaveType,
        startDate,
        endDate,
        reason: reason.trim(),
        attachmentUrl: attachmentUrl.trim() || undefined,
        substituteId: substituteId || undefined,
        substituteName: substituteName || undefined,
        substituteNip: substituteNip || undefined,
      });

      setModalOpen(false);
      setSuccessMessage('Pengajuan izin/cuti berhasil terkirim ke server database! Notifikasi WhatsApp instan dan in-app telah otomatis disiarkan ke Korlap, Admin, K3, dan Pimpinan.');
      setTimeout(() => setSuccessMessage(null), 7000);
      loadData();
    } catch (err: any) {
      console.error('Submit leave error:', err);
      setFormError(err.message || 'Gagal mengirim pengajuan cuti.');
    } finally {
      setSubmittingLeave(false);
    }
  };

  const handleOpenOtModal = () => {
    if (!isOvertimeAllowedForSelf) {
      toast.error('Karyawan Tetap (Aslam, Samsi, Takdir) berstatus Non-Lembur dan tidak dapat mengajukan SPKL.');
      return;
    }
    setOtDate(new Date().toISOString().split('T')[0]);
    setOtStartTime('17:00');
    setOtEndTime('20:00');
    setOtTask('');
    setOtIsWeekend(false);
    setIsEmergencyOt(false);
    setOtFormError(null);
    setOtModalOpen(true);
  };

  // Gunakan tarif lembur resmi per karyawan dari profil (dari database), bukan tarif global
  const userOvertimeRate = (user as any)?.hourlyOvertimeRate || 23381.79;
  const otCalc = hrmService.calculateOvertime(otStartTime, otEndTime, otIsWeekend, userOvertimeRate);

  const handleOtSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setOtFormError(null);
    if (!otDate) {
      setOtFormError('Tanggal lembur wajib diisi.');
      return;
    }
    if (!otStartTime || !otEndTime) {
      setOtFormError('Jam mulai dan selesai lembur wajib diisi.');
      return;
    }
    if (otCalc.durationHours <= 0) {
      setOtFormError('Durasi lembur tidak mencukupi batas minimum atau jam tidak valid.');
      return;
    }
    if (!otTask.trim()) {
      setOtFormError('Uraian tugas/pekerjaan lembur wajib diisi.');
      return;
    }

    try {
      hrmService.createOvertimeRequest({
        userId: user!.id,
        userName: user!.fullName,
        userNip: user!.nip,
        divisionId: user!.divisionId,
        divisionName: user!.divisionName,
        date: otDate,
        startTime: otStartTime,
        endTime: otEndTime,
        durationMinutes: otCalc.durationMinutes,
        durationHours: otCalc.durationHours,
        isWeekendHoliday: otIsWeekend,
        hourlyRate: userOvertimeRate,
        rateMultiplier: otCalc.rateMultiplier,
        totalPay: otCalc.totalPay,
        taskDescription: otTask.trim(),
        isEmergency: isEmergencyOt,
      });

      setOtModalOpen(false);
      if (isEmergencyOt) {
        setSuccessMessage(`⚡ Lembur Darurat berhasil dimulai seketika! Notifikasi siaga telah diteruskan ke Korlap, Admin, K3, Pimpinan, Dirut, dan Superadmin. Hak uang lembur akan direkap di bulan berjalan dan dibayarkan bulan depan.`);
      } else {
        setSuccessMessage(`Pengajuan lembur (SPL) berhasil dikirim! Menunggu verifikasi atasan.`);
      }
      setTimeout(() => setSuccessMessage(null), 8000);
      loadData();
    } catch (err: any) {
      setOtFormError(err.message || 'Gagal mengirim pengajuan lembur.');
    }
  };

  const getStatusBadge = (status: string) => {
    switch (status) {
      case 'approved':
        return (
          <Badge variant="outline" className="bg-primary/10 text-primary border-primary/20 text-[11px] rounded-md gap-1">
            <CheckCircle2 className="w-3 h-3" /> Disetujui
          </Badge>
        );
      case 'rejected':
        return (
          <Badge variant="outline" className="bg-destructive/10 text-destructive border-destructive/20 text-[11px] rounded-md gap-1">
            <XCircle className="w-3 h-3" /> Ditolak
          </Badge>
        );
      default:
        return (
          <Badge variant="outline" className="bg-muted text-muted-foreground border-border text-[11px] rounded-md gap-1">
            <Clock className="w-3 h-3" /> Menunggu Review
          </Badge>
        );
    }
  };

  const getLeaveTypeLabel = (type: LeaveType) => {
    switch (type) {
      case 'cuti_tahunan':
        return 'Cuti Tahunan';
      case 'sakit':
        return 'Sakit (Surat Dokter)';
      case 'izin':
        return 'Izin Keperluan Pribadi';
      case 'dinas':
        return 'Tugas / Dinas Luar';
      default:
        return type;
    }
  };

  // Kuota cuti tahunan resmi karyawan (12 hari untuk semua kelompok resmi)
  // Catatan: Plafon diskresi darurat kedukaan 2 hari hanya diakses via otoritas admin
  const annualQuota = liveBalance?.annualLeaveQuota ?? user?.annualLeaveQuota ?? 12;
  const usedLeaveDays = liveBalance?.usedLeaveDays ?? user?.usedLeaveDays ?? 0;
  const remainingLeave = liveBalance?.remainingLeaveDays ?? Math.max(0, annualQuota - usedLeaveDays);
  // remainingLeave dari server sudah dikurangi cuti pending + approved, jangan kurangi pending dua kali
  const effectiveRemainingLeave = Math.max(0, remainingLeave);
  const requestedLeaveDays = (() => {
    if (!startDate || !endDate) return 1;
    const s = new Date(`${startDate}T00:00:00Z`).getTime();
    const e = new Date(`${endDate}T00:00:00Z`).getTime();
    if (isNaN(s) || isNaN(e) || e < s) return 1;
    return Math.round((e - s) / 86400000) + 1;
  })();
  const isAnnualLeaveQuotaBlocked =
    leaveType === 'cuti_tahunan' && (effectiveRemainingLeave <= 0 || requestedLeaveDays > effectiveRemainingLeave);

  // User personal overtime stats
  const totalUserOtHours = overtimes.reduce((sum, o) => sum + (o.durationHours || 0), 0);
  const approvedUserOtPay = overtimes
    .filter((o) => o.status === 'approved')
    .reduce((sum, o) => sum + Number(o.totalPay ?? o.compensationAmount ?? 0), 0);

  return (
    <div className="space-y-6">
      {/* Header with Tab Switcher */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-foreground tracking-tight flex items-center gap-2">
            <CalendarCheck2 className="w-6 h-6 text-primary" />
            Portal Pengajuan Karyawan
          </h1>
          <p className="text-muted-foreground text-sm mt-0.5">
            {activeTab === 'leaves' ? (
              <>
                Sisa Kuota Cuti Tahunan:{' '}
                <strong className="text-primary font-semibold">{remainingLeave} Hari</strong>
                {' '}(dari total {annualQuota} hari · {usedLeaveDays} terpakai)
                {Array.isArray(liveBalance?.monthlyBreakdown) && liveBalance.monthlyBreakdown.length > 0 && (
                  <span className="flex flex-wrap gap-1.5 mt-1.5">
                    {liveBalance.monthlyBreakdown.map((m) => (
                      <span
                        key={m.monthKey}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-muted border border-border text-[11px] font-mono"
                      >
                        {m.label}: <strong className="text-foreground">{m.days}h</strong>
                      </span>
                    ))}
                  </span>
                )}
              </>
            ) : (
              <>
                Total Jam Lembur Disetujui (Bulan Mundur):{' '}
                <strong className="text-emerald-600 dark:text-emerald-400 font-semibold font-mono">
                  {overtimes.filter((o) => o.status === 'approved').reduce((sum, o) => sum + (o.durationHours || 0), 0)} Jam
                </strong>
                {' '}· Total Berkas Disetujui:{' '}
                <strong className="text-primary font-semibold font-mono">
                  {overtimes.filter((o) => o.status === 'approved').length} SPL Resmi
                </strong>
              </>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {/* Tab Switcher */}
          <div className="flex items-center gap-1 p-1 bg-muted/60 border border-border rounded-xl">
            <button
              type="button"
              onClick={() => setActiveTab('leaves')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 ${
                activeTab === 'leaves'
                  ? 'bg-card text-foreground shadow-xs border border-border/80'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <CalendarCheck2 className="w-3.5 h-3.5 text-primary" />
              <span>Cuti & Izin</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('overtime')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 ${
                activeTab === 'overtime'
                  ? 'bg-card text-foreground shadow-xs border border-border/80'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Coins className="w-3.5 h-3.5 text-primary" />
              <span>Surat Lembur (SPL)</span>
            </button>
          </div>

          {activeTab === 'leaves' ? (
            <div className="flex items-center gap-2">
              {isSupervisorRole && (
                <>
                  <Button
                    onClick={() => setLeaveMatrixModalOpen(true)}
                    className="bg-teal-700 hover:bg-teal-800 text-white font-medium rounded-xl shadow-xs gap-1.5 text-xs"
                    title="Buka Form Input Rekap Cuti Resmi & Update Lembur Nov (Sinkron PWA)"
                  >
                    <CalendarDays className="w-4 h-4" />
                    Form Rekap Cuti
                  </Button>
                  <Button
                    onClick={() => setManualLeaveModalOpen(true)}
                    className="bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-xl shadow-xs gap-1.5 text-xs"
                  >
                    <Plus className="w-4 h-4" />
                    Input Cuti/Izin Karyawan
                  </Button>
                </>
              )}
              <Button
                onClick={handleOpenModal}
                variant={isSupervisorRole ? 'outline' : 'default'}
                className="font-medium rounded-xl shadow-sm gap-2 text-xs"
              >
                <Plus className="w-4 h-4" />
                {isSupervisorRole ? 'Ajukan Cuti Sendiri' : 'Ajukan Izin / Cuti'}
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              {isSupervisorRole && (
                <Button
                  onClick={() => setManualLemburModalOpen(true)}
                  className="bg-blue-600 hover:bg-blue-700 text-white font-medium rounded-xl shadow-xs gap-1.5 text-xs"
                >
                  <Plus className="w-4 h-4" />
                  Input Lembur Karyawan
                </Button>
              )}
              {isOvertimeAllowedForSelf ? (
                <Button
                  onClick={handleOpenOtModal}
                  variant={isSupervisorRole ? 'outline' : 'default'}
                  className="font-medium rounded-xl shadow-sm gap-2 text-xs"
                >
                  <Plus className="w-4 h-4" />
                  {isSupervisorRole ? 'Ajukan Lembur Sendiri' : 'Ajukan Lembur (SPL)'}
                </Button>
              ) : (
                <Badge variant="outline" className="text-[11px] py-1.5 px-3 rounded-xl border-slate-300 dark:border-slate-700 text-muted-foreground">
                  Karyawan Tetap: Non-Lembur (SPKL Nihil)
                </Badge>
              )}
            </div>
          )}
        </div>
      </div>

      {successMessage && (
        <Alert className="border-border bg-card text-foreground py-2 text-xs">
          <CheckCircle2 className="w-4 h-4 text-primary" />
          <AlertDescription className="text-xs font-medium">{successMessage}</AlertDescription>
        </Alert>
      )}

      {/* History Table: Leaves or Overtime */}
      {activeTab === 'leaves' ? (
        <Card className="border-border bg-card rounded-xl shadow-sm overflow-hidden">
          <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-border/60 pb-4">
            <div>
              <CardTitle className="text-base font-semibold text-foreground flex items-center gap-2">
                <CalendarCheck2 className="w-5 h-5 text-primary" />
                {isSupervisorRole && viewScope === 'incoming'
                  ? 'Daftar Pengajuan Cuti / Izin Karyawan'
                  : 'Riwayat Permohonan Izin & Cuti Anda'}
              </CardTitle>
              <CardDescription className="text-xs">
                {isSupervisorRole && viewScope === 'incoming'
                  ? 'Daftar seluruh permohonan izin, sakit, dan cuti yang diajukan oleh staf dan karyawan lapangan.'
                  : 'Daftar seluruh pengajuan izin, sakit, dinas luar, dan cuti beserta status persetujuan dari HRD/Atasan.'}
              </CardDescription>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              {isSupervisorRole && (
                <div className="flex items-center gap-1 p-1 bg-muted/60 border border-border rounded-xl">
                  <button
                    type="button"
                    onClick={() => setViewScope('incoming')}
                    className={cn(
                      'px-3 py-1.5 text-xs font-semibold rounded-lg transition-all flex items-center gap-1.5',
                      viewScope === 'incoming'
                        ? 'bg-card text-foreground shadow-xs border border-border'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <Users className="w-3.5 h-3.5 text-primary" />
                    <span>Masuk Karyawan</span>
                    {allLeaves.filter((l) => l.status === 'pending').length > 0 && (
                      <span className="px-1.5 py-0.2 rounded-full bg-amber-500 text-white text-[10px] font-bold">
                        {allLeaves.filter((l) => l.status === 'pending').length}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewScope('personal')}
                    className={cn(
                      'px-3 py-1.5 text-xs font-semibold rounded-lg transition-all flex items-center gap-1.5',
                      viewScope === 'personal'
                        ? 'bg-card text-foreground shadow-xs border border-border'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <User className="w-3.5 h-3.5 text-muted-foreground" />
                    <span>Pribadi Anda</span>
                  </button>
                </div>
              )}

              {isSupervisorRole && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => navigate('/admin/approval?tab=leaves')}
                  className="rounded-xl text-xs h-8 border-primary/20 text-primary hover:bg-primary/10 gap-1.5 font-semibold"
                >
                  <FileCheck2 className="w-3.5 h-3.5" />
                  Pusat Persetujuan
                  <ArrowRight className="w-3 h-3 ml-0.5" />
                </Button>
              )}
            </div>
          </CardHeader>

          {/* Controls & Filter Bar: Periode Bulan & Kelompok Operasional */}
          <div className="p-4 bg-muted/20 border-b border-border space-y-3">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              {/* Dimensi 1: Periode Bulan */}
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[11px] font-semibold text-muted-foreground mr-1 flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5 text-primary" />
                  Periode:
                </span>
                <button
                  type="button"
                  onClick={() => setPeriodFilter('current')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    periodFilter === 'current'
                      ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                      : 'bg-card text-muted-foreground border-border hover:text-foreground hover:bg-muted/50'
                  )}
                >
                  <CalendarDays className="w-3 h-3" />
                  <span>Bulan Berjalan ({curMonthLabel})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPeriodFilter('next')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    periodFilter === 'next'
                      ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                      : 'bg-card text-muted-foreground border-border hover:text-foreground hover:bg-muted/50'
                  )}
                >
                  <span>Bulan Berikutnya ({nextMonthLabel})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPeriodFilter('previous')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    periodFilter === 'previous'
                      ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                      : 'bg-card text-muted-foreground border-border hover:text-foreground hover:bg-muted/50'
                  )}
                >
                  <span>Bulan Sebelumnya ({pastMonthLabel})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPeriodFilter('all')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all border',
                    periodFilter === 'all'
                      ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                      : 'bg-card text-muted-foreground border-border hover:text-foreground hover:bg-muted/50'
                  )}
                >
                  Semua Periode
                </button>
              </div>

              {/* Search bar */}
              <div className="relative w-full lg:w-72">
                <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
                <Input
                  placeholder="Cari nama, NIP, alasan..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="pl-8 h-8 text-xs rounded-lg"
                />
              </div>
            </div>

            {/* Dimensi 2: Kelompok Operasional (Khusus mode supervisor/incoming) */}
            {isSupervisorRole && viewScope === 'incoming' && (
              <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-border/50">
                <span className="text-[11px] font-semibold text-muted-foreground mr-1 flex items-center gap-1">
                  <Users className="w-3.5 h-3.5 text-primary" />
                  Kelompok:
                </span>
                <button
                  type="button"
                  onClick={() => setGroupFilter('all')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    groupFilter === 'all'
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 border-slate-900 dark:border-slate-100'
                      : 'bg-card text-muted-foreground border-border hover:text-foreground'
                  )}
                >
                  <span>Semua Kelompok</span>
                  <span className="px-1.5 py-0.2 rounded-full bg-muted text-[10px] font-bold">
                    {leaveGroupCounts.all}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setGroupFilter('SHIPMENT')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    groupFilter === 'SHIPMENT'
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-card text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-900/50 hover:bg-blue-50/50'
                  )}
                >
                  <Ship className="w-3 h-3" />
                  <span>Shipment (47 Org)</span>
                  <span className={cn('px-1.5 py-0.2 rounded-full text-[10px] font-bold', groupFilter === 'SHIPMENT' ? 'bg-blue-800 text-white' : 'bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-200')}>
                    {leaveGroupCounts.shipment}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setGroupFilter('RUMAH TANGGA')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    groupFilter === 'RUMAH TANGGA'
                      ? 'bg-emerald-600 text-white border-emerald-600'
                      : 'bg-card text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-900/50 hover:bg-emerald-50/50'
                  )}
                >
                  <Home className="w-3 h-3" />
                  <span>Rumah Tangga (33 Org)</span>
                  <span className={cn('px-1.5 py-0.2 rounded-full text-[10px] font-bold', groupFilter === 'RUMAH TANGGA' ? 'bg-emerald-800 text-white' : 'bg-emerald-100 dark:bg-emerald-900 text-emerald-700 dark:text-emerald-200')}>
                    {leaveGroupCounts.rumahTangga}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setGroupFilter('KARYAWAN TETAP')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    groupFilter === 'KARYAWAN TETAP'
                      ? 'bg-purple-600 text-white border-purple-600'
                      : 'bg-card text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-900/50 hover:bg-purple-50/50'
                  )}
                >
                  <Star className="w-3 h-3" />
                  <span>Karyawan Tetap (3 Org)</span>
                  <span className={cn('px-1.5 py-0.2 rounded-full text-[10px] font-bold', groupFilter === 'KARYAWAN TETAP' ? 'bg-purple-800 text-white' : 'bg-purple-100 dark:bg-purple-900 text-purple-700 dark:text-purple-200')}>
                    {leaveGroupCounts.karyawanTetap}
                  </span>
                </button>
              </div>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-foreground">
              <thead className="bg-muted/40 border-b border-border uppercase text-[11px] text-muted-foreground font-medium tracking-wider">
                <tr>
                  {isSupervisorRole && viewScope === 'incoming' && (
                    <th className="py-3 px-4">Karyawan (Pemohon)</th>
                  )}
                  <th className="py-3 px-4">Jenis Permohonan</th>
                  <th className="py-3 px-4">Rentang Tanggal</th>
                  <th className="py-3 px-4">Durasi</th>
                  <th className="py-3 px-4">Alasan</th>
                  <th className="py-3 px-4">Bukti / Foto</th>
                  <th className="py-3 px-4">Petugas Pengganti</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Tindakan</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {filteredLeaves.length === 0 ? (
                  <tr>
                    <td
                      colSpan={isSupervisorRole && viewScope === 'incoming' ? 9 : 8}
                      className="py-12 text-center text-muted-foreground"
                    >
                      <div className="flex flex-col items-center justify-center gap-2">
                        <CalendarCheck2 className="w-8 h-8 text-muted-foreground/40" />
                        <p className="font-medium text-xs">
                          {isSupervisorRole && viewScope === 'incoming'
                            ? 'Tidak ada berkas permohonan izin atau cuti yang sesuai filter.'
                            : 'Belum ada riwayat permohonan izin atau cuti pribadi Anda.'}
                        </p>
                      </div>
                    </td>
                  </tr>
                ) : (
                  filteredLeaves.map((l) => (
                    <tr key={l.id} className="hover:bg-muted/30 transition-colors">
                      {isSupervisorRole && viewScope === 'incoming' && (
                        <td className="py-3 px-4">
                          <p className="font-semibold text-foreground">{l.userName}</p>
                          <p className="text-[11px] text-muted-foreground font-mono">
                            {l.userNip || '-'} • {l.divisionName || 'Operasional'}
                          </p>
                        </td>
                      )}
                      <td className="py-3 px-4 font-semibold text-foreground uppercase text-[11px]">
                        {getLeaveTypeLabel(l.leaveType)}
                      </td>
                      <td className="py-3 px-4 text-muted-foreground font-mono text-[11px]">
                        {l.startDate} s/d {l.endDate}
                      </td>
                      <td className="py-3 px-4 font-semibold text-foreground">
                        {l.totalDays} Hari
                      </td>
                      <td className="py-3 px-4 max-w-xs truncate text-muted-foreground" title={l.reason}>
                        {l.reason}
                      </td>
                      <td className="py-3 px-4">
                        {l.attachmentUrl ? (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setPreviewAttachment(l.attachmentUrl!)}
                            className="h-7 text-[11px] gap-1 px-2 rounded-lg border-border text-primary hover:bg-primary/10"
                          >
                            <Eye className="w-3 h-3" />
                            Lihat Bukti
                          </Button>
                        ) : (
                          <span className="text-muted-foreground text-[11px]">-</span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        {l.substituteName ? (
                          <div className="text-[11px] text-foreground font-medium">
                            {l.substituteName}
                            {l.substituteNip && (
                              <span className="text-[10px] text-muted-foreground block font-mono">
                                ({l.substituteNip})
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-[10px] text-amber-600 dark:text-amber-400 italic">
                            Belum ditetapkan
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        {getStatusBadge(l.status)}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setSelectedDetailLeave(l)}
                            className="h-7 text-[11px] gap-1 px-2.5 rounded-lg border-border text-foreground hover:bg-muted font-medium"
                          >
                            <Eye className="w-3 h-3 text-primary" />
                            Detail
                          </Button>
                          {isSupervisorRole && l.status === 'pending' && (
                            <Button
                              size="sm"
                              onClick={() => navigate('/admin/approval?tab=leaves')}
                              className="h-7 text-[11px] gap-1 px-2.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground font-semibold"
                            >
                              <FileCheck2 className="w-3 h-3" />
                              Tindak Lanjut
                            </Button>
                          )}
                          {isSupervisorRole && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleDeleteLeave(l)}
                              className="h-7 text-[11px] gap-1 px-2 rounded-lg border-rose-200 dark:border-rose-900/40 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                              title="Batalkan pengajuan cuti dan kembalikan saldo kuota"
                            >
                              <Trash2 className="w-3 h-3" />
                              Hapus
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>
      ) : (
        <Card className="border-border bg-card rounded-xl shadow-sm overflow-hidden">
          <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-border/60 pb-4">
            <div>
              <CardTitle className="text-base font-semibold text-foreground flex items-center gap-2">
                <Coins className="w-5 h-5 text-primary" />
                {isSupervisorRole && viewScope === 'incoming'
                  ? 'Daftar Surat Perintah Lembur (SPL) Karyawan'
                  : 'Riwayat Surat Perintah Lembur (SPL) Anda'}
              </CardTitle>
              <CardDescription className="text-xs">
                {isSupervisorRole && viewScope === 'incoming'
                  ? 'Catatan jam kerja lembur yang diajukan oleh seluruh staf dan tim lapangan.'
                  : 'Catatan jam kerja lembur dan rincian uang lembur yang akan diterima pada periode penggajian.'}
              </CardDescription>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              {isSupervisorRole && (
                <div className="flex items-center gap-1 p-1 bg-muted/60 border border-border rounded-xl">
                  <button
                    type="button"
                    onClick={() => setViewScope('incoming')}
                    className={cn(
                      'px-3 py-1.5 text-xs font-semibold rounded-lg transition-all flex items-center gap-1.5',
                      viewScope === 'incoming'
                        ? 'bg-card text-foreground shadow-xs border border-border'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <Users className="w-3.5 h-3.5 text-primary" />
                    <span>Masuk Karyawan</span>
                    {allOvertimes.filter((o) => o.status === 'pending').length > 0 && (
                      <span className="px-1.5 py-0.2 rounded-full bg-amber-500 text-white text-[10px] font-bold">
                        {allOvertimes.filter((o) => o.status === 'pending').length}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewScope('personal')}
                    className={cn(
                      'px-3 py-1.5 text-xs font-semibold rounded-lg transition-all flex items-center gap-1.5',
                      viewScope === 'personal'
                        ? 'bg-card text-foreground shadow-xs border border-border'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <User className="w-3.5 h-3.5 text-muted-foreground" />
                    <span>Pribadi Anda</span>
                  </button>
                </div>
              )}

              {isSupervisorRole && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => navigate('/admin/approval?tab=overtime')}
                  className="rounded-xl text-xs h-8 border-primary/20 text-primary hover:bg-primary/10 gap-1.5 font-semibold"
                >
                  <FileCheck2 className="w-3.5 h-3.5" />
                  Pusat Persetujuan
                  <ArrowRight className="w-3 h-3 ml-0.5" />
                </Button>
              )}
            </div>
          </CardHeader>

          {/* Controls & Filter Bar: Periode Bulan & Kelompok Operasional (Overtime) */}
          <div className="p-4 bg-muted/20 border-b border-border space-y-3">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              {/* Dimensi 1: Periode Bulan */}
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[11px] font-semibold text-muted-foreground mr-1 flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5 text-primary" />
                  Periode:
                </span>
                <button
                  type="button"
                  onClick={() => setPeriodFilter('current')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    periodFilter === 'current'
                      ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                      : 'bg-card text-muted-foreground border-border hover:text-foreground hover:bg-muted/50'
                  )}
                >
                  <CalendarDays className="w-3 h-3" />
                  <span>Bulan Berjalan ({curMonthLabel})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPeriodFilter('next')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    periodFilter === 'next'
                      ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                      : 'bg-card text-muted-foreground border-border hover:text-foreground hover:bg-muted/50'
                  )}
                >
                  <span>Bulan Berikutnya ({nextMonthLabel})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPeriodFilter('previous')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    periodFilter === 'previous'
                      ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                      : 'bg-card text-muted-foreground border-border hover:text-foreground hover:bg-muted/50'
                  )}
                >
                  <span>Bulan Sebelumnya ({pastMonthLabel})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPeriodFilter('all')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all border',
                    periodFilter === 'all'
                      ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                      : 'bg-card text-muted-foreground border-border hover:text-foreground hover:bg-muted/50'
                  )}
                >
                  Semua Periode
                </button>
              </div>

              {/* Search bar */}
              <div className="relative w-full lg:w-72">
                <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
                <Input
                  placeholder="Cari nama, NIP, uraian tugas..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="pl-8 h-8 text-xs rounded-lg"
                />
              </div>
            </div>

            {/* Dimensi 2: Kelompok Operasional (Khusus mode supervisor/incoming) */}
            {isSupervisorRole && viewScope === 'incoming' && (
              <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-border/50">
                <span className="text-[11px] font-semibold text-muted-foreground mr-1 flex items-center gap-1">
                  <Users className="w-3.5 h-3.5 text-primary" />
                  Kelompok:
                </span>
                <button
                  type="button"
                  onClick={() => setGroupFilter('all')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    groupFilter === 'all'
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 border-slate-900 dark:border-slate-100'
                      : 'bg-card text-muted-foreground border-border hover:text-foreground'
                  )}
                >
                  <span>Semua Kelompok</span>
                  <span className="px-1.5 py-0.2 rounded-full bg-muted text-[10px] font-bold">
                    {otGroupCounts.all}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setGroupFilter('SHIPMENT')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    groupFilter === 'SHIPMENT'
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-card text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-900/50 hover:bg-blue-50/50'
                  )}
                >
                  <Ship className="w-3 h-3" />
                  <span>Shipment (47 Org)</span>
                  <span className={cn('px-1.5 py-0.2 rounded-full text-[10px] font-bold', groupFilter === 'SHIPMENT' ? 'bg-blue-800 text-white' : 'bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-200')}>
                    {otGroupCounts.shipment}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setGroupFilter('RUMAH TANGGA')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    groupFilter === 'RUMAH TANGGA'
                      ? 'bg-emerald-600 text-white border-emerald-600'
                      : 'bg-card text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-900/50 hover:bg-emerald-50/50'
                  )}
                >
                  <Home className="w-3 h-3" />
                  <span>Rumah Tangga (33 Org)</span>
                  <span className={cn('px-1.5 py-0.2 rounded-full text-[10px] font-bold', groupFilter === 'RUMAH TANGGA' ? 'bg-emerald-800 text-white' : 'bg-emerald-100 dark:bg-emerald-900 text-emerald-700 dark:text-emerald-200')}>
                    {otGroupCounts.rumahTangga}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setGroupFilter('KARYAWAN TETAP')}
                  className={cn(
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 border',
                    groupFilter === 'KARYAWAN TETAP'
                      ? 'bg-purple-600 text-white border-purple-600'
                      : 'bg-card text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-900/50 hover:bg-purple-50/50'
                  )}
                >
                  <Star className="w-3 h-3" />
                  <span>Karyawan Tetap (3 Org)</span>
                  <span className={cn('px-1.5 py-0.2 rounded-full text-[10px] font-bold', groupFilter === 'KARYAWAN TETAP' ? 'bg-purple-800 text-white' : 'bg-purple-100 dark:bg-purple-900 text-purple-700 dark:text-purple-200')}>
                    {otGroupCounts.karyawanTetap}
                  </span>
                </button>
              </div>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-foreground">
              <thead className="bg-muted/40 border-y border-border uppercase text-[11px] text-muted-foreground font-medium tracking-wider">
                <tr>
                  {isSupervisorRole && viewScope === 'incoming' && (
                    <th className="py-3 px-4">Karyawan</th>
                  )}
                  <th className="py-3 px-4">Tanggal & Jam</th>
                  <th className="py-3 px-4">Kategori Hari</th>
                  <th className="py-3 px-4">Durasi Jam</th>
                  {isSupervisorRole && viewScope === 'incoming' && (
                    <th className="py-3 px-4">Uang Lembur (Rp)</th>
                  )}
                  <th className="py-3 px-4">Uraian Tugas Pekerjaan</th>
                  <th className="py-3 px-4">Status Approval</th>
                  <th className="py-3 px-4">Status Pencairan</th>
                  <th className="py-3 px-4 text-right">Tindakan</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {filteredOvertimes.length === 0 ? (
                  <tr>
                    <td
                      colSpan={isSupervisorRole && viewScope === 'incoming' ? 9 : 8}
                      className="py-12 text-center text-muted-foreground"
                    >
                      <div className="flex flex-col items-center justify-center gap-2">
                        <Coins className="w-8 h-8 text-muted-foreground/40" />
                        <p className="font-medium text-xs">
                          {isSupervisorRole && viewScope === 'incoming'
                            ? 'Tidak ada catatan lembur yang sesuai filter.'
                            : 'Belum ada catatan lembur yang Anda ajukan.'}
                        </p>
                      </div>
                    </td>
                  </tr>
                ) : (
                  filteredOvertimes.map((o) => (
                    <tr key={o.id} className="hover:bg-muted/30 transition-colors">
                      {isSupervisorRole && viewScope === 'incoming' && (
                        <td className="py-3 px-4">
                          <p className="font-semibold text-foreground">{o.userName}</p>
                          <p className="text-[11px] text-muted-foreground font-mono">
                            {o.userNip || '-'} • {o.divisionName || 'Operasional'}
                          </p>
                        </td>
                      )}
                      <td className="py-3 px-4 font-mono text-[11px]">
                        <p className="font-semibold text-foreground">{o.date}</p>
                        <p className="text-muted-foreground">{o.startTime} - {o.endTime} WITA</p>
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        {o.isWeekendHoliday ? (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/10 text-amber-600">
                            Libur ({o.rateMultiplier}x)
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground font-normal">
                            Hari Kerja (1.0x)
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 font-semibold text-foreground font-mono">
                        {o.durationHours} Jam
                        <span className="text-[10px] text-muted-foreground block font-normal">({o.durationMinutes} mnt)</span>
                      </td>
                      {isSupervisorRole && viewScope === 'incoming' && (
                        <td className="py-3 px-4 font-mono">
                          <span className="text-xs font-bold text-primary">
                            Rp {Number(o.totalPay ?? o.compensationAmount ?? 0).toLocaleString('id-ID')}
                          </span>
                          <span className="text-[10px] text-muted-foreground block">
                            @Rp {Number(o.hourlyRate ?? o.rateApplied ?? 30000).toLocaleString('id-ID')}/jam
                          </span>
                        </td>
                      )}
                      <td className="py-3 px-4 max-w-xs truncate text-muted-foreground" title={o.taskDescription}>
                        {o.taskDescription}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        {getStatusBadge(o.status)}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        {o.paymentStatus === 'paid' ? (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-600">
                            Ditransfer
                          </span>
                        ) : o.paymentStatus === 'included_in_payroll' ? (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-primary/10 text-primary">
                            Masuk Slip Gaji
                          </span>
                        ) : (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-muted text-muted-foreground">
                            Belum Cair
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setSelectedDetailOt(o)}
                            className="h-7 text-[11px] gap-1 px-2.5 rounded-lg border-border text-foreground hover:bg-muted font-medium"
                          >
                            <Eye className="w-3 h-3 text-primary" />
                            Detail
                          </Button>
                          {isSupervisorRole && o.status === 'pending' && (
                            <Button
                              size="sm"
                              onClick={() => navigate('/admin/approval?tab=overtime')}
                              className="h-7 text-[11px] gap-1 px-2.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground font-semibold"
                            >
                              <FileCheck2 className="w-3 h-3" />
                              Tindak Lanjut
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Modal Dialog Form */}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent className="max-w-md rounded-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CalendarCheck2 className="w-5 h-5 text-primary" />
              Formulir Permohonan Izin / Cuti
            </DialogTitle>
            <DialogDescription>
              Isi formulir dengan lengkap untuk diteruskan ke HRD dan atasan Anda.
            </DialogDescription>
          </DialogHeader>

          {formError && (
            <Alert variant="destructive" className="py-2 text-xs">
              <AlertCircle className="w-4 h-4" />
              <AlertDescription>{formError}</AlertDescription>
            </Alert>
          )}

          <form onSubmit={handleSubmit} className="space-y-4 my-2">
            <div className="space-y-1">
              <Label className="text-xs font-semibold">Jenis Pengajuan</Label>
              <Select value={leaveType} onValueChange={(val: any) => setLeaveType(val)}>
                <SelectTrigger className="text-xs rounded-xl">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="cuti_tahunan">Cuti Tahunan (Potong Kuota)</SelectItem>
                  <SelectItem value="sakit">Sakit (Lampirkan Surat Dokter)</SelectItem>
                  <SelectItem value="izin">Izin Keperluan Pribadi</SelectItem>
                  <SelectItem value="dinas">Tugas Luar / Perjalanan Dinas</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label className="text-xs font-semibold">Tanggal Mulai</Label>
                <DatePicker
                  value={startDate}
                  onChange={(val) => {
                    const newVal = val || '';
                    setStartDate(newVal);
                    if (!endDate || endDate === startDate || (newVal && new Date(endDate) < new Date(newVal))) {
                      setEndDate(newVal);
                    }
                  }}
                  placeholder="Pilih Tanggal Mulai"
                />
              </div>

              <div className="space-y-1">
                <Label className="text-xs font-semibold">Tanggal Selesai</Label>
                <DatePicker
                  value={endDate}
                  onChange={(val) => setEndDate(val || '')}
                  placeholder="Pilih Tanggal Selesai"
                />
              </div>
            </div>

            {startDate && endDate && (
              <div className="flex items-center justify-between px-3 py-1.5 bg-blue-500/10 border border-blue-500/20 rounded-lg text-xs font-medium text-blue-900 dark:text-blue-200">
                <span>Perhitungan Durasi Pengajuan:</span>
                <span className="font-bold font-mono text-primary">
                  {Math.max(1, Math.round((new Date(endDate).getTime() - new Date(startDate).getTime()) / 86400000) + 1)} Hari Kerja
                </span>
              </div>
            )}

            {/* ─── KARYAWAN PENGGANTI (ZERO VACANCY RULE) ─── */}
            <div className="space-y-1.5 p-3 rounded-xl bg-blue-500/10 border border-blue-500/25 text-xs">
              <div className="flex items-center justify-between">
                <Label className="text-xs font-bold text-blue-950 dark:text-blue-200 flex items-center gap-1.5">
                  🛡️ Usulan Rekan Pengganti (Opsional)
                </Label>
                <span className="text-[10px] bg-blue-500/20 text-blue-800 dark:text-blue-300 px-2 py-0.5 rounded-full font-semibold">
                  Penetapan: Korlap / Admin / K3
                </span>
              </div>
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                Pekerjaan tidak boleh kosong. Anda dapat mengusulkan rekan kerja pengganti di bawah ini, atau Korlap / Admin / K3 akan merekomendasikan dan menetapkannya secara resmi saat meninjau pengajuan.
              </p>
              <Select
                value={substituteId}
                onValueChange={(val) => {
                  if (val === 'none') {
                    setSubstituteId('');
                    setSubstituteName('');
                    setSubstituteNip('');
                  } else {
                    setSubstituteId(val);
                    const found = allUsers.find((u) => u.id === val);
                    if (found) {
                      setSubstituteName(found.fullName);
                      setSubstituteNip(found.nip);
                    }
                  }
                }}
              >
                <SelectTrigger className="text-xs rounded-xl bg-card border-border mt-1">
                  <SelectValue placeholder="-- Usulkan Rekan Pengganti (Atau serahkan ke Pengawas) --" />
                </SelectTrigger>
                <SelectContent className="max-h-60">
                  <SelectItem value="none" className="text-xs font-semibold text-muted-foreground">
                    -- Ditetapkan otomatis oleh Korlap / Admin / K3 --
                  </SelectItem>
                  {allUsers
                    .filter((u) => u.id !== user?.id && u.isActive)
                    .sort((a, b) => {
                      const aSameDiv = a.divisionId === user?.divisionId ? -1 : 1;
                      const bSameDiv = b.divisionId === user?.divisionId ? -1 : 1;
                      return aSameDiv - bSameDiv;
                    })
                    .map((emp) => {
                      const isSameDiv = emp.divisionId === user?.divisionId;
                      return (
                        <SelectItem key={emp.id} value={emp.id} className="text-xs">
                          {emp.fullName} ({emp.nip}) • {emp.divisionName || 'Operasional'}
                          {isSameDiv ? ' ★ 1 Divisi' : ''}
                        </SelectItem>
                      );
                    })}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <Label className="text-xs font-semibold">Alasan / Keterangan Lengkap</Label>
              <Textarea
                rows={3}
                placeholder="Jelaskan alasan pengajuan secara rinci..."
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className="text-xs rounded-xl"
                required
              />
            </div>

            {/* Foto Bukti / Surat Dokter Upload */}
            <div className="space-y-1.5 p-3 bg-muted/40 border border-border rounded-xl">
              <Label className="text-xs font-semibold text-foreground">
                Lampiran Foto / Bukti Dokumen (Surat Dokter, Surat Tugas, Tiket, dll.) <span className="text-rose-500 font-bold">*Wajib</span>
              </Label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={handleFileUpload}
                  accept="image/png, image/jpeg, image/jpg, image/webp"
                  className="hidden"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                  className="h-8 text-xs gap-1.5 border-border rounded-lg"
                >
                  <Upload className="w-3.5 h-3.5 text-primary" />
                  Unggah Foto Berkas
                </Button>
                {attachmentUrl && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setAttachmentUrl('')}
                    className="h-8 text-xs text-muted-foreground hover:text-destructive hover:bg-destructive/10 rounded-lg"
                  >
                    Hapus Berkas
                  </Button>
                )}
              </div>

              {attachmentUrl && (
                <div className="mt-2 p-2 bg-card border border-border rounded-lg flex items-center gap-2">
                  {attachmentUrl.startsWith('data:image') ? (
                    <img
                      src={attachmentUrl}
                      alt="Preview Bukti"
                      className="w-12 h-12 object-cover rounded border border-border shrink-0"
                    />
                  ) : (
                    <FileText className="w-6 h-6 text-primary shrink-0" />
                  )}
                  <span className="text-[11px] text-muted-foreground truncate flex-1 font-medium">
                    Foto bukti berhasil diunggah & siap dikirim
                  </span>
                </div>
              )}
            </div>

            {isAnnualLeaveQuotaBlocked && (
              <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-700 dark:text-rose-300 space-y-1">
                <p className="font-bold">Kuota Cuti Tahunan Tidak Mencukupi — Otomatis Ditolak Sistem</p>
                <p className="text-[11px]">
                  {effectiveRemainingLeave <= 0
                    ? `Sisa kuota cuti tahunan Anda sudah HABIS (0 dari ${annualQuota} hari). Silakan pilih jenis Izin atau Sakit jika berhalangan kerja.`
                    : `Durasi pengajuan (${requestedLeaveDays} hari) melebihi sisa kuota cuti tahunan Anda (${effectiveRemainingLeave} dari ${annualQuota} hari).`}
                </p>
              </div>
            )}

            <DialogFooter className="gap-2 sm:gap-0 pt-2">
              <Button type="button" variant="ghost" onClick={() => setModalOpen(false)} className="rounded-xl" disabled={submittingLeave}>
                Batal
              </Button>
              <Button
                type="submit"
                disabled={submittingLeave || isAnnualLeaveQuotaBlocked}
                className="bg-primary hover:bg-primary/90 text-primary-foreground rounded-xl disabled:opacity-50"
              >
                {submittingLeave
                  ? 'Mengirim ke Server...'
                  : isAnnualLeaveQuotaBlocked
                    ? 'Kuota Cuti Habis (Ditolak Sistem)'
                    : 'Kirim Pengajuan Cuti'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Overtime Modal Dialog Form */}
      <Dialog open={otModalOpen} onOpenChange={setOtModalOpen}>
        <DialogContent className="max-w-md rounded-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Coins className="w-5 h-5 text-primary" />
              Surat Perintah Lembur (SPL)
            </DialogTitle>
            <DialogDescription>
              Isi rencana jam kerja lembur Anda. Sistem menghitung estimasi uang lembur secara otomatis.
            </DialogDescription>
          </DialogHeader>

          {otFormError && (
            <Alert variant="destructive" className="py-2 text-xs">
              <AlertCircle className="w-4 h-4" />
              <AlertDescription>{otFormError}</AlertDescription>
            </Alert>
          )}

          <form onSubmit={handleOtSubmit} className="space-y-4 my-2 text-xs">
            <div className="space-y-1">
              <Label className="text-xs font-semibold">Tanggal Lembur</Label>
              <DatePicker
                value={otDate}
                onChange={(v) => setOtDate(v)}
                placeholder="Pilih tanggal lembur"
              />
            </div>

            {/* Kategori Hari */}
            <div className="space-y-1">
              <Label className="text-xs font-semibold">Kategori Hari</Label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setOtIsWeekend(false)}
                  className={`px-3 py-2 rounded-xl text-xs font-medium border transition-all text-left ${
                    !otIsWeekend
                      ? 'bg-card border-primary text-primary shadow-xs ring-1 ring-primary/20'
                      : 'bg-muted/40 border-border text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <span className="block font-bold">Hari Kerja Normal</span>
                  <span className="text-[10px] opacity-80">Tarif Biasa (1.0x)</span>
                </button>
                <button
                  type="button"
                  onClick={() => setOtIsWeekend(true)}
                  className={`px-3 py-2 rounded-xl text-xs font-medium border transition-all text-left ${
                    otIsWeekend
                      ? 'bg-card border-primary text-primary shadow-xs ring-1 ring-primary/20'
                      : 'bg-muted/40 border-border text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <span className="block font-bold">Hari Libur / Weekend</span>
                  <span className="text-[10px] opacity-80">Tarif Khusus ({otCalc.rateMultiplier}x)</span>
                </button>
              </div>
            </div>

            {/* Jam Mulai & Selesai */}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label className="text-xs font-semibold">Jam Mulai</Label>
                <TimePicker
                  value={otStartTime}
                  onChange={(val) => setOtStartTime(val)}
                />
              </div>

              <div className="space-y-1">
                <Label className="text-xs font-semibold">Jam Selesai</Label>
                <TimePicker
                  value={otEndTime}
                  onChange={(val) => setOtEndTime(val)}
                />
              </div>
            </div>

            {/* Live Calculation Preview Box */}
            <div className="p-3.5 bg-primary/5 border border-primary/20 rounded-xl space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Durasi Dihitung:</span>
                <span className="font-mono font-bold text-foreground">
                  {otCalc.durationHours} Jam ({otCalc.durationMinutes} Menit)
                </span>
              </div>
              {otIsWeekend && (
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Multiplier Hari Libur:</span>
                  <span className="font-mono text-amber-600 dark:text-amber-400 font-semibold">
                    ×{otCalc.rateMultiplier}
                  </span>
                </div>
              )}
              <div className="pt-2 border-t border-primary/20 flex items-baseline justify-between text-xs text-muted-foreground">
                <span>Kebijakan Kompensasi:</span>
                <span className="font-semibold text-primary">
                  Dihitung pada Siklus Penggajian (Bulan Mundur)
                </span>
              </div>
            </div>

            <div className="space-y-1">
              <Label className="text-xs font-semibold">Uraian Tugas / Rencana Kerja Lembur</Label>
              <Textarea
                rows={3}
                placeholder="Jelaskan pekerjaan atau target yang diselesaikan saat lembur..."
                value={otTask}
                onChange={(e) => setOtTask(e.target.value)}
                className="text-xs rounded-xl"
                required
              />
            </div>

            {/* Opsi Lembur Darurat (On-Call Tanpa Menunggu Approval Tertulis) */}
            <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/25 space-y-1.5">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={isEmergencyOt}
                  onChange={(e) => setIsEmergencyOt(e.target.checked)}
                  className="w-4 h-4 accent-primary rounded cursor-pointer"
                />
                <span className="font-bold text-xs text-blue-950 dark:text-blue-200 flex items-center gap-1">
                  <Zap className="w-3.5 h-3.5 text-amber-500 fill-amber-500" />
                  Pekerjaan Lembur Darurat (On-Call Langsung)
                </span>
              </label>
              <p className="text-[10.5px] text-muted-foreground leading-relaxed pl-6">
                Aktifkan jika pekerjaan darurat/mendesak. Lembur langsung aktif tanpa menunggu approval tertulis sebelumnya. Notifikasi darurat seketika dikirim ke <strong>Korlap, Admin, K3, Pimpinan, Dirut, dan Superadmin</strong>, dan tercatat di database untuk perekapan gaji lembur bulan depan.
              </p>
            </div>

            <DialogFooter className="gap-2 sm:gap-0 pt-2">
              <Button type="button" variant="ghost" onClick={() => setOtModalOpen(false)} className="rounded-xl">
                Batal
              </Button>
              <Button type="submit" className="bg-primary hover:bg-primary/90 text-primary-foreground rounded-xl">
                Kirim Pengajuan Lembur
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Attachment Preview Modal */}
      <Dialog open={!!previewAttachment} onOpenChange={() => setPreviewAttachment(null)}>
        <DialogContent className="max-w-lg rounded-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              <ImageIcon className="w-4 h-4 text-primary" />
              Bukti Lampiran Dokumen
            </DialogTitle>
          </DialogHeader>
          <div className="flex items-center justify-center p-2 max-h-[70vh] overflow-auto">
            {previewAttachment && (
              <img
                src={previewAttachment}
                alt="Bukti Lampiran"
                className="max-h-[60vh] max-w-full rounded-xl object-contain border border-border shadow-sm"
              />
            )}
          </div>
          <DialogFooter>
            <Button onClick={() => setPreviewAttachment(null)} className="rounded-xl">
              Tutup
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Leave Detail Modal */}
      <Dialog open={!!selectedDetailLeave} onOpenChange={() => setSelectedDetailLeave(null)}>
        <DialogContent className="max-w-xl rounded-2xl p-0 overflow-hidden">
          <DialogHeader className="p-5 pb-3 bg-muted/30 border-b border-border">
            <DialogTitle className="flex items-center gap-2 text-base font-bold text-foreground">
              <CalendarCheck2 className="w-5 h-5 text-primary" />
              Detail Lengkap Permohonan Cuti / Izin
            </DialogTitle>
            <DialogDescription className="text-xs">
              Verifikasi rincian data pemohon, alasan, bukti pendukung, dan petugas pengganti pos.
            </DialogDescription>
          </DialogHeader>

          {selectedDetailLeave && (() => {
            const applicantUser = allUsers.find(
              (u) => u.id === selectedDetailLeave.userId || u.nip === selectedDetailLeave.userNip
            );
            const quota = applicantUser?.annualLeaveQuota || 12;
            const used = applicantUser?.usedLeaveDays || 0;
            const remaining = Math.max(0, quota - used);

            return (
              <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto text-xs">
                {/* Applicant Card */}
                <div className="p-3.5 bg-muted/40 border border-border rounded-xl flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full bg-primary/10 text-primary flex items-center justify-center font-bold text-sm">
                      {selectedDetailLeave.userName.slice(0, 2).toUpperCase()}
                    </div>
                    <div>
                      <p className="font-bold text-sm text-foreground">{selectedDetailLeave.userName}</p>
                      <p className="text-[11px] text-muted-foreground font-mono">
                        NIP: {selectedDetailLeave.userNip || '-'} • Divisi: {selectedDetailLeave.divisionName || 'Operasional'}
                      </p>
                    </div>
                  </div>
                  <div className="text-right">
                    <Badge variant="outline" className="text-[10px] bg-primary/10 text-primary border-primary/20 font-mono">
                      Sisa Cuti: {remaining} Hari
                    </Badge>
                    <p className="text-[10px] text-muted-foreground mt-0.5">Dari total {quota} hari</p>
                  </div>
                </div>

                {/* Leave Info Grid */}
                <div className="grid grid-cols-2 gap-3">
                  <div className="p-3 bg-card border border-border rounded-xl space-y-1">
                    <span className="text-[10.5px] text-muted-foreground font-medium uppercase">Jenis Permohonan</span>
                    <p className="font-bold text-foreground text-xs uppercase">{getLeaveTypeLabel(selectedDetailLeave.leaveType)}</p>
                  </div>
                  <div className="p-3 bg-card border border-border rounded-xl space-y-1">
                    <span className="text-[10.5px] text-muted-foreground font-medium uppercase">Durasi Permohonan</span>
                    <p className="font-bold text-foreground text-xs">{selectedDetailLeave.totalDays} Hari Kerja</p>
                  </div>
                  <div className="p-3 bg-card border border-border rounded-xl space-y-1 col-span-2">
                    <span className="text-[10.5px] text-muted-foreground font-medium uppercase">Rentang Tanggal</span>
                    <p className="font-semibold text-foreground text-xs font-mono">{selectedDetailLeave.startDate} s/d {selectedDetailLeave.endDate}</p>
                  </div>
                </div>

                {/* Reason */}
                <div className="p-3.5 bg-card border border-border rounded-xl space-y-1.5">
                  <span className="text-[10.5px] text-muted-foreground font-medium uppercase">Alasan Permohonan:</span>
                  <p className="text-foreground leading-relaxed bg-muted/30 p-2.5 rounded-lg border border-border/50 text-xs">
                    "{selectedDetailLeave.reason || 'Tidak ada alasan tertulis.'}"
                  </p>
                </div>

                {/* Substitute Officer (Zero Vacancy) */}
                <div className="p-3.5 bg-card border border-border rounded-xl space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[10.5px] text-muted-foreground font-medium uppercase flex items-center gap-1">
                      <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                      Petugas Pengganti Pos (Zero Vacancy):
                    </span>
                    {selectedDetailLeave.substituteName ? (
                      <Badge className="bg-emerald-500/10 text-emerald-600 border-emerald-500/20 text-[10px]">
                        Sudah Ditetapkan
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-amber-600 border-amber-500/30 text-[10px]">
                        Belum Ditetapkan
                      </Badge>
                    )}
                  </div>
                  <div className="text-foreground font-semibold text-xs">
                    {selectedDetailLeave.substituteName || (selectedDetailLeave.dailySubstitutes && selectedDetailLeave.dailySubstitutes.length > 0) ? (
                      <div className="space-y-2">
                        {selectedDetailLeave.dailySubstitutes && selectedDetailLeave.dailySubstitutes.length > 0 ? (
                          <div className="space-y-1.5 pt-1">
                            <p className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider">
                              Rotasi Harian (1 Hari = 1 Orang Pengganti Sesuai SOP PT FRP):
                            </p>
                            <div className="space-y-1">
                              {selectedDetailLeave.dailySubstitutes.map((ds, idx) => (
                                <div key={ds.id || idx} className="flex items-center justify-between p-2 rounded-lg bg-muted/40 border border-border text-xs">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <Badge variant="outline" className="bg-primary/10 text-primary border-primary/20 text-[9.5px]">
                                      Hari ke-{ds.daySequence || idx + 1}
                                    </Badge>
                                    <span className="font-mono text-muted-foreground text-[11px]">{ds.dutyDate}</span>
                                    <span className="font-bold text-foreground">{ds.substituteName}</span>
                                    {ds.substituteNip && <span className="font-mono text-[10px] text-muted-foreground">({ds.substituteNip})</span>}
                                  </div>
                                  <Badge className="bg-emerald-500/10 text-emerald-600 border-emerald-500/20 text-[9.5px]">
                                    SPKL 1 Shift
                                  </Badge>
                                </div>
                              ))}
                            </div>
                          </div>
                        ) : (
                          <div className="flex items-center justify-between">
                            <span>
                              {selectedDetailLeave.substituteName}{' '}
                              {selectedDetailLeave.substituteNip && (
                                <span className="font-mono text-muted-foreground">({selectedDetailLeave.substituteNip})</span>
                              )}
                            </span>
                          </div>
                        )}
                        {['superadmin', 'admin', 'hrd', 'korlap', 'pimpinan', 'dirut'].includes(user?.role || '') && (
                          <div className="pt-1 flex justify-end">
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={resettingSubId === selectedDetailLeave.id}
                              onClick={() => handleResetSubstitute(selectedDetailLeave)}
                              className="h-6 px-2 text-[10px] font-bold text-amber-600 dark:text-amber-400 border-amber-500/30 hover:bg-amber-500/10 gap-1 rounded-md"
                            >
                              <RotateCcw className={`w-2.5 h-2.5 ${resettingSubId === selectedDetailLeave.id ? 'animate-spin' : ''}`} />
                              <span>Ganti / Reset Pengganti</span>
                            </Button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <span className="text-muted-foreground italic font-normal">
                        Belum ada karyawan pengganti yang ditugaskan. Korlap, Admin, atau K3 wajib menetapkan satu pengganti saat menyetujui permohonan.
                      </span>
                    )}
                  </div>
                </div>

                {/* Attachment */}
                <div className="p-3.5 bg-card border border-border rounded-xl space-y-2">
                  <span className="text-[10.5px] text-muted-foreground font-medium uppercase flex items-center gap-1">
                    <ImageIcon className="w-3.5 h-3.5 text-primary" />
                    Lampiran Bukti Dokumen / Foto:
                  </span>
                  {selectedDetailLeave.attachmentUrl ? (
                    <div className="flex items-center gap-3">
                      <img
                        src={selectedDetailLeave.attachmentUrl}
                        alt="Bukti"
                        className="w-16 h-16 rounded-lg object-cover border border-border shadow-xs cursor-pointer hover:opacity-90"
                        onClick={() => setPreviewAttachment(selectedDetailLeave.attachmentUrl!)}
                      />
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setPreviewAttachment(selectedDetailLeave.attachmentUrl!)}
                        className="h-8 text-xs gap-1.5 rounded-lg border-border"
                      >
                        <Eye className="w-3.5 h-3.5 text-primary" />
                        Perbesar Lampiran Foto
                      </Button>
                    </div>
                  ) : (
                    <p className="text-muted-foreground italic text-xs">Tidak ada lampiran foto.</p>
                  )}
                </div>

                {/* Status & Approver */}
                <div className="p-3.5 bg-card border border-border rounded-xl flex items-center justify-between">
                  <div>
                    <span className="text-[10.5px] text-muted-foreground font-medium uppercase block">Status Persetujuan:</span>
                    <div className="mt-1">{getStatusBadge(selectedDetailLeave.status)}</div>
                  </div>
                  {selectedDetailLeave.approvedByName && (
                    <div className="text-right">
                      <span className="text-[10.5px] text-muted-foreground font-medium uppercase block">Diproses Oleh:</span>
                      <p className="font-semibold text-foreground text-xs mt-0.5">{selectedDetailLeave.approvedByName}</p>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          <DialogFooter className="p-4 bg-muted/20 border-t border-border flex items-center justify-between gap-2">
            <Button variant="ghost" size="sm" onClick={() => setSelectedDetailLeave(null)} className="rounded-xl text-xs">
              Tutup
            </Button>
            {isSupervisorRole && (
              <Button
                size="sm"
                onClick={() => {
                  setSelectedDetailLeave(null);
                  navigate('/admin/approval?tab=leaves');
                }}
                className="bg-primary hover:bg-primary/90 text-primary-foreground rounded-xl text-xs gap-1.5 font-semibold"
              >
                <FileCheck2 className="w-3.5 h-3.5" />
                Buka di Pusat Persetujuan
                <ArrowRight className="w-3 h-3 ml-0.5" />
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Overtime Detail Modal */}
      <Dialog open={!!selectedDetailOt} onOpenChange={() => setSelectedDetailOt(null)}>
        <DialogContent className="max-w-xl rounded-2xl p-0 overflow-hidden">
          <DialogHeader className="p-5 pb-3 bg-muted/30 border-b border-border">
            <DialogTitle className="flex items-center gap-2 text-base font-bold text-foreground">
              <Coins className="w-5 h-5 text-primary" />
              Detail Surat Perintah Lembur (SPL)
            </DialogTitle>
            <DialogDescription className="text-xs">
              Rincian jam pelaksanaan lembur, estimasi upah kompensasi, dan tugas pekerjaan.
            </DialogDescription>
          </DialogHeader>

          {selectedDetailOt && (
            <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto text-xs">
              {/* Applicant Card */}
              <div className="p-3.5 bg-muted/40 border border-border rounded-xl flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-full bg-primary/10 text-primary flex items-center justify-center font-bold text-sm">
                    {selectedDetailOt.userName.slice(0, 2).toUpperCase()}
                  </div>
                  <div>
                    <p className="font-bold text-sm text-foreground">{selectedDetailOt.userName}</p>
                    <p className="text-[11px] text-muted-foreground font-mono">
                      NIP: {selectedDetailOt.userNip || '-'} • Divisi: {selectedDetailOt.divisionName || 'Operasional'}
                    </p>
                  </div>
                </div>
                {isSupervisorRole && viewScope === 'incoming' ? (
                  <div className="text-right">
                    <span className="text-xs font-bold text-primary font-mono block">
                      Rp {Number(selectedDetailOt.totalPay ?? selectedDetailOt.compensationAmount ?? 0).toLocaleString('id-ID')}
                    </span>
                    <span className="text-[10px] text-muted-foreground">Kompensasi Upah</span>
                  </div>
                ) : (
                  <div className="text-right">
                    <span className="text-xs font-bold text-primary font-mono block">
                      {selectedDetailOt.durationHours} Jam
                    </span>
                    <span className="text-[10px] text-muted-foreground">Durasi Lembur</span>
                  </div>
                )}
              </div>

              {/* Time & Duration */}
              <div className="grid grid-cols-2 gap-3">
                <div className="p-3 bg-card border border-border rounded-xl space-y-1">
                  <span className="text-[10.5px] text-muted-foreground font-medium uppercase">Tanggal Lembur</span>
                  <p className="font-bold text-foreground text-xs font-mono">{selectedDetailOt.date}</p>
                </div>
                <div className="p-3 bg-card border border-border rounded-xl space-y-1">
                  <span className="text-[10.5px] text-muted-foreground font-medium uppercase">Durasi Jam</span>
                  <p className="font-bold text-foreground text-xs">{selectedDetailOt.durationHours} Jam ({selectedDetailOt.startTime} - {selectedDetailOt.endTime} WITA)</p>
                </div>
              </div>

              {/* Task Description */}
              <div className="p-3.5 bg-card border border-border rounded-xl space-y-1.5">
                <span className="text-[10.5px] text-muted-foreground font-medium uppercase">Uraian Tugas Pekerjaan:</span>
                <p className="text-foreground leading-relaxed bg-muted/30 p-2.5 rounded-lg border border-border/50 text-xs">
                  "{selectedDetailOt.taskDescription || 'Tidak ada deskripsi pekerjaan.'}"
                </p>
              </div>

              {/* Status */}
              <div className="p-3.5 bg-card border border-border rounded-xl flex items-center justify-between">
                <div>
                  <span className="text-[10.5px] text-muted-foreground font-medium uppercase block">Status Verifikasi:</span>
                  <div className="mt-1">{getStatusBadge(selectedDetailOt.status)}</div>
                </div>
                <div>
                  <span className="text-[10.5px] text-muted-foreground font-medium uppercase block">Pencairan Dana:</span>
                  <span className="text-xs font-semibold text-foreground mt-0.5 block">
                    {selectedDetailOt.paymentStatus === 'paid' ? 'Sudah Ditransfer' : 'Belum Dicairkan'}
                  </span>
                </div>
              </div>
            </div>
          )}

          <DialogFooter className="p-4 bg-muted/20 border-t border-border flex items-center justify-between gap-2">
            <Button variant="ghost" size="sm" onClick={() => setSelectedDetailOt(null)} className="rounded-xl text-xs">
              Tutup
            </Button>
            {isSupervisorRole && (
              <Button
                size="sm"
                onClick={() => {
                  setSelectedDetailOt(null);
                  navigate('/admin/approval?tab=overtime');
                }}
                className="bg-primary hover:bg-primary/90 text-primary-foreground rounded-xl text-xs gap-1.5 font-semibold"
              >
                <FileCheck2 className="w-3.5 h-3.5" />
                Buka di Pusat Persetujuan
                <ArrowRight className="w-3 h-3 ml-0.5" />
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Superadmin Manual Modals */}
      <HrmManualLeaveModal
        open={manualLeaveModalOpen}
        onClose={() => setManualLeaveModalOpen(false)}
        onSuccess={() => loadData()}
      />
      <HrmManualLemburModal
        open={manualLemburModalOpen}
        onClose={() => setManualLemburModalOpen(false)}
        onSuccess={() => loadData()}
      />

      {/* Modal Form Rekap Cuti Bulanan & Update Lembur Nov (Sinkron Real-Time PWA) */}
      <HrmAnnualLeaveMatrixModal
        open={leaveMatrixModalOpen}
        onClose={() => setLeaveMatrixModalOpen(false)}
        initialGroup="rumahTangga"
        onDataChanged={() => loadData()}
      />
    </div>
  );
};
