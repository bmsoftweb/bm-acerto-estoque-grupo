import { ProdutoEstoque } from '../services/api';

const esc = (t: unknown) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/**
 * Folha de contagem: os produtos da lista, na ordem da tela, com um quadro em branco para anotar a quantidade.
 * Sem o estoque do sistema (contagem cega), para não influenciar quem conta.
 */
export function montarFolhaContagem(produtos: ProdutoEstoque[], empresa: string, filtros: string[]): string {
  const linhas = produtos
    .map(
      (p) =>
        `<tr><td class="n">${p.id}</td><td>${esc(p.referencia)}</td><td>${esc(p.classe)}</td>` +
        `<td>${esc(p.descricao)}${p.descricaoRef ? ` <small>· ${esc(p.descricaoRef)}</small>` : ''}${p.ativo ? '' : ' <small>(inativo)</small>'}</td>` +
        `<td>${esc(p.marca)}</td><td class="c">${esc(p.un)}</td><td class="conta"></td></tr>`,
    )
    .join('');
  const agora = new Date().toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Folha de contagem de estoque</title><style>
@page { size: A4; margin: 12mm 10mm 14mm; @bottom-right { content: "Página " counter(page) " de " counter(pages); font: 8pt Arial, sans-serif; color: #666; } }
body { font: 9pt Arial, sans-serif; color: #000; margin: 0; }
h1 { font-size: 13pt; margin: 0 0 1.5mm; }
.info, .assin { display: flex; gap: 8mm; font-size: 8.5pt; }
.info { justify-content: space-between; color: #333; }
.filtros { font-size: 8.5pt; margin: 1mm 0 4mm; }
.assin { margin-bottom: 4mm; font-size: 9pt; }
.assin div { flex: 1; display: flex; gap: 2mm; }
.assin i { flex: 1; border-bottom: 1px solid #000; }
table { width: 100%; border-collapse: collapse; }
th { font-size: 7.5pt; text-transform: uppercase; text-align: left; border-bottom: 1.5px solid #000; padding: 1.5mm; }
td { font-size: 9pt; border-bottom: 1px solid #bbb; padding: 0 1.5mm; height: 10mm; }
tr { break-inside: avoid; }
small { color: #666; }
.n { text-align: right; width: 14mm; }
.c { text-align: center; width: 10mm; }
.conta { width: 30mm; border: 1px solid #000; }
</style></head><body>
<h1>Folha de contagem de estoque</h1>
<div class="info"><span>${esc(empresa)}</span><span>Impresso em ${agora} · ${produtos.length.toLocaleString('pt-BR')} produto(s)</span></div>
<div class="filtros">Filtros: ${filtros.length ? filtros.map(esc).join(' · ') : 'nenhum (todos os produtos ativos)'}</div>
<div class="assin"><div>Contado por:<i></i></div><div>Data:<i></i></div><div>Conferido por:<i></i></div></div>
<table><thead><tr><th class="n">Código</th><th>Referência</th><th>Classe</th><th>Descrição do produto</th><th>Marca</th><th class="c">Un</th><th>Contagem</th></tr></thead>
<tbody>${linhas}</tbody></table>
</body></html>`;
}

/** Imprime a folha num iframe escondido (sem abrir outra aba); o iframe sai depois da impressão */
export function imprimirContagem(produtos: ProdutoEstoque[], empresa: string, filtros: string[]) {
  document.getElementById('folha-contagem')?.remove();
  const f = document.createElement('iframe');
  f.id = 'folha-contagem';
  f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  document.body.appendChild(f);
  const w = f.contentWindow!;
  w.document.open();
  w.document.write(montarFolhaContagem(produtos, empresa, filtros));
  w.document.close();
  w.addEventListener('afterprint', () => f.remove());
  setTimeout(() => {
    w.focus();
    w.print();
  }, 0);
}
