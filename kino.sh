#!/bin/sh
# Abre o KINO. Se o Node.js faltar ou for antigo, baixa uma cópia oficial só para o KINO, em .runtime.
root=$(cd "$(dirname "$0")" && pwd -P) || exit 1
runtime="$root/.runtime/node"
version=24.24.0

fail() {
  echo "✖ $1" >&2
  exit 1
}

supported() {
  "$1" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 20 || (a === 20 && b >= 10) ? 0 : 1)' >/dev/null 2>&1
}

install_node() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64 | Linux-amd64) target=linux-x64 sum=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
    Linux-aarch64 | Linux-arm64) target=linux-arm64 sum=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
    Darwin-x86_64) target=darwin-x64 sum=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
    Darwin-arm64) target=darwin-arm64 sum=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
    *) fail "O KINO precisa do Node.js 20.10 ou mais novo: https://nodejs.org" ;;
  esac
  if [ -f /etc/alpine-release ]; then
    fail "No Alpine, instale o Node.js antes: sudo apk add nodejs npm"
  fi

  echo "Baixando o Node.js $version só para o KINO…" >&2
  temp="$root/.runtime/download"
  rm -rf "$temp"
  mkdir -p "$temp" || fail "Sem permissão para gravar em $root."
  trap 'rm -rf "$temp"' EXIT
  trap 'exit 130' INT TERM
  url="https://nodejs.org/dist/v$version/node-v$version-$target.tar.gz"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 -o "$temp/node.tar.gz" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$temp/node.tar.gz" "$url"
  else
    fail "Instale o curl para continuar (ex.: sudo apt install curl)."
  fi || fail "Não foi possível baixar o Node.js. Verifique a internet e tente de novo."

  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$temp/node.tar.gz")
  else
    actual=$(shasum -a 256 "$temp/node.tar.gz")
  fi
  [ "${actual%% *}" = "$sum" ] || fail "O Node.js baixado não confere com o original. Tente de novo."

  mkdir "$temp/node" && tar -xzf "$temp/node.tar.gz" -C "$temp/node" --strip-components=1 || fail "Não foi possível extrair o Node.js."
  supported "$temp/node/bin/node" || fail "O Node.js baixado não funciona neste sistema. Instale pelo gerenciador de pacotes: https://nodejs.org"
  rm -rf "$runtime"
  mv "$temp/node" "$runtime" || fail "Não foi possível instalar o Node.js."
  rm -rf "$temp"
  trap - EXIT INT TERM
}

# O npm do sistema pode vir separado do Node (Debian e Ubuntu) e é necessário para preparar o KINO.
if ! { command -v npm >/dev/null 2>&1 && supported node; }; then
  supported "$runtime/bin/node" || install_node
  PATH="$runtime/bin:$PATH"
  export PATH
fi
exec node "$root/scripts/launch.mjs" "$@"
