import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, getApiBaseUrl } from '@/services/apiClient';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Database,
  Download,
  HardDrive,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Trash2,
  Upload,
  Wrench,
  Clock,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
} from 'lucide-react';
import { toast } from 'sonner';

interface BackupFileItem {
  filename: string;
  sizeBytes: number;
  sizeLabel: string;
  createdAt: string;
  trigger: 'auto' | 'manual' | 'pre_restore' | 'cron' | 'latest';
}

interface MaintenanceSettings {
  autoBackupEnabled: boolean;
  autoBackupHour: number;
  autoBackupRetentionDays: number;
  lastAutoBackupAt: string | null;
  lastAutoBackupFile: string | null;
  lastAutoBackupStatus: string | null;
  lastAutoBackupError: string | null;
  maintenanceMode: boolean;
  maintenanceMessage: string;
}

interface MaintenanceOverview {
  health: {
    dbSize: string;
    dbBytes: number;
    activeConnections: number;
    uptimeSeconds: number;
    backupDir: string;
    counts: {
      active_employees: number;
      total_attendances: number;
      total_leaves: number;
      total_overtimes: number;
    };
  };
  settings: MaintenanceSettings;
  backups: BackupFileItem[];
}

export const HrmBackupMaintenanceTab: React.FC = () => {
  const [overview, setOverview] = useState<MaintenanceOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [isBackingUp, setIsBackingUp] = useState(false);
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [isVacuuming, setIsVacuuming] = useState(false);
  const [isCleaningPhotos, setIsCleaningPhotos] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);

  // Editable settings state
  const [autoBackupEnabled, setAutoBackupEnabled] = useState(true);
  const [autoBackupHour, setAutoBackupHour] = useState(2);
  const [retentionDays, setRetentionDays] = useState(7);
  const [maintenanceMode, setMaintenanceMode] = useState(false);
  const [maintenanceMessage, setMaintenanceMessage] = useState(
    'Sistem HRM sedang dalam pemeliharaan terjadwal. Silakan coba beberapa saat lagi.'
  );

  // Restore confirmation dialog
  const [restoreTarget, setRestoreTarget] = useState<{ filename: string; base64Data?: string } | null>(null);
  const [restoreConfirmText, setRestoreConfirmText] = useState('');
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get<{ success: boolean; data: MaintenanceOverview }>('/superadmin/maintenance/overview');
      if (res?.success && res.data) {
        setOverview(res.data);
        const s = res.data.settings;
        setAutoBackupEnabled(s.autoBackupEnabled);
        setAutoBackupHour(s.autoBackupHour);
        setRetentionDays(s.autoBackupRetentionDays);
        setMaintenanceMode(s.maintenanceMode);
        setMaintenanceMessage(s.maintenanceMessage);
      }
    } catch (err: any) {
      toast.error(err?.message || 'Gagal memuat status backup & maintenance');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  const handleSaveSettings = async (overrideMaintenance?: boolean) => {
    setIsSavingSettings(true);
    try {
      const nextMaint = overrideMaintenance !== undefined ? overrideMaintenance : maintenanceMode;
      const res = await api.put<{ success: boolean; data: MaintenanceSettings }>('/superadmin/maintenance/settings', {
        autoBackupEnabled,
        autoBackupHour,
        autoBackupRetentionDays: retentionDays,
        maintenanceMode: nextMaint,
        maintenanceMessage,
      });
      if (res?.success) {
        toast.success(
          overrideMaintenance !== undefined
            ? nextMaint
              ? 'Mode Maintenance DIAKTIFKAN untuk user non-superadmin'
              : 'Mode Maintenance DINONAKTIFKAN'
            : 'Pengaturan Backup & Maintenance berhasil disimpan'
        );
        await loadOverview();
      }
    } catch (err: any) {
      toast.error(err?.message || 'Gagal menyimpan pengaturan');
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handleManualBackup = async () => {
    setIsBackingUp(true);
    try {
      const res = await api.post<{ success: boolean; data: { filename: string } }>('/superadmin/maintenance/backup', {
        trigger: 'manual',
      });
      if (res?.success) {
        toast.success(`Backup berhasil dibuat: ${res.data.filename}`);
        await loadOverview();
      }
    } catch (err: any) {
      toast.error(err?.message || 'Gagal membuat backup database');
    } finally {
      setIsBackingUp(false);
    }
  };

  const handleDownloadBackup = (filename: string) => {
    const url = `${getApiBaseUrl()}/superadmin/maintenance/backups/${encodeURIComponent(filename)}/download`;
    window.open(url, '_blank');
  };

  const handleDeleteBackup = async (filename: string) => {
    try {
      await api.delete(`/superadmin/maintenance/backups/${encodeURIComponent(filename)}`);
      toast.success(`File backup ${filename} dihapus`);
      await loadOverview();
    } catch (err: any) {
      toast.error(err?.message || 'Gagal menghapus backup');
    }
  };

  const handleUploadFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!/\.(dump|sql)$/i.test(file.name)) {
      toast.error('Hanya mendukung file .dump atau .sql');
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const base64Data = String(reader.result || '');
      setRestoreConfirmText('');
      setRestoreTarget({ filename: file.name, base64Data });
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleExecuteRestore = async () => {
    if (!restoreTarget) return;
    if (restoreConfirmText.trim().toUpperCase() !== 'RESTORE') {
      toast.error('Ketik RESTORE untuk mengonfirmasi pemulihan database');
      return;
    }
    setIsRestoring(true);
    try {
      const res = await api.post<{ success: boolean; data: { restoredFrom: string; preRestoreBackup: string | null } }>(
        '/superadmin/maintenance/restore',
        restoreTarget
      );
      if (res?.success) {
        toast.success(
          `Database berhasil di-restore dari ${res.data.restoredFrom}` +
            (res.data.preRestoreBackup ? ` (Snapshot pengaman: ${res.data.preRestoreBackup})` : '')
        );
        setRestoreTarget(null);
        setRestoreConfirmText('');
        await loadOverview();
      }
    } catch (err: any) {
      toast.error(err?.message || 'Gagal melakukan restore database');
    } finally {
      setIsRestoring(false);
    }
  };

  const handleVacuum = async () => {
    setIsVacuuming(true);
    try {
      await api.post('/superadmin/maintenance/vacuum', {});
      toast.success('Optimasi PostgreSQL (VACUUM ANALYZE) selesai');
      await loadOverview();
    } catch (err: any) {
      toast.error(err?.message || 'Gagal menjalankan VACUUM ANALYZE');
    } finally {
      setIsVacuuming(false);
    }
  };

  const handleCleanupPhotos = async () => {
    setIsCleaningPhotos(true);
    try {
      await api.post('/superadmin/maintenance/cleanup-photos', {});
      toast.success('Pembersihan foto ephemeral kadaluarsa selesai');
    } catch (err: any) {
      toast.error(err?.message || 'Gagal membersihkan foto');
    } finally {
      setIsCleaningPhotos(false);
    }
  };

  const formatDateTime = (iso?: string | null) => {
    if (!iso) return '-';
    try {
      return new Date(iso).toLocaleString('id-ID', {
        timeZone: 'Asia/Makassar',
        dateStyle: 'medium',
        timeStyle: 'short',
      }) + ' WITA';
    } catch {
      return iso;
    }
  };

  const getTriggerBadge = (trigger: BackupFileItem['trigger']) => {
    switch (trigger) {
      case 'auto':
        return <Badge className="bg-emerald-600 text-white text-[10px]">Auto Harian</Badge>;
      case 'latest':
        return <Badge className="bg-blue-600 text-white text-[10px]">Standby Latest</Badge>;
      case 'pre_restore':
        return <Badge variant="outline" className="text-[10px] border-amber-500 text-amber-600">Pre-Restore</Badge>;
      case 'cron':
        return <Badge variant="secondary" className="text-[10px]">Cron VPS</Badge>;
      default:
        return <Badge variant="outline" className="text-[10px]">Manual</Badge>;
    }
  };

  const health = overview?.health;
  const backups = overview?.backups || [];

  return (
    <div className="space-y-6">
      {/* Status Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card className="border-border bg-card rounded-xl shadow-sm">
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">Ukuran Database</p>
              <p className="text-xl font-bold text-foreground mt-0.5">{health?.dbSize || '-'}</p>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                {health?.activeConnections ?? 0} koneksi aktif
              </p>
            </div>
            <div className="w-10 h-10 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
              <Database className="w-5 h-5" />
            </div>
          </CardContent>
        </Card>

        <Card className="border-border bg-card rounded-xl shadow-sm">
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">Total Data Tersimpan</p>
              <p className="text-xl font-bold text-foreground mt-0.5">
                {(health?.counts?.total_attendances ?? 0).toLocaleString('id-ID')}
              </p>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                {health?.counts?.active_employees ?? 0} SDM · {health?.counts?.total_leaves ?? 0} Cuti · {health?.counts?.total_overtimes ?? 0} SPKL
              </p>
            </div>
            <div className="w-10 h-10 rounded-lg bg-emerald-500/10 text-emerald-600 flex items-center justify-center">
              <HardDrive className="w-5 h-5" />
            </div>
          </CardContent>
        </Card>

        <Card className="border-border bg-card rounded-xl shadow-sm">
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">Backup Otomatis Terakhir</p>
              <p className="text-sm font-bold text-foreground mt-1">
                {overview?.settings?.lastAutoBackupAt
                  ? formatDateTime(overview.settings.lastAutoBackupAt)
                  : 'Belum pernah'}
              </p>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                {overview?.settings?.lastAutoBackupStatus === 'error'
                  ? 'Gagal (cek log)'
                  : `${backups.length} file tersimpan`}
              </p>
            </div>
            <div className="w-10 h-10 rounded-lg bg-blue-500/10 text-blue-600 flex items-center justify-center">
              <Clock className="w-5 h-5" />
            </div>
          </CardContent>
        </Card>

        <Card className="border-border bg-card rounded-xl shadow-sm">
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">Status Sistem</p>
              <p className={`text-sm font-bold mt-1 ${maintenanceMode ? 'text-amber-600' : 'text-emerald-600'}`}>
                {maintenanceMode ? 'MODE MAINTENANCE' : 'NORMAL (ONLINE)'}
              </p>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                Uptime {Math.floor((health?.uptimeSeconds ?? 0) / 3600)}j {Math.floor(((health?.uptimeSeconds ?? 0) % 3600) / 60)}m
              </p>
            </div>
            <div className={`w-10 h-10 rounded-lg flex items-center justify-center ${maintenanceMode ? 'bg-amber-500/10 text-amber-600' : 'bg-emerald-500/10 text-emerald-600'}`}>
              {maintenanceMode ? <AlertTriangle className="w-5 h-5" /> : <CheckCircle2 className="w-5 h-5" />}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Auto-Backup Schedule + Maintenance Mode */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card className="border-border bg-card rounded-xl shadow-sm">
          <CardHeader>
            <CardTitle className="text-base font-semibold flex items-center gap-2">
              <Clock className="w-4 h-4 text-primary" />
              Jadwal Backup Otomatis Harian
            </CardTitle>
            <CardDescription>
              Sistem otomatis mencadangkan database PostgreSQL ke file <code>.dump</code> terkompresi setiap hari (juga dipakai sinkronisasi lokal <code>hrm_latest.dump</code>).
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between p-3 rounded-lg border border-border bg-muted/20">
              <div>
                <Label className="text-sm font-medium">Aktifkan Backup Otomatis Harian</Label>
                <p className="text-xs text-muted-foreground">Berjalan otomatis 1x sehari sesuai jam WITA</p>
              </div>
              <Switch checked={autoBackupEnabled} onCheckedChange={setAutoBackupEnabled} />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs">Jam Backup (WITA, 0–23)</Label>
                <Input
                  type="number"
                  min={0}
                  max={23}
                  value={autoBackupHour}
                  onChange={(e) => setAutoBackupHour(Number(e.target.value))}
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs">Retensi Simpan (Hari)</Label>
                <Input
                  type="number"
                  min={1}
                  max={90}
                  value={retentionDays}
                  onChange={(e) => setRetentionDays(Number(e.target.value))}
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-2 pt-1">
              <Button onClick={() => handleSaveSettings()} disabled={isSavingSettings} className="gap-1.5">
                <Save className="w-4 h-4" />
                {isSavingSettings ? 'Menyimpan...' : 'Simpan Jadwal'}
              </Button>
              <Button variant="outline" onClick={handleManualBackup} disabled={isBackingUp} className="gap-1.5">
                <Database className="w-4 h-4" />
                {isBackingUp ? 'Membuat Backup...' : 'Backup Sekarang (Manual)'}
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card className="border-border bg-card rounded-xl shadow-sm">
          <CardHeader>
            <CardTitle className="text-base font-semibold flex items-center gap-2">
              <Wrench className="w-4 h-4 text-amber-600" />
              Maintenance & Optimasi Database
            </CardTitle>
            <CardDescription>
              Aktifkan mode pemeliharaan saat melakukan restore/perbaikan besar atau jalankan optimasi performa database.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between p-3 rounded-lg border border-border bg-muted/20">
              <div>
                <Label className="text-sm font-medium">Mode Maintenance</Label>
                <p className="text-xs text-muted-foreground">Tampilkan pemberitahuan maintenance ke karyawan</p>
              </div>
              <Switch
                checked={maintenanceMode}
                onCheckedChange={(val) => {
                  setMaintenanceMode(val);
                  handleSaveSettings(val);
                }}
              />
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs">Pesan Mode Maintenance</Label>
              <Input
                value={maintenanceMessage}
                onChange={(e) => setMaintenanceMessage(e.target.value)}
                placeholder="Pesan yang tampil saat mode maintenance aktif..."
              />
            </div>

            <div className="flex flex-wrap gap-2 pt-1">
              <Button variant="outline" onClick={handleVacuum} disabled={isVacuuming} className="gap-1.5">
                <Sparkles className="w-4 h-4 text-primary" />
                {isVacuuming ? 'Mengoptimasi...' : 'Optimasi DB (VACUUM ANALYZE)'}
              </Button>
              <Button variant="outline" onClick={handleCleanupPhotos} disabled={isCleaningPhotos} className="gap-1.5">
                <Trash2 className="w-4 h-4 text-rose-500" />
                {isCleaningPhotos ? 'Membersihkan...' : 'Bersihkan Foto Kadaluarsa'}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Backup Files List & Restore */}
      <Card className="border-border bg-card rounded-xl shadow-sm">
        <CardHeader className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <CardTitle className="text-base font-semibold flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-primary" />
              Daftar File Backup & Restore Database
            </CardTitle>
            <CardDescription>
              Sebelum restore dijalankan, sistem otomatis membuat snapshot pengaman (<code>_pre_restore.dump</code>).
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={uploadInputRef}
              type="file"
              accept=".dump,.sql"
              className="hidden"
              onChange={handleUploadFileSelected}
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => uploadInputRef.current?.click()}
              className="gap-1.5"
            >
              <Upload className="w-3.5 h-3.5" />
              Upload & Restore (.dump / .sql)
            </Button>
            <Button variant="ghost" size="sm" onClick={loadOverview} disabled={loading} className="gap-1.5">
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Muat Ulang
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          <Alert className="mb-4 border-amber-500/40 bg-amber-500/5">
            <ShieldAlert className="w-4 h-4 text-amber-600" />
            <AlertDescription className="text-xs text-muted-foreground">
              Untuk sinkronisasi otomatis ke komputer lokal (Standby), jalankan <code>.\scripts\sync_db_from_vps.ps1</code> di lokal Windows — script tersebut akan menarik file <code>hrm_latest.dump</code> dan me-restore ke PostgreSQL lokal.
            </AlertDescription>
          </Alert>

          <div className="border border-border rounded-lg overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-muted/40 border-b border-border uppercase text-[11px] text-muted-foreground">
                <tr>
                  <th className="py-2.5 px-3">Nama File</th>
                  <th className="py-2.5 px-3">Tipe</th>
                  <th className="py-2.5 px-3">Ukuran</th>
                  <th className="py-2.5 px-3">Waktu Dibuat</th>
                  <th className="py-2.5 px-3 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {backups.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-muted-foreground">
                      Belum ada file backup. Klik "Backup Sekarang (Manual)" untuk membuat snapshot pertama.
                    </td>
                  </tr>
                ) : (
                  backups.map((b) => (
                    <tr key={b.filename} className="hover:bg-muted/20">
                      <td className="py-2.5 px-3 font-mono font-medium">{b.filename}</td>
                      <td className="py-2.5 px-3">{getTriggerBadge(b.trigger)}</td>
                      <td className="py-2.5 px-3 font-mono text-muted-foreground">{b.sizeLabel}</td>
                      <td className="py-2.5 px-3 text-muted-foreground">{formatDateTime(b.createdAt)}</td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => handleDownloadBackup(b.filename)}
                            className="h-7 px-2 text-xs gap-1"
                            title="Unduh file backup"
                          >
                            <Download className="w-3.5 h-3.5" />
                            Unduh
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setRestoreConfirmText('');
                              setRestoreTarget({ filename: b.filename });
                            }}
                            className="h-7 px-2 text-xs gap-1 border-amber-500/50 text-amber-700 hover:bg-amber-50"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            Restore
                          </Button>
                          {b.filename !== 'hrm_latest.dump' && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleDeleteBackup(b.filename)}
                              className="h-7 px-2 text-xs text-rose-600 hover:bg-rose-50"
                              title="Hapus backup"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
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
        </CardContent>
      </Card>

      {/* Restore Confirmation Dialog */}
      <Dialog open={Boolean(restoreTarget)} onOpenChange={(open) => !open && setRestoreTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-rose-600">
              <AlertTriangle className="w-5 h-5" />
              Konfirmasi Restore Database
            </DialogTitle>
            <DialogDescription>
              Anda akan memulihkan seluruh database dari file <strong>{restoreTarget?.filename}</strong>.
              Data terbaru setelah waktu backup tersebut akan digantikan (sistem tetap membuat snapshot pengaman terlebih dahulu).
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <Label className="text-xs">
              Ketik <span className="font-mono font-bold text-rose-600">RESTORE</span> untuk melanjutkan:
            </Label>
            <Input
              value={restoreConfirmText}
              onChange={(e) => setRestoreConfirmText(e.target.value)}
              placeholder="Ketik RESTORE"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRestoreTarget(null)} disabled={isRestoring}>
              Batal
            </Button>
            <Button
              variant="destructive"
              onClick={handleExecuteRestore}
              disabled={isRestoring || restoreConfirmText.trim().toUpperCase() !== 'RESTORE'}
            >
              {isRestoring ? 'Memulihkan Database...' : 'Ya, Restore Database'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
