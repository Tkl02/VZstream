# DStream

Aplicativo para compartilhar uma janela ou um monitor entre PCs com Windows 11. A interface segue as referências em `interface-reference`. Veja [DSTREAM-PROTOTIPO.md](DSTREAM-PROTOTIPO.md) para a arquitetura, o fluxo e os pontos de validação.

## Como funciona

- **Captura nativa.** O DStream lista os monitores e as janelas do Windows em um seletor próprio. O executável Rust `dstream-capture.exe` captura a fonte escolhida com Windows Graphics Capture e Direct3D 11, aplica os limites de resolução e FPS e entrega os quadros por um canal local.
- **Aplicativo.** O Electron inclui seu próprio Chromium para exibir a interface TypeScript e Tailwind, reproduzir a prévia e transmitir com WebRTC. O runtime incluído aumenta o tamanho do instalador.
- **Sessão.** O PC transmissor inicia o sinalizador Rust durante a live. O convite carrega o endereço, a porta, um identificador de oito caracteres, o token de acesso e a impressão digital do certificado. O espectador valida o certificado antes de enviar o token. A sala existe em memória, tem até dez vagas e desaparece ao encerrar a live. Cada espectador recebe o vídeo e, quando disponível, o áudio diretamente do transmissor por WebRTC sobre UDP.
- **Qualidade.** O botão **Qualidade de vídeo** abre os controles. A seleção manual oferece 480p, 720p, 1080p e QHD (1440p) a 30 ou 60 FPS. O modo automático parte de 720p30 e ajusta o perfil quando há estimativas disponíveis no WebRTC. A negociação de vídeo prefere H.264 e mantém os demais codecs compatíveis disponíveis. O encoder prioriza a nitidez e pode reduzir os FPS quando a conexão aperta. A prévia mostra as dimensões da captura e o player mostra as dimensões efetivamente recebidas. O player alinha a imagem aos pixels físicos do monitor. Em tela cheia, ele amplia o vídeo para ocupar o maior espaço possível, preservando a proporção. QHD aproveita uma fonte com pixels disponíveis até 2560 × 1440.
- **Áudio.** Monitores transmitem somente vídeo. Ao compartilhar uma janela, o DStream envia a imagem dela e o som do aplicativo. No Brave, todas as guias e janelas que usam a mesma árvore de processos entram no áudio, inclusive em segundo plano. Abrir outra janela mantém a transmissão com som. Aplicativos em processos independentes, como o Discord durante a transmissão do navegador, ficam fora. Para interromper o som, desmarque **Áudio da transmissão** no estúdio.

A codificação dedicada por hardware continua prevista na arquitetura.

## Executar no Windows 11

Para desenvolver, use Node.js 22.12 ou superior, Rust MSVC e as ferramentas C++ do Visual Studio. Na raiz do projeto, instale as dependências, compile o aplicativo e abra o DStream.

```powershell
npm.cmd ci
npm.cmd run dev
```

Clique em **Transmitir tela**, escolha um monitor ou janela no seletor e clique em **Compartilhar**. No estúdio, clique em **Copiar convite**. No PC do espectador, abra o DStream, cole o convite completo e clique em **Entrar**. No estúdio, **Janela de stream** controla a borda amarela da fonte. A borda começa ativa. Para desativá-la durante a live, o app solicita autorização ao Windows. A configuração do sistema fica em **Privacidade e segurança** nas permissões de borda de captura (`ms-settings:privacy-graphicscapturewithoutborder`).

Para trocar de fonte durante a live, abra **Configurações → Mudar tela**, escolha outro monitor ou janela e confirme em **Mudar tela**. A fonte atual continua ao vivo até a nova imagem ficar pronta. Cancelar ou escolher uma janela que foi fechada mantém a transmissão anterior. Os espectadores permanecem conectados com o mesmo convite. A troca preserva a qualidade, a borda e a preferência de mudo. Ao escolher um monitor, o áudio para.

Abrir o DStream novamente traz a janela existente para a frente e mantém a transmissão ativa. Ao clicar no **X**, a janela é recolhida para a área de notificação do Windows e a transmissão continua. Clique no ícone do DStream para reabrir a janela. Pelo botão direito do mouse, o menu oferece **Abrir DStream** e **Sair do DStream**. Se o ícone estiver oculto, procure-o na seta **˄** da barra de tarefas.

## Gerar o instalador

```powershell
npm.cmd run package:win
```

O instalador x64 é gerado na pasta `release`. Ele inclui o cliente, o runtime do Electron, o capturador Rust e o serviço de sinalização local.

## Atualizações pelo GitHub Releases

A versão instalada para Windows verifica o [GitHub Releases do VZstream](https://github.com/Tkl02/VZstream/releases) ao iniciar. Na tela inicial, o botão no canto inferior direito mostra a versão em uso. A borda verde indica que o aplicativo está atualizado. A vermelha indica que há uma atualização disponível. A borda fica neutra durante a consulta ou se a verificação falhar. Clique no botão para verificar novamente ou use **Verificar atualizações…** no menu da área de notificação. O DStream pede confirmação para baixar e para reiniciar. Quem está transmitindo precisa encerrar a live antes de instalar. Em desenvolvimento, o aplicativo permite consultar versões sem baixar ou instalar atualizações.

Para distribuir uma versão, atualize o número em `package.json` e `package-lock.json` com `npm version <versão> --no-git-tag-version`. Faça o commit e envie uma tag correspondente, como `v0.2.2`. O GitHub Actions gera e publica o instalador NSIS, o `.blockmap` e o `latest.yml` da mesma compilação. Versões locais anteriores à 0.2.2 precisam receber o primeiro instalador com atualizador uma vez. A partir daí, o app consegue buscar as próximas versões estáveis.

O comando `npm.cmd run package:win` também gera os três arquivos localmente. A consulta pública do aplicativo usa o repositório configurado no build.

## Testar entre computadores

Deixe **Endereço do convite** em branco para usar o modo automático. Ao iniciar a live, o DStream consulta o IP público por HTTPS e inclui esse endereço e o IP da rede local no mesmo convite. O espectador tenta ambos e entra pelo primeiro que apresentar o certificado correto. Se a consulta falhar, o estúdio indica que o convite vale para a rede local. A consulta envia apenas uma requisição de descoberta de IP. [API do ipify](https://www.ipify.org/)

O modo automático anuncia a porta TCP 8787. Em IPv4 com roteador NAT, o encaminhamento da porta TCP externa deve apontar para a TCP 8787 do PC transmissor. O firewall também precisa permitir o acesso ao sinalizador. Use **Endereço do convite** para substituir a detecção ou anunciar outra porta externa, no formato `IP:porta` ou `[IPv6]:porta`. Sob CGNAT, o encaminhamento no roteador doméstico pode ser insuficiente. [RFC sobre endereços compartilhados em CGNAT](https://www.rfc-editor.org/rfc/rfc6598)

Em convites para IP público, o WebRTC usa STUN para descobrir possíveis rotas diretas. O padrão é `stun:stun.cloudflare.com:3478`; `VITE_DSTREAM_STUN_URL` permite configurar outro servidor STUN antes de compilar a interface. A porta TCP 8787 é usada para sinalização. As portas UDP da mídia são negociadas pelo WebRTC. Se a rede bloquear a rota UDP direta, o espectador recebe uma mensagem de falha mesmo que a sinalização esteja acessível. [STUN da Cloudflare](https://developers.cloudflare.com/realtime/turn/) · [Transportes do WebRTC](https://www.rfc-editor.org/rfc/rfc8835.html)

O código de oito caracteres exibido no estúdio identifica a sala. O convite completo contém a credencial de acesso e deve ser compartilhado em um canal privado. Use dois clientes com suporte ao formato `DSTREAM1` durante o teste.
