# DStream — Especificação do protótipo


**Situação** O DStream reutiliza a janela aberta ao iniciar o DStream novamente e tem captura nativa de vídeo e áudio de aplicativos no Windows 11 e transporte de mídia direto por UDP. Um Worker da Cloudflare coordena as entradas. Cada sessão estabelecida funciona diretamente entre os PCs.

## 1. Objetivo esperado

Permitir que uma pessoa compartilhe um monitor ou uma janela com até **10 espectadores** em PCs Windows 11. O mesmo aplicativo instalado por `.exe` serve para transmitir e assistir. O espectador cola o convite completo, clica em **Entrar** e acompanha a transmissão ao vivo assim que conecta. A experiência deve favorecer baixo atraso para que amigos possam reagir juntos em uma chamada no Discord.

Cada espectador recebe vídeo e, quando disponível, áudio diretamente do PC transmissor. Cada sala usa um Durable Object com estado vinculado aos WebSockets. A primeira versão trabalha com mídia ao vivo, sem gravação, replay, contas, aprovação manual de entrada ou chamada de voz integrada.

## 2. Regras de funcionamento

| Recurso | Comportamento esperado |
| --- | --- |
| Monitor inteiro | Transmite somente a imagem do monitor selecionado. O controle de som permanece desabilitado. |
| Janela de aplicativo | Transmite somente a imagem da janela selecionada e o som do processo proprietário e de seus descendentes. Todas as guias e janelas do navegador que usam essa árvore entram no áudio. Abrir outra janela mantém o som ativo. |
| Mudar tela | No estúdio, troca o monitor ou a janela mantendo a sala, o convite, a duração e as conexões dos espectadores. Cancelar preserva a captura atual. |
| Outros aplicativos e microfone | O DStream não abre o microfone. A chamada do Discord e os outros aplicativos em árvores independentes ficam fora da captura ao transmitir o navegador. A reprodução local continua normal. |
| Entrada e saída | Qualquer pessoa com o convite válido pode entrar enquanto houver vaga. Quem entra vê o ponto atual da live. A saída de um espectador libera sua vaga. O convite perde a validade ao encerrar a transmissão. |
| Qualidade manual | Oferece 480p, 720p, 1080p e QHD (1440p) a 30 ou 60 FPS no pop-up de qualidade. O capturador preserva o formato da fonte e limita a saída a suas dimensões físicas. A taxa real de quadros também depende da fonte capturada e do PC. |
| Qualidade padrão | Cada transmissão começa em 720p a 30 FPS. A opção Padrão restaura essa seleção ao aplicar. |
| Conexão UDP indisponível | O espectador recebe uma mensagem de falha e pode tentar novamente. A mídia usa uma rota direta por UDP em todas as tentativas. |

## 3. Arquitetura

```mermaid
flowchart LR
    W["Monitor ou janela selecionada"] -->|Windows Graphics Capture e D3D11| C["Capturador Rust"]
    A["Áudio do aplicativo selecionado"] -->|WASAPI por processo| C
    C -->|Quadros I420 e PCM por pipes locais| H["DStream Electron — transmissor"]
    H <-->|WebRTC direto por UDP com mídia e controle| V["DStream Electron — espectador"]
    H <-->|WSS para novas entradas| S["Cloudflare Worker e Durable Object"]
    V <-->|WSS durante a entrada| S
    H -. ICE .-> R["STUN da Cloudflare"]
    V -. ICE .-> R
```

| Componente | Responsabilidade e tecnologia |
| --- | --- |
| Aplicativo | Electron com Chromium incluído, TypeScript, Vite e Tailwind. A interface tem um seletor próprio, prévia, qualidade, código, espectadores conectados e reprodução. O instalador NSIS inclui o aplicativo e o capturador Rust. [Modelo de processos do Electron](https://www.electronjs.org/docs/latest/tutorial/process-model) |
| Captura de vídeo | O executável Rust usa a crate `windows-capture`, Windows Graphics Capture e Direct3D 11 para enumerar e capturar monitores e janelas. A captura começa após o usuário confirmar a fonte no seletor do DStream. [Windows Graphics Capture](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture) · [windows-capture](https://docs.rs/windows-capture/latest/windows_capture/) |
| Ponte local | O processo principal do Electron abre o capturador, valida a fonte escolhida e troca comandos e quadros binários por pipes. O renderizador isolado recebe cada quadro por um `MessagePort`. A ponte solicita um quadro de vídeo por vez e recebe o PCM em um processo auxiliar, com um pedido de áudio pendente por vez para limitar a fila. [Canais de mensagens do Electron](https://www.electronjs.org/docs/latest/tutorial/message-ports) |
| Codificação e reprodução | O Chromium cria uma trilha de vídeo a partir dos quadros I420 e, para janelas, uma trilha de áudio a partir do PCM. Cada espectador recebe as trilhas disponíveis por uma conexão WebRTC direta sobre UDP e o player do DStream reproduz a mídia. [Recepção de trilhas no WebRTC](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/track_event) |
| Sinalização | O processo principal mantém o WebSocket de saída para o Worker configurado no build. Os clientes cifram SDP e ICE. O Durable Object encaminha as mensagens de negociação. O transmissor gerencia os espectadores localmente. |
| Atualização no Windows | O aplicativo instalado consulta as versões estáveis no GitHub Releases. O download e o reinício dependem da confirmação do usuário. O GitHub serve o instalador e os metadados de atualização. |

### Processamento de mídia

1. O capturador Rust controla dimensões, proporção e cadência antes de converter para I420. O capturador reutiliza uma textura de leitura Direct3D por fonte e tamanho. A escrita no canal local ocorre em uma thread separada. O Electron antecipa um quadro e suspende novos pedidos enquanto o renderizador estiver ocupado. A captura tolera até 2 ms de adiantamento e reinicia a cadência após pausas longas. Para alinhar uma janela ao formato I420 ou ao limite do perfil, o capturador pode cortar até dois pixels das bordas direita e inferior, preservando os pixels restantes sem interpolação.
2. O renderizador cria uma trilha com os quadros. O ajuste de perfil altera os limites do capturador e do emissor WebRTC durante a mesma sessão. Cada conexão negocia e codifica via Chromium. O receptor alinha a imagem à grade física do monitor. Em janela, limita a exibição ao tamanho recebido ou ao espaço disponível. Em tela cheia, também amplia o vídeo até a borda permitida pela proporção da fonte. Após dois segundos de inatividade em tela cheia, a barra inferior se oculta. Mover o cursor ou usar o teclado volta a exibi-la.
3. Na próxima etapa, avaliar H.264 por Media Foundation e envio de mídia já codificada via Rust. O objetivo é reduzir cópias e reutilizar a codificação entre espectadores. [Media Foundation em baixa latência](https://learn.microsoft.com/en-us/windows/win32/medfound/mf-low-latency) · [Exemplos do webrtc-rs](https://github.com/webrtc-rs/webrtc/blob/master/examples/README.md)
4. Ao compartilhar uma janela, o capturador produz PCM estéreo a 48 kHz em blocos de 10 ms. O Electron cria uma faixa de áudio junto à faixa de vídeo e o Chromium negocia a codificação WebRTC, com Opus entre os codecs disponíveis. O espectador tem controle de volume e mudo.

### Seleção de áudio

- **Monitor.** O Electron inicia só o processo de vídeo. O capturador de áudio rejeita IDs de monitor e o renderizador cria somente uma trilha de vídeo.
- **Janela.** O capturador confere o identificador da janela (HWND) e o processo proprietário (PID). O [WASAPI](https://learn.microsoft.com/en-us/windows/win32/api/audioclientactivationparams/ns-audioclientactivationparams-audioclient_process_loopback_params) inclui o processo selecionado e seus descendentes. [Navegadores Chromium](https://chromium.googlesource.com/chromium/src/+/HEAD/media/audio/) podem compartilhar o serviço de áudio entre janelas. O Windows não fornece aqui uma separação das amostras por janela ou guia.
- **Várias janelas.** O DStream mantém o cliente de áudio aberto ao abrir e fechar outras janelas do aplicativo. O som das guias e janelas na mesma árvore é transmitido em conjunto. Uma instância independente fica fora, mesmo se usar o mesmo executável. O capturador confere se o processo ainda pertence à janela selecionada antes de enviar cada bloco.
- **Disponibilidade.** Em caso de falha do WASAPI, o capturador tenta reabrir o áudio do mesmo processo a cada 250 ms. Enquanto o áudio está indisponível ou silenciado, o emissor WebRTC suspende a faixa com [replaceTrack(null)](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpSender/replaceTrack) e mantém o vídeo. O transmissor informa a disponibilidade do áudio pelo canal de dados WebRTC.
- **Controles.** Quem transmite pode silenciar a faixa no estúdio. Quem assiste ajusta o volume do próprio player. O som da prévia fica silenciado para manter a audição local pela saída original do Windows.

## 4. Fluxo de execução

### Quem transmite

1. Abrir o DStream, clicar em **Transmitir tela**. Escolher a fonte e confirmar em **Compartilhar**.
2. O capturador Rust abre a fonte. Após o primeiro quadro, o DStream mostra a prévia e abre a sala no Worker. Para janelas, o capturador de áudio inicia em paralelo. Se o Windows não conseguir abrir a fonte de áudio, o estúdio avisa e mantém a captura de vídeo. O modo **Automático** começa em 720p30, com opção de alterar o perfil no estúdio.
3. O cliente gera a credencial aleatória e recebe do Worker o identificador da sessão. O estúdio disponibiliza o convite completo.
4. O transmissor mantém o canal WSS aberto para novas entradas, clica em **Copiar convite** e compartilha o convite completo. A tela de transmissão mostra a fonte, a qualidade atual, o número de espectadores e o botão **Encerrar**.
5. Para cada entrada, o transmissor cria uma conexão WebRTC, negocia as trilhas pela API e envia a mídia diretamente assim que o caminho é estabelecido.
6. Para mudar a fonte durante a live, clicar em **Mudar tela**, selecionar outra fonte e confirmar. O Electron abre um segundo capturador de vídeo com o perfil e a preferência de borda atuais. A troca ocorre quando há um quadro completo e o renderizador está pronto para recebê-lo. O capturador anterior é encerrado nesse momento. Em caso de erro ou após oito segundos sem resposta, o DStream descarta a tentativa e mantém a fonte anterior.
7. A trilha de vídeo permanece a mesma. Cada conexão WebRTC reserva um emissor de áudio que fica sem trilha ao transmitir um monitor. Ao mudar para uma janela, o capturador de áudio abre o aplicativo correspondente e o emissor recebe a nova trilha quando disponível, respeitando o mudo manual.

### Quem assiste

1. Abrir o DStream, colar o convite completo e clicar em **Entrar**.
2. O espectador valida o convite e abre uma conexão WSS com o Worker configurado. O serviço verifica a prova de admissão e a vaga. O anfitrião autentica a primeira mensagem antes de iniciar a negociação de mídia.
3. Os dois PCs trocam oferta, resposta e candidatos ICE pela API. Depois de confirmar o caminho direto pelo canal de dados WebRTC, o espectador fecha o WSS e recebe o vídeo ao vivo e o áudio disponível. Um quadro-chave torna possível iniciar a reprodução no ponto atual da live.
4. Se o convite for inválido, a sala estiver cheia, a sessão acabar ou a conexão direta falhar, a interface indica o motivo. O espectador pode sair sem interferir nas outras conexões.

### Encerramento e recuperação

- Ao encerrar, o transmissor interrompe a captura, envia o comando de término pelo canal de dados e fecha as conexões. A revogação também funciona localmente com o Worker indisponível.
- Se o transmissor fechar inesperadamente, as conexões diretas param de receber mídia. O serviço usa a desconexão do canal WebSocket ou a expiração do heartbeat para fechar a sala e liberar as vagas.
- O transmissor libera a vaga ao encerrar a conexão P2P. O limite de dez inclui conexões ativas e entradas em negociação. A perda do WSS interrompe novas entradas e preserva as conexões diretas. A reabertura gera um convite novo.
- O transmissor pode reiniciar a negociação ICE duas vezes durante a entrada, inclusive quando ela fica em verificação sem indicar falha.
- Se a conexão de mídia estabelecida cair e não voltar em 15 segundos, o espectador pode tentar entrar de novo se o convite ainda for válido e o Worker estiver acessível. A nova entrada também é possível quando a negociação inicial expira e os dois PCs anunciaram STUN, mas nenhum teste ou resposta UDP chegou ao espectador. Há uma tentativa de reentrada por falha de mídia, limitada pelo histórico recente de reconexões. O encerramento explícito da sala ou a remoção pelo anfitrião não dispara reentrada.
- O diagnóstico informa os tipos de rota e os totais dos pares ICE disponíveis no momento da falha. A ausência de respostas não identifica qual das redes causou a interrupção.

## 5. Sessão, sinalização e qualidade

### Dados e protocolo

O convite DSTREAM4 contém o identificador aleatório da sala, o identificador da geração do convite e um segredo de 256 bits. Uma prova derivada do segredo é enviada ao Worker. A chave de mídia do WebRTC é negociada pelos clientes, e as mensagens de negociação são cifradas com AES-256-GCM, chaves separadas por conexão e sentido e controle de sequência. O anfitrião pode trocar o segredo e desconectar todos sem interromper a captura.

O aplicativo usa STUN para descoberta de rotas, filtra candidatos ICE e verifica o par UDP escolhido antes de exibir a mídia. Não há TURN nem mapeamento de portas pelo app. Consulte [implantação e limites](CLOUDFLARE.md).

### Escolha e ajuste do perfil

- Manter o perfil escolhido até o transmissor aplicar outra qualidade. O WebRTC ajusta a taxa de bits por conexão conforme a rede.
- Observar número de espectadores, taxa efetiva de envio, perda, RTT e sinais de congestionamento por conexão. Como todos recebem quadros da mesma captura, o ajuste de resolução e FPS afeta todos os espectadores. O emissor prioriza a resolução, com escala 1 e teto de 27,9 Mb/s para QHD60. [Estatísticas do WebRTC](https://developer.mozilla.org/en-US/docs/Web/API/RTCStatsReport)
- Dimensionar a qualidade pelo **upload agregado**. Dez conexões a 3 Mb/s cada consomem aproximadamente 30 Mb/s de vídeo, além de áudio e sobrecarga. O limite de dez espectadores é uma meta de capacidade. A maior combinação de resolução e FPS depende do PC, do conteúdo e das redes envolvidas.

## 6. Etapas e critérios de validação

| Etapa | Ensaio | Resultado esperado |
| --- | --- | --- |
| 1. Monitor | Compartilhar cada monitor com vídeo e chamada do Discord tocando. | Há somente uma trilha de vídeo. O espectador vê “Sem áudio”. |
| 2. Áudio de aplicativo | Tocar sons distintos em duas guias do Brave, em uma segunda janela do mesmo processo e em outro aplicativo. Abrir e fechar essa segunda janela durante a live e testar o mudo manual. | O espectador vê apenas a janela selecionada e ouve as duas guias e a segunda janela enquanto aberta. O outro aplicativo fica fora. O som continua sem pausa ou aviso e respeita o mudo manual. |
| 3. Live entre dois PCs | Executar o aplicativo em desenvolvimento em dois PCs Windows 11, testar 720p30 na rede local e repetir entre redes diferentes com um endereço acessível. Entrar após o início e testar um convite encerrado. | O espectador chega ao ao vivo com áudio e vídeo sincronizados. Um convite encerrado é recusado. As estatísticas confirmam um par ICE direto por UDP, e a sinalização se limita à entrada. |
| 4. Qualidade | Iniciar a transmissão, aplicar QHD60 e voltar ao padrão. Variar a banda disponível. | A sessão começa e volta a 720p30. A variação de banda preserva o perfil escolhido. |
| 5. Troca de fonte | Conectar um espectador e alternar entre monitor, duas janelas com sons distintos e monitor. Cancelar uma troca e fechar a nova janela antes de confirmar outra. | A imagem e o áudio acompanham a fonte sem reconexão. O convite, a duração, o perfil e o mudo permanecem. Cancelamento e falha preservam a transmissão anterior. |
| 6. Capacidade e falhas | Conectar dez espectadores em um perfil que caiba no upload, testar uma 11ª entrada, simular redes sem rota direta e encerrar o transmissor abruptamente. | Dez vagas podem ser usadas, a 11ª entrada recebe aviso de sala cheia, a falha de rota direta é visível e a sessão expira após a perda do transmissor. |

Para o ensaio inicial, usar um contador visível na origem e na reprodução e medir o atraso de ponta a ponta. Registrar mediana e percentil 95 do atraso, diferença entre áudio e imagem, quadros descartados, taxa real de quadros, upload, CPU, GPU e memória. **Meta inicial proposta para calibração** de até 500 ms no percentil 95 em 720p30 com um espectador, conexão direta estável e upload com folga. Registrar o resultado real e repetir com mais espectadores antes de estabelecer um limite de desempenho para lançamento.

## 7. Decisões de implementação a confirmar no protótipo

- **Compatibilidade do motor.** Medir o custo da captura nativa e das cópias locais. Validar mudança de perfil, feedback de congestionamento e o caminho futuro com H.264 de baixa latência. Os testes definem se o conjunto inicial de bibliotecas atende ao projeto.
- **Qualidade e capacidade.** Os perfis intermediários, o ponto de partida em 720p30 e a meta numérica de atraso são escolhas de planejamento. A disponibilidade de 1080p60 para dez espectadores depende dos resultados medidos. O limite de 60 FPS fica para revisão após os testes.
