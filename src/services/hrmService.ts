import {
  Role,
  Division,
  Shift,
  OfficeLocation,
  UserProfile,
  AttendanceRecord,
  LeaveRequest,
  AttendanceStatus,
  AppSettings,
  OvertimeSettings,
  OvertimeRecord,
  OvertimeStatus,
  OvertimePaymentStatus,
  PayrollSettings,
  EmployeeSalaryProfile,
  PayrollPeriod,
  PayrollPeriodStatus,
  PayrollSlip,
  PayrollSlipStatus,
  HrmNotification,
  CompanyProfile,
  CompanyDocument,
  CompanyDocumentType,
  EmployeeDocument,
  EmployeeDocumentType,
  PerimeterViolation,
  ShiftSwapRecord,
  SmartSubstituteCandidate,
  EmployeeSchedule,
  DisciplinaryRecord,
  DisciplinaryStatus,
  EmployeeKpiRecord,
  isLeadershipSpecialFieldOfficer,
  isExecutiveMobileSupportOfficer,
  isMacciniBajiOfficer,
  isSimulationAccount,
  isOfficialFrEmployee,
  getEmployeeCategoryGroup,
  FiscalPeriodSettings,
  YearEndClosingRecord,
  HolidayOvertimeMode,
  LeaveCarryOverPolicy,
} from '@/types/hrm';
import { api } from './apiClient';
import { payrollTaxEngine } from './payrollTaxEngine';
import { GenerationResult, DEFAULT_SHIFTS as ROSTER_DEFAULT_SHIFTS } from './rosterSchedulerService';
import {
  KARYAWAN_TETAP_DAILY_RATE,
  STANDARD_BASE_SALARY,
  countWeekdaysInMonth,
  isWeekdayIsoDate,
  matchesAttendanceUser,
  normalizeNipCompact,
} from '@/lib/frpPayrollCalculations';
import { getKaryawanTetapWorkdays } from '@/lib/karyawanTetapWorkdays';
import { notifyUserWithAudioAndVibe } from './soundVibrationService';
import { geofenceService } from './geofenceService';
import { hrmHolidayService } from './hrmHolidayService';
import { calculateAttendanceLateness, resolveEffectiveShift } from '@/lib/hrmShiftResolver';

const STORAGE_KEYS = {
  ROLES: 'hrm_roles',
  DIVISIONS: 'hrm_divisions',
  SHIFTS: 'hrm_shifts',
  OFFICE: 'hrm_office',
  USERS: 'hrm_users',
  ATTENDANCE: 'hrm_attendance',
  LEAVES: 'hrm_leaves',
  CURRENT_USER: 'hrm_current_user',
  APP_SETTINGS: 'hrm_app_settings',
  OVERTIME_SETTINGS: 'hrm_overtime_settings',
  OVERTIME_RECORDS: 'hrm_overtime_records',
  PAYROLL_SETTINGS: 'hrm_payroll_settings',
  PAYROLL_SALARY_PROFILES: 'hrm_payroll_salary_profiles',
  PAYROLL_PERIODS: 'hrm_payroll_periods',
  PAYROLL_SLIPS: 'hrm_payroll_slips',
  NOTIFICATIONS: 'hrm_notifications',
  COMPANY_PROFILE: 'hrm_company_profile',
  COMPANY_DOCUMENTS: 'hrm_company_documents',
  PERIMETER_VIOLATIONS: 'hrm_perimeter_violations',
  EMPLOYEE_SCHEDULES: 'hrm_employee_schedules',
  DISCIPLINARY: 'hrm_disciplinary_records',
  EMPLOYEE_KPI: 'hrm_employee_kpi',
  FISCAL_PERIOD: 'hrm_fiscal_period_settings',
  YEAR_END_CLOSINGS: 'hrm_year_end_closings',
};

const DEFAULT_COMPANY_PROFILE: CompanyProfile = {
  id: 'company-main',
  companyName: 'PT. FAWWAZ RESKI PERWIRA',
  shortName: 'FRP',
  legalType: 'PT',
  businessSector: 'Teknologi Informasi & Jasa Konsultasi',
  foundedDate: '2015-03-15',
  npwp: '12.345.678.9-000.001',
  nib: '1234567890123',
  siupNumber: 'SIUP-2015-001234',
  deedNumber: 'No. 001/Akta/2015',
  deedNotary: 'Notaris Budi Santoso, S.H.',
  skMenkumham: 'AHU-0012345.AH.01.01.2015',
  totalEmployees: 0,
  address: 'Bontoa, Minasatene, Pangkajene and Islands Regency, South Sulawesi',
  city: 'Pangkep',
  province: 'Sulawesi Selatan',
  postalCode: '90651',
  country: 'Indonesia',
  phone: '+62 813-5590-4897',
  fax: '-',
  email: 'info@fawwazreskiperwira.com',
  website: 'https://fawwazreskiperwira.com',
  instagram: '@fawwazreskiperwira',
  linkedin: 'PT-Fawwaz-Reski-Perwira',
  facebook: 'FawwazReskiPerwira',
  vision: 'Menjadi perusahaan terdepan yang memberikan solusi operasional inovatif, profesional, dan berdampak positif bagi kemajuan bersama.',
  mission: '1. Menghadirkan produk dan layanan berkualitas tinggi secara berintegritas.\n2. Membangun tim yang profesional, solid, dan tangguh.\n3. Mendukung tata kelola sumber daya manusia yang transparan dan akuntabel.',
  directorName: 'Alam AS simpuang ago, S.Sos',
  hrManagerName: 'Admin HR PT FRP',
  logoUrl: null,
  updatedAt: new Date().toISOString(),
};

const DEFAULT_PAYROLL_SETTINGS: PayrollSettings = {
  salaryCalculationDay: 25,
  paymentDay: 1,
  workingDaysPerMonth: 22,
  lateDeductionPerMinute: 1000,
  absenceDeductionPerDay: 155000,
  defaultTaxRate: 0,
  bpjsKesehatanEmployee: 1,
  bpjsKesehatanEmployer: 4,
  bpjsKetenagakerjaanEmployee: 3,
  bpjsKetenagakerjaanEmployer: 3.7,
  includeOvertimeInPayroll: true,
  isLateDeductionEnabled: false,
  currency: 'IDR',
};

// Initial Seed Data
const DEFAULT_ROLES: Role[] = [
  {
    id: 'role-superadmin',
    name: 'superadmin',
    label: 'Super Admin',
    description: 'Akses kontrol penuh ke seluruh sistem, peran, divisi, dan pengguna',
    isSystem: true,
    permissions: ['all'],
  },
  {
    id: 'role-admin',
    name: 'admin',
    label: 'Admin HRD',
    description: 'Manajemen presensi harian, pendaftaran karyawan, dan rekapitulasi',
    isSystem: true,
    permissions: ['manage_attendance', 'manage_employees', 'approve_leave', 'view_reports'],
  },
  {
    id: 'role-hrd',
    name: 'hrd',
    label: 'HRD Staff',
    description: 'Operasional HR, monitoring absensi, dan approval izin',
    isSystem: false,
    permissions: ['manage_attendance', 'approve_leave', 'view_reports'],
  },
  {
    id: 'role-pimpinan',
    name: 'pimpinan',
    label: 'Pimpinan / Direksi',
    description: 'Monitoring analitik kehadiran tim dan approval tingkat eksekutif',
    isSystem: false,
    permissions: ['view_analytics', 'approve_leave', 'view_reports'],
  },
  {
    id: 'role-keuangan',
    name: 'keuangan',
    label: 'Keuangan & Payroll',
    description: 'Rekapitulasi jam kerja, lembur, dan potongan keterlambatan untuk penggajian',
    isSystem: false,
    permissions: ['view_payroll_reports', 'export_reports'],
  },
  {
    id: 'role-karyawan',
    name: 'karyawan',
    label: 'Karyawan',
    description: 'Presensi mandiri (GPS & Foto), pengajuan cuti/izin, dan riwayat presensi pribadi',
    isSystem: true,
    permissions: ['self_attendance', 'apply_leave', 'view_own_history'],
  },
];

const DEFAULT_DIVISIONS: Division[] = [
  {
    id: '57d11665-183e-44bd-ac41-d95f218c4021',
    code: 'IT',
    name: 'Teknologi Informasi',
    description: 'Tim Pengembang Software & Infrastruktur',
    leaderName: 'Ahmad Fauzi',
    locationName: 'Gedung IT Cyber',
    address: 'Tamanroja Desa Batara, Minasatene, Pangkep',
    latitude: -4.78236486,
    longitude: 119.57192181,
    radiusMeters: 50,
  },
  {
    id: 'div-fin',
    code: 'FIN',
    name: 'Keuangan & Akuntansi',
    description: 'Pengelolaan Kas, Pajak, dan Penggajian',
    leaderName: 'Siti Rahmah',
    locationName: 'Ruang Finansial',
    address: 'Kantor Pusat PT FRP, Bontoa, Minasatene',
    latitude: -4.793963,
    longitude: 119.604337,
    radiusMeters: 50,
  },
  {
    id: 'div-hrd',
    code: 'HRD',
    name: 'Sumber Daya Manusia',
    description: 'Manajemen Pegawai & Rekrutmen',
    leaderName: 'Dimas Wicaksono',
    locationName: 'Ruang HR',
    address: 'Kantor Pusat PT FRP, Bontoa, Minasatene',
    latitude: -4.793963,
    longitude: 119.604337,
    radiusMeters: 50,
  },
  {
    id: 'div-ops',
    code: 'OPS',
    name: 'Operasional & Umum',
    description: 'Logistik, Sarana, dan Fasilitas Gudang',
    leaderName: 'Budi Santoso',
    locationName: 'Ruang Operasional',
    address: 'Kantor Pusat PT FRP, Bontoa, Minasatene',
    latitude: -4.793963,
    longitude: 119.604337,
    radiusMeters: 100,
  },
  {
    id: 'div-mkt',
    code: 'MKT',
    name: 'Pemasaran & Bisnis',
    description: 'Ekspansi Bisnis dan Kemitraan',
    leaderName: 'Maya Indah',
    locationName: 'Kantor Cabang Bisnis Simatupang',
    address: 'Jl. TB Simatupang No. 18, Jakarta Selatan',
    latitude: -6.2950,
    longitude: 106.8250,
    radiusMeters: 200,
  },
  {
    id: 'div-sim',
    code: 'DIV-SIM',
    name: 'Divisi Uji Coba & Simulasi Sosialisasi',
    description: 'Divisi khusus sesi presentasi dan simulasi presensi wajah & lokasi karyawan tanpa batasan jadwal',
    leaderName: 'Tim Fasilitator HRD',
    locationName: 'Venue Acara / Ruang Sosialisasi',
    address: 'Lokasi Presentasi & Sosialisasi PT FRP',
    latitude: -4.78236486,
    longitude: 119.57192181,
    radiusMeters: 300,
  },
];

const DEFAULT_SHIFTS: Shift[] = [
  {
    id: 'shift-regular',
    code: 'DAY',
    name: 'Day Shift (07:30 - 16:30 WITA)',
    startTime: '07:30',
    endTime: '16:30',
    breakStartTime: '12:00',
    breakEndTime: '13:00',
    lateToleranceMinutes: 15,
    earliestClockInMinutes: 60,
    isCrossDay: false,
    workingDays: [1, 2, 3, 4, 5],
    colorTag: '#0d9488',
    description: 'Hari Senin s/d Jumat : Pukul 07.30 - 16.30 WITA',
    isDefault: true,
  },
  {
    id: 'shift-simulation',
    code: 'SIM',
    name: 'Shift Simulasi & Bebas Jadwal (24 Jam)',
    startTime: '00:00',
    endTime: '23:59',
    breakStartTime: '12:00',
    breakEndTime: '13:00',
    lateToleranceMinutes: 1440,
    earliestClockInMinutes: 1440,
    isCrossDay: false,
    workingDays: [0, 1, 2, 3, 4, 5, 6],
    colorTag: '#10b981',
    description: 'Shift khusus simulasi terbuka 24 jam penuh tanpa batasan jendela waktu',
    isDefault: false,
  },
  {
    id: 'shift-morning',
    code: 'PAGI',
    name: 'Shift I (07:30 - 15:30 WITA)',
    startTime: '07:30',
    endTime: '15:30',
    breakStartTime: '11:30',
    breakEndTime: '12:30',
    lateToleranceMinutes: 15,
    earliestClockInMinutes: 60,
    isCrossDay: false,
    workingDays: [1, 2, 3, 4, 5, 6],
    colorTag: '#3b82f6',
    description: 'Shift I Operasional Pagi (07.30 - 15.30 WITA)',
    isDefault: false,
  },
  {
    id: 'shift-afternoon',
    code: 'SIANG',
    name: 'Shift II (15:30 - 22:30 WITA)',
    startTime: '15:30',
    endTime: '22:30',
    breakStartTime: '18:00',
    breakEndTime: '19:00',
    lateToleranceMinutes: 15,
    earliestClockInMinutes: 60,
    isCrossDay: false,
    workingDays: [1, 2, 3, 4, 5, 6],
    colorTag: '#f59e0b',
    description: 'Shift II Operasional Sore (15.30 - 22.30 WITA)',
    isDefault: false,
  },
  {
    id: 'shift-night',
    code: 'MALAM',
    name: 'Shift III (22:30 - 07:30 WITA)',
    startTime: '22:30',
    endTime: '07:30',
    breakStartTime: '02:00',
    breakEndTime: '03:00',
    lateToleranceMinutes: 15,
    earliestClockInMinutes: 60,
    isCrossDay: true,
    workingDays: [1, 2, 3, 4, 5, 6],
    colorTag: '#8b5cf6',
    description: 'Shift III Malam Lintas Hari (22.30 - 07.30 WITA)',
    isDefault: false,
  },
];

const DEFAULT_OFFICE: OfficeLocation = {
  id: '3f85e9dc-bcd3-4eb9-b6d6-4a03df283268',
  name: 'Kantor Pusat PT FRP',
  address: 'Bontoa, Minasatene, Pangkajene and Islands Regency, South Sulawesi',
  latitude: -4.79396318,
  longitude: 119.60433745,
  radiusMeters: 50,
  isActive: true,
  bssidWhitelist: '',
  wifiSsid: '',
};

const DEFAULT_APP_SETTINGS: AppSettings = {
  appName: 'PT. FAWWAZ RESKI PERWIRA',
  logoUrl: null,
  breakPolicyEnabled: true,
  breakDurationMinutes: 60,
  breakAllowOutside: true,
  breakStartTime: '12:00',
  breakEndTime: '13:00',
};

const DEFAULT_USERS: UserProfile[] = [
  {
    id: 'usr-superadmin',
    nip: 'SA001',
    fullName: 'Master Super Administrator',
    email: 'superadmin@hrm.local',
    password: 'password123',
    phone: '081234567890',
    roleId: 'role-superadmin',
    roleName: 'superadmin',
    divisionId: 'div-it',
    divisionName: 'Teknologi Informasi',
    shiftId: 'shift-regular',
    annualLeaveQuota: 12,
    usedLeaveDays: 0,
    isActive: true,
    createdAt: new Date().toISOString(),
  },
  {
    id: 'usr-admin',
    nip: 'ADM001',
    fullName: 'Budi Prakoso (Admin HR)',
    email: 'admin@hrm.local',
    password: 'password123',
    phone: '081234567891',
    roleId: 'role-admin',
    roleName: 'admin',
    divisionId: 'div-hrd',
    divisionName: 'Sumber Daya Manusia',
    shiftId: 'shift-regular',
    annualLeaveQuota: 12,
    usedLeaveDays: 2,
    isActive: true,
    createdAt: new Date().toISOString(),
  },
  {
    id: 'usr-pimpinan',
    nip: 'DIR001',
    fullName: 'Drs. Hendra Gunawan (Direktur)',
    email: 'pimpinan@hrm.local',
    password: 'password123',
    phone: '081234567892',
    roleId: 'role-pimpinan',
    roleName: 'pimpinan',
    divisionId: 'div-ops',
    divisionName: 'Operasional & Umum',
    shiftId: 'shift-regular',
    annualLeaveQuota: 12,
    usedLeaveDays: 1,
    isActive: true,
    createdAt: new Date().toISOString(),
  },
  {
    id: 'usr-keuangan',
    nip: 'FIN001',
    fullName: 'Anisa Lestari (Payroll & Keuangan)',
    email: 'keuangan@hrm.local',
    password: 'password123',
    phone: '081234567893',
    roleId: 'role-keuangan',
    roleName: 'keuangan',
    divisionId: 'div-fin',
    divisionName: 'Keuangan & Akuntansi',
    shiftId: 'shift-regular',
    annualLeaveQuota: 12,
    usedLeaveDays: 0,
    isActive: true,
    createdAt: new Date().toISOString(),
  },
  {
    id: 'usr-karyawan1',
    nip: 'EMP001',
    fullName: 'Ahmad Fauzi',
    email: 'fauzi@hrm.local',
    password: 'password123',
    phone: '081234567894',
    roleId: 'role-karyawan',
    roleName: 'karyawan',
    divisionId: 'div-it',
    divisionName: 'Teknologi Informasi',
    shiftId: 'shift-regular',
    annualLeaveQuota: 12,
    usedLeaveDays: 1,
    isActive: true,
    createdAt: new Date().toISOString(),
  },
  {
    id: 'usr-karyawan2',
    nip: 'EMP002',
    fullName: 'Dewi Sartika',
    email: 'dewi@hrm.local',
    password: 'password123',
    phone: '081234567895',
    roleId: 'role-karyawan',
    roleName: 'karyawan',
    divisionId: 'div-mkt',
    divisionName: 'Pemasaran & Bisnis',
    shiftId: 'shift-regular',
    annualLeaveQuota: 12,
    usedLeaveDays: 3,
    isActive: true,
    createdAt: new Date().toISOString(),
  },
  {
    id: 'usr-karyawan7',
    nip: 'EMP007',
    fullName: 'Karyawan EMP007',
    email: 'emp007@hrm.local',
    password: 'password123',
    phone: '081234567897',
    roleId: 'role-karyawan',
    roleName: 'karyawan',
    divisionId: 'div-it',
    divisionName: 'Teknologi Informasi',
    shiftId: 'shift-regular',
    annualLeaveQuota: 12,
    usedLeaveDays: 0,
    isActive: true,
    createdAt: new Date().toISOString(),
  },
];

// Initial Overtime Policy Settings
const DEFAULT_OVERTIME_SETTINGS: OvertimeSettings = {
  hourlyRate: 25000,
  weekendRateMultiplier: 2.0,
  minDurationMinutes: 30,
  roundingMinutes: 30,
  maxDailyHours: 4,
  maxWeeklyHours: 18,
  autoDetectFromClockOut: true,
  requireApproval: true,
  allowEmergencyOvertime: true,
  payoutCutoffRule: 'Bulan berjalan direkap dan dibayarkan pada payroll bulan berikutnya',
  holidayCalculationMode: 'depnaker_tier',
  holidayRateMultiplier: 2.0,
  holidayFixedHourlyRate: 50000,
  syncNationalCalendar: true,
  includeCutiBersamaAsHoliday: true,
  autoApplyHolidayMultiplier: true,
  monthlyOvertimeBudgetCap: 76000000,
  divisionBudgetCaps: {
    'Shiftman Lapangan': 72000000,
    'Shiftman': 72000000,
    'Wisma Biring Ere': 4000000,
    'Wisma': 4000000,
    'Rumah Tangga': 4000000,
    'Operasional': 0,
  },
};

// Initial Fiscal Period (Bulan & Tahun Berjalan)
const DEFAULT_FISCAL_PERIOD: FiscalPeriodSettings = {
  activeYear: new Date().getFullYear(),
  activeMonth: new Date().getMonth() + 1,
  isPeriodLocked: false,
  autoCutoffDay: 25,
  lastUpdated: new Date().toISOString(),
};

// Initial Seed Overtime Records for instant realistic reports
const DEFAULT_OVERTIME_RECORDS: OvertimeRecord[] = [
  {
    id: 'ot-001',
    userId: 'usr-karyawan1',
    userName: 'Ahmad Fauzi',
    userNip: 'EMP001',
    divisionId: 'div-it',
    divisionName: 'Teknologi Informasi',
    date: '2026-09-07',
    startTime: '17:30',
    endTime: '20:30',
    durationMinutes: 180,
    durationHours: 3.0,
    isWeekendHoliday: false,
    hourlyRate: 25000,
    rateMultiplier: 1.0,
    totalPay: 75000,
    taskDescription: 'Maintenance server database utama dan pembaruan sistem backup berkala',
    status: 'approved',
    paymentStatus: 'included_in_payroll',
    approvedBy: 'usr-admin',
    approvedByName: 'Admin HRD',
    approvalNotes: 'Pekerjaan mendesak sesuai arahan kepala IT.',
    createdAt: '2026-09-07T13:00:00.000Z',
  },
  {
    id: 'ot-002',
    userId: 'usr-karyawan1',
    userName: 'Ahmad Fauzi',
    userNip: 'EMP001',
    divisionId: 'div-it',
    divisionName: 'Teknologi Informasi',
    date: '2026-09-05',
    startTime: '09:00',
    endTime: '13:00',
    durationMinutes: 240,
    durationHours: 4.0,
    isWeekendHoliday: true,
    hourlyRate: 25000,
    rateMultiplier: 2.0,
    totalPay: 200000,
    taskDescription: 'Migrasi arsitektur cloud server weekend tanpa downtime operasional',
    status: 'approved',
    paymentStatus: 'paid',
    approvedBy: 'usr-superadmin',
    approvedByName: 'Super Admin',
    approvalNotes: 'Lembur akhir pekan disetujui.',
    createdAt: '2026-09-05T07:30:00.000Z',
  },
  {
    id: 'ot-003',
    userId: 'usr-karyawan2',
    userName: 'Dewi Sartika',
    userNip: 'EMP002',
    divisionId: 'div-mkt',
    divisionName: 'Pemasaran & Bisnis',
    date: '2026-09-08',
    startTime: '17:30',
    endTime: '19:30',
    durationMinutes: 120,
    durationHours: 2.0,
    isWeekendHoliday: false,
    hourlyRate: 25000,
    rateMultiplier: 1.0,
    totalPay: 50000,
    taskDescription: 'Penyusunan berkas penawaran tender pengadaan instansi pemerintah',
    status: 'pending',
    paymentStatus: 'unpaid',
    createdAt: '2026-09-08T09:30:00.000Z',
  },
  {
    id: 'ot-004',
    userId: 'usr-admin',
    userName: 'Budi Santoso',
    userNip: 'ADM001',
    divisionId: 'div-hr',
    divisionName: 'Sumber Daya Manusia',
    date: '2026-09-06',
    startTime: '17:00',
    endTime: '20:00',
    durationMinutes: 180,
    durationHours: 3.0,
    isWeekendHoliday: false,
    hourlyRate: 25000,
    rateMultiplier: 1.0,
    totalPay: 75000,
    taskDescription: 'Rekapitulasi data berkas seleksi calon karyawan baru',
    status: 'approved',
    paymentStatus: 'unpaid',
    approvedBy: 'usr-superadmin',
    approvedByName: 'Super Admin',
    approvalNotes: 'Disetujui.',
    createdAt: '2026-09-06T10:00:00.000Z',
  },
];

export const getTodayDateStr = (): string => {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

export const getYesterdayDateStr = (): string => {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

export const normalizeDateString = (dateVal: any): string => {
  if (!dateVal) return '';
  if (typeof dateVal === 'string') {
    const match = dateVal.match(/^\d{4}-\d{2}-\d{2}/);
    if (match) return match[0];
  }
  if (dateVal instanceof Date && !isNaN(dateVal.getTime())) {
    const y = dateVal.getFullYear();
    const m = String(dateVal.getMonth() + 1).padStart(2, '0');
    const d = String(dateVal.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(dateVal).substring(0, 10);
};

export const normalizeAttendanceRecord = (a: any): AttendanceRecord => {
  if (!a) return a;
  const attDate = normalizeDateString(a.attendanceDate || a.date || a.attendance_date) || getTodayDateStr();
  const cIn = a.clockIn || a.clock_in || undefined;
  const cOut = a.clockOut || a.clock_out || undefined;
  const pIn = a.photoIn || a.clockInPhoto || a.photo_in;
  const pOut = a.photoOut || a.clockOutPhoto || a.photo_out;

  return {
    ...a,
    id: a.id || `att-${Date.now()}`,
    userId: a.userId || a.user_id,
    user_id: a.user_id || a.userId,
    userName: a.userName || a.user_name || undefined,
    userNip: a.userNip || a.user_nip || undefined,
    userAvatar: a.userAvatar || a.user_avatar || undefined,
    divisionName: a.divisionName || a.division_name || undefined,
    date: attDate,
    attendanceDate: attDate,
    clockIn: cIn ? (cIn.length > 5 ? cIn.substring(0, 5) : cIn) : undefined,
    clock_in: cIn,
    clockOut: cOut ? (cOut.length > 5 ? cOut.substring(0, 5) : cOut) : undefined,
    clock_out: cOut,
    photoIn: pIn,
    clockInPhoto: pIn,
    photoOut: pOut,
    clockOutPhoto: pOut,
    latIn: a.latIn != null ? parseFloat(a.latIn) : (a.lat_in != null ? parseFloat(a.lat_in) : undefined),
    longIn: a.longIn != null ? parseFloat(a.longIn) : (a.long_in != null ? parseFloat(a.long_in) : undefined),
    latOut: a.latOut != null ? parseFloat(a.latOut) : (a.lat_out != null ? parseFloat(a.lat_out) : undefined),
    longOut: a.longOut != null ? parseFloat(a.longOut) : (a.long_out != null ? parseFloat(a.long_out) : undefined),
    status: a.status || 'hadir',
    lateMinutes: (() => {
      const raw = a.lateMinutes != null ? Number(a.lateMinutes) : (a.late_minutes != null ? Number(a.late_minutes) : 0);
      if (raw > 0) return raw;
      if (a.status === 'terlambat' && cIn) {
        const [cH, cM] = cIn.split(':').map(Number);
        const curMins = (cH || 0) * 60 + (cM || 0);
        const startMins = 7 * 60 + 30; // standard shift 07:30
        if (curMins > startMins + 15) {
          return curMins - startMins;
        }
      }
      return raw;
    })(),
    earlyLeavingMinutes: a.earlyLeavingMinutes != null ? Number(a.earlyLeavingMinutes) : (a.early_leaving_minutes != null ? Number(a.early_leaving_minutes) : 0),
    workDurationMinutes: a.workDurationMinutes != null ? Number(a.workDurationMinutes) : (a.work_duration_minutes != null ? Number(a.work_duration_minutes) : 0),
    isLocked: a.isLocked === true || a.is_locked === true,
    isPerimeterBreached: a.isPerimeterBreached === true || a.is_perimeter_breached === true,
    isOnBreak: a.isOnBreak === true || a.is_on_break === true,
    isEarlyLeave: a.isEarlyLeave === true || a.is_early_leave === true,
    earlyLeaveApproved: a.earlyLeaveApproved === true || a.early_leave_approved === true,
    isRemoteUnlocked: a.isRemoteUnlocked === true || a.is_remote_unlocked === true,
    autoClosedType: a.autoClosedType || a.auto_closed_type || undefined,
    notes: a.notes || undefined,
  };
};

export const calculateDistanceMeters = (lat1: number, lon1: number, lat2: number, lon2: number): number => {
  const R = 6371e3; // metres
  const φ1 = (lat1 * Math.PI) / 180;
  const φ2 = (lat2 * Math.PI) / 180;
  const Δφ = ((lat2 - lat1) * Math.PI) / 180;
  const Δλ = ((lon2 - lon1) * Math.PI) / 180;

  const a =
    Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Math.round(R * c);
};

export const safeGetJson = <T>(key: string, fallback: T): T => {
  try {
    const item = localStorage.getItem(key);
    if (!item || item === 'undefined' || item === 'null') return fallback;
    return JSON.parse(item) as T;
  } catch (err) {
    console.warn(`[HRM Storage] Failed parsing ${key}, falling back to default:`, err);
    return fallback;
  }
};

export const stripLargeMedia = (obj: any): any => {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return obj.map(stripLargeMedia);
  }
  const copy: any = { ...obj };
  for (const k of Object.keys(copy)) {
    // STRICT PRESERVATION: Jangan pernah hapus foto avatar / master biometric pendaftaran wajah karyawan!
    if (
      k === 'avatarUrl' ||
      k === 'faceEnrolledPhoto' ||
      k === 'facePhotoUrl' ||
      k === 'avatar_url' ||
      k === 'face_enrolled_photo' ||
      k === 'photoUrl' ||
      k === 'photo'
    ) {
      continue;
    }
    const val = copy[k];
    if (typeof val === 'string' && val.startsWith('data:image/') && val.length > 2048) {
      copy[k] = null;
    } else if (typeof val === 'object' && val !== null) {
      copy[k] = stripLargeMedia(val);
    }
  }
  return copy;
};

export const sanitizeAttendanceRecords = (records: any[]): any[] => {
  if (!Array.isArray(records)) return [];
  // Keep only up to 35 most recent attendances locally to conserve quota
  return records.slice(0, 35).map((a) => {
    const clean = { ...a };
    if (typeof clean.photoIn === 'string' && clean.photoIn.startsWith('data:image/')) {
      clean.photoIn = null;
    }
    if (typeof clean.clockInPhoto === 'string' && clean.clockInPhoto.startsWith('data:image/')) {
      clean.clockInPhoto = null;
    }
    if (typeof clean.photoOut === 'string' && clean.photoOut.startsWith('data:image/')) {
      clean.photoOut = null;
    }
    if (typeof clean.clockOutPhoto === 'string' && clean.clockOutPhoto.startsWith('data:image/')) {
      clean.clockOutPhoto = null;
    }
    return clean;
  });
};

export const sanitizeLeaveRecords = (records: any[]): any[] => {
  if (!Array.isArray(records)) return [];
  // Simpan foto bukti lengkap hanya untuk 3 pengajuan paling baru, sisanya buang base64 untuk menghemat kuota
  return records.slice(0, 40).map((l, idx) => {
    const clean = { ...l };
    if (idx >= 3 && typeof clean.attachmentUrl === 'string' && clean.attachmentUrl.startsWith('data:image/')) {
      clean.attachmentUrl = '[Tersimpan di Cloud PostgreSQL]';
    }
    return clean;
  });
};

export const sanitizeUserRecords = (records: any[]): any[] => {
  if (!Array.isArray(records)) return [];
  return records.map((u) => {
    const clean = { ...u };
    // Foto master biometrik berukuran 200KB - 800KB base64 per karyawan.
    // Jika disimpan mentah di localStorage hrm_users, langsung melebihi kuota 5MB browser!
    // Foto master tersimpan aman secara permanen di database PostgreSQL hrm_profiles.
    // PENTING: Gunakan null (BUKAN teks string placeholder) agar tidak pernah di-render sebagai URL gambar yang rusak!
    if (typeof clean.faceEnrolledPhoto === 'string' && (clean.faceEnrolledPhoto.startsWith('data:image/') || clean.faceEnrolledPhoto.includes('PostgreSQL'))) {
      clean.faceEnrolledPhoto = null;
    }
    if (typeof clean.face_enrolled_photo === 'string' && (clean.face_enrolled_photo.startsWith('data:image/') || clean.face_enrolled_photo.includes('PostgreSQL'))) {
      clean.face_enrolled_photo = null;
    }
    // Hapus SEMUA base64 avatar dari cache localStorage agar tidak meledakkan kuota (cukup URL http/null)
    if (typeof clean.avatarUrl === 'string' && (clean.avatarUrl.startsWith('data:image/') || clean.avatarUrl.includes('PostgreSQL'))) {
      clean.avatarUrl = null;
    }
    if (typeof clean.avatar_url === 'string' && (clean.avatar_url.startsWith('data:image/') || clean.avatar_url.includes('PostgreSQL'))) {
      clean.avatar_url = null;
    }
    // Hapus array descriptor raksasa dari serialisasi hrm_users di localStorage
    delete clean.faceDescriptor;
    delete clean.face_descriptor;
    delete clean.face_embedding;
    return clean;
  });
};

export const safeSetJson = (key: string, data: any): boolean => {
  try {
    if (key === STORAGE_KEYS.USERS && Array.isArray(data)) {
      if (!inMemoryUsers || inMemoryUsers.length === 0) {
        inMemoryUsers = data;
      } else {
        inMemoryUsers = data.map((u: any) => {
          const ex = inMemoryUsers?.find((p) => p.id === u.id);
          const exPhoto = ex?.avatarUrl || ex?.faceEnrolledPhoto;
          const uPhoto = u.avatarUrl || u.faceEnrolledPhoto;
          const isUPhotoValid = typeof uPhoto === 'string' && (uPhoto.startsWith('data:image/') || uPhoto.startsWith('http') || uPhoto.startsWith('/'));
          const isExPhotoValid = typeof exPhoto === 'string' && (exPhoto.startsWith('data:image/') || exPhoto.startsWith('http') || exPhoto.startsWith('/'));
          if (!isUPhotoValid && isExPhotoValid && ex) {
            return {
              ...u,
              avatarUrl: ex.avatarUrl || u.avatarUrl,
              faceEnrolledPhoto: ex.faceEnrolledPhoto || u.faceEnrolledPhoto,
            };
          }
          return u;
        });
      }
    }
    let toStore = data;
    if (key === STORAGE_KEYS.ATTENDANCE && Array.isArray(data)) {
      toStore = sanitizeAttendanceRecords(data);
    } else if (key === STORAGE_KEYS.LEAVES && Array.isArray(data)) {
      toStore = sanitizeLeaveRecords(data);
    } else if (key === STORAGE_KEYS.USERS && Array.isArray(data)) {
      toStore = sanitizeUserRecords(data);
    } else if (key === STORAGE_KEYS.EMPLOYEE_SCHEDULES && Array.isArray(data)) {
      toStore = data.slice(-400).map((s: any) => ({
        id: s.id,
        userId: s.userId,
        userName: s.userName,
        userNip: s.userNip,
        divisionId: s.divisionId,
        scheduleDate: s.scheduleDate,
        shiftId: s.shiftId,
        shiftCode: s.shiftCode,
        shiftName: s.shiftName,
        startTime: s.startTime,
        endTime: s.endTime,
        durationHours: s.durationHours,
        isNightShift: s.isNightShift,
        isOff: s.isOff,
      }));
    } else if (typeof data === 'object' && data !== null) {
      toStore = stripLargeMedia(data);
    }
    localStorage.setItem(key, JSON.stringify(toStore));
    return true;
  } catch (err: any) {
    console.warn(`[HRM Storage] QuotaExceededError writing ${key}, executing aggressive cache pruning...`);
    try {
      // 1. Prune local attendance cache immediately to release megabytes
      const rawAtt = localStorage.getItem(STORAGE_KEYS.ATTENDANCE);
      if (rawAtt) {
        try {
          const parsed = JSON.parse(rawAtt);
          if (Array.isArray(parsed)) {
            const stripped = sanitizeAttendanceRecords(parsed).slice(0, 10);
            localStorage.setItem(STORAGE_KEYS.ATTENDANCE, JSON.stringify(stripped));
          }
        } catch {
          localStorage.removeItem(STORAGE_KEYS.ATTENDANCE);
        }
      }

      // 2. Prune local leaves attachments to release storage quota
      const rawLeaves = localStorage.getItem(STORAGE_KEYS.LEAVES);
      if (rawLeaves) {
        try {
          const parsedLeaves = JSON.parse(rawLeaves);
          if (Array.isArray(parsedLeaves)) {
            const strippedLeaves = parsedLeaves.map((l: any, i: number) => ({
              ...l,
              attachmentUrl: i === 0 ? l.attachmentUrl : '[Tersimpan di PostgreSQL]',
            }));
            localStorage.setItem(STORAGE_KEYS.LEAVES, JSON.stringify(strippedLeaves.slice(0, 20)));
          }
        } catch {
          localStorage.removeItem(STORAGE_KEYS.LEAVES);
        }
      }

      // 3. Prune old employee schedules from localStorage
      const rawSched = localStorage.getItem(STORAGE_KEYS.EMPLOYEE_SCHEDULES);
      if (rawSched) {
        try {
          const parsedSched = JSON.parse(rawSched);
          if (Array.isArray(parsedSched)) {
            localStorage.setItem(STORAGE_KEYS.EMPLOYEE_SCHEDULES, JSON.stringify(parsedSched.slice(-150)));
          }
        } catch {
          localStorage.removeItem(STORAGE_KEYS.EMPLOYEE_SCHEDULES);
        }
      }

      // 4. Remove temporary or non-critical storage items
      try {
        localStorage.removeItem(STORAGE_KEYS.PERIMETER_VIOLATIONS);
        localStorage.removeItem(STORAGE_KEYS.NOTIFICATIONS);
      } catch {}

      // 5. Retry saving lean payload
      let fallbackData = data;
      if (key === STORAGE_KEYS.ATTENDANCE && Array.isArray(data)) {
        fallbackData = sanitizeAttendanceRecords(data).slice(0, 15);
      } else if (key === STORAGE_KEYS.LEAVES && Array.isArray(data)) {
        fallbackData = sanitizeLeaveRecords(data);
      } else if (key === STORAGE_KEYS.USERS && Array.isArray(data)) {
        fallbackData = sanitizeUserRecords(data);
      } else if (key === STORAGE_KEYS.EMPLOYEE_SCHEDULES && Array.isArray(data)) {
        fallbackData = data.slice(-150);
      } else {
        fallbackData = stripLargeMedia(data);
      }
      localStorage.setItem(key, JSON.stringify(fallbackData));
      return true;
    } catch (e) {
      console.error(`[HRM Storage] Fatal storage failure for ${key}:`, e);
      try {
        if (key === STORAGE_KEYS.USERS && Array.isArray(data)) {
          const ultraMinimal = data.map((u: any) => ({
            id: u.id,
            nip: u.nip,
            fullName: u.fullName,
            email: u.email,
            roleId: u.roleId,
            roleName: u.roleName,
            divisionId: u.divisionId,
            divisionName: u.divisionName,
            shiftId: u.shiftId,
            isActive: u.isActive,
          }));
          localStorage.setItem(key, JSON.stringify(ultraMinimal));
          return true;
        }
      } catch {}
      return false;
    }
  }
};

// Cache memori lokal agar foto face review resolusi penuh & foto master biometrik tetap tersedia di RAM tanpa terpotong kuota 5MB localStorage HP
let inMemoryAttendances: AttendanceRecord[] = [];
let inMemoryUsers: UserProfile[] = [];
let inMemorySchedules: EmployeeSchedule[] = [];
let lastSyncTimestamp = 0;

export const hrmService = {
  // Centralized PostgreSQL Backend Synchronizer
  syncWithBackend: async (force: boolean = false): Promise<boolean> => {
    try {
      const now = Date.now();
      if (!force && now - lastSyncTimestamp < 15000) {
        return true; // Throttle bootstrap agar tidak memicu infinite ping-pong update loop
      }
      lastSyncTimestamp = now;

      const res = await api.get<{ success: boolean; data: any }>('/sync/bootstrap');
      if (res && res.success && res.data) {
        const { users, roles, divisions, shifts, office, company, attendances } = res.data;
        if (Array.isArray(users) && users.length > 0) {
          inMemoryUsers = users;
          safeSetJson(STORAGE_KEYS.USERS, users);
          const curUser = safeGetJson<UserProfile | null>(STORAGE_KEYS.CURRENT_USER, null);
          if (curUser) {
            const matchedRemote = users.find((u: UserProfile) => u.id === curUser.id || (curUser.nip && u.nip === curUser.nip));
            if (matchedRemote) {
              safeSetJson(STORAGE_KEYS.CURRENT_USER, {
                ...curUser,
                annualLeaveQuota: matchedRemote.annualLeaveQuota ?? curUser.annualLeaveQuota,
                usedLeaveDays: matchedRemote.usedLeaveDays ?? curUser.usedLeaveDays,
                permissionQuota: matchedRemote.permissionQuota ?? curUser.permissionQuota,
                usedPermissionDays: matchedRemote.usedPermissionDays ?? curUser.usedPermissionDays,
              });
            }
          }
          window.dispatchEvent(new Event('hrm_users_updated'));
        }
        if (Array.isArray(roles) && roles.length > 0) {
          safeSetJson(STORAGE_KEYS.ROLES, roles);
        }
        if (Array.isArray(divisions) && divisions.length > 0) {
          safeSetJson(STORAGE_KEYS.DIVISIONS, divisions);
        }
        if (Array.isArray(shifts) && shifts.length > 0) {
          const seenNames = new Set<string>();
          const seenIds = new Set<string>();
          const cleanShifts: Shift[] = [];
          for (const s of shifts) {
            const normName = (s.name || '').trim().toLowerCase();
            if (!seenNames.has(normName) && !seenIds.has(s.id)) {
              seenNames.add(normName);
              seenIds.add(s.id);
              cleanShifts.push(s);
            }
          }
          safeSetJson(STORAGE_KEYS.SHIFTS, cleanShifts);
          window.dispatchEvent(new Event('hrm_shifts_updated'));
        }
        if (office) {
          safeSetJson(STORAGE_KEYS.OFFICE, office);
        }
        if (company) {
          safeSetJson(STORAGE_KEYS.COMPANY_PROFILE, company);
        }
        if (Array.isArray(attendances) && attendances.length > 0) {
          const mappedAtts: AttendanceRecord[] = attendances.map((a: any) => normalizeAttendanceRecord(a));

          // ⚡ STRICT SERVER-AUTHORITATIVE (SSOT):
          // PostgreSQL Server adalah satu-satunya sumber kebenaran mutlak.
          // Dilarang keras menyisipkan cache lokal phantom jika database server tidak memilikinya!
          inMemoryAttendances = mappedAtts;
          safeSetJson(STORAGE_KEYS.ATTENDANCE, mappedAtts);
          window.dispatchEvent(new Event('hrm_attendance_updated'));
          window.dispatchEvent(new Event('hrm_data_updated'));
        }
        if (Array.isArray(res.data.perimeterViolations)) {
          localStorage.setItem(STORAGE_KEYS.PERIMETER_VIOLATIONS, JSON.stringify(res.data.perimeterViolations));
        }
        const currentUsersList: UserProfile[] = Array.isArray(users) && users.length > 0 ? users : hrmService.getUsers();
        if (Array.isArray(res.data.leaves)) {
          const mappedLeaves = res.data.leaves.map((l: any) => {
            const user = currentUsersList.find((u: any) => u.id === l.user_id || u.email === l.user_id || u.nip === l.user_id);
            const formatSafeDate = (d: any) => {
              if (!d) return '';
              if (typeof d === 'string') {
                return d.split('T')[0];
              }
              return new Date(d).toISOString().split('T')[0];
            };
            return {
              id: l.id,
              userId: l.user_id,
              userName: l.user_name || (user ? (user.fullName || user.name) : 'Karyawan'),
              userNip: l.user_nip || (user ? user.nip : ''),
              divisionName: l.division_name || (user ? (user.division || user.divisionName) : '-'),
              leaveType: l.leave_type,
              startDate: formatSafeDate(l.start_date),
              endDate: formatSafeDate(l.end_date),
              totalDays: l.total_days || 1,
              reason: l.reason || '',
              attachmentUrl: l.attachment_url,
              status: l.status || 'pending',
              approvedBy: l.approved_by,
              approvedByName: l.approver_name,
              approvalNotes: l.approval_notes,
              substituteId: l.substitute_id,
              substituteName: l.substitute_name,
              substituteNip: l.substitute_nip,
              createdAt: l.created_at,
            };
          });
          localStorage.setItem(STORAGE_KEYS.LEAVES, JSON.stringify(mappedLeaves));
          window.dispatchEvent(new Event('hrm_leaves_updated'));
        }
        if (Array.isArray(res.data.overtimeRecords)) {
          const mappedOt = res.data.overtimeRecords.map((o: any) => {
            const user = currentUsersList.find((u: any) => u.id === o.user_id || u.email === o.user_id || u.nip === o.user_id);
            const hourlyRate = Number(o.rate_applied ?? o.hourly_rate ?? o.hourlyRate ?? 30000);
            const totalPay = Number(o.compensation_amount ?? o.total_pay ?? o.totalPay ?? 0);
            let parsedPhotos: string[] = [];
            if (Array.isArray(o.completion_photos)) {
              parsedPhotos = o.completion_photos;
            } else if (typeof o.completion_photos === 'string' && o.completion_photos.trim().startsWith('[')) {
              try { parsedPhotos = JSON.parse(o.completion_photos); } catch { parsedPhotos = []; }
            }
            const safeOtDate = typeof o.date === 'string' 
              ? o.date.split('T')[0] 
              : o.date ? `${new Date(o.date).getFullYear()}-${String(new Date(o.date).getMonth() + 1).padStart(2, '0')}-${String(new Date(o.date).getDate()).padStart(2, '0')}` : '';
            return {
              id: o.id,
              userId: o.user_id,
              userName: o.user_name || (user ? (user.fullName || user.name) : 'Karyawan'),
              userNip: o.user_nip || (user ? user.nip : ''),
              divisionName: o.division_name || (user ? (user.division || user.divisionName) : '-'),
              date: safeOtDate,
              startTime: o.start_time ? o.start_time.substring(0, 5) : '17:00',
              endTime: o.end_time ? o.end_time.substring(0, 5) : '19:00',
              scheduledEndTime: o.scheduled_end_time || o.scheduledEndTime || (o.end_time ? o.end_time.substring(0, 5) : '19:00'),
              actualEndTime: o.actual_end_time || o.actualEndTime || '',
              durationHours: parseFloat(o.duration_hours) || 2,
              durationMinutes: Math.round((parseFloat(o.duration_hours) || 2) * 60),
              requestedHours: parseFloat(o.requested_hours ?? o.duration_hours) || 2,
              approvedHours: o.approved_hours != null ? parseFloat(o.approved_hours) : (parseFloat(o.duration_hours) || 2),
              taskDescription: o.task_description || '',
              hourlyRate: hourlyRate,
              rateApplied: hourlyRate,
              totalPay: totalPay,
              compensationAmount: totalPay,
              supervisorName: o.supervisor_name || o.supervisorName || '',
              supervisorSignature: o.supervisor_signature || o.supervisorSignature || '',
              overtimePhase: o.overtime_phase || o.overtimePhase || 'requested',
              completionNotes: o.completion_notes || o.completionNotes || '',
              completionPhotos: parsedPhotos,
              status: o.status || 'pending',
              paymentStatus: o.payment_status || 'unpaid',
              approvedBy: o.approved_by,
              approvedByName: o.approver_name,
              createdAt: o.created_at,
            };
          });
          localStorage.setItem(STORAGE_KEYS.OVERTIME_RECORDS, JSON.stringify(mappedOt));
          window.dispatchEvent(new Event('hrm_overtime_updated'));
        }
        if (Array.isArray(res.data.notifications)) {
          const mappedNotifs = res.data.notifications.map((n: any) => ({
            id: n.id,
            userId: n.user_id || undefined,
            recipientRole: n.recipient_role || undefined,
            title: n.title,
            message: n.message,
            type: n.type || 'info',
            isRead: n.is_read === true,
            link: n.link || undefined,
            createdAt: n.created_at || new Date().toISOString(),
            timestamp: n.created_at || new Date().toISOString(),
            metadata: n.metadata,
          }));
          localStorage.setItem(STORAGE_KEYS.NOTIFICATIONS, JSON.stringify(mappedNotifs));
          window.dispatchEvent(new Event('hrm_notifications_updated'));
        }
        if (Array.isArray(res.data.salaryProfiles) && res.data.salaryProfiles.length > 0) {
          const mappedSalaryProfiles = res.data.salaryProfiles.map((sp: any) => ({
            id: sp.id,
            userId: sp.user_id,
            baseSalary: Number(sp.base_salary) || 0,
            positionAllowance: Number(sp.position_allowance) || 0,
            transportAllowance: Number(sp.transport_allowance) || 0,
            mealAllowance: Number(sp.meal_allowance) || 0,
            housingAllowance: Number(sp.housing_allowance) || 0,
            healthAllowance: Number(sp.health_allowance) || 0,
            otherAllowances: Array.isArray(sp.other_allowances) ? sp.other_allowances : [],
            taxSetting: sp.tax_setting || 'gross',
            employeeType: sp.employee_type || 'tetap',
            bankName: sp.bank_name || '',
            bankAccount: sp.bank_account_number || '',
            bankAccountName: sp.bank_account_holder || '',
            effectiveDate: sp.effective_date ? new Date(sp.effective_date).toISOString().split('T')[0] : '',
            updatedAt: sp.updated_at,
          }));
          localStorage.setItem(STORAGE_KEYS.PAYROLL_SALARY_PROFILES, JSON.stringify(mappedSalaryProfiles));
          window.dispatchEvent(new Event('hrm_salary_profiles_updated'));
        }
        if (Array.isArray(res.data.payrollPeriods) && res.data.payrollPeriods.length > 0) {
          const mappedPeriods = res.data.payrollPeriods.map((pp: any) => ({
            id: pp.id,
            month: pp.month,
            year: pp.year,
            periodLabel: pp.period_label,
            startDate: pp.start_date ? new Date(pp.start_date).toISOString().split('T')[0] : '',
            endDate: pp.end_date ? new Date(pp.end_date).toISOString().split('T')[0] : '',
            status: pp.status || 'draft',
            totalEmployees: pp.total_employees || 0,
            totalGross: Number(pp.total_gross) || 0,
            totalDeductions: Number(pp.total_deductions) || 0,
            totalNet: Number(pp.total_net) || 0,
            totalOvertimePay: Number(pp.total_overtime_pay) || 0,
            createdAt: pp.created_at,
          }));
          localStorage.setItem(STORAGE_KEYS.PAYROLL_PERIODS, JSON.stringify(mappedPeriods));
          window.dispatchEvent(new Event('hrm_payroll_periods_updated'));
        }
        if (Array.isArray(res.data.disciplinary)) {
          safeSetJson(STORAGE_KEYS.DISCIPLINARY, res.data.disciplinary);
          window.dispatchEvent(new Event('hrm_disciplinary_updated'));
        }
        if (Array.isArray(res.data.kpi)) {
          safeSetJson(STORAGE_KEYS.EMPLOYEE_KPI, res.data.kpi);
          window.dispatchEvent(new Event('hrm_kpi_updated'));
        }
        window.dispatchEvent(new Event('hrm_data_updated'));
        return true;
      }
      return false;
    } catch (err) {
      console.warn('[HRM Sync] Backend sync skipped or unavailable:', err);
      return false;
    }
  },

  // Initialization
  init: () => {
    hrmService.cleanupStorageQuota();
    if (!localStorage.getItem(STORAGE_KEYS.ROLES)) {
      localStorage.setItem(STORAGE_KEYS.ROLES, JSON.stringify(DEFAULT_ROLES));
    }
    if (!localStorage.getItem(STORAGE_KEYS.DIVISIONS)) {
      localStorage.setItem(STORAGE_KEYS.DIVISIONS, JSON.stringify(DEFAULT_DIVISIONS));
    } else {
      // Ensure divisions have location fields
      const existingDivs: Division[] = safeGetJson<Division[]>(STORAGE_KEYS.DIVISIONS, DEFAULT_DIVISIONS);
      let updated = false;
      const merged = existingDivs.map((d) => {
        const fallback = DEFAULT_DIVISIONS.find((def) => def.id === d.id || def.code === d.code);
        if (!d.latitude && fallback?.latitude) {
          updated = true;
          return {
            ...d,
            locationName: d.locationName || fallback.locationName,
            address: d.address || fallback.address,
            latitude: fallback.latitude,
            longitude: fallback.longitude,
            radiusMeters: d.radiusMeters || fallback.radiusMeters,
          };
        }
        return d;
      });
      if (updated) {
        localStorage.setItem(STORAGE_KEYS.DIVISIONS, JSON.stringify(merged));
      }
    }

    const existingShifts = safeGetJson<Shift[]>(STORAGE_KEYS.SHIFTS, []);
    if (!existingShifts || existingShifts.length === 0) {
      localStorage.setItem(STORAGE_KEYS.SHIFTS, JSON.stringify(DEFAULT_SHIFTS));
    }
    if (!localStorage.getItem(STORAGE_KEYS.OFFICE)) {
      localStorage.setItem(STORAGE_KEYS.OFFICE, JSON.stringify(DEFAULT_OFFICE));
    }
    if (!localStorage.getItem(STORAGE_KEYS.OVERTIME_SETTINGS)) {
      localStorage.setItem(STORAGE_KEYS.OVERTIME_SETTINGS, JSON.stringify(DEFAULT_OVERTIME_SETTINGS));
    }
    if (!localStorage.getItem(STORAGE_KEYS.OVERTIME_RECORDS)) {
      localStorage.setItem(STORAGE_KEYS.OVERTIME_RECORDS, JSON.stringify(DEFAULT_OVERTIME_RECORDS));
    }
    if (!localStorage.getItem(STORAGE_KEYS.APP_SETTINGS)) {
      localStorage.setItem(STORAGE_KEYS.APP_SETTINGS, JSON.stringify(DEFAULT_APP_SETTINGS));
    }
    if (!localStorage.getItem(STORAGE_KEYS.USERS)) {
      localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(DEFAULT_USERS));
    }
    if (!localStorage.getItem(STORAGE_KEYS.ATTENDANCE)) {
      const today = getTodayDateStr();
      const sampleAttendances: AttendanceRecord[] = [
        {
          id: 'att-1',
          userId: 'usr-karyawan1',
          userName: 'Ahmad Fauzi',
          userNip: 'EMP001',
          divisionName: 'Teknologi Informasi',
          attendanceDate: today,
          clockIn: '07:54:12',
          clockOut: undefined,
          latIn: -6.22505,
          longIn: 106.80902,
          status: 'hadir',
          lateMinutes: 0,
          earlyLeavingMinutes: 0,
          workDurationMinutes: 0,
          notes: 'Absensi via Web Geofencing',
        },
        {
          id: 'att-2',
          userId: 'usr-admin',
          userName: 'Budi Prakoso (Admin HR)',
          userNip: 'ADM001',
          divisionName: 'Sumber Daya Manusia',
          attendanceDate: today,
          clockIn: '08:18:05',
          clockOut: undefined,
          latIn: -6.2251,
          longIn: 106.8091,
          status: 'terlambat',
          lateMinutes: 3,
          earlyLeavingMinutes: 0,
          workDurationMinutes: 0,
          notes: 'Macet di jalan tol',
        },
      ];
      localStorage.setItem(STORAGE_KEYS.ATTENDANCE, JSON.stringify(sampleAttendances));
    }
    if (!localStorage.getItem(STORAGE_KEYS.LEAVES)) {
      const sampleLeaves: LeaveRequest[] = [
        {
          id: 'leave-1',
          userId: 'usr-karyawan2',
          userName: 'Dewi Sartika',
          userNip: 'EMP002',
          divisionName: 'Pemasaran & Bisnis',
          leaveType: 'cuti_tahunan',
          startDate: getTodayDateStr(),
          endDate: getTodayDateStr(),
          totalDays: 1,
          reason: 'Acara keluarga di luar kota',
          status: 'pending',
          createdAt: new Date().toISOString(),
        },
      ];
      localStorage.setItem(STORAGE_KEYS.LEAVES, JSON.stringify(sampleLeaves));
    }

    // Auto-sync listener for offline attendance queue when internet returns
    if (typeof window !== 'undefined' && !(window as any).__hrm_offline_sync_initialized) {
      (window as any).__hrm_offline_sync_initialized = true;
      window.addEventListener('online', () => {
        console.log('[OfflineSync] Internet connection restored, auto-flushing queue...');
        hrmService.syncOfflineQueue().catch(() => null);
      });
      setInterval(() => {
        if (typeof navigator !== 'undefined' && navigator.onLine) {
          hrmService.syncOfflineQueue().catch(() => null);
        }
      }, 25000);
    }
  },

  // APP SETTINGS & LOGO
  getAppSettings: (): AppSettings => {
    hrmService.init();
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.APP_SETTINGS);
      if (!raw) return DEFAULT_APP_SETTINGS;
      const parsed = JSON.parse(raw);
      if (!parsed.appName || parsed.appName === 'HRM Attendance System') {
        parsed.appName = 'PT. FAWWAZ RESKI PERWIRA';
      }
      return parsed;
    } catch {
      return DEFAULT_APP_SETTINGS;
    }
  },

  updateAppSettings: (updates: Partial<AppSettings>): AppSettings => {
    const current = hrmService.getAppSettings();
    const updated = { ...current, ...updates };
    localStorage.setItem(STORAGE_KEYS.APP_SETTINGS, JSON.stringify(updated));
    // Dispatch custom storage event for instant UI update
    window.dispatchEvent(new Event('hrm_settings_updated'));
    return updated;
  },

  // ROLES
  getRoles: (): Role[] => {
    hrmService.init();
    return safeGetJson<Role[]>(STORAGE_KEYS.ROLES, DEFAULT_ROLES);
  },

  addRole: (role: Omit<Role, 'id' | 'isSystem'>): Role => {
    const roles = hrmService.getRoles();
    const newRole: Role = {
      ...role,
      id: `role-${Date.now()}`,
      isSystem: false,
    };
    roles.push(newRole);
    localStorage.setItem(STORAGE_KEYS.ROLES, JSON.stringify(roles));
    return newRole;
  },

  updateRole: (id: string, updates: Partial<Role>): Role => {
    const roles = hrmService.getRoles();
    const idx = roles.findIndex((r) => r.id === id);
    if (idx !== -1) {
      roles[idx] = { ...roles[idx], ...updates };
      localStorage.setItem(STORAGE_KEYS.ROLES, JSON.stringify(roles));
      return roles[idx];
    }
    throw new Error('Role tidak ditemukan');
  },

  deleteRole: (id: string) => {
    const roles = hrmService.getRoles();
    const role = roles.find((r) => r.id === id);
    if (role?.isSystem) {
      throw new Error('Role sistem tidak dapat dihapus');
    }
    const filtered = roles.filter((r) => r.id !== id);
    localStorage.setItem(STORAGE_KEYS.ROLES, JSON.stringify(filtered));
  },

  // DIVISIONS & PER-DIVISION GEOFENCE
  getDivisions: (): Division[] => {
    hrmService.init();
    return safeGetJson<Division[]>(STORAGE_KEYS.DIVISIONS, DEFAULT_DIVISIONS);
  },

  addDivision: async (div: Omit<Division, 'id'>): Promise<Division> => {
    const divisions = hrmService.getDivisions();
    const tempId = `div-${Date.now()}`;
    const newDiv: Division = { ...div, id: tempId };
    divisions.push(newDiv);
    localStorage.setItem(STORAGE_KEYS.DIVISIONS, JSON.stringify(divisions));
    window.dispatchEvent(new Event('hrm_data_updated'));

    try {
      const res = await api.post<{ success: boolean; data: any }>('/divisions', div);
      if (res && res.success && res.data) {
        const saved = res.data;
        const mapped: Division = {
          id: saved.id,
          code: saved.code,
          name: saved.name,
          description: saved.description || '',
          leaderName: div.leaderName || '',
          locationName: saved.locationName || saved.location_name || '',
          address: saved.address || '',
          latitude: typeof saved.latitude === 'number' ? saved.latitude : parseFloat(saved.latitude),
          longitude: typeof saved.longitude === 'number' ? saved.longitude : parseFloat(saved.longitude),
          radiusMeters: saved.radiusMeters || saved.radius_meters || 150,
          allowedPosts: saved.allowedPosts || saved.allowed_posts || div.allowedPosts || [],
        };
        const currentDivs = hrmService.getDivisions().filter((d) => d.id !== tempId);
        currentDivs.push(mapped);
        localStorage.setItem(STORAGE_KEYS.DIVISIONS, JSON.stringify(currentDivs));
        window.dispatchEvent(new Event('hrm_data_updated'));
        return mapped;
      }
    } catch (err) {
      console.error('[HRM] Error adding division to PostgreSQL:', err);
    }
    return newDiv;
  },

  updateDivision: async (id: string, updates: Partial<Division>): Promise<Division> => {
    const divisions = hrmService.getDivisions();
    const idx = divisions.findIndex((d) => d.id === id || d.code === updates.code);
    let updatedDiv: Division;
    if (idx !== -1) {
      divisions[idx] = { ...divisions[idx], ...updates };
      updatedDiv = divisions[idx];
    } else {
      updatedDiv = { id, ...updates } as Division;
      divisions.push(updatedDiv);
    }
    localStorage.setItem(STORAGE_KEYS.DIVISIONS, JSON.stringify(divisions));
    window.dispatchEvent(new Event('hrm_data_updated'));

    try {
      const res = await api.put<{ success: boolean; data: any }>(`/divisions/${id}`, updates);
      if (res && res.success && res.data) {
        const saved = res.data;
        const mapped: Division = {
          id: saved.id,
          code: saved.code,
          name: saved.name,
          description: saved.description || '',
          leaderName: updates.leaderName || (idx !== -1 ? divisions[idx]?.leaderName : '') || '',
          locationName: saved.locationName || saved.location_name || '',
          address: saved.address || '',
          latitude: typeof saved.latitude === 'number' ? saved.latitude : parseFloat(saved.latitude),
          longitude: typeof saved.longitude === 'number' ? saved.longitude : parseFloat(saved.longitude),
          radiusMeters: saved.radiusMeters || saved.radius_meters || 150,
          allowedPosts: saved.allowedPosts || saved.allowed_posts || updates.allowedPosts || (idx !== -1 ? divisions[idx]?.allowedPosts : []) || [],
        };
        const currentDivs = hrmService.getDivisions();
        const curIdx = currentDivs.findIndex((d) => d.id === id || d.id === saved.id || d.code === saved.code);
        if (curIdx !== -1) {
          currentDivs[curIdx] = mapped;
        } else {
          currentDivs.push(mapped);
        }
        localStorage.setItem(STORAGE_KEYS.DIVISIONS, JSON.stringify(currentDivs));
        window.dispatchEvent(new Event('hrm_data_updated'));
        return mapped;
      }
    } catch (err) {
      console.error('[HRM] Error updating division in PostgreSQL:', err);
    }
    return updatedDiv;
  },

  deleteDivision: async (id: string): Promise<void> => {
    const divisions = hrmService.getDivisions().filter((d) => d.id !== id);
    localStorage.setItem(STORAGE_KEYS.DIVISIONS, JSON.stringify(divisions));
    window.dispatchEvent(new Event('hrm_data_updated'));
    try {
      await api.delete(`/divisions/${id}`);
    } catch (err) {
      console.error('[HRM] Error deleting division from PostgreSQL:', err);
    }
  },

  fetchDivisions: async (): Promise<Division[]> => {
    try {
      const res = await api.get<{ success: boolean; data: any[] }>('/divisions');
      if (res && res.success && Array.isArray(res.data)) {
        const mapped: Division[] = res.data.map((d: any) => ({
          id: d.id,
          code: d.code,
          name: d.name,
          description: d.description || '',
          leaderName: d.leaderName || '',
          locationName: d.locationName || d.location_name || '',
          address: d.address || '',
          latitude: typeof d.latitude === 'number' ? d.latitude : parseFloat(d.latitude),
          longitude: typeof d.longitude === 'number' ? d.longitude : parseFloat(d.longitude),
          radiusMeters: d.radiusMeters || d.radius_meters || 150,
          allowedPosts: d.allowedPosts || d.allowed_posts || [],
          polygonCoords: d.polygonCoords || d.polygon_coords || null,
        }));
        if (mapped.length > 0) {
          localStorage.setItem(STORAGE_KEYS.DIVISIONS, JSON.stringify(mapped));
          window.dispatchEvent(new Event('hrm_data_updated'));
          return mapped;
        }
      }
    } catch (e) {
      console.warn('[HRM] Error fetching live divisions from backend:', e);
    }
    return hrmService.getDivisions();
  },

  getMacciniVesselStatus: async (): Promise<{
    status: 'idle' | 'docking';
    vesselName: string;
    updatedAt: string | null;
    updatedBy: string;
    notes: string;
  }> => {
    try {
      const res = await api.get<{ success: boolean; data: any }>('/maccini-vessel/status');
      if (res && res.success && res.data) {
        localStorage.setItem('hrm_maccini_vessel_status', JSON.stringify(res.data));
        return {
          status: res.data.status === 'docking' ? 'docking' : 'idle',
          vesselName: res.data.vesselName || '',
          updatedAt: res.data.updatedAt || null,
          updatedBy: res.data.updatedBy || '',
          notes: res.data.notes || '',
        };
      }
    } catch (e) {
      console.warn('[HRM] Error fetching Maccini vessel status:', e);
    }
    const local = safeGetJson<any>('hrm_maccini_vessel_status', { status: 'idle', vesselName: '', updatedAt: null, updatedBy: '', notes: '' });
    return local;
  },

  updateMacciniVesselStatus: async (payload: {
    status: 'idle' | 'docking';
    vesselName?: string;
    updatedBy?: string;
    notes?: string;
    photoData?: string;
  }): Promise<{ success: boolean; data: any; message?: string }> => {
    try {
      localStorage.setItem('hrm_maccini_vessel_status', JSON.stringify(payload));
      window.dispatchEvent(new Event('hrm_data_updated'));
      const res = await api.post<{ success: boolean; data: any; message?: string }>('/maccini-vessel/status', payload);
      if (res && res.success) {
        return res;
      }
    } catch (e: any) {
      console.warn('[HRM] Error updating Maccini vessel status:', e);
    }
    return { success: true, data: payload, message: payload.status === 'docking' ? 'Status Kapal Bersandar diaktifkan' : 'Status Standby On-Call diaktifkan' };
  },

  getSimulationStatus: async (): Promise<{ division: Division | null; countToday: number; isActive: boolean }> => {
    try {
      const res = await api.get<{ success: boolean; data: any }>('/simulation/status');
      if (res && res.success && res.data) {
        return {
          division: res.data.division,
          countToday: res.data.simulationAttendanceCountToday || 0,
          isActive: Boolean(res.data.isActive),
        };
      }
    } catch (e) {
      console.warn('[HRM] Error fetching simulation status:', e);
    }
    const all = hrmService.getDivisions();
    const sim = all.find((d) => d.code === 'DIV-SIM' || d.id === 'div-sim') || null;
    return { division: sim, countToday: 0, isActive: Boolean(sim?.isActive) };
  },

  toggleSimulationSession: async (isActive: boolean): Promise<{ success: boolean; isActive: boolean; message?: string }> => {
    try {
      const res = await api.post<{ success: boolean; data: any; message?: string }>('/simulation/toggle', { isActive });
      if (res && res.success) {
        await hrmService.fetchDivisions();
        return {
          success: true,
          isActive: Boolean(res.data?.isActive),
          message: res.message,
        };
      }
    } catch (e) {
      console.warn('[HRM] Error toggling simulation status:', e);
      throw e;
    }
    return { success: false, isActive: false };
  },

  updateSimulationVenue: async (params: {
    latitude: number;
    longitude: number;
    radiusMeters?: number;
    locationName?: string;
    address?: string;
  }): Promise<Division | null> => {
    try {
      const res = await api.post<{ success: boolean; data: any; message?: string }>('/simulation/venue', params);
      if (res && res.success && res.data) {
        await hrmService.fetchDivisions();
        return res.data;
      }
    } catch (e) {
      console.warn('[HRM] Error updating simulation venue:', e);
    }
    // Local fallback
    const divs = hrmService.getDivisions();
    const simIdx = divs.findIndex((d) => d.code === 'DIV-SIM' || d.id === 'div-sim');
    const updated: Division = {
      id: simIdx !== -1 ? divs[simIdx].id : 'div-sim',
      code: 'DIV-SIM',
      name: 'Divisi Uji Coba & Simulasi Sosialisasi',
      description: 'Divisi khusus sesi presentasi dan simulasi presensi wajah & lokasi karyawan tanpa batasan jadwal',
      locationName: params.locationName || 'Venue Acara / Ruang Sosialisasi',
      address: params.address || 'Lokasi Presentasi & Sosialisasi PT FRP',
      latitude: params.latitude,
      longitude: params.longitude,
      radiusMeters: params.radiusMeters || 300,
    };
    if (simIdx !== -1) divs[simIdx] = updated;
    else divs.push(updated);
    localStorage.setItem(STORAGE_KEYS.DIVISIONS, JSON.stringify(divs));
    window.dispatchEvent(new Event('hrm_data_updated'));
    return updated;
  },

  cleanSimulationLogs: async (): Promise<{ success: boolean; deletedCount: number; message?: string }> => {
    try {
      const res = await api.post<{ success: boolean; deletedCount: number; message?: string }>('/simulation/clean-logs');
      if (res && res.success) {
        return res;
      }
    } catch (e) {
      console.warn('[HRM] Error cleaning simulation logs:', e);
    }
    return { success: true, deletedCount: 0, message: 'Log presensi simulasi dibersihkan' };
  },

  getDivisionLocation: (divisionId?: string): {
    name: string;
    address: string;
    latitude: number;
    longitude: number;
    radiusMeters: number;
    allowedPosts?: import('@/types/hrm').DivisionAssignedPost[];
  } => {
    hrmService.init();
    const office = hrmService.getOfficeLocation();
    if (!divisionId) {
      return { ...office, allowedPosts: [] };
    }
    const divisions = hrmService.getDivisions();
    const target = divisionId.trim().toLowerCase();
    const div = divisions.find((d) =>
      d.id === divisionId ||
      d.code?.toLowerCase() === target ||
      d.name?.toLowerCase() === target ||
      d.name?.toLowerCase().includes(target) ||
      target.includes(d.name?.toLowerCase())
    );
    if (div && typeof div.latitude === 'number' && typeof div.longitude === 'number' && !isNaN(div.latitude) && !isNaN(div.longitude)) {
      return {
        name: div.locationName || `Lokasi Divisi ${div.name}`,
        address: div.address || office.address,
        latitude: div.latitude,
        longitude: div.longitude,
        radiusMeters: div.radiusMeters || 50,
        allowedPosts: div.allowedPosts || [],
      };
    }
    return { ...office, allowedPosts: [] };
  },

  getDivisionEmployees: (divisionId: string): UserProfile[] => {
    hrmService.init();
    const users = hrmService.getUsers();
    return users.filter((u) => u.divisionId === divisionId);
  },

  // SHIFTS
  getShifts: (): Shift[] => {
    hrmService.init();
    const rawShifts = safeGetJson<Shift[]>(STORAGE_KEYS.SHIFTS, DEFAULT_SHIFTS);
    // Anti-duplication shield: filter unique shifts by name and id
    const seenNames = new Set<string>();
    const seenIds = new Set<string>();
    const uniqueShifts: Shift[] = [];
    for (const s of rawShifts) {
      const normName = (s.name || '').trim().toLowerCase();
      if (!seenNames.has(normName) && !seenIds.has(s.id)) {
        seenNames.add(normName);
        seenIds.add(s.id);
        uniqueShifts.push(s);
      }
    }
    if (uniqueShifts.length !== rawShifts.length) {
      safeSetJson(STORAGE_KEYS.SHIFTS, uniqueShifts);
    }
    return uniqueShifts.length > 0 ? uniqueShifts : DEFAULT_SHIFTS;
  },

  saveShifts: (shifts: Shift[]) => {
    const seenNames = new Set<string>();
    const uniqueShifts = shifts.filter((s) => {
      const norm = (s.name || '').trim().toLowerCase();
      if (seenNames.has(norm)) return false;
      seenNames.add(norm);
      return true;
    });
    localStorage.setItem(STORAGE_KEYS.SHIFTS, JSON.stringify(uniqueShifts));
    window.dispatchEvent(new Event('hrm_shifts_updated'));
  },

  addShift: async (shiftData: Omit<Shift, 'id'>): Promise<Shift> => {
    // 1. Sync to PostgreSQL backend first
    let serverShift: any = null;
    try {
      const res: any = await api.post('/shifts', {
        name: shiftData.name?.trim(),
        startTime: shiftData.startTime,
        endTime: shiftData.endTime,
        lateToleranceMinutes: shiftData.lateToleranceMinutes,
        isDefault: shiftData.isDefault || false,
      });
      if (res?.data) serverShift = res.data;
    } catch (err: any) {
      console.warn('[Shift API] Error persisting new shift to backend:', err?.message || err);
      throw new Error(err?.data?.error || err?.message || 'Gagal menyimpan shift ke database backend.');
    }

    const shifts = hrmService.getShifts();
    const newShift: Shift = {
      ...shiftData,
      id: serverShift?.id || `shift-${Date.now()}`,
      name: serverShift?.name || shiftData.name?.trim(),
      code: serverShift?.code || (shiftData as any).code || 'SHF',
      startTime: serverShift?.startTime || shiftData.startTime,
      endTime: serverShift?.endTime || shiftData.endTime,
      lateToleranceMinutes: serverShift?.lateToleranceMinutes != null ? Number(serverShift.lateToleranceMinutes) : (shiftData.lateToleranceMinutes || 15),
      isDefault: serverShift?.isDefault != null ? serverShift.isDefault : (shiftData.isDefault || false),
    };

    if (newShift.isDefault) {
      shifts.forEach((s) => (s.isDefault = false));
    }

    const existingIdx = shifts.findIndex((s) => s.id === newShift.id || s.name.trim().toLowerCase() === newShift.name.trim().toLowerCase());
    if (existingIdx !== -1) {
      shifts[existingIdx] = newShift;
    } else {
      shifts.push(newShift);
    }

    hrmService.saveShifts(shifts);
    window.dispatchEvent(new Event('hrm_shifts_updated'));
    return newShift;
  },

  updateShift: async (id: string, shiftData: Partial<Shift>): Promise<Shift> => {
    try {
      await api.put(`/shifts/${id}`, {
        name: shiftData.name?.trim(),
        startTime: shiftData.startTime,
        endTime: shiftData.endTime,
        lateToleranceMinutes: shiftData.lateToleranceMinutes,
        isDefault: shiftData.isDefault,
        code: (shiftData as any).code,
      });
    } catch (err: any) {
      console.warn('[Shift API] Error updating shift on backend:', err?.message || err);
      throw new Error(err?.data?.error || err?.message || 'Gagal memperbarui shift di database backend.');
    }

    const shifts = hrmService.getShifts();
    const idx = shifts.findIndex((s) => s.id === id);
    if (idx === -1) throw new Error('Shift tidak ditemukan');
    if (shiftData.isDefault) {
      shifts.forEach((s) => (s.isDefault = false));
    }
    shifts[idx] = { ...shifts[idx], ...shiftData };
    hrmService.saveShifts(shifts);
    window.dispatchEvent(new Event('hrm_shifts_updated'));

    return shifts[idx];
  },

  deleteShift: async (id: string): Promise<boolean> => {
    const shifts = hrmService.getShifts();
    const users = hrmService.getUsers();
    if (users.some((u) => u.shiftId === id)) {
      throw new Error('Shift tidak dapat dihapus karena masih digunakan oleh beberapa karyawan.');
    }
    const filtered = shifts.filter((s) => s.id !== id);
    if (filtered.length === 0) {
      throw new Error('Minimal harus ada 1 shift yang aktif di sistem.');
    }

    try {
      await api.delete(`/shifts/${id}`);
    } catch (err: any) {
      console.warn('[Shift API] Error deleting shift on backend:', err?.message || err);
      throw new Error(err?.data?.error || err?.message || 'Gagal menghapus shift di database backend.');
    }

    hrmService.saveShifts(filtered);
    window.dispatchEvent(new Event('hrm_shifts_updated'));
    return true;
  },

  setDefaultShift: (id: string) => {
    const shifts = hrmService.getShifts();
    shifts.forEach((s) => {
      s.isDefault = s.id === id;
    });
    hrmService.saveShifts(shifts);

    // Sync to PostgreSQL backend asynchronously
    api.post(`/shifts/${id}/default`).catch((err) => console.warn('[Shift API] Error setting default shift:', err.message));
  },

  // ─── EMPLOYEE ROSTER & SCHEDULE PERSISTENCE ──────────────────────────────
  getEmployeeSchedules: (filters?: {
    month?: number;
    year?: number;
    userId?: string;
    date?: string;
    divisionId?: string;
  }): EmployeeSchedule[] => {
    hrmService.init();
    let all = inMemorySchedules;
    if (!all || all.length === 0) {
      all = safeGetJson<EmployeeSchedule[]>(STORAGE_KEYS.EMPLOYEE_SCHEDULES, []);
      inMemorySchedules = all;
    }
    return all.filter((s) => {
      if (filters?.userId && s.userId !== filters.userId) return false;
      if (filters?.divisionId && filters.divisionId !== 'all' && s.divisionId !== filters.divisionId) return false;
      if (filters?.date && s.scheduleDate !== filters.date) return false;
      if (filters?.month && filters?.year) {
        const [y, m] = s.scheduleDate.split('-').map(Number);
        if (y !== filters.year || m !== filters.month) return false;
      }
      return true;
    });
  },

  getEmployeeTodaySchedule: (userId: string, dateStr?: string): EmployeeSchedule | null => {
    const targetDate = dateStr || getTodayDateStr();
    const schedules = hrmService.getEmployeeSchedules({ userId, date: targetDate });
    return schedules[0] || null;
  },

  saveEmployeeSchedules: async (
    schedules: EmployeeSchedule[]
  ): Promise<{ success: boolean; count: number }> => {
    hrmService.init();

    // 1. PRIORITAS UTAMA: Simpan langsung ke PostgreSQL Backend Database (SSOT)
    try {
      await api.post('/employee-schedules/batch', { schedules });
    } catch (err: any) {
      console.error('[HRM] Error syncing schedules to PostgreSQL backend:', err);
      throw new Error('Gagal menyimpan jadwal ke database server PostgreSQL: ' + (err.message || 'Koneksi error'));
    }

    // 2. Simpan di In-Memory Cache agar matriks & UI tetap instan & lengkap tanpa batas quota
    const current = inMemorySchedules && inMemorySchedules.length > 0
      ? inMemorySchedules
      : safeGetJson<EmployeeSchedule[]>(STORAGE_KEYS.EMPLOYEE_SCHEDULES, []);

    const map = new Map<string, EmployeeSchedule>();
    current.forEach((item) => {
      map.set(`${item.userId}_${item.scheduleDate}`, item);
    });

    schedules.forEach((item) => {
      map.set(`${item.userId}_${item.scheduleDate}`, {
        ...item,
        updatedAt: new Date().toISOString(),
      });
    });

    const merged = Array.from(map.values());
    inMemorySchedules = merged;

    // 3. Simpan ringkas ke LocalStorage (hanya jendela aktif agar tidak melebihi kuota 5MB browser)
    try {
      const cutoffPast = new Date(Date.now() - 15 * 86400000).toISOString().split('T')[0];
      const cutoffFuture = new Date(Date.now() + 45 * 86400000).toISOString().split('T')[0];
      const leanSchedules = merged.filter((s) => s.scheduleDate >= cutoffPast && s.scheduleDate <= cutoffFuture);
      safeSetJson(STORAGE_KEYS.EMPLOYEE_SCHEDULES, leanSchedules.length > 0 ? leanSchedules : merged.slice(-300));
    } catch (cacheErr) {
      console.warn('[HRM Storage] Local cache notice for schedules (safely ignored, DB is authoritative):', cacheErr);
    }

    window.dispatchEvent(new Event('hrm_schedules_updated'));
    return { success: true, count: schedules.length };
  },

  applyRosterToDatabase: async (
    result: GenerationResult,
    divisionId?: string
  ): Promise<{ success: boolean; count: number; message: string }> => {
    const users = hrmService.getUsers();
    const shifts = hrmService.getShifts();
    const scheduleItems: EmployeeSchedule[] = [];

    const monthStr = String(result.month).padStart(2, '0');

    result.rosters.forEach((r) => {
      const u = users.find((usr) => usr.id === r.employeeId);
      const userDivId = u?.divisionId || divisionId;

      Array.from({ length: result.daysInMonth }, (_, i) => i + 1).forEach((dayNum) => {
        const dayStr = String(dayNum).padStart(2, '0');
        const dateStr = `${result.year}-${monthStr}-${dayStr}`;
        const asg = r.assignments[dateStr];
        const rawCode = asg?.shiftCode || 'OFF';
        // Aturan PT FRP: Day Shift libur pada Tanggal Merah (libur nasional) dan Cuti Bersama khusus Day Shift
        const holidayInfo = rawCode === 'DAY' ? hrmHolidayService.isHolidayForDayShift(dateStr) : { isHoliday: false, holiday: undefined };
        const code = holidayInfo.isHoliday ? 'OFF' : rawCode;

        let sName = 'Libur / Off';
        let sStart = '00:00';
        let sEnd = '00:00';
        let duration = 0;
        let isNight = false;
        let isOff = true;

        if (code === 'DAY') {
          if (isLeadershipSpecialFieldOfficer(u)) {
            sName = 'Day Shift Khusus Pimpinan (08:00 - 16:00 WITA)';
            sStart = '08:00';
            sEnd = '16:00';
            duration = 8;
            isOff = false;
          } else {
            sName = 'Day Shift (07:30 - 16:30 WITA)';
            sStart = '07:30';
            sEnd = '16:30';
            duration = 9;
            isOff = false;
          }
        } else if (code === 'P') {
          sName = 'Shift I (07:30 - 15:30 WITA)';
          sStart = '07:30';
          sEnd = '15:30';
          duration = 8;
          isOff = false;
        } else if (code === 'S') {
          sName = 'Shift II (15:30 - 22:30 WITA)';
          sStart = '15:30';
          sEnd = '22:30';
          duration = 7;
          isOff = false;
        } else if (code === 'M') {
          sName = 'Shift III (22:30 - 07:30 WITA)';
          sStart = '22:30';
          sEnd = '07:30';
          duration = 9;
          isNight = true;
          isOff = false;
        }

        const matchedMasterShift = shifts.find(
          (sh) => sh.code === code || (code === 'DAY' && (sh.code === 'DAY' || sh.name?.toLowerCase().includes('day')))
        );

        scheduleItems.push({
          id: `sched-${r.employeeId}-${dateStr}`,
          userId: r.employeeId,
          userName: r.employeeName,
          userNip: u?.nip || '',
          employeeSequenceNo: (u as any)?.employeeSequenceNo || 999,
          divisionId: userDivId,
          scheduleDate: dateStr,
          shiftId: matchedMasterShift?.id || asg?.shiftId || undefined,
          shiftCode: code,
          shiftName: matchedMasterShift?.name ? `${matchedMasterShift.name} (${sStart}-${sEnd})` : sName,
          startTime: matchedMasterShift?.startTime || sStart,
          endTime: matchedMasterShift?.endTime || sEnd,
          durationHours: duration,
          isNightShift: isNight,
          isOff,
          notes: holidayInfo.isHoliday
            ? (holidayInfo.holiday?.type === 'cuti_bersama'
                ? 'Cuti Bersama Khusus Day Shift • Day Shift Off'
                : `Libur Nasional: ${holidayInfo.holiday?.name || 'Tanggal Merah'} • Day Shift Off`)
            : `Jadwal Matriks ${result.month}/${result.year}`,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      });
    });

    await hrmService.saveEmployeeSchedules(scheduleItems);

    // Broadcast in-app notification to all employees
    hrmService.addNotification({
      userId: 'all',
      title: `📅 Jadwal Shift ${result.month}/${result.year} Diterbitkan`,
      message: `Jadwal shift kerja untuk periode ${result.month}/${result.year} telah diterapkan ke sistem absensi. Silakan cek jadwal harian Anda pada dashboard.`,
      type: 'info',
      link: '/karyawan',
    });

    return {
      success: true,
      count: scheduleItems.length,
      message: `Berhasil menerapkan ${scheduleItems.length} jadwal kerja ke database & mengunci jam absensi karyawan!`,
    };
  },

  getSavedRosterResult: (
    month: number,
    year: number,
    divisionId?: string
  ): GenerationResult | null => {
    const schedules = hrmService.getEmployeeSchedules({ month, year, divisionId });
    if (schedules.length === 0) return null;

    const daysInMonth = new Date(year, month, 0).getDate();
    const rosterMap: Record<string, any> = {};

    // Lookup master user order (by employeeSequenceNo or NIP)
    const allUsers = hrmService.getUsers();
    const userMetaMap = new Map<string, { seq: number; nip: string }>();
    allUsers.forEach((u) => {
      userMetaMap.set(u.id, {
        seq: (u as any).employeeSequenceNo ?? 999,
        nip: u.nip || '',
      });
    });

    schedules.forEach((s) => {
      if (!rosterMap[s.userId]) {
        const uMeta = userMetaMap.get(s.userId);
        const seq = (s as any).employeeSequenceNo ?? uMeta?.seq ?? 999;
        const nip = s.userNip || uMeta?.nip || '';

        rosterMap[s.userId] = {
          employeeId: s.userId,
          employeeName: s.userName,
          userNip: nip,
          sequenceNo: seq,
          assignments: {},
          totalWorkHours: 0,
          totalWorkDays: 0,
          totalNightShifts: 0,
          totalOffDays: 0,
        };
      }

      const dt = new Date(s.scheduleDate);
      rosterMap[s.userId].assignments[s.scheduleDate] = {
        date: s.scheduleDate,
        dayOfWeek: dt.getDay(),
        shiftId: s.shiftId || '',
        shiftCode: s.shiftCode,
      };

      if (!s.isOff && s.shiftCode !== 'OFF') {
        rosterMap[s.userId].totalWorkHours += s.durationHours || 8;
        rosterMap[s.userId].totalWorkDays += 1;
        if (s.isNightShift || s.shiftCode === 'M') {
          rosterMap[s.userId].totalNightShifts += 1;
        }
      } else {
        rosterMap[s.userId].totalOffDays += 1;
      }
    });

    const sortedRosters = Object.values(rosterMap).sort((a: any, b: any) => {
      const nipA = a.userNip || '';
      const nipB = b.userNip || '';
      const isFrA = nipA.startsWith('FR');
      const isFrB = nipB.startsWith('FR');
      if (isFrA && !isFrB) return -1;
      if (!isFrA && isFrB) return 1;

      const numA = parseInt(nipA.replace(/[^0-9]/g, ''), 10);
      const numB = parseInt(nipB.replace(/[^0-9]/g, ''), 10);
      if (!isNaN(numA) && !isNaN(numB) && numA !== numB) {
        return numA - numB;
      }

      if (nipA && nipB) {
        return nipA.localeCompare(nipB, undefined, { numeric: true, sensitivity: 'base' });
      }
      if (nipA) return -1;
      if (nipB) return 1;
      const seqA = a.sequenceNo ?? 999;
      const seqB = b.sequenceNo ?? 999;
      if (seqA !== seqB) {
        return seqA - seqB;
      }
      return a.employeeName.localeCompare(b.employeeName);
    });

    return {
      month,
      year,
      daysInMonth,
      rosters: sortedRosters,
      audit: {
        violations: [],
        fairnessIndex: 90,
        laborLawCompliance: true,
      },
    };
  },

  fetchSavedRosterResult: async (
    month: number,
    year: number,
    divisionId?: string
  ): Promise<GenerationResult | null> => {
    try {
      const divQuery = divisionId && divisionId !== 'all' ? `&divisionId=${encodeURIComponent(divisionId)}` : '';
      const res = await api.get<{ success: boolean; data: any[] }>(
        `/employee-schedules?month=${month}&year=${year}${divQuery}`
      );
      if (res && res.success && Array.isArray(res.data) && res.data.length > 0) {
        const rawSchedules = res.data.map((s: any) => ({
          id: s.id,
          userId: s.userId || s.user_id,
          userName: s.userName || s.user_name || s.full_name,
          userNip: s.userNip || s.user_nip || s.nip,
          employeeSequenceNo: Number(s.employeeSequenceNo ?? s.employee_sequence_no ?? 999),
          divisionId: s.divisionId || s.division_id,
          scheduleDate: (s.scheduleDate || s.schedule_date || '').split('T')[0],
          shiftId: s.shiftId || s.shift_id,
          shiftCode: s.shiftCode || s.shift_code,
          shiftName: s.shiftName || s.shift_name,
          startTime: s.startTime || s.start_time,
          endTime: s.endTime || s.end_time,
          durationHours: Number(s.durationHours || s.duration_hours || 8),
          isNightShift: Boolean(s.isNightShift ?? s.is_night_shift),
          isOff: Boolean(s.isOff ?? s.is_off),
          notes: s.notes || '',
        }));

        hrmService.init();
        const current = inMemorySchedules && inMemorySchedules.length > 0
          ? inMemorySchedules
          : safeGetJson<any[]>(STORAGE_KEYS.EMPLOYEE_SCHEDULES, []);
        const map = new Map<string, any>();
        current.forEach((item) => map.set(`${item.userId}_${item.scheduleDate}`, item));
        rawSchedules.forEach((item) => map.set(`${item.userId}_${item.scheduleDate}`, item));
        const merged = Array.from(map.values());
        inMemorySchedules = merged;

        try {
          safeSetJson(STORAGE_KEYS.EMPLOYEE_SCHEDULES, merged.slice(-300));
        } catch {}

        return hrmService.getSavedRosterResult(month, year, divisionId);
      }
    } catch (err: any) {
      console.warn('[HRM] Fetch saved roster from backend error:', err.message);
    }
    return hrmService.getSavedRosterResult(month, year, divisionId);
  },

  // ─── HRM IN-APP NOTIFICATIONS ─────────────────────────────────────────────
  getNotifications: (userId?: string, role?: string): HrmNotification[] => {
    hrmService.init();
    const all = safeGetJson<HrmNotification[]>(STORAGE_KEYS.NOTIFICATIONS, []);
    if (!userId && !role) return all;
    const normRole = (role || '').toLowerCase();

    return all.filter((n) => {
      // 1. Direct user match
      if (userId && n.userId === userId) return true;
      if (n.userId === 'all') return true;

      // 2. Role-based matching
      const nRole = (n.recipientRole || '').toLowerCase();
      if (normRole === 'superadmin') {
        // Superadmin receives all administrative & management notifications
        if (['superadmin', 'admin', 'hrd', 'pimpinan', 'all'].includes(nRole) || n.userId === 'all_admin') return true;
      } else if (normRole === 'pimpinan') {
        if (['pimpinan', 'admin', 'all'].includes(nRole) || n.userId === 'all_admin') return true;
      } else if (['admin', 'hrd'].includes(normRole)) {
        if (['admin', 'hrd', 'all'].includes(nRole) || n.userId === 'all_admin') return true;
      }

      if (nRole && nRole === normRole) return true;
      return false;
    });
  },

  fetchBackendNotifications: async (userId?: string, role?: string): Promise<HrmNotification[]> => {
    try {
      const params = new URLSearchParams();
      if (userId) params.append('userId', userId);
      if (role) params.append('role', role);
      const res = await api.get<{ success: boolean; data: any[] }>(`/notifications?${params.toString()}`);
      if (res && res.success && Array.isArray(res.data)) {
        const mappedNotifs: HrmNotification[] = res.data.map((n: any) => ({
          id: n.id,
          userId: n.user_id || undefined,
          recipientRole: n.recipient_role || undefined,
          title: n.title,
          message: n.message,
          type: n.type || 'info',
          isRead: n.is_read === true,
          link: n.link || undefined,
          createdAt: n.created_at || new Date().toISOString(),
          timestamp: n.created_at || new Date().toISOString(),
          metadata: n.metadata,
        }));
        
        // Merge with existing local notifications to prevent losing offline items
        const existing = safeGetJson<HrmNotification[]>(STORAGE_KEYS.NOTIFICATIONS, []);
        const idMap = new Map<string, HrmNotification>();
        mappedNotifs.forEach((n) => idMap.set(n.id, n));
        existing.forEach((n) => {
          if (!idMap.has(n.id)) idMap.set(n.id, n);
        });
        const merged = Array.from(idMap.values()).sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );
        localStorage.setItem(STORAGE_KEYS.NOTIFICATIONS, JSON.stringify(merged.slice(0, 150)));
        window.dispatchEvent(new Event('hrm_notifications_updated'));
        return hrmService.getNotifications(userId, role);
      }
    } catch (_) {}
    return hrmService.getNotifications(userId, role);
  },

  addNotification: (
    notif: Omit<HrmNotification, 'id' | 'createdAt' | 'isRead'>
  ): HrmNotification => {
    const all = safeGetJson<HrmNotification[]>(STORAGE_KEYS.NOTIFICATIONS, []);
    const nowIso = new Date().toISOString();
    const newNotif: HrmNotification = {
      ...notif,
      id: `notif-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      createdAt: nowIso,
      timestamp: nowIso,
      isRead: false,
    };
    all.unshift(newNotif);
    // Keep last 150 notifications
    localStorage.setItem(STORAGE_KEYS.NOTIFICATIONS, JSON.stringify(all.slice(0, 150)));
    window.dispatchEvent(new Event('hrm_notifications_updated'));
    
    // Also push to backend asynchronously
    api.post('/notifications', {
      userId: notif.userId,
      recipientRole: notif.recipientRole,
      title: notif.title,
      message: notif.message,
      type: notif.type,
      link: notif.link,
      metadata: notif.metadata,
    }).catch(() => null);

    return newNotif;
  },

  markNotificationAsRead: (id: string) => {
    const all = safeGetJson<HrmNotification[]>(STORAGE_KEYS.NOTIFICATIONS, []);
    const idx = all.findIndex((n) => n.id === id);
    if (idx !== -1) {
      all[idx].isRead = true;
      localStorage.setItem(STORAGE_KEYS.NOTIFICATIONS, JSON.stringify(all));
      window.dispatchEvent(new Event('hrm_notifications_updated'));
    }
    // Asynchronously update backend database
    api.patch(`/notifications/${id}/read`, {}).catch(() => null);
  },

  markAllNotificationsAsRead: (userId?: string, role?: string) => {
    const all = safeGetJson<HrmNotification[]>(STORAGE_KEYS.NOTIFICATIONS, []);
    all.forEach((n) => {
      n.isRead = true;
    });
    localStorage.setItem(STORAGE_KEYS.NOTIFICATIONS, JSON.stringify(all));
    window.dispatchEvent(new Event('hrm_notifications_updated'));
    api.post('/notifications/read-all', { userId, role }).catch(() => null);
  },

  clearNotifications: (userId?: string) => {
    if (!userId) {
      localStorage.setItem(STORAGE_KEYS.NOTIFICATIONS, JSON.stringify([]));
    } else {
      const all = safeGetJson<HrmNotification[]>(STORAGE_KEYS.NOTIFICATIONS, []);
      const remaining = all.filter((n) => n.userId !== userId);
      localStorage.setItem(STORAGE_KEYS.NOTIFICATIONS, JSON.stringify(remaining));
    }
    window.dispatchEvent(new Event('hrm_notifications_updated'));
  },

  // OFFICE GEOFENCE
  getOfficeLocation: (): OfficeLocation => {
    hrmService.init();
    return safeGetJson<OfficeLocation>(STORAGE_KEYS.OFFICE, DEFAULT_OFFICE);
  },

  updateOfficeLocation: async (office: OfficeLocation): Promise<OfficeLocation> => {
    localStorage.setItem(STORAGE_KEYS.OFFICE, JSON.stringify(office));
    window.dispatchEvent(new Event('hrm_data_updated'));
    try {
      const res = await api.put<{ success: boolean; data: any }>('/office', office);
      if (res && res.success && res.data) {
        const d = res.data;
        const mapped: OfficeLocation = {
          id: d.id,
          name: d.name,
          address: d.address,
          latitude: typeof d.latitude === 'number' ? d.latitude : parseFloat(d.latitude),
          longitude: typeof d.longitude === 'number' ? d.longitude : parseFloat(d.longitude),
          radiusMeters: d.radiusMeters || d.radius_meters || 100,
          isActive: d.isActive !== undefined ? d.isActive : d.is_active,
        };
        localStorage.setItem(STORAGE_KEYS.OFFICE, JSON.stringify(mapped));
        window.dispatchEvent(new Event('hrm_data_updated'));
        return mapped;
      }
    } catch (err) {
      console.error('[HRM] Error updating office location in PostgreSQL:', err);
    }
    return office;
  },

  // USERS (EMPLOYEES)
  getUsers: (): UserProfile[] => {
    hrmService.init();
    if (inMemoryUsers && inMemoryUsers.length > 0) {
      return inMemoryUsers;
    }
    const raw = safeGetJson<UserProfile[]>(STORAGE_KEYS.USERS, DEFAULT_USERS);
    inMemoryUsers = raw;
    return raw;
  },

  setInMemoryUsers: (users: UserProfile[]) => {
    if (Array.isArray(users) && users.length > 0) {
      inMemoryUsers = users;
    }
  },

  addUser: (user: Omit<UserProfile, 'id' | 'createdAt'>): UserProfile => {
    const users = hrmService.getUsers();
    if (users.some((u) => u.nip.toLowerCase() === user.nip.toLowerCase())) {
      throw new Error(`NIP ${user.nip} sudah digunakan oleh karyawan lain`);
    }
    if (users.some((u) => u.email.toLowerCase() === user.email.toLowerCase())) {
      throw new Error(`Email ${user.email} sudah terdaftar`);
    }

    const newUser: UserProfile = {
      ...user,
      id: `usr-${Date.now()}`,
      createdAt: new Date().toISOString(),
    };
    users.push(newUser);
    safeSetJson(STORAGE_KEYS.USERS, users);

    // Persist to PostgreSQL database directly
    api.post('/users', user)
      .then((res: any) => {
        if (res?.data?.id) {
          newUser.id = res.data.id;
          const currentUsers = hrmService.getUsers();
          const foundIdx = currentUsers.findIndex((u) => u.email.toLowerCase() === user.email.toLowerCase());
          if (foundIdx !== -1) {
            currentUsers[foundIdx] = { ...currentUsers[foundIdx], id: res.data.id };
            safeSetJson(STORAGE_KEYS.USERS, currentUsers);
          }
        }
        hrmService.syncWithBackend().catch(() => null);
      })
      .catch((err) => console.warn('[AddUser] Backend sync warning:', err));

    return newUser;
  },

  bulkAddUsers: (
    newUsers: Array<Omit<UserProfile, 'id' | 'createdAt'>>
  ): { successCount: number; failedCount: number; errors: string[]; addedUsers: UserProfile[] } => {
    hrmService.init();
    const currentUsers = hrmService.getUsers();
    const addedUsers: UserProfile[] = [];
    const errors: string[] = [];
    let successCount = 0;
    let failedCount = 0;

    newUsers.forEach((u, index) => {
      const rowNum = index + 1;
      const cleanNip = (u.nip || '').trim();
      const cleanEmail = (u.email || '').trim().toLowerCase();

      if (!cleanNip) {
        errors.push(`Baris ${rowNum}: NIP tidak boleh kosong.`);
        failedCount++;
        return;
      }
      if (!u.fullName?.trim()) {
        errors.push(`Baris ${rowNum} (${cleanNip}): Nama lengkap tidak boleh kosong.`);
        failedCount++;
        return;
      }
      if (!cleanEmail) {
        errors.push(`Baris ${rowNum} (${cleanNip}): Email tidak boleh kosong.`);
        failedCount++;
        return;
      }

      // Check duplicate against existing and newly added in this batch
      const duplicateNip =
        currentUsers.some((ex) => ex.nip.toLowerCase() === cleanNip.toLowerCase()) ||
        addedUsers.some((ad) => ad.nip.toLowerCase() === cleanNip.toLowerCase());

      if (duplicateNip) {
        errors.push(`Baris ${rowNum}: NIP ${cleanNip} sudah ada di sistem.`);
        failedCount++;
        return;
      }

      const duplicateEmail =
        currentUsers.some((ex) => ex.email.toLowerCase() === cleanEmail) ||
        addedUsers.some((ad) => ad.email.toLowerCase() === cleanEmail);

      if (duplicateEmail) {
        errors.push(`Baris ${rowNum}: Email ${cleanEmail} sudah terdaftar.`);
        failedCount++;
        return;
      }

      const created: UserProfile = {
        ...u,
        nip: cleanNip,
        fullName: u.fullName.trim(),
        email: cleanEmail,
        id: `usr-${Date.now()}-${index}-${Math.floor(Math.random() * 1000)}`,
        password: u.password || 'password123',
        isActive: u.isActive ?? true,
        annualLeaveQuota: u.annualLeaveQuota || 12,
        usedLeaveDays: u.usedLeaveDays || 0,
        createdAt: new Date().toISOString(),
      };

      addedUsers.push(created);
      currentUsers.push(created);
      successCount++;
    });

    if (successCount > 0) {
      safeSetJson(STORAGE_KEYS.USERS, currentUsers);
      // Persist all added users to backend asynchronously
      Promise.all(addedUsers.map((u) => api.post('/users', u).catch(() => null)))
        .then(() => hrmService.syncWithBackend().catch(() => null));
    }

    return { successCount, failedCount, errors, addedUsers };
  },

  updateUser: (id: string, updates: Partial<UserProfile>): UserProfile => {
    const users = hrmService.getUsers();
    const idx = users.findIndex((u) => u.id === id);
    if (idx !== -1) {
      users[idx] = { ...users[idx], ...updates };
      safeSetJson(STORAGE_KEYS.USERS, users);
      window.dispatchEvent(new Event('hrm_users_updated'));

      // Sinkronisasi jadwal roster lokal di STORAGE_KEYS.EMPLOYEE_SCHEDULES
      if (updates.shiftId) {
        try {
          const allShifts = hrmService.getShifts();
          const targetShift = allShifts.find((s) => s.id === updates.shiftId);
          if (targetShift) {
            const todayStr = getTodayDateStr();
            const scheds = safeGetJson<EmployeeSchedule[]>(STORAGE_KEYS.EMPLOYEE_SCHEDULES, []);
            let foundToday = false;
            const updatedScheds = scheds.map((sch) => {
              if (sch.userId === id && sch.scheduleDate >= todayStr) {
                if (sch.scheduleDate === todayStr) foundToday = true;
                return {
                  ...sch,
                  shiftId: targetShift.id,
                  shiftCode: targetShift.code || 'SHF',
                  shiftName: targetShift.name,
                  startTime: (targetShift.startTime || '07:30').substring(0, 5),
                  endTime: (targetShift.endTime || '16:30').substring(0, 5),
                  isNightShift: Boolean(targetShift.isCrossDay || (targetShift.endTime && targetShift.startTime && targetShift.endTime < targetShift.startTime)),
                  isOff: false,
                  notes: `Penugasan Shift Resmi (${targetShift.name})`,
                  updatedAt: new Date().toISOString(),
                };
              }
              return sch;
            });
            if (!foundToday) {
              const uObj = users[idx] || (updates as any);
              updatedScheds.push({
                id: `sched-${id}-${todayStr}`,
                userId: id,
                userName: uObj?.fullName || 'Karyawan',
                userNip: uObj?.nip || '',
                scheduleDate: todayStr,
                shiftId: targetShift.id,
                shiftCode: targetShift.code || 'SHF',
                shiftName: targetShift.name,
                startTime: (targetShift.startTime || '07:30').substring(0, 5),
                endTime: (targetShift.endTime || '16:30').substring(0, 5),
                durationHours: 8,
                isNightShift: Boolean(targetShift.isCrossDay || (targetShift.endTime && targetShift.startTime && targetShift.endTime < targetShift.startTime)),
                isOff: false,
                notes: `Penugasan Shift Resmi (${targetShift.name})`,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              });
            }
            safeSetJson(STORAGE_KEYS.EMPLOYEE_SCHEDULES, updatedScheds);
            window.dispatchEvent(new Event('hrm_schedules_updated'));
          }
        } catch (_) {}
      }

      // Persist to PostgreSQL database directly
      api.put(`/users/${id}`, { ...users[idx], ...updates })
        .then(() => {
          hrmService.syncWithBackend().catch(() => null);
        })
        .catch((err) => console.warn('[UpdateUser] Backend sync warning:', err));

      return users[idx];
    } else {
      // Record belum ada di local cache (misal dibuat di session lain), buat entri dan simpan
      const newUser = { id, ...updates } as UserProfile;
      users.push(newUser);
      safeSetJson(STORAGE_KEYS.USERS, users);
      window.dispatchEvent(new Event('hrm_users_updated'));

      api.put(`/users/${id}`, updates)
        .then(() => {
          hrmService.syncWithBackend().catch(() => null);
        })
        .catch((err) => console.warn('[UpdateUser] Backend sync warning:', err));

      return newUser;
    }
  },

  // ─── ADMIN LOCATION / DIVISION REASSIGNMENT & MUTATION ───────────────────
  assignUserDivision: (
    userId: string,
    newDivisionId: string,
    notes?: string,
    adminName = 'Superadmin'
  ): UserProfile => {
    const users = hrmService.getUsers();
    const userIdx = users.findIndex((u) => u.id === userId);
    if (userIdx === -1) throw new Error('Karyawan tidak ditemukan');

    const divisions = hrmService.getDivisions();
    const targetDivision = divisions.find((d) => d.id === newDivisionId);
    if (!targetDivision) throw new Error('Divisi tujuan tidak ditemukan');

    const user = users[userIdx];
    const prevDivisionName = user.divisionName || 'Tanpa Divisi';

    // Save original division if not already in mutation state
    const originalDivisionId = user.originalDivisionId || user.divisionId;
    const originalDivisionName = user.originalDivisionName || user.divisionName;

    user.originalDivisionId = originalDivisionId;
    user.originalDivisionName = originalDivisionName;
    user.divisionId = newDivisionId;
    user.divisionName = targetDivision.name;
    user.assignmentNotes = notes || undefined;

    users[userIdx] = user;
    safeSetJson(STORAGE_KEYS.USERS, users);
    window.dispatchEvent(new Event('hrm_users_updated'));

    // Synchronize division mutation to PostgreSQL database directly
    api.put(`/users/${user.id}`, {
      divisionId: newDivisionId,
      divisionName: targetDivision.name,
      assignmentNotes: notes || '',
    }).catch((err) => console.warn('[AssignDivision] Backend sync warning:', err));

    // Send Notification to Employee
    hrmService.addNotification({
      userId: user.id,
      recipientRole: 'karyawan',
      title: 'Pemindahan Lokasi / Divisi Kerja',
      message: `Anda telah dialihkan ke Divisi ${targetDivision.name} (${targetDivision.locationName || targetDivision.address}). Koordinat GPS dan Barcode presensi Anda telah disesuaikan.${notes ? ' Catatan: ' + notes : ''}`,
      type: 'transfer',
      metadata: {
        employeeId: user.id,
        employeeName: user.fullName,
        divisionId: targetDivision.id,
        divisionName: targetDivision.name,
        previousDivisionName: prevDivisionName,
        actionByAdminName: adminName,
      },
    });

    // Send Notification to Admin Log
    hrmService.addNotification({
      userId: 'all_admin',
      recipientRole: 'admin',
      title: 'Pemindahan Lokasi Karyawan Berhasil',
      message: `Karyawan ${user.fullName} (${user.nip}) berhasil dipindahkan dari ${prevDivisionName} ke ${targetDivision.name} oleh ${adminName}.`,
      type: 'transfer',
      metadata: {
        employeeId: user.id,
        employeeName: user.fullName,
        divisionId: targetDivision.id,
        divisionName: targetDivision.name,
        actionByAdminName: adminName,
      },
    });

    return user;
  },

  restoreUserOriginalDivision: (userId: string, adminName = 'Superadmin'): UserProfile => {
    const users = hrmService.getUsers();
    const userIdx = users.findIndex((u) => u.id === userId);
    if (userIdx === -1) throw new Error('Karyawan tidak ditemukan');

    const user = users[userIdx];
    if (!user.originalDivisionId) {
      throw new Error('Karyawan ini tidak memiliki catatan divisi asal / belum pernah dipindahkan.');
    }

    const divisions = hrmService.getDivisions();
    const origDiv = divisions.find((d) => d.id === user.originalDivisionId);
    const targetName = origDiv ? origDiv.name : (user.originalDivisionName || 'Divisi Asal');
    const currentDivName = user.divisionName || '-';

    user.divisionId = user.originalDivisionId;
    user.divisionName = targetName;
    user.originalDivisionId = undefined;
    user.originalDivisionName = undefined;
    user.assignmentNotes = undefined;

    users[userIdx] = user;
    safeSetJson(STORAGE_KEYS.USERS, users);
    window.dispatchEvent(new Event('hrm_users_updated'));

    // Synchronize restored division to PostgreSQL database directly
    api.put(`/users/${user.id}`, {
      divisionId: user.divisionId,
      divisionName: targetName,
      assignmentNotes: '',
    }).catch((err) => console.warn('[RestoreDivision] Backend sync warning:', err));

    // Send Notification to Employee
    hrmService.addNotification({
      userId: user.id,
      recipientRole: 'karyawan',
      title: 'Pengembalian ke Divisi Asal',
      message: `Masa penugasan Anda telah selesai. Anda telah dikembalikan ke divisi asal: ${targetName}.`,
      type: 'transfer',
      metadata: {
        employeeId: user.id,
        employeeName: user.fullName,
        divisionName: targetName,
        actionByAdminName: adminName,
      },
    });

    // Send Notification to Admin Log
    hrmService.addNotification({
      userId: 'all_admin',
      recipientRole: 'admin',
      title: 'Karyawan Dikembalikan ke Divisi Asal',
      message: `Karyawan ${user.fullName} (${user.nip}) telah dikembalikan dari ${currentDivName} ke divisi asal ${targetName}.`,
      type: 'transfer',
      metadata: {
        employeeId: user.id,
        employeeName: user.fullName,
        divisionName: targetName,
        actionByAdminName: adminName,
      },
    });

    return user;
  },

  deleteUser: (id: string) => {
    const users = hrmService.getUsers().filter((u) => u.id !== id);
    safeSetJson(STORAGE_KEYS.USERS, users);
    window.dispatchEvent(new Event('hrm_users_updated'));

    // Delete from PostgreSQL database directly
    api.delete(`/users/${id}`)
      .then(() => {
        hrmService.syncWithBackend().catch(() => null);
      })
      .catch((err) => console.warn('[DeleteUser] Backend sync warning:', err));
  },

  // ─── BIOMETRIC FACE RECOGNITION (MASTER ENROLLMENT & RESET) ──────────────
  enrollMasterFace: async (
    userId: string,
    descriptor: number[],
    photoUrl: string
  ): Promise<UserProfile> => {
    let backendUser: UserProfile | null = null;
    let backendError: string | null = null;

    // 1. Persist directly to PostgreSQL backend database
    try {
      const res = await api.post<{ success: boolean; data: UserProfile; message?: string }>('/biometrics/enroll', {
        userId,
        faceDescriptor: descriptor,
        enrolledPhoto: photoUrl,
      });
      if (res && res.success && res.data) {
        backendUser = res.data;
      }
    } catch (err: any) {
      console.warn('[Biometrics] Backend enroll error:', err);
      backendError = err?.response?.data?.error || err.message;
    }

    // 2. Also update local storage if user exists locally (e.g. desktop admin session)
    const users = hrmService.getUsers();
    const idx = users.findIndex((u) => u.id === userId || u.nip === userId);
    const nowIso = new Date().toISOString();

    if (idx !== -1) {
      users[idx].isFaceEnrolled = true;
      users[idx].faceDescriptor = descriptor;
      users[idx].faceEnrolledPhoto = photoUrl;
      users[idx].faceEnrolledAt = nowIso;
      users[idx].avatarUrl = photoUrl;

      if (backendUser) {
        users[idx] = { ...users[idx], ...backendUser };
      }

      safeSetJson(STORAGE_KEYS.USERS, users);

      const currentUser = safeGetJson<UserProfile | null>(STORAGE_KEYS.CURRENT_USER, null);
      if (currentUser && (currentUser.id === userId || currentUser.nip === userId)) {
        safeSetJson(STORAGE_KEYS.CURRENT_USER, users[idx]);
      }

      window.dispatchEvent(new Event('hrm_users_updated'));
      return users[idx];
    }

    if (backendUser) {
      return backendUser;
    }

    if (backendError) {
      throw new Error(`Gagal menyimpan ke server: ${backendError}`);
    }

    // Fallback constructed user profile
    const fallbackUser: UserProfile = {
      id: userId,
      nip: userId,
      fullName: 'Karyawan',
      email: '',
      roleId: 'karyawan',
      roleName: 'Karyawan',
      divisionId: 'div-umum',
      divisionName: 'Umum',
      isActive: true,
      joinDate: new Date().toISOString().split('T')[0],
      isFaceEnrolled: true,
      faceDescriptor: descriptor,
      faceEnrolledPhoto: photoUrl,
      faceEnrolledAt: nowIso,
      avatarUrl: photoUrl,
    };
    return fallbackUser;
  },

  resetMasterFace: async (userId: string): Promise<UserProfile> => {
    const users = hrmService.getUsers();
    const idx = users.findIndex((u) => u.id === userId);
    if (idx === -1) throw new Error('Karyawan tidak ditemukan');

    users[idx].isFaceEnrolled = false;
    users[idx].faceDescriptor = undefined;
    users[idx].faceEnrolledPhoto = undefined;
    users[idx].faceEnrolledAt = undefined;
    users[idx].avatarUrl = undefined;

    safeSetJson(STORAGE_KEYS.USERS, users);

    const currentUser = safeGetJson<UserProfile | null>(STORAGE_KEYS.CURRENT_USER, null);
    if (currentUser && currentUser.id === userId) {
      safeSetJson(STORAGE_KEYS.CURRENT_USER, users[idx]);
    }

    window.dispatchEvent(new Event('hrm_users_updated'));

    // Sync with PostgreSQL backend database
    try {
      await api.post(`/users/${userId}/reset-security`, { target: 'face' });
    } catch (err) {
      console.warn('[Biometrics] Backend face reset via reset-security warning:', err);
      try {
        await api.post(`/biometrics/reset/${userId}`, {});
      } catch (fallbackErr) {
        console.warn('[Biometrics] Backend face reset fallback error:', fallbackErr);
      }
    }

    return users[idx];
  },

  // ATTENDANCES
  getAttendances: (date?: string): AttendanceRecord[] => {
    hrmService.init();
    const diskRecords: AttendanceRecord[] = safeGetJson<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE, []);
    // Gabungkan foto beresolusi penuh dari memori RAM ke rekaman data lokal
    const baseSource = inMemoryAttendances.length > 0 ? inMemoryAttendances : diskRecords;
    const normalized: AttendanceRecord[] = baseSource.map((a: any) => normalizeAttendanceRecord(a));
    if (date) {
      const targetDate = normalizeDateString(date);
      return normalized.filter((a) => normalizeDateString(a.attendanceDate || (a as any).date) === targetDate);
    }
    return normalized;
  },

  getAttendanceRecords: (date?: string): AttendanceRecord[] => {
    return hrmService.getAttendances(date);
  },

  getAttendance: (date?: string): AttendanceRecord[] => {
    return hrmService.getAttendances(date);
  },

  getCurrentUser: (): UserProfile | null => {
    hrmService.init();
    return safeGetJson<UserProfile | null>(STORAGE_KEYS.CURRENT_USER, null);
  },

  getUserTodayAttendance: (userId: string): AttendanceRecord | undefined => {
    const today = getTodayDateStr();
    const yesterday = getYesterdayDateStr();

    const users = hrmService.getUsers();
    const u = users.find((x) => x.id === userId || x.email === userId || x.nip === userId);
    const validTargets = [userId, u?.id, u?.email, u?.nip].filter(Boolean);

    // Cari di daftar presensi hari ini dari database server
    const listToday = hrmService.getAttendances(today);
    let found = listToday.find((a) => {
      const aUser = a.userId || (a as any).user_id;
      const aDate = normalizeDateString(a.attendanceDate || a.date || (a as any).attendance_date);
      return validTargets.includes(aUser) && (!aDate || aDate === today);
    });

    // Cross-midnight Shift Guard: Jika hari ini belum ada, cari sesi aktif kemarin yang belum clock-out
    if (!found) {
      const listYesterday = hrmService.getAttendances(yesterday);
      found = listYesterday.find((a) => {
        const aUser = a.userId || (a as any).user_id;
        const hasIn = Boolean(a.clockIn || (a as any).clock_in);
        const hasOut = Boolean(a.clockOut || (a as any).clock_out);
        return validTargets.includes(aUser) && hasIn && !hasOut;
      });
    }

    if (found && (found.clockIn || found.clock_in)) {
      return normalizeAttendanceRecord(found);
    }

    return undefined;
  },

  saveAttendances: (attendances: AttendanceRecord[]): boolean => {
    return safeSetJson(STORAGE_KEYS.ATTENDANCE, attendances);
  },

  cleanupStorageQuota: () => {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.ATTENDANCE);
      if (raw && (raw.includes('data:image/') || raw.length > 250000)) {
        console.info('[HRM Storage] Local attendance cache exceeds safe size, cleaning up...');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const cleaned = sanitizeAttendanceRecords(parsed);
          safeSetJson(STORAGE_KEYS.ATTENDANCE, cleaned);
        }
      }

      const rawUsers = localStorage.getItem(STORAGE_KEYS.USERS);
      if (rawUsers && (rawUsers.includes('data:image/') || rawUsers.length > 150000)) {
        console.info('[HRM Storage] Local users cache contains heavy media or exceeds 150KB, sanitizing...');
        const parsedUsers = JSON.parse(rawUsers);
        if (Array.isArray(parsedUsers)) {
          const leanUsers = sanitizeUserRecords(parsedUsers);
          safeSetJson(STORAGE_KEYS.USERS, leanUsers);
        }
      }

      const rawSched = localStorage.getItem(STORAGE_KEYS.EMPLOYEE_SCHEDULES);
      if (rawSched && rawSched.length > 150000) {
        console.info('[HRM Storage] Local schedules cache exceeds 150KB, trimming to active window...');
        try {
          const parsed = JSON.parse(rawSched);
          if (Array.isArray(parsed)) {
            safeSetJson(STORAGE_KEYS.EMPLOYEE_SCHEDULES, parsed.slice(-200));
          }
        } catch {
          localStorage.removeItem(STORAGE_KEYS.EMPLOYEE_SCHEDULES);
        }
      }
    } catch (e) {
      console.warn('[HRM Storage] Auto-cleanup warning:', e);
    }
  },

  // ─── ANTI-FRAUD & SECURITY ENGINE ──────────────────────────────────────────
  getDeviceFingerprint: (): string => {
    let fp = localStorage.getItem('hrm_device_fingerprint');
    if (!fp) {
      const ua = navigator.userAgent;
      const screenRes = typeof window !== 'undefined' ? `${window.screen.width}x${window.screen.height}` : 'desktop';
      const rand = Math.random().toString(36).substring(2, 8).toUpperCase();
      fp = `DEV-${btoa(ua.slice(0, 10) + screenRes).replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toUpperCase()}-${rand}`;
      localStorage.setItem('hrm_device_fingerprint', fp);
    }
    return fp;
  },

  getDeviceModel: (): string => {
    if (typeof navigator === 'undefined') return 'Web Client';
    const ua = navigator.userAgent;
    if (/Android/i.test(ua)) return 'Android Device';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'Apple iOS Device';
    if (/Windows/i.test(ua)) return 'Windows PC';
    if (/Macintosh/i.test(ua)) return 'Mac OS Device';
    if (/Linux/i.test(ua)) return 'Linux Workstation';
    return 'Web Browser Device';
  },

  resetUserDeviceBinding: async (userId: string): Promise<boolean> => {
    // 1. Reset local state
    const users = hrmService.getUsers();
    const idx = users.findIndex((u) => u.id === userId);
    if (idx !== -1) {
      users[idx].registeredDeviceId = undefined;
      (users[idx] as any).deviceId = undefined;
      users[idx].deviceModel = undefined;
      (users[idx] as any).isDeviceBound = false;
      (users[idx] as any).deviceBoundAt = undefined;
      safeSetJson(STORAGE_KEYS.USERS, users);
      window.dispatchEvent(new Event('hrm_users_updated'));
    }

    // 2. Reset database state via backend API
    try {
      await api.post(`/users/${userId}/reset-security`, { target: 'device' });
      return true;
    } catch (err) {
      console.warn('[Security] Backend reset-security device error, trying fallback:', err);
      try {
        await api.post('/biometric/reset-device', { userId });
        return true;
      } catch (fallbackErr) {
        console.error('[Security] Backend reset-device fallback error:', fallbackErr);
        return false;
      }
    }
  },

  bindUserDevice: async (userId: string, deviceId?: string, deviceModel?: string): Promise<{ success: boolean; message?: string }> => {
    const currentDeviceId = deviceId || hrmService.getDeviceFingerprint();
    const currentDeviceModel = deviceModel || hrmService.getDeviceModel();

    // 1. Update local users cache
    const users = hrmService.getUsers();
    const idx = users.findIndex((u) => u.id === userId);
    if (idx !== -1) {
      users[idx].registeredDeviceId = currentDeviceId;
      (users[idx] as any).deviceId = currentDeviceId;
      users[idx].deviceModel = currentDeviceModel;
      (users[idx] as any).isDeviceBound = true;
      (users[idx] as any).deviceBoundAt = new Date().toISOString();
      safeSetJson(STORAGE_KEYS.USERS, users);
    }

    // 2. Update current logged-in user in session/localStorage
    const current = hrmService.getCurrentUser();
    if (current && (current.id === userId || current.nip === userId)) {
      current.registeredDeviceId = currentDeviceId;
      (current as any).deviceId = currentDeviceId;
      current.deviceModel = currentDeviceModel;
      (current as any).isDeviceBound = true;
      (current as any).deviceBoundAt = new Date().toISOString();
      safeSetJson(STORAGE_KEYS.CURRENT_USER, current);
      try {
        sessionStorage.setItem(STORAGE_KEYS.CURRENT_USER, JSON.stringify(current));
      } catch {}
    }

    window.dispatchEvent(new Event('hrm_users_updated'));

    // 3. Send to backend PostgreSQL API
    try {
      const res = await api.post<{ success: boolean; message?: string }>(`/users/${userId}/bind-device`, {
        deviceId: currentDeviceId,
        deviceModel: currentDeviceModel,
      });
      return { success: true, message: res?.message || 'Perangkat berhasil ditautkan ke akun Anda.' };
    } catch (err: any) {
      console.warn('[Security] Backend bind-device notice:', err.message || err);
      return { success: true, message: 'Perangkat berhasil ditautkan secara lokal.' };
    }
  },

  resetUserLocationLock: async (userId: string, adminName = 'Superadmin'): Promise<boolean> => {
    // 1. Reset local state
    const attendances = hrmService.getAttendances();
    let updated = false;
    attendances.forEach((a) => {
      if (a.userId === userId && (a.isLocked || a.isPerimeterBreached)) {
        a.isLocked = false;
        a.isPerimeterBreached = false;
        a.notes = (a.notes || '') + ' [Dispensasi Lokasi Atasan]';
        updated = true;
      }
    });
    if (updated) {
      hrmService.saveAttendances(attendances);
      window.dispatchEvent(new Event('hrm_attendance_updated'));
      window.dispatchEvent(new Event('hrm_data_updated'));
    }

    // 2. Call backend reset-security
    try {
      await api.post(`/users/${userId}/reset-security`, { target: 'location', adminName });
      return true;
    } catch (err) {
      console.warn('[Security] Backend reset location lock warning:', err);
      return false;
    }
  },

  resetUserSecurityAll: async (userId: string, adminName = 'Superadmin'): Promise<boolean> => {
    await hrmService.resetUserDeviceBinding(userId);
    await hrmService.resetMasterFace(userId);
    await hrmService.resetUserLocationLock(userId, adminName);
    try {
      await api.post(`/users/${userId}/reset-security`, { target: 'all', adminName });
      return true;
    } catch (err) {
      console.warn('[Security] Backend reset-security all error:', err);
      return false;
    }
  },

  // ─── OFFLINE SYNC QUEUE ENGINE (Blackout & Zero Quota Resilience) ────────────
  enqueueOfflineSync: (type: 'clock-in' | 'clock-out', payload: any): void => {
    try {
      const queueKey = 'hrm_offline_sync_queue';
      const queue = safeGetJson<Array<{ id: string; type: 'clock-in' | 'clock-out'; payload: any; timestamp: number }>>(
        queueKey,
        []
      );
      // Remove any pending duplicate for same user, date and type
      const filtered = queue.filter(
        (item) => !(item.type === type && item.payload?.userId === payload?.userId && item.payload?.date === payload?.date)
      );
      filtered.push({
        id: `offline-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        type,
        payload,
        timestamp: Date.now(),
      });
      localStorage.setItem(queueKey, JSON.stringify(filtered));
      console.log(`[OfflineQueue] Enqueued ${type} for user ${payload?.userId}. Pending in queue: ${filtered.length}`);
    } catch (err) {
      console.error('[OfflineQueue] Failed to enqueue offline item:', err);
    }
  },

  getOfflineQueueCount: (): number => {
    try {
      const queue = safeGetJson<any[]>('hrm_offline_sync_queue', []);
      return queue.length;
    } catch {
      return 0;
    }
  },

  syncOfflineQueue: async (): Promise<{ syncedCount: number; errors: string[] }> => {
    if (typeof window === 'undefined' || !navigator.onLine) {
      return { syncedCount: 0, errors: [] };
    }
    const queueKey = 'hrm_offline_sync_queue';
    const queue = safeGetJson<Array<{ id: string; type: 'clock-in' | 'clock-out'; payload: any; timestamp: number }>>(
      queueKey,
      []
    );
    if (queue.length === 0) return { syncedCount: 0, errors: [] };

    console.log(`[OfflineSync] Starting auto-flush of ${queue.length} offline attendance items...`);
    let syncedCount = 0;
    const remaining: typeof queue = [];
    const errors: string[] = [];

    for (const item of queue) {
      try {
        const endpoint = item.type === 'clock-in' ? '/attendances/clock-in' : '/attendances/clock-out';
        await api.post(endpoint, item.payload);
        syncedCount++;
        console.log(`[OfflineSync] Successfully flushed ${item.type} for user ${item.payload?.userId}`);
      } catch (err: any) {
        console.warn(`[OfflineSync] Retrying later for ${item.type}:`, err.message);
        remaining.push(item);
        errors.push(err.message);
      }
    }

    localStorage.setItem(queueKey, JSON.stringify(remaining));
    if (syncedCount > 0) {
      window.dispatchEvent(new Event('hrm_attendance_updated'));
      window.dispatchEvent(new Event('hrm_data_updated'));
      hrmService.syncWithBackend().catch(() => null);
    }
    return { syncedCount, errors };
  },

  changePassword: async (userId: string, oldPassword: string, newPassword: string): Promise<{ success: boolean; message?: string; error?: string }> => {
    try {
      const res = await api.post<{ success: boolean; message?: string; error?: string }>('/auth/change-password', {
        userId,
        oldPassword,
        newPassword,
      });
      if (res && res.success) {
        const users = hrmService.getUsers();
        const idx = users.findIndex((u) => u.id === userId);
        if (idx !== -1) {
          users[idx].password = newPassword;
          safeSetJson(STORAGE_KEYS.USERS, users);
        }
        const curr = hrmService.getCurrentUser();
        if (curr && curr.id === userId) {
          curr.password = newPassword;
          safeSetJson(STORAGE_KEYS.CURRENT_USER, curr);
        }
        window.dispatchEvent(new Event('hrm_users_updated'));
      }
      return res;
    } catch (err: any) {
      return { success: false, error: err.message || 'Gagal mengubah kata sandi' };
    }
  },

  resetPassword: async (userId: string, newPassword = 'password123'): Promise<{ success: boolean; message?: string; error?: string }> => {
    try {
      const res = await api.post<{ success: boolean; message?: string; error?: string }>(`/users/${userId}/reset-password`, {
        newPassword,
      });
      if (res && res.success) {
        const users = hrmService.getUsers();
        const idx = users.findIndex((u) => u.id === userId);
        if (idx !== -1) {
          users[idx].password = newPassword;
          safeSetJson(STORAGE_KEYS.USERS, users);
        }
        window.dispatchEvent(new Event('hrm_users_updated'));
      }
      return res;
    } catch (err: any) {
      return { success: false, error: err.message || 'Gagal mereset kata sandi' };
    }
  },

  getDynamicOfficeQrCode: (divisionId?: string): { code: string; expiresAt: number; remainingSeconds: number } => {
    const intervalSec = 10;
    const now = Date.now();
    const slot = Math.floor(now / (intervalSec * 1000));

    // Kode acak penggabungan angka dan huruf (tidak mudah ditebak, berubah tiap 10 detik)
    const generateSecureToken = (s: number, divId?: string): string => {
      let hash = 0x811c9dc5;
      const seedStr = `HRM_AUTH_SEC_${s}_${divId || 'HQ'}_2026_PERWIRA`;
      for (let i = 0; i < seedStr.length; i++) {
        hash ^= seedStr.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
      }
      const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
      let code = 'HRM-';
      let n = Math.abs(hash);
      for (let i = 0; i < 8; i++) {
        if (i === 4) code += '-';
        n = (n * 1664525 + 1013904223) >>> 0;
        code += chars[n % chars.length];
      }
      return code;
    };

    const token = generateSecureToken(slot, divisionId);
    const expiresAt = (slot + 1) * intervalSec * 1000;
    const remainingSeconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
    return { code: token, expiresAt, remainingSeconds };
  },

  validateDynamicOfficeQrCode: (scannedCode: string, divisionId?: string): boolean => {
    if (!scannedCode) return false;
    const intervalSec = 10;
    const now = Date.now();
    const currentSlot = Math.floor(now / (intervalSec * 1000));
    const cleanScanned = scannedCode.trim().toUpperCase();

    const generateSecureToken = (s: number, divId?: string): string => {
      let hash = 0x811c9dc5;
      const seedStr = `HRM_AUTH_SEC_${s}_${divId || 'HQ'}_2026_PERWIRA`;
      for (let i = 0; i < seedStr.length; i++) {
        hash ^= seedStr.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
      }
      const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
      let code = 'HRM-';
      let n = Math.abs(hash);
      for (let i = 0; i < 8; i++) {
        if (i === 4) code += '-';
        n = (n * 1664525 + 1013904223) >>> 0;
        code += chars[n % chars.length];
      }
      return code;
    };

    // Validasi slot sekarang dan 1 slot sebelumnya (toleransi jeda scan)
    for (let offset = 0; offset <= 1; offset++) {
      const slot = currentSlot - offset;
      const expected = generateSecureToken(slot, divisionId);
      if (cleanScanned === expected) return true;
    }
    return false;
  },

  recordClockIn: async (data: {
    userId: string;
    latitude?: number;
    longitude?: number;
    photoUrl?: string;
    cleanPhoto?: string;
    notes?: string;
    deviceId?: string;
    isMockSuspected?: boolean;
    securityFlags?: string[];
    biometricScore?: number;
    biometricMatch?: boolean;
    geofenceDistance?: number;
    geofenceValid?: boolean;
    isMockLocation?: boolean;
    shiftId?: string;
    shiftName?: string;
    isEmergencyOverride?: boolean;
    emergencyReason?: string;
  }): Promise<AttendanceRecord> => {
    const today = getTodayDateStr();
    const existing = hrmService.getUserTodayAttendance(data.userId);
    if (existing && existing.clockIn && !existing.clockOut) {
      throw new Error('Anda masih aktif dalam presensi shift saat ini. Silakan lakukan presensi pulang terlebih dahulu.');
    }

    const users = hrmService.getUsers();
    const userIdx = users.findIndex((u) => u.id === data.userId);
    if (userIdx === -1) throw new Error('Pengguna tidak ditemukan');
    const user = users[userIdx];

    const currentDeviceId = data.deviceId || hrmService.getDeviceFingerprint();
    const currentModel = hrmService.getDeviceModel();
    const flags = [...(data.securityFlags || [])];

    // Device Binding Enforcement (Anti Titip Absen)
    if (!user.registeredDeviceId) {
      // First time device registration
      user.registeredDeviceId = currentDeviceId;
      user.deviceModel = currentModel;
      users[userIdx] = user;
      safeSetJson(STORAGE_KEYS.USERS, users);
      flags.push('DEVICE_BOUND_INITIAL');
    } else if (user.registeredDeviceId === currentDeviceId) {
      flags.push('DEVICE_MATCH_OK');
    } else {
      // Device mismatch (possible account sharing)
      flags.push('DEVICE_MISMATCH_DETECTED');
    }

    if (data.biometricMatch === true) {
      flags.push('BIOMETRIC_1TO1_MATCH_VERIFIED');
    } else if (data.biometricMatch === false) {
      flags.push('BIOMETRIC_1TO1_MISMATCH_SUSPECTED');
    }

    if (data.geofenceValid === true) {
      flags.push(`GEOFENCE_VERIFIED_${Math.round(data.geofenceDistance || 0)}M`);
    } else if (data.geofenceValid === false) {
      flags.push(`GEOFENCE_BREACH_${Math.round(data.geofenceDistance || 0)}M`);
    }

    // Pengecualian 3 Petugas Lapangan Khusus (Muh Aslam Faisal, TAKDIR, LA UNGA SAMSI) & 2 Petugas Dukungan Direksi (Hasri. S & Ita Purnamasari)
    const isExemptFieldOfficer = isLeadershipSpecialFieldOfficer(user) || isExecutiveMobileSupportOfficer(user);

    // Validasi Pos OGS (Khusus Ceklok Pulang bagi karyawan biasa / divisi yang ditentukan)
    // Radius OGS disesuaikan ke 60m agar tidak bertabrakan dengan Segel 4/5 (jarak 207m) atau Timbangan 4/5 (jarak 205m)
    if (!isExemptFieldOfficer && typeof data.latitude === 'number' && typeof data.longitude === 'number') {
      const dOgs = geofenceService.calculateDistance(
        { lat: data.latitude, lng: data.longitude },
        { latitude: -4.787904, longitude: 119.613399 }
      );
      if (dOgs <= 60) {
        throw new Error('Presensi Masuk Ditolak: Titik Pos OGS hanya diizinkan untuk Ceklok Pulang (Presensi Keluar). Silakan lakukan presensi masuk di titik kantor divisi Anda.');
      }
    }

    // Evaluate Security Score
    let securityScore = 100;
    if (flags.includes('DEVICE_MISMATCH_DETECTED')) securityScore -= 35;
    if (flags.includes('BIOMETRIC_1TO1_MISMATCH_SUSPECTED')) securityScore -= 50;
    if (data.isMockSuspected || data.isMockLocation) securityScore -= 40;
    if (!data.photoUrl) securityScore -= 20;

    const shifts = hrmService.getShifts();
    const dailySchedule = hrmService.getEmployeeTodaySchedule(user.id, today);
    const resolvedShift = resolveEffectiveShift(user, shifts, dailySchedule);
    const userShift = resolvedShift;

    const activeStartTime = resolvedShift.startTime;
    const activeEndTime = resolvedShift.endTime;
    const activeShiftCode = dailySchedule ? dailySchedule.shiftCode : (resolvedShift.code || 'REG');
    const activeShiftName = resolvedShift.name;

    const now = new Date();
    const clockInStr = now.toTimeString().split(' ')[0];

    const effectiveTolerance = user.lateToleranceMinutes !== undefined
      ? user.lateToleranceMinutes
      : (resolvedShift.lateToleranceMinutes || 15);

    let notesText = data.notes || 'Presensi masuk terverifikasi sistem';
    if (dailySchedule && dailySchedule.isOff) {
      notesText = `[Jadwal Libur/OFF] ${notesText}`;
    }

    const latenessEval = calculateAttendanceLateness({
      clockInTime: clockInStr,
      shiftStartTime: activeStartTime,
      shiftEndTime: activeEndTime,
      lateToleranceMinutes: effectiveTolerance,
      isCrossDay: resolvedShift.isCrossDay,
      isOffDay: Boolean(dailySchedule?.isOff),
    });

    const status: AttendanceStatus = latenessEval.status;
    const lateMinutes = latenessEval.lateMinutes;

    const all = hrmService.getAttendances();
    const newRecord: AttendanceRecord = {
      id: existing ? existing.id : `att-${Date.now()}`,
      userId: user.id,
      userName: user.fullName,
      userNip: user.nip,
      userAvatar: user.avatarUrl,
      divisionName: user.divisionName || '-',
      attendanceDate: today,
      date: today as any,
      clockIn: clockInStr,
      latIn: data.latitude,
      longIn: data.longitude,
      photoIn: (typeof data.photoUrl === 'string' && data.photoUrl.startsWith('data:image/')) ? undefined : data.photoUrl,
      clockInPhoto: (typeof data.photoUrl === 'string' && data.photoUrl.startsWith('data:image/')) ? undefined : (data.photoUrl as any),
      status,
      lateMinutes,
      earlyLeavingMinutes: 0,
      workDurationMinutes: 0,
      notes: notesText,
      shiftId: dailySchedule?.shiftId || resolvedShift?.id || user.shiftId,
      shiftCode: activeShiftCode,
      shiftName: activeShiftName,
      deviceId: currentDeviceId,
      isMockSuspected: Boolean(data.isMockSuspected || data.isMockLocation),
      securityScore: Math.max(0, securityScore),
      securityFlags: flags,
      biometricScore: data.biometricScore,
      biometricMatch: data.biometricMatch,
      geofenceDistance: data.geofenceDistance,
      geofenceValid: data.geofenceValid,
      isMockLocation: data.isMockLocation,
    };

    // Push clock-in to PostgreSQL backend API
    const clockInPayload = {
      userId: user.id,
      date: today,
      time: clockInStr,
      photo: data.photoUrl,
      cleanPhoto: data.cleanPhoto,
      latitude: data.latitude,
      longitude: data.longitude,
      status,
      lateMinutes,
      notes: notesText,
      biometricScore: data.biometricScore,
      biometricMatch: data.biometricMatch,
      geofenceDistance: data.geofenceDistance,
      geofenceValid: data.geofenceValid,
      isMockLocation: data.isMockLocation,
      securityFlags: flags,
      deviceId: currentDeviceId,
      deviceModel: currentModel,
      shiftId: (() => {
        const isUuid = (id?: string) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
        if (isUuid(data.shiftId)) return data.shiftId;
        if (isUuid(dailySchedule?.shiftId)) return dailySchedule.shiftId;
        if (isUuid(resolvedShift?.id)) return resolvedShift.id;
        if (dailySchedule) return undefined;
        if (isUuid(userShift?.id)) return userShift.id;
        if (isUuid(user?.shiftId)) return user.shiftId;
        return undefined;
      })(),
      shiftName: data.shiftName || (data as any).shiftName || activeShiftName,
      isEmergencyOverride: Boolean(data.isEmergencyOverride),
      emergencyReason: data.emergencyReason,
    };

    // ⚡ STRICT SERVER-AUTHORITATIVE (SSOT):
    // Presensi HANYA diakui sah jika PostgreSQL Server merespons sukses (HTTP 200).
    // Jika server gagal, lempar error seketika agar karyawan sadar presensi belum masuk!
    let dbRecord: any = null;
    try {
      const response = await api.post<any>('/attendances/clock-in', clockInPayload);
      dbRecord = response?.data?.data || response?.data || response?.attendance;
      if (!dbRecord || (!dbRecord.id && response?.success === false)) {
        throw new Error(response?.data?.error || response?.error || 'Server tidak mengembalikan ID presensi yang sah');
      }
    } catch (err: any) {
      console.error('[Attendance Server Error]', err);
      const serverErrMsg = err.data?.error || err.response?.data?.error || err.message;
      throw new Error(serverErrMsg || 'Gagal menyimpan presensi ke database server pusat. Silakan periksa koneksi internet Anda dan coba lagi.');
    }

    const confirmedRecord = normalizeAttendanceRecord(dbRecord || newRecord);
    confirmedRecord.photoIn = data.photoUrl || confirmedRecord.photoIn;
    confirmedRecord.clockInPhoto = (data.photoUrl || confirmedRecord.clockInPhoto) as any;

    const existingIdx = all.findIndex((a) => a.id === confirmedRecord.id || (a.userId === user.id && a.date === today));
    if (existingIdx !== -1) {
      all[existingIdx] = confirmedRecord;
    } else {
      all.unshift(confirmedRecord);
    }

    const memIdx = inMemoryAttendances.findIndex((m) => m.id === confirmedRecord.id || (m.userId === user.id && m.date === today));
    if (memIdx !== -1) inMemoryAttendances[memIdx] = confirmedRecord;
    else inMemoryAttendances.unshift(confirmedRecord);

    hrmService.saveAttendances(all);
    window.dispatchEvent(new Event('hrm_attendance_updated'));
    window.dispatchEvent(new Event('hrm_data_updated'));

    return confirmedRecord;
  },

  recordClockOut: async (data: {
    userId: string;
    latitude?: number;
    longitude?: number;
    photoUrl?: string;
    cleanPhoto?: string;
    notes?: string;
    deviceId?: string;
    isMockSuspected?: boolean;
    securityFlags?: string[];
    biometricScore?: number;
    biometricMatch?: boolean;
    geofenceDistance?: number;
    geofenceValid?: boolean;
    isMockLocation?: boolean;
    isEmergencyOvertime?: boolean;
    emergencyOvertimeHours?: number;
    emergencyOvertimeReason?: string;
  }): Promise<AttendanceRecord> => {
    const existing = hrmService.getUserTodayAttendance(data.userId);
    if (!existing || !existing.clockIn) {
      throw new Error('Anda belum melakukan presensi masuk hari ini');
    }
    if (existing.clockOut) {
      throw new Error('Anda sudah melakukan presensi pulang hari ini');
    }

    if (existing.isLocked || existing.isPerimeterBreached) {
      throw new Error('Presensi Pulang Terkunci: Terdeteksi pelanggaran perimeter kerja (meninggalkan area kerja saat jam kantor tanpa izin resmi). Presensi checkout dibekukan demi integritas audit.');
    }

    const currentDeviceId = data.deviceId || hrmService.getDeviceFingerprint();
    const flags = existing.securityFlags ? [...existing.securityFlags] : [];
    if (data.securityFlags) {
      data.securityFlags.forEach((f) => {
        if (!flags.includes(f)) flags.push(f);
      });
    }

    const users = hrmService.getUsers();
    const user = users.find((u) => u.id === data.userId);
    if (user && user.registeredDeviceId && user.registeredDeviceId !== currentDeviceId) {
      flags.push('CLOCKOUT_DEVICE_MISMATCH');
    }

    if (data.biometricMatch === true) {
      flags.push('BIOMETRIC_CLOCKOUT_MATCH_VERIFIED');
    }

    if (data.geofenceValid === true) {
      flags.push(`GEOFENCE_OUT_VERIFIED_${Math.round(data.geofenceDistance || 0)}M`);
    }

    const now = new Date();
    const clockOutStr = now.toTimeString().split(' ')[0];

    const [inH, inM] = existing.clockIn.split(':').map(Number);
    const inTotalMins = inH * 60 + inM;
    const outTotalMins = now.getHours() * 60 + now.getMinutes();
    let durationMins = outTotalMins - inTotalMins;
    if (durationMins < 0) {
      // Cross-midnight shift (misal masuk 22:30 WITA dan pulang 07:30 WITA)
      durationMins = (outTotalMins + 1440) - inTotalMins;
    }
    durationMins = Math.max(0, durationMins);

    const all = hrmService.getAttendances();
    const idx = all.findIndex((a) => a.id === existing.id);

    existing.clockOut = clockOutStr;
    existing.latOut = data.latitude;
    existing.longOut = data.longitude;
    existing.photoOut = (typeof data.photoUrl === 'string' && data.photoUrl.startsWith('data:image/')) ? undefined : data.photoUrl;
    (existing as any).clockOutPhoto = (typeof data.photoUrl === 'string' && data.photoUrl.startsWith('data:image/')) ? undefined : data.photoUrl;
    (existing as any).date = existing.attendanceDate;
    existing.workDurationMinutes = durationMins;
    if (data.notes) existing.notes = (existing.notes ? existing.notes + ' | ' : '') + data.notes;
    existing.securityFlags = flags;
    if (data.isMockSuspected || data.isMockLocation) existing.isMockSuspected = true;
    if (data.biometricScore != null) existing.biometricScore = data.biometricScore;
    if (data.biometricMatch != null) existing.biometricMatch = data.biometricMatch;
    if (data.geofenceDistance != null) existing.geofenceDistance = data.geofenceDistance;
    if (data.geofenceValid != null) existing.geofenceValid = data.geofenceValid;
    if (data.isMockLocation != null) existing.isMockLocation = data.isMockLocation;

    // Push clock-out to PostgreSQL backend API
    const clockOutPayload = {
      userId: existing.userId,
      date: existing.attendanceDate,
      time: clockOutStr,
      photo: data.photoUrl,
      cleanPhoto: data.cleanPhoto,
      latitude: data.latitude,
      longitude: data.longitude,
      earlyLeavingMinutes: existing.earlyLeavingMinutes || 0,
      workDurationMinutes: durationMins,
      biometricScore: data.biometricScore,
      biometricMatch: data.biometricMatch,
      geofenceDistance: data.geofenceDistance,
      geofenceValid: data.geofenceValid,
      isMockLocation: data.isMockLocation,
      securityFlags: flags,
      deviceId: currentDeviceId,
      deviceModel: hrmService.getDeviceModel(),
      isEmergencyOvertime: data.isEmergencyOvertime,
      emergencyOvertimeHours: data.emergencyOvertimeHours,
      emergencyOvertimeReason: data.emergencyOvertimeReason,
    };

    // ⚡ STRICT SERVER-AUTHORITATIVE (SSOT):
    // Presensi Pulang HANYA sah jika PostgreSQL Server merespons sukses (HTTP 200).
    let dbRecord: any = null;
    try {
      const response = await api.post<any>('/attendances/clock-out', clockOutPayload);
      dbRecord = response?.data?.data || response?.data || response?.attendance;
      if (!dbRecord && response?.success === false) {
        throw new Error(response?.data?.error || response?.error || 'Server menolak presensi pulang');
      }
    } catch (err: any) {
      console.error('[Attendance Clock-Out Server Error]', err);
      const serverErrMsg = err.data?.error || err.response?.data?.error || err.message;
      throw new Error(serverErrMsg || 'Gagal menyimpan presensi pulang ke database server pusat. Silakan periksa koneksi internet Anda dan coba lagi.');
    }

    const confirmedRecord = normalizeAttendanceRecord(dbRecord || {
      ...existing,
      clockOut: clockOutStr,
      photoOut: data.photoUrl,
      clockOutPhoto: data.photoUrl as any,
      workDurationMinutes: durationMins,
    });
    if (data.photoUrl) {
      confirmedRecord.photoOut = data.photoUrl;
      confirmedRecord.clockOutPhoto = data.photoUrl as any;
    }

    const existingIdx = all.findIndex((a) => a.id === confirmedRecord.id || (a.userId === existing.userId && a.date === existing.attendanceDate));
    if (existingIdx !== -1) {
      all[existingIdx] = confirmedRecord;
    } else {
      all.unshift(confirmedRecord);
    }

    const memIdx = inMemoryAttendances.findIndex((m) => m.id === confirmedRecord.id || (m.userId === existing.userId && m.date === existing.attendanceDate));
    if (memIdx !== -1) inMemoryAttendances[memIdx] = confirmedRecord;
    else inMemoryAttendances.unshift(confirmedRecord);

    hrmService.saveAttendances(all);
    window.dispatchEvent(new Event('hrm_attendance_updated'));
    window.dispatchEvent(new Event('hrm_data_updated'));

    return confirmedRecord;
  },

  // ─── PWA & FIELD SENTINEL REAL-TIME ATTENDANCE ENGINE ───
  recordAttendance: async (data: {
    userId: string;
    date?: string;
    clockIn?: string;
    clockOut?: string;
    status?: AttendanceStatus;
    lateMinutes?: number;
    clockInPhoto?: string;
    clockOutPhoto?: string;
    cleanPhoto?: string;
    latitude?: number;
    longitude?: number;
    locationName?: string;
    biometricConfidence?: number;
    isVerifiedBiometric?: boolean;
    notes?: string;
    isEmergencyOvertime?: boolean;
    emergencyOvertimeHours?: number;
    emergencyOvertimeReason?: string;
    shiftId?: string;
    shiftName?: string;
    isEmergencyOverride?: boolean;
    emergencyReason?: string;
  }): Promise<AttendanceRecord> => {
    const today = data.date || getTodayDateStr();
    const existing = hrmService.getUserTodayAttendance(data.userId);

    // Deteksi aksi Clock-Out: jika ada foto pulang, atau jika user sudah clockIn dan ada permintaan clockOut
    const isClockOut = Boolean(
      data.clockOutPhoto ||
      (existing?.clockIn && !existing?.clockOut && data.clockOut && data.clockOut !== existing.clockIn)
    );

    if (isClockOut) {
      if (existing && !existing.clockOut) {
        return await hrmService.recordClockOut({
          userId: data.userId,
          latitude: data.latitude,
          longitude: data.longitude,
          photoUrl: data.clockOutPhoto,
          cleanPhoto: data.cleanPhoto,
          notes: data.notes || (data.locationName ? `[Pos: ${data.locationName}]` : undefined),
          biometricScore: data.biometricConfidence,
          biometricMatch: data.isVerifiedBiometric,
          geofenceValid: true,
          isEmergencyOvertime: data.isEmergencyOvertime,
          emergencyOvertimeHours: data.emergencyOvertimeHours,
          emergencyOvertimeReason: data.emergencyOvertimeReason,
        });
      }
      // Jika existing sudah memiliki clockOut, kembalikan existing (cegah jatuh ke recordClockIn)
      if (existing && existing.clockOut) {
        return existing;
      }
    }

    if (existing && existing.clockIn && !existing.clockOut && !data.clockOutPhoto) {
      // GUARD: Jangan diam-diam mengembalikan objek presensi cached tanpa memastikan server.
      // Jika hanya pembaruan foto, coba sinkronkan; jika tidak, lempar error agar UI tidak menampilkan sukses palsu.
      if (data.clockInPhoto) {
        existing.clockInPhoto = data.clockInPhoto as any;
        existing.photoIn = data.clockInPhoto;
        const all = hrmService.getAttendances();
        const idx = all.findIndex((a) => a.id === existing.id);
        if (idx !== -1) all[idx] = existing;
        const memIdx = inMemoryAttendances.findIndex((m) => m.id === existing.id);
        if (memIdx !== -1) inMemoryAttendances[memIdx] = existing;
        else inMemoryAttendances.unshift(existing);
        hrmService.saveAttendances(all);
        window.dispatchEvent(new Event('hrm_attendance_updated'));
      }
      throw new Error('Presensi masuk sudah tercatat hari ini; tidak ada clock-in baru yang dikirim ke server.');
    }

    // Jika karyawan sudah menyelesaikan shift hari ini (clockOut sudah tercatat)
    // Cegah presensi masuk duplikat / tidak sengaja kecuali ada opsi eksplisit tugas darurat atau shift lanjutan
    if (existing && existing.clockOut && !data.isEmergencyOverride && !data.isEmergencyOvertime && !data.shiftId) {
      console.warn('[recordAttendance] Shift hari ini sudah selesai (clockOut sudah ada). Mencegah clock-in duplikat.');
      throw new Error('Shift hari ini sudah selesai (clock-out sudah tercatat); tidak ada clock-in baru.');
    }

    return await hrmService.recordClockIn({
      userId: data.userId,
      latitude: data.latitude,
      longitude: data.longitude,
      photoUrl: data.clockInPhoto,
      cleanPhoto: data.cleanPhoto,
      notes: data.notes || (data.locationName ? `[Pos: ${data.locationName}]` : undefined),
      biometricScore: data.biometricConfidence,
      biometricMatch: data.isVerifiedBiometric,
      geofenceValid: true,
      shiftId: data.shiftId,
      shiftName: data.shiftName,
      isEmergencyOverride: data.isEmergencyOverride,
      emergencyReason: data.emergencyReason,
    });
  },

  // ─── PWA BREAK STATUS TOGGLE ───
  setEmployeeBreakStatus: async (
    userId: string,
    attendanceId?: string,
    nextState: boolean = true,
    startTimeStr?: string
  ): Promise<AttendanceRecord> => {
    if (nextState) {
      return hrmService.startBreakTime(userId);
    } else {
      return hrmService.endBreakTime(userId);
    }
  },

  // ─── PWA EMERGENCY LEAVE SUBMISSION ───
  recordEarlyLeaveEmergency: async (data: {
    userId: string;
    attendanceId?: string;
    reason: string;
    clockOutTime?: string;
    category?: string;
    photoUrl?: string;
    latitude?: number;
    longitude?: number;
  }): Promise<AttendanceRecord> => {
    return hrmService.recordEarlyLeave({
      userId: data.userId,
      category: (data.category as any) || 'darurat_keluarga',
      reason: data.reason,
      photoUrl: data.photoUrl,
      latitude: data.latitude,
      longitude: data.longitude,
    });
  },

  // ─── USER PASSWORD UPDATE ───
  updateUserPassword: async (userId: string, newPassword: string): Promise<boolean> => {
    try {
      await api.post('/auth/change-password', { userId, newPassword });
    } catch (err) {
      console.warn('[Change Password API Warning]', err);
    }
    const users = hrmService.getUsers();
    const idx = users.findIndex((u) => u.id === userId);
    if (idx !== -1) {
      users[idx].password = newPassword;
      safeSetJson(STORAGE_KEYS.USERS, users);
    }
    const cur = safeGetJson<UserProfile | null>(STORAGE_KEYS.CURRENT_USER, null);
    if (cur && cur.id === userId) {
      cur.password = newPassword;
      safeSetJson(STORAGE_KEYS.CURRENT_USER, cur);
    }
    return true;
  },

  // ─── REKOMENDASI 1: Self-Service Pulang Awal Darurat (Mandiri Tanpa Approval) ───
  recordEarlyLeave: (data: {
    userId: string;
    category: 'sakit_mendadak' | 'darurat_keluarga' | 'tugas_luar' | 'lainnya' | string;
    reason: string;
    latitude?: number;
    longitude?: number;
    photoUrl?: string;
    biometricScore?: number;
    biometricMatch?: boolean;
    geofenceDistance?: number;
    geofenceValid?: boolean;
  }): AttendanceRecord => {
    const existing = hrmService.getUserTodayAttendance(data.userId);
    if (!existing || !existing.clockIn) {
      throw new Error('Anda belum melakukan presensi masuk hari ini');
    }
    if (existing.clockOut) {
      throw new Error('Anda sudah melakukan presensi pulang hari ini');
    }

    const now = new Date();
    const clockOutStr = now.toTimeString().split(' ')[0];
    const [inH, inM] = existing.clockIn.split(':').map(Number);
    const inTotalMins = inH * 60 + inM;
    const outTotalMins = now.getHours() * 60 + now.getMinutes();
    let durationMins = outTotalMins - inTotalMins;
    if (durationMins < 0) {
      // Cross-midnight shift (misal masuk 22:30 WITA dan pulang 07:30 WITA)
      durationMins = (outTotalMins + 1440) - inTotalMins;
    }
    durationMins = Math.max(0, durationMins);

    const all = hrmService.getAttendances();
    const idx = all.findIndex((a) => a.id === existing.id);

    existing.clockOut = clockOutStr;
    existing.latOut = data.latitude;
    existing.longOut = data.longitude;
    existing.photoOut = (typeof data.photoUrl === 'string' && data.photoUrl.startsWith('data:image/')) ? undefined : data.photoUrl;
    (existing as any).clockOutPhoto = (typeof data.photoUrl === 'string' && data.photoUrl.startsWith('data:image/')) ? undefined : data.photoUrl;
    existing.workDurationMinutes = durationMins;
    existing.isEarlyLeave = true;
    existing.earlyLeaveCategory = data.category;
    existing.earlyLeaveReason = data.reason;
    existing.isLocked = false;
    existing.isPerimeterBreached = false;
    existing.notes = (existing.notes ? existing.notes + ' | ' : '') + `[PULANG AWAL DARURAT: ${data.category.toUpperCase()}] ${data.reason}`;

    if (data.biometricScore != null) existing.biometricScore = data.biometricScore;
    if (data.biometricMatch != null) existing.biometricMatch = data.biometricMatch;
    if (data.geofenceDistance != null) existing.geofenceDistance = data.geofenceDistance;
    if (data.geofenceValid != null) existing.geofenceValid = data.geofenceValid;

    all[idx] = existing;

    const memRec = {
      ...existing,
      photoOut: data.photoUrl,
      clockOutPhoto: data.photoUrl as any,
    };
    const memIdx = inMemoryAttendances.findIndex((m) => m.id === existing.id);
    if (memIdx !== -1) inMemoryAttendances[memIdx] = memRec;
    else inMemoryAttendances.unshift(memRec);

    hrmService.saveAttendances(all);
    window.dispatchEvent(new Event('hrm_attendance_updated'));
    window.dispatchEvent(new Event('hrm_data_updated'));

    const payload = {
      userId: existing.userId,
      date: existing.attendanceDate,
      time: clockOutStr,
      category: data.category,
      reason: data.reason,
      latitude: data.latitude,
      longitude: data.longitude,
      photo: data.photoUrl,
      workDurationMinutes: durationMins,
      biometricScore: data.biometricScore,
      biometricMatch: data.biometricMatch,
      geofenceDistance: data.geofenceDistance,
      geofenceValid: data.geofenceValid,
    };

    api.post('/attendances/early-leave', payload).catch((err) => {
      console.warn('[Early Leave] Push to backend failed, queuing offline:', err);
      hrmService.enqueueOfflineSync('early-leave', payload);
    });

    return existing;
  },

  // ─── REKOMENDASI BARU: Pelaporan Keluar Area / Klarifikasi Ceklok Pulang Mandiri ───
  submitBreachReport: async (data: {
    userId: string;
    notes: string;
    latitude?: number;
    longitude?: number;
  }): Promise<{ success: boolean; message: string; clockOut?: string }> => {
    try {
      const res = await fetch('/api/attendances/submit-breach-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      const result = await res.json();
      if (!result.success) {
        throw new Error(result.error || 'Gagal mengirim laporan keluar area');
      }

      // Update local storage / in memory attendance
      const existing = hrmService.getUserTodayAttendance(data.userId);
      if (existing) {
        existing.clockOut = result.clockOut || existing.clockOut;
        existing.isLocked = false;
        existing.isPerimeterBreached = false;
        existing.notes = (existing.notes ? existing.notes + ' | ' : '') + `[PELAPORAN KELUAR AREA: ${data.notes}]`;
        (existing as any).breachReportNotes = data.notes;
        (existing as any).autoClosedType = 'BREACH_SELF_REPORTED';

        const all = hrmService.getAttendances();
        const idx = all.findIndex((a) => a.id === existing.id);
        if (idx !== -1) all[idx] = existing;
        hrmService.saveAttendances(all);

        window.dispatchEvent(new Event('hrm_attendance_updated'));
        window.dispatchEvent(new Event('hrm_data_updated'));
      }

      return result;
    } catch (err: any) {
      console.error('[submitBreachReport Error]:', err);
      throw err;
    }
  },

  // ─── REKOMENDASI 3: Remote Unlock Kepulangan oleh Admin / Korlap ───
  remoteUnlockAttendance: (userId: string, unlockedByName: string, reason?: string): boolean => {
    const existing = hrmService.getUserTodayAttendance(userId);
    if (!existing) {
      console.warn('[Remote Unlock] Presensi user hari ini tidak ditemukan:', userId);
      return false;
    }

    const all = hrmService.getAttendances();
    const idx = all.findIndex((a) => a.id === existing.id);
    if (idx === -1) return false;

    existing.isRemoteUnlocked = true;
    existing.remoteUnlockedBy = unlockedByName;
    existing.remoteUnlockedAt = new Date().toISOString();
    existing.isLocked = false;
    existing.isPerimeterBreached = false;
    if (reason) {
      existing.notes = (existing.notes ? existing.notes + ' | ' : '') + `[REMOTE UNLOCK oleh ${unlockedByName}]: ${reason}`;
    }

    all[idx] = existing;
    hrmService.saveAttendances(all);
    window.dispatchEvent(new Event('hrm_attendance_updated'));
    window.dispatchEvent(new Event('hrm_data_updated'));

    api.post('/attendances/remote-unlock', {
      userId,
      date: existing.attendanceDate,
      unlockedBy: unlockedByName,
      reason: reason || 'Izin kepulangan disetujui / dibuka oleh pimpinan/korlap',
    }).catch((err) => {
      console.warn('[Remote Unlock] Backend push failed:', err);
    });

    return true;
  },

  // ─── FITUR JAM ISTIRAHAT (1 Hour Break Time Policy) ───
  startBreakTime: (userId: string): AttendanceRecord => {
    const existing = hrmService.getUserTodayAttendance(userId);
    if (!existing || !existing.clockIn) {
      throw new Error('Anda belum melakukan presensi masuk');
    }
    if (existing.clockOut) {
      throw new Error('Anda sudah melakukan presensi pulang');
    }

    const all = hrmService.getAttendances();
    const idx = all.findIndex((a) => a.id === existing.id);

    const nowIso = new Date().toISOString();
    existing.isOnBreak = true;
    existing.breakStartTime = nowIso;
    all[idx] = existing;

    hrmService.saveAttendances(all);
    window.dispatchEvent(new Event('hrm_attendance_updated'));
    window.dispatchEvent(new Event('hrm_data_updated'));

    api.post('/attendances/break/start', {
      userId,
      date: existing.attendanceDate,
      startTime: nowIso,
    }).catch((err) => {
      console.warn('[Break Start] Backend warning:', err);
    });

    return existing;
  },

  endBreakTime: (userId: string): AttendanceRecord => {
    const existing = hrmService.getUserTodayAttendance(userId);
    if (!existing || !existing.isOnBreak) {
      throw new Error('Anda tidak sedang dalam masa istirahat');
    }

    const all = hrmService.getAttendances();
    const idx = all.findIndex((a) => a.id === existing.id);

    const now = new Date();
    const nowIso = now.toISOString();
    let durationMins = 0;
    if (existing.breakStartTime) {
      const startMs = new Date(existing.breakStartTime).getTime();
      durationMins = Math.max(0, Math.round((now.getTime() - startMs) / 60000));
    }

    const lateMins = Math.max(0, durationMins - 60);

    existing.isOnBreak = false;
    existing.breakEndTime = nowIso;
    existing.breakDurationMinutes = (existing.breakDurationMinutes || 0) + durationMins;
    existing.breakLateMinutes = lateMins;
    if (lateMins > 0) {
      existing.notes = (existing.notes ? existing.notes + ' | ' : '') + `[Terlambat Masuk Istirahat ${lateMins} Menit]`;
    }
    all[idx] = existing;

    hrmService.saveAttendances(all);
    window.dispatchEvent(new Event('hrm_attendance_updated'));
    window.dispatchEvent(new Event('hrm_data_updated'));

    api.post('/attendances/break/end', {
      userId,
      date: existing.attendanceDate,
      endTime: nowIso,
      durationMinutes: durationMins,
    }).catch((err) => {
      console.warn('[Break End] Backend warning:', err);
    });

    return existing;
  },

  // Get user's effective work location based on their division or headquarters
  getUserWorkLocation: (
    userId: string
  ): {
    latitude: number;
    longitude: number;
    radiusMeters: number;
    locationName: string;
    divisionName: string;
  } => {
    const user = hrmService.getUsers().find((u) => u.id === userId);
    const divisions = hrmService.getDivisions();
    const office = hrmService.getOfficeLocation();

    if (user && user.divisionId) {
      const div = divisions.find((d) => d.id === user.divisionId);
      if (div && typeof div.latitude === 'number' && typeof div.longitude === 'number') {
        return {
          latitude: div.latitude,
          longitude: div.longitude,
          radiusMeters: div.radiusMeters || 150,
          locationName: div.locationName || `Gedung Divisi ${div.name}`,
          divisionName: div.name,
        };
      }
    }

    return {
      latitude: office.latitude,
      longitude: office.longitude,
      radiusMeters: office.radiusMeters || 150,
      locationName: office.name,
      divisionName: user?.divisionName || 'Pusat',
    };
  },

  // Auto-lock attendances for employees who forgot to selfie checkout
  autoLockExpiredAttendances: (): number => {
    const today = getTodayDateStr();
    const attendances = hrmService.getAttendances(today);
    const users = hrmService.getUsers();
    const shifts = hrmService.getShifts();
    const now = new Date();
    const currentMins = now.getHours() * 60 + now.getMinutes();

    let lockedCount = 0;
    const all = hrmService.getAttendances();

    attendances.forEach((att) => {
      if (att.clockIn && !att.clockOut) {
        const user = users.find((u) => u.id === att.userId);
        const shift = shifts.find((s) => s.id === user?.shiftId) || shifts[0];
        const dailySchedule = hrmService.getEmployeeTodaySchedule(att.userId, today);
        const resolvedShift = resolveEffectiveShift(user, shifts, dailySchedule);
        const activeStartTime = dailySchedule && !dailySchedule.isOff ? dailySchedule.startTime : (resolvedShift.startTime || shift.startTime || '07:30');
        const activeEndTime = dailySchedule && !dailySchedule.isOff ? dailySchedule.endTime : (resolvedShift.endTime || shift.endTime || '16:30');
        const [startH, startM] = activeStartTime.split(':').map(Number);
        const [endH, endM] = activeEndTime.split(':').map(Number);
        const shiftStartMins = (startH || 0) * 60 + (startM || 0);
        const shiftEndMins = (endH || 0) * 60 + (endM || 0);
        const isCrossDay = Boolean(dailySchedule?.isNightShift || resolvedShift?.isCrossDay || shiftEndMins < shiftStartMins);

        // Shift lintas hari (Shift III malam: 22:30 - 07:30) DILARANG KERAS dikunci di malam tanggal berjalan H!
        // Jam dinas baru selesai besok pagi (H+1) pada pk 07:30 WITA
        if (isCrossDay && currentMins >= shiftStartMins - 120) {
          return;
        }

        // Check if user has an approved overtime today
        const ot = hrmService.getUserTodayApprovedOvertime(att.userId, today);
        let allowedEndMins = shiftEndMins;
        if (ot && ot.endTime) {
          const [otH, otM] = ot.endTime.split(':').map(Number);
          allowedEndMins = otH * 60 + otM;
        }

        // Tolerance: 90 minutes after allowed end time
        if (currentMins >= allowedEndMins + 90) {
          const idx = all.findIndex((a) => a.id === att.id);
          if (idx !== -1) {
            const clockOutTime = ot && ot.endTime ? ot.endTime + ':00' : activeEndTime + ':00';
            const [inH, inM] = att.clockIn.split(':').map(Number);
            const inMins = inH * 60 + inM;
            const duration = Math.max(0, allowedEndMins - inMins);

            const flags = att.securityFlags ? [...att.securityFlags] : [];
            flags.push('AUTO_CLOCKOUT_FORGOTTEN_SELFIE');

            all[idx] = {
              ...all[idx],
              clockOut: clockOutTime,
              workDurationMinutes: duration,
              securityFlags: flags,
              notes: (all[idx].notes ? all[idx].notes + ' | ' : '') + 'Terkunci otomatis oleh sistem (lupa selfie checkout)',
            };

            lockedCount++;

            // Send notification to employee
            hrmService.addNotification({
              userId: att.userId,
              recipientRole: 'karyawan',
              title: 'Kepulangan Terkunci Otomatis',
              message: `Anda tidak melakukan selfie checkout pada hari ini. Sistem telah mengunci jam pulang Anda pada pukul ${clockOutTime.slice(0, 5)} WIB secara otomatis.`,
              type: 'warning',
              metadata: {
                attendanceId: att.id,
                date: today,
              },
            });
          }
        }
      }
    });

    if (lockedCount > 0) {
      hrmService.saveAttendances(all);
      window.dispatchEvent(new Event('hrm_attendance_updated'));
    }

    return lockedCount;
  },

  // LEAVE REQUESTS
  getLeaves: (): LeaveRequest[] => {
    hrmService.init();
    const leaves = safeGetJson<LeaveRequest[]>(STORAGE_KEYS.LEAVES, []);
    const users = hrmService.getUsers();
    return leaves.map((l) => {
      if (!l.userName || l.userName === 'Karyawan' || !l.userNip) {
        const u = users.find((usr) => usr.id === l.userId || usr.email === l.userId || usr.nip === l.userId);
        if (u) {
          return {
            ...l,
            userName: l.userName && l.userName !== 'Karyawan' ? l.userName : u.fullName,
            userNip: l.userNip || u.nip,
            divisionName: l.divisionName && l.divisionName !== '-' ? l.divisionName : (u.divisionName || u.division || '-'),
          };
        }
      }
      return l;
    });
  },

  getLeaveRequests: (): LeaveRequest[] => {
    return hrmService.getLeaves();
  },

  getUserLeaves: (userId: string): LeaveRequest[] => {
    return hrmService.getLeaves().filter((l) => l.userId === userId);
  },

  createLeaveRequest: async (req: {
    userId: string;
    userName?: string;
    userNip?: string;
    divisionName?: string;
    leaveType: LeaveRequest['leaveType'];
    startDate: string;
    endDate: string;
    reason: string;
    attachmentUrl?: string;
    substituteId?: string;
    substituteName?: string;
    substituteNip?: string;
  }): Promise<LeaveRequest> => {
    let user = hrmService.getUsers().find((u) => u.id === req.userId || u.nip === req.userId);
    if (!user) {
      user = {
        id: req.userId,
        fullName: req.userName || 'Karyawan',
        nip: req.userNip || '',
        divisionName: req.divisionName || '-',
      } as any;
    }

    if (!req.reason || !req.reason.trim()) {
      throw new Error('Alasan pengajuan wajib diisi');
    }

    if (!req.attachmentUrl || !req.attachmentUrl.trim()) {
      throw new Error('Semua pengajuan cuti, izin, dan sakit WAJIB melampirkan foto bukti pendukung');
    }

    // Cooldown Anti-Spam / Anti-Duplikat Pengajuan Beruntun
    const now = Date.now();
    const lastSubmitTime = (hrmService as any)._lastLeaveSubmitTime || 0;
    if (now - lastSubmitTime < 60000) {
      const waitSec = Math.ceil((60000 - (now - lastSubmitTime)) / 1000);
      throw new Error(`Permohonan cuti baru saja terkirim ke server. Mohon tunggu ${waitSec} detik sebelum mengirim pengajuan baru guna menghindari duplikasi data.`);
    }

    const start = new Date(req.startDate);
    const end = new Date(req.endDate);
    const diffTime = Math.abs(end.getTime() - start.getTime());
    const totalDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1;

    // Push langsung ke backend PostgreSQL untuk mendapatkan UUID dan memicu broadcast WA seketika!
    let backendLeave: any = null;
    let backendBalance: any = null;
    try {
      const res = await api.post<{ success: boolean; leave?: any; data?: any; balance?: any }>('/leaves', {
        userId: user.id,
        leaveType: req.leaveType,
        startDate: req.startDate,
        endDate: req.endDate,
        totalDays,
        reason: req.reason,
        attachmentUrl: req.attachmentUrl,
        substituteId: req.substituteId,
        substituteName: req.substituteName,
        substituteNip: req.substituteNip,
      });
      if (res && (res.leave || res.data)) {
        backendLeave = res.leave || res.data;
      }
      if (res && res.balance) {
        backendBalance = res.balance;
      }
      (hrmService as any)._lastLeaveSubmitTime = Date.now();
    } catch (err: any) {
      console.error('[HRM] Backend leave creation failed:', err);
      const errMsg = err?.data?.error || err?.message || 'Gagal menyimpan pengajuan ke server database';
      throw new Error(errMsg);
    }

    // Otomatis kurangi kuota cuti di local cache & CURRENT_USER langsung saat pengajuan cuti tahunan dikirim
    const isAnnual = req.leaveType === 'cuti_tahunan' || (req.leaveType as string) === 'annual_leave' || (req.leaveType as string) === 'cuti';
    if (isAnnual) {
      const users = hrmService.getUsers();
      const uIdx = users.findIndex((u) => u.id === user.id);
      const nextUsed = backendBalance?.usedLeaveDays ?? ((user.usedLeaveDays || 0) + totalDays);
      const nextQuota = backendBalance?.annualLeaveQuota ?? (user.annualLeaveQuota || 12);
      if (uIdx !== -1) {
        users[uIdx].usedLeaveDays = nextUsed;
        users[uIdx].annualLeaveQuota = nextQuota;
        safeSetJson(STORAGE_KEYS.USERS, users);
      }
      const cur = safeGetJson<UserProfile | null>(STORAGE_KEYS.CURRENT_USER, null);
      if (cur && cur.id === user.id) {
        cur.usedLeaveDays = nextUsed;
        cur.annualLeaveQuota = nextQuota;
        safeSetJson(STORAGE_KEYS.CURRENT_USER, cur);
      }
    }

    const newLeave: LeaveRequest = {
      id: backendLeave?.id || `leave-${Date.now()}`,
      userId: user.id,
      userName: user.fullName,
      userNip: user.nip,
      divisionName: user.divisionName || '-',
      leaveType: req.leaveType,
      startDate: req.startDate,
      endDate: req.endDate,
      totalDays: Number(backendLeave?.total_days ?? totalDays),
      reason: req.reason,
      attachmentUrl: req.attachmentUrl,
      status: 'pending',
      substituteId: req.substituteId || backendLeave?.substitute_id,
      substituteName: req.substituteName || backendLeave?.substitute_name,
      substituteNip: req.substituteNip || backendLeave?.substitute_nip,
      createdAt: backendLeave?.created_at || new Date().toISOString(),
    };

    const leaves = hrmService.getLeaves().filter((l) => l.id !== newLeave.id);
    leaves.unshift(newLeave);
    safeSetJson(STORAGE_KEYS.LEAVES, leaves);
    window.dispatchEvent(new Event('hrm_leaves_updated'));

    // Dispatch real-time alert to Dirut, Pimpinan, Superadmin, Korlap, Admin, K3
    const typeLabel = req.leaveType.replace('_', ' ').toUpperCase();
    const subNote = req.substituteName ? ` (Petugas Pengganti: ${req.substituteName})` : '';
    ['dirut', 'pimpinan', 'superadmin', 'korlap', 'admin', 'k3'].forEach((role) => {
      hrmService.addNotification({
        recipientRole: role,
        title: `📋 Pengajuan ${typeLabel} Baru Masuk`,
        message: `${user.fullName} (${user.nip} • ${user.divisionName || 'Operasional'}) mengajukan ${totalDays} hari (${req.startDate} s/d ${req.endDate}): "${req.reason}"${subNote}. Segera tinjau & tentukan persetujuan.`,
        type: 'leave',
        link: '/admin/approval',
      });
    });

    notifyUserWithAudioAndVibe(
      `Pengajuan ${typeLabel} Baru`,
      `${user.fullName} (${user.divisionName || 'Operasional'}) mengajukan ${totalDays} hari cuti/izin.`
    );

    return newLeave;
  },

  createManualLeaveRequest: async (req: {
    userId: string;
    userName?: string;
    userNip?: string;
    divisionName?: string;
    leaveType: LeaveRequest['leaveType'];
    startDate: string;
    endDate: string;
    reason: string;
    attachmentUrl?: string;
    substituteId?: string;
    substituteName?: string;
    substituteNip?: string;
    status?: LeaveStatus;
    approvalNotes?: string;
    adminId?: string;
    adminName?: string;
  }): Promise<{ success: boolean; leave: LeaveRequest }> => {
    hrmService.init();
    const users = hrmService.getUsers();
    let user = users.find((u) => u.id === req.userId || u.nip === req.userId);
    if (!user) {
      user = {
        id: req.userId,
        fullName: req.userName || 'Karyawan',
        nip: req.userNip || '',
        divisionName: req.divisionName || '-',
      } as any;
    }

    if (!req.reason || !req.reason.trim()) {
      throw new Error('Alasan pengajuan cuti/izin wajib diisi');
    }

    const start = new Date(req.startDate);
    const end = new Date(req.endDate);
    const diffTime = Math.abs(end.getTime() - start.getTime());
    const totalDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1;
    const finalStatus: LeaveStatus = req.status || 'approved';

    let backendLeave: any = null;
    let backendBalance: { annualLeaveQuota: number; usedLeaveDays: number; remainingLeaveDays?: number } | null = null;
    try {
      const res = await api.post<{ success: boolean; data: any; leave: any; balance?: any }>('/leaves', {
        userId: user.id,
        leaveType: req.leaveType,
        startDate: req.startDate,
        endDate: req.endDate,
        totalDays,
        reason: req.reason,
        attachmentUrl: req.attachmentUrl || 'DISPENSASI_MANUAL_SUPERADMIN',
        substituteId: req.substituteId,
        substituteName: req.substituteName,
        substituteNip: req.substituteNip,
        assignedByAdmin: true,
        isManualAdmin: true,
        status: finalStatus,
        approvalNotes: req.approvalNotes || 'Disetujui langsung melalui Dashboard Superadmin',
        adminId: req.adminId,
        adminName: req.adminName || 'Super Administrator',
      });
      backendLeave = res?.data || res?.leave;
      if (res?.balance) {
        backendBalance = res.balance;
      }
    } catch (err: any) {
      console.error('[HRM] Backend manual leave creation failed:', err);
      const errMsg = err?.data?.error || err?.message || 'Gagal mencatat cuti manual ke database PostgreSQL';
      throw new Error(errMsg);
    }

    const newLeave: LeaveRequest = {
      id: backendLeave?.id || `leave-${Date.now()}`,
      userId: user.id,
      userName: user.fullName,
      userNip: user.nip,
      divisionName: user.divisionName || '-',
      leaveType: req.leaveType,
      startDate: req.startDate,
      endDate: req.endDate,
      totalDays: Number(backendLeave?.total_days ?? totalDays),
      reason: req.reason,
      attachmentUrl: req.attachmentUrl || 'DISPENSASI_MANUAL_SUPERADMIN',
      status: finalStatus,
      approvedBy: req.adminId,
      approvedByName: req.adminName || 'Super Administrator',
      approvalNotes: req.approvalNotes || 'Disetujui langsung melalui Dashboard Superadmin',
      approvedAt: finalStatus === 'approved' ? new Date().toISOString() : undefined,
      substituteId: req.substituteId,
      substituteName: req.substituteName,
      substituteNip: req.substituteNip,
      createdAt: backendLeave?.created_at || new Date().toISOString(),
    };

    const leaves = hrmService.getLeaves().filter((l) => l.id !== newLeave.id);
    leaves.unshift(newLeave);
    safeSetJson(STORAGE_KEYS.LEAVES, leaves);

    // Sinkronkan saldo kuota cuti / izin dari hasil perhitungan authoritative PostgreSQL
    const isAnnualType = ['cuti_tahunan', 'annual_leave', 'cuti'].includes(String(req.leaveType).toLowerCase());
    if (isAnnualType && (finalStatus === 'approved' || finalStatus === 'pending')) {
      const nextUsed = backendBalance?.usedLeaveDays ?? ((user.usedLeaveDays || 0) + totalDays);
      const nextQuota = backendBalance?.annualLeaveQuota ?? (user.annualLeaveQuota || 12);
      const syncedUsers = users.map((u) =>
        u.id === user.id ? { ...u, usedLeaveDays: nextUsed, annualLeaveQuota: nextQuota } : u
      );
      inMemoryUsers = syncedUsers;
      safeSetJson(STORAGE_KEYS.USERS, syncedUsers);
      const cur = safeGetJson<UserProfile | null>(STORAGE_KEYS.CURRENT_USER, null);
      if (cur && cur.id === user.id) {
        cur.usedLeaveDays = nextUsed;
        cur.annualLeaveQuota = nextQuota;
        safeSetJson(STORAGE_KEYS.CURRENT_USER, cur);
      }
    } else if (finalStatus === 'approved' && (req.leaveType === 'izin' || (req.leaveType as any) === 'permission')) {
      const uIndex = users.findIndex((u) => u.id === user.id);
      if (uIndex !== -1) {
        users[uIndex].usedPermissionDays = (users[uIndex].usedPermissionDays || 0) + totalDays;
        inMemoryUsers = users;
        safeSetJson(STORAGE_KEYS.USERS, users);
      }
    }

    window.dispatchEvent(new Event('hrm_users_updated'));
    window.dispatchEvent(new Event('hrm_leaves_updated'));
    window.dispatchEvent(new Event('hrm_data_updated'));

    return { success: true, leave: newLeave };
  },

  getLeaveSubstituteCandidates: async (params: {
    applicantId: string;
    startDate: string;
    endDate: string;
    divisionId?: string;
  }): Promise<{
    success: boolean;
    isMultiDay?: boolean;
    totalDays?: number;
    dailySlots?: import('@/types/hrm').SmartReliefDailySlot[];
    allRanked?: import('@/types/hrm').SmartReliefCandidate[];
    sameDivOff: any[];
    sameDivShift: any[];
    globalAll: any[];
  }> => {
    try {
      const qs = new URLSearchParams();
      if (params.applicantId) qs.set('applicantId', params.applicantId);
      if (params.startDate) qs.set('startDate', params.startDate);
      if (params.endDate) qs.set('endDate', params.endDate);
      if (params.divisionId) qs.set('divisionId', params.divisionId);
      const res = await api.get<any>(`/leaves/substitute-candidates?${qs.toString()}`);
      if (res && res.success) {
        return res.data || res;
      }
      return { success: false, isMultiDay: false, totalDays: 1, dailySlots: [], sameDivOff: [], sameDivShift: [], globalAll: [] };
    } catch (err) {
      console.warn('[HRM] Error fetching substitute candidates:', err);
      return { success: false, isMultiDay: false, totalDays: 1, dailySlots: [], sameDivOff: [], sameDivShift: [], globalAll: [] };
    }
  },

  updateLeaveStatus: async (
    leaveId: string,
    status: 'approved' | 'rejected',
    approverId: string,
    notes?: string,
    substituteId?: string,
    substituteName?: string,
    substituteNip?: string,
    dailySubstitutes?: Array<{ date: string; substituteId: string; substituteName?: string; substituteNip?: string }>,
    noSubstituteNeeded?: boolean
  ): Promise<LeaveRequest> => {
    const leaves = hrmService.getLeaves();
    const idx = leaves.findIndex((l) => l.id === leaveId);
    if (idx === -1) throw new Error('Pengajuan tidak ditemukan');

    const approver = hrmService.getUsers().find((u) => u.id === approverId);

    // Call backend API first to guarantee DB update & trigger dual-channel notifications
    let statusBalance: { annualLeaveQuota: number; usedLeaveDays: number; remainingLeaveDays?: number } | null = null;
    try {
      const statusRes = await api.put<any>(`/leaves/${leaveId}/status`, {
        status,
        approverId,
        approverName: approver?.fullName || 'Atasan / HRD',
        notes,
        substituteId: noSubstituteNeeded ? undefined : substituteId,
        substituteName: noSubstituteNeeded ? undefined : substituteName,
        substituteNip: noSubstituteNeeded ? undefined : substituteNip,
        dailySubstitutes: noSubstituteNeeded ? undefined : dailySubstitutes,
        noSubstituteNeeded: Boolean(noSubstituteNeeded),
      });
      if (statusRes?.balance) {
        statusBalance = statusRes.balance;
      }
    } catch (err: any) {
      console.error('[HRM] Error updating leave status in backend:', err);
      const errMsg = err?.data?.error || err?.message || 'Gagal menyimpan status persetujuan ke server';
      throw new Error(errMsg);
    }

    leaves[idx].status = status;
    leaves[idx].approvedBy = approverId;
    leaves[idx].approvedByName = approver?.fullName || 'HRD / Pimpinan';
    leaves[idx].approvalNotes = notes;
    if (noSubstituteNeeded) {
      leaves[idx].substituteId = undefined;
      leaves[idx].substituteName = undefined;
      leaves[idx].substituteNip = undefined;
      (leaves[idx] as any).noSubstituteNeeded = true;
    } else {
      if (substituteId) leaves[idx].substituteId = substituteId;
      if (substituteName) leaves[idx].substituteName = substituteName;
      if (substituteNip) leaves[idx].substituteNip = substituteNip;
    }
    if (dailySubstitutes && dailySubstitutes.length > 0) {
      leaves[idx].dailySubstitutes = dailySubstitutes.map((d, i) => ({
        dutyDate: d.date,
        daySequence: i + 1,
        substituteId: d.substituteId,
        substituteName: d.substituteName || '',
        substituteNip: d.substituteNip || '',
      }));
    }

    // Sinkronisasi saldo cuti dari server PostgreSQL (tanpa potong ganda jika sudah dipotong saat submit; auto-refund jika ditolak)
    if (['cuti_tahunan', 'annual_leave', 'cuti'].includes(String(leaves[idx].leaveType || '').toLowerCase())) {
      try {
        let nextBalance = statusBalance;
        if (!nextBalance) {
          const balRes = await api.get<{ success: boolean; data: { annualLeaveQuota: number; usedLeaveDays: number } }>(`/leaves/balance?userId=${encodeURIComponent(leaves[idx].userId)}`);
          if (balRes?.success && balRes.data) nextBalance = balRes.data;
        }
        if (nextBalance) {
          const users = hrmService.getUsers().map((u) =>
            u.id === leaves[idx].userId
              ? { ...u, usedLeaveDays: nextBalance!.usedLeaveDays, annualLeaveQuota: nextBalance!.annualLeaveQuota }
              : u
          );
          inMemoryUsers = users;
          safeSetJson(STORAGE_KEYS.USERS, users);
          const cur = safeGetJson<UserProfile | null>(STORAGE_KEYS.CURRENT_USER, null);
          if (cur && cur.id === leaves[idx].userId) {
            cur.usedLeaveDays = nextBalance.usedLeaveDays;
            cur.annualLeaveQuota = nextBalance.annualLeaveQuota;
            safeSetJson(STORAGE_KEYS.CURRENT_USER, cur);
          }
          window.dispatchEvent(new Event('hrm_users_updated'));
        }
      } catch (_) {}
    }

    safeSetJson(STORAGE_KEYS.LEAVES, leaves);
    window.dispatchEvent(new Event('hrm_leaves_updated'));
    window.dispatchEvent(new Event('hrm_data_updated'));

    // Notification to applicant
    const statusText = status === 'approved' ? 'Disetujui' : 'Ditolak';
    const subText = substituteName ? ` Karyawan Pengganti Pos Tugas: ${substituteName} (${substituteNip || '-'}).` : '';
    hrmService.addNotification({
      userId: leaves[idx].userId,
      title: `Pengajuan ${leaves[idx].leaveType.replace('_', ' ').toUpperCase()} ${statusText}`,
      message: `Permohonan Anda (${leaves[idx].startDate} s/d ${leaves[idx].endDate}) telah ${statusText.toLowerCase()} oleh ${approver?.fullName || 'Atasan'}.${subText}${notes ? ' Catatan: ' + notes : ''}`,
      type: status === 'approved' ? 'leave' : 'warning',
      link: '/riwayat',
    });

    // Jika Karyawan Pengganti disetujui, dan hari tersebut libur/cuti, otomatis hitung sebagai lembur
    const actualSubId = substituteId || leaves[idx].substituteId;
    const actualSubName = substituteName || leaves[idx].substituteName;
    const actualSubNip = substituteNip || leaves[idx].substituteNip;

    if (status === 'approved' && actualSubId) {
      try {
        const subUser = hrmService.getUsers().find((u) => u.id === actualSubId);
        if (subUser) {
          // Ambil tarif lembur resmi perorangan karyawan dari profil database PostgreSQL (hrm_payroll_salary_profiles)
          const rawOtRate = Number((subUser as any)?.hourly_overtime_rate || (subUser as any)?.hourlyOvertimeRate);
          const baseSal = Number((subUser as any)?.base_salary || (subUser as any)?.baseSalary || 4045050);
          const otHourlyRate = rawOtRate > 0 ? rawOtRate : Math.round(baseSal / 173);
          const otHours = 8; // Standar 1 shift penggantian pos
          const totalPay = Math.round(otHours * otHourlyRate * 1.5);

          const autoOtRecord: OvertimeRecord = {
            id: `ot-sub-${Date.now()}`,
            userId: subUser.id,
            userName: subUser.fullName,
            userNip: subUser.nip,
            divisionId: subUser.divisionId,
            divisionName: subUser.divisionName,
            date: leaves[idx].startDate,
            startTime: '08:00',
            endTime: '16:00',
            durationMinutes: otHours * 60,
            durationHours: otHours,
            requestedHours: otHours,
            approvedHours: otHours,
            assignedByAdmin: true,
            isWeekendHoliday: true,
            hourlyRate: otHourlyRate,
            rateMultiplier: 1.5,
            totalPay,
            taskDescription: `Tugas Pengganti Karyawan (${leaves[idx].userName} - ${leaves[idx].leaveType.replace('_', ' ').toUpperCase()}) agar pos tidak kosong.`,
            status: 'approved',
            paymentStatus: 'unpaid',
            approvedBy: approverId,
            approvedByName: approver?.fullName || 'Korlap / Admin',
            approvalNotes: 'Otomatis dihitung lembur karena menggantikan rekan kerja pada jadwal libur/off-duty.',
            isSubstituteOvertime: true,
            substituteForUserId: leaves[idx].userId,
            substituteForUserName: leaves[idx].userName,
            createdAt: new Date().toISOString(),
          };

          const ots = hrmService.getOvertimeRecords();
          ots.unshift(autoOtRecord);
          localStorage.setItem(STORAGE_KEYS.OVERTIME_RECORDS, JSON.stringify(ots));
          window.dispatchEvent(new Event('hrm_overtime_updated'));
        }
      } catch (otSubErr) {
        console.warn('[HRM] Substitute overtime auto-generation note:', otSubErr);
      }
    }

    // If substitute assigned, send notification to designated substitute employee
    if (status === 'approved' && actualSubId) {
      hrmService.addNotification({
        userId: actualSubId,
        title: '📋 Tugas Pengganti Pos Dinas (Dihitung Lembur)',
        message: `Anda ditugaskan oleh ${approver?.fullName || 'Korlap'} untuk menggantikan tugas pos ${leaves[idx].userName} (${leaves[idx].divisionName}) pada periode ${leaves[idx].startDate} s/d ${leaves[idx].endDate}. Tugas ini dihitung sebagai lembur resmi.`,
        type: 'assignment',
        link: '/riwayat',
      });
    }

    // Broadcast hasil keputusan persetujuan ke Dirut, Pimpinan, Superadmin, Korlap, Admin, K3
    ['dirut', 'pimpinan', 'superadmin', 'korlap', 'admin', 'k3'].forEach((role) => {
      hrmService.addNotification({
        recipientRole: role,
        title: `📢 Keputusan Pengajuan: ${leaves[idx].userName} (${statusText})`,
        message: `Pengajuan ${leaves[idx].leaveType.replace('_', ' ')} ${leaves[idx].userName} telah ${statusText.toUpperCase()} oleh ${approver?.fullName || 'Atasan'}.${subText}${notes ? ' Catatan: ' + notes : ''}`,
        type: status === 'approved' ? 'success' : 'warning',
        link: '/admin/approval',
      });
    });

    // Play chime and vibrate on device
    notifyUserWithAudioAndVibe(
      `Pengajuan ${statusText}`,
      `Pengajuan ${leaves[idx].userName} telah ${statusText.toLowerCase()}`
    );

    // REKOMENDASI 2: Jika permohonan disetujui untuk izin pulang awal atau tanggal hari ini, buka kunci checkout otomatis
    if (status === 'approved') {
      const todayStr = new Date().toISOString().split('T')[0];
      const isTodayLeave = leaves[idx].startDate === todayStr || leaves[idx].endDate === todayStr;
      const isEarlyType = leaves[idx].leaveType === 'izin_pulang_awal' || (leaves[idx] as any).type === 'izin_pulang_awal';
      if (isTodayLeave || isEarlyType) {
        hrmService.remoteUnlockAttendance(
          leaves[idx].userId,
          approver?.fullName || 'Atasan / Korlap',
          `Disetujui Izin: ${leaves[idx].leaveType.replace('_', ' ').toUpperCase()}`
        );
      }
    }

    return leaves[idx];
  },

  // ANALYTICS & VISUALIZATION DATA
  getAttendanceTrend: (days: number = 7) => {
    hrmService.init();
    const attendances = hrmService.getAttendances();
    const result: Array<{
      date: string;
      displayDate: string;
      hadir: number;
      terlambat: number;
      izin: number;
      rate: number;
    }> = [];

    const now = new Date();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split('T')[0];
      const displayDate = d.toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', month: 'short' });

      const dayRecords = attendances.filter((a) => a.attendanceDate === dateStr);
      let hadir = dayRecords.filter((a) => a.status === 'hadir').length;
      let terlambat = dayRecords.filter((a) => a.status === 'terlambat').length;
      let izin = dayRecords.filter((a) => a.status === 'izin' || a.status === 'sakit' || a.status === 'cuti').length;

      // If simulated past days have zero records, supply realistic demo trends for rich visualization
      if (dayRecords.length === 0 && i > 0) {
        hadir = Math.floor(4 + (i % 3));
        terlambat = Math.floor(1 + ((i * 2) % 2));
        izin = i % 2 === 0 ? 1 : 0;
      }

      const total = hadir + terlambat + izin;
      const rate = total > 0 ? Math.round((hadir / (hadir + terlambat)) * 100) : 100;

      result.push({
        date: dateStr,
        displayDate,
        hadir,
        terlambat,
        izin,
        rate,
      });
    }

    return result;
  },

  getDivisionAnalytics: () => {
    hrmService.init();
    const divisions = hrmService.getDivisions();
    const users = hrmService.getUsers();
    const attendances = hrmService.getAttendances();

    return divisions.map((d) => {
      const divEmployees = users.filter((u) => u.divisionId === d.id);
      const divAttendances = attendances.filter((a) => a.divisionName?.toLowerCase() === d.name.toLowerCase());

      const onTime = divAttendances.filter((a) => a.status === 'hadir').length;
      const late = divAttendances.filter((a) => a.status === 'terlambat').length;
      const totalAtt = divAttendances.length;
      const onTimeRate = totalAtt > 0 ? Math.round((onTime / totalAtt) * 100) : 100;

      return {
        id: d.id,
        name: d.name,
        code: d.code,
        employeeCount: divEmployees.length,
        onTimeCount: onTime,
        lateCount: late,
        totalAttendance: totalAtt,
        onTimeRate,
      };
    });
  },

  getEmployeeDisciplineRankings: () => {
    hrmService.init();
    const users = hrmService.getUsers().filter((u) => u.roleName !== 'superadmin');
    const attendances = hrmService.getAttendances();

    return users
      .map((u) => {
        const userAtts = attendances.filter((a) => a.userId === u.id || a.userNip === u.nip);
        const total = userAtts.length;
        const onTime = userAtts.filter((a) => a.status === 'hadir').length;
        const late = userAtts.filter((a) => a.status === 'terlambat').length;
        const totalLateMinutes = userAtts.reduce((acc, a) => acc + (a.lateMinutes || 0), 0);
        const totalWorkMinutes = userAtts.reduce((acc, a) => acc + (a.workDurationMinutes || 0), 0);
        const avgWorkHours = total > 0 ? (totalWorkMinutes / total / 60).toFixed(1) : '8.0';
        const score = total > 0 ? Math.round((onTime / total) * 100) : 95;

        return {
          id: u.id,
          nip: u.nip,
          fullName: u.fullName,
          avatarUrl: u.avatarUrl,
          divisionName: u.divisionName || '-',
          totalAttendance: total,
          onTimeCount: onTime,
          lateCount: late,
          totalLateMinutes,
          avgWorkHours,
          score,
        };
      })
      .sort((a, b) => b.score - a.score);
  },

  // ==========================================
  // OVERTIME (LEMBUR) MANAGEMENT SYSTEM
  // ==========================================
  getOvertimeSettings: (): OvertimeSettings => {
    hrmService.init();
    const stored = localStorage.getItem(STORAGE_KEYS.OVERTIME_SETTINGS);
    if (!stored) {
      return DEFAULT_OVERTIME_SETTINGS;
    }
    try {
      const parsed = JSON.parse(stored);
      // Auto-sanitize legacy 88jt cap to official 76jt cap (SK Direksi FRP: 80 Personil Sah)
      if (parsed.monthlyOvertimeBudgetCap === 88000000 || !parsed.monthlyOvertimeBudgetCap) {
        parsed.monthlyOvertimeBudgetCap = 76000000;
        if (parsed.divisionBudgetCaps) {
          delete parsed.divisionBudgetCaps['Operasional'];
        }
        localStorage.setItem(STORAGE_KEYS.OVERTIME_SETTINGS, JSON.stringify(parsed));
      }
      return { ...DEFAULT_OVERTIME_SETTINGS, ...parsed };
    } catch {
      return DEFAULT_OVERTIME_SETTINGS;
    }
  },

  updateOvertimeSettings: (settings: OvertimeSettings): OvertimeSettings => {
    hrmService.init();
    localStorage.setItem(STORAGE_KEYS.OVERTIME_SETTINGS, JSON.stringify(settings));
    window.dispatchEvent(new CustomEvent('hrm_overtime_settings_updated', { detail: settings }));
    return settings;
  },

  getOvertimeRecords: (): OvertimeRecord[] => {
    hrmService.init();
    const stored = localStorage.getItem(STORAGE_KEYS.OVERTIME_RECORDS);
    if (!stored) return [];
    try {
      const records = JSON.parse(stored);
      if (!Array.isArray(records)) return [];
      const users = hrmService.getUsers();
      return records.map((r: any) => {
        const u = (!r.userName || r.userName === 'Karyawan' || !r.userNip)
          ? users.find((usr) => usr.id === r.userId || usr.email === r.userId || usr.nip === r.userId)
          : null;
        const hourlyRate = Number(r.hourlyRate ?? r.rateApplied ?? 30000);
        const totalPay = Number(r.totalPay ?? r.compensationAmount ?? 0);
        return {
          ...r,
          userName: (r.userName && r.userName !== 'Karyawan') ? r.userName : (u ? u.fullName : (r.userName || 'Karyawan')),
          userNip: r.userNip || (u ? u.nip : ''),
          divisionName: (r.divisionName && r.divisionName !== '-') ? r.divisionName : (u ? (u.divisionName || u.division || '-') : (r.divisionName || '-')),
          hourlyRate,
          rateApplied: hourlyRate,
          totalPay,
          compensationAmount: totalPay,
        };
      });
    } catch {
      return [];
    }
  },

  getUserOvertimeRecords: (userId: string): OvertimeRecord[] => {
    hrmService.init();
    const records = hrmService.getOvertimeRecords();
    return records
      .filter((r) => r.userId === userId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  },

  calculateOvertime: (
    startTimeStr: string,
    endTimeStr: string,
    isWeekend: boolean,
    hourlyRateOverride?: number,
    dateStr?: string
  ): {
    durationMinutes: number;
    durationHours: number;
    hourlyRate: number;
    rateMultiplier: number;
    totalPay: number;
    isHoliday: boolean;
    holidayName?: string;
    tierBreakdown?: string;
  } => {
    const settings = hrmService.getOvertimeSettings();
    const [startH, startM] = startTimeStr.split(':').map(Number);
    const [endH, endM] = endTimeStr.split(':').map(Number);

    let startTotal = (startH || 0) * 60 + (startM || 0);
    let endTotal = (endH || 0) * 60 + (endM || 0);

    // Handle overnight shift if any
    if (endTotal < startTotal) {
      endTotal += 24 * 60;
    }

    let diffMinutes = Math.max(0, endTotal - startTotal);

    // Check holiday status from dateStr if provided
    let isHoliday = false;
    let holidayName: string | undefined;
    let isWeekendOrHoliday = isWeekend;

    if (dateStr && settings.syncNationalCalendar) {
      const holCheck = hrmHolidayService.isWeekendOrHoliday(dateStr);
      if (holCheck.isNationalHoliday || (settings.includeCutiBersamaAsHoliday && holCheck.isWeekendOrHoliday)) {
        isHoliday = holCheck.isNationalHoliday;
        holidayName = holCheck.holidayName;
        isWeekendOrHoliday = true;
      } else if (holCheck.isWeekend) {
        isWeekendOrHoliday = true;
      }
    }

    const hourlyRate = hourlyRateOverride || settings.hourlyRate;

    // Check minimum duration threshold
    if (diffMinutes < settings.minDurationMinutes) {
      return {
        durationMinutes: diffMinutes,
        durationHours: 0,
        hourlyRate,
        rateMultiplier: isWeekendOrHoliday ? (isHoliday ? settings.holidayRateMultiplier : settings.weekendRateMultiplier) : 1.0,
        totalPay: 0,
        isHoliday,
        holidayName,
      };
    }

    // Apply rounding
    if (settings.roundingMinutes > 0) {
      diffMinutes = Math.floor(diffMinutes / settings.roundingMinutes) * settings.roundingMinutes;
    }

    // Convert to hours
    let hours = diffMinutes / 60;

    // Cap at maxDailyHours
    if (settings.maxDailyHours > 0 && hours > settings.maxDailyHours) {
      hours = settings.maxDailyHours;
    }

    let totalPay = 0;
    let rateMultiplier = 1.0;
    let tierBreakdown = '';

    if (isHoliday && settings.holidayCalculationMode === 'depnaker_tier') {
      // Depnaker PP 35/2021 Holiday tiered calculation:
      // Jam 1-7 = 2.0x, Jam 8 = 3.0x, Jam 9+ = 4.0x
      if (hours <= 7) {
        totalPay = Math.round(hours * 2.0 * hourlyRate);
        tierBreakdown = `${hours}j × 2.0x`;
        rateMultiplier = 2.0;
      } else if (hours <= 8) {
        const pay7 = 7 * 2.0 * hourlyRate;
        const pay8 = (hours - 7) * 3.0 * hourlyRate;
        totalPay = Math.round(pay7 + pay8);
        tierBreakdown = `7j × 2.0x + ${(hours - 7).toFixed(1)}j × 3.0x`;
        rateMultiplier = Number((totalPay / (hours * hourlyRate)).toFixed(2));
      } else {
        const pay7 = 7 * 2.0 * hourlyRate;
        const pay8 = 1 * 3.0 * hourlyRate;
        const pay9Plus = (hours - 8) * 4.0 * hourlyRate;
        totalPay = Math.round(pay7 + pay8 + pay9Plus);
        tierBreakdown = `7j × 2.0x + 1j × 3.0x + ${(hours - 8).toFixed(1)}j × 4.0x`;
        rateMultiplier = Number((totalPay / (hours * hourlyRate)).toFixed(2));
      }
    } else if (isHoliday && settings.holidayCalculationMode === 'fixed_nominal') {
      const flatRate = settings.holidayFixedHourlyRate || 50000;
      totalPay = Math.round(hours * flatRate);
      rateMultiplier = Number((flatRate / (hourlyRate || 1)).toFixed(2));
      tierBreakdown = `Tarif Flat Libur: Rp ${flatRate.toLocaleString('id-ID')}/jam`;
    } else if (isWeekendOrHoliday) {
      rateMultiplier = isHoliday ? (settings.holidayRateMultiplier || 2.0) : (settings.weekendRateMultiplier || 2.0);
      totalPay = Math.round(hours * hourlyRate * rateMultiplier);
      tierBreakdown = `${hours}j × ${rateMultiplier}x`;
    } else {
      rateMultiplier = 1.0;
      totalPay = Math.round(hours * hourlyRate * rateMultiplier);
      tierBreakdown = `${hours}j × 1.0x (Hari Kerja Normal)`;
    }

    return {
      durationMinutes: diffMinutes,
      durationHours: Number(hours.toFixed(1)),
      hourlyRate,
      rateMultiplier,
      totalPay,
      isHoliday,
      holidayName,
      tierBreakdown,
    };
  },

  createOvertimeRequest: (
    data: Omit<OvertimeRecord, 'id' | 'createdAt' | 'status' | 'paymentStatus'> & {
      status?: OvertimeStatus;
      paymentStatus?: OvertimePaymentStatus;
    }
  ): OvertimeRecord => {
    hrmService.init();
    const settings = hrmService.getOvertimeSettings();
    const records = hrmService.getOvertimeRecords();

    const isEmergency = Boolean(data.isEmergency);
    const newRecord: OvertimeRecord = {
      ...data,
      id: `ot-${Date.now()}`,
      status: isEmergency ? 'approved' : data.status || (settings.requireApproval ? 'pending' : 'approved'),
      paymentStatus: data.paymentStatus || 'unpaid',
      approvalNotes: isEmergency ? 'Lembur Pekerjaan Darurat (On-Call Otomatis Disetujui Sistem)' : (data as any).approvalNotes,
      createdAt: new Date().toISOString(),
    };

    records.unshift(newRecord);
    localStorage.setItem(STORAGE_KEYS.OVERTIME_RECORDS, JSON.stringify(records));
    window.dispatchEvent(new Event('hrm_overtime_updated'));

    // Push to backend database asynchronously
    api.post('/overtime', {
      userId: data.userId,
      date: data.date,
      startTime: data.startTime,
      endTime: data.endTime,
      scheduledEndTime: data.scheduledEndTime || data.endTime,
      durationHours: data.durationHours,
      taskDescription: data.taskDescription,
      supervisorName: data.supervisorName,
      supervisorSignature: data.supervisorSignature,
      taskPhotoUrl: data.taskPhotoUrl || data.attachmentUrl,
      attachmentUrl: data.attachmentUrl || data.taskPhotoUrl,
    }).catch((err) => {
      console.warn('[HRM] Warning syncing overtime to backend:', err);
    });

    if (isEmergency) {
      // Broadcast instant urgent alert to 6 roles: Korlap, Admin, K3, Pimpinan, Dirut, Superadmin
      ['korlap', 'admin', 'k3', 'pimpinan', 'dirut', 'superadmin'].forEach((role) => {
        hrmService.addNotification({
          recipientRole: role,
          title: '🚨 PEKERJAAN LEMBUR DARURAT (ON-CALL)',
          message: `Karyawan ${data.userName} (${data.userNip} • ${data.divisionName || 'Operasional'}) bertugas LEMBUR DARURAT pada ${data.date} (${data.startTime} - ${data.endTime}, ${data.durationHours} Jam). Pekerjaan: "${data.taskDescription}". Tercatat di database untuk perekapan payroll bulan berjalan.`,
          type: 'warning',
          link: '/admin/approval?tab=lembur',
        });
      });
    }

    return newRecord;
  },

  // Admin Direct Overtime Assignment (SPL Mandat Admin)
  assignOvertimeDirectly: (data: {
    userId: string;
    date: string;
    startTime: string;
    endTime: string;
    hours: number;
    taskDescription: string;
    adminId: string;
    adminName: string;
  }): OvertimeRecord => {
    hrmService.init();
    const users = hrmService.getUsers();
    const user = users.find((u) => u.id === data.userId);
    if (!user) throw new Error('Karyawan tidak ditemukan');

    const dateObj = new Date(data.date);
    const day = dateObj.getDay();
    const isWeekend = (day === 0 || day === 6) || hrmHolidayService.isWeekendOrHoliday(data.date).isWeekendOrHoliday;

    const calc = hrmService.calculateOvertime(data.startTime, data.endTime, isWeekend);
    const hourlyRate = calc.hourlyRate;
    const rateMultiplier = calc.rateMultiplier;
    const totalPay = Math.round(data.hours * hourlyRate * rateMultiplier);

    const record = hrmService.createOvertimeRequest({
      userId: user.id,
      userName: user.fullName,
      userNip: user.nip,
      divisionId: user.divisionId,
      divisionName: user.divisionName,
      date: data.date,
      startTime: data.startTime,
      endTime: data.endTime,
      durationMinutes: data.hours * 60,
      durationHours: data.hours,
      requestedHours: data.hours,
      approvedHours: data.hours,
      assignedByAdmin: true,
      isWeekendHoliday: isWeekend,
      hourlyRate,
      rateMultiplier,
      totalPay,
      taskDescription: data.taskDescription,
      status: 'approved',
      paymentStatus: 'unpaid',
      approvedBy: data.adminId,
      approvedByName: data.adminName,
      approvalNotes: 'Ditugaskan langsung oleh Admin / HRD',
    });

    // Notify Employee
    hrmService.addNotification({
      userId: user.id,
      recipientRole: 'karyawan',
      title: 'Surat Perintah Lembur Resmi',
      message: `Anda ditugaskan lembur oleh ${data.adminName} pada tanggal ${data.date} (${data.startTime} - ${data.endTime}, ${data.hours} Jam). Tugas: ${data.taskDescription}`,
      type: 'overtime',
      metadata: {
        employeeId: user.id,
        employeeName: user.fullName,
        overtimeId: record.id,
        overtimeHours: data.hours,
        actionByAdminName: data.adminName,
      },
    });

    return record;
  },

  createManualOvertimeRequest: async (req: {
    userId: string;
    userName?: string;
    userNip?: string;
    divisionName?: string;
    date: string;
    startTime: string;
    endTime: string;
    durationHours: number;
    taskDescription: string;
    attachmentUrl?: string;
    status?: OvertimeStatus;
    approvalNotes?: string;
    adminId?: string;
    adminName?: string;
    isWeekendHoliday?: boolean;
    supervisorName?: string;
  }): Promise<{ success: boolean; record: OvertimeRecord }> => {
    hrmService.init();
    const users = hrmService.getUsers();
    let user = users.find((u) => u.id === req.userId || u.nip === req.userId);
    if (!user) {
      user = {
        id: req.userId,
        fullName: req.userName || 'Karyawan',
        nip: req.userNip || '',
        divisionName: req.divisionName || 'Operasional Lapangan',
        role: 'staff',
        roleName: 'Staff Operasional',
        email: '',
        phone: '',
        annualLeaveQuota: 12,
        usedLeaveDays: 0,
        remainingLeaveDays: 12,
        overtimeEligible: true,
        hourlyOvertimeRate: 23381.79,
      } as any;
    }

    const finalStatus: OvertimeStatus = req.status || 'approved';
    const hours = req.durationHours || 2.0;

    const dateObj = new Date(req.date);
    const day = dateObj.getDay();
    const isWeekend = req.isWeekendHoliday !== undefined ? req.isWeekendHoliday : ((day === 0 || day === 6) || hrmHolidayService.isWeekendOrHoliday(req.date).isWeekendOrHoliday);

    const calc = hrmService.calculateOvertime(req.startTime, req.endTime, isWeekend);
    const hourlyRate = user.overtimeRateOverride || calc.hourlyRate || 23381.79;
    const rateMultiplier = calc.rateMultiplier;
    const totalPay = Math.round(hours * hourlyRate * rateMultiplier);

    let backendOt: any = null;
    try {
      const res = await api.post<{ success: boolean; data: any }>('/overtime', {
        userId: user.id,
        date: req.date,
        startTime: req.startTime,
        endTime: req.endTime,
        scheduledEndTime: req.endTime,
        durationHours: hours,
        taskDescription: req.taskDescription,
        taskPhotoUrl: req.attachmentUrl || 'MANDAT_MANUAL_SUPERADMIN',
        assignedByAdmin: true,
        isManualAdmin: true,
        status: finalStatus,
        adminId: req.adminId,
        adminName: req.adminName || 'Super Administrator',
        approvalNotes: req.approvalNotes || 'Ditugaskan & disahkan langsung oleh Super Administrator',
        supervisorName: req.supervisorName || req.adminName || 'Super Administrator',
      });
      backendOt = res?.data;
    } catch (err) {
      console.warn('[HRM] Warning submitting manual overtime to backend:', err);
    }

    const newRecord: OvertimeRecord = {
      id: backendOt?.id || `ot-${Date.now()}`,
      userId: user.id,
      userName: user.fullName,
      userNip: user.nip,
      divisionId: user.divisionId,
      divisionName: user.divisionName,
      date: req.date,
      startTime: req.startTime,
      endTime: req.endTime,
      durationMinutes: Math.round(hours * 60),
      durationHours: hours,
      requestedHours: hours,
      approvedHours: finalStatus === 'approved' ? hours : 0,
      hourlyRate,
      rateMultiplier,
      totalPay,
      compensationAmount: totalPay,
      taskDescription: req.taskDescription,
      status: finalStatus,
      paymentStatus: 'unpaid',
      assignedByAdmin: true,
      isWeekendHoliday: isWeekend,
      taskPhotoUrl: req.attachmentUrl,
      approvedBy: req.adminId,
      approvedByName: req.adminName || 'Super Administrator',
      approvalNotes: req.approvalNotes || 'Ditugaskan & disahkan langsung oleh Super Administrator',
      overtimePhase: finalStatus === 'approved' ? 'completed' : 'requested',
      createdAt: backendOt?.created_at || new Date().toISOString(),
    };

    const records = hrmService.getOvertimeRecords().filter((o) => o.id !== newRecord.id);
    records.unshift(newRecord);
    safeSetJson(STORAGE_KEYS.OVERTIME_RECORDS, records);

    window.dispatchEvent(new Event('hrm_overtime_updated'));
    window.dispatchEvent(new Event('hrm_data_updated'));

    return { success: true, record: newRecord };
  },

  updateManualOvertimeRequest: async (
    id: string,
    data: {
      date?: string;
      startTime?: string;
      endTime?: string;
      durationHours?: number;
      taskDescription?: string;
      status?: OvertimeStatus;
      approvalNotes?: string;
      isWeekendHoliday?: boolean;
    }
  ): Promise<{ success: boolean; record: OvertimeRecord }> => {
    hrmService.init();
    const records = hrmService.getOvertimeRecords();
    const index = records.findIndex((r) => r.id === id);
    if (index === -1) throw new Error('Catatan lembur tidak ditemukan.');

    const current = records[index];
    const user = hrmService.getUsers().find((u) => u.id === current.userId);
    const finalDate = data.date || current.date;
    const finalStart = data.startTime || current.startTime;
    const finalEnd = data.endTime || current.endTime;
    const finalHours = data.durationHours !== undefined ? Number(data.durationHours) : Number(current.durationHours || 2.0);
    const finalDesc = data.taskDescription !== undefined ? data.taskDescription.trim() : current.taskDescription;
    const finalStatus = data.status || current.status;

    const dateObj = new Date(finalDate);
    const day = dateObj.getDay();
    const isWeekend = data.isWeekendHoliday !== undefined
      ? data.isWeekendHoliday
      : ((day === 0 || day === 6) || hrmHolidayService.isWeekendOrHoliday(finalDate).isWeekendOrHoliday);

    const calc = hrmService.calculateOvertime(finalStart, finalEnd, isWeekend);
    const hourlyRate = user?.overtimeRateOverride || current.hourlyRate || calc.hourlyRate || 23381.79;
    const rateMultiplier = calc.rateMultiplier;
    const totalPay = Math.round(finalHours * hourlyRate * rateMultiplier);

    // Sync to PostgreSQL Backend API
    try {
      const apiRes = await api.put<any>(`/overtime/${id}`, {
        date: finalDate,
        startTime: finalStart,
        endTime: finalEnd,
        durationHours: finalHours,
        taskDescription: finalDesc,
        status: finalStatus,
        approvalNotes: data.approvalNotes || current.approvalNotes,
      });
      if (apiRes && (apiRes.success === false || (apiRes as any).error)) {
        throw new Error(apiRes.error || 'Gagal menyimpan perubahan ke server database');
      }
    } catch (err: any) {
      console.error('[HRM] Error syncing overtime edit to backend:', err);
      throw new Error(err.message || 'Gagal memperbarui data lembur di database server');
    }

    const updated: OvertimeRecord = {
      ...current,
      date: finalDate,
      startTime: finalStart,
      endTime: finalEnd,
      durationHours: finalHours,
      durationMinutes: Math.round(finalHours * 60),
      requestedHours: finalHours,
      approvedHours: finalStatus === 'approved' ? finalHours : 0,
      hourlyRate,
      rateMultiplier,
      totalPay,
      compensationAmount: totalPay,
      taskDescription: finalDesc,
      status: finalStatus,
      isWeekendHoliday: isWeekend,
      approvalNotes: data.approvalNotes || current.approvalNotes,
      updatedAt: new Date().toISOString(),
    };

    records[index] = updated;
    safeSetJson(STORAGE_KEYS.OVERTIME_RECORDS, records);
    window.dispatchEvent(new Event('hrm_overtime_updated'));
    window.dispatchEvent(new Event('hrm_data_updated'));

    return { success: true, record: updated };
  },

  deleteOvertimeRequest: async (id: string): Promise<{ success: boolean }> => {
    hrmService.init();
    const records = hrmService.getOvertimeRecords().filter((r) => r.id !== id);
    safeSetJson(STORAGE_KEYS.OVERTIME_RECORDS, records);

    try {
      await api.delete(`/overtime/${id}`);
    } catch (err: any) {
      console.warn('[HRM] Warning deleting overtime from backend:', err.message || err);
    }

    window.dispatchEvent(new Event('hrm_overtime_updated'));
    window.dispatchEvent(new Event('hrm_data_updated'));
    return { success: true };
  },

  // Employee Overtime Request (dengan Paraf & Nama Kepala Regu)
  requestOvertime: async (data: {
    userId: string;
    userName?: string;
    userNip?: string;
    divisionId?: string;
    divisionName?: string;
    date: string;
    startTime: string;
    endTime: string;
    hours?: number;
    durationHours?: number;
    taskDescription: string;
    supervisorName?: string;
    supervisorSignature?: string;
    taskPhotoUrl?: string;
    attachmentUrl?: string;
  }): Promise<OvertimeRecord> => {
    hrmService.init();
    const users = hrmService.getUsers();
    let user = users.find((u) => u.id === data.userId || u.nip === data.userId);
    if (!user) {
      user = {
        id: data.userId,
        fullName: data.userName || 'Karyawan',
        nip: data.userNip || '',
        divisionId: data.divisionId || '',
        divisionName: data.divisionName || 'Operasional Lapangan',
        role: 'staff',
        roleName: 'Staff Operasional',
        email: '',
        phone: '',
        annualLeaveQuota: 12,
        usedLeaveDays: 0,
        remainingLeaveDays: 12,
        overtimeEligible: true,
        hourlyOvertimeRate: 23381.79,
      } as any;
    }

    const effectiveHours = Number(data.hours ?? data.durationHours ?? 0);
    const dateObj = new Date(data.date);
    const day = dateObj.getDay();
    const isWeekend = (day === 0 || day === 6) || hrmHolidayService.isWeekendOrHoliday(data.date).isWeekendOrHoliday;

    const calc = hrmService.calculateOvertime(data.startTime, data.endTime, isWeekend);
    const hourlyRate = calc.hourlyRate;
    const rateMultiplier = calc.rateMultiplier;
    const totalPay = Math.round(effectiveHours * hourlyRate * rateMultiplier);
    const photoUrl = data.taskPhotoUrl || data.attachmentUrl || '';

    // Push to backend PostgreSQL
    let backendRecord: any = null;
    try {
      const apiRes = await api.post<any>('/overtime', {
        userId: user.id,
        date: data.date,
        startTime: data.startTime,
        endTime: data.endTime,
        scheduledEndTime: data.endTime,
        durationHours: effectiveHours,
        taskDescription: data.taskDescription,
        supervisorName: data.supervisorName,
        supervisorSignature: data.supervisorSignature,
        taskPhotoUrl: photoUrl,
        attachmentUrl: photoUrl,
      });
      if (apiRes && (apiRes.data || (apiRes as any).success)) {
        backendRecord = apiRes.data || apiRes;
      }
    } catch (err: any) {
      console.warn('[Overtime] Backend request warning:', err);
      throw new Error(err.message || 'Gagal mengirim formulir SPL ke server');
    }

    const record = hrmService.createOvertimeRequest({
      userId: user.id,
      userName: user.fullName,
      userNip: user.nip,
      divisionId: user.divisionId,
      divisionName: user.divisionName,
      date: data.date,
      startTime: data.startTime,
      endTime: data.endTime,
      scheduledEndTime: data.endTime,
      durationMinutes: effectiveHours * 60,
      durationHours: effectiveHours,
      requestedHours: effectiveHours,
      assignedByAdmin: false,
      isWeekendHoliday: isWeekend,
      hourlyRate,
      rateMultiplier,
      totalPay,
      taskDescription: data.taskDescription,
      supervisorName: data.supervisorName,
      supervisorSignature: data.supervisorSignature,
      taskPhotoUrl: photoUrl,
      attachmentUrl: photoUrl,
      overtimePhase: 'requested',
      status: 'pending',
      paymentStatus: 'unpaid',
    });

    if (backendRecord && backendRecord.id) {
      record.id = backendRecord.id;
    }

    // Notify Admin
    hrmService.addNotification({
      userId: 'all_admin',
      recipientRole: 'admin',
      title: 'Pengajuan Lembur Baru (Paraf Karu)',
      message: `${user.fullName} (${user.divisionName || 'Umum'}) mengajukan lembur ${data.hours} Jam pada ${data.date} (Karu: ${data.supervisorName || '-'}). Alasan: ${data.taskDescription}`,
      type: 'overtime',
      metadata: {
        employeeId: user.id,
        employeeName: user.fullName,
        overtimeId: record.id,
        overtimeHours: data.hours,
        supervisorName: data.supervisorName,
      },
    });

    return record;
  },

  // Selesaikan Pekerjaan Lembur (Early / Regular Finish dengan Upload Bukti Foto & Keterangan)
  completeOvertimeWork: async (
    id: string,
    data: {
      completionNotes: string;
      completionPhotos: string[];
      actualEndTime?: string;
    }
  ): Promise<OvertimeRecord> => {
    hrmService.init();
    const records = hrmService.getOvertimeRecords();
    const index = records.findIndex((r) => r.id === id);
    if (index === -1) throw new Error('Catatan lembur tidak ditemukan.');

    const nowStr = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
    const actualEndTime = data.actualEndTime || nowStr;

    records[index] = {
      ...records[index],
      overtimePhase: 'completed',
      actualEndTime,
      completionNotes: data.completionNotes,
      completionPhotos: data.completionPhotos,
    };

    localStorage.setItem(STORAGE_KEYS.OVERTIME_RECORDS, JSON.stringify(records));
    window.dispatchEvent(new Event('hrm_overtime_updated'));

    // Push to backend PostgreSQL
    try {
      await api.post(`/overtime/${id}/complete`, {
        completionNotes: data.completionNotes,
        completionPhotos: data.completionPhotos,
        actualEndTime,
      });
    } catch (err) {
      console.warn('[Overtime] Backend complete warning:', err);
    }

    return records[index];
  },

  // Admin Approval with Specified Approved Hours
  approveOvertimeWithHours: (
    id: string,
    approvedHours: number,
    adminId: string,
    adminName: string,
    notes?: string
  ): OvertimeRecord => {
    hrmService.init();
    const records = hrmService.getOvertimeRecords();
    const index = records.findIndex((r) => r.id === id);
    if (index === -1) throw new Error('Catatan lembur tidak ditemukan.');

    const rec = records[index];
    const totalPay = Math.round(approvedHours * rec.hourlyRate * rec.rateMultiplier);
    const startedAt = rec.startedAt || new Date().toISOString();
    const scheduledEndMs = new Date(startedAt).getTime() + approvedHours * 3600 * 1000;
    const scheduledEndTime = rec.scheduledEndTime || new Date(scheduledEndMs).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });

    records[index] = {
      ...rec,
      status: 'approved',
      approvedHours,
      durationHours: approvedHours,
      durationMinutes: approvedHours * 60,
      totalPay,
      overtimePhase: 'in_progress',
      startedAt,
      scheduledEndTime,
      approvedBy: adminId,
      approvedByName: adminName,
      approvalNotes: notes || `Disetujui ${approvedHours} Jam lembur`,
    };

    localStorage.setItem(STORAGE_KEYS.OVERTIME_RECORDS, JSON.stringify(records));
    window.dispatchEvent(new Event('hrm_overtime_updated'));

    // Notify Employee
    hrmService.addNotification({
      userId: rec.userId,
      recipientRole: 'karyawan',
      title: 'Pengajuan Lembur Disetujui',
      message: `Lembur Anda pada tanggal ${rec.date} telah disetujui sebanyak ${approvedHours} Jam oleh ${adminName}.${notes ? ' Catatan: ' + notes : ''}`,
      type: 'overtime',
      metadata: {
        overtimeId: rec.id,
        approvedHours,
        actionByAdminName: adminName,
      },
    });

    // Asynchronously push overtime approval to backend database
    api.put(`/overtime/${id}/status`, {
      status: 'approved',
      approvedHours,
      approverId: adminId,
      approverName: adminName,
      notes,
    }).catch((err) => {
      console.warn('[HRM] Warning syncing overtime approval to backend:', err);
    });

    return records[index];
  },

  rejectOvertime: (
    id: string,
    adminId: string,
    adminName: string,
    notes?: string
  ): OvertimeRecord => {
    hrmService.init();
    const records = hrmService.getOvertimeRecords();
    const index = records.findIndex((r) => r.id === id);
    if (index === -1) throw new Error('Catatan lembur tidak ditemukan.');

    const rec = records[index];
    records[index] = {
      ...rec,
      status: 'rejected',
      approvedBy: adminId,
      approvedByName: adminName,
      approvalNotes: notes || 'Ditolak oleh atasan / HRD',
    };

    localStorage.setItem(STORAGE_KEYS.OVERTIME_RECORDS, JSON.stringify(records));
    window.dispatchEvent(new Event('hrm_overtime_updated'));

    // Notify Employee
    hrmService.addNotification({
      userId: rec.userId,
      recipientRole: 'karyawan',
      title: 'Pengajuan Lembur Ditolak',
      message: `Pengajuan lembur Anda pada ${rec.date} tidak disetujui.${notes ? ' Alasan: ' + notes : ''}`,
      type: 'overtime',
      metadata: {
        overtimeId: rec.id,
        actionByAdminName: adminName,
      },
    });

    // Asynchronously push overtime rejection to backend database
    api.put(`/overtime/${id}/status`, {
      status: 'rejected',
      approverId: adminId,
      approverName: adminName,
      notes,
    }).catch((err) => {
      console.warn('[HRM] Warning syncing overtime rejection to backend:', err);
    });

    return records[index];
  },

  getUserTodayApprovedOvertime: (userId: string, dateStr?: string): OvertimeRecord | null => {
    hrmService.init();
    const targetDate = dateStr || getTodayDateStr();
    const records = hrmService.getOvertimeRecords();
    return (
      records.find(
        (r) => r.userId === userId && r.date === targetDate && r.status === 'approved'
      ) || null
    );
  },

  updateOvertimeStatus: async (
    id: string,
    status: OvertimeStatus,
    approvedBy: string,
    notes?: string,
    approvedHours?: number
  ): Promise<{ success: boolean; record?: OvertimeRecord; error?: string }> => {
    hrmService.init();
    try {
      // 1. Sync ke PostgreSQL database backend
      const apiRes: any = await api.put(`/overtime/${id}/status`, {
        status,
        approvedHours,
        approverId: approvedBy,
        approverName: approvedBy || 'Super Administrator',
        notes: notes || (status === 'approved' ? 'Disetujui oleh Super Administrator' : 'Ditolak'),
      });

      if (apiRes && apiRes.success === false) {
        return { success: false, error: apiRes.error || 'Gagal memperbarui status di server' };
      }

      // 2. Update local storage records & cache
      const records = hrmService.getOvertimeRecords();
      const index = records.findIndex((r) => r.id === id);
      const approver = hrmService.getUsers().find((u) => u.id === approvedBy || u.fullName === approvedBy);

      let record: OvertimeRecord;
      if (index !== -1) {
        records[index] = {
          ...records[index],
          status,
          approvedBy,
          approvedByName: approver?.fullName || approvedBy || 'Super Administrator',
          approvalNotes: notes || (status === 'approved' ? 'Disetujui' : 'Ditolak'),
          overtimePhase: status === 'approved' ? 'in_progress' : records[index].overtimePhase,
        };
        record = records[index];
      } else {
        record = {
          id,
          status,
          approvedBy,
          approvedByName: approver?.fullName || approvedBy || 'Super Administrator',
          approvalNotes: notes || (status === 'approved' ? 'Disetujui' : 'Ditolak'),
        } as any;
        records.unshift(record);
      }

      safeSetJson(STORAGE_KEYS.OVERTIME_RECORDS, records);
      window.dispatchEvent(new Event('hrm_overtime_updated'));
      window.dispatchEvent(new Event('hrm_data_updated'));

      return { success: true, record };
    } catch (err: any) {
      console.error('[HRM] Error updating overtime status:', err);
      return { success: false, error: err.message || 'Gagal memperbarui status lembur di database' };
    }
  },

  updateOvertimePaymentStatus: (
    id: string,
    paymentStatus: OvertimePaymentStatus
  ): OvertimeRecord => {
    hrmService.init();
    const records = hrmService.getOvertimeRecords();
    const index = records.findIndex((r) => r.id === id);
    if (index === -1) throw new Error('Catatan lembur tidak ditemukan.');

    records[index] = {
      ...records[index],
      paymentStatus,
    };

    localStorage.setItem(STORAGE_KEYS.OVERTIME_RECORDS, JSON.stringify(records));
    return records[index];
  },

  getOvertimeAnalytics: () => {
    hrmService.init();
    const records = hrmService.getOvertimeRecords();
    const divisions = hrmService.getDivisions();

    const totalHours = records.reduce((sum, r) => sum + (r.durationHours || 0), 0);
    const totalPay = records.reduce((sum, r) => sum + (r.totalPay || 0), 0);
    const approvedRecords = records.filter((r) => r.status === 'approved');
    const approvedPay = approvedRecords.reduce((sum, r) => sum + (r.totalPay || 0), 0);
    const pendingCount = records.filter((r) => r.status === 'pending').length;
    const paidRecords = records.filter((r) => r.paymentStatus === 'paid' || r.paymentStatus === 'included_in_payroll');
    const paidPay = paidRecords.reduce((sum, r) => sum + (r.totalPay || 0), 0);

    const divisionBreakdown = divisions.map((d) => {
      const divRecords = records.filter(
        (r) => r.divisionId === d.id || r.divisionName?.toLowerCase() === d.name.toLowerCase()
      );
      const hours = divRecords.reduce((sum, r) => sum + (r.durationHours || 0), 0);
      const pay = divRecords.reduce((sum, r) => sum + (r.totalPay || 0), 0);
      return {
        id: d.id,
        name: d.name,
        code: d.code,
        count: divRecords.length,
        hours: Number(hours.toFixed(1)),
        totalPay: pay,
      };
    });

    return {
      totalRecords: records.length,
      totalHours: Number(totalHours.toFixed(1)),
      totalPay,
      approvedPay,
      pendingCount,
      paidPay,
      divisionBreakdown,
    };
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // PAYROLL MODULE
  // ═══════════════════════════════════════════════════════════════════════════

  getPayrollSettings: (): PayrollSettings => {
    hrmService.init();
    try {
      const parsed = JSON.parse(
        localStorage.getItem(STORAGE_KEYS.PAYROLL_SETTINGS) ||
          JSON.stringify(DEFAULT_PAYROLL_SETTINGS)
      );
      delete parsed.defaultMealAllowance;
      delete parsed.defaultTransportAllowance;
      delete parsed.defaultHousingAllowance;
      delete parsed.defaultHealthAllowance;
      return parsed;
    } catch {
      return DEFAULT_PAYROLL_SETTINGS;
    }
  },

  updatePayrollSettings: (updates: Partial<PayrollSettings>): PayrollSettings => {
    const current = hrmService.getPayrollSettings();
    delete updates.defaultMealAllowance;
    delete updates.defaultTransportAllowance;
    delete updates.defaultHousingAllowance;
    delete updates.defaultHealthAllowance;
    const updated = { ...current, ...updates };
    localStorage.setItem(STORAGE_KEYS.PAYROLL_SETTINGS, JSON.stringify(updated));
    return updated;
  },

  // ─── Salary Profiles ───────────────────────────────────────────────────────
  getSalaryProfiles: (): EmployeeSalaryProfile[] => {
    hrmService.init();
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEYS.PAYROLL_SALARY_PROFILES) || '[]');
    } catch {
      return [];
    }
  },

  getSalaryProfile: (userId: string): EmployeeSalaryProfile | null => {
    const profiles = hrmService.getSalaryProfiles();
    return profiles.find((p) => p.userId === userId) || null;
  },

  upsertSalaryProfile: (data: Omit<EmployeeSalaryProfile, 'id' | 'updatedAt'>): EmployeeSalaryProfile => {
    const profiles = hrmService.getSalaryProfiles();
    const idx = profiles.findIndex((p) => p.userId === data.userId);
    const updated: EmployeeSalaryProfile = {
      ...data,
      positionAllowance: 0,
      mealAllowance: 0,
      transportAllowance: 0,
      housingAllowance: 0,
      healthAllowance: 0,
      otherAllowances: [],
      id: idx !== -1 ? profiles[idx].id : `sp-${Date.now()}`,
      updatedAt: new Date().toISOString(),
    };
    if (idx !== -1) {
      profiles[idx] = updated;
    } else {
      profiles.push(updated);
    }
    localStorage.setItem(STORAGE_KEYS.PAYROLL_SALARY_PROFILES, JSON.stringify(profiles));
    window.dispatchEvent(new Event('hrm_salary_profiles_updated'));

    // Asynchronously push to PostgreSQL database
    api.post('/payroll/profiles', {
      userId: data.userId,
      baseSalary: data.baseSalary,
      positionAllowance: 0,
      mealAllowance: 0,
      transportAllowance: 0,
      bankName: data.bankName,
      bankAccount: data.bankAccount,
      bankAccountName: data.bankAccountName,
    }).catch((err) => console.warn('[HRM] Warning syncing salary profile to backend:', err));

    return updated;
  },

  fetchUserSalarySlip: async (userId: string) => {
    try {
      const res = await api.get<{ success: boolean; slip: any }>(`/payroll/slip/${userId}`);
      if (res && res.success && res.slip) {
        return res.slip;
      }
    } catch (err) {
      console.warn('[HRM] Error fetching live salary slip from backend:', err);
    }
    return null;
  },

  deleteSalaryProfile: (userId: string) => {
    const profiles = hrmService.getSalaryProfiles().filter((p) => p.userId !== userId);
    localStorage.setItem(STORAGE_KEYS.PAYROLL_SALARY_PROFILES, JSON.stringify(profiles));
  },

  // ─── Payroll Periods ───────────────────────────────────────────────────────
  getPayrollPeriods: (): PayrollPeriod[] => {
    hrmService.init();
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEYS.PAYROLL_PERIODS) || '[]');
    } catch {
      return [];
    }
  },

  getPayrollPeriod: (id: string): PayrollPeriod | null => {
    return hrmService.getPayrollPeriods().find((p) => p.id === id) || null;
  },

  createPayrollPeriod: (month: number, year: number, notes?: string): PayrollPeriod => {
    const existing = hrmService.getPayrollPeriods();
    const dup = existing.find((p) => p.month === month && p.year === year);
    if (dup) throw new Error(`Periode ${dup.periodLabel} sudah ada.`);

    const monthNames = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
    const startDate = `${year}-${String(month).padStart(2,'0')}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${String(month).padStart(2,'0')}-${lastDay}`;

    const period: PayrollPeriod = {
      id: `pp-${year}${String(month).padStart(2,'0')}-${Date.now()}`,
      month,
      year,
      periodLabel: `${monthNames[month - 1]} ${year}`,
      startDate,
      endDate,
      status: 'draft',
      totalEmployees: 0,
      totalGross: 0,
      totalDeductions: 0,
      totalNet: 0,
      totalOvertimePay: 0,
      notes,
      createdAt: new Date().toISOString(),
    };
    existing.unshift(period);
    localStorage.setItem(STORAGE_KEYS.PAYROLL_PERIODS, JSON.stringify(existing));
    return period;
  },

  updatePayrollPeriodStatus: (
    id: string,
    status: PayrollPeriodStatus,
    approvedBy?: string,
    notes?: string
  ): PayrollPeriod => {
    const periods = hrmService.getPayrollPeriods();
    const idx = periods.findIndex((p) => p.id === id);
    if (idx === -1) throw new Error('Periode tidak ditemukan');
    const approver = approvedBy ? hrmService.getUsers().find((u) => u.id === approvedBy) : null;
    periods[idx] = {
      ...periods[idx],
      status,
      approvedBy: approvedBy || periods[idx].approvedBy,
      approvedByName: approver?.fullName || periods[idx].approvedByName,
      approvedAt: status === 'approved' ? new Date().toISOString() : periods[idx].approvedAt,
      paidAt: status === 'paid' ? new Date().toISOString() : periods[idx].paidAt,
      notes: notes !== undefined ? notes : periods[idx].notes,
    };
    localStorage.setItem(STORAGE_KEYS.PAYROLL_PERIODS, JSON.stringify(periods));
    return periods[idx];
  },

  deletePayrollPeriod: (id: string) => {
    const periods = hrmService.getPayrollPeriods().filter((p) => p.id !== id);
    localStorage.setItem(STORAGE_KEYS.PAYROLL_PERIODS, JSON.stringify(periods));
    // Also remove all slips for that period
    const slips = hrmService.getPayrollSlips().filter((s) => s.periodId !== id);
    localStorage.setItem(STORAGE_KEYS.PAYROLL_SLIPS, JSON.stringify(slips));
  },

  // ─── Payroll Slips ─────────────────────────────────────────────────────────
  getPayrollSlips: (): PayrollSlip[] => {
    hrmService.init();
    try {
      const raw: PayrollSlip[] = JSON.parse(localStorage.getItem(STORAGE_KEYS.PAYROLL_SLIPS) || '[]');
      // Sesuai aturan resmi PT. FAWWAZ RESKI PERWIRA: PPh 21 DITIADAKAN (Rp 0)
      let needsResave = false;
      const normalized = raw.map((s) => {
        if (s.pph21 && s.pph21 > 0) {
          needsResave = true;
          const bpjsK = Number(s.bpjsKesehatan || 0);
          const bpjsT = Number(s.bpjsKetenagakerjaan || 0);
          const late = Number(s.lateDeduction || 0);
          const abs = Number(s.absenceDeduction || 0);
          const otherDed = (s.otherDeductions || []).reduce((acc, d) => acc + (d.amount || 0), 0);
          const newTotDed = bpjsK + bpjsT + late + abs + otherDed;
          return {
            ...s,
            pph21: 0,
            totalDeductions: newTotDed,
            netSalary: Math.max(0, (s.grossIncome || 0) - newTotDed),
          };
        }
        return s;
      });
      if (needsResave) {
        localStorage.setItem(STORAGE_KEYS.PAYROLL_SLIPS, JSON.stringify(normalized));
      }
      return normalized;
    } catch {
      return [];
    }
  },

  getPayrollSlipsByPeriod: (periodId: string): PayrollSlip[] => {
    return hrmService.getPayrollSlips().filter((s) => s.periodId === periodId);
  },

  getPayrollSlipsByUser: (userId: string): PayrollSlip[] => {
    return hrmService.getPayrollSlips().filter((s) => s.userId === userId);
  },

  // Core calculation function: generate slip for one employee in a period
  calculateSlipForEmployee: (userId: string, period: PayrollPeriod): PayrollSlip | null => {
    const users = hrmService.getUsers();
    const employee = users.find((u) => u.id === userId && u.isActive);
    if (!employee || isSimulationAccount(employee)) return null;

    const profile = hrmService.getSalaryProfile(userId);
    const settings = hrmService.getPayrollSettings();
    const otSettings = hrmService.getOvertimeSettings();
    const empGroup = getEmployeeCategoryGroup(employee);
    const isKaryawanTetap = empGroup === 'KARYAWAN TETAP';
    const periodYm = `${period.year}-${String(period.month).padStart(2, '0')}`;
    const defaultWorkdays = countWeekdaysInMonth(periodYm);
    const workdaysInMonth = isKaryawanTetap
      ? getKaryawanTetapWorkdays(userId, periodYm, defaultWorkdays)
      : defaultWorkdays;

    // Kebijakan PT FRP: Upah Pokok Tunggal (Tanpa Tunjangan) & Karyawan Tetap Rp 140.000/hari kerja
    const baseSalary = isKaryawanTetap
      ? workdaysInMonth * KARYAWAN_TETAP_DAILY_RATE
      : (profile?.baseSalary || (employee as any).baseSalary || STANDARD_BASE_SALARY);
    const positionAllowance = 0;
    const transportAllowance = 0;
    const mealAllowance = 0;
    const housingAllowance = 0;
    const healthAllowance = 0;
    const otherAllowances: any[] = [];

    // ── Attendance in this period ──
    const allAttendance = hrmService.getAttendances();
    const periodAttendance = allAttendance.filter(
      (a) => matchesAttendanceUser(a, employee) && a.attendanceDate >= period.startDate && a.attendanceDate <= period.endDate
    );

    const presentDays = periodAttendance.filter((a) =>
      ['hadir', 'terlambat'].includes(a.status)
    ).length;
    const lateRecords = periodAttendance.filter((a) => a.status === 'terlambat');
    const lateCount = lateRecords.length;
    const totalLateMinutes = lateRecords.reduce((s, a) => s + (a.lateMinutes || 0), 0);

    const alpaDateSet = new Set<string>();
    for (const a of periodAttendance) {
      const st = String(a.status || '').toLowerCase();
      const sub = String((a as any).absentSubtype || '').toLowerCase();
      if (st === 'alpa' || st === 'alfa' || sub === 'mangkir') {
        const dt = String(a.attendanceDate || '').slice(0, 10);
        if (!isKaryawanTetap || isWeekdayIsoDate(dt)) {
          alpaDateSet.add(dt);
        }
      }
    }
    const absentCount = alpaDateSet.size;
    const leaveCount = periodAttendance.filter((a) =>
      ['izin', 'sakit', 'cuti'].includes(a.status)
    ).length;

    // ── Overtime in this period (ATURAN PT FRP: Pembayaran lembur adalah BULAN MUNDUR N-1, Karyawan Tetap Non-Lembur) ──
    const allOt = hrmService.getOvertimeRecords();
    const empNipNorm = normalizeNipCompact(employee.nip);

    // Hitung tanggal rentang bulan mundur (1 bulan sebelum periode berjalan)
    const pStart = new Date(period.startDate);
    const prevMonthDate = new Date(pStart.getFullYear(), pStart.getMonth() - 1, 1);
    const prevYear = prevMonthDate.getFullYear();
    const prevMonth = String(prevMonthDate.getMonth() + 1).padStart(2, '0');
    const lastDayPrevMonth = new Date(prevYear, prevMonthDate.getMonth() + 1, 0).getDate();
    const prevMonthStartStr = `${prevYear}-${prevMonth}-01`;
    const prevMonthEndStr = `${prevYear}-${prevMonth}-${String(lastDayPrevMonth).padStart(2, '0')}`;

    const periodOt = (!isKaryawanTetap && settings.includeOvertimeInPayroll)
      ? allOt.filter((r) => {
          const rNipNorm = normalizeNipCompact((r as any).userNip);
          const sameUser = r.userId === userId || (empNipNorm && rNipNorm && empNipNorm === rNipNorm);
          return (
            sameUser &&
            r.date >= prevMonthStartStr &&
            r.date <= prevMonthEndStr &&
            (r.status === 'approved' || (r as any).status === 'completed') &&
            r.paymentStatus !== 'paid'
          );
        })
      : [];

    const rawOvertimeHours = periodOt.reduce((s, r) => s + (Number((r as any).approvedHours ?? r.durationHours) || 0), 0);

    // PT FRP Overtime Rules:
    // - Dibayarkan di bulan mundur (N-1)
    // - Real jam lembur dikali 2 lalu dikali upah per jam
    // - Dibatasi: Shift Normal max 30 jam real (60 jam bayar), Day Shift max 56 jam real (112 jam bayar)
    const DAY_SHIFT_NIPS = new Set([
      'FR07001', 'FR07002', 'FR07003', 'FR07004', 'FR07005',
      'FR07007',
      'FR07013', 'FR07014', 'FR07015', 'FR07016', 'FR07017', 'FR07018', 'FR07019', 'FR07020', 'FR07021', 'FR07022',
      'FR07028',
      'FR07042', 'FR07044', 'FR07046'
    ]);
    const empShiftName = (employee.shiftName || profile?.shiftName || '').toUpperCase();
    const isDayShift = DAY_SHIFT_NIPS.has(employee.nip || '') || empShiftName.includes('DAY');

    const fwpOtCalc = isKaryawanTetap
      ? { totalOvertimePay: 0, cappedRealHours: 0 }
      : payrollTaxEngine.calculateFwpOvertimePay(
          baseSalary,
          rawOvertimeHours,
          isDayShift,
          employee.overtimeRateOverride || profile?.overtimeRateOverride
        );

    const overtimePay = fwpOtCalc.totalOvertimePay;
    const overtimeHours = fwpOtCalc.cappedRealHours;
    const overtimeRecordIds = periodOt.map((r) => r.id);

    // ── Income ──
    const fixedAllowances = positionAllowance + transportAllowance + mealAllowance + housingAllowance + healthAllowance;
    const otherTotal = otherAllowances.reduce((s, a) => s + a.amount, 0);
    const grossIncome = baseSalary + fixedAllowances + otherTotal + overtimePay;

    // ── Deductions ──
    const isSpecialOfficer = isLeadershipSpecialFieldOfficer(employee) || isLeadershipSpecialFieldOfficer(userId);
    const isLateEnabled = !isKaryawanTetap && (isSpecialOfficer || employee.isLateDeductionEnabled === true || profile?.isLateDeductionEnabled === true || settings.isLateDeductionEnabled === true);
    const ratePerMinute = employee.lateDeductionPerMinute || profile?.lateDeductionPerMinute || (isSpecialOfficer ? 1000 : (settings.lateDeductionPerMinute || 1000));

    const lateDeduction = isLateEnabled
      ? totalLateMinutes * ratePerMinute
      : 0;
    const absenceRate = isKaryawanTetap ? KARYAWAN_TETAP_DAILY_RATE : (settings.absenceDeductionPerDay || 155000);
    const absenceDeduction = absentCount * absenceRate;
    const bpjsKesehatan = isKaryawanTetap ? 0 : Math.round((settings.bpjsKesehatanEmployee / 100) * baseSalary);
    const bpjsKetenagakerjaan = isKaryawanTetap ? 0 : Math.round((settings.bpjsKetenagakerjaanEmployee / 100) * baseSalary);
    // Sesuai aturan resmi PT. FAWWAZ RESKI PERWIRA: PPh 21 DITIADAKAN / Rp 0
    const pph21 = 0;
    const totalDeductions = lateDeduction + absenceDeduction + bpjsKesehatan + bpjsKetenagakerjaan;

    const netSalary = Math.max(0, grossIncome - totalDeductions);

    const slip: PayrollSlip = {
      id: `slip-${userId}-${period.id}`,
      periodId: period.id,
      periodLabel: period.periodLabel,
      userId,
      userName: employee.fullName,
      userNip: employee.nip,
      divisionId: employee.divisionId,
      divisionName: employee.divisionName,
      employeeType: profile?.employeeType || 'tetap',
      bankName: profile?.bankName || '-',
      bankAccount: profile?.bankAccount || '-',
      bankAccountName: profile?.bankAccountName || employee.fullName,
      baseSalary,
      positionAllowance,
      transportAllowance,
      mealAllowance,
      housingAllowance,
      healthAllowance,
      otherAllowances,
      overtimePay,
      overtimeHours: Number(overtimeHours.toFixed(2)),
      grossIncome,
      lateDeduction,
      absenceDeduction,
      bpjsKesehatan,
      bpjsKetenagakerjaan,
      pph21,
      otherDeductions: [],
      totalDeductions,
      netSalary,
      workingDays: isKaryawanTetap ? workdaysInMonth : settings.workingDaysPerMonth,
      presentDays,
      lateCount,
      totalLateMinutes,
      absentCount,
      leaveCount,
      overtimeRecordIds,
      status: 'draft',
      createdAt: new Date().toISOString(),
      // Aturan PT FRP: Default slip TIDAK muncul di PWA kecuali diaktifkan superadmin atau diminta karyawan
      publishedToEmployee: false,
      requestedByEmployee: false,
      requestStatus: 'none',
    };
    return slip;
  },

  // Generate all slips for a period (for all active employees)
  generatePayrollSlips: (periodId: string): PayrollSlip[] => {
    const period = hrmService.getPayrollPeriod(periodId);
    if (!period) throw new Error('Periode tidak ditemukan');

    const users = hrmService.getUsers().filter((u) => u.isActive && u.roleName !== 'superadmin');
    const newSlips: PayrollSlip[] = [];

    for (const user of users) {
      const slip = hrmService.calculateSlipForEmployee(user.id, period);
      if (slip) newSlips.push(slip);
    }

    // Replace old slips for this period
    const otherSlips = hrmService.getPayrollSlips().filter((s) => s.periodId !== periodId);
    const allSlips = [...otherSlips, ...newSlips];
    localStorage.setItem(STORAGE_KEYS.PAYROLL_SLIPS, JSON.stringify(allSlips));

    // Update period summary totals
    const totalGross = newSlips.reduce((s, sl) => s + sl.grossIncome, 0);
    const totalDeductions = newSlips.reduce((s, sl) => s + sl.totalDeductions, 0);
    const totalNet = newSlips.reduce((s, sl) => s + sl.netSalary, 0);
    const totalOvertimePay = newSlips.reduce((s, sl) => s + sl.overtimePay, 0);

    const periods = hrmService.getPayrollPeriods();
    const idx = periods.findIndex((p) => p.id === periodId);
    if (idx !== -1) {
      periods[idx] = {
        ...periods[idx],
        status: 'processing',
        totalEmployees: newSlips.length,
        totalGross,
        totalDeductions,
        totalNet,
        totalOvertimePay,
      };
      localStorage.setItem(STORAGE_KEYS.PAYROLL_PERIODS, JSON.stringify(periods));
    }

    // Mark linked overtime records as included_in_payroll
    const otRecordIds = newSlips.flatMap((sl) => sl.overtimeRecordIds);
    if (otRecordIds.length > 0) {
      const otRecords = hrmService.getOvertimeRecords();
      const updated = otRecords.map((r) =>
        otRecordIds.includes(r.id) ? { ...r, paymentStatus: 'included_in_payroll' as const } : r
      );
      localStorage.setItem(STORAGE_KEYS.OVERTIME_RECORDS, JSON.stringify(updated));
    }

    return newSlips;
  },

  updatePayrollSlipStatus: (
    slipId: string,
    status: PayrollSlipStatus,
    approvedBy?: string,
    notes?: string
  ): PayrollSlip => {
    const slips = hrmService.getPayrollSlips();
    const idx = slips.findIndex((s) => s.id === slipId);
    if (idx === -1) throw new Error('Slip tidak ditemukan');
    const approver = approvedBy ? hrmService.getUsers().find((u) => u.id === approvedBy) : null;
    slips[idx] = {
      ...slips[idx],
      status,
      approvedBy: approvedBy || slips[idx].approvedBy,
      approvedByName: approver?.fullName || slips[idx].approvedByName,
      paidAt: status === 'paid' ? new Date().toISOString() : slips[idx].paidAt,
      notes: notes !== undefined ? notes : slips[idx].notes,
    };
    localStorage.setItem(STORAGE_KEYS.PAYROLL_SLIPS, JSON.stringify(slips));
    return slips[idx];
  },

  // ─── Kontrol Akses PWA Karyawan (Aturan PT FRP) ─────────────────────────
  togglePublishPayrollSlip: (slipId: string, published: boolean): PayrollSlip => {
    const slips = hrmService.getPayrollSlips();
    const idx = slips.findIndex((s) => s.id === slipId);
    if (idx === -1) throw new Error('Slip tidak ditemukan');
    slips[idx] = {
      ...slips[idx],
      publishedToEmployee: published,
      requestStatus: published && slips[idx].requestedByEmployee ? 'approved' : slips[idx].requestStatus,
    };
    localStorage.setItem(STORAGE_KEYS.PAYROLL_SLIPS, JSON.stringify(slips));
    api.put(`/api/payroll/slips/${slipId}/publish`, { published }).catch(() => {});
    return slips[idx];
  },

  bulkTogglePublishPayrollSlips: (periodId: string, published: boolean): number => {
    const slips = hrmService.getPayrollSlips();
    let count = 0;
    const updated = slips.map((s) => {
      if (s.periodId === periodId) {
        count++;
        return {
          ...s,
          publishedToEmployee: published,
          requestStatus: published && s.requestedByEmployee ? ('approved' as const) : s.requestStatus,
        };
      }
      return s;
    });
    localStorage.setItem(STORAGE_KEYS.PAYROLL_SLIPS, JSON.stringify(updated));
    api.post('/api/payroll/slips/bulk-publish', { periodId, published }).catch(() => {});
    return count;
  },

  requestPayrollSlipByEmployee: (userId: string, periodId?: string, reason?: string): boolean => {
    const slips = hrmService.getPayrollSlips();
    const userSlips = slips.filter((s) => s.userId === userId);
    const targetSlip = periodId ? userSlips.find((s) => s.periodId === periodId) : userSlips[0];
    if (targetSlip) {
      const idx = slips.findIndex((s) => s.id === targetSlip.id);
      if (idx !== -1) {
        slips[idx] = {
          ...slips[idx],
          requestedByEmployee: true,
          requestReason: reason || 'Permohonan slip gaji karyawan',
          requestedAt: new Date().toISOString(),
          requestStatus: 'pending',
        };
        localStorage.setItem(STORAGE_KEYS.PAYROLL_SLIPS, JSON.stringify(slips));
      }
    }
    api.post('/api/payroll/request-slip', { userId, periodId: targetSlip?.periodId || periodId, reason }).catch(() => {});
    return true;
  },

  getPublishedSlipsForUser: (userId: string): PayrollSlip[] => {
    return hrmService.getPayrollSlips().filter((s) => s.userId === userId && s.publishedToEmployee === true);
  },

  getPayrollAnalytics: () => {
    hrmService.init();
    const periods = hrmService.getPayrollPeriods();
    const slips = hrmService.getPayrollSlips().filter((s) => !isSimulationAccount(s.employeeName || s.employeeNip || s.userId));
    const users = hrmService.getUsers().filter((u) => u.isActive && !isSimulationAccount(u));
    const divisions = hrmService.getDivisions();

    const paidPeriods = periods.filter((p) => p.status === 'paid' || p.status === 'approved');
    const totalPayroll = paidPeriods.reduce((s, p) => s + p.totalNet, 0);
    const latestPeriod = periods[0] || null;
    const avgSalary = slips.length > 0
      ? slips.reduce((s, sl) => s + sl.netSalary, 0) / slips.length
      : 0;

    // Monthly trend (last 6 periods)
    const trend = periods.slice(0, 6).reverse().map((p) => ({
      label: p.periodLabel,
      gross: p.totalGross,
      net: p.totalNet,
      overtime: p.totalOvertimePay,
      employees: p.totalEmployees,
    }));

    // Division breakdown from latest period slips
    const latestSlips = latestPeriod ? slips.filter((s) => s.periodId === latestPeriod.id) : [];
    const divBreakdown = divisions.map((d) => {
      const divSlips = latestSlips.filter((s) => s.divisionId === d.id || s.divisionName === d.name);
      return {
        name: d.name,
        code: d.code,
        count: divSlips.length,
        totalNet: divSlips.reduce((s, sl) => s + sl.netSalary, 0),
        totalGross: divSlips.reduce((s, sl) => s + sl.grossIncome, 0),
      };
    }).filter((d) => d.count > 0);

    return {
      totalPayroll,
      avgSalary: Math.round(avgSalary),
      latestPeriod,
      totalEmployees: users.length,
      trend,
      divBreakdown,
      totalPeriods: periods.length,
    };
  },

  // ─── COMPANY PROFILE ──────────────────────────────────────────────────────
  getCompanyProfile(): CompanyProfile {
    const raw = localStorage.getItem(STORAGE_KEYS.COMPANY_PROFILE);
    if (raw) {
      try { return JSON.parse(raw) as CompanyProfile; } catch { /* fallthrough */ }
    }
    return { ...DEFAULT_COMPANY_PROFILE };
  },

  async updateCompanyProfile(data: Partial<CompanyProfile>): Promise<CompanyProfile> {
    const existing = hrmService.getCompanyProfile();
    const updated: CompanyProfile = {
      ...existing,
      ...data,
      updatedAt: new Date().toISOString(),
    };
    localStorage.setItem(STORAGE_KEYS.COMPANY_PROFILE, JSON.stringify(updated));
    window.dispatchEvent(new Event('hrm_company_updated'));
    try {
      await api.put('/company', updated);
    } catch (err) {
      console.warn('[HRM] Failed syncing company profile to PostgreSQL:', err);
    }
    return updated;
  },

  // ─── COMPANY DOCUMENTS ────────────────────────────────────────────────────
  getCompanyDocuments(): CompanyDocument[] {
    const raw = localStorage.getItem(STORAGE_KEYS.COMPANY_DOCUMENTS);
    if (raw) {
      try { return JSON.parse(raw) as CompanyDocument[]; } catch { /* fallthrough */ }
    }
    return [];
  },

  addCompanyDocument(doc: Omit<CompanyDocument, 'id' | 'uploadedAt'>): CompanyDocument {
    const docs = hrmService.getCompanyDocuments();
    const newDoc: CompanyDocument = {
      ...doc,
      id: `cdoc-${Date.now()}`,
      uploadedAt: new Date().toISOString(),
    };
    docs.unshift(newDoc);
    localStorage.setItem(STORAGE_KEYS.COMPANY_DOCUMENTS, JSON.stringify(docs));
    return newDoc;
  },

  deleteCompanyDocument(docId: string): void {
    const docs = hrmService.getCompanyDocuments().filter((d) => d.id !== docId);
    localStorage.setItem(STORAGE_KEYS.COMPANY_DOCUMENTS, JSON.stringify(docs));
  },

  // ─── EMPLOYEE DOCUMENTS ───────────────────────────────────────────────────
  getEmployeeDocuments(userId: string): EmployeeDocument[] {
    const users = hrmService.getUsers();
    const user = users.find((u) => u.id === userId);
    return user?.employeeDocuments || [];
  },

  addEmployeeDocument(userId: string, doc: Omit<EmployeeDocument, 'id' | 'userId' | 'uploadedAt'>): EmployeeDocument {
    const users = hrmService.getUsers();
    const userIdx = users.findIndex((u) => u.id === userId);
    if (userIdx === -1) throw new Error('Karyawan tidak ditemukan');
    const newDoc: EmployeeDocument = {
      ...doc,
      id: `edoc-${Date.now()}`,
      userId,
      uploadedAt: new Date().toISOString(),
    };
    const existing = users[userIdx].employeeDocuments || [];
    users[userIdx] = {
      ...users[userIdx],
      employeeDocuments: [newDoc, ...existing],
    };
    safeSetJson(STORAGE_KEYS.USERS, users);
    return newDoc;
  },

  deleteEmployeeDocument(userId: string, docId: string): void {
    const users = hrmService.getUsers();
    const userIdx = users.findIndex((u) => u.id === userId);
    if (userIdx === -1) return;
    users[userIdx] = {
      ...users[userIdx],
      employeeDocuments: (users[userIdx].employeeDocuments || []).filter((d) => d.id !== docId),
    };
    safeSetJson(STORAGE_KEYS.USERS, users);
  },

  // ─── GEOFENCE PERIMETER WATCHDOG & BREACH DISCIPLINARY ENGINE ─────────────
  getPerimeterViolations(): PerimeterViolation[] {
    return safeGetJson<PerimeterViolation[]>(STORAGE_KEYS.PERIMETER_VIOLATIONS, []);
  },

  getActivePerimeterViolation(userId: string, date?: string): PerimeterViolation | undefined {
    const today = date || getTodayDateStr();
    const violations = hrmService.getPerimeterViolations();
    return violations.find((v) => v.userId === userId && v.violationDate === today && v.status === 'active');
  },

  isUserOnApprovedPermit(userId: string, date?: string): boolean {
    const checkDate = date || getTodayDateStr();
    const leaves = hrmService.getLeaves();
    return leaves.some((l) => {
      if (l.userId !== userId || l.status !== 'approved') return false;
      return l.startDate <= checkDate && l.endDate >= checkDate;
    });
  },

  async reportPerimeterBreach(data: {
    userId: string;
    attendanceId?: string;
    divisionId?: string;
    distanceMeters: number;
    latitude?: number;
    longitude?: number;
    durationOutsideMinutes?: number;
    notes?: string;
  }): Promise<PerimeterViolation> {
    const today = getTodayDateStr();
    const user = hrmService.getUsers().find((u) => u.id === data.userId);
    const div = hrmService.getDivisions().find((d) => d.id === data.divisionId);

    // ⚡ Dispensasi Sah: Petugas Pelabuhan Maccini Baji saat Nihil Kapal Sandar (Standby On-Call)
    if (isMacciniBajiOfficer(user)) {
      const vStatus = safeGetJson<any>('hrm_maccini_vessel_status', { status: 'idle' });
      if (vStatus.status !== 'docking') {
        return {
          id: `exempt-${Date.now()}`,
          userId: data.userId,
          userName: user?.fullName || 'Karyawan',
          userNip: user?.nip || '',
          attendanceId: data.attendanceId,
          divisionId: data.divisionId,
          divisionName: div?.name || user?.divisionName || 'Pelabuhan Maccini Baji',
          violationDate: today,
          detectedAt: new Date().toISOString(),
          distanceMeters: data.distanceMeters,
          durationOutsideMinutes: data.durationOutsideMinutes || 0,
          status: 'resolved',
          notes: 'Dispensasi Sah: Standby On-Call Pelabuhan Maccini Baji (Nihil Kapal Bersandar)',
          createdAt: new Date().toISOString(),
        };
      }
    }

    const newViolation: PerimeterViolation = {
      id: `viol-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
      userId: data.userId,
      userName: user?.fullName || 'Karyawan',
      userNip: user?.nip || '',
      attendanceId: data.attendanceId,
      divisionId: data.divisionId,
      divisionName: div?.name || user?.divisionName || '',
      violationDate: today,
      detectedAt: new Date().toISOString(),
      distanceMeters: data.distanceMeters,
      exitLatitude: data.latitude,
      exitLongitude: data.longitude,
      durationOutsideMinutes: data.durationOutsideMinutes || 0,
      status: 'active',
      notes: data.notes || 'Meninggalkan area kantor tanpa izin dinas aktif saat jam kerja',
      createdAt: new Date().toISOString(),
    };

    // Update local violations
    const violations = hrmService.getPerimeterViolations();
    violations.unshift(newViolation);
    localStorage.setItem(STORAGE_KEYS.PERIMETER_VIOLATIONS, JSON.stringify(violations));

    // Update today's attendance: lock and mark breach
    const attendances = hrmService.getAttendances();
    const attIdx = attendances.findIndex((a) => a.userId === data.userId && a.attendanceDate === today);
    if (attIdx !== -1) {
      attendances[attIdx].isLocked = true;
      attendances[attIdx].isPerimeterBreached = true;
      attendances[attIdx].perimeterBreachCount = (attendances[attIdx].perimeterBreachCount || 0) + 1;
      attendances[attIdx].timeOutsideMinutes = (attendances[attIdx].timeOutsideMinutes || 0) + (data.durationOutsideMinutes || 0);
      if (!attendances[attIdx].securityFlags) attendances[attIdx].securityFlags = [];
      if (!attendances[attIdx].securityFlags!.includes('PERIMETER_ABANDONMENT_BREACH_DETECTED')) {
        attendances[attIdx].securityFlags!.push('PERIMETER_ABANDONMENT_BREACH_DETECTED');
      }
      hrmService.saveAttendances(attendances);
    }

    // Add high-priority local notification
    hrmService.addNotification({
      userId: data.userId,
      title: 'PERINGATAN DISIPLIN: Pelanggaran Perimeter Terdeteksi',
      message: 'Anda terdeteksi meninggalkan area kerja tanpa izin resmi. Presensi checkout dibekukan otomatis demi integritas sistem.',
      type: 'alert',
      isRead: false,
    });

    window.dispatchEvent(new Event('hrm_data_updated'));

    // Push to backend API
    try {
      await api.post('/geofence/report-breach', data);
    } catch (err) {
      console.warn('[PerimeterWatchdog] Backend report breach warning:', err);
    }

    return newViolation;
  },

  async resolvePerimeterBreach(data: {
    violationId: string;
    userId?: string;
    attendanceId?: string;
    resolvedBy: string;
    resolutionNotes: string;
    unlockAttendance: boolean;
  }): Promise<void> {
    const violations = hrmService.getPerimeterViolations();
    const vIdx = violations.findIndex((v) => v.id === data.violationId);
    const resolver = hrmService.getUsers().find((u) => u.id === data.resolvedBy);

    if (vIdx !== -1) {
      violations[vIdx].status = 'resolved';
      violations[vIdx].resolutionNotes = data.resolutionNotes;
      violations[vIdx].resolvedBy = data.resolvedBy;
      violations[vIdx].resolvedByName = resolver?.fullName || 'Atasan / HRD';
      violations[vIdx].resolvedAt = new Date().toISOString();
      localStorage.setItem(STORAGE_KEYS.PERIMETER_VIOLATIONS, JSON.stringify(violations));
    }

    if (data.unlockAttendance) {
      const targetUserId = data.userId || (vIdx !== -1 ? violations[vIdx].userId : undefined);
      if (targetUserId) {
        const attendances = hrmService.getAttendances();
        const attIdx = attendances.findIndex(
          (a) => a.userId === targetUserId && (data.attendanceId ? a.id === data.attendanceId : true)
        );
        if (attIdx !== -1) {
          attendances[attIdx].isLocked = false;
          attendances[attIdx].isPerimeterBreached = false;
          attendances[attIdx].isRemoteUnlocked = true;
          attendances[attIdx].remoteUnlockedBy = resolver?.fullName || data.resolvedBy || 'Superadmin';
          attendances[attIdx].remoteUnlockedAt = new Date().toISOString();
          attendances[attIdx].notes = (attendances[attIdx].notes ? attendances[attIdx].notes + ' | ' : '') + `[Dispensasi Perimeter oleh Atasan: ${data.resolutionNotes}]`;
          hrmService.saveAttendances(attendances);
        }
      }
    }

    window.dispatchEvent(new Event('hrm_data_updated'));
    window.dispatchEvent(new Event('hrm_attendance_updated'));

    try {
      await api.post('/geofence/resolve-breach', data);
    } catch (err) {
      console.warn('[PerimeterWatchdog] Backend resolve breach warning:', err);
    }
  },

  // ─── SHIFT SWAP & VACANCY METHODS (DANRU -> KORLAP) ─────────────────────────
  getShiftSwaps: async (userId?: string, role?: string): Promise<ShiftSwapRecord[]> => {
    try {
      const q = new URLSearchParams();
      if (userId) q.set('userId', userId);
      if (role) q.set('role', role);
      const res = await api.get<{ success: boolean; data: ShiftSwapRecord[] }>(`/shift-swaps?${q.toString()}`);
      return res.data || [];
    } catch (err) {
      console.warn('[ShiftSwaps] Failed to fetch shift swaps:', err);
      return [];
    }
  },

  getSmartSubstituteCandidates: async (
    requesterId: string,
    swapDate: string,
    originalShift?: string
  ): Promise<SmartSubstituteCandidate[]> => {
    try {
      const q = new URLSearchParams({
        requesterId,
        swapDate,
        originalShift: originalShift || 'Reguler',
      });
      const res = await api.get<{ success: boolean; data: SmartSubstituteCandidate[] }>(
        `/shift-swaps/smart-candidates?${q.toString()}`
      );
      return res.data || [];
    } catch (err) {
      console.warn('[ShiftSwaps] Failed to fetch smart candidates:', err);
      return [];
    }
  },

  submitShiftSwap: async (data: {
    requester_id: string;
    swap_date: string;
    original_shift: string;
    target_shift?: string;
    reason: string;
    notes?: string;
  }): Promise<{ success: boolean; data?: ShiftSwapRecord; error?: string }> => {
    try {
      const res = await api.post<{ success: boolean; data?: ShiftSwapRecord; error?: string }>(
        '/shift-swaps',
        data
      );
      window.dispatchEvent(new Event('hrm_data_updated'));
      window.dispatchEvent(new Event('hrm_swaps_updated'));
      return res;
    } catch (err: any) {
      return { success: false, error: err.message || 'Gagal mengajukan permohonan' };
    }
  },

  danruRecommendSwap: async (
    swapId: string,
    data: {
      danru_id: string;
      recommended_substitute_id: string;
      notes?: string;
    }
  ): Promise<{ success: boolean; data?: ShiftSwapRecord; error?: string }> => {
    try {
      const res = await api.put<{ success: boolean; data?: ShiftSwapRecord; error?: string }>(
        `/shift-swaps/${swapId}/danru-recommend`,
        data
      );
      window.dispatchEvent(new Event('hrm_data_updated'));
      window.dispatchEvent(new Event('hrm_swaps_updated'));
      return res;
    } catch (err: any) {
      return { success: false, error: err.message || 'Gagal mengirim rekomendasi' };
    }
  },

  korlapApproveSwap: async (
    swapId: string,
    data: {
      korlap_id: string;
      status: 'approved' | 'rejected';
      substitute_id?: string;
      notes?: string;
    }
  ): Promise<{ success: boolean; data?: ShiftSwapRecord; error?: string }> => {
    try {
      const res = await api.put<{ success: boolean; data?: ShiftSwapRecord; error?: string }>(
        `/shift-swaps/${swapId}/approval`,
        data
      );
      window.dispatchEvent(new Event('hrm_data_updated'));
      window.dispatchEvent(new Event('hrm_swaps_updated'));
      return res;
    } catch (err: any) {
      return { success: false, error: err.message || 'Gagal memproses persetujuan Korlap' };
    }
  },

  approveShiftSwap: async (swapId: string, approverName: string, isApprove: boolean): Promise<{ success: boolean; data?: ShiftSwapRecord; error?: string }> => {
    return hrmService.korlapApproveSwap(swapId, {
      korlap_id: approverName,
      status: isApprove ? 'approved' : 'rejected',
      notes: `Diproses oleh ${approverName}`,
    });
  },

  getEmployeeSchedulePreview: async (userId: string, date: string) => {
    try {
      return await api.get<{ success: boolean; data: any; error?: string }>(
        `/shift-swaps/employee-schedule-preview?userId=${encodeURIComponent(userId)}&date=${encodeURIComponent(date)}`
      );
    } catch (err: any) {
      return { success: false, error: err.message || 'Gagal memuat pratinjau jadwal' };
    }
  },

  directExecuteShiftSwap: async (payload: {
    employeeAId: string;
    employeeBId: string;
    swapDate: string;
    swapType?: string;
    operatorId?: string;
    operatorRole?: string;
    operatorName?: string;
    reason?: string;
    customNotes?: string;
    forceOverrideFatigue?: boolean;
  }) => {
    try {
      const res = await api.post<{
        success: boolean;
        message: string;
        warning?: string;
        code?: string;
        error?: string;
        data?: any;
        swapDetail?: any;
      }>('/shift-swaps/direct-execution', payload);
      window.dispatchEvent(new Event('hrm_data_updated'));
      window.dispatchEvent(new Event('hrm_swaps_updated'));
      window.dispatchEvent(new Event('hrm_roster_updated'));
      return res;
    } catch (err: any) {
      const respData = err?.response?.data;
      return {
        success: false,
        error: respData?.error || err.message || 'Gagal mengeksekusi tukar shift langsung',
        warning: respData?.warning,
        code: respData?.code,
      };
    }
  },

  getFieldRecap: async (params?: {
    period?: 'current_month' | 'last_month' | 'year' | 'ytd' | 'tahunan';
    divisionId?: string;
    startDate?: string;
    endDate?: string;
  }): Promise<{ success: boolean; data?: { summary: any; roster: any[] }; error?: string }> => {
    try {
      const query = new URLSearchParams(params as any).toString();
      const res = await api.get<{ success: boolean; data?: { summary: any; roster: any[] }; error?: string }>(
        `/analytics/field-recap?${query}`
      );
      return res;
    } catch (err: any) {
      return { success: false, error: err.message || 'Gagal memuat data rekapan lapangan' };
    }
  },

  getExecutiveRadar: async (params?: {
    year?: number;
    month?: number;
  }): Promise<{ success: boolean; data?: any; error?: string }> => {
    try {
      const query = new URLSearchParams(params as any).toString();
      const res = await api.get<{ success: boolean; data?: any; error?: string }>(
        `/analytics/executive-radar?${query}`
      );
      return res;
    } catch (err: any) {
      return { success: false, error: err.message || 'Gagal memuat executive radar analytics' };
    }
  },

  // ─── DISCIPLINARY & SURAT PERINGATAN (SP 1, 2, 3) ─────────────────────────
  getDisciplinaryRecords: (): DisciplinaryRecord[] => {
    return safeGetJson<DisciplinaryRecord[]>(STORAGE_KEYS.DISCIPLINARY, []);
  },

  addDisciplinaryRecord: async (
    record: Omit<DisciplinaryRecord, 'id' | 'createdAt'>
  ): Promise<{ success: boolean; data?: DisciplinaryRecord; error?: string }> => {
    try {
      const res = await api.post<{ success: boolean; data: DisciplinaryRecord }>('/disciplinary', record);
      if (res && res.success && res.data) {
        const current = safeGetJson<DisciplinaryRecord[]>(STORAGE_KEYS.DISCIPLINARY, []);
        safeSetJson(STORAGE_KEYS.DISCIPLINARY, [res.data, ...current]);
        window.dispatchEvent(new Event('hrm_disciplinary_updated'));
        return { success: true, data: res.data };
      }
      return { success: false, error: 'Gagal mencatat sanksi pelanggaran' };
    } catch (err: any) {
      return { success: false, error: err.message || 'Error server saat mencatat sanksi' };
    }
  },

  updateDisciplinaryStatus: async (
    id: string,
    status: DisciplinaryStatus,
    notes?: string
  ): Promise<{ success: boolean; data?: DisciplinaryRecord; error?: string }> => {
    try {
      const res = await api.put<{ success: boolean; data: DisciplinaryRecord }>(`/disciplinary/${id}/status`, { status, notes });
      if (res && res.success) {
        const current = safeGetJson<DisciplinaryRecord[]>(STORAGE_KEYS.DISCIPLINARY, []);
        const updated = current.map((c) => (c.id === id ? { ...c, status, notes: notes || c.notes } : c));
        safeSetJson(STORAGE_KEYS.DISCIPLINARY, updated);
        window.dispatchEvent(new Event('hrm_disciplinary_updated'));
        return { success: true, data: res.data };
      }
      return { success: false, error: 'Gagal memperbarui status pelanggaran' };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  },

  deleteDisciplinaryRecord: async (id: string): Promise<{ success: boolean; error?: string }> => {
    try {
      await api.delete(`/disciplinary/${id}`);
      const current = safeGetJson<DisciplinaryRecord[]>(STORAGE_KEYS.DISCIPLINARY, []);
      safeSetJson(STORAGE_KEYS.DISCIPLINARY, current.filter((c) => c.id !== id));
      window.dispatchEvent(new Event('hrm_disciplinary_updated'));
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  },

  // ─── KPI & PERFORMANCE APPRAISAL ───────────────────────────────────────────
  getKpiRecords: (month?: string): EmployeeKpiRecord[] => {
    const list = safeGetJson<EmployeeKpiRecord[]>(STORAGE_KEYS.EMPLOYEE_KPI, []);
    if (month) return list.filter((k) => k.periodMonth === month);
    return list;
  },

  saveKpiRecord: async (
    kpi: Omit<EmployeeKpiRecord, 'id' | 'createdAt'>
  ): Promise<{ success: boolean; data?: EmployeeKpiRecord; error?: string }> => {
    try {
      const res = await api.post<{ success: boolean; data: EmployeeKpiRecord }>('/kpi', kpi);
      if (res && res.success && res.data) {
        const current = safeGetJson<EmployeeKpiRecord[]>(STORAGE_KEYS.EMPLOYEE_KPI, []);
        const filtered = current.filter((c) => !(c.userId === kpi.userId && c.periodMonth === kpi.periodMonth));
        safeSetJson(STORAGE_KEYS.EMPLOYEE_KPI, [res.data, ...filtered]);
        window.dispatchEvent(new Event('hrm_kpi_updated'));
        return { success: true, data: res.data };
      }
      return { success: false, error: 'Gagal menyimpan KPI karyawan' };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  },

  deleteKpiRecord: async (id: string): Promise<{ success: boolean; error?: string }> => {
    try {
      await api.delete(`/kpi/${id}`);
      const current = safeGetJson<EmployeeKpiRecord[]>(STORAGE_KEYS.EMPLOYEE_KPI, []);
      safeSetJson(STORAGE_KEYS.EMPLOYEE_KPI, current.filter((c) => c.id !== id));
      window.dispatchEvent(new Event('hrm_kpi_updated'));
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  },

  // ─── MANUAL ATTENDANCE CORRECTION & ENTRY ─────────────────────────────────
  correctAttendance: async (
    id: string,
    updates: { status?: AttendanceStatus; clockIn?: string; clockOut?: string; notes?: string; lateMinutes?: number; shiftId?: string; shiftName?: string }
  ): Promise<{ success: boolean; data?: AttendanceRecord; error?: string }> => {
    try {
      const res = await api.put<{ success: boolean; data: any; message?: string }>(`/attendances/${id}/manual-correct`, updates);
      if (res && res.success) {
        if (res.data) {
          const current = hrmService.getAttendances();
          const idx = current.findIndex((a) => a.id === id);
          if (idx !== -1) {
            current[idx] = { ...current[idx], ...res.data };
          }
          hrmService.saveAttendances(current);
        }
        window.dispatchEvent(new Event('hrm_attendance_updated'));
        window.dispatchEvent(new Event('hrm_data_updated'));
        hrmService.syncWithBackend(true).catch(() => null);
        return { success: true, data: res.data };
      }
      return { success: false, error: 'Gagal mengoreksi data presensi' };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  },

  deleteAttendance: async (id: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const res = await api.delete<{ success: boolean; message?: string }>(`/attendances/${id}`);
      if (res && res.success) {
        const current = hrmService.getAttendances().filter((a) => a.id !== id);
        hrmService.saveAttendances(current);
        window.dispatchEvent(new Event('hrm_attendance_updated'));
        window.dispatchEvent(new Event('hrm_data_updated'));
        hrmService.syncWithBackend(true).catch(() => null);
        return { success: true };
      }
      return { success: false, error: 'Gagal menghapus data presensi' };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  },

  addManualAttendance: async (entry: {
    userId: string;
    attendanceDate: string;
    status: AttendanceStatus;
    clockIn?: string;
    clockOut?: string;
    notes?: string;
    lateMinutes?: number;
  }): Promise<{ success: boolean; data?: AttendanceRecord; error?: string }> => {
    try {
      const res = await api.post<{ success: boolean; data: any }>('/attendances/manual-entry', entry);
      if (res && res.success) {
        if (res.data) {
          const current = hrmService.getAttendances();
          current.unshift(res.data);
          hrmService.saveAttendances(current);
        }
        window.dispatchEvent(new Event('hrm_attendance_updated'));
        window.dispatchEvent(new Event('hrm_data_updated'));
        hrmService.syncWithBackend(true).catch(() => null);
        return { success: true, data: res.data };
      }
      return { success: false, error: 'Gagal menambah data presensi manual' };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  },

  // ─── PERIODE OPERASIONAL & BULAN/TAHUN BERJALAN ─────────────────────────────
  getFiscalPeriod: (): FiscalPeriodSettings => {
    hrmService.init();
    const stored = localStorage.getItem(STORAGE_KEYS.FISCAL_PERIOD);
    if (!stored) {
      return DEFAULT_FISCAL_PERIOD;
    }
    try {
      return { ...DEFAULT_FISCAL_PERIOD, ...JSON.parse(stored) };
    } catch {
      return DEFAULT_FISCAL_PERIOD;
    }
  },

  updateFiscalPeriod: (updates: Partial<FiscalPeriodSettings>): FiscalPeriodSettings => {
    hrmService.init();
    const current = hrmService.getFiscalPeriod();
    const updated: FiscalPeriodSettings = {
      ...current,
      ...updates,
      lastUpdated: new Date().toISOString(),
    };
    localStorage.setItem(STORAGE_KEYS.FISCAL_PERIOD, JSON.stringify(updated));
    window.dispatchEvent(new CustomEvent('hrm_fiscal_period_updated', { detail: updated }));
    return updated;
  },

  // ─── SISTEM TUTUP BUKU AKHIR TAHUN (YEAR-END CLOSING) ─────────────────────────
  getYearEndClosings: (): YearEndClosingRecord[] => {
    hrmService.init();
    return safeGetJson<YearEndClosingRecord[]>(STORAGE_KEYS.YEAR_END_CLOSINGS, []);
  },

  getYearEndAuditSummary: (year: number) => {
    hrmService.init();
    const users = hrmService.getUsers().filter((u) => u.role !== 'superadmin');
    const attendances = hrmService.getAttendances();
    const overtimes = hrmService.getOvertimeRecords();
    const payrollSlips = hrmService.getPayrollSlips();

    const yearPrefix = `${year}-`;

    // Presensi tahunan
    const yearAttendances = attendances.filter((a) => a.attendanceDate && a.attendanceDate.startsWith(yearPrefix));
    const totalPresences = yearAttendances.filter((a) => a.status === 'hadir' || a.status === 'terlambat').length;

    // Lembur tahunan
    const yearOvertimes = overtimes.filter((o) => o.date && o.date.startsWith(yearPrefix) && o.status === 'approved');
    const totalAnnualOvertimeHours = yearOvertimes.reduce((acc, o) => acc + (o.durationHours || 0), 0);
    const totalAnnualOvertimePay = yearOvertimes.reduce((acc, o) => acc + (o.totalPay || 0), 0);

    // Gaji & Pajak tahunan
    const yearSlips = payrollSlips.filter((s) => s.periodMonth && s.periodMonth.startsWith(yearPrefix));
    const totalAnnualGrossPayroll = yearSlips.reduce((acc, s) => acc + (s.grossIncome || 0), 0);
    const totalAnnualTaxPph21 = yearSlips.reduce((acc, s) => acc + (s.pph21 || 0), 0);

    // Saldo cuti terkini
    const totalRemainingLeave = users.reduce((acc, u) => {
      const quota = u.annual_leave_quota ?? 12;
      const used = u.used_leave_days ?? 0;
      return acc + Math.max(0, quota - used);
    }, 0);

    return {
      year,
      totalEmployees: users.length,
      totalPresences,
      totalAnnualOvertimeHours: Number(totalAnnualOvertimeHours.toFixed(1)),
      totalAnnualOvertimePay,
      totalAnnualGrossPayroll,
      totalAnnualTaxPph21,
      totalRemainingLeave,
    };
  },

  executeYearEndClosing: (params: {
    closedYear: number;
    newActiveYear: number;
    closedBy: string;
    closedByName: string;
    leaveCarryOverPolicy: LeaveCarryOverPolicy;
    maxCarryOverDays: number;
    newAnnualLeaveQuota: number;
    notes?: string;
  }): YearEndClosingRecord => {
    hrmService.init();
    const {
      closedYear,
      newActiveYear,
      closedBy,
      closedByName,
      leaveCarryOverPolicy,
      maxCarryOverDays,
      newAnnualLeaveQuota,
      notes,
    } = params;

    const summary = hrmService.getYearEndAuditSummary(closedYear);
    const users = hrmService.getUsers();

    let totalCarriedOver = 0;
    let totalForfeited = 0;

    // Update leave quotas for all non-superadmin users
    const updatedUsers = users.map((u) => {
      if (u.role === 'superadmin') return u;

      const currentQuota = u.annual_leave_quota ?? 12;
      const currentUsed = u.used_leave_days ?? 0;
      const remaining = Math.max(0, currentQuota - currentUsed);

      let carryOver = 0;
      let forfeited = 0;

      if (leaveCarryOverPolicy === 'carry_over_all') {
        carryOver = remaining;
      } else if (leaveCarryOverPolicy === 'partial_max_days') {
        carryOver = Math.min(remaining, maxCarryOverDays);
        forfeited = Math.max(0, remaining - maxCarryOverDays);
      } else {
        // forfeit
        forfeited = remaining;
        carryOver = 0;
      }

      totalCarriedOver += carryOver;
      totalForfeited += forfeited;

      const updatedAnnualQuota = newAnnualLeaveQuota + carryOver;

      return {
        ...u,
        annual_leave_quota: updatedAnnualQuota,
        used_leave_days: 0, // Reset usage for new fiscal year
        previous_year_carried_leave: carryOver,
        previous_year_forfeited_leave: forfeited,
      };
    });

    localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(updatedUsers));

    // Create YearEndClosingRecord
    const closingRecord: YearEndClosingRecord = {
      id: `closing-${closedYear}-${Date.now()}`,
      closedYear,
      newActiveYear,
      closedAt: new Date().toISOString(),
      closedBy,
      closedByName,
      totalEmployeesProcessed: summary.totalEmployees,
      leaveCarryOverPolicy,
      maxCarryOverDays,
      newAnnualLeaveQuota,
      totalLeaveCarriedOver: totalCarriedOver,
      totalLeaveForfeited: totalForfeited,
      totalAnnualGrossPayroll: summary.totalAnnualGrossPayroll,
      totalAnnualOvertimePay: summary.totalAnnualOvertimePay,
      totalAnnualOvertimeHours: summary.totalAnnualOvertimeHours,
      totalAnnualTaxPph21: summary.totalAnnualTaxPph21,
      totalAnnualPresences: summary.totalPresences,
      auditHash: `FRP-AUDIT-${closedYear}-${Date.now().toString(36).toUpperCase()}`,
      notes: notes || `Tutup buku akhir tahun ${closedYear} berhasil dilaksanakan sesuai kebijakan HR FRP.`,
      archiveStatus: 'locked',
    };

    const existingClosings = hrmService.getYearEndClosings();
    existingClosings.unshift(closingRecord);
    localStorage.setItem(STORAGE_KEYS.YEAR_END_CLOSINGS, JSON.stringify(existingClosings));

    // Update active fiscal period to new year, Month 1 (Januari)
    hrmService.updateFiscalPeriod({
      activeYear: newActiveYear,
      activeMonth: 1,
      isPeriodLocked: false,
    });

    window.dispatchEvent(new Event('hrm_users_updated'));
    window.dispatchEvent(new Event('hrm_year_end_closing_completed'));

    return closingRecord;
  },
};
