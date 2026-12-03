# Sistema Automático de Avaliação (Google Forms + Sheets + +  Apps Script + Gemini AI)

Automação em **Google Apps Script** que integra **Google Forms**, **Google Sheets**, **Gemini AI** e **Google Drive** para corrigir provas objetivas e discursivas automaticamente, calcular notas finais e gerar relatórios em PDF separados por turma.

---

## Funcionalidades

- **Configuração automática:** Cria e valida as abas `CONFIG`, `GABARITO` e as colunas de saída na planilha de respostas.
- **Correção objetiva:** Suporta questões de múltipla escolha (`MULTIPLA`), verdadeiro/falso (`CERTOERRADO`) e grade de múltipla escolha (`GRADE`).
- **Correção discursiva com IA (Gemini):** Avalia respostas abertas atribuindo `0`, `0.5` ou `1.0` ponto por questão. 
- **Reaproveitamento de correções:** Ignora alunos já marcados com `STATUS_CORRECAO = OK`, evitando consumo duplicado de cota da API em reexecuções.
- **Tratamento de duplicidades:** Mantém apenas o envio mais recente caso o mesmo aluno responda mais de uma vez.
- **Geração de PDFs por turma:** Cria pastas organizadas no Google Drive por prova e por turma, gerando uma lista ordenada com as notas finais (limitadas a 10,00 pontos).

---

## Pré-requisitos

1. Um **Google Forms** configurado para salvar as respostas em uma **Google Sheets**.
2. Uma chave de API gratuita ou paga gerada no [Google AI Studio](https://aistudio.google.com/).

---

## Instalação e Configuração

### 1. Adicionar o script na planilha
1. Abra a planilha vinculada ao seu Google Forms.
2. Acesse **Extensões > Apps Script**.
3. Cole o conteúdo do arquivo `.gs` no editor e salve (`Ctrl + S`).

### 2. Configurar a chave de API (`GEMINI_API_KEY`)
Para manter suas credenciais seguras, a chave não fica escrita no código:
1. No editor do Apps Script, clique no ícone de **Configurações do projeto** (engrenagem na barra lateral esquerda).
2. Role até a seção **Propriedades do script** e clique em **Adicionar propriedade do script**.
3. Preencha:
   - **Propriedade:** `GEMINI_API_KEY`
   - **Valor:** *sua_chave_do_google_ai_studio*
4. Clique em **Salvar propriedades do script**.

### 3. Preparar as abas da planilha
1. Recarregue a planilha no navegador (`F5`).
2. No menu superior, clique em **Avaliação > 1) Preparar automação**.
3. Serão criadas automaticamente as abas `CONFIG` e `GABARITO`, além das colunas de controle na aba de respostas.

---

## Preenchimento das Abas

### Aba `CONFIG`
| Chave | Descrição | Exemplo |
| :--- | :--- | :--- |
| `ATIVO` | Habilita (`SIM`) ou bloqueia (`NAO`) a execução | `SIM` |
| `FORM_ID` | ID ou URL completa do Google Forms | `1FAIpQLSd...` |
| `PASTA_RAIZ_ID` | ID da pasta do Drive (vazio cria `Provas Corrigidas`) | `1aBcDeFg...` |
| `NOME_PROVA` | Título exibido no cabeçalho dos PDFs | `Avaliação Bimestral` |
| `COLUNA_NOME` | Nome exato da coluna com o nome do aluno | `Nome completo` |
| `COLUNA_TURMA` | Nome exato da coluna com a turma | `Turma` |
| `COLUNA_DISCURSIVAS` | Coluna de saída da nota discursiva | `NOTA_DISCURSIVAS` |
| `FORCAR_GERACAO` | Permite gerar PDFs mesmo com o Forms aberto | `NAO` |

### Aba `GABARITO`
Cadastre cada questão avaliada exatamente com o mesmo título que aparece no Google Forms:

| PERGUNTA_TITULO | TIPO | RESPOSTA_CERTA | PONTOS |
| :--- | :--- | :--- | :--- |
| O que é CPU? | `MULTIPLA` | `Unidade Central de Processamento` | `1` |
| O protocolo HTTP é seguro por padrão. | `CERTOERRADO` | `Errado` | `1` |
| Relacione os periféricos | `GRADE` | `{"Teclado":"Entrada","Monitor":"Saída"}` | `2` |
| Explique a diferença entre RAM e SSD. | `DISCURSIVA` | `RAM é memória volátil; SSD é armazenamento permanente.` | `1` |

> **Nota:** Questões do tipo `DISCURSIVA` valem obrigatoriamente **1,0 ponto** cada (`0`, `0.5` ou `1.0`), independentemente do valor digitado na coluna `PONTOS`. Para `MULTIPLA` e `CERTOERRADO`, é possível aceitar múltiplas respostas separando-as por `|` (ex: `Opção A|Opção B`).

---

## Como Usar

1. Feche o recebimento de respostas no Google Forms (ou defina `FORCAR_GERACAO` como `SIM`).
2. Na planilha, clique em **Avaliação > 2) Gerar PDFs agora**.
3. Aguarde a conclusão. Ao final, um resumo exibirá o total de respostas processadas, eventuais pendências e o link da pasta no Google Drive com os PDFs por turma.

---

## Colunas de Status Geradas

- `NOTA_OBJETIVA`, `NOTA_DISCURSIVAS`, `NOTA_FINAL`: Notas calculadas automaticamente.
- `STATUS_CORRECAO`: Indica `OK`, `DUPLICADO`, `SEM_TURMA` ou `ERRO`.
- `STATUS_PDF`: Indica `GERADO` ou `BLOQUEADO_TURMA` (caso algum aluno daquela turma tenha falhado na correção).
- `PDF_URL`: Link direto para o arquivo PDF da turma no Google Drive.
- `ERRO_LOG`: Detalhes técnicos caso ocorra falha em alguma linha.
