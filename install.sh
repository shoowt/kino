#!/bin/sh
# Instala ou atualiza o KINO no Linux e no macOS:
#   curl -fsSL https://raw.githubusercontent.com/shoowt/kino/main/install.sh | sh
# A pasta padrão é ~/kino; para trocar, defina KINO_DIR.
main() {
  repo=https://github.com/shoowt/kino
  dir=${KINO_DIR:-$HOME/kino}

  fail() {
    echo "✖ $1" >&2
    exit 1
  }

  if [ -e "$dir" ] && [ ! -f "$dir/scripts/launch.mjs" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
    fail "A pasta $dir já existe e não é do KINO. Escolha outra com KINO_DIR."
  fi

  if [ -d "$dir/.git" ]; then
    command -v git >/dev/null 2>&1 || fail "Instale o git para atualizar o KINO."
    echo "Atualizando o KINO em $dir…"
    git -C "$dir" pull --quiet --ff-only || fail "Não foi possível atualizar. Há alterações suas em $dir?"
  elif [ ! -e "$dir" ] && command -v git >/dev/null 2>&1; then
    echo "Baixando o KINO em $dir…"
    git clone --quiet --depth 1 "$repo.git" "$dir" || fail "Não foi possível baixar o KINO. Verifique a internet."
  else
    echo "Baixando o KINO em $dir…"
    mkdir -p "$dir" || fail "Sem permissão para criar $dir."
    pack=$(mktemp) || exit 1
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL -o "$pack" "$repo/archive/refs/heads/main.tar.gz"
    else
      wget -q -O "$pack" "$repo/archive/refs/heads/main.tar.gz"
    fi || { rm -f "$pack"; fail "Não foi possível baixar o KINO. Verifique a internet."; }
    # Ao atualizar, tira o código anterior para não misturar versões.
    rm -rf "$dir/apps/cli/src" "$dir/apps/app/src" "$dir/apps/app/ui" "$dir/packages/engine/src" "$dir/packages/shared/src"
    tar -xzf "$pack" -C "$dir" --strip-components=1 || { rm -f "$pack"; fail "Não foi possível extrair o KINO."; }
    rm -f "$pack"
  fi

  # Com "curl | sh" a entrada é o próprio script: as perguntas precisam ler do terminal.
  if [ ! -t 0 ] && (: </dev/tty) 2>/dev/null; then
    sh "$dir/kino.sh" --preparar </dev/tty
  else
    sh "$dir/kino.sh" --preparar
  fi
}

# Só começa depois de baixar o script inteiro; a atualização pode trocar este arquivo durante a execução.
main; exit $?
