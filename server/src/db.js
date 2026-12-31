import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();

// Standard OID 1082 is DATE in PostgreSQL.
// Returning raw 'YYYY-MM-DD' string prevents Node.js UTC/local timezone skew across timezones (WITA/WIB/WIT).
pg.types.setTypeParser(1082, (val) => val);

const { Pool } = pg;

export const pool = new Pool({
  host: process.env.DB_HOST || 'hrm-database',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  user: process.env.DB_USER || 'hrm_user',
  password: process.env.DB_PASSWORD || 'hrm_secure_password_2026',
  database: process.env.DB_NAME || 'hrm_db',
  max: 50,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

export async function initDb() {
  const client = await pool.connect();
  try {
    console.log('[Database] Connected successfully to PostgreSQL.');

    // Ensure password and helper columns exist in hrm_profiles
    await client.query(`
      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS password VARCHAR(255) DEFAULT 'password123';
      
      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS role_name VARCHAR(50);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS division_name VARCHAR(100);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS city VARCHAR(100);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS province VARCHAR(100);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS postal_code VARCHAR(20);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS nickname VARCHAR(100);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS nik VARCHAR(50);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS npwp VARCHAR(50);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS religion VARCHAR(50);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS marital_status VARCHAR(50);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS blood_type VARCHAR(10);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS education VARCHAR(50);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS emergency_relation VARCHAR(50);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS contract_type VARCHAR(50);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS bpjs_kesehatan VARCHAR(50);

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS bpjs_ketenagakerjaan VARCHAR(50);

      -- Biometric Face Recognition Master Template Columns
      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS is_face_enrolled BOOLEAN DEFAULT false;

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS face_descriptor TEXT;

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS face_enrolled_photo TEXT;

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS face_enrolled_at TIMESTAMP WITH TIME ZONE;

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS welcome_wa_sent BOOLEAN DEFAULT false;

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS welcome_wa_sent_at TIMESTAMPTZ DEFAULT NULL;

      -- Attendance Biometric 1:1 Verification Score Columns
      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS biometric_score NUMERIC(5,2);

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS biometric_match BOOLEAN;

      -- Geofence & Anti-Spoofing Verification Columns
      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS geofence_distance_meters NUMERIC(8,1);

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS geofence_valid BOOLEAN;

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS is_mock_location BOOLEAN DEFAULT false;

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS security_flags JSONB DEFAULT '[]'::jsonb;

      -- Division Polygon Coordinates & Allowed Post Points for Arbitrary Geofencing
      ALTER TABLE hrm_divisions 
      ADD COLUMN IF NOT EXISTS polygon_coords JSONB;

      ALTER TABLE hrm_divisions 
      ADD COLUMN IF NOT EXISTS allowed_posts JSONB DEFAULT '[]'::jsonb;

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS allowed_posts JSONB DEFAULT '[]'::jsonb;

      ALTER TABLE hrm_profiles 
      ADD COLUMN IF NOT EXISTS allow_ogs_clock_out BOOLEAN DEFAULT true;

      -- Attendance Perimeter Breach Columns
      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS is_perimeter_breached BOOLEAN DEFAULT false;

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS perimeter_breach_count INTEGER DEFAULT 0;

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS time_outside_minutes INTEGER DEFAULT 0;

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS is_simulation BOOLEAN DEFAULT false;

      -- Early Leave & Remote Unlock Columns
      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS is_early_leave BOOLEAN DEFAULT false;

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS early_leave_reason TEXT;

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS early_leave_category VARCHAR(50);

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS is_remote_unlocked BOOLEAN DEFAULT false;

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS remote_unlocked_by VARCHAR(100);

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS remote_unlocked_at TIMESTAMP WITH TIME ZONE;

      -- Break Time (1 Hour Allowance) Columns
      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS is_on_break BOOLEAN DEFAULT false;

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS break_start_time TIMESTAMP WITH TIME ZONE;

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS break_end_time TIMESTAMP WITH TIME ZONE;

      ALTER TABLE hrm_attendances 
      ADD COLUMN IF NOT EXISTS break_duration_minutes INTEGER DEFAULT 0;

      -- Perimeter Disciplinary Violations Table (Tracking leaving office without permit)
      CREATE TABLE IF NOT EXISTS hrm_perimeter_violations (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        attendance_id UUID REFERENCES hrm_attendances(id) ON DELETE SET NULL,
        division_id UUID REFERENCES hrm_divisions(id) ON DELETE SET NULL,
        violation_date DATE NOT NULL,
        detected_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        distance_meters NUMERIC(8,1),
        exit_latitude NUMERIC(10,8),
        exit_longitude NUMERIC(11,8),
        duration_outside_minutes INTEGER DEFAULT 0,
        status VARCHAR(30) DEFAULT 'active', -- active, resolved, penalized
        notes TEXT,
        resolution_notes TEXT,
        resolved_by UUID REFERENCES hrm_profiles(id) ON DELETE SET NULL,
        resolved_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_violations_user_date ON hrm_perimeter_violations(user_id, violation_date);
      CREATE INDEX IF NOT EXISTS idx_violations_status ON hrm_perimeter_violations(status);

      -- 14. Tabel Shift Swaps (Tukar Shift Antar Karyawan)
      CREATE TABLE IF NOT EXISTS hrm_shift_swaps (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        requester_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        substitute_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        swap_date DATE NOT NULL,
        original_shift VARCHAR(100) DEFAULT 'Reguler',
        target_shift VARCHAR(100) DEFAULT 'Shift Pengganti',
        reason TEXT,
        peer_status VARCHAR(30) DEFAULT 'pending', -- pending, accepted, rejected
        supervisor_status VARCHAR(30) DEFAULT 'pending', -- pending, approved, rejected
        approved_by UUID REFERENCES hrm_profiles(id) ON DELETE SET NULL,
        approval_notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_shift_swaps_requester ON hrm_shift_swaps(requester_id);
      CREATE INDEX IF NOT EXISTS idx_shift_swaps_substitute ON hrm_shift_swaps(substitute_id);

      -- Ensure hrm_notifications has recipient_role and metadata
      ALTER TABLE hrm_notifications
      ADD COLUMN IF NOT EXISTS recipient_role VARCHAR(50);

      ALTER TABLE hrm_notifications
      ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;

      ALTER TABLE hrm_notifications
      ALTER COLUMN user_id DROP NOT NULL;

      -- ─── MANDATORY SHIFT RELIEF / BACKFILL (ZERO UNMANNED POST) ───
      CREATE TABLE IF NOT EXISTS hrm_shift_substitutions (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        original_user_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        relief_user_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        shift_id UUID NOT NULL REFERENCES hrm_shifts(id),
        duty_date DATE NOT NULL,
        reason_type VARCHAR(50) NOT NULL,
        reference_id UUID,
        compensation_type VARCHAR(50) DEFAULT 'overtime',
        overtime_hours NUMERIC(4,2) DEFAULT 8.0,
        overtime_rate NUMERIC(12,2) NOT NULL DEFAULT 23381.79,
        overtime_amount NUMERIC(12,2) NOT NULL DEFAULT 187054.32,
        status VARCHAR(30) DEFAULT 'approved',
        notes TEXT,
        approved_by UUID REFERENCES hrm_profiles(id),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_shift_subs_date ON hrm_shift_substitutions (duty_date, shift_id);
      CREATE INDEX IF NOT EXISTS idx_shift_subs_relief ON hrm_shift_substitutions (relief_user_id, duty_date);
      CREATE INDEX IF NOT EXISTS idx_shift_subs_original ON hrm_shift_substitutions (original_user_id, duty_date);

      -- ─── Kepala Regu Assignment (each employee assigned to a kepala_regu) ───
      ALTER TABLE hrm_profiles
      ADD COLUMN IF NOT EXISTS kepala_regu_id UUID REFERENCES hrm_profiles(id) ON DELETE SET NULL;

      CREATE INDEX IF NOT EXISTS idx_profiles_kepala_regu ON hrm_profiles(kepala_regu_id);

      -- ─── Fix hrm_shift_swaps: substitute_id nullable (smart system picks) ───
      ALTER TABLE hrm_shift_swaps
      ALTER COLUMN substitute_id DROP NOT NULL;

      ALTER TABLE hrm_shift_swaps
      ADD COLUMN IF NOT EXISTS danru_id UUID REFERENCES hrm_profiles(id) ON DELETE SET NULL;

      ALTER TABLE hrm_shift_swaps
      ADD COLUMN IF NOT EXISTS danru_substitute_id UUID REFERENCES hrm_profiles(id) ON DELETE SET NULL;

      ALTER TABLE hrm_shift_swaps
      ADD COLUMN IF NOT EXISTS korlap_id UUID REFERENCES hrm_profiles(id) ON DELETE SET NULL;

      ALTER TABLE hrm_shift_swaps
      ADD COLUMN IF NOT EXISTS danru_status VARCHAR(30) DEFAULT 'pending';

      ALTER TABLE hrm_shift_swaps
      ADD COLUMN IF NOT EXISTS korlap_status VARCHAR(30) DEFAULT 'pending';

      ALTER TABLE hrm_shift_swaps
      ADD COLUMN IF NOT EXISTS danru_notes TEXT;

      ALTER TABLE hrm_shift_swaps
      ADD COLUMN IF NOT EXISTS korlap_notes TEXT;

      ALTER TABLE hrm_shift_swaps
      ADD COLUMN IF NOT EXISTS system_recommendations JSONB DEFAULT '[]'::jsonb;

      -- ─── Notifications: add division_id for division-filtered delivery ───
      ALTER TABLE hrm_notifications
      ADD COLUMN IF NOT EXISTS division_id UUID REFERENCES hrm_divisions(id) ON DELETE SET NULL;

      ALTER TABLE hrm_notifications
      ADD COLUMN IF NOT EXISTS is_read BOOLEAN DEFAULT false;

      -- ─── EXTENDED OVERTIME WORKFLOW (PARAF KEPALA REGU, BUKTI SELESAI LEMBUR) ───
      CREATE TABLE IF NOT EXISTS hrm_overtime_records (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        date DATE NOT NULL,
        start_time VARCHAR(10) DEFAULT '17:00',
        end_time VARCHAR(10) DEFAULT '19:00',
        duration_minutes INTEGER DEFAULT 120,
        duration_hours NUMERIC(4,2) DEFAULT 2.0,
        requested_hours NUMERIC(4,2) DEFAULT 2.0,
        approved_hours NUMERIC(4,2) DEFAULT 2.0,
        task_description TEXT,
        status VARCHAR(30) DEFAULT 'pending', -- pending, approved, rejected, in_progress, completed
        payment_status VARCHAR(30) DEFAULT 'unpaid',
        approved_by UUID REFERENCES hrm_profiles(id) ON DELETE SET NULL,
        approved_by_name VARCHAR(150),
        approval_notes TEXT,
        supervisor_name VARCHAR(150),
        supervisor_signature TEXT,
        overtime_phase VARCHAR(30) DEFAULT 'requested', -- requested, in_progress, completed
        started_at TIMESTAMP WITH TIME ZONE,
        scheduled_end_time VARCHAR(10),
        actual_end_time VARCHAR(10),
        completion_notes TEXT,
        completion_photos JSONB DEFAULT '[]'::jsonb,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS supervisor_name VARCHAR(150);

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS supervisor_signature TEXT;

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS overtime_phase VARCHAR(30) DEFAULT 'requested';

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS started_at TIMESTAMP WITH TIME ZONE;

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS scheduled_end_time VARCHAR(10);

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS actual_end_time VARCHAR(10);

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS completion_notes TEXT;

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS completion_photos JSONB DEFAULT '[]'::jsonb;

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS approved_hours NUMERIC;

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS requested_hours NUMERIC;

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS approved_by_name VARCHAR(150);

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS approval_notes TEXT;

      -- ─── SALARY PROFILES COMPLIANCE ───
      CREATE TABLE IF NOT EXISTS hrm_payroll_salary_profiles (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id UUID UNIQUE NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        base_salary BIGINT NOT NULL DEFAULT 4045050,
        position_allowance BIGINT NOT NULL DEFAULT 0,
        meal_allowance BIGINT NOT NULL DEFAULT 0,
        transport_allowance BIGINT NOT NULL DEFAULT 0,
        hourly_overtime_rate NUMERIC(12,2) DEFAULT 23381.79,
        severance_scheme VARCHAR(50) DEFAULT 'tabungan',
        bank_name VARCHAR(100),
        bank_account_number VARCHAR(100),
        bank_account_holder VARCHAR(150),
        other_allowances JSONB DEFAULT '[]'::jsonb,
        effective_date DATE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      ALTER TABLE hrm_payroll_salary_profiles
      ADD COLUMN IF NOT EXISTS hourly_overtime_rate NUMERIC(12,2) DEFAULT 23381.79;

      ALTER TABLE hrm_payroll_salary_profiles
      ADD COLUMN IF NOT EXISTS severance_scheme VARCHAR(50) DEFAULT 'tabungan';

      ALTER TABLE hrm_profiles
      ADD COLUMN IF NOT EXISTS employee_sequence_no INT DEFAULT 0;

      ALTER TABLE hrm_payroll_salary_profiles
      ADD COLUMN IF NOT EXISTS employee_sequence_no INT DEFAULT 0;

      -- Ensure default active profile for imranalwi8@gmail.com exists
      INSERT INTO hrm_profiles (
        nip, full_name, email, password, role_id, is_active, created_at, updated_at
      )
      SELECT 
        'FR001', 'Imran Alwi', 'imranalwi8@gmail.com', 'password123', 
        (SELECT id FROM hrm_roles WHERE name = 'superadmin' LIMIT 1), true, NOW(), NOW()
      WHERE NOT EXISTS (SELECT 1 FROM hrm_profiles WHERE LOWER(email) = 'imranalwi8@gmail.com');

      UPDATE hrm_profiles 
      SET password = 'password123', is_active = true 
      WHERE LOWER(email) = 'imranalwi8@gmail.com';

      -- ─── EMPLOYEE SCHEDULES / SHIFT ROSTER PERSISTENCE ───
      CREATE TABLE IF NOT EXISTS hrm_employee_schedules (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        schedule_date DATE NOT NULL,
        shift_id UUID REFERENCES hrm_shifts(id) ON DELETE SET NULL,
        shift_code VARCHAR(20) NOT NULL, -- 'P', 'S', 'M', 'OFF'
        shift_name VARCHAR(100),
        start_time VARCHAR(10) DEFAULT '07:30',
        end_time VARCHAR(10) DEFAULT '15:30',
        duration_hours NUMERIC(4,1) DEFAULT 8.0,
        is_night_shift BOOLEAN DEFAULT false,
        is_off BOOLEAN DEFAULT false,
        notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        CONSTRAINT uq_user_schedule_date UNIQUE (user_id, schedule_date)
      );

      CREATE INDEX IF NOT EXISTS idx_emp_schedules_user_date ON hrm_employee_schedules(user_id, schedule_date);
      CREATE INDEX IF NOT EXISTS idx_emp_schedules_date ON hrm_employee_schedules(schedule_date);

      -- ─── MASTER SHIFTS SYNCHRONIZATION & DEDUPLICATION (SESUAI SURAT KEPUTUSAN JAM KERJA) ───
      -- 1. Re-assign any profile or schedule pointing to duplicate shift rows to the earliest primary shift row
      UPDATE hrm_profiles p
      SET shift_id = s_canonical.id
      FROM (
        SELECT DISTINCT ON (name) id, name
        FROM hrm_shifts
        ORDER BY name, created_at ASC
      ) s_canonical
      JOIN hrm_shifts s_dup ON s_dup.name = s_canonical.name
      WHERE p.shift_id = s_dup.id AND s_dup.id != s_canonical.id;

      UPDATE hrm_employee_schedules es
      SET shift_id = s_canonical.id
      FROM (
        SELECT DISTINCT ON (name) id, name
        FROM hrm_shifts
        ORDER BY name, created_at ASC
      ) s_canonical
      JOIN hrm_shifts s_dup ON s_dup.name = s_canonical.name
      WHERE es.shift_id = s_dup.id AND s_dup.id != s_canonical.id;

      -- 2. Hapus seluruh duplikat shift, pertahankan 1 baris pertama per nama
      DELETE FROM hrm_shifts
      WHERE id NOT IN (
        SELECT DISTINCT ON (name) id
        FROM hrm_shifts
        ORDER BY name, created_at ASC
      );

      -- 3. Terapkan indeks unik pada nama shift agar duplikasi tidak pernah terjadi lagi
      CREATE UNIQUE INDEX IF NOT EXISTS idx_hrm_shifts_unique_name ON hrm_shifts(name);

      -- 3b. Pastikan kolom waktu istirahat (break time) dan code tersedia di hrm_shifts
      ALTER TABLE hrm_shifts ALTER COLUMN name TYPE VARCHAR(150);
      ALTER TABLE hrm_shifts ADD COLUMN IF NOT EXISTS code VARCHAR(30);
      ALTER TABLE hrm_shifts
      ADD COLUMN IF NOT EXISTS break_start_time TIME DEFAULT '12:00:00',
      ADD COLUMN IF NOT EXISTS break_end_time TIME DEFAULT '13:00:00',
      ADD COLUMN IF NOT EXISTS break_duration_minutes INT DEFAULT 60;

      -- 4. Sinkronisasi 4 shift resmi dengan ON CONFLICT (idempoten)
      -- Day Shift: Senin s/d Jumat (07:30 - 16:30 WITA, Istirahat: 12:00 - 13:00 WITA)
      INSERT INTO hrm_shifts (name, start_time, end_time, break_start_time, break_end_time, break_duration_minutes, late_tolerance_minutes, is_default)
      VALUES ('Day Shift (07:30 - 16:30 WITA)', '07:30:00', '16:30:00', '12:00:00', '13:00:00', 60, 15, true)
      ON CONFLICT (name) DO UPDATE 
      SET start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time,
          break_start_time = EXCLUDED.break_start_time, break_end_time = EXCLUDED.break_end_time,
          break_duration_minutes = EXCLUDED.break_duration_minutes, is_default = EXCLUDED.is_default;

      -- Shift I: 07:30 - 15:30 WITA (Istirahat: 12:00 - 13:00 WITA)
      INSERT INTO hrm_shifts (name, start_time, end_time, break_start_time, break_end_time, break_duration_minutes, late_tolerance_minutes, is_default)
      VALUES ('Shift I (07:30 - 15:30 WITA)', '07:30:00', '15:30:00', '12:00:00', '13:00:00', 60, 15, false)
      ON CONFLICT (name) DO UPDATE 
      SET start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time,
          break_start_time = EXCLUDED.break_start_time, break_end_time = EXCLUDED.break_end_time,
          break_duration_minutes = EXCLUDED.break_duration_minutes;

      -- Shift II: 15:30 - 22:30 WITA (Istirahat: 18:00 - 19:00 WITA)
      INSERT INTO hrm_shifts (name, start_time, end_time, break_start_time, break_end_time, break_duration_minutes, late_tolerance_minutes, is_default)
      VALUES ('Shift II (15:30 - 22:30 WITA)', '15:30:00', '22:30:00', '18:00:00', '19:00:00', 60, 15, false)
      ON CONFLICT (name) DO UPDATE 
      SET start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time,
          break_start_time = EXCLUDED.break_start_time, break_end_time = EXCLUDED.break_end_time,
          break_duration_minutes = EXCLUDED.break_duration_minutes;

      -- Shift III: 22:30 - 07:30 WITA (Istirahat: 03:00 - 04:00 WITA)
      INSERT INTO hrm_shifts (name, start_time, end_time, break_start_time, break_end_time, break_duration_minutes, late_tolerance_minutes, is_default)
      VALUES ('Shift III (22:30 - 07:30 WITA)', '22:30:00', '07:30:00', '03:00:00', '04:00:00', 60, 15, false)
      ON CONFLICT (name) DO UPDATE 
      SET start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time,
          break_start_time = EXCLUDED.break_start_time, break_end_time = EXCLUDED.break_end_time,
          break_duration_minutes = EXCLUDED.break_duration_minutes;

      -- Day Shift Khusus Pimpinan: 08:00 - 16:00 WITA (Toleransi 15 Menit sampai 08:15 WITA)
      INSERT INTO hrm_shifts (name, code, start_time, end_time, break_start_time, break_end_time, break_duration_minutes, late_tolerance_minutes, is_default)
      VALUES ('Day Shift Khusus Pimpinan (08:00 - 16:00 WITA)', 'DAY-PIM', '08:00:00', '16:00:00', '12:00:00', '13:00:00', 60, 15, false)
      ON CONFLICT (name) DO UPDATE 
      SET start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time,
          break_start_time = EXCLUDED.break_start_time, break_end_time = EXCLUDED.break_end_time,
          break_duration_minutes = EXCLUDED.break_duration_minutes, late_tolerance_minutes = EXCLUDED.late_tolerance_minutes;

      -- Shift Khusus: Shift Simulasi & Bebas Jadwal (24 Jam Penuh Tanpa Batasan)
      INSERT INTO hrm_shifts (name, start_time, end_time, break_start_time, break_end_time, break_duration_minutes, late_tolerance_minutes, is_default)
      VALUES ('Shift Simulasi & Bebas Jadwal (24 Jam)', '00:00:00', '23:59:59', '12:00:00', '13:00:00', 60, 1440, false)
      ON CONFLICT (name) DO UPDATE 
      SET start_time = '00:00:00', end_time = '23:59:59', late_tolerance_minutes = 1440;

      -- Divisi Khusus: DIV-SIM (Divisi Uji Coba & Simulasi Sosialisasi)
      INSERT INTO hrm_divisions (code, name, description, location_name, address, latitude, longitude, radius_meters)
      VALUES (
        'DIV-SIM',
        'Divisi Uji Coba & Simulasi Sosialisasi',
        'Divisi khusus sesi presentasi dan simulasi presensi wajah & lokasi karyawan tanpa batasan jadwal',
        'Venue Acara / Ruang Sosialisasi',
        'Lokasi Acara Presentasi PT FRP',
        -4.78236486,
        119.57192181,
        300
      )
      ON CONFLICT (code) DO NOTHING;

      -- ─── 15. BANK POS TUGAS LAPANGAN & GEOFENCE MULTI-TITIK ───
      CREATE TABLE IF NOT EXISTS hrm_field_assigned_posts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        post_code VARCHAR(50) NOT NULL,
        post_name VARCHAR(255) NOT NULL,
        latitude DOUBLE PRECISION NOT NULL,
        longitude DOUBLE PRECISION NOT NULL,
        radius_meters INTEGER NOT NULL DEFAULT 150,
        description TEXT DEFAULT '',
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_hrm_field_assigned_posts_user ON hrm_field_assigned_posts(user_id, is_active);

      ALTER TABLE hrm_profiles
      ADD COLUMN IF NOT EXISTS current_active_post_id UUID,
      ADD COLUMN IF NOT EXISTS current_active_post_name VARCHAR(255),
      ADD COLUMN IF NOT EXISTS current_active_post_entered_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS custom_start_time VARCHAR(10) DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS custom_end_time VARCHAR(10) DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS late_tolerance_minutes INTEGER DEFAULT 15,
      ADD COLUMN IF NOT EXISTS last_breach_reminder_at TIMESTAMPTZ DEFAULT NULL;

      ALTER TABLE hrm_attendances
      ADD COLUMN IF NOT EXISTS breach_report_notes TEXT DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS breach_reported_at TIMESTAMPTZ DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS auto_closed_type VARCHAR(50) DEFAULT NULL;

      ALTER TABLE hrm_profiles ALTER COLUMN custom_start_time DROP DEFAULT;
      ALTER TABLE hrm_profiles ALTER COLUMN custom_end_time DROP DEFAULT;

      -- ─── 16. LAPOR KENDALA PERJALANAN & DISPENSASI DARURAT ───
      CREATE TABLE IF NOT EXISTS hrm_field_travel_incidents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        incident_type VARCHAR(100) NOT NULL,
        reason TEXT,
        photo_url TEXT,
        latitude DOUBLE PRECISION,
        longitude DOUBLE PRECISION,
        accuracy DOUBLE PRECISION,
        grace_period_minutes INTEGER DEFAULT 45,
        status VARCHAR(50) DEFAULT 'approved',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_hrm_travel_incidents_user ON hrm_field_travel_incidents(user_id, created_at);

      CREATE TABLE IF NOT EXISTS hrm_system_settings (
        key VARCHAR(100) PRIMARY KEY,
        value TEXT,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      INSERT INTO hrm_system_settings (key, value)
      VALUES 
        ('wa_gateway_endpoint', 'https://api.mpwa.id/v1/send-message'),
        ('wa_gateway_api_key', ''),
        ('wa_gateway_sender', ''),
        ('wa_superadmin_phone', '081355904897'),
        ('wa_pimpinan_phone', '082192755755'),
        ('wa_dirut_phone', '082291998026'),
        ('wa_dirut_name', 'Alam AS simpuang ago, S.Sos'),
        ('break_policy_enabled', 'true'),
        ('break_duration_minutes', '60'),
        ('break_allow_outside', 'true'),
        ('field_officer_start_time', '07:30'),
        ('field_officer_end_time', '16:30'),
        ('field_officer_late_tolerance', '15')
      ON CONFLICT (key) DO NOTHING;

      -- ─── 15b. PENGATURAN PAYROLL & PEMOTONGAN KETERLAMBATAN ───
      CREATE TABLE IF NOT EXISTS hrm_payroll_settings (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        salary_calculation_day INT DEFAULT 25,
        payment_day INT DEFAULT 1,
        working_days_per_month INT DEFAULT 22,
        late_deduction_per_minute NUMERIC(10,2) DEFAULT 1000,
        absence_deduction_per_day NUMERIC(10,2) DEFAULT 155000,
        default_tax_rate NUMERIC(5,2) DEFAULT 0,
        bpjs_kesehatan_employee NUMERIC(5,2) DEFAULT 1,
        bpjs_kesehatan_employer NUMERIC(5,2) DEFAULT 4,
        bpjs_ketenagakerjaan_employee NUMERIC(5,2) DEFAULT 3,
        bpjs_ketenagakerjaan_employer NUMERIC(5,2) DEFAULT 3.7,
        include_overtime_in_payroll BOOLEAN DEFAULT true,
        is_late_deduction_enabled BOOLEAN DEFAULT false,
        currency VARCHAR(10) DEFAULT 'IDR',
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE hrm_payroll_settings ADD COLUMN IF NOT EXISTS is_late_deduction_enabled BOOLEAN DEFAULT false;

      INSERT INTO hrm_payroll_settings (id, is_late_deduction_enabled)
      SELECT gen_random_uuid(), false
      WHERE NOT EXISTS (SELECT 1 FROM hrm_payroll_settings);

      -- ─── 16. DIVISI K3 & ROLE K3 (KESELAMATAN & KESEHATAN KERJA) ───
      INSERT INTO hrm_divisions (code, name, description)
      SELECT 'K3', 'Keselamatan & Kesehatan Kerja (K3 & HSE)', 'Keselamatan, Kesehatan Kerja dan Lingkungan Lapangan'
      WHERE NOT EXISTS (SELECT 1 FROM hrm_divisions WHERE code = 'K3' OR name ILIKE '%K3%');

      INSERT INTO hrm_roles (name, label, description, is_system, permissions)
      SELECT 'k3', 'Petugas / Divisi K3', 'Pengawasan Keselamatan Kerja, K3, dan Persetujuan Izin Operasional', false, '["read", "write", "approval"]'::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM hrm_roles WHERE name = 'k3');

      -- ─── 17. ROLE DIRUT (DIREKTUR UTAMA) ───
      INSERT INTO hrm_roles (name, label, description, is_system, permissions)
      SELECT 'dirut', 'Direktur Utama (Dirut)', 'Pucuk pimpinan tertinggi PT FRP, otoritas kebijakan strategis, persetujuan level manajerial & visual analitik kinerja komprehensif', true, '["all"]'::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM hrm_roles WHERE name = 'dirut');

      -- Break late minutes & early leave approved
      ALTER TABLE hrm_attendances
      ADD COLUMN IF NOT EXISTS break_late_minutes INTEGER DEFAULT 0;

      ALTER TABLE hrm_attendances
      ADD COLUMN IF NOT EXISTS early_leave_approved BOOLEAN DEFAULT false;

      -- Multi-shift attendance support: allow subsequent shifts on same day and guard single active shift
      ALTER TABLE hrm_attendances DROP CONSTRAINT IF EXISTS unique_user_date;
      ALTER TABLE hrm_attendances ADD COLUMN IF NOT EXISTS shift_id UUID REFERENCES hrm_shifts(id) ON DELETE SET NULL;
      ALTER TABLE hrm_attendances ADD COLUMN IF NOT EXISTS shift_name VARCHAR(100);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_hrm_attendances_active_open ON hrm_attendances (user_id) WHERE clock_in IS NOT NULL AND clock_out IS NULL;
      CREATE INDEX IF NOT EXISTS idx_hrm_attendances_user_date ON hrm_attendances (user_id, attendance_date);

      -- Leave requests proof photo, substitute, and Pimpinan forwarding
      ALTER TABLE hrm_leave_requests
      ADD COLUMN IF NOT EXISTS attachment_url TEXT;

      ALTER TABLE hrm_leave_requests
      ADD COLUMN IF NOT EXISTS forwarded_to_pimpinan BOOLEAN DEFAULT false;

      ALTER TABLE hrm_leave_requests
      ADD COLUMN IF NOT EXISTS substitute_id UUID REFERENCES hrm_profiles(id) ON DELETE SET NULL;

      ALTER TABLE hrm_leave_requests
      ADD COLUMN IF NOT EXISTS substitute_name VARCHAR(150);

      ALTER TABLE hrm_leave_requests
      ADD COLUMN IF NOT EXISTS substitute_nip VARCHAR(50);

      -- Emergency Discretionary Leave Reserve (Admin-only 2 days for bereavement & critical needs)
      ALTER TABLE hrm_profiles
      ADD COLUMN IF NOT EXISTS emergency_discretionary_quota INTEGER DEFAULT 2;

      ALTER TABLE hrm_profiles
      ADD COLUMN IF NOT EXISTS used_emergency_leave_days INTEGER DEFAULT 0;

      -- Limit Jam Lembur Real Time Sheet (30 jam / 56 jam khusus Shipment; NULL = Tanpa Limit)
      ALTER TABLE hrm_profiles
      ADD COLUMN IF NOT EXISTS overtime_real_limit_hours INTEGER DEFAULT NULL;

      -- Potongan BPJS Kesehatan Keluarga pada Slip Gaji Resmi
      ALTER TABLE hrm_payroll_slips
      ADD COLUMN IF NOT EXISTS bpjs_kesehatan_keluarga_deduction BIGINT DEFAULT 0;

      -- Potongan alpa bulan sebelumnya yang dibebankan ke periode berjalan (agar tidak hilang saat regenerate)
      ALTER TABLE hrm_payroll_slips
      ADD COLUMN IF NOT EXISTS arrears_absence_deduction BIGINT DEFAULT 0,
      ADD COLUMN IF NOT EXISTS arrears_absence_days INT DEFAULT 0;

      -- Potongan Panjar (kasbon) pada Slip Gaji Resmi
      ALTER TABLE hrm_payroll_slips
      ADD COLUMN IF NOT EXISTS panjar_deduction BIGINT DEFAULT 0;

      -- Hitungan hari kerja permanen per bulan untuk 3 Karyawan Tetap (override jumlah hari Senin-Jumat)
      CREATE TABLE IF NOT EXISTS hrm_karyawan_tetap_workdays (
        user_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        year_month VARCHAR(7) NOT NULL,
        workdays INT NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (user_id, year_month)
      );

      -- Data Desember 2026: Takdir 23 hari kerja, Aslam & Samsi 21 hari kerja
      INSERT INTO hrm_karyawan_tetap_workdays (user_id, year_month, workdays)
      SELECT v.user_id::uuid, '2026-12', v.workdays
      FROM (VALUES
        ('0a49f92e-5733-4b72-947c-7361f9490632', 23),
        ('ebf10b16-ab2f-4b53-ab22-b3ffc00694db', 21),
        ('2ce41a19-0c65-45d3-913e-a68a02203fe2', 21)
      ) AS v(user_id, workdays)
      WHERE EXISTS (SELECT 1 FROM hrm_profiles p WHERE p.id = v.user_id::uuid)
      ON CONFLICT (user_id, year_month) DO NOTHING;

      -- Overtime proof photo and Pimpinan forwarding
      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS task_photo_url TEXT;

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS forwarded_to_pimpinan BOOLEAN DEFAULT false;

      -- ─── 17b. RELIEF DUTY MULTI-TITIK GEOFENCE INHERITANCE & EMERGENCY OVERTIME ───
      ALTER TABLE hrm_field_assigned_posts
      ADD COLUMN IF NOT EXISTS is_relief BOOLEAN DEFAULT false,
      ADD COLUMN IF NOT EXISTS relief_until DATE DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS relief_original_user_id UUID REFERENCES hrm_profiles(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS relief_leave_request_id UUID REFERENCES hrm_leave_requests(id) ON DELETE SET NULL;

      CREATE INDEX IF NOT EXISTS idx_field_assigned_posts_relief ON hrm_field_assigned_posts(user_id, is_relief, relief_until);

      ALTER TABLE hrm_attendances
      ADD COLUMN IF NOT EXISTS is_emergency_overtime BOOLEAN DEFAULT false,
      ADD COLUMN IF NOT EXISTS emergency_overtime_hours NUMERIC(4,2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS emergency_overtime_reason TEXT DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS emergency_overtime_status VARCHAR(30) DEFAULT NULL;

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS is_emergency BOOLEAN DEFAULT false,
      ADD COLUMN IF NOT EXISTS emergency_reported_at TIMESTAMPTZ DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS source VARCHAR(50) DEFAULT 'planned',
      ADD COLUMN IF NOT EXISTS leave_request_id UUID REFERENCES hrm_leave_requests(id) ON DELETE SET NULL;

      ALTER TABLE hrm_leave_requests
      ADD COLUMN IF NOT EXISTS relief_duty_assigned BOOLEAN DEFAULT false,
      ADD COLUMN IF NOT EXISTS substitute_role_type VARCHAR(50) DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS substitute_confirmed BOOLEAN DEFAULT false,
      ADD COLUMN IF NOT EXISTS substitute_confirmation_status VARCHAR(30) DEFAULT 'unconfirmed',
      ADD COLUMN IF NOT EXISTS substitute_confirmed_at TIMESTAMPTZ DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS substitute_decline_reason TEXT DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS substitute_confirm_token VARCHAR(100) DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS executive_approval_token VARCHAR(100) DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS executive_approver_role VARCHAR(50) DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS executive_approved_by_name VARCHAR(100) DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS executive_action_at TIMESTAMPTZ DEFAULT NULL;

      CREATE INDEX IF NOT EXISTS idx_hrm_leaves_sub_token ON hrm_leave_requests(substitute_confirm_token);
      CREATE INDEX IF NOT EXISTS idx_hrm_leaves_exec_token ON hrm_leave_requests(executive_approval_token);

      ALTER TABLE hrm_overtime_records
      ADD COLUMN IF NOT EXISTS executive_approval_token VARCHAR(100) DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS executive_approver_role VARCHAR(50) DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS executive_approved_by_name VARCHAR(100) DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS executive_action_at TIMESTAMPTZ DEFAULT NULL;

      CREATE INDEX IF NOT EXISTS idx_hrm_ot_exec_token ON hrm_overtime_records(executive_approval_token);

      -- ─── 18. DISCIPLINARY & SURAT PERINGATAN (SP 1, 2, 3) ───
      CREATE TABLE IF NOT EXISTS hrm_disciplinary_records (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        sp_type VARCHAR(30) NOT NULL, -- 'tegoran_lisan', 'sp1', 'sp2', 'sp3'
        letter_number VARCHAR(100),
        violation_date DATE NOT NULL DEFAULT CURRENT_DATE,
        violation_type VARCHAR(100) NOT NULL, -- 'perimeter_breach', 'late_accumulation', 'alpha_consecutive', 'sop_violation', 'other'
        description TEXT NOT NULL,
        sanction TEXT,
        issued_by UUID REFERENCES hrm_profiles(id) ON DELETE SET NULL,
        issued_by_name VARCHAR(150),
        valid_until DATE,
        status VARCHAR(30) DEFAULT 'active', -- 'active', 'expired', 'revoked'
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_disciplinary_user ON hrm_disciplinary_records(user_id, status);

      -- ─── 19. EMPLOYEE KPI & PERFORMANCE APPRAISAL ───
      CREATE TABLE IF NOT EXISTS hrm_employee_kpi (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        period_month VARCHAR(10) NOT NULL, -- 'YYYY-MM'
        attendance_score NUMERIC(5,2) DEFAULT 100.0,
        operational_score NUMERIC(5,2) DEFAULT 85.0,
        competency_score NUMERIC(5,2) DEFAULT 85.0,
        final_score NUMERIC(5,2) DEFAULT 88.0,
        grade VARCHAR(10) DEFAULT 'A', -- 'A', 'B', 'C', 'D'
        evaluator_id UUID REFERENCES hrm_profiles(id) ON DELETE SET NULL,
        evaluator_name VARCHAR(150),
        feedback TEXT,
        status VARCHAR(30) DEFAULT 'final', -- 'draft', 'final'
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT uq_user_kpi_month UNIQUE (user_id, period_month)
      );

      CREATE INDEX IF NOT EXISTS idx_employee_kpi_user_period ON hrm_employee_kpi(user_id, period_month);

      -- ─── 20. INDONESIAN NATIONAL PUBLIC HOLIDAYS (SKB 3 MENTERI) ───
      CREATE TABLE IF NOT EXISTS hrm_national_holidays (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        holiday_date DATE NOT NULL UNIQUE,
        holiday_name VARCHAR(150) NOT NULL,
        holiday_type VARCHAR(50) DEFAULT 'national',
        description TEXT,
        year INT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_national_holidays_date ON hrm_national_holidays (holiday_date);
      CREATE INDEX IF NOT EXISTS idx_national_holidays_year ON hrm_national_holidays (year);

      -- ─── 21. ATTENDANCE MANUAL CORRECTION & ENTRY EXTENSIONS ───
      ALTER TABLE hrm_attendances ADD COLUMN IF NOT EXISTS is_verified BOOLEAN DEFAULT false;
      ALTER TABLE hrm_attendances ADD COLUMN IF NOT EXISTS mangkir_penalty_type VARCHAR(30) DEFAULT NULL;
      ALTER TABLE hrm_attendances ADD COLUMN IF NOT EXISTS mangkir_penalty_amount NUMERIC(12,2) DEFAULT 0;
      ALTER TABLE hrm_attendances ADD COLUMN IF NOT EXISTS mangkir_kpi_flagged BOOLEAN DEFAULT true;
      ALTER TABLE hrm_overtime_records ADD COLUMN IF NOT EXISTS mangkir_deduction_amount NUMERIC(12,2) DEFAULT 0;
      -- Multi-shift attendance support: pastikan index unik tunggal (user_id, attendance_date) dihapus
      -- agar karyawan yang melanjutkan shift berikutnya (misal Shift I Pengganti -> Shift II Resmi) bisa menyimpan baris presensi terpisah.
      DROP INDEX IF EXISTS uq_hrm_attendances_user_date;

      -- ─── 22. MULTI-DAY LEAVE DAILY RELIEF SUBSTITUTES (1 SUBSTITUTE = 1 DAY MAX) ───
      CREATE TABLE IF NOT EXISTS hrm_leave_daily_substitutes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        leave_request_id UUID NOT NULL REFERENCES hrm_leave_requests(id) ON DELETE CASCADE,
        duty_date DATE NOT NULL,
        day_sequence INTEGER NOT NULL DEFAULT 1,
        substitute_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        substitute_name VARCHAR(150),
        substitute_nip VARCHAR(50),
        substitute_phone VARCHAR(50),
        compensation_amount NUMERIC(12,2) DEFAULT 187054.32,
        confirmation_status VARCHAR(30) DEFAULT 'confirmed',
        confirm_token VARCHAR(100),
        confirmed_at TIMESTAMPTZ,
        overtime_record_id UUID REFERENCES hrm_overtime_records(id) ON DELETE SET NULL,
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT uq_leave_daily_sub_date UNIQUE (leave_request_id, duty_date)
      );

      CREATE INDEX IF NOT EXISTS idx_leave_daily_sub_leave ON hrm_leave_daily_substitutes(leave_request_id);
      CREATE INDEX IF NOT EXISTS idx_leave_daily_sub_user_date ON hrm_leave_daily_substitutes(substitute_id, duty_date);
      CREATE INDEX IF NOT EXISTS idx_leave_daily_sub_token ON hrm_leave_daily_substitutes(confirm_token);

      -- Koreksi Otomatis Jam Lembur Pengganti Shift 1 Rusli (FR07066) dari kesalahan preset
      UPDATE hrm_overtime_records
      SET start_time = '07:30', end_time = '15:30', scheduled_end_time = '15:30', updated_at = NOW()
      WHERE user_id IN (SELECT id FROM hrm_profiles WHERE nip = 'FR07066' OR LOWER(full_name) LIKE '%rusli%')
        AND date = '2026-11-04'
        AND start_time = '16:30'
        AND (task_description ILIKE '%shift 1%' OR task_description ILIKE '%shift I%');

      -- ─── 23. LEAVE LEDGER (REAL-TIME QUOTA & MONTHLY RECAP AUDIT) + OVERTIME PAYROLL LINK ───
      CREATE TABLE IF NOT EXISTS hrm_leave_ledger (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES hrm_profiles(id) ON DELETE CASCADE,
        leave_request_id UUID REFERENCES hrm_leave_requests(id) ON DELETE CASCADE,
        month_key VARCHAR(7) NOT NULL, -- 'YYYY-MM'
        entry_type VARCHAR(40) NOT NULL, -- 'HISTORICAL_BASELINE', 'RESERVE_ON_SUBMIT', 'CONFIRMED_APPROVED', 'REFUND_REJECTED', 'MANUAL_ADJUSTMENT'
        days_delta INTEGER NOT NULL DEFAULT 0,
        notes TEXT,
        created_by VARCHAR(150),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_leave_ledger_user ON hrm_leave_ledger(user_id, month_key);
      CREATE INDEX IF NOT EXISTS idx_leave_ledger_req ON hrm_leave_ledger(leave_request_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_leave_ledger_baseline ON hrm_leave_ledger(user_id, month_key, entry_type) WHERE entry_type = 'HISTORICAL_BASELINE';
      CREATE UNIQUE INDEX IF NOT EXISTS uq_leave_ledger_req_type ON hrm_leave_ledger(leave_request_id, entry_type) WHERE leave_request_id IS NOT NULL;

      ALTER TABLE hrm_overtime_records ADD COLUMN IF NOT EXISTS payroll_period_id UUID REFERENCES hrm_payroll_periods(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_overtime_payroll_period ON hrm_overtime_records(payroll_period_id);

      ALTER TABLE hrm_payroll_periods ADD COLUMN IF NOT EXISTS effective_shipment_budget BIGINT;
      ALTER TABLE hrm_payroll_periods ADD COLUMN IF NOT EXISTS effective_wisma_budget BIGINT;
      ALTER TABLE hrm_payroll_periods ADD COLUMN IF NOT EXISTS target_efficiency_min BIGINT;
      ALTER TABLE hrm_payroll_periods ADD COLUMN IF NOT EXISTS target_efficiency_max BIGINT;
      ALTER TABLE hrm_payroll_periods ADD COLUMN IF NOT EXISTS strict_gate_enabled BOOLEAN DEFAULT true;
      UPDATE hrm_payroll_periods
      SET effective_shipment_budget = COALESCE(effective_shipment_budget, 65000000),
          effective_wisma_budget = COALESCE(effective_wisma_budget, 4000000),
          target_efficiency_min = COALESCE(target_efficiency_min, 55000000),
          target_efficiency_max = COALESCE(target_efficiency_max, 60000000),
          strict_gate_enabled = COALESCE(strict_gate_enabled, true)
      WHERE year = 2026 AND month = 11;
    `);

    console.log('[Database] Schema verification, Biometric, Geofence, Field Sentinel Multi-Posts & Notifications extensions completed.');
  } catch (err) {
    console.error('[Database] Initialization error:', err.message);
    throw err;
  } finally {
    client.release();
  }
}
