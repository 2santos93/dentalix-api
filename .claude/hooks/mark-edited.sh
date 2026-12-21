#!/bin/bash
# PostToolUse (Edit|Write|NotebookEdit): anota qué worktree ha tocado ESTA sesión o subagente,
# para que on-stop.sh compruebe solo eso y nunca bloquee por el trabajo de otra sesión.
# Límite conocido: los cambios hechos con comandos de Bash no pasan por aquí; ahí responde la CI.
set -uo pipefail
command -v jq >/dev/null || { echo "mark-edited: falta jq" >&2; exit 1; }
IFS=$'\t' read -r sesion agente fichero < <(jq -r '[.session_id // "", .agent_id // "main", .tool_input.file_path // .tool_input.notebook_path // ""] | @tsv')
[ -n "$sesion" ] && [ -n "$fichero" ] || exit 0
case "$fichero" in *.md | */.planning/* | */.claude/*) exit 0 ;; esac
dir=$(dirname "$fichero"); [ -d "$dir" ] || exit 0
top=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || exit 0
[ -x "$top/scripts/check.sh" ] || exit 0
# on-stop.sh ejecutará ese check.sh sin pedir permiso: solo vale el de los repos de Dentalix.
[[ "$(git -C "$top" remote get-url origin 2>/dev/null)" =~ ^(https://github\.com/|git@github[^:/]*:)2santos93/dentalix-(api|web)(\.git)?$ ]] || exit 0
estado=${CLAUDE_CHECK_ESTADO:-$(cd "$CLAUDE_PROJECT_DIR" && cd "$(git rev-parse --git-common-dir)" && pwd)/claude-check}
mkdir -p "$estado" || exit 1
lista="$estado/$sesion.$agente.lista"
grep -qxF "$top" "$lista" 2>/dev/null || printf '%s\n' "$top" >> "$lista"
