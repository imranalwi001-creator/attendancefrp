import React, { useState, useEffect, useMemo } from 'react';
import { LeaveRequest } from '@/types/hrm';
import { api } from '@/services/apiClient';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { toast } from 'sonner';
import { Pencil } from 'lucide-react';

interface HrmEditCutiModalProps {
  open: boolean;
  onClose: () => void;
  leave: LeaveRequest | null;
  editedBy?: string;
  onSuccess: () => void;
}

export const HrmEditCutiModal: React.FC<HrmEditCutiModalProps> = ({
  open,
  onClose,
  leave,
  editedBy = 'Superadmin',
  onSuccess,
}) => {
  const [leaveType, setLeaveType] = useState<string>('cuti_tahunan');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [reason, setReason] = useState<string>('');
  const [status, setStatus] = useState<'pending' | 'approved' | 'rejected'>('pending');
  const [approvalNotes, setApprovalNotes] = useState<string>('');
  const [isSaving, setIsSaving] = useState<boolean>(false);

  useEffect(() => {
    if (leave && open) {
      setLeaveType(leave.leaveType || 'cuti_tahunan');
      setStartDate(String(leave.startDate || '').slice(0, 10));
      setEndDate(String(leave.endDate || leave.startDate || '').slice(0, 10));
      setReason(leave.reason || '');
      const st = String(leave.status || 'pending').toLowerCase();
      setStatus((['pending', 'approved', 'rejected'].includes(st) ? st : 'pending') as 'pending' | 'approved' | 'rejected');
      setApprovalNotes((leave as any).approvalNotes || '');
    }
  }, [leave, open]);

  const computedDays = useMemo(() => {
    if (!startDate || !endDate || endDate < startDate) return 1;
    const s = new Date(`${startDate}T00:00:00Z`).getTime();
    const e = new Date(`${endDate}T00:00:00Z`).getTime();
    if (Number.isNaN(s) || Number.isNaN(e)) return 1;
    return Math.max(1, Math.round((e - s) / 86400000) + 1);
  }, [startDate, endDate]);

  const handleSave = async () => {
    if (!leave) return;
    if (!startDate || !endDate) {
      toast.error('Tanggal mulai dan selesai wajib diisi');
      return;
    }
    if (endDate < startDate) {
      toast.error('Tanggal selesai tidak boleh lebih awal dari tanggal mulai');
      return;
    }
    if (!reason.trim()) {
      toast.error('Alasan / keterangan cuti wajib diisi');
      return;
    }

    setIsSaving(true);
    try {
      const res: any = await api.put(`/leaves/${leave.id}`, {
        leaveType,
        startDate,
        endDate,
        totalDays: computedDays,
        reason: reason.trim(),
        status,
        approvalNotes: approvalNotes.trim(),
        editedBy,
      });

      if (res?.success) {
        toast.success(res.message || 'Pengajuan cuti berhasil diperbarui!');
        window.dispatchEvent(new Event('hrm_leaves_updated'));
        window.dispatchEvent(new Event('hrm_attendance_updated'));
        window.dispatchEvent(new Event('hrm_data_updated'));
        onSuccess();
        onClose();
      } else {
        toast.error(res?.error || 'Gagal menyimpan perubahan cuti');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Gagal menghubungi server');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-md rounded-2xl">
        <DialogHeader>
          <DialogTitle className="text-base font-bold flex items-center gap-2">
            <Pencil className="w-4 h-4 text-sky-600" />
            Edit Pengajuan Cuti / Izin (Superadmin)
          </DialogTitle>
          <DialogDescription className="text-xs">
            Superadmin dapat mengedit pengajuan sebelum maupun setelah disetujui. Perubahan akan otomatis menyinkronkan kuota cuti & presensi di database.
          </DialogDescription>
        </DialogHeader>

        {leave && (
          <div className="space-y-3.5 py-1 text-xs">
            <div className="p-2.5 rounded-xl bg-muted/50 border border-border flex items-center justify-between">
              <div>
                <p className="font-bold text-foreground">{leave.userName}</p>
                <p className="text-[10.5px] font-mono text-muted-foreground">
                  {leave.userNip} • {leave.divisionName || '-'}
                </p>
              </div>
              <Badge variant="outline" className="font-mono text-[10px] font-bold">
                {computedDays} Hari
              </Badge>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-muted-foreground">Jenis Cuti / Izin</label>
                <Select value={leaveType} onValueChange={setLeaveType}>
                  <SelectTrigger className="h-9 text-xs rounded-xl">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="cuti_tahunan">Cuti Tahunan</SelectItem>
                    <SelectItem value="annual_leave">Annual Leave</SelectItem>
                    <SelectItem value="sakit">Sakit (Surat Dokter)</SelectItem>
                    <SelectItem value="izin_pribadi">Izin Pribadi</SelectItem>
                    <SelectItem value="emergency_leave">Izin / Cuti Darurat</SelectItem>
                    <SelectItem value="dinas_luar">Dinas Luar</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-muted-foreground">Status Pengajuan</label>
                <Select value={status} onValueChange={(v) => setStatus(v as 'pending' | 'approved' | 'rejected')}>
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
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="h-9 text-xs rounded-xl font-mono"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-muted-foreground">Tanggal Selesai</label>
                <Input
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="h-9 text-xs rounded-xl font-mono"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-muted-foreground">Alasan / Keterangan</label>
              <Input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Alasan cuti/izin..."
                className="h-9 text-xs rounded-xl"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-muted-foreground">Catatan Superadmin (Opsional)</label>
              <Input
                value={approvalNotes}
                onChange={(e) => setApprovalNotes(e.target.value)}
                placeholder="Catatan revisi atau persetujuan..."
                className="h-9 text-xs rounded-xl"
              />
            </div>
          </div>
        )}

        <DialogFooter className="gap-2 pt-2">
          <Button variant="outline" size="sm" onClick={onClose} className="rounded-xl text-xs">
            Batal
          </Button>
          <Button
            size="sm"
            onClick={handleSave}
            disabled={isSaving}
            className="rounded-xl text-xs font-bold bg-sky-600 hover:bg-sky-700 text-white"
          >
            {isSaving ? 'Menyimpan...' : 'Simpan Perubahan'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
