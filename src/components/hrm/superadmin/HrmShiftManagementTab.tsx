import React, { useState, useEffect } from 'react';
import { hrmService } from '@/services/hrmService';
import { api } from '@/services/apiClient';
import { Shift, UserProfile, ShiftSwapRecord } from '@/types/hrm';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Label } from '@/components/ui/label';
import { toast } from 'sonner';
import {
  CalendarClock,
  Clock,
  Plus,
  Edit2,
  Users,
  ArrowRightLeft,
  CheckCircle2,
  XCircle,
  RefreshCw,
  Search,
  Building2,
  Trash2,
  Sparkles,
} from 'lucide-react';
import { TimePicker } from '@/components/ui/time-picker';
import { HrmDirectShiftSwapModal } from '@/components/hrm/HrmDirectShiftSwapModal';

export const HrmShiftManagementTab: React.FC = () => {
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [divisions, setDivisions] = useState<any[]>([]);
  const [shiftSwaps, setShiftSwaps] = useState<ShiftSwapRecord[]>([]);
  const [selectedDivision, setSelectedDivision] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [directSwapModalOpen, setDirectSwapModalOpen] = useState(false);

  // Shift Modal State
  const [shiftModalOpen, setShiftModalOpen] = useState(false);
  const [editingShift, setEditingShift] = useState<Shift | null>(null);
  const [shiftName, setShiftName] = useState('');
  const [startTime, setStartTime] = useState('07:30');
  const [endTime, setEndTime] = useState('16:30');
  const [lateTolerance, setLateTolerance] = useState(15);
  const [isDefault, setIsDefault] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Re-assign Employee Shift Modal State
  const [assignModalOpen, setAssignModalOpen] = useState(false);
  const [selectedUser, setSelectedUser] = useState<UserProfile | null>(null);
  const [targetShiftId, setTargetShiftId] = useState<string>('');

  const loadData = async () => {
    setIsLoading(true);
    const localShifts = hrmService.getShifts();
    const localUsers = hrmService.getUsers();
    const localDivisions = hrmService.getDivisions();
    setShifts(Array.isArray(localShifts) ? localShifts : []);
    setUsers(Array.isArray(localUsers) ? localUsers : []);
    setDivisions(Array.isArray(localDivisions) ? localDivisions : []);

    try {
      const [, swapsRes] = await Promise.all([
        hrmService.syncWithBackend(true).catch(() => null),
        hrmService.getShiftSwaps().catch(() => []),
      ]);
      const syncedShifts = hrmService.getShifts();
      const syncedUsers = hrmService.getUsers();
      const syncedDivisions = hrmService.getDivisions();
      setShifts(Array.isArray(syncedShifts) ? syncedShifts : []);
      setUsers(Array.isArray(syncedUsers) ? syncedUsers : []);
      setDivisions(Array.isArray(syncedDivisions) ? syncedDivisions : []);
      setShiftSwaps(Array.isArray(swapsRes) ? swapsRes : []);
    } catch (_) {
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadData();
    const handleSync = () => loadData();
    window.addEventListener('hrm_shifts_updated', handleSync);
    window.addEventListener('hrm_users_updated', handleSync);
    window.addEventListener('hrm_data_updated', handleSync);
    return () => {
      window.removeEventListener('hrm_shifts_updated', handleSync);
      window.removeEventListener('hrm_users_updated', handleSync);
      window.removeEventListener('hrm_data_updated', handleSync);
    };
  }, []);

  const handleOpenAddShift = () => {
    setEditingShift(null);
    setShiftName('');
    setStartTime('07:30');
    setEndTime('16:30');
    setLateTolerance(15);
    setIsDefault(false);
    setShiftModalOpen(true);
  };

  const handleOpenEditShift = (s: Shift) => {
    setEditingShift(s);
    setShiftName(s.name);
    setStartTime(s.startTime ? s.startTime.substring(0, 5) : '07:30');
    setEndTime(s.endTime ? s.endTime.substring(0, 5) : '16:30');
    setLateTolerance(s.lateToleranceMinutes || 15);
    setIsDefault(s.isDefault || false);
    setShiftModalOpen(true);
  };

  const ensureSeconds = (timeStr: string, fallback = '07:30:00') => {
    if (!timeStr) return fallback;
    const clean = timeStr.trim();
    const parts = clean.split(':');
    const h = parts[0] || '07';
    const m = parts[1] || '30';
    const s = parts[2] || '00';
    return `${h.padStart(2, '0')}:${m.padStart(2, '0')}:${s.padStart(2, '0')}`;
  };

  const handleSaveShift = async () => {
    if (!shiftName.trim()) {
      toast.error('Nama shift wajib diisi');
      return;
    }
    if (!startTime || !endTime) {
      toast.error('Jam mulai dan jam selesai wajib diisi');
      return;
    }
    setIsSubmitting(true);
    try {
      const cleanStart = ensureSeconds(startTime, '07:30:00');
      const cleanEnd = ensureSeconds(endTime, '16:30:00');

      if (editingShift) {
        await hrmService.updateShift(editingShift.id, {
          name: shiftName.trim(),
          startTime: cleanStart,
          endTime: cleanEnd,
          lateToleranceMinutes: Number(lateTolerance) || 15,
          isDefault,
        });
        toast.success('Pola shift berhasil diperbarui.');
      } else {
        await hrmService.addShift({
          name: shiftName.trim(),
          startTime: cleanStart,
          endTime: cleanEnd,
          lateToleranceMinutes: Number(lateTolerance) || 15,
          isDefault,
        });
        toast.success('Shift baru berhasil ditambahkan.');
      }
      setShiftModalOpen(false);
      await loadData();
    } catch (err: any) {
      toast.error(err?.message || 'Gagal menyimpan master shift');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteShift = async (s: Shift) => {
    const assignedEmps = users.filter((u) => u.shiftId === s.id);
    if (assignedEmps.length > 0) {
      toast.error(`Tidak dapat menghapus shift "${s.name}" karena masih ditugaskan ke ${assignedEmps.length} karyawan.`);
      return;
    }
    if (!window.confirm(`Apakah Anda yakin ingin menghapus master shift "${s.name}"?`)) return;

    setIsSubmitting(true);
    try {
      await hrmService.deleteShift(s.id);
      toast.success(`Shift "${s.name}" berhasil dihapus.`);
      await loadData();
    } catch (err: any) {
      toast.error(err?.message || 'Gagal menghapus shift');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleOpenAssign = (u: UserProfile) => {
    setSelectedUser(u);
    const validShift = shifts.find((s) => s.id === u.shiftId);
    const defaultShift = shifts.find((s) => s.isDefault);
    const fallbackId = validShift ? validShift.id : (defaultShift ? defaultShift.id : (shifts[0] ? shifts[0].id : ''));
    setTargetShiftId(fallbackId);
    setAssignModalOpen(true);
  };

  const handleSaveUserShift = async () => {
    if (!selectedUser || !targetShiftId) {
      toast.error('Silakan pilih shift yang valid');
      return;
    }
    setIsSubmitting(true);
    try {
      const targetShift = shifts.find((s) => s.id === targetShiftId);
      const shiftName = targetShift ? targetShift.name : '';

      // 1. Simpan langsung ke endpoint REST API PostgreSQL
      await api.put(`/users/${selectedUser.id}`, {
        shiftId: targetShiftId,
        shiftName: shiftName,
      });

      // 2. Perbarui state lokal & sinkronisasi paksa
      hrmService.updateUser(selectedUser.id, {
        shiftId: targetShiftId,
        shiftName: shiftName,
      });
      await hrmService.syncWithBackend(true).catch(() => null);

      toast.success(`Jadwal shift untuk ${selectedUser.fullName || selectedUser.name} berhasil diperbarui di database & PWA.`);
      setAssignModalOpen(false);
      await loadData();
    } catch (err: any) {
      console.error('[AssignShift Error]', err);
      toast.error('Gagal memperbarui shift: ' + (err.message || 'Koneksi database terganggu'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleApproveSwap = async (swapId: string, isApprove: boolean) => {
    try {
      const res = await hrmService.approveShiftSwap(swapId, 'Super Administrator', isApprove);
      if (res.success) {
        toast.success(`Permohonan tukar shift berhasil ${isApprove ? 'disetujui' : 'ditolak'}.`);
        loadData();
      } else {
        toast.error(res.error || 'Gagal memproses permohonan tukar shift');
      }
    } catch (err: any) {
      toast.error('Terjadi kesalahan sistem');
    }
  };

  const filteredUsers = users.filter((u) => {
    const uName = u.fullName || u.name || '';
    const uNip = u.nip || '';
    const uDiv = u.divisionName || u.division || '';

    const matchesSearch =
      uName.toLowerCase().includes(searchQuery.toLowerCase()) ||
      uNip.toLowerCase().includes(searchQuery.toLowerCase());

    const matchesDivision =
      selectedDivision === 'all' || uDiv.toLowerCase() === selectedDivision.toLowerCase();

    return matchesSearch && matchesDivision;
  });

  return (
    <div className="space-y-6">
      {/* Master Shifts Cards */}
      <Card className="border-border bg-card shadow-xs">
        <CardHeader className="pb-3 border-b border-border">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <CardTitle className="text-base font-bold text-foreground flex items-center gap-2">
                <CalendarClock className="w-4 h-4 text-primary" />
                Master Jam Kerja & Konfigurasi Shift
              </CardTitle>
              <CardDescription className="text-xs">
                Atur pola jam kerja operasional, batas toleransi keterlambatan, dan rotasi jadwal 24/7.
              </CardDescription>
            </div>

            <Button
              size="sm"
              onClick={handleOpenAddShift}
              className="h-8 text-xs rounded-xl bg-primary text-primary-foreground font-semibold gap-1.5 shadow-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              Tambah Shift Baru
            </Button>
          </div>
        </CardHeader>

        <CardContent className="pt-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
            {shifts.map((s) => (
              <div
                key={s.id}
                className="p-3.5 rounded-xl border border-border bg-muted/20 hover:bg-muted/40 transition-colors flex flex-col justify-between space-y-3"
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <p className="font-semibold text-xs text-foreground truncate">{s.name}</p>
                    {s.isDefault && (
                      <Badge className="bg-primary/10 text-primary border-primary/20 text-[10px] h-5">
                        Default
                      </Badge>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-xs font-mono font-bold text-primary">
                    <Clock className="w-3.5 h-3.5" />
                    <span>{s.startTime?.substring(0, 5)} - {s.endTime?.substring(0, 5)} WITA</span>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Toleransi Terlambat: <span className="font-semibold text-foreground">{s.lateToleranceMinutes || 15} Menit</span>
                  </p>
                </div>

                <div className="pt-2 border-t border-border flex items-center justify-between gap-1.5">
                  <div>
                    {!s.isDefault && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => handleDeleteShift(s)}
                        className="h-7 text-[11px] text-destructive hover:bg-destructive/10 rounded-lg px-2 gap-1"
                        title="Hapus Shift"
                      >
                        <Trash2 className="w-3 h-3" />
                        Hapus
                      </Button>
                    )}
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => handleOpenEditShift(s)}
                    className="h-7 text-[11px] rounded-lg gap-1"
                  >
                    <Edit2 className="w-3 h-3 text-primary" />
                    Edit Shift
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Employee Shift Assignment Table */}
      <Card className="border-border bg-card shadow-xs">
        <CardHeader className="pb-3 border-b border-border">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <CardTitle className="text-base font-bold text-foreground flex items-center gap-2">
                <Users className="w-4 h-4 text-primary" />
                Penugasan Shift per Karyawan & Divisi
              </CardTitle>
              <CardDescription className="text-xs">
                Tentukan shift kerja aktif untuk masing-masing karyawan yang tersinkronisasi otomatis ke aplikasi PWA.
              </CardDescription>
            </div>

            <Button
              variant="outline"
              size="sm"
              onClick={loadData}
              disabled={isLoading}
              className="h-8 text-xs rounded-xl gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              Muat Ulang
            </Button>
          </div>
        </CardHeader>

        <CardContent className="pt-4 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="relative">
              <Search className="w-4 h-4 absolute left-3 top-2.5 text-muted-foreground" />
              <Input
                placeholder="Cari nama atau NIP..."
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
          </div>

          <div className="border border-border rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-foreground">
                <thead className="bg-muted/40 border-b border-border uppercase text-[11px] text-muted-foreground font-semibold">
                  <tr>
                    <th className="py-3 px-4">Karyawan</th>
                    <th className="py-3 px-4">Divisi</th>
                    <th className="py-3 px-4">Jabatan</th>
                    <th className="py-3 px-4">Shift Aktif Database</th>
                    <th className="py-3 px-4 text-center">Jam Operasional</th>
                    <th className="py-3 px-4 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {filteredUsers.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-muted-foreground">
                        Tidak ada data karyawan ditemukan.
                      </td>
                    </tr>
                  ) : (
                    filteredUsers.map((u) => {
                      const userShift = u.shiftId ? shifts.find((s) => s.id === u.shiftId) : null;
                      const hasShift = Boolean(u.shiftId && (userShift || u.shiftName));
                      return (
                        <tr key={u.id} className="hover:bg-muted/30 transition-colors">
                          <td className="py-3 px-4">
                            <div>
                              <p className="font-semibold text-foreground">{u.fullName || u.name}</p>
                              <p className="text-[10px] text-muted-foreground font-mono">{u.nip || '-'}</p>
                            </div>
                          </td>
                          <td className="py-3 px-4 text-muted-foreground whitespace-nowrap">
                            {u.divisionName || u.division || '-'}
                          </td>
                          <td className="py-3 px-4 text-muted-foreground whitespace-nowrap">
                            {u.jobTitle || u.roleName || '-'}
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap">
                            {hasShift ? (
                              <Badge variant="outline" className="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20 text-[11px] font-semibold">
                                {u.shiftName || userShift?.name}
                              </Badge>
                            ) : (
                              <Badge variant="outline" className="bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20 text-[11px] font-medium">
                                Belum Ditentukan
                              </Badge>
                            )}
                          </td>
                          <td className="py-3 px-4 text-center font-mono font-medium whitespace-nowrap">
                            {hasShift && userShift?.startTime && userShift?.endTime ? (
                              <span className="text-foreground">{userShift.startTime.substring(0, 5)} - {userShift.endTime.substring(0, 5)} WITA</span>
                            ) : (
                              <span className="text-muted-foreground text-[11px] italic">Belum Diatur</span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleOpenAssign(u)}
                              className={`h-7 text-[11px] rounded-lg gap-1 ${!hasShift ? 'border-primary text-primary hover:bg-primary/10 font-semibold' : ''}`}
                            >
                              <CalendarClock className="w-3 h-3 text-primary" />
                              {hasShift ? 'Ubah Shift' : 'Tetapkan Shift'}
                            </Button>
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

      {/* Shift Swap Requests Table & Execution Hub */}
      <Card className="border-border bg-card shadow-xs">
        <CardHeader className="pb-3 border-b border-border flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <CardTitle className="text-base font-bold text-foreground flex items-center gap-2">
              <ArrowRightLeft className="w-4 h-4 text-emerald-600" />
              Tukar Shift Lapangan &amp; Pengganti Pos
            </CardTitle>
            <CardDescription className="text-xs">
              Otoritas khusus Korlap &amp; Superadmin untuk penyesuaian rotasi shift tanpa mengacaukan rekapitulasi data.
            </CardDescription>
          </div>
          <Button
            size="sm"
            onClick={() => setDirectSwapModalOpen(true)}
            className="h-8 text-xs rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold gap-1.5 shadow-xs"
          >
            <ArrowRightLeft className="w-3.5 h-3.5" />
            Tukar Shift Cepat Lapangan
          </Button>
        </CardHeader>

        <CardContent className="pt-4">
          {shiftSwaps.length === 0 ? (
            <div className="p-6 text-center space-y-2 border border-dashed border-border rounded-xl">
              <ArrowRightLeft className="w-8 h-8 text-muted-foreground mx-auto opacity-50" />
              <p className="text-xs font-semibold text-foreground">Belum ada riwayat pertukaran shift aktif</p>
              <p className="text-[11px] text-muted-foreground">
                Gunakan tombol &quot;Tukar Shift Cepat Lapangan&quot; di atas untuk melakukan pertukaran jadwal antar-karyawan resmi arahan Korlap.
              </p>
            </div>
          ) : (
            <div className="border border-border rounded-xl overflow-hidden">
              <table className="w-full text-left text-xs text-foreground">
                <thead className="bg-muted/40 border-b border-border uppercase text-[11px] text-muted-foreground font-semibold">
                  <tr>
                    <th className="py-3 px-4">Pengaju (Karyawan A)</th>
                    <th className="py-3 px-4">Pengganti (Karyawan B)</th>
                    <th className="py-3 px-4 text-center">Tanggal Tukar</th>
                    <th className="py-3 px-4">Alasan</th>
                    <th className="py-3 px-4 text-center">Status</th>
                    <th className="py-3 px-4 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {shiftSwaps.map((sw) => (
                    <tr key={sw.id} className="hover:bg-muted/30 transition-colors">
                      <td className="py-3 px-4 font-semibold text-foreground">
                        {sw.requester_name || 'Karyawan A'}
                      </td>
                      <td className="py-3 px-4 font-semibold text-foreground">
                        {sw.substitute_name || 'Karyawan B'}
                      </td>
                      <td className="py-3 px-4 text-center font-mono">
                        {sw.swap_date}
                      </td>
                      <td className="py-3 px-4 text-muted-foreground truncate max-w-xs">
                        {sw.reason}
                      </td>
                      <td className="py-3 px-4 text-center">
                        <Badge variant="outline" className="text-[11px] capitalize">
                          {sw.status}
                        </Badge>
                      </td>
                      <td className="py-3 px-4 text-right">
                        {sw.status === 'pending' || sw.status === 'pending_danru' ? (
                          <div className="flex items-center justify-end gap-1.5">
                            <Button
                              size="sm"
                              onClick={() => handleApproveSwap(sw.id, true)}
                              className="h-7 text-[11px] rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold px-2"
                            >
                              Setujui
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleApproveSwap(sw.id, false)}
                              className="h-7 text-[11px] rounded-lg border-rose-300 text-rose-600 hover:bg-rose-50 px-2"
                            >
                              Tolak
                            </Button>
                          </div>
                        ) : (
                          <span className="text-[11px] text-muted-foreground">Telah Diproses</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Modal Add/Edit Master Shift */}
      <Dialog open={shiftModalOpen} onOpenChange={setShiftModalOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base font-bold flex items-center gap-2">
              <CalendarClock className="w-4 h-4 text-primary" />
              {editingShift ? 'Edit Konfigurasi Shift' : 'Tambah Master Shift Baru'}
            </DialogTitle>
            <DialogDescription className="text-xs">
              Konfigurasi jam masuk, jam kepulangan, dan batas toleransi absensi.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2 text-xs">
            {/* Quick Shift Templates */}
            <div className="space-y-1.5 p-2.5 rounded-xl bg-muted/40 border border-border/60">
              <Label className="text-[11px] text-muted-foreground flex items-center gap-1.5 font-medium">
                <Sparkles className="w-3.5 h-3.5 text-primary" />
                Template Pola Jam Operasional:
              </Label>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {[
                  { name: 'Shift I (Pagi)', start: '07:30', end: '15:30' },
                  { name: 'Shift II (Siang)', start: '15:30', end: '22:30' },
                  { name: 'Shift III (Malam)', start: '22:30', end: '07:30' },
                  { name: 'Day Shift (Reguler)', start: '07:30', end: '16:30' },
                ].map((preset) => (
                  <button
                    key={preset.name}
                    type="button"
                    onClick={() => {
                      if (!shiftName.trim() || shiftName.startsWith('Shift') || shiftName.startsWith('Day')) {
                        setShiftName(`${preset.name} (${preset.start} - ${preset.end} WITA)`);
                      }
                      setStartTime(preset.start);
                      setEndTime(preset.end);
                    }}
                    className="px-2 py-1 text-[11px] font-mono rounded-lg border border-border bg-card hover:bg-primary/10 hover:border-primary/40 text-foreground transition-all cursor-pointer"
                  >
                    {preset.name}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs font-semibold">Nama Shift <span className="text-destructive">*</span></Label>
              <Input
                placeholder="Contoh: Shift IV (Pola Khusus Lapangan)"
                value={shiftName}
                onChange={(e) => setShiftName(e.target.value)}
                className="h-9 text-xs rounded-xl"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-primary" />
                  Jam Masuk (WITA)
                </Label>
                <Input
                  type="time"
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  className="h-9 text-xs rounded-xl font-mono px-3"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-primary" />
                  Jam Pulang (WITA)
                </Label>
                <Input
                  type="time"
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                  className="h-9 text-xs rounded-xl font-mono px-3"
                  required
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs font-semibold">Batas Toleransi Terlambat (Menit)</Label>
              <Input
                type="number"
                min="0"
                max="1440"
                value={lateTolerance}
                onChange={(e) => setLateTolerance(Number(e.target.value))}
                className="h-9 text-xs rounded-xl font-mono"
              />
              <p className="text-[10px] text-muted-foreground">Karyawan absen lewat dari menit ini akan tercatat Terlambat.</p>
            </div>

            <div className="flex items-center space-x-2 pt-2 border-t border-border/60">
              <input
                type="checkbox"
                id="isDefaultShiftCheckbox"
                checked={isDefault}
                onChange={(e) => setIsDefault(e.target.checked)}
                className="rounded border-border text-primary focus:ring-primary w-4 h-4 cursor-pointer"
              />
              <Label htmlFor="isDefaultShiftCheckbox" className="text-xs font-medium cursor-pointer">
                Jadikan Shift Utama / Default untuk Karyawan Baru
              </Label>
            </div>
          </div>

          <DialogFooter className="gap-2">
            <Button variant="outline" size="sm" onClick={() => setShiftModalOpen(false)} className="rounded-xl">
              Batal
            </Button>
            <Button
              size="sm"
              onClick={handleSaveShift}
              disabled={isSubmitting}
              className="rounded-xl bg-primary text-primary-foreground font-semibold"
            >
              {isSubmitting ? 'Menyimpan...' : 'Simpan Shift'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Modal Ubah Shift Karyawan */}
      <Dialog open={assignModalOpen} onOpenChange={setAssignModalOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base font-bold flex items-center gap-2">
              <CalendarClock className="w-4 h-4 text-primary" />
              Perbarui Penugasan Shift Karyawan
            </DialogTitle>
            <DialogDescription className="text-xs">
              Pilih shift baru untuk karyawan. Jadwal baru akan langsung tampil di dashboard PWA karyawan.
            </DialogDescription>
          </DialogHeader>

          {selectedUser && (
            <div className="space-y-4 py-2 text-xs">
              <div className="p-3 bg-muted/40 rounded-xl border border-border">
                <p className="font-semibold text-foreground">{selectedUser.fullName || selectedUser.name}</p>
                <p className="text-muted-foreground font-mono text-[11px]">NIP: {selectedUser.nip || '-'} • Divisi: {selectedUser.divisionName || selectedUser.division || '-'}</p>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-semibold">Pilih Shift Baru</Label>
                <Select value={targetShiftId} onValueChange={setTargetShiftId}>
                  <SelectTrigger className="h-9 text-xs rounded-xl">
                    <SelectValue placeholder="Pilih shift..." />
                  </SelectTrigger>
                  <SelectContent>
                    {shifts.map((s) => {
                      const timeStr = `${s.startTime?.substring(0, 5)} - ${s.endTime?.substring(0, 5)} WITA`;
                      const label = s.name.includes(s.startTime?.substring(0, 5) || '')
                        ? s.name
                        : `${s.name} (${timeStr})`;
                      return (
                        <SelectItem key={s.id} value={s.id}>
                          {label}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}

          <DialogFooter className="gap-2">
            <Button variant="outline" size="sm" onClick={() => setAssignModalOpen(false)} className="rounded-xl">
              Batal
            </Button>
            <Button
              size="sm"
              onClick={handleSaveUserShift}
              disabled={isSubmitting}
              className="rounded-xl bg-primary text-primary-foreground font-semibold"
            >
              {isSubmitting ? 'Menyimpan...' : 'Terapkan Shift'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── MODAL TUKAR SHIFT LAPANGAN CEPAT (KORLAP & SUPERADMIN) ─── */}
      <HrmDirectShiftSwapModal
        open={directSwapModalOpen}
        onClose={() => setDirectSwapModalOpen(false)}
        onSuccess={() => {
          loadData();
          toast.success('Roster jadwal dan tukar shift berhasil diperbarui.');
        }}
      />
    </div>
  );
};
