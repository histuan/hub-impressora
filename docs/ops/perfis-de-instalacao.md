# Perfis por instalação (`PRINT_HUB_BRAND`)

A mesma base de código atende duas instalações. A identidade visual é escolhida na compilação do front-end e lida na inicialização do Hub pela variável `PRINT_HUB_BRAND`:

- **`PRINT_HUB_BRAND=seal` (ou variável ausente):** compila e inicia o **Seal Print Hub**, sem logotipos, favicon ou textos institucionais do LAPIN/UNIFOR.
- **`PRINT_HUB_BRAND=lapin`:** compila e inicia o **LAPIN Print Hub**, com logo, favicon, textos e amarelo institucional.

**Precedência e validação.** O valor definido no ambiente do processo vale mais que o do arquivo `.env` na raiz. Valores vazios ou desconhecidos interrompem a compilação e o deploy antes de substituir o pacote válido anterior.

**Primeira atualização no laboratório.** Antes de atualizar ou recompilar no Raspberry Pi do LAPIN, defina `PRINT_HUB_BRAND=lapin` em `/opt/lapin-print-hub/.env`.

**Trocar ou reverter.** Ajuste `PRINT_HUB_BRAND` no `.env` (ou no ambiente do processo), execute `npm run build` e reinicie o Hub (`npm start` no computador ou `./scripts/deploy-pi.sh` no Pi). Usuários, impressoras, histórico e fila já gravados no SQLite permanecem intactos. Só os valores padrão de instalações novas mudam conforme o perfil.
