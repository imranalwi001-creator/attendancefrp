import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { hrmService } from '@/services/hrmService';
import { api } from '@/services/apiClient';
import { useHrmAuth } from '@/contexts/HrmAuthContext';
import { useToast } from '@/hooks/use-toast';
import { toast as sonnerToast } from 'sonner';
import defaultLogo from '@/assets/logo.png';
import {
  PayrollPeriod,
  PayrollSlip,
  EmployeeSalaryProfile,
  PayrollSettings,
  isOfficialFrEmployee,
} from '@/types/hrm';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { DatePicker } from '@/components/ui/date-picker';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Switch } from '@/components/ui/switch';
import {
  Banknote,
  CalendarRange,
  FileText,
  Settings,
  BarChart3,
  Plus,
  RefreshCw,
  CheckCircle2,
  DollarSign,
  Users,
  TrendingUp,
  Download,
  Printer,
  Edit,
  Trash2,
  Eye,
  Clock,
  CreditCard,
  Building2,
  Wallet,
  X,
  Search,
  Check,
  Calculator,
  ChevronRight,
  ShieldCheck,
  AlertCircle,
  FileSpreadsheet,
  FileCheck2,
  Smartphone,
  Lock,
  BellRing,
  Ship,
  Home,
  UserCheck,
  ArrowRight,
  Layers,
} from 'lucide-react';
import { HrmSpecialOctoberPayrollReport } from '@/components/hrm/HrmSpecialOctoberPayrollReport';
import { HrmTimeSheetPdfModal, TimeSheetGroupOption } from '@/components/hrm/HrmTimeSheetPdfModal';
import { useKaryawanTetapWorkdays, getKaryawanTetapWorkdays } from '@/lib/karyawanTetapWorkdays';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
  HrmOvertimeArrearsPayrollTab,
  ArrearsRecapResponse,
} from '@/components/hrm/superadmin/HrmOvertimeArrearsPayrollTab';

// ─── Operational Group Classification (PT FRP Official 3-Group Standard) ──────
type FrpGroupKey = 'SHIPMENT' | 'RUMAH TANGGA' | 'KARYAWAN TETAP';

const PERMANENT_NIPS = new Set(['FRP07065', 'FR07065', 'FR07066', 'FRP07046', 'FR07046']);
const PERMANENT_NAMES = ['muh aslam faisal', 'la unga samsi', 'takdir'];

function resolveFrpGroup(item: {
  operationalGroup?: string | null;
  nip?: string | null;
  userNip?: string | null;
  fullName?: string | null;
  userName?: string | null;
  divisionName?: string | null;
}): FrpGroupKey {
  const raw = String(item.operationalGroup || '').toUpperCase().trim();
  if (raw === 'KARYAWAN TETAP') return 'KARYAWAN TETAP';
  if (raw === 'RUMAH TANGGA' || raw === 'WISMA') return 'RUMAH TANGGA';
  if (raw === 'SHIPMENT') return 'SHIPMENT';

  const nameLower = String(item.fullName || item.userName || '').toLowerCase();
  if (PERMANENT_NAMES.some((n) => nameLower.includes(n))) return 'KARYAWAN TETAP';

  const cleanNip = String(item.nip || item.userNip || '')
    .toUpperCase()
    .replace(/[\s.]/g, '');
  if (PERMANENT_NIPS.has(cleanNip) && (cleanNip.startsWith('FRP') || nameLower.includes('samsi'))) {
    return 'KARYAWAN TETAP';
  }
  const numMatch = cleanNip.match(/^FR0*(\d+)$/);
  if (numMatch) {
    const num = parseInt(numMatch[1], 10);
    if (num >= 7001 && num <= 7033) return 'RUMAH TANGGA';
    if (num >= 7034 && num <= 7080) return 'SHIPMENT';
  }
  const divLower = String(item.divisionName || '').toLowerCase();
  if (divLower.includes('wisma') || divLower.includes('rumah tangga') || divLower.includes('kebersihan') || divLower.includes('taman')) {
    return 'RUMAH TANGGA';
  }
  return 'SHIPMENT';
}

const groupBadge = (grp: FrpGroupKey) => {
  if (grp === 'SHIPMENT') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-50 text-sky-700 border border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800/50">
        Shipment
      </span>
    );
  }
  if (grp === 'RUMAH TANGGA') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800/50">
        Rumah Tangga
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-violet-50 text-violet-700 border border-violet-200 dark:bg-violet-950/40 dark:text-violet-300 dark:border-violet-800/50">
      Tetap
    </span>
  );
};

// ─── Helpers ──────────────────────────────────────────────────────────────────
const fmtRp = (n: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(n);

const MONTH_NAMES = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
];

function terbilangBase(n: number): string {
  const s = [
    '',
    'satu',
    'dua',
    'tiga',
    'empat',
    'lima',
    'enam',
    'tujuh',
    'delapan',
    'sembilan',
    'sepuluh',
    'sebelas',
    'dua belas',
    'tiga belas',
    'empat belas',
    'lima belas',
    'enam belas',
    'tujuh belas',
    'delapan belas',
    'sembilan belas',
  ];
  if (n < 20) return s[n];
  if (n < 100) {
    const t2 = ['', '', 'dua', 'tiga', 'empat', 'lima', 'enam', 'tujuh', 'delapan', 'sembilan'];
    return `${t2[Math.floor(n / 10)]} puluh${n % 10 > 0 ? ' ' + s[n % 10] : ''}`.trim();
  }
  if (n < 200) return `seratus ${terbilangBase(n - 100)}`.trim();
  if (n < 1000) return `${s[Math.floor(n / 100)]} ratus ${terbilangBase(n % 100)}`.trim();
  if (n < 2000) return `seribu ${terbilangBase(n - 1000)}`.trim();
  if (n < 1000000) return `${terbilangBase(Math.floor(n / 1000))} ribu ${terbilangBase(n % 1000)}`.trim();
  if (n < 1000000000) return `${terbilangBase(Math.floor(n / 1000000))} juta ${terbilangBase(n % 1000000)}`.trim();
  return `${terbilangBase(Math.floor(n / 1000000000))} milyar ${terbilangBase(n % 1000000000)}`.trim();
}
const toTerbilang = (n: number) =>
  n === 0 ? 'nol rupiah' : `${terbilangBase(Math.round(n))} rupiah`.replace(/\s+/g, ' ');

const periodStatusBadge = (s: string) => {
  const map: Record<string, { label: string; cls: string; dot: string }> = {
    draft: { label: 'Draft', cls: 'bg-slate-100 text-slate-700 border-slate-200', dot: 'bg-slate-400' },
    processing: { label: 'Diproses', cls: 'bg-blue-50 text-blue-700 border-blue-200', dot: 'bg-blue-500' },
    approved: { label: 'Disetujui', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', dot: 'bg-emerald-500' },
    paid: { label: 'Lunas', cls: 'bg-violet-50 text-violet-700 border-violet-200', dot: 'bg-violet-500' },
  };
  const m = map[s] || map.draft;
  return (
    <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium border ${m.cls}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${m.dot}`} />
      {m.label}
    </span>
  );
};

const slipStatusBadge = (s: string) => {
  const map: Record<string, { label: string; cls: string }> = {
    draft: { label: 'Draft', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
    approved: { label: 'Disetujui', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
    paid: { label: 'Terbit / Lunas', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  };
  const m = map[s] || map.draft;
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border ${m.cls}`}>
      {m.label}
    </span>
  );
};

// ─── Print Slip Modal ─────────────────────────────────────────────────────────
const PrintSlipModal: React.FC<{
  slip: PayrollSlip | null;
  open: boolean;
  onClose: () => void;
}> = ({ slip, open, onClose }) => {
  const printRef = useRef<HTMLDivElement>(null);
  const appSettings = hrmService.getAppSettings();
  const [templateMode, setTemplateMode] = useState<'official' | 'detailed'>('official');

  const handlePrint = () => {
    if (!printRef.current) return;
    const win = window.open('', '_blank', 'width=950,height=750');
    if (!win) return;
    const CSS = `
      * { box-sizing: border-box; margin: 0; padding: 0; }
      body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; font-size: 10pt; color: #000; background: #fff; }
      .pw { max-width: 860px; margin: 20px auto; padding: 10px; }
      .official-box { position: relative; overflow: hidden; width: 100%; border: 2px solid #0f172a; border-top: 4px solid #047857; background: #fff; color: #0f172a; }
      .slip-watermark { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; pointer-events: none; z-index: 0; }
      .slip-watermark img { width: 220px; height: 220px; object-fit: contain; opacity: 0.07; }
      .slip-content-layer { position: relative; z-index: 1; }
      .box-hdr { display: flex; border-bottom: 1.5px solid #0f172a; min-height: 66px; align-items: stretch; background: rgba(248,250,252,0.7); }
      .hdr-logo { width: 78px; padding: 8px; display: flex; align-items: center; justify-content: center; border-right: 1.5px solid #0f172a; flex-shrink: 0; }
      .hdr-logo img { max-width: 50px; max-height: 50px; object-fit: contain; }
      .hdr-company { flex: 1; display: flex; flex-direction: column; justify-content: center; padding: 6px 14px; text-align: center; }
      .hdr-company-name { font-size: 13pt; font-weight: 900; letter-spacing: 0.5px; white-space: nowrap; color: #0f172a; }
      .hdr-company-sub { font-size: 8pt; font-weight: 700; letter-spacing: 1.2px; text-transform: uppercase; color: #475569; margin-top: 2px; }
      .hdr-title { width: 245px; border-left: 1.5px solid #0f172a; padding: 8px 14px; display: flex; flex-direction: column; justify-content: center; text-align: right; flex-shrink: 0; }
      .doc-title { font-size: 10.5pt; font-weight: 900; text-transform: uppercase; letter-spacing: 0.6px; white-space: nowrap; color: #047857; }
      .doc-period { font-size: 9pt; font-weight: 700; margin-top: 3px; white-space: nowrap; color: #0f172a; }
      .emp-info { padding: 10px 16px; border-bottom: 1.5px solid #0f172a; display: grid; grid-template-columns: 1fr auto; gap: 4px 16px; font-size: 9.5pt; }
      .emp-row { display: flex; align-items: baseline; }
      .emp-lbl { width: 68px; font-weight: 800; color: #475569; font-size: 8.5pt; text-transform: uppercase; letter-spacing: 0.4px; }
      .emp-val { font-weight: 700; color: #0f172a; }
      .emp-date { text-align: right; font-size: 8.5pt; font-weight: 600; color: #475569; align-self: end; }
      .columns-wrap { display: grid; grid-template-columns: 1fr 1fr; border-bottom: 1.5px solid #0f172a; }
      .col-left { border-right: 1.5px solid #0f172a; display: flex; flex-direction: column; justify-content: space-between; }
      .col-right { display: flex; flex-direction: column; justify-content: space-between; }
      .sec-hdr { border-bottom: 1.5px solid #0f172a; padding: 6px 14px; font-size: 9pt; font-weight: 900; letter-spacing: 0.8px; text-transform: uppercase; background: rgba(248,250,252,0.4); color: #0f172a; }
      .item-list { padding: 10px 14px; flex: 1; background: transparent; }
      .item-row { display: flex; justify-content: space-between; align-items: center; font-size: 9.5pt; padding: 5px 0; border-bottom: 1px dotted #cbd5e1; }
      .item-row:last-child { border-bottom: none; }
      .amt { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-variant-numeric: tabular-nums; font-weight: 700; display: inline-flex; justify-content: space-between; min-width: 112px; }
      .total-row { border-top: 1.5px solid #0f172a; padding: 8px 14px; display: flex; justify-content: space-between; align-items: center; font-size: 9.5pt; font-weight: 900; background: rgba(248,250,252,0.4); }
      .bottom-wrap { display: grid; grid-template-columns: 1fr 1fr; align-items: stretch; }
      .terbilang-box { padding: 9px 14px; display: flex; flex-direction: column; justify-content: center; font-size: 8.5pt; line-height: 1.4; background: rgba(255,255,255,0.55); }
      .thp-box { border-left: 1.5px solid #0f172a; padding: 10px 14px; display: flex; justify-content: space-between; align-items: center; font-size: 10.5pt; font-weight: 900; background: rgba(236,253,245,0.65); color: #064e3b; }
      .slip-sig-wrap { border-top: 1.5px solid #0f172a; padding: 12px 20px 10px 20px; display: flex; justify-content: flex-end; background: transparent; }
      .slip-sig-box { text-align: center; min-width: 230px; }
      .slip-sig-role { font-size: 9pt; font-weight: 700; color: #0f172a; line-height: 1.35; }
      .slip-sig-gap { height: 64px; }
      .slip-sig-name { font-size: 9.5pt; font-weight: 900; text-decoration: underline; text-underline-offset: 3px; color: #0f172a; }
      .slip-note-bar { border-top: 1px dashed #94a3b8; padding: 7px 14px; font-size: 7.8pt; font-style: italic; color: #475569; line-height: 1.45; background: rgba(248,250,252,0.55); }
      @media print {
        body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        .pw { margin: 0; padding: 0; max-width: 100%; }
      }
    `;
    win.document.write(
      `<!DOCTYPE html><html lang="id"><head><meta charset="UTF-8"><title>Slip Gaji - ${slip?.userName || ''}</title><style>${CSS}</style></head><body><div class="pw">${printRef.current.innerHTML}</div></body></html>`
    );
    win.document.close();
    win.focus();
    setTimeout(() => {
      win.print();
      win.close();
    }, 400);
  };

  if (!slip) return null;

  // Formula exact values synced with PostgreSQL slip
  const upahVal = Number(slip.baseSalary || 0);
  const lemburVal = Number(slip.overtimePay || 0);
  const pesangonVal = Number(slip.otherAllowances?.[0]?.amount || 0);
  const totalPendapatanVal = Number(slip.grossIncome || upahVal + lemburVal + pesangonVal);

  const isPermanent = resolveFrpGroup(slip) === 'KARYAWAN TETAP';
  const bpjsTkVal =
    slip.bpjsKetenagakerjaan !== undefined
      ? Number(slip.bpjsKetenagakerjaan || 0)
      : isPermanent
      ? 0
      : Math.round(upahVal * 0.03);
  const bpjsKesVal =
    slip.bpjsKesehatan !== undefined
      ? Number(slip.bpjsKesehatan || 0)
      : isPermanent
      ? 0
      : Math.round(upahVal * 0.01);
  const alpaDays = slip.absentCount || 0;
  const alpaVal = Number(slip.absenceDeduction || 0);
  const lateVal = Number(slip.lateDeduction || 0);
  const panjarVal = Number(slip.panjarDeduction || 0);
  const totalPotonganVal =
    slip.totalDeductions !== undefined
      ? Number(slip.totalDeductions || 0)
      : bpjsTkVal + bpjsKesVal + alpaVal + lateVal + panjarVal;

  const jumlahGajiVal =
    slip.netSalary !== undefined
      ? Number(slip.netSalary || 0)
      : Math.max(0, totalPendapatanVal - totalPotonganVal);
  const periodMonthName = (slip.periodLabel || 'November 2026').split(' ')[0];

  const incomeRows = [
    { label: 'Gaji Pokok', value: slip.baseSalary },
    { label: `Uang Lembur (${slip.overtimeHours.toFixed(1)} jam)`, value: slip.overtimePay },
  ].filter((r) => r.value > 0);

  const deductRows = [
    { label: `Pot. Keterlambatan (${slip.totalLateMinutes} mnt)`, value: slip.lateDeduction },
    { label: `Pot. Tidak Hadir (${slip.absentCount} hari)`, value: slip.absenceDeduction },
    { label: 'BPJS Kesehatan (1%)', value: bpjsKesVal },
    { label: 'BPJS Ketenagakerjaan (3%)', value: bpjsTkVal },
    ...(slip.otherDeductions || []).map((d) => ({ label: d.name, value: d.amount })),
  ].filter((r) => r.value > 0);

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-4xl rounded-2xl max-h-[92vh] overflow-y-auto p-0 border border-border shadow-2xl">
        {/* Header Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-border bg-card/95 backdrop-blur-sm rounded-t-2xl sticky top-0 z-10">
          <div>
            <h2 className="text-base font-bold text-foreground flex items-center gap-2">
              <Printer size={17} className="text-primary" /> Pratinjau Slip Gaji Resmi
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              {slip.userName} ({slip.userNip}) • Periode {slip.periodLabel}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {/* Template Switcher */}
            <div className="flex bg-muted p-1 rounded-xl text-xs font-semibold mr-2 border border-border/60">
              <button
                type="button"
                onClick={() => setTemplateMode('official')}
                className={`px-3 py-1 rounded-lg transition-all ${
                  templateMode === 'official' ? 'bg-primary text-primary-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Format Resmi Kotak FRP
              </button>
              <button
                type="button"
                onClick={() => setTemplateMode('detailed')}
                className={`px-3 py-1 rounded-lg transition-all ${
                  templateMode === 'detailed' ? 'bg-primary text-primary-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Format Rinci
              </button>
            </div>

            <Button onClick={handlePrint} className="gap-2 rounded-xl shadow-sm text-xs h-9">
              <Printer size={14} /> Cetak / Unduh PDF
            </Button>
            <Button variant="ghost" size="icon" onClick={onClose} className="rounded-xl h-9 w-9">
              <X size={16} />
            </Button>
          </div>
        </div>

        {/* Content Area */}
        <div className="p-6 md:p-8 bg-slate-50 dark:bg-slate-900/40 flex justify-center">
          <div className="w-full max-w-[840px] bg-white p-4 rounded-xl shadow-xs" ref={printRef}>
            {templateMode === 'official' ? (
              /* ── FORMAT RESMI KOTAK FRP (PRESISI, MODERN, WATERMARK LOGO & TERBILANG) ── */
              <div className="official-box relative overflow-hidden border-2 border-slate-900 border-t-4 border-t-emerald-700 bg-white text-slate-900 font-sans text-xs">
                {/* Watermark Logo Perusahaan (Halus & Ikut Tercetak di PDF) */}
                <div className="slip-watermark pointer-events-none select-none absolute inset-0 flex items-center justify-center z-0">
                  <img
                    src={appSettings.logoUrl || defaultLogo}
                    alt=""
                    aria-hidden="true"
                    className="w-56 h-56 object-contain opacity-[0.07]"
                  />
                </div>

                <div className="slip-content-layer relative z-10">
                {/* 1. Header Bar: Logo | PT. FAWWAZ RESKI PERWIRA (1 Baris Utuh) | SLIP GAJI KARYAWAN PERIODE */}
                <div className="box-hdr flex border-b-[1.5px] border-slate-900 min-h-[68px] items-stretch bg-slate-50/70">
                  <div className="hdr-logo w-20 p-2 flex items-center justify-center border-r-[1.5px] border-slate-900 shrink-0">
                    <img
                      src={appSettings.logoUrl || defaultLogo}
                      alt="Logo"
                      className="w-12 h-12 object-contain"
                    />
                  </div>
                  <div className="hdr-company flex-1 flex flex-col justify-center px-3 text-center min-w-0">
                    <div className="hdr-company-name font-black text-sm md:text-[16px] tracking-wide whitespace-nowrap text-slate-900">
                      PT. FAWWAZ RESKI PERWIRA
                    </div>
                    <div className="hdr-company-sub text-[10px] font-bold tracking-[0.14em] uppercase text-slate-500 mt-0.5">
                      Tenaga Alih Daya &amp; Operasional
                    </div>
                  </div>
                  <div className="hdr-title w-60 md:w-64 border-l-[1.5px] border-slate-900 px-3.5 py-2 flex flex-col justify-center text-right shrink-0">
                    <div className="doc-title font-black text-xs md:text-sm tracking-wider uppercase whitespace-nowrap text-emerald-700">
                      SLIP GAJI KARYAWAN
                    </div>
                    <div className="doc-period font-bold text-[11px] mt-1 whitespace-nowrap text-slate-800">
                      PERIODE : <span className="uppercase">{slip.periodLabel}</span>
                    </div>
                  </div>
                </div>

                {/* 2. Employee Info: NAMA, ID, Tanggal Cetak */}
                <div className="emp-info px-4 py-3 border-b-[1.5px] border-slate-900 grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-xs">
                  <div className="space-y-1">
                    <div className="emp-row flex items-baseline">
                      <span className="emp-lbl w-16 font-extrabold text-[10.5px] uppercase tracking-wider text-slate-500">NAMA</span>
                      <span className="font-bold text-slate-900">: {slip.userName}</span>
                    </div>
                    <div className="emp-row flex items-baseline">
                      <span className="emp-lbl w-16 font-extrabold text-[10.5px] uppercase tracking-wider text-slate-500">ID / NIP</span>
                      <span className="font-mono font-bold text-slate-900">: {slip.userNip}</span>
                    </div>
                  </div>
                  <div className="emp-date flex flex-col justify-end sm:items-end text-[11px] font-semibold text-slate-600">
                    {slip.divisionName && slip.divisionName !== '-' && (
                      <span className="text-slate-700 font-bold">{slip.divisionName}</span>
                    )}
                    <span>Dicetak : {new Date().toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })}</span>
                  </div>
                </div>

                {/* 3. Two Columns: PENDAPATAN vs POTONGAN (Zero Stray Colons, Tabular Alignment) */}
                <div className="columns-wrap grid grid-cols-2 border-b-[1.5px] border-slate-900">
                  {/* Kolom Pendapatan */}
                  <div className="col-left border-r-[1.5px] border-slate-900 flex flex-col justify-between">
                    <div>
                      <div className="sec-hdr border-b-[1.5px] border-slate-900 py-1.5 px-4 font-black text-[11px] tracking-widest uppercase bg-slate-50/40 text-slate-800">
                        A. PENDAPATAN
                      </div>
                      <div className="item-list px-4 py-2.5 text-xs">
                        <div className="item-row flex items-center justify-between py-1.5 border-b border-dotted border-slate-300">
                          <span className="font-semibold text-slate-700">Upah Pokok</span>
                          <span className="amt font-mono tabular-nums font-bold inline-flex justify-between w-28 text-slate-900">
                            <span>Rp</span>
                            <span>{upahVal.toLocaleString('id-ID')}</span>
                          </span>
                        </div>
                        <div className="item-row flex items-center justify-between py-1.5 border-b border-dotted border-slate-300">
                          <span className="font-semibold text-slate-700">Lembur</span>
                          <span className="amt font-mono tabular-nums font-bold inline-flex justify-between w-28 text-slate-900">
                            <span>Rp</span>
                            <span>{lemburVal > 0 ? lemburVal.toLocaleString('id-ID') : '-'}</span>
                          </span>
                        </div>
                        {pesangonVal > 0 && (
                          <div className="item-row flex items-center justify-between py-1.5">
                            <span className="font-semibold text-slate-700">Pesangon {periodMonthName}</span>
                            <span className="amt font-mono tabular-nums font-bold inline-flex justify-between w-28 text-slate-900">
                              <span>Rp</span>
                              <span>{pesangonVal.toLocaleString('id-ID')}</span>
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="total-row border-t-[1.5px] border-slate-900 py-2 px-4 flex items-center justify-between font-black text-xs bg-slate-50/40">
                      <span className="text-slate-900">Total Pendapatan</span>
                      <span className="amt font-mono tabular-nums inline-flex justify-between w-28 text-slate-900">
                        <span>Rp</span>
                        <span>{totalPendapatanVal.toLocaleString('id-ID')}</span>
                      </span>
                    </div>
                  </div>

                  {/* Kolom Potongan */}
                  <div className="col-right flex flex-col justify-between">
                    <div>
                      <div className="sec-hdr border-b-[1.5px] border-slate-900 py-1.5 px-4 font-black text-[11px] tracking-widest uppercase bg-slate-50/40 text-slate-800">
                        B. POTONGAN
                      </div>
                      <div className="item-list px-4 py-2.5 text-xs">
                        <div className="item-row flex items-center justify-between py-1.5 border-b border-dotted border-slate-300">
                          <span className="font-semibold text-slate-700">BPJS Ketenagakerjaan 3%</span>
                          <span className="amt font-mono tabular-nums font-bold inline-flex justify-between w-28 text-slate-900">
                            <span>Rp</span>
                            <span>{bpjsTkVal.toLocaleString('id-ID')}</span>
                          </span>
                        </div>
                        <div className="item-row flex items-center justify-between py-1.5 border-b border-dotted border-slate-300">
                          <span className="font-semibold text-slate-700">BPJS Kesehatan 1%</span>
                          <span className="amt font-mono tabular-nums font-bold inline-flex justify-between w-28 text-slate-900">
                            <span>Rp</span>
                            <span>{bpjsKesVal.toLocaleString('id-ID')}</span>
                          </span>
                        </div>
                        {(slip.otherDeductions || []).map((od, odIdx) => (
                          od.amount > 0 ? (
                            <div key={odIdx} className="item-row flex items-center justify-between py-1.5 border-b border-dotted border-slate-300">
                              <span className="font-semibold text-slate-700">{od.name}</span>
                              <span className="amt font-mono tabular-nums font-bold inline-flex justify-between w-28 text-slate-900">
                                <span>Rp</span>
                                <span>{Number(od.amount).toLocaleString('id-ID')}</span>
                              </span>
                            </div>
                          ) : null
                        ))}
                        {alpaVal > 0 && (
                          <div className={`item-row flex items-center justify-between py-1.5 border-b border-dotted border-slate-300`}>
                            <span className="font-semibold text-slate-700">
                              Mangkir{alpaDays > 0 ? ` (${alpaDays} Hari)` : ''}
                            </span>
                            <span className="amt font-mono tabular-nums font-bold inline-flex justify-between w-28 text-slate-900">
                              <span>Rp</span>
                              <span>{alpaVal.toLocaleString('id-ID')}</span>
                            </span>
                          </div>
                        )}
                        {panjarVal > 0 && (
                          <div className={`item-row flex items-center justify-between py-1.5 ${lateVal > 0 ? 'border-b border-dotted border-slate-300' : ''}`}>
                            <span className="font-semibold text-slate-700">Panjar</span>
                            <span className="amt font-mono tabular-nums font-bold inline-flex justify-between w-28 text-slate-900">
                              <span>Rp</span>
                              <span>{panjarVal.toLocaleString('id-ID')}</span>
                            </span>
                          </div>
                        )}
                        {lateVal > 0 && (
                          <div className="item-row flex items-center justify-between py-1.5">
                            <span className="font-semibold text-slate-700">Denda Keterlambatan</span>
                            <span className="amt font-mono tabular-nums font-bold inline-flex justify-between w-28 text-slate-900">
                              <span>Rp</span>
                              <span>{lateVal.toLocaleString('id-ID')}</span>
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="total-row border-t-[1.5px] border-slate-900 py-2 px-4 flex items-center justify-between font-black text-xs bg-slate-50/40">
                      <span className="text-slate-900">Total Potongan</span>
                      <span className="amt font-mono tabular-nums inline-flex justify-between w-28 text-slate-900">
                        <span>Rp</span>
                        <span>{totalPotonganVal.toLocaleString('id-ID')}</span>
                      </span>
                    </div>
                  </div>
                </div>

                {/* 4. Bottom Block: Tulisan Nominal (Terbilang) & Jumlah Gaji (THP) */}
                <div className="bottom-wrap grid grid-cols-2 items-stretch">
                  <div className="terbilang-box py-2.5 px-4 flex flex-col justify-center bg-white/55">
                    <span className="text-[9.5px] font-extrabold uppercase tracking-widest text-slate-500">
                      Terbilang
                    </span>
                    <span className="text-[11px] font-semibold italic text-slate-900 leading-snug mt-0.5">
                      {toTerbilang(jumlahGajiVal)}
                    </span>
                  </div>
                  <div className="thp-box border-l-[1.5px] border-slate-900 py-2.5 px-4 flex items-center justify-between font-black text-sm bg-emerald-50/65 text-emerald-950">
                    <span className="uppercase tracking-wider text-xs">Jumlah Gaji (THP)</span>
                    <span className="font-mono tabular-nums font-extrabold text-[15px]">
                      Rp {jumlahGajiVal.toLocaleString('id-ID')}
                    </span>
                  </div>
                </div>

                {/* 5. Blok Tanda Tangan Direktur Utama PT. FAWWAZ RESKI PERWIRA */}
                <div className="slip-sig-wrap border-t-[1.5px] border-slate-900 px-5 pt-3 pb-2.5 flex justify-end bg-transparent">
                  <div className="slip-sig-box text-center min-w-[230px]">
                    <div className="slip-sig-role text-[11px] font-extrabold text-slate-900 leading-snug">
                      PT. FAWWAZ RESKI PERWIRA
                    </div>
                    <div className="slip-sig-gap h-16" />
                    <div className="slip-sig-name text-xs font-black underline underline-offset-4 text-slate-900">
                      Alam AS Simpuang Ago, S.Sos
                    </div>
                  </div>
                </div>

                {/* 6. Official Physical Printout Note */}
                <div className="slip-note-bar border-t border-dashed border-slate-400 px-4 py-2 bg-slate-50/50 text-[10px] italic text-slate-600 leading-relaxed">
                  Catatan: Untuk salinan fisik (printout) slip gaji resmi yang telah dilengkapi tanda tangan dan stempel perusahaan, silakan berkoordinasi secara langsung dengan Staf Administrasi (Admin Staff).
                </div>
                </div>
              </div>
            ) : (
              /* ── FORMAT MODERN RINCI (DENGAN TANDA TANGAN & BREAKDOWN LENGKAP) ── */
              <div className="space-y-4 text-slate-800">
                <div className="hdr flex items-center gap-4 mb-3 border-b border-slate-200 pb-3">
                  <img src={appSettings.logoUrl || defaultLogo} className="w-14 h-14 object-contain" alt="Logo" />
                  <div>
                    <h1 className="text-base font-bold text-slate-900">{appSettings.appName}</h1>
                    <p className="text-xs text-slate-500">Sistem Manajemen Sumber Daya Manusia &amp; Penggajian</p>
                  </div>
                </div>

                <div className="text-center font-bold text-sm uppercase tracking-widest my-2 text-slate-900">
                  SLIP GAJI ELEKTRONIK • PERIODE: {slip.periodLabel}
                </div>

                <div className="grid grid-cols-2 gap-x-6 gap-y-1.5 border border-slate-200 rounded-xl p-3 bg-slate-50 text-xs">
                  <div><strong>Nama:</strong> {slip.userName}</div>
                  <div><strong>NIP:</strong> {slip.userNip}</div>
                  <div><strong>Divisi:</strong> {slip.divisionName || '-'}</div>
                  <div><strong>Bank:</strong> {slip.bankName || 'BCA'} ({slip.bankAccount || '-'})</div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="border border-slate-200 rounded-xl overflow-hidden text-xs">
                    <div className="bg-primary text-primary-foreground font-bold px-3 py-1.5">A. PENDAPATAN</div>
                    <div className="p-3 space-y-1.5">
                      <div className="flex justify-between"><span>Upah Pokok</span><span className="font-mono">Rp {upahVal.toLocaleString('id-ID')}</span></div>
                      <div className="flex justify-between"><span>Lembur</span><span className="font-mono">Rp {lemburVal.toLocaleString('id-ID')}</span></div>
                      {pesangonVal > 0 && (
                        <div className="flex justify-between"><span>Pesangon {periodMonthName}</span><span className="font-mono">Rp {pesangonVal.toLocaleString('id-ID')}</span></div>
                      )}
                      <div className="flex justify-between font-bold border-t pt-1.5"><span>Total Pendapatan</span><span className="font-mono">Rp {totalPendapatanVal.toLocaleString('id-ID')}</span></div>
                    </div>
                  </div>

                  <div className="border border-slate-200 rounded-xl overflow-hidden text-xs">
                    <div className="bg-destructive text-destructive-foreground font-bold px-3 py-1.5">B. POTONGAN</div>
                    <div className="p-3 space-y-1.5">
                      <div className="flex justify-between"><span>BPJS TK 3%</span><span className="font-mono">Rp {bpjsTkVal.toLocaleString('id-ID')}</span></div>
                      <div className="flex justify-between"><span>BPJS Kesehatan 1%</span><span className="font-mono">Rp {bpjsKesVal.toLocaleString('id-ID')}</span></div>
                      {(slip.otherDeductions || []).map((od, odIdx) => (
                        od.amount > 0 ? (
                          <div key={odIdx} className="flex justify-between"><span>{od.name}</span><span className="font-mono">Rp {Number(od.amount).toLocaleString('id-ID')}</span></div>
                        ) : null
                      ))}
                      {lateVal > 0 && (
                        <div className="flex justify-between"><span>Denda Keterlambatan</span><span className="font-mono">Rp {lateVal.toLocaleString('id-ID')}</span></div>
                      )}
                      {alpaVal > 0 && (
                        <div className="flex justify-between"><span>Mangkir{alpaDays > 0 ? ` (${alpaDays} Hari)` : ''}</span><span className="font-mono">Rp {alpaVal.toLocaleString('id-ID')}</span></div>
                      )}
                      {panjarVal > 0 && (
                        <div className="flex justify-between"><span>Panjar</span><span className="font-mono">Rp {panjarVal.toLocaleString('id-ID')}</span></div>
                      )}
                      <div className="flex justify-between font-bold border-t pt-1.5"><span>Total Potongan</span><span className="font-mono">Rp {totalPotonganVal.toLocaleString('id-ID')}</span></div>
                    </div>
                  </div>
                </div>

                <div className="flex justify-between items-center bg-emerald-50 border border-emerald-300 p-3 rounded-xl">
                  <div>
                    <p className="font-bold text-xs uppercase text-emerald-800">JUMLAH GAJI BERSIH (THP)</p>
                    <small className="text-[11px] text-emerald-600 italic">Terbilang: {toTerbilang(jumlahGajiVal)}</small>
                  </div>
                  <p className="text-xl font-bold font-mono text-emerald-800">Rp {jumlahGajiVal.toLocaleString('id-ID')}</p>
                </div>
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};

// ─── Salary Profile Dialog ────────────────────────────────────────────────────
const SalaryProfileDialog: React.FC<{
  open: boolean;
  userId: string;
  userName: string;
  onClose: () => void;
  onSaved: () => void;
}> = ({ open, userId, userName, onClose, onSaved }) => {
  const { toast } = useToast();
  const existing = hrmService.getSalaryProfile(userId);

  const initialBase = existing?.baseSalary || 4045050;

  const [form, setForm] = useState({
    userId,
    baseSalary: initialBase,
    positionAllowance: 0,
    transportAllowance: 0,
    mealAllowance: 0,
    housingAllowance: 0,
    healthAllowance: 0,
    taxSetting: (existing?.taxSetting || 'gross') as 'gross' | 'gross_up' | 'netto',
    employeeType: (existing?.employeeType || 'tetap') as 'tetap' | 'kontrak' | 'magang',
    bankName: existing?.bankName || 'Bank Central Asia (BCA)',
    bankAccount: existing?.bankAccount || '',
    bankAccountName: existing?.bankAccountName || userName,
    effectiveDate: existing?.effectiveDate || new Date().toISOString().split('T')[0],
  });

  useEffect(() => {
    if (!open) return;
    const current = hrmService.getSalaryProfile(userId);
    const base = current?.baseSalary || 4045050;

    setForm({
      userId,
      baseSalary: base,
      positionAllowance: 0,
      transportAllowance: 0,
      mealAllowance: 0,
      housingAllowance: 0,
      healthAllowance: 0,
      taxSetting: (current?.taxSetting || 'gross') as 'gross' | 'gross_up' | 'netto',
      employeeType: (current?.employeeType || 'tetap') as 'tetap' | 'kontrak' | 'magang',
      bankName: current?.bankName || 'Bank Central Asia (BCA)',
      bankAccount: current?.bankAccount || '',
      bankAccountName: current?.bankAccountName || userName,
      effectiveDate: current?.effectiveDate || new Date().toISOString().split('T')[0],
    });
  }, [open, userId, userName]);

  const grossTotal = form.baseSalary;

  const handleSave = () => {
    try {
      hrmService.upsertSalaryProfile({
        ...form,
        positionAllowance: 0,
        transportAllowance: 0,
        mealAllowance: 0,
        housingAllowance: 0,
        healthAllowance: 0,
        otherAllowances: [],
      });
      toast({ title: 'Profil gaji tersimpan', description: `Data gaji pokok ${userName} berhasil diperbarui.` });
      onSaved();
      onClose();
    } catch {
      toast({ title: 'Gagal menyimpan profil gaji', variant: 'destructive' });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-2xl rounded-2xl max-h-[90vh] overflow-y-auto border border-border shadow-xl">
        <DialogHeader>
          <DialogTitle className="text-base font-bold flex items-center gap-2">
            <CreditCard size={18} className="text-primary" /> Pengaturan Profil Gaji — {userName}
          </DialogTitle>
          <p className="text-xs text-muted-foreground">
            Tentukan besaran gaji pokok dan informasi rekening pembayaran bank karyawan sesuai kebijakan PT. Fawwaz Reski Perwira.
          </p>
        </DialogHeader>

        <div className="space-y-4 py-1">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-xs font-semibold">Status Kepegawaian</Label>
              <Select value={form.employeeType} onValueChange={(v: any) => setForm((f) => ({ ...f, employeeType: v }))}>
                <SelectTrigger className="rounded-xl h-9 text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="tetap">Karyawan Tetap</SelectItem>
                  <SelectItem value="kontrak">Karyawan Kontrak</SelectItem>
                  <SelectItem value="magang">Magang / Intern</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label className="text-xs font-semibold">Metode Perhitungan Pajak</Label>
              <Select value={form.taxSetting} onValueChange={(v: any) => setForm((f) => ({ ...f, taxSetting: v }))}>
                <SelectTrigger className="rounded-xl h-9 text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="gross">Gross (Dipotong dari Karyawan)</SelectItem>
                  <SelectItem value="gross_up">Gross Up (Ditanggung Perusahaan)</SelectItem>
                  <SelectItem value="netto">Netto</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Komponen Upah Pokok Tunggal PT FRP (Tanpa Tunjangan) */}
          <div className="rounded-xl border border-emerald-200/80 dark:border-emerald-800/40 p-4 space-y-3 bg-emerald-50/30 dark:bg-emerald-950/20">
            <div className="flex items-center justify-between">
              <p className="text-xs font-bold text-foreground flex items-center gap-1.5">
                <Banknote size={15} className="text-emerald-600" /> Komponen Gaji Pokok (Kebijakan PT FRP)
              </p>
              <Badge variant="outline" className="text-[10px] bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 border-emerald-300 font-semibold">
                Sistem Upah Pokok Tunggal
              </Badge>
            </div>

            <p className="text-[11px] text-muted-foreground leading-relaxed">
              Sesuai aturan baku PT. Fawwaz Reski Perwira, sistem penggajian <strong>tidak memiliki tunjangan</strong> (tanpa tunjangan jabatan, transport, makan, perumahan, maupun tunjangan kesehatan). Penghasilan resmi murni adalah <strong>Gaji Pokok</strong> ditambah <strong>Uang Lembur (SPKL)</strong> bagi personil sah.
            </p>

            <div className="space-y-1.5 pt-1">
              <Label className="text-xs font-bold text-foreground">Gaji Pokok / Upah Bulanan</Label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-emerald-700">Rp</span>
                <Input
                  type="number"
                  className="pl-9 rounded-xl text-sm font-bold font-mono h-9 border-emerald-300 focus:border-emerald-500 focus:ring-emerald-500"
                  value={form.baseSalary}
                  onChange={(e) => setForm((f) => ({ ...f, baseSalary: Number(e.target.value) }))}
                  placeholder="4045050"
                />
              </div>
            </div>

            <div className="flex justify-between items-center text-xs pt-2 border-t border-emerald-200/80 dark:border-emerald-800/50">
              <span className="text-muted-foreground font-medium">Total Penghasilan Pokok Rutin</span>
              <span className="font-bold text-emerald-700 font-mono text-sm">{fmtRp(form.baseSalary || 0)}</span>
            </div>
          </div>

          <div className="rounded-xl border border-border p-4 space-y-3 bg-muted/20">
            <p className="text-xs font-bold text-foreground flex items-center gap-1.5">
              <CreditCard size={14} className="text-primary" /> Informasi Rekening Bank Penggajian
            </p>
            <div className="grid grid-cols-3 gap-3">
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">Nama Bank</Label>
                <Input
                  className="rounded-xl text-xs h-8"
                  placeholder="BCA, Mandiri, BRI…"
                  value={form.bankName}
                  onChange={(e) => setForm((f) => ({ ...f, bankName: e.target.value }))}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">No. Rekening</Label>
                <Input
                  className="rounded-xl text-xs h-8 font-mono"
                  placeholder="1234567890"
                  value={form.bankAccount}
                  onChange={(e) => setForm((f) => ({ ...f, bankAccount: e.target.value }))}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">Atas Nama</Label>
                <Input
                  className="rounded-xl text-xs h-8"
                  value={form.bankAccountName}
                  onChange={(e) => setForm((f) => ({ ...f, bankAccountName: e.target.value }))}
                />
              </div>
            </div>
          </div>

          <div className="space-y-1">
            <Label className="text-xs font-semibold">Mulai Berlaku Sejak Tanggal</Label>
            <DatePicker
              value={form.effectiveDate}
              onChange={(v) => setForm((f) => ({ ...f, effectiveDate: v }))}
              placeholder="Tanggal berlaku"
            />
          </div>
        </div>

        <DialogFooter className="gap-2 mt-2">
          <Button variant="outline" onClick={onClose} className="rounded-xl text-xs">
            Batal
          </Button>
          <Button onClick={handleSave} className="rounded-xl gap-1.5 text-xs">
            <CheckCircle2 size={14} /> Simpan Profil Gaji
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

// ─── Simulator Panel ──────────────────────────────────────────────────────────
const SimulatorPanel: React.FC<{ settings: PayrollSettings }> = ({ settings }) => {
  const [base, setBase] = useState(4045050);
  const [ot, setOt] = useState(0);
  const [late, setLate] = useState(0);
  const [absent, setAbsent] = useState(0);

  const gross = base + ot;
  const bpjsK = Math.round((settings.bpjsKesehatanEmployee / 100) * base);
  const bpjsT = Math.round((settings.bpjsKetenagakerjaanEmployee / 100) * base);
  const lateDed = settings.isLateDeductionEnabled === true ? late * settings.lateDeductionPerMinute : 0;
  const absDed = absent * settings.absenceDeductionPerDay;
  const net = Math.max(0, gross - bpjsK - bpjsT - lateDed - absDed);

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
      <div className="space-y-3 bg-card p-4 rounded-xl border border-border">
        <p className="text-xs font-bold text-foreground flex items-center gap-1.5">
          <Calculator size={14} className="text-primary" /> Input Simulasi
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {[
            ['Gaji Pokok (Rp)', base, setBase],
            ['Uang Lembur (Rp)', ot, setOt],
            ['Menit Terlambat', late, setLate],
            ['Hari Alfa (Tanpa Ket.)', absent, setAbsent],
          ].map(([label, val, set]) => (
            <div key={label as string} className="space-y-1">
              <Label className="text-xs text-muted-foreground">{label as string}</Label>
              <Input
                type="number"
                className="rounded-xl h-8 text-xs font-mono"
                value={val as number}
                onChange={(e) => (set as (v: number) => void)(Number(e.target.value))}
              />
            </div>
          ))}
        </div>
      </div>

      <div className="bg-muted/30 border border-border rounded-xl p-4 space-y-2.5">
        <div className="flex items-center justify-between border-b border-border pb-2">
          <span className="text-xs font-bold text-foreground">Rincian Perhitungan</span>
          <span className="text-[11px] text-muted-foreground font-medium">Berdasarkan Pengaturan Aktif</span>
        </div>

        {[
          ['Total Penghasilan Bruto', gross, 'text-foreground font-semibold', false],
          [`BPJS Kesehatan (${settings.bpjsKesehatanEmployee}%)`, bpjsK, 'text-red-600', true],
          [`BPJS Ketenagakerjaan (${settings.bpjsKetenagakerjaanEmployee}%)`, bpjsT, 'text-red-600', true],
          ['Potongan Terlambat', lateDed, 'text-amber-600', true],
          ['Potongan Kehadiran (Alfa)', absDed, 'text-amber-600', true],
        ].map(([label, val, cls, neg]) => (
          <div key={label as string} className="flex justify-between text-xs py-0.5 border-b border-border/40">
            <span className="text-muted-foreground">{label as string}</span>
            <span className={`font-mono ${cls as string}`}>
              {neg ? '– ' : ''}
              {fmtRp(val as number)}
            </span>
          </div>
        ))}

        <div className="flex justify-between items-center pt-2 mt-1 border-t border-border">
          <div>
            <span className="font-bold text-foreground text-sm block">Gaji Bersih (Take Home Pay)</span>
            <span className="text-[10px] text-muted-foreground">Yang diterima karyawan</span>
          </div>
          <span className="font-bold text-emerald-700 font-mono text-lg">{fmtRp(net)}</span>
        </div>
      </div>
    </div>
  );
};

// ─── Main Page ────────────────────────────────────────────────────────────────
export const HrmPayrollPage: React.FC = () => {
  const { user } = useHrmAuth();
  const { toast } = useToast();
  const [activeTab, setActiveTab] = useState<'periods' | 'slips' | 'arrears' | 'special-october' | 'profiles' | 'settings' | 'analytics'>('periods');

  const [periods, setPeriods] = useState<PayrollPeriod[]>(() => hrmService.getPayrollPeriods());
  const [slips, setSlips] = useState<PayrollSlip[]>(() => hrmService.getPayrollSlips());
  const [profiles, setProfiles] = useState<EmployeeSalaryProfile[]>(() => hrmService.getSalaryProfiles());
  const [settingsForm, setSettingsForm] = useState<PayrollSettings>(() => hrmService.getPayrollSettings());
  const [loadingBackend, setLoadingBackend] = useState<boolean>(false);
  const [generatingPeriodId, setGeneratingPeriodId] = useState<string | null>(null);
  const [selectedSummaryPeriodId, setSelectedSummaryPeriodId] = useState<string>('');
  const [arrearsRecap, setArrearsRecap] = useState<ArrearsRecapResponse | null>(null);

  const allUsers = useMemo(
    () => hrmService.getUsers().filter((u) => u.isActive && u.roleName !== 'superadmin' && isOfficialFrEmployee(u)),
    []
  );
  const divisions = useMemo(() => hrmService.getDivisions(), []);

  // Slips Tab filters
  const [filterSlipPeriod, setFilterSlipPeriod] = useState('all');
  const [filterSlipGroup, setFilterSlipGroup] = useState<'ALL' | FrpGroupKey>('ALL');
  const [filterDivision, setFilterDivision] = useState('all');
  const [filterSlipStatus, setFilterSlipStatus] = useState('all');
  const [slipSearch, setSlipSearch] = useState('');

  // Profiles Tab filters
  const [profileSearch, setProfileSearch] = useState('');
  const [profileGroupFilter, setProfileGroupFilter] = useState<'ALL' | FrpGroupKey>('ALL');
  const [profileDivFilter, setProfileDivFilter] = useState('all');

  // Analytics Tab group filter (Shipment / Rumah Tangga / Karyawan Tetap)
  const [analyticsGroupFilter, setAnalyticsGroupFilter] = useState<'ALL' | FrpGroupKey>('ALL');
  const [timeSheetModalOpen, setTimeSheetModalOpen] = useState(false);
  const [timeSheetInitialGroup, setTimeSheetInitialGroup] = useState<TimeSheetGroupOption>('SHIPMENT');
  const [liveMonthAttendances, setLiveMonthAttendances] = useState<any[]>([]);
  const [liveMonthOvertimes, setLiveMonthOvertimes] = useState<any[]>([]);
  const [liveMonthSyncedAt, setLiveMonthSyncedAt] = useState<string>('');
  const [timesheetAttSummary, setTimesheetAttSummary] = useState<Record<string, { totalHadir: number; countA: number; countSK: number; countI: number; countCT: number }>>({});
  useKaryawanTetapWorkdays();

  const openMonthlyTimeSheet = (grp: TimeSheetGroupOption) => {
    setTimeSheetInitialGroup(grp);
    setTimeSheetModalOpen(true);
  };

  const [createPeriodOpen, setCreatePeriodOpen] = useState(false);
  const [createMonth, setCreateMonth] = useState(new Date().getMonth() + 1);
  const [createYear, setCreateYear] = useState(new Date().getFullYear());
  const [printSlip, setPrintSlip] = useState<PayrollSlip | null>(null);
  const [profileUser, setProfileUser] = useState<{ id: string; name: string } | null>(null);
  const [editingBpjsKelSlipId, setEditingBpjsKelSlipId] = useState<string | null>(null);
  const [editingBpjsKelValue, setEditingBpjsKelValue] = useState<string>('0');
  const [savingBpjsKel, setSavingBpjsKel] = useState(false);

  const handleSaveBpjsKeluarga = async (slip: PayrollSlip) => {
    const amount = Math.max(0, Math.round(Number(String(editingBpjsKelValue || '0').replace(/[^\d]/g, '')) || 0));
    setSavingBpjsKel(true);
    try {
      await api.put(`/payroll/slips/${slip.id}/bpjs-keluarga`, { amount });
      toast({
        title: 'BPJS Kesehatan Keluarga Disimpan',
        description: `Potongan BPJS Kes. Keluarga ${slip.userName} (${slip.periodLabel}) diperbarui menjadi ${fmtRp(amount)}.`,
      });
      setEditingBpjsKelSlipId(null);
      await loadAllPayrollFromBackend(false);
    } catch (err: any) {
      toast({
        title: 'Gagal Menyimpan BPJS Keluarga',
        description: err?.message || 'Terjadi kesalahan saat menyimpan ke server.',
        variant: 'destructive',
      });
    } finally {
      setSavingBpjsKel(false);
    }
  };

  const loadAllPayrollFromBackend = useCallback(async (showToast = false) => {
    setLoadingBackend(true);
    try {
      const [periodsRes, slipsRes, profilesRes] = await Promise.all([
        api.get<{ success: boolean; data: any[] }>('/payroll/periods').catch(() => null),
        api.get<{ success: boolean; data: any[] }>('/payroll/slips').catch(() => null),
        api.get<{ success: boolean; data: any[] }>('/payroll/profiles').catch(() => null),
      ]);

      let nextPeriods: PayrollPeriod[] = hrmService.getPayrollPeriods();
      if (periodsRes?.success && Array.isArray(periodsRes.data)) {
        nextPeriods = periodsRes.data.map((p: any) => ({
          id: p.id,
          month: Number(p.month),
          year: Number(p.year),
          periodLabel: p.period_label || `${MONTH_NAMES[(Number(p.month) || 1) - 1]} ${p.year}`,
          startDate: p.start_date ? String(p.start_date).slice(0, 10) : '',
          endDate: p.end_date ? String(p.end_date).slice(0, 10) : '',
          status: (p.status || 'draft') as PayrollPeriod['status'],
          totalEmployees: Number(p.actual_slip_count || p.total_employees || 0),
          totalGross: Number(p.total_gross || 0),
          totalDeductions: Number(p.total_deductions || 0),
          totalNet: Number(p.total_net || 0),
          createdBy: p.created_by || '',
          createdAt: p.created_at || new Date().toISOString(),
          approvedBy: p.approved_by || undefined,
          paidAt: p.paid_at || undefined,
        }));
        localStorage.setItem('hrm_payroll_periods', JSON.stringify(nextPeriods));
        setPeriods(nextPeriods);
      }

      if (slipsRes?.success && Array.isArray(slipsRes.data)) {
        const mappedSlips: PayrollSlip[] = slipsRes.data.map((s: any) => ({
          id: s.id,
          periodId: s.period_id,
          periodLabel: s.period_label || '',
          userId: s.user_id,
          userName: s.employee_name || s.user_name || '-',
          userNip: s.employee_nip || s.user_nip || '-',
          divisionId: s.division_id || undefined,
          divisionName: s.division_name || '-',
          operationalGroup: resolveFrpGroup({
            operationalGroup: s.operational_group,
            nip: s.employee_nip,
            fullName: s.employee_name,
            divisionName: s.division_name,
          }),
          employeeType: (s.employee_type || 'kontrak') as any,
          bankName: s.bank_name || 'Bank Mandiri',
          bankAccount: s.bank_account_number || '-',
          bankAccountName: s.bank_account_holder || s.employee_name || '-',
          baseSalary: Number(s.base_salary || 0),
          positionAllowance: Number(s.position_allowance || 0),
          transportAllowance: Number(s.transport_allowance || 0),
          mealAllowance: Number(s.meal_allowance || 0),
          housingAllowance: 0,
          healthAllowance: 0,
          otherAllowances: (() => {
            const arr = Array.isArray(s.other_allowances) ? [...s.other_allowances] : [];
            const pes = Number(s.pesangon_amount || 0);
            if (pes > 0 && !arr.some((a: any) => String(a?.name || '').toLowerCase().includes('pesangon'))) {
              arr.unshift({ name: s.pesangon_label || 'Pesangon', amount: pes });
            }
            return arr;
          })(),
          overtimePay: Number(s.total_overtime_pay || 0),
          overtimeHours: 0,
          grossIncome: Number(s.gross_income || 0),
          lateDeduction: Number(s.late_deduction || 0),
          absenceDeduction: Number(s.absence_deduction || 0),
          bpjsKesehatan: Number(s.bpjs_kesehatan_deduction || 0),
          bpjsKetenagakerjaan: Number(s.bpjs_ketenagakerjaan_deduction || 0),
          pph21: 0,
          otherDeductions: [
            ...(Number(s.bpjs_kesehatan_keluarga_deduction || 0) > 0
              ? [{ name: 'BPJS Kesehatan Keluarga', amount: Number(s.bpjs_kesehatan_keluarga_deduction) }]
              : []),
            ...(Number(s.arrears_absence_deduction || 0) > 0
              ? [{ name: `Mangkir (${Number(s.arrears_absence_days || 0)} Hari)`, amount: Number(s.arrears_absence_deduction) }]
              : []),
          ],
          panjarDeduction: Number(s.panjar_deduction || 0),
          totalDeductions: Number(s.total_deductions || 0),
          netSalary: Number(s.net_salary || 0),
          workingDays: 22,
          presentDays: 22,
          lateCount: 0,
          totalLateMinutes: 0,
          absentCount: Number(s.alpa_days || 0),
          leaveDays: 0,
          status: (s.status || 'draft') as PayrollSlip['status'],
          publishedToEmployee: Boolean(s.published_to_employee),
          requestedByEmployee: Boolean(s.requested_by_employee),
          requestReason: s.request_reason || undefined,
          paidAt: s.paid_at || undefined,
          createdAt: s.created_at || new Date().toISOString(),
        }));
        localStorage.setItem('hrm_payroll_slips', JSON.stringify(mappedSlips));
        setSlips(mappedSlips);
      }

      if (profilesRes?.success && Array.isArray(profilesRes.data)) {
        const mappedProfiles: EmployeeSalaryProfile[] = profilesRes.data.map((sp: any) => ({
          id: sp.id,
          userId: sp.user_id,
          baseSalary: Number(sp.base_salary) || 0,
          positionAllowance: 0,
          transportAllowance: 0,
          mealAllowance: 0,
          housingAllowance: 0,
          healthAllowance: 0,
          otherAllowances: [],
          taxSetting: (sp.tax_setting || 'gross') as any,
          employeeType: (sp.employee_type || 'tetap') as any,
          bankName: sp.bank_name || '',
          bankAccount: sp.bank_account_number || '',
          bankAccountName: sp.bank_account_holder || '',
          effectiveDate: sp.effective_date ? new Date(sp.effective_date).toISOString().split('T')[0] : '',
          updatedAt: sp.updated_at,
        }));
        localStorage.setItem('hrm_payroll_salary_profiles', JSON.stringify(mappedProfiles));
        setProfiles(mappedProfiles);
      }

      // Auto-select latest populated period (e.g., November 2026) on first load
      if (nextPeriods.length > 0) {
        const bestPeriod =
          nextPeriods.find((p) => p.totalEmployees > 0 || p.totalNet > 0) || nextPeriods[0];
        setSelectedSummaryPeriodId((prev) =>
          prev && nextPeriods.some((p) => p.id === prev) ? prev : bestPeriod.id
        );
        setFilterSlipPeriod((prev) =>
          prev === 'all' ? bestPeriod.id : prev
        );
      }

      if (showToast) {
        toast({
          title: 'Data Tersinkronisasi',
          description: 'Periode gaji, slip, dan lembur bulan mundur (N-1) telah disegarkan dari PostgreSQL.',
        });
      }
    } catch (err) {
      console.warn('[HrmPayrollPage] Error syncing payroll from backend:', err);
    } finally {
      setLoadingBackend(false);
    }
  }, [toast]);

  useEffect(() => {
    loadAllPayrollFromBackend(false);
  }, [loadAllPayrollFromBackend]);

  // Active summary period & its YYYY-MM key
  const activeSummaryPeriod = useMemo(() => {
    if (!periods.length) return null;
    return (
      periods.find((p) => p.id === selectedSummaryPeriodId) ||
      periods.find((p) => p.totalEmployees > 0 || p.totalNet > 0) ||
      periods[0]
    );
  }, [periods, selectedSummaryPeriodId]);

  const activePeriodYm = useMemo(() => {
    if (!activeSummaryPeriod) {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    }
    return `${activeSummaryPeriod.year}-${String(activeSummaryPeriod.month).padStart(2, '0')}`;
  }, [activeSummaryPeriod]);

  const sourceOvertimeLabel = useMemo(() => {
    if (arrearsRecap?.sourceOvertimeMonth) {
      const [y, m] = arrearsRecap.sourceOvertimeMonth.split('-');
      return `${MONTH_NAMES[(parseInt(m, 10) || 1) - 1]} ${y}`;
    }
    if (!activeSummaryPeriod) return '-';
    const prevDate = new Date(activeSummaryPeriod.year, activeSummaryPeriod.month - 2, 1);
    return `${MONTH_NAMES[prevDate.getMonth()]} ${prevDate.getFullYear()}`;
  }, [arrearsRecap, activeSummaryPeriod]);

  // Fetch N-1 Arrears Overtime Recap whenever activePeriodYm changes
  useEffect(() => {
    let cancelled = false;
    const fetchArrears = async () => {
      try {
        const res: any = await api.get(
          `/overtime/payroll-arrears-recap?payrollMonth=${encodeURIComponent(activePeriodYm)}`
        );
        if (!cancelled && res?.success && res.data) {
          setArrearsRecap(res.data);
        }
      } catch {
        // non-blocking
      }
    };
    fetchArrears();
    return () => {
      cancelled = true;
    };
  }, [activePeriodYm]);

  // Map overtime paidHours per userId from arrearsRecap for active period slips
  const arrearsHoursByUserId = useMemo(() => {
    const map = new Map<string, { rawHours: number; paidHours: number; calculatedPay: number }>();
    if (arrearsRecap?.employees) {
      for (const e of arrearsRecap.employees) {
        map.set(e.userId, {
          rawHours: Number(e.rawApprovedHours || 0),
          paidHours: Number(e.paidHours || 0),
          calculatedPay: Number(e.calculatedPay || 0),
        });
      }
    }
    return map;
  }, [arrearsRecap]);

  // Slips belonging to activeSummaryPeriod
  const activePeriodSlips = useMemo(() => {
    if (!activeSummaryPeriod) return [];
    return slips.filter((s) => s.periodId === activeSummaryPeriod.id);
  }, [slips, activeSummaryPeriod]);

  // Active users count per group
  const activeUserGroupCounts = useMemo(() => {
    const counts = { SHIPMENT: 0, 'RUMAH TANGGA': 0, 'KARYAWAN TETAP': 0 };
    for (const u of allUsers) {
      counts[resolveFrpGroup(u)]++;
    }
    return counts;
  }, [allUsers]);

  // Profiles owned by active users only (avoids 91/83 mismatch)
  const activeUserIdsSet = useMemo(() => new Set(allUsers.map((u) => u.id)), [allUsers]);
  const activeProfilesCount = useMemo(
    () => profiles.filter((p) => activeUserIdsSet.has(p.userId)).length,
    [profiles, activeUserIdsSet]
  );

  // Per-group breakdown for activeSummaryPeriod
  const groupPayrollSummary = useMemo(() => {
    const makeEmpty = () => ({
      count: 0,
      baseSalary: 0,
      overtimePay: 0,
      grossIncome: 0,
      totalDeductions: 0,
      netSalary: 0,
      rawHours: 0,
      paidHours: 0,
      withOvertimeCount: 0,
    });
    const groups: Record<FrpGroupKey, ReturnType<typeof makeEmpty>> = {
      SHIPMENT: makeEmpty(),
      'RUMAH TANGGA': makeEmpty(),
      'KARYAWAN TETAP': makeEmpty(),
    };

    for (const s of activePeriodSlips) {
      const grp = resolveFrpGroup(s);
      const bucket = groups[grp];
      bucket.count += 1;
      bucket.baseSalary += Number(s.baseSalary || 0);
      bucket.overtimePay += Number(s.overtimePay || 0);
      bucket.grossIncome += Number(s.grossIncome || 0);
      bucket.totalDeductions += Number(s.totalDeductions || 0);
      bucket.netSalary += Number(s.netSalary || 0);
      if (Number(s.overtimePay || 0) > 0) bucket.withOvertimeCount += 1;
    }

    // Attach N-1 hours from arrearsRecap (and use arrears overtimePay when slips not yet generated)
    if (arrearsRecap?.totals) {
      groups.SHIPMENT.rawHours = Number(arrearsRecap.totals.shipment?.totalRawHours || 0);
      groups.SHIPMENT.paidHours = Number(arrearsRecap.totals.shipment?.totalPaidHours || 0);
      groups['RUMAH TANGGA'].rawHours = Number(arrearsRecap.totals.rumahTangga?.totalRawHours || 0);
      groups['RUMAH TANGGA'].paidHours = Number(arrearsRecap.totals.rumahTangga?.totalPaidHours || 0);
      if (activePeriodSlips.length === 0) {
        groups.SHIPMENT.overtimePay = Number(arrearsRecap.totals.shipment?.totalPay || 0);
        groups.SHIPMENT.withOvertimeCount = Number(arrearsRecap.totals.shipment?.withOvertimeCount || 0);
        groups['RUMAH TANGGA'].overtimePay = Number(arrearsRecap.totals.rumahTangga?.totalPay || 0);
        groups['RUMAH TANGGA'].withOvertimeCount = Number(arrearsRecap.totals.rumahTangga?.withOvertimeCount || 0);
      }
    }

    const totalBase = groups.SHIPMENT.baseSalary + groups['RUMAH TANGGA'].baseSalary + groups['KARYAWAN TETAP'].baseSalary;
    const totalOt = groups.SHIPMENT.overtimePay + groups['RUMAH TANGGA'].overtimePay;
    const totalGross = groups.SHIPMENT.grossIncome + groups['RUMAH TANGGA'].grossIncome + groups['KARYAWAN TETAP'].grossIncome;
    const totalDed = groups.SHIPMENT.totalDeductions + groups['RUMAH TANGGA'].totalDeductions + groups['KARYAWAN TETAP'].totalDeductions;
    const totalNet = groups.SHIPMENT.netSalary + groups['RUMAH TANGGA'].netSalary + groups['KARYAWAN TETAP'].netSalary;
    const totalPaidHours = groups.SHIPMENT.paidHours + groups['RUMAH TANGGA'].paidHours;
    const totalRawHours = groups.SHIPMENT.rawHours + groups['RUMAH TANGGA'].rawHours;

    return {
      groups,
      totalSlips: activePeriodSlips.length,
      totalBase,
      totalOt,
      totalGross,
      totalDed,
      totalNet,
      totalPaidHours,
      totalRawHours,
      avgNet: activePeriodSlips.length > 0 ? Math.round(totalNet / activePeriodSlips.length) : 0,
    };
  }, [activePeriodSlips, arrearsRecap]);

  // Analytics computed directly from real PostgreSQL periods & slips — grouped strictly by 3 Official FRP Groups
  const analytics = useMemo(() => {
    const GROUP_META: Array<{ key: FrpGroupKey; code: string; name: string; subtitle: string }> = [
      { key: 'SHIPMENT', code: 'SHP', name: 'Shipment', subtitle: 'Personil Lapangan (FR07034–FR07080)' },
      { key: 'RUMAH TANGGA', code: 'RTG', name: 'Rumah Tangga', subtitle: 'Wisma Biring Ere (FR07001–FR07033)' },
      { key: 'KARYAWAN TETAP', code: 'KTP', name: 'Karyawan Tetap', subtitle: 'Petugas Khusus Pimpinan (Non-Lembur)' },
    ];

    const trend = [...periods]
      .filter((p) => p.totalNet > 0)
      .sort((a, b) => a.year - b.year || a.month - b.month)
      .slice(-6)
      .map((p) => {
        const periodSlips = slips.filter((s) => s.periodId === p.id);
        const byGroup: Record<FrpGroupKey, { count: number; net: number; gross: number }> = {
          SHIPMENT: { count: 0, net: 0, gross: 0 },
          'RUMAH TANGGA': { count: 0, net: 0, gross: 0 },
          'KARYAWAN TETAP': { count: 0, net: 0, gross: 0 },
        };
        for (const s of periodSlips) {
          const grp = resolveFrpGroup(s);
          byGroup[grp].count += 1;
          byGroup[grp].net += Number(s.netSalary || 0);
          byGroup[grp].gross += Number(s.grossIncome || 0);
        }
        const totalSlipNet = byGroup.SHIPMENT.net + byGroup['RUMAH TANGGA'].net + byGroup['KARYAWAN TETAP'].net;
        const net =
          analyticsGroupFilter === 'ALL'
            ? totalSlipNet > 0
              ? totalSlipNet
              : p.totalNet
            : byGroup[analyticsGroupFilter].net;
        const gross =
          analyticsGroupFilter === 'ALL' ? p.totalGross : byGroup[analyticsGroupFilter].gross;
        const count =
          analyticsGroupFilter === 'ALL' ? periodSlips.length : byGroup[analyticsGroupFilter].count;
        return {
          periodId: p.id,
          label: p.periodLabel,
          net,
          gross,
          count,
          byGroup,
        };
      });

    const groupAcc: Record<
      FrpGroupKey,
      {
        count: number;
        totalBase: number;
        totalOvertime: number;
        totalGross: number;
        totalDeductions: number;
        totalNet: number;
      }
    > = {
      SHIPMENT: { count: 0, totalBase: 0, totalOvertime: 0, totalGross: 0, totalDeductions: 0, totalNet: 0 },
      'RUMAH TANGGA': { count: 0, totalBase: 0, totalOvertime: 0, totalGross: 0, totalDeductions: 0, totalNet: 0 },
      'KARYAWAN TETAP': { count: 0, totalBase: 0, totalOvertime: 0, totalGross: 0, totalDeductions: 0, totalNet: 0 },
    };

    for (const s of activePeriodSlips) {
      const grp = resolveFrpGroup(s);
      const cur = groupAcc[grp];
      cur.count += 1;
      cur.totalBase += Number(s.baseSalary || 0);
      cur.totalOvertime += grp === 'KARYAWAN TETAP' ? 0 : Number(s.overtimePay || 0);
      cur.totalGross += Number(s.grossIncome || 0);
      cur.totalDeductions += Number(s.totalDeductions || 0);
      cur.totalNet += Number(s.netSalary || 0);
    }

    const grandTotalNet =
      groupAcc.SHIPMENT.totalNet + groupAcc['RUMAH TANGGA'].totalNet + groupAcc['KARYAWAN TETAP'].totalNet;

    const groupBreakdown = GROUP_META.map((meta) => {
      const acc = groupAcc[meta.key];
      const sharePct = grandTotalNet > 0 ? Math.round((acc.totalNet / grandTotalNet) * 1000) / 10 : 0;
      return {
        ...meta,
        ...acc,
        sharePct,
      };
    });

    const grandTotal = {
      count: groupBreakdown.reduce((s, g) => s + g.count, 0),
      totalBase: groupBreakdown.reduce((s, g) => s + g.totalBase, 0),
      totalOvertime: groupBreakdown.reduce((s, g) => s + g.totalOvertime, 0),
      totalGross: groupBreakdown.reduce((s, g) => s + g.totalGross, 0),
      totalDeductions: groupBreakdown.reduce((s, g) => s + g.totalDeductions, 0),
      totalNet: grandTotalNet,
    };

    return { trend, groupBreakdown, grandTotal };
  }, [periods, slips, activePeriodSlips, analyticsGroupFilter]);

  // Sinkronisasi Real-Time Presensi & Lembur Bulan Berjalan untuk 3 Kartu Kelompok (Lampiran II)
  const loadLiveMonthGroupData = useCallback(async (ym: string) => {
    if (!ym) return;
    const ts = Date.now();
    try {
      const [aRes, oRes, tsRes] = await Promise.all([
        api.get<{ success: boolean; data: any[] }>(`/attendances?month=${ym}&_t=${ts}`).catch(() => null),
        api.get<{ success: boolean; data: any[] }>(`/overtime?month=${ym}&_t=${ts}`).catch(() => null),
        api.get<{ success: boolean; data: { byUserId: Record<string, any> } }>(`/timesheet/attendance-summary?month=${ym}&_t=${ts}`).catch(() => null),
      ]);
      if (aRes?.success && Array.isArray(aRes.data)) setLiveMonthAttendances(aRes.data);
      if (oRes?.success && Array.isArray(oRes.data)) setLiveMonthOvertimes(oRes.data);
      if (tsRes?.success && tsRes.data?.byUserId) setTimesheetAttSummary(tsRes.data.byUserId);
      setLiveMonthSyncedAt(
        new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      );
    } catch {
      // ignore transient network warn
    }
  }, []);

  useEffect(() => {
    loadLiveMonthGroupData(activePeriodYm);
    const onSync = () => loadLiveMonthGroupData(activePeriodYm);
    window.addEventListener('hrm_attendance_updated', onSync);
    window.addEventListener('hrm_overtime_updated', onSync);
    window.addEventListener('hrm_data_updated', onSync);
    return () => {
      window.removeEventListener('hrm_attendance_updated', onSync);
      window.removeEventListener('hrm_overtime_updated', onSync);
      window.removeEventListener('hrm_data_updated', onSync);
    };
  }, [activePeriodYm, loadLiveMonthGroupData]);

  // Statistik presensi per karyawan (HK, A, SK, I, CT, total menit telat) untuk bulan periode aktif
  const attendanceStatsByUser = useMemo(() => {
    const lateByUser: Record<string, number> = {};
    const fallbackByUser: Record<string, { totalHadir: number; countA: number; countSK: number; countI: number; countCT: number }> = {};
    for (const a of liveMonthAttendances) {
      const uid = a.userId || a.user_id;
      if (!uid) continue;
      const dt = String(a.attendanceDateStr || a.attendance_date || a.attendanceDate || a.date || '').slice(0, 7);
      if (dt && dt !== activePeriodYm) continue;
      const lm = Number(a.lateMinutes ?? a.late_minutes ?? 0);
      if (lm > 0) lateByUser[uid] = (lateByUser[uid] || 0) + lm;
      if (!timesheetAttSummary[uid]) {
        if (!fallbackByUser[uid]) fallbackByUser[uid] = { totalHadir: 0, countA: 0, countSK: 0, countI: 0, countCT: 0 };
        const st = String(a.status || '').toLowerCase().trim();
        const dtDay = String(a.attendanceDateStr || a.attendance_date || a.attendanceDate || a.date || '').slice(0, 10);
        if (dtDay >= `${activePeriodYm}-01`) {
          if (st === 'cuti' || st.includes('cuti')) fallbackByUser[uid].countCT += 1;
          else if (st === 'sakit' || st.includes('sakit')) fallbackByUser[uid].countSK += 1;
          else if (st === 'izin' || st.includes('izin')) fallbackByUser[uid].countI += 1;
          else if (st === 'mangkir' || st === 'alpa' || st === 'alfa') fallbackByUser[uid].countA += 1;
          else if (st === 'hadir' || st === 'terlambat' || st === 'present' || a.clock_in || a.clockIn) fallbackByUser[uid].totalHadir += 1;
        }
      }
    }
    const out: Record<string, { totalHadir: number; countA: number; countSK: number; countI: number; countCT: number; totalLateMinutes: number }> = {};
    const keys = new Set([...Object.keys(timesheetAttSummary), ...Object.keys(lateByUser), ...Object.keys(fallbackByUser)]);
    for (const uid of keys) {
      const s = timesheetAttSummary[uid];
      const fb = fallbackByUser[uid];
      out[uid] = {
        totalHadir: s ? s.totalHadir : fb ? fb.totalHadir : 0,
        countA: s ? s.countA : fb ? fb.countA : 0,
        countSK: s ? s.countSK : fb ? fb.countSK : 0,
        countI: s ? s.countI : fb ? fb.countI : 0,
        countCT: s ? s.countCT : fb ? fb.countCT : 0,
        totalLateMinutes: lateByUser[uid] || 0,
      };
    }
    return out;
  }, [timesheetAttSummary, liveMonthAttendances, activePeriodYm]);

  const resolveSlipWorkdays = useCallback(
    (slip: PayrollSlip) => {
      const l1 = attendanceStatsByUser[slip.userId];
      const grp = resolveFrpGroup(slip);
      if (grp === 'KARYAWAN TETAP') {
        return getKaryawanTetapWorkdays(slip.userId, activePeriodYm, l1?.totalHadir ?? 0);
      }
      return l1 ? l1.totalHadir : 0;
    },
    [attendanceStatsByUser, activePeriodYm]
  );

  // Ringkasan Real-Time per 3 Kelompok Resmi (Presensi + Lembur + Potongan + Gaji Bersih)
  const liveGroupCardsData = useMemo(() => {
    const map: Record<
      FrpGroupKey,
      {
        count: number;
        totalHadir: number;
        totalLateMins: number;
        latePenalty: number;
        otHours: number;
        otPay: number;
        totalDeductions: number;
        totalNet: number;
      }
    > = {
      SHIPMENT: { count: 0, totalHadir: 0, totalLateMins: 0, latePenalty: 0, otHours: 0, otPay: 0, totalDeductions: 0, totalNet: 0 },
      'RUMAH TANGGA': { count: 0, totalHadir: 0, totalLateMins: 0, latePenalty: 0, otHours: 0, otPay: 0, totalDeductions: 0, totalNet: 0 },
      'KARYAWAN TETAP': { count: 0, totalHadir: 0, totalLateMins: 0, latePenalty: 0, otHours: 0, otPay: 0, totalDeductions: 0, totalNet: 0 },
    };

    for (const g of analytics.groupBreakdown) {
      map[g.key].count = g.count;
      map[g.key].totalDeductions = g.totalDeductions;
      map[g.key].totalNet = g.totalNet;
    }

    // Hitung presensi & keterlambatan (potongan telat HANYA untuk 3 Karyawan Tetap)
    for (const a of liveMonthAttendances) {
      const grp = resolveFrpGroup({
        nip: a.userNip || a.user_nip,
        fullName: a.userName || a.user_name,
        divisionName: a.division_name || a.divisionName,
      });
      const st = String(a.status || '').toLowerCase();
      const dt = String(a.attendanceDateStr || a.attendance_date || a.attendanceDate || '').slice(0, 10);
      if (st === 'hadir' || st === 'terlambat' || st === 'present' || a.clock_in || a.clockIn) {
        map[grp].totalHadir += 1;
        if (grp === 'KARYAWAN TETAP' && dt >= '2026-10-03') {
          const lm = Number(a.late_minutes ?? a.lateMinutes ?? 0);
          if (lm > 0) {
            map[grp].totalLateMins += lm;
            map[grp].latePenalty += lm * 1000;
          }
        }
      }
    }

    // Hitung lembur dibayarkan pada periode gaji N (bersumber dari N-1 via arrearsRecap bila tersedia)
    if (arrearsRecap?.employees && arrearsRecap.employees.length > 0) {
      for (const e of arrearsRecap.employees) {
        const grp = resolveFrpGroup({
          nip: e.nip,
          fullName: e.fullName,
          divisionName: e.divisionName,
        });
        if (grp === 'KARYAWAN TETAP') continue;
        map[grp].otHours += Number(e.rawApprovedHours || 0);
        map[grp].otPay += Number(e.calculatedPay || 0);
      }
    } else {
      for (const o of liveMonthOvertimes) {
        const st = String(o.status || '').toLowerCase();
        if (st !== 'approved' && !o.assignedByAdmin && !o.isManualAdmin) continue;
        const grp = resolveFrpGroup({
          nip: o.userNip || o.user_nip,
          fullName: o.userName || o.user_name,
          divisionName: o.division_name || o.divisionName,
        });
        if (grp === 'KARYAWAN TETAP') continue;
        map[grp].otHours += Number(o.approvedHours ?? o.approved_hours ?? o.durationHours ?? o.duration_hours ?? 0);
        map[grp].otPay += Number(o.compensation_amount ?? o.compensationAmount ?? o.total_pay ?? o.totalPay ?? 0);
      }
    }

    return map;
  }, [analytics.groupBreakdown, liveMonthAttendances, liveMonthOvertimes, arrearsRecap]);

  const refresh = useCallback(() => {
    setSettingsForm(hrmService.getPayrollSettings());
    loadAllPayrollFromBackend(true);
  }, [loadAllPayrollFromBackend]);

  const filteredSlips = useMemo(() => {
    let s = slips;
    if (filterSlipPeriod !== 'all') s = s.filter((sl) => sl.periodId === filterSlipPeriod);
    if (filterSlipGroup !== 'ALL') s = s.filter((sl) => resolveFrpGroup(sl) === filterSlipGroup);
    if (filterDivision !== 'all') s = s.filter((sl) => sl.divisionId === filterDivision || sl.divisionName === filterDivision);
    if (filterSlipStatus !== 'all') s = s.filter((sl) => sl.status === filterSlipStatus);
    if (slipSearch.trim()) {
      const q = slipSearch.toLowerCase();
      s = s.filter((sl) => sl.userName.toLowerCase().includes(q) || sl.userNip.toLowerCase().includes(q));
    }
    return [...s].sort((a, b) => {
      const nipA = (a.userNip || '').trim();
      const nipB = (b.userNip || '').trim();
      if (nipA && nipB) {
        const cmp = nipA.localeCompare(nipB, undefined, { numeric: true, sensitivity: 'base' });
        if (cmp !== 0) return cmp;
      }
      return (a.userName || '').localeCompare(b.userName || '');
    });
  }, [slips, filterSlipPeriod, filterSlipGroup, filterDivision, filterSlipStatus, slipSearch]);

  const pendingRequests = useMemo(() => {
    return slips.filter((s) => s.requestedByEmployee && !s.publishedToEmployee);
  }, [slips]);

  const handleTogglePublish = async (slip: PayrollSlip) => {
    const nextState = !slip.publishedToEmployee;
    try {
      await api.put(`/payroll/slips/${slip.id}/publish`, { published: nextState });
    } catch {
      // fallback local
    }
    hrmService.togglePublishPayrollSlip(slip.id, nextState);
    toast({
      title: nextState ? 'Slip Diaktifkan di PWA' : 'Slip Dikunci dari PWA',
      description: nextState
        ? `Slip gaji ${slip.userName} (${slip.periodLabel}) sekarang DAPAT DILIHAT di PWA mobile karyawan.`
        : `Slip gaji ${slip.userName} (${slip.periodLabel}) sekarang DITUTUP dari PWA mobile karyawan.`,
    });
    await loadAllPayrollFromBackend(false);
  };

  const handleBulkPublish = async (published: boolean) => {
    if (filterSlipPeriod === 'all') {
      toast({
        title: 'Pilih Periode',
        description: 'Silakan pilih periode spesifik pada filter sebelum mengubah akses PWA secara massal.',
        variant: 'destructive',
      });
      return;
    }
    try {
      await api.post('/payroll/slips/bulk-publish', { periodId: filterSlipPeriod, published });
    } catch {
      // fallback local
    }
    const count = hrmService.bulkTogglePublishPayrollSlips(filterSlipPeriod, published);
    toast({
      title: published ? 'Akses PWA Diaktifkan' : 'Akses PWA Dikunci',
      description: `${count || filteredSlips.length} slip gaji periode terpilih berhasil ${published ? 'diaktifkan ke' : 'dikunci dari'} PWA mobile karyawan.`,
    });
    await loadAllPayrollFromBackend(false);
  };

  const filteredUsers = useMemo(() => {
    let u = allUsers;
    if (profileGroupFilter !== 'ALL') {
      u = u.filter((usr) => resolveFrpGroup(usr) === profileGroupFilter);
    }
    if (profileDivFilter !== 'all') {
      u = u.filter((usr) => usr.divisionId === profileDivFilter || usr.divisionName === profileDivFilter);
    }
    if (profileSearch.trim()) {
      const q = profileSearch.toLowerCase();
      u = u.filter((usr) => usr.fullName.toLowerCase().includes(q) || usr.nip.toLowerCase().includes(q));
    }
    return [...u].sort((a, b) => {
      const nipA = (a.nip || '').trim();
      const nipB = (b.nip || '').trim();
      if (nipA && nipB) {
        const cmp = nipA.localeCompare(nipB, undefined, { numeric: true, sensitivity: 'base' });
        if (cmp !== 0) return cmp;
      }
      return (a.fullName || '').localeCompare(b.fullName || '');
    });
  }, [allUsers, profileGroupFilter, profileDivFilter, profileSearch]);

  const handleCreatePeriod = async () => {
    try {
      const res: any = await api.post('/payroll/periods', { month: createMonth, year: createYear });
      try {
        hrmService.createPayrollPeriod(createMonth, createYear);
      } catch {
        // ignore if already exists in local cache
      }
      toast({
        title: 'Periode Berhasil Dibuat',
        description: `Periode ${MONTH_NAMES[createMonth - 1]} ${createYear} telah aktif & tersinkron ke PostgreSQL.`,
      });
      setCreatePeriodOpen(false);
      await loadAllPayrollFromBackend(false);
      if (res?.data?.id) {
        setSelectedSummaryPeriodId(res.data.id);
      }
    } catch (e: any) {
      toast({ title: 'Gagal membuat periode', description: e.message, variant: 'destructive' });
    }
  };

  const handleGenerateSlips = async (periodId: string) => {
    const targetPeriod = periods.find((pr) => pr.id === periodId);
    if (!targetPeriod) return;
    setGeneratingPeriodId(periodId);
    try {
      const pRes: any = await api.post('/payroll/periods', {
        month: targetPeriod.month,
        year: targetPeriod.year,
      });
      const dbPeriodId = pRes?.data?.id || periodId;
      const gRes: any = await api.post(`/payroll/periods/${dbPeriodId}/generate`, {
        month: targetPeriod.month,
        year: targetPeriod.year,
      });
      if (!gRes?.success) {
        throw new Error(gRes?.error || 'Gagal generate slip di server');
      }
      const d = gRes.data || {};
      toast({
        title: 'Slip Gaji Tersinkron ke PostgreSQL',
        description: `${d.totalEmployees || 83} slip ${targetPeriod.periodLabel} selesai dihitung (Lembur ${d.sourceOvertimeMonth || 'N-1'}: ${fmtRp(d.totalOvertimePay || 0)}).`,
      });
      await loadAllPayrollFromBackend(false);
      setSelectedSummaryPeriodId(dbPeriodId);
      setFilterSlipPeriod(dbPeriodId);
      setActiveTab('slips');
    } catch (e: any) {
      toast({ title: 'Gagal membuat slip gaji', description: e.message, variant: 'destructive' });
    } finally {
      setGeneratingPeriodId(null);
    }
  };

  const handlePeriodStatus = async (id: string, status: any) => {
    try {
      hrmService.updatePayrollPeriodStatus(id, status, user?.id);
      if (status === 'paid') {
        const targetPeriod = periods.find((pr) => pr.id === id);
        if (targetPeriod) {
          const pRes: any = await api.post('/payroll/periods', { month: targetPeriod.month, year: targetPeriod.year });
          const dbPeriodId = pRes?.data?.id || id;
          await api.post(`/payroll/periods/${dbPeriodId}/mark-paid`, {});
        }
      }
      toast({ title: `Status periode diperbarui: ${String(status).toUpperCase()}` });
      await loadAllPayrollFromBackend(false);
    } catch (e: any) {
      toast({ title: 'Gagal mengubah status', description: e.message, variant: 'destructive' });
    }
  };

  const handleDeletePeriod = (id: string) => {
    sonnerToast.warning('Apakah Anda yakin ingin menghapus periode ini? Semua slip yang terkait akan dihapus.', {
      action: {
        label: 'Hapus',
        onClick: () => {
          hrmService.deletePayrollPeriod(id);
          toast({ title: 'Periode berhasil dihapus' });
          loadAllPayrollFromBackend(false);
        },
      },
    });
  };

  const handleSaveSettings = () => {
    hrmService.updatePayrollSettings(settingsForm);
    toast({ title: 'Pengaturan tersimpan', description: 'Aturan pemotongan dan BPJS berhasil diperbarui.' });
  };

  const handleExportCsv = () => {
    const headers = ['No', 'NIP', 'Nama', 'Kelompok', 'Divisi', 'Periode', 'Gaji Pokok', 'Lembur (N-1)', 'Total Bruto', 'Total Potongan', 'Gaji Netto', 'Status'];
    const rows = filteredSlips.map((sl, idx) => [
      idx + 1,
      sl.userNip,
      `"${(sl.userName || '').replace(/"/g, '""')}"`,
      resolveFrpGroup(sl),
      `"${(sl.divisionName || '').replace(/"/g, '""')}"`,
      sl.periodLabel,
      sl.baseSalary,
      sl.overtimePay,
      sl.grossIncome,
      sl.totalDeductions,
      sl.netSalary,
      sl.status,
    ]);
    const csv = [headers, ...rows].map((r) => r.join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `payroll_frp_${activePeriodYm}_${filterSlipGroup.toLowerCase().replace(/\s+/g, '_')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast({ title: 'Export Berhasil', description: 'Data payroll telah diunduh dalam format CSV.' });
  };

  const handleExportPdf = () => {
    if (filteredSlips.length === 0) {
      toast({ title: 'Tidak ada data', description: 'Tidak ada slip payroll untuk diekspor.', variant: 'destructive' });
      return;
    }
    try {
      const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
      const runAutoTable =
        (typeof autoTable === 'function' ? autoTable : (autoTable as any)?.default) ||
        (doc as any).autoTable;

      const periodLabel =
        filterSlipPeriod === 'all'
          ? 'Semua Periode'
          : periods.find((p) => p.id === filterSlipPeriod)?.periodLabel ||
            filteredSlips[0]?.periodLabel ||
            '-';
      const groupLabel = filterSlipGroup === 'ALL' ? 'Semua Kelompok' : filterSlipGroup;

      doc.setFontSize(14);
      doc.setFont('helvetica', 'bold');
      doc.text('PT. FAWWAZ RESKI PERWIRA', 14, 13);
      doc.setFontSize(9);
      doc.setFont('helvetica', 'normal');
      doc.text('Tenaga Alih Daya & Operasional', 14, 18);
      doc.setFontSize(11);
      doc.setFont('helvetica', 'bold');
      doc.text('LAPORAN REKAP PAYROLL / SLIP GAJI', 14, 26);
      doc.setFontSize(8.5);
      doc.setFont('helvetica', 'normal');
      doc.text(
        `Periode: ${periodLabel}  |  Kelompok: ${groupLabel}  |  Status: ${
          filterSlipStatus === 'all' ? 'Semua' : filterSlipStatus.toUpperCase()
        }  |  Dicetak: ${new Date().toLocaleDateString('id-ID', {
          day: '2-digit',
          month: 'long',
          year: 'numeric',
        })}`,
        14,
        31
      );
      doc.text(`Total Slip: ${filteredSlips.length} karyawan`, 14, 36);

      const headers = [
        [
          'No',
          'NIP',
          'Nama Karyawan',
          'Jml HK',
          'A',
          'SK',
          'I',
          'CT',
          'TOTAL TELAT (Mnt)',
          'Gaji Pokok',
          'Pesangon',
          'Lembur',
          'BPJS Kes 1%',
          'BPJS Kes. Keluarga',
          'BPJS TK 3%',
          'Total Bruto',
          'Pot. Mangkir',
          'Denda Telat',
          'Pot. Panjar',
          'Pot. Lain',
          'Total Potongan',
          'THP',
          'Status',
        ],
      ];

      const body = filteredSlips.map((sl, idx) => {
        const l1 = attendanceStatsByUser[sl.userId];
        const slipWorkdays = resolveSlipWorkdays(sl);
        const pesangon = Number(sl.otherAllowances?.[0]?.amount || 0);
        const bpjsKel = (sl.otherDeductions || []).find((d: any) =>
          String(d?.name || '').toLowerCase().includes('keluarga')
        );
        const bpjsKelAmt = Number(bpjsKel?.amount || 0);
        const potLain = (sl.otherDeductions || []).reduce(
          (sum: number, d: any) => {
            if (String(d?.name || '').toLowerCase().includes('keluarga')) return sum;
            return sum + Number(d.amount || 0);
          },
          0
        );
        return [
          idx + 1,
          sl.userNip,
          sl.userName,
          slipWorkdays > 0 ? slipWorkdays : '-',
          l1 ? (l1.countA > 0 ? l1.countA : (Number(sl.absentCount || 0) > 0 ? sl.absentCount : '-')) : (Number(sl.absentCount || 0) > 0 ? sl.absentCount : '-'),
          l1 ? (l1.countSK > 0 ? l1.countSK : '-') : '-',
          l1 ? (l1.countI > 0 ? l1.countI : '-') : '-',
          l1 ? (l1.countCT > 0 ? l1.countCT : '-') : '-',
          Number(l1?.totalLateMinutes || 0) > 0 ? `${l1!.totalLateMinutes}m` : '-',
          `Rp ${Number(sl.baseSalary || 0).toLocaleString('id-ID')}`,
          pesangon > 0 ? `Rp ${pesangon.toLocaleString('id-ID')}` : '-',
          `Rp ${Number(sl.overtimePay || 0).toLocaleString('id-ID')}`,
          Number(sl.bpjsKesehatan || 0) > 0
            ? `Rp ${Number(sl.bpjsKesehatan).toLocaleString('id-ID')}`
            : '-',
          bpjsKelAmt > 0 ? `Rp ${bpjsKelAmt.toLocaleString('id-ID')}` : '-',
          Number(sl.bpjsKetenagakerjaan || 0) > 0
            ? `Rp ${Number(sl.bpjsKetenagakerjaan).toLocaleString('id-ID')}`
            : '-',
          `Rp ${Number(sl.grossIncome || 0).toLocaleString('id-ID')}`,
          Number(sl.absenceDeduction || 0) > 0
            ? `Rp ${Number(sl.absenceDeduction).toLocaleString('id-ID')}`
            : '-',
          Number(sl.lateDeduction || 0) > 0
            ? `Rp ${Number(sl.lateDeduction).toLocaleString('id-ID')}`
            : '-',
          Number(sl.panjarDeduction || 0) > 0
            ? `Rp ${Number(sl.panjarDeduction).toLocaleString('id-ID')}`
            : '-',
          potLain > 0 ? `Rp ${potLain.toLocaleString('id-ID')}` : '-',
          Number(sl.totalDeductions || 0) > 0
            ? `Rp ${Number(sl.totalDeductions).toLocaleString('id-ID')}`
            : '-',
          `Rp ${Number(sl.netSalary || 0).toLocaleString('id-ID')}`,
          String(sl.status || '').toUpperCase(),
        ];
      });

      const totalBase = filteredSlips.reduce((s, sl) => s + Number(sl.baseSalary || 0), 0);
      const totalOt = filteredSlips.reduce((s, sl) => s + Number(sl.overtimePay || 0), 0);
      const totalGross = filteredSlips.reduce((s, sl) => s + Number(sl.grossIncome || 0), 0);
      const totalAlpa = filteredSlips.reduce((s, sl) => s + Number(sl.absenceDeduction || 0), 0);
      const totalLate = filteredSlips.reduce((s, sl) => s + Number(sl.lateDeduction || 0), 0);
      const totalPanjar = filteredSlips.reduce((s, sl) => s + Number(sl.panjarDeduction || 0), 0);
      const totalPotLain = filteredSlips.reduce(
        (s, sl) =>
          s +
          (sl.otherDeductions || []).reduce(
            (x: any, d: any) =>
              String(d?.name || '').toLowerCase().includes('keluarga')
                ? x
                : x + Number(d.amount || 0),
            0
          ),
        0
      );
      const totalPot = filteredSlips.reduce((s, sl) => s + Number(sl.totalDeductions || 0), 0);
      const totalNet = filteredSlips.reduce((s, sl) => s + Number(sl.netSalary || 0), 0);
      const totalJmlHk = filteredSlips.reduce((s, sl) => s + resolveSlipWorkdays(sl), 0);
      const totalA = filteredSlips.reduce((s, sl) => s + Math.max(attendanceStatsByUser[sl.userId]?.countA || 0, Number(sl.absentCount || 0)), 0);
      const totalSK = filteredSlips.reduce((s, sl) => s + (attendanceStatsByUser[sl.userId]?.countSK || 0), 0);
      const totalI = filteredSlips.reduce((s, sl) => s + (attendanceStatsByUser[sl.userId]?.countI || 0), 0);
      const totalCT = filteredSlips.reduce((s, sl) => s + (attendanceStatsByUser[sl.userId]?.countCT || 0), 0);
      const totalLateMnt = filteredSlips.reduce((s, sl) => s + Number(attendanceStatsByUser[sl.userId]?.totalLateMinutes || 0), 0);
      const totalPesangon = filteredSlips.reduce((s, sl) => s + Number(sl.otherAllowances?.[0]?.amount || 0), 0);
      const totalBpjsKes = filteredSlips.reduce((s, sl) => s + Number(sl.bpjsKesehatan || 0), 0);
      const totalBpjsKel = filteredSlips.reduce(
        (s, sl) =>
          s +
          Number(
            (sl.otherDeductions || []).find((d: any) =>
              String(d?.name || '').toLowerCase().includes('keluarga')
            )?.amount || 0
          ),
        0
      );
      const totalBpjsTk = filteredSlips.reduce((s, sl) => s + Number(sl.bpjsKetenagakerjaan || 0), 0);

      body.push([
        '',
        'TOTAL',
        `${filteredSlips.length} Karyawan`,
        totalJmlHk > 0 ? totalJmlHk : '-',
        totalA > 0 ? totalA : '-',
        totalSK > 0 ? totalSK : '-',
        totalI > 0 ? totalI : '-',
        totalCT > 0 ? totalCT : '-',
        totalLateMnt > 0 ? `${totalLateMnt}m` : '-',
        `Rp ${totalBase.toLocaleString('id-ID')}`,
        totalPesangon > 0 ? `Rp ${totalPesangon.toLocaleString('id-ID')}` : '-',
        `Rp ${totalOt.toLocaleString('id-ID')}`,
        totalBpjsKes > 0 ? `Rp ${totalBpjsKes.toLocaleString('id-ID')}` : '-',
        totalBpjsKel > 0 ? `Rp ${totalBpjsKel.toLocaleString('id-ID')}` : '-',
        totalBpjsTk > 0 ? `Rp ${totalBpjsTk.toLocaleString('id-ID')}` : '-',
        `Rp ${totalGross.toLocaleString('id-ID')}`,
        totalAlpa > 0 ? `Rp ${totalAlpa.toLocaleString('id-ID')}` : '-',
        totalLate > 0 ? `Rp ${totalLate.toLocaleString('id-ID')}` : '-',
        totalPanjar > 0 ? `Rp ${totalPanjar.toLocaleString('id-ID')}` : '-',
        totalPotLain > 0 ? `Rp ${totalPotLain.toLocaleString('id-ID')}` : '-',
        totalPot > 0 ? `Rp ${totalPot.toLocaleString('id-ID')}` : '-',
        `Rp ${totalNet.toLocaleString('id-ID')}`,
        '',
      ]);

      runAutoTable(doc, {
        startY: 40,
        head: headers,
        body,
        theme: 'grid',
        styles: { fontSize: 6.5, cellPadding: 1.2, halign: 'center' },
        headStyles: { fillColor: [15, 118, 110], textColor: [255, 255, 255], fontStyle: 'bold' },
        columnStyles: {
          2: { halign: 'left', fontStyle: 'bold' },
          3: { halign: 'center' },
          4: { halign: 'center' },
          5: { halign: 'center' },
          6: { halign: 'center' },
          7: { halign: 'center' },
          8: { halign: 'center' },
          9: { halign: 'right' },
          10: { halign: 'right' },
          11: { halign: 'right' },
          12: { halign: 'right' },
          13: { halign: 'right' },
          14: { halign: 'right' },
          15: { halign: 'right' },
          16: { halign: 'right' },
          17: { halign: 'right' },
          18: { halign: 'right' },
          19: { halign: 'right' },
          20: { halign: 'right' },
          21: { halign: 'right', fontStyle: 'bold' },
        },
        didDrawPage: (data: any) => {
          const pageCount = doc.getNumberOfPages ? doc.getNumberOfPages() : 1;
          doc.setFontSize(7);
          doc.text(
            `Halaman ${data.pageNumber} dari ${pageCount}`,
            doc.internal.pageSize.getWidth() - 30,
            doc.internal.pageSize.getHeight() - 5
          );
        },
      });

      const safePeriod = String(periodLabel).replace(/[^a-zA-Z0-9]/g, '_');
      doc.save(`Laporan_Payroll_FRP_${safePeriod}.pdf`);
      toast({ title: 'Export PDF Berhasil', description: 'Laporan payroll telah diunduh dalam format PDF.' });
    } catch (err: any) {
      console.error('PDF Export Error:', err);
      toast({ title: 'Gagal Export PDF', description: err?.message || 'Kesalahan sistem', variant: 'destructive' });
    }
  };

  const openGroupSlips = (grp: FrpGroupKey) => {
    if (activeSummaryPeriod) setFilterSlipPeriod(activeSummaryPeriod.id);
    setFilterSlipGroup(grp);
    setActiveTab('slips');
  };

  const tabs = [
    { id: 'periods', label: 'Periode Gaji', icon: CalendarRange, badge: periods.length },
    { id: 'slips', label: 'Slip Gaji', icon: FileText, badge: activePeriodSlips.length || slips.length },
    { id: 'arrears', label: 'Lembur N-1', icon: Clock, badge: sourceOvertimeLabel.split(' ')[0] },
    { id: 'special-october', label: 'Gaji Khusus (Okt)', icon: ShieldCheck, badge: '3 Org' },
    { id: 'profiles', label: 'Profil Gaji', icon: CreditCard, badge: `${activeProfilesCount}/${allUsers.length}` },
    { id: 'settings', label: 'Pengaturan', icon: Settings },
    { id: 'analytics', label: 'Laporan & Tren', icon: BarChart3 },
  ] as const;

  return (
    <div className="space-y-6">
      {/* ── Page Header ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-card p-5 rounded-2xl border border-border/80 shadow-xs">
        <div>
          <div className="flex items-center gap-2 mb-1 flex-wrap">
            <span className="text-xs font-semibold text-primary uppercase tracking-wider bg-primary/10 px-2.5 py-0.5 rounded-full">
              Manajemen Keuangan
            </span>
            <span className="text-xs text-muted-foreground">• Siklus Penggajian PT FRP</span>
            <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded-full">
              Sinkron PostgreSQL • Lembur N-1 ({sourceOvertimeLabel})
            </span>
          </div>
          <h1 className="text-xl sm:text-2xl font-extrabold text-foreground tracking-tight flex items-center gap-2.5">
            <span className="p-2 rounded-xl bg-primary/10 text-primary border border-primary/20">
              <Banknote size={22} />
            </span>
            Sistem Penggajian (Payroll)
          </h1>
          <p className="text-xs sm:text-sm text-muted-foreground mt-1 max-w-2xl">
            Terintegrasi per kelompok resmi (Shipment 47, Rumah Tangga 33, Tetap 3), sinkron otomatis lembur bulan mundur (N-1), BPJS 4% (PPh 21 Rp 0).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0 self-start sm:self-center">
          {periods.length > 0 && (
            <Select
              value={activeSummaryPeriod?.id || ''}
              onValueChange={(val) => {
                setSelectedSummaryPeriodId(val);
                setFilterSlipPeriod(val);
              }}
            >
              <SelectTrigger className="w-44 rounded-xl h-9 text-xs font-semibold border-primary/30 bg-primary/5">
                <SelectValue placeholder="Pilih Periode" />
              </SelectTrigger>
              <SelectContent>
                {periods.map((p) => (
                  <SelectItem key={p.id} value={p.id} className="text-xs">
                    {p.periodLabel} ({p.totalEmployees} Org)
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Button
            onClick={refresh}
            disabled={loadingBackend}
            variant="outline"
            size="sm"
            className="gap-2 rounded-xl h-9 text-xs border-border/80 hover:bg-muted"
          >
            <RefreshCw size={13} className={loadingBackend ? 'animate-spin' : ''} />
            <span className="hidden sm:inline">{loadingBackend ? 'Menyinkronkan…' : 'Segarkan'}</span>
          </Button>
          <Button
            onClick={() => setCreatePeriodOpen(true)}
            size="sm"
            className="gap-2 rounded-xl h-9 text-xs shadow-sm font-semibold"
          >
            <Plus size={14} /> Buat Periode Baru
          </Button>
        </div>
      </div>

      {/* ── KPI Metric Cards (Real-Time Periode Aktif PostgreSQL) ── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          {
            label: `Total Payroll Netto (${activeSummaryPeriod?.periodLabel || '-'})`,
            value: fmtRp(groupPayrollSummary.totalNet),
            sub:
              groupPayrollSummary.totalSlips > 0
                ? `${groupPayrollSummary.totalSlips} slip • Rata-rata ${fmtRp(groupPayrollSummary.avgNet)}/org`
                : 'Belum digenerate pada periode ini',
            icon: Wallet,
            iconColor: 'text-emerald-600',
            bgGlow: 'from-emerald-500/10 to-transparent',
            borderColor: 'border-emerald-500/25',
          },
          {
            label: `Lembur N-1 (${sourceOvertimeLabel})`,
            value: fmtRp(groupPayrollSummary.totalOt),
            sub: `${groupPayrollSummary.totalRawHours.toFixed(1)}j real / ${groupPayrollSummary.totalPaidHours.toFixed(1)}j bayar → dibayar ${activeSummaryPeriod?.periodLabel || '-'}`,
            icon: Clock,
            iconColor: 'text-amber-600',
            bgGlow: 'from-amber-500/10 to-transparent',
            borderColor: 'border-amber-500/25',
          },
          {
            label: 'Gaji Pokok & Potongan BPJS 4%',
            value: fmtRp(groupPayrollSummary.totalBase),
            sub: `Potongan BPJS/Alpa: -${fmtRp(groupPayrollSummary.totalDed)} • PPh 21: Rp 0`,
            icon: TrendingUp,
            iconColor: 'text-blue-600',
            bgGlow: 'from-blue-500/10 to-transparent',
            borderColor: 'border-blue-500/20',
          },
          {
            label: 'Karyawan Aktif (3 Kelompok)',
            value: `${allUsers.length} Orang`,
            sub: `Shipment ${activeUserGroupCounts.SHIPMENT} • R. Tangga ${activeUserGroupCounts['RUMAH TANGGA']} • Tetap ${activeUserGroupCounts['KARYAWAN TETAP']}`,
            icon: Users,
            iconColor: 'text-violet-600',
            bgGlow: 'from-violet-500/10 to-transparent',
            borderColor: 'border-violet-500/20',
          },
        ].map((kpi) => (
          <Card
            key={kpi.label}
            className={`border ${kpi.borderColor} bg-card rounded-2xl shadow-xs hover:shadow-md transition-all relative overflow-hidden`}
          >
            <div className={`absolute top-0 right-0 w-32 h-32 bg-gradient-to-bl ${kpi.bgGlow} rounded-bl-full pointer-events-none`} />
            <CardContent className="p-4 sm:p-5 relative z-10">
              <div className="flex items-center justify-between mb-2.5 gap-2">
                <span className="text-xs font-semibold text-muted-foreground leading-snug">{kpi.label}</span>
                <span className={`p-2 rounded-xl bg-muted/60 shrink-0 ${kpi.iconColor}`}>
                  <kpi.icon size={17} />
                </span>
              </div>
              <p className="text-xl font-bold text-foreground font-mono tracking-tight">{kpi.value}</p>
              <p className="text-[11px] text-muted-foreground mt-1 leading-snug">{kpi.sub}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* ── Ringkasan Penggajian Terintegrasi Per Kelompok Resmi PT FRP ── */}
      <div className="bg-card rounded-2xl border border-border/80 shadow-xs p-4 sm:p-5 space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-foreground flex items-center gap-2">
              <Layers size={15} className="text-primary" />
              Rekapitulasi Penggajian per Kelompok • {activeSummaryPeriod?.periodLabel || '-'}
            </h2>
            <p className="text-[11px] text-muted-foreground mt-0.5">
              Rincian gaji pokok, lembur bulan mundur ({sourceOvertimeLabel}), potongan BPJS 4%, dan gaji bersih tiap kelompok.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {activeSummaryPeriod && (
              <Button
                variant="outline"
                size="sm"
                className="rounded-xl h-8 text-xs gap-1.5"
                onClick={() => setActiveTab('arrears')}
              >
                <Clock size={12} /> Detail Lembur {sourceOvertimeLabel}
              </Button>
            )}
            {activeSummaryPeriod && (
              <Button
                size="sm"
                className="rounded-xl h-8 text-xs gap-1.5"
                disabled={generatingPeriodId === activeSummaryPeriod.id}
                onClick={() => handleGenerateSlips(activeSummaryPeriod.id)}
              >
                <RefreshCw size={12} className={generatingPeriodId === activeSummaryPeriod.id ? 'animate-spin' : ''} />
                {groupPayrollSummary.totalSlips > 0 ? 'Sinkron Ulang Slip' : 'Generate Slip'}
              </Button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
          {(
            [
              {
                key: 'SHIPMENT' as FrpGroupKey,
                title: 'Grup SHIPMENT',
                subtitle: 'Shiftman & Operasional Lapangan',
                icon: Ship,
                accent: 'border-sky-200/80 dark:border-sky-800/50 bg-sky-50/30 dark:bg-sky-950/15',
                iconCls: 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300',
                otCls: 'text-sky-700 dark:text-sky-300',
                plafonLabel: 'Plafon 65 Jt',
              },
              {
                key: 'RUMAH TANGGA' as FrpGroupKey,
                title: 'Grup RUMAH TANGGA',
                subtitle: 'Wisma Biring Ere & Kebersihan',
                icon: Home,
                accent: 'border-amber-200/80 dark:border-amber-800/50 bg-amber-50/30 dark:bg-amber-950/15',
                iconCls: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
                otCls: 'text-amber-700 dark:text-amber-300',
                plafonLabel: 'Plafon 4 Jt',
              },
              {
                key: 'KARYAWAN TETAP' as FrpGroupKey,
                title: 'KARYAWAN TETAP',
                subtitle: 'Petugas Khusus Pimpinan (Non-Lembur)',
                icon: UserCheck,
                accent: 'border-violet-200/80 dark:border-violet-800/50 bg-violet-50/30 dark:bg-violet-950/15',
                iconCls: 'bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300',
                otCls: 'text-muted-foreground',
                plafonLabel: 'Upah Pokok Tunggal',
              },
            ] as const
          ).map((cfg) => {
            const g = groupPayrollSummary.groups[cfg.key];
            const personCount = g.count || activeUserGroupCounts[cfg.key];
            return (
              <div
                key={cfg.key}
                className={`rounded-2xl border p-4 flex flex-col justify-between gap-3 transition-all hover:shadow-sm ${cfg.accent}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${cfg.iconCls}`}>
                      <cfg.icon size={17} />
                    </div>
                    <div>
                      <p className="text-xs font-extrabold text-foreground leading-tight">
                        {cfg.title} ({personCount} Org)
                      </p>
                      <p className="text-[10px] text-muted-foreground">{cfg.subtitle}</p>
                    </div>
                  </div>
                  <Badge variant="outline" className="text-[10px] font-medium shrink-0 bg-card/80">
                    {cfg.plafonLabel}
                  </Badge>
                </div>

                <div className="space-y-1.5 text-xs bg-card/80 rounded-xl p-3 border border-border/60">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Gaji Pokok</span>
                    <span className="font-mono font-semibold text-foreground">{fmtRp(g.baseSalary)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">
                      Lembur {sourceOvertimeLabel.split(' ')[0]}
                      {g.paidHours > 0 ? ` (${g.paidHours.toFixed(1)}j)` : ''}
                    </span>
                    <span className={`font-mono font-bold ${cfg.otCls}`}>
                      {cfg.key === 'KARYAWAN TETAP' ? 'Rp 0 (Non-OT)' : `+ ${fmtRp(g.overtimePay)}`}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">
                      {cfg.key === 'KARYAWAN TETAP' ? 'Potongan Keterlambatan' : 'Potongan BPJS 4% / Alpa'}
                    </span>
                    <span className="font-mono text-rose-600">- {fmtRp(g.totalDeductions)}</span>
                  </div>
                  <div className="flex justify-between pt-1.5 border-t border-border/70">
                    <span className="font-bold text-foreground">Total Gaji Netto</span>
                    <span className="font-mono font-extrabold text-emerald-700 dark:text-emerald-400">
                      {fmtRp(g.netSalary)}
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => openGroupSlips(cfg.key)}
                  className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl bg-card/90 hover:bg-card border border-border/70 text-[11px] font-semibold text-foreground transition-colors"
                >
                  <span>Lihat {personCount} Slip {cfg.title.replace('Grup ', '')}</span>
                  <ArrowRight size={13} className="text-primary" />
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* ── Quick Access Banner: Special October Report ── */}
      {activeTab !== 'special-october' && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-2xl bg-gradient-to-r from-indigo-500/10 via-purple-500/10 to-indigo-500/5 border border-indigo-500/20 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-indigo-500 text-white shadow-xs shrink-0">
              <ShieldCheck size={20} />
            </div>
            <div>
              <div className="text-xs font-extrabold text-foreground flex items-center gap-2">
                Laporan Perhitungan Gaji Khusus Petugas Lapangan • Oktober 2026
                <span className="text-[10px] font-semibold bg-emerald-500/10 text-emerald-600 px-2 py-0.5 rounded-full border border-emerald-500/20">
                  Mandat Pimpinan
                </span>
              </div>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                Hitungan Rp 140.000/hari, libur Sabtu-Minggu, denda Rp 1.000/mnt mulai 3 Okt, hak cuti &amp; sakit dibayar penuh (Muh Aslam Faisal, TAKDIR &amp; LA UNGA SAMSI).
              </p>
            </div>
          </div>
          <Button
            onClick={() => setActiveTab('special-october')}
            size="sm"
            className="rounded-xl h-8 text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white shrink-0 gap-1.5 shadow-xs"
          >
            Buka Laporan Khusus <ChevronRight size={14} />
          </Button>
        </div>
      )}

      {/* ── Segmented Navigation Tabs ── */}
      <div className="flex overflow-x-auto gap-1.5 bg-muted/50 p-1.5 rounded-2xl border border-border/70 scrollbar-none">
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id;
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs sm:text-sm font-semibold whitespace-nowrap transition-all ${
                isActive
                  ? 'bg-card text-primary shadow-xs border border-border/80'
                  : 'text-muted-foreground hover:text-foreground hover:bg-card/40'
              }`}
            >
              <Icon size={16} className={isActive ? 'text-primary' : 'text-muted-foreground'} />
              <span>{tab.label}</span>
              {tab.badge !== undefined && (
                <span
                  className={`text-[10px] font-mono px-2 py-0.5 rounded-full ${
                    isActive ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'
                  }`}
                >
                  {tab.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* ════════════════════════════════════════════════════════════════════════ */}
      {/* TAB 1: PERIODE GAJI                                                     */}
      {/* ════════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'periods' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between px-1">
            <div>
              <h2 className="text-sm font-bold text-foreground">Daftar Periode Penggajian</h2>
              <p className="text-xs text-muted-foreground">Kelola siklus bulanan mulai dari draft, kalkulasi, hingga pembayaran.</p>
            </div>
            <Button
              onClick={() => setCreatePeriodOpen(true)}
              size="sm"
              className="gap-1.5 rounded-xl text-xs font-medium"
            >
              <Plus size={13} /> Buat Periode
            </Button>
          </div>

          {periods.length === 0 ? (
            <Card className="rounded-2xl border-dashed border-border/80 bg-card/40">
              <CardContent className="p-6 sm:p-8 flex flex-col items-center gap-4 text-center">
                <div className="w-14 h-14 rounded-2xl bg-primary/10 text-primary border border-primary/20 flex items-center justify-center">
                  <CalendarRange size={28} />
                </div>
                <div>
                  <h3 className="font-bold text-base text-foreground">Belum Ada Periode Penggajian</h3>
                  <p className="text-xs text-muted-foreground mt-1 max-w-sm">
                    Buat periode pertama Anda untuk mulai mengalkulasi slip gaji karyawan secara otomatis dari data presensi &amp; lembur.
                  </p>
                </div>
                <Button onClick={() => setCreatePeriodOpen(true)} className="gap-2 rounded-xl mt-2 text-xs">
                  <Plus size={14} /> Buat Periode Pertama
                </Button>

                {/* Workflow Guidance Cards to Maximize Page Space */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 w-full mt-4 text-left pt-2 border-t border-border/60">
                  <div 
                    onClick={() => setActiveTab('profiles')} 
                    className="group cursor-pointer bg-card p-4 rounded-xl border border-border/80 hover:border-primary/40 hover:shadow-xs transition-all flex items-start gap-3"
                  >
                    <div className="p-2.5 rounded-xl bg-primary/10 text-primary border border-primary/20 shrink-0 group-hover:scale-105 transition-transform">
                      <CreditCard size={18} />
                    </div>
                    <div>
                      <h4 className="text-xs font-bold text-foreground group-hover:text-primary transition-colors">
                        1. Profil Gaji Karyawan
                      </h4>
                      <p className="text-[11px] text-muted-foreground mt-0.5 leading-relaxed">
                        Tentukan gaji pokok, tunjangan rutin, dan nomor rekening karyawan sebelum membuat periode.
                      </p>
                    </div>
                  </div>

                  <div 
                    onClick={() => setCreatePeriodOpen(true)}
                    className="group cursor-pointer bg-card p-4 rounded-xl border border-border/80 hover:border-emerald-500/40 hover:shadow-xs transition-all flex items-start gap-3"
                  >
                    <div className="p-2.5 rounded-xl bg-emerald-500/10 text-emerald-600 border border-emerald-500/20 shrink-0 group-hover:scale-105 transition-transform">
                      <Clock size={18} />
                    </div>
                    <div>
                      <h4 className="text-xs font-bold text-foreground group-hover:text-emerald-600 transition-colors">
                        2. Sinkron Presensi &amp; Lembur
                      </h4>
                      <p className="text-[11px] text-muted-foreground mt-0.5 leading-relaxed">
                        Keterlambatan, ketidakhadiran, dan jam lembur otomatis tersinkron saat periode digenerate.
                      </p>
                    </div>
                  </div>

                  <div 
                    onClick={() => setActiveTab('settings')}
                    className="group cursor-pointer bg-card p-4 rounded-xl border border-border/80 hover:border-blue-500/40 hover:shadow-xs transition-all flex items-start gap-3"
                  >
                    <div className="p-2.5 rounded-xl bg-blue-500/10 text-blue-600 border border-blue-500/20 shrink-0 group-hover:scale-105 transition-transform">
                      <FileText size={18} />
                    </div>
                    <div>
                      <h4 className="text-xs font-bold text-foreground group-hover:text-blue-600 transition-colors">
                        3. Iuran BPJS &amp; Slip Resmi
                      </h4>
                      <p className="text-[11px] text-muted-foreground mt-0.5 leading-relaxed">
                        Hitung potongan BPJS 4% (TK 3% &amp; Kes 1%), lalu cetak slip gaji berformat resmi perusahaan.
                      </p>
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          ) : (
            <div className="grid grid-cols-1 gap-3.5">
              {periods.map((period) => (
                <Card
                  key={period.id}
                  className="border-border/80 rounded-2xl shadow-xs hover:shadow-md transition-all overflow-hidden bg-card"
                >
                  <CardContent className="p-4 sm:p-5">
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                      {/* Left: Info */}
                      <div className="flex items-start sm:items-center gap-3.5 flex-1 min-w-0">
                        <div className="w-12 h-12 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center shrink-0">
                          <CalendarRange size={22} className="text-primary" />
                        </div>
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2.5 flex-wrap">
                            <h3 className="font-bold text-base text-foreground">{period.periodLabel}</h3>
                            {periodStatusBadge(period.status)}
                          </div>
                          <p className="text-xs text-muted-foreground flex items-center gap-2">
                            <span>{period.startDate} s/d {period.endDate}</span>
                            <span>•</span>
                            <span className="font-medium text-foreground">{period.totalEmployees} Karyawan</span>
                          </p>
                        </div>
                      </div>

                      {/* Middle: Financials */}
                      {period.totalNet > 0 ? (
                        <div className="flex items-center gap-3 sm:gap-6 bg-muted/30 p-2.5 px-4 rounded-xl border border-border/60 shrink-0 text-xs">
                          <div>
                            <span className="text-[10px] text-muted-foreground block uppercase font-medium">Total Bruto</span>
                            <span className="font-bold text-foreground font-mono">{fmtRp(period.totalGross)}</span>
                          </div>
                          <div className="border-l border-border pl-3 sm:pl-6">
                            <span className="text-[10px] text-muted-foreground block uppercase font-medium">Potongan</span>
                            <span className="font-bold text-red-600 font-mono">{fmtRp(period.totalDeductions)}</span>
                          </div>
                          <div className="border-l border-border pl-3 sm:pl-6">
                            <span className="text-[10px] text-muted-foreground block uppercase font-medium">Total Netto</span>
                            <span className="font-bold text-emerald-700 font-mono text-sm">{fmtRp(period.totalNet)}</span>
                          </div>
                        </div>
                      ) : (
                        <div className="text-xs text-muted-foreground bg-muted/20 px-3 py-2 rounded-xl border border-dashed border-border/80">
                          Slip gaji belum digenerate untuk periode ini
                        </div>
                      )}

                      {/* Right: Actions */}
                      <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                        {period.status === 'draft' && (
                          <Button
                            size="sm"
                            className="rounded-xl gap-1.5 text-xs h-8 bg-primary text-primary-foreground font-medium"
                            onClick={() => handleGenerateSlips(period.id)}
                          >
                            <RefreshCw size={12} /> Generate Slip Gaji
                          </Button>
                        )}
                        {period.status === 'processing' && (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              className="rounded-xl gap-1 text-xs h-8"
                              onClick={() => handleGenerateSlips(period.id)}
                            >
                              <RefreshCw size={11} /> Hitung Ulang
                            </Button>
                            <Button
                              size="sm"
                              className="rounded-xl gap-1.5 text-xs h-8 font-medium"
                              onClick={() => handlePeriodStatus(period.id, 'approved')}
                            >
                              <CheckCircle2 size={12} /> Setujui Periode
                            </Button>
                          </>
                        )}
                        {period.status === 'approved' && (
                          <Button
                            size="sm"
                            className="rounded-xl gap-1.5 text-xs h-8 bg-violet-600 hover:bg-violet-700 text-white font-medium shadow-xs"
                            onClick={() => handlePeriodStatus(period.id, 'paid')}
                          >
                            <Banknote size={12} /> Tandai Lunas
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="outline"
                          className="rounded-xl gap-1.5 text-xs h-8 border-border"
                          onClick={() => {
                            setFilterSlipPeriod(period.id);
                            setActiveTab('slips');
                          }}
                        >
                          <Eye size={12} /> Lihat Slip
                        </Button>
                        {period.status === 'draft' && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="rounded-xl h-8 w-8 p-0 text-destructive hover:bg-destructive/10"
                            onClick={() => handleDeletePeriod(period.id)}
                            title="Hapus Periode"
                          >
                            <Trash2 size={13} />
                          </Button>
                        )}
                      </div>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ════════════════════════════════════════════════════════════════════════ */}
      {/* TAB 2: SLIP GAJI (ON-DEMAND: HANYA DITERBITKAN ATAS PERMINTAAN KARYAWAN) */}
      {/* ════════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'slips' && (
        <div className="space-y-4">
          {/* SOP On-Demand Alert Banner */}
          <div className="p-3.5 bg-blue-500/10 border border-blue-500/20 rounded-2xl flex items-start gap-3">
            <div className="w-8 h-8 rounded-xl bg-blue-600/10 text-blue-600 flex items-center justify-center shrink-0 mt-0.5">
              <FileCheck2 className="w-4 h-4" />
            </div>
            <div className="space-y-0.5 text-xs">
              <p className="font-bold text-blue-900 dark:text-blue-300">
                🔒 Kebijakan Penerbitan Slip Gaji On-Demand PT. Fawwaz Reski Perwira
              </p>
              <p className="text-blue-800/90 dark:text-blue-200/90 text-[11px] leading-relaxed">
                Slip gaji resmi <strong>hanya muncul di aplikasi PWA mobile karyawan jika diaktifkan oleh Superadmin atau diminta secara resmi oleh karyawan yang bersangkutan</strong>. Secara default seluruh slip berstatus terkunci dari PWA demi kerahasiaan &amp; ketertiban lingkungan kerja.
              </p>
            </div>
          </div>

          {/* Pending Slip Requests Alert (Jika ada karyawan yang meminta) */}
          {pendingRequests.length > 0 && (
            <div className="p-4 bg-amber-500/10 border border-amber-500/30 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 animate-in fade-in">
              <div className="flex items-start gap-3">
                <div className="p-2 bg-amber-500/20 text-amber-700 rounded-xl mt-0.5 shrink-0">
                  <BellRing className="w-5 h-5 animate-pulse" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-amber-900 dark:text-amber-200">
                    Ada {pendingRequests.length} Permintaan Slip Gaji dari Karyawan
                  </h4>
                  <p className="text-xs text-amber-800/80 dark:text-amber-300/80 mt-0.5">
                    Karyawan berikut mengajukan permohonan akses slip: {pendingRequests.slice(0, 3).map((r) => r.userName).join(', ')}{pendingRequests.length > 3 ? ` dan ${pendingRequests.length - 3} lainnya` : ''}.
                  </p>
                </div>
              </div>
              <Button
                size="sm"
                className="bg-amber-600 hover:bg-amber-700 text-white text-xs rounded-xl shadow-xs shrink-0 gap-1.5"
                onClick={() => {
                  pendingRequests.forEach((r) => hrmService.togglePublishPayrollSlip(r.id, true));
                  toast({
                    title: 'Permintaan Disetujui',
                    description: `${pendingRequests.length} slip gaji berhasil diaktifkan ke PWA karyawan.`,
                  });
                  setSlips(hrmService.getPayrollSlips());
                }}
              >
                <CheckCircle2 size={14} /> Setujui &amp; Buka Semua Akses
              </Button>
            </div>
          )}

          {/* Group Filter Pills */}
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { key: 'ALL', label: `Semua (${filterSlipPeriod === 'all' ? slips.length : slips.filter((s) => s.periodId === filterSlipPeriod).length})` },
                { key: 'SHIPMENT', label: `Shipment (${slips.filter((s) => (filterSlipPeriod === 'all' || s.periodId === filterSlipPeriod) && resolveFrpGroup(s) === 'SHIPMENT').length})` },
                { key: 'RUMAH TANGGA', label: `Rumah Tangga (${slips.filter((s) => (filterSlipPeriod === 'all' || s.periodId === filterSlipPeriod) && resolveFrpGroup(s) === 'RUMAH TANGGA').length})` },
                { key: 'KARYAWAN TETAP', label: `Karyawan Tetap (${slips.filter((s) => (filterSlipPeriod === 'all' || s.periodId === filterSlipPeriod) && resolveFrpGroup(s) === 'KARYAWAN TETAP').length})` },
              ] as const
            ).map((pill) => (
              <button
                key={pill.key}
                type="button"
                onClick={() => setFilterSlipGroup(pill.key)}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold border transition-all ${
                  filterSlipGroup === pill.key
                    ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                    : 'bg-card text-muted-foreground border-border/80 hover:text-foreground hover:bg-muted/40'
                }`}
              >
                {pill.label}
              </button>
            ))}
          </div>

          {/* Filters Bar */}
          <div className="flex flex-wrap gap-2.5 items-center bg-card p-3.5 rounded-2xl border border-border/80 shadow-xs">
            <div className="relative min-w-[200px] flex-1">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder="Cari nama atau NIP karyawan…"
                className="pl-8 text-xs h-9 rounded-xl"
                value={slipSearch}
                onChange={(e) => setSlipSearch(e.target.value)}
              />
            </div>
            <Select value={filterSlipPeriod} onValueChange={setFilterSlipPeriod}>
              <SelectTrigger className="w-44 rounded-xl text-xs h-9 border-border">
                <SelectValue placeholder="Semua Periode" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Semua Periode</SelectItem>
                {periods.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.periodLabel}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={filterDivision} onValueChange={setFilterDivision}>
              <SelectTrigger className="w-40 rounded-xl text-xs h-9 border-border">
                <SelectValue placeholder="Semua Divisi" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Semua Divisi</SelectItem>
                {divisions.map((d) => (
                  <SelectItem key={d.id} value={d.id}>
                    {d.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={filterSlipStatus} onValueChange={setFilterSlipStatus}>
              <SelectTrigger className="w-36 rounded-xl text-xs h-9 border-border">
                <SelectValue placeholder="Status Slip" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Semua Status</SelectItem>
                <SelectItem value="draft">Draft</SelectItem>
                <SelectItem value="approved">Disetujui</SelectItem>
                <SelectItem value="paid">Lunas</SelectItem>
              </SelectContent>
            </Select>

            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                className="rounded-xl gap-1 text-xs h-9 border-emerald-300 text-emerald-700 hover:bg-emerald-50"
                onClick={() => handleBulkPublish(true)}
                title="Buka akses agar semua karyawan di periode ini dapat melihat slip di PWA"
              >
                <Smartphone size={13} />
                <span className="hidden md:inline">Buka Akses PWA</span>
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="rounded-xl gap-1 text-xs h-9 border-slate-300 text-slate-700 hover:bg-slate-50"
                onClick={() => handleBulkPublish(false)}
                title="Kunci kembali slip agar tidak tampil di PWA karyawan"
              >
                <Lock size={13} />
                <span className="hidden md:inline">Kunci PWA</span>
              </Button>
              <Button variant="outline" className="rounded-xl gap-1.5 text-xs h-9" onClick={handleExportCsv}>
                <Download size={13} /> Export CSV
              </Button>
              <Button variant="outline" className="rounded-xl gap-1.5 text-xs h-9 border-rose-300 text-rose-700 hover:bg-rose-50" onClick={handleExportPdf}>
                <FileText size={13} /> Export PDF
              </Button>
            </div>
          </div>

          {/* Result Info */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
            <span>Menampilkan <strong>{filteredSlips.length}</strong> slip gaji</span>
            {filteredSlips.length > 0 && (
              <div className="flex flex-wrap items-center gap-3.5">
                <span>
                  Upah Pokok:{' '}
                  <strong className="text-foreground font-mono">
                    {fmtRp(filteredSlips.reduce((sum, s) => sum + Number(s.baseSalary || 0), 0))}
                  </strong>
                </span>
                <span>
                  Pesangon:{' '}
                  <strong className="text-sky-700 dark:text-sky-400 font-mono">
                    {fmtRp(filteredSlips.reduce((sum, s) => sum + Number(s.otherAllowances?.[0]?.amount || 0), 0))}
                  </strong>
                </span>
                <span>
                  Lembur:{' '}
                  <strong className="text-amber-700 dark:text-amber-400 font-mono">
                    {fmtRp(filteredSlips.reduce((sum, s) => sum + Number(s.overtimePay || 0), 0))}
                  </strong>
                </span>
                <span>
                  Potongan:{' '}
                  <strong className="text-rose-700 dark:text-rose-400 font-mono">
                    {fmtRp(filteredSlips.reduce((sum, s) => sum + Number(s.totalDeductions || 0), 0))}
                  </strong>
                </span>
                <span>
                  Total THP:{' '}
                  <strong className="text-emerald-700 dark:text-emerald-400 font-mono">
                    {fmtRp(filteredSlips.reduce((sum, s) => sum + Number(s.netSalary || 0), 0))}
                  </strong>
                </span>
              </div>
            )}
          </div>

          {filteredSlips.length === 0 ? (
            <Card className="rounded-2xl border-dashed border-border bg-card/40">
              <CardContent className="p-12 flex flex-col items-center gap-3 text-center">
                <div className="w-12 h-12 rounded-2xl bg-muted text-muted-foreground flex items-center justify-center">
                  <FileText size={24} />
                </div>
                <p className="text-muted-foreground text-xs max-w-sm">
                  Tidak ada slip gaji yang sesuai dengan filter. Pastikan periode telah digenerate pada tab Periode Gaji.
                </p>
              </CardContent>
            </Card>
          ) : (
            <Card className="rounded-2xl border-border/80 shadow-xs overflow-hidden bg-card">
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-muted/40 hover:bg-muted/40">
                      <TableHead rowSpan={2} className="text-xs font-bold text-foreground text-center w-12 align-middle">No.</TableHead>
                      <TableHead rowSpan={2} className="text-xs font-bold text-foreground align-middle">Karyawan</TableHead>
                      <TableHead rowSpan={2} className="text-[11px] font-bold text-foreground text-center align-middle bg-sky-50/60 dark:bg-sky-950/30">Jumlah Hari Kerja</TableHead>
                      <TableHead colSpan={5} className="text-[11px] font-bold text-foreground text-center border-b border-border/60 bg-sky-50/60 dark:bg-sky-950/30">KET.</TableHead>
                      <TableHead rowSpan={2} className="text-xs font-bold text-foreground text-right align-middle">
                        {filterSlipGroup === 'RUMAH TANGGA' ? 'Upah' : 'Nilai Upah'}
                      </TableHead>
                      {filterSlipGroup !== 'RUMAH TANGGA' && (
                        <TableHead rowSpan={2} className="text-xs font-bold text-foreground text-right text-sky-700 align-middle">Pesangon</TableHead>
                      )}
                      <TableHead rowSpan={2} className="text-xs font-bold text-foreground text-right align-middle">Lembur</TableHead>
                      <TableHead rowSpan={2} className="text-xs font-bold text-foreground text-right align-middle">BPJS Kes 1%</TableHead>
                      {filterSlipGroup !== 'RUMAH TANGGA' && (
                        <TableHead rowSpan={2} className="text-xs font-bold text-foreground text-right align-middle">BPJS Kes. Keluarga</TableHead>
                      )}
                      <TableHead rowSpan={2} className="text-xs font-bold text-foreground text-right align-middle">BPJS TK 3%</TableHead>
                      <TableHead rowSpan={2} className="text-xs font-bold text-foreground text-right text-emerald-700 align-middle">
                        {filterSlipGroup === 'RUMAH TANGGA' ? 'Total Upah' : 'THP + Lembur'}
                      </TableHead>
                      <TableHead rowSpan={2} className="text-xs font-bold text-foreground align-middle">Status</TableHead>
                      <TableHead rowSpan={2} className="text-xs font-bold text-foreground text-center align-middle">Akses PWA</TableHead>
                      <TableHead rowSpan={2} className="text-xs font-bold text-foreground text-center align-middle">Aksi</TableHead>
                    </TableRow>
                    <TableRow className="bg-sky-50/60 dark:bg-sky-950/30 hover:bg-sky-50/60">
                      <TableHead className="text-[10.5px] font-bold text-rose-700 text-center w-9">A</TableHead>
                      <TableHead className="text-[10.5px] font-bold text-amber-700 text-center w-9">SK</TableHead>
                      <TableHead className="text-[10.5px] font-bold text-blue-700 text-center w-9">I</TableHead>
                      <TableHead className="text-[10.5px] font-bold text-emerald-700 text-center w-9">CT</TableHead>
                      <TableHead className="text-[10.5px] font-bold text-orange-700 text-center w-12" title="Total menit terlambat bulan berjalan">TELAT</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredSlips.map((slip, idx) => {
                      const slipGroup = resolveFrpGroup(slip);
                      const arrearsInfo = slip.periodId === activeSummaryPeriod?.id ? arrearsHoursByUserId.get(slip.userId) : undefined;
                      const bpjsKelVal = Number(slip.otherDeductions?.[0]?.amount || 0);
                      const l1 = attendanceStatsByUser[slip.userId];
                      return (
                      <TableRow key={slip.id} className="hover:bg-muted/20">
                        <TableCell className="text-center text-xs font-mono text-muted-foreground">
                          {idx + 1}
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-2.5">
                            <div className="w-8 h-8 rounded-full bg-primary/10 text-primary font-bold text-xs flex items-center justify-center shrink-0">
                              {slip.userName.charAt(0)}
                            </div>
                            <div>
                              <p className="font-semibold text-xs text-foreground leading-tight">{slip.userName}</p>
                              <p className="text-[11px] text-muted-foreground font-mono">{slip.userNip} • {slip.periodLabel}</p>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="text-xs text-center font-mono font-bold text-foreground">
                          {resolveSlipWorkdays(slip) > 0 ? resolveSlipWorkdays(slip) : '-'}
                        </TableCell>
                        <TableCell className="text-xs text-center font-mono text-rose-700">
                          {l1 && l1.countA > 0 ? l1.countA : Number(slip.absentCount || 0) > 0 ? slip.absentCount : '-'}
                        </TableCell>
                        <TableCell className="text-xs text-center font-mono text-amber-700">
                          {l1 ? l1.countSK : '-'}
                        </TableCell>
                        <TableCell className="text-xs text-center font-mono text-blue-700">
                          {l1 ? l1.countI : '-'}
                        </TableCell>
                        <TableCell className="text-xs text-center font-mono text-emerald-700">
                          {l1 ? l1.countCT : '-'}
                        </TableCell>
                        <TableCell className="text-xs text-center font-mono text-orange-700">
                          {Number(l1?.totalLateMinutes || 0) > 0 ? `${l1!.totalLateMinutes}m` : '-'}
                        </TableCell>
                        <TableCell className="text-xs text-right font-mono text-muted-foreground">
                          {fmtRp(slip.baseSalary)}
                        </TableCell>
                        {filterSlipGroup !== 'RUMAH TANGGA' && (
                          <TableCell className="text-xs text-right font-mono">
                            {Number(slip.otherAllowances?.[0]?.amount || 0) > 0 ? (
                              <span className="font-semibold text-sky-700 dark:text-sky-400">
                                {fmtRp(Number(slip.otherAllowances?.[0]?.amount || 0))}
                              </span>
                            ) : (
                              <span className="text-muted-foreground">-</span>
                            )}
                          </TableCell>
                        )}
                        <TableCell className="text-xs text-right font-mono">
                          {slipGroup === 'KARYAWAN TETAP' ? (
                            <span className="text-muted-foreground text-[11px]">-</span>
                          ) : Number(slip.overtimePay || 0) > 0 ? (
                            <div>
                              <span className="font-semibold text-amber-700 dark:text-amber-400">
                                {fmtRp(slip.overtimePay)}
                              </span>
                              {arrearsInfo && arrearsInfo.paidHours > 0 && (
                                <span className="block text-[10px] text-muted-foreground">
                                  {arrearsInfo.paidHours.toFixed(1)}j bayar
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="text-muted-foreground">Rp 0</span>
                          )}
                        </TableCell>
                        <TableCell className="text-xs text-right font-mono text-red-600">
                          {Number(slip.bpjsKesehatan || 0) > 0 ? fmtRp(slip.bpjsKesehatan) : '-'}
                        </TableCell>
                        {filterSlipGroup !== 'RUMAH TANGGA' && (
                          <TableCell className="text-xs text-right font-mono">
                            {slipGroup !== 'SHIPMENT' ? (
                              <span className="text-muted-foreground">-</span>
                            ) : editingBpjsKelSlipId === slip.id ? (
                              <div className="flex items-center justify-end gap-1">
                                <Input
                                  type="number"
                                  min={0}
                                  value={editingBpjsKelValue}
                                  onChange={(e) => setEditingBpjsKelValue(e.target.value)}
                                  className="h-7 w-24 text-right text-xs font-mono px-1.5"
                                  disabled={savingBpjsKel}
                                />
                                <Button
                                  size="sm"
                                  variant="default"
                                  className="h-7 px-2 text-[10px]"
                                  disabled={savingBpjsKel}
                                  onClick={() => handleSaveBpjsKeluarga(slip)}
                                >
                                  Simpan
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-7 px-1.5 text-[10px]"
                                  disabled={savingBpjsKel}
                                  onClick={() => setEditingBpjsKelSlipId(null)}
                                >
                                  Batal
                                </Button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingBpjsKelSlipId(slip.id);
                                  setEditingBpjsKelValue(String(bpjsKelVal));
                                }}
                                className="inline-flex items-center gap-1 hover:underline text-rose-700 dark:text-rose-400"
                                title="Klik untuk isi/ubah BPJS Kesehatan Keluarga"
                              >
                                <span>{bpjsKelVal > 0 ? fmtRp(bpjsKelVal) : 'Isi'}</span>
                                <Edit size={10} className="opacity-60" />
                              </button>
                            )}
                          </TableCell>
                        )}
                        <TableCell className="text-xs text-right font-mono text-red-600">
                          {Number(slip.bpjsKetenagakerjaan || 0) > 0 ? fmtRp(slip.bpjsKetenagakerjaan) : '-'}
                          {Number(slip.lateDeduction || 0) > 0 && (
                            <span className="block text-[10px] text-amber-700 dark:text-amber-400">
                              Telat: {fmtRp(slip.lateDeduction)}
                            </span>
                          )}
                          {Number(slip.absenceDeduction || 0) > 0 && (
                            <span className="block text-[10px] text-red-700 dark:text-red-400">
                              Alpa: {fmtRp(slip.absenceDeduction)}
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="text-xs text-right font-mono font-bold text-emerald-700">
                          {fmtRp(slip.netSalary)}
                        </TableCell>
                        <TableCell>{slipStatusBadge(slip.status)}</TableCell>
                        <TableCell className="text-center">
                          {slip.publishedToEmployee ? (
                            <div className="flex items-center justify-center gap-1.5">
                              <Badge className="bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-300 text-[10px] gap-1 px-2 py-0.5">
                                <Smartphone size={10} /> Aktif di PWA
                              </Badge>
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-6 w-6 text-muted-foreground hover:text-red-600 rounded-lg"
                                title="Kunci / Sembunyikan dari PWA"
                                onClick={() => handleTogglePublish(slip)}
                              >
                                <Lock size={12} />
                              </Button>
                            </div>
                          ) : slip.requestedByEmployee ? (
                            <div className="flex flex-col items-center gap-1">
                              <Badge
                                className="bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 text-[10px] gap-1 px-2 py-0.5"
                                title={slip.requestReason || 'Diminta karyawan'}
                              >
                                <BellRing size={10} className="animate-pulse" /> Diminta Karyawan
                              </Badge>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-6 text-[10px] rounded-lg px-2 text-amber-700 border-amber-300 hover:bg-amber-50"
                                onClick={() => handleTogglePublish(slip)}
                              >
                                Setujui &amp; Buka
                              </Button>
                            </div>
                          ) : (
                            <div className="flex items-center justify-center gap-1.5">
                              <Badge variant="outline" className="text-muted-foreground text-[10px] gap-1 px-2 py-0.5">
                                <Lock size={10} /> Terkunci
                              </Badge>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-6 text-[10px] rounded-lg px-2 text-primary hover:bg-primary/10"
                                title="Aktifkan agar muncul di PWA karyawan"
                                onClick={() => handleTogglePublish(slip)}
                              >
                                Aktifkan
                              </Button>
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-center">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs rounded-xl gap-1 px-2.5 border-border hover:bg-emerald-50 hover:text-emerald-700 hover:border-emerald-200"
                            onClick={() => setPrintSlip(slip)}
                          >
                            <Printer size={12} />
                            <span>Slip Resmi</span>
                          </Button>
                        </TableCell>
                      </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            </Card>
          )}
        </div>
      )}

      {/* ════════════════════════════════════════════════════════════════════════ */}
      {/* TAB 3: PROFIL GAJI                                                      */}
      {/* ════════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'profiles' && (
        <div className="space-y-4">
          {/* Group Filter Pills */}
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { key: 'ALL', label: `Semua (${allUsers.length})` },
                { key: 'SHIPMENT', label: `Shipment (${activeUserGroupCounts.SHIPMENT})` },
                { key: 'RUMAH TANGGA', label: `Rumah Tangga (${activeUserGroupCounts['RUMAH TANGGA']})` },
                { key: 'KARYAWAN TETAP', label: `Karyawan Tetap (${activeUserGroupCounts['KARYAWAN TETAP']})` },
              ] as const
            ).map((pill) => (
              <button
                key={pill.key}
                type="button"
                onClick={() => setProfileGroupFilter(pill.key)}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold border transition-all ${
                  profileGroupFilter === pill.key
                    ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                    : 'bg-card text-muted-foreground border-border/80 hover:text-foreground hover:bg-muted/40'
                }`}
              >
                {pill.label}
              </button>
            ))}
          </div>

          {/* Search & Division Filter */}
          <div className="flex flex-wrap gap-2.5 items-center bg-card p-3.5 rounded-2xl border border-border/80 shadow-xs">
            <div className="relative min-w-[200px] flex-1">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder="Cari karyawan berdasarkan nama atau NIP…"
                className="pl-8 text-xs h-9 rounded-xl"
                value={profileSearch}
                onChange={(e) => setProfileSearch(e.target.value)}
              />
            </div>
            <Select value={profileDivFilter} onValueChange={setProfileDivFilter}>
              <SelectTrigger className="w-44 rounded-xl text-xs h-9 border-border">
                <SelectValue placeholder="Semua Divisi" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Semua Divisi</SelectItem>
                {divisions.map((d) => (
                  <SelectItem key={d.id} value={d.id}>
                    {d.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
            <span>
              <strong>{activeProfilesCount}</strong> dari <strong>{allUsers.length}</strong> karyawan aktif telah memiliki profil gaji tetap
            </span>
          </div>

          <Card className="rounded-2xl border-border/80 shadow-xs overflow-hidden bg-card">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/40 hover:bg-muted/40">
                    <TableHead className="text-xs font-bold text-foreground text-center w-12">No.</TableHead>
                    <TableHead className="text-xs font-bold text-foreground">Karyawan</TableHead>
                    <TableHead className="text-xs font-bold text-foreground">Kelompok</TableHead>
                    <TableHead className="text-xs font-bold text-foreground">Divisi</TableHead>
                    <TableHead className="text-xs font-bold text-foreground">Status Pegawai</TableHead>
                    <TableHead className="text-xs font-bold text-foreground text-right">Gaji Pokok / Upah Pokok</TableHead>
                    <TableHead className="text-xs font-bold text-foreground">Rekening Pembayaran</TableHead>
                    <TableHead className="text-xs font-bold text-foreground text-center">Aksi</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredUsers.map((u, idx) => {
                    const profile = profiles.find((p) => p.userId === u.id);
                    const grp = resolveFrpGroup(u);

                    return (
                      <TableRow key={u.id} className="hover:bg-muted/20">
                        <TableCell className="text-center text-xs font-mono text-muted-foreground">
                          {idx + 1}
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-2.5">
                            <div className="w-8 h-8 rounded-full bg-primary/10 text-primary font-bold text-xs flex items-center justify-center shrink-0">
                              {u.fullName.charAt(0)}
                            </div>
                            <div>
                              <p className="font-semibold text-xs text-foreground leading-tight">{u.fullName}</p>
                              <p className="text-[11px] text-muted-foreground font-mono">{u.nip}</p>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell>{groupBadge(grp)}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{u.divisionName || '-'}</TableCell>
                        <TableCell>
                          {profile ? (
                            <Badge className="bg-emerald-50 text-emerald-700 border-emerald-200 rounded-full text-[11px] font-medium">
                              {profile.employeeType === 'tetap' ? 'Tetap' : profile.employeeType === 'kontrak' ? 'Kontrak' : 'Magang'}
                            </Badge>
                          ) : (
                            <Badge variant="outline" className="text-amber-600 border-amber-300 bg-amber-50 rounded-full text-[11px]">
                              Belum Diatur
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-xs text-right font-mono font-bold text-emerald-700">
                          {profile ? fmtRp(profile.baseSalary) : <span className="text-muted-foreground">-</span>}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {profile?.bankName ? (
                            <span>
                              {profile.bankName} • <span className="font-mono">{profile.bankAccount}</span>
                            </span>
                          ) : (
                            <span className="text-muted-foreground italic">Belum ada rekening</span>
                          )}
                        </TableCell>
                        <TableCell className="text-center">
                          <Button
                            size="sm"
                            variant={profile ? 'outline' : 'default'}
                            className={`rounded-xl gap-1.5 text-xs h-7.5 ${
                              !profile ? 'bg-primary text-primary-foreground font-medium' : 'border-border'
                            }`}
                            onClick={() => setProfileUser({ id: u.id, name: u.fullName })}
                          >
                            {profile ? (
                              <>
                                <Edit size={12} /> Edit Profil
                              </>
                            ) : (
                              <>
                                <Plus size={12} /> Setup Gaji
                              </>
                            )}
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </Card>
        </div>
      )}

      {/* ════════════════════════════════════════════════════════════════════════ */}
      {/* TAB 4: PENGATURAN                                                       */}
      {/* ════════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'settings' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Card 1: Kebijakan Upah Pokok Tunggal PT FRP */}
            <Card className="rounded-2xl border-emerald-200/80 dark:border-emerald-800/40 shadow-xs bg-card">
              <CardHeader className="pb-3 border-b border-border/60">
                <div className="flex items-center justify-between">
                  <CardTitle className="text-sm font-bold flex items-center gap-2">
                    <Banknote size={16} className="text-emerald-600" /> Kebijakan Remunerasi PT. Fawwaz Reski Perwira
                  </CardTitle>
                  <Badge variant="outline" className="text-[10px] bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 border-emerald-300 font-bold">
                    Upah Pokok Tunggal
                  </Badge>
                </div>
                <CardDescription className="text-xs">
                  Sesuai ketetapan Direksi PT FRP, sistem remunerasi tidak menggunakan tunjangan. Penambahan hak kas resmi murni berasal dari SPKL bagi 80 personil sah.
                </CardDescription>
              </CardHeader>
              <CardContent className="p-4 sm:p-5 space-y-4">
                <div className="p-3 bg-emerald-50/40 dark:bg-emerald-950/20 rounded-xl border border-emerald-200/60 dark:border-emerald-800/40 space-y-1">
                  <div className="flex items-center justify-between text-xs font-bold text-emerald-900 dark:text-emerald-300">
                    <span>Status Seluruh Tunjangan Perusahaan</span>
                    <span className="font-mono text-emerald-700 dark:text-emerald-400">Rp 0 (Non-Aktif / Ditiadakan)</span>
                  </div>
                  <p className="text-[11px] text-muted-foreground leading-relaxed">
                    Komponen tunjangan jabatan, uang makan, transport, perumahan, dan kesehatan tidak berlaku di lingkungan PT. Fawwaz Reski Perwira.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">Standar Upah Pokok Baku Acuan (Rp)</Label>
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-semibold text-emerald-700">Rp</span>
                      <Input
                        type="number"
                        className="pl-9 rounded-xl text-xs h-9 font-mono font-bold"
                        value={4045050}
                        disabled
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">Plafon Lembur Sah (80 Personil)</Label>
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-semibold text-emerald-700">Rp</span>
                      <Input
                        type="text"
                        className="pl-9 rounded-xl text-xs h-9 font-mono font-bold"
                        value="76.000.000"
                        disabled
                      />
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Card 2: Deductions */}
            <Card className="rounded-2xl border-border/80 shadow-xs bg-card">
              <CardHeader className="pb-3 border-b border-border/60">
                <CardTitle className="text-sm font-bold flex items-center gap-2">
                  <AlertCircle size={16} className="text-amber-600" /> Aturan Pemotongan Kehadiran
                </CardTitle>
                <CardDescription className="text-xs">
                  Tarif pemotongan otomatis per menit keterlambatan dan hari ketidakhadiran (alfa).
                </CardDescription>
              </CardHeader>
              <CardContent className="p-4 sm:p-5 space-y-4">
                {/* Toggle Aktifkan / Nonaktifkan Pemotongan Gaji Keterlambatan */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl border border-border/80 bg-muted/40">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <Label className="text-xs font-bold text-foreground">
                        Aktifkan Pemotongan Gaji Keterlambatan
                      </Label>
                      {settingsForm.isLateDeductionEnabled ? (
                        <span className="px-2 py-0.5 text-[10px] font-bold bg-rose-500/10 text-rose-600 rounded-md border border-rose-300/40">
                          Aktif (Potong Gaji)
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 text-[10px] font-bold bg-emerald-500/10 text-emerald-600 rounded-md border border-emerald-300/40">
                          Nonaktif (Hanya Rekap Evaluasi)
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-muted-foreground leading-relaxed">
                      {settingsForm.isLateDeductionEnabled
                        ? 'Sistem akan memotong nominal gaji pokok secara otomatis berdasarkan menit keterlambatan saat slip digenerate.'
                        : 'Standar PT FRP saat ini: Menit keterlambatan tetap dihitung untuk laporan visual kinerja ke Dirut & Pimpinan, TANPA memotong nominal gaji karyawan.'}
                    </p>
                  </div>
                  <Switch
                    checked={settingsForm.isLateDeductionEnabled === true}
                    onCheckedChange={(val) =>
                      setSettingsForm((f) => ({ ...f, isLateDeductionEnabled: val }))
                    }
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  {[
                    ['Pot. per Menit Terlambat', 'lateDeductionPerMinute'],
                    ['Pot. per Hari Alfa', 'absenceDeductionPerDay'],
                  ].map(([label, key]) => (
                    <div key={key} className="space-y-1">
                      <Label className="text-xs text-muted-foreground">{label}</Label>
                      <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-semibold text-muted-foreground">Rp</span>
                        <Input
                          type="number"
                          className="pl-9 rounded-xl text-xs h-9 font-mono"
                          value={settingsForm[key as keyof PayrollSettings] as number}
                          onChange={(e) =>
                            setSettingsForm((f) => ({ ...f, [key]: Number(e.target.value) }))
                          }
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>

            {/* Card 3: BPJS (PT FRP) */}
            <Card className="rounded-2xl border-border/80 shadow-xs bg-card">
              <CardHeader className="pb-3 border-b border-border/60">
                <CardTitle className="text-sm font-bold flex items-center gap-2">
                  <ShieldCheck size={16} className="text-blue-600" /> Iuran BPJS Ketenagakerjaan &amp; Kesehatan (PT FRP)
                </CardTitle>
                <CardDescription className="text-xs">
                  Persentase pemotongan iuran jaminan sosial resmi PT. Fawwaz Reski Perwira (PPh 21 ditiadakan / 0%).
                </CardDescription>
              </CardHeader>
              <CardContent className="p-4 sm:p-5 grid grid-cols-2 sm:grid-cols-4 gap-3.5">
                {[
                  ['BPJS Naker Karyawan (3%)', 'bpjsKetenagakerjaanEmployee'],
                  ['BPJS Kes. Karyawan (1%)', 'bpjsKesehatanEmployee'],
                  ['BPJS Naker Perusahaan', 'bpjsKetenagakerjaanEmployer'],
                  ['BPJS Kes. Perusahaan', 'bpjsKesehatanEmployer'],
                ].map(([label, key]) => (
                  <div key={key} className="space-y-1">
                    <Label className="text-xs text-muted-foreground">{label}</Label>
                    <div className="relative">
                      <Input
                        type="number"
                        step="0.1"
                        className="pr-7 rounded-xl text-xs h-9 font-mono"
                        value={settingsForm[key as keyof PayrollSettings] as number}
                        onChange={(e) =>
                          setSettingsForm((f) => ({ ...f, [key]: Number(e.target.value) }))
                        }
                      />
                      <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">%</span>
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>

            {/* Card 4: Overtime Sync */}
            <Card className="rounded-2xl border-border/80 shadow-xs bg-card">
              <CardHeader className="pb-3 border-b border-border/60">
                <CardTitle className="text-sm font-bold flex items-center gap-2">
                  <Clock size={16} className="text-amber-500" /> Integrasi Otomatis Lembur
                </CardTitle>
                <CardDescription className="text-xs">
                  Hubungkan modul persetujuan lembur langsung ke dalam slip penggajian.
                </CardDescription>
              </CardHeader>
              <CardContent className="p-4 sm:p-5">
                <div className="flex items-center justify-between gap-4 p-3 bg-muted/30 rounded-xl border border-border/60">
                  <div>
                    <p className="text-xs font-bold text-foreground">Sertakan Uang Lembur ke Slip Payroll</p>
                    <p className="text-[11px] text-muted-foreground mt-0.5">
                      Pengajuan lembur yang telah disetujui (approved) otomatis dihitung dan dimasukkan ke penghasilan slip.
                    </p>
                  </div>
                  <Switch
                    checked={settingsForm.includeOvertimeInPayroll}
                    onCheckedChange={(v) => setSettingsForm((f) => ({ ...f, includeOvertimeInPayroll: v }))}
                  />
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Interactive Calculator */}
          <Card className="rounded-2xl border-border/80 shadow-xs bg-card overflow-hidden">
            <CardHeader className="border-b border-border/60 pb-3">
              <CardTitle className="text-sm font-bold flex items-center gap-2">
                <Calculator size={16} className="text-primary" /> Simulator Perhitungan Slip Gaji
              </CardTitle>
              <CardDescription className="text-xs">
                Coba kalkulasi estimasi take-home pay berdasarkan konfigurasi parameter yang aktif saat ini.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-4 sm:p-5">
              <SimulatorPanel settings={settingsForm} />
            </CardContent>
          </Card>

          <div className="flex justify-end pt-2">
            <Button onClick={handleSaveSettings} className="gap-2 rounded-xl bg-primary text-primary-foreground font-semibold px-6 shadow-sm">
              <CheckCircle2 size={15} /> Simpan Pengaturan Payroll
            </Button>
          </div>
        </div>
      )}

      {/* ════════════════════════════════════════════════════════════════════════ */}
      {/* TAB 5: LAPORAN & TREN                                                   */}
      {/* ════════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'analytics' && (
        <div className="space-y-5">
          {analytics.trend.length === 0 ? (
            <Card className="rounded-2xl border-dashed border-border bg-card/40">
              <CardContent className="p-12 flex flex-col items-center gap-3 text-center">
                <div className="w-12 h-12 rounded-2xl bg-muted text-muted-foreground flex items-center justify-center">
                  <BarChart3 size={24} />
                </div>
                <p className="text-muted-foreground text-xs max-w-sm">
                  Belum ada data analitik. Buat periode dan generate slip gaji untuk melihat tren penggajian.
                </p>
              </CardContent>
            </Card>
          ) : (
            <>
              {/* Trend Chart */}
              <Card className="rounded-2xl border-border/80 shadow-xs bg-card">
                <CardHeader className="pb-3 border-b border-border/60">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div>
                      <CardTitle className="text-sm font-bold flex items-center gap-2">
                        <TrendingUp size={16} className="text-primary" /> Tren Penggajian (6 Periode Terakhir)
                      </CardTitle>
                      <CardDescription className="text-xs mt-0.5">
                        Perbandingan total gaji bersih berdasarkan kelompok resmi PT. FRP (Shipment, Rumah Tangga, Karyawan Tetap).
                      </CardDescription>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(
                        [
                          { key: 'ALL', label: 'Semua Kelompok' },
                          { key: 'SHIPMENT', label: 'Shipment' },
                          { key: 'RUMAH TANGGA', label: 'Rumah Tangga' },
                          { key: 'KARYAWAN TETAP', label: 'Karyawan Tetap' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.key}
                          type="button"
                          onClick={() => setAnalyticsGroupFilter(opt.key)}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-all border ${
                            analyticsGroupFilter === opt.key
                              ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                              : 'bg-muted/40 text-muted-foreground border-border/60 hover:bg-muted'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="p-5 space-y-4">
                  {analytics.trend.map((t) => {
                    const max = Math.max(...analytics.trend.map((x) => x.net), 1);
                    const pct = t.net > 0 ? (t.net / max) * 100 : 0;
                    const barColor =
                      analyticsGroupFilter === 'SHIPMENT'
                        ? 'from-sky-600 to-sky-400'
                        : analyticsGroupFilter === 'RUMAH TANGGA'
                          ? 'from-amber-600 to-amber-400'
                          : analyticsGroupFilter === 'KARYAWAN TETAP'
                            ? 'from-violet-600 to-violet-400'
                            : 'from-primary to-emerald-500';
                    return (
                      <div key={t.periodId} className="space-y-1.5">
                        <div className="flex items-center gap-3">
                          <span className="text-xs text-muted-foreground font-medium w-28 shrink-0 text-right">
                            {t.label}
                          </span>
                          <div className="flex-1 bg-muted/60 rounded-full h-6 overflow-hidden p-0.5 border border-border/50">
                            <div
                              className={`h-full bg-gradient-to-r ${barColor} rounded-full transition-all flex items-center justify-end pr-2.5 shadow-xs`}
                              style={{ width: `${t.net > 0 ? Math.max(pct, 5) : 0}%` }}
                            >
                              {pct > 25 && <span className="text-[10px] text-white font-bold">{fmtRp(t.net)}</span>}
                            </div>
                          </div>
                          <span className="text-xs font-bold w-28 text-right font-mono text-foreground">
                            {fmtRp(t.net)}
                          </span>
                        </div>
                        {analyticsGroupFilter === 'ALL' && t.count > 0 && (
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pl-31 text-[11px] text-muted-foreground">
                            <span className="inline-flex items-center gap-1">
                              <span className="w-2 h-2 rounded-full bg-sky-500" />
                              Shipment ({t.byGroup.SHIPMENT.count}): <strong className="font-mono text-foreground">{fmtRp(t.byGroup.SHIPMENT.net)}</strong>
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <span className="w-2 h-2 rounded-full bg-amber-500" />
                              Rumah Tangga ({t.byGroup['RUMAH TANGGA'].count}): <strong className="font-mono text-foreground">{fmtRp(t.byGroup['RUMAH TANGGA'].net)}</strong>
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <span className="w-2 h-2 rounded-full bg-violet-500" />
                              Karyawan Tetap ({t.byGroup['KARYAWAN TETAP'].count}): <strong className="font-mono text-foreground">{fmtRp(t.byGroup['KARYAWAN TETAP'].net)}</strong>
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </CardContent>
              </Card>

              {/* Group Breakdown (3 Official FRP Groups) */}
              {analytics.grandTotal.count > 0 && (
                <Card className="rounded-2xl border-border/80 shadow-xs bg-card overflow-hidden">
                  <CardHeader className="pb-3 border-b border-border/60">
                    <CardTitle className="text-sm font-bold flex items-center gap-2">
                      <Building2 size={16} className="text-primary" /> Alokasi Biaya Penggajian per Kelompok
                    </CardTitle>
                    <CardDescription className="text-xs">
                      Distribusi beban gaji periode {activeSummaryPeriod?.periodLabel || activePeriodYm} berdasarkan 3 kelompok resmi (Shipment, Rumah Tangga, Karyawan Tetap).
                    </CardDescription>
                  </CardHeader>
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow className="bg-muted/40 hover:bg-muted/40">
                          <TableHead className="text-xs font-bold text-foreground">Kelompok</TableHead>
                          <TableHead className="text-xs font-bold text-foreground text-center">Jumlah Karyawan</TableHead>
                          <TableHead className="text-xs font-bold text-foreground text-right">Gaji Pokok</TableHead>
                          <TableHead className="text-xs font-bold text-foreground text-right">Lembur (N-1)</TableHead>
                          <TableHead className="text-xs font-bold text-foreground text-right">Total Bruto</TableHead>
                          <TableHead className="text-xs font-bold text-foreground text-right text-rose-600">Potongan</TableHead>
                          <TableHead className="text-xs font-bold text-foreground text-right text-emerald-700">
                            Total Netto
                          </TableHead>
                          <TableHead className="text-xs font-bold text-foreground text-right">Porsi</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {analytics.groupBreakdown.map((g) => (
                          <TableRow
                            key={g.key}
                            onClick={() => openGroupSlips(g.key)}
                            className="hover:bg-muted/30 cursor-pointer transition-colors"
                            title={`Klik untuk melihat rincian slip gaji ${g.name}`}
                          >
                            <TableCell>
                              <div className="flex items-center gap-2.5">
                                {groupBadge(g.key)}
                                <div>
                                  <div className="text-xs font-bold text-foreground">{g.name}</div>
                                  <div className="text-[10px] text-muted-foreground">{g.subtitle}</div>
                                </div>
                              </div>
                            </TableCell>
                            <TableCell className="text-center font-semibold text-xs">{g.count} orang</TableCell>
                            <TableCell className="text-right font-mono text-xs">{fmtRp(g.totalBase)}</TableCell>
                            <TableCell className="text-right font-mono text-xs text-sky-700 dark:text-sky-400">
                              {g.key === 'KARYAWAN TETAP' ? (
                                <span className="text-muted-foreground text-[11px]">Non-Lembur</span>
                              ) : (
                                fmtRp(g.totalOvertime)
                              )}
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs">{fmtRp(g.totalGross)}</TableCell>
                            <TableCell className="text-right font-mono text-xs text-rose-600">
                              {fmtRp(g.totalDeductions)}
                            </TableCell>
                            <TableCell className="text-right font-mono font-bold text-emerald-700 dark:text-emerald-400 text-xs">
                              {fmtRp(g.totalNet)}
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs text-muted-foreground">
                              {g.sharePct.toFixed(1)}%
                            </TableCell>
                          </TableRow>
                        ))}
                        <TableRow className="bg-muted/50 hover:bg-muted/50 font-bold border-t-2 border-border">
                          <TableCell className="text-xs font-bold text-foreground">Total Keseluruhan</TableCell>
                          <TableCell className="text-center text-xs font-bold">
                            {analytics.grandTotal.count} orang
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs font-bold">
                            {fmtRp(analytics.grandTotal.totalBase)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs font-bold text-sky-700 dark:text-sky-400">
                            {fmtRp(analytics.grandTotal.totalOvertime)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs font-bold">
                            {fmtRp(analytics.grandTotal.totalGross)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs font-bold text-rose-600">
                            {fmtRp(analytics.grandTotal.totalDeductions)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs font-bold text-emerald-700 dark:text-emerald-400">
                            {fmtRp(analytics.grandTotal.totalNet)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs font-bold">100.0%</TableCell>
                        </TableRow>
                      </TableBody>
                    </Table>
                  </div>
                </Card>
              )}
            </>
          )}

          {/* Rekapitulasi Time Sheet & Lembur Bulanan Resmi (Format Matriks Lengkap per 3 Kelompok — Real-Time DB) */}
          <Card className="rounded-2xl border-border/80 shadow-xs bg-card overflow-hidden">
            <CardHeader className="pb-3 border-b border-border/60">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div>
                  <CardTitle className="text-sm font-bold flex flex-wrap items-center gap-2">
                    <Layers size={16} className="text-primary" />
                    <span>Rekapitulasi Laporan Bulanan Lengkap (Time Sheet, Lembur, Gaji &amp; Potongan)</span>
                    {liveMonthSyncedAt && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/10 text-emerald-700 border border-emerald-500/25">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                        Live DB • {liveMonthSyncedAt}
                      </span>
                    )}
                  </CardTitle>
                  <CardDescription className="text-xs mt-0.5">
                    Sinkron real-time PostgreSQL periode <strong>{activeSummaryPeriod?.periodLabel || activePeriodYm}</strong> — potongan keterlambatan hanya aktif untuk 3 Karyawan Tetap, divisi Makassar bebas status alpa.
                  </CardDescription>
                </div>
                <Button
                  size="sm"
                  onClick={() => openMonthlyTimeSheet('ALL')}
                  className="rounded-xl gap-1.5 text-xs font-bold shrink-0"
                >
                  <Layers size={13} /> Buka Semua Kelompok
                </Button>
              </div>
            </CardHeader>
            <CardContent className="p-4 sm:p-5">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                {[
                  {
                    key: 'SHIPMENT' as FrpGroupKey,
                    title: 'Kelompok Shipment',
                    subtitle: 'Personil Lapangan (FR07034–FR07080)',
                    policyNote: 'BPJS 4% • Tanpa Pot. Telat • Makassar Bebas Alpa',
                    icon: Ship,
                    accent: 'border-sky-200/80 hover:border-sky-400 bg-sky-50/40 dark:bg-sky-950/20',
                    iconBg: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
                    btnClass: 'text-sky-700 dark:text-sky-300',
                  },
                  {
                    key: 'RUMAH TANGGA' as FrpGroupKey,
                    title: 'Kelompok Rumah Tangga',
                    subtitle: 'Wisma Biring Ere (FR07001–FR07033)',
                    policyNote: 'BPJS 4% • Tanpa Pot. Telat • Pagu Lembur Rp 4 Jt',
                    icon: Home,
                    accent: 'border-amber-200/80 hover:border-amber-400 bg-amber-50/40 dark:bg-amber-950/20',
                    iconBg: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
                    btnClass: 'text-amber-700 dark:text-amber-300',
                  },
                  {
                    key: 'KARYAWAN TETAP' as FrpGroupKey,
                    title: 'Kelompok Karyawan Tetap',
                    subtitle: 'Muh Aslam Faisal, La Unga Samsi, Takdir',
                    policyNote: 'Pot. Telat Rp 1.000/mnt • Non-Lembur (Rp 0)',
                    icon: UserCheck,
                    accent: 'border-violet-200/80 hover:border-violet-400 bg-violet-50/40 dark:bg-violet-950/20',
                    iconBg: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
                    btnClass: 'text-violet-700 dark:text-violet-300',
                  },
                ].map((item) => {
                  const Icon = item.icon;
                  const stat = liveGroupCardsData[item.key];
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => openMonthlyTimeSheet(item.key)}
                      className={`text-left p-4 rounded-xl border transition-all group flex flex-col justify-between gap-3 ${item.accent}`}
                    >
                      <div className="space-y-2.5">
                        <div className="flex items-start gap-3">
                          <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${item.iconBg}`}>
                            <Icon size={17} />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <p className="text-xs font-bold text-foreground truncate">{item.title}</p>
                              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-card border border-border/70 text-foreground shrink-0">
                                {stat.count} Org
                              </span>
                            </div>
                            <p className="text-[11px] text-muted-foreground mt-0.5 truncate">{item.subtitle}</p>
                          </div>
                        </div>

                        {/* Live Real-Time Metrics Grid */}
                        <div className="grid grid-cols-2 gap-2 pt-2 border-t border-border/50 text-[10.5px]">
                          <div className="bg-card/80 rounded-lg px-2 py-1.5 border border-border/50">
                            <span className="text-muted-foreground block">Hadir ({activePeriodYm})</span>
                            <span className="font-mono font-bold text-foreground">{stat.totalHadir} HK</span>
                          </div>
                          <div className="bg-card/80 rounded-lg px-2 py-1.5 border border-border/50">
                            {item.key === 'KARYAWAN TETAP' ? (
                              <>
                                <span className="text-muted-foreground block">Denda Telat</span>
                                <span className="font-mono font-bold text-amber-700 dark:text-amber-400">
                                  {stat.latePenalty > 0 ? fmtRp(stat.latePenalty) : 'Rp 0'}
                                </span>
                              </>
                            ) : (
                              <>
                                <span className="text-muted-foreground block">Lembur {arrearsRecap?.sourceOvertimeMonth ? `(${arrearsRecap.sourceOvertimeMonth})` : ''} • {stat.otHours.toFixed(1)}j</span>
                                <span className="font-mono font-bold text-sky-700 dark:text-sky-400">
                                  {fmtRp(stat.otPay)}
                                </span>
                              </>
                            )}
                          </div>
                          <div className="col-span-2 bg-card/80 rounded-lg px-2 py-1.5 border border-border/50 flex items-center justify-between">
                            <span className="text-muted-foreground">Total Gaji Netto</span>
                            <span className="font-mono font-black text-emerald-700 dark:text-emerald-400">
                              {fmtRp(stat.totalNet)}
                            </span>
                          </div>
                        </div>
                        <p className="text-[10px] text-muted-foreground">{item.policyNote}</p>
                      </div>

                      <div className={`flex items-center justify-between text-[11px] font-bold pt-2 border-t border-border/50 ${item.btnClass}`}>
                        <span>Buka Matriks Bulanan ({activeSummaryPeriod?.periodLabel || activePeriodYm})</span>
                        <ArrowRight size={13} className="group-hover:translate-x-0.5 transition-transform" />
                      </div>
                    </button>
                  );
                })}
              </div>
            </CardContent>
          </Card>

          <div className="flex justify-end">
            <Button variant="outline" className="rounded-xl gap-2 text-xs border-border" onClick={handleExportCsv}>
              <Download size={13} /> Export Laporan CSV Lengkap
            </Button>
            <Button variant="outline" className="rounded-xl gap-2 text-xs border-rose-300 text-rose-700 hover:bg-rose-50" onClick={handleExportPdf}>
              <FileText size={13} /> Export Laporan PDF
            </Button>
          </div>
        </div>
      )}

      {/* ════════════════════════════════════════════════════════════════════════ */}
      {/* TAB LEMBUR BULAN MUNDUR (N-1 -> PAYROLL N)                              */}
      {/* ════════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'arrears' && (
        <HrmOvertimeArrearsPayrollTab
          initialPayrollMonth={activePeriodYm}
          onSynced={() => loadAllPayrollFromBackend(false)}
        />
      )}

      {/* ════════════════════════════════════════════════════════════════════════ */}
      {/* TAB KHUSUS: LAPORAN GAJI PETUGAS LAPANGAN OKTOBER 2026                 */}
      {/* ════════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'special-october' && <HrmSpecialOctoberPayrollReport />}

      {/* ── Create Period Dialog ── */}
      <HrmTimeSheetPdfModal
        open={timeSheetModalOpen}
        onClose={() => setTimeSheetModalOpen(false)}
        employees={allUsers}
        attendances={liveMonthAttendances.length > 0 ? liveMonthAttendances : hrmService.getAttendances()}
        overtimes={liveMonthOvertimes.length > 0 ? liveMonthOvertimes : hrmService.getOvertimeRecords()}
        leaves={hrmService.getLeaves()}
        initialMonth={activePeriodYm}
        initialGroup={timeSheetInitialGroup}
      />
      <Dialog open={createPeriodOpen} onOpenChange={setCreatePeriodOpen}>
        <DialogContent className="max-w-sm rounded-2xl border border-border shadow-xl">
          <DialogHeader>
            <DialogTitle className="text-base font-bold flex items-center gap-2">
              <CalendarRange size={18} className="text-primary" /> Buat Periode Penggajian Baru
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3.5 py-2">
            <div className="space-y-1">
              <Label className="text-xs font-semibold">Bulan</Label>
              <Select value={String(createMonth)} onValueChange={(v) => setCreateMonth(Number(v))}>
                <SelectTrigger className="rounded-xl text-xs h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MONTH_NAMES.map((m, i) => (
                    <SelectItem key={i} value={String(i + 1)}>
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label className="text-xs font-semibold">Tahun</Label>
              <Input
                type="number"
                className="rounded-xl text-xs h-9 font-mono"
                value={createYear}
                onChange={(e) => setCreateYear(Number(e.target.value))}
              />
            </div>
            <div className="bg-primary/5 border border-primary/20 rounded-xl p-3 text-xs text-center">
              <span className="text-muted-foreground">Periode yang akan dibuat: </span>
              <strong className="text-primary font-bold block text-sm mt-0.5">
                {MONTH_NAMES[createMonth - 1]} {createYear}
              </strong>
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setCreatePeriodOpen(false)} className="rounded-xl text-xs">
              Batal
            </Button>
            <Button onClick={handleCreatePeriod} className="rounded-xl gap-1.5 text-xs">
              <Plus size={14} /> Buat Periode
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Salary Profile Modal */}
      {profileUser && (
        <SalaryProfileDialog
          open={!!profileUser}
          userId={profileUser.id}
          userName={profileUser.name}
          onClose={() => setProfileUser(null)}
          onSaved={refresh}
        />
      )}

      {/* Print Slip Modal */}
      <PrintSlipModal slip={printSlip} open={!!printSlip} onClose={() => setPrintSlip(null)} />
    </div>
  );
};