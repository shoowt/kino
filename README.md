# KINO

Filmes e séries com os addons do Stremio, sozinho ou junto com os amigos. O KINO tem uma janela própria, com catálogo, player e sala, no Windows, no Linux, no macOS e no **Android** (celular, tablet e TV box), e também funciona inteiro no terminal. O vídeo toca pelo [mpv](https://mpv.io).

## Estrutura

```
packages/shared   Tipos do protocolo de addons do Stremio e do player
packages/engine   Motor: addons, torrent com servidor HTTP Range, controle do mpv via IPC, salas, amigos, fila de links
apps/app          Janela do KINO (Electron)
apps/android      KINO para Android, com o mesmo motor e a mesma interface
apps/cli          KINO no terminal
scripts           Preparação, comando `kino` e troca de versão
```

## Primeiros passos

### 1. Baixe e abra

**Windows** (PowerShell):

```powershell
irm https://raw.githubusercontent.com/shoowt/kino/main/install.ps1 | iex
```

**Linux** e **macOS**:

```bash
curl -fsSL https://raw.githubusercontent.com/shoowt/kino/main/install.sh | sh
```

É só isso. O instalador baixa o KINO na pasta `kino` do seu usuário e prepara o que faltar:

- **Node.js**: se não houver um compatível, baixa uma cópia oficial que só o KINO usa, sem mexer no resto do sistema.
- **mpv** (o player que abre o vídeo): pergunta antes de instalar, pelo `winget` no Windows, pelo gerenciador de pacotes no Linux (pede sua senha) ou pelo Homebrew no macOS.
- **Janela do KINO**: baixada na primeira vez que você a abre, uns 150 MB. Quem usa só o terminal não baixa.
- **Comando `kino`**: funciona em qualquer pasta. Se ele não for encontrado, abra um terminal novo.

**Android** (8.0 ou mais novo): baixe o [kino-android.apk](https://github.com/shoowt/kino/releases/latest/download/kino-android.apk) no aparelho e abra o arquivo. O Android pede para permitir a instalação por esse navegador; depois disso, não precisa instalar mais nada. Veja [o que muda no Android](#android).

**TV box, Android TV e Fire TV**: é o mesmo APK, e o KINO inteiro funciona pelo controle remoto. Veja [como instalar na TV](#na-tv).

Prefere clonar? Dá no mesmo, e a preparação acontece na primeira vez que abrir:

```bash
git clone https://github.com/shoowt/kino.git
cd kino
./kino.sh     # no Windows: .\kino
```

Não apague nem mova a pasta: o comando usa os arquivos dela. Se algo falhar, os detalhes ficam em `kino-setup.log`.

### 2. Adicione um addon de streams

O KINO já vem com o **Cinemeta**, que fornece catálogos, busca e detalhes dos títulos, mas **não fornece os vídeos**. Para assistir, instale pelo menos um addon de streams compatível com o Stremio, colando a URL do `manifest.json` dele:

```bash
kino addons add https://endereco-do-addon/manifest.json
```

Também dá para colar o endereço em **Addons**, na janela ou no menu do terminal. Links `stremio://` são aceitos.

### 3. Assista

```bash
kino
```

Escolha um título, o episódio (em séries) e a fonte: o vídeo toca ali mesmo. Se você voltar ao catálogo, ele continua em miniatura no rodapé. Para ver um vídeo de um site, cole o link na busca.

Se a fonte escolhida não abrir, a janela tenta as outras sozinha, começando pelas de mesma qualidade.

Prefere o terminal? Tudo também está nele:

```bash
kino terminal
```

Lá, o vídeo abre no mpv e o terminal vira o controle (veja os atalhos abaixo). Addons, amigos e apelido são os mesmos nos dois.

No macOS, o vídeo abre em uma janela do mpv ao lado da do KINO. Em alguns Linux, como o Ubuntu 24.04, a janela pede a senha de administrador uma vez, para ligar a proteção do navegador embutido. Por SSH ou sem tela, `kino` abre direto no terminal.

### Atualizar e desinstalar

Quando sai uma versão nova, o KINO avisa e mostra o que mudou. No app, clique em **Atualizar agora**; depois, dá para voltar ao aviso pelo botão **Atualizar**, no topo. No terminal, abra **Novidades** no menu inicial. No Android, ele baixa a versão nova e o próprio Android pede a confirmação.

No computador, também dá para atualizar pelo terminal, a qualquer hora:

```bash
kino atualizar
```

Para saber se há versão nova, o KINO consulta a página de versões no GitHub ao abrir e a cada 6 horas.

Para desinstalar no computador, apague a pasta do KINO e o atalho do comando: `%LOCALAPPDATA%\Microsoft\WindowsApps\kino.cmd` (Windows) ou `~/.local/bin/kino` (Linux e macOS). Se você instalou uma versão antiga, rode também `npm unlink -g kino`.

Seus addons ficam salvos em `%APPDATA%\Kino` (Windows) ou `~/.config/kino` (Linux). Apague essa pasta se quiser remover tudo.

## Uso

```bash
kino                              # abrir a janela
kino terminal                     # menu interativo no terminal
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
kino amigos                       # amigos: ver quem está online e chamar para assistir
kino play https://...              # assistir um vídeo de um site
kino addons                       # gerenciar addons
kino addons add <url>             # instalar (manifest.json ou stremio://)
kino addons remove <n|url|nome>   # remover
```

Em terminal interativo as listas abrem um menu. Use `↑↓` e `enter` para escolher e `esc` para voltar. Com `-l/--list`, ou quando a saída é redirecionada, o resultado é impresso como tabela. `--json` gera JSON e `-n` limita a quantidade de resultados.

### Atalhos no player

Valem no terminal e na tela do player da janela, menos os marcados com *, que são só do terminal.

| Tecla | Ação |
| --- | --- |
| espaço | pausar / continuar |
| ← / → | voltar / avançar 10 s (shift: 1 min) |
| j / l | voltar / avançar 1 min |
| ↑ / ↓ | volume |
| m | mudo |
| a / s * | trocar faixa de áudio / legenda |
| f | tela cheia (na janela, `esc` sai dela) |
| n | próximo da fila ou próximo episódio (mesma fonte/`bingeGroup` quando possível) |
| u * | adicionar um link à fila (colar direto também funciona) |
| q / esc * | parar e voltar |

## Assistir junto

Na janela, clique no ícone de pessoas, no topo: ali ficam **Abrir sala**, **Entrar com código**, quem está na sala e os amigos online. Quem está na janela e quem está no terminal podem ficar na mesma sala. No terminal:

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

## Links e fila

Além de filmes e séries, dá para ver vídeos de sites, sozinho ou com a sala:

- **Na sala**, qualquer pessoa cola o link: na janela, em **Fila**, ao lado do nome do vídeo; no terminal, direto na tela ou depois de apertar `u`. Ele entra na fila de todos. Se nada estiver tocando na tela da sala, começa na hora.
- **Durante um vídeo**, é igual: o link entra na fila e toca quando o atual acabar. `n` pula para o próximo.
- **Sozinho**, cole na busca da janela, use **Abrir link** no menu do terminal ou `kino play <link>`.

### YouTube

Vídeos do YouTube abrem no player oficial: dentro da janela do KINO ou, pelo terminal, em uma aba do seu navegador. Play, pausa e pulos valem para todos na sala, também pelos botões do próprio player.

- Pelo terminal, na primeira vez, clique em **Começar** na aba (os navegadores só liberam o som depois de um clique). Deixe a aba aberta: os próximos vídeos tocam nela sozinhos.
- Tela cheia, legenda e qualidade ficam nos botões do player.
- Anúncios podem aparecer. A sala espera quem estiver vendo um.
- Alguns vídeos não podem ser vistos fora do site do YouTube, e o KINO avisa ao colar o link.
- Se a aba não abrir, copie o endereço que aparece no terminal. `KINO_BROWSER` escolhe outro navegador (caminho do programa), e `KINO_BROWSER=0` não abre nenhum sozinho.

### Bom saber

- O vídeo não é baixado antes: cada pessoa assiste direto do site, com a própria internet.
- Outros sites tocam no mpv, em até 1080p. Na primeira vez, o KINO baixa o [yt-dlp](https://github.com/yt-dlp/yt-dlp), que entende esses sites, e o mantém atualizado.
- Um link de playlist põe até 50 vídeos na fila. Links diretos de arquivos (`.mp4`, `.m3u8`) também funcionam.
- Vídeos privados ou que exigem login não abrem.
- Links da sua rede de casa não podem ir para a sala.

## Compartilhar tela

Na janela do KINO, dentro de uma sala, clique em **Compartilhar tela**:

1. Escolha a **tela inteira** ou **uma janela**.
2. Em **Áudio** aparecem os programas que estão usando o som. Ligue os que seus amigos vão ouvir. Dá para mudar durante a transmissão.
3. Clique em **Transmitir**. Quem está na sala vê no lugar do vídeo.

Bom saber:

- Programas de conversa, como o Discord, começam desligados, para ninguém ouvir a própria voz de volta. É só ligar, se quiser: o KINO lembra a sua escolha.
- Um programa que começa a fazer som no meio da transmissão entra desligado, se você ainda não escolheu nada para ele.
- A imagem e o som vão direto do seu computador para cada pessoa, sem servidor no meio. Quanto mais gente, mais upload você usa: até 7 Mb/s por pessoa.
- Para os computadores se acharem, o KINO consulta servidores públicos do Google e da Cloudflare, que veem só o seu endereço de internet. Algumas redes bloqueiam conexões diretas e, nesse caso, a transmissão não abre.
- Todos precisam do KINO atualizado. Quem usa o terminal também assiste: a transmissão abre em uma aba do navegador (`v` abre de novo). Para transmitir, use a janela.
- Netflix e parecidos costumam aparecer com a imagem preta, por causa da proteção deles.
- O som por programa exige o Windows 10 versão 2004 ou mais novo ou, no Linux, o pacote `pulseaudio-utils`. No macOS, a transmissão vai sem som.

## Amigos

Para não precisar passar o código da sala toda vez, adicione quem sempre assiste com você. Não tem cadastro, senha nem servidor.

1. Abra **Amigos** (na janela, pelo ícone de pessoas) e escolha um apelido. O seu código aparece na janela; no terminal (`kino amigos`), aperte `c`. Ele é sempre o mesmo.
2. Mande o código para a pessoa. Ela abre **Amigos** e cola (no terminal, aperta `a` antes).
3. O pedido aparece no seu KINO. Depois de aceitar, um vê quando o outro está online.
4. Use **Chamar**, ou **Chamar para assistir junto** no terminal: o convite aparece no KINO dele, e é só aceitar.

Na janela, clique na sua inicial, no topo, para trocar o nome, a cor ou a foto. Seus amigos e quem está na sala veem a mudança.

Bom saber:

- Pedidos e convites só chegam quando os dois estão com o KINO aberto.
- A conexão é direta, então seus amigos, e quem tiver o seu código, podem descobrir o seu IP. Passe o código só para quem você conhece. Em **Aparecer online** (tecla `o` no terminal) você pode ficar offline, desconectado dos amigos.
- Quem você recusa ou remove não consegue mais se conectar a você. Para voltar atrás, adicione o código da pessoa.
- Sua identidade e a lista ficam em `amigos.json`, na pasta de dados do KINO. Guarde uma cópia antes de formatar o computador e não mande esse arquivo para ninguém: quem o tiver se passa por você.

## Android

É o mesmo KINO: catálogo, addons, torrent, salas, amigos, fila, YouTube e aviso de atualização. Quem está no celular e quem está no computador ficam na mesma sala.

- **No player**, um toque mostra os controles e dois toques em um dos lados pulam 10 segundos. No celular, a tela cheia fica deitada.
- **Ao sair do app**, o vídeo pausa. Em uma sala, ele continua, e o aviso do Android tem o botão de pausar.
- **Transmissão de tela**: dá para assistir. Para transmitir, use o KINO no computador.
- **Links**: abrem os do YouTube e os diretos de arquivos (`.mp4`, `.m3u8`). Os outros sites precisam do `yt-dlp`, que só funciona no computador.
- Torrent usa a sua internet como qualquer download: no celular, prefira o Wi-Fi.
- Os convites de amigos chegam com o KINO aberto ou em uma sala. O Android pode fechar o app parado em segundo plano.

### Na TV

Pelo aplicativo **Downloader** (da AFTVnews, grátis na loja da TV):

1. Nas configurações da TV, permita que o Downloader instale aplicativos. No Android TV, fica em **Segurança e restrições**; no Fire TV, em **Opções do desenvolvedor**.
2. Abra o Downloader e digite o endereço `github.com/shoowt/kino/releases/latest/download/kino-android.apk`.
3. Quando o download terminar, escolha **Instalar**.

Na TV, o KINO tem interface própria, no estilo dos players de IPTV, com o menu **Início**, **TV**, **Filmes** e **Séries**. Os canais vêm dos addons que você instalar.

Com o controle remoto:

- **Em TV**, escolha a categoria e o canal: OK abre o canal ao lado da lista e, de novo, em tela cheia. Lá, as setas para cima e para baixo trocam de canal, e OK mostra os botões.
- As **setas** andam pela tela, **OK** aperta e **Voltar** desfaz. OK em um campo abre o teclado da TV.
- **Nos filmes e séries**, que abrem em tela cheia, OK pausa, as setas para os lados pulam 10 segundos e a seta para cima ou para baixo mostra os botões, com áudio e legendas.
- Em aparelhos com o navegador interno antigo, o KINO usa cores mais simples. Se ele pedir, atualize o **Android System WebView** na Play Store.

## Configuração (variáveis de ambiente)

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `KINO_DATA_DIR` | `%APPDATA%\Kino` / `~/.config/kino` | Addons instalados e `kino.log` |
| `KINO_TORRENT_CACHE_DIR` | `<tmp>/kino-torrents` | Cache temporário dos torrents |
| `KINO_STREAM_PORT` | `47810` | Servidor HTTP local de streaming (outra porta é usada se estiver ocupada) |
| `KINO_MPV_PATH` | detecção automática | Executável do mpv |
| `KINO_BROWSER` | navegador padrão | Só no terminal: programa que abre os vídeos do YouTube e a tela transmitida na sala; `0` não abre sozinho |
| `KINO_MPV_ARGS` | — | Argumentos extras do mpv (separados por espaço) |
| `KINO_MPV_COMPAT` | automático | Vídeo sem placa de vídeo, para máquinas virtuais: `1` liga, `0` desliga. O KINO liga sozinho se o mpv falhar |
| `KINO_GPU` | automático | Janela com placa de vídeo: `0` desliga, `1` força. Em máquina virtual Linux, o KINO desliga sozinho |
| `KINO_MPV_FULLSCREEN` | `0` | Só no terminal: abrir o mpv em tela cheia |
| `KINO_SUBTITLE_LANGS` | `por,pob,pt,eng` | Ordem de preferência das legendas |
| `KINO_TORRENT_IDLE_TIMEOUT_MS` | `300000` | Libera torrents sem uso |
| `KINO_ROOM_BOOTSTRAP` | rede pública | Nós iniciais da rede das salas e dos amigos (`host:porta`, separados por vírgula) |
| `KINO_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` (logs vão para `kino.log`; `-v` mostra no terminal) |

O mpv é procurado no PATH, nas pastas do winget (`Program Files\MPV Player`, `WinGet\Links`), do Scoop e do Chocolatey e em `/usr/bin` e `/usr/local/bin`.

## Publicar uma versão

O aviso de atualização vem da [última versão publicada](https://github.com/shoowt/kino/releases/latest): o número sai da tag, e cada linha das notas que começa com `- ` vira uma novidade na tela.

1. Troque o número em todos os lugares: `node scripts/version.mjs 0.3.0`.
2. Monte o APK. É preciso ter o JDK 17 e o SDK do Android com o NDK 27.3.13750724, e a pasta do SDK em `ANDROID_HOME`:

   ```bash
   npm install && npm run build
   cd apps/android && npm install
   ./gradlew assembleRelease     # no Windows: .\gradlew assembleRelease
   ```

3. Envie o código para a `main`.
4. Crie a versão no GitHub com a tag `v0.3.0`, as novidades em linhas `- ` e o APK com o nome `kino-android.apk`.

A chave que assina o APK fica em `.kino-android`, na pasta do seu usuário, fora do repositório (`kino.jks` e `signing.properties`, com `storeFile`, `alias` e `password`). **Guarde uma cópia:** sem ela, quem já tem o app não consegue atualizar, só desinstalar e instalar de novo.

## Licença

O KINO usa a licença [GPL-3.0](LICENSE): você pode usar, modificar e distribuir, desde que o código continue aberto com a mesma licença.

O app para Android inclui o [mpv](https://mpv.io) e o FFmpeg, montados pelo projeto [libmpv-android](https://github.com/jarnedemeulemeester/libmpv-android), e o [Node.js para celulares](https://github.com/nodejs-mobile/nodejs-mobile). A fonte da interface é a [Archivo](https://github.com/Omnibus-Type/Archivo), com licença OFL.
