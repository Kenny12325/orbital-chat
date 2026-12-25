# Orbital Chat — protótipo

**No ar:** https://orbital.178-105-150-139.sslip.io

Protótipo web estilo Discord, feito para testar com amigos: **chat de texto, chamada de voz e compartilhamento de tela** pedindo **1920×1080 a 60 FPS** (mínimo aceitável 1280×720). Sem contas, sem banco de dados: você entra com um nome e um código de sala combinado com os amigos. Na versão Rust há também [servidores com login](#servidores-com-login-opcional-só-na-versão-rust), com canais e histórico.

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

### App para Linux

Uma janela própria do navegador que já existe no sistema (Chrome, Chromium, Brave ou Edge), com o mesmo login:

```bash
chromium --app=https://seu.dominio/
```

No Omarchy: `omarchy-webapp-install "Orbital Chat" https://seu.dominio/ https://seu.dominio/logo.png`.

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
- **Tela**: o cliente pede 1920×1080 a 60 FPS; veja [Qualidade da tela](#qualidade-da-tela).

## Limitações conhecidas

- **Grupos pequenos:** malha funciona bem até umas **6 pessoas**. Acima disso, quem compartilha tela precisa enviar uma cópia do vídeo para cada espectador, e o PC/internet sentem. Para grupos maiores, o passo seguinte é um servidor de mídia (SFU), como LiveKit ou mediasoup.
- **Redes restritivas:** hoje só há STUN público do Google. Em algumas redes (NAT simétrico, Wi-Fi de empresa/faculdade, certos 4G), a conexão direta pode falhar. A solução futura é um **servidor TURN** (ex.: coturn próprio ou serviço pago), que retransmite o tráfego.
- **Sem contas nem histórico:** fechou a aba, saiu da sala; mensagens não ficam salvas. Qualquer pessoa com o código entra na sala, então use códigos difíceis de adivinhar.
- **Celular:** dá para entrar, conversar e assistir tela compartilhada. Compartilhar a tela **do celular** pelo navegador geralmente não é suportado; compartilhe pelo PC.

## Qualidade da tela

| Opção | Teto por espectador |
|---|---|
| 720p 30 | 2,5 Mbps |
| 720p 60 | 4 Mbps |
| 1080p 30 | 5 Mbps |
| 1080p 60 | 12 Mbps |

- **Subida dividida:** na malha, cada espectador recebe uma cópia. O Orbital reparte cerca de 14 Mbps entre eles, sem
  descer de um terço do teto. Em 1080p 60: 12 Mbps para um, 7 para dois, 4,7 para três e 4 para cada um de quatro em
  diante (com cinco, são 20 Mbps de subida). Se a sua internet não chega lá, escolha 720p.
- **Muda ao vivo:** a captura é feita sempre em 1080p 60 e reduzida para a opção escolhida, então dá para subir ou descer
  sem compartilhar de novo.
- **Quando aperta, cede o FPS**, e a resolução fica.
- **Placa de vídeo:** se o navegador diz que a placa codifica H264 ou VP9, esse formato vai na frente. Sem isso, o Chrome
  usa VP8 pelo processador, uma causa comum de a tela não segurar 60 FPS enquanto se joga. Deixe a aceleração de hardware ligada.
- **Sem simulcast, de propósito:** ele serve para um servidor de mídia escolher a camada de cada um. Na malha cada espectador
  já tem uma conexão que se adapta sozinha, e as camadas extras só gastariam processador e subida.
- **Retransmissor:** o `--max-bps` do coturn é em **bytes** por segundo e por conexão (20000000 = 160 Mbps). O `--total-quota`
  é de 400, mas as portas 49160–49400 só comportam 241 conexões; para passar disso, aumente a faixa e libere no firewall.

### Conferir resolução e FPS

- Com mais de uma tela aberta, clique numa delas para ampliar e de novo para voltar à grade.
- Na barra abaixo de cada tela aparecem a resolução e o FPS recebidos (ex.: `1920×1080 · 60 FPS`).
- Para bitrate e outros detalhes: no Chrome, abra `chrome://webrtc-internals` em outra aba durante o compartilhamento e veja as estatísticas da trilha de vídeo.
- Se ficar abaixo de 720p/60: feche downloads, prefira cabo de rede, compartilhe a janela do jogo em vez da tela inteira e confira se o monitor está em 1080p ou mais.

## Estrutura

```
server.js          servidor HTTP + sinalização WebSocket (Node)
src/main.rs        o mesmo servidor em Rust, mais os servidores com login
src/db.rs          banco SQLite: membros, servidores, canais e mensagens
src/auth.rs        login com Google e sessão
Dockerfile         imagem mínima do servidor Rust
docker-compose.yml publicação com HTTPS (Traefik/Coolify)
public/index.html  página
public/styles.css  visual escuro responsivo
public/app.js      cliente: chat, voz, tela, WebRTC
package.json       dependência única do servidor Node: ws
```

## Servidores com login (opcional, só na versão Rust)

Além da sala por código, o servidor pode ter canais e histórico guardados, com entrada só pela conta
Google de quem foi liberado.

1. No Google Cloud, crie um cliente OAuth do tipo "Aplicativo da Web" com o retorno
   `https://SEU_DOMINIO/auth/callback`.
2. No `.env`: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ORBITAL_ADMIN` (e-mail de quem administra) e
   `ORBITAL_NOME` (nome do primeiro servidor, usado só quando ele é criado; depois, renomeie pelo menu).
3. `mkdir dados && chown 65534 dados`, e suba o contêiner. Os outros e-mails são liberados na própria
   tela, em "Pessoas e acessos".

O segredo do Google e os tokens ficam só no servidor; o navegador recebe um cookie `HttpOnly` de sessão,
e o banco guarda apenas o hash dele. Tirar alguém encerra as sessões da pessoa na hora.

### Vários servidores

Quem foi liberado entra no primeiro servidor e pode criar outros no **+** da barra da esquerda, ou entrar em um com o
código de convite. O convite só vale para quem já tem acesso ao Orbital. Clicar no nome do servidor abre o menu dele.

| Quem | Pode |
|---|---|
| Membro | conversar, ver membros, copiar o convite e sair |
| Dono (quem criou) | também renomear, trocar o convite, criar e apagar canais, apagar mensagens, tirar da chamada, expulsar e excluir |
| `ORBITAL_ADMIN` | tudo isso em qualquer servidor (os que não são dele aparecem apagados na barra) e liberar ou tirar pessoas |

- Cada aba fica em um servidor por vez: mensagens, voz e lista de online são só dele. Trocar encerra a chamada (a tela
  pergunta antes), e quem está com outro servidor aberto aparece offline neste.
- Expulsar troca o convite, para o código antigo não servir de volta.
- Quando o dono sai, vira dono quem entrou primeiro. Se ele está sozinho, precisa excluir o servidor.
- Quem fica sem nenhum servidor ganha um "Meu servidor".
- Todo servidor mantém pelo menos um canal de texto.

Bancos de antes dos vários servidores são convertidos ao abrir: os canais e membros que já existiam vão para o primeiro
servidor. Copie `dados/orbital.db` antes de atualizar: a versão anterior do programa até abre o banco
convertido, mas mostra os canais de todos os servidores juntos, para todo mundo.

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

A captura nativa em `src-tauri/src/capture.rs` ainda não é chamada por esta interface: a tela é escolhida
pelo seletor do WebView2.

## Configurações

Abertas pela engrenagem: conta (nome e foto), voz e vídeo (microfone, volume e teste dele, redução de ruído,
cancelamento de eco, fone ou caixa de som, volume geral, qualidade da tela), volume por pessoa, notificações
e aparência (tema claro ou escuro e tamanho). Ficam salvas no aparelho, em `orbital-prefs`.

Iniciar com o Windows, abrir minimizado e fechar para a bandeja dependem de código no app e ainda não existem.
