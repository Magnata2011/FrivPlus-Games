# Minecraft 1.20.6 — integração FrivPlus

## Salvamento local e sincronização na nuvem

O cliente mantém o formato nativo do EaglercraftX: mundos e outros dados do jogo são lidos diretamente dos bancos IndexedDB existentes na origem dedicada do Minecraft, e os dados de perfil/configuração são lidos das chaves locais do jogo. Como o EaglercraftX pode variar o nome do banco entre builds, a integração não depende mais de uma lista fixa como `worlds`. Bancos identificados como internos do FrivPlus ou do Supabase são excluídos.

Dentro do FrivPlus, o adaptador integra o jogo ao sistema de salvamentos da conta:
- ignora gravações feitas durante a inicialização do jogo;
- só habilita checkpoints automáticos depois da primeira interação do jogador e de capturar uma referência do estado atual;
- depois disso, detecta alterações reais no armazenamento e agenda checkpoints automáticos;
- cria snapshots versionados de todos os bancos IndexedDB do jogo e dos dados de perfil;
- compacta e restaura snapshots em um Web Worker, fora da thread principal;
- usa o player FrivPlus para transferir snapshots pela API autenticada e pelo bucket privado `game-saves`;
- permite recuperar os mundos vinculados à conta em outro navegador/dispositivo.

O formato atual da nuvem é um arquivo binário gzip (`application/gzip`) contendo o backup `frivplus-minecraft-backup` em JSON. A exportação escreve o JSON em fluxo e o compacta diretamente, sem montar uma única string JSON/Base64 gigante. Isso reduz picos de memória e elimina a cópia Base64 externa. Dados binários e estruturas suportadas pelo IndexedDB (ArrayBuffer, typed arrays, Blob, Date, Map, Set, BigInt e valores indefinidos) continuam codificados com marcadores de tipo. Salvamentos antigos no envelope JSON/Base64 continuam aceitos na restauração.

## Como a sincronização funciona

1. Entre na sua conta FrivPlus e abra o Minecraft pelo catálogo.
2. O player compara os dados locais com o último salvamento da conta.
3. Quando ainda não existe salvamento na nuvem, o progresso local é enviado.
4. Alterações posteriores geram checkpoints automáticos.
5. Em outro dispositivo, o player baixa o snapshot e o worker restaura os dados antes de liberar a sincronização automática.

Quando existem mundos locais e um snapshot da nuvem sem um histórico de sincronização em comum, a restauração usa mesclagem conservadora: os registros existentes no dispositivo são preservados e registros ausentes são importados da nuvem. O resultado combinado é então enviado à conta. Quando não existem dados locais, ou quando a nuvem é mais recente sem alterações locais pendentes, a cópia da conta é restaurada normalmente.

A serialização em fluxo, compactação, descompactação e gravação da sincronização em nuvem rodam em `frivplus-save-worker.js`, reduzindo o trabalho pesado na thread principal. O bucket privado aceita `application/json` (jogos existentes) e `application/gzip` (Minecraft). O download e a gravação no armazenamento do navegador ainda dependem da rede e do dispositivo.

## Backup manual

O painel **Progresso** continua disponível pelo botão do jogo ou pelo atalho `Ctrl+Shift+S`. Ele permite exportar um arquivo local compactado e importar um backup. A importação manual pede confirmação e substitui os registros dos bancos presentes no arquivo.

## Limites e compatibilidade

- Cada conta mantém um salvamento principal do Minecraft no bucket privado `game-saves`.
- O limite atual é 100 MiB por arquivo. Mundos muito grandes podem exceder esse limite mesmo depois da compactação; o envio é recusado sem truncar dados.
- A sincronização automática exige abrir o jogo pelo FrivPlus com sessão autenticada.
- A nuvem é uma cópia sincronizada da conta. O Minecraft continua usando IndexedDB/localStorage no navegador para abrir o jogo.
- O IndexedDB é isolado por origem. Mantenha estável a origem de hospedagem do Minecraft para preservar os mundos locais existentes.
- Nenhuma chave secreta do Supabase é incluída no cliente ou no repositório de jogos.
