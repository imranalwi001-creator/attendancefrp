import React, { useState, useEffect, useMemo } from 'react';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TimePicker } from '@/components/ui/time-picker';
import {
  FileSpreadsheet,
  FileText,
  Printer,
  Calendar,
  Clock,
  MapPin,
  CheckCircle2,
  AlertTriangle,
  X,
  ShieldCheck,
  Eye,
  Download,
  Building2,
  User,
  Activity,
  Edit3,
  Save,
  RotateCcw,
  RotateCw,
  Sparkles,
  Loader2,
  CalendarCheck,
  Trash2,
  ChevronLeft,
  ChevronRight,
  Search,
  Users,
} from 'lucide-react';
import { UserProfile, AttendanceRecord, OvertimeRecord, AttendanceStatus, isLeadershipSpecialFieldOfficer, isSpecialDutyOfficer, isExecutiveMobileSupportOfficer, isSimulationAccount, isOfficialFrEmployee } from '@/types/hrm';
import { hrmService, getTodayDateStr } from '@/services/hrmService';
import { api } from '@/services/apiClient';
import defaultLogo from '@/assets/logo.png';
import { HrmEmployeeLeaveCorrectionModal } from './HrmEmployeeLeaveCorrectionModal';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  user: UserProfile | null;
  attendance: AttendanceRecord | null;
  allAttendances?: AttendanceRecord[];
  shift?: any;
  initialMonth?: string;
  schedules?: any[];
  allEmployees?: UserProfile[];
  onSelectUser?: (u: UserProfile) => void;
}

export const HrmEmployeeRealtimeReportModal: React.FC<Props> = ({
  isOpen,
  onClose,
  user: initialUser,
  attendance: initialAttendance,
  allAttendances = [],
  shift: initialShift,
  initialMonth,
  schedules,
  allEmployees = [],
  onSelectUser,
}) => {
  // State user aktif yang sedang dilihat (mendukung navigasi Next, Prev, dan Pencarian)
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(initialUser);
  const [currentAttendance, setCurrentAttendance] = useState<AttendanceRecord | null>(initialAttendance);
  const [currentShift, setCurrentShift] = useState<any>(initialShift);

  // Sinkronkan state saat props user dari parent berubah
  useEffect(() => {
    if (initialUser) {
      setCurrentUser(initialUser);
      setCurrentAttendance(initialAttendance);
      setCurrentShift(initialShift);
    }
  }, [initialUser, initialAttendance, initialShift]);

  const isInitialUserActive = Boolean(
    currentUser && initialUser && (currentUser.id === initialUser.id || currentUser.nip === initialUser.nip)
  );
  const user = currentUser || initialUser;
  // Pastikan attendance dan shift TIDAK bocor ke karyawan lain saat berpindah karyawan
  const attendance = isInitialUserActive ? (currentAttendance || initialAttendance) : currentAttendance;
  const shift = isInitialUserActive ? (currentShift || initialShift) : currentShift;

  // State daftar seluruh karyawan & pencarian
  const [employeeList, setEmployeeList] = useState<UserProfile[]>(allEmployees);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isSearchFocused, setIsSearchFocused] = useState<boolean>(false);

  // Ambil data seluruh karyawan jika belum terisi dari props
  useEffect(() => {
    if (allEmployees && allEmployees.length > 0) {
      setEmployeeList(allEmployees);
    } else {
      const cached = hrmService.getUsers().filter((u) => u.isActive && isOfficialFrEmployee(u));
      if (cached.length > 0) {
        setEmployeeList(cached);
      } else {
        api.get<{ success: boolean; data: UserProfile[] }>('/users').then((res) => {
          if (res && res.data && Array.isArray(res.data)) {
            setEmployeeList(res.data.filter((u) => u.isActive && isOfficialFrEmployee(u)));
          }
        }).catch(() => {});
      }
    }
  }, [allEmployees]);

  // Urutkan daftar karyawan secara rapi dan konsisten (berdasarkan urutan NIP FR07001 - FR07080, dsb)
  const sortedEmployees = useMemo(() => {
    return [...employeeList]
      .filter((u) => isOfficialFrEmployee(u))
      .sort((a, b) => {
        const nipA = (a.nip || '').replace(/[^0-9]/g, '');
        const nipB = (b.nip || '').replace(/[^0-9]/g, '');
        const numA = parseInt(nipA, 10);
        const numB = parseInt(nipB, 10);
        if (!isNaN(numA) && !isNaN(numB) && numA !== numB) {
          return numA - numB;
        }
        return (a.fullName || a.name || '').localeCompare(b.fullName || b.name || '');
      });
  }, [employeeList]);

  // Indeks karyawan aktif saat ini di dalam daftar
  const currentEmployeeIndex = useMemo(() => {
    if (!user) return -1;
    return sortedEmployees.findIndex(
      (e) => (e.id && user.id && e.id === user.id) || (e.nip && user.nip && e.nip.toLowerCase() === user.nip.toLowerCase())
    );
  }, [sortedEmployees, user]);

  // Filter pencarian nama / NIP
  const filteredEmployees = useMemo(() => {
    if (!searchQuery.trim()) return sortedEmployees;
    const q = searchQuery.toLowerCase().trim();
    return sortedEmployees.filter((emp) => {
      const name = (emp.fullName || emp.name || '').toLowerCase();
      const nip = (emp.nip || '').toLowerCase();
      const div = (emp.divisionName || '').toLowerCase();
      const grp = (emp.operationalGroup || '').toLowerCase();
      return name.includes(q) || nip.includes(q) || div.includes(q) || grp.includes(q);
    });
  }, [sortedEmployees, searchQuery]);

  // Fungsi ganti karyawan aktif
  const handleSelectEmployee = (targetEmp: UserProfile) => {
    if (!targetEmp) return;
    setCurrentUser(targetEmp);
    setManualLeaveOverride(null);
    setEditingRow(null);
    setIsEditingMeta(false);

    const today = getTodayDateStr();
    const validTargetIds = [targetEmp.id, targetEmp.nip, targetEmp.email].filter(Boolean).map((s) => String(s).toLowerCase().trim());
    const todayAtt = (allAttendances || []).find((a) => {
      const aDate = (a.attendanceDate || (a as any).date || '').slice(0, 10);
      const aUser = String(a.userId || (a as any).user_id || a.userNip || (a as any).user_nip || '').toLowerCase().trim();
      return aDate === today && validTargetIds.includes(aUser);
    }) || hrmService.getAttendances(today).find((a) => {
      const aUser = String(a.userId || a.userNip || '').toLowerCase().trim();
      return validTargetIds.includes(aUser);
    });
    setCurrentAttendance(todayAtt || null);

    const empShift = hrmService.getEmployeeTodaySchedule(targetEmp.id, today);
    setCurrentShift(empShift || null);

    if (onSelectUser) {
      onSelectUser(targetEmp);
    }
  };

  // Navigasi ke Karyawan Sebelumnya (Prev)
  const handlePrevEmployee = () => {
    if (currentEmployeeIndex > 0) {
      handleSelectEmployee(sortedEmployees[currentEmployeeIndex - 1]);
    }
  };

  // Navigasi ke Karyawan Selanjutnya (Next)
  const handleNextEmployee = () => {
    if (currentEmployeeIndex >= 0 && currentEmployeeIndex < sortedEmployees.length - 1) {
      handleSelectEmployee(sortedEmployees[currentEmployeeIndex + 1]);
    }
  };

  // Shortcut keyboard: Panah Kiri (Prev) & Panah Kanan (Next)
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const activeTag = document.activeElement?.tagName?.toLowerCase();
      if (activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select') {
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handlePrevEmployee();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        handleNextEmployee();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, currentEmployeeIndex, sortedEmployees]);
  // 3 Petugas Lapangan Khusus Pimpinan / Karyawan Tetap (Muh Aslam Faisal, La Unga Samsi, Takdir)
  // HANYA 3 orang ini yang dilarang lembur (Aturan 11). Petugas mobile Shipment/Rumah Tangga (FR07042, FR07044, FR07046, FR07001, FR07016) TETAP BERHAK LEMBUR!
  const isSpecialTarget = useMemo(() => {
    if (!user) return false;
    return isLeadershipSpecialFieldOfficer(user);
  }, [user]);

  const todayStr = getTodayDateStr(); // e.g. '2026-10-29'
  const currentMonthStr = todayStr.slice(0, 7); // e.g. '2026-10'

  // Hitung string bulan lalu (N-1)
  const prevMonthStr = useMemo(() => {
    const [y, m] = currentMonthStr.split('-').map(Number);
    const prevDate = new Date(y, m - 2, 1);
    const prevY = prevDate.getFullYear();
    const prevM = String(prevDate.getMonth() + 1).padStart(2, '0');
    return `${prevY}-${prevM}`;
  }, [currentMonthStr]);

  // State bulan yang dipilih (sinkron dengan bulan aktif dari filter monitoring / kalender)
  const [selectedMonth, setSelectedMonth] = useState<string>(initialMonth || currentMonthStr);

  useEffect(() => {
    if (initialMonth && isOpen) {
      setSelectedMonth(initialMonth);
    }
  }, [initialMonth, isOpen]);
  const [serverAttendances, setServerAttendances] = useState<AttendanceRecord[]>([]);
  const [serverOvertimes, setServerOvertimes] = useState<OvertimeRecord[]>([]);
  const [serverLeaves, setServerLeaves] = useState<any[]>([]);
  const [serverSchedules, setServerSchedules] = useState<any[]>([]);
  const [isLoadingData, setIsLoadingData] = useState<boolean>(false);
  const [refreshTrigger, setRefreshTrigger] = useState<number>(0);

  // Quick Attendance Correction on Table Row Click
  const [editingRow, setEditingRow] = useState<any | null>(null);
  const [rowEditStatus, setRowEditStatus] = useState<string>('hadir');
  const [rowEditClockIn, setRowEditClockIn] = useState<string>('08:00');
  const [rowEditClockOut, setRowEditClockOut] = useState<string>('16:00');
  const [rowEditLateMinutes, setRowEditLateMinutes] = useState<number>(0);
  const [rowEditNotes, setRowEditNotes] = useState<string>('');
  const [isSavingRowEdit, setIsSavingRowEdit] = useState<boolean>(false);

  // Listener untuk auto-refresh data saat ada event koreksi presensi
  useEffect(() => {
    const handleUpdate = () => {
      setRefreshTrigger((k) => k + 1);
    };
    window.addEventListener('hrm_attendance_updated', handleUpdate);
    window.addEventListener('hrm_data_updated', handleUpdate);
    return () => {
      window.removeEventListener('hrm_attendance_updated', handleUpdate);
      window.removeEventListener('hrm_data_updated', handleUpdate);
    };
  }, []);

  // Tab view: format lembar kerja resmi vs forensik
  const [activeTab, setActiveTab] = useState<'timesheet' | 'forensic'>('timesheet');

  // Metadata form editable (NAMA, NO.ID, POLA SHIFT, SEKSI, UNIT, DEPARTEMEN, KAUR)
  const [isEditingMeta, setIsEditingMeta] = useState<boolean>(false);
  const [employeeSeksi, setEmployeeSeksi] = useState<string>('');
  const [employeeUnit, setEmployeeUnit] = useState<string>('');
  const [employeeDept, setEmployeeDept] = useState<string>('');
  const [employeeShiftPattern, setEmployeeShiftPattern] = useState<string>('');
  const [employeeKaur, setEmployeeKaur] = useState<string>('');

  // Dialog Koreksi Kuota & Saldo Cuti Karyawan
  const [isLeaveCorrectionOpen, setIsLeaveCorrectionOpen] = useState<boolean>(false);
  const [manualLeaveOverride, setManualLeaveOverride] = useState<{ quota: number; used: number; remaining: number } | null>(null);

  // Preview foto forensik
  const [previewPhoto, setPreviewPhoto] = useState<{ url: string; title: string } | null>(null);

  // Ambil pengaturan aplikasi & profil kantor
  const appSettings = useMemo(() => hrmService.getAppSettings(), []);
  const office = useMemo(() => hrmService.getOfficeLocation(), []);

  // Format label bulan Indonesia (contoh: "Oktober 2026")
  const monthLabel = useMemo(() => {
    if (!selectedMonth) return '';
    const [y, m] = selectedMonth.split('-').map(Number);
    const d = new Date(y, m - 1, 1);
    return d.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
  }, [selectedMonth]);

  const prevMonthLabel = useMemo(() => {
    if (!prevMonthStr) return '';
    const [y, m] = prevMonthStr.split('-').map(Number);
    const d = new Date(y, m - 1, 1);
    return d.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
  }, [prevMonthStr]);

  const currentMonthLabel = useMemo(() => {
    if (!currentMonthStr) return '';
    const [y, m] = currentMonthStr.split('-').map(Number);
    const d = new Date(y, m - 1, 1);
    return d.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
  }, [currentMonthStr]);

  // Inisialisasi metadata saat user dibuka
  useEffect(() => {
    if (!user) return;

    const nipUpper = (user.nip || '').toUpperCase();
    const opGroupUpper = (user.operationalGroup || (user as any).operational_group || '').toUpperCase();
    const divUpper = (user.divisionName || (user as any).division_name || '').toUpperCase();
    const isExecutive = isExecutiveMobileSupportOfficer(user);

    // 1. Wisma Biring Ere / Rumah Tangga (33 Personil FR07001 - FR07033)
    const nipNum = parseInt(nipUpper.replace(/[^0-9]/g, ''), 10);
    const isNipRumahTangga = Number.isFinite(nipNum) && nipNum >= 7001 && nipNum <= 7033;
    const isWisma =
      isNipRumahTangga ||
      opGroupUpper === 'RUMAH TANGGA' ||
      divUpper.includes('WISMA') ||
      divUpper.includes('RUMAH TANGGA') ||
      divUpper.includes('HOUSEHOLD');

    // 2. Shipment Management (47 Personil FR07034 - FR07080)
    const isShipment =
      !isWisma && !isExecutive && (
        opGroupUpper === 'SHIPMENT' ||
        divUpper.includes('SHIPMENT') ||
        divUpper.includes('TIMBANGAN') ||
        divUpper.includes('SEGEL') ||
        divUpper.includes('MATCHING') ||
        (Number.isFinite(nipNum) && nipNum >= 7034 && nipNum <= 7080)
      );

    if (isExecutive) {
      setEmployeeSeksi('Seksi Dukungan Khusus Direksi & Hubungan Eksternal');
      setEmployeeUnit('Unit Mobilitas Luar & Protokoler Direksi');
      setEmployeeDept('Direksi PT. Fawwaz Reski Perwira');
      setEmployeeShiftPattern('Day Shift Fleksibel / Mobile Support');
      setEmployeeKaur('Direksi PT. FRP / Pimpinan');
    } else if (isWisma) {
      setEmployeeSeksi(user.divisionName ? `Seksi ${user.divisionName}` : 'Seksi Pengelolaan Wisma');
      setEmployeeUnit('Unit Wisma Biring Ere');
      setEmployeeDept('kantor pusat semen tonasa');
      setEmployeeShiftPattern(shift?.name || user.shiftName || 'Shift Bergilir 3 Regu (P/S/M)');
      setEmployeeKaur(user.kepalaReguName || 'Kaur Rumah Tangga & Wisma');
    } else if (isShipment) {
      setEmployeeSeksi(user.divisionName ? `Sec. of ${user.divisionName}` : 'Sec. of Shipment Management 2');
      setEmployeeUnit('Unit of Outbond Inventory I & IV');
      setEmployeeDept('kantor pusat semen tonasa');
      setEmployeeShiftPattern('Shift Bergilir 3 Regu (P/S/M)');
      setEmployeeKaur(user.kepalaReguName || 'Kaur Sec. of Shipment Management');
    } else {
      setEmployeeSeksi(user.divisionName ? `Seksi ${user.divisionName}` : 'Seksi Administrasi & Operasional');
      setEmployeeUnit('Unit Operasional Lapangan');
      setEmployeeDept('kantor pusat semen tonasa');
      setEmployeeShiftPattern(shift?.name || user.shiftName || 'SIFT NORMAL ( 2/1/3)');
      setEmployeeKaur(isSpecialTarget ? 'Direksi PT. FRP / Pimpinan' : (user.kepalaReguName || 'Kaur Operasional'));
    }
  }, [user, shift]);

  // Ambil data presensi & lembur dari server & local
  useEffect(() => {
    if (!isOpen || !user) return;

    let isMounted = true;
    setIsLoadingData(true);

    const validIds = [user.id, user.nip, user.email].filter(Boolean).map((s) => String(s).toLowerCase().trim());
    const targetUserId = user.id || user.nip;

    // 1. Fetch attendances dari API (filter berdasarkan bulan & userId untuk akurasi data)
    const attPromise = fetch(`/api/attendances?month=${selectedMonth}&userId=${encodeURIComponent(targetUserId)}&_t=${Date.now()}`)
      .then((res) => res.json())
      .then((json) => {
        if (!isMounted) return;
        if (json && json.success && Array.isArray(json.data)) {
          setServerAttendances(json.data);
        } else {
          const localAtts = allAttendances.filter((a) => {
            const aUser = String(a.userId || (a as any).user_id || a.userNip || (a as any).user_nip || '').toLowerCase().trim();
            return validIds.includes(aUser);
          });
          setServerAttendances(localAtts);
        }
      })
      .catch(() => {
        if (!isMounted) return;
        const localAtts = allAttendances.filter((a) => {
          const aUser = String(a.userId || (a as any).user_id || a.userNip || (a as any).user_nip || '').toLowerCase().trim();
          return validIds.includes(aUser);
        });
        setServerAttendances(localAtts);
      });

    // 2. Fetch overtimes dari API & LocalStorage
    const otPromise = fetch(`/api/overtime?userId=${encodeURIComponent(targetUserId)}&_t=${Date.now()}`)
      .then((res) => res.json())
      .then((json) => {
        if (!isMounted) return;
        if (json && json.success && Array.isArray(json.data)) {
          setServerOvertimes(json.data);
        } else {
          const localOt = hrmService.getOvertimeRecords().filter((o) => {
            const oUser = String(o.userId || o.userNip || (o as any).user_id || '').toLowerCase().trim();
            return validIds.includes(oUser);
          });
          setServerOvertimes(localOt);
        }
      })
      .catch(() => {
        if (!isMounted) return;
        const localOt = hrmService.getOvertimeRecords().filter((o) => {
          const oUser = String(o.userId || o.userNip || (o as any).user_id || '').toLowerCase().trim();
          return validIds.includes(oUser);
        });
        setServerOvertimes(localOt);
      });

    // 3. Fetch leaves dari API & LocalStorage
    const leavePromise = fetch(`/api/leaves?userId=${encodeURIComponent(targetUserId)}&_t=${Date.now()}`)
      .then((res) => res.json())
      .then((json) => {
        if (!isMounted) return;
        if (json && json.success && Array.isArray(json.data)) {
          setServerLeaves(json.data);
        } else {
          const localLeaves = hrmService.getLeaveRequests().filter((l) => {
            const lUser = String(l.userId || l.userNip || (l as any).user_id || (l as any).user_nip || '').toLowerCase().trim();
            return validIds.includes(lUser);
          });
          setServerLeaves(localLeaves);
        }
      })
      .catch(() => {
        if (!isMounted) return;
        const localLeaves = hrmService.getLeaveRequests().filter((l) => {
          const lUser = String(l.userId || l.userNip || (l as any).user_id || (l as any).user_nip || '').toLowerCase().trim();
          return validIds.includes(lUser);
        });
        setServerLeaves(localLeaves);
      });

    // 4. Fetch schedules (Matriks Roster Karyawan) dari API
    const schedPromise = fetch(`/api/employee-schedules?userId=${encodeURIComponent(targetUserId)}&month=${selectedMonth}&_t=${Date.now()}`)
      .then((res) => res.json())
      .then((json) => {
        if (!isMounted) return;
        if (json && json.success && Array.isArray(json.data) && json.data.length > 0) {
          setServerSchedules(json.data);
        } else if (Array.isArray(schedules) && schedules.length > 0) {
          setServerSchedules(schedules);
        } else {
          setServerSchedules([]);
        }
      })
      .catch(() => {
        if (!isMounted) return;
        if (Array.isArray(schedules) && schedules.length > 0) {
          setServerSchedules(schedules);
        } else {
          setServerSchedules([]);
        }
      });

    Promise.allSettled([attPromise, otPromise, leavePromise, schedPromise]).finally(() => {
      if (isMounted) setIsLoadingData(false);
    });

    return () => {
      isMounted = false;
    };
  }, [isOpen, user, allAttendances, refreshTrigger, selectedMonth, schedules]);

  // Gabungkan attendance hari ini agar realtime
  const combinedAttendances = useMemo(() => {
    if (!user) return [];
    const validIds = [user.id, user.nip, user.email].filter(Boolean).map((s) => String(s).toLowerCase().trim());

    // 1. Filter serverAttendances strictly for this user
    const list = serverAttendances.filter((a) => {
      const aUser = String(a.userId || (a as any).user_id || a.userNip || (a as any).user_nip || '').toLowerCase().trim();
      return !aUser || validIds.includes(aUser);
    });

    // 2. Hanya masukkan attendance hari ini jika BENAR-BENAR milik user ini (mencegah kebocoran data antar user)
    if (attendance) {
      const attUser = String(attendance.userId || (attendance as any).user_id || attendance.userNip || (attendance as any).user_nip || '').toLowerCase().trim();
      if (!attUser || validIds.includes(attUser)) {
        const attDate = attendance.attendanceDate || (attendance as any).date || todayStr;
        const idx = attendance.id
          ? list.findIndex((a) => a.id === attendance.id)
          : list.findIndex((a) => (a.attendanceDate || (a as any).date) === attDate);
        if (idx !== -1) {
          list[idx] = { ...list[idx], ...attendance };
        } else if (attendance.id || !list.some((a) => (a.attendanceDate || (a as any).date) === attDate)) {
          list.unshift({ ...attendance, attendanceDate: attDate, date: attDate as any });
        }
      }
    }

    return list;
  }, [serverAttendances, attendance, todayStr, user]);

  // Gabungkan overtime lokal & server
  const combinedOvertimes = useMemo(() => {
    if (!user) return [];
    const localOt = hrmService.getOvertimeRecords().filter((o) => o.userId === user.id || o.userNip === user.nip);
    const map = new Map<string, any>();
    localOt.forEach((o) => map.set(o.id || o.date || (o as any).overtime_date, o));
    serverOvertimes.forEach((o) => map.set(o.id || o.date || (o as any).overtime_date, o));
    return Array.from(map.values());
  }, [serverOvertimes, user]);

  // Buat deretan baris harian tanggal 1 sampai akhir bulan (persis format lampiran)
  const monthlyRows = useMemo(() => {
    if (!selectedMonth || !user) return [];

    const [yearStr, monthStr] = selectedMonth.split('-');
    const year = parseInt(yearStr, 10);
    const month = parseInt(monthStr, 10);
    const daysInMonth = new Date(year, month, 0).getDate();

    const validUserIds = [user.id, user.nip, user.email]
      .filter(Boolean)
      .map((s) => String(s).toLowerCase().trim());

    const opGroupUpper = (user.operationalGroup || (user as any).operational_group || '').toUpperCase();
    const divUpper = (user.divisionName || (user as any).division_name || '').toUpperCase();
    const nipUpper = (user.nip || '').toUpperCase();
    const nipNum = parseInt(nipUpper.replace(/[^0-9]/g, ''), 10);
    const isExecutive = isExecutiveMobileSupportOfficer(user);
    const isWismaUser =
      (Number.isFinite(nipNum) && nipNum >= 7001 && nipNum <= 7033) ||
      opGroupUpper === 'RUMAH TANGGA' ||
      divUpper.includes('WISMA') ||
      divUpper.includes('RUMAH TANGGA') ||
      divUpper.includes('HOUSEHOLD');
    const defaultKaur = isExecutive
      ? 'Direksi PT. FRP / Pimpinan'
      : isWismaUser
      ? 'Kaur Rumah Tangga & Wisma'
      : 'Kaur Sec. of Shipment Management';
    const activeKaurName = employeeKaur || defaultKaur;

    const rows = [];

    for (let day = 1; day <= daysInMonth; day++) {
      const dayPadded = String(day).padStart(2, '0');
      const dateStr = `${yearStr}-${monthStr}-${dayPadded}`;
      const dateLabel = `${day}-${month}-${year}`; // e.g. "1-10-2026"

      const dayOfWeek = new Date(year, month - 1, day).getDay(); // 0: Minggu, 6: Sabtu
      const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
      const isPast = dateStr < todayStr;
      const isToday = dateStr === todayStr;

      // 1. Cari jadwal roster resmi dari serverSchedules
      const sched = serverSchedules.find(
        (s) => (s.scheduleDate || s.schedule_date || s.date || '').slice(0, 10) === dateStr
      ) || (Array.isArray(schedules) ? schedules.find((s) => (s.scheduleDate || s.schedule_date || s.date || '').slice(0, 10) === dateStr) : undefined)
        || hrmService.getEmployeeTodaySchedule(user.id, dateStr);
      const hasSched = Boolean(sched);
      const isRosterOff = Boolean(
        sched && (sched.isOff || sched.is_off || sched.shiftCode === 'OFF' || sched.shift_code === 'OFF')
      );

      // 2. Cari permohonan Cuti / Izin / Sakit resmi yang DISAHKAN (approved)
      const activeLeave = serverLeaves.find((l) => {
        const isAppr = String(l.status || '').toLowerCase() === 'approved';
        if (!isAppr) return false;
        const lUserId = String(l.userId || l.user_id || '').toLowerCase().trim();
        const lUserNip = String(l.userNip || l.user_nip || l.nip || '').toLowerCase().trim();
        const userMatches = validUserIds.includes(lUserId) || (lUserNip && validUserIds.includes(lUserNip));
        if (!userMatches) return false;
        const sDate = (l.startDate || l.start_date || '').slice(0, 10);
        const eDate = (l.endDate || l.end_date || sDate).slice(0, 10);
        return dateStr >= sDate && dateStr <= eDate;
      });

      // 3. Cari semua presensi pada tanggal ini (1 tanggal = 1 baris; jika ada Shift Asli + Shift Pengganti, pisahkan ke ABSEN & LEMBUR)
      const rawDayAtts = combinedAttendances
        .filter((a) => {
          const aDate = (a.attendanceDate || (a as any).date || '').slice(0, 10);
          if (aDate !== dateStr) return false;
          const aUser = String(a.userId || (a as any).user_id || a.userNip || (a as any).user_nip || '').toLowerCase().trim();
          return !aUser || validUserIds.includes(aUser);
        })
        .sort((a, b) => String(a.clockIn || '').localeCompare(String(b.clockIn || '')));

      // Filter out duplicate ghost sessions: sesi tanpa clock_out yang terbuat dalam hitungan menit pasca clock_out sesi sebelumnya
      const dayAtts = rawDayAtts.filter((a, idx) => {
        if (!a.clockOut && rawDayAtts.some((other, oIdx) => {
          if (oIdx === idx || !other.clockOut) return false;
          const [oH, oM] = String(other.clockOut).split(':').map(Number);
          const [aH, aM] = String(a.clockIn || '').split(':').map(Number);
          if (Number.isFinite(oH) && Number.isFinite(aH)) {
            let diff = (aH * 60 + aM) - (oH * 60 + oM);
            if (diff < 0) diff += 1440;
            return diff >= 0 && diff <= 15; // Terbuat dalam kurun waktu 15 menit pasca checkout
          }
          return false;
        })) {
          return false; // Abaikan sesi siluman / re-tap tidak sengaja
        }
        return true;
      });

      // 4. Cari lembur pada tanggal ini (sinkron PostgreSQL snake_case & camelCase)
      const rawDayOts = combinedOvertimes.filter((o) => {
        const oDate = String(o.date || o.overtimeDate || o.overtime_date || '').slice(0, 10);
        return oDate === dateStr;
      });

      // 🛡️ SMART DEDUPLICATION: Jika terdapat rekaman duplikat pada shift/waktu yang sama (misal shift_relief + SPL manual yang sama-sama diapprove),
      // prioritaskan rekaman shift_relief resmi dan abaikan duplikat manual agar jam kerja tidak terhitung ganda!
      const deduplicatedOts: typeof rawDayOts = [];
      rawDayOts.forEach((otCandidate) => {
        const cStart = String(otCandidate.startTime || otCandidate.start_time || '').slice(0, 5);
        const cEnd = String(otCandidate.endTime || otCandidate.end_time || '').slice(0, 5);
        const cDesc = String(otCandidate.taskDescription || otCandidate.task_description || '').toLowerCase();

        const dupIdx = deduplicatedOts.findIndex((existing) => {
          const eStart = String(existing.startTime || existing.start_time || '').slice(0, 5);
          const eEnd = String(existing.endTime || existing.end_time || '').slice(0, 5);
          const isSameTime = Boolean(cStart && eStart && cStart === eStart && cEnd === eEnd);
          const isReliefOverlap = (otCandidate.source === 'shift_relief' || existing.source === 'shift_relief') &&
            (cDesc.includes('pengganti') || cDesc.includes('mengganti') || cDesc.includes('cuti'));
          return isSameTime || isReliefOverlap;
        });

        if (dupIdx >= 0) {
          if (otCandidate.source === 'shift_relief' && deduplicatedOts[dupIdx].source !== 'shift_relief') {
            deduplicatedOts[dupIdx] = otCandidate;
          }
        } else {
          deduplicatedOts.push(otCandidate);
        }
      });

      // ⚡ ATURAN BAKU PIMPINAN: Khusus 3 Karyawan Tetap (Muh Aslam Faisal, La Unga Samsi, Takdir)
      // TIDAK DIBERLAKUKAN LEMBUR ATAUPUN LEMBUR PENGGANTI (Gaji Pokok Tunggal).
      const dayOts = isSpecialTarget ? [] : deduplicatedOts;
      const ot = isSpecialTarget ? undefined : dayOts[0];
      const totalDayOtHours = isSpecialTarget ? 0 : dayOts.reduce((sum, o) => {
        const h = Number(o.approvedHours || o.approved_hours || o.durationHours || o.duration_hours || 0);
        return sum + (Number.isFinite(h) ? h : 0);
      }, 0);

      // Helper hitung selisih waktu dalam menit antara 2 string 'HH:mm'
      const getTimeDistanceMinutes = (t1?: string, t2?: string): number => {
        if (!t1 || !t2) return 9999;
        const [h1, m1] = String(t1).substring(0, 5).split(':').map(Number);
        const [h2, m2] = String(t2).substring(0, 5).split(':').map(Number);
        if (!Number.isFinite(h1) || !Number.isFinite(h2)) return 9999;
        let diff = Math.abs((h1 * 60 + (m1 || 0)) - (h2 * 60 + (m2 || 0)));
        if (diff > 720) diff = 1440 - diff;
        return diff;
      };

      const isSubstituteAtt = (a: any) => {
        if (isSpecialTarget) return false;
        // Baris Mangkir/Alfa (tanpa clock-in) bukan sesi shift pengganti/lembur
        const aStatus = String(a?.status || '').toLowerCase().trim();
        if (!a?.clockIn || aStatus === 'alfa' || aStatus === 'alpha') return false;
        const sName = String(a?.shiftName || a?.shift_name || '').toLowerCase();
        const nText = String(a?.notes || '').toLowerCase();
        return sName.includes('pengganti') || nText.includes('pengganti') || nText.includes('lembur') || nText.includes('tugas darurat');
      };

      let att: any = dayAtts[0];
      let subAtt: any = undefined;
      if (isSpecialTarget) {
        att = dayAtts[0];
        subAtt = undefined;
      } else if (dayAtts.length > 1) {
        const foundSub = dayAtts.find(isSubstituteAtt);
        if (foundSub) {
          subAtt = foundSub;
          att = dayAtts.find((a) => a !== foundSub) || dayAtts[0];
        } else if (ot && (ot.startTime || ot.start_time)) {
          // Cocokkan sesi yang jam masuknya paling mendekati jam mulai OT (toleransi waktu wajar)
          const otStart = String(ot.startTime || ot.start_time).substring(0, 5);
          let bestMatch = dayAtts[0];
          let minScore = 9999;
          for (const a of dayAtts) {
            const dist = getTimeDistanceMinutes(a.clockIn, otStart);
            // Beri bobot lebih tinggi jika sesi memiliki clockOut lengkap
            const score = dist - (a.clockOut ? 20 : 0);
            if (score < minScore) {
              minScore = score;
              bestMatch = a;
            }
          }
          subAtt = bestMatch;
          att = dayAtts.find((a) => a !== bestMatch) || dayAtts[0];
        } else {
          // Default sorting: jika sesi pertama jam masuknya sebelum jam shift resmi dan ada SPKL lembur -> Lembur Sebelum Shift
          const s1 = dayAtts[0];
          const s2 = dayAtts[1] || dayAtts[dayAtts.length - 1];
          const s1In = String(s1.clockIn || '').substring(0, 5);
          const schedStart = sched?.startTime ? String(sched.startTime).substring(0, 5) : '07:30';
          if (ot && schedStart && s1In < schedStart) {
            subAtt = s1;
            att = s2;
          } else if (ot) {
            att = s1;
            subAtt = s2;
          } else {
            // TIDAK ADA SPKL LEMBUR (ot) & tidak ada keterangan shift pengganti:
            // Sesi-sesi pada hari yang sama BUKAN lembur! (Hanya re-tap/duplikasi presensi shift reguler)
            att = {
              ...s1,
              clockOut: s2.clockOut || s1.clockOut,
            };
            // Jangan pernah buat subAtt (lembur) jika tidak ada SPKL resmi
            subAtt = undefined;
          }
        }
      } else if (dayAtts.length === 1 && ot && sched && !sched.isOff) {
        // DETEKSI CERDAS: LEMBUR SEBELUM SHIFT ATAU LEMBUR SETELAH SHIFT
        // (Karyawan datang lebih awal di shift pengganti sebelum shift resminya dimulai, atau lanjut lembur pasca shift resmi)
        const singleAtt = dayAtts[0];
        const singleClockIn = String(singleAtt.clockIn || '').substring(0, 5);
        const singleClockOut = String(singleAtt.clockOut || '').substring(0, 5);
        const otStart = String(ot.startTime || ot.start_time || '').substring(0, 5);
        const otEnd = String(ot.endTime || ot.end_time || '').substring(0, 5);
        const schedStart = String(
          sched.startTime ||
            (singleAtt.shiftName?.includes('Shift II') ? '15:30' : singleAtt.shiftName?.includes('Shift III') ? '22:30' : '07:30')
        ).substring(0, 5);
        const schedEnd = String(
          sched.endTime ||
            (singleAtt.shiftName?.includes('Shift II') ? '22:30' : singleAtt.shiftName?.includes('Shift III') ? '07:30' : '15:30')
        ).substring(0, 5);

        // Kasus 1: Lembur Sebelum Shift ATAU Split-Shift Pagi + Shift III Malam
        // Guard Cross-Day Presisi:
        // - Jika karyawan punya jadwal Shift III (22:30-07:30) + SPKL Shift I (07:30-15:30):
        //   * Jika singleClockIn di PAGI hari (dekat 07:30, jauh dari 22:30) -> SPLIT-SHIFT PAGI (masuk kolom LEMBUR, Shift III malam belum mulai!)
        //   * Jika singleClockIn di MALAM hari (dekat 22:30) -> LEMBUR SETELAH SHIFT III!
        const isSchedCrossDay = Boolean(schedStart && schedEnd && schedEnd < schedStart);
        const clockedInNearOt = Boolean(
          singleClockIn && otStart &&
          getTimeDistanceMinutes(singleClockIn, otStart) <= 120 &&
          (!schedStart || getTimeDistanceMinutes(singleClockIn, otStart) < getTimeDistanceMinutes(singleClockIn, schedStart))
        );
        const isAfterCrossDayShift = Boolean(
          isSchedCrossDay && otStart && schedEnd && getTimeDistanceMinutes(otStart, schedEnd) <= 90 && !clockedInNearOt
        );
        const isBeforeShiftOvertime = Boolean(
          !isAfterCrossDayShift && (
            clockedInNearOt ||
            (otStart && schedStart && otStart < schedStart && (!otEnd || otEnd <= schedStart || getTimeDistanceMinutes(otEnd, schedStart) <= 60))
          )
        );
        if (isBeforeShiftOvertime) {
          // singleClockIn dianggap sebagai clock-in lembur awal jika mendekati otStart (<=45 mnt) atau terjadi jauh sebelum shift resmi (>=60 mnt)
          const isOvertimeClockIn = Boolean(
            singleClockIn && (
              (otStart && getTimeDistanceMinutes(singleClockIn, otStart) <= 45) ||
              getTimeDistanceMinutes(singleClockIn, schedStart) >= 60
            )
          );

          subAtt = {
            ...singleAtt,
            clockIn: isOvertimeClockIn ? singleClockIn : otStart,
            clockOut: otEnd || schedStart,
            shiftName: 'Shift Pengganti (Lembur)',
          };

          if (singleAtt.clockOut) {
            // Sesi kerja telah tuntas: shift resmi selesai saat clock-out akhir dinas
            att = {
              ...singleAtt,
              clockIn: isOvertimeClockIn ? schedStart : singleClockIn,
              clockOut: singleClockOut,
              shiftName: sched.shiftName || 'Shift Resmi',
            };
          } else if (isToday) {
            // Jam WITA real-time saat ini
            const nowWita = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Makassar', hour12: false }).substring(0, 5);
            if (schedStart && nowWita >= schedStart) {
              // Jam lembur pengganti usai -> Kolom Absensi otomatis terisi aktif bertugas di shift resminya!
              att = {
                ...singleAtt,
                clockIn: isOvertimeClockIn ? schedStart : singleClockIn,
                clockOut: singleClockOut || undefined,
                shiftName: sched.shiftName || 'Shift Resmi',
              };
            } else {
              // Sedang aktif di shift lembur, shift resmi menunggu jam masuk
              att = undefined;
            }
          } else {
            att = {
              ...singleAtt,
              clockIn: isOvertimeClockIn ? schedStart : singleClockIn,
              clockOut: sched.endTime ? String(sched.endTime).substring(0, 5) : '-',
              shiftName: sched.shiftName || 'Shift Resmi',
            };
          }
        }
        // Kasus 2: Lembur Setelah Shift (misal: shift resmi 07:30 - 15:30, lanjut lembur pengganti 15:30 - 22:30, atau Day Shift 07:30 - 16:30 lanjut 16:30 - 20:00)
        else if (otStart && schedEnd && (otStart >= schedEnd || otStart >= schedStart)) {
          const nowWita = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Makassar', hour12: false }).substring(0, 5);
          // singleClockOut HANYA dianggap sebagai clock-out lembur jika terjadi jauh setelah schedEnd (>45 mnt) atau mendekati otEnd
          const isOvertimeClockOut = Boolean(
            singleClockOut && (
              (otEnd && getTimeDistanceMinutes(singleClockOut, otEnd) <= 45) ||
              getTimeDistanceMinutes(singleClockOut, schedEnd) >= 60
            )
          );
          const isShiftDone = singleClockOut || (isToday && nowWita >= schedEnd) || !isToday;
          att = {
            ...singleAtt,
            clockIn: singleClockIn || schedStart,
            // Jika clock-out adalah akhir lembur lanjutan, maka shift resmi selesai tepat pada schedEnd!
            // Jika bukan clock-out lembur (misal kepulangan shift reguler normal 16:32), gunakan singleClockOut
            clockOut: isOvertimeClockOut ? schedEnd : (singleClockOut || (isShiftDone ? schedEnd : undefined)),
            shiftName: sched.shiftName || 'Shift Resmi',
          };
          subAtt = {
            ...singleAtt,
            clockIn: otStart || schedEnd,
            clockOut: isOvertimeClockOut ? singleClockOut : (otEnd || (isToday && nowWita < (otEnd || '23:59') ? undefined : '-')),
            shiftName: 'Shift Pengganti (Lembur)',
          };
        } else {
          // Kasus 3: Jam lembur berada di dalam rentang shift atau tidak ada perbedaan jam mulai/selesai yang jelas
          att = dayAtts[0];
          subAtt = dayAtts[0];
        }
      } else if (
        dayAtts.length === 1 &&
        (isRosterOff ||
          !sched ||
          sched.isOff ||
          isSubstituteAtt(dayAtts[0]) ||
          (ot &&
            (ot.source === 'shift_relief' || ot.source === 'emergency_override_clockin' || (ot as any).isEmergency) &&
            getTimeDistanceMinutes(dayAtts[0].clockIn, ot.startTime || ot.start_time) <= 60))
      ) {
        // Karyawan bertugas lembur sebagai pengganti di hari libur (OFF) atau hanya hadir di jam sesi pengganti
        // Shift lembur dialokasikan ke subAtt (kolom LEMBUR), sedangkan kolom ABSEN tetap mencerminkan jadwal resmi (OFF)
        subAtt = dayAtts[0];
        att = undefined;
      }

      let absenMasuk = '-';
      let absenPulang = '-';
      let telatMnt = '-';
      let lemburMulai = '-';
      let lemburSelesai = '-';
      let realisasiJamLembur = '-';
      let uraianPekerjaan = '-';
      let memerintahkanKaur = '-';
      let ket = '-';

      const hasClockIn = Boolean(att?.clockIn);
      const hasClockOut = Boolean(att?.clockOut);
      const attStatus = (att?.status || '').toLowerCase().trim();

      // PRIORITAS 1: Cuti / Izin / Sakit dari Record Presensi Database atau Pengesahan Superadmin
      if (att && (attStatus === 'cuti' || attStatus.includes('cuti') || attStatus === 'sakit' || attStatus.includes('sakit') || attStatus === 'izin' || attStatus.includes('izin'))) {
        if (attStatus === 'cuti' || attStatus.includes('cuti')) {
          absenMasuk = 'CUTI';
          absenPulang = 'CUTI';
          ket = 'CUTI';
          uraianPekerjaan = att.notes || 'Cuti Tahunan (Disahkan)';
        } else if (attStatus === 'sakit' || attStatus.includes('sakit')) {
          absenMasuk = 'SAKIT';
          absenPulang = 'SAKIT';
          ket = 'SAKIT';
          uraianPekerjaan = att.notes || 'Izin Sakit (Disahkan)';
        } else {
          absenMasuk = 'IZIN';
          absenPulang = 'IZIN';
          ket = 'IZIN';
          uraianPekerjaan = att.notes || 'Izin Resmi (Disahkan)';
        }
        memerintahkanKaur = isSpecialTarget ? 'Direksi PT. FRP' : activeKaurName;
      }
      // PRIORITAS 2: Cuti / Izin / Sakit Resmi yang Disetujui dari hrm_leave_requests
      else if (activeLeave) {
        const lType = String(activeLeave.leaveType || activeLeave.leave_type || 'cuti').toLowerCase();
        if (lType.includes('sakit') || lType.includes('sick')) {
          absenMasuk = 'SAKIT';
          absenPulang = 'SAKIT';
          ket = 'SAKIT';
          uraianPekerjaan = activeLeave.reason || 'Izin Sakit (Surat Dokter)';
        } else if (lType.includes('izin') || lType.includes('emergency') || lType.includes('permission') || lType.includes('unpaid') || lType.includes('dinas')) {
          absenMasuk = 'IZIN';
          absenPulang = 'IZIN';
          ket = 'IZIN';
          uraianPekerjaan = activeLeave.reason || 'Izin Resmi Disetujui';
        } else {
          absenMasuk = 'CUTI';
          absenPulang = 'CUTI';
          ket = 'CUTI';
          const subNote = activeLeave.substitute_name || activeLeave.substituteName
            ? ` (Digantikan: ${activeLeave.substitute_name || activeLeave.substituteName})`
            : '';
          uraianPekerjaan = (activeLeave.reason || 'Cuti Tahunan') + subNote;
        }
        memerintahkanKaur = activeLeave.approved_by_name || activeLeave.approvedByName || (isSpecialTarget ? 'Direksi PT. FRP' : activeKaurName);
      }
      // PRIORITAS 2B: Mangkir / Alfa Resmi (Auto-Mangkir Engine)
      else if (att && (attStatus === 'alfa' || attStatus === 'alpha')) {
        absenMasuk = '-';
        absenPulang = '-';
        ket = 'ALPA';
        uraianPekerjaan = att.notes || 'Mangkir / Tanpa Keterangan';
        memerintahkanKaur = employeeKaur || '-';
      }
      // PRIORITAS 3: Presensi Fisik Aktual (Hadir / Telat)
      else if (att && (hasClockIn || attStatus === 'hadir' || attStatus === 'terlambat' || attStatus === 'present')) {
        absenMasuk = (att.clockIn || '').substring(0, 5) || (isToday ? 'Bertugas' : '-');
        if (hasClockOut) {
          absenPulang = (att.clockOut || '').substring(0, 5);
        } else if (isToday) {
          absenPulang = 'Bertugas';
        }
        if (att.lateMinutes && Number(att.lateMinutes) > 0) {
          telatMnt = String(att.lateMinutes);
        }
        ket = att.status === 'terlambat' ? 'TELAT' : 'HADIR';
        if (att.notes) {
          uraianPekerjaan = att.notes;
        } else {
          uraianPekerjaan = isExecutive
            ? 'Dinas Luar Dukungan Direksi & Perusahaan (Mobile/WFA)'
            : (isSpecialTarget ? 'Pengawasan Lapangan Khusus Pimpinan' : (att.shiftName || sched?.shiftName || 'Tugas Lapangan Operasional'));
        }
        memerintahkanKaur = isExecutive ? 'Direksi PT. FRP / Pimpinan' : (isSpecialTarget ? 'Pimpinan PT. FRP' : activeKaurName);
      }
      // PRIORITAS 4: Hari Libur Roster (OFF) atau Akhir Pekan tanpa jadwal shift kerja atau status OFF di attendance
      else if (isRosterOff || (!hasSched && isWeekend) || attStatus === 'off' || attStatus === 'libur') {
        absenMasuk = 'OFF';
        absenPulang = 'OFF';
        ket = 'OFF';
        uraianPekerjaan = isRosterOff ? 'Libur Sesuai Matriks Roster' : '-';
        memerintahkanKaur = '-';
      }
      // PRIORITAS 4B: Hari Ini (Belum Masuk Shift)
      else if (isToday) {
        if (subAtt) {
          // Kasus Lembur Sebelum Shift: Karyawan sedang aktif di shift lembur pengganti, shift resmi dimulai nanti malam
          const startT = sched?.startTime ? sched.startTime.substring(0, 5) : '07:30';
          absenMasuk = sched?.shiftCode ? `${sched.shiftCode} (${startT})` : (sched?.startTime ? startT : '-');
          absenPulang = 'Menunggu Jam Masuk';
          ket = 'LEMBUR PENGGANTI';
          uraianPekerjaan = sched?.shiftName ? `${sched.shiftName} (Mulai ${startT} WITA)` : 'Menunggu Jam Masuk Shift';
        } else {
          absenMasuk = '-';
          absenPulang = '-';
          ket = 'BELUM ABSEN';
          if (sched?.shiftName) {
            const startT = sched.startTime ? sched.startTime.substring(0, 5) : '07:30';
            uraianPekerjaan = `${sched.shiftName} (Mulai ${startT} WITA)`;
          } else {
            uraianPekerjaan = 'Menunggu Jam Masuk Kerja';
          }
        }
        memerintahkanKaur = isSpecialTarget ? 'Pimpinan PT. FRP' : (employeeKaur || 'Korlap');
      }
      // PRIORITAS 5: Hari Lampau Tanpa Kehadiran (Deteksi Lembur & Hari Libur Terjaga)
      else if (isPast) {
        if (subAtt || ot) {
          absenMasuk = isRosterOff ? 'OFF' : '-';
          absenPulang = isRosterOff ? 'OFF' : '-';
          const isRelief = (ot && (ot.source === 'shift_relief' || String(ot.taskDescription || ot.task_description || '').toLowerCase().includes('pengganti'))) || isRosterOff;
          ket = isRelief ? 'LEMBUR PENGGANTI' : 'LEMBUR';
          uraianPekerjaan = ot?.notes || ot?.taskDescription || ot?.task_description || subAtt?.notes || 'Lembur Penugasan Lapangan';
          memerintahkanKaur = ot?.supervisorName || ot?.supervisor_name || ot?.approvedByName || ot?.approved_by_name || employeeKaur || 'Korlap';
        } else if (isRosterOff) {
          absenMasuk = 'OFF';
          absenPulang = 'OFF';
          ket = 'OFF';
          uraianPekerjaan = 'Libur Sesuai Matriks Roster';
          memerintahkanKaur = '-';
        } else {
          absenMasuk = '-';
          absenPulang = '-';
          ket = 'ALPA';
          uraianPekerjaan = 'Mangkir / Tanpa Keterangan';
          memerintahkanKaur = '-';
        }
      }
      // PRIORITAS 6: Hari Mendatang (Jadwal Normal)
      else {
        absenMasuk = isRosterOff ? 'OFF' : '-';
        absenPulang = isRosterOff ? 'OFF' : '-';
        ket = isRosterOff ? 'OFF' : '-';
        uraianPekerjaan = sched?.shiftName || '-';
        memerintahkanKaur = '-';
      }

      // Lembur / SPKL Realtime Sync (prioritaskan data ot, atau sesi presensi pengganti/lembur jika ada)
      if (ot) {
        let rawStart = ot.startTime || ot.start_time || '';
        let rawEnd = ot.endTime || ot.end_time || '';
        if (dayOts && dayOts.length > 1) {
          dayOts.forEach((o) => {
            const s = o.startTime || o.start_time || '';
            const e = o.endTime || o.end_time || '';
            if (s && (!rawStart || s < rawStart)) rawStart = s;
            if (e && (!rawEnd || e > rawEnd)) rawEnd = e;
          });
        }

        let startVal = subAtt?.clockIn ? String(subAtt.clockIn).substring(0, 5) : (rawStart ? String(rawStart).substring(0, 5) : '-');
        let endVal = subAtt?.clockOut ? String(subAtt.clockOut).substring(0, 5) : (isToday && !subAtt?.clockOut ? 'Bertugas' : (rawEnd ? String(rawEnd).substring(0, 5) : '-'));

        const approvedVal = Number(ot.approvedHours || ot.approved_hours || 0);
        const durationVal = Number(ot.durationHours || ot.duration_hours || 0);
        let hours = totalDayOtHours > 0 ? totalDayOtHours : (approvedVal > 0 ? approvedVal : durationVal);

        // 🛡️ PARADOX GUARD GLOBAL:
        // 1. Jam Mulai Lembur TIDAK BOLEH SAMA PERSIS dengan Jam Selesai Lembur jika durasi SPKL > 0
        // 2. Jika selisih jam mulai & jam selesai < 30 menit (misal 16:30 - 16:32 = 2 mnt) padahal SPKL durasi >= 1 jam,
        //    maka jam selesai wajib dikembalikan ke rawEnd resmi (misal 20:00).
        const diffStartEnd = (startVal !== '-' && endVal !== '-') ? getTimeDistanceMinutes(startVal, endVal) : 999;
        if (rawStart && rawEnd && (startVal === endVal || (diffStartEnd < 30 && hours >= 1.0))) {
          startVal = String(rawStart).substring(0, 5);
          endVal = String(rawEnd).substring(0, 5);
        }

        if ((!startVal || startVal === '-') && rawStart) startVal = String(rawStart).substring(0, 5);
        if ((!endVal || endVal === '-') && rawEnd) endVal = String(rawEnd).substring(0, 5);

        lemburMulai = startVal;
        lemburSelesai = endVal;

        if (hours <= 0 && subAtt?.clockIn && subAtt?.clockOut) {
          const [inH, inM] = String(subAtt.clockIn).split(':').map(Number);
          const [outH, outM] = String(subAtt.clockOut).split(':').map(Number);
          if (Number.isFinite(inH) && Number.isFinite(outH)) {
            let diffMins = (outH * 60 + outM) - (inH * 60 + inM);
            if (diffMins < 0) diffMins += 1440;
            hours = Math.round((diffMins / 60) * 10) / 10;
          }
        }
        realisasiJamLembur = hours > 0 ? String(hours) : '-';

        const taskDesc = (ot.taskDescription || ot.task_description || '').trim();
        if (taskDesc) {
          const cleanDesc = taskDesc.startsWith('[CUSTOM]') ? taskDesc.replace('[CUSTOM]', '').trim() : taskDesc;
          uraianPekerjaan = cleanDesc;
        }
        const otSupervisor = ot.supervisorName || ot.supervisor_name || ot.approvedByName || ot.approved_by_name || ot.approver_name;
        if (otSupervisor) {
          memerintahkanKaur = otSupervisor;
        } else if (employeeKaur) {
          memerintahkanKaur = employeeKaur;
        }
        if (ket === '-' || ket === 'OFF' || (ket === 'ALPA' && attStatus !== 'alfa' && attStatus !== 'alpha')) {
          const isRelief = ot.source === 'shift_relief' || isRosterOff || String(ot.taskDescription || ot.task_description || '').toLowerCase().includes('pengganti');
          ket = isRelief ? 'LEMBUR PENGGANTI' : 'LEMBUR';
        } else if (ket === 'HADIR' || (att && (hasClockIn || att.clockIn))) {
          ket = 'HADIR + LEMBUR';
        } else if (subAtt && !att) {
          ket = 'LEMBUR PENGGANTI';
        }
      } else if (subAtt && subAtt.clockIn) {
        lemburMulai = String(subAtt.clockIn).substring(0, 5);
        lemburSelesai = subAtt.clockOut ? String(subAtt.clockOut).substring(0, 5) : (isToday ? 'Bertugas' : '-');
        if (subAtt.clockOut) {
          const [inH, inM] = lemburMulai.split(':').map(Number);
          const [outH, outM] = lemburSelesai.split(':').map(Number);
          if (Number.isFinite(inH) && Number.isFinite(outH)) {
            let diffMins = (outH * 60 + outM) - (inH * 60 + inM);
            if (diffMins < 0) diffMins += 1440;
            const hrs = Math.round((diffMins / 60) * 10) / 10;
            realisasiJamLembur = hrs > 0 ? String(hrs) : '-';
          }
        }
        const subLabel = subAtt.shiftName || 'Shift Pengganti';
        const subTimeInfo = `${lemburMulai}${lemburSelesai !== '-' ? ` - ${lemburSelesai}` : ''}`;
        if (ket === 'HADIR') ket = 'HADIR + LEMBUR';
        else if (ket === '-' || ket === 'OFF') ket = 'LEMBUR PENGGANTI';
        uraianPekerjaan = uraianPekerjaan && uraianPekerjaan !== '-'
          ? `${uraianPekerjaan} • Lembur Pengganti: ${subLabel} (${subTimeInfo})`
          : `Lembur Pengganti: ${subLabel} (${subTimeInfo})`;
      } else if (att && (att as any).overtimeHours) {
        realisasiJamLembur = String((att as any).overtimeHours);
        if (ket === '-' || ket === 'OFF') ket = 'LEMBUR';
        else if (ket === 'HADIR') ket = 'HADIR + LEMBUR';
      }

      // Bersihkan uraian pekerjaan jika ada tag teknis sistem
      if (uraianPekerjaan && uraianPekerjaan !== '-') {
        uraianPekerjaan = uraianPekerjaan
          .replace(/\[Koreksi Superadmin: Kehadiran Disahkan\]/gi, '')
          .replace(/\[AUTO-CLOSED.*?\]/gi, '')
          .replace(/\[Dispensasi.*?\]/gi, '')
          .trim();

        // JANGAN PERNAH tampilkan 'Mangkir / Tanpa Keterangan' jika karyawan terdata hadir atau lembur
        if (hasClockIn || Boolean(att?.clockIn) || Boolean(subAtt?.clockIn) || ket.includes('HADIR') || ket.includes('LEMBUR')) {
          uraianPekerjaan = uraianPekerjaan.replace(/Mangkir\s*\/\s*Tanpa Keterangan/gi, '').trim();
          uraianPekerjaan = uraianPekerjaan.replace(/^[\s•\-]+|[\s•\-]+$/g, '').trim();
          if (!uraianPekerjaan) {
            uraianPekerjaan = att?.notes || (sched?.shiftName ? `${sched.shiftName}` : 'Tugas Lapangan Operasional');
          }
        }
        const posMatch = uraianPekerjaan.match(/\[Pos:\s*([^\]]+)\]/i);
        if (posMatch) {
          const shiftPrefix = att?.shiftName ? `${att.shiftName} • ` : '';
          uraianPekerjaan = uraianPekerjaan.replace(/\[Pos:\s*([^\]]+)\]/i, `${shiftPrefix}Pos ${posMatch[1].trim()}`).trim();
        } else if (att?.shiftName && !uraianPekerjaan.includes(att.shiftName) && dayAtts.length > 1) {
          uraianPekerjaan = `${att.shiftName} • ${uraianPekerjaan}`;
        }
      }

      // ⚡ REINFORCED GUARD: Khusus 3 Karyawan Tetap Pimpinan (Muh Aslam Faisal, La Unga Samsi, Takdir)
      // DILARANG KERAS berstatus LEMBUR, LEMBUR PENGGANTI, atau HADIR + LEMBUR.
      // Kolom LEMBUR (Mulai, Selesai, Realisasi Jam) selalu '-' dan kompensasi lembur = Rp 0
      if (isSpecialTarget) {
        lemburMulai = '-';
        lemburSelesai = '-';
        realisasiJamLembur = '-';
        if (ket.includes('LEMBUR')) {
          ket = (hasClockIn || (att && (att.status === 'hadir' || att.status === 'terlambat')))
            ? (att?.status === 'terlambat' ? 'TELAT' : 'HADIR')
            : (isRosterOff ? 'OFF' : '-');
        }
        if (uraianPekerjaan && (uraianPekerjaan.toLowerCase().includes('tugas pengganti') || uraianPekerjaan.toLowerCase().includes('lembur'))) {
          uraianPekerjaan = att?.notes || 'Pengawasan Lapangan Khusus Pimpinan';
        }
      }

      // Default KAUR / Pengesahan: Khusus Petugas Dukungan Direksi & Petugas Lapangan Khusus Pimpinan
      if (isExecutive) {
        memerintahkanKaur = ket === 'OFF' ? '-' : 'Direksi PT. FRP / Pimpinan';
      } else if (isSpecialTarget) {
        memerintahkanKaur = ket === 'OFF' ? '-' : 'Pimpinan PT. FRP';
      } else if (hasClockIn && memerintahkanKaur === '-') {
        memerintahkanKaur = employeeKaur || '-';
      }

      // Aturan Khusus Akun Simulasi & Akun Belum Terdaftar Wajah
      const isSimUser = isSimulationAccount(user);
      const isFaceEnrolled = Boolean(user?.isFaceEnrolled || user?.faceEnrolledPhoto || user?.faceDescriptor);

      if (isSimUser) {
        // Akun simulasi tidak diberlakukan rekapan mangkir, terlambat, lembur
        if (ket === 'ALPA') ket = '-';
        if (ket === 'TELAT') ket = 'HADIR';
        telatMnt = '-';
        realisasiJamLembur = '-';
        lemburMulai = '-';
        lemburSelesai = '-';
        if (uraianPekerjaan === 'Mangkir / Tanpa Keterangan') {
          uraianPekerjaan = '-';
        }
      } else if (!isFaceEnrolled && ket === 'ALPA') {
        // Akun yang belum terdaftar wajah absensi belum bisa berlaku mangkir
        ket = '-';
        uraianPekerjaan = 'Belum Terdaftar Wajah Absensi';
      }

      rows.push({
        no: day,
        tanggal: dateLabel,
        rawDate: dateStr,
        isWeekend,
        isToday,
        isPast,
        absenMasuk,
        absenPulang,
        telatMnt,
        lemburMulai,
        lemburSelesai,
        realisasiJamLembur,
        uraianPekerjaan,
        memerintahkanKaur,
        ket,
        attRecord: att,
      });
    }

    return rows;
  }, [selectedMonth, user, todayStr, combinedAttendances, combinedOvertimes, serverLeaves, serverSchedules, employeeKaur, isSpecialTarget]);

  // Statistik Rekapan Bulanan (Presisi & Dinamis)
  const stats = useMemo(() => {
    let totalHadir = 0;
    const hadirDates = new Set<string>();
    let totalTelatKali = 0;
    let totalTelatMnt = 0;
    let totalOff = 0;
    let totalCuti = 0;
    let totalIzin = 0;
    let totalSakit = 0;
    let totalAlpa = 0;
    let totalJamLembur = 0;
    let totalJamKerjaBersih = 0;

    monthlyRows.forEach((r) => {
      // HANYA hitung Hadir jika benar-benar HADIR atau TELAT atau LEMBUR (Bukan Cuti/Sakit/Izin/Off/Alpa)
      if (r.ket.includes('HADIR') || r.ket === 'TELAT' || r.ket.includes('LEMBUR')) {
        hadirDates.add(r.rawDate);
        totalHadir = hadirDates.size;

        let dayNetMins = 0;
        if (r.absenMasuk && r.absenPulang && r.absenMasuk !== '-' && r.absenPulang !== '-' && r.absenMasuk !== 'OFF' && r.absenPulang !== 'OFF') {
          const inParts = r.absenMasuk.split(':').map(Number);
          const outParts = r.absenPulang.split(':').map(Number);
          if (inParts.length >= 2 && outParts.length >= 2) {
            const inMins = inParts[0] * 60 + inParts[1];
            let outMins = outParts[0] * 60 + outParts[1];
            if (outMins < inMins) {
              outMins += 1440; // Lintas hari / shift malam (Shift III)
            }
            const grossMins = Math.max(0, outMins - inMins);
            // Sesuai UU Ketenagakerjaan & Kebijakan PT FRP: Istirahat 1 jam (60 mnt) tidak termasuk jam kerja jika durasi >= 4 jam
            dayNetMins = grossMins >= 240 ? Math.max(0, grossMins - 60) : grossMins;
          }
        }
        if (dayNetMins === 0 && r.attRecord?.workDurationMinutes) {
          dayNetMins = r.attRecord.workDurationMinutes;
        }
        // Tambahkan durasi lembur riil ke jam kerja (Khusus 80 Personil Sah Lembur)
        const otHours = (!isSpecialTarget && r.realisasiJamLembur !== '-') ? parseFloat(r.realisasiJamLembur) || 0 : 0;
        totalJamKerjaBersih += (dayNetMins / 60) + otHours;
      }
      if (r.telatMnt !== '-') {
        totalTelatKali++;
        totalTelatMnt += parseInt(r.telatMnt, 10) || 0;
      }
      if (r.ket === 'OFF') {
        totalOff++;
      }
      if (r.ket === 'CUTI') {
        totalCuti++;
      }
      if (r.ket === 'IZIN') {
        totalIzin++;
      }
      if (r.ket === 'SAKIT') {
        totalSakit++;
      }
      if (r.ket === 'ALPA') {
        totalAlpa++;
      }
      if (r.realisasiJamLembur !== '-') {
        totalJamLembur += parseFloat(r.realisasiJamLembur) || 0;
      }
    });

    if (isSimulationAccount(user)) {
      return {
        totalHadir,
        totalTelatKali: 0,
        totalTelatMnt: 0,
        totalOff,
        totalCuti,
        totalIzin,
        totalSakit,
        totalAlpa: 0,
        totalJamLembur: 0,
        totalJamKerjaBersih: 0,
      };
    }

    return {
      totalHadir,
      totalTelatKali,
      totalTelatMnt,
      totalOff,
      totalCuti,
      totalIzin,
      totalSakit,
      totalAlpa,
      totalJamLembur: Number(totalJamLembur.toFixed(1)),
      totalJamKerjaBersih: Number(totalJamKerjaBersih.toFixed(1)),
    };
  }, [monthlyRows, user]);

  // Status Cuti Karyawan Realtime (Sinkron Database PostgreSQL & Quota Tracking)
  const leaveStats = useMemo(() => {
    if (manualLeaveOverride) {
      return manualLeaveOverride;
    }
    if (!user) return { quota: 12, used: 0, remaining: 12 };
    const quota = Number(user.annualLeaveQuota ?? (user as any).annual_leave_quota ?? 12);
    const profileUsed = Number(user.usedLeaveDays ?? (user as any).used_leave_days ?? 0);

    const validIds = [user.id, user.nip, user.email].filter(Boolean).map((s) => String(s).toLowerCase().trim());

    // 1. Akumulasi tanggal cuti unik dari seluruh riwayat presensi (serverAttendances & combinedAttendances)
    const cutiDatesSet = new Set<string>();
    const allAtts = serverAttendances.length > 0 ? serverAttendances : combinedAttendances;
    allAtts.forEach((a: any) => {
      const st = String(a.status || '').toLowerCase().trim();
      const notes = String(a.notes || '').toLowerCase().trim();
      const isCuti = st === 'cuti' || (notes.includes('cuti') && (!a.clockIn || a.clockIn === '-' || a.clockIn === 'CUTI'));
      const d = a.attendanceDate || a.date;
      if (isCuti && d) {
        cutiDatesSet.add(String(d).substring(0, 10));
      }
    });

    // 2. Tambahkan hari cuti dari tabel bulan aktif (monthlyRows)
    monthlyRows.forEach((r) => {
      if (r.ket === 'CUTI' || r.absenMasuk === 'CUTI') {
        if (r.rawDate) {
          cutiDatesSet.add(String(r.rawDate).substring(0, 10));
        }
      }
    });

    // 3. Sertakan pengajuan cuti yang disetujui (hrm_leave_requests)
    const leaveSource = serverLeaves.length > 0 ? serverLeaves : hrmService.getLeaveRequests();
    const approvedCutiList = leaveSource.filter((l: any) => {
      const uId = String(l.userId || l.user_id || '').toLowerCase().trim();
      const uNip = String(l.userNip || l.user_nip || l.nip || '').toLowerCase().trim();
      const match = validIds.includes(uId) || (uNip && validIds.includes(uNip));
      const isApproved = String(l.status || '').toLowerCase() === 'approved';
      const lType = String(l.leaveType || l.leave_type || '').toLowerCase();
      const isCuti = lType.includes('cuti') || lType === 'annual_leave';
      return match && isApproved && isCuti;
    });

    let leaveReqDays = 0;
    approvedCutiList.forEach((l: any) => {
      const totalDays = Number(l.totalDays || l.total_days || 1);
      if (l.startDate && l.endDate) {
        const s = new Date(l.startDate);
        const e = new Date(l.endDate);
        for (let dt = new Date(s); dt <= e; dt.setDate(dt.getDate() + 1)) {
          cutiDatesSet.add(dt.toISOString().substring(0, 10));
        }
      } else {
        leaveReqDays += totalDays;
      }
    });

    // 4. Hitung total cuti terpakai realtime
    const used = Math.max(
      profileUsed,
      cutiDatesSet.size,
      stats.totalCuti,
      leaveReqDays
    );

    // 5. Hitung sisa cuti (tidak boleh negatif)
    const remaining = Math.max(0, quota - used);

    return { quota, used, remaining };
  }, [user, serverLeaves, serverAttendances, combinedAttendances, monthlyRows, stats.totalCuti]);

  // Ekspor Excel (.xlsx) dengan Format Persis Lampiran
  const handleExportExcel = () => {
    if (!user) return;

    const wsData: any[][] = [];

    // Header Instansi
    wsData.push(['PT. FAWWAZ RESKI PERWIRA']);
    wsData.push(['SISTEM OPERASIONAL, PRESENSI & AUDIT LEMBUR KARYAWAN']);
    wsData.push([`REKAPITULASI PRESENSI & LEMBUR - BULAN ${monthLabel.toUpperCase()}`]);
    wsData.push([]);

    // Kotak Metadata Karyawan (Sesuai Lampiran + Informasi Cuti Realtime)
    wsData.push(['NAMA', ':', user.fullName, '', '', 'SEKSI', ':', employeeSeksi, '', 'HAK CUTI TAHUNAN', ':', `${leaveStats.quota} Hari`]);
    wsData.push(['NO.ID', ':', user.nip, '', '', 'UNIT', ':', employeeUnit, '', 'CUTI TERPAKAI', ':', `${leaveStats.used} Hari (Realtime)`]);
    wsData.push(['POLA SHIFT', ':', employeeShiftPattern, '', '', 'DEPARTEMEN', ':', employeeDept, '', 'SISA CUTI', ':', `${leaveStats.remaining} Hari`]);
    wsData.push([]);

    // Baris Header Tabel Tingkat 1
    wsData.push([
      'NO',
      'TANGGAL',
      'ABSEN',
      '',
      '',
      'LEMBUR',
      '',
      'REALISASI JAM LEMBUR',
      'URAIAN PEKERJAAN',
      'MEMERINTAHKAN (KAUR)',
      'KET.',
    ]);

    // Baris Header Tabel Tingkat 2
    wsData.push([
      '',
      '',
      'MASUK',
      'PULANG',
      'TELAT (MNT)',
      'MULAI',
      'SELESAI',
      '',
      '',
      '',
      '',
    ]);

    // Baris Data Harian (1 sampai akhir bulan)
    monthlyRows.forEach((r) => {
      wsData.push([
        r.no,
        r.tanggal,
        r.absenMasuk,
        r.absenPulang,
        r.telatMnt,
        r.lemburMulai,
        r.lemburSelesai,
        r.realisasiJamLembur,
        r.uraianPekerjaan,
        r.memerintahkanKaur,
        r.ket,
      ]);
    });

    // Baris Total / Rekapan
    wsData.push([]);
    wsData.push([
      '',
      'TOTAL / REKAPAN',
      `Hadir: ${stats.totalHadir} Hari`,
      `OFF: ${stats.totalOff} Hari`,
      stats.totalTelatMnt > 0 ? `${stats.totalTelatMnt} Mnt (${stats.totalTelatKali}x)` : '-',
      '',
      '',
      stats.totalJamLembur > 0 ? `${stats.totalJamLembur} Jam` : '-',
      `Cuti: ${stats.totalCuti} | Sakit: ${stats.totalSakit} | Izin: ${stats.totalIzin}`,
      '',
      `Alpa: ${stats.totalAlpa} Hari`,
    ]);

    // Ringkasan Tambahan
    wsData.push([]);
    wsData.push(['RINGKASAN REKAPITULASI:']);
    wsData.push(['1. Total Kehadiran Kerja', ':', `${stats.totalHadir} Hari`]);
    wsData.push(['2. Total Keterlambatan', ':', `${stats.totalTelatMnt} Menit (${stats.totalTelatKali} kali)`]);
    wsData.push(['3. Total Realisasi Jam Lembur', ':', `${stats.totalJamLembur} Jam`]);
    wsData.push(['4. Total Hari Libur / OFF', ':', `${stats.totalOff} Hari`]);
    wsData.push(['5. Total Cuti Tahunan', ':', `${stats.totalCuti} Hari`]);
    wsData.push(['6. Total Izin Sakit', ':', `${stats.totalSakit} Hari`]);
    wsData.push(['7. Total Izin Lainnya', ':', `${stats.totalIzin} Hari`]);
    wsData.push(['8. Total Mangkir / Alpa', ':', `${stats.totalAlpa} Hari`]);
    wsData.push([]);

    // Tanda Tangan Pengesahan (Khusus Petugas Lapangan Khusus Pimpinan 2 Kolom, Reguler 3 Kolom)
    const exportCityDate = `Pangkep, ${new Date().toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })}`;
    wsData.push(['', '', '', '', '', '', '', '', exportCityDate]);
    if (isSpecialTarget) {
      wsData.push([
        '',
        'Karyawan Bersangkutan,',
        '',
        '',
        '',
        '',
        '',
        'Mengetahui / Menyetujui,',
        '',
      ]);
      wsData.push([]);
      wsData.push([]);
      wsData.push([
        '',
        user.fullName,
        '',
        '',
        '',
        '',
        '',
        'Alam AS simpuang ago, S.Sos / Reski Faisal',
        '',
      ]);
      wsData.push([
        '',
        `NIP. ${user.nip}`,
        '',
        '',
        '',
        '',
        '',
        'Direktur Utama / Pimpinan PT. FRP',
        '',
      ]);
    } else {
      wsData.push([
        '',
        'Karyawan Bersangkutan,',
        '',
        '',
        'Memerintahkan (KAUR),',
        '',
        '',
        '',
        'Mengetahui / Menyetujui,',
        '',
      ]);
      wsData.push([]);
      wsData.push([]);
      wsData.push([
        '',
        user.fullName,
        '',
        '',
        employeeKaur || '(...........................)',
        '',
        '',
        '',
        'Alam AS simpuang ago, S.Sos / Reski Faisal',
        '',
      ]);
      wsData.push([
        '',
        `NIP. ${user.nip}`,
        '',
        '',
        'Pengawas Lapangan / KAUR',
        '',
        '',
        '',
        'Direktur Utama / Pimpinan PT. FRP',
        '',
      ]);
    }

    const ws = XLSX.utils.aoa_to_sheet(wsData);

    // Merge Cells Sesuai Gambar
    ws['!merges'] = [
      // Judul
      { s: { r: 0, c: 0 }, e: { r: 0, c: 10 } },
      { s: { r: 1, c: 0 }, e: { r: 1, c: 10 } },
      { s: { r: 2, c: 0 }, e: { r: 2, c: 10 } },
      // Header Kolom Baris 8-9 (index r: 7 dan 8)
      { s: { r: 7, c: 0 }, e: { r: 8, c: 0 } }, // NO
      { s: { r: 7, c: 1 }, e: { r: 8, c: 1 } }, // TANGGAL
      { s: { r: 7, c: 2 }, e: { r: 7, c: 4 } }, // ABSEN (MASUK, PULANG, TELAT)
      { s: { r: 7, c: 5 }, e: { r: 7, c: 6 } }, // LEMBUR (MULAI, SELESAI)
      { s: { r: 7, c: 7 }, e: { r: 8, c: 7 } }, // REALISASI JAM LEMBUR
      { s: { r: 7, c: 8 }, e: { r: 8, c: 8 } }, // URAIAN PEKERJAAN
      { s: { r: 7, c: 9 }, e: { r: 8, c: 9 } }, // MEMERINTAHKAN (KAUR)
      { s: { r: 7, c: 10 }, e: { r: 8, c: 10 } }, // KET.
    ];

    // Lebar Kolom Proporsional
    ws['!cols'] = [
      { wch: 6 },  // NO
      { wch: 13 }, // TANGGAL (1-10-2026)
      { wch: 10 }, // MASUK
      { wch: 10 }, // PULANG
      { wch: 13 }, // TELAT (MNT)
      { wch: 10 }, // MULAI
      { wch: 10 }, // SELESAI
      { wch: 16 }, // REALISASI JAM LEMBUR
      { wch: 32 }, // URAIAN PEKERJAAN
      { wch: 25 }, // MEMERINTAHKAN (KAUR)
      { wch: 10 }, // KET.
    ];

    const wb = XLSX.utils.book_new();
    const sheetName = `Rekap_${selectedMonth}`.slice(0, 31);
    XLSX.utils.book_append_sheet(wb, ws, sheetName);

    const cleanName = user.fullName.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9_]/g, '');
    const cleanNip = user.nip.replace(/[^a-zA-Z0-9]/g, '_');
    const filename = `Rekap_Presensi_Lembur_${cleanNip}_${cleanName}_${selectedMonth}.xlsx`;
    XLSX.writeFile(wb, filename);
  };

  // Handler Interaktif Koreksi Presensi Per Baris Tabel
  const handleOpenRowEdit = (r: any) => {
    setEditingRow(r);
    const existing = r.attRecord;
    if (existing) {
      setRowEditStatus(existing.status || (r.ket === 'OFF' ? 'off' : 'hadir'));
      setRowEditClockIn(existing.clockIn ? existing.clockIn.substring(0, 5) : '08:00');
      setRowEditClockOut(existing.clockOut ? existing.clockOut.substring(0, 5) : '16:00');
      setRowEditLateMinutes(Number(existing.lateMinutes || 0));
      setRowEditNotes(existing.notes || (r.ket === 'OFF' ? 'Jadwal Libur / OFF' : ''));
    } else {
      if (r.isWeekend || r.ket === 'OFF') {
        setRowEditStatus('off');
        setRowEditClockIn('');
        setRowEditClockOut('');
        setRowEditLateMinutes(0);
        setRowEditNotes('Jadwal Libur / OFF');
      } else if (r.ket === 'CUTI') {
        setRowEditStatus('cuti');
        setRowEditClockIn('');
        setRowEditClockOut('');
        setRowEditLateMinutes(0);
        setRowEditNotes('Cuti Tahunan');
      } else if (r.ket === 'SAKIT') {
        setRowEditStatus('sakit');
        setRowEditClockIn('');
        setRowEditClockOut('');
        setRowEditLateMinutes(0);
        setRowEditNotes('Izin Sakit (Surat Dokter)');
      } else if (r.ket === 'IZIN') {
        setRowEditStatus('izin');
        setRowEditClockIn('');
        setRowEditClockOut('');
        setRowEditLateMinutes(0);
        setRowEditNotes('Izin Tidak Masuk Kerja');
      } else if (r.ket === 'ALPA') {
        setRowEditStatus('alfa');
        setRowEditClockIn('');
        setRowEditClockOut('');
        setRowEditLateMinutes(0);
        setRowEditNotes('Mangkir / Tanpa Keterangan');
      } else {
        setRowEditStatus('hadir');
        setRowEditClockIn('08:00');
        setRowEditClockOut('16:00');
        setRowEditLateMinutes(0);
        setRowEditNotes(isSpecialTarget ? 'Pengawasan Lapangan Khusus Pimpinan' : 'Tugas Lapangan Operasional');
      }
    }
  };

  const handleSaveRowEdit = async () => {
    if (!editingRow || !user) return;
    setIsSavingRowEdit(true);
    try {
      const dateStr = editingRow.rawDate;
      const existing = editingRow.attRecord;

      if (rowEditStatus === 'off') {
        if (existing?.id) {
          const delRes = await hrmService.deleteAttendance(existing.id);
          if (!delRes.success) {
            await hrmService.correctAttendance(existing.id, {
              status: 'off' as AttendanceStatus,
              clockIn: undefined,
              clockOut: undefined,
              lateMinutes: 0,
              notes: rowEditNotes || 'Jadwal Libur / OFF',
            });
          }
        }
        toast.success(`Jadwal tanggal ${editingRow.tanggal} berhasil diset sebagai Libur / OFF`);
      } else if (existing?.id) {
        await hrmService.correctAttendance(existing.id, {
          status: rowEditStatus as AttendanceStatus,
          clockIn: rowEditStatus === 'hadir' || rowEditStatus === 'terlambat' ? (rowEditClockIn || '08:00') : undefined,
          clockOut: rowEditStatus === 'hadir' || rowEditStatus === 'terlambat' ? (rowEditClockOut || '16:00') : undefined,
          lateMinutes: rowEditStatus === 'hadir' || rowEditStatus === 'terlambat' ? rowEditLateMinutes : 0,
          notes: rowEditNotes,
        });
        toast.success(`Presensi tanggal ${editingRow.tanggal} berhasil dikoreksi`);
      } else {
        await hrmService.addManualAttendance({
          userId: user.id,
          attendanceDate: dateStr,
          status: rowEditStatus as AttendanceStatus,
          clockIn: rowEditStatus === 'hadir' || rowEditStatus === 'terlambat' ? (rowEditClockIn || '08:00') : undefined,
          clockOut: rowEditStatus === 'hadir' || rowEditStatus === 'terlambat' ? (rowEditClockOut || '16:00') : undefined,
          lateMinutes: rowEditStatus === 'hadir' || rowEditStatus === 'terlambat' ? rowEditLateMinutes : 0,
          notes: rowEditNotes,
        });
        toast.success(`Presensi tanggal ${editingRow.tanggal} berhasil dicatat`);
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('hrm_attendance_updated'));
        window.dispatchEvent(new CustomEvent('hrm_data_updated'));
      }
      setRefreshTrigger((k) => k + 1);
      setEditingRow(null);
    } catch (err: any) {
      toast.error(`Gagal menyimpan koreksi: ${err.message || 'Terjadi kesalahan'}`);
    } finally {
      setIsSavingRowEdit(false);
    }
  };

  const handleDeleteRowAttendance = async () => {
    if (!editingRow || !editingRow.attRecord?.id) {
      setEditingRow(null);
      return;
    }
    setIsSavingRowEdit(true);
    try {
      await hrmService.deleteAttendance(editingRow.attRecord.id);
      toast.success(`Catatan presensi tanggal ${editingRow.tanggal} berhasil dihapus`);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('hrm_attendance_updated'));
        window.dispatchEvent(new CustomEvent('hrm_data_updated'));
      }
      setRefreshTrigger((k) => k + 1);
      setEditingRow(null);
    } catch (err: any) {
      toast.error(`Gagal menghapus: ${err.message || 'Terjadi kesalahan'}`);
    } finally {
      setIsSavingRowEdit(false);
    }
  };

  const [isGeneratingPdf, setIsGeneratingPdf] = useState<boolean>(false);

  // Unduh Langsung Dokumen PDF (.pdf) Otomatis - VEKTOR ASLI PRESTINE 1 HALAMAN PENUH
  const handleDownloadPdf = async () => {
    if (!user) return;
    setIsGeneratingPdf(true);
    toast.info('Membuat dokumen PDF resmi dengan Kop & Logo...');

    try {
      const doc = new jsPDF({
        orientation: 'landscape',
        unit: 'mm',
        format: 'a4',
      });

      const pageWidth = doc.internal.pageSize.getWidth(); // 297mm (A4 Landscape)
      const marginX = 8;
      const contentWidth = pageWidth - marginX * 2; // 281mm

      // Helper load image data to base64 Data URL
      const loadImgData = (src: string): Promise<string> => {
        return new Promise((resolve) => {
          if (!src) {
            resolve('');
            return;
          }
          if (src.startsWith('data:')) {
            resolve(src);
            return;
          }
          const img = new Image();
          img.crossOrigin = 'Anonymous';
          img.onload = () => {
            try {
              const canvas = document.createElement('canvas');
              canvas.width = img.naturalWidth || img.width;
              canvas.height = img.naturalHeight || img.height;
              const ctx = canvas.getContext('2d');
              if (ctx) {
                ctx.drawImage(img, 0, 0);
                resolve(canvas.toDataURL('image/png'));
              } else {
                resolve(src);
              }
            } catch {
              resolve(src);
            }
          };
          img.onerror = () => resolve(src);
          img.src = src;
        });
      };

      // 0. KOP SURAT RESMI PT. FAWWAZ RESKI PERWIRA & LOGO
      const logoSrc = appSettings?.companyLogo || defaultLogo;
      try {
        const logoData = await loadImgData(logoSrc);
        if (logoData) {
          doc.addImage(logoData, 'PNG', marginX + 1, 5, 14, 14);
        }
      } catch (e) {
        console.warn('Gagal memuat logo untuk PDF:', e);
      }

      // Keterangan Instansi di samping logo
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(12.5);
      doc.setTextColor(15, 23, 42);
      doc.text('PT. FAWWAZ RESKI PERWIRA', marginX + 17, 9.5);

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.2);
      doc.setTextColor(4, 120, 87);
      doc.text('PENGELOLAAN FASILITAS OPERASIONAL & SUMBER DAYA KARYAWAN', marginX + 17, 13.5);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(6.2);
      doc.setTextColor(100, 116, 139);
      doc.text('Bontoa, Minasatene, Pangkajene and Islands Regency, South Sulawesi • Web: fawwazreskiperwira.com', marginX + 17, 17.5);

      // Kanan Kop: Judul Dokumen & Periode
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9.5);
      doc.setTextColor(15, 23, 42);
      doc.text('LEMBAR REKAPITULASI PRESENSI & LEMBUR', pageWidth - marginX - 1, 9.5, { align: 'right' });

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.setTextColor(29, 78, 216);
      doc.text(`Periode: ${monthLabel.toUpperCase()}`, pageWidth - marginX - 1, 14, { align: 'right' });

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(6.2);
      doc.setTextColor(100, 116, 139);
      doc.text('Format Resmi Dokumen Lampiran 2', pageWidth - marginX - 1, 17.5, { align: 'right' });

      // Garis Ganda Pembatas Kop Surat
      doc.setDrawColor(15, 23, 42);
      doc.setLineWidth(0.35);
      doc.line(marginX, 21, pageWidth - marginX, 21);

      doc.setLineWidth(0.12);
      doc.line(marginX, 21.7, pageWidth - marginX, 21.7);

      // 1. KOTAK INFORMASI PEGAWAI & STATUS CUTI REALTIME (HEADER BOX)
      const boxY = 23.5;
      const boxH = 14;
      doc.setDrawColor(180, 190, 205);
      doc.setLineWidth(0.2);
      doc.setFillColor(250, 252, 255);
      doc.rect(marginX, boxY, contentWidth, boxH, 'FD');

      // Kolom 1 (Data Diri)
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7);
      doc.setTextColor(30, 41, 59);

      doc.text('NAMA', marginX + 3, boxY + 3.8);
      doc.text(':', marginX + 22, boxY + 3.8);
      doc.text((user.fullName || '').toUpperCase(), marginX + 25, boxY + 3.8);

      doc.text('NO.ID', marginX + 3, boxY + 7.5);
      doc.text(':', marginX + 22, boxY + 7.5);
      doc.setFont('helvetica', 'normal');
      doc.text(user.nip || '-', marginX + 25, boxY + 7.5);

      doc.setFont('helvetica', 'bold');
      doc.text('POLA SHIFT', marginX + 3, boxY + 11.2);
      doc.text(':', marginX + 22, boxY + 11.2);
      doc.setFont('helvetica', 'normal');
      doc.text(employeeShiftPattern || 'SIFT NORMAL ( 2/1/3)', marginX + 25, boxY + 11.2);

      // Kolom 2 (Divisi/Unit)
      const midColX = marginX + 98;
      doc.setFont('helvetica', 'bold');
      doc.text('SEKSI', midColX, boxY + 3.8);
      doc.text(':', midColX + 22, boxY + 3.8);
      doc.setFont('helvetica', 'normal');
      doc.text(employeeSeksi || '-', midColX + 25, boxY + 3.8);

      doc.setFont('helvetica', 'bold');
      doc.text('UNIT', midColX, boxY + 7.5);
      doc.text(':', midColX + 22, boxY + 7.5);
      doc.setFont('helvetica', 'normal');
      doc.text(employeeUnit || '-', midColX + 25, boxY + 7.5);

      doc.setFont('helvetica', 'bold');
      doc.text('DEPARTEMEN', midColX, boxY + 11.2);
      doc.text(':', midColX + 22, boxY + 11.2);
      doc.setFont('helvetica', 'normal');
      doc.text(employeeDept || 'kantor pusat semen tonasa', midColX + 25, boxY + 11.2);

      // Kolom 3 (Informasi Sisa Cuti Realtime)
      const rightColX = marginX + 192;
      doc.setFillColor(240, 253, 244); // light emerald
      doc.setDrawColor(167, 243, 208);
      doc.rect(rightColX - 2, boxY + 1, (pageWidth - marginX) - rightColX + 1, boxH - 2, 'FD');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.8);
      doc.setTextColor(6, 95, 70); // emerald-800
      doc.text('STATUS CUTI REALTIME', rightColX + 1, boxY + 3.8);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(6.5);
      doc.setTextColor(51, 65, 85);
      doc.text('KUOTA TAHUNAN', rightColX + 1, boxY + 7.2);
      doc.text(':', rightColX + 30, boxY + 7.2);
      doc.text(`${leaveStats.quota} Hari`, rightColX + 33, boxY + 7.2);

      doc.text('CUTI TERPAKAI', rightColX + 1, boxY + 10.5);
      doc.text(':', rightColX + 30, boxY + 10.5);
      doc.text(`${leaveStats.used} Hari (Realtime)`, rightColX + 33, boxY + 10.5);

      doc.setFont('helvetica', 'bold');
      doc.setTextColor(4, 120, 87);
      doc.text('SISA CUTI', rightColX + 54, boxY + 7.2);
      doc.text(':', rightColX + 67, boxY + 7.2);
      doc.setFontSize(7.5);
      doc.text(`${leaveStats.remaining} Hari`, rightColX + 70, boxY + 7.2);

      doc.setFont('helvetica', 'italic');
      doc.setFontSize(5.5);
      doc.setTextColor(100, 116, 139);
      doc.text('*Update sinkron PostgreSQL', rightColX + 54, boxY + 10.5);

      // 2. TABEL PRESENSI & LEMBUR (2 TINGKAT)
      const header = [
        [
          { content: 'NO', rowSpan: 2, styles: { valign: 'middle', halign: 'center' } },
          { content: 'TANGGAL', rowSpan: 2, styles: { valign: 'middle', halign: 'center' } },
          { content: 'ABSEN', colSpan: 3, styles: { halign: 'center' } },
          { content: 'LEMBUR', colSpan: 2, styles: { halign: 'center' } },
          { content: 'REALISASI\nJAM LEMBUR', rowSpan: 2, styles: { valign: 'middle', halign: 'center' } },
          { content: 'URAIAN PEKERJAAN', rowSpan: 2, styles: { valign: 'middle', halign: 'left' } },
          { content: isSpecialTarget ? 'PENGESAHAN\n(PIMPINAN)' : 'MEMERINTAHKAN\n(KAUR)', rowSpan: 2, styles: { valign: 'middle', halign: 'center' } },
          { content: 'KET.', rowSpan: 2, styles: { valign: 'middle', halign: 'center' } },
        ],
        [
          { content: 'MASUK', styles: { halign: 'center' } },
          { content: 'PULANG', styles: { halign: 'center' } },
          { content: 'TELAT\n(MNT)', styles: { halign: 'center', textColor: [180, 83, 9], fillColor: [255, 248, 238] } },
          { content: 'MULAI', styles: { halign: 'center' } },
          { content: 'SELESAI', styles: { halign: 'center' } },
        ],
      ];

      const body: any[] = monthlyRows.map((r) => {
        const isOff = r.absenMasuk === 'OFF';
        const isLate = r.telatMnt !== '-';
        const hasOt = r.realisasiJamLembur !== '-';

        return [
          { content: r.no, styles: { halign: 'center', textColor: [100, 116, 139] } },
          { content: r.tanggal, styles: { halign: 'center', fontStyle: 'bold' } },
          { content: r.absenMasuk, styles: { halign: 'center', textColor: isOff ? [148, 163, 184] : [15, 23, 42], fontStyle: isOff ? 'normal' : 'bold' } },
          { content: r.absenPulang, styles: { halign: 'center', textColor: isOff ? [148, 163, 184] : [15, 23, 42], fontStyle: isOff ? 'normal' : 'bold' } },
          { content: r.telatMnt, styles: { halign: 'center', textColor: isLate ? [180, 83, 9] : [148, 163, 184], fontStyle: isLate ? 'bold' : 'normal', fillColor: isLate ? [255, 251, 235] : undefined } },
          { content: r.lemburMulai, styles: { halign: 'center' } },
          { content: r.lemburSelesai, styles: { halign: 'center' } },
          { content: r.realisasiJamLembur, styles: { halign: 'center', textColor: hasOt ? [29, 78, 216] : [148, 163, 184], fontStyle: hasOt ? 'bold' : 'normal' } },
          { content: r.uraianPekerjaan, styles: { halign: 'left' } },
          { content: r.memerintahkanKaur, styles: { halign: 'center' } },
          {
            content: r.ket,
            styles: {
              halign: 'center',
              fontStyle: 'bold',
              textColor:
                r.ket === 'HADIR'
                  ? [4, 120, 87]
                  : r.ket === 'TELAT'
                  ? [180, 83, 9]
                  : r.ket === 'LEMBUR'
                  ? [29, 78, 216]
                  : r.ket === 'OFF'
                  ? [148, 163, 184]
                  : [190, 18, 60],
            },
          },
        ];
      });

      // Baris Total / Rekapan
      body.push([
        { content: 'TOTAL / REKAP', colSpan: 2, styles: { halign: 'center', fontStyle: 'bold', fillColor: [233, 238, 245] } },
        { content: `${stats.totalHadir} Hari\n(${stats.totalJamKerjaBersih} Jam)`, styles: { halign: 'center', fontStyle: 'bold', textColor: [4, 120, 87] } },
        { content: `${stats.totalOff} OFF`, styles: { halign: 'center', textColor: [71, 85, 105] } },
        { content: stats.totalTelatMnt > 0 ? `${stats.totalTelatMnt}m` : '-', styles: { halign: 'center', fontStyle: 'bold', textColor: [180, 83, 9], fillColor: [255, 248, 238] } },
        { content: '-', styles: { halign: 'center' } },
        { content: '-', styles: { halign: 'center' } },
        { content: stats.totalJamLembur > 0 ? `${stats.totalJamLembur} Jam` : '-', styles: { halign: 'center', fontStyle: 'bold', textColor: [29, 78, 216] } },
        { content: `Cuti: ${stats.totalCuti} | Sakit: ${stats.totalSakit} | Izin: ${stats.totalIzin}`, styles: { halign: 'left' } },
        { content: '-', styles: { halign: 'center' } },
        { content: stats.totalAlpa > 0 ? `${stats.totalAlpa} Alpa` : 'Nihil', styles: { halign: 'center', fontStyle: 'bold', textColor: stats.totalAlpa > 0 ? [190, 18, 60] : [71, 85, 105] } },
      ]);

      autoTable(doc, {
        startY: 39.5,
        tableWidth: contentWidth,
        margin: { left: marginX, right: marginX },
        head: header,
        body: body,
        theme: 'grid',
        styles: {
          fontSize: 6.2,
          cellPadding: 0.32,
          lineColor: [180, 190, 205],
          lineWidth: 0.12,
          overflow: 'ellipsize',
        },
        headStyles: {
          fillColor: [233, 238, 245],
          textColor: [30, 41, 59],
          fontStyle: 'bold',
          fontSize: 6.2,
        },
        columnStyles: {
          0: { cellWidth: 9, halign: 'center' },   // NO
          1: { cellWidth: 19, halign: 'center' },  // TANGGAL
          2: { cellWidth: 14, halign: 'center' },  // MASUK
          3: { cellWidth: 14, halign: 'center' },  // PULANG
          4: { cellWidth: 14, halign: 'center' },  // TELAT
          5: { cellWidth: 13, halign: 'center' },  // MULAI
          6: { cellWidth: 13, halign: 'center' },  // SELESAI
          7: { cellWidth: 21, halign: 'center' },  // REALISASI
          8: { cellWidth: 88, halign: 'left' },    // URAIAN
          9: { cellWidth: 46, halign: 'center' },  // KAUR
          10: { cellWidth: 30, halign: 'center' }, // KET
        },
      });

      const finalY = (doc as any).lastAutoTable.finalY;

      // 3. KOTAK REKAPAN RINGKAS (8 BLOK INDIKATOR TERPISAH)
      const boxYMetrics = finalY + 2;
      const boxWidth = contentWidth / 8;
      const boxHeight = 7.2;
      const metrics = [
        { label: 'TOTAL HADIR', val: `${stats.totalHadir} Hari (${stats.totalJamKerjaBersih} Jam)`, color: [4, 120, 87] },
        { label: 'KETERLAMBATAN', val: `${stats.totalTelatMnt}m (${stats.totalTelatKali}x)`, color: [180, 83, 9] },
        { label: 'JAM LEMBUR', val: `${stats.totalJamLembur} Jam`, color: [29, 78, 216] },
        { label: 'LIBUR / OFF', val: `${stats.totalOff} Hari`, color: [71, 85, 105] },
        { label: 'CUTI', val: `${stats.totalCuti} Hari`, color: [126, 34, 206] },
        { label: 'SAKIT', val: `${stats.totalSakit} Hari`, color: [219, 39, 119] },
        { label: 'IZIN', val: `${stats.totalIzin} Hari`, color: [79, 70, 229] },
        { label: 'MANGKIR', val: `${stats.totalAlpa} Hari`, color: [190, 18, 60] },
      ];

      metrics.forEach((m, idx) => {
        const bx = marginX + idx * boxWidth;
        doc.setDrawColor(200, 210, 225);
        doc.setFillColor(248, 250, 252);
        doc.rect(bx, boxYMetrics, boxWidth - 0.8, boxHeight, 'FD');

        doc.setFontSize(4.8);
        doc.setFont('helvetica', 'bold');
        doc.setTextColor(71, 85, 105);
        doc.text(m.label, bx + (boxWidth - 0.8) / 2, boxYMetrics + 2.5, { align: 'center' });

        doc.setFontSize(6.8);
        doc.setTextColor(m.color[0], m.color[1], m.color[2]);
        doc.text(m.val, bx + (boxWidth - 0.8) / 2, boxYMetrics + 5.8, { align: 'center' });
      });

      // 4. PENGESAHAN & TANDA TANGAN (Khusus 3 Petugas Lapangan Khusus Pimpinan 2 Kolom, Reguler 3 Kolom)
      const sigY = boxYMetrics + boxHeight + 2.8;
      doc.setFontSize(6.5);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(100, 116, 139);
      doc.text(`Pangkep, ${new Date().toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })}`, pageWidth - marginX - 1, sigY, { align: 'right' });

      const titlesY = sigY + 3.2;
      doc.setFontSize(7.5);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(30, 41, 59);

      if (isSpecialTarget) {
        // 2 Kolom Paraf Khusus 3 Petugas Lapangan Khusus Pimpinan (Karyawan & Pimpinan)
        const sigColWidth = contentWidth / 2;
        doc.text('Karyawan Yang Bersangkutan,', marginX + sigColWidth * 0.5, titlesY, { align: 'center' });
        doc.text('Mengetahui / Menyetujui,', marginX + sigColWidth * 1.5, titlesY, { align: 'center' });

        const nameY = titlesY + 14;
        doc.text(`( ${user.fullName} )`, marginX + sigColWidth * 0.5, nameY, { align: 'center' });
        doc.text('( Alam AS simpuang ago, S.Sos / Reski Faisal )', marginX + sigColWidth * 1.5, nameY, { align: 'center' });

        const subY = nameY + 3.2;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(6.5);
        doc.setTextColor(100, 116, 139);
        doc.text(`NIP. ${user.nip}`, marginX + sigColWidth * 0.5, subY, { align: 'center' });
        doc.text('Direktur Utama / Pimpinan PT. FRP', marginX + sigColWidth * 1.5, subY, { align: 'center' });
      } else {
        // 3 Kolom Paraf Reguler
        const sigColWidth = contentWidth / 3;
        doc.text('Karyawan Yang Bersangkutan,', marginX + sigColWidth * 0.5, titlesY, { align: 'center' });
        doc.text('Memerintahkan (KAUR),', marginX + sigColWidth * 1.5, titlesY, { align: 'center' });
        doc.text('Mengetahui / Menyetujui,', marginX + sigColWidth * 2.5, titlesY, { align: 'center' });

        const nameY = titlesY + 14;
        doc.text(`( ${user.fullName} )`, marginX + sigColWidth * 0.5, nameY, { align: 'center' });
        doc.text(`( ${employeeKaur || '........................................'} )`, marginX + sigColWidth * 1.5, nameY, { align: 'center' });
        doc.text('( Alam AS simpuang ago, S.Sos / Reski Faisal )', marginX + sigColWidth * 2.5, nameY, { align: 'center' });

        const subY = nameY + 3.2;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(6.5);
        doc.setTextColor(100, 116, 139);
        doc.text(`NIP. ${user.nip}`, marginX + sigColWidth * 0.5, subY, { align: 'center' });
        doc.text('Pengawas Lapangan / KAUR', marginX + sigColWidth * 1.5, subY, { align: 'center' });
        doc.text('Direktur Utama / Pimpinan PT. FRP', marginX + sigColWidth * 2.5, subY, { align: 'center' });
      }

      const cleanName = user.fullName.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9_]/g, '');
      const cleanNip = user.nip.replace(/[^a-zA-Z0-9]/g, '_');
      const filename = `Laporan_Presensi_Lembur_${cleanNip}_${cleanName}_${selectedMonth}.pdf`;
      doc.save(filename);
      toast.success(`Laporan PDF (1 Halaman Penuh Presisi) berhasil diunduh: ${filename}`);
    } catch (error) {
      console.error('Gagal generate PDF:', error);
      toast.error('Gagal membuat PDF otomatis.');
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  // Cetak Dokumen Resmi / PDF
  const handlePrintPdf = () => {
    window.print();
  };

  if (!user) return null;

  return (
    <>
      <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="max-w-[95vw] lg:max-w-6xl max-h-[94vh] overflow-y-auto p-0 rounded-2xl border-border bg-card shadow-2xl">
          {/* Header Action Bar */}
          <div className="p-4 sm:p-5 border-b border-border bg-muted/30 sticky top-0 z-20 backdrop-blur-md flex flex-wrap items-center justify-between gap-3 no-print">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center font-bold text-sm border border-emerald-500/20 shrink-0">
                <FileSpreadsheet className="w-5 h-5" />
              </div>
              <div>
                <DialogTitle className="text-base font-bold text-foreground flex items-center gap-2">
                  Lembar Rekap Presensi &amp; Lembur Karyawan
                  <Badge variant="outline" className="text-[10px] font-mono text-emerald-600 border-emerald-500/30 bg-emerald-500/5">
                    Format Resmi
                  </Badge>
                </DialogTitle>
                <p className="text-xs text-muted-foreground">
                  {user.fullName} ({user.nip}) • {employeeSeksi || user.divisionName || 'Operasional'}
                </p>
              </div>
            </div>

            {/* Tombol Aksi Download & Cetak */}
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setIsEditingMeta(!isEditingMeta)}
                className={`h-8 px-3 text-xs rounded-xl gap-1.5 border-border ${
                  isEditingMeta ? 'bg-amber-500/10 text-amber-600 border-amber-500/40' : 'hover:bg-muted'
                }`}
                title="Sesuaikan Seksi, Unit, Departemen, Pola Shift & KAUR"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>{isEditingMeta ? 'Tutup Edit Info' : 'Sesuaikan Info'}</span>
              </Button>

              <Button
                size="sm"
                variant="outline"
                onClick={() => setRefreshTrigger((k) => k + 1)}
                disabled={isLoadingData}
                className="h-8 px-2.5 text-xs rounded-xl gap-1.5 border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 font-medium shadow-xs"
                title="Muat ulang sinkronisasi data presensi realtime dari database"
              >
                <RotateCw className={`w-3.5 h-3.5 ${isLoadingData ? 'animate-spin text-primary' : 'text-slate-600 dark:text-slate-300'}`} />
                <span className="hidden sm:inline">Muat Ulang</span>
              </Button>

              <Button
                size="sm"
                variant="outline"
                onClick={() => setIsLeaveCorrectionOpen(true)}
                className="h-8 px-3 text-xs rounded-xl gap-1.5 border-emerald-500/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/10 font-medium shadow-xs"
                title="Koreksi kuota dan saldo cuti terpakai karyawan"
              >
                <CalendarCheck className="w-3.5 h-3.5 text-emerald-600" />
                <span>Koreksi Cuti</span>
              </Button>

              <Button
                size="sm"
                variant="outline"
                onClick={handleDownloadPdf}
                disabled={isGeneratingPdf}
                className="h-8 px-3 text-xs rounded-xl gap-1.5 border-rose-500/40 text-rose-700 dark:text-rose-300 hover:bg-rose-500/10 font-medium shadow-xs"
                title="Unduh langsung dokumen PDF (.pdf) resmi ke perangkat"
              >
                {isGeneratingPdf ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-600" />
                ) : (
                  <FileText className="w-3.5 h-3.5 text-rose-600" />
                )}
                <span>{isGeneratingPdf ? 'Membuat PDF...' : 'Unduh PDF (.pdf)'}</span>
              </Button>

              <Button
                size="sm"
                variant="outline"
                onClick={handleExportExcel}
                className="h-8 px-3 text-xs rounded-xl gap-1.5 border-emerald-500/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/10 font-medium shadow-xs"
                title="Unduh format spreadsheet Excel (.xlsx) persis seperti template"
              >
                <Download className="w-3.5 h-3.5 text-emerald-600" /> Unduh Excel (.xlsx)
              </Button>

              <Button
                size="sm"
                variant="ghost"
                onClick={handlePrintPdf}
                className="h-8 px-2.5 text-xs rounded-xl gap-1.5 text-muted-foreground hover:text-foreground hover:bg-muted font-medium"
                title="Cetak langsung ke mesin printer fisik / dialog cetak"
              >
                <Printer className="w-3.5 h-3.5" /> Cetak
              </Button>
            </div>
          </div>

             
          {/* BAR NAVIGASI & PENCARIAN KARYAWAN */}
          <div className="px-5 py-2.5 border-b border-border/70 bg-slate-50/90 dark:bg-slate-900/70 flex flex-wrap items-center justify-between gap-3 no-print">
            {/* Sisi Kiri: Tombol Prev, Indikator Posisi, dan Tombol Next */}
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={handlePrevEmployee}
                disabled={currentEmployeeIndex <= 0}
                className="h-8 px-3 text-xs rounded-xl gap-1.5 font-semibold hover:bg-primary/10 border-border shadow-2xs disabled:opacity-40"
                title="Lihat Karyawan Sebelumnya (Shortcut Keyboard: Panah Kiri)"
              >
                <ChevronLeft className="w-4 h-4 text-primary" />
                <span>Prev</span>
              </Button>

              <div className="px-3 py-1 rounded-xl bg-background border border-border text-xs font-mono font-medium text-foreground flex items-center gap-1.5 shadow-2xs">
                <Users className="w-3.5 h-3.5 text-primary" />
                <span className="font-bold text-primary">{currentEmployeeIndex >= 0 ? currentEmployeeIndex + 1 : '-'}</span>
                <span className="text-muted-foreground">/</span>
                <span>{sortedEmployees.length}</span>
              </div>

              <Button
                size="sm"
                variant="outline"
                onClick={handleNextEmployee}
                disabled={currentEmployeeIndex < 0 || currentEmployeeIndex >= sortedEmployees.length - 1}
                className="h-8 px-3 text-xs rounded-xl gap-1.5 font-semibold hover:bg-primary/10 border-border shadow-2xs disabled:opacity-40"
                title="Lihat Karyawan Selanjutnya (Shortcut Keyboard: Panah Kanan)"
              >
                <span>Next</span>
                <ChevronRight className="w-4 h-4 text-primary" />
              </Button>
            </div>

            {/* Sisi Kanan: Input Pencarian Realtime & Pilihan Dropdown Langsung */}
            <div className="flex flex-1 items-center justify-end gap-2.5 min-w-[280px]">
              {/* Input Pencarian dengan Popover Hasil */}
              <div className="relative flex-1 max-w-xs sm:max-w-sm">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
                <Input
                  type="text"
                  placeholder="Cari nama atau NIP... (mis: Rudini, FR07045)"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setIsSearchFocused(true);
                  }}
                  onFocus={() => setIsSearchFocused(true)}
                  onBlur={() => setTimeout(() => setIsSearchFocused(false), 250)}
                  className="h-8 pl-8 pr-7 text-xs rounded-xl bg-background border-border shadow-2xs"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setIsSearchFocused(false);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground p-0.5 rounded"
                    title="Hapus kata kunci"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}

                {/* Popover Hasil Pencarian */}
                {isSearchFocused && filteredEmployees.length > 0 && (
                  <div className="absolute z-50 left-0 right-0 top-full mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-border bg-popover shadow-xl py-1 backdrop-blur-md">
                    <div className="px-3 py-1 text-[10px] font-semibold text-muted-foreground uppercase tracking-wider border-b border-border/50">
                      Ditemukan {filteredEmployees.length} Karyawan
                    </div>
                    {filteredEmployees.map((emp) => {
                      const isSelected =
                        (emp.id && user?.id && emp.id === user.id) ||
                        (emp.nip && user?.nip && emp.nip.toLowerCase() === user.nip.toLowerCase());
                      return (
                        <button
                          key={emp.id || emp.nip}
                          type="button"
                          onMouseDown={() => {
                            handleSelectEmployee(emp);
                            setSearchQuery('');
                            setIsSearchFocused(false);
                          }}
                          className={`w-full px-3 py-2 text-left text-xs flex items-center justify-between hover:bg-muted/80 transition-colors border-b border-border/30 last:border-0 ${
                            isSelected ? 'bg-primary/10 font-bold text-primary' : 'text-foreground'
                          }`}
                        >
                          <div className="truncate mr-2">
                            <div className="font-semibold truncate">{emp.fullName || emp.name}</div>
                            <div className="text-[11px] text-muted-foreground font-mono">{emp.nip}</div>
                          </div>
                          <Badge variant="outline" className="text-[10px] shrink-0 font-normal">
                            {emp.operationalGroup || emp.divisionName || 'Operasional'}
                          </Badge>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Dropdown Pemilih Cepat Karyawan */}
              <select
                value={user?.id || user?.nip || ''}
                onChange={(e) => {
                  const found = sortedEmployees.find(
                    (emp) => emp.id === e.target.value || emp.nip === e.target.value
                  );
                  if (found) handleSelectEmployee(found);
                }}
                className="h-8 px-2.5 text-xs rounded-xl border border-border bg-background text-foreground font-medium focus:ring-1 focus:ring-primary truncate max-w-[180px] sm:max-w-[220px] shadow-2xs"
                title="Pilih langsung dari daftar seluruh karyawan"
              >
                {sortedEmployees.map((emp, idx) => (
                  <option key={emp.id || emp.nip} value={emp.id || emp.nip}>
                    {idx + 1}. {emp.fullName || emp.name} ({emp.nip})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* PERIODE SWITCHER BAR (Bulan Berjalan vs Bulan Lalu) */}
          <div className="px-5 py-3 border-b border-border/60 bg-muted/10 flex flex-wrap items-center justify-between gap-3 no-print">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-muted-foreground mr-1">Pilih Periode:</span>
              
              {/* Tombol Cepat: Bulan Berjalan */}
              <Button
                size="sm"
                variant={selectedMonth === currentMonthStr ? 'default' : 'outline'}
                onClick={() => setSelectedMonth(currentMonthStr)}
                className="h-7 px-3 text-xs rounded-lg gap-1.5 font-medium"
              >
                <Calendar className="w-3.5 h-3.5" />
                <span>Bulan Berjalan ({currentMonthLabel})</span>
              </Button>

              {/* Tombol Cepat: Bulan Lalu */}
              <Button
                size="sm"
                variant={selectedMonth === prevMonthStr ? 'default' : 'outline'}
                onClick={() => setSelectedMonth(prevMonthStr)}
                className="h-7 px-3 text-xs rounded-lg gap-1.5 font-medium"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Bulan Lalu ({prevMonthLabel})</span>
              </Button>
            </div>

            {/* Input Pemilih Bulan Kustom */}
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">Pilih Bulan Lain:</span>
              <input
                type="month"
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(e.target.value)}
                className="h-7 px-2.5 text-xs rounded-lg border border-border bg-background text-foreground font-mono focus:outline-hidden focus:ring-1 focus:ring-primary"
              />
            </div>
          </div>

          {/* FORM EDIT METADATA (Bila User Membuka Mode Edit) */}
          {isEditingMeta && (
            <div className="p-4 bg-amber-500/5 border-b border-amber-500/20 text-xs space-y-3 no-print">
              <div className="flex items-center justify-between">
                <span className="font-bold text-amber-700 dark:text-amber-400 flex items-center gap-1.5">
                  <Edit3 className="w-3.5 h-3.5" /> Sesuaikan Metadata Lembar Presensi &amp; Lembur:
                </span>
                <span className="text-[11px] text-muted-foreground">
                  Perubahan langsung tampil pada preview tabel, cetak PDF, dan file Excel.
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                <div>
                  <label className="text-[11px] text-muted-foreground font-semibold">SEKSI</label>
                  <Input
                    value={employeeSeksi}
                    onChange={(e) => setEmployeeSeksi(e.target.value)}
                    className="h-7 text-xs mt-1"
                    placeholder="Sec. of Shipment Management 2"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground font-semibold">UNIT</label>
                  <Input
                    value={employeeUnit}
                    onChange={(e) => setEmployeeUnit(e.target.value)}
                    className="h-7 text-xs mt-1"
                    placeholder="Unit of Outbond Inventory I & IV"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground font-semibold">DEPARTEMEN</label>
                  <Input
                    value={employeeDept}
                    onChange={(e) => setEmployeeDept(e.target.value)}
                    className="h-7 text-xs mt-1"
                    placeholder="kantor pusat semen tonasa"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground font-semibold">POLA SHIFT</label>
                  <Input
                    value={employeeShiftPattern}
                    onChange={(e) => setEmployeeShiftPattern(e.target.value)}
                    className="h-7 text-xs mt-1"
                    placeholder="SIFT NORMAL ( 2/1/3)"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground font-semibold">MEMERINTAHKAN (KAUR)</label>
                  <Input
                    value={employeeKaur}
                    onChange={(e) => setEmployeeKaur(e.target.value)}
                    className="h-7 text-xs mt-1"
                    placeholder="Kaur Sec. of Shipment Management"
                  />
                </div>
              </div>
            </div>
          )}

          {/* DOKUMEN CONTAINER (FORMAT PERSIS SEPERTI LAMPIRAN - DIOPTIMALKAN PAS 1 HALAMAN TUNGGAL) */}
          <div id="printable-timesheet-report" className="p-3 sm:p-5 space-y-2.5 max-w-[1240px] mx-auto bg-card text-foreground">
            {/* ═══ KOP SURAT RESMI PT. FAWWAZ RESKI PERWIRA & LOGO ═══ */}
            <div className="flex items-center justify-between border-b-2 border-slate-800 dark:border-slate-300 pb-2.5 mb-2.5 gap-4">
              <div className="flex items-center gap-3.5">
                <img
                  src={appSettings?.companyLogo || defaultLogo}
                  alt="Logo PT. FRP"
                  className="w-14 h-14 object-contain shrink-0"
                />
                <div>
                  <h1 className="text-base sm:text-lg font-extrabold uppercase tracking-wider text-slate-900 dark:text-white leading-tight">
                    PT. FAWWAZ RESKI PERWIRA
                  </h1>
                  <p className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 uppercase tracking-wide">
                    PENGELOLAAN FASILITAS OPERASIONAL &amp; SUMBER DAYA KARYAWAN
                  </p>
                  <p className="text-[10px] text-muted-foreground leading-tight">
                    Bontoa, Minasatene, Pangkajene and Islands Regency, South Sulawesi • Web: fawwazreskiperwira.com
                  </p>
                </div>
              </div>

              <div className="text-right shrink-0">
                <div className="inline-block border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 rounded-lg px-3 py-1.5 shadow-2xs">
                  <p className="text-[9.5px] font-bold text-muted-foreground uppercase tracking-wider">
                    DOKUMEN RESMI LAMPIRAN 2
                  </p>
                  <p className="text-xs font-black text-slate-900 dark:text-white uppercase">
                    LEMBAR REKAPITULASI
                  </p>
                  <p className="text-[10px] font-bold text-primary font-mono">
                    Periode: {monthLabel.toUpperCase()}
                  </p>
                </div>
              </div>
            </div>

            {/* KOTAK HEADER KARYAWAN & INFORMASI CUTI REALTIME */}
            <div className="border border-slate-300 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-900/40 rounded-sm p-2.5 text-[11px] font-sans leading-tight">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-y-2 gap-x-6">
                {/* Kolom 1: Identitas Karyawan */}
                <div className="space-y-1">
                  <div className="flex items-baseline">
                    <span className="w-24 font-bold text-slate-800 dark:text-slate-200">NAMA</span>
                    <span className="mr-2 font-bold">:</span>
                    <span className="font-bold text-slate-900 dark:text-white uppercase tracking-wide">
                      {user.fullName}
                    </span>
                  </div>
                  <div className="flex items-baseline">
                    <span className="w-24 font-bold text-slate-800 dark:text-slate-200">NO.ID</span>
                    <span className="mr-2 font-bold">:</span>
                    <span className="font-bold text-slate-900 dark:text-white font-mono">
                      {user.nip}
                    </span>
                  </div>
                  <div className="flex items-baseline">
                    <span className="w-24 font-bold text-slate-800 dark:text-slate-200">POLA SHIFT</span>
                    <span className="mr-2 font-bold">:</span>
                    <span className="font-medium text-slate-800 dark:text-slate-300">
                      {employeeShiftPattern || 'SIFT NORMAL ( 2/1/3)'}
                    </span>
                  </div>
                </div>

                {/* Kolom 2: Penugasan Unit / Departemen */}
                <div className="space-y-1">
                  <div className="flex items-baseline">
                    <span className="w-24 font-bold text-slate-800 dark:text-slate-200">SEKSI</span>
                    <span className="mr-2 font-bold">:</span>
                    <span className="font-medium text-slate-800 dark:text-slate-300">
                      {employeeSeksi || '-'}
                    </span>
                  </div>
                  <div className="flex items-baseline">
                    <span className="w-24 font-bold text-slate-800 dark:text-slate-200">UNIT</span>
                    <span className="mr-2 font-bold">:</span>
                    <span className="font-medium text-slate-800 dark:text-slate-300">
                      {employeeUnit || '-'}
                    </span>
                  </div>
                  <div className="flex items-baseline">
                    <span className="w-24 font-bold text-slate-800 dark:text-slate-200">DEPARTEMEN</span>
                    <span className="mr-2 font-bold">:</span>
                    <span className="font-medium text-slate-800 dark:text-slate-300">
                      {employeeDept || 'kantor pusat semen tonasa'}
                    </span>
                  </div>
                </div>

                {/* Kolom 3: Status Cuti Realtime Karyawan */}
                <div className="space-y-1 bg-emerald-500/10 dark:bg-emerald-950/20 p-2 rounded-md border border-emerald-500/30">
                  <div className="flex items-center justify-between pb-1 border-b border-emerald-500/20 text-[10.5px]">
                    <span className="font-bold text-emerald-950 dark:text-emerald-200">
                      STATUS CUTI REALTIME
                    </span>
                    <button
                      type="button"
                      onClick={() => setIsLeaveCorrectionOpen(true)}
                      className="inline-flex items-center gap-1 text-[9px] font-medium text-emerald-700 dark:text-emerald-300 hover:text-emerald-900 dark:hover:text-white bg-white/70 dark:bg-black/40 px-1.5 py-0.5 rounded border border-emerald-500/30 hover:border-emerald-500 transition-all cursor-pointer shadow-2xs"
                      title="Klik untuk Koreksi Saldo & Hak Cuti Karyawan"
                    >
                      <Edit3 className="w-2.5 h-2.5" />
                      <span>Koreksi</span>
                    </button>
                  </div>
                  <div className="flex items-baseline justify-between text-[10.5px]">
                    <span className="text-slate-700 dark:text-slate-300">Total Hak Cuti:</span>
                    <span className="font-bold font-mono text-slate-900 dark:text-white">{leaveStats.quota} Hari</span>
                  </div>
                  <div className="flex items-baseline justify-between text-[10.5px]">
                    <span className="text-amber-700 dark:text-amber-400 font-medium">Cuti Terpakai:</span>
                    <span className="font-bold font-mono text-amber-700 dark:text-amber-400">{leaveStats.used} Hari</span>
                  </div>
                  <div className="flex items-baseline justify-between text-[11px] pt-0.5 border-t border-emerald-500/20">
                    <span className="font-bold text-emerald-800 dark:text-emerald-300">Sisa Cuti:</span>
                    <span className="font-extrabold font-mono text-emerald-700 dark:text-emerald-300 text-xs">{leaveStats.remaining} Hari</span>
                  </div>
                </div>
              </div>
            </div>

            {/* TABEL DOKUMEN REKAPITULASI (PERSIS SEPERTI LAMPIRAN) */}
            <div className="overflow-x-auto border border-slate-300 dark:border-slate-700 rounded-sm">
              <table className="w-full border-collapse text-center text-[10px] font-sans">
                <thead>
                  {/* Baris Header 1 */}
                  <tr className="bg-[#E9EEF5] dark:bg-slate-800 text-slate-800 dark:text-slate-100 font-bold border-b border-slate-300 dark:border-slate-700 leading-tight">
                    <th rowSpan={2} className="border border-slate-300 dark:border-slate-700 px-1 py-1 w-8">
                      NO
                    </th>
                    <th rowSpan={2} className="border border-slate-300 dark:border-slate-700 px-2 py-1 w-20">
                      TANGGAL
                    </th>
                    <th colSpan={3} className="border border-slate-300 dark:border-slate-700 px-1 py-0.5">
                      ABSEN
                    </th>
                    <th colSpan={2} className="border border-slate-300 dark:border-slate-700 px-1 py-0.5">
                      LEMBUR
                    </th>
                    <th rowSpan={2} className="border border-slate-300 dark:border-slate-700 px-1 py-1 w-20 leading-tight">
                      REALISASI<br />JAM LEMBUR
                    </th>
                    <th rowSpan={2} className="border border-slate-300 dark:border-slate-700 px-2 py-1 min-w-[160px]">
                      URAIAN PEKERJAAN
                    </th>
                    <th rowSpan={2} className="border border-slate-300 dark:border-slate-700 px-2 py-1 w-28 leading-tight">
                      {isSpecialTarget ? <>PENGESAHAN<br />(PIMPINAN)</> : <>MEMERINTAHKAN<br />(KAUR)</>}
                    </th>
                    <th rowSpan={2} className="border border-slate-300 dark:border-slate-700 px-1 py-1 w-14">
                      KET.
                    </th>
                  </tr>

                  {/* Baris Header 2 (Sub-Kolom) */}
                  <tr className="bg-[#E9EEF5] dark:bg-slate-800 text-slate-800 dark:text-slate-100 font-bold border-b border-slate-300 dark:border-slate-700 leading-tight">
                    <th className="border border-slate-300 dark:border-slate-700 px-1 py-0.5 w-14">
                      MASUK
                    </th>
                    <th className="border border-slate-300 dark:border-slate-700 px-1 py-0.5 w-14">
                      PULANG
                    </th>
                    <th className="border border-slate-300 dark:border-slate-700 px-1 py-0.5 w-14 text-[#b45309] dark:text-amber-400 bg-[#FFF7ED] dark:bg-amber-950/30">
                      TELAT<br />(MNT)
                    </th>
                    <th className="border border-slate-300 dark:border-slate-700 px-1 py-0.5 w-14">
                      MULAI
                    </th>
                    <th className="border border-slate-300 dark:border-slate-700 px-1 py-0.5 w-14">
                      SELESAI
                    </th>
                  </tr>
                </thead>

                <tbody>
                  {monthlyRows.map((r) => {
                    const isOff = r.absenMasuk === 'OFF';
                    const hasLate = r.telatMnt !== '-';
                    const hasOt = r.realisasiJamLembur !== '-';

                    return (
                      <tr
                        key={r.no}
                        onClick={() => handleOpenRowEdit(r)}
                        title="Klik untuk koreksi presensi tanggal ini (Hadir / Telat / Cuti / Sakit / Libur OFF)"
                        className={`border-b border-slate-200 dark:border-slate-800 transition-colors cursor-pointer group ${
                          r.isToday
                            ? 'bg-emerald-500/5 font-semibold hover:bg-emerald-500/15'
                            : isOff
                            ? 'bg-slate-50/50 dark:bg-slate-900/30 hover:bg-slate-100/80 dark:hover:bg-slate-800/60'
                            : 'hover:bg-primary/5 dark:hover:bg-primary/10'
                        }`}
                      >
                        {/* NO */}
                        <td className="border border-slate-300 dark:border-slate-700 py-[2.5px] px-1 text-slate-500 font-mono text-[9.5px]">
                          {r.no}
                        </td>

                        {/* TANGGAL */}
                        <td className="border border-slate-300 dark:border-slate-700 py-[2.5px] px-1 text-slate-700 dark:text-slate-300 font-medium">
                          {r.tanggal}
                        </td>

                        {/* ABSEN MASUK */}
                        <td
                          className={`border border-slate-300 dark:border-slate-700 py-[2.5px] px-1 font-mono ${
                            isOff
                              ? 'text-slate-400 dark:text-slate-500 font-normal'
                              : 'font-semibold text-slate-900 dark:text-slate-100'
                          }`}
                        >
                          {r.absenMasuk}
                        </td>

                        {/* ABSEN PULANG */}
                        <td
                          className={`border border-slate-300 dark:border-slate-700 py-[2.5px] px-1 font-mono ${
                            isOff
                              ? 'text-slate-400 dark:text-slate-500 font-normal'
                              : 'font-semibold text-slate-900 dark:text-slate-100'
                          }`}
                        >
                          {r.absenPulang}
                        </td>

                        {/* TELAT (MNT) */}
                        <td
                          className={`border border-slate-300 dark:border-slate-700 py-[2.5px] px-1 font-mono font-medium ${
                            hasLate
                              ? 'text-amber-700 dark:text-amber-400 font-bold bg-amber-50/60 dark:bg-amber-950/20'
                              : 'text-slate-400 dark:text-slate-500'
                          }`}
                        >
                          {r.telatMnt}
                        </td>

                        {/* LEMBUR MULAI */}
                        <td className="border border-slate-300 dark:border-slate-700 py-[2.5px] px-1 text-slate-700 dark:text-slate-300 font-mono">
                          {r.lemburMulai}
                        </td>

                        {/* LEMBUR SELESAI */}
                        <td className="border border-slate-300 dark:border-slate-700 py-[2.5px] px-1 text-slate-700 dark:text-slate-300 font-mono">
                          {r.lemburSelesai}
                        </td>

                        {/* REALISASI JAM LEMBUR */}
                        <td
                          className={`border border-slate-300 dark:border-slate-700 py-[2.5px] px-1 font-semibold ${
                            hasOt
                              ? 'text-blue-700 dark:text-blue-400 font-bold bg-blue-50/50 dark:bg-blue-950/20'
                              : 'text-slate-400 dark:text-slate-500'
                          }`}
                        >
                          {r.realisasiJamLembur}
                        </td>

                        {/* URAIAN PEKERJAAN */}
                        <td className="border border-slate-300 dark:border-slate-700 py-[2.5px] text-left px-2 text-slate-700 dark:text-slate-300 text-[9.5px] truncate max-w-[200px]" title={r.uraianPekerjaan}>
                          {r.uraianPekerjaan}
                        </td>

                        {/* MEMERINTAHKAN (KAUR) */}
                        <td className="border border-slate-300 dark:border-slate-700 py-[2.5px] px-1 text-slate-700 dark:text-slate-300 text-[9.5px]">
                          {r.memerintahkanKaur}
                        </td>

                        {/* KET. */}
                        <td
                          className={`border border-slate-300 dark:border-slate-700 py-[2.5px] px-1 font-bold text-[9.5px] ${
                            r.ket === 'OFF'
                              ? 'text-slate-400 dark:text-slate-500'
                              : r.ket === 'HADIR'
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : r.ket === 'TELAT'
                              ? 'text-amber-700 dark:text-amber-400'
                              : r.ket === 'LEMBUR'
                              ? 'text-blue-700 dark:text-blue-400'
                              : r.ket === 'ALPA'
                              ? 'text-rose-700 dark:text-rose-400'
                              : 'text-purple-700 dark:text-purple-400'
                          }`}
                        >
                          <div className="flex items-center justify-center gap-1">
                            <span>{r.ket}</span>
                            <Edit3 className="w-2.5 h-2.5 opacity-0 group-hover:opacity-60 text-slate-400 transition-opacity" />
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>

                {/* Baris Total / Rekapan Tabel */}
                <tfoot>
                  <tr className="bg-[#E9EEF5] dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-bold border-t-2 border-slate-400 dark:border-slate-600 text-[10px]">
                    <td colSpan={2} className="border border-slate-300 dark:border-slate-700 py-1 px-2 text-center uppercase tracking-wide">
                      TOTAL / REKAP
                    </td>
                    <td className="border border-slate-300 dark:border-slate-700 py-1 font-mono text-emerald-700 dark:text-emerald-400 font-bold whitespace-nowrap">
                      {stats.totalHadir} Hari ({stats.totalJamKerjaBersih} Jam)
                    </td>
                    <td className="border border-slate-300 dark:border-slate-700 py-1 font-mono text-slate-600 dark:text-slate-300">
                      {stats.totalOff} OFF
                    </td>
                    <td className="border border-slate-300 dark:border-slate-700 py-1 font-mono text-amber-700 dark:text-amber-400 font-bold bg-[#FFF7ED] dark:bg-amber-950/30">
                      {stats.totalTelatMnt > 0 ? `${stats.totalTelatMnt}m` : '-'}
                    </td>
                    <td colSpan={2} className="border border-slate-300 dark:border-slate-700 py-1 text-slate-400">
                      -
                    </td>
                    <td className="border border-slate-300 dark:border-slate-700 py-1 font-mono text-blue-700 dark:text-blue-400 font-bold">
                      {stats.totalJamLembur > 0 ? `${stats.totalJamLembur} Jam` : '-'}
                    </td>
                    <td className="border border-slate-300 dark:border-slate-700 py-1 text-left px-2 text-[9.5px] text-slate-700 dark:text-slate-300 whitespace-nowrap">
                      Cuti: {stats.totalCuti} Hr | Sakit: {stats.totalSakit} Hr | Izin: {stats.totalIzin} Hr
                    </td>
                    <td className="border border-slate-300 dark:border-slate-700 py-1 text-slate-400">
                      -
                    </td>
                    <td className="border border-slate-300 dark:border-slate-700 py-1 font-mono text-rose-700 dark:text-rose-400 font-bold">
                      {stats.totalAlpa > 0 ? `${stats.totalAlpa} Alpa` : 'Nihil'}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>

            {/* KOTAK REKAPAN RINGKAS DI BAWAH TABEL (8 KARTU TERPISAH & DINAMIS) */}
            <div className="p-2 rounded-sm border border-slate-300 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-900/40">
              <div className="grid grid-cols-4 sm:grid-cols-8 gap-1.5 text-center text-xs">
                <div className="p-1 rounded bg-emerald-50/80 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800">
                  <span className="text-[8.5px] uppercase font-bold text-emerald-800 dark:text-emerald-300">Total Hadir</span>
                  <p className="text-xs font-black text-emerald-700 dark:text-emerald-400 leading-tight">
                    {stats.totalHadir} <span className="text-[8.5px] font-normal">Hari</span>
                  </p>
                  <p className="text-[8px] font-bold text-emerald-800 dark:text-emerald-300 mt-0.5 leading-none">
                    ({stats.totalJamKerjaBersih} Jam)
                  </p>
                  <span className="text-[6.5px] text-emerald-700/70 dark:text-emerald-400/70 block mt-0.5 uppercase tracking-tighter">
                    Excl. Istirahat
                  </span>
                </div>

                <div className="p-1 rounded bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800">
                  <span className="text-[8.5px] uppercase font-bold text-amber-800 dark:text-amber-300">Keterlambatan</span>
                  <p className="text-xs font-black text-amber-700 dark:text-amber-400 leading-tight">{stats.totalTelatMnt}m <span className="text-[8.5px] font-normal">({stats.totalTelatKali}x)</span></p>
                </div>

                <div className="p-1 rounded bg-blue-50/80 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800">
                  <span className="text-[8.5px] uppercase font-bold text-blue-800 dark:text-blue-300">Jam Lembur</span>
                  <p className="text-xs font-black text-blue-700 dark:text-blue-400 leading-tight">{stats.totalJamLembur} <span className="text-[8.5px] font-normal">Jam</span></p>
                </div>

                <div className="p-1 rounded bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-700">
                  <span className="text-[8.5px] uppercase font-bold text-slate-700 dark:text-slate-300">Libur / OFF</span>
                  <p className="text-xs font-black text-slate-800 dark:text-slate-200 leading-tight">{stats.totalOff} <span className="text-[8.5px] font-normal">Hari</span></p>
                </div>

                <div className="p-1 rounded bg-purple-50/80 dark:bg-purple-950/30 border border-purple-200 dark:border-purple-800">
                  <span className="text-[8.5px] uppercase font-bold text-purple-800 dark:text-purple-300">Cuti</span>
                  <p className="text-xs font-black text-purple-700 dark:text-purple-400 leading-tight">{stats.totalCuti} <span className="text-[8.5px] font-normal">Hari</span></p>
                </div>

                <div className="p-1 rounded bg-pink-50/80 dark:bg-pink-950/30 border border-pink-200 dark:border-pink-800">
                  <span className="text-[8.5px] uppercase font-bold text-pink-800 dark:text-pink-300">Sakit</span>
                  <p className="text-xs font-black text-pink-700 dark:text-pink-400 leading-tight">{stats.totalSakit} <span className="text-[8.5px] font-normal">Hari</span></p>
                </div>

                <div className="p-1 rounded bg-indigo-50/80 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800">
                  <span className="text-[8.5px] uppercase font-bold text-indigo-800 dark:text-indigo-300">Izin</span>
                  <p className="text-xs font-black text-indigo-700 dark:text-indigo-400 leading-tight">{stats.totalIzin} <span className="text-[8.5px] font-normal">Hari</span></p>
                </div>

                <div className="p-1 rounded bg-rose-50/80 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800">
                  <span className="text-[8.5px] uppercase font-bold text-rose-800 dark:text-rose-300">Mangkir / Alpa</span>
                  <p className="text-xs font-black text-rose-700 dark:text-rose-400 leading-tight">{stats.totalAlpa} <span className="text-[8.5px] font-normal">Hari</span></p>
                </div>
              </div>
            </div>

            {/* PENGESAHAN & TANDA TANGAN (3 KOLOM RESMI - KOMPAK 1 HALAMAN) */}
            <div className="pt-2 border-t border-slate-300 dark:border-slate-700">
              <div className="text-right text-[10px] text-muted-foreground mb-2 font-medium">
                Pangkep, {new Date().toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })}
              </div>

              {isSpecialTarget ? (
                /* Khusus 3 Petugas Lapangan Khusus Pimpinan (Aslam, Samsi, Takdir): 2 Kolom Paraf (Karyawan & Pimpinan Saja, Tanpa KAUR) */
                <div className="grid grid-cols-2 gap-8 text-center text-xs">
                  {/* Kolom 1: Karyawan */}
                  <div className="space-y-8">
                    <p className="font-semibold text-slate-800 dark:text-slate-200 text-[10.5px]">
                      Karyawan Yang Bersangkutan,
                    </p>
                    <div className="space-y-0.5">
                      <p className="font-bold text-slate-900 dark:text-white uppercase tracking-wide text-[11px]">
                        ( {user.fullName} )
                      </p>
                      <p className="text-[9.5px] text-muted-foreground font-mono">
                        NIP. {user.nip}
                      </p>
                    </div>
                  </div>

                  {/* Kolom 2: Pimpinan / Direktur Utama */}
                  <div className="space-y-8">
                    <p className="font-semibold text-slate-800 dark:text-slate-200 text-[10.5px]">
                      Mengetahui / Menyetujui,
                    </p>
                    <div className="space-y-0.5">
                      <p className="font-bold text-slate-900 dark:text-white text-[11px]">
                        ( Alam AS simpuang ago, S.Sos / Reski Faisal )
                      </p>
                      <p className="text-[9.5px] text-muted-foreground">
                        Direktur Utama / Pimpinan PT. FRP
                      </p>
                    </div>
                  </div>
                </div>
              ) : (
                /* Karyawan Reguler: 3 Kolom Paraf (Karyawan, KAUR, Pimpinan) */
                <div className="grid grid-cols-3 gap-4 text-center text-xs">
                  <div className="space-y-8">
                    <p className="font-semibold text-slate-800 dark:text-slate-200 text-[10.5px]">
                      Karyawan Yang Bersangkutan,
                    </p>
                    <div className="space-y-0.5">
                      <p className="font-bold text-slate-900 dark:text-white uppercase tracking-wide text-[11px]">
                        ( {user.fullName} )
                      </p>
                      <p className="text-[9.5px] text-muted-foreground font-mono">
                        NIP. {user.nip}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-8">
                    <p className="font-semibold text-slate-800 dark:text-slate-200 text-[10.5px]">
                      Memerintahkan (KAUR),
                    </p>
                    <div className="space-y-0.5">
                      <p className="font-bold text-slate-900 dark:text-white uppercase tracking-wide text-[11px]">
                        ( {employeeKaur || '................................'} )
                      </p>
                      <p className="text-[9.5px] text-muted-foreground">
                        Pengawas Lapangan / KAUR
                      </p>
                    </div>
                  </div>

                  <div className="space-y-8">
                    <p className="font-semibold text-slate-800 dark:text-slate-200 text-[10.5px]">
                      Mengetahui / Menyetujui,
                    </p>
                    <div className="space-y-0.5">
                      <p className="font-bold text-slate-900 dark:text-white text-[11px]">
                        ( Alam AS simpuang ago, S.Sos / Reski Faisal )
                      </p>
                      <p className="text-[9.5px] text-muted-foreground">
                        Direktur Utama / Pimpinan PT. FRP
                      </p>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Dialog Koreksi Presensi Harian Langsung */}
      <Dialog open={!!editingRow} onOpenChange={(open) => !open && setEditingRow(null)}>
        <DialogContent className="max-w-md p-6 rounded-2xl bg-card border-border shadow-2xl">
          <DialogHeader>
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center text-primary">
                <Edit3 className="w-5 h-5" />
              </div>
              <div>
                <DialogTitle className="text-base font-bold">
                  Koreksi Presensi Tanggal {editingRow?.tanggal}
                </DialogTitle>
                <DialogDescription className="text-xs text-muted-foreground">
                  {user?.fullName || user?.name} ({user?.nip}) &bull; {editingRow?.isWeekend ? 'Akhir Pekan (Sabtu/Minggu)' : 'Hari Kerja'}
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <Label className="text-xs font-semibold text-foreground">Status Presensi</Label>
              <Select value={rowEditStatus} onValueChange={setRowEditStatus}>
                <SelectTrigger className="h-9 text-xs">
                  <SelectValue placeholder="Pilih status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="hadir">Hadir Tepat Waktu</SelectItem>
                  <SelectItem value="terlambat">Hadir Terlambat</SelectItem>
                  <SelectItem value="off">Libur / OFF (Jadwal Libur Resmi)</SelectItem>
                  <SelectItem value="cuti">Cuti Tahunan</SelectItem>
                  <SelectItem value="sakit">Izin Sakit (Surat Dokter)</SelectItem>
                  <SelectItem value="izin">Izin Tidak Masuk Kerja</SelectItem>
                  <SelectItem value="alfa">Mangkir / ALPA</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {(rowEditStatus === 'hadir' || rowEditStatus === 'terlambat') && (
              <div className="grid grid-cols-2 gap-3 p-3 rounded-xl bg-muted/40 border border-border/50">
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">Jam Masuk</Label>
                  <Input
                    type="time"
                    value={rowEditClockIn}
                    onChange={(e) => setRowEditClockIn(e.target.value)}
                    className="h-8 text-xs font-mono"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">Jam Pulang</Label>
                  <Input
                    type="time"
                    value={rowEditClockOut}
                    onChange={(e) => setRowEditClockOut(e.target.value)}
                    className="h-8 text-xs font-mono"
                  />
                </div>
                {rowEditStatus === 'terlambat' && (
                  <div className="col-span-2 space-y-1.5">
                    <Label className="text-xs font-medium text-amber-600 dark:text-amber-400">
                      Menit Keterlambatan
                    </Label>
                    <Input
                      type="number"
                      min="0"
                      value={rowEditLateMinutes}
                      onChange={(e) => setRowEditLateMinutes(Math.max(0, parseInt(e.target.value, 10) || 0))}
                      className="h-8 text-xs font-mono"
                    />
                  </div>
                )}
              </div>
            )}

            <div className="space-y-1.5">
              <Label className="text-xs font-semibold text-foreground">Uraian Tugas / Catatan Koreksi</Label>
              <Input
                value={rowEditNotes}
                onChange={(e) => setRowEditNotes(e.target.value)}
                placeholder="Contoh: Pengawasan Lapangan Khusus Pimpinan / Tugas Lapangan"
                className="h-9 text-xs"
              />
            </div>
          </div>

          <DialogFooter className="flex items-center justify-between gap-2 sm:justify-between pt-2">
            <div>
              {editingRow?.attRecord?.id && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleDeleteRowAttendance}
                  disabled={isSavingRowEdit}
                  className="h-8 text-xs text-rose-600 hover:text-rose-700 hover:bg-rose-50 dark:hover:bg-rose-950/20 gap-1.5"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Hapus Catatan</span>
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setEditingRow(null)}
                disabled={isSavingRowEdit}
                className="h-8 text-xs"
              >
                Batal
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={handleSaveRowEdit}
                disabled={isSavingRowEdit}
                className="h-8 text-xs bg-emerald-600 hover:bg-emerald-700 text-white gap-1.5 font-semibold"
              >
                {isSavingRowEdit ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Save className="w-3.5 h-3.5" />
                )}
                <span>Simpan Koreksi</span>
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Modal Koreksi Saldo Cuti Karyawan */}
      <HrmEmployeeLeaveCorrectionModal
        isOpen={isLeaveCorrectionOpen}
        onClose={() => setIsLeaveCorrectionOpen(false)}
        user={user}
        currentQuota={leaveStats.quota}
        currentUsed={leaveStats.used}
        suggestedAttUsed={stats.totalCuti}
        onSaved={(upd) => {
          setManualLeaveOverride(upd);
        }}
      />

      {/* CSS PRINT MEDIA STYLES (PRESISI 1 LEMBAR CETAK A4 LANDSCAPE) */}
      <style>{`
        @media print {
          @page {
            size: A4 landscape;
            margin: 6mm 8mm;
          }
          html, body {
            height: 100% !important;
            overflow: hidden !important;
            background: #ffffff !important;
          }
          body * {
            visibility: hidden;
          }
          #printable-timesheet-report,
          #printable-timesheet-report * {
            visibility: visible;
          }
          #printable-timesheet-report {
            position: absolute;
            left: 0;
            top: 0;
            width: 100% !important;
            max-width: 100% !important;
            background: #ffffff !important;
            color: #000000 !important;
            padding: 0 !important;
            margin: 0 !important;
            box-shadow: none !important;
            page-break-inside: avoid !important;
            break-inside: avoid !important;
          }
          .no-print {
            display: none !important;
          }
          table {
            border-color: #333333 !important;
            page-break-inside: avoid !important;
            break-inside: avoid !important;
          }
          th, td {
            border-color: #333333 !important;
            color: #000000 !important;
          }
          th {
            background-color: #f1f5f9 !important;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
        }
      `}</style>
    </>
  );
};
