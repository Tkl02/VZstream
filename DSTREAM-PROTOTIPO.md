# DStream — Especificação do protótipo


**Situação** A versão 0.2.6 reutiliza a janela aberta ao iniciar o DStream novamente e tem captura nativa de vídeo e áudio de aplicativos no Windows 11 e transporte de mídia direto por UDP. O anfitrião inicia a sinalização TLS durante a live e mantém a sala em memória.

## 1. Objetivo esperado

Permitir que uma pessoa compartilhe um monitor ou uma janela com até **10 espectadores** em PCs Windows 11. O mesmo aplicativo instalado por `.exe` serve para transmitir e assistir. O espectador cola o convite completo, clica em **Entrar** e acompanha a transmissão ao vivo assim que conecta. A experiência deve favorecer baixo atraso para que amigos possam reagir juntos em uma chamada no Discord.

Cada espectador recebe vídeo e, quando disponível, áudio diretamente do PC transmissor. O próprio anfitrião coordena a sessão e a conexão por um sinalizador local. O estado existe em memória durante a live. A primeira versão trabalha com mídia ao vivo, sem gravação, replay, contas, aprovação manual de entrada ou chamada de voz integrada.

## 2. Regras de funcionamento

| Recurso | Comportamento esperado |
| --- | --- |
| Monitor inteiro | Transmite somente a imagem do monitor selecionado. O controle de som permanece desabilitado. |
| Janela de aplicativo | Transmite somente a imagem da janela selecionada e o som do processo proprietário e de seus descendentes. Todas as guias e janelas do navegador que usam essa árvore entram no áudio. Abrir outra janela mantém o som ativo. |
| Mudar tela | No estúdio, troca o monitor ou a janela mantendo a sala, o convite, a duração e as conexões dos espectadores. Cancelar preserva a captura atual. |
| Outros aplicativos e microfone | O DStream não abre o microfone. A chamada do Discord e os outros aplicativos em árvores independentes ficam fora da captura ao transmitir o navegador. A reprodução local continua normal. |
| Entrada e saída | Qualquer pessoa com o convite válido pode entrar enquanto houver vaga. Quem entra vê o ponto atual da live. A saída de um espectador libera sua vaga. O convite perde a validade ao encerrar a transmissão. |
| Qualidade manual | Oferece 480p, 720p, 1080p e QHD (1440p) a 30 ou 60 FPS no pop-up de qualidade. O capturador preserva o formato da fonte e limita a saída a suas dimensões físicas. A taxa real de quadros também depende da fonte capturada e do PC. |
| Qualidade automática | Escolhe um perfil inicial e pode ajustar taxa de bits, resolução e FPS durante a live. A adaptação prioriza o atraso e mantém a sessão e o convite ativos. |
| Conexão UDP indisponível | O espectador recebe uma mensagem de falha e pode tentar novamente. A mídia usa uma rota direta por UDP em todas as tentativas. |

## 3. Arquitetura

```mermaid
flowchart LR
    W["Monitor ou janela selecionada"] -->|Windows Graphics Capture e D3D11| C["Capturador Rust"]
    A["Áudio do aplicativo selecionado"] -->|WASAPI por processo| C
    C -->|Quadros I420 e PCM por pipes locais| H["DStream Electron — transmissor"]
    H -->|WebRTC direto por UDP| V["DStream Electron — espectador"]
    H <-->|WSS local| S["Axum e rustls — PC do transmissor"]
    V <-->|WSS com certificado verificado| S
    H -. ICE/STUN .-> I["STUN para convites públicos"]
    V -. ICE/STUN .-> I
```

| Componente | Responsabilidade e tecnologia |
| --- | --- |
| Aplicativo | Electron com Chromium incluído, TypeScript, Vite e Tailwind. A interface tem um seletor próprio, prévia, qualidade, código, espectadores conectados e reprodução. O instalador NSIS inclui o aplicativo e o capturador Rust. [Modelo de processos do Electron](https://www.electronjs.org/docs/latest/tutorial/process-model) |
| Captura de vídeo | O executável Rust usa a crate `windows-capture`, Windows Graphics Capture e Direct3D 11 para enumerar e capturar monitores e janelas. A captura começa após o usuário confirmar a fonte no seletor do DStream. [Windows Graphics Capture](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture) · [windows-capture](https://docs.rs/windows-capture/latest/windows_capture/) |
| Ponte local | O processo principal do Electron abre o capturador, valida a fonte escolhida e troca comandos e quadros binários por pipes. O renderizador isolado recebe cada quadro por um `MessagePort`. A ponte solicita um quadro de vídeo por vez e recebe o PCM em um processo auxiliar, com um pedido de áudio pendente por vez para limitar a fila. [Canais de mensagens do Electron](https://www.electronjs.org/docs/latest/tutorial/message-ports) |
| Codificação e reprodução | O Chromium cria uma trilha de vídeo a partir dos quadros I420 e, para janelas, uma trilha de áudio a partir do PCM. Cada espectador recebe as trilhas disponíveis por uma conexão WebRTC direta sobre UDP e o player do DStream reproduz a mídia. [Recepção de trilhas no WebRTC](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/track_event) |
| Sinalização | O Electron inicia um processo Rust por live no PC de quem transmite. Axum e rustls escutam na porta TCP 8787 com um certificado efêmero. Os apps usam WSS para trocar SDP e ICE. O processo principal do Electron valida o certificado e encaminha mensagens ao renderizador por um canal IPC. [Conexões WebRTC e sinalização](https://webrtc.org/getting-started/peer-connections) |
| Atualização no Windows | O aplicativo instalado consulta as versões estáveis no GitHub Releases. O download e o reinício dependem da confirmação do usuário. O GitHub serve o instalador e os metadados de atualização. |

### Processamento de mídia

1. O capturador Rust controla dimensões, proporção e cadência antes de converter para I420. A versão 0.2 lê a textura da GPU para a memória do sistema. O custo de cópia, dimensionamento e conversão deve ser medido nos perfis de 30 e 60 FPS.
2. O renderizador cria uma trilha com os quadros. O ajuste de perfil altera os limites do capturador e do emissor WebRTC durante a mesma sessão. Cada conexão negocia e codifica via Chromium. O receptor alinha a imagem à grade física do monitor. Em janela, limita a exibição ao tamanho recebido ou ao espaço disponível. Em tela cheia, também amplia o vídeo até a borda permitida pela proporção da fonte.
3. Na próxima etapa, avaliar H.264 por Media Foundation e envio de mídia já codificada via Rust. O objetivo é reduzir cópias e reutilizar a codificação entre espectadores. [Media Foundation em baixa latência](https://learn.microsoft.com/en-us/windows/win32/medfound/mf-low-latency) · [Exemplos do webrtc-rs](https://github.com/webrtc-rs/webrtc/blob/master/examples/README.md)
4. Ao compartilhar uma janela, o capturador produz PCM estéreo a 48 kHz em blocos de 10 ms. O Electron cria uma faixa de áudio junto à faixa de vídeo e o Chromium negocia a codificação WebRTC, com Opus entre os codecs disponíveis. O espectador tem controle de volume e mudo.

### Seleção de áudio

- **Monitor.** O Electron inicia só o processo de vídeo. O capturador de áudio rejeita IDs de monitor e o renderizador cria somente uma trilha de vídeo.
- **Janela.** O capturador confere o identificador da janela (HWND) e o processo proprietário (PID). O [WASAPI](https://learn.microsoft.com/en-us/windows/win32/api/audioclientactivationparams/ns-audioclientactivationparams-audioclient_process_loopback_params) inclui o processo selecionado e seus descendentes. [Navegadores Chromium](https://chromium.googlesource.com/chromium/src/+/HEAD/media/audio/) podem compartilhar o serviço de áudio entre janelas. O Windows não fornece aqui uma separação das amostras por janela ou guia.
- **Várias janelas.** O DStream mantém o cliente de áudio aberto ao abrir e fechar outras janelas do aplicativo. O som das guias e janelas na mesma árvore é transmitido em conjunto. Uma instância independente fica fora, mesmo se usar o mesmo executável. O capturador confere se o processo ainda pertence à janela selecionada antes de enviar cada bloco.
- **Disponibilidade.** Em caso de falha do WASAPI, o capturador tenta reabrir o áudio do mesmo processo a cada 250 ms. Enquanto o áudio está indisponível ou silenciado, o emissor WebRTC suspende a faixa com [replaceTrack(null)](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpSender/replaceTrack) e mantém o vídeo. O sinalizador indica a disponibilidade do áudio aos espectadores.
- **Controles.** Quem transmite pode silenciar a faixa no estúdio. Quem assiste ajusta o volume do próprio player. O som da prévia fica silenciado para manter a audição local pela saída original do Windows.

## 4. Fluxo de execução

### Quem transmite

1. Abrir o DStream, preencher **Endereço do convite** se precisar anunciar um IP específico e clicar em **Transmitir tela**. Escolher a fonte e confirmar em **Compartilhar**.
2. O capturador Rust abre a fonte. Após o primeiro quadro, o DStream mostra a prévia e inicia a sinalização no próprio PC. Para janelas, o capturador de áudio inicia em paralelo. Se o Windows não conseguir abrir a fonte de áudio, o estúdio avisa e mantém a captura de vídeo. O modo **Automático** começa em 720p30, com opção de alterar o perfil no estúdio.
3. O sinalizador abre a porta TCP 8787, gera o certificado e cria as credenciais locais. O anfitrião comprova seu papel com um token separado, usado pela conexão de loopback.
4. O transmissor mantém o canal WSS aberto, clica em **Copiar convite** e compartilha o convite completo. A tela de transmissão mostra a fonte, a qualidade atual, o número de espectadores e o botão **Encerrar**.
5. Para cada entrada, o transmissor cria uma conexão WebRTC, negocia as trilhas pela API e envia a mídia diretamente assim que o caminho é estabelecido.
6. Para mudar a fonte durante a live, clicar em **Mudar tela**, selecionar outra fonte e confirmar. O Electron abre um segundo capturador de vídeo com o perfil e a preferência de borda atuais. A troca ocorre quando há um quadro completo e o renderizador está pronto para recebê-lo. O capturador anterior é encerrado nesse momento. Em caso de erro ou após oito segundos sem resposta, o DStream descarta a tentativa e mantém a fonte anterior.
7. A trilha de vídeo permanece a mesma. Cada conexão WebRTC reserva um emissor de áudio que fica sem trilha ao transmitir um monitor. Ao mudar para uma janela, o capturador de áudio abre o aplicativo correspondente e o emissor recebe a nova trilha quando disponível, respeitando o mudo manual.

### Quem assiste

1. Abrir o DStream, colar o convite completo e clicar em **Entrar**.
2. O aplicativo abre uma conexão TLS com o endereço do convite e compara o SHA-256 do certificado recebido com a impressão digital esperada. Após a verificação, envia o token. O sinalizador valida a credencial e a disponibilidade de vaga.
3. Os dois PCs trocam oferta, resposta e candidatos ICE pela API. Depois de confirmar o caminho direto, o espectador recebe o vídeo ao vivo e o áudio disponível. Um quadro-chave torna possível iniciar a reprodução no ponto atual da live.
4. Se o convite for inválido, a sala estiver cheia, a sessão acabar ou a conexão direta falhar, a interface indica o motivo. O espectador pode sair sem interferir nas outras conexões.

### Encerramento e recuperação

- Ao encerrar, o transmissor interrompe a captura, fecha as conexões e fecha o canal WSS. O serviço invalida o convite e informa aos espectadores conectados pelo canal de sinalização.
- Se o transmissor fechar inesperadamente, as conexões diretas param de receber mídia. O serviço usa a desconexão do canal WebSocket ou a expiração do heartbeat para fechar a sala e liberar as vagas.
- O sinalizador libera a vaga quando a conexão do espectador se encerra. O limite de dez inclui conexões ativas e entradas em negociação.
- Se a sinalização cair, o cliente encerra a sala. Cada nova live recebe um certificado, um identificador e credenciais novos.

## 5. Sessão, sinalização e qualidade automática

### Dados e protocolo

O convite começa com `DSTREAM1.` e codifica o IP, a porta anunciada, um endereço de rede local opcional, o número de sala de oito caracteres, o token de espectador de 128 bits e o SHA-256 do certificado em Base64URL. O formato facilita copiar e colar. Quem recebe o convite consegue ler seus campos, então o compartilhamento deve usar um canal privado. O token é gerado com aleatoriedade criptográfica, e o sinalizador guarda seu verificador SHA-256 em memória e compara em tempo constante.

- A credencial de controle é independente do token de espectador. O servidor aceita o papel de anfitrião pela interface de loopback e aplica limites a tentativas de entrada por IP e por sessão.
- O TLS autentica o sinalizador por meio da impressão digital entregue no convite. A mídia usa a criptografia do WebRTC e trafega diretamente entre os PCs por UDP. O app filtra candidatos persistidos no SDP e candidatos ICE enviados separadamente, e verifica o par selecionado antes de mostrar a transmissão. [Transportes do WebRTC](https://www.rfc-editor.org/rfc/rfc8835.html) · [Segurança do WebRTC](https://www.rfc-editor.org/rfc/rfc8827.html#section-6.5)
- No modo automático, o anfitrião consulta seu IP público por HTTPS e conserva um endereço de rede local no convite. O espectador tenta os endereços em paralelo e envia o token apenas pela primeira conexão com o certificado esperado. Se a descoberta falhar, o convite contém apenas o endereço local. O campo manual permite substituir o endereço ou anunciar outra porta externa. O roteador e o firewall precisam permitir que o espectador alcance a porta TCP 8787 do anfitrião. [API do ipify](https://www.ipify.org/) · [Sinalização e ICE](https://webrtc.org/getting-started/peer-connections)
### Escolha e ajuste do perfil

- Usar **720p30 como ponto de partida do primeiro ensaio**. Para o modo automático, estimar a capacidade com os sinais de rede disponíveis após conectar. Em caso de congestionamento persistente, reduzir primeiro a taxa de bits e depois baixar o perfil, por exemplo de 60 para 30 FPS ou de 720p para 480p. Subir de novo em etapas após um período estável.
- Observar número de espectadores, taxa efetiva de envio, perda, RTT e sinais de congestionamento por conexão. Como todos recebem quadros da mesma captura, o ajuste de resolução e FPS afeta todos os espectadores. Verificar se é possível manter o perfil quando apenas um espectador tem uma conexão instável, sem acumular fila na conexão dele. [Estatísticas do WebRTC](https://developer.mozilla.org/en-US/docs/Web/API/RTCStatsReport)
- Dimensionar a qualidade pelo **upload agregado**. Dez conexões a 3 Mb/s cada consomem aproximadamente 30 Mb/s de vídeo, além de áudio e sobrecarga. O limite de dez espectadores é uma meta de capacidade. A maior combinação de resolução e FPS depende do PC, do conteúdo e das redes envolvidas.

## 6. Etapas e critérios de validação

| Etapa | Ensaio | Resultado esperado |
| --- | --- | --- |
| 1. Monitor | Compartilhar cada monitor com vídeo e chamada do Discord tocando. | Há somente uma trilha de vídeo. O espectador vê “Sem áudio”. |
| 2. Áudio de aplicativo | Tocar sons distintos em duas guias do Brave, em uma segunda janela do mesmo processo e em outro aplicativo. Abrir e fechar essa segunda janela durante a live e testar o mudo manual. | O espectador vê apenas a janela selecionada e ouve as duas guias e a segunda janela enquanto aberta. O outro aplicativo fica fora. O som continua sem pausa ou aviso e respeita o mudo manual. |
| 3. Live entre dois PCs | Executar o aplicativo em desenvolvimento em dois PCs Windows 11, testar 720p30 na rede local e repetir entre redes diferentes com um endereço acessível. Entrar após o início e testar um convite encerrado. | O espectador chega ao ao vivo com áudio e vídeo sincronizados. Um convite encerrado é recusado. As estatísticas confirmam um par ICE direto por UDP, e a sinalização carrega somente mensagens de controle. |
| 4. Adaptação | Reduzir o upload disponível durante uma live em modo automático e depois restaurá-lo. Exercitar os perfis manuais de 30 e 60 FPS nas resoluções previstas, conforme o hardware. | O perfil automático se ajusta durante a live, sem trocar o convite ou provocar reconexão manual. A fila permanece limitada, e os perfis manuais aplicam os limites selecionados. |
| 5. Troca de fonte | Conectar um espectador e alternar entre monitor, duas janelas com sons distintos e monitor. Cancelar uma troca e fechar a nova janela antes de confirmar outra. | A imagem e o áudio acompanham a fonte sem reconexão. O convite, a duração, o perfil e o mudo permanecem. Cancelamento e falha preservam a transmissão anterior. |
| 6. Capacidade e falhas | Conectar dez espectadores em um perfil que caiba no upload, testar uma 11ª entrada, simular redes sem rota direta e encerrar o transmissor abruptamente. | Dez vagas podem ser usadas, a 11ª entrada recebe aviso de sala cheia, a falha de rota direta é visível e a sessão expira após a perda do transmissor. |

Para o ensaio inicial, usar um contador visível na origem e na reprodução e medir o atraso de ponta a ponta. Registrar mediana e percentil 95 do atraso, diferença entre áudio e imagem, quadros descartados, taxa real de quadros, upload, CPU, GPU e memória. **Meta inicial proposta para calibração** de até 500 ms no percentil 95 em 720p30 com um espectador, conexão direta estável e upload com folga. Registrar o resultado real e repetir com mais espectadores antes de estabelecer um limite de desempenho para lançamento.

## 7. Decisões de implementação a confirmar no protótipo

- **Compatibilidade do motor.** Medir o custo da captura nativa e das cópias locais. Validar mudança de perfil, feedback de congestionamento e o caminho futuro com H.264 de baixa latência. Os testes definem se o conjunto inicial de bibliotecas atende ao projeto.
- **Qualidade e capacidade.** Os perfis intermediários, o ponto de partida em 720p30 e a meta numérica de atraso são escolhas de planejamento. A disponibilidade de 1080p60 para dez espectadores depende dos resultados medidos. O limite de 60 FPS fica para revisão após os testes.
