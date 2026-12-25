#!/usr/bin/env bash
# Transactional installer backend for GRUB Carousel.
#
# Run as root (the launcher `grub-carousel` dispatches here):
#   sudo grub-carousel try <project-id>       one-time boot via UEFI BootNext
#   sudo grub-carousel install <project-id>   make GRUB Carousel the default
#   sudo grub-carousel status                 show state
#   sudo grub-carousel uninstall              remove only Carousel-owned files/entry
#
# What every install does:
#   1. Validates the project payload (files, build-info checksum, ESP, free
#      space) and runs Secure Boot / signing preflight BEFORE any change.
#   2. Copies the payload to a staging folder, swaps it into /EFI/Carousel
#      (keeping a backup of the previous payload), then signs GRUBX64.EFI with
#      the sbctl db key (or sbsign). If Secure Boot is enabled and signing is
#      unavailable/fails, every change is rolled back.
#   3. Creates/refreshes the "GRUB Carousel" UEFI entry.
#        try:      entry appended to the END of BootOrder (non-default),
#                  BootNext set to it for the NEXT boot only; default unchanged.
#                  Stops before modifying anything if another BootNext is armed.
#        install:  entry placed FIRST in BootOrder; other entries keep order.
#   4. Deletes stale Carousel entries only after the new state is in place.
#
# A journal at /EFI/Carousel.journal plus staging/backup folders make failures
# and interrupted runs recoverable. Uninstall removes the Carousel entry and
# /EFI/Carousel files only; unrelated boot entries and later user changes to
# BootOrder are preserved.
set -u -o pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="GRUB Carousel"
LOADER='\EFI\Carousel\GRUBX64.EFI'
ESP_DEV="${CAROUSEL_ESP_DEV:-}"
ESP_MOUNT="${CAROUSEL_ESP_MOUNT:-}"
ESP_DISK=""
ESP_PARTNUM=""
ESP_ERROR=""
PAYLOAD_ARG=""
PROJECT_ID=""
PAYLOAD=""
PAYLOAD_VERSION="unknown"
PAYLOAD_EFI_SHA=""
PAYLOAD_PROJECT_ID=""
PAYLOAD_KB=0
SBCTL_KEY_DIR="${CAROUSEL_SBCTL_KEY_DIR:-/var/lib/sbctl/keys/db}"
EFIVARS_DIR="${CAROUSEL_EFIVARS_DIR:-/sys/firmware/efi/efivars}"

ACTION="${1:-}"
if [ $# -gt 0 ]; then shift; fi

# Transaction state (global so the EXIT trap can roll back).
TXN_ACTIVE=0
COMMITTED=0
TXN_ACTION=""
ORIG_ORDER=""
ORIG_NEXT=""
OLD_IDS=()
NEW_ID=""
HAD_OLD=0
PLACED_NEW=0
SIGNED_NEW=0
BOOTNEXT_TOUCHED=0
DELETED_OLD_IDS=()
DELETED_ENTRY_IDS=()
ESP_TARGET=""
ESP_STAGING=""
ESP_BACKUP=""
JOURNAL=""

MNT_TMP=""
TMP_MOUNTED=0

usage() {
  cat <<EOF
Usage: sudo grub-carousel <action> [project-id] [options]
       (or: sudo $0 <action> [project-id] [options])

Actions:
  try <project-id>         Install/update the payload, append 'GRUB Carousel'
                           as a non-default UEFI entry, and set BootNext so the
                           NEXT reboot uses it once. Stops safely if another
                           BootNext value is already armed.
  install <project-id>     Install/update the payload and make 'GRUB Carousel'
                           the FIRST UEFI boot entry (default). Other entries
                           keep their relative order.
  status                   Show Secure Boot/signing state, ESP, payload, the
                           Carousel entries, BootOrder and BootNext.
  uninstall                Remove the Carousel UEFI entries and /EFI/Carousel
                           files. Clears BootNext only if it points to Carousel.

Options:
  --payload DIR            Payload directory containing GRUBX64.EFI, grub.cfg,
                           original.cfg, bundle/ and build-info.json.
  --project ID             Project id (alternative to the positional id).
  --esp-mount DIR          Use an already-mounted ESP directory.
  --esp-dev DEV            ESP block device (for efibootmgr -d -p and mounting).
  -h, --help               Show this help.

Environment:
  CAROUSEL_PROJECTS_DIR    Extra project lookup directory (contains <id>/payload)
  CAROUSEL_DATA_DIR        Data dir (projects/<id>/payload)
  CAROUSEL_ESP_MOUNT / CAROUSEL_ESP_DEV
  CAROUSEL_ESP_SEARCH_ROOTS  Candidate ESP mount roots (default /boot:/boot/efi:/efi)
  CAROUSEL_SBCTL_KEY_DIR   Secure Boot db key directory (default /var/lib/sbctl/keys/db)
  CAROUSEL_EFIVARS_DIR     efivars directory for Secure Boot detection
EOF
}

log() { printf '[boot-entry] %s\n' "$*"; }
warn() { printf '[boot-entry] warning: %s\n' "$*" >&2; }
die() {
  printf '[boot-entry] error: %s\n' "$*" >&2
  exit 1
}

shq() {
  printf "'%s'" "${1//\'/\'\\\'\'}"
}

normalize_id() {
  printf '%s' "$1" | tr 'a-f' 'A-F'
}

# ---------------------------------------------------------------------------
# Cleanup / journal / recovery / rollback
# ---------------------------------------------------------------------------

cleanup() {
  local rc=$?
  trap - EXIT
  if [ "$TXN_ACTIVE" -eq 1 ] && [ "$COMMITTED" -eq 0 ]; then
    rollback_txn || true
  fi
  if [ "$TMP_MOUNTED" -eq 1 ] && [ -n "$MNT_TMP" ]; then
    sync >/dev/null 2>&1 || true
    umount "$MNT_TMP" 2>/dev/null || true
    rmdir "$MNT_TMP" 2>/dev/null || true
  fi
  exit "$rc"
}
trap cleanup EXIT

journal_write() {
  [ -n "$JOURNAL" ] || return 0
  local tmp="${JOURNAL}.tmp.$$"
  {
    printf 'TXN_ACTION=%s\n' "$(shq "$TXN_ACTION")"
    printf 'TXN_ORIG_ORDER=%s\n' "$(shq "$ORIG_ORDER")"
    printf 'TXN_ORIG_NEXT=%s\n' "$(shq "$ORIG_NEXT")"
    printf 'TXN_OLD_IDS=%s\n' "$(shq "${OLD_IDS[*]:-}")"
    printf 'TXN_HAD_OLD=%s\n' "$(shq "$HAD_OLD")"
    printf 'TXN_NEW_ID=%s\n' "$(shq "$NEW_ID")"
    printf 'TXN_PLACED_NEW=%s\n' "$(shq "$PLACED_NEW")"
    printf 'TXN_SIGNED_NEW=%s\n' "$(shq "$SIGNED_NEW")"
    printf 'TXN_BOOTNEXT_TOUCHED=%s\n' "$(shq "$BOOTNEXT_TOUCHED")"
  } > "$tmp" && mv -f "$tmp" "$JOURNAL"
}

# Read ids of entries whose exact label is "GRUB Carousel" from efibootmgr text.
carousel_ids_from() {
  awk '
    {
      line = $0
      sub(/\r$/, "", line)
      if (line ~ /^Boot[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]/) {
        id = substr(line, 5, 4)
        rest = substr(line, 9)
        sub(/\*/, "", rest)
        sub(/\t.*$/, "", rest)
        sub(/^[ \t]+/, "", rest)
        sub(/[ \t\r]+$/, "", rest)
        if (rest == "GRUB Carousel") print toupper(id)
      }
    }' | tr 'a-f' 'A-F'
}

all_ids_from() {
  awk '
    {
      line = $0
      sub(/\r$/, "", line)
      if (line ~ /^Boot[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]/) print toupper(substr(line, 5, 4))
    }' | tr 'a-f' 'A-F'
}

carousel_entry_ids() {
  efibootmgr 2>/dev/null | carousel_ids_from || true
}

id_in_list() {
  local needle="$1"; shift
  local id
  for id in "$@"; do
    if [ "$id" = "$needle" ]; then return 0; fi
  done
  return 1
}

filter_existing_order() {
  local order="$1"
  local -A exists=()
  local id tok out=""
  while IFS= read -r id; do
    [ -n "$id" ] && exists["$id"]=1
  done < <(efibootmgr 2>/dev/null | all_ids_from || true)
  local IFS=','
  for tok in $order; do
    tok="$(normalize_id "$(printf '%s' "$tok" | tr -d '[:space:]')")"
    [ -n "$tok" ] || continue
    if [ -n "${exists[$tok]:-}" ]; then
      out="${out:+$out,}$tok"
    fi
  done
  printf '%s' "$out"
}

# Best-effort reversal of an unfinished or failed try/install transaction.
rollback_txn() {
  TXN_ACTIVE=0
  log "rolling back incomplete/failed transaction..."
  if [ -n "$NEW_ID" ]; then
    efibootmgr -q -b "$NEW_ID" -B >/dev/null 2>&1 || true
  fi
  # Restore payload files.
  if [ "$HAD_OLD" -eq 1 ]; then
    if [ -d "$ESP_BACKUP" ]; then
      rm -rf "$ESP_TARGET" 2>/dev/null || true
      mv "$ESP_BACKUP" "$ESP_TARGET" 2>/dev/null || true
      log "restored previous payload"
    fi
  elif [ "$PLACED_NEW" -eq 1 ]; then
    rm -rf "$ESP_TARGET" 2>/dev/null || true
  fi
  rm -rf "$ESP_STAGING" "$ESP_BACKUP" 2>/dev/null || true
  if [ "$HAD_OLD" -eq 0 ] && [ "$SIGNED_NEW" -eq 1 ] && command -v sbctl >/dev/null 2>&1; then
    sbctl remove-file "$ESP_TARGET/GRUBX64.EFI" >/dev/null 2>&1 || true
  fi
  # Restore firmware boot order and BootNext.
  if [ "$TXN_ACTIVE" = "0" ] && { [ -n "$NEW_ID" ] || [ "${DELETED_OLD_IDS[*]:-}" != "" ]; }; then
    local order
    order="$(filter_existing_order "$ORIG_ORDER")"
    if [ -n "$order" ]; then
      efibootmgr -q -o "$order" >/dev/null 2>&1 || warn "could not restore BootOrder automatically"
    fi
  fi
  if [ "$BOOTNEXT_TOUCHED" -eq 1 ]; then
    if [ -n "$ORIG_NEXT" ]; then
      efibootmgr -q -n "$ORIG_NEXT" >/dev/null 2>&1 || true
    else
      efibootmgr -q -N >/dev/null 2>&1 || true
    fi
  fi
  sync >/dev/null 2>&1 || true
  rm -f "$JOURNAL" 2>/dev/null || true
  log "rollback complete"
}

# Recover a journal left by an interrupted run (crash/power loss).
recover_journal() {
  [ -n "$JOURNAL" ] || return 0
  if [ ! -f "$JOURNAL" ]; then
    # No journal: a leftover staging dir is always safe to drop.
    if [ -n "$ESP_STAGING" ] && [ -d "$ESP_STAGING" ]; then
      rm -rf "$ESP_STAGING" 2>/dev/null || true
    fi
    return 0
  fi
  log "found an incomplete previous transaction; recovering"
  TXN_ACTION=""; TXN_ORIG_ORDER=""; TXN_ORIG_NEXT=""; TXN_OLD_IDS=""
  TXN_HAD_OLD=0; TXN_NEW_ID=""; TXN_PLACED_NEW=0; TXN_SIGNED_NEW=0; TXN_BOOTNEXT_TOUCHED=0
  # shellcheck disable=SC1090
  if ! source "$JOURNAL"; then
    warn "could not read transaction journal $JOURNAL; leaving files untouched"
    return 1
  fi
  ORIG_ORDER="$TXN_ORIG_ORDER"
  ORIG_NEXT="$TXN_ORIG_NEXT"
  if [ "$TXN_HAD_OLD" = "1" ]; then
    if [ -d "$ESP_BACKUP" ]; then
      rm -rf "$ESP_TARGET" 2>/dev/null || true
      mv "$ESP_BACKUP" "$ESP_TARGET" 2>/dev/null || true
      log "restored previous payload from backup"
    fi
  else
    if [ -e "$ESP_TARGET" ] && [ "$TXN_ACTION" != "uninstall" ]; then
      rm -rf "$ESP_TARGET" 2>/dev/null || true
    fi
  fi
  rm -rf "$ESP_STAGING" "$ESP_BACKUP" 2>/dev/null || true
  if [ "$TXN_HAD_OLD" = "0" ] && [ "$TXN_SIGNED_NEW" = "1" ] && command -v sbctl >/dev/null 2>&1; then
    sbctl remove-file "$ESP_TARGET/GRUBX64.EFI" >/dev/null 2>&1 || true
  fi
  if [ -n "$TXN_NEW_ID" ]; then
    efibootmgr -q -b "$TXN_NEW_ID" -B >/dev/null 2>&1 || true
  fi
  if [ "$TXN_ACTION" = "try" ] || [ "$TXN_ACTION" = "install" ]; then
    local order
    order="$(filter_existing_order "$TXN_ORIG_ORDER")"
    if [ -n "$order" ]; then
      efibootmgr -q -o "$order" >/dev/null 2>&1 || true
    fi
  fi
  if [ "$TXN_BOOTNEXT_TOUCHED" = "1" ]; then
    if [ -n "$TXN_ORIG_NEXT" ]; then
      efibootmgr -q -n "$TXN_ORIG_NEXT" >/dev/null 2>&1 || true
    else
      efibootmgr -q -N >/dev/null 2>&1 || true
    fi
  fi
  rm -f "$JOURNAL" 2>/dev/null || true
  sync >/dev/null 2>&1 || true
  log "previous transaction recovered"
}

# ---------------------------------------------------------------------------
# Privileges, Secure Boot, payload, ESP
# ---------------------------------------------------------------------------

require_root() {
  if [ "$(id -u)" -ne 0 ]; then
    die "this action needs root; run it with sudo (for example: sudo grub-carousel $ACTION${PROJECT_ID:+ $PROJECT_ID})"
  fi
}

secure_boot_enabled() {
  local f val
  f="$(ls "$EFIVARS_DIR"/SecureBoot-* 2>/dev/null | head -n 1 || true)"
  [ -n "$f" ] || return 1
  val="$(od -An -tu1 -j4 -N1 "$f" 2>/dev/null | tr -d ' \n' || true)"
  [ "$val" = "1" ]
}

sbctl_keys_present() {
  [ -f "$SBCTL_KEY_DIR/db.key" ] && [ -f "$SBCTL_KEY_DIR/db.pem" ]
}

signing_available() {
  { command -v sbctl >/dev/null 2>&1 || command -v sbsign >/dev/null 2>&1; } && sbctl_keys_present
}

sign_grub() {
  local path="$1"
  local logfile
  logfile="$(mktemp)"
  local ok=0

  if command -v sbctl >/dev/null 2>&1 && sbctl_keys_present; then
    log "signing with sbctl: $path"
    if sbctl sign -s "$path" >"$logfile" 2>&1; then
      ok=1
      log "signed with sbctl (db key): $path"
    else
      warn "sbctl sign failed"
      sed -n '1,12p' "$logfile" >&2 || true
    fi
  fi

  if [ "$ok" -eq 0 ] && command -v sbsign >/dev/null 2>&1 && sbctl_keys_present; then
    log "signing with sbsign: $path"
    if sbsign --key "$SBCTL_KEY_DIR/db.key" --cert "$SBCTL_KEY_DIR/db.pem" \
         --output "${path}.signed" "$path" >"$logfile" 2>&1; then
      mv -f "${path}.signed" "$path"
      ok=1
      log "signed with sbsign (db key): $path"
    else
      rm -f "${path}.signed" 2>/dev/null || true
      warn "sbsign failed"
      sed -n '1,12p' "$logfile" >&2 || true
    fi
  fi

  rm -f "$logfile" 2>/dev/null || true
  [ "$ok" -eq 1 ]
}

preflight_secure_boot() {
  if secure_boot_enabled; then
    if ! signing_available; then
      die "Secure Boot is enabled but supported signing is unavailable (need sbctl or sbsign with db.key and db.pem at $SBCTL_KEY_DIR). Nothing was changed. GRUB Carousel will not disable Secure Boot or enroll keys. Install sbctl, create and enroll your own keys, then retry."
    fi
  fi
}

resolve_project_payload() {
  if [ -n "$PAYLOAD_ARG" ]; then
    PAYLOAD="$PAYLOAD_ARG"
  else
    [ -n "$PROJECT_ID" ] || die "missing project id. Run the local builder and copy one of its commands (for example: sudo grub-carousel try carousel-xxxxxxxx), or pass --payload DIR."
    if ! [[ "$PROJECT_ID" =~ ^[a-z0-9][a-z0-9-]{1,62}$ ]]; then
      die "invalid project id '$PROJECT_ID'"
    fi
    local -a candidates=()
    local cand found=""
    if [ -n "${CAROUSEL_PROJECTS_DIR:-}" ]; then candidates+=("$CAROUSEL_PROJECTS_DIR/$PROJECT_ID"); fi
    if [ -n "${CAROUSEL_DATA_DIR:-}" ]; then candidates+=("$CAROUSEL_DATA_DIR/projects/$PROJECT_ID"); fi
    if [ -n "${SUDO_USER:-}" ] && [ -d "/home/$SUDO_USER" ]; then
      candidates+=("/home/$SUDO_USER/.local/share/grub-carousel/projects/$PROJECT_ID")
    fi
    if [ -n "${XDG_DATA_HOME:-}" ]; then candidates+=("$XDG_DATA_HOME/grub-carousel/projects/$PROJECT_ID"); fi
    candidates+=("$HOME/.local/share/grub-carousel/projects/$PROJECT_ID")
    candidates+=("/root/.local/share/grub-carousel/projects/$PROJECT_ID")
    for cand in "${candidates[@]}"; do
      if [ -d "$cand/payload" ] && [ -f "$cand/payload/GRUBX64.EFI" ]; then
        found="$cand"
        break
      fi
    done
    if [ -z "$found" ]; then
      die "project '$PROJECT_ID' was not found. Generate the cards in the local app as your normal user first, or pass --payload DIR. Looked in: ${candidates[*]}"
    fi
    PAYLOAD="$found/payload"
  fi

  [ -d "$PAYLOAD" ] || die "payload directory not found: $PAYLOAD"
  [ -f "$PAYLOAD/GRUBX64.EFI" ] || die "payload is incomplete: missing $PAYLOAD/GRUBX64.EFI"
  [ -f "$PAYLOAD/grub.cfg" ] || die "payload is incomplete: missing $PAYLOAD/grub.cfg"
  [ -f "$PAYLOAD/original.cfg" ] || die "payload is incomplete: missing $PAYLOAD/original.cfg"
  [ -d "$PAYLOAD/bundle" ] || die "payload is incomplete: missing $PAYLOAD/bundle/"
  [ -f "$PAYLOAD/build-info.json" ] || die "payload is incomplete: missing $PAYLOAD/build-info.json"

  local magic
  magic="$(head -c 2 "$PAYLOAD/GRUBX64.EFI" | od -An -tx1 | tr -d ' \n')"
  [ "$magic" = "4d5a" ] || die "payload GRUBX64.EFI is not a PE/EFI executable"

  PAYLOAD_PROJECT_ID="$(sed -n 's/.*"projectId": *"\([^"]*\)".*/\1/p' "$PAYLOAD/build-info.json" | head -n 1)"
  PAYLOAD_VERSION="$(sed -n 's/.*"payloadVersion": *"\([^"]*\)".*/\1/p' "$PAYLOAD/build-info.json" | head -n 1)"
  PAYLOAD_EFI_SHA="$(sed -n 's/.*"efiSha256": *"\([^"]*\)".*/\1/p' "$PAYLOAD/build-info.json" | head -n 1)"
  [ -n "$PAYLOAD_VERSION" ] || PAYLOAD_VERSION="unknown"
  [ -n "$PAYLOAD_PROJECT_ID" ] || die "payload build-info.json has no projectId"
  if [ -n "$PROJECT_ID" ] && [ "$PAYLOAD_PROJECT_ID" != "$PROJECT_ID" ]; then
    die "payload belongs to project '$PAYLOAD_PROJECT_ID', not '$PROJECT_ID'"
  fi
  [ -n "$PAYLOAD_EFI_SHA" ] || die "payload build-info.json has no efiSha256 checksum"
  local actual
  actual="$(sha256sum "$PAYLOAD/GRUBX64.EFI" | cut -d' ' -f1)"
  if [ "$actual" != "$PAYLOAD_EFI_SHA" ]; then
    die "payload GRUBX64.EFI does not match build-info.json (checksum mismatch); regenerate the cards"
  fi
  if ! compgen -G "$PAYLOAD/bundle/*/manifest.txt" >/dev/null; then
    die "payload bundle has no manifests: $PAYLOAD/bundle"
  fi
}

find_esp_device_details() {
  # Fill ESP_DISK and ESP_PARTNUM from ESP_DEV using lsblk with safe fallbacks.
  local dev="$1"
  local blk parent partnum
  if [ -e "$dev" ]; then
    dev="$(readlink -f "$dev" 2>/dev/null || printf '%s' "$dev")"
  fi
  ESP_DEV="$dev"
  blk="$(basename "$dev")"
  parent="$(lsblk -no PKNAME "$dev" 2>/dev/null | head -n 1 | tr -d ' ' || true)"
  partnum="$(lsblk -no PARTN "$dev" 2>/dev/null | head -n 1 | tr -d ' ' || true)"
  if [ -z "$partnum" ] && [ -r "/sys/class/block/$blk/partition" ]; then
    partnum="$(cat "/sys/class/block/$blk/partition" 2>/dev/null || true)"
  fi
  if [ -z "$parent" ]; then
    case "$blk" in
      nvme[0-9]*n[0-9]*p[0-9]*) parent="$(printf '%s' "$blk" | sed -E 's/p[0-9]+$//')"; partnum="${partnum:-$(printf '%s' "$blk" | sed -E 's/.*p([0-9]+)$/\1/')}" ;;
      mmcblk[0-9]*p[0-9]*) parent="$(printf '%s' "$blk" | sed -E 's/p[0-9]+$//')"; partnum="${partnum:-$(printf '%s' "$blk" | sed -E 's/.*p([0-9]+)$/\1/')}" ;;
      sd[a-z]+[0-9]*|vd[a-z]+[0-9]*|hd[a-z]+[0-9]*) parent="${blk%[0-9]*}"; partnum="${partnum:-${blk#"$parent"}}" ;;
    esac
  fi
  if [ -z "$partnum" ] && [ -n "$blk" ]; then
    partnum="$(printf '%s' "$blk" | sed -n 's/.*[^0-9]\([0-9][0-9]*\)$/\1/p')"
  fi
  if [ -z "$parent" ]; then parent="$blk"; fi
  if [ -z "$partnum" ]; then
    return 1
  fi
  ESP_DISK="/dev/$parent"
  ESP_PARTNUM="$partnum"
  return 0
}

# Resolve the ESP. Returns 1 and sets ESP_ERROR on failure (never exits).
resolve_esp() {
  local -a roots=()
  local IFS=':'
  local root
  for root in ${CAROUSEL_ESP_SEARCH_ROOTS:-/boot:/boot/efi:/efi:/boot/esp:/esp}; do
    [ -n "$root" ] && roots+=("$root")
  done
  unset IFS

  if [ -z "$ESP_MOUNT" ]; then
    local mp fstype src
    for mp in "${roots[@]}"; do
      [ -d "$mp" ] || continue
      [ -d "$mp/EFI" ] || continue
      if [ -n "${CAROUSEL_ESP_SEARCH_ROOTS:-}" ]; then
        ESP_MOUNT="$mp"
        break
      fi
      if findmnt -no TARGET --mountpoint "$mp" >/dev/null 2>&1; then
        fstype="$(findmnt -no FSTYPE --mountpoint "$mp" 2>/dev/null || true)"
        src="$(findmnt -no SOURCE --mountpoint "$mp" 2>/dev/null || true)"
        if [ "$fstype" = "vfat" ]; then
          ESP_MOUNT="$mp"
          if [ -z "$ESP_DEV" ] && [ -n "$src" ]; then ESP_DEV="$src"; fi
          break
        fi
      fi
    done
    if [ -z "$ESP_MOUNT" ] && [ -n "$ESP_DEV" ]; then
      [ -b "$ESP_DEV" ] || { ESP_ERROR="ESP device is not a block device: $ESP_DEV"; return 1; }
      MNT_TMP="$(mktemp -d /run/carousel-esp.XXXXXX 2>/dev/null || mktemp -d)"
      if ! mount -t vfat -o rw "$ESP_DEV" "$MNT_TMP"; then
        rmdir "$MNT_TMP" 2>/dev/null || true
        MNT_TMP=""
        ESP_ERROR="could not mount ESP $ESP_DEV (is the partition type vfat? root may be required)"
        return 1
      fi
      TMP_MOUNTED=1
      ESP_MOUNT="$MNT_TMP"
    fi
    if [ -z "$ESP_MOUNT" ]; then
      ESP_ERROR="could not find a mounted vfat ESP with an EFI directory at any of: ${roots[*]}"
      return 1
    fi
  else
    [ -d "$ESP_MOUNT" ] || { ESP_ERROR="ESP mountpoint does not exist: $ESP_MOUNT"; return 1; }
    if [ ! -d "$ESP_MOUNT/EFI" ]; then
      ESP_ERROR="no EFI directory found on the ESP at $ESP_MOUNT"
      return 1
    fi
  fi

  if [ -z "$ESP_DEV" ]; then
    ESP_DEV="$(findmnt -no SOURCE --mountpoint "$ESP_MOUNT" 2>/dev/null | head -n 1 | tr -d ' ' || true)"
  fi
  if [ -z "$ESP_DEV" ]; then
    ESP_ERROR="could not determine the ESP block device for $ESP_MOUNT; pass --esp-dev DEV"
    return 1
  fi
  if ! find_esp_device_details "$ESP_DEV"; then
    ESP_ERROR="could not determine the partition number for ESP device $ESP_DEV; pass a real ESP block device"
    return 1
  fi
  return 0
}

read_efi_state() {
  local out
  out="$(efibootmgr 2>/dev/null || true)"
  ORIG_ORDER="$(printf '%s\n' "$out" | sed -n 's/^BootOrder:[[:space:]]*//p' | head -n 1 | tr -d ' \r')"
  ORIG_NEXT="$(printf '%s\n' "$out" | sed -n 's/^BootNext:[[:space:]]*//p' | head -n 1 | tr -d ' \r')"
  ORIG_NEXT="$(normalize_id "$ORIG_NEXT")"
  mapfile -t OLD_IDS < <(printf '%s\n' "$out" | carousel_ids_from)
}

check_esp_space() {
  local payload_kb avail_kb need_kb
  payload_kb="$(du -sk "$PAYLOAD" 2>/dev/null | awk '{print $1}')"
  payload_kb="${payload_kb:-0}"
  avail_kb="$(df -Pk "$ESP_MOUNT" 2>/dev/null | awk 'NR==2 {print $4}')"
  avail_kb="${avail_kb:-0}"
  need_kb=$(( payload_kb * 2 + 2048 ))
  if [ "$avail_kb" -lt "$need_kb" ]; then
    die "not enough free space on the ESP at $ESP_MOUNT (need about ${need_kb} KiB, ${avail_kb} KiB available). Nothing was changed."
  fi
  PAYLOAD_KB="$payload_kb"
}

setup_esp_paths() {
  ESP_TARGET="$ESP_MOUNT/EFI/Carousel"
  ESP_STAGING="$ESP_MOUNT/EFI/Carousel.new"
  ESP_BACKUP="$ESP_MOUNT/EFI/Carousel.old"
  JOURNAL="$ESP_MOUNT/EFI/Carousel.journal"
}

# ---------------------------------------------------------------------------
# try / install
# ---------------------------------------------------------------------------

print_efi_summary() {
  local out
  out="$(efibootmgr 2>/dev/null || true)"
  printf '%s\n' "$out" | sed -n '/^BootCurrent:/p;/^BootNext:/p;/^BootOrder:/p;/GRUB Carousel/p' | sed 's/^/[boot-entry]   /' || true
}

do_install_common() {
  local action="$1"
  require_root
  resolve_project_payload
  if ! resolve_esp; then die "$ESP_ERROR"; fi
  setup_esp_paths
  recover_journal
  preflight_secure_boot
  read_efi_state
  check_esp_space

  if [ "$action" = "try" ]; then
    if [ -n "$ORIG_NEXT" ] && ! id_in_list "$ORIG_NEXT" "${OLD_IDS[@]}"; then
      die "BootNext is already armed to Boot$ORIG_NEXT, another boot entry. Nothing was changed. Boot that entry first, or clear it (sudo efibootmgr -N), then run try again."
    fi
  fi

  # Fresh transaction variables.
  TXN_ACTION="$action"
  NEW_ID=""
  HAD_OLD=0
  PLACED_NEW=0
  SIGNED_NEW=0
  BOOTNEXT_TOUCHED=0
  DELETED_OLD_IDS=()
  if [ -e "$ESP_TARGET" ]; then HAD_OLD=1; fi
  rm -rf "$ESP_STAGING" "$ESP_BACKUP" 2>/dev/null || true

  journal_write
  TXN_ACTIVE=1

  log "staging payload to $ESP_STAGING (project $PAYLOAD_PROJECT_ID, payload $PAYLOAD_VERSION)"
  mkdir -p "$ESP_STAGING" || die "could not create staging directory $ESP_STAGING"
  cp -R "$PAYLOAD/." "$ESP_STAGING/" || die "could not copy payload into staging"
  sync
  if [ "$HAD_OLD" -eq 1 ]; then
    mv "$ESP_TARGET" "$ESP_BACKUP" || die "could not move previous payload aside"
  fi
  mv "$ESP_STAGING" "$ESP_TARGET" || die "could not move new payload into place"
  PLACED_NEW=1
  sync

  # Sign at the final path so sbctl records the installed location.
  if signing_available; then
    if sign_grub "$ESP_TARGET/GRUBX64.EFI"; then
      SIGNED_NEW=1
    elif secure_boot_enabled; then
      die "Secure Boot is enabled and signing GRUBX64.EFI failed; previous state will be restored"
    else
      warn "could not sign GRUBX64.EFI; continuing because Secure Boot is disabled"
    fi
  elif secure_boot_enabled; then
    die "Secure Boot is enabled and signing GRUBX64.EFI is unavailable; previous state will be restored"
  else
    log "no Secure Boot signing keys found; leaving GRUBX64.EFI unsigned (Secure Boot is disabled)"
  fi

  journal_write

  log "creating UEFI boot entry '$LABEL' on $ESP_DISK partition $ESP_PARTNUM (loader $LOADER)"
  if ! efibootmgr -q -c -d "$ESP_DISK" -p "$ESP_PARTNUM" -L "$LABEL" -l "$LOADER"; then
    die "efibootmgr failed to create the '$LABEL' boot entry"
  fi
  local -a after_create=()
  local id
  mapfile -t after_create < <(carousel_entry_ids)
  for id in "${after_create[@]}"; do
    if ! id_in_list "$id" "${OLD_IDS[@]}"; then
      NEW_ID="$id"
      break
    fi
  done
  if [ -z "$NEW_ID" ]; then
    die "could not find the newly created '$LABEL' boot entry (found: ${after_create[*]:-none})"
  fi
  journal_write

  # Build the final order: all non-Carousel entries in their existing relative
  # order, with the new entry appended (try) or prepended (install).
  local -A drop=()
  for id in "${OLD_IDS[@]}"; do drop["$id"]=1; done
  drop["$NEW_ID"]=1
  local others="" token
  local IFS=','
  for token in $ORIG_ORDER; do
    token="$(normalize_id "$(printf '%s' "$token" | tr -d '[:space:]')")"
    [ -n "$token" ] || continue
    if [ -n "${drop[$token]:-}" ]; then continue; fi
    others="${others:+$others,}$token"
  done
  unset IFS

  local final_order
  if [ "$action" = "try" ]; then
    final_order="${others:+$others,}$NEW_ID"
  else
    final_order="$NEW_ID${others:+,$others}"
  fi
  journal_write
  if [ "$action" = "try" ]; then
    log "setting BootOrder with '$LABEL' at the END (normal default unchanged): $final_order"
  else
    log "setting BootOrder with '$LABEL' FIRST (default boot entry): $final_order"
  fi
  if ! efibootmgr -q -o "$final_order"; then
    die "failed to set BootOrder to: $final_order"
  fi

  if [ "$action" = "try" ]; then
    BOOTNEXT_TOUCHED=1
    journal_write
    if ! efibootmgr -q -n "$NEW_ID"; then
      die "failed to set BootNext to Boot$NEW_ID"
    fi
  elif [ -n "$ORIG_NEXT" ] && id_in_list "$ORIG_NEXT" "${OLD_IDS[@]}"; then
    # A one-time boot pointed at the old Carousel entry: retarget it to the
    # refreshed entry so BootNext never references a deleted entry.
    BOOTNEXT_TOUCHED=1
    journal_write
    if ! efibootmgr -q -n "$NEW_ID"; then
      die "failed to update BootNext from Boot$ORIG_NEXT to Boot$NEW_ID"
    fi
  fi

  # Remove stale Carousel entries only after the new state is in place.
  for id in "${OLD_IDS[@]}"; do
    if [ "$id" = "$NEW_ID" ]; then continue; fi
    if ! efibootmgr -q -b "$id" -B; then
      die "failed to delete stale boot entry Boot$id"
    fi
    DELETED_OLD_IDS+=("$id")
  done

  sync
  rm -f "$JOURNAL" 2>/dev/null || true
  COMMITTED=1
  TXN_ACTIVE=0
  rm -rf "$ESP_BACKUP" 2>/dev/null || true
  sync

  echo
  log "installed payload at $ESP_TARGET (project $PAYLOAD_PROJECT_ID, payload $PAYLOAD_VERSION)"
  if [ "$SIGNED_NEW" -eq 1 ]; then
    log "signed $ESP_TARGET/GRUBX64.EFI for Secure Boot"
  elif secure_boot_enabled; then
    log "Secure Boot is enabled and the payload is signed"
  else
    log "payload left unsigned because Secure Boot is disabled and no comparable signing key was available"
  fi
  log "created UEFI boot entry Boot$NEW_ID '$LABEL' ($LOADER)"
  if [ "$action" = "try" ]; then
    log "BootNext is set to Boot$NEW_ID: only the NEXT reboot starts GRUB Carousel once."
    log "Your previous default boot entry is unchanged. The payload and non-default entry stay until uninstall."
  else
    log "BootOrder puts '$LABEL' first: it is now the default boot entry."
    log "All other boot entries were preserved in their previous relative order; existing bootloader files are untouched."
  fi
  print_efi_summary
  echo
  log "Neither this command nor the installer reboots your computer automatically."
  log "When you are ready, reboot with:"
  echo "systemctl reboot"
}

# ---------------------------------------------------------------------------
# uninstall
# ---------------------------------------------------------------------------

do_uninstall() {
  require_root
  if ! resolve_esp; then die "$ESP_ERROR"; fi
  setup_esp_paths
  recover_journal
  read_efi_state

  TXN_ACTION="uninstall"
  NEW_ID=""
  HAD_OLD=0
  PLACED_NEW=0
  SIGNED_NEW=0
  BOOTNEXT_TOUCHED=0
  DELETED_OLD_IDS=()
  DELETED_ENTRY_IDS=()
  if [ -e "$ESP_TARGET" ]; then HAD_OLD=1; fi
  rm -rf "$ESP_STAGING" "$ESP_BACKUP" 2>/dev/null || true

  journal_write
  TXN_ACTIVE=1

  if [ "$HAD_OLD" -eq 1 ]; then
    mv "$ESP_TARGET" "$ESP_BACKUP" || die "could not move $ESP_TARGET aside for removal"
  fi
  if command -v sbctl >/dev/null 2>&1; then
    sbctl remove-file "$ESP_TARGET/GRUBX64.EFI" >/dev/null 2>&1 || true
  fi

  if [ -n "$ORIG_NEXT" ] && id_in_list "$ORIG_NEXT" "${OLD_IDS[@]}"; then
    BOOTNEXT_TOUCHED=1
    journal_write
    if efibootmgr -q -N; then
      log "cleared BootNext (it pointed to Carousel entry Boot$ORIG_NEXT)"
    else
      warn "could not clear BootNext"
    fi
  fi

  local id
  for id in "${OLD_IDS[@]}"; do
    if ! efibootmgr -q -b "$id" -B; then
      die "failed to delete boot entry Boot$id"
    fi
    DELETED_ENTRY_IDS+=("$id")
    log "removed UEFI boot entry Boot$id '$LABEL'"
  done

  # Verify no Carousel-labelled entries remain (do not touch unrelated ones).
  local -a remaining=()
  mapfile -t remaining < <(carousel_entry_ids)
  if [ "${#remaining[@]}" -gt 0 ]; then
    die "Carousel boot entries still remain (${remaining[*]}); files were restored"
  fi

  sync
  rm -f "$JOURNAL" 2>/dev/null || true
  COMMITTED=1
  TXN_ACTIVE=0
  rm -rf "$ESP_BACKUP" 2>/dev/null || true
  sync

  echo
  if [ "$HAD_OLD" -eq 1 ]; then
    log "removed $ESP_TARGET from the ESP"
  else
    log "payload directory already absent: $ESP_TARGET"
  fi
  if [ "${#OLD_IDS[@]}" -eq 0 ]; then
    log "no '$LABEL' UEFI boot entries were present"
  else
    log "removed ${#OLD_IDS[@]} '$LABEL' UEFI boot entry/entries: ${OLD_IDS[*]}"
  fi
  log "unrelated boot entries and their relative BootOrder were preserved"
  print_efi_summary
  log "uninstall complete"
}

# ---------------------------------------------------------------------------
# status
# ---------------------------------------------------------------------------

do_status() {
  setup_esp_paths
  if secure_boot_enabled; then
    log "Secure Boot: enabled"
  else
    log "Secure Boot: disabled or not exposed by firmware"
  fi
  if signing_available; then
    log "Secure Boot signing: available (keys in $SBCTL_KEY_DIR)"
  else
    log "Secure Boot signing: unavailable (need sbctl/sbsign and keys in $SBCTL_KEY_DIR)"
  fi

  if resolve_esp; then
    setup_esp_paths
    log "ESP: $ESP_MOUNT (device $ESP_DEV, disk $ESP_DISK, partition $ESP_PARTNUM)"
    if [ -f "$JOURNAL" ]; then
      log "transaction journal: PRESENT at $JOURNAL (an interrupted run; next try/install/uninstall will recover it)"
    fi
    if [ -f "$ESP_TARGET/GRUBX64.EFI" ]; then
      local info="" ver="unknown" proj="unknown"
      if [ -f "$ESP_TARGET/build-info.json" ]; then
        ver="$(sed -n 's/.*"payloadVersion": *"\([^"]*\)".*/\1/p' "$ESP_TARGET/build-info.json" | head -n 1)"
        proj="$(sed -n 's/.*"projectId": *"\([^"]*\)".*/\1/p' "$ESP_TARGET/build-info.json" | head -n 1)"
      fi
      info="$(stat -c%s "$ESP_TARGET/GRUBX64.EFI" 2>/dev/null || echo '?')"
      log "payload: present at $ESP_TARGET/GRUBX64.EFI ($info bytes, payload ${ver:-unknown}, project ${proj:-unknown})"
    else
      log "payload: NOT present at $ESP_TARGET"
    fi
  else
    log "ESP: not found ($ESP_ERROR)"
  fi

  local out
  out="$(efibootmgr 2>/dev/null || true)"
  if [ -z "$out" ]; then
    log "UEFI boot entries: unavailable (efibootmgr failed or firmware is not UEFI)"
    return 0
  fi
  local -a ids=()
  mapfile -t ids < <(printf '%s\n' "$out" | carousel_ids_from)
  local order first next
  order="$(printf '%s\n' "$out" | sed -n 's/^BootOrder:[[:space:]]*//p' | head -n 1 | tr -d ' \r')"
  next="$(normalize_id "$(printf '%s\n' "$out" | sed -n 's/^BootNext:[[:space:]]*//p' | head -n 1 | tr -d ' \r')")"
  first="${order%%,*}"
  first="$(normalize_id "$(printf '%s' "$first" | tr -d '[:space:]')")"
  if [ "${#ids[@]}" -eq 0 ]; then
    log "UEFI entry '$LABEL': not present"
  else
    log "UEFI entry '$LABEL': Boot${ids[0]}${ids[1]:+, Boot${ids[1]}}"
    if id_in_list "$first" "${ids[@]}"; then
      log "BootOrder: '$LABEL' is FIRST (default boot entry)"
    else
      log "BootOrder: '$LABEL' is present but not the default"
    fi
  fi
  if [ -n "$next" ]; then
    if id_in_list "$next" "${ids[@]}"; then
      log "BootNext: Boot$next ('$LABEL' will start once on the next boot)"
    else
      log "BootNext: Boot$next (another boot entry)"
    fi
  else
    log "BootNext: not set"
  fi
  printf '%s\n' "$out" | sed -n '/^BootCurrent:/p;/^BootOrder:/p' | sed 's/^/[boot-entry]   /' || true
}

# ---------------------------------------------------------------------------
# Argument parsing / dispatch
# ---------------------------------------------------------------------------

case "$ACTION" in
  -h|--help|help|"")
    usage
    if [ "$ACTION" = "-h" ] || [ "$ACTION" = "--help" ] || [ "$ACTION" = "help" ]; then exit 0; fi
    exit 2
    ;;
esac

while [ $# -gt 0 ]; do
  case "$1" in
    --payload)
      [ $# -ge 2 ] || die "--payload requires a value"
      PAYLOAD_ARG="$2"
      shift 2
      ;;
    --project)
      [ $# -ge 2 ] || die "--project requires a value"
      PROJECT_ID="$2"
      shift 2
      ;;
    --esp-mount)
      [ $# -ge 2 ] || die "--esp-mount requires a value"
      ESP_MOUNT="$2"
      shift 2
      ;;
    --esp-dev)
      [ $# -ge 2 ] || die "--esp-dev requires a value"
      ESP_DEV="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --*)
      die "unknown option: $1 (try --help)"
      ;;
    *)
      if { [ "$ACTION" = "try" ] || [ "$ACTION" = "install" ]; } && [ -z "$PROJECT_ID" ] && [ -z "$PAYLOAD_ARG" ]; then
        PROJECT_ID="$1"
        shift
      else
        die "unexpected argument: $1 (try --help)"
      fi
      ;;
  esac
done

case "$ACTION" in
  try) do_install_common "try" ;;
  install) do_install_common "install" ;;
  uninstall) do_uninstall ;;
  status) do_status ;;
  *) die "unknown action '$ACTION' (try --help)" ;;
esac
