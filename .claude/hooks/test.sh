#!/bin/bash
# Pruebas de los hooks con repos de usar y tirar y un check.sh falso. Uso: .claude/hooks/test.sh
set -uo pipefail
H=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/hooks-test.XXXXXX"); trap 'rm -rf "$T"' EXIT
export CLAUDE_CHECK_ESTADO="$T/estado" CLAUDE_PROJECT_DIR="$T/a"
mal=0; ok() { if [ "$2" = "$3" ]; then echo "✓ $1"; else echo "✗ $1: esperaba «$3», salió «$2»"; mal=1; fi; }
repo() {
  mkdir -p "$T/$1/scripts" "$T/$1/src"; git -C "$T/$1" init -q
  git -C "$T/$1" remote add origin "${2:-https://github.com/2santos93/dentalix-api.git}" 2>/dev/null
  cat > "$T/$1/scripts/check.sh" <<'C'
#!/bin/bash
cd "$(dirname "$0")/.." || exit 3
[ "${1:-}" = --huella ] && { cat src/* | shasum | cut -c1-40; exit 0; }
echo x >> ../ejecuciones; sleep "$(cat ../dormir 2>/dev/null || echo 0)"
[ -f ../sin-deps ] && { echo "falta node_modules"; exit 3; }
grep -q MAL src/* && { echo "error: MAL"; exit 1; }; echo verde
C
  chmod +x "$T/$1/scripts/check.sh"; echo bien > "$T/$1/src/a.ts"
}
editar() { jq -n --arg f "$1" --arg a "${2:-}" '{session_id:"s1",tool_input:{file_path:$f}} + (if $a=="" then {} else {agent_id:$a} end)' | "$H/mark-edited.sh"; }
parar() { jq -n --argjson v "${1:-false}" --arg a "${2:-}" '{session_id:"s1",stop_hook_active:$v} + (if $a=="" then {} else {agent_id:$a} end)' | "$H/on-stop.sh" > "$T/out" 2> "$T/err"; echo $?; }
veces() { wc -l < "$T/ejecuciones" 2>/dev/null | tr -d ' ' || echo 0; }
: > "$T/ejecuciones"
repo a; repo ajeno; echo MAL > "$T/ajeno/src/a.ts"

ok "sin cambios: no comprueba" "$(parar)/$(veces)" "0/0"
editar "$T/a/README.md"; ok "solo documentación: no comprueba" "$(parar)/$(veces)" "0/0"
editar "$T/a/src/a.ts"; ok "verde: deja cerrar" "$(parar)/$(veces)" "0/1"
ok "mismo contenido: no repite" "$(parar)/$(veces)" "0/1"
ok "worktree ajeno en rojo: no bloquea" "$(grep -c ajeno "$T/estado/s1.main.lista")" "0"
echo MAL > "$T/a/src/a.ts"
ok "rojo: bloquea" "$(parar)/$(veces)" "2/2"
ok "el error llega a Claude" "$(grep -c 'error: MAL' "$T/err")" "1"
ok "2.º bloqueo sin repetir el check" "$(parar true)/$(veces)" "2/2"
ok "3.er bloqueo" "$(parar true)" "2"
ok "4.º intento: se rinde" "$(parar true)" "0"
ok "y avisa con JSON válido" "$(jq -r .systemMessage "$T/out" | grep -c 'NO está verificado')" "1"
ok "turno nuevo sin tocar nada: avisa, no bloquea" "$(parar)/$(jq -r .systemMessage "$T/out" | grep -c ROJO)" "0/1"
echo "MAL otra vez" > "$T/a/src/a.ts"; ok "cambio nuevo en rojo: vuelve a bloquear" "$(parar)" "2"
echo arreglado > "$T/a/src/a.ts"; ok "arreglado: deja cerrar" "$(parar true)" "0"
editar "$T/ajeno/src/a.ts" ag1; ok "subagente en rojo: bloquea al subagente" "$(parar false ag1)" "2"
ok "y no a la sesión principal" "$(parar)" "0"
touch "$T/sin-deps"; echo otro > "$T/a/src/a.ts"
ok "sin dependencias: avisa, no bloquea" "$(parar)/$(jq -r .systemMessage "$T/out" | grep -c 'sin comprobar')" "0/1"; rm "$T/sin-deps"
repo extrano https://github.com/otro/dentalix-api.git; antes=$(veces); editar "$T/extrano/src/a.ts" ag2
ok "repo de terceros: no ejecuta su check.sh" "$(parar false ag2)/$(veces)" "0/$antes"
rm -rf "$T/a/scripts"; ok "worktree sin check: no bloquea" "$(parar)" "0"
repo a; echo lento > "$T/a/src/a.ts"; echo 61 > "$T/dormir"
jq -n '{session_id:"s1"}' | "$H/on-stop.sh" >/dev/null 2>&1 & p=$!
sleep 1; pkill -TERM -P $$ -f "$H/on-stop.sh"; wait $p 2>/dev/null; sleep 0.3
ok "al cortarlo no deja procesos" "$(pgrep -f 'sleep 61' | wc -l | tr -d ' ')" "0"
[ $mal = 0 ] && echo "hooks: verde" || echo "hooks: ROJO"; exit $mal
