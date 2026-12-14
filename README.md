# DStream

Aplicativo para compartilhar uma janela ou um monitor entre PCs com Windows 11. A interface segue as referências em `interface-reference`. Veja [DSTREAM-PROTOTIPO.md](DSTREAM-PROTOTIPO.md) para a arquitetura, o fluxo e os pontos de validação.

## Como funciona

- **Captura nativa.** O DStream lista os monitores e as janelas do Windows em um seletor próprio. O executável Rust `dstream-capture.exe` captura a fonte escolhida com Windows Graphics Capture e Direct3D 11, aplica os limites de resolução e FPS e entrega os quadros por um canal local.
- **Aplicativo.** O Electron inclui seu próprio Chromium para exibir a interface TypeScript e Tailwind, reproduzir a prévia e transmitir com WebRTC. O runtime incluído aumenta o tamanho do instalador.
- **Sessão.** O serviço Rust com Axum mantém as salas em memória e encaminha mensagens de sinalização. No modo local, o aplicativo inicia o serviço automaticamente antes de transmitir ou entrar. Cada espectador recebe o vídeo e o áudio diretamente do PC transmissor. O código de 16 caracteres dá acesso a até dez vagas e expira ao encerrar a live.
- **Qualidade.** O botão **Qualidade de vídeo** abre os controles. A seleção manual oferece 480p, 720p, 1080p e QHD (1440p) a 30 ou 60 FPS. O modo automático parte de 720p30 e ajusta o perfil quando há estimativas disponíveis no WebRTC. A negociação de vídeo prefere H.264 e mantém os demais codecs compatíveis disponíveis. O encoder prioriza a nitidez e pode reduzir os FPS quando a conexão aperta. A prévia mostra as dimensões da captura e o player mostra as dimensões efetivamente recebidas. O player alinha a imagem aos pixels físicos do monitor. Em tela cheia, ele amplia o vídeo para ocupar o maior espaço possível, preservando a proporção. QHD aproveita uma fonte com pixels disponíveis até 2560 × 1440.

- **Áudio.** Ao compartilhar um monitor, o DStream mistura os aplicativos com áudio ativo e exclui o Discord desktop. Ao compartilhar uma janela, inclui o áudio da árvore de processos do aplicativo, inclusive outras abas do Chrome. O estúdio pode silenciar a transmissão, e o espectador controla seu próprio volume. Sons de sessões sem processo identificável não entram na mistura do monitor.

O MongoDB e a codificação dedicada por hardware continuam previstos na arquitetura.

## Executar no Windows 11

Para desenvolver, use Node.js 22.12 ou superior, Rust MSVC e as ferramentas C++ do Visual Studio. Na raiz do projeto, instale as dependências, compile o aplicativo e abra a primeira instância.

```powershell
npm.cmd ci
npm.cmd run dev
```

Clique em **Transmitir tela**, escolha um monitor ou janela no seletor e clique em **Compartilhar**. Em outro terminal, execute `npm.cmd start` para abrir uma segunda instância sem recompilar. Cole o código nessa instância e clique em **Entrar**. Ao testar um monitor no mesmo PC, você pode silenciar o player do espectador para evitar que o som dele volte para a captura. No estúdio, **Janela de stream** controla a borda amarela da fonte. A borda começa ativa. Para desativá-la durante a live, o app solicita autorização ao Windows. A configuração do sistema fica em **Privacidade e segurança** nas permissões de borda de captura (`ms-settings:privacy-graphicscapturewithoutborder`).

Ao clicar no **X**, a janela é recolhida para a área de notificação do Windows e a transmissão continua. Clique no ícone do DStream para reabrir a janela. Pelo botão direito do mouse, o menu oferece **Abrir DStream** e **Sair do DStream**. Se o ícone estiver oculto, procure-o na seta **˄** da barra de tarefas.

## Gerar o instalador

```powershell
npm.cmd run package:win
```

O instalador x64 é gerado na pasta `release`. Ele inclui o cliente, o runtime do Electron, o capturador Rust e o serviço de sinalização local.

## Atualizações pelo GitHub Releases

A versão instalada para Windows verifica o [GitHub Releases do VZstream](https://github.com/Tkl02/VZstream/releases) ao iniciar. Também é possível clicar com o botão direito no ícone da área de notificação e escolher **Verificar atualizações…**. O DStream pede confirmação para baixar e para reiniciar. Quem está transmitindo precisa encerrar a live antes de instalar. O modo de desenvolvimento mantém a consulta desativada.

Para distribuir uma versão, atualize o número em `package.json` e `package-lock.json` com `npm version <versão> --no-git-tag-version`. Faça o commit e envie uma tag correspondente, como `v0.2.2`. O GitHub Actions gera e publica o instalador NSIS, o `.blockmap` e o `latest.yml` da mesma compilação. Versões locais anteriores à 0.2.2 precisam receber o primeiro instalador com atualizador uma vez. A partir daí, o app consegue buscar as próximas versões estáveis.

O comando `npm.cmd run package:win` também gera os três arquivos localmente. A consulta pública do aplicativo usa o repositório configurado no build.

## Testar entre computadores

O cliente usa `ws://127.0.0.1:8787/ws` por padrão para duas instâncias no mesmo PC. As instâncias compartilham o serviço local na porta 8787, que encerra ao ficar cerca de um minuto sem salas. Em caso de conflito de porta, a interface informa o problema antes de iniciar a captura. Para testar em máquinas diferentes, configure ambos os clientes com o mesmo endereço `wss://` antes de compilar a interface ou gerar o instalador.

| Variável | Uso |
| --- | --- |
| `VITE_DSTREAM_SIGNAL_URL` | Endpoint de sinalização do cliente, por exemplo `wss://sinal.exemplo.com/ws`. |
| `VITE_DSTREAM_STUN_URL` | Endereço `stun:` opcional para descobrir caminhos diretos através de NAT. |
| `DSTREAM_BIND` | Endereço de escuta do serviço Rust. O padrão é `127.0.0.1:8787`. |
| `DSTREAM_ALLOWED_ORIGINS` | Origens aceitas pelo WebSocket, separadas por vírgula. O padrão aceita `app://dstream` e o Vite local. |

Para um ensaio remoto, execute a sinalização separadamente com `cargo run --locked --manifest-path signaling/Cargo.toml` no host escolhido e exponha seu endpoint por um proxy HTTPS com WebSocket. A conexão pode falhar quando as redes dos participantes exigem retransmissão.
