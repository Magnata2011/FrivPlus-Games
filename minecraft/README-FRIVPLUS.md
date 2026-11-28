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

O gerenciador agora implementa diretamente o adaptador padrão `window.frivPlusSaveAdapter` usado pelo player do FrivPlus. Não há chaves Supabase, tokens ou `service_role` dentro do Minecraft.

O fluxo é:

1. O jogo mantém os mundos no IndexedDB e as configurações/perfis relevantes no `localStorage`.
2. Em um checkpoint automático ou ao clicar em **Salvar progresso**, o adaptador exporta esses dados, compacta o snapshot com gzip quando o navegador oferece `CompressionStream` e o empacota em um objeto JSON compatível com `game_saves`.
3. O player do FrivPlus envia o arquivo para o bucket privado `game-saves` usando a infraestrutura já existente, incluindo upload resumível para arquivos maiores.
4. Ao restaurar um salvamento da conta, o player baixa o snapshot e envia uma mensagem `frivplus:restore-request`; o próprio gerenciador descompacta, valida e restaura os bancos do Minecraft.
5. O monitor automático usa um fingerprint leve do armazenamento para detectar mudanças sem reconstruir o backup completo a cada intervalo. O backup completo só é exportado quando detecta uma mudança.

A ponte só responde quando o evento vem do player pai confiável: a produção `https://frivplus.vercel.app` ou previews Vercel cujo hostname comece com `frivplus-` e termine com `-magnata9.vercel.app`. O protocolo padrão usa `frivplus:save-request`, `frivplus:save-response`, `frivplus:restore-request`, `frivplus:restore-response` e `frivplus:auto-save`.

O armazenamento de nuvem continua com limite de 100 MiB por arquivo. O adaptador não afirma sucesso silencioso: erros de exportação, restauração ou sincronização são devolvidos ao player para que o usuário veja o estado real.

## Limites conhecidos

- Os salvamentos locais continuam vinculados à origem do jogo e ao perfil do navegador. Apagar os dados do site, limpar os dados do navegador ou usar outro domínio pode fazer os mundos locais não aparecerem; use backups para transferir os dados.
- A sincronização vinculada à conta FrivPlus ainda depende da implementação do receptor no site principal. Esta pasta prepara o cliente e o protocolo, mas não afirma que a nuvem já está conectada.
- O multiplayer continua dependendo dos relays/servidores configurados no cliente e de conexão com a internet.
- O cliente WASM-GC requer um navegador compatível com os recursos WASM-GC/JSPI exigidos por esta compilação.
