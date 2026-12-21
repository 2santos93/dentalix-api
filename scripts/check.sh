#!/bin/bash
# Comprobación rápida y SIN efectos de lo que cambia esta rama respecto a origin/main:
# tipos, lint, guardas de arquitectura y tests relacionados, en paralelo.
# No sustituye a la CI: integración, e2e y la suite completa se ejecutan allí.
#
#   scripts/check.sh           comprueba
#   scripts/check.sh --huella  imprime la huella del contenido (la usa .claude/hooks/on-stop.sh)
#
# Sale con 0 (verde), 1 (algún fallo) o 3 (no se puede comprobar: faltan dependencias o base).
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 3

BASE=$(git merge-base HEAD origin/main 2>/dev/null) || { echo "check: no encuentro origin/main (git fetch origin)"; exit 3; }

huella() {
  local idx; idx=$(mktemp "${TMPDIR:-/tmp}/check-idx.XXXXXX") || return 1
  cp "$(git rev-parse --git-path index)" "$idx" && GIT_INDEX_FILE=$idx git add -A . && printf '%s-%s\n' "$BASE" "$(GIT_INDEX_FILE=$idx git write-tree)"
  local rc=$?; rm -f "$idx"; return $rc
}
if [ "${1:-}" = "--huella" ]; then huella; exit $?; fi

[ -x node_modules/.bin/tsc ] || { echo "check: falta node_modules (npm ci)"; exit 3; }

TMP=$(mktemp -d "${TMPDIR:-/tmp}/check.XXXXXX") || exit 3
PIDS=()
matar() { local p h; for p in "$@"; do for h in $(pgrep -P "$p" 2>/dev/null); do matar "$h"; done; kill "$p" 2>/dev/null; done; }
fin() { local rc=$?; [ ${#PIDS[@]} -gt 0 ] && matar "${PIDS[@]}"; rm -rf "$TMP"; exit $rc; }
trap fin EXIT; trap 'exit 130' INT TERM HUP

# Ficheros añadidos o modificados que siguen existiendo (los borrados los cubre tsc).
{ git diff --name-only --diff-filter=d "$BASE" --; git ls-files --others --exclude-standard; } | sort -u > "$TMP/cambiados"
grep -E '^(src|test)/.*\.ts$' "$TMP/cambiados" | tr '\n' '\0' > "$TMP/lint"
grep -E '^(src|test/(migrations|invariants))/.*\.ts$' "$TMP/cambiados" | tr '\n' '\0' > "$TMP/relacionados"

lanzar() { local n=$1; shift; NOMBRES+=("$n"); ( "$@" ) > "$TMP/$n.log" 2>&1 & PIDS+=($!); }
tipos() { npx --no-install tsc --noEmit --incremental --tsBuildInfoFile "$(git rev-parse --absolute-git-dir)/check.tsbuildinfo"; }
lint() { [ -s "$TMP/lint" ] || return 0; xargs -0 node --max-old-space-size=6144 node_modules/eslint/bin/eslint.js --no-warn-ignored < "$TMP/lint"; }
guardas() { npx --no-install jest --silent --maxWorkers=2 src/architecture test/migrations/lint-migrations test/invariants/nest-app-listen; }
tests() { [ -s "$TMP/relacionados" ] || return 0; xargs -0 npx --no-install jest --silent --maxWorkers=4 --passWithNoTests --findRelatedTests < "$TMP/relacionados"; }

NOMBRES=()
INICIO=$SECONDS
lanzar tipos tipos; lanzar lint lint; lanzar guardas guardas; lanzar tests tests

rc=0
for i in "${!PIDS[@]}"; do
  n=${NOMBRES[$i]}
  if wait "${PIDS[$i]}"; then echo "✓ $n"; else
    rc=1; echo "✗ $n"
    { grep -E 'error|Error|●|✕|FAIL|Tests:|expect' "$TMP/$n.log" | head -25; echo '  …'; tail -15 "$TMP/$n.log"; } | cut -c1-400
  fi
done
PIDS=()
echo "check: $([ $rc = 0 ] && echo verde || echo ROJO) en $((SECONDS - INICIO)) s"
exit "$rc"
