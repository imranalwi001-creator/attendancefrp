#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# PT. FAWWAZ RESKI PERWIRA - Automated PostgreSQL Backup Script (VPS)
# Usage: ./scripts/backup_hrm_db.sh
# ==============================================================================

REPO_DIR="${REPO_DIR:-$HOME/attendancefrp}"
BACKUP_DIR="$REPO_DIR/backups"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
CONTAINER_NAME="${CONTAINER_NAME:-hrm-database}"
DB_USER="${DB_USER:-hrm_user}"
DB_NAME="${DB_NAME:-hrm_db}"

mkdir -p "$BACKUP_DIR"

TIMESTAMP=$(TZ="Asia/Makassar" date +"%Y-%m-%d_%H%M%S")
OUT_FILE="$BACKUP_DIR/hrm_db_${TIMESTAMP}_cron.dump"
LATEST_FILE="$BACKUP_DIR/hrm_latest.dump"

echo "[$(date -Iseconds)] Starting PostgreSQL backup -> $OUT_FILE"
docker exec "$CONTAINER_NAME" pg_dump -U "$DB_USER" -d "$DB_NAME" -Fc > "$OUT_FILE"

if [ ! -s "$OUT_FILE" ]; then
  echo "ERROR: Backup file is empty!" >&2
  rm -f "$OUT_FILE"
  exit 1
fi

cp -f "$OUT_FILE" "$LATEST_FILE"
echo "[$(date -Iseconds)] Updated $LATEST_FILE ($(du -h "$LATEST_FILE" | cut -f1))"

# Prune old backups (never delete hrm_latest.dump or pre_restore backups from today)
find "$BACKUP_DIR" -maxdepth 1 -type f -name "hrm_db_*.dump" -mtime +"$RETENTION_DAYS" -delete
echo "[$(date -Iseconds)] Backup completed cleanly (retention: ${RETENTION_DAYS} days)."
