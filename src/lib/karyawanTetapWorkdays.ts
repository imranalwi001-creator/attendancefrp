import { useEffect, useState } from 'react';
import { getApiBaseUrl } from '@/services/apiClient';

// Cache hitungan hari kerja permanen Karyawan Tetap per bulan (tabel hrm_karyawan_tetap_workdays).
// Kunci: `${userId}|${YYYY-MM}`. Bila tidak ada, pemanggil memakai fallback jumlah hari Senin-Jumat.
const store = new Map<string, number>();
let loaded = false;
let loading: Promise<void> | null = null;
let version = 0;
const listeners = new Set<() => void>();

function notify() {
  version += 1;
  listeners.forEach((fn) => fn());
}

export function ensureKaryawanTetapWorkdaysLoaded(force = false): Promise<void> {
  if (loaded && !force) return Promise.resolve();
  if (loading && !force) return loading;
  loading = fetch(`${getApiBaseUrl()}/payroll/karyawan-tetap-workdays`, { cache: 'no-store' })
    .then((res) => res.json())
    .then((body: any) => {
      const rows = Array.isArray(body?.data) ? body.data : [];
      for (const row of rows) {
        const userId = row?.userId ?? row?.user_id;
        const yearMonth = row?.yearMonth ?? row?.year_month;
        const workdays = Number(row?.workdays);
        if (userId && yearMonth && Number.isFinite(workdays)) {
          store.set(`${userId}|${yearMonth}`, workdays);
        }
      }
      loaded = true;
    })
    .catch(() => {
      // Biarkan fallback (jumlah hari Senin-Jumat) dipakai bila API gagal.
    })
    .finally(() => {
      loading = null;
      notify();
    });
  return loading;
}

export function getKaryawanTetapWorkdays(userId: string | undefined | null, yearMonth: string, fallback: number): number {
  if (!userId || !yearMonth) return fallback;
  const value = store.get(`${userId}|${yearMonth}`);
  return value !== undefined ? value : fallback;
}

// Panggil di komponen yang menampilkan hitungan cepat karyawan tetap agar render ulang setelah data termuat.
export function useKaryawanTetapWorkdays(): number {
  const [snapshot, setSnapshot] = useState(version);
  useEffect(() => {
    const listener = () => setSnapshot(version);
    listeners.add(listener);
    ensureKaryawanTetapWorkdaysLoaded();
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return snapshot;
}
