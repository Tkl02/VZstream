# DStream com Cloudflare Workers Free

O desenvolvedor publica um Worker para todos os usuários. Os participantes só instalam o DStream, escolhem a fonte e compartilham o convite completo. O aplicativo usa a URL fixa da sua implantação. Convites não podem indicar outro servidor.

## Primeira publicação

1. No [painel da Cloudflare](https://dash.cloudflare.com/), escolha uma conta com **Workers Free**. Em **Workers & Pages**, registre o subdomínio gratuito `workers.dev` se a conta ainda não tiver um. Também é possível registrá-lo quando o Wrangler pedir. Não ative Workers Paid, TURN, outros serviços pagos ou um domínio próprio. O código não consulta nem altera o plano da conta.
2. Confirme que não existe outro Worker chamado `dstream-signal` na conta selecionada. Em caso de conflito, altere o campo `name` de [wrangler.toml](cloudflare/wrangler.toml) antes de publicar.
3. Abra PowerShell na pasta que contém o `package.json` do DStream. Use Node.js 24 ou 26. Se estiver em uma máquina nova, instale também as dependências do app com `npm.cmd ci` e as ferramentas de compilação Rust e C++ descritas no [README](README.md).
4. Instale a ferramenta de implantação na subpasta, autentique no navegador e publique. Se o Wrangler mostrar várias contas, selecione a conta gratuita.

```powershell
npm.cmd --prefix cloudflare ci
npm.cmd --prefix cloudflare run login
npm.cmd run cloudflare:deploy
```

A implantação cria o Durable Object com armazenamento SQLite, o vínculo `ROOMS` e o limite de tentativas `JOINS`. Não é preciso criar um banco D1, configurar DNS, fornecer segredos ao aplicativo nem contratar um servidor. O Worker só responde a upgrade WebSocket em `/v1`. Abrir a raiz no navegador retorna 404 por design.

5. Copie a URL HTTPS do Worker exibida no final da publicação. Substitua o exemplo abaixo pela URL real sem `/v1`. O configurador grava apenas a URL pública em [desktop/worker.json](desktop/worker.json). Use o mesmo endereço para todos os instaladores.

```powershell
npm.cmd run cloudflare:configure -- https://dstream-signal.seu-subdominio.workers.dev
npm.cmd run cloudflare:verify
npm.cmd run package:win
```

O teste abre uma sala temporária, conecta um espectador, troca uma mensagem autenticada e fecha os dois WebSockets. Não captura a tela. Só distribua o instalador de `release` depois que o teste passar. O empacotamento recusa endereços ausentes ou fora do formato HTTPS de produção do Workers. O protocolo DSTREAM4 exige a atualização dos dois PCs. Convites anteriores são incompatíveis. O Worker que já encaminhava mensagens cifradas do DSTREAM3 pode ser mantido.

Para compilar pelo GitHub Actions, defina a variável de repositório `DSTREAM_WORKER_URL` em **Settings → Secrets and variables → Actions → Variables**. A variável tem prioridade sobre a URL gravada no projeto. A publicação do instalador não atualiza o Worker. Repita `npm.cmd run cloudflare:deploy` depois de alterar o serviço. Faça isso fora das transmissões, pois uma atualização pode interromper WebSockets.

## Tráfego, privacidade e custo

- Cada participante inicia um WebSocket de saída. O Worker coordena as entradas por Durable Object e aceita até dez espectadores simultaneamente em negociação. O transmissor limita a dez a soma das conexões ativas e das entradas em negociação. Usa hibernação com estado anexado aos sockets. Não grava convites, mensagens ou mídia em tabelas. A Cloudflare vê metadados de admissão, incluindo IP, sala, horário, função e prova de admissão. A chave aleatória do convite fica nos clientes. Proteja o convite como uma senha.
- A sinalização de mídia é cifrada com AES-256-GCM. O WebRTC negocia áudio e vídeo diretamente por UDP com DTLS-SRTP. O serviço STUN público auxilia a descoberta de rotas e recebe consultas de rede. Em conexões P2P, participantes podem descobrir os IPs uns dos outros.
- Após verificar a rota UDP, os clientes confirmam a conexão em um canal de dados WebRTC ordenado. O espectador fecha seu WebSocket. Mudanças de áudio e encerramento seguem pelo canal direto. O transmissor pode remover espectadores e revogar o acesso de todos mesmo sem o Worker.
- O transmissor mantém um WebSocket para novas entradas. **Gerenciar acesso → Fechar novas entradas** desliga esse canal e invalida o convite. Em caso de falha do serviço, o app tenta abrir uma nova sala após intervalos de 5, 15 e 45 segundos. Também é possível clicar em **Reabrir entradas**. Compartilhe o novo convite. Nenhum desses passos substitui conexões P2P que já estejam funcionando.
- Se a cota acabar ou o Worker ficar indisponível, as conexões estabelecidas dependem da continuidade da rota direta. Novas entradas e reconexões completas exigem sinalização. O app remove os servidores ICE da configuração após a conexão. O Chromium pode manter consultas STUN associadas a rotas existentes.
- O DStream não cria exceções no firewall e não solicita mapeamentos ao roteador. A rede precisa permitir WSS de saída e UDP direto. Algumas combinações de CGNAT ou firewall impedem o P2P. Não há fallback para TURN, SFU ou outro retransmissor.
- O endpoint é público. A limitação de conexões por IP e de mensagens por participante reduz abuso, mas não garante disponibilidade. Monitore o consumo da conta. No plano gratuito, ao atingir cotas o serviço pode recusar operações. Os limites podem mudar. Confira [Workers Free](https://developers.cloudflare.com/workers/platform/limits/), [Durable Objects Free](https://developers.cloudflare.com/durable-objects/platform/pricing/) e [STUN gratuito](https://developers.cloudflare.com/realtime/turn/faq/).
- O Worker não substitui o serviço de atualização do aplicativo, que continua usando o GitHub Releases.

## Validação sem publicação

Execute na raiz do projeto, com as dependências das duas pastas instaladas.

```powershell
npm.cmd --prefix cloudflare run check
npm.cmd run test:cloudflare
npm.cmd run test:ice-recovery
npm.cmd run build
```

O teste `test:ice-recovery` usa sinalização em memória e simula duas negociações sem rota, além de uma queda percebida apenas pelo espectador após a reprodução começar. O teste `test:cloudflare` usa o runtime local do Wrangler, sinalização criptografada e mídia sintética no Electron. Ele fecha os dois canais de sinalização, verifica novos quadros e a chegada de áudio, alterna o mudo e confirma a reabertura com novo convite e a expulsão com as entradas fechadas. Para experimentar manualmente, rode `npm.cmd run cloudflare:dev` e, em outro terminal, `npm.cmd run dev:local`. Apenas o app em desenvolvimento aceita o Worker de teste em loopback. Para testar entre redes, use o Worker publicado e dois PCs com o mesmo build. Confirme vídeo, áudio da janela, estatísticas de rede, desconexão e revogação em **Gerenciar acesso**. O diagnóstico local não garante passagem por todos os roteadores.
