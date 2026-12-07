# Propostas de Refinamento Visual (Ecossistema UNIFOR + Identidade LAPIN `#FFCC3D`)

Documento de análise crítica e propostas **opcionais e modulares** levantadas a partir dos portais oficiais da UNIFOR (**Portal de Soluções 2026**, **Unifor AVA** e **Unifor Online**), mantendo integralmente a identidade do **LAPIN Print Hub** com o amarelo claro `#FFCC3D` como cor mestra.

> **Status:** **Aplicado em produção (`apps/web`, `apps/hub`, `packages/shared`)** para a combinação **1B (sem saudação) + 2 + 4 + 5** (com Proposta **3 descartada**), acompanhado de sugestões de autocomplete na busca de impressoras, topo mobile compacto e nova aba **Perfil (`/profile`)**. O arquivo [`unifor-proposals-mock.html`](./unifor-proposals-mock.html) permanece como referência histórica de comparação visual.

---

## Veredito crítico: o que faz sentido (e o que não faz)

| Proposta | Veredito | Motivo objetivo |
| :--- | :--- | :--- |
| **1A · KPIs + saudação (`Olá, Maria`)** | **Cuidado (preferir 1B)** | O nome do usuário (`Maria Silva`) já fica fixo no canto superior direito da Topbar. Trocar `<h1>Impressoras</h1>` por `<h1>Olá, Maria</h1>` (estilo AVA) quebra a coerência com as outras abas (`Enviar arquivo`, `Histórico`, `Administração`) e enfraquece a orientação da tela. Se quiser saudação, só faz sentido discreta no subtítulo. |
| **1B · KPIs clicáveis sem saudação** | **Faz sentido (trade-off mínimo)** | Mantém `<h1>Impressoras</h1>`, sobe `Enviar .gcode` para o cabeçalho e substitui a barra `.seg` por 4 contadores clicáveis com traço `#FFCC3D` no ativo. Sem duplicar filtros, o card sobe apenas `+4,67 px` (`bottom = 716,49 px` em `1280×720`, ainda inteiro acima da dobra). |
| **2 · Header translúcido + conta refinada** | **Forte candidata** | Translucidez sutil (`92%` branco + `blur(8px)` com fallback sólido) só aparece ao rolar e não vira glassmorphism decorativo. Avatar circular na conta diferencia pessoas das bancadas quadradas (`01`, `02`), e o popover fica mais limpo mantendo a borda WCAG 1.4.11 (`--border-control`). |
| **3 · Câmera borda a borda (estilo AVA)** | **Descartada** | Piora o estado real `Sem câmera conectada` (destrói o visual de visor/câmara de equipamento), quebra o alinhamento de `20 px` do card e traz ganho mínimo porque já existe o botão `Ampliar`. |
| **4 · Controle `A- / A / A+` no menu da conta** | **Boa candidata (com piso de 12 px)** | Mantém a Topbar limpa e ajuda na leitura à distância em tablets ou monitores de bancada (`A+` em `110%` passa em `320 px` a `1440 px` sem overflow). Exige proteger micro-rótulos (`max(12px, ...)`) para `A-` (`94%`) nunca derrubar badges abaixo do piso de `12 px`. |
| **5 · Busca e ordenação no painel** | **Aprovada (sempre visível com 1+ impressora)** | Reutiliza `.search-box` (com autocomplete) e `.filter-select` já existentes no `Histórico` sem esconder os filtros de estado dentro de um `<select>`. Em produção, fica sempre visível a partir de 1 impressora (`DASHBOARD_FLEET_SEARCH_THRESHOLD = 1`) para deixar a busca e a ordenação descobertas desde o início. |

---

## Todas podem ser aplicadas juntas?

**Sim, as 4 escolhidas (`1 + 2 + 4 + 5`, descartando a `3`) funcionam juntas sem conflito**, desde que sigam três regras de integração já demonstradas no mock:

1. **Proposta 2 + Proposta 4 formam um par natural:** o seletor `A- / A / A+` mora dentro do popover refinado da conta, mantendo a barra superior limpa.
2. **Proposta 1 substitui o `.seg` (não empilha):** os 4 KPIs clicáveis assumem o papel do filtro segmentado atual e sobem o botão `Enviar .gcode` para a linha do título, evitando duplicação de contadores e preservando a dobra de notebook (`1280×720`).
3. **Proposta 5 complementa os KPIs (sempre visível com 1+ impressora):** adiciona busca textual com autocomplete e ordenação sem repetir um dropdown de estado; no mock histórico o alternador `2 vs 6 impressoras` segue disponível para comparação.

---

## Como comparar visualmente

Abra [`docs/design/unifor-proposals-mock.html`](./unifor-proposals-mock.html) e use a barra superior do simulador:
- Alterne entre **Atual (v3.1)**, **1A · Com saudação** (no título ou no subtítulo), **1B · Sem saudação**, **2 · Header + Conta**, **4 · Texto A-/A/A+**, **5 · Busca + Ordem** e **Todas juntas (1 + 2 + 4 + 5)**.
- Teste a tecla `H` (`Ver tela limpa`) para esconder a barra do simulador e enxergar a dobra real da página.
- Alterne a frota entre **2 impressoras (hoje)** e **6 impressoras (futuro)** e role a página para testar a translucidez da Topbar.
