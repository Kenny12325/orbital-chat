# Orbital Chat — protótipo

Protótipo web estilo Discord, feito para testar com amigos: **chat de texto, chamada de voz e compartilhamento de tela** pedindo **1920×1080 a 60 FPS** (mínimo aceitável 1280×720). Sem contas, sem banco de dados: você entra com um nome e um código de sala combinado com os amigos.

## Como rodar localmente

Pré-requisito: [Node.js](https://nodejs.org) 18 ou mais novo.

```bash
npm install
npm start
```

Abra **http://localhost:3000**, escolha nome e código da sala e entre. Para testar sozinho, abra uma segunda aba (ou janela anônima) com outro nome e o mesmo código de sala.

### Servidor em Rust (opcional, bem mais leve)

O `src/main.rs` faz o mesmo que o `server.js`, com a página embutida no binário: imagem de ~1,5 MB e menos de 1 MB de RAM parado. Os dois usam a mesma pasta `public/`.

```bash
cargo run --release          # http://localhost:3000
```

Para publicar atrás do Traefik do Coolify: crie um `.env` com `ORBITAL_DOMINIO=seu.dominio` e rode `docker compose up -d --build`.

### App para Windows (`app/`)

Janela Win32 em Rust com o WebView2 que já vem no Windows: ~300 KB. Ele abre a página do servidor, então toda novidade do site aparece nele sem baixar de novo. O endereço é fixado na compilação:

```bash
cd app && ORBITAL_URL=https://seu.dominio/ RUSTFLAGS="-C target-feature=+crt-static" cargo xwin build --release --target x86_64-pc-windows-msvc
```

Ponha o `OrbitalChat.exe` em `baixar/` no servidor e o link aparece na tela de entrada para quem usa Windows.

### Arquivos

Até 1 GB, direto de um PC para o outro pela conexão WebRTC. O servidor não recebe nem guarda nada; por isso quem envia precisa ficar na sala até o outro terminar.

## Testar com amigos

### Na mesma rede (Wi-Fi de casa)

1. Rode `npm start` no seu PC.
2. Descubra o IP local do PC (ex.: `192.168.0.10`) e passe para os amigos: `http://192.168.0.10:3000`.
3. **Atenção:** navegadores só liberam microfone e captura de tela em `localhost` ou **HTTPS**. Pelo IP da rede local (HTTP), o chat funciona, mas voz e tela provavelmente serão bloqueados pelo navegador. Para testar voz/tela de verdade, use a opção abaixo.

### Pela internet (recomendado)

Publique o projeto em uma hospedagem Node com HTTPS automático, por exemplo Render, Railway, Fly.io ou um VPS seu com domínio e certificado. Em geral é só apontar para esta pasta, comando de start `npm start`; a porta vem da variável `PORT`, que o servidor já respeita. Com o link HTTPS em mãos, cada amigo abre, usa o mesmo código de sala e pronto.

## Como funciona

- **Servidor** (`server.js`): serve a página e faz a sinalização WebSocket (quem entra, chat, troca de ofertas WebRTC). Não grava nada.
- **Voz e tela**: WebRTC **em malha** — cada participante conecta direto com todos os outros. O áudio da tela/aba vai junto quando o navegador oferece essa opção na janela de compartilhamento (Chrome/Edge no PC).
- **Tela**: o cliente pede 1920×1080 a 60 FPS, com teto de 8 Mbps por espectador e prioridade para fluidez. A resolução/FPS reais dependem do monitor de quem compartilha, do navegador e da internet dos dois lados; o navegador pode reduzir sozinho se a conexão apertar.

## Limitações conhecidas

- **Grupos pequenos:** malha funciona bem até umas **6 pessoas**. Acima disso, quem compartilha tela precisa enviar uma cópia do vídeo para cada espectador, e o PC/internet sentem. Para grupos maiores, o passo seguinte é um servidor de mídia (SFU), como LiveKit ou mediasoup.
- **Redes restritivas:** hoje só há STUN público do Google. Em algumas redes (NAT simétrico, Wi-Fi de empresa/faculdade, certos 4G), a conexão direta pode falhar. A solução futura é um **servidor TURN** (ex.: coturn próprio ou serviço pago), que retransmite o tráfego.
- **Sem contas nem histórico:** fechou a aba, saiu da sala; mensagens não ficam salvas. Qualquer pessoa com o código entra na sala, então use códigos difíceis de adivinhar.
- **Celular:** dá para entrar, conversar e assistir tela compartilhada. Compartilhar a tela **do celular** pelo navegador geralmente não é suportado; compartilhe pelo PC.

## Conferir resolução e FPS da tela

- Com mais de uma tela aberta, clique numa delas para ampliar e de novo para voltar à grade.
- Na barra abaixo de cada tela aparecem a resolução e o FPS recebidos (ex.: `1920×1080 · 60 FPS`).
- Para bitrate e outros detalhes: no Chrome, abra `chrome://webrtc-internals` em outra aba durante o compartilhamento e veja as estatísticas da trilha de vídeo.
- Se ficar abaixo de 720p/60: feche downloads, prefira cabo de rede, compartilhe a janela do jogo em vez da tela inteira e confira se o monitor está em 1080p ou mais.

## Estrutura

```
server.js          servidor HTTP + sinalização WebSocket (Node)
src/main.rs        o mesmo servidor em Rust
Dockerfile         imagem mínima do servidor Rust
docker-compose.yml publicação com HTTPS (Traefik/Coolify)
public/index.html  página
public/styles.css  visual escuro responsivo
public/app.js      cliente: chat, voz, tela, WebRTC
package.json       dependência única do servidor Node: ws
```

## Etapa 24/12/2026 — interface, login salvo e áudio

- Nova interface estilo Discord com identidade Orbital (ciano), sobre o fork do Gapigo.
- Login básico salvo no aparelho: nome e foto em `localStorage`, com "Trocar de conta" na entrada e "Sair e trocar de conta" nas configurações. Sem senha nesta etapa; conta com senha exige servidor de contas.
- Ao entrar na sala, o microfone entra automaticamente junto (sem botão separado de entrar na voz); o botão vira mutar/desmutar.
- Configurações (engrenagem no painel do usuário): escolher microfone e fone/saída, teste de nível do microfone, escolha salva e troca de microfone ao vivo. Saída usa `setSinkId` quando o navegador suporta.
- Ícones candidatos do executável em `icones/` (3 opções PNG 1600×1600).
- Executável: Electron foi descartado pelo Vitor. Alternativas sem Electron, aguardando escolha: Tauri (combina com o Rust já existente no fork: servidor em `src/main.rs` e app Win32/WebView2 em `app/`), manter/evoluir o app Win32+WebView2 atual, ou app nativo. Compartilhamento fora do HTML direto depende dessa escolha; hoje segue `getDisplayMedia` no navegador/WebView.

## App desktop Tauri (`src-tauri/`)

Executável leve com Tauri 2 (WebView2 do Windows + núcleo Rust), sem Electron.
O app embute o servidor de sinalização em Rust: ao abrir, ele sobe em
`http://localhost:3000`, então amigos na mesma rede entram pelo navegador em
`http://IP-DO-PC:3000`. Login (nome/foto), sala, qualidade e configurações de
áudio ficam salvos no `localStorage` do WebView, igual ao navegador. Para
apontar o app para um servidor hospedado, salve o endereço em
`localStorage` na chave `orbital-server` (ex.: `wss://seu.dominio`).

Ícone oficial (escolhido pelo Vitor em 24/12/2026): o 4, anéis orbitais com
onda de voz — `icones/icone-4-aneis.png`, com os tamanhos gerados em
`src-tauri/icons/` (32, 128, 256, 512 e `.ico`). As demais opções seguem em
`icones/` como alternativas.

### Gerar o executável/instalador no Windows

Pré-requisitos: [Rust](https://rustup.rs) (toolchain MSVC), Microsoft C++
Build Tools (Visual Studio Installer, carga "Desenvolvimento para desktop
com C++"), Node.js 18+ e WebView2 Runtime (já vem no Windows 11; no 10, o
instalador baixa se faltar).

```powershell
npm install
npm run app:build
```

Saída em `src-tauri/target/release/` (`orbital-chat-app.exe`) e instaladores
NSIS/MSI em `src-tauri/target/release/bundle/`. Para desenvolver com recarga:
`npm run app:dev`.

### Captura nativa

No app, "Compartilhar tela" abre o seletor próprio do Orbital (telas e
janelas com miniatura), sem o seletor do navegador. O Rust captura os quadros
com a crate `xcap` e emite JPEGs para a interface, que desenha num canvas e
usa `canvas.captureStream()` como trilha WebRTC — sem áudio da tela nesta
etapa. Limite honesto: JPEG quadro a quadro pesa na CPU e o teto prático fica
em ~30 FPS; para 1080p60 de verdade, o próximo passo é codificar H.264 nativo
(Media Foundation no Windows) e entregar a trilha pronta ao WebRTC. No
navegador, o compartilhamento continua pelo `getDisplayMedia` (1080p60).

## Tela de configurações (24/12/2026)

Aberta pelo botão **Configurações** na barra lateral ou pela engrenagem no
painel do usuário. Seções: **Voz e vídeo** (microfone, fone/saída, volume do
microfone e de saída, teste com medidor, supressão de ruído, cancelamento de
eco, qualidade da tela), **Volumes** (geral da call e por pessoa),
**Aplicativo** (iniciar com o computador, iniciar minimizado, fechar para a
bandeja, notificações), **Conta** (nome, foto, trocar de conta, sair) e
**Aparência** (tema escuro/claro, zoom). Tudo salvo em `localStorage`
(`orbital-settings`, `orbital-audio`, `orbital-vol-<nome>`) e reaplicado ao
abrir, no navegador e no app Tauri.

### Iniciar com o computador (autostart) — ponte pronta, falta o plugin

A interface já salva a escolha e, rodando no Tauri, chama o comando
`set_autostart { enabled }`. Para ativar de verdade no Windows, no build do
app: adicionar a crate `tauri-plugin-autostart` ao `src-tauri/Cargo.toml`,
registrar o plugin em `src-tauri/src/lib.rs`, expor o comando
`set_autostart` chamando `enable()`/`disable()` do plugin (ou usar os
comandos do próprio plugin com a permissão `autostart:default` em
`capabilities/default.json`) e gerar o instalador. Sem isso, o interruptor
apenas registra a intenção — ele não finge que já inicia com o Windows.
"Iniciar minimizado" e "fechar para a bandeja" seguem o mesmo caminho:
escolha salva na interface, comportamento aplicado no núcleo Rust
(janela oculta na abertura / interceptar o fechamento para a bandeja) no
build Windows.


## Recursos sociais (24/12/2026)

Sincronizado com a última build do fork do Gapigo (`c706e2e`: volume, tela
ampliada e janelas estreitas) sem reescrever o código dele. Os recursos novos
vivem em `public/features.js` + `public/features.css`, estendendo o cliente
existente, e usam um canal `ext` que os servidores (Node, Rust e Tauri) apenas
repassam para a sala, com teto de tamanho.

1. **Menções** `@todos`/`@all` e `@usuário` com autocompletar ao digitar `@`,
   destaque na mensagem, notificação do app e som para quem é marcado.
2. **Emojis** no botão 😀 ao lado do campo de mensagem.
3. **Soundboard**: subir áudios (até 1,5 MB), salvos neste aparelho; clicar
   toca para todo mundo na call.
4. **Stickers**: subir imagens (até 512 KB) que viram stickers salvos e são
   enviados ao clicar, na mesma aba dos emojis.
5. **Janela flutuante**: botão 🗗 em cada tela compartilhada abre
   picture-in-picture por cima dos outros apps (navegador e executável
   WebView2; depende de suporte do navegador/WebView).
6. **Cargos** com cor, atribuídos por pessoa, agrupando a lista “Na sala” e
   sincronizando com a turma. Sem servidor de contas, quem cria/edita é quem
   estiver na sala; fica salvo neste aparelho.
7. **Anexos** de mensagens, imagens, vídeos e arquivos pelo clipe, arrastar
   ou colar (até 1 GB, direto entre os PCs).
8. **Vídeos tocam no próprio chat** ao baixar (player embutido), e imagens
   aparecem no cartão, sem sair do app.
9. **Perfil estilo Discord**: foto em GIF animado e banner em foto ou GIF
    (Configurações → Conta), com cartão de perfil ao clicar no nome/avatar.

Limites honestos: stickers, sons, cargos e perfil ficam salvos
neste aparelho (localStorage) e são enviados para a sala ao usar; não há
servidor de contas ainda. Janela
flutuante depende do picture-in-picture do navegador/WebView2 do executável.
