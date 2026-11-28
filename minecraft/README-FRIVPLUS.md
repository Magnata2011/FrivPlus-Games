# Minecraft 1.20.6 — preparação FrivPlus

## O que foi alterado

- O `index.html` agora contém o cliente completo. Não precisa mais buscar `part1`, `part2` e `part3` pelo jsDelivr.
- A origem do banco de mundos continua sendo `worlds`, para não trocar o nome usado pelo cliente e evitar quebrar salvamentos locais existentes no mesmo domínio.
- O jogo continua usando o armazenamento nativo do navegador: mundos no IndexedDB e dados de perfil/configuração nas chaves locais usadas pelo cliente.
- Foi adicionado o painel **Progresso**, com exportação e restauração de backups.
- O backup inclui os bancos IndexedDB conhecidos do cliente (`worlds` e bancos de resource packs, quando existirem) e as chaves de `localStorage` cujos nomes identificam Eaglercraft/Minecraft.
- O cliente solicita ao navegador armazenamento persistente quando a API está disponível. O navegador ainda pode recusar a solicitação ou aplicar suas próprias políticas.
- O painel pode ser aberto pelo botão **Progresso** ou pelo atalho `Ctrl+Shift+S`.

## Como usar

1. Hospede a pasta inteira no mesmo local, mantendo `index.html` e `frivplus-save-manager.js` juntos.
2. Entre no jogo e crie/abra o mundo normalmente. O cliente mantém seus salvamentos locais pelo IndexedDB.
3. Abra **Progresso → Exportar backup** para baixar um arquivo `.backup.json.gz`.
4. Em outro navegador/dispositivo, abra o mesmo jogo e use **Progresso → Importar backup**. Depois da restauração, recarregue o jogo.

A restauração substitui os registros dos bancos incluídos no backup. Faça um backup do estado atual antes de restaurar. O importador valida o formato e a estrutura do banco antes de gravar; não tenta forçar uma migração quando a estrutura não corresponde.

## Sincronização com a conta FrivPlus

O pacote já oferece uma ponte `postMessage` para o site hospedeiro. A ponte não contém chaves Supabase, tokens ou endpoints inventados. Para sincronização automática entre dispositivos, o site FrivPlus ainda precisa receber os backups e armazená-los em um bucket privado do Supabase usando a sessão autenticada do próprio usuário.

A ponte aceita mensagens apenas da produção `https://frivplus.vercel.app` e de previews Vercel cujo hostname comece com `frivplus-` e termine com `-magnata9.vercel.app`.

### Protocolo da ponte

- O iframe envia `frivplus:mc1206:ready` ao carregar.
- O site pode solicitar um backup enviando ao iframe:
  `{"type":"frivplus:mc1206:backup:export","requestId":"identificador-opcional"}`
- O iframe responde com `frivplus:mc1206:backup:export-result`, contendo `filename`, `mimeType` e `buffer` (ArrayBuffer transferível).
- Para restaurar, o site envia `frivplus:mc1206:backup:import` com `filename`, `mimeType` e `buffer` (ArrayBuffer). O jogo pede confirmação antes de substituir dados.
- O iframe responde com `frivplus:mc1206:backup:import-result` ou `frivplus:mc1206:backup:error`.

O site deve conferir `event.origin`, `event.source`, o usuário autenticado e o tamanho/formato do arquivo antes de salvar ou restaurar. Nunca coloque a `service_role` do Supabase dentro do cliente do jogo. O painel local de backup funciona sem essa integração, mas não envia arquivos para a nuvem sozinho.

## Limites conhecidos

- Os salvamentos locais continuam vinculados à origem do jogo e ao perfil do navegador. Apagar os dados do site, limpar os dados do navegador ou usar outro domínio pode fazer os mundos locais não aparecerem; use backups para transferir os dados.
- A sincronização vinculada à conta FrivPlus ainda depende da implementação do receptor no site principal. Esta pasta prepara o cliente e o protocolo, mas não afirma que a nuvem já está conectada.
- O multiplayer continua dependendo dos relays/servidores configurados no cliente e de conexão com a internet.
- O cliente WASM-GC requer um navegador compatível com os recursos WASM-GC/JSPI exigidos por esta compilação.
