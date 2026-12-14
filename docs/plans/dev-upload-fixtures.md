# Plano: Fixtures de G-code em Memória para Testes Locais (`npm run dev:upload`)

**Status:** Integrado e verificado na branch local `feat/queue-and-dev-upload-fixtures` (14 de dezembro de 2026; cherry-pick de `d875c85` + correção de escape de regex no cliente virtual, 0 alterações em runtime de produção). Verificado com `npm run check` (`332/332` testes) e navegador real em `:5173` (cinco fixtures, `replaceStagedId`, `POST /api/queue` JSON, `DELETE /api/gcode/staged/:id`, confirmação de mesa e impressão simulada) + auditoria separada de layout/CSP na versão compilada `:3000`.

## 1. Problema e objetivo

Em testes de navegador executados por agentes no Antigravity, cada envio de arquivo local via seletor do sistema operacional exige autorização individual do operador (inclusive no modo Turbo), conforme a [documentação oficial do Antigravity](https://antigravity.google/docs/browser/?authuser=01). Em rodadas com múltiplos arquivos e múltiplas impressoras, isso interrompe o teste a cada upload.

O objetivo é criar um modo estritamente de desenvolvimento local que disponibiliza botões de fixtures `.gcode` diretamente na rota `/upload` a partir do servidor de desenvolvimento do Vite (`apply: "serve"`). Cada clique carrega uma fixture em memória e dispara o fluxo real do `GcodeDropzone`, preservando o teste verdadeiro da interface sem alterar código de produção, sem criar um segundo cliente da API e sem adicionar dependências.

## 2. Separação de portas

| Porta | Finalidade |
| :--- | :--- |
| `5173` | Testes funcionais com fixtures em memória (`npm run dev:upload`, instância isolada com mocks) |
| `3000` | Interface de produção compilada (`apps/web/dist`), medições de layout e auditoria de CSP |

## 3. Restrições fechadas (fora de escopo)

- Zero alteração no código de runtime de `apps/hub/src/`, `apps/web/src/`, `packages/shared/` e `scripts/deploy-pi.sh`.
- Zero dependência nova no `package.json`.
- Nenhum segundo cliente CLI da API (sem scripts de login, logout, cookies, `analyze`, `print`, `queue` ou limpeza manual de staging).
- Nenhuma rota HTTP de leitura de arquivos do disco no servidor dev (as fixtures conhecidas são embutidas na inicialização do plugin Vite, eliminando superfície de path traversal).

## 4. Passo 0 (prova prática obrigatória antes de implementar)

Antes de implementar o plugin e o comando de inicialização, executar uma prova prática curta no navegador integrado do **Antigravity** (testar em outro runner não comprova a política de permissões do Antigravity):

1. Na rota `/upload`, acionar um controle in-page que cria `new File([bytes], filename)` em memória e dispara o processamento existente do `GcodeDropzone` (`apps/web/src/pages/upload/GcodeDropzone.tsx`, via evento `drop` com `DataTransfer` em `.drop` ou `change` em `<input type="file">`).
2. Confirmar que o React 19 dispara `POST /api/gcode/analyze` de forma confiável e atualiza a `UploadPage`.
3. Repetir o carregamento várias vezes seguidas confirmando **zero pedidos de autorização de upload** no Antigravity.

Se o Antigravity solicitar autorização mesmo para arquivos criados em memória, interromper a implementação neste ponto.

## 5. Desenho técnico (após aprovação do Passo 0)

### 5.1 Reaproveitamento das fixtures existentes

Reaproveitar diretamente os arquivos já versionados em `packages/gcode/test/fixtures/` (todos pequenos, entre 138 B e 2.061 B):

| Botão na barra dev | Fixture base em `packages/gcode/test/fixtures/` | Tamanho | Cenário coberto |
| :--- | :--- | ---: | :--- |
| `K1 Max` | `real/k1-max-orcaslicer-pla.gcode` (ou `k1-max-orca.gcode`) | 2.061 B | Metadados completos, bounds e thumbnail |
| `Ender-3 V2` | `real/ender3v2-orcaslicer-pla.gcode` (ou `ender3v2-orca.gcode`) | 1.270 B | Perfil Ender-3 V2 e troca de impressora |
| `Sem metadados` | `no-metadata-valid.gcode` | 138 B | Arquivo válido sem cabeçalho de fatiador |
| `Truncado` | `truncated.gcode` | 146 B | Rejeição de arquivo malformado/truncado |
| `Temp. inválida` (opcional) | Nova fixture pequena (~150 B) em `packages/gcode/test/fixtures/` se necessária | ~150 B | Bloqueio rígido por temperatura acima do limite |

O plugin lê essa lista fixa uma única vez na inicialização do servidor dev e embute os conteúdos em um módulo virtual do Vite (`virtual:lapin-dev-fixtures`), dispensando rota HTTP de filesystem e testes de path traversal.

### 5.2 Plugin Vite exclusivo de desenvolvimento (`apply: "serve"`)

- **Ativação explícita:** ativo apenas quando `LAPIN_DEV_FIXTURES=1` estiver definido no ambiente e somente em modo `serve` (`apply: "serve"`). Em `vite` comum e em `npm run build`, o plugin não injeta nada e zero bytes entram em `apps/web/dist`.
- **Injeção sem tocar em componentes React:** usa `transformIndexHtml` para carregar o script de dev do módulo virtual, sem modificar `UploadPage.tsx` ou `GcodeDropzone.tsx`.
- **Acompanhamento da navegação interna (SPA):** o roteador (`apps/web/src/lib/router.tsx`, linha 46) navega com `window.history.pushState` / `replaceState` e `popstate`. O script injetado deve acompanhar a navegação interna (ouvindo `popstate`, envolvendo `pushState`/`replaceState` e observando a presença do `GcodeDropzone` no DOM) para exibir a barra de fixtures ao entrar em `/upload` pelo menu e removê-la ao sair para outras rotas.
- **Disparo do fluxo real:** ao clicar em um botão da barra, o script cria o `File` em memória a partir da fixture embutida e dispara o evento validado no Passo 0 sobre o `GcodeDropzone`, deixando todo o restante (análise, avisos, fila, confirmação de mesa e impressão em mocks) com a interface real.

### 5.3 Isolamento garantido de mocks (`npm run dev:upload`)

Restringir o host a `127.0.0.1` não garante que todas as impressoras sejam simuladas, porque `apps/hub/src/app.ts` (linha 195) só semeia mocks automaticamente quando o banco está vazio.

Para garantir isolamento total contra banco local com impressoras reais:

1. O script chamado por `npm run dev:upload` sobe uma instância dedicada do Hub compilado com:
   - `LAPIN_DB_PATH=:memory:` (sempre começa vazio e semeia apenas mocks, sem tocar em `./data/lapin-hub.db`);
   - `LAPIN_SEED_MOCK_PRINTERS=true`;
   - `LAPIN_GCODE_DIR` apontando para um diretório temporário próprio (limpo no encerramento, sem tocar em `./data/gcodes`);
   - `LAPIN_HUB_HOST=127.0.0.1` e `LAPIN_COOKIE_SECURE=false`;
   - Porta de API dedicada (ex.: `3000` padrão ou porta configurável repassada ao proxy do Vite para não colidir se `:3000` já estiver ocupada);
   - Credenciais de admin lidas do `.env` local (falha de forma explícita se não configuradas, sem senha hardcoded).
2. Em seguida, sobe o servidor de desenvolvimento do Vite na porta `5173` (`host: "127.0.0.1"`) com `LAPIN_DEV_FIXTURES=1` e proxy `/api` apontando para a instância isolada do Hub.
3. Ao receber `SIGINT` ou `SIGTERM`, encerra ambos os processos e remove o diretório temporário de G-codes.

## 6. Documentação para agentes

Após implementar e validar, documentar em duas linhas diretas:

- `docs/GOTCHAS.md`: seção curta explicando quando usar `npm run dev:upload` (`:5173`, testes funcionais com fixtures e mocks isolados sem prompt de upload) e quando usar `npm run dev` (`:3000`, revisão visual de produção, medições de viewport e portão de CSP).
- `AGENTS.md`: referência de 1 linha apontando para o comando e para a entrada no `docs/GOTCHAS.md`.

## 7. Testes automatizados e critério de pronto

1. **Testes automatizados (integrados ao `npm test`):**
   - Confirmar que o plugin fica inativo sem `LAPIN_DEV_FIXTURES=1`.
   - Confirmar que todas as fixtures referenciadas na lista fixa existem e são carregadas no módulo virtual.
   - Confirmar que `npm run build` gera `apps/web/dist` sem nenhuma referência ao módulo virtual ou aos botões de fixtures.
2. **Validação real no navegador do Antigravity (`http://127.0.0.1:5173`):**
   - Abrir `/` autenticado, navegar pelo menu até `/upload` (via `pushState`) e confirmar que a barra de fixtures aparece; navegar para outra aba e confirmar que desaparece.
   - Clicar sequencialmente em múltiplas fixtures (`K1 Max`, `Ender-3 V2`, `Sem metadados`, `Truncado`) e executar análise, enfileiramento e impressão em mocks sem nenhum pedido de autorização de upload.
   - Confirmar que `./data/lapin-hub.db` e `./data/gcodes` locais não foram criados nem modificados pela execução.
3. **Portão obrigatório:** `npm run check` passando 100%, com zero alteração nos arquivos de runtime de produção.
