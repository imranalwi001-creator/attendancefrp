import React, { useState, useRef } from 'react';
import { UserProfile } from '@/types/hrm';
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
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import {
  Upload,
  FileSpreadsheet,
  Download,
  AlertTriangle,
  CheckCircle2,
  ShieldAlert,
  RotateCw,
  Trash2,
  Users,
  Clock,
  CalendarCheck2,
  Wallet,
} from 'lucide-react';
import { api } from '@/services/apiClient';
import { toast } from 'sonner';
import {
  parseSplMatrixExcelFile,
  downloadSplMatrixTemplateExcel,
  SplMatrixParseResult,
} from '@/utils/splMatrixExcelParser';

export interface HrmSplMatrixImportModalProps {
  open: boolean;
  onClose: () => void;
  selectedMonth: string;
  selectedGroup: 'SHIPMENT' | 'RUMAH TANGGA' | 'ALL';
  allEmployees: UserProfile[];
  groupEmployees: UserProfile[];
  orgMeta: { dept: string; unit: string; seksi: string };
  onImported?: () => void;
}

const formatRupiah = (n: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(Math.round(n || 0));

export const HrmSplMatrixImportModal: React.FC<HrmSplMatrixImportModalProps> = ({
  open,
  onClose,
  selectedMonth,
  selectedGroup,
  allEmployees,
  groupEmployees,
  orgMeta,
  onImported,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isParsing, setIsParsing] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [parseResult, setParseResult] = useState<SplMatrixParseResult | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);

  // Import Mode Options
  const [importAttendance, setImportAttendance] = useState(true);
  const [importOvertime, setImportOvertime] = useState(true);
  const [replaceMonthOvertimes, setReplaceMonthOvertimes] = useState(false);

  const monthLabel = React.useMemo(() => {
    const [y, m] = selectedMonth.split('-').map(Number);
    return new Date(y || 2026, (m || 1) - 1, 1)
      .toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })
      .toUpperCase();
  }, [selectedMonth]);

  const budgetCap =
    selectedGroup === 'RUMAH TANGGA'
      ? 4000000
      : selectedGroup === 'SHIPMENT'
      ? 72000000
      : 76000000;

  const resetState = () => {
    setParseResult(null);
    setParseError(null);
    setReplaceMonthOvertimes(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleClose = () => {
    if (isSubmitting) return;
    resetState();
    if (typeof onClose === 'function') onClose();
  };

  const processFile = async (file: File) => {
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.xlsx') && !lower.endsWith('.xls')) {
      setParseError('Format file tidak didukung. Gunakan file Excel (.xlsx atau .xls).');
      return;
    }

    try {
      setIsParsing(true);
      setParseError(null);
      const result = await parseSplMatrixExcelFile(file, selectedMonth, allEmployees);
      setParseResult(result);
      if (result.totals.attendanceCells === 0 && result.totals.overtimeCells === 0) {
        setParseError(
          'File berhasil dibaca, namun tidak ditemukan data presensi maupun jam lembur yang terisi untuk karyawan terdaftar.'
        );
      }
    } catch (err: any) {
      setParseResult(null);
      setParseError(err?.message || 'Gagal membaca file Excel.');
    } finally {
      setIsParsing(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (f) processFile(f);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const f = e.dataTransfer.files?.[0];
    if (f) processFile(f);
  };

  const handleDownloadTemplate = () => {
    downloadSplMatrixTemplateExcel({
      employees: groupEmployees,
      selectedGroup,
      selectedMonth,
      orgMeta,
    });
    toast.success(`Template Excel SPL (${selectedGroup} • ${monthLabel}) berhasil diunduh.`);
  };

  const handleConfirmImport = async () => {
    if (!parseResult) return;
    const willSendAtt = importAttendance && parseResult.attendances.length > 0;
    const willSendOt = importOvertime && parseResult.overtimes.length > 0;

    if (!willSendAtt && !willSendOt) {
      toast.error('Pilih minimal satu jenis data (Presensi atau Lembur) yang memiliki isi untuk diimpor.');
      return;
    }

    if (replaceMonthOvertimes && willSendOt) {
      const confirmed = window.confirm(
        `Mode Ganti Penuh aktif! Seluruh catatan lembur bulan ${monthLabel} milik ${parseResult.totals.matchedEmployees} karyawan yang tercantum di file Excel akan dihapus lalu diganti dengan data baru. Lanjutkan?`
      );
      if (!confirmed) return;
    }

    try {
      setIsSubmitting(true);
      const payload = {
        month: selectedMonth,
        importAttendance: willSendAtt,
        importOvertime: willSendOt,
        replaceMonthOvertimes: willSendOt && replaceMonthOvertimes,
        attendances: willSendAtt
          ? parseResult.attendances.map((a) => ({
              userId: a.userId,
              attendanceDate: a.attendanceDate,
              status: a.status,
            }))
          : [],
        overtimes: willSendOt
          ? parseResult.overtimes.map((o) => ({
              userId: o.userId,
              date: o.date,
              rowKey: o.rowKey,
              rateMultiplier: o.rateMultiplier,
              durationHours: o.durationHours,
              isWeekendHoliday: o.isWeekendHoliday,
              taskDescription: o.taskDescription,
            }))
          : [],
      };

      const res: any = await api.post('/spl-matrix/import', payload);
      if (res?.success) {
        const d = res.data || {};
        toast.success(
          res.message ||
            `Impor selesai: ${(d.insertedAttendances || 0) + (d.updatedAttendances || 0)} presensi & ${(d.insertedOvertimes || 0) + (d.updatedOvertimes || 0)} lembur tersimpan.`
        );
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('hrm_overtime_updated'));
          window.dispatchEvent(new CustomEvent('hrm_attendance_updated'));
          window.dispatchEvent(new CustomEvent('hrm_data_updated'));
        }
        resetState();
        if (typeof onImported === 'function') onImported();
        if (typeof onClose === 'function') onClose();
      } else {
        toast.error(res?.error || 'Gagal mengimpor data ke database.');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Terjadi kesalahan saat mengimpor data SPL.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const canSubmit =
    Boolean(parseResult) &&
    !isSubmitting &&
    ((importAttendance && (parseResult?.attendances.length || 0) > 0) ||
      (importOvertime && (parseResult?.overtimes.length || 0) > 0));

  const overBudget = (parseResult?.totals.totalEstimatedPay || 0) > budgetCap;

  return (
    <Dialog open={open} onOpenChange={(o) => !o && handleClose()}>
      <DialogContent className="max-w-4xl max-h-[92vh] overflow-y-auto rounded-2xl border border-border">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base font-black">
            <FileSpreadsheet className="w-5 h-5 text-indigo-600" />
            Impor Data Rekap SPL Multiplier Matrix (.xlsx)
          </DialogTitle>
          <DialogDescription className="text-xs">
            Unggah file Excel hasil <strong>Ekspor Excel (.xlsx)</strong> atau <strong>Template Resmi SPL</strong> untuk periode{' '}
            <strong className="text-foreground">{monthLabel}</strong>. Data akan divalidasi terlebih dahulu sebelum disimpan secara transaksional ke PostgreSQL.
          </DialogDescription>
        </DialogHeader>

        {/* Action Bar: Template Download & Upload Dropzone */}
        <div className="space-y-4 py-1">
          <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-muted/50 border border-border">
            <div className="text-xs text-muted-foreground">
              Belum punya format Excel siap isi untuk grup{' '}
              <strong className="text-foreground">{selectedGroup}</strong> ({groupEmployees.length} personil)?
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleDownloadTemplate}
              className="h-8 text-xs gap-1.5 rounded-lg font-semibold border-emerald-500/40 text-emerald-700 hover:bg-emerald-50"
            >
              <Download size={13} /> Unduh Template Excel (.xlsx)
            </Button>
          </div>

          {/* Dropzone */}
          {!parseResult ? (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              className={`border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-all ${
                isDragging
                  ? 'border-indigo-500 bg-indigo-500/10'
                  : 'border-border hover:border-indigo-400 hover:bg-muted/30'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.xls"
                onChange={handleFileChange}
                className="hidden"
              />
              <div className="flex flex-col items-center gap-2">
                <div className="p-3 rounded-full bg-indigo-500/10 text-indigo-600">
                  {isParsing ? <RotateCw className="w-6 h-6 animate-spin" /> : <Upload className="w-6 h-6" />}
                </div>
                <div className="text-sm font-bold text-foreground">
                  {isParsing ? 'Membaca & Memvalidasi File Excel...' : 'Klik untuk memilih file Excel atau tarik file ke sini'}
                </div>
                <p className="text-xs text-muted-foreground max-w-md">
                  Mendukung file <code>.xlsx</code> / <code>.xls</code> dengan struktur 7 baris per karyawan (Absen, 1.5x, 2x Kerja, 2x Libur/Relief, 3x, 4x, Total), termasuk sel gabungan (merged cells).
                </p>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between p-3 rounded-xl bg-indigo-500/5 border border-indigo-500/20">
              <div className="flex items-center gap-2.5">
                <FileSpreadsheet className="w-5 h-5 text-indigo-600 shrink-0" />
                <div>
                  <div className="text-xs font-bold text-foreground">{parseResult.fileName}</div>
                  <div className="text-[11px] text-muted-foreground">
                    Sheet: <strong>{parseResult.sheetName}</strong> • Periode Target: <strong>{monthLabel}</strong>
                    {parseResult.detectedPeriodText ? ` • Header File: ${parseResult.detectedPeriodText}` : ''}
                  </div>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={resetState}
                disabled={isSubmitting}
                className="h-8 text-xs gap-1 text-rose-600 hover:text-rose-700 hover:bg-rose-50"
              >
                <Trash2 size={13} /> Ganti File
              </Button>
            </div>
          )}

          {/* Parse Error */}
          {parseError && (
            <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{parseError}</span>
            </div>
          )}

          {/* Import Options */}
          <div className="p-3.5 rounded-xl border border-border bg-card space-y-3">
            <div className="text-xs font-bold text-foreground">Pengaturan Impor & Sinkronisasi</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="flex items-start gap-2.5 p-2.5 rounded-lg border border-border bg-muted/20 cursor-pointer">
                <Checkbox
                  id="opt-att"
                  checked={importAttendance}
                  onCheckedChange={(v) => setImportAttendance(Boolean(v))}
                  className="mt-0.5"
                />
                <div className="space-y-0.5">
                  <Label htmlFor="opt-att" className="text-xs font-bold cursor-pointer">
                    Impor Presensi Harian (1 / 0 / CT / S / I / A)
                  </Label>
                  <p className="text-[11px] text-muted-foreground">
                    Memperbarui baris absensi harian & menyelaraskan kuota cuti otomatis.
                  </p>
                </div>
              </label>

              <label className="flex items-start gap-2.5 p-2.5 rounded-lg border border-border bg-muted/20 cursor-pointer">
                <Checkbox
                  id="opt-ot"
                  checked={importOvertime}
                  onCheckedChange={(v) => setImportOvertime(Boolean(v))}
                  className="mt-0.5"
                />
                <div className="space-y-0.5">
                  <Label htmlFor="opt-ot" className="text-xs font-bold cursor-pointer">
                    Impor Jam Lembur (1.5x / 2x / 2x Relief / 3x / 4x)
                  </Label>
                  <p className="text-[11px] text-muted-foreground">
                    Menghitung jam efektif & nominal sesuai aturan divisi PT FRP.
                  </p>
                </div>
              </label>
            </div>

            {importOvertime && (
              <label className="flex items-start gap-2.5 p-2.5 rounded-lg border border-amber-500/30 bg-amber-500/5 cursor-pointer">
                <Checkbox
                  id="opt-replace"
                  checked={replaceMonthOvertimes}
                  onCheckedChange={(v) => setReplaceMonthOvertimes(Boolean(v))}
                  className="mt-0.5"
                />
                <div className="space-y-0.5">
                  <Label htmlFor="opt-replace" className="text-xs font-bold text-amber-900 dark:text-amber-200 cursor-pointer">
                    Ganti penuh lembur bulan {monthLabel} (Mode Replace)
                  </Label>
                  <p className="text-[11px] text-amber-800/80 dark:text-amber-300/80">
                    Default (tidak dicentang): <strong>Upsert &amp; Sinkronkan</strong> — hanya menimpa sel yang terisi di Excel dan menjaga data lembur lain tetap aman. Centang opsi ini bila ingin menghapus dulu seluruh lembur bulan ini milik karyawan di file Excel lalu menggantinya dari nol.
                  </p>
                </div>
              </label>
            )}
          </div>

          {/* Preview Summary & Table */}
          {parseResult && (
            <div className="space-y-3">
              {/* 4 KPI Cards */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
                <div className="p-3 rounded-xl border border-border bg-card">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground font-medium">
                    <Users size={13} className="text-indigo-500" /> Karyawan Cocok
                  </div>
                  <div className="text-lg font-black text-foreground mt-0.5">
                    {parseResult.totals.matchedEmployees} <span className="text-xs font-normal text-muted-foreground">Org</span>
                  </div>
                </div>

                <div className="p-3 rounded-xl border border-border bg-card">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground font-medium">
                    <CalendarCheck2 size={13} className="text-sky-500" /> Sel Presensi
                  </div>
                  <div className="text-lg font-black text-foreground mt-0.5">
                    {importAttendance ? parseResult.totals.attendanceCells : 0}{' '}
                    <span className="text-xs font-normal text-muted-foreground">Hari</span>
                  </div>
                </div>

                <div className="p-3 rounded-xl border border-border bg-card">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground font-medium">
                    <Clock size={13} className="text-amber-500" /> Jam Lembur
                  </div>
                  <div className="text-sm font-black text-foreground mt-1">
                    {importOvertime ? `${parseResult.totals.totalRealHours.toFixed(1)} Real` : '0.0 Real'}
                    <span className="text-emerald-600 dark:text-emerald-400 block text-xs">
                      {importOvertime ? `${parseResult.totals.totalPaidHours.toFixed(1)} Jam Bayar` : '0.0 Jam Bayar'}
                    </span>
                  </div>
                </div>

                <div className={`p-3 rounded-xl border ${overBudget && importOvertime ? 'border-rose-500/50 bg-rose-500/5' : 'border-border bg-card'}`}>
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground font-medium">
                    <Wallet size={13} className={overBudget && importOvertime ? 'text-rose-500' : 'text-emerald-500'} /> Estimasi Nominal
                  </div>
                  <div className={`text-sm font-black mt-1 ${overBudget && importOvertime ? 'text-rose-600' : 'text-emerald-700 dark:text-emerald-400'}`}>
                    {importOvertime ? formatRupiah(parseResult.totals.totalEstimatedPay) : 'Rp 0'}
                  </div>
                  <div className="text-[10px] text-muted-foreground">
                    Plafon {selectedGroup}: {formatRupiah(budgetCap)}
                  </div>
                </div>
              </div>

              {/* Warnings List */}
              {parseResult.warnings.length > 0 && (
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-1.5">
                  <div className="text-xs font-bold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                    <ShieldAlert size={14} /> Catatan Validasi ({parseResult.warnings.length})
                  </div>
                  <ul className="text-[11px] text-amber-900/90 dark:text-amber-200/90 space-y-1 max-h-28 overflow-y-auto list-disc pl-4">
                    {parseResult.warnings.slice(0, 20).map((w, idx) => (
                      <li key={idx}>{w.message}</li>
                    ))}
                    {parseResult.warnings.length > 20 && (
                      <li className="font-semibold">...dan {parseResult.warnings.length - 20} catatan lainnya.</li>
                    )}
                  </ul>
                </div>
              )}

              {/* Employee Preview Table */}
              <div className="border border-border rounded-xl overflow-hidden">
                <div className="px-3 py-2 bg-muted/50 border-b border-border flex items-center justify-between">
                  <span className="text-xs font-bold text-foreground">
                    Pratinjau Data Per Karyawan ({parseResult.employeeSummaries.length} Personil)
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    Verifikasi angka sebelum menyimpan ke database
                  </span>
                </div>
                <div className="max-h-60 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-muted sticky top-0 z-10 border-b border-border shadow-2xs">
                      <tr className="text-left text-[11px] text-muted-foreground">
                        <th className="px-3 py-2 font-semibold">NIP</th>
                        <th className="px-3 py-2 font-semibold">Nama Karyawan</th>
                        <th className="px-3 py-2 font-semibold text-center">Presensi</th>
                        <th className="px-3 py-2 font-semibold text-right">Jam Real</th>
                        <th className="px-3 py-2 font-semibold text-right">Jam Bayar</th>
                        <th className="px-3 py-2 font-semibold text-right">Estimasi (Rp)</th>
                        <th className="px-3 py-2 font-semibold text-center">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {parseResult.employeeSummaries.map((row) => (
                        <tr key={row.userId} className="hover:bg-muted/20">
                          <td className="px-3 py-1.5 font-mono text-[11px]">{row.nip}</td>
                          <td className="px-3 py-1.5 font-semibold">
                            <div>{row.fullName}</div>
                            <div className="text-[10px] text-muted-foreground font-normal">{row.divisionName}</div>
                          </td>
                          <td className="px-3 py-1.5 text-center font-mono">
                            {importAttendance ? `${row.workDaysCount} HK / ${row.attendanceCount} sel` : '-'}
                          </td>
                          <td className="px-3 py-1.5 text-right font-mono font-semibold">
                            {importOvertime ? row.totalRealHours.toFixed(1) : '-'}
                          </td>
                          <td className="px-3 py-1.5 text-right font-mono font-bold text-emerald-700 dark:text-emerald-400">
                            {importOvertime ? row.totalPaidHours.toFixed(1) : '-'}
                          </td>
                          <td className="px-3 py-1.5 text-right font-mono">
                            {importOvertime ? formatRupiah(row.estimatedPay) : '-'}
                          </td>
                          <td className="px-3 py-1.5 text-center">
                            {row.isPermanentBlocked ? (
                              <Badge variant="destructive" className="text-[10px] px-1.5 py-0">
                                Tetap (No OT)
                              </Badge>
                            ) : (
                              <Badge variant="secondary" className="text-[10px] px-1.5 py-0 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
                                <CheckCircle2 size={10} className="mr-1" /> Siap
                              </Badge>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button type="button" variant="outline" onClick={handleClose} disabled={isSubmitting} className="rounded-xl text-xs">
            Batal
          </Button>
          <Button
            type="button"
            onClick={handleConfirmImport}
            disabled={!canSubmit}
            className="rounded-xl text-xs font-bold gap-1.5 bg-indigo-600 hover:bg-indigo-700 text-white"
          >
            {isSubmitting ? (
              <>
                <RotateCw size={14} className="animate-spin" /> Menyimpan Transaksi...
              </>
            ) : (
              <>
                <Upload size={14} /> Impor &amp; Sinkronkan ke Database
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
