#!/bin/bash
# Stop y SubagentStop: no deja cerrar con scripts/check.sh en rojo en los worktrees que ha
# tocado esta sesión (o este subagente).
#   - Sin cambios anotados, o con contenido ya aprobado: sale al momento.
#   - En rojo: código 2 y las últimas líneas del error para que Claude lo arregle.
#   - Tras 3 bloqueos seguidos se rinde y avisa al usuario: nunca entra en bucle.
set -uo pipefail
MAX=3
command -v jq >/dev/null || { echo "on-stop: falta jq; no se ha comprobado nada" >&2; exit 1; }
IFS=$'\t' read -r sesion agente activo < <(jq -r '[.session_id // "", .agent_id // "main", (.stop_hook_active // false | tostring)] | @tsv')
estado=${CLAUDE_CHECK_ESTADO:-$(cd "$CLAUDE_PROJECT_DIR" && cd "$(git rev-parse --git-common-dir)" && pwd)/claude-check}
yo="$estado/$sesion.$agente"
[ -s "$yo.lista" ] || exit 0
[ "$activo" = "true" ] || rm -f "$yo.bloqueos"   # turno nuevo: cuenta nueva

hijo=""
matar() { local h; for h in $(pgrep -P "$1" 2>/dev/null); do matar "$h"; done; kill "$1" 2>/dev/null; }
trap '[ -n "$hijo" ] && matar "$hijo"; exit 1' TERM INT HUP

avisos=""; fallos=""
while IFS= read -r top; do
  [ -x "$top/scripts/check.sh" ] || continue   # worktree ya borrado
  if ! h=$("$top/scripts/check.sh" --huella 2>&1); then avisos+="$top sin comprobar: $h. "; continue; fi
  wt="$estado/$(printf '%s' "$top" | shasum | cut -c1-12)"
  [ "$h" = "$(cat "$wt.ok" 2>/dev/null)" ] && continue
  if [ "$h" = "$(cat "$yo.rendido" 2>/dev/null)" ]; then avisos+="check sigue en ROJO en $top. "; continue; fi
  if [ "$h" != "$(cat "$wt.rojo" 2>/dev/null)" ]; then
    "$top/scripts/check.sh" > "$wt.log" 2>&1 < /dev/null & hijo=$!
    wait "$hijo"; rc=$?; hijo=""
    case $rc in
      0) printf '%s' "$h" > "$wt.ok"; rm -f "$wt.rojo"; continue ;;
      3) avisos+="$top sin comprobar: $(tail -1 "$wt.log"). "; continue ;;
      *) printf '%s' "$h" > "$wt.rojo" ;;
    esac
  fi
  fallos+="── $top/scripts/check.sh"$'\n'"$(tail -60 "$wt.log")"$'\n'
  rojo=$h
done < "$yo.lista"

if [ -n "$fallos" ]; then
  n=$(($(cat "$yo.bloqueos" 2>/dev/null || echo 0) + 1))
  if [ "$n" -le "$MAX" ]; then
    echo "$n" > "$yo.bloqueos"
    printf 'El check está en rojo (bloqueo %s de %s). Arregla la causa; si no puedes, dilo claramente.\n%s' "$n" "$MAX" "$fallos" >&2
    exit 2
  fi
  printf '%s' "$rojo" > "$yo.rendido"; rm -f "$yo.bloqueos"
  avisos+="El check sigue en ROJO tras $MAX intentos: el trabajo NO está verificado. "
else
  rm -f "$yo.bloqueos"
fi
[ -z "$avisos" ] || jq -n --arg m "⚠️ $avisos" '{systemMessage: $m}'
exit 0
