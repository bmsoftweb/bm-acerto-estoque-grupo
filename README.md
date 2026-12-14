# AcertoEstoque — Acerto de Estoque em Grupo

Criado a partir do **CalcPV-CTM** (mesma casca: login pelo token da bmAPI, sidebar, `ListaCrm`, avisos, tema
claro/escuro), com a paleta âmbar da BMsoft e uma tela só, **Acerto de Estoque**:

1. Lista uma linha por referência (`PRODUTOSREFERENCIA`: o cliente pode usar várias por produto), com o código da
   referência e a descrição dela, e o estoque da empresa por referência (`PRODUTOSREFEMPRESA.ESTOQUE`), mais Reservado
   (DAV + OS + PV + EF) e Disponível; código e nome da classe (`PRODUTOSCLASSE`) antes da descrição. Contagem, estoque
   e acerto são todos pela referência (`ID_REF` / `ID_REFERENCIA`). Numa linha própria, os filtros: marca e classe por
   lista (só o valor escolhido) e os toggles "Só contados", "Somente com estoque" (estoque diferente de zero,
   positivo ou negativo) e "Exibir inativos" (produto com `ATIVO <> 'S'` ou referência com `ATIVO = 'N'`, marcados
   como INATIVO; outros valores no `ATIVO` da referência, como "1" e "2", contam como ativa).
   A lista traz no máximo 2.000 produtos (no filtro dá para escolher 1.000, 5.000 ou tudo), em ordem de descrição, já filtrados no servidor (busca, marca, classe e os
   toggles); passando disso, a barra avisa para filtrar. Os produtos vêm em lotes e cada lote busca as referências e
   o estoque pelo ID, sem JOIN (no DBISAM de um servidor remoto o JOIN levava minutos). A busca procura na descrição,
   na marca, no código do produto e no código e EAN da referência; a classe traz também as filhas ("068" traz "068.009"). As listas de marca e classe vêm do
   cadastro (`PRODUTOSMARCAS` e `PRODUTOSCLASSE`). O Acertar Estoque vale para toda a contagem gravada, mesmo a de
   produtos que não estão na lista.
   **Imprimir** gera a folha de contagem (A4) com os produtos da lista (filtros, busca e ordem da tela): código, referência,
   classe, descrição, marca, unidade e um quadro em branco para anotar a contagem, mais "Contado por / Data / Conferido por".
   Sem o estoque do sistema (contagem cega).
2. A coluna **Contado** é editável (padrão bancário; 3 casas nas unidades fracionadas, nos produtos de balança e
   quando o estoque atual tem decimais; inteiro nas demais). Enter ou seta para baixo vão para a linha seguinte.
   Cada produto é gravado na base do ERP logo depois de digitado (tabela `ESP_ACE_CONTAGEM`, com quem contou e quando),
   e a contagem dos outros terminais aparece a cada 15 s: vários terminais contam ao mesmo tempo sem repetir produto.
   A coluna **Situação** vem da tabela: Contado (e por quem), Acertado (de → para) ou Erro.
   "Só contados" mostra só o que já foi digitado; "Limpar contagem" apaga a contagem inteira da empresa, de todos os
   terminais e inclusive a dos acertados (o estoque não muda).
3. **Acertar Estoque** acerta, um produto por vez, todos os contados ainda não acertados, pela quantidade gravada na
   tabela, como no BM-Scan (`ajusteEstoque`):
   - quantidade gravada = contada + reservada (a contagem física não inclui as reservas);
   - saldo do cardex = soma das entradas − saídas do `PRODUTOSCARDEX` (nunca o `ESTOQUEQTDADE` da última linha);
   - lança no cardex o movimento que zera o saldo e o que leva de 0 ao novo estoque, com os valores (custos e preços)
     repetidos do último lançamento com custo médio (`CUSTOMEDIO > 0`; os que o Delphi ainda não recalculou ficam com
     o custo vazio), ou do último lançamento se nenhum tiver; histórico `AJUSTE DE ESTOQUE (CONTAGEM)`, `ATCUSTO = 'N'`,
     `CORRECAOAPONTAMENTO = 'S'`;
   - confere no cardex os lançamentos e o saldo final; só então grava `PRODUTOSREFEMPRESA.ESTOQUE` e `DATA_ESTOQUE`.
   O produto que falha mostra o erro na coluna Situação e continua com a contagem para tentar de novo. O acertado não é
   acertado de novo (desfaria as vendas feitas depois): para acertar outra vez, digite a nova contagem dele.

Exemplo: estoque 20, reservado 9, contado 15 → o cardex (saldo 20) recebe saída de 20 e entrada de 24; estoque = 24.

## Rodando

```bash
npm install
cp .env.example .env      # preencha MYSQL_PASSWORD e SESSION_SECRET
npm run dev               # http://localhost:3076
```

Antes do primeiro uso, rode `sql/001_contagem.sql` na base DBISAM da empresa (no MDBSYS, o arquivo inteiro); a
reversão é `sql/001_contagem_reversao.sql`. O MySQL guarda só o cadastro de servidores da bmAPI (`bmapi.servidores`);
a base do servidor precisa estar com `allowWrite=true` e, se tiver `TABELAS_LIBERADAS`, liberar `ESP_ACE_CONTAGEM`,
`PRODUTOSREFEMPRESA` e `PRODUTOSCARDEX`. `npm run build:exe` gera `build/AcertoEstoque.exe`, como no CalcPV-CTM.

## Tabelas

Leitura: `PRODUTOSPRINCIPAL`, `PRODUTOSREFERENCIA`, `PRODUTOSCLASSE`. Leitura e gravação: `PRODUTOSREFEMPRESA` (`ESTOQUE`, `DATA_ESTOQUE`),
`PRODUTOSCARDEX` (inclusão dos lançamentos de ajuste), `ESP_ACE_CONTAGEM` (própria do app: a contagem).

## Histórico

### 1.0.3 — 14/12/2026
- A lista traz 2.000 linhas (antes 500); no filtro, ao lado da classe, dá para escolher 1.000, 2.000, 5.000 ou
  tudo. Na base local, "tudo" (19.386 linhas) leva ~4 s.
- Referências e estoque de cada lote lidos em partes de 1.000, para o servidor não cortar a consulta.
- Registros por página: além de 10, 25, 50 e 100, agora 1.000 e "Tudo".

### 1.0.2 — 11/12/2026
- Lista por referência: uma linha para cada referência do produto (o cliente pode usar várias), com a coluna
  Referência e a descrição da referência; a folha de contagem também traz a referência.
- Só a referência com `Ativo = 'N'` conta como inativa (aparece com "Exibir inativos"); referências com outros
  valores (`1`, `2`, `5`) agora aparecem.
- Busca também pelo código da referência e pelo EAN.
- "Somente com estoque" mostra estoque diferente de zero (positivo ou negativo).
- Busca com "Exibir inativos" no Retensul caiu de ~47 s para ~7 s.

### 1.0.1 — 10/12/2026
- Lista com no máximo 500 produtos, já filtrados no servidor (busca, marca, classe e os toggles); passando disso, a
  barra avisa para usar a busca ou os filtros. Em servidor remoto (Retensul, 25 mil produtos) a lista não carregava.
- Consulta sem JOIN e ordenada só pela descrição (usa o índice): no Retensul, ~4 s sem filtro e ~7 s com estoque.
- Busca na descrição, na marca e no código; classe traz também as filhas; marcas e classes vêm do cadastro.
- Acertar Estoque vale para toda a contagem gravada, mesmo a de produtos que não estão na lista.

### 1.0.0 — 10/12/2026
- Primeira versão: lista de produtos com estoque (código e nome da classe, reservado, disponível), contagem digitada
  no grid e acerto em grupo pelo cardex, como no BM-Scan (custos do último lançamento com custo médio).
- Contagem gravada na base do ERP (`ESP_ACE_CONTAGEM`, `sql/001_contagem.sql`), compartilhada entre os terminais,
  com quem contou, quando e a situação (contado, acertado, erro); produto acertado não é acertado de novo.
- Filtros de marca e classe por lista, busca, "Só contados", "Somente com estoque" e "Exibir inativos".
- Botão Imprimir: folha de contagem (A4) dos produtos da lista, com espaço para anotar a contagem.
