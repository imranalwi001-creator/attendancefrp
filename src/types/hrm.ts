export interface Role {
  id: string;
  name: string; // 'superadmin' | 'admin' | 'hrd' | 'pimpinan' | 'keuangan' | 'karyawan' | string
  label: string;
  description: string;
  isSystem: boolean;
  permissions: string[];
}

export interface AppSettings {
  appName: string;
  logoUrl: string | null;
  breakPolicyEnabled?: boolean;
  breakDurationMinutes?: number;
  breakAllowOutside?: boolean;
  breakStartTime?: string; // Default '12:00' WITA
  breakEndTime?: string;   // Default '13:00' WITA
}

// ─── COMPANY PROFILE ─────────────────────────────────────────────────────────
export interface CompanyProfile {
  id: string;
  companyName: string;           // Nama resmi (e.g. "PT. FAWWAZ RESKI PERWIRA")
  shortName?: string;            // Nama singkat / brand
  legalType: string;             // 'PT' | 'CV' | 'Yayasan' | 'UD' | 'Koperasi' | string
  businessSector?: string;       // Bidang usaha / industri
  foundedDate?: string;          // YYYY-MM-DD
  npwp?: string;                 // Nomor NPWP perusahaan
  nib?: string;                  // Nomor Induk Berusaha
  siupNumber?: string;           // No. SIUP / TDP
  deedNumber?: string;           // Nomor Akta Pendirian
  deedNotary?: string;           // Nama Notaris
  skMenkumham?: string;          // No. SK Kemenkumham
  totalEmployees?: number;       // Estimasi jumlah karyawan
  // Alamat
  address: string;               // Alamat lengkap
  city?: string;
  province?: string;
  postalCode?: string;
  country?: string;
  // Kontak
  phone?: string;
  fax?: string;
  email?: string;
  website?: string;
  // Sosial Media
  instagram?: string;
  linkedin?: string;
  facebook?: string;
  // Visi Misi
  vision?: string;
  mission?: string;
  // Pimpinan
  directorName?: string;         // Direktur / Pemilik
  hrManagerName?: string;        // Manajer HRD
  logoUrl?: string | null;
  updatedAt: string;
}

// ─── COMPANY DOCUMENTS ───────────────────────────────────────────────────────
export type CompanyDocumentType =
  | 'akta_pendirian'
  | 'sk_kemenkumham'
  | 'npwp'
  | 'siup'
  | 'nib'
  | 'tdp'
  | 'iso'
  | 'sertifikasi'
  | 'perjanjian'
  | 'lainnya';

export interface CompanyDocument {
  id: string;
  name: string;                  // Nama dokumen
  type: CompanyDocumentType;
  fileUrl: string;               // Base64 atau URL
  fileType?: string;             // 'pdf' | 'jpg' | 'png' | 'docx'
  fileSizeKb?: number;
  issuedDate?: string;           // Tanggal terbit
  expiryDate?: string;           // Tanggal kadaluarsa (opsional)
  notes?: string;
  uploadedAt: string;
  uploadedBy?: string;
}

// ─── EMPLOYEE DOCUMENTS ──────────────────────────────────────────────────────
export type EmployeeDocumentType =
  | 'ktp'
  | 'kk'
  | 'npwp'
  | 'ijazah'
  | 'transkrip'
  | 'cv'
  | 'sertifikat'
  | 'kontrak_kerja'
  | 'bpjs_kesehatan'
  | 'bpjs_ketenagakerjaan'
  | 'surat_referensi'
  | 'lainnya';

export interface EmployeeDocument {
  id: string;
  userId: string;
  name: string;                  // Nama dokumen
  type: EmployeeDocumentType;
  fileUrl: string;               // Base64 atau URL
  fileType?: string;
  fileSizeKb?: number;
  uploadedAt: string;
  notes?: string;
}

export interface DivisionAssignedPost {
  id?: string;
  code: string;
  name: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  description?: string;
  allowClockIn?: boolean;   // Sah untuk presensi masuk (default true)
  allowClockOut?: boolean;  // Sah untuk presensi pulang (default true)
  isClockOutOnly?: boolean; // Khusus hanya untuk ceklok pulang (cth: Pos OGS)
}

export const FIELD_SENTINEL_6_POST_PRESETS: DivisionAssignedPost[] = [
  {
    code: 'PELABUHAN MACCINI BAJI',
    name: 'Pelabuhan Maccini Baji',
    latitude: -4.773545,
    longitude: 119.487525,
    radiusMeters: 500,
    description: 'Area Pelabuhan Maccini Baji / Dermaga Pangkep',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'MATCH-MCBAJI',
    name: 'Matching Maccini Baji',
    latitude: -4.809100,
    longitude: 119.548800,
    radiusMeters: 250,
    description: 'Pos Distribusi & Inventory Pelabuhan Biringkassi / Maccini Baji',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'KANTOR FRP',
    name: 'FRP (Kantor Umum)',
    latitude: -4.794135,
    longitude: 119.604382,
    radiusMeters: 100,
    description: 'Kantor umum FRP',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'KANTOR MATCHING BONTOA',
    name: 'Matching Bontoa',
    latitude: -4.802450,
    longitude: 119.598640,
    radiusMeters: 250,
    description: 'Kantor Matching Bontoa',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'KANTOR PUSAT',
    name: 'Central Office (Kantor Pusat)',
    latitude: -4.800089,
    longitude: 119.608477,
    radiusMeters: 250,
    description: 'Kantor Pusat PT FRP',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'KANTOR STAFF',
    name: 'Staff Office (Kantor Staff)',
    latitude: -4.789289,
    longitude: 119.612770,
    radiusMeters: 250,
    description: 'Area Kantor Staff',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'PINTU OGS',
    name: 'Pos OGS',
    latitude: -4.787904,
    longitude: 119.613399,
    radiusMeters: 60,
    description: 'Titik Pos OGS (Khusus Ceklok Pulang)',
    allowClockIn: false,
    allowClockOut: true,
    isClockOutOnly: true,
  },
  {
    code: 'WISMA RUMAH TANGGA',
    name: 'Wisma Rumah Tangga',
    latitude: -4.792870,
    longitude: 119.608797,
    radiusMeters: 250,
    description: 'Wisma Rumah Tangga FRP',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'TIMBANGAN 2/3',
    name: 'Timbangan 2/3',
    latitude: -4.783865,
    longitude: 119.615338,
    radiusMeters: 100,
    description: 'Pos Timbangan 2/3 FRP',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'TIMBANGAN 4',
    name: 'Timbangan 4',
    latitude: -4.789666,
    longitude: 119.612852,
    radiusMeters: 100,
    description: 'Pos Timbangan 4 FRP',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'TIMBANGAN 5',
    name: 'Timbangan 5',
    latitude: -4.789809,
    longitude: 119.612887,
    radiusMeters: 100,
    description: 'Pos Timbangan 5 FRP',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'SEGEL 4',
    name: 'Segel 4',
    latitude: -4.789680,
    longitude: 119.612840,
    radiusMeters: 100,
    description: 'Pos Segel 4 Distribusi Tonasa',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'SEGEL 5',
    name: 'Segel 5',
    latitude: -4.789820,
    longitude: 119.612900,
    radiusMeters: 100,
    description: 'Pos Segel 5 Distribusi Tonasa',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'SEGEL-45',
    name: 'Segel 4/5',
    latitude: -4.789738,
    longitude: 119.612870,
    radiusMeters: 150,
    description: 'Area Segel 4 & 5 Distribusi Tonasa',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'MATCH-PAOTERE',
    name: 'Matching Paotere (Makassar)',
    latitude: -5.118900,
    longitude: 119.419000,
    radiusMeters: 250,
    description: 'Dermaga & Matching Paotere Makassar',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'MATCH-PP-MKS',
    name: 'Matching PP Makassar',
    latitude: -5.122800,
    longitude: 119.412500,
    radiusMeters: 250,
    description: 'Packing Plant Semen Tonasa Makassar',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
  {
    code: 'WISMA-MKS',
    name: 'Wisma Makassar',
    latitude: -5.147700,
    longitude: 119.432700,
    radiusMeters: 250,
    description: 'Wisma & Kantor Perwakilan Makassar',
    allowClockIn: true,
    allowClockOut: true,
    isClockOutOnly: false,
  },
];

// ─── 3 KARYAWAN KHUSUS OPERATOR ONLINE & MOBILE (WFA / ON-CALL DUTY) ─────────
export const ONLINE_MOBILE_SPECIALIST_USERS = [
  { name: 'Rusdi Aryanto', nip: 'FR07046', email: 'fr07046@fawwazreski.co.id', id: 'f0aaf721-203c-4b45-b610-213204bc7ffe' },
  { name: 'M. Reza Angga Dwi S', nip: 'FR07042', email: 'fr07042@fawwazreski.co.id', id: 'd1e4eaf3-fa45-474b-b7a2-32e4114d8f2b' },
  { name: 'Ichtiar', nip: 'FR07044', email: 'fr07044@fawwazreski.co.id', id: '2939502e-e63c-4c63-aafb-a69abccba828' },
];

// ─── 2 KARYAWAN KHUSUS DUKUNGAN DIREKSI & MOBILITAS TINGGI (HASRI. S & ITA PURNAMASARI) ───
export const EXECUTIVE_MOBILE_SUPPORT_USERS = [
  {
    name: 'Hasri. S',
    nip: 'FR07001',
    cleanNip: 'FR07001',
    email: 'fr07001@fawwazreski.co.id',
    id: '4a28c8e5-ce1d-4663-815e-6e53888ef17a',
    phone: '082345095657',
    role: 'Petugas Dukungan Khusus Direksi & Kantor Pusat',
  },
  {
    name: 'Ita Purnamasari',
    nip: 'FR07016',
    cleanNip: 'FR07016',
    email: 'fr07016@fawwazreski.co.id',
    id: 'd9ebc69e-64d1-4192-871e-f4f09a9c24ba',
    phone: '089660466946',
    role: 'Petugas Dukungan Khusus Direksi & Wisma Biring Ere',
  },
];

export const isExecutiveMobileSupportOfficer = (userOrNipOrEmail: any): boolean => {
  if (!userOrNipOrEmail) return false;
  let email = '';
  let nip = '';
  let id = '';
  let name = '';
  if (typeof userOrNipOrEmail === 'string') {
    const s = userOrNipOrEmail.trim().toLowerCase();
    email = s;
    id = s;
    nip = userOrNipOrEmail.toUpperCase().replace(/[\s.]/g, '');
    name = s;
  } else {
    email = (userOrNipOrEmail.email || '').toLowerCase().trim();
    nip = (userOrNipOrEmail.nip || userOrNipOrEmail.userNip || userOrNipOrEmail.employeeNip || '').toUpperCase().trim().replace(/[\s.]/g, '');
    id = (userOrNipOrEmail.id || userOrNipOrEmail.userId || userOrNipOrEmail.user_id || '').toLowerCase();
    name = (userOrNipOrEmail.fullName || userOrNipOrEmail.full_name || userOrNipOrEmail.name || '').toLowerCase().trim();
  }

  // Guard eksklusif: Hasriani (FR07019 / FR.07.019) BUKAN Petugas Dukungan Khusus Direksi!
  if (nip.includes('7019') || name.includes('hasriani')) {
    return false;
  }

  // 1. Cek UUID
  if (['4a28c8e5-ce1d-4663-815e-6e53888ef17a', 'd9ebc69e-64d1-4192-871e-f4f09a9c24ba'].includes(id)) {
    return true;
  }

  // 2. Cek NIP
  if (['FR07001', 'FR.07.001', 'FRP07001', 'FRP.07.001', 'FR07016', 'FR.07.016', 'FRP07016', 'FRP.07.016'].includes(nip)) {
    return true;
  }

  // 3. Cek Email
  if (['fr07001@fawwazreski.co.id', 'fr07016@fawwazreski.co.id'].includes(email)) {
    return true;
  }

  // 4. Cek Nama Resmi (Hanya Hasri. S dan Ita Purnamasari, DILARANG mencocokkan Hasriani)
  const isHasriS = (name.includes('hasri.') || name.includes('hasri s') || name === 'hasri') && !name.includes('hasriani');
  const isIta = name.includes('ita purnamasari');
  if (isHasriS || isIta) {
    return true;
  }

  return false;
};

export const isMobileOnlineOfficer = (userOrNipOrEmail: any): boolean => {
  if (!userOrNipOrEmail) return false;
  let email = '';
  let nip = '';
  let name = '';
  if (typeof userOrNipOrEmail === 'string') {
    email = userOrNipOrEmail.toLowerCase();
    nip = userOrNipOrEmail.toUpperCase();
  } else {
    email = (userOrNipOrEmail.email || '').toLowerCase().trim();
    nip = (userOrNipOrEmail.nip || '').toUpperCase().trim();
    name = (userOrNipOrEmail.fullName || userOrNipOrEmail.name || '').toLowerCase().trim();
  }
  return (
    ['fr07046@fawwazreski.co.id', 'fr07042@fawwazreski.co.id', 'fr07044@fawwazreski.co.id'].includes(email) ||
    ['FR07046', 'FR07042', 'FR07044', 'FR.07.046', 'FR.07.042', 'FR.07.044', 'FRP07046', 'FRP07042', 'FRP07044', 'FRP 07046', 'FRP 07042', 'FRP 07044'].includes(nip) ||
    name.includes('rusdi aryanto') ||
    name.includes('reza angga') ||
    name.includes('ichtiar')
  );
};

export const isLeadershipSpecialFieldOfficer = (userOrNipOrEmail: any): boolean => {
  if (!userOrNipOrEmail) return false;
  let email = '';
  let nip = '';
  let id = '';
  let name = '';
  let opGroup = '';
  if (typeof userOrNipOrEmail === 'string') {
    const s = userOrNipOrEmail.trim().toLowerCase();
    email = s;
    id = s;
    nip = userOrNipOrEmail.toUpperCase().replace(/[\s.]/g, '');
    name = s;
  } else {
    email = (userOrNipOrEmail.email || '').toLowerCase().trim();
    nip = (userOrNipOrEmail.nip || userOrNipOrEmail.userNip || '').toUpperCase().trim().replace(/[\s.]/g, '');
    id = (userOrNipOrEmail.id || userOrNipOrEmail.userId || '').toLowerCase();
    name = (userOrNipOrEmail.fullName || userOrNipOrEmail.userName || userOrNipOrEmail.name || '').toLowerCase().trim();
    opGroup = (userOrNipOrEmail.operationalGroup || userOrNipOrEmail.operational_group || '').toUpperCase().trim();
  }

  // 0. Cek Grup Operasional Database jika sudah 'KARYAWAN TETAP'
  if (opGroup === 'KARYAWAN TETAP' || opGroup.includes('TETAP')) {
    return true;
  }

  // Guard mutlak: Akun resmi Rusli Matching / Wisma BUKAN Samsi / Karyawan Tetap!
  if (
    id === '5dcb6ce4-2812-494f-bf84-2260e5207a1c' || // Rusli Matching Bontoa (Shipment FR07066)
    id === '0ad737f8-97f1-4a9e-bdd2-b0cc50ae1075' || // Rusli Wisma Makassar (Rumah Tangga FR07027)
    email === 'fr07066@fawwazreski.co.id' ||
    email === 'fr07027@fawwazreski.co.id' ||
    (name.includes('rusli') && !name.includes('samsi'))
  ) {
    return false;
  }

  // 1. Cek UUID Resmi 3 Petugas Lapangan Khusus Pimpinan
  if (['ebf10b16-ab2f-4b53-ab22-b3ffc00694db', '2ce41a19-0c65-45d3-913e-a68a02203fe2', '0a49f92e-5733-4b72-947c-7361f9490632'].includes(id)) {
    return true;
  }

  // 2. Cek Email Resmi
  if (['aslamfaisal10okt@gmail.com', 'abangelsamsi@gmail.com', 'mtakdir46@gmail.com'].includes(email)) {
    return true;
  }

  // 3. Cek Nama Resmi
  if (name.includes('aslam') || name.includes('samsi') || name.includes('la unga') || name.includes('unga') || (name.includes('takdir') && !name.includes('rusdi'))) {
    return true;
  }

  // 4. Cek NIP Lengkap Mutlak (HANYA jika format NIP lengkap sesuai dan milik Samsi)
  if (nip === 'FRP07065' || (nip === 'FR07066' && (email === 'abangelsamsi@gmail.com' || name.includes('samsi') || name.includes('unga'))) || nip === 'FRP07046') {
    return true;
  }

  return false;
};

export const isSpecialDutyOfficer = (userOrNipOrEmail: any): boolean => {
  return isMobileOnlineOfficer(userOrNipOrEmail) || isLeadershipSpecialFieldOfficer(userOrNipOrEmail) || isExecutiveMobileSupportOfficer(userOrNipOrEmail);
};

export const isMacciniBajiOfficer = (userOrNipOrEmail: any): boolean => {
  if (!userOrNipOrEmail) return false;

  // ⚡ GUARD UTAMA: 3 Petugas Lapangan Khusus Pimpinan (Aslam, Samsi, Takdir) BUKAN Petugas Pelabuhan Maccini Baji!
  // Mereka beroperasi murni menggunakan Bank Pos Lapangan Multi-Titik (hrm_field_assigned_posts).
  if (isLeadershipSpecialFieldOfficer(userOrNipOrEmail)) return false;

  // Petugas Resmi Pelabuhan Maccini Baji (Divisi MMB) HANYA 4 ORANG:
  // 1. Irfan Dg Ronrong (NIP: FR07073, Email: fr07073@fawwazreski.co.id)
  // 2. Muh Ikram (NIP: FR07074, Email: fr07074@fawwazreski.co.id)
  // 3. Rahmatan (NIP: FR07075, Email: fr07075@fawwazreski.co.id)
  // 4. Muh. Adam (NIP: FR07076, Email: fr07076@fawwazreski.co.id)
  const OFFICIAL_MACCINI_NIPS = ['FR07073', 'FR07074', 'FR07075', 'FR07076'];
  const OFFICIAL_MACCINI_EMAILS = [
    'fr07073@fawwazreski.co.id',
    'fr07074@fawwazreski.co.id',
    'fr07075@fawwazreski.co.id',
    'fr07076@fawwazreski.co.id',
  ];
  const OFFICIAL_MACCINI_NAMES = [
    'irfan dg ronrong',
    'muh ikram',
    'rahmatan',
    'muh. adam',
    'muh adam',
  ];

  if (typeof userOrNipOrEmail === 'string') {
    const s = userOrNipOrEmail.toUpperCase().replace(/[\s.]/g, '');
    if (OFFICIAL_MACCINI_NIPS.includes(s)) return true;
    const lower = userOrNipOrEmail.toLowerCase().trim();
    if (OFFICIAL_MACCINI_EMAILS.includes(lower)) return true;
    if (OFFICIAL_MACCINI_NAMES.some(n => lower.includes(n))) return true;
    return false;
  }

  const u = userOrNipOrEmail;
  const nip = (u.nip || u.userNip || u.employeeNip || u.employee_nip || u.user_nip || '').toUpperCase().trim().replace(/[\s.]/g, '');
  if (OFFICIAL_MACCINI_NIPS.includes(nip)) return true;

  const email = (u.email || '').toLowerCase().trim();
  if (OFFICIAL_MACCINI_EMAILS.includes(email)) return true;

  const fullName = (u.fullName || u.full_name || u.name || '').toLowerCase().trim();
  if (OFFICIAL_MACCINI_NAMES.some(n => fullName.includes(n))) return true;

  // Verifikasi khusus Divisi MMB (hanya jika memang ditugaskan resmi dan BUKAN petugas khusus pimpinan)
  const divCode = (u.divisionCode || u.division_code || '').trim().toUpperCase();
  if (divCode === 'MMB') return true;

  return false;
};

export const isOfficialFrEmployee = (userOrNipOrEmail: any): boolean => {
  if (!userOrNipOrEmail) return false;
  let nip = '';
  if (typeof userOrNipOrEmail === 'string') {
    nip = userOrNipOrEmail.toUpperCase().trim().replace(/[\s.]/g, '');
  } else {
    nip = (
      userOrNipOrEmail.nip ||
      userOrNipOrEmail.userNip ||
      userOrNipOrEmail.employeeNip ||
      userOrNipOrEmail.user_nip ||
      userOrNipOrEmail.employee_nip ||
      ''
    ).toUpperCase().trim().replace(/[\s.]/g, '');
  }
  return nip.startsWith('FR');
};

export const isSimulationAccount = (userOrNipOrEmail: any): boolean => {
  if (!userOrNipOrEmail) return false;
  return !isOfficialFrEmployee(userOrNipOrEmail);
};

export const isFieldOperationalWorker = (user: any): boolean => {
  if (!user) return false;
  // Khusus 3 Petugas Lapangan Khusus Pimpinan (Aslam, Samsi, Takdir) dipantau terpisah dengan Bank Pos Lapangan mereka
  if (isLeadershipSpecialFieldOfficer(user)) return false;
  
  const divName = (user.divisionName || user.division_name || user.division || '').toUpperCase();
  const divCode = (user.divisionCode || user.division_code || '').toUpperCase();
  const opGroup = (user.operationalGroup || user.operational_group || '').toUpperCase();

  // Karyawan regu lapangan (Segel, Timbangan, Matching, Shipment)
  return (
    divName.includes('SEGEL') ||
    divName.includes('TIMBANGAN') ||
    divName.includes('MATCHING') ||
    divCode.includes('SG') ||
    divCode.includes('TB') ||
    divCode.includes('MB') ||
    divCode.includes('MP') ||
    opGroup === 'SHIPMENT'
  );
};

export type EmployeeCategoryGroup = 'RUMAH TANGGA' | 'SHIPMENT' | 'KARYAWAN TETAP' | 'OTHER';

export const getEmployeeCategoryGroup = (userOrNip: any): EmployeeCategoryGroup => {
  if (!userOrNip) return 'OTHER';

  // 1. Cek Karyawan Tetap Pimpinan (Takdir, Aslam, Samsi)
  if (isLeadershipSpecialFieldOfficer(userOrNip)) {
    return 'KARYAWAN TETAP';
  }

  let nip = '';
  let email = '';
  let name = '';
  let opGroup = '';
  if (typeof userOrNip === 'string') {
    const s = userOrNip.trim().toLowerCase();
    nip = userOrNip.toUpperCase().trim().replace(/[\s.]/g, '');
    email = s;
    name = s;
  } else {
    nip = (userOrNip.nip || userOrNip.userNip || userOrNip.user_nip || userOrNip.employeeNip || '').toUpperCase().trim().replace(/[\s.]/g, '');
    email = (userOrNip.email || '').toLowerCase().trim();
    name = (userOrNip.fullName || userOrNip.userName || userOrNip.name || '').toLowerCase().trim();
    opGroup = (userOrNip.operationalGroup || userOrNip.operational_group || '').toUpperCase().trim();
  }

  // Prioritas utama grup database jika Karyawan Tetap
  if (opGroup === 'KARYAWAN TETAP' || opGroup.includes('TETAP')) {
    return 'KARYAWAN TETAP';
  }

  if (
    email.includes('aslamfaisal10okt') ||
    email.includes('abangelsamsi') ||
    email.includes('mtakdir46') ||
    nip === 'FRP07065' ||
    nip === 'FRP07046' ||
    (nip === 'FR07066' && (email === 'abangelsamsi@gmail.com' || name.includes('samsi') || name.includes('unga'))) ||
    name.includes('aslam faisal') ||
    name.includes('unga samsi') ||
    name.includes('la unga') ||
    (name.includes('takdir') && !name.includes('rusdi'))
  ) {
    return 'KARYAWAN TETAP';
  }

  // Prioritas grup database jika sudah diset
  if (opGroup.includes('RUMAH TANGGA') || opGroup.includes('WISMA')) return 'RUMAH TANGGA';
  if (opGroup.includes('SHIPMENT')) return 'SHIPMENT';

  // 2. Ekstrak nomor urut NIP FR: FR07001-FR07033 (Rumah Tangga) vs FR07034-FR07080 (Shipment)
  const m = nip.match(/^FR(?:07)?(\d{2,3})$/);
  if (m) {
    const num = parseInt(m[1], 10);
    if (num >= 1 && num <= 33) {
      return 'RUMAH TANGGA';
    }
    if (num >= 34 && num <= 80) {
      return 'SHIPMENT';
    }
  }

  return 'OTHER';
};

export const getEmployeeCategoryLabel = (group: EmployeeCategoryGroup): string => {
  switch (group) {
    case 'RUMAH TANGGA':
      return 'Rumah Tangga (FR07001–FR07033)';
    case 'SHIPMENT':
      return 'Shipment (FR07034–FR07080)';
    case 'KARYAWAN TETAP':
      return 'Karyawan Tetap (Takdir, Aslam, Samsi)';
    default:
      return 'Lainnya / Kantor Pusat';
  }
};


export interface Division {
  id: string;
  code: string;
  name: string;
  description?: string;
  leaderName?: string;
  locationName?: string;
  address?: string;
  latitude?: number;
  longitude?: number;
  radiusMeters?: number;
  polygonCoords?: Array<{ lat: number; lng: number }>;
  bssidWhitelist?: string;
  wifiSsid?: string;
  allowedPosts?: DivisionAssignedPost[];
}

export interface Shift {
  id: string;
  code?: string;                // e.g. 'REG', 'PAGI', 'SIANG', 'MALAM'
  name: string;
  startTime: string;            // '08:00'
  endTime: string;              // '17:00'
  breakStartTime?: string;      // '12:00'
  breakEndTime?: string;        // '13:00'
  breakDurationMinutes?: number;// e.g. 60
  lateToleranceMinutes: number; // e.g. 15
  earliestClockInMinutes?: number; // e.g. 60 mins before start
  isCrossDay?: boolean;         // Shift malam lintas hari (misal 22:00 - 06:00)
  isOff?: boolean;              // Shift Libur / Hari Bebas Tugas
  workingDays?: number[];       // [1, 2, 3, 4, 5] (1=Senin s/d 7=Minggu)
  colorTag?: string;            // e.g. '#0d9488', '#3b82f6', '#8b5cf6', '#f59e0b', '#ef4444'
  description?: string;
  isDefault?: boolean;
}

export interface EmployeeSchedule {
  id: string;
  userId: string;
  userName: string;
  userNip?: string;
  divisionId?: string;
  scheduleDate: string; // YYYY-MM-DD
  shiftId?: string;
  shiftCode: string; // 'P' | 'S' | 'M' | 'OFF' | string
  shiftName: string; // 'Shift 1 (07:30 - 15:30)', etc.
  startTime: string; // '07:30'
  endTime: string;   // '15:30'
  durationHours: number;
  isNightShift: boolean;
  isOff: boolean;
  employeeSequenceNo?: number;
  notes?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface OfficeLocation {
  id: string;
  name: string;
  address: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  isActive: boolean;
  bssidWhitelist?: string; // Comma-separated router MAC addresses / BSSIDs
  wifiSsid?: string;       // Official office Wi-Fi SSID
}

export interface UserProfile {
  id: string;
  nip: string;
  fullName: string;
  email: string;
  password?: string;
  phone: string;
  roleId: string;
  roleName: string; // e.g. 'superadmin', 'admin', 'hrd', 'pimpinan', 'keuangan', 'karyawan'
  divisionId?: string;
  divisionName?: string;
  originalDivisionId?: string;   // Divisi asal sebelum mutasi/penugasan
  originalDivisionName?: string;
  assignmentNotes?: string;      // Catatan penugasan lokasi kerja baru
  shiftId?: string;
  employeeSequenceNo?: number;
  avatarUrl?: string;
  annualLeaveQuota: number;
  usedLeaveDays: number;
  emergencyDiscretionaryQuota?: number; // Plafon cuti darurat kedukaan (khusus admin, 2 hari)
  usedEmergencyLeaveDays?: number;
  isActive: boolean;
  registeredDeviceId?: string; // Device Fingerprint UUID
  deviceModel?: string;        // Browser / Device name
  createdAt: string;

  // ─── Biometric Face Recognition Master Data ──────────────
  isFaceEnrolled?: boolean;
  faceDescriptor?: number[];
  faceEnrolledPhoto?: string;
  faceEnrolledAt?: string;
  welcomeWaSent?: boolean;
  welcomeWaSentAt?: string;

  // ─── Extended Personal Data ──────────────────────────────
  isImpersonated?: boolean;      // Flag Mode Pantau Superadmin (Ghost Impersonation)
  nickname?: string;             // Nama panggilan
  gender?: 'L' | 'P';           // Laki-laki / Perempuan
  birthPlace?: string;
  birthDate?: string;            // YYYY-MM-DD
  religion?: string;             // Islam | Kristen | Katolik | Hindu | Buddha | Konghucu
  maritalStatus?: string;        // Belum Menikah | Menikah | Cerai
  bloodType?: string;            // A | B | AB | O
  education?: string;            // SD | SMP | SMA/SMK | D1 | D2 | D3 | D4 | S1 | S2 | S3

  // ─── Extended Contact & Address ─────────────────────────
  address?: string;
  city?: string;
  province?: string;
  postalCode?: string;
  nik?: string;                  // NIK KTP (16 digit)
  npwpPersonal?: string;         // NPWP Pribadi

  // ─── Emergency Contact ──────────────────────────────────
  emergencyContactName?: string;
  emergencyContactPhone?: string;
  emergencyContactRelation?: string;

  // ─── Employment Data ────────────────────────────────────
  joinDate?: string;             // YYYY-MM-DD
  contractType?: 'PKWT' | 'PKWTT' | 'Magang' | 'Freelance';
  contractEndDate?: string;      // YYYY-MM-DD (untuk PKWT)
  bpjsKesehatan?: string;        // No. BPJS Kesehatan
  bpjsKetenagakerjaan?: string;  // No. BPJS Ketenagakerjaan
  operationalGroup?: 'RUMAH TANGGA' | 'SHIPMENT' | string; // RUMAH TANGGA (FR07001-FR07033) vs SHIPMENT (FR07034-FR07080)
  kepalaReguId?: string;         // UUID of assigned Kepala Regu (Danru)
  kepalaReguName?: string;       // Name of assigned Kepala Regu (Danru)

  // ─── Field Sentinel & Dynamic Flexible Geofencing ──────────────
  assignedLocationName?: string;
  assignedLatitude?: number;
  assignedLongitude?: number;
  assignedRadiusMeters?: number;
  isFieldSentinelEnabled?: boolean;
  lastKnownLatitude?: number;
  lastKnownLongitude?: number;
  lastKnownAccuracy?: number;
  lastKnownPingAt?: string;
  isOutOfBounds?: boolean;
  outOfBoundsDistance?: number;
  currentActivePostId?: string;
  currentActivePostName?: string;
  currentActivePostEnteredAt?: string;
  assignedPosts?: FieldAssignedPost[];
  customStartTime?: string;      // e.g. '07:30'
  customEndTime?: string;        // e.g. '16:30'
  lateToleranceMinutes?: number; // e.g. 15
  allowedPosts?: DivisionAssignedPost[];
  allowOgsClockOut?: boolean;

  // ─── Pengaturan Lembur, Cuti & Izin Khusus per Karyawan ───
  permissionQuota?: number;          // Kuota izin per tahun (misal 5 hari)
  usedPermissionDays?: number;        // Hari izin yang sudah terpakai
  overtimeEligible?: boolean;         // Apakah karyawan berhak lembur (default: true)
  maxDailyOvertimeHours?: number;     // Batas maksimal jam lembur per hari khusus karyawan ini (default: 4 jam / 3 jam darurat)
  overtimeRateOverride?: number;      // Override tarif upah lembur per jam (jika ada ketentuan khusus)
  isLateDeductionEnabled?: boolean;  // Potongan keterlambatan aktif khusus karyawan ini
  lateDeductionPerMinute?: number;   // Tarif denda per menit (misal Rp 1.000/menit)

  // ─── Documents ──────────────────────────────────────────
  employeeDocuments?: EmployeeDocument[];
}

export interface FieldAssignedPost {
  id: string;
  userId: string;
  postCode: string;
  postName: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  description?: string;
  isActive: boolean;
  isRelief?: boolean;
  reliefUntil?: string;
  reliefOriginalUserId?: string;
  reliefOriginalUserName?: string;
  reliefOriginalUserNip?: string;
  createdAt?: string;
  updatedAt?: string;
}

export type ReliefRecommendationType = 'off_duty' | 'different_shift' | 'extended_shift' | 'shift_transition';

export interface SmartReliefCandidate {
  id: string;
  name: string;
  nip: string;
  phone: string;
  avatarUrl?: string;
  divisionId?: string;
  divisionName: string;
  shiftName: string;
  isOff: boolean;
  recommendationType: ReliefRecommendationType;
  categoryTitle: string;
  compensationLabel: string;
  score: number;
  reasons: string[];
  hourlyOvertimeRate: number;
  otHoursMonth: number;
  waConfirmUrl?: string | null;
  applicantPosts?: FieldAssignedPost[];
  isAlreadyAssignedAnotherDay?: boolean;
  assignedDutyDate?: string;
}

export interface SmartReliefDailySlot {
  date: string; // YYYY-MM-DD
  dayIndex: number; // 1, 2, 3...
  dayName: string; // 'Senin', 'Selasa'...
  recommendedSubstitute: SmartReliefCandidate | null;
  candidates: SmartReliefCandidate[];
}

export interface LeaveDailySubstitute {
  id?: string;
  leaveRequestId?: string;
  dutyDate: string; // YYYY-MM-DD
  daySequence: number;
  substituteId: string;
  substituteName: string;
  substituteNip?: string;
  substitutePhone?: string;
  compensationAmount?: number;
  confirmationStatus?: 'unconfirmed' | 'pending_wa' | 'confirmed' | 'declined';
  confirmToken?: string;
  confirmedAt?: string;
  overtimeRecordId?: string;
  notes?: string;
}


export interface FieldPatrolCheck {
  id: string;
  userId: string;
  userName: string;
  userNip: string;
  checkType: 'spot_check' | 'clock_in' | 'clock_out' | 'pimpinan_instruction';
  locationName: string;
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  distanceFromTarget: number;
  isWithinRadius: boolean;
  watermarkedPhotoUrl: string;
  biometricScore?: number;
  biometricVerified?: boolean;
  notes?: string;
  createdAt: string;
}

export type AttendanceStatus = 'hadir' | 'terlambat' | 'izin' | 'sakit' | 'cuti' | 'alfa';

export interface AttendanceRecord {
  id: string;
  userId: string;
  userName: string;
  userNip: string;
  userAvatar?: string;
  divisionName?: string;
  attendanceDate: string; // YYYY-MM-DD
  clockIn?: string;       // HH:mm:ss
  clockOut?: string;      // HH:mm:ss
  latIn?: number;
  longIn?: number;
  photoIn?: string;
  latOut?: number;
  longOut?: number;
  photoOut?: string;
  status: AttendanceStatus;
  lateMinutes: number;
  earlyLeavingMinutes: number;
  workDurationMinutes: number;
  notes?: string;
  // Shift assignment metadata
  shiftId?: string;
  shiftCode?: string;          // 'P' | 'S' | 'M' | 'OFF'
  shiftName?: string;
  // Anti-fraud security metadata
  deviceId?: string;
  isMockSuspected?: boolean;
  securityScore?: number;      // 0 - 100%
  securityFlags?: string[];    // e.g. ['DEVICE_MATCH', 'GEO_RADIUS_OK', 'HARDWARE_CAM', 'WATERMARK_VERIFIED']
  biometricScore?: number;     // 0 - 100% (Face recognition confidence against master vector)
  biometricMatch?: boolean;    // true if match >= threshold
  geofenceDistance?: number;   // Distance in meters to assigned office/division
  geofenceValid?: boolean;     // true if within allowed radius
  isMockLocation?: boolean;    // true if mock provider / spoofing detected
  isLocked?: boolean;          // true if attendance is locked due to breach
  isPerimeterBreached?: boolean; // true if employee left office without permit
  perimeterBreachCount?: number; // count of breach events today
  timeOutsideMinutes?: number; // cumulative minutes outside office perimeter
  // Early Leave & Remote Unlock (Rekomendasi 1, 2, 3)
  isEarlyLeave?: boolean;
  earlyLeaveReason?: string;
  earlyLeaveCategory?: 'sakit_mendadak' | 'darurat_keluarga' | 'tugas_luar' | 'lainnya' | string;
  isRemoteUnlocked?: boolean;
  remoteUnlockedBy?: string;
  remoteUnlockedAt?: string;
  // 1-Hour Break Time Policy
  isOnBreak?: boolean;
  breakStartTime?: string;
  breakEndTime?: string;
  breakDurationMinutes?: number;
  breakLateMinutes?: number;
  earlyLeaveApproved?: boolean;
  autoClosedType?: string;
  // Emergency Post-Shift Overtime
  isEmergencyOvertime?: boolean;
  emergencyOvertimeHours?: number;
  emergencyOvertimeReason?: string;
  emergencyOvertimeStatus?: 'pending_verification' | 'verified' | 'rejected' | string;
}

export type ViolationStatus = 'active' | 'resolved' | 'penalized';

export interface PerimeterViolation {
  id: string;
  userId: string;
  userName: string;
  userNip: string;
  attendanceId?: string;
  divisionId?: string;
  divisionName?: string;
  violationDate: string;
  detectedAt: string;
  distanceMeters: number;
  exitLatitude?: number;
  exitLongitude?: number;
  durationOutsideMinutes: number;
  status: ViolationStatus;
  notes: string;
  resolutionNotes?: string;
  resolvedBy?: string;
  resolvedByName?: string;
  resolvedAt?: string;
  createdAt: string;
}

export type LeaveType = 'cuti_tahunan' | 'sakit' | 'izin' | 'dinas' | 'izin_darurat' | 'annual_leave' | 'sick_leave' | 'emergency_leave' | 'unpaid_leave';
export type LeaveStatus = 'pending' | 'approved' | 'rejected';

export interface LeaveRequest {
  id: string;
  userId: string;
  userName: string;
  userNip: string;
  divisionName?: string;
  leaveType: LeaveType;
  startDate: string;
  endDate: string;
  totalDays: number;
  reason: string;
  attachmentUrl?: string;
  status: LeaveStatus;
  approvedBy?: string;
  approvedByName?: string;
  approvalNotes?: string;
  substituteId?: string;
  substituteName?: string;
  substituteNip?: string;
  substitutePhone?: string;
  reliefDutyAssigned?: boolean;
  substituteRoleType?: ReliefRecommendationType | string;
  substituteConfirmed?: boolean;
  substituteConfirmationStatus?: 'unconfirmed' | 'pending_wa' | 'confirmed' | 'declined';
  substituteConfirmedAt?: string;
  substituteDeclineReason?: string;
  substituteConfirmToken?: string;
  executiveApprovalToken?: string;
  executiveApproverRole?: string;
  executiveApprovedByName?: string;
  executiveActionAt?: string;
  dailySubstitutes?: LeaveDailySubstitute[];
  createdAt: string;
}

// ─── PAYROLL SYSTEM MODELS ──────────────────────────────────────────────────

export interface PayrollSettings {
  salaryCalculationDay: number;      // Tanggal tutup periode (misal 25)
  paymentDay: number;                // Tanggal gajian (misal 1)
  workingDaysPerMonth: number;       // Standar hari kerja sebulan (default 22)
  lateDeductionPerMinute: number;    // Potongan per menit keterlambatan (Rp)
  absenceDeductionPerDay: number;    // Potongan per hari absen/alfa (Rp)
  defaultTaxRate: number;            // PPh 21 default dalam % (misal 5)
  bpjsKesehatanEmployee: number;     // % BPJS Kesehatan dari gaji pokok (1%)
  bpjsKesehatanEmployer: number;     // % BPJS Kesehatan employer (4%)
  bpjsKetenagakerjaanEmployee: number; // % JHT karyawan (2%)
  bpjsKetenagakerjaanEmployer: number; // % JHT employer (3.7%)
  includeOvertimeInPayroll: boolean; // Auto-include approved OT
  isLateDeductionEnabled?: boolean;  // Toggle potongan gaji keterlambatan oleh Superadmin
  currency: string;                  // 'IDR'
}

export interface OtherAllowance {
  name: string;
  amount: number;
}

export interface EmployeeSalaryProfile {
  id: string;
  userId: string;
  baseSalary: number;              // Gaji pokok
  positionAllowance: number;       // Tunjangan jabatan
  transportAllowance: number;      // Tunjangan transport
  mealAllowance: number;           // Tunjangan makan
  housingAllowance: number;        // Tunjangan perumahan
  healthAllowance: number;         // Tunjangan kesehatan
  otherAllowances: OtherAllowance[]; // Tunjangan tambahan lainnya
  taxSetting: 'gross' | 'gross_up' | 'netto'; // Metode pajak
  employeeType: 'tetap' | 'kontrak' | 'magang';
  bankName: string;
  bankAccount: string;
  bankAccountName: string;
  operationalGroup?: 'RUMAH TANGGA' | 'SHIPMENT' | string;
  isLateDeductionEnabled?: boolean;
  lateDeductionPerMinute?: number;
  effectiveDate: string;           // YYYY-MM-DD, sejak kapan berlaku
  updatedAt: string;
}

export type PayrollPeriodStatus = 'draft' | 'processing' | 'approved' | 'paid';

export interface PayrollPeriod {
  id: string;
  month: number;   // 1-12
  year: number;
  periodLabel: string;  // e.g. "September 2026"
  startDate: string;    // YYYY-MM-DD
  endDate: string;      // YYYY-MM-DD
  status: PayrollPeriodStatus;
  totalEmployees: number;
  totalGross: number;
  totalDeductions: number;
  totalNet: number;
  totalOvertimePay: number;
  createdAt: string;
  approvedBy?: string;
  approvedByName?: string;
  approvedAt?: string;
  paidAt?: string;
  notes?: string;
}

export type PayrollSlipStatus = 'draft' | 'approved' | 'paid';

export interface PayrollSlip {
  id: string;
  periodId: string;
  periodLabel: string;
  userId: string;
  userName: string;
  userNip: string;
  divisionId?: string;
  divisionName?: string;
  operationalGroup?: 'SHIPMENT' | 'RUMAH TANGGA' | 'KARYAWAN TETAP' | string;
  employeeType: 'tetap' | 'kontrak' | 'magang';
  bankName: string;
  bankAccount: string;
  bankAccountName: string;

  // === PENGHASILAN ===
  baseSalary: number;
  positionAllowance: number;
  transportAllowance: number;
  mealAllowance: number;
  housingAllowance: number;
  healthAllowance: number;
  otherAllowances: OtherAllowance[];
  overtimePay: number;             // Dari OvertimeRecord approved+unpaid
  overtimeHours: number;
  grossIncome: number;             // Total bruto

  // === POTONGAN ===
  lateDeduction: number;           // totalLateMinutes × tarif/menit
  absenceDeduction: number;        // hari alfa × tarif/hari
  bpjsKesehatan: number;           // % dari baseSalary
  bpjsKetenagakerjaan: number;     // % dari baseSalary
  pph21: number;                   // Pajak penghasilan
  otherDeductions: OtherAllowance[]; // Potongan lain-lain
  panjarDeduction?: number;         // Potongan Panjar (kasbon)
  totalDeductions: number;

  // === HASIL ===
  netSalary: number;               // Take home pay

  // === DETAIL KEHADIRAN PERIODE INI ===
  workingDays: number;             // Standar hari kerja bulan ini
  presentDays: number;             // Hari hadir (hadir + terlambat)
  lateCount: number;               // Jumlah hari terlambat
  totalLateMinutes: number;
  absentCount: number;             // Hari alfa (tidak hadir tanpa keterangan)
  leaveCount: number;              // Hari cuti/izin/sakit approved
  overtimeRecordIds: string[];     // IDs of linked OT records

  status: PayrollSlipStatus;
  approvedBy?: string;
  approvedByName?: string;
  paidAt?: string;
  notes?: string;
  createdAt: string;

  // Kontrol Akses PWA Karyawan (Kebijakan PT FRP: On-Demand / Otorisasi Superadmin)
  publishedToEmployee?: boolean;
  requestedByEmployee?: boolean;
  requestReason?: string;
  requestedAt?: string;
  requestStatus?: 'none' | 'pending' | 'approved' | 'rejected';
}

export type HolidayOvertimeMode = 'depnaker_tier' | 'multiplier' | 'fixed_nominal';

export interface OvertimeSettings {
  hourlyRate: number;              // Tarif dasar uang lembur per jam (misal Rp 25.000)
  weekendRateMultiplier: number;   // Pengali akhir pekan Sabtu/Minggu (misal 2.0x)
  minDurationMinutes: number;      // Durasi minimum agar terhitung lembur (misal 30 menit)
  roundingMinutes: number;         // Pembulatan menit (misal per 30 menit)
  maxDailyHours: number;           // Batas maksimal jam lembur per hari (misal 4 jam)
  maxWeeklyHours?: number;         // Batas maksimal jam lembur per minggu (PP 35/2021: 18 jam)
  autoDetectFromClockOut: boolean; // Deteksi otomatis dari presensi pulang
  requireApproval: boolean;        // Wajib persetujuan atasan/HRD sebelum cair
  allowEmergencyOvertime?: boolean; // Izinkan lembur darurat instan tanpa menunggu approval
  payoutCutoffRule?: string;       // Rekap berjalan, pencairan bulan depan

  // === PENGATURAN LEMBUR TANGGAL MERAH & SINKRONISASI KALENDER NASIONAL ===
  holidayCalculationMode: HolidayOvertimeMode; // 'depnaker_tier' (PP 35/2021) | 'multiplier' | 'fixed_nominal'
  holidayRateMultiplier: number;              // Pengali khusus Libur Nasional (default 2.0x / 3.0x)
  holidayFixedHourlyRate?: number;            // Nominal flat per jam khusus Libur Nasional
  syncNationalCalendar: boolean;              // Auto sinkron kalender libur nasional SKB 3 Menteri
  includeCutiBersamaAsHoliday: boolean;       // Anggap cuti bersama pemerintah sebagai tanggal merah lembur
  autoApplyHolidayMultiplier: boolean;        // Otomatis terapkan tarif tanggal merah pada tanggal libur

  // === PLAFON & PAGU ANGGARAN LEMBUR PERUSAHAAN (BUDGET CAPS) ===
  monthlyOvertimeBudgetCap?: number;          // Total pagu anggaran lembur perusahaan per bulan (cth: Rp 76.000.000)
  divisionBudgetCaps?: Record<string, number>; // Alokasi plafon per divisi (cth: 'Shiftman': 72000000, 'Wisma Biring Ere': 4000000)
}

// ─── PERIODE OPERASIONAL & FISCAL PERIOD ──────────────────────────────────────
export interface FiscalPeriodSettings {
  activeYear: number;                         // Tahun berjalan aktif (misal: 2026)
  activeMonth: number;                        // Bulan berjalan aktif 1 - 12 (misal: 10 untuk Oktober)
  isPeriodLocked: boolean;                    // Kunci transaksi pada periode ini
  lockedAt?: string;
  lockedBy?: string;
  lockedByName?: string;
  autoCutoffDay: number;                      // Tanggal cut-off operasional bulanan (misal: 25)
  lastUpdated?: string;
}

// ─── SISTEM TUTUP BUKU AKHIR TAHUN (YEAR-END CLOSING) ──────────────────────────
export type LeaveCarryOverPolicy = 'carry_over_all' | 'partial_max_days' | 'forfeit';

export interface YearEndClosingRecord {
  id: string;
  closedYear: number;                         // Tahun yang ditutup (misal: 2025)
  newActiveYear: number;                      // Tahun baru yang diaktifkan (misal: 2026)
  closedAt: string;                           // Tanggal & waktu penutupan buku (WITA)
  closedBy: string;                           // ID user penutup buku
  closedByName: string;                       // Nama Superadmin / Pimpinan penutup buku
  totalEmployeesProcessed: number;            // Jumlah karyawan yang diproses
  leaveCarryOverPolicy: LeaveCarryOverPolicy; // Kebijakan saldo cuti
  maxCarryOverDays: number;                   // Maksimal hari cuti yang dibawa (jika partial)
  newAnnualLeaveQuota: number;                // Kuota cuti tahunan baru (default: 12 hari)
  totalLeaveCarriedOver: number;              // Total akumulasi hari cuti yang dibawa
  totalLeaveForfeited: number;                // Total hari cuti yang hangus
  totalAnnualGrossPayroll: number;            // Total kompensasi kotor tahunan (Rp)
  totalAnnualOvertimePay: number;             // Total uang lembur tahunan (Rp)
  totalAnnualOvertimeHours: number;           // Total akumulasi jam lembur
  totalAnnualTaxPph21: number;                // Total pajak PPh 21 TER tahunan (Rp)
  totalAnnualPresences: number;               // Total presensi hadir tahunan
  auditHash: string;                          // Hash sidik audit integritas data
  notes?: string;                             // Catatan pimpinan/superadmin
  archiveStatus: 'locked' | 'archived';
}


export type OvertimeStatus = 'pending' | 'approved' | 'rejected';
export type OvertimePaymentStatus = 'unpaid' | 'paid' | 'included_in_payroll';

export interface OvertimeRecord {
  id: string;
  userId: string;
  userName: string;
  userNip: string;
  divisionId?: string;
  divisionName?: string;
  date: string;               // YYYY-MM-DD
  startTime: string;          // HH:mm
  endTime: string;            // HH:mm
  durationMinutes: number;    // Durasi total menit
  durationHours: number;      // Durasi dalam jam
  requestedHours?: number;    // Jam lembur yang diajukan oleh karyawan
  approvedHours?: number;     // Jam lembur resmi yang disetujui Admin
  assignedByAdmin?: boolean;  // Apakah lembur ini diaktifkan langsung oleh Admin
  isWeekendHoliday: boolean;  // Apakah hari libur/akhir pekan
  hourlyRate: number;         // Tarif per jam yang diterapkan
  rateMultiplier: number;     // Nilai pengali (1.0 atau 2.0)
  totalPay: number;           // Total uang lembur (Rp)
  taskDescription: string;    // Rincian tugas/pekerjaan lembur
  status: OvertimeStatus;
  paymentStatus: OvertimePaymentStatus;
  approvedBy?: string;
  approvedByName?: string;
  approvalNotes?: string;
  supervisorName?: string;
  supervisorSignature?: string;
  overtimePhase?: 'requested' | 'in_progress' | 'completed' | 'cancelled';
  startedAt?: string;
  scheduledEndTime?: string;
  actualEndTime?: string;
  completionNotes?: string;
  completionPhotos?: string[];
  isEmergency?: boolean;      // True jika lembur pekerjaan darurat / on-call
  source?: 'planned' | 'emergency_post_shift' | 'shift_relief' | string;
  executiveApprovalToken?: string;
  executiveApproverRole?: string;
  executiveApprovedByName?: string;
  executiveActionAt?: string;
  emergencyReportedAt?: string;
  isSubstituteOvertime?: boolean; // True jika lembur karena menggantikan karyawan libur/cuti
  substituteForUserId?: string;   // ID karyawan yang digantikan
  substituteForUserName?: string; // Nama karyawan yang digantikan
  createdAt: string;
}

// ─── HRM IN-APP NOTIFICATIONS ───────────────────────────────────────────────
export interface HrmNotification {
  id: string;
  userId?: string;             // Penerima (bisa 'all_admin' atau userId karyawan)
  recipientRole?: string;     // 'superadmin' | 'pimpinan' | 'hrd' | 'admin' | 'karyawan' | 'all'
  title: string;
  message: string;
  type: 'info' | 'success' | 'warning' | 'transfer' | 'overtime' | 'leave' | 'swap' | string;
  createdAt: string;
  timestamp?: string;
  isRead: boolean;
  link?: string;
  metadata?: {
    employeeId?: string;
    employeeName?: string;
    divisionId?: string;
    divisionName?: string;
    previousDivisionName?: string;
    overtimeHours?: number;
    actionByAdminName?: string;
    [key: string]: any;
  };
}

// ─── SHIFT SWAP & VACANCY WORKFLOW (DANRU -> KORLAP) ───────────────────────
export type ShiftSwapStatus = 'pending_danru' | 'pending_korlap' | 'approved' | 'rejected' | 'pending';

export interface CandidateMetrics {
  cuti_days: number;
  izin_count: number;
  sakit_count: number;
  ot_hours_total: number;
  ot_hours_month: number;
  ot_count: number;
  swap_substitute_count: number;
  swap_requester_count: number;
  // Leave quota fields (sinkron dari database)
  annual_leave_quota?: number;   // default: 14 (12+2)
  used_leave_days?: number;
  remaining_leave_days?: number; // computed: annual_leave_quota - cuti_days
}

export interface SmartSubstituteCandidate {
  id: string;
  name: string;
  nip: string;
  division_name: string;
  placement_location?: string;
  job_title?: string;
  hourly_overtime_rate?: number;
  score: number;
  badge: string;
  badge_color?: string;
  reasons: string[];
  metrics: CandidateMetrics;
  fairness_badge?: string;
  rest_interval_status?: 'SAFE' | 'WARNING';
}

export interface ShiftSwapRecord {
  id: string;
  requester_id: string;
  requester_name?: string;
  requester_nip?: string;
  requester_division?: string;
  requester_avatar?: string;
  substitute_id?: string;
  substitute_name?: string;
  substitute_nip?: string;
  substitute_division?: string;
  substitute_avatar?: string;
  swap_date: string;
  original_shift: string;
  target_shift?: string;
  reason: string;
  status: ShiftSwapStatus;
  danru_id?: string;
  danru_name?: string;
  danru_substitute_id?: string;
  danru_recommended_name?: string;
  danru_notes?: string;
  danru_status?: string;
  danru_at?: string;
  korlap_id?: string;
  korlap_name?: string;
  korlap_notes?: string;
  korlap_status?: string;
  korlap_at?: string;
  approved_by?: string;
  approver_name?: string;
  system_recommendations?: SmartSubstituteCandidate[];
  notes?: string;
  created_at: string;
}

// ─── DISCIPLINARY & SURAT PERINGATAN (SP 1, 2, 3) ───────────────────────────
export type SpType = 'tegoran_lisan' | 'sp1' | 'sp2' | 'sp3';
export type DisciplinaryStatus = 'active' | 'expired' | 'revoked';

export interface DisciplinaryRecord {
  id: string;
  userId: string;
  userName?: string;
  userNip?: string;
  divisionName?: string;
  spType: SpType;
  letterNumber?: string;
  violationDate: string;
  violationType: string;
  description: string;
  sanction?: string;
  issuedBy?: string;
  issuedByName?: string;
  validUntil?: string;
  status: DisciplinaryStatus;
  notes?: string;
  createdAt: string;
  updatedAt?: string;
}

// ─── KPI & PERFORMANCE APPRAISAL ─────────────────────────────────────────────
export type KpiGrade = 'A' | 'B' | 'C' | 'D';
export type KpiStatus = 'draft' | 'final';

export interface EmployeeKpiRecord {
  id: string;
  userId: string;
  userName?: string;
  userNip?: string;
  divisionName?: string;
  periodMonth: string; // 'YYYY-MM'
  attendanceScore: number;
  operationalScore: number;
  competencyScore: number;
  finalScore: number;
  grade: KpiGrade;
  evaluatorId?: string;
  evaluatorName?: string;
  feedback?: string;
  status: KpiStatus;
  createdAt: string;
  updatedAt?: string;
}

