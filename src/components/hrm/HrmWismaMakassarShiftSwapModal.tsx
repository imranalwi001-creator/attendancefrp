import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeftRight, Calendar, Check, Clock, Loader2, RefreshCw, Send, Users, X } from 'lucide-react';
import { toast } from 'sonner';

const API_BASE = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');

interface ScheduleItem {
  schedule_date: string;
  shift_code?: string;
  shift_name?: string;
  start_time?: string;
  end_time?: string;
  is_off?: boolean;
}

interface ColleagueItem {
  id: string;
  nip: string;
  full_name: string;
  phone?: string;
  division_name?: string;
  schedules: ScheduleItem[];
}

interface SwapHistoryItem {
  id: string;
  requester_id: string;
  substitute_id: string;
  swap_date: string;
  original_shift: string;
  target_shift: string;
  reason: string;
  peer_status: string;
  supervisor_status: string;
  status: string;
  approval_notes?: string;
  requester_name: string;
  requester_nip: string;
  substitute_name?: string;
  substitute_nip?: string;
  created_at: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  userId: string;
  onSwapped?: () => void;
  onIncomingCountChange?: (count: number) => void;
}

function formatScheduleBadge(s?: ScheduleItem): string {
  if (!s) return 'Belum terjadwal';
  if (s.is_off) return 'OFF (Libur)';
  const start = (s.start_time || '').slice(0, 5);
  const end = (s.end_time || '').slice(0, 5);
  return `${s.shift_name || s.shift_code || 'Shift'}${start ? ` (${start}-${end})` : ''}`;
}

function getTodayWitaIso(): string {
  const now = new Date();
  const wita = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return wita.toISOString().slice(0, 10);
}

export const HrmWismaMakassarShiftSwapModal: React.FC<Props> = ({
  open,
  onClose,
  userId,
  onSwapped,
  onIncomingCountChange,
}) => {
  const [tab, setTab] = useState<'ajukan' | 'masuk' | 'riwayat'>('ajukan');
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [respondingId, setRespondingId] = useState<string | null>(null);

  const [colleagues, setColleagues] = useState<ColleagueItem[]>([]);
  const [mySchedules, setMySchedules] = useState<ScheduleItem[]>([]);
  const [incoming, setIncoming] = useState<SwapHistoryItem[]>([]);
  const [history, setHistory] = useState<SwapHistoryItem[]>([]);

  const [swapDate, setSwapDate] = useState<string>(getTodayWitaIso);
  const [substituteId, setSubstituteId] = useState<string>('');
  const [reason, setReason] = useState<string>('');

  const fetchData = async () => {
    if (!userId) return;
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/api/wisma-makassar/shift-swaps?userId=${encodeURIComponent(userId)}`);
      const json = await res.json();
      if (json.success && json.eligible) {
        setColleagues(json.colleagues || []);
        setMySchedules(json.mySchedules || []);
        setIncoming(json.incoming || []);
        setHistory(json.history || []);
        if (typeof onIncomingCountChange === 'function') {
          onIncomingCountChange((json.incoming || []).length);
        }
        if ((json.incoming || []).length > 0 && !substituteId) {
          setTab('masuk');
        }
      }
    } catch (err: any) {
      toast.error('Gagal memuat data tukar shift: ' + (err?.message || 'Error'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      fetchData();
    }
  }, [open, userId]);

  const myShiftOnDate = useMemo(
    () => mySchedules.find((s) => s.schedule_date?.slice(0, 10) === swapDate),
    [mySchedules, swapDate]
  );

  const selectedColleague = useMemo(
    () => colleagues.find((c) => c.id === substituteId) || null,
    [colleagues, substituteId]
  );

  const colleagueShiftOnDate = useMemo(
    () => selectedColleague?.schedules.find((s) => s.schedule_date?.slice(0, 10) === swapDate),
    [selectedColleague, swapDate]
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!substituteId) {
      toast.error('Pilih rekan Wisma Makassar terlebih dahulu');
      return;
    }
    if (!swapDate) {
      toast.error('Pilih tanggal tukar shift');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch(`${API_BASE}/api/wisma-makassar/shift-swaps`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requesterId: userId,
          substituteId,
          swapDate,
          reason: reason.trim() || 'Tukar shift antar rekan Wisma Makassar',
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        toast.error(json.error || 'Gagal mengirim permintaan tukar shift');
        return;
      }
      toast.success(json.message || 'Permintaan tukar shift berhasil dikirim');
      setReason('');
      setSubstituteId('');
      setTab('riwayat');
      await fetchData();
    } catch (err: any) {
      toast.error('Gagal mengirim permintaan: ' + (err?.message || 'Error'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRespond = async (swapId: string, action: 'approve' | 'reject') => {
    setRespondingId(swapId);
    try {
      const res = await fetch(`${API_BASE}/api/wisma-makassar/shift-swaps/${swapId}/respond`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          responderId: userId,
          action,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        toast.error(json.error || 'Gagal memproses persetujuan tukar shift');
        return;
      }
      toast.success(json.message || (action === 'approve' ? 'Shift berhasil ditukar otomatis!' : 'Permintaan ditolak'));
      await fetchData();
      if (action === 'approve' && typeof onSwapped === 'function') {
        onSwapped();
      }
    } catch (err: any) {
      toast.error('Gagal memproses respons: ' + (err?.message || 'Error'));
    } finally {
      setRespondingId(null);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[90] flex items-end sm:items-center justify-center bg-slate-950/60 backdrop-blur-sm p-0 sm:p-4">
      <div className="w-full sm:max-w-md bg-white dark:bg-[#10171A] rounded-t-3xl sm:rounded-3xl border border-slate-200 dark:border-white/10 shadow-2xl max-h-[90vh] flex flex-col overflow-hidden animate-in slide-in-from-bottom-6 duration-200">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-100 dark:border-white/[0.07] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-teal-500/10 text-[#0D7A5F] dark:text-teal-400 flex items-center justify-center shrink-0">
              <ArrowLeftRight className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white truncate">
                Tukar Shift Wisma Makassar
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                Setuju di PWA → jadwal otomatis tertukar
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={fetchData}
              className="w-9 h-9 rounded-xl flex items-center justify-center text-slate-500 hover:bg-slate-100 dark:hover:bg-white/[0.06]"
              aria-label="Muat ulang"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="w-9 h-9 rounded-xl flex items-center justify-center text-slate-500 hover:bg-slate-100 dark:hover:bg-white/[0.06]"
              aria-label="Tutup"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div className="px-4 pt-3 pb-2 grid grid-cols-3 gap-1.5 bg-slate-50/70 dark:bg-white/[0.02] border-b border-slate-100 dark:border-white/[0.06]">
          <button
            type="button"
            onClick={() => setTab('ajukan')}
            className={`h-10 rounded-xl text-xs font-semibold transition-colors ${
              tab === 'ajukan'
                ? 'bg-[#0D7A5F] text-white shadow-sm'
                : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-white/[0.06]'
            }`}
          >
            Ajukan
          </button>
          <button
            type="button"
            onClick={() => setTab('masuk')}
            className={`h-10 rounded-xl text-xs font-semibold transition-colors relative flex items-center justify-center gap-1.5 ${
              tab === 'masuk'
                ? 'bg-[#0D7A5F] text-white shadow-sm'
                : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-white/[0.06]'
            }`}
          >
            <span>Masuk</span>
            {incoming.length > 0 && (
              <span className="px-1.5 py-0.5 text-[10px] font-bold rounded-full bg-amber-500 text-white leading-none">
                {incoming.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setTab('riwayat')}
            className={`h-10 rounded-xl text-xs font-semibold transition-colors ${
              tab === 'riwayat'
                ? 'bg-[#0D7A5F] text-white shadow-sm'
                : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-white/[0.06]'
            }`}
          >
            Riwayat ({history.length})
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto flex-1 space-y-4 pb-8">
          {loading && colleagues.length === 0 ? (
            <div className="py-10 flex flex-col items-center justify-center text-slate-400 gap-2">
              <Loader2 className="w-6 h-6 animate-spin text-[#0D7A5F]" />
              <p className="text-xs">Memuat jadwal Divisi Wisma Makassar...</p>
            </div>
          ) : tab === 'ajukan' ? (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                  Tanggal Tukar Shift
                </label>
                <div className="relative">
                  <Calendar className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="date"
                    min={getTodayWitaIso()}
                    value={swapDate}
                    onChange={(e) => setSwapDate(e.target.value)}
                    className="w-full h-12 pl-10 pr-3.5 rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-white/[0.04] text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#0D7A5F]"
                    required
                  />
                </div>
                <div className="mt-2 px-3 py-2 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200/70 dark:border-emerald-500/20 text-xs flex items-center justify-between gap-2">
                  <span className="text-emerald-800 dark:text-emerald-300 font-medium">Jadwal Anda:</span>
                  <span className="font-bold text-emerald-900 dark:text-emerald-200 text-right">
                    {formatScheduleBadge(myShiftOnDate)}
                  </span>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                  Pilih Rekan Wisma Makassar
                </label>
                <div className="space-y-2">
                  {colleagues.map((c) => {
                    const cSched = c.schedules.find((s) => s.schedule_date?.slice(0, 10) === swapDate);
                    const isSelected = substituteId === c.id;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setSubstituteId(c.id)}
                        className={`w-full p-3 rounded-xl border text-left transition-all flex items-center justify-between gap-3 ${
                          isSelected
                            ? 'border-[#0D7A5F] bg-teal-50/70 dark:bg-teal-500/15 ring-1 ring-[#0D7A5F]'
                            : 'border-slate-200 dark:border-white/10 bg-white dark:bg-white/[0.03] hover:border-slate-300'
                        }`}
                      >
                        <div className="min-w-0">
                          <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                            {c.full_name}
                          </p>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            {c.nip} • {formatScheduleBadge(cSched)}
                          </p>
                        </div>
                        <div
                          className={`w-5 h-5 rounded-full border flex items-center justify-center shrink-0 ${
                            isSelected
                              ? 'bg-[#0D7A5F] border-[#0D7A5F] text-white'
                              : 'border-slate-300 dark:border-white/20'
                          }`}
                        >
                          {isSelected && <Check className="w-3.5 h-3.5" />}
                        </div>
                      </button>
                    );
                  })}
                  {colleagues.length === 0 && (
                    <p className="text-xs text-slate-500 text-center py-4">
                      Belum ada rekan aktif lain di Divisi Wisma Makassar.
                    </p>
                  )}
                </div>
              </div>

              {selectedColleague && (
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-white/[0.04] border border-slate-200/80 dark:border-white/10 text-[11.5px] space-y-1">
                  <p className="font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                    <ArrowLeftRight className="w-3.5 h-3.5 text-[#0D7A5F]" /> Pratinjau Pertukaran ({swapDate})
                  </p>
                  <p className="text-slate-600 dark:text-slate-300">
                    Anda mendapat: <span className="font-bold">{formatScheduleBadge(colleagueShiftOnDate)}</span>
                  </p>
                  <p className="text-slate-600 dark:text-slate-300">
                    {selectedColleague.full_name} mendapat: <span className="font-bold">{formatScheduleBadge(myShiftOnDate)}</span>
                  </p>
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                  Alasan Tukar Shift (Opsional)
                </label>
                <textarea
                  rows={2}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Contoh: Keperluan keluarga, sudah koordinasi dengan rekan..."
                  className="w-full p-3 rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-white/[0.04] text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#0D7A5F]"
                />
              </div>

              <button
                type="submit"
                disabled={submitting || !substituteId}
                className="w-full h-12 rounded-xl bg-[#0D7A5F] hover:bg-[#0B6A52] disabled:opacity-50 text-white text-sm font-bold flex items-center justify-center gap-2 shadow-sm active:scale-[0.99] transition-transform"
              >
                {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                Kirim Permintaan Tukar Shift
              </button>
            </form>
          ) : tab === 'masuk' ? (
            <div className="space-y-3">
              {incoming.length === 0 ? (
                <div className="py-10 text-center space-y-2">
                  <Users className="w-8 h-8 text-slate-300 mx-auto" />
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Tidak ada permintaan tukar shift yang menunggu persetujuan Anda.
                  </p>
                </div>
              ) : (
                incoming.map((item) => {
                  const busy = respondingId === item.id;
                  return (
                    <div
                      key={item.id}
                      className="p-4 rounded-2xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/50 dark:bg-amber-500/10 space-y-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="text-xs font-bold text-slate-900 dark:text-white">
                            {item.requester_name} ({item.requester_nip})
                          </p>
                          <p className="text-[11px] text-amber-700 dark:text-amber-300 font-semibold mt-0.5 flex items-center gap-1">
                            <Clock className="w-3.5 h-3.5" /> Tanggal: {item.swap_date?.slice(0, 10)}
                          </p>
                        </div>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-white">
                          Menunggu Anda
                        </span>
                      </div>

                      <div className="text-[11.5px] space-y-1 bg-white/80 dark:bg-black/20 p-2.5 rounded-xl">
                        <p className="text-slate-600 dark:text-slate-300">
                          Jadwal {item.requester_name}: <span className="font-semibold text-slate-900 dark:text-white">{item.original_shift}</span>
                        </p>
                        <p className="text-slate-600 dark:text-slate-300">
                          Jadwal Anda: <span className="font-semibold text-slate-900 dark:text-white">{item.target_shift}</span>
                        </p>
                        {item.reason && (
                          <p className="text-slate-500 dark:text-slate-400 italic pt-0.5">"{item.reason}"</p>
                        )}
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleRespond(item.id, 'reject')}
                          className="h-12 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-white dark:bg-rose-500/10 text-rose-600 dark:text-rose-400 text-xs font-bold flex items-center justify-center gap-1.5 active:scale-[0.98]"
                        >
                          <X className="w-4 h-4" /> Tolak
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleRespond(item.id, 'approve')}
                          className="h-12 rounded-xl bg-[#0D7A5F] hover:bg-[#0B6A52] text-white text-xs font-bold flex items-center justify-center gap-1.5 shadow-sm active:scale-[0.98]"
                        >
                          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                          Setujui & Tukar
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              {history.length === 0 ? (
                <p className="text-xs text-slate-500 text-center py-8">Belum ada riwayat tukar shift.</p>
              ) : (
                history.map((item) => {
                  const st = String(item.status || item.peer_status || '').toLowerCase();
                  const badgeClass =
                    st === 'approved' || st === 'accepted'
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                      : st === 'rejected'
                        ? 'bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300'
                        : 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300';
                  const badgeLabel =
                    st === 'approved' || st === 'accepted'
                      ? 'Tertukar'
                      : st === 'rejected'
                        ? 'Ditolak'
                        : 'Menunggu Rekan';
                  return (
                    <div
                      key={item.id}
                      className="p-3.5 rounded-2xl border border-slate-200/80 dark:border-white/[0.08] bg-slate-50/50 dark:bg-white/[0.02] space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-slate-900 dark:text-white">
                          {item.swap_date?.slice(0, 10)}
                        </span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${badgeClass}`}>
                          {badgeLabel}
                        </span>
                      </div>
                      <p className="text-[11.5px] text-slate-700 dark:text-slate-300">
                        {item.requester_name} ⇄ {item.substitute_name || '-'}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {item.original_shift} ⇄ {item.target_shift}
                      </p>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
