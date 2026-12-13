# Decisão Arquitetural: Portal de Visitantes (Descartado)

> **Status:** Descartado (não implementar no LAPIN Print Hub).
> **Alternativa adotada:** Formulário externo (ex.: Google Forms) gerenciado pela equipe do laboratório fora do Hub.

## Ideia considerada

Adicionar um modo "Sou visitante" na tela de login do LAPIN Print Hub com formulário público para pessoas externas enviarem modelos 3D e dados de identificação, salvando os pedidos em um banco interno para triagem por administradores.

## Por que não foi adotada

1. **Não elimina o trabalho manual de fatiamento:** visitantes externos raramente têm os perfis calibrados da K1 Max ou da Ender-3 V2, então precisariam enviar modelos 3D (`.stl` / `.3mf`). A equipe do laboratório ainda teria que baixar o arquivo, fatiar no slicer e escolher a impressora antes de enviar ao Hub.
2. **Risco de segurança desnecessário na rede:** o Hub foi desenhado para não ter rotas públicas de escrita/upload (Regra #4 do `AGENTS.md`). Expor upload público no Tailscale Funnel exigiria proteção contra spam/bots, cotas de armazenamento no microSD do Raspberry Pi 4, sanitização extra de arquivos 3D e tratamento de dados pessoais (LGPD).
3. **Custo/benefício desfavorável frente a uma solução pronta:** um Google Forms externo já resolve a coleta de dados e arquivos de visitantes com fila própria de respostas, sem expor o Raspberry Pi 4 nem aumentar a complexidade de manutenção do Hub.
