# DStream

Aplicativo para compartilhar uma janela ou um monitor entre PCs com Windows 11. A interface segue as referências em `interface-reference`. Veja [DSTREAM-PROTOTIPO.md](DSTREAM-PROTOTIPO.md) para a arquitetura, o fluxo e os pontos de validação.

## Como funciona

- **Captura nativa.** O DStream lista os monitores e as janelas do Windows em um seletor próprio. O executável Rust `dstream-capture.exe` captura a fonte escolhida com Windows Graphics Capture e Direct3D 11, aplica os limites de resolução e FPS e entrega os quadros por um canal local.
- **Aplicativo.** O Electron inclui seu próprio Chromium para exibir a interface TypeScript e Tailwind, reproduzir a prévia e transmitir com WebRTC. O runtime incluído aumenta o tamanho do instalador.
- **Sessão.** A Cloudflare ajuda os PCs a se encontrarem pelo convite e a negociar uma rota UDP com STUN. Vídeo, áudio e comandos seguem diretamente por WebRTC, sem TURN. O espectador fecha o WebSocket após a confirmação da conexão. O transmissor mantém um WebSocket apenas para aceitar novas entradas. O limite de dez espectadores é aplicado pelo transmissor.
- **Qualidade.** O botão **Qualidade de vídeo** abre os controles. Cada transmissão começa em **720p a 30 FPS**. Você pode escolher 480p, 720p, 1080p ou QHD (1440p) a 30 ou 60 FPS. Para voltar a 720p a 30 FPS, selecione **Padrão** e clique em **Aplicar qualidade**. A negociação de vídeo prefere H.264 e mantém os demais codecs compatíveis disponíveis. No modo manual, o DStream preserva as dimensões capturadas e o WebRTC adapta a taxa de bits por espectador. Com pouca banda, a nitidez ou o FPS podem cair. A prévia mostra as dimensões da captura e o player mostra as dimensões recebidas e a média de FPS exibidos nos últimos dois segundos. Imagens estáticas podem apresentar poucos FPS. O player alinha a imagem aos pixels físicos do monitor. Em tela cheia, ele amplia o vídeo para ocupar o maior espaço possível, preservando a proporção. A barra inferior se oculta após dois segundos de inatividade em tela cheia e volta ao mover o cursor ou usar o teclado. QHD aproveita uma fonte com pixels disponíveis até 2560 × 1440.
- **Áudio.** Monitores transmitem somente vídeo. Ao compartilhar uma janela, o DStream envia a imagem dela e o som do aplicativo. No Brave, todas as guias e janelas que usam a mesma árvore de processos entram no áudio, inclusive em segundo plano. Abrir outra janela mantém a transmissão com som. Aplicativos em processos independentes, como o Discord durante a transmissão do navegador, ficam fora. Para interromper o som, desmarque **Áudio da transmissão** no estúdio.

A codificação dedicada por hardware continua prevista na arquitetura.

## Organização da interface

- `src/main.ts` coordena as telas e o ciclo de vida da sessão.
- `src/studio/` reúne a seleção e a aplicação da qualidade.
- `src/player/` reúne os controles de tela cheia, áudio e dimensionamento do vídeo.
- `src/ui/` contém utilitários de interface compartilhados.
- `src/stream.ts` gerencia as conexões WebRTC e `src/capture.ts` integra o capturador nativo.

Use `npm run test:player` para testar a seleção de qualidade e a barra de tela cheia no Electron.

## Executar no Windows 11

Para usar a sinalização online, siga [Configurar a Cloudflare](CLOUDFLARE.md) antes de abrir uma sala. Para desenvolver, use Node.js 24 ou 26, Rust MSVC e as ferramentas C++ do Visual Studio. Na raiz do projeto, instale as dependências, compile o aplicativo e abra o DStream.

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

O instalador x64 é gerado na pasta `release`. Ele inclui o cliente, o runtime do Electron, o capturador Rust e o endereço público do Worker. O sinalizador local e os módulos antigos de roteador ficam fora do instalador.

## Atualizações pelo GitHub Releases

A versão instalada para Windows verifica o [GitHub Releases do VZstream](https://github.com/Tkl02/VZstream/releases) ao iniciar. Na tela inicial, o botão no canto inferior direito mostra a versão em uso. A borda verde indica que o aplicativo está atualizado. A vermelha indica que há uma atualização disponível. A borda fica neutra durante a consulta ou se a verificação falhar. Clique no botão para verificar novamente ou use **Verificar atualizações…** no menu da área de notificação. O DStream pede confirmação para baixar e para reiniciar. Quem está transmitindo precisa encerrar a live antes de instalar. Em desenvolvimento, o aplicativo permite consultar versões sem baixar ou instalar atualizações.

Para distribuir uma versão, atualize o número em `package.json` e `package-lock.json` com `npm version <versão> --no-git-tag-version`. Faça o commit e envie uma tag correspondente, como `v0.2.2`. O GitHub Actions gera e publica o instalador NSIS, o `.blockmap` e o `latest.yml` da mesma compilação. Versões locais anteriores à 0.2.2 precisam receber o primeiro instalador com atualizador uma vez. A partir daí, o app consegue buscar as próximas versões estáveis.

O comando `npm.cmd run package:win` também gera os três arquivos localmente. A consulta pública do aplicativo usa o repositório configurado no build.

## Testar entre computadores

Use o mesmo instalador e o convite completo **DSTREAM4**. O número de oito caracteres serve para identificar a sala. Quem receber o convite pode repassá-lo. Em **Gerenciar acesso**, desconectar um espectador libera a vaga. **Revogar convite e desconectar todos** invalida a credencial anterior e mantém a captura ativa.

Em **Gerenciar acesso → Fechar novas entradas**, o transmissor fecha também seu WebSocket e mantém os espectadores atuais conectados. **Reabrir entradas** gera um convite novo. Se a sinalização cair, o app tenta reabrir as entradas automaticamente. Compartilhe o novo convite para novas conexões. Enquanto a rota direta funcionar, a sessão e os controles continuam disponíveis mesmo sem o Worker.

O app usa STUN e só aceita mídia direta por UDP. Se a rede bloquear o P2P, a entrada pode falhar mesmo que a sinalização esteja funcionando. Consulte o [guia de configuração, limites e testes](CLOUDFLARE.md).
