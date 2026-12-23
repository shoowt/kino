# KINO

Filmes e séries no terminal, com os addons do Stremio. A navegação (catálogos, busca, temporadas, fontes) acontece no terminal e o vídeo abre no [mpv](https://mpv.io).

## Estrutura

```
packages/shared   Tipos do protocolo de addons do Stremio e do player
packages/engine   Motor: addons, torrent com servidor HTTP Range, controle do mpv via IPC, salas
apps/cli          Comando `kino`
```

## Primeiros passos

### 1. Instale o Node.js e o mpv

O KINO precisa do Node.js 20.10 ou mais novo (para rodar) e do mpv (o player que abre o vídeo).

**Windows** (PowerShell):

```powershell
winget install OpenJS.NodeJS.LTS
winget install shinchiro.mpv
```

**Linux** (Debian/Ubuntu):

```bash
sudo apt install nodejs npm mpv
```

Confira a versão com `node -v`. Se for menor que 20.10, instale uma versão nova pelo [site do Node.js](https://nodejs.org).

Feche e abra o terminal depois de instalar, para que os novos comandos sejam reconhecidos.

### 2. Baixe o KINO

Copie a pasta do projeto para o seu computador: clone o repositório com `git clone` ou baixe o `.zip` e extraia. Depois abra um terminal **dentro da pasta** `Kino`:

```powershell
cd caminho\para\Kino
```

### 3. Instale e crie o comando `kino`

Na pasta do projeto:

```bash
npm install       # baixa as dependências
npm run build     # compila o KINO
npm link          # cria o comando `kino` para usar em qualquer terminal
```

Abra um terminal novo e teste:

```bash
kino --help
```

Se o `npm link` não funcionar, dá para usar o KINO de dentro da pasta do projeto com `npm run kino -- <comando>` (exemplo: `npm run kino -- popular filmes`).

### 4. Adicione um addon de streams

O KINO já vem com o **Cinemeta**, que fornece catálogos, busca e detalhes dos títulos, mas **não fornece os vídeos**. Para assistir, instale pelo menos um addon de streams compatível com o Stremio, colando a URL do `manifest.json` dele:

```bash
kino addons add https://endereco-do-addon/manifest.json
```

Também funciona pelo menu: `kino` → **Addons** → **Instalar addon**. Links `stremio://` são aceitos.

### 5. Assista

```bash
kino
```

Escolha **Populares**, **Mais bem avaliados**, **Lançamentos** ou **Buscar**. Depois escolha o título, o episódio (em séries) e a fonte: o vídeo abre no mpv e o terminal vira o controle (veja os atalhos abaixo).

### Atualizar e desinstalar

Para atualizar, substitua os arquivos pela versão nova e rode de novo na pasta do projeto:

```bash
npm install
npm run build
```

Para remover o comando `kino`:

```bash
npm unlink -g kino
```

Seus addons ficam salvos em `%APPDATA%\Kino` (Windows) ou `~/.config/kino` (Linux). Apague essa pasta se quiser remover tudo.

## Uso

```bash
kino                              # menu interativo
kino popular filmes               # populares (também: populares, pop)
kino rated series                 # mais bem avaliados (também: avaliados, top)
kino new filmes -y 2025           # lançamentos do ano (também: lancamentos, novos)
kino popular filmes -g terror     # filtro de gênero, em português ou inglês
kino generos filmes               # gêneros disponíveis
kino search breaking bad          # busca
kino play tt0903747 -s 1 -e 1     # direto num episódio (ou: kino play tt0903747:1:1)
kino play duna                    # primeiro resultado da busca
kino info tt0903747               # detalhes
kino catalogos                    # catálogos de todos os addons; abrir com: kino catalogo <n>
kino sala                         # assistir junto (criar ou entrar em uma sala)
kino entrar ABCDE-23456           # entrar na sala de alguém
kino addons                       # gerenciar addons
kino addons add <url>             # instalar (manifest.json ou stremio://)
kino addons remove <n|url|nome>   # remover
```

Em terminal interativo as listas abrem um menu. Use `↑↓` e `enter` para escolher e `esc` para voltar. Com `-l/--list`, ou quando a saída é redirecionada, o resultado é impresso como tabela. `--json` gera JSON e `-n` limita a quantidade de resultados.

### Atalhos no player

| Tecla | Ação |
| --- | --- |
| espaço | pausar / continuar |
| ← / → | voltar / avançar 10 s (shift: 1 min) |
| j / l | voltar / avançar 1 min |
| ↑ / ↓ | volume |
| m | mudo |
| a / s | trocar faixa de áudio / legenda |
| f | tela cheia no mpv |
| n | próximo episódio (mesma fonte/`bingeGroup` quando possível) |
| q / esc | parar e voltar |

## Assistir junto

1. Uma pessoa cria a sala com `kino sala criar` (ou **Assistir junto** no menu) e recebe um código, como `ABCDE-23456`.
2. As outras entram com `kino entrar ABCDE-23456`.
3. Quem criou a sala aperta `enter` e escolhe o que assistir. O vídeo abre no computador de todos e só começa quando todos carregaram.

Qualquer pessoa pode pausar, continuar, pular e pedir o próximo episódio (`n`): vale para a sala toda, pelo terminal ou pela janela do mpv. Volume, áudio, legenda e tela cheia são de cada um. Se alguém travar no meio, a sala espera; `espaço` continua sem esperar. Quem entra atrasado alcança os outros sem parar o vídeo.

Bom saber:

- Todos precisam do KINO e do mpv instalados. Os convidados não precisam ter os mesmos addons.
- Cada um baixa o vídeo pela própria internet. Funciona com até 10 convidados.
- A sala existe enquanto quem a criou estiver com o KINO aberto. Se a conexão cair, o convidado tenta voltar por 1 minuto.
- A conexão é direta entre os computadores e criptografada, sem servidor do KINO. Os participantes podem ver o IP uns dos outros, e redes muito restritas (algumas de empresa ou de celular) podem impedir a conexão.
- O link da fonte escolhida é enviado aos convidados. Se o seu addon usa um serviço pago (debrid), esse link pode conter a sua chave: passe o código só para quem você confia.
- Fontes de addons que rodam no seu próprio computador (`127.0.0.1`) não abrem para os convidados.

## Configuração (variáveis de ambiente)

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `KINO_DATA_DIR` | `%APPDATA%\Kino` / `~/.config/kino` | Addons instalados e `kino.log` |
| `KINO_TORRENT_CACHE_DIR` | `<tmp>/kino-torrents` | Cache temporário dos torrents |
| `KINO_STREAM_PORT` | `47810` | Servidor HTTP local de streaming (outra porta é usada se estiver ocupada) |
| `KINO_MPV_PATH` | detecção automática | Executável do mpv |
| `KINO_MPV_ARGS` | — | Argumentos extras do mpv (separados por espaço) |
| `KINO_MPV_FULLSCREEN` | `0` | Abrir o mpv em tela cheia |
| `KINO_SUBTITLE_LANGS` | `por,pob,pt,eng` | Ordem de preferência das legendas |
| `KINO_TORRENT_IDLE_TIMEOUT_MS` | `300000` | Libera torrents sem uso |
| `KINO_ROOM_BOOTSTRAP` | rede pública | Nós iniciais da rede das salas (`host:porta`, separados por vírgula) |
| `KINO_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` (logs vão para `kino.log`; `-v` mostra no terminal) |

O mpv é procurado no PATH, nas pastas do winget (`Program Files\MPV Player`, `WinGet\Links`), do Scoop e do Chocolatey e em `/usr/bin` e `/usr/local/bin`.
