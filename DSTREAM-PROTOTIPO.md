# DStream — Especificação do protótipo


**Data da revisão** 14 de dezembro de 2026**Data da revisão** 14 de dezembro de 2026**Situação** O protótipo 0.2.2 tem captura nativa de vídeo e áudio e sinalização em memória no Windows 11. O cliente empacota e inicia o serviço no modo local.

## 1. Objetivo esperado

Permitir que uma pessoa compartilhe um monitor ou uma janela com até **10 espectadores** em PCs Windows 11. O mesmo aplicativo instalado por `.exe` serve para transmitir e assistir. O espectador cola um código de 16 caracteres, clica em **Entrar** e acompanha a transmissão ao vivo assim que conecta. A experiência deve favorecer baixo atraso para que amigos possam reagir juntos em uma chamada no Discord.

Cada espectador recebe vídeo e áudio diretamente do PC transmissor. Um serviço externo coordena a sessão e a conexão. O serviço e o banco armazenam apenas informações de sessão e sinalização conforme necessário. A primeira versão trabalha com mídia ao vivo, sem gravação, replay, contas, aprovação manual de entrada ou chamada de voz integrada.

## 2. Regras de funcionamento

| Recurso | Comportamento esperado |
| --- | --- |
| Monitor inteiro | Exibe somente o monitor selecionado. Compartilha o áudio do PC, com o Discord desktop excluído, independentemente do monitor escolhido. |
| Janela de aplicativo | Exibe a janela selecionada e captura o áudio dos processos associados ao aplicativo. A captura acompanha a árvore de processos do aplicativo. No Chrome, inclui o som das abas e janelas reproduzido pela mesma árvore. |
| Discord e microfone | O modo monitor exclui o Discord desktop. O áudio vem da saída de reprodução do Windows. Quem transmite continua ouvindo localmente tanto a chamada quanto o conteúdo. |
| Entrada e saída | Qualquer pessoa com o código válido pode entrar enquanto houver vaga. Quem entra vê o ponto atual da live. A saída de um espectador libera sua vaga. Ao encerrar a live, o transmissor invalida o código para novas entradas. |
| Qualidade manual | Oferece 480p, 720p, 1080p e QHD (1440p) a 30 ou 60 FPS no pop-up de qualidade. O capturador preserva o formato da fonte e limita a saída a suas dimensões físicas. A taxa real de quadros também depende da fonte capturada e do PC. |
| Qualidade automática | Escolhe um perfil inicial e pode ajustar taxa de bits, resolução e FPS durante a live. A adaptação prioriza o atraso e mantém a sessão e o código ativos. |
| Conexão direta indisponível | O espectador recebe uma mensagem clara e pode tentar novamente. O aplicativo permanece em modo direto em todas as tentativas. |

## 3. Arquitetura

```mermaid
flowchart LR
    W["Monitor ou janela selecionada"] -->|Windows Graphics Capture e D3D11| C["Capturador Rust"]
    A["Áudio dos aplicativos do Windows"] -->|WASAPI por processo| C
    C -->|Quadros I420 e PCM por pipes locais| H["DStream Electron — transmissor"]
    H -->|WebRTC direto — vídeo e áudio| V["DStream Electron — espectador"]
    H <-->|WebSocket de sinalização| S["Axum — salas em memória"]
    V <-->|WebSocket de sinalização| S
    H -. ICE/STUN .-> I["STUN opcional"]
    V -. ICE/STUN .-> I
```

| Componente | Responsabilidade e tecnologia |
| --- | --- |
| Aplicativo | Electron com Chromium incluído, TypeScript, Vite e Tailwind. A interface tem um seletor próprio, prévia, qualidade, código, espectadores conectados e reprodução. O instalador NSIS inclui o aplicativo e o capturador Rust. [Modelo de processos do Electron](https://www.electronjs.org/docs/latest/tutorial/process-model) |
| Captura de vídeo | O executável Rust usa a crate `windows-capture`, Windows Graphics Capture e Direct3D 11 para enumerar e capturar monitores e janelas. A captura começa após o usuário confirmar a fonte no seletor do DStream. [Windows Graphics Capture](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture) · [windows-capture](https://docs.rs/windows-capture/latest/windows_capture/) |
| Ponte local | O processo principal do Electron abre o capturador, valida a fonte escolhida e troca comandos e quadros binários por pipes. O renderizador isolado recebe cada quadro por um `MessagePort`. A ponte solicita um quadro de vídeo por vez e recebe o PCM em um processo auxiliar, com um pedido de áudio pendente por vez para limitar a fila. [Canais de mensagens do Electron](https://www.electronjs.org/docs/latest/tutorial/message-ports) |
| Codificação e reprodução | O Chromium cria uma trilha de vídeo a partir dos quadros I420 e uma trilha de áudio a partir do PCM. Cada espectador recebe as duas trilhas por uma conexão WebRTC direta e o player do DStream reproduz a mídia. [Recepção de trilhas no WebRTC](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/track_event) |
| Sinalização atual | Axum e Tokio usam WebSocket para abertura e encerramento de sala, reserva de vaga e troca de SDP e ICE. No modo local, o Electron inicia o serviço em `127.0.0.1:8787` se necessário. O processo local é compartilhado por todas as instâncias e encerra após cerca de um minuto sem salas. Usar WSS atrás de um proxy HTTPS em testes externos. O tráfego de mídia é direto entre os PCs. [Conexões WebRTC e sinalização](https://webrtc.org/getting-started/peer-connections) |
| Atualização no Windows | O aplicativo instalado consulta as versões estáveis no GitHub Releases. O download e o reinício dependem da confirmação do usuário. O GitHub serve o instalador e os metadados de atualização. |
| Persistência futura | MongoDB para os dados temporários da sessão, acessado pela API de sinalização. Na versão 0.2, as salas existem enquanto o serviço Rust e a conexão de controle do transmissor estiverem ativos. [Índices TTL do MongoDB](https://www.mongodb.com/docs/manual/core/index-ttl/) |

### Processamento de mídia

1. O capturador Rust controla dimensões, proporção e cadência antes de converter para I420. A versão 0.2 lê a textura da GPU para a memória do sistema. O custo de cópia, dimensionamento e conversão deve ser medido nos perfis de 30 e 60 FPS.
2. O renderizador cria uma trilha com os quadros. O ajuste de perfil altera os limites do capturador e do emissor WebRTC durante a mesma sessão. Cada conexão negocia e codifica via Chromium. O receptor alinha a imagem à grade física do monitor. Em janela, limita a exibição ao tamanho recebido ou ao espaço disponível. Em tela cheia, também amplia o vídeo até a borda permitida pela proporção da fonte.
3. Na próxima etapa, avaliar H.264 por Media Foundation e envio de mídia já codificada via Rust. O objetivo é reduzir cópias e reutilizar a codificação entre espectadores. [Media Foundation em baixa latência](https://learn.microsoft.com/en-us/windows/win32/medfound/mf-low-latency) · [Exemplos do webrtc-rs](https://github.com/webrtc-rs/webrtc/blob/master/examples/README.md)
4. O capturador produz PCM estéreo a 48 kHz em blocos de 10 ms. O Electron cria uma faixa de áudio junto à faixa de vídeo e o Chromium negocia a codificação WebRTC, com Opus entre os codecs disponíveis. O espectador tem controle de volume e mudo.

### Seleção de áudio

- **Monitor.** O capturador enumera as sessões de reprodução e mistura as árvores de processos identificadas, excluindo o Discord desktop e processos vinculados à captura do DStream. A descoberta se repete durante a live para acompanhar novas sessões. O modo preserva a saída do Discord no computador de quem transmite. Sessões do sistema sem um processo identificável ficam fora dessa mistura. [Loopback por árvore de processos no WASAPI](https://learn.microsoft.com/en-us/windows/win32/api/audioclientactivationparams/ns-audioclientactivationparams-audioclient_process_loopback_params) · [Enumeração de sessões de áudio](https://learn.microsoft.com/en-us/windows/win32/api/audiopolicy/nf-audiopolicy-iaudiosessionmanager2-getsessionenumerator)
- **Janela de aplicativo.** O identificador da janela seleciona a árvore de processos do aplicativo. A imagem continua restrita à janela escolhida. O áudio acompanha a árvore inteira, inclusive outras janelas e abas do Chrome ligadas ao mesmo processo principal.
- **Controles.** Quem transmite pode silenciar a faixa no estúdio. Quem assiste ajusta o volume do próprio player. O som da prévia fica silenciado para manter a audição local pela saída original do Windows.

## 4. Fluxo de execução

### Quem transmite

1. Abrir o DStream, clicar em **Transmitir tela** e escolher um monitor ou janela no seletor. Confirmar em **Compartilhar**.
2. No modo local, o aplicativo confirma que a sinalização está disponível. Em seguida, o capturador Rust abre a fonte. Após o primeiro quadro, o DStream mostra a prévia. O capturador de áudio inicia em paralelo. Se o Windows não conseguir abrir a fonte de áudio, o estúdio avisa e mantém a captura de vídeo. O modo **Automático** começa em 720p30, com opção de alterar o perfil no estúdio.
3. O aplicativo abre o canal de sinalização. O serviço cria a sala, associa seu controle à conexão do transmissor e devolve o código de 16 caracteres.
4. O transmissor mantém o canal WebSocket aberto, copia o código e o envia aos amigos. A tela de transmissão mostra a fonte, a qualidade atual, o número de espectadores e o botão **Encerrar**.
5. Para cada entrada, o transmissor cria uma conexão WebRTC, negocia as trilhas pela API e envia a mídia diretamente assim que o caminho é estabelecido.

### Quem assiste

1. Abrir o DStream, colar o código e clicar em **Entrar**.
2. A API valida o código, a validade da sessão e a disponibilidade de vaga. Ao reservar uma vaga, a interface mostra **Conectando**.
3. Os dois PCs trocam oferta, resposta e candidatos ICE pela API. Depois de confirmar o caminho direto, o espectador passa a receber vídeo e áudio ao vivo. Um quadro-chave torna possível iniciar a reprodução no ponto atual da live.
4. Se o código for inválido, a sala estiver cheia, a sessão acabar ou a conexão direta falhar, a interface indica o motivo. O espectador pode sair sem interferir nas outras conexões.

### Encerramento e recuperação

- Ao encerrar, o transmissor interrompe a captura, fecha as conexões e fecha o canal WebSocket. O serviço invalida o código e informa aos espectadores conectados pelo canal de sinalização.
- Se o transmissor fechar inesperadamente, as conexões diretas param de receber mídia. O serviço usa a desconexão do canal WebSocket ou a expiração do heartbeat para fechar a sala e liberar as vagas.
- A API libera a reserva de um espectador após saída, falha de negociação ou expiração. Uma tentativa repetida da mesma entrada deve reutilizar a reserva ativa ou aguardar sua liberação. O limite de dez inclui conexões ativas e reservas em negociação.
- Se a sinalização cair, o cliente 0.2 encerra a sala. Iniciar uma nova live gera outro código.

## 5. Sessão, sinalização e qualidade automática

### Dados e protocolo

O serviço atual gera códigos aleatórios, guarda as salas em memória e limita as vagas. O modelo persistente a seguir descreve a etapa com MongoDB.

- Começar com uma instância do serviço. O documento de sessão contém identificador, resumo criptográfico do código, estado e horários de criação e expiração. Gerar os 16 caracteres com aleatoriedade criptográfica, usando letras maiúsculas, minúsculas e números, com distinção entre maiúsculas e minúsculas. Usar um índice único para evitar colisões entre sessões.
- A API verifica o estado e a expiração no momento da entrada. O TTL do MongoDB serve para limpeza posterior. A exclusão física do documento pode ocorrer depois da expiração lógica. [Índices TTL do MongoDB](https://www.mongodb.com/docs/manual/core/index-ttl/)
- Separar a credencial de controle do transmissor do código dos espectadores. Usar TLS, limitar tentativas de entrada e evitar registrar códigos, credenciais, SDP completos ou endereços de rede negociados nos logs. O caminho direto usa a criptografia de transporte do WebRTC.
- Mensagens mínimas do WSS cobrem entrada, confirmação de vaga, notificação de novo espectador, oferta e resposta SDP, candidatos ICE, saída e encerramento. Identificar a sessão e a conexão de destino e validar o papel do remetente antes de encaminhar uma mensagem.

### Escolha e ajuste do perfil

- Usar **720p30 como ponto de partida do primeiro ensaio**. Para o modo automático, estimar a capacidade com os sinais de rede disponíveis após conectar. Em caso de congestionamento persistente, reduzir primeiro a taxa de bits e depois baixar o perfil, por exemplo de 60 para 30 FPS ou de 720p para 480p. Subir de novo em etapas após um período estável.
- Observar número de espectadores, taxa efetiva de envio, perda, RTT e sinais de congestionamento por conexão. Como todos recebem quadros da mesma captura, o ajuste de resolução e FPS afeta todos os espectadores. Verificar se é possível manter o perfil quando apenas um espectador tem uma conexão instável, sem acumular fila na conexão dele. [Estatísticas do WebRTC](https://developer.mozilla.org/en-US/docs/Web/API/RTCStatsReport)
- Dimensionar a qualidade pelo **upload agregado**. Dez conexões a 3 Mb/s cada consomem aproximadamente 30 Mb/s de vídeo, além de áudio e sobrecarga. O limite de dez espectadores é uma meta de capacidade. A maior combinação de resolução e FPS depende do PC, do conteúdo e das redes envolvidas.

## 6. Etapas e critérios de validação

| Etapa | Ensaio | Resultado esperado |
| --- | --- | --- |
| 1. Captura local e áudio do monitor | Testar duas telas ou mais, captura de janela, Discord em chamada durante a reprodução de um vídeo e Discord reiniciado durante a captura. | O vídeo segue apenas a fonte selecionada. O som de teste chega ao fluxo de saída, enquanto a chamada permanece audível apenas localmente. A captura inclui somente as sessões associadas a processos identificados. |
| 2. Áudio de aplicativo | Reproduzir sons em duas abas do Chrome e em outro aplicativo, e selecionar uma janela do Chrome. | O som das abas na árvore do Chrome chega ao espectador. O áudio do outro aplicativo fica fora. |
| 3. Live entre dois PCs | Executar o aplicativo em desenvolvimento em dois PCs Windows 11, apontar ambos para a mesma sinalização e testar 720p30 em redes com caminho direto disponível. Entrar após o início e testar um código encerrado. | O espectador chega ao ao vivo com áudio e vídeo sincronizados. Um código encerrado é recusado. As estatísticas confirmam um par ICE direto, e a sinalização carrega somente mensagens de controle. |
| 4. Adaptação | Reduzir o upload disponível durante uma live em modo automático e depois restaurá-lo. Exercitar os perfis manuais de 30 e 60 FPS nas resoluções previstas, conforme o hardware. | O perfil automático se ajusta durante a live, sem trocar o código ou provocar reconexão manual. A fila permanece limitada, e os perfis manuais aplicam os limites selecionados. |
| 5. Capacidade e falhas | Conectar dez espectadores em um perfil que caiba no upload, testar uma 11ª entrada, simular redes sem rota direta e encerrar o transmissor abruptamente. | Dez vagas podem ser usadas, a 11ª entrada recebe aviso de sala cheia, a falha de rota direta é visível e a sessão expira após a perda do transmissor. |

Para o ensaio inicial, usar um contador visível na origem e na reprodução e medir o atraso de ponta a ponta. Registrar mediana e percentil 95 do atraso, diferença entre áudio e imagem, quadros descartados, taxa real de quadros, upload, CPU, GPU e memória. **Meta inicial proposta para calibração** de até 500 ms no percentil 95 em 720p30 com um espectador, conexão direta estável e upload com folga. Registrar o resultado real e repetir com mais espectadores antes de estabelecer um limite de desempenho para lançamento.

## 7. Decisões de implementação a confirmar no protótipo

- **Compatibilidade do motor.** Medir o custo da captura nativa e das cópias locais. Validar mudança de perfil, feedback de congestionamento e o caminho futuro com H.264 de baixa latência. Os testes definem se o conjunto inicial de bibliotecas atende ao projeto.
- **Qualidade e capacidade.** Os perfis intermediários, o ponto de partida em 720p30 e a meta numérica de atraso são escolhas de planejamento. A disponibilidade de 1080p60 para dez espectadores depende dos resultados medidos. O limite de 60 FPS fica para revisão após os testes.
