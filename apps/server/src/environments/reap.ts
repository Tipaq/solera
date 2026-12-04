/**
 * Le script qui tue, dans un conteneur ou un pod, le processus d'un lancement et tout
 * son groupe : un shell interactif ignore SIGTERM, une action `pnpm dev` a des enfants
 * qui tiennent un port, et couper le flux de l'`exec` ne tue rien. HUP et TERM d'abord,
 * KILL si le groupe ou le processus vit encore après `killAfterS`.
 *
 * Il prend en arguments le fichier où le lanceur a écrit son pid, et la commande lancée :
 * le pid est vérifié contre elle, il a pu être repris. Le fichier est attendu un instant,
 * le lanceur venant peut-être de partir. Un seul script pour Docker et Kubernetes, qui
 * en avaient chacun une copie, différente.
 */
export function reapScript(killAfterS: number): string {
  return (
    'f="$0"; c="$1"; i=0; while [ ! -f "$f" ] && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done; ' +
    '[ -f "$f" ] || exit 0; p=$(cat "$f"); rm -f "$f"; ' +
    '[ -r "/proc/$p/cmdline" ] && tr "\\000" " " <"/proc/$p/cmdline" | grep -qF -- "$c" || exit 0; ' +
    'kill -HUP "-$p" 2>/dev/null; kill -TERM "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; ' +
    `i=0; while [ $i -lt ${killAfterS * 10} ] && { kill -0 "-$p" 2>/dev/null || kill -0 "$p" 2>/dev/null; }; do sleep 0.1; i=$((i+1)); done; ` +
    'kill -KILL "-$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null; exit 0'
  )
}
