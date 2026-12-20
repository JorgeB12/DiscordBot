#!/usr/bin/env bash
# Deploy automático de Bemol. Lo lanza bemol-deploy.timer en la VM.
#
# Si hay un commit nuevo en main: lo compila y pasa los tests en una carpeta
# aparte y, solo si todo va bien, reemplaza la versión en marcha y reinicia.
# Si el bot no arranca, vuelve a la versión anterior. Nunca toca .env,
# cookies.txt ni data/, que solo viven en la VM.
set -uo pipefail

REPO_URL="${REPO_URL:-https://github.com/JorgeB12/DiscordBot.git}"
BRANCH="${BRANCH:-main}"
APP_DIR="${APP_DIR:-$HOME/bemol}"
WORK_DIR="${WORK_DIR:-$HOME/bemol-deploy}"
SERVICE="bemol"
MAX_ATTEMPTS=3

BUILD="$WORK_DIR/repo"
BACKUP="$WORK_DIR/backup"
export GIT_TERMINAL_PROMPT=0

log() { echo "[deploy] $*"; }

# Compila y prueba sin credenciales: los tests no necesitan el token real.
build() {
  if [[ ! -d "$BUILD/.git" ]]; then
    rm -rf "$BUILD"
    git clone -q --branch "$BRANCH" "$REPO_URL" "$BUILD" || return 1
  fi
  cd "$BUILD" &&
    git fetch -q origin "$BRANCH" &&
    git reset -q --hard "$1" &&
    rm -rf dist &&
    npm ci --ignore-scripts --no-audit --no-fund --loglevel=error &&
    npm run -s build &&
    DISCORD_TOKEN=test DISCORD_CLIENT_ID=1 BEMOL_DB_PATH=:memory: npm test
}

backup() {
  rm -rf "$BACKUP" && mkdir -p "$BACKUP" "$WORK_DIR/db" &&
    rsync -a --exclude=/.env --exclude=/cookies.txt --exclude=/data --exclude=/.bemol.lock "$APP_DIR/" "$BACKUP/" || return 1
  if [[ -f "$APP_DIR/data/bemol.db" ]]; then
    DB_SRC="$APP_DIR/data/bemol.db" DB_DST="$WORK_DIR/db/bemol-$(date +%Y%m%d-%H%M%S).db" \
      node --no-warnings -e 'const { DatabaseSync } = require("node:sqlite");
        const db = new DatabaseSync(process.env.DB_SRC);
        db.exec("PRAGMA busy_timeout = 5000");
        db.prepare("VACUUM INTO ?").run(process.env.DB_DST);
        db.close();' || return 1
    ls -1t "$WORK_DIR"/db/*.db | tail -n +6 | xargs -r rm -f
  fi
}

install_new() {
  rsync -a --delete "$BUILD/src/" "$APP_DIR/src/" &&
    rsync -a --delete "$BUILD/dist/" "$APP_DIR/dist/" &&
    rsync -a "$BUILD/assets/" "$APP_DIR/assets/" &&
    rsync -a "$BUILD/deploy/" "$APP_DIR/deploy/" &&
    rsync -a "$BUILD"/{package.json,package-lock.json,tsconfig.json,README.md,PRIVACY.md,TERMS.md,.env.example} "$APP_DIR/" &&
    cd "$APP_DIR" &&
    npm install --omit=dev --no-audit --no-fund --loglevel=error
}

# Reinicia y espera a que el bot diga "Bemol listo" en este arranque.
restart_ok() {
  sudo -n systemctl restart "$SERVICE" || return 1
  local id
  id="$(systemctl show "$SERVICE" -p InvocationID --value)"
  for _ in $(seq 1 30); do
    sleep 2
    if journalctl -q "_SYSTEMD_INVOCATION_ID=$id" --no-pager | grep -q "Bemol listo"; then
      sleep 8 # que no se caiga justo después de conectarse
      [[ "$(systemctl show "$SERVICE" -p InvocationID --value)" == "$id" ]] && systemctl -q is-active "$SERVICE"
      return
    fi
  done
  return 1
}

rollback() {
  log "ERROR: vuelvo a la versión anterior"
  rsync -a --delete --exclude=/.env --exclude=/cookies.txt --exclude=/data --exclude=/.bemol.lock "$BACKUP/" "$APP_DIR/"
  if restart_ok; then log "la versión anterior está en marcha"; else log "ERROR: la versión anterior tampoco arranca"; fi
}

main() {
  mkdir -p "$WORK_DIR"
  exec 9>"$WORK_DIR/lock"
  flock -n 9 || exit 0

  local sha deployed failed attempts
  sha="$(git ls-remote "$REPO_URL" "refs/heads/$BRANCH" | cut -f1)"
  [[ -n "$sha" ]] || { log "no pude consultar GitHub; reintento luego"; exit 0; }
  deployed="$(cat "$WORK_DIR/deployed" 2>/dev/null)"
  [[ "$sha" != "$deployed" ]] || exit 0

  # Un commit que falla se reintenta unas pocas veces; luego se espera al siguiente.
  read -r failed attempts < <(cat "$WORK_DIR/failed" 2>/dev/null; echo) || true
  [[ "${failed:-}" == "$sha" ]] || attempts=0
  (( ${attempts:-0} < MAX_ATTEMPTS )) || exit 0
  echo "$sha $(( ${attempts:-0} + 1 ))" > "$WORK_DIR/failed"

  log "commit nuevo ${sha:0:7}: compilo y pruebo"
  build "$sha" > "$WORK_DIR/build.log" 2>&1 || {
    log "ERROR: no compila o fallan los tests; Bemol sigue con la versión anterior"
    tail -n 40 "$WORK_DIR/build.log"
    exit 1
  }
  backup || { log "ERROR: no pude hacer el respaldo; no cambio nada"; exit 1; }

  if install_new && restart_ok; then
    echo "$sha" > "$WORK_DIR/deployed"
    rm -f "$WORK_DIR/failed"
    log "listo: ${sha:0:7} en marcha"
  else
    # Ya sabemos que esta versión no arranca: no la reintentamos (cortaría la música).
    echo "$sha $MAX_ATTEMPTS" > "$WORK_DIR/failed"
    rollback
    exit 1
  fi
}

main "$@"
exit
